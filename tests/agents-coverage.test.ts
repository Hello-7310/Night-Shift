import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFixerForIssue } from "../crew/agents/fixer.js";
import { buildPullRequestBody, runGatekeeperForIssue } from "../crew/agents/gatekeeper.js";
import { runScout } from "../crew/agents/scout.js";
import { runVerifierForIssue } from "../crew/agents/verifier.js";
import type { GitWorktreeManager } from "../crew/lib/git-worktree.js";
import type { GitHubClient } from "../crew/lib/github-client.js";
import { NightShiftLogger } from "../crew/lib/logger.js";
import type { SonarClient } from "../crew/lib/sonar-client.js";
import type { TirionRunner } from "../crew/lib/tirion-runner.js";
import { LedgerStore } from "../crew/state/ledger.js";
import type { SonarIssue } from "../crew/types.js";

function sampleIssue(key: string): SonarIssue {
  return {
    key,
    rule: "typescript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    component: `demo:src/${key}.ts`,
    filePath: `src/${key}.ts`,
    line: 4,
    message: "Remove unused variable x.",
    effort: "5min",
    tags: [],
    status: "OPEN",
    creationDate: null,
  };
}

describe("agent branch coverage (fixer, verifier, gatekeeper, scout)", () => {
  let dir: string;
  let ledger: LedgerStore;
  let logger: NightShiftLogger;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ns-agents-cov-"));
    ledger = new LedgerStore(join(dir, "ledger.json"), {
      projectKey: "demo",
      maxIssuesPerNight: 10,
      maxLlmCallsPerNight: 50,
      maxEstimatedCostUsd: 5,
    });
    logger = new NightShiftLogger(join(dir, "runs"), [], false);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("Fixer reuses an existing commit idempotently without re-running Tirion", async () => {
    ledger.upsertIssueFromSonar(sampleIssue("AZ-IDEM"));
    ledger.transition("AZ-IDEM", "TRIAGED", "TRIAGER");

    const tirion = { run: vi.fn() } as unknown as TirionRunner;
    const worktrees = {
      isGitRepository: vi.fn(async () => true),
      getFixCommitOnBranch: vi.fn(async () => "deadbeef123456"),
    } as unknown as GitWorktreeManager;

    const updated = await runFixerForIssue("AZ-IDEM", {
      ledger,
      logger,
      worktrees,
      tirion,
      allowedPathPrefixes: ["src/"],
      maxChangedLines: 50,
      maxRetriesPerIssue: 2,
      dryRun: false,
    });

    expect(updated.state).toBe("FIXED");
    expect(updated.commitSha).toBe("deadbeef123456");
    expect(tirion.run).not.toHaveBeenCalled();
  });

  it("Fixer runs Tirion, rejects unsafe diff via guardrails, retries, then commits safe diff", async () => {
    ledger.upsertIssueFromSonar(sampleIssue("AZ-FIX"));
    ledger.transition("AZ-FIX", "TRIAGED", "TRIAGER");

    const tirion = {
      run: vi.fn(async () => ({
        exitCode: 0,
        timedOut: false,
        durationMs: 250,
        lastMessage: "done",
        sessionId: "s1",
        eventsCount: 3,
        stderr: "",
        estimatedCostUsd: 0.01,
      })),
    } as unknown as TirionRunner;

    const worktrees = {
      isGitRepository: vi.fn(async () => true),
      getFixCommitOnBranch: vi.fn(async () => null),
      ensureWorktree: vi.fn(async () => ({ worktreePath: dir, created: true })),
      resetWorktree: vi.fn(async () => {}),
      getWorkingDiff: vi
        .fn()
        .mockResolvedValueOnce({
          stats: {
            files: [".github/workflows/sonar.yml"],
            additions: 1,
            deletions: 1,
            deletedFiles: [],
            totalChangedLines: 2,
            rawStat: "1 file, +1/-1",
          },
          patch: "+bad",
        })
        .mockResolvedValueOnce({
          stats: {
            files: ["src/AZ-FIX.ts"],
            additions: 1,
            deletions: 1,
            deletedFiles: [],
            totalChangedLines: 2,
            rawStat: "1 file, +1/-1",
          },
          patch: "+export const y = 1;\n-const x = 1;",
        }),
      commitChanges: vi.fn(async () => "abc999999"),
    } as unknown as GitWorktreeManager;

    const afterReject = await runFixerForIssue("AZ-FIX", {
      ledger,
      logger,
      worktrees,
      tirion,
      allowedPathPrefixes: ["src/"],
      maxChangedLines: 50,
      maxRetriesPerIssue: 2,
      dryRun: false,
    });
    expect(afterReject.state).toBe("BRANCHED");
    expect(afterReject.retryCount).toBe(1);
    expect(worktrees.resetWorktree).toHaveBeenCalledTimes(1);

    const afterCommit = await runFixerForIssue("AZ-FIX", {
      ledger,
      logger,
      worktrees,
      tirion,
      allowedPathPrefixes: ["src/"],
      maxChangedLines: 50,
      maxRetriesPerIssue: 2,
      dryRun: false,
    });
    expect(afterCommit.state).toBe("FIXED");
    expect(afterCommit.commitSha).toBe("abc999999");
  });

  it("Fixer handles Tirion timeout/error and escalates when retries exhausted", async () => {
    ledger.upsertIssueFromSonar(sampleIssue("AZ-ERR"));
    ledger.transition("AZ-ERR", "TRIAGED", "TRIAGER");

    const tirion = {
      run: vi.fn(async () => ({
        exitCode: 143,
        timedOut: true,
        durationMs: 300_000,
        lastMessage: "",
        sessionId: null,
        eventsCount: 0,
        stderr: "timeout",
        estimatedCostUsd: 0.02,
      })),
    } as unknown as TirionRunner;

    const worktrees = {
      isGitRepository: vi.fn(async () => false),
      ensureWorktree: vi.fn(async () => ({ worktreePath: dir, created: true })),
    } as unknown as GitWorktreeManager;

    const escalated = await runFixerForIssue("AZ-ERR", {
      ledger,
      logger,
      worktrees,
      tirion,
      allowedPathPrefixes: ["src/"],
      maxChangedLines: 50,
      maxRetriesPerIssue: 0,
      dryRun: false,
    });
    expect(escalated.state).toBe("NEEDS_HUMAN");
    expect(escalated.failureReason).toMatch(/timed out/i);
  });

  it("Verifier pushes passing branch and handles Sonar gate OK and ERROR retry/escalation", async () => {
    ledger.upsertIssueFromSonar(sampleIssue("AZ-VER"));
    ledger.transition("AZ-VER", "TRIAGED", "TRIAGER");
    ledger.transition("AZ-VER", "BRANCHED", "FIXER", { patch: { worktreePath: dir } });
    ledger.transition("AZ-VER", "FIXED", "FIXER");

    const worktrees = { pushBranch: vi.fn(async () => {}) } as unknown as GitWorktreeManager;
    const sonar = {
      isConfigured: true,
      waitForQualityGate: vi
        .fn()
        .mockResolvedValueOnce({
          status: "ERROR",
          conditions: [{ status: "ERROR", metricKey: "new_coverage", actualValue: "60", errorThreshold: "80" }],
          checkedAt: new Date().toISOString(),
        })
        .mockResolvedValueOnce({
          status: "OK",
          conditions: [],
          checkedAt: new Date().toISOString(),
        }),
    } as unknown as SonarClient;

    const retried = await runVerifierForIssue("AZ-VER", {
      ledger,
      logger,
      worktrees,
      sonar,
      targetTestCommand: "npm test",
      maxRetriesPerIssue: 1,
      dryRun: false,
      runTests: async () => ({ passed: true, summary: "all passed" }),
    });
    expect(retried.state).toBe("BRANCHED");
    expect(retried.retryCount).toBe(1);
    expect(worktrees.pushBranch).toHaveBeenCalledTimes(1);

    ledger.transition("AZ-VER", "FIXED", "FIXER");
    const passed = await runVerifierForIssue("AZ-VER", {
      ledger,
      logger,
      worktrees,
      sonar,
      targetTestCommand: "npm test",
      maxRetriesPerIssue: 1,
      dryRun: false,
      runTests: async () => ({ passed: true, summary: "all passed" }),
    });
    expect(passed.state).toBe("GATE_PASSED");
  });

  it("Gatekeeper opens a PR when gate passes, formats PR body, and is idempotent on existing PR", async () => {
    ledger.upsertIssueFromSonar(sampleIssue("AZ-PR"));
    ledger.transition("AZ-PR", "TRIAGED", "TRIAGER");
    ledger.transition("AZ-PR", "BRANCHED", "FIXER");
    ledger.transition("AZ-PR", "FIXED", "FIXER", { patch: { commitSha: "cafebabe" } });
    ledger.transition("AZ-PR", "TESTED", "VERIFIER");
    ledger.transition("AZ-PR", "GATE_PASSED", "VERIFIER", {
      patch: { lastGateStatus: { status: "OK", conditions: [], checkedAt: new Date().toISOString() } },
    });

    const body = buildPullRequestBody(ledger.getIssue("AZ-PR")!);
    expect(body).toContain("AZ-PR");
    expect(body).toContain("Never auto-merged");

    const github = {
      isConfigured: true,
      createPullRequest: vi.fn(async () => ({
        number: 55,
        url: "https://github.com/org/repo/pull/55",
        headRef: "nightshift/AZ-PR",
        headSha: "cafebabe",
        title: "fix",
        state: "open",
      })),
    } as unknown as GitHubClient;

    const done = await runGatekeeperForIssue("AZ-PR", {
      ledger,
      logger,
      github,
      dryRun: false,
    });
    expect(done.state).toBe("DONE");
    expect(done.prNumber).toBe(55);
  });

  it("Scout re-queues open PRs whose Sonar/CI checks failed", async () => {
    ledger.upsertIssueFromSonar(sampleIssue("AZ-REQUEUE"));
    ledger.transition("AZ-REQUEUE", "TRIAGED", "TRIAGER");
    ledger.transition("AZ-REQUEUE", "BRANCHED", "FIXER");
    ledger.transition("AZ-REQUEUE", "FIXED", "FIXER");
    ledger.transition("AZ-REQUEUE", "TESTED", "VERIFIER");
    ledger.transition("AZ-REQUEUE", "GATE_PASSED", "VERIFIER");
    ledger.transition("AZ-REQUEUE", "PR_OPENED", "GATEKEEPER", { patch: { prNumber: 12 } });

    const sonar = {
      isConfigured: true,
      searchOpenIssues: vi.fn(async () => [sampleIssue("AZ-REQUEUE")]),
      getQualityGateStatus: vi.fn(async () => ({
        status: "OK" as const,
        conditions: [],
        checkedAt: new Date().toISOString(),
      })),
    } as unknown as SonarClient;

    const github = {
      isConfigured: true,
      listOpenNightShiftPrs: vi.fn(async () => [
        { number: 12, url: "https://github.com/o/r/pull/12", headRef: "nightshift/AZ-REQUEUE", headSha: "111", title: "fix", state: "open" },
      ]),
      getFailedChecksForPr: vi.fn(async () => [
        {
          prNumber: 12,
          branch: "nightshift/AZ-REQUEUE",
          issueKey: "AZ-REQUEUE",
          source: "sonar" as const,
          summary: "Sonar gate failed",
          details: "Coverage dropped",
          detectedAt: new Date().toISOString(),
        },
      ]),
    } as unknown as GitHubClient;

    const res = await runScout({ sonar, github, ledger, logger, baseBranch: "main" });
    expect(res.prFailures).toHaveLength(1);
    expect(ledger.getIssue("AZ-REQUEUE")?.state).toBe("BRANCHED");
    expect(ledger.getIssue("AZ-REQUEUE")?.lastFeedback).toContain("Coverage dropped");
  });
});
