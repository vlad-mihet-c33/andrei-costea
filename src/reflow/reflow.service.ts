import type {
  ReflowInput,
  ReflowResult,
  SettlementTask,
  SettlementChannel,
  TaskChange,
} from "./types.js";
import {
  calculateEndDate,
  parseUTC,
  diffMinutes,
  isWithinOperatingHours,
  isDuringBlackout,
  nextOperatingWindowStart,
} from "../utils/date-utils.js";
import { validateSchedule } from "./constraint-checker.js";
import { computeMetrics } from "./metrics.js";

// ─── Step 1: Topological Sort (DAG) ──────────────────────────────────────────

/**
 * Returns tasks sorted so every task appears after all of its dependencies.
 * Throws a descriptive error if a circular dependency is detected.
 */
function topologicalSort(tasks: SettlementTask[]): SettlementTask[] {
  const taskMap = new Map(tasks.map((t) => [t.docId, t]));
  const sorted: SettlementTask[] = [];
  // "white" = unvisited, "gray" = in progress (cycle detection), "black" = done
  const state = new Map<string, "white" | "gray" | "black">();
  tasks.forEach((t) => state.set(t.docId, "white"));

  function visit(id: string, path: string[]): void {
    const s = state.get(id);
    if (s === "black") return;
    if (s === "gray") {
      throw new Error(
        `Circular dependency detected: ${[...path, id].join(" → ")}`
      );
    }
    state.set(id, "gray");
    const task = taskMap.get(id);
    if (!task) throw new Error(`Unknown task "${id}" referenced in dependency`);
    for (const depId of task.data.dependsOnTaskIds) {
      visit(depId, [...path, id]);
    }
    state.set(id, "black");
    sorted.push(task);
  }

  for (const task of tasks) {
    visit(task.docId, []);
  }

  return sorted;
}

// ─── Step 2–8: Core Reflow ────────────────────────────────────────────────────

