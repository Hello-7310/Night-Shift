import { describe, expect, it } from "vitest";
import {
  assertTransition,
  branchNameForIssue,
  canTransition,
  formatResumeMessage,
  getStepProgress,
  isTerminalState,
  nextStageForResume,
  sanitizeBranchSlug,
} from "../crew/state/state-machine.js";

describe("state-machine", () => {
  it("allows valid happy-path transitions and self-transitions", () => {
    expect(canTransition("DISCOVERED", "TRIAGED")).toBe(true);
    expect(canTransition("TRIAGED", "BRANCHED")).toBe(true);
    expect(canTransition("BRANCHED", "FIXED")).toBe(true);
    expect(canTransition("FIXED", "TESTED")).toBe(true);
    expect(canTransition("TESTED", "GATE_PASSED")).toBe(true);
    expect(canTransition("GATE_PASSED", "PR_OPENED")).toBe(true);
    expect(canTransition("PR_OPENED", "DONE")).toBe(true);
    expect(canTransition("FIXED", "FIXED")).toBe(true);
  });

  it("rejects invalid transitions with descriptive error", () => {
    expect(canTransition("DISCOVERED", "DONE")).toBe(false);
    expect(canTransition("DONE", "BRANCHED")).toBe(false);
    expect(() => assertTransition("DISCOVERED", "DONE", "AZ-123")).toThrow(
      /Invalid state transition for issue AZ-123: DISCOVERED -> DONE/,
    );
  });

  it("identifies terminal states correctly", () => {
    expect(isTerminalState("DONE")).toBe(true);
    expect(isTerminalState("SKIPPED")).toBe(true);
    expect(isTerminalState("FAILED")).toBe(true);
    expect(isTerminalState("NEEDS_HUMAN")).toBe(true);
    expect(isTerminalState("BRANCHED")).toBe(false);
    expect(isTerminalState("FIXED")).toBe(false);
  });

  it("formats resume messages with exact step index", () => {
    expect(getStepProgress("DISCOVERED")).toEqual({ step: 1, total: 8 });
    expect(getStepProgress("FIXED")).toEqual({ step: 4, total: 8 });
    expect(getStepProgress("NEEDS_HUMAN")).toEqual({ step: 8, total: 8 });
    expect(formatResumeMessage("AZ-42", "FIXED")).toBe("RESUMED issue AZ-42 from FIXED (step 4 of 8)");
  });

  it("generates deterministic safe branch names", () => {
    expect(sanitizeBranchSlug("proj:AZ/123 foo!")).toBe("proj-AZ-123-foo");
    expect(sanitizeBranchSlug("!!!")).toBe("issue");
    expect(branchNameForIssue("AZ-99")).toBe("nightshift/AZ-99");
  });

  it("maps every state to the right next resume stage", () => {
    expect(nextStageForResume("DISCOVERED")).toBe("TRIAGE");
    expect(nextStageForResume("TRIAGED")).toBe("BRANCH");
    expect(nextStageForResume("BRANCHED")).toBe("FIX");
    expect(nextStageForResume("FIXED")).toBe("VERIFY");
    expect(nextStageForResume("PR_OPENED")).toBe("VERIFY");
    expect(nextStageForResume("TESTED")).toBe("GATEKEEP");
    expect(nextStageForResume("GATE_PASSED")).toBe("GATEKEEP");
    expect(nextStageForResume("DONE")).toBe("COMPLETE");
    expect(nextStageForResume("SKIPPED")).toBe("NONE");
    expect(nextStageForResume("FAILED")).toBe("NONE");
    expect(nextStageForResume("NEEDS_HUMAN")).toBe("NONE");
  });
});
