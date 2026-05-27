# Settlement Schedule Reflow

A TypeScript implementation of a settlement schedule reflow system for a financial operations platform. When disruptions occur (delayed trades, counterparty failures, regulatory holds), the algorithm intelligently reschedules settlement tasks while respecting all hard constraints.

---

## Setup

```bash
npm install
```

## Running

```bash
npm start
```

This runs all three demo scenarios and prints the reflow output to the console.

## Tests

```bash
npm run test:run   # run once
npm test           # watch mode
```

---

## Project Structure

```
src/
├── index.ts                    # Demo runner — exercises all 5 scenarios with full metrics output
├── reflow/
│   ├── types.ts                # All TypeScript types (Document, SettlementTask, OptimizationMetrics, etc.)
│   ├── reflow.service.ts       # Main reflow algorithm (ReflowService)
│   ├── constraint-checker.ts  # Post-reflow validation (ConstraintViolation checks)
│   └── metrics.ts             # Optimization metrics (utilization, SLA breaches, critical path)
└── utils/
    └── date-utils.ts           # Luxon-based date helpers (calculateEndDate, operatingMinutesInWindow, etc.)
data/
├── scenario-1-delay-cascade.json
├── scenario-2-market-hours-blackout.json
├── scenario-3-channel-conflict.json
├── scenario-4-multi-constraint.json        # ★ bonus
└── scenario-5-impossible-schedule.json     # ★ bonus
tests/
└── reflow.test.ts              # 17 Vitest tests covering all constraint types and metrics
prompts/
└── algorithm-design.md         # AI prompts used during development (8 prompts)
```

---

## Algorithm Approach

The reflow runs in a single forward pass over tasks sorted in dependency order.

### 1. Topological Sort (DAG)
Tasks are sorted using depth-first search on the `dependsOnTaskIds` graph. This guarantees that when we schedule a task, all its upstream dependencies have already been given their new end dates. Circular dependencies are detected during the DFS and throw a descriptive error.

### 2. Forward Scheduling Pass
For each task (in topological order):

1. **Dependency enforcement** — `earliestStart` is set to the maximum `endDate` of all upstream tasks. If an upstream task was delayed, this automatically cascades forward.

2. **Channel conflict resolution** — A `channelFreeAt` map tracks when each channel becomes available. If the channel is still occupied, `earliestStart` is pushed forward to `channelFreeAt`.

3. **Operating hours + blackout avoidance** — `calculateEndDate(earliestStart, durationMinutes, operatingHours, blackoutWindows)` computes the real end time by advancing the clock only during valid processing windows, pausing at channel close and skipping blackout periods.

4. **Regulatory hold protection** — Tasks with `isRegulatoryHold: true` are copied unchanged. Their original dates are used to update `channelFreeAt` so subsequent tasks respect them.

### 3. Change Tracking
After scheduling, each task's new dates are compared to the originals. Any task that moved records a `TaskChange` with the delta in minutes and a human-readable reason (upstream delay / channel busy / operating hours/blackout).

### 4. Final Validation
`validateSchedule()` runs against the completed schedule as a safety net, throwing a detailed error if any constraint is still violated.

### Constraint Checking Order
```
Dependencies → Channel Conflicts → Operating Hours → Blackout Windows
```

---

## Scenarios

| # | Scenario | What it demonstrates |
|---|---|---|
| 1 | **Delay Cascade** | Fund transfer arrives late → disbursement + reconciliation cascade; reconciliation spills past end-of-day to next morning |
| 2 | **Market Hours / Blackout** | Compliance screen pauses at 16:00 and resumes 08:00; fund transfer skips a 2-hour Fedwire maintenance window |
| 3 | **Channel Conflict** | Three tasks competing for the same channel at 09:00 are queued sequentially with zero overlap |
| 4 ★ | **Multi-Constraint** | Dependency chain + blackout + overnight boundary all hit simultaneously; `prepTimeMinutes` on the first task propagates through the chain |
| 5 ★ | **Impossible Schedule** | Extended blackout window forces a 90-min task 46+ hours into the future, producing SLA breach metrics and a fully-occupied utilization rate |