export class ReflowService {
  /**
   * Main entry point. Takes the current schedule and produces a valid one
   * that respects all hard constraints.
   *
   * Processing order (as recommended in the spec):
   *   Dependencies → Channel Conflicts → Operating Hours → Blackout Windows
   */
  reflow(input: ReflowInput): ReflowResult {
    const { settlementChannels, tradeOrders } = input;
    const originalTasks = input.settlementTasks;

    // Build lookup maps
    const channelMap = new Map<string, SettlementChannel>(
      settlementChannels.map((c) => [c.docId, c])
    );

    // Step 1 — Topological sort so we always process upstream tasks first
    const sorted = topologicalSort(originalTasks);

    // Working copies — we'll mutate start/end dates as we schedule
    const scheduled = new Map<string, SettlementTask>();

    // Tracks the earliest moment each channel is free again (for conflict resolution)
    const channelFreeAt = new Map<string, string>();

    // Step 2–7 — Schedule each task in dependency order
    for (const original of sorted) {
      // Step 7 — Regulatory holds are immovable; keep them as-is
      if (original.data.isRegulatoryHold) {
        scheduled.set(original.docId, { ...original, data: { ...original.data } });
        // Still update channelFreeAt so subsequent tasks respect this hold
        const ch = original.data.settlementChannelId;
        const current = channelFreeAt.get(ch);
        if (!current || original.data.endDate > current) {
          channelFreeAt.set(ch, original.data.endDate);
        }
        continue;
      }

      const channel = channelMap.get(original.data.settlementChannelId);
      if (!channel) {
        throw new Error(
          `Task "${original.data.taskReference}" references unknown channel "${original.data.settlementChannelId}"`
        );
      }

      // Step 3 — Dependency enforcement: start no earlier than the latest
      //          end date among all upstream tasks
      let earliestStart = original.data.startDate;

      for (const depId of original.data.dependsOnTaskIds) {
        const dep = scheduled.get(depId);
        if (!dep) {
          throw new Error(
            `Dependency "${depId}" for task "${original.data.taskReference}" was not scheduled yet — check topological sort`
          );
        }
        if (dep.data.endDate > earliestStart) {
          earliestStart = dep.data.endDate;
        }
      }

      // Step 4 — Channel conflict resolution: start no earlier than when
      //          the channel is free
      const chFree = channelFreeAt.get(original.data.settlementChannelId);
      if (chFree && chFree > earliestStart) {
        earliestStart = chFree;
      }

      // Steps 5 & 6 — Compute real end date honouring operating hours and
      //               blackout windows (calculateEndDate handles both).
      //               prepTimeMinutes (if set) is added to durationMinutes so
      //               the channel is blocked for the full prep + processing
      //               window. startDate marks when prep begins; endDate marks
      //               when processing finishes.
      const prepMinutes = original.data.prepTimeMinutes ?? 0;
      const totalDuration = prepMinutes + original.data.durationMinutes;
      const newEndDateTime = calculateEndDate(
        earliestStart,
        totalDuration,
        channel.data.operatingHours,
        channel.data.blackoutWindows
      );

      // calculateEndDate may push the start into the next operating window;
      // snap earliestStart to the first valid moment before computing the end.
      const startDt = parseUTC(earliestStart);
      const validStart =
        isWithinOperatingHours(startDt, channel.data.operatingHours) &&
        !isDuringBlackout(startDt, channel.data.blackoutWindows)
          ? startDt
          : nextOperatingWindowStart(
              startDt,
              channel.data.operatingHours,
              channel.data.blackoutWindows
            );

      const newStartISO = validStart.toISO()!;
      const newEndISO = newEndDateTime.toISO()!;

      // Step 8 — Update channelFreeAt
      channelFreeAt.set(original.data.settlementChannelId, newEndISO);

      const updated: SettlementTask = {
        ...original,
        data: {
          ...original.data,
          startDate: newStartISO,
          endDate: newEndISO,
        },
      };
      scheduled.set(original.docId, updated);
    }

    // ── Assemble result ───────────────────────────────────────────────────────

    const updatedTasks = Array.from(scheduled.values());

    // Step 8 — Change tracking
    const originalMap = new Map(originalTasks.map((t) => [t.docId, t]));
    const changes: TaskChange[] = [];

    for (const task of updatedTasks) {
      const orig = originalMap.get(task.docId)!;
      if (
        task.data.startDate === orig.data.startDate &&
        task.data.endDate === orig.data.endDate
      ) {
        continue; // Unchanged — skip
      }

      const deltaMinutes = diffMinutes(
        parseUTC(orig.data.endDate),
        parseUTC(task.data.endDate)
      );

      const reasons: string[] = [];

      // Explain why it moved
      if (task.data.dependsOnTaskIds.length > 0) {
        const movedDeps = task.data.dependsOnTaskIds.filter((id) => {
          const depOrig = originalMap.get(id);
          const depNew = scheduled.get(id);
          return depOrig && depNew && depNew.data.endDate !== depOrig.data.endDate;
        });
        if (movedDeps.length > 0) {
          const depRefs = movedDeps
            .map((id) => scheduled.get(id)?.data.taskReference ?? id)
            .join(", ");
          reasons.push(`upstream task(s) delayed: ${depRefs}`);
        }
      }

      const origChFreeConflict =
        parseUTC(orig.data.startDate) < parseUTC(task.data.startDate) &&
        reasons.length === 0;
      if (origChFreeConflict) {
        reasons.push(`channel "${task.data.settlementChannelId}" was occupied`);
      }

      if (reasons.length === 0) {
        reasons.push("rescheduled to fit operating hours or avoid blackout window");
      }

      changes.push({
        taskId: task.docId,
        taskReference: task.data.taskReference,
        oldStartDate: orig.data.startDate,
        newStartDate: task.data.startDate,
        oldEndDate: orig.data.endDate,
        newEndDate: task.data.endDate,
        deltaMinutes,
        reason: reasons.join("; "),
      });
    }

    // Step 9 — Final validation: surface any remaining violations as an error
    const violations = validateSchedule(
      { settlementTasks: updatedTasks, settlementChannels, tradeOrders },
      originalTasks
    );
    if (violations.length > 0) {
      const details = violations.map((v) => `[${v.rule}] ${v.message}`).join("\n");
      throw new Error(`Reflow produced an invalid schedule:\n${details}`);
    }

    const explanation =
      changes.length === 0
        ? "Schedule is already valid — no changes were necessary."
        : `Reflow adjusted ${changes.length} task(s):\n` +
          changes
            .map((c) => {
              const orig = originalMap.get(c.taskId)!;
              const prepNote =
                orig.data.prepTimeMinutes
                  ? ` (incl. ${orig.data.prepTimeMinutes} min prep)`
                  : "";
              return `  • ${c.taskReference}: shifted +${c.deltaMinutes} min${prepNote} — ${c.reason}`;
            })
            .join("\n");

    return { updatedTasks, changes, explanation, metrics: computeMetrics(updatedTasks, settlementChannels, tradeOrders, changes) };
  }
}
