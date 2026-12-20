import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEmptyLedger } from "../crew/state/ledger.js";
import { generateMorningReport } from "../report/generator.js";

describe("Morning Report generator", () => {
  it("generates Markdown and self-contained XSS-safe HTML dashboard", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-report-"));
    try {
      const ledger = createEmptyLedger({
        projectKey: "demo-org_app",
        maxIssuesPerNight: 10,
        maxLlmCallsPerNight: 100,
        maxEstimatedCostUsd: 5,
      });
      ledger.lastMainGate = { status: "OK", conditions: [], checkedAt: new Date().toISOString() };
      ledger.cyclesCompleted = 6;
      ledger.events.push({
        type: "PROCESS_CRASH_DETECTED",
        timestamp: "2026-12-20T02:11:00.000Z",
        message: "Previous process died",
      });
      ledger.events.push({
        type: "PROCESS_RESUME",
        timestamp: "2026-12-20T02:11:05.000Z",
        message: "RESUMED issue AZ-1 from FIXED (step 4 of 8)",
      });
      ledger.issues["AZ-1"] = {
        key: "AZ-1",
        rule: "typescript:S1481",
        severity: "MINOR",
        type: "CODE_SMELL",
        filePath: "src/app.ts",
        line: 8,
        message: "<script>alert(1)</script> unused var",
        effort: "5min",
        tags: [],
        state: "DONE",
        branchName: "nightshift/AZ-1",
        worktreePath: null,
        triageScore: 50,
        triageReason: "Accepted",
        skipReason: null,
        retryCount: 0,
        commitSha: "abc12345",
        prNumber: 42,
        prUrl: "https://github.com/org/repo/pull/42",
        lastGateStatus: { status: "OK", conditions: [], checkedAt: new Date().toISOString() },
        lastFeedback: null,
        failureReason: null,
        attempts: [],
        history: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      ledger.issues["AZ-2"] = {
        ...ledger.issues["AZ-1"],
        key: "AZ-2",
        state: "NEEDS_HUMAN",
        prNumber: null,
        prUrl: "javascript:alert(1)",
        failureReason: "Gate ERROR on coverage",
      };

      const generated = generateMorningReport({
        ledger,
        reportDir: dir,
        logFilePath: "runs/night-shift-2026-12-20.log",
        date: new Date("2026-12-20T07:00:00Z"),
      });

      expect(generated.markdown).toContain("Needs you: PR #42");
      expect(generated.markdown).toContain("PROCESS_CRASH_DETECTED");
      expect(generated.notificationBody).toContain("Gate (main): OK");

      const html = readFileSync(generated.latestHtmlPath, "utf8");
      expect(html).toContain("Morning Report");
      expect(html).toContain("PR #42");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).not.toContain('href="javascript:');
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
