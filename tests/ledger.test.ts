import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LedgerStore, writeJsonAtomic } from "../crew/state/ledger.js";
import type { SonarIssue } from "../crew/types.js";

function sampleIssue(key: string): SonarIssue {
  return {
    key,
    rule: "typescript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    component: `demo:src/${key}.ts`,
    filePath: `src/${key}.ts`,
    line: 12,
    message: "Remove unused variable.",
    effort: "5min",
    tags: ["unused"],
    status: "OPEN",
    creationDate: "2026-12-20T00:00:00Z",
  };
}

describe("LedgerStore", () => {
  let tempDir: string;
  let ledgerPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ns-ledger-"));
    ledgerPath = join(tempDir, "ledger.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("writes JSON atomically without leaving tmp files behind", () => {
    writeJsonAtomic(ledgerPath, { ok: true, count: 3 });
    expect(existsSync(ledgerPath)).toBe(true);
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toEqual({ ok: true, count: 3 });
  });

  it("persists state transitions and detects unclean crashes on reload", () => {
    const store1 = new LedgerStore(ledgerPath, {
      projectKey: "demo-proj",
      maxIssuesPerNight: 5,
      maxLlmCallsPerNight: 50,
      maxEstimatedCostUsd: 3,
    });
    store1.markProcessStart(11111);
    store1.upsertIssueFromSonar(sampleIssue("AZ-1"));
    store1.transition("AZ-1", "TRIAGED", "TRIAGER", { reason: "Safe local smell" });
    store1.heartbeat("FIXER", "AZ-1");
    store1.recordAttempt("AZ-1", { attempt: 1, startedAt: new Date().toISOString() });
    store1.recordLlmSpend(2, 0.045);
    store1.incrementSelectedCount();
    store1.recordCycleComplete();
    // Intentionally skip markProcessStop to simulate SIGKILL.

    const store2 = new LedgerStore(ledgerPath, {
      projectKey: "demo-proj",
      maxIssuesPerNight: 5,
      maxLlmCallsPerNight: 50,
      maxEstimatedCostUsd: 3,
    });
    expect(store2.detectedCrashPid).toBe(11111);
    const start = store2.markProcessStart(22222);
    expect(start.recoveredFromCrash).toBe(true);
    expect(start.previousPid).toBe(11111);

    const resumable = store2.getResumableIssues();
    expect(resumable).toHaveLength(1);
    expect(resumable[0]?.state).toBe("TRIAGED");
    expect(store2.snapshot.budget.llmCalls).toBe(2);
    expect(store2.snapshot.budget.estimatedCostUsd).toBeCloseTo(0.045, 5);
    expect(store2.snapshot.cyclesCompleted).toBe(1);
    expect(store2.snapshot.events.some((e) => e.type === "PROCESS_CRASH_DETECTED")).toBe(true);

    store2.markProcessStop("done");
    expect(store2.snapshot.activeProcess).toBeNull();
  });

  it("updates existing issues idempotently on repeat upsert", () => {
    const store = new LedgerStore(ledgerPath, {
      projectKey: "demo-proj",
      maxIssuesPerNight: 5,
      maxLlmCallsPerNight: 50,
      maxEstimatedCostUsd: 3,
    });
    expect(store.upsertIssueFromSonar(sampleIssue("AZ-2")).isNew).toBe(true);
    const second = store.upsertIssueFromSonar({ ...sampleIssue("AZ-2"), line: 22 });
    expect(second.isNew).toBe(false);
    expect(second.record.line).toBe(22);
  });

  it("throws when transitioning or recording attempts for unknown issue", () => {
    const store = new LedgerStore(ledgerPath, {
      projectKey: "demo-proj",
      maxIssuesPerNight: 5,
      maxLlmCallsPerNight: 50,
      maxEstimatedCostUsd: 3,
    });
    expect(() => store.transition("MISSING", "TRIAGED", "TRIAGER")).toThrow(/not found/);
    expect(() =>
      store.recordAttempt("MISSING", { attempt: 1, startedAt: new Date().toISOString() }),
    ).toThrow(/not found/);
  });
});
