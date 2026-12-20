export const ISSUE_STATES = [
  "DISCOVERED",
  "TRIAGED",
  "BRANCHED",
  "FIXED",
  "TESTED",
  "PR_OPENED",
  "GATE_PASSED",
  "DONE",
  "SKIPPED",
  "FAILED",
  "NEEDS_HUMAN",
] as const;

export type IssueState = (typeof ISSUE_STATES)[number];

export const HAPPY_PATH_STATES: readonly IssueState[] = [
  "DISCOVERED",
  "TRIAGED",
  "BRANCHED",
  "FIXED",
  "TESTED",
  "PR_OPENED",
  "GATE_PASSED",
  "DONE",
] as const;

export const TERMINAL_STATES: ReadonlySet<IssueState> = new Set([
  "DONE",
  "SKIPPED",
  "FAILED",
  "NEEDS_HUMAN",
]);

export type SonarSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
export type SonarIssueType = "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: SonarSeverity;
  type: SonarIssueType;
  component: string;
  filePath: string;
  line: number | null;
  message: string;
  effort: string | null;
  tags: string[];
  status: string;
  creationDate: string | null;
}

export interface QualityGateCondition {
  status: "OK" | "WARN" | "ERROR";
  metricKey: string;
  comparator?: string | undefined;
  errorThreshold?: string | undefined;
  actualValue?: string | undefined;
}

export interface QualityGateStatus {
  status: "OK" | "WARN" | "ERROR" | "NONE";
  conditions: QualityGateCondition[];
  pullRequest?: string | undefined;
  checkedAt: string;
}

export interface PullRequestCheckFailure {
  prNumber: number;
  branch: string;
  issueKey: string | null;
  source: "sonar" | "ci";
  summary: string;
  details: string;
  detectedAt: string;
}

export interface IssueTransition {
  from: IssueState | null;
  to: IssueState;
  agent: AgentName;
  timestamp: string;
  reason?: string | undefined;
  durationMs?: number | undefined;
}

export interface FixAttempt {
  attempt: number;
  startedAt: string;
  finishedAt?: string | undefined;
  tirionExitCode?: number | undefined;
  changedLines?: number | undefined;
  filesTouched?: string[] | undefined;
  commitSha?: string | undefined;
  testPassed?: boolean | undefined;
  testSummary?: string | undefined;
  gateStatus?: QualityGateStatus["status"] | undefined;
  error?: string | undefined;
}

export interface LedgerIssue {
  key: string;
  rule: string;
  severity: SonarSeverity;
  type: SonarIssueType;
  filePath: string;
  line: number | null;
  message: string;
  effort: string | null;
  tags: string[];
  state: IssueState;
  branchName: string;
  worktreePath: string | null;
  triageScore: number;
  triageReason: string | null;
  skipReason: string | null;
  retryCount: number;
  commitSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  lastGateStatus: QualityGateStatus | null;
  lastFeedback: string | null;
  failureReason: string | null;
  attempts: FixAttempt[];
  history: IssueTransition[];
  createdAt: string;
  updatedAt: string;
}

export type AgentName =
  | "SCOUT"
  | "TRIAGER"
  | "FIXER"
  | "VERIFIER"
  | "GATEKEEPER"
  | "REPORTER"
  | "ORCHESTRATOR";

export type SystemEventType =
  | "PROCESS_START"
  | "PROCESS_STOP"
  | "PROCESS_CRASH_DETECTED"
  | "PROCESS_RESUME"
  | "CYCLE_START"
  | "CYCLE_END"
  | "KILL_SWITCH"
  | "BUDGET_CAP_REACHED"
  | "PR_RECHECK";

export interface SystemEvent {
  type: SystemEventType;
  timestamp: string;
  message: string;
  pid?: number | undefined;
  cycle?: number | undefined;
  issueKey?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface BudgetState {
  llmCalls: number;
  estimatedCostUsd: number;
  maxLlmCalls: number;
  maxEstimatedCostUsd: number;
  issuesSelectedThisNight: number;
  maxIssuesPerNight: number;
}

export interface ActiveProcessLock {
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  currentIssueKey: string | null;
  currentAgent: AgentName | null;
}

export interface LedgerData {
  version: number;
  runId: string;
  projectKey: string;
  startedAt: string;
  updatedAt: string;
  cyclesCompleted: number;
  activeProcess: ActiveProcessLock | null;
  budget: BudgetState;
  issues: Record<string, LedgerIssue>;
  events: SystemEvent[];
  openPrFailures: PullRequestCheckFailure[];
  lastMainGate: QualityGateStatus | null;
  omegaWorkflowRunId: string | null;
}

export interface DiffStats {
  files: string[];
  additions: number;
  deletions: number;
  deletedFiles: string[];
  totalChangedLines: number;
  rawStat: string;
}

export interface GuardrailViolation {
  code:
    | "PATH_NOT_ALLOWED"
    | "CONFIG_OR_CI_TOUCHED"
    | "MAX_LINES_EXCEEDED"
    | "TEST_FILE_DELETED"
    | "SONAR_RULE_WEAKENED"
    | "EMPTY_DIFF"
    | "MAIN_BRANCH_FORBIDDEN";
  message: string;
  file?: string | undefined;
}

export interface GuardrailResult {
  allowed: boolean;
  violations: GuardrailViolation[];
}

export interface TirionRunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  lastMessage: string;
  sessionId: string | null;
  eventsCount: number;
  stderr: string;
  estimatedCostUsd: number;
}

export interface LogEntry {
  timestamp: string;
  level: "INFO" | "WARN" | "ERROR" | "DEBUG";
  agent: AgentName;
  issueKey?: string | undefined;
  stateFrom?: IssueState | null | undefined;
  stateTo?: IssueState | undefined;
  durationMs?: number | undefined;
  message: string;
  details?: Record<string, unknown> | undefined;
}
