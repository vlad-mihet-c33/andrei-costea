import type {
  SettlementTask,
  SettlementChannel,
  TradeOrder,
  TaskChange,
  OptimizationMetrics,
  ChannelUtilization,
  SlaBreach,
  CriticalPathNode,
} from "./types.js";
import {
  parseUTC,
  diffMinutes,
  operatingMinutesInWindow,
} from "../utils/date-utils.js";

// ─── Channel Utilization ──────────────────────────────────────────────────────

/**
 * For each channel, calculates:
 *   - availableMinutes: valid operating minutes between the earliest task start
 *     and the latest task end on that channel.
 *   - occupiedMinutes: sum of (prepTime + duration) for every task on that channel.
 *   - utilizationRate: occupied / available (clamped to 1.0).
 */
function computeChannelUtilization(
  tasks: SettlementTask[],
  channels: SettlementChannel[]
): ChannelUtilization[] {
  const channelMap = new Map(channels.map((c) => [c.docId, c]));

  // Group tasks by channel
  const byChannel = new Map<string, SettlementTask[]>();
  for (const task of tasks) {
    const list = byChannel.get(task.data.settlementChannelId) ?? [];
    list.push(task);
    byChannel.set(task.data.settlementChannelId, list);
  }

  const results: ChannelUtilization[] = [];

  for (const [channelId, channelTasks] of byChannel) {
    const channel = channelMap.get(channelId);
    if (!channel) continue;

    // Schedule window = earliest start → latest end across all tasks on this channel
    const starts = channelTasks.map((t) => t.data.startDate).sort();
    const ends = channelTasks.map((t) => t.data.endDate).sort();
    const windowStart = parseUTC(starts[0]!);
    const windowEnd = parseUTC(ends[ends.length - 1]!);

    const availableMinutes = operatingMinutesInWindow(
      windowStart,
      windowEnd,
      channel.data.operatingHours,
      channel.data.blackoutWindows
    );

    // Occupied = sum of actual channel-blocking time per task
    const occupiedMinutes = channelTasks.reduce((sum, t) => {
      const prep = t.data.prepTimeMinutes ?? 0;
      return sum + prep + t.data.durationMinutes;
    }, 0);

    const utilizationRate =
      availableMinutes > 0
        ? Math.min(1, occupiedMinutes / availableMinutes)
        : 0;

    results.push({
      channelId,
      channelName: channel.data.name,
      availableMinutes,
      occupiedMinutes,
      utilizationRate,
    });
  }

  // Sort by channelId for deterministic output
  return results.sort((a, b) => a.channelId.localeCompare(b.channelId));
}

// ─── SLA Breach Detection ─────────────────────────────────────────────────────

/**
 * Identifies tasks whose new end date is after their trade order's settlement
 * date. A breach means the settlement will miss its T+n deadline.
 */
function detectSlaBreaches(
  tasks: SettlementTask[],
  tradeOrders: TradeOrder[]
): SlaBreach[] {
  const tradeMap = new Map(tradeOrders.map((t) => [t.docId, t]));
  const breaches: SlaBreach[] = [];

  for (const task of tasks) {
    const trade = tradeMap.get(task.data.tradeOrderId);
    if (!trade) continue;

    const settlementDate = trade.data.settlementDate;
    const newEndDate = task.data.endDate;

    if (newEndDate > settlementDate) {
      const breachMinutes = Math.round(
        diffMinutes(parseUTC(settlementDate), parseUTC(newEndDate))
      );
      breaches.push({
        taskId: task.docId,
        taskReference: task.data.taskReference,
        taskType: task.data.taskType,
        settlementDate,
        newEndDate,
        breachMinutes,
      });
    }
  }

  // Sort worst breach first
  return breaches.sort((a, b) => b.breachMinutes - a.breachMinutes);
}

// ─── Critical Path Analysis (CPM) ────────────────────────────────────────────

/**
 * Runs Critical Path Method on the scheduled task DAG.
 *
 * Forward pass: computes earliestFinish for each task —
 *   EF(task) = task.endDate (already computed by reflow, which enforces deps)
 *
 * Backward pass: computes latestFinish —
 *   LF for sink nodes = max(EF across all tasks in the graph)
 *   LF(task) = min(LS of all successors)  where LS = LF - duration
 *
 * Float = LF - EF.  Critical tasks have float = 0.
 */
function computeCriticalPath(tasks: SettlementTask[]): CriticalPathNode[] {
  if (tasks.length === 0) return [];

  const taskMap = new Map(tasks.map((t) => [t.docId, t]));

  // Build successor map (reverse of dependsOn)
  const successors = new Map<string, string[]>();
  tasks.forEach((t) => successors.set(t.docId, []));
  for (const task of tasks) {
    for (const depId of task.data.dependsOnTaskIds) {
      successors.get(depId)?.push(task.docId);
    }
  }

  // Forward pass — EF is already the task's endDate (reflow guarantees this)
  const ef = new Map<string, number>();
  for (const task of tasks) {
    ef.set(task.docId, parseUTC(task.data.endDate).toMillis());
  }

  // Overall project finish = max EF across all tasks
  const projectEnd = Math.max(...ef.values());

  // Backward pass — compute Latest Finish for each task
  // Process in reverse topological order (tasks with no successors first)
  const lf = new Map<string, number>();

  // Topological order: tasks already arrive sorted, reverse it for backward pass
  const topoReversed = [...tasks].reverse();

  for (const task of topoReversed) {
    const succs = successors.get(task.docId) ?? [];
    if (succs.length === 0) {
      // Sink node — LF = project end
      lf.set(task.docId, projectEnd);
    } else {
      // LF = min(LS of successors) = min(LF(succ) - succ.duration)
      const minSuccLS = Math.min(
        ...succs.map((sid) => {
          const succ = taskMap.get(sid)!;
          const succDuration =
            ((succ.data.prepTimeMinutes ?? 0) + succ.data.durationMinutes) *
            60_000; // ms
          return (lf.get(sid) ?? projectEnd) - succDuration;
        })
      );
      lf.set(task.docId, minSuccLS);
    }
  }

  // Float = LF - EF (in minutes, rounded)
  return tasks.map((task) => {
    const efMs = ef.get(task.docId)!;
    const lfMs = lf.get(task.docId)!;
    const floatMinutes = Math.round((lfMs - efMs) / 60_000);
    return {
      taskId: task.docId,
      taskReference: task.data.taskReference,
      taskType: task.data.taskType,
      earliestFinish: parseUTC(task.data.endDate).toISO()!,
      floatMinutes: Math.max(0, floatMinutes), // clamp negative float (over-constrained)
      isCritical: floatMinutes <= 0,
    };
  });
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function computeMetrics(
  updatedTasks: SettlementTask[],
  channels: SettlementChannel[],
  tradeOrders: TradeOrder[],
  changes: TaskChange[]
): OptimizationMetrics {
  const totalDelayMinutes = changes.reduce(
    (sum, c) => sum + Math.max(0, c.deltaMinutes),
    0
  );
  const tasksAffected = changes.filter((c) => c.deltaMinutes !== 0).length;

  return {
    totalDelayMinutes,
    tasksAffected,
    channelUtilization: computeChannelUtilization(updatedTasks, channels),
    slaBreaches: detectSlaBreaches(updatedTasks, tradeOrders),
    criticalPath: computeCriticalPath(updatedTasks),
  };
}
