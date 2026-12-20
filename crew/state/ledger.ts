import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentName,
  BudgetState,
  FixAttempt,
  IssueState,
  LedgerData,
  LedgerIssue,
  PullRequestCheckFailure,
  QualityGateStatus,
  SonarIssue,
  SystemEvent,
  SystemEventType,
} from "../types.js";
import { assertTransition, branchNameForIssue, isTerminalState } from "./state-machine.js";

const LEDGER_VERSION = 1;

export interface LedgerInitOptions {
  projectKey: string;
  maxIssuesPerNight: number;
  maxLlmCallsPerNight: number;
  maxEstimatedCostUsd: number;
}

export function createEmptyLedger(options: LedgerInitOptions, now: Date = new Date()): LedgerData {
  const iso = now.toISOString();
  const budget: BudgetState = {
    llmCalls: 0,
    estimatedCostUsd: 0,
    maxLlmCalls: options.maxLlmCallsPerNight,
    maxEstimatedCostUsd: options.maxEstimatedCostUsd,
    issuesSelectedThisNight: 0,
    maxIssuesPerNight: options.maxIssuesPerNight,
  };

  return {
    version: LEDGER_VERSION,
    runId: `ns-${now.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    projectKey: options.projectKey,
    startedAt: iso,
    updatedAt: iso,
    cyclesCompleted: 0,
    activeProcess: null,
    budget,
    issues: {},
    events: [],
    openPrFailures: [],
    lastMainGate: null,
    omegaWorkflowRunId: null,
  };
}

/**
 * Crash-safe atomic JSON write: writes to a temp file in the same directory,
 * fsyncs the file descriptor, and atomically renames over the target path.
 */
export function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  const fd = openSync(tmpPath, "w", 0o600);
  try {
    writeFileSync(fd, serialized, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < 4 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

export class LedgerStore {
  private data: LedgerData;
  private readonly filePath: string;
  private crashedPreviousPid: number | null = null;

  constructor(filePath: string, initOptions: LedgerInitOptions) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as LedgerData;
      this.data = this.normalize(parsed, initOptions);
      if (this.data.activeProcess !== null) {
        this.crashedPreviousPid = this.data.activeProcess.pid;
      }
    } else {
      this.data = createEmptyLedger(initOptions);
    }
  }

  private normalize(parsed: LedgerData, initOptions: LedgerInitOptions): LedgerData {
    return {
      ...parsed,
      version: parsed.version || LEDGER_VERSION,
      issues: parsed.issues ?? {},
      events: parsed.events ?? [],
      openPrFailures: parsed.openPrFailures ?? [],
      budget: {
        llmCalls: parsed.budget?.llmCalls ?? 0,
        estimatedCostUsd: parsed.budget?.estimatedCostUsd ?? 0,
        maxLlmCalls: initOptions.maxLlmCallsPerNight,
        maxEstimatedCostUsd: initOptions.maxEstimatedCostUsd,
        issuesSelectedThisNight: parsed.budget?.issuesSelectedThisNight ?? 0,
        maxIssuesPerNight: initOptions.maxIssuesPerNight,
      },
    };
  }

  get path(): string {
    return this.filePath;
  }

  get snapshot(): LedgerData {
    return this.data;
  }

  get detectedCrashPid(): number | null {
    return this.crashedPreviousPid;
  }

  save(): void {
    this.data.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.filePath, this.data);
  }

  markProcessStart(pid: number = process.pid): { recoveredFromCrash: boolean; previousPid: number | null } {
    const now = new Date().toISOString();
    const previousPid = this.crashedPreviousPid;
    const recoveredFromCrash = previousPid !== null;

    if (recoveredFromCrash) {
      this.recordEvent("PROCESS_CRASH_DETECTED", `Previous process (pid=${previousPid}) exited without clean shutdown.`, {
        pid: previousPid,
        metadata: {
          lastHeartbeatAt: this.data.activeProcess?.heartbeatAt,
          interruptedIssueKey: this.data.activeProcess?.currentIssueKey,
          interruptedAgent: this.data.activeProcess?.currentAgent,
        },
      });
      this.crashedPreviousPid = null;
    }

    this.data.activeProcess = {
      pid,
      startedAt: now,
      heartbeatAt: now,
      currentIssueKey: null,
      currentAgent: "ORCHESTRATOR",
    };
    this.recordEvent("PROCESS_START", `Crew process started (pid=${pid}).`, { pid });
    this.save();
    return { recoveredFromCrash, previousPid };
  }

  heartbeat(currentAgent: AgentName | null, currentIssueKey: string | null): void {
    if (!this.data.activeProcess) return;
    this.data.activeProcess.heartbeatAt = new Date().toISOString();
    this.data.activeProcess.currentAgent = currentAgent;
    this.data.activeProcess.currentIssueKey = currentIssueKey;
    this.save();
  }

  markProcessStop(reason: string): void {
    const pid = this.data.activeProcess?.pid ?? process.pid;
    this.data.activeProcess = null;
    this.recordEvent("PROCESS_STOP", `Crew process stopped cleanly: ${reason}`, { pid });
    this.save();
  }

  setOmegaWorkflowRunId(runId: string): void {
    this.data.omegaWorkflowRunId = runId;
    this.save();
  }

  upsertIssueFromSonar(issue: SonarIssue): { record: LedgerIssue; isNew: boolean } {
    const existing = this.data.issues[issue.key];
    const now = new Date().toISOString();
    if (existing) {
      existing.message = issue.message;
      existing.line = issue.line;
      existing.severity = issue.severity;
      existing.effort = issue.effort;
      existing.tags = issue.tags;
      existing.updatedAt = now;
      return { record: existing, isNew: false };
    }

    const record: LedgerIssue = {
      key: issue.key,
      rule: issue.rule,
      severity: issue.severity,
      type: issue.type,
      filePath: issue.filePath,
      line: issue.line,
      message: issue.message,
      effort: issue.effort,
      tags: issue.tags,
      state: "DISCOVERED",
      branchName: branchNameForIssue(issue.key),
      worktreePath: null,
      triageScore: 0,
      triageReason: null,
      skipReason: null,
      retryCount: 0,
      commitSha: null,
      prNumber: null,
      prUrl: null,
      lastGateStatus: null,
      lastFeedback: null,
      failureReason: null,
      attempts: [],
      history: [
        {
          from: null,
          to: "DISCOVERED",
          agent: "SCOUT",
          timestamp: now,
          reason: `Discovered ${issue.severity} ${issue.type} (${issue.rule})`,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    this.data.issues[issue.key] = record;
    this.save();
    return { record, isNew: true };
  }

  getIssue(key: string): LedgerIssue | undefined {
    return this.data.issues[key];
  }

  getAllIssues(): LedgerIssue[] {
    return Object.values(this.data.issues);
  }

  getResumableIssues(): LedgerIssue[] {
    return this.getAllIssues().filter((issue) => !isTerminalState(issue.state));
  }

  transition(
    issueKey: string,
    to: IssueState,
    agent: AgentName,
    options?: {
      reason?: string | undefined;
      durationMs?: number | undefined;
      patch?: Partial<Omit<LedgerIssue, "key" | "history" | "state">> | undefined;
    },
  ): LedgerIssue {
    const issue = this.data.issues[issueKey];
    if (!issue) {
      throw new Error(`Issue ${issueKey} not found in ledger`);
    }
    assertTransition(issue.state, to, issueKey);
    const from = issue.state;
    const now = new Date().toISOString();

    if (options?.patch) {
      Object.assign(issue, options.patch);
    }

    issue.state = to;
    issue.updatedAt = now;
    issue.history.push({
      from,
      to,
      agent,
      timestamp: now,
      reason: options?.reason,
      durationMs: options?.durationMs,
    });

    // Persist BEFORE returning so the caller never runs side effects ahead of saved state.
    this.save();
    return issue;
  }

  recordAttempt(issueKey: string, attempt: FixAttempt): void {
    const issue = this.data.issues[issueKey];
    if (!issue) throw new Error(`Issue ${issueKey} not found in ledger`);
    issue.attempts.push(attempt);
    issue.updatedAt = new Date().toISOString();
    this.save();
  }

  incrementSelectedCount(): void {
    this.data.budget.issuesSelectedThisNight += 1;
    this.save();
  }

  recordLlmSpend(calls: number, estimatedCostUsd: number): void {
    this.data.budget.llmCalls += calls;
    this.data.budget.estimatedCostUsd = Number(
      (this.data.budget.estimatedCostUsd + estimatedCostUsd).toFixed(6),
    );
    this.save();
  }

  recordCycleComplete(): void {
    this.data.cyclesCompleted += 1;
    this.save();
  }

  setMainGate(gate: QualityGateStatus): void {
    this.data.lastMainGate = gate;
    this.save();
  }

  setOpenPrFailures(failures: PullRequestCheckFailure[]): void {
    this.data.openPrFailures = failures;
    this.save();
  }

  recordEvent(
    type: SystemEventType,
    message: string,
    extra?: {
      pid?: number | undefined;
      cycle?: number | undefined;
      issueKey?: string | undefined;
      metadata?: Record<string, unknown> | undefined;
    },
  ): SystemEvent {
    const event: SystemEvent = {
      type,
      timestamp: new Date().toISOString(),
      message,
      pid: extra?.pid,
      cycle: extra?.cycle,
      issueKey: extra?.issueKey,
      metadata: extra?.metadata,
    };
    this.data.events.push(event);
    this.save();
    return event;
  }
}
