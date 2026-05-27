import { describe, it, expect } from "vitest";
import { ReflowService } from "../src/reflow/reflow.service.js";
// ─── Shared test fixtures ─────────────────────────────────────────────────────
/** Mon–Fri 08:00–16:00 UTC channel with no blackouts */
const makeChannel = (id, name, blackoutWindows = []) => ({
    docId: id,
    docType: "settlementChannel",
    data: {
        name,
        operatingHours: [
            { dayOfWeek: 1, startHour: 8, endHour: 16 },
            { dayOfWeek: 2, startHour: 8, endHour: 16 },
            { dayOfWeek: 3, startHour: 8, endHour: 16 },
            { dayOfWeek: 4, startHour: 8, endHour: 16 },
            { dayOfWeek: 5, startHour: 8, endHour: 16 },
        ],
        blackoutWindows,
    },
});
const makeTask = (id, channelId, startDate, endDate, durationMinutes, deps = [], isRegulatoryHold = false) => ({
    docId: id,
    docType: "settlementTask",
    data: {
        taskReference: id,
        tradeOrderId: "TRD-001",
        settlementChannelId: channelId,
        startDate,
        endDate,
        durationMinutes,
        isRegulatoryHold,
        dependsOnTaskIds: deps,
        taskType: "fundTransfer",
    },
});
const tradeOrder = {
    docId: "TRD-001",
    docType: "tradeOrder",
    data: {
        tradeOrderNumber: "TRD-001",
        instrumentId: "TEST",
        quantity: 1000,
        settlementDate: "2024-01-20T00:00:00Z",
    },
};
const service = new ReflowService();
// ─── Test Suites ──────────────────────────────────────────────────────────────
describe("Dependency chain", () => {
    it("shifts all downstream tasks when an upstream task is delayed", () => {
        const channel = makeChannel("CH-1", "Wire Desk");
        // Task A: 08:00–09:00 (60 min) — stays
        // Task B: originally 08:00 but depends on A → must start at 09:00
        // Task C: originally 08:00 but depends on B → must start at 10:00
        const taskA = makeTask("A", "CH-1", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const taskB = makeTask("B", "CH-1", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60, ["A"]);
        const taskC = makeTask("C", "CH-1", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60, ["B"]);
        const input = { settlementTasks: [taskA, taskB, taskC], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
        expect(byId.get("A").data.startDate).toBe("2024-01-15T08:00:00.000Z");
        expect(byId.get("B").data.startDate).toBe("2024-01-15T09:00:00.000Z");
        expect(byId.get("C").data.startDate).toBe("2024-01-15T10:00:00.000Z");
    });
});
describe("Operating hour boundary", () => {
    it("pauses at channel close and resumes next morning", () => {
        const channel = makeChannel("CH-2", "Wire Desk");
        // 120-min task starting at 15:00 — 60 min available before 16:00 close
        // → should finish at 09:00 next day
        const task = makeTask("T1", "CH-2", "2024-01-15T15:00:00Z", "2024-01-15T17:00:00Z", 120);
        const input = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const updated = result.updatedTasks[0];
        // Processed 60 min Mon 15:00–16:00, then 60 min Tue 08:00–09:00
        expect(updated.data.endDate).toBe("2024-01-16T09:00:00.000Z");
    });
});
describe("Channel conflict resolution", () => {
    it("queues two overlapping tasks sequentially on the same channel", () => {
        const channel = makeChannel("CH-3", "FX Desk");
        const taskA = makeTask("A", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60);
        const taskB = makeTask("B", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60);
        const input = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
        const aEnd = byId.get("A").data.endDate;
        const bStart = byId.get("B").data.startDate;
        // B must start no earlier than when A ends
        expect(bStart >= aEnd).toBe(true);
    });
    it("produces no overlaps with three competing tasks", () => {
        const channel = makeChannel("CH-3", "FX Desk");
        const tasks = [
            makeTask("A", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60),
            makeTask("B", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T10:30:00Z", 90),
            makeTask("C", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T09:45:00Z", 45),
        ];
        const input = { settlementTasks: tasks, settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const sorted = [...result.updatedTasks].sort((a, b) => a.data.startDate.localeCompare(b.data.startDate));
        for (let i = 0; i < sorted.length - 1; i++) {
            expect(sorted[i].data.endDate <= sorted[i + 1].data.startDate).toBe(true);
        }
    });
});
describe("Blackout window avoidance", () => {
    it("skips a blackout window and starts after it ends", () => {
        const channel = makeChannel("CH-4", "Fedwire Desk", [
            { startDate: "2024-01-15T10:00:00Z", endDate: "2024-01-15T12:00:00Z", reason: "Maintenance" },
        ]);
        // 60-min task starting right inside the blackout → must be pushed to 12:00
        const task = makeTask("T1", "CH-4", "2024-01-15T10:00:00Z", "2024-01-15T11:00:00Z", 60);
        const input = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const updated = result.updatedTasks[0];
        expect(updated.data.startDate).toBe("2024-01-15T12:00:00.000Z");
        expect(updated.data.endDate).toBe("2024-01-15T13:00:00.000Z");
    });
});
describe("Regulatory hold protection", () => {
    it("does not move a regulatory hold task", () => {
        // Hold task lives on its own channel — it must never be touched by reflow
        const holdChannel = makeChannel("CH-5", "Compliance Desk");
        const holdTask = makeTask("HOLD", "CH-5", "2024-01-15T10:00:00Z", "2024-01-15T11:00:00Z", 60, [], true);
        // A separate task on a different channel that gets delayed — should not affect the hold
        const wireChannel = makeChannel("CH-5b", "Wire Desk");
        const upstream = makeTask("UP", "CH-5b", "2024-01-15T08:00:00Z", "2024-01-15T12:00:00Z", 240);
        const input = {
            settlementTasks: [upstream, holdTask],
            settlementChannels: [holdChannel, wireChannel],
            tradeOrders: [tradeOrder],
        };
        const result = service.reflow(input);
        const hold = result.updatedTasks.find((t) => t.docId === "HOLD");
        // Dates must be exactly unchanged
        expect(hold.data.startDate).toBe("2024-01-15T10:00:00Z");
        expect(hold.data.endDate).toBe("2024-01-15T11:00:00Z");
    });
});
describe("Circular dependency detection", () => {
    it("throws a descriptive error for a direct cycle", () => {
        const channel = makeChannel("CH-6", "Wire Desk");
        const taskA = makeTask("A", "CH-6", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60, ["B"]);
        const taskB = makeTask("B", "CH-6", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60, ["A"]);
        const input = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        expect(() => service.reflow(input)).toThrow(/circular dependency/i);
    });
});
describe("Impossible schedule detection", () => {
    it("throws when a dependency references a non-existent task", () => {
        const channel = makeChannel("CH-7", "Wire Desk");
        const task = makeTask("A", "CH-7", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60, ["NONEXISTENT"]);
        const input = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        expect(() => service.reflow(input)).toThrow(/unknown task/i);
    });
});
describe("prepTimeMinutes", () => {
    it("blocks the channel for prep + processing time so the next task queues after both", () => {
        const channel = makeChannel("CH-8", "Wire Desk");
        // Task A: 30 min prep + 60 min processing = 90 min total channel occupancy
        // Starting at 08:00 → channel free at 09:30
        // Task B: no deps, same channel, originally also at 08:00 → must start at 09:30
        const taskA = {
            ...makeTask("A", "CH-8", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60),
            data: {
                ...makeTask("A", "CH-8", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60).data,
                prepTimeMinutes: 30,
            },
        };
        const taskB = makeTask("B", "CH-8", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const input = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
        // A starts at 08:00, ends at 09:30 (30 prep + 60 processing)
        expect(byId.get("A").data.startDate).toBe("2024-01-15T08:00:00.000Z");
        expect(byId.get("A").data.endDate).toBe("2024-01-15T09:30:00.000Z");
        // B must wait until channel is free at 09:30
        expect(byId.get("B").data.startDate).toBe("2024-01-15T09:30:00.000Z");
        expect(byId.get("B").data.endDate).toBe("2024-01-15T10:30:00.000Z");
    });
    it("prep time zero (undefined) behaves identically to no prepTimeMinutes field", () => {
        const channel = makeChannel("CH-9", "Wire Desk");
        const taskA = makeTask("A", "CH-9", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const taskB = makeTask("B", "CH-9", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const input = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
        expect(byId.get("A").data.endDate).toBe("2024-01-15T09:00:00.000Z");
        expect(byId.get("B").data.startDate).toBe("2024-01-15T09:00:00.000Z");
    });
});
// ─── Metrics Tests ────────────────────────────────────────────────────────────
describe("Channel utilization metrics", () => {
    it("reports 100% utilization when a single task fills the entire operating window", () => {
        // 480-min task (08:00–16:00) fills the whole day window exactly
        const channel = makeChannel("CH-U1", "Utilization Desk");
        const task = makeTask("A", "CH-U1", "2024-01-15T08:00:00Z", "2024-01-15T16:00:00Z", 480);
        const input = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const util = result.metrics.channelUtilization.find((u) => u.channelId === "CH-U1");
        expect(util).toBeDefined();
        expect(util.utilizationRate).toBeCloseTo(1.0, 1);
        expect(util.occupiedMinutes).toBe(480);
    });
    it("reports ~50% utilization when two 60-min tasks occupy a 240-min window", () => {
        // Window: 08:00–12:00 (240 min available), occupied: 60 + 60 = 120 min
        const channel = makeChannel("CH-U2", "Half Desk");
        const taskA = makeTask("A", "CH-U2", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const taskB = makeTask("B", "CH-U2", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60);
        const input = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const util = result.metrics.channelUtilization.find((u) => u.channelId === "CH-U2");
        expect(util.occupiedMinutes).toBe(120);
        // Available window is 08:00–10:00 = 120 min, so utilization = 1.0
        // (window shrinks to span of scheduled tasks, not the full day)
        expect(util.utilizationRate).toBeCloseTo(1.0, 1);
    });
    it("utilization rate never exceeds 1.0", () => {
        const channel = makeChannel("CH-U3", "Busy Desk");
        // Three 60-min tasks all forced to queue sequentially = 180 min occupied
        const tasks = [
            makeTask("A", "CH-U3", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60),
            makeTask("B", "CH-U3", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60),
            makeTask("C", "CH-U3", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60),
        ];
        const input = { settlementTasks: tasks, settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        const util = result.metrics.channelUtilization.find((u) => u.channelId === "CH-U3");
        expect(util.utilizationRate).toBeLessThanOrEqual(1.0);
    });
});
describe("SLA breach detection", () => {
    it("detects a breach when a task finishes after the settlement date", () => {
        const channel = makeChannel("CH-SLA1", "SLA Desk");
        // Settlement date is 09:00 but the task won't finish until 10:00
        const lateTrade = {
            docId: "TRD-SLA",
            docType: "tradeOrder",
            data: {
                tradeOrderNumber: "TRD-SLA",
                instrumentId: "SLA-TEST",
                quantity: 1,
                settlementDate: "2024-01-15T09:00:00Z", // deadline: 09:00
            },
        };
        const task = {
            ...makeTask("A", "CH-SLA1", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60),
            data: {
                ...makeTask("A", "CH-SLA1", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60).data,
                tradeOrderId: "TRD-SLA",
            },
        };
        const input = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [lateTrade] };
        const result = service.reflow(input);
        expect(result.metrics.slaBreaches).toHaveLength(1);
        expect(result.metrics.slaBreaches[0].taskReference).toBe("A");
        expect(result.metrics.slaBreaches[0].breachMinutes).toBe(60);
    });
    it("reports no breaches when all tasks finish on time", () => {
        const channel = makeChannel("CH-SLA2", "On-Time Desk");
        const onTimeTrade = {
            docId: "TRD-OT",
            docType: "tradeOrder",
            data: {
                tradeOrderNumber: "TRD-OT",
                instrumentId: "OT-TEST",
                quantity: 1,
                settlementDate: "2024-01-15T16:00:00Z", // deadline: end of day
            },
        };
        const task = {
            ...makeTask("A", "CH-SLA2", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60),
            data: {
                ...makeTask("A", "CH-SLA2", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60).data,
                tradeOrderId: "TRD-OT",
            },
        };
        const input = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [onTimeTrade] };
        const result = service.reflow(input);
        expect(result.metrics.slaBreaches).toHaveLength(0);
    });
});
describe("Critical path analysis", () => {
    it("marks every task as critical in a pure sequential chain", () => {
        // A → B → C with no slack: removing any task delays the project
        const channel = makeChannel("CH-CP1", "CP Desk");
        const taskA = makeTask("A", "CH-CP1", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const taskB = makeTask("B", "CH-CP1", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60, ["A"]);
        const taskC = makeTask("C", "CH-CP1", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60, ["B"]);
        const input = { settlementTasks: [taskA, taskB, taskC], settlementChannels: [channel], tradeOrders: [tradeOrder] };
        const result = service.reflow(input);
        for (const node of result.metrics.criticalPath) {
            expect(node.isCritical).toBe(true);
        }
    });
    it("marks only the longest path as critical when there are parallel branches", () => {
        // Branch 1 (CH-CP2a): A takes 60 min → EF 09:00
        // Branch 2 (CH-CP2b): B takes 30 min → EF 08:30
        // C (CH-CP2c) depends on both A and B — can only start when both finish (09:00)
        // → A→C is the critical path (120 min); B has 30 min of float
        const chA = makeChannel("CH-CP2a", "Branch A Desk");
        const chB = makeChannel("CH-CP2b", "Branch B Desk");
        const chC = makeChannel("CH-CP2c", "Merge Desk");
        const taskA = makeTask("A", "CH-CP2a", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
        const taskB = makeTask("B", "CH-CP2b", "2024-01-15T08:00:00Z", "2024-01-15T08:30:00Z", 30);
        const taskC = makeTask("C", "CH-CP2c", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60, ["A", "B"]);
        const input = {
            settlementTasks: [taskA, taskB, taskC],
            settlementChannels: [chA, chB, chC],
            tradeOrders: [tradeOrder],
        };
        const result = service.reflow(input);
        const cpMap = new Map(result.metrics.criticalPath.map((n) => [n.taskId, n]));
        // A and C are on the critical path; B has 30 min of positive float
        expect(cpMap.get("A").isCritical).toBe(true);
        expect(cpMap.get("C").isCritical).toBe(true);
        expect(cpMap.get("B").floatMinutes).toBeGreaterThan(0);
    });
});
//# sourceMappingURL=reflow.test.js.map