#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { NightShiftOrchestrator } from "./orchestrator.js";
import { computeReportStats } from "../report/template.js";

async function main(): Promise<void> {
  const command = process.argv[2] ?? "run";
  const cfg = loadConfig();
  const orchestrator = new NightShiftOrchestrator({ cfg });

  const onSignal = (sig: NodeJS.Signals) => {
    orchestrator.logger.warn("ORCHESTRATOR", `Received ${sig}; requesting graceful shutdown after current step.`);
    orchestrator.requestShutdown();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  switch (command) {
    case "run":
      await orchestrator.runNightShift();
      break;
    case "cycle":
      await orchestrator.runNightShift({ maxCycles: 1 });
      break;
    case "resume": {
      await orchestrator.startupResumeCheck();
      const resumable = orchestrator.ledger.getResumableIssues();
      for (const issue of resumable) {
        await orchestrator.processIssueToCompletion(issue.key);
      }
      await orchestrator.generateReportOnly(false);
      orchestrator.ledger.markProcessStop("resume completed");
      break;
    }
    case "report":
      await orchestrator.generateReportOnly(process.argv.includes("--notify"));
      break;
    case "status": {
      const stats = computeReportStats(orchestrator.ledger.snapshot);
      console.log(JSON.stringify({ runId: orchestrator.ledger.snapshot.runId, ...stats }, null, 2));
      break;
    }
    default:
      console.error(`Unknown command: ${command}. Expected one of: run, cycle, resume, report, status`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error("Fatal Night Shift error:", err);
  process.exit(1);
});
