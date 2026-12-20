import type { CrewConfig } from "./config.js";
import { collectSecrets } from "./config.js";
import { runFixerForIssue } from "./agents/fixer.js";
import { runGatekeeperForIssue } from "./agents/gatekeeper.js";
import { runReporter } from "./agents/reporter.js";
import { runScout } from "./agents/scout.js";
import { runTriager } from "./agents/triager.js";
import { runVerifierForIssue } from "./agents/verifier.js";
import { GitWorktreeManager } from "./lib/git-worktree.js";
import { GitHubClient } from "./lib/github-client.js";
import { checkBudgetAvailable, isKillSwitchEngaged } from "./lib/guardrails.js";
import { NightShiftLogger } from "./lib/logger.js";
import { Notifier } from "./lib/notifier.js";
import { createNightShiftOmegaRuntime, type NightShiftOmegaRuntime } from "./lib/omega-runtime.js";
import { SonarClient } from "./lib/sonar-client.js";
import { TirionRunner } from "./lib/tirion-runner.js";
import { LedgerStore } from "./state/ledger.js";
import { formatResumeMessage, isTerminalState, nextStageForResume } from "./state/state-machine.js";

export interface OrchestratorDeps {
  cfg: CrewConfig;
  ledger?: LedgerStore;
  logger?: NightShiftLogger;
  sonar?: SonarClient;
  github?: GitHubClient;
  worktrees?: GitWorktreeManager;
  tirion?: TirionRunner;
  notifier?: Notifier;
  omega?: NightShiftOmegaRuntime;
}

export interface CycleOutcome {
  cycleNumber: number;
  stoppedReason: "complete" | "kill_switch" | "budget_cap" | "aborted";
  discoveredCount: number;
  processedCount: number;
}

export class NightShiftOrchestrator {
  private readonly cfg: CrewConfig;
  readonly ledger: LedgerStore;
  readonly logger: NightShiftLogger;
  private readonly sonar: SonarClient;
  private readonly github: GitHubClient;
  private readonly worktrees: GitWorktreeManager;
  private readonly tirion: TirionRunner;
  private readonly notifier: Notifier;
  private readonly omega: NightShiftOmegaRuntime;
  private shuttingDown = false;

  constructor(deps: OrchestratorDeps) {
    this.cfg = deps.cfg;
    const secrets = collectSecrets(deps.cfg);

    this.ledger =
      deps.ledger ??
      new LedgerStore(deps.cfg.ledgerPath, {
        projectKey: deps.cfg.sonarProjectKey || "unconfigured",
        maxIssuesPerNight: deps.cfg.maxIssuesPerNight,
        maxLlmCallsPerNight: deps.cfg.maxLlmCallsPerNight,
        maxEstimatedCostUsd: deps.cfg.maxEstimatedCostUsd,
      });

    this.logger = deps.logger ?? new NightShiftLogger(deps.cfg.logDir, secrets);

    this.sonar =
      deps.sonar ??
      new SonarClient({
        hostUrl: deps.cfg.sonarHostUrl,
        organization: deps.cfg.sonarOrganization,
        projectKey: deps.cfg.sonarProjectKey,
        token: deps.cfg.sonarToken,
        dataSource: deps.cfg.sonarDataSource,
        pollIntervalMs: deps.cfg.sonarPollIntervalMs,
        pollTimeoutMs: deps.cfg.sonarPollTimeoutMs,
      });

    this.github =
      deps.github ??
      new GitHubClient({
        token: deps.cfg.githubToken,
        owner: deps.cfg.githubOwner,
        repo: deps.cfg.githubRepo,
        baseBranch: deps.cfg.targetBaseBranch,
        draft: deps.cfg.prAsDraft,
      });

    this.worktrees =
      deps.worktrees ??
      new GitWorktreeManager(deps.cfg.targetRepoPath, deps.cfg.targetBaseBranch);

    this.tirion =
      deps.tirion ??
      new TirionRunner({
        bin: deps.cfg.tirionBin,
        timeoutSeconds: deps.cfg.tirionTimeoutSeconds,
        permissionMode: deps.cfg.tirionPermissionMode,
        buildProviderProfile: deps.cfg.tirionBuildProviderProfile,
        buildBaseModel: deps.cfg.tirionBuildBaseModel,
      });

    this.notifier =
      deps.notifier ??
      new Notifier({
        slackWebhookUrl: deps.cfg.slackWebhookUrl,
        discordWebhookUrl: deps.cfg.discordWebhookUrl,
        secrets,
      });

    this.omega = deps.omega ?? createNightShiftOmegaRuntime(deps.cfg);
  }

  requestShutdown(): void {
    this.shuttingDown = true;
  }

