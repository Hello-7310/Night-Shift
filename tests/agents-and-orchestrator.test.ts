import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGatekeeperForIssue } from "../crew/agents/gatekeeper.js";
import { runScout } from "../crew/agents/scout.js";
import { evaluateIssueSafety, parseEffortMinutes, runTriager } from "../crew/agents/triager.js";
import { runVerifierForIssue } from "../crew/agents/verifier.js";
import { loadConfig } from "../crew/config.js";
import type { GitWorktreeManager } from "../crew/lib/git-worktree.js";
import type { GitHubClient } from "../crew/lib/github-client.js";
import { NightShiftLogger } from "../crew/lib/logger.js";
import { Notifier } from "../crew/lib/notifier.js";
import { createNightShiftOmegaRuntime } from "../crew/lib/omega-runtime.js";
import type { SonarClient } from "../crew/lib/sonar-client.js";
import { NightShiftOrchestrator } from "../crew/orchestrator.js";
import { LedgerStore } from "../crew/state/ledger.js";
import type { SonarIssue } from "../crew/types.js";

function issue(overrides: Partial<SonarIssue> & { key: string }): SonarIssue {
  return {
    rule: "typescript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    component: `demo:src/${overrides.key}.ts`,
    filePath: `src/${overrides.key}.ts`,
    line: 5,
    message: "Remove unused variable.",
    effort: "5min",
    tags: [],
    status: "OPEN",
    creationDate: null,
    ...overrides,
  };
}

