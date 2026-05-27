import { describe, it, expect } from "vitest";
import { ReflowService } from "../src/reflow/reflow.service.js";
import type { ReflowInput, SettlementChannel, SettlementTask, TradeOrder } from "../src/reflow/types.js";

// ─── Shared test fixtures ─────────────────────────────────────────────────────

/** Mon–Fri 08:00–16:00 UTC channel with no blackouts */
const makeChannel = (id: string, name: string, blackoutWindows: SettlementChannel["data"]["blackoutWindows"] = []): SettlementChannel => ({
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

const makeTask = (
  id: string,
  channelId: string,
  startDate: string,
  endDate: string,
  durationMinutes: number,
  deps: string[] = [],
  isRegulatoryHold = false
): SettlementTask => ({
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

const tradeOrder: TradeOrder = {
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

    const input: ReflowInput = { settlementTasks: [taskA, taskB, taskC], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
    expect(byId.get("A")!.data.startDate).toBe("2024-01-15T08:00:00.000Z");
    expect(byId.get("B")!.data.startDate).toBe("2024-01-15T09:00:00.000Z");
    expect(byId.get("C")!.data.startDate).toBe("2024-01-15T10:00:00.000Z");
  });
});

describe("Operating hour boundary", () => {
  it("pauses at channel close and resumes next morning", () => {
    const channel = makeChannel("CH-2", "Wire Desk");
    // 120-min task starting at 15:00 — 60 min available before 16:00 close
    // → should finish at 09:00 next day
    const task = makeTask("T1", "CH-2", "2024-01-15T15:00:00Z", "2024-01-15T17:00:00Z", 120);

    const input: ReflowInput = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const updated = result.updatedTasks[0]!;
    // Processed 60 min Mon 15:00–16:00, then 60 min Tue 08:00–09:00
    expect(updated.data.endDate).toBe("2024-01-16T09:00:00.000Z");
  });
});

describe("Channel conflict resolution", () => {
  it("queues two overlapping tasks sequentially on the same channel", () => {
    const channel = makeChannel("CH-3", "FX Desk");
    const taskA = makeTask("A", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60);
    const taskB = makeTask("B", "CH-3", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60);

    const input: ReflowInput = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
    const aEnd = byId.get("A")!.data.endDate;
    const bStart = byId.get("B")!.data.startDate;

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

    const input: ReflowInput = { settlementTasks: tasks, settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const sorted = [...result.updatedTasks].sort((a, b) =>
      a.data.startDate.localeCompare(b.data.startDate)
    );

    for (let i = 0; i < sorted.length - 1; i++) {
      expect(sorted[i]!.data.endDate <= sorted[i + 1]!.data.startDate).toBe(true);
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

    const input: ReflowInput = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const updated = result.updatedTasks[0]!;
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

    const input: ReflowInput = {
      settlementTasks: [upstream, holdTask],
      settlementChannels: [holdChannel, wireChannel],
      tradeOrders: [tradeOrder],
    };
    const result = service.reflow(input);

    const hold = result.updatedTasks.find((t) => t.docId === "HOLD")!;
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

    const input: ReflowInput = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    expect(() => service.reflow(input)).toThrow(/circular dependency/i);
  });
});

describe("Impossible schedule detection", () => {
  it("throws when a dependency references a non-existent task", () => {
    const channel = makeChannel("CH-7", "Wire Desk");
    const task = makeTask("A", "CH-7", "2024-01-15T09:00:00Z", "2024-01-15T10:00:00Z", 60, ["NONEXISTENT"]);

    const input: ReflowInput = { settlementTasks: [task], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    expect(() => service.reflow(input)).toThrow(/unknown task/i);
  });
});

describe("prepTimeMinutes", () => {
  it("blocks the channel for prep + processing time so the next task queues after both", () => {
    const channel = makeChannel("CH-8", "Wire Desk");
    // Task A: 30 min prep + 60 min processing = 90 min total channel occupancy
    // Starting at 08:00 → channel free at 09:30
    // Task B: no deps, same channel, originally also at 08:00 → must start at 09:30
    const taskA: SettlementTask = {
      ...makeTask("A", "CH-8", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60),
      data: {
        ...makeTask("A", "CH-8", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60).data,
        prepTimeMinutes: 30,
      },
    };
    const taskB = makeTask("B", "CH-8", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);

    const input: ReflowInput = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
    // A starts at 08:00, ends at 09:30 (30 prep + 60 processing)
    expect(byId.get("A")!.data.startDate).toBe("2024-01-15T08:00:00.000Z");
    expect(byId.get("A")!.data.endDate).toBe("2024-01-15T09:30:00.000Z");
    // B must wait until channel is free at 09:30
    expect(byId.get("B")!.data.startDate).toBe("2024-01-15T09:30:00.000Z");
    expect(byId.get("B")!.data.endDate).toBe("2024-01-15T10:30:00.000Z");
  });

  it("prep time zero (undefined) behaves identically to no prepTimeMinutes field", () => {
    const channel = makeChannel("CH-9", "Wire Desk");
    const taskA = makeTask("A", "CH-9", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);
    const taskB = makeTask("B", "CH-9", "2024-01-15T08:00:00Z", "2024-01-15T09:00:00Z", 60);

    const input: ReflowInput = { settlementTasks: [taskA, taskB], settlementChannels: [channel], tradeOrders: [tradeOrder] };
    const result = service.reflow(input);

    const byId = new Map(result.updatedTasks.map((t) => [t.docId, t]));
    expect(byId.get("A")!.data.endDate).toBe("2024-01-15T09:00:00.000Z");
    expect(byId.get("B")!.data.startDate).toBe("2024-01-15T09:00:00.000Z");
  });
});
