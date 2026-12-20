import { describe, expect, it, vi } from "vitest";
import type { Octokit } from "@octokit/rest";
import { GitHubClient } from "../crew/lib/github-client.js";

function createMockOctokit(overrides?: Partial<Record<string, unknown>>): Octokit {
  return {
    rest: {
      pulls: {
        list: vi.fn(async () => ({ data: [] })),
        create: vi.fn(async () => ({
          data: {
            number: 17,
            html_url: "https://github.com/org/repo/pull/17",
            head: { ref: "nightshift/AZ-1", sha: "abc123" },
            title: "fix",
            state: "open",
          },
        })),
      },
      checks: {
        listForRef: vi.fn(async () => ({
          data: {
            check_runs: [
              {
                name: "SonarQube Cloud Code Analysis",
                conclusion: "failure",
                output: { title: "Gate failed", summary: "Coverage below 80%" },
              },
            ],
          },
        })),
      },
      issues: {
        createComment: vi.fn(async () => ({ data: {} })),
      },
      ...overrides,
    },
  } as unknown as Octokit;
}

describe("GitHubClient", () => {
  it("opens a PR only when none exists and refuses main branch", async () => {
    const octokit = createMockOctokit();
    const gh = new GitHubClient(
      { token: "t", owner: "org", repo: "repo", baseBranch: "main", draft: false },
      octokit,
    );

    const pr = await gh.createPullRequest({ head: "nightshift/AZ-1", title: "fix", body: "body" });
    expect(pr.number).toBe(17);

    await expect(
      gh.createPullRequest({ head: "main", title: "bad", body: "bad" }),
    ).rejects.toThrow(/protected branch/);
  });

  it("reuses existing PR idempotently and parses failed checks", async () => {
    const list = vi.fn(async () => ({
      data: [
        {
          number: 9,
          html_url: "https://github.com/org/repo/pull/9",
          head: { ref: "nightshift/AZ-9", sha: "def456" },
          title: "existing",
          state: "open",
        },
      ],
    }));
    const octokit = createMockOctokit({
      pulls: { list, create: vi.fn() },
    });
    const gh = new GitHubClient(
      { token: "t", owner: "org", repo: "repo", baseBranch: "main", draft: false },
      octokit,
    );

    const pr = await gh.createPullRequest({ head: "nightshift/AZ-9", title: "dup", body: "dup" });
    expect(pr.number).toBe(9);

    const open = await gh.listOpenNightShiftPrs();
    expect(open).toHaveLength(1);
    const failures = await gh.getFailedChecksForPr(open[0]!);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.source).toBe("sonar");
    expect(failures[0]?.issueKey).toBe("AZ-9");
  });
});