---

## Optimization Metrics

Every `ReflowResult` includes a `metrics` object with three categories:

### Channel Utilization
```
occupiedMinutes / operatingMinutesInWindow(earliest task start → latest task end)
```
Measures how densely packed a channel is, counting only the minutes the channel *could* have been working (inside operating hours, outside blackouts). Clamped to 1.0. Displayed as an ASCII bar chart in the runner.

### SLA Breach Detection
Compares each task's rescheduled `endDate` against the parent trade order's `settlementDate` (the T+1/T+2 deadline). Any task that finishes after the deadline is reported as a breach with `breachMinutes` showing how far past the deadline it lands. Results are sorted worst-breach-first.

> **Note:** Scenario 3 shows breaches because the channel-conflict JSON uses `settlementDate: T00:00:00Z` (midnight). In a real setup the deadline would be EOD. The breach detection logic is correct — the JSON date is intentionally conservative to demonstrate the feature.

### Critical Path Analysis (CPM)
Runs the Critical Path Method backward pass on the post-reflow DAG:
- **Forward pass** — already done by the reflow: each task's `endDate` is its Earliest Finish (EF).
- **Backward pass** — `LF(task) = min(LS of successors)`, propagated in reverse topological order from the sink node (project end).
- **Float** = `LF − EF`. Tasks with float ≤ 0 are marked `isCritical`.

Critical tasks are the ones where any further delay directly delays the overall settlement chain end.

### `prepTimeMinutes`
Tasks can carry an optional `prepTimeMinutes` field (system setup before actual processing begins). The scheduler adds it to `durationMinutes` so the channel is blocked for the full `prep + processing` window. The task's `endDate` reflects the total occupancy, so downstream dependency enforcement and channel queuing both automatically respect it.

---

## Key Design Decisions

### Why Luxon?
All date arithmetic is done with [Luxon](https://moment.github.io/luxon/) which has first-class UTC support and clean immutable APIs. Using native `Date` would make the operating-hour boundary logic significantly more error-prone.

### Why minute-stepping in `calculateEndDate`?
Processing time is tracked minute-by-minute rather than with interval arithmetic. This is simple, correct, and fast enough for typical settlement task durations (< 1 day = < 480 processing minutes). An `@upgrade` comment marks where interval arithmetic could replace it for performance on very long tasks.

### Why a single forward pass?
A single topological pass is O(n) and sufficient because:
- Dependencies form a DAG (cycles are rejected)
- Channel conflicts are resolved greedily — first task in topological order wins the slot
- This matches how real settlement desks operate (earliest dependency chain runs first)

A backtracking / constraint-satisfaction approach would find globally optimal schedules but would be significantly more complex and slower — not warranted for this problem size.

### Trade-offs
| Decision | Alternative | Why this approach |
|---|---|---|
| Greedy channel queuing | Backtracking / CSP | Simpler, O(n), sufficient for sequential settlement chains |
| Minute-stepping | Interval arithmetic | Easier to reason about, correct, fast enough |
| Single-pass scheduling | Multi-pass iterative relaxation | Dependencies are a DAG → one pass is always sufficient |
| Throw on violation | Return error result | Forces callers to handle failure explicitly; schedule is unusable if violated |

### Known Limitations
- **`isRegulatoryHold` tasks are not dependency-aware** — if a hold task overlaps a regular task on the same channel, it will cause a `CHANNEL_OVERLAP` violation. In production, hold tasks should be on dedicated channels or the reflow should detect and report this conflict explicitly.
- **Minute-stepping performance** — tasks longer than ~1 working day may be slow. See `@upgrade` comments in `date-utils.ts`.
- **No SLA breach detection** — tasks that are pushed past their trade order's `settlementDate` are rescheduled without warning. An `@upgrade` note marks where this could be added.
- **No prep time support** — `prepTimeMinutes` is defined in the types but not yet wired into `calculateEndDate`. See `@upgrade` comment in `types.ts`.