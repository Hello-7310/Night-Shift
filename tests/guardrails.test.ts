import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNotProtectedBranch,
  checkBudgetAvailable,
  evaluateDiffGuardrails,
  isConfigOrCiPath,
  isKillSwitchEngaged,
  isPathAllowed,
  isTestFilePath,
} from "../crew/lib/guardrails.js";

describe("guardrails", () => {
  it("classifies config/CI and test paths accurately", () => {
    expect(isConfigOrCiPath(".github/workflows/sonar.yml")).toBe(true);
    expect(isConfigOrCiPath("sonar-project.properties")).toBe(true);
    expect(isConfigOrCiPath("package.json")).toBe(true);
    expect(isConfigOrCiPath("src/utils/math.ts")).toBe(false);

    expect(isTestFilePath("tests/foo.test.ts")).toBe(true);
    expect(isTestFilePath("src/foo.spec.ts")).toBe(true);
    expect(isTestFilePath("src/foo.ts")).toBe(false);

    expect(isPathAllowed("src/foo.ts", ["src/"])).toBe(true);
    expect(isPathAllowed("docs/readme.md", ["src/"])).toBe(false);
    expect(isPathAllowed("src/../.env", ["src/"])).toBe(true); // prefix check; config pattern checks root
    expect(isPathAllowed(".env", ["src/", ".env"])).toBe(false);
  });

  it("blocks writes to protected branches", () => {
    expect(() => assertNotProtectedBranch("main", "main")).toThrow(/protected branch/);
    expect(() => assertNotProtectedBranch("master", "trunk")).toThrow(/protected branch/);
    expect(() => assertNotProtectedBranch("nightshift/AZ-1", "main")).not.toThrow();
  });

  it("accepts small clean diffs inside allowlist", () => {
    const result = evaluateDiffGuardrails(
      {
        files: ["src/calc.ts"],
        additions: 2,
        deletions: 3,
        deletedFiles: [],
        totalChangedLines: 5,
        rawStat: "1 file(s), +2/-3",
      },
      {
        allowedPathPrefixes: ["src/"],
        maxChangedLines: 40,
        patchText: "--- a/src/calc.ts\n+++ b/src/calc.ts\n-const unused = 1;\n+export const used = 1;",
      },
    );
    expect(result.allowed).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("rejects empty diffs, config edits, oversized diffs, deleted tests, and rule suppressions", () => {
    const empty = evaluateDiffGuardrails(
      { files: [], additions: 0, deletions: 0, deletedFiles: [], totalChangedLines: 0, rawStat: "" },
      { allowedPathPrefixes: ["src/"], maxChangedLines: 40, patchText: "" },
    );
    expect(empty.allowed).toBe(false);
    expect(empty.violations[0]?.code).toBe("EMPTY_DIFF");

    const bad = evaluateDiffGuardrails(
      {
        files: [".github/workflows/sonar.yml", "other/file.ts", "tests/a.test.ts"],
        additions: 60,
        deletions: 30,
        deletedFiles: ["tests/a.test.ts"],
        totalChangedLines: 90,
        rawStat: "3 files",
      },
      {
        allowedPathPrefixes: ["src/"],
        maxChangedLines: 50,
        patchText: "+// NOSONAR\n+it.skip('broken', () => {});",
      },
    );
    const codes = bad.violations.map((v) => v.code);
    expect(codes).toContain("CONFIG_OR_CI_TOUCHED");
    expect(codes).toContain("PATH_NOT_ALLOWED");
    expect(codes).toContain("TEST_FILE_DELETED");
    expect(codes).toContain("MAX_LINES_EXCEEDED");
    expect(codes).toContain("SONAR_RULE_WEAKENED");
  });

  it("detects STOP kill switch file and budget limits", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-stop-"));
    const stopFile = join(dir, "STOP");
    expect(isKillSwitchEngaged(stopFile)).toBe(false);
    writeFileSync(stopFile, "stop");
    expect(isKillSwitchEngaged(stopFile)).toBe(true);
    rmSync(dir, { recursive: true, force: true });

    expect(
      checkBudgetAvailable({
        llmCalls: 1,
        estimatedCostUsd: 0.1,
        maxLlmCalls: 10,
        maxEstimatedCostUsd: 5,
        issuesSelectedThisNight: 1,
        maxIssuesPerNight: 5,
      }).ok,
    ).toBe(true);

    expect(
      checkBudgetAvailable({
        llmCalls: 10,
        estimatedCostUsd: 0.1,
        maxLlmCalls: 10,
        maxEstimatedCostUsd: 5,
        issuesSelectedThisNight: 1,
        maxIssuesPerNight: 5,
      }).ok,
    ).toBe(false);

    expect(
      checkBudgetAvailable({
        llmCalls: 1,
        estimatedCostUsd: 5,
        maxLlmCalls: 10,
        maxEstimatedCostUsd: 5,
        issuesSelectedThisNight: 1,
        maxIssuesPerNight: 5,
      }).ok,
    ).toBe(false);

    expect(
      checkBudgetAvailable({
        llmCalls: 1,
        estimatedCostUsd: 0.1,
        maxLlmCalls: 10,
        maxEstimatedCostUsd: 5,
        issuesSelectedThisNight: 5,
        maxIssuesPerNight: 5,
      }).ok,
    ).toBe(false);
  });
});
