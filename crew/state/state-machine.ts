import { HAPPY_PATH_STATES, TERMINAL_STATES, type IssueState } from "../types.js";

const VALID_TRANSITIONS: Readonly<Record<IssueState, readonly IssueState[]>> = {
  DISCOVERED: ["TRIAGED", "SKIPPED", "FAILED"],
  TRIAGED: ["BRANCHED", "SKIPPED", "FAILED"],
  BRANCHED: ["FIXED", "FAILED", "NEEDS_HUMAN", "SKIPPED"],
  FIXED: ["TESTED", "BRANCHED", "FAILED", "NEEDS_HUMAN"],
  TESTED: ["PR_OPENED", "GATE_PASSED", "BRANCHED", "FAILED", "NEEDS_HUMAN"],
  PR_OPENED: ["GATE_PASSED", "BRANCHED", "FAILED", "NEEDS_HUMAN", "DONE"],
  GATE_PASSED: ["PR_OPENED", "DONE", "NEEDS_HUMAN", "FAILED"],
  DONE: [],
  SKIPPED: ["TRIAGED"],
  FAILED: ["TRIAGED", "BRANCHED", "NEEDS_HUMAN"],
  NEEDS_HUMAN: ["BRANCHED", "DONE"],
};

export function canTransition(from: IssueState, to: IssueState): boolean {
  if (from === to) return true;
  return VALID_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: IssueState, to: IssueState, issueKey: string): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid state transition for issue ${issueKey}: ${from} -> ${to}`);
  }
}

export function isTerminalState(state: IssueState): boolean {
  return TERMINAL_STATES.has(state);
}

export function getStepProgress(state: IssueState): { step: number; total: number } {
  const total = HAPPY_PATH_STATES.length;
  const idx = HAPPY_PATH_STATES.indexOf(state);
  if (idx >= 0) {
    return { step: idx + 1, total };
  }
  return { step: total, total };
}

export function formatResumeMessage(issueKey: string, state: IssueState): string {
  const { step, total } = getStepProgress(state);
  return `RESUMED issue ${issueKey} from ${state} (step ${step} of ${total})`;
}

export function sanitizeBranchSlug(issueKey: string): string {
  const replaced = issueKey.replace(/[^a-zA-Z0-9._-]+/g, "-");
  let start = 0;
  let end = replaced.length;
  while (start < end && replaced[start] === "-") start += 1;
  while (end > start && replaced[end - 1] === "-") end -= 1;
  const cleaned = replaced.slice(start, end);
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "issue";
}

export function branchNameForIssue(issueKey: string): string {
  return `nightshift/${sanitizeBranchSlug(issueKey)}`;
}

export function nextStageForResume(state: IssueState):
  | "TRIAGE"
  | "BRANCH"
  | "FIX"
  | "VERIFY"
  | "GATEKEEP"
  | "COMPLETE"
  | "NONE" {
  switch (state) {
    case "DISCOVERED":
      return "TRIAGE";
    case "TRIAGED":
      return "BRANCH";
    case "BRANCHED":
      return "FIX";
    case "FIXED":
      return "VERIFY";
    case "TESTED":
      return "GATEKEEP";
    case "PR_OPENED":
      return "VERIFY";
    case "GATE_PASSED":
      return "GATEKEEP";
    case "DONE":
      return "COMPLETE";
    case "SKIPPED":
    case "FAILED":
    case "NEEDS_HUMAN":
      return "NONE";
  }
}
