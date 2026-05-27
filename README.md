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
├── index.ts                    # Demo runner — exercises all scenarios
├── reflow/
│   ├── types.ts                # All TypeScript types (Document, SettlementTask, etc.)
│   ├── reflow.service.ts       # Main reflow algorithm (ReflowService)
│   └── constraint-checker.ts  # Post-reflow validation (ConstraintViolation checks)
└── utils/
    └── date-utils.ts           # Luxon-based date helpers (calculateEndDate, etc.)
data/
├── scenario-1-delay-cascade.json
├── scenario-2-market-hours-blackout.json
└── scenario-3-channel-conflict.json
tests/
└── reflow.test.ts              # 8 Vitest tests covering all constraint types
prompts/
└── algorithm-design.md         # AI prompts used during development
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