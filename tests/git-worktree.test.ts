import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitWorktreeManager, parseNumstat } from "../crew/lib/git-worktree.js";

describe("GitWorktreeManager", () => {
  let root: string;
  let repo: string;
  let worktreesRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ns-git-"));
    repo = join(root, "repo");
    worktreesRoot = join(root, "wts");
    execFileSync("git", ["init", "-b", "main", repo]);
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "NightShift Test"], { cwd: repo });
    writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("parses git numstat and deleted file output", () => {
    const stats = parseNumstat("4\t2\tsrc/a.ts\n1\t0\tsrc/b.ts\n", "src/old.ts\n");
    expect(stats.files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(stats.additions).toBe(5);
    expect(stats.deletions).toBe(2);
    expect(stats.totalChangedLines).toBe(7);
    expect(stats.deletedFiles).toEqual(["src/old.ts"]);
  });

  it("creates isolated worktrees, computes diff, commits, detects idempotent fix commits, and cleans up", async () => {
    const mgr = new GitWorktreeManager(repo, "main", worktreesRoot);
    expect(await mgr.isGitRepository()).toBe(true);
    expect(await mgr.getFixCommitOnBranch("nightshift/AZ-1")).toBeNull();

    const wt1 = await mgr.ensureWorktree("nightshift/AZ-1", "AZ-1");
    expect(wt1.created).toBe(true);
    const wt2 = await mgr.ensureWorktree("nightshift/AZ-1", "AZ-1");
    expect(wt2.created).toBe(false);

    writeFileSync(join(wt1.worktreePath, "app.ts"), "export const a = 2;\n");
    const diff = await mgr.getWorkingDiff(wt1.worktreePath);
    expect(diff.stats.totalChangedLines).toBe(2);

    const sha = await mgr.commitChanges(wt1.worktreePath, "nightshift/AZ-1", "fix: AZ-1");
    expect(sha.length).toBeGreaterThanOrEqual(7);
    expect(await mgr.getFixCommitOnBranch("nightshift/AZ-1")).toBe(sha);

    await mgr.removeWorktree(wt1.worktreePath);
    expect(existsSync(wt1.worktreePath)).toBe(false);
  });

  it("refuses worktree or commit on protected main branch", async () => {
    const mgr = new GitWorktreeManager(repo, "main", worktreesRoot);
    await expect(mgr.ensureWorktree("main", "main")).rejects.toThrow(/protected branch/);
    await expect(mgr.pushBranch("main")).rejects.toThrow(/protected branch/);
  });
});
