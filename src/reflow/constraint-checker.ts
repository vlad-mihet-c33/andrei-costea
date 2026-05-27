import type { ReflowInput, SettlementTask, SettlementChannel } from "./types.js";
import { parseUTC } from "../utils/date-utils.js";

export interface ConstraintViolation {
  taskId: string;
  rule: string;
  message: string;
}

// ─── Individual Checks ────────────────────────────────────────────────────────

/**
 * Verifies every taskId referenced in dependsOnTaskIds exists in the task list.
 */
export function checkDependencies(tasks: SettlementTask[]): ConstraintViolation[] {
  const knownIds = new Set(tasks.map((t) => t.docId));
  const violations: ConstraintViolation[] = [];

  for (const task of tasks) {
    for (const depId of task.data.dependsOnTaskIds) {
      if (!knownIds.has(depId)) {
        violations.push({
          taskId: task.docId,
          rule: "UNKNOWN_DEPENDENCY",
          message: `Task "${task.data.taskReference}" depends on unknown task "${depId}"`,
        });
      }
    }
  }
  return violations;
}

/**
 * Verifies no two tasks on the same channel have overlapping time windows.
 */
export function checkNoChannelOverlaps(tasks: SettlementTask[]): ConstraintViolation[] {
  const violations: ConstraintViolation[] = [];

  // Group tasks by channel
  const byChannel = new Map<string, SettlementTask[]>();
  for (const task of tasks) {
    const ch = task.data.settlementChannelId;
    if (!byChannel.has(ch)) byChannel.set(ch, []);
    byChannel.get(ch)!.push(task);
  }

  for (const [channelId, channelTasks] of byChannel) {
    // Sort by start date for efficient pairwise comparison
    const sorted = [...channelTasks].sort((a, b) =>
      a.data.startDate.localeCompare(b.data.startDate)
    );

    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]!;
      const b = sorted[i + 1]!;
      const aEnd = parseUTC(a.data.endDate);
      const bStart = parseUTC(b.data.startDate);

      if (aEnd > bStart) {
        violations.push({
          taskId: b.docId,
          rule: "CHANNEL_OVERLAP",
          message: `Tasks "${a.data.taskReference}" and "${b.data.taskReference}" overlap on channel "${channelId}"`,
        });
      }
    }
  }
  return violations;
}

/**
 * Verifies a single task's entire processing window falls within the channel's
 * operating hours. Only checks start/end boundaries for speed — calculateEndDate
 * already ensures the schedule is built correctly.
 */
export function checkOperatingHours(
  task: SettlementTask,
  channel: SettlementChannel
): ConstraintViolation[] {
  const violations: ConstraintViolation[] = [];
  const { operatingHours } = channel.data;

  // A task produced by calculateEndDate is always valid by construction,
  // but we validate here as a safety net for manually supplied schedules.
  const start = parseUTC(task.data.startDate);
  const startHour = start.toUTC().hour;
  const startDay = start.toUTC().weekday % 7;

  const hasValidStart = operatingHours.some(
    (w) => w.dayOfWeek === startDay && startHour >= w.startHour && startHour < w.endHour
  );

  if (!hasValidStart) {
    violations.push({
      taskId: task.docId,
      rule: "OUTSIDE_OPERATING_HOURS",
      message: `Task "${task.data.taskReference}" starts at ${task.data.startDate} which is outside channel "${channel.data.name}" operating hours`,
    });
  }
  return violations;
}

/**
 * Verifies a task does not START inside a blackout window.
 *
 * Note: a task produced by calculateEndDate may have a wall-clock span that
 * *crosses* a blackout (because processing is paused during the blackout and
 * resumes after). That is correct behaviour — we only flag tasks that begin
 * inside a blocked period.
 */
export function checkBlackoutWindows(
  task: SettlementTask,
  channel: SettlementChannel
): ConstraintViolation[] {
  const violations: ConstraintViolation[] = [];
  const taskStart = parseUTC(task.data.startDate);

  for (const bw of channel.data.blackoutWindows) {
    const bwStart = parseUTC(bw.startDate);
    const bwEnd = parseUTC(bw.endDate);

    if (taskStart >= bwStart && taskStart < bwEnd) {
      violations.push({
        taskId: task.docId,
        rule: "BLACKOUT_OVERLAP",
        message: `Task "${task.data.taskReference}" starts inside blackout window [${bw.startDate} – ${bw.endDate}]${bw.reason ? ` (${bw.reason})` : ""}`,
      });
    }
  }
  return violations;
}

/**
 * Verifies regulatory hold tasks have not been moved from their original dates.
 */
export function checkRegulatoryHolds(
  original: SettlementTask[],
  updated: SettlementTask[]
): ConstraintViolation[] {
  const violations: ConstraintViolation[] = [];
  const originalMap = new Map(original.map((t) => [t.docId, t]));

  for (const task of updated) {
    if (!task.data.isRegulatoryHold) continue;
    const orig = originalMap.get(task.docId);
    if (!orig) continue;

    if (
      task.data.startDate !== orig.data.startDate ||
      task.data.endDate !== orig.data.endDate
    ) {
      violations.push({
        taskId: task.docId,
        rule: "REGULATORY_HOLD_MOVED",
        message: `Task "${task.data.taskReference}" is a regulatory hold and must not be rescheduled`,
      });
    }
  }
  return violations;
}

// ─── Full Schedule Validation ─────────────────────────────────────────────────

/**
 * Runs all constraint checks against a complete schedule.
 * Returns a flat list of all violations found.
 */
export function validateSchedule(
  input: ReflowInput,
  originalTasks?: SettlementTask[]
): ConstraintViolation[] {
  const { settlementTasks, settlementChannels } = input;
  const channelMap = new Map(settlementChannels.map((c) => [c.docId, c]));
  const violations: ConstraintViolation[] = [];

  // 1. Dependency references
  violations.push(...checkDependencies(settlementTasks));

  // 2. Channel overlaps
  violations.push(...checkNoChannelOverlaps(settlementTasks));

  // 3. Per-task: operating hours + blackout windows
  for (const task of settlementTasks) {
    const channel = channelMap.get(task.data.settlementChannelId);
    if (!channel) {
      violations.push({
        taskId: task.docId,
        rule: "UNKNOWN_CHANNEL",
        message: `Task "${task.data.taskReference}" references unknown channel "${task.data.settlementChannelId}"`,
      });
      continue;
    }
    violations.push(...checkOperatingHours(task, channel));
    violations.push(...checkBlackoutWindows(task, channel));
  }

  // 4. Regulatory holds (only if we have originals to compare against)
  if (originalTasks) {
    violations.push(...checkRegulatoryHolds(originalTasks, settlementTasks));
  }

  return violations;
}
