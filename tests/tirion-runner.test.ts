import { describe, expect, it } from "vitest";
import {
  buildIssueFixPrompt,
  buildTirionArgs,
  parseTirionJsonlStream,
} from "../crew/lib/tirion-runner.js";

describe("tirion-runner helpers", () => {
  it("parses JSONL stream events including session id, cost, and final text", () => {
    const stream = [
      JSON.stringify({ type: "stream_header", session_id: "sess-123" }),
      JSON.stringify({ type: "progress", message: "Inspecting file" }),
      JSON.stringify({ type: "assistant", text: "Removed unused variable.", cost_usd: 0.012 }),
      "plain fallback diagnostic",
    ].join("\n");

    const parsed = parseTirionJsonlStream(stream);
    expect(parsed.sessionId).toBe("sess-123");
    expect(parsed.eventsCount).toBe(4);
    expect(parsed.lastMessage).toBe("Removed unused variable.");
    expect(parsed.estimatedCostUsd).toBeCloseTo(0.012, 4);
  });

  it("parses real Tirion v0.5.0.983 nested JSONL stream events", () => {
    const stream = [
      JSON.stringify({ type: "stream_header", data: { session_id: "sess_real_42", model: "gemini-3.5-flash-lite" } }),
      JSON.stringify({ type: "text_delta", data: "OK" }),
      JSON.stringify({
        type: "completed",
        data: {
          text: "Removed unused import.",
          cost: { estimated_usd_micros: 3282 },
        },
      }),
    ].join("\n");

    const parsed = parseTirionJsonlStream(stream);
    expect(parsed.sessionId).toBe("sess_real_42");
    expect(parsed.eventsCount).toBe(3);
    expect(parsed.lastMessage).toBe("Removed unused import.");
    expect(parsed.estimatedCostUsd).toBeCloseTo(0.003282, 6);
  });

  it("builds safe headless args for tirion --prompt", () => {
    const args = buildTirionArgs(
      {
        bin: "tirion",
        timeoutSeconds: 180,
        permissionMode: "allow-and-record",
        buildProviderProfile: "my-prof",
        buildBaseModel: "gpt-test",
      },
      { cwd: "/repo", prompt: "Fix AZ-1", issueKey: "AZ-1", ephemeral: true },
      "/tmp/last.txt",
      "/tmp/res.json",
    );
    expect(args).toContain("--prompt");
    expect(args).toContain("jsonl");
    expect(args).toContain("allow-and-record");
    expect(args).toContain("--ephemeral");
    expect(args).toContain("--build-provider-profile");
    expect(args).toContain("--build-base-model");
  });

  it("builds focused fix prompts including previous feedback when retrying", () => {
    const prompt = buildIssueFixPrompt({
      issueKey: "AZ-5",
      rule: "typescript:S1481",
      severity: "MINOR",
      type: "CODE_SMELL",
      filePath: "src/app.ts",
      line: 10,
      message: "Remove unused variable x",
      maxChangedLines: 40,
      feedback: "Tests failed on line 12",
    });
    expect(prompt).toContain("AZ-5");
    expect(prompt).toContain("src/app.ts:10");
    expect(prompt).toContain("NOSONAR");
    expect(prompt).toContain("Tests failed on line 12");
  });
});