describe("agents & Omega orchestrator integration", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ns-crew-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("triages safe local issues, skips hotspots/config/large refactors, and enforces cap", () => {
    expect(parseEffortMinutes("1h 15min")).toBe(75);
    expect(parseEffortMinutes("10min")).toBe(10);
    expect(parseEffortMinutes(null)).toBeNull();

    const ledger = new LedgerStore(join(tempDir, "ledger.json"), {
      projectKey: "demo",
      maxIssuesPerNight: 1,
      maxLlmCallsPerNight: 20,
      maxEstimatedCostUsd: 2,
    });
    const logger = new NightShiftLogger(join(tempDir, "runs"), [], false);

    ledger.upsertIssueFromSonar(issue({ key: "SAFE-BUG", type: "BUG", severity: "MAJOR" }));
    ledger.upsertIssueFromSonar(issue({ key: "SAFE-SMELL", type: "CODE_SMELL", severity: "MINOR" }));
    ledger.upsertIssueFromSonar(issue({ key: "HOTSPOT", type: "SECURITY_HOTSPOT" }));
    ledger.upsertIssueFromSonar(issue({ key: "CONFIG", filePath: ".github/workflows/ci.yml" }));
    ledger.upsertIssueFromSonar(issue({ key: "COMPLEX", rule: "typescript:S3776", message: "Cognitive Complexity" }));
    ledger.upsertIssueFromSonar(issue({ key: "HUGE", effort: "2h" }));

    const result = runTriager({
      ledger,
      logger,
      allowedPathPrefixes: ["src/"],
      maxIssuesPerNight: 1,
    });

    expect(result.selected.map((i) => i.key)).toEqual(["SAFE-BUG"]);
    expect(ledger.getIssue("HOTSPOT")?.skipReason).toMatch(/hotspot/i);
    expect(ledger.getIssue("CONFIG")?.skipReason).toMatch(/config\/CI/i);
    expect(ledger.getIssue("COMPLEX")?.skipReason).toMatch(/refactor/i);
    expect(ledger.getIssue("HUGE")?.skipReason).toMatch(/effort/i);
    expect(ledger.getIssue("SAFE-SMELL")?.skipReason).toMatch(/nightly cap/i);

    const vulnDecision = evaluateIssueSafety(
      { ...ledger.getIssue("SAFE-SMELL")!, type: "VULNERABILITY" },
      ["src/"],
    );
    expect(vulnDecision.accept).toBe(false);
  });

  it("refuses to open PR if quality gate is not OK", async () => {
    const ledger = new LedgerStore(join(tempDir, "ledger.json"), {
      projectKey: "demo",
      maxIssuesPerNight: 5,
      maxLlmCallsPerNight: 20,
      maxEstimatedCostUsd: 2,
    });
    const logger = new NightShiftLogger(join(tempDir, "runs"), [], false);
    ledger.upsertIssueFromSonar(issue({ key: "AZ-GATE" }));
    ledger.transition("AZ-GATE", "TRIAGED", "TRIAGER");
    ledger.transition("AZ-GATE", "BRANCHED", "FIXER");
    ledger.transition("AZ-GATE", "FIXED", "FIXER");
    ledger.transition("AZ-GATE", "TESTED", "VERIFIER");
    ledger.transition("AZ-GATE", "GATE_PASSED", "VERIFIER", {
      patch: { lastGateStatus: { status: "ERROR", conditions: [], checkedAt: new Date().toISOString() } },
    });

    const github = { isConfigured: true, createPullRequest: vi.fn() } as unknown as GitHubClient;
    const updated = await runGatekeeperForIssue("AZ-GATE", {
      ledger,
      logger,
      github,
      dryRun: false,
    });
    expect(updated.state).toBe("NEEDS_HUMAN");
    expect(github.createPullRequest).not.toHaveBeenCalled();
  });

  it("handles Verifier test failures and retries before escalating to NEEDS_HUMAN", async () => {
    const ledger = new LedgerStore(join(tempDir, "ledger.json"), {
      projectKey: "demo",
      maxIssuesPerNight: 5,
      maxLlmCallsPerNight: 20,
      maxEstimatedCostUsd: 2,
    });
    const logger = new NightShiftLogger(join(tempDir, "runs"), [], false);
    ledger.upsertIssueFromSonar(issue({ key: "AZ-TEST" }));
    ledger.transition("AZ-TEST", "TRIAGED", "TRIAGER");
    ledger.transition("AZ-TEST", "BRANCHED", "FIXER", { patch: { worktreePath: tempDir } });
    ledger.transition("AZ-TEST", "FIXED", "FIXER");

    const worktrees = { pushBranch: vi.fn() } as unknown as GitWorktreeManager;
    const sonar = { isConfigured: true, waitForQualityGate: vi.fn() } as unknown as SonarClient;

    const retry1 = await runVerifierForIssue("AZ-TEST", {
      ledger,
      logger,
      worktrees,
      sonar,
      targetTestCommand: "npm test",
      maxRetriesPerIssue: 1,
      dryRun: false,
      runTests: async () => ({ passed: false, summary: "Assertion failed" }),
    });
    expect(retry1.state).toBe("BRANCHED");
    expect(retry1.retryCount).toBe(1);

    ledger.transition("AZ-TEST", "FIXED", "FIXER");
    const escalated = await runVerifierForIssue("AZ-TEST", {
      ledger,
      logger,
      worktrees,
      sonar,
      targetTestCommand: "npm test",
      maxRetriesPerIssue: 1,
      dryRun: false,
      runTests: async () => ({ passed: false, summary: "Still failing" }),
    });
    expect(escalated.state).toBe("NEEDS_HUMAN");
  });

  it("runs an end-to-end Omega-wired dry-run cycle and resumes cleanly after simulated crash", async () => {
    const cfg = loadConfig(
      {
        DRY_RUN: "true",
        SONAR_PROJECT_KEY: "demo-project",
        OMEGA_STORE_KEY: randomBytes(32).toString("base64"),
        LOG_DIR: join(tempDir, "runs"),
        REPORT_DIR: join(tempDir, "report"),
        LEDGER_PATH: join(tempDir, "ledger.json"),
        OMEGA_STATE_DIR: join(tempDir, "omega"),
        KILL_SWITCH_FILE: join(tempDir, "STOP"),
        ALLOWED_PATH_PREFIXES: "src/",
      },
      tempDir,
    );

    const omega = createNightShiftOmegaRuntime(cfg);
    expect(omega.agents).toHaveLength(6);
    expect(omega.sdkExportsCount).toBeGreaterThan(0);

    const sonar = {
      isConfigured: true,
      searchOpenIssues: vi.fn(async () => [issue({ key: "AZ-E2E" })]),
      getQualityGateStatus: vi.fn(async () => ({
        status: "OK" as const,
        conditions: [],
        checkedAt: new Date().toISOString(),
      })),
    } as unknown as SonarClient;

    const github = {
      isConfigured: false,
      listOpenNightShiftPrs: vi.fn(async () => []),
      getFailedChecksForPr: vi.fn(async () => []),
    } as unknown as GitHubClient;

    const notifier = new Notifier({ slackWebhookUrl: "", discordWebhookUrl: "" });
    const logger = new NightShiftLogger(cfg.logDir, [], false);
    const ledger = new LedgerStore(cfg.ledgerPath, {
      projectKey: "demo-project",
      maxIssuesPerNight: cfg.maxIssuesPerNight,
      maxLlmCallsPerNight: cfg.maxLlmCallsPerNight,
      maxEstimatedCostUsd: cfg.maxEstimatedCostUsd,
    });

    // Simulate a previous crashed process holding AZ-E2E in TRIAGED state
    ledger.markProcessStart(99999);
    ledger.upsertIssueFromSonar(issue({ key: "AZ-E2E" }));
    ledger.transition("AZ-E2E", "TRIAGED", "TRIAGER");

    const orchestrator = new NightShiftOrchestrator({
      cfg,
      ledger: new LedgerStore(cfg.ledgerPath, {
        projectKey: "demo-project",
        maxIssuesPerNight: cfg.maxIssuesPerNight,
        maxLlmCallsPerNight: cfg.maxLlmCallsPerNight,
        maxEstimatedCostUsd: cfg.maxEstimatedCostUsd,
      }),
      logger,
      sonar,
      github,
      notifier,
      omega,
    });

    const resumed = await orchestrator.startupResumeCheck();
    expect(resumed[0]).toBe("RESUMED issue AZ-E2E from TRIAGED (step 2 of 8)");

    await orchestrator.runNightShift({ maxCycles: 1 });
    expect(orchestrator.ledger.getIssue("AZ-E2E")?.state).toBe("DONE");
    expect(orchestrator.ledger.snapshot.omegaWorkflowRunId).toBeTruthy();

    const lessons = await omega.recallRecentLessons("AZ-E2E");
    expect(lessons.some((m) => m.includes("AZ-E2E"))).toBe(true);

    // Also test Scout directly with failed PR check re-queueing
    const scoutRes = await runScout({
      sonar,
      github,
      ledger: orchestrator.ledger,
      logger,
      baseBranch: "main",
    });
    expect(scoutRes.discoveredCount).toBe(1);
    expect(scoutRes.newCount).toBe(0);
  });
});
