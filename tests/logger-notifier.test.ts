import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { collectSecrets, loadConfig } from "../crew/config.js";
import { NightShiftLogger, redactSecrets } from "../crew/lib/logger.js";
import { Notifier } from "../crew/lib/notifier.js";

describe("logger, config & notifier", () => {
  it("redacts known secrets and common API token formats", () => {
    const raw =
      "Token ghp_abcdefghijklmnopqrstuvwxyz123456 and squ_123456789012345678901234 and supersecretvalue Bearer mysecrettokenvalue12345";
    const redacted = redactSecrets(raw, ["supersecretvalue"]);
    expect(redacted).not.toContain("ghp_");
    expect(redacted).not.toContain("squ_");
    expect(redacted).not.toContain("supersecretvalue");
    expect(redacted).not.toContain("mysecrettokenvalue12345");
    expect(redacted).toContain("[REDACTED]");
  });

  it("writes ISO-timestamped log lines to runs/night-shift-YYYY-MM-DD.log", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-log-"));
    try {
      const logger = new NightShiftLogger(dir, ["my-token-secret"], false);
      logger.info("FIXER", "Fixed issue with my-token-secret", {
        issueKey: "AZ-7",
        stateFrom: "BRANCHED",
        stateTo: "FIXED",
        durationMs: 420,
      });
      logger.warn("SCOUT", "Minor retry");
      logger.error("VERIFIER", "Gate failed");
      const content = readFileSync(logger.currentFile, "utf8");
      expect(content).toMatch(/^\d{4}-\d{2}-\d{2}T.*\[INFO\] \[FIXER\] \[AZ-7\] BRANCHED->FIXED \(420ms\)/);
      expect(content).not.toContain("my-token-secret");
      expect(content).toContain("[WARN] [SCOUT]");
      expect(content).toContain("[ERROR] [VERIFIER]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads config defaults and collects secrets cleanly", () => {
    const cfg = loadConfig(
      {
        SONAR_TOKEN: "squ_token123456",
        GITHUB_TOKEN: "ghp_token123456",
        DRY_RUN: "true",
        MAX_ISSUES_PER_NIGHT: "7",
        TIRION_PERMISSION_MODE: "fail-on-ask",
        SONAR_DATA_SOURCE: "cli",
      },
      process.cwd(),
    );
    expect(cfg.dryRun).toBe(true);
    expect(cfg.maxIssuesPerNight).toBe(7);
    expect(cfg.tirionPermissionMode).toBe("fail-on-ask");
    expect(cfg.sonarDataSource).toBe("cli");
    expect(collectSecrets(cfg)).toEqual(["squ_token123456", "ghp_token123456"]);
  });

  it("sends Slack & Discord notifications and respects dryRun", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () => new Response("ok", { status: 200 }));
    const notifier = new Notifier(
      {
        slackWebhookUrl: "https://hooks.slack.com/services/T/B/X",
        discordWebhookUrl: "https://discord.com/api/webhooks/1/2",
        secrets: ["secret-123456"],
      },
      mockFetch,
    );

    const dry = await notifier.send({ title: "Hi", markdown: "secret-123456" }, true);
    expect(dry.slackSent).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();

    const sent = await notifier.send({ title: "Hi", markdown: "secret-123456" }, false);
    expect(sent.slackSent).toBe(true);
    expect(sent.discordSent).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const body = String(mockFetch.mock.calls[0]?.[1]?.body ?? "");
    expect(body).not.toContain("secret-123456");
  });

  it("records webhook errors honestly without throwing", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () => new Response("bad", { status: 500 }));
    const notifier = new Notifier(
      { slackWebhookUrl: "https://hooks.slack.com/services/T/B/X", discordWebhookUrl: "" },
      mockFetch,
    );
    const res = await notifier.send({ title: "T", markdown: "M" });
    expect(res.slackSent).toBe(false);
    expect(res.errors[0]).toContain("500");
  });
});