  async startupResumeCheck(): Promise<string[]> {
    const startInfo = this.ledger.markProcessStart(process.pid);
    this.logger.info(
      "ORCHESTRATOR",
      `Started Night Shift crew (runId=${this.ledger.snapshot.runId}, omegaAgents=${this.omega.agents.length}, sdkExports=${this.omega.sdkExportsCount}, dryRun=${this.cfg.dryRun}).`,
    );

    if (startInfo.recoveredFromCrash) {
      this.logger.warn(
        "ORCHESTRATOR",
        `Detected unclean shutdown of previous process pid=${startInfo.previousPid}. Resuming from saved ledger.`,
      );
    }

    const resumable = this.ledger.getResumableIssues();
    const resumeMessages: string[] = [];
    for (const issue of resumable) {
      const msg = formatResumeMessage(issue.key, issue.state);
      resumeMessages.push(msg);
      this.logger.info("ORCHESTRATOR", msg, { issueKey: issue.key });
      this.ledger.recordEvent("PROCESS_RESUME", msg, { issueKey: issue.key });
    }

    const checkpointId = await this.omega.checkpointPhase("startup", {
      recoveredFromCrash: startInfo.recoveredFromCrash,
      resumableCount: resumable.length,
    });
    this.ledger.setOmegaWorkflowRunId(checkpointId);

    return resumeMessages;
  }

