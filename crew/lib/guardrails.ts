import { existsSync } from "node:fs";
import type { BudgetState, DiffStats, GuardrailResult, GuardrailViolation } from "../types.js";

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /^\.github\//i,
  /^sonar-project\.properties$/i,
  /\.sonarcloud\.properties$/i,
  /^package(?:-lock)?\.json$/i,
  /^pnpm-lock\.yaml$/i,
  /^yarn\.lock$/i,
  /^tsconfig.*\.json$/i,
  /^eslint\.config\./i,
  /^\.eslintrc/i,
  /^vitest\.config\./i,
  /^jest\.config\./i,
  /^\.env/i,
  /^Dockerfile/i,
  /^docker-compose/i,
  /^Makefile$/i,
  /^scripts\//i,
];

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:tests?|__tests__|spec)\//i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
];

const SONAR_WEAKENING_PATTERNS: readonly RegExp[] = [
  /\+.*NOSONAR\b/,
  /\+.*sonar\.exclusions\s*=/i,
  /\+.*eslint-disable(?!-next-line\s+@typescript-eslint\/consistent-type)/,
  /\+.*@ts-ignore\b/,
  /\+.*@ts-nocheck\b/,
  /\+.*@ts-expect-error\b/,
  /\+.*it\.skip\(/,
  /\+.*test\.skip\(/,
  /\+.*describe\.skip\(/,
];

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isConfigOrCiPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isPathAllowed(filePath: string, allowedPrefixes: readonly string[]): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (isConfigOrCiPath(normalized)) return false;
  return allowedPrefixes.some((prefix) => {
    const cleanPrefix = normalizeRepoPath(prefix);
    return normalized.startsWith(cleanPrefix);
  });
}

export function assertNotProtectedBranch(branchName: string, baseBranch: string): void {
  const normalized = branchName.trim();
  if (normalized === baseBranch || normalized === "main" || normalized === "master") {
    throw new Error(`Guardrail blocked write to protected branch "${normalized}"`);
  }
}

export interface DiffGuardrailOptions {
  allowedPathPrefixes: readonly string[];
  maxChangedLines: number;
  patchText: string;
}

export function evaluateDiffGuardrails(
  diff: DiffStats,
  options: DiffGuardrailOptions,
): GuardrailResult {
  const violations: GuardrailViolation[] = [];

  if (diff.files.length === 0 || diff.totalChangedLines === 0) {
    violations.push({
      code: "EMPTY_DIFF",
      message: "Tirion produced no file changes.",
    });
    return { allowed: false, violations };
  }

  for (const file of diff.files) {
    const normalized = normalizeRepoPath(file);
    if (isConfigOrCiPath(normalized)) {
      violations.push({
        code: "CONFIG_OR_CI_TOUCHED",
        message: `Forbidden config/CI file touched: ${normalized}`,
        file: normalized,
      });
    } else if (!isPathAllowed(normalized, options.allowedPathPrefixes)) {
      violations.push({
        code: "PATH_NOT_ALLOWED",
        message: `File outside allowlist (${options.allowedPathPrefixes.join(", ")}): ${normalized}`,
        file: normalized,
      });
    }
  }

  for (const deleted of diff.deletedFiles) {
    const normalized = normalizeRepoPath(deleted);
    if (isTestFilePath(normalized)) {
      violations.push({
        code: "TEST_FILE_DELETED",
        message: `Deleting test file is forbidden: ${normalized}`,
        file: normalized,
      });
    }
  }

  if (diff.totalChangedLines > options.maxChangedLines) {
    violations.push({
      code: "MAX_LINES_EXCEEDED",
      message: `Diff has ${diff.totalChangedLines} changed lines (max allowed: ${options.maxChangedLines}).`,
    });
  }

  const addedLines = options.patchText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));

  for (const line of addedLines) {
    for (const pattern of SONAR_WEAKENING_PATTERNS) {
      if (pattern.test(line)) {
        violations.push({
          code: "SONAR_RULE_WEAKENED",
          message: `Patch appears to suppress/weaken checks: ${line.trim().slice(0, 120)}`,
        });
        break;
      }
    }
  }

  return { allowed: violations.length === 0, violations };
}

export function isKillSwitchEngaged(killSwitchFile: string): boolean {
  return existsSync(killSwitchFile);
}

export function checkBudgetAvailable(budget: BudgetState): { ok: boolean; reason?: string } {
  if (budget.llmCalls >= budget.maxLlmCalls) {
    return {
      ok: false,
      reason: `LLM call cap reached (${budget.llmCalls}/${budget.maxLlmCalls})`,
    };
  }
  if (budget.estimatedCostUsd >= budget.maxEstimatedCostUsd) {
    return {
      ok: false,
      reason: `Estimated USD spend cap reached ($${budget.estimatedCostUsd.toFixed(4)}/$${budget.maxEstimatedCostUsd.toFixed(2)})`,
    };
  }
  if (budget.issuesSelectedThisNight >= budget.maxIssuesPerNight) {
    return {
      ok: false,
      reason: `Max issues per night reached (${budget.issuesSelectedThisNight}/${budget.maxIssuesPerNight})`,
    };
  }
  return { ok: true };
}
