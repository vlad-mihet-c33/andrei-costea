# AI Prompts — Algorithm Design

This file documents the key AI-assisted decisions made during development of the settlement schedule reflow system.

---

## Prompt 1 — Overall Algorithm Design

**Context:** Needed to decide between a greedy forward-pass approach vs. a constraint-satisfaction / backtracking approach.

**Prompt used:**
> "I'm building a settlement schedule reflow system. Tasks have dependencies (DAG), channel exclusivity constraints (no overlaps), operating hours (pause/resume), and blackout windows. Should I use a greedy single forward pass in topological order, or a constraint satisfaction approach? What are the trade-offs for a financial operations context?"

**Key insight from AI:**
A greedy topological pass is correct and sufficient because settlement chains are DAGs and real-world settlement desks process tasks in arrival/dependency order anyway. CSP would only help if you needed to optimise globally (e.g. minimise total delay across all tasks), which is a bonus feature rather than a hard requirement.

**Decision:** Single forward pass in topological order.

---

## Prompt 2 — Operating Hour Boundary Logic

**Context:** The trickiest part — how to correctly compute an end date when processing must pause at channel close and resume next morning, also skipping blackout windows.

**Prompt used:**
> "In TypeScript with Luxon, how should I implement a function calculateEndDate(startDate, durationMinutes, operatingHours, blackoutWindows) that tracks only 'active processing minutes' — pausing when outside operating hours or during a blackout, and resuming at the next valid window? Walk me through the algorithm."

**Key insight from AI:**
Track remaining minutes, not elapsed wall-clock time. Advance minute-by-minute and only decrement `remainingMinutes` when the cursor is inside a valid window. When hitting an invalid period, jump directly to the next valid window start (rather than continuing to step through the gap) to avoid iterating through 16 hours of overnight minutes.

**Decision:** Minute-stepping with a `nextOperatingWindowStart` jump when a boundary is hit. Tagged with `@upgrade` for interval arithmetic replacement.

---

## Prompt 3 — Topological Sort & Cycle Detection

**Context:** Needed a robust topological sort that also catches circular dependencies with a useful error message.

**Prompt used:**
> "What's the cleanest way to implement topological sort with cycle detection in TypeScript for a DAG where each node has a dependsOnIds array? I want the error to include the full cycle path so developers can debug it immediately."

**Key insight from AI:**
DFS with three-colour marking (white/gray/black). When a gray node is visited again, you've found a back edge = cycle. Passing the current path as a parameter to the recursive function makes it trivial to include the full cycle in the error message.

**Decision:** Recursive DFS with path tracking, throwing on gray re-visit.

---

## Prompt 4 — Test Data Generation

**Context:** Needed realistic scenario data that clearly demonstrates each constraint type.

**Prompt used:**
> "Generate 3 JSON scenario files for a settlement reflow system. Scenario 1: delay cascade where a fund transfer arriving late pushes disbursement past end-of-day into next morning. Scenario 2: a task spanning an operating hours boundary and another task starting during a Fedwire maintenance blackout. Scenario 3: three tasks all scheduled at the same time on the same channel that must be queued. Use ISO 8601 UTC dates, Mon-Fri 08:00-16:00 operating hours, realistic task types (marginCheck, fundTransfer, disbursement, reconciliation, complianceScreen)."

**Key insight from AI:**
The scenarios should be deliberately 'broken' (stale/invalid start dates) so the reflow has clear work to do and the output is easy to verify visually. Adding `_note` fields in the JSON makes the intent of each task self-documenting.

**Decision:** JSON files with stale start dates and `_note` comments explaining what the reflow should fix.

---

## Prompt 5 — prepTimeMinutes Scheduling Semantics

**Context:** The `SettlementTaskData` type carried an optional `prepTimeMinutes` field tagged `@upgrade (bonus)`. Needed to decide where prep time is absorbed — into the task's own window, or as additional channel occupancy.

**Prompt used:**
> "In a settlement scheduling system, a task has `durationMinutes` (actual processing) and `prepTimeMinutes` (system setup before processing begins). Should prep time extend the task's end date, or should it only delay when downstream tasks can start? What's the right model so that channel conflict resolution and dependency enforcement both work correctly?"

**Key insight from AI:**
Prep time should extend the channel occupancy window (i.e. `channelFreeAt` is set to `startDate + prepTime + durationMinutes`). This is the correct model because:
1. The channel is physically occupied during prep (locks, buffers, operator attention).
2. Downstream tasks that depend on this task should wait for actual processing completion (`endDate`), not the prep start — so `endDate` = `start + prepTime + duration`.
3. This means `prepTimeMinutes` is simply added to `durationMinutes` before calling `calculateEndDate`, with no additional complexity.

**Decision:** `totalDuration = prepTimeMinutes + durationMinutes` passed to `calculateEndDate`. The task's `endDate` reflects total occupancy. Downstream dependency enforcement and channel queuing both automatically pick up the correct boundary with no extra logic.

---

## Prompt 6 — Channel Utilization Rate

**Context:** Needed a meaningful utilization metric that accounts for operating hours and blackout windows, not raw wall-clock time.

**Prompt used:**
> "How should I calculate channel utilization for a settlement scheduling system where channels have operating hours (e.g. Mon–Fri 08:00–16:00) and blackout windows? Should I measure utilization against wall-clock time, against total operating minutes in the schedule window, or against something else?"

**Key insight from AI:**
Utilization should be measured against *available operating minutes* in the window spanned by the channel's tasks (earliest task start → latest task end), not wall-clock time. This makes the metric meaningful: 100% means the channel was busy every minute it *could* have been working.

**Decision:** `utilizationRate = occupiedMinutes / operatingMinutesInWindow(earliestStart, latestEnd)`, clamped to 1.0. A new `operatingMinutesInWindow` helper in `date-utils.ts` reuses the existing `isWithinOperatingHours` / `isDuringBlackout` predicates.

---

## Prompt 7 — SLA Breach Detection

**Context:** Each task belongs to a trade order that has a `settlementDate` (T+1, T+2, etc.). After reflow, some tasks may have been pushed past that date.

**Prompt used:**
> "In a settlement scheduling system, each task is linked to a trade order with a target settlement date. After rescheduling, how should I detect and quantify SLA breaches? What's the right granularity — task level, trade level, or both?"

**Key insight from AI:**
Task-level breach detection is the most actionable for operations: it tells the desk *which specific task* caused the miss and by how many minutes. Trade-level rollups are useful for reporting but can be derived from task-level data. `breachMinutes = newEndDate - settlementDate` (only when positive).

**Decision:** Per-task breach detection with `breachMinutes` sorted worst-first. Tasks finishing before or exactly on the settlement date are not reported.

---

## Prompt 8 — Critical Path Method (CPM)

**Context:** Needed to identify which tasks are on the critical path so the operations desk knows where to focus attention.

**Prompt used:**
> "How do I implement Critical Path Method (CPM) on a settlement task DAG where the reflow has already computed the earliest finish (EF) for each task? Walk me through the forward and backward pass algorithm in TypeScript."

**Key insight from AI:**
Since the reflow already performs the forward pass (EF = task.endDate), only the backward pass is needed. Start from sink nodes (no successors) with LF = projectEnd, then propagate backwards: `LF(task) = min(LS of successors)` where `LS(succ) = LF(succ) - succ.duration`. Float = LF - EF; tasks with float ≤ 0 are critical.

**Decision:** Backward pass only, using the reverse of the topological order already produced by the scheduler. The successor map is built as the reverse of the `dependsOnTaskIds` graph. `floatMinutes` is clamped to 0 (never negative) to handle over-constrained situations gracefully.