  async processIssueToCompletion(issueKey: string): Promise<void> {
    let guardSteps = 0;
    const maxPipelineSteps = 12;

    while (guardSteps < maxPipelineSteps) {
      guardSteps += 1;

      if (this.shuttingDown || isKillSwitchEngaged(this.cfg.killSwitchFile)) {
        this.logger.warn("ORCHESTRATOR", "Kill switch/shutdown requested; pausing between steps.", {
          issueKey,
        });
        return;
      }

      const current = this.ledger.getIssue(issueKey);
      if (!current || isTerminalState(current.state)) {
        return;
      }

      const stage = nextStageForResume(current.state);
      if (stage === "NONE" || stage === "COMPLETE") {
        return;
      }

      if (stage === "TRIAGE") {
        runTriager({
          ledger: this.ledger,
          logger: this.logger,
          allowedPathPrefixes: this.cfg.allowedPathPrefixes,
          maxIssuesPerNight: this.cfg.maxIssuesPerNight,
        });
        continue;
      }

      if (stage === "BRANCH" || stage === "FIX") {
        const budget = checkBudgetAvailable(this.ledger.snapshot.budget);
        if (!budget.ok && current.state !== "BRANCHED") {
          this.ledger.recordEvent("BUDGET_CAP_REACHED", budget.reason ?? "Budget cap reached");
          this.logger.warn("ORCHESTRATOR", budget.reason ?? "Budget cap reached", { issueKey });
          return;
        }
        await runFixerForIssue(issueKey, {
          ledger: this.ledger,
          logger: this.logger,
          worktrees: this.worktrees,
          tirion: this.tirion,
          allowedPathPrefixes: this.cfg.allowedPathPrefixes,
          maxChangedLines: this.cfg.maxChangedLines,
          maxRetriesPerIssue: this.cfg.maxRetriesPerIssue,
          dryRun: this.cfg.dryRun,
        });
        continue;
      }

      if (stage === "VERIFY") {
        await runVerifierForIssue(issueKey, {
          ledger: this.ledger,
          logger: this.logger,
          worktrees: this.worktrees,
          sonar: this.sonar,
          targetTestCommand: this.cfg.targetTestCommand,
          maxRetriesPerIssue: this.cfg.maxRetriesPerIssue,
          dryRun: this.cfg.dryRun,
        });
        continue;
      }

      if (stage === "GATEKEEP") {
        await runGatekeeperForIssue(issueKey, {
          ledger: this.ledger,
          logger: this.logger,
          github: this.github,
          dryRun: this.cfg.dryRun,
        });
        const after = this.ledger.getIssue(issueKey);
        if (after) {
          await this.omega.rememberOutcome({
            issueKey,
            agentId: "GATEKEEPER",
            summary: `Ended cycle in ${after.state}${after.prNumber ? ` (PR #${after.prNumber})` : ""}`,
            tags: [after.rule, after.state.toLowerCase()],
            importance: after.state === "DONE" ? 0.9 : 0.7,
          });
        }
      }
    }
  }

  async runSingleCycle(): Promise<CycleOutcome> {
    const cycleNumber = this.ledger.snapshot.cyclesCompleted + 1;
    const cycleStart = Date.now();

    if (isKillSwitchEngaged(this.cfg.killSwitchFile)) {
      this.ledger.recordEvent("KILL_SWITCH", `Kill switch file found at ${this.cfg.killSwitchFile}`);
      this.logger.warn("ORCHESTRATOR", `Kill switch engaged (${this.cfg.killSwitchFile}); skipping cycle.`);
      return { cycleNumber, stoppedReason: "kill_switch", discoveredCount: 0, processedCount: 0 };
    }

    this.ledger.recordEvent("CYCLE_START", `Starting cycle #${cycleNumber}`, { cycle: cycleNumber });
    this.logger.info("ORCHESTRATOR", `=== Cycle #${cycleNumber} started ===`);

    const scoutResult = await runScout({
      sonar: this.sonar,
      github: this.github,
      ledger: this.ledger,
      logger: this.logger,
      baseBranch: this.cfg.targetBaseBranch,
    });

    runTriager({
      ledger: this.ledger,
      logger: this.logger,
      allowedPathPrefixes: this.cfg.allowedPathPrefixes,
      maxIssuesPerNight: this.cfg.maxIssuesPerNight,
    });

    const queue = this.ledger.getResumableIssues();
    let processedCount = 0;
    let stoppedReason: CycleOutcome["stoppedReason"] = "complete";

    for (const issue of queue) {
      if (this.shuttingDown) {
        stoppedReason = "aborted";
        break;
      }
      if (isKillSwitchEngaged(this.cfg.killSwitchFile)) {
        this.ledger.recordEvent("KILL_SWITCH", `Kill switch detected before issue ${issue.key}`);
        stoppedReason = "kill_switch";
        break;
      }
      const budget = checkBudgetAvailable(this.ledger.snapshot.budget);
      if (!budget.ok && issue.state === "DISCOVERED") {
        this.ledger.recordEvent("BUDGET_CAP_REACHED", budget.reason ?? "Budget cap reached");
        stoppedReason = "budget_cap";
        break;
      }

      await this.processIssueToCompletion(issue.key);
      processedCount += 1;
    }

    this.ledger.recordCycleComplete();
    await this.omega.checkpointPhase(`cycle-${cycleNumber}`, {
      cycleNumber,
      discoveredCount: scoutResult.discoveredCount,
      processedCount,
      stoppedReason,
    });

    this.ledger.recordEvent("CYCLE_END", `Completed cycle #${cycleNumber} (${stoppedReason})`, {
      cycle: cycleNumber,
      metadata: {
        discoveredCount: scoutResult.discoveredCount,
        processedCount,
        durationMs: Date.now() - cycleStart,
      },
    });
    this.logger.info(
      "ORCHESTRATOR",
      `=== Cycle #${cycleNumber} ended (${stoppedReason}, processed=${processedCount}) ===`,
      { durationMs: Date.now() - cycleStart },
    );

    return {
      cycleNumber,
      stoppedReason,
      discoveredCount: scoutResult.discoveredCount,
      processedCount,
    };
  }

  async runNightShift(options?: { maxCycles?: number }): Promise<void> {
    await this.startupResumeCheck();

    const deadlineMs = Date.now() + this.cfg.maxRuntimeHours * 3_600_000;
    const intervalMs = this.cfg.cycleIntervalMinutes * 60_000;
    let cyclesRun = 0;
    let stopReason = "reached max runtime window";

    try {
      while (!this.shuttingDown && Date.now() < deadlineMs) {
        const outcome = await this.runSingleCycle();
        cyclesRun += 1;

        if (outcome.stoppedReason === "kill_switch") {
          stopReason = "kill switch engaged";
          break;
        }
        if (outcome.stoppedReason === "aborted") {
          stopReason = "signal shutdown";
          break;
        }
        if (outcome.stoppedReason === "budget_cap") {
          stopReason = "nightly budget cap reached";
          break;
        }
        if (options?.maxCycles !== undefined && cyclesRun >= options.maxCycles) {
          stopReason = `completed ${cyclesRun} requested cycle(s)`;
          break;
        }

        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) break;
        const waitMs = Math.min(intervalMs, remainingMs);
        this.logger.info(
          "ORCHESTRATOR",
          `Waiting ${Math.round(waitMs / 60_000)}m until next cycle (kill switch: ${this.cfg.killSwitchFile}).`,
        );
        await sleepInterruptible(waitMs, () => this.shuttingDown || isKillSwitchEngaged(this.cfg.killSwitchFile));
      }
    } finally {
      await runReporter({
        ledger: this.ledger,
        logger: this.logger,
        notifier: this.notifier,
        reportDir: this.cfg.reportDir,
        logFilePath: this.logger.currentFile,
        dryRun: this.cfg.dryRun,
        sendNotification: true,
      });
      this.ledger.markProcessStop(stopReason);
      this.logger.info("ORCHESTRATOR", `Night Shift finished: ${stopReason}`);
    }
  }

  async generateReportOnly(sendNotification: boolean = false): Promise<void> {
    await runReporter({
      ledger: this.ledger,
      logger: this.logger,
      notifier: this.notifier,
      reportDir: this.cfg.reportDir,
      logFilePath: this.logger.currentFile,
      dryRun: this.cfg.dryRun,
      sendNotification,
    });
  }
}

async function sleepInterruptible(ms: number, shouldStop: () => boolean): Promise<void> {
  const stepMs = 1_000;
  let elapsed = 0;
  while (elapsed < ms && !shouldStop()) {
    await new Promise((r) => setTimeout(r, Math.min(stepMs, ms - elapsed)));
    elapsed += stepMs;
  }
}
