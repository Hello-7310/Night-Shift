import { isConfigOrCiPath, isPathAllowed, isTestFilePath } from "../lib/guardrails.js";
import type { NightShiftLogger } from "../lib/logger.js";
import type { LedgerStore } from "../state/ledger.js";
import type { LedgerIssue, SonarSeverity } from "../types.js";

const SEVERITY_WEIGHT: Readonly<Record<SonarSeverity, number>> = {
  BLOCKER: 100,
  CRITICAL: 80,
  MAJOR: 55,
  MINOR: 35,
  INFO: 15,
};

const RISKY_RULE_PATTERNS: readonly RegExp[] = [
  /security/i,
  /crypto/i,
  /injection/i,
  /xss/i,
  /csrf/i,
  /auth/i,
  /password/i,
  /secret/i,
  /ssrf/i,
  /regex.*dos/i,
  /cognitive.*complexity/i,
  /S3776/, // Cognitive complexity refactor
  /S138/, // Function has too many lines
  /S104/, // File has too many lines
  /S1200/, // Too many dependencies / architectural
];

const SAFE_EFFORT_MINUTES_MAX = 20;

function readNumberBeforeUnit(input: string, unit: string): number {
  const lower = input.toLowerCase();
  let idx = lower.indexOf(unit);
  while (idx >= 0) {
    let end = idx;
    while (end > 0 && lower.charAt(end - 1) === " ") end -= 1;
    let start = end;
    while (start > 0) {
      const code = lower.charCodeAt(start - 1);
      if (code < 48 || code > 57) break;
      start -= 1;
    }
    if (start < end) {
      return Number(lower.slice(start, end));
    }
    idx = lower.indexOf(unit, idx + unit.length);
  }
  return 0;
}

export function parseEffortMinutes(effort: string | null): number | null {
  if (!effort) return null;
  const hours = readNumberBeforeUnit(effort, "h");
  const mins = readNumberBeforeUnit(effort, "min");
  const total = hours * 60 + mins;
  return total > 0 ? total : null;
}

export interface TriageDecision {
  accept: boolean;
  score: number;
  reason: string;
}

export function evaluateIssueSafety(
  issue: LedgerIssue,
  allowedPathPrefixes: readonly string[],
): TriageDecision {
  if (issue.type === "SECURITY_HOTSPOT") {
    return {
      accept: false,
      score: 0,
      reason: "Skipped: security hotspots require human security review.",
    };
  }

  if (issue.type === "VULNERABILITY") {
    return {
      accept: false,
      score: 0,
      reason: "Skipped: vulnerabilities require human security validation.",
    };
  }

  if (isConfigOrCiPath(issue.filePath)) {
    return {
      accept: false,
      score: 0,
      reason: `Skipped: touches config/CI path (${issue.filePath}).`,
    };
  }

  if (isTestFilePath(issue.filePath)) {
    return {
      accept: false,
      score: 0,
      reason: `Skipped: test files are excluded from unattended edits (${issue.filePath}).`,
    };
  }

  if (!isPathAllowed(issue.filePath, allowedPathPrefixes)) {
    return {
      accept: false,
      score: 0,
      reason: `Skipped: path outside allowlist (${allowedPathPrefixes.join(", ")}): ${issue.filePath}`,
    };
  }

  for (const pattern of RISKY_RULE_PATTERNS) {
    if (pattern.test(issue.rule) || pattern.test(issue.message)) {
      return {
        accept: false,
        score: 0,
        reason: `Skipped: rule/description suggests large refactor or security-sensitive logic (${issue.rule}).`,
      };
    }
  }

  const effortMinutes = parseEffortMinutes(issue.effort);
  if (effortMinutes !== null && effortMinutes > SAFE_EFFORT_MINUTES_MAX) {
    return {
      accept: false,
      score: 0,
      reason: `Skipped: estimated effort ${effortMinutes}min exceeds safe local-fix cap (${SAFE_EFFORT_MINUTES_MAX}min).`,
    };
  }

  const baseScore = SEVERITY_WEIGHT[issue.severity];
  const typeBonus = issue.type === "BUG" ? 20 : 10;
  const effortBonus = effortMinutes !== null && effortMinutes <= 10 ? 15 : 5;
  const score = baseScore + typeBonus + effortBonus;

  return {
    accept: true,
    score,
    reason: `Accepted: safe local ${issue.type.toLowerCase()} fix (${issue.severity}, score=${score}).`,
  };
}

export interface TriagerResult {
  selected: LedgerIssue[];
  skipped: LedgerIssue[];
}

export function runTriager(deps: {
  ledger: LedgerStore;
  logger: NightShiftLogger;
  allowedPathPrefixes: readonly string[];
  maxIssuesPerNight: number;
}): TriagerResult {
  const startedAt = Date.now();
  const candidates = deps.ledger
    .getAllIssues()
    .filter((issue) => issue.state === "DISCOVERED");

  const scored: Array<{ issue: LedgerIssue; decision: TriageDecision }> = [];
  const skipped: LedgerIssue[] = [];

  for (const issue of candidates) {
    const decision = evaluateIssueSafety(issue, deps.allowedPathPrefixes);
    if (!decision.accept) {
      const updated = deps.ledger.transition(issue.key, "SKIPPED", "TRIAGER", {
        reason: decision.reason,
        patch: { skipReason: decision.reason, triageScore: 0 },
      });
      skipped.push(updated);
      deps.logger.info("TRIAGER", decision.reason, {
        issueKey: issue.key,
        stateFrom: "DISCOVERED",
        stateTo: "SKIPPED",
      });
    } else {
      scored.push({ issue, decision });
    }
  }

  scored.sort((a, b) => b.decision.score - a.decision.score);

  const selected: LedgerIssue[] = [];
  const remainingSlots = Math.max(
    0,
    deps.maxIssuesPerNight - deps.ledger.snapshot.budget.issuesSelectedThisNight,
  );

  for (let i = 0; i < scored.length; i += 1) {
    const entry = scored[i];
    if (!entry) continue;
    if (i < remainingSlots) {
      const updated = deps.ledger.transition(entry.issue.key, "TRIAGED", "TRIAGER", {
        reason: entry.decision.reason,
        patch: { triageScore: entry.decision.score, triageReason: entry.decision.reason },
      });
      deps.ledger.incrementSelectedCount();
      selected.push(updated);
      deps.logger.info("TRIAGER", entry.decision.reason, {
        issueKey: entry.issue.key,
        stateFrom: "DISCOVERED",
        stateTo: "TRIAGED",
      });
    } else {
      const capReason = `Skipped: nightly cap reached (${deps.maxIssuesPerNight} issues/night).`;
      const updated = deps.ledger.transition(entry.issue.key, "SKIPPED", "TRIAGER", {
        reason: capReason,
        patch: { skipReason: capReason, triageScore: entry.decision.score },
      });
      skipped.push(updated);
      deps.logger.info("TRIAGER", capReason, {
        issueKey: entry.issue.key,
        stateFrom: "DISCOVERED",
        stateTo: "SKIPPED",
      });
    }
  }

  deps.logger.info(
    "TRIAGER",
    `Triaged ${candidates.length} issue(s): ${selected.length} accepted, ${skipped.length} skipped.`,
    { durationMs: Date.now() - startedAt },
  );

  return { selected, skipped };
}
