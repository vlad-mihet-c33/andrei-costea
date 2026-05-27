# Settlement Schedule Reflow — Implementation Tracker

## Overview
Build a settlement schedule reflow system in TypeScript that intelligently reschedules settlement tasks when disruptions occur, while respecting hard constraints (dependencies, channel conflicts, operating hours, blackout windows).

---

## 📦 Phase 0 — Project Setup ✅
- [x] Initialise TypeScript project (`npm init`, `tsconfig.json`)
- [x] Install dependencies: `luxon`, `typescript`, `ts-node`
- [x] Install dev dependencies: `@types/luxon`, `jest` or `vitest`, `@types/jest`
- [x] Create folder structure:
  ```
  src/
  ├── reflow/
  │   ├── reflow.service.ts       # Main algorithm
  │   ├── constraint-checker.ts  # Validation logic
  │   └── types.ts               # TypeScript types
  └── utils/
      └── date-utils.ts          # Date helpers (Luxon)
  data/
  ├── scenario-1-delay-cascade.json
  ├── scenario-2-market-hours-blackout.json
  └── scenario-3-channel-conflict.json
  prompts/                        # (Bonus) AI prompt docs
  ```

---

## 🏗️ Phase 1 — Data Types (`src/reflow/types.ts`) ✅
- [x] Define base `Document<T>` interface (`docId`, `docType`, `data`)
- [x] Define `SettlementTask` type:
  - `taskReference`, `tradeOrderId`, `settlementChannelId`
  - `startDate`, `endDate` (ISO 8601 UTC), `durationMinutes`
  - `isRegulatoryHold: boolean`
  - `dependsOnTaskIds: string[]`
  - `taskType`: `marginCheck | fundTransfer | disbursement | complianceScreen | reconciliation | regulatoryHold`
  - `prepTimeMinutes?: number` *(bonus)*
- [x] Define `SettlementChannel` type:
  - `name`
  - `operatingHours: Array<{ dayOfWeek: number; startHour: number; endHour: number }>`
  - `blackoutWindows: Array<{ startDate: string; endDate: string; reason?: string }>`
- [x] Define `TradeOrder` type:
  - `tradeOrderNumber`, `instrumentId`, `quantity`, `settlementDate`
- [x] Define `ReflowInput` type (`settlementTasks`, `settlementChannels`, `tradeOrders`)
- [x] Define `ReflowResult` type (`updatedTasks`, `changes`, `explanation`)
- [x] Define `TaskChange` type (`taskId`, `oldStart`, `newStart`, `oldEnd`, `newEnd`, `reason`)

---

## 🗓️ Phase 2 — Date Utilities (`src/utils/date-utils.ts`) ✅
- [x] `isWithinOperatingHours(date, operatingHours)` — checks if a moment falls in an operating window
- [x] `nextOperatingWindowStart(date, operatingHours)` — finds next valid operating start after a gap
- [x] `calculateEndDate(startDate, durationMinutes, operatingHours, blackoutWindows)` — **core helper**: advances clock only during valid operating time, pausing for off-hours and blackouts
- [x] All dates handled in UTC

---

## ⚙️ Phase 3 — Constraint Checker (`src/reflow/constraint-checker.ts`) ✅
- [x] `checkDependencies(tasks)` — verify all `dependsOnTaskIds` resolve to known tasks
- [x] `checkNoChannelOverlaps(tasks)` — verify no two tasks on the same channel overlap in time
- [x] `checkOperatingHours(task, channel)` — verify task runs only within channel's operating hours
- [x] `checkBlackoutWindows(task, channel)` — verify task does not overlap any blackout window
- [x] `checkRegulatoryHolds(original, updated)` — verify `isRegulatoryHold` tasks were not moved
- [x] `validateSchedule(input)` — runs all checks, returns list of violations

---

## 🔁 Phase 4 — Reflow Algorithm (`src/reflow/reflow.service.ts`) ✅
Implement incrementally in this order:

- [x] **Step 1** — Topological sort of tasks via DAG on `dependsOnTaskIds` (detect cycles, throw on circular deps)
- [x] **Step 2** — Basic reflow: assign start times ignoring operating hours (baseline pass)
- [x] **Step 3** — Dependency enforcement: each task starts only after ALL upstream tasks complete
- [x] **Step 4** — Channel conflict resolution: queue tasks on the same channel, no overlaps
- [x] **Step 5** — Operating hours enforcement: use `calculateEndDate` to compute real end times
- [x] **Step 6** — Blackout window avoidance: skip blocked windows when computing end dates
- [x] **Step 7** — Regulatory hold protection: never reschedule tasks with `isRegulatoryHold: true`
- [x] **Step 8** — Change tracking: record what moved, by how much, and why for each task
- [x] **Step 9** — Impossible schedule detection: throw descriptive error when constraints cannot be satisfied

---

## 📊 Phase 5 — Sample Data (`data/`) ✅
- [x] **Scenario 1 — Delay Cascade**: fund transfer delayed → all downstream tasks (margin check, disbursement, reconciliation) shift
- [x] **Scenario 2 — Market Hours / Blackout**: task spans end-of-day boundary OR conflicts with a Fedwire maintenance blackout
- [x] **Scenario 3 — Channel Conflict**: multiple tasks compete for the same channel simultaneously → queued behind each other
- [ ] *(Bonus)* **Scenario 4 — Multi-constraint**: dependencies + blackout + market hours all interact at once
- [ ] *(Bonus)* **Scenario 5 — Impossible schedule**: upstream chain makes T+2 deadline impossible → error thrown with explanation

---

## ✅ Phase 6 — Testing *(Bonus, highly valued)* ✅
- [x] Set up Jest or Vitest with `ts-jest` / `vitest`
- [x] Test: dependency chain correctly shifts all downstream tasks
- [x] Test: task spanning an operating window boundary correctly pauses and resumes
- [x] Test: channel conflict resolves without overlaps
- [x] Test: blackout window is correctly skipped
- [x] Test: regulatory hold task is NOT moved
- [x] Test: circular dependency detection throws an error
- [x] Test: impossible schedule detection throws a descriptive error

---

## 📚 Phase 7 — Documentation & Repo ✅
- [x] `README.md`: setup instructions, how to run, high-level algorithm explanation
- [x] Code comments on key logic (especially `calculateEndDate` and the reflow loop)
- [x] Tag incomplete/future work with `@upgrade` comments in code
- [ ] Clean git history with meaningful, feature-scoped commit messages
- [x] *(Bonus)* `prompts/algorithm-design.md` — document AI prompts used

---

## 🎥 Phase 8 — Demo Video
- [ ] Record 5–10 min Loom video
- [ ] Show both required scenarios running with console output
- [ ] Walk through the algorithm approach

---

## 🏆 Bonus Features (if time allows)
- [ ] `prepTimeMinutes` support on `SettlementTask` (counts as working time within operating hours)
- [ ] Optimization metrics: total delay introduced `Σ(new_end - old_end)`, tasks affected count, channel utilisation, SLA breach detection
- [ ] Enhanced README: trade-offs considered, known limitations

---

## Evaluation Weights (for prioritisation)
| Area | Weight |
|---|---|
| Constraint satisfaction (no overlaps, deps, hours, blackouts) | 40% |
| Valid schedule generation (correct dates, boundary handling) | 30% |
| Required scenarios demonstrated | 10% |
| Code quality & design | 10% |
| Algorithm design | 5% |
| Communication / docs | 5% |
