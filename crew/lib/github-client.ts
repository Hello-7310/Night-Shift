import { Octokit } from "@octokit/rest";
import type { PullRequestCheckFailure } from "../types.js";

export interface GitHubClientConfig {
  token: string;
  owner: string;
  repo: string;
  baseBranch: string;
  draft: boolean;
}

export interface PullRequestSummary {
  number: number;
  url: string;
  headRef: string;
  headSha: string;
  title: string;
  state: string;
}

export interface CreatePullRequestInput {
  head: string;
  title: string;
  body: string;
  base?: string | undefined;
  draft?: boolean | undefined;
}

export class GitHubClient {
  private readonly cfg: GitHubClientConfig;
  private readonly octokit: Octokit | null;

  constructor(cfg: GitHubClientConfig, octokitOverride?: Octokit) {
    this.cfg = cfg;
    if (octokitOverride) {
      this.octokit = octokitOverride;
    } else if (cfg.token && cfg.owner && cfg.repo) {
      this.octokit = new Octokit({ auth: cfg.token });
    } else {
      this.octokit = null;
    }
  }

  get isConfigured(): boolean {
    return this.octokit !== null && this.cfg.owner.length > 0 && this.cfg.repo.length > 0;
  }

  private requireClient(): Octokit {
    if (!this.octokit) {
      throw new Error("GitHub client is not configured (set GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO).");
    }
    return this.octokit;
  }

  async findOpenPrForBranch(branch: string): Promise<PullRequestSummary | null> {
    if (!this.isConfigured) return null;
    const octokit = this.requireClient();
    const { data } = await octokit.rest.pulls.list({
      owner: this.cfg.owner,
      repo: this.cfg.repo,
      state: "open",
      head: `${this.cfg.owner}:${branch}`,
      per_page: 5,
    });
    const first = data[0];
    if (!first) return null;
    return {
      number: first.number,
      url: first.html_url,
      headRef: first.head.ref,
      headSha: first.head.sha,
      title: first.title,
      state: first.state,
    };
  }

  async listOpenNightShiftPrs(): Promise<PullRequestSummary[]> {
    if (!this.isConfigured) return [];
    const octokit = this.requireClient();
    const { data } = await octokit.rest.pulls.list({
      owner: this.cfg.owner,
      repo: this.cfg.repo,
      state: "open",
      per_page: 50,
    });
    return data
      .filter((pr) => pr.head.ref.startsWith("nightshift/"))
      .map((pr) => ({
        number: pr.number,
        url: pr.html_url,
        headRef: pr.head.ref,
        headSha: pr.head.sha,
        title: pr.title,
        state: pr.state,
      }));
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequestSummary> {
    const existing = await this.findOpenPrForBranch(input.head);
    if (existing) {
      return existing;
    }
    const base = input.base ?? this.cfg.baseBranch;
    if (input.head === base || input.head === "main" || input.head === "master") {
      throw new Error(`Refusing to open PR from protected branch "${input.head}"`);
    }

    const octokit = this.requireClient();
    const { data } = await octokit.rest.pulls.create({
      owner: this.cfg.owner,
      repo: this.cfg.repo,
      head: input.head,
      base,
      title: input.title,
      body: input.body,
      draft: input.draft ?? this.cfg.draft,
    });

    return {
      number: data.number,
      url: data.html_url,
      headRef: data.head.ref,
      headSha: data.head.sha,
      title: data.title,
      state: data.state,
    };
  }

  async getFailedChecksForPr(pr: PullRequestSummary): Promise<PullRequestCheckFailure[]> {
    if (!this.isConfigured) return [];
    const octokit = this.requireClient();
    const { data } = await octokit.rest.checks.listForRef({
      owner: this.cfg.owner,
      repo: this.cfg.repo,
      ref: pr.headSha,
      per_page: 50,
    });

    const issueKey = pr.headRef.startsWith("nightshift/")
      ? pr.headRef.slice("nightshift/".length)
      : null;

    const failures: PullRequestCheckFailure[] = [];
    for (const run of data.check_runs) {
      if (run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "action_required") {
        const isSonar = /sonar/i.test(run.name);
        failures.push({
          prNumber: pr.number,
          branch: pr.headRef,
          issueKey,
          source: isSonar ? "sonar" : "ci",
          summary: `${run.name}: ${run.conclusion}`,
          details: run.output.summary ?? run.output.title ?? "Check failed without summary.",
          detectedAt: new Date().toISOString(),
        });
      }
    }
    return failures;
  }

  async addPrComment(prNumber: number, body: string): Promise<void> {
    if (!this.isConfigured) return;
    const octokit = this.requireClient();
    await octokit.rest.issues.createComment({
      owner: this.cfg.owner,
      repo: this.cfg.repo,
      issue_number: prNumber,
      body,
    });
  }
}
