import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { ReflowService } from "./reflow/reflow.service.js";
import type { ReflowInput } from "./reflow/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const scenarios = [
  { file: "scenario-1-delay-cascade.json",       label: "Scenario 1 — Delay Cascade" },
  { file: "scenario-2-market-hours-blackout.json", label: "Scenario 2 — Market Hours / Blackout" },
  { file: "scenario-3-channel-conflict.json",     label: "Scenario 3 — Channel Conflict" },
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
        (t.data.isRegulatoryHold ? "  🔒 HOLD" : "")
      );
    }
  } catch (err) {
    console.error(`\n❌ Reflow failed: ${(err as Error).message}`);
  }
}

console.log("\n" + "=".repeat(70) + "\n");
