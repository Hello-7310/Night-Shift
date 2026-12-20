import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LedgerData } from "../crew/types.js";
import { computeReportStats, renderHtmlDashboard, type ReportStats } from "./template.js";

export interface GeneratedReport {
  markdownPath: string;
  htmlPath: string;
  latestHtmlPath: string;
  markdown: string;
  notificationTitle: string;
  notificationBody: string;
  stats: ReportStats;
}

export function renderMarkdownReport(
  ledger: LedgerData,
  stats: ReportStats,
  logFilePath: string,
): string {
  const issues = Object.values(ledger.issues);
  const fixed = issues.filter((i) => i.state === "DONE" || i.state === "GATE_PASSED");
  const needsHuman = issues.filter((i) => i.state === "NEEDS_HUMAN" || i.state === "FAILED");
  const skipped = issues.filter((i) => i.state === "SKIPPED");
  const crashEvents = ledger.events.filter(
    (e) => e.type === "PROCESS_CRASH_DETECTED" || e.type === "PROCESS_RESUME",
  );

  const lines: string[] = [
    `# Night Shift Morning Report`,
    ``,
    `- **Run ID:** \`${ledger.runId}\``,
    `- **Project:** \`${ledger.projectKey || "unconfigured"}\``,
    `- **Window:** ${ledger.startedAt} → ${ledger.updatedAt} (${stats.durationLabel})`,
    `- **SonarQube Gate (\`main\`):** **${stats.mainGateStatus}**`,
    `- **Cycles Completed:** ${stats.cyclesCompleted}`,
    `- **Budget Used:** ${stats.llmCalls}/${stats.maxLlmCalls} calls, $${stats.estimatedCostUsd.toFixed(4)} / $${stats.maxEstimatedCostUsd.toFixed(2)}`,
    `- **Crash / Resume Events:** ${stats.crashesDetected} crash(es), ${stats.resumesCount} resume(s)`,
    ``,
    `## Summary`,
    ``,
    stats.prOpenedCount > 0
      ? `Good morning! While you slept, the crew opened **${stats.prOpenedCount}** verified PR(s) with green quality gates — zero auto-merges.`
      : `Good morning! Honest tally: no PRs were opened in this run (see details below).`,
    ``,
    `## Fixed / Verified (${fixed.length})`,
    ``,
  ];

  if (fixed.length === 0) {
    lines.push(`- None in this run.`);
  } else {
    for (const i of fixed) {
      const prLabel = i.prUrl ? `[PR #${i.prNumber}](${i.prUrl})` : i.prNumber ? `PR #${i.prNumber}` : "(local/dry-run)";
      lines.push(`- **${i.key}** \`${i.rule}\` (${i.filePath}) — ${prLabel} — gate: **${i.lastGateStatus?.status ?? "OK"}**`);
    }
  }

  lines.push(``, `## Needs You / Failures (${needsHuman.length})`, ``);
  if (needsHuman.length === 0) {
    lines.push(`- Nothing failed or escalated overnight.`);
  } else {
    for (const i of needsHuman) {
      lines.push(`- **${i.key}** [${i.state}] \`${i.rule}\` (${i.filePath}) — ${i.failureReason ?? i.lastFeedback ?? "Check trace"}`);
    }
  }

  lines.push(``, `## Skipped (${skipped.length})`, ``);
  if (skipped.length === 0) {
    lines.push(`- None skipped.`);
  } else {
    for (const i of skipped) {
      lines.push(`- **${i.key}** \`${i.rule}\` (${i.filePath}) — ${i.skipReason ?? "Policy filter"}`);
    }
  }

  lines.push(``, `## Crash & Resume Log (${crashEvents.length})`, ``);
  if (crashEvents.length === 0) {
    lines.push(`- Smooth sailing — no crashes detected.`);
  } else {
    for (const ev of crashEvents) {
      lines.push(`- \`${ev.timestamp}\` **${ev.type}**: ${ev.message}`);
    }
  }

  lines.push(``, `## Needs you: PRs to review`, ``);
  const prs = issues.filter((i) => i.prNumber !== null);
  if (prs.length === 0) {
    lines.push(`- No PRs awaiting review.`);
  } else {
    for (const i of prs) {
      lines.push(`- Needs you: PR #${i.prNumber}${i.prUrl ? ` (${i.prUrl})` : ""} — \`${i.rule}\``);
    }
  }

  lines.push(``, `---`, `Full timestamped log: \`${logFilePath}\``);
  return `${lines.join("\n")}\n`;
}

export function generateMorningReport(options: {
  ledger: LedgerData;
  reportDir: string;
  logFilePath: string;
  date?: Date;
}): GeneratedReport {
  mkdirSync(options.reportDir, { recursive: true });
  const dateStr = (options.date ?? new Date()).toISOString().slice(0, 10);
  const stats = computeReportStats(options.ledger);
  const markdown = renderMarkdownReport(options.ledger, stats, options.logFilePath);
  const html = renderHtmlDashboard(options.ledger, stats, options.logFilePath);

  const markdownPath = join(options.reportDir, `morning-report-${dateStr}.md`);
  const htmlPath = join(options.reportDir, `dashboard-${dateStr}.html`);
  const latestHtmlPath = join(options.reportDir, "latest.html");

  writeFileSync(markdownPath, markdown, "utf8");
  writeFileSync(htmlPath, html, "utf8");
  writeFileSync(latestHtmlPath, html, "utf8");

  const prs = Object.values(options.ledger.issues).filter((i) => i.prNumber !== null);
  const needsLine =
    prs.length > 0
      ? `Needs you: ${prs.map((p) => `PR #${p.prNumber}`).join(", ")}`
      : "Needs you: none";

  return {
    markdownPath,
    htmlPath,
    latestHtmlPath,
    markdown,
    notificationTitle: `🌙 Night Shift Morning Report — ${options.ledger.projectKey || "Crew"}`,
    notificationBody: [
      `Gate (main): ${stats.mainGateStatus} | Fixed/PRs: ${stats.prOpenedCount} | Needs Human: ${stats.needsHumanCount} | Skipped: ${stats.skippedCount}`,
      `Cycles: ${stats.cyclesCompleted} | Crashes recovered: ${stats.crashesDetected} | Spend: $${stats.estimatedCostUsd.toFixed(2)}`,
      needsLine,
    ].join("\n"),
    stats,
  };
}
