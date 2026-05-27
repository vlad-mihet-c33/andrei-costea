import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { ReflowService } from "./reflow/reflow.service.js";
import type { ReflowInput } from "./reflow/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const scenarios = [
  { file: "scenario-1-delay-cascade.json",        label: "Scenario 1 — Delay Cascade" },
  { file: "scenario-2-market-hours-blackout.json", label: "Scenario 2 — Market Hours / Blackout" },
  { file: "scenario-3-channel-conflict.json",      label: "Scenario 3 — Channel Conflict" },
  { file: "scenario-4-multi-constraint.json",      label: "Scenario 4 — Multi-Constraint (Bonus)" },
  { file: "scenario-5-impossible-schedule.json",   label: "Scenario 5 — Impossible Schedule (Bonus)" },
];

const service = new ReflowService();

for (const { file, label } of scenarios) {
  console.log("\n" + "=".repeat(70));
  console.log(`  ${label}`);
  console.log("=".repeat(70));

  const raw = readFileSync(join(__dirname, "../data", file), "utf-8");
  const input = JSON.parse(raw) as ReflowInput & { description: string };

  console.log(`\nDescription: ${input.description}\n`);

  try {
    const result = service.reflow(input);

    console.log("── Explanation ──────────────────────────────────────────────────────");
    console.log(result.explanation);

    if (result.changes.length > 0) {
      console.log("\n── Changes ──────────────────────────────────────────────────────────");
      for (const c of result.changes) {
        console.log(`\n  Task: ${c.taskReference}`);
        console.log(`    Old: ${c.oldStartDate}  →  ${c.oldEndDate}`);
        console.log(`    New: ${c.newStartDate}  →  ${c.newEndDate}`);
        console.log(`    Δ  : +${c.deltaMinutes} min`);
        console.log(`    Why: ${c.reason}`);
      }
    }

    console.log("\n── Updated Schedule ─────────────────────────────────────────────────");
    for (const t of result.updatedTasks) {
      console.log(
        `  [${t.data.taskType.padEnd(16)}] ${t.data.taskReference.padEnd(20)} ` +
        `${t.data.startDate}  →  ${t.data.endDate}` +
        (t.data.isRegulatoryHold ? "  🔒 HOLD" : "") +
        (t.data.prepTimeMinutes ? `  ⏱ +${t.data.prepTimeMinutes}m prep` : "")
      );
    }

    // ── Optimization metrics ──────────────────────────────────────────────────
    const { metrics } = result;

    console.log("\n── Optimization Metrics ─────────────────────────────────────────────");
    console.log(`  Total delay introduced : ${metrics.totalDelayMinutes} min`);
    console.log(`  Tasks affected         : ${metrics.tasksAffected} / ${result.updatedTasks.length}`);
    console.log(`  Tasks unchanged        : ${result.updatedTasks.length - metrics.tasksAffected} / ${result.updatedTasks.length}`);

    console.log("\n── Channel Utilization ──────────────────────────────────────────────");
    for (const ch of metrics.channelUtilization) {
      const pct = (ch.utilizationRate * 100).toFixed(1).padStart(5);
      const bar = "█".repeat(Math.round(ch.utilizationRate * 20)).padEnd(20, "░");
      console.log(
        `  ${ch.channelId.padEnd(12)} ${bar} ${pct}%` +
        `  (${ch.occupiedMinutes} / ${ch.availableMinutes} min)  ${ch.channelName}`
      );
    }

    if (metrics.slaBreaches.length === 0) {
      console.log("\n── SLA Breaches ─────────────────────────────────────────────────────");
      console.log("  ✅  No SLA breaches — all tasks finish within settlement date.");
    } else {
      console.log(`\n── SLA Breaches (${metrics.slaBreaches.length}) ──────────────────────────────────────────────`);
      for (const b of metrics.slaBreaches) {
        console.log(
          `  ⚠️  ${b.taskReference.padEnd(20)} +${b.breachMinutes} min past settlement ` +
          `(due ${b.settlementDate}, ends ${b.newEndDate})`
        );
      }
    }

    console.log("\n── Critical Path ────────────────────────────────────────────────────");
    for (const node of metrics.criticalPath) {
      const flag = node.isCritical ? "🔴 CRITICAL" : `   float +${node.floatMinutes}m`;
      console.log(`  ${flag.padEnd(18)} ${node.taskReference.padEnd(20)} EF ${node.earliestFinish}`);
    }
  } catch (err) {
    console.error(`\n❌ Reflow failed: ${(err as Error).message}`);
  }
}

console.log("\n" + "=".repeat(70) + "\n");
