import type { NightShiftLogger } from "../lib/logger.js";
import type { Notifier } from "../lib/notifier.js";
import type { LedgerStore } from "../state/ledger.js";
import { generateMorningReport, type GeneratedReport } from "../../report/generator.js";

export async function runReporter(deps: {
  ledger: LedgerStore;
  logger: NightShiftLogger;
  notifier: Notifier;
  reportDir: string;
  logFilePath: string;
  dryRun: boolean;
  sendNotification?: boolean | undefined;
}): Promise<GeneratedReport> {
  const startedAt = Date.now();
  const report = generateMorningReport({
    ledger: deps.ledger.snapshot,
    reportDir: deps.reportDir,
    logFilePath: deps.logFilePath,
  });

  deps.logger.info(
    "REPORTER",
    `Generated Morning Report: ${report.markdownPath} & ${report.htmlPath}`,
    { durationMs: Date.now() - startedAt },
  );

  if (deps.sendNotification) {
    const notifyResult = await deps.notifier.send(
      {
        title: report.notificationTitle,
        markdown: report.notificationBody,
        reportPath: report.htmlPath,
      },
      deps.dryRun,
    );
    if (notifyResult.slackSent) deps.logger.info("REPORTER", "Sent morning report to Slack webhook.");
    if (notifyResult.discordSent) deps.logger.info("REPORTER", "Sent morning report to Discord webhook.");
    for (const err of notifyResult.errors) {
      deps.logger.warn("REPORTER", err);
    }
  }

  return report;
}
