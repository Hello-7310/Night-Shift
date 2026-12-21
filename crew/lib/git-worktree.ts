import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DiffStats } from "../types.js";
import { assertNotProtectedBranch } from "./guardrails.js";

const execFileAsync = promisify(execFile);

export function parseNumstat(numstatOutput: string, deletedOutput: string = ""): DiffStats {
  const files: string[] = [];
  let additions = 0;
  let deletions = 0;

  for (const line of numstatOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\t+/);
    if (parts.length < 3) continue;
    const addRaw = parts[0] ?? "0";
    const delRaw = parts[1] ?? "0";
    const file = parts.slice(2).join("\t");
    files.push(file.replace(/\\/g, "/"));
    const add = addRaw === "-" ? 0 : Number.parseInt(addRaw, 10) || 0;
    const del = delRaw === "-" ? 0 : Number.parseInt(delRaw, 10) || 0;
    additions += add;
    deletions += del;
  }

  const deletedFiles = deletedOutput
    .split(/\r?\n/)
    .map((f) => f.trim().replace(/\\/g, "/"))
    .filter((f) => f.length > 0);

  return {
    files,
    additions,
    deletions,
    deletedFiles,
    totalChangedLines: additions + deletions,
    rawStat: `${files.length} file(s), +${additions}/-${deletions}`,
  };
}

export class GitWorktreeManager {
  private readonly repoPath: string;
  private readonly baseBranch: string;
  private readonly worktreesRoot: string;

  constructor(repoPath: string, baseBranch: string = "main", worktreesRoot?: string) {
    this.repoPath = resolve(repoPath);
    this.baseBranch = baseBranch;
    this.worktreesRoot = worktreesRoot ? resolve(worktreesRoot) : resolve(process.cwd(), ".worktrees");
  }

  private linkNodeModulesIfNeeded(worktreePath: string): void {
    const sourceModules = join(this.repoPath, "node_modules");
    const targetModules = join(worktreePath, "node_modules");
    if (!existsSync(sourceModules) || existsSync(targetModules)) return;
    try {
      symlinkSync(sourceModules, targetModules, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Optional optimization; verifier can still run tests if repo needs no linking.
    }
  }

  private unlinkNodeModulesIfLinked(worktreePath: string): void {
    const targetModules = join(worktreePath, "node_modules");
    try {
      const stat = lstatSync(targetModules);
      if (stat.isSymbolicLink()) {
        unlinkSync(targetModules);
      }
    } catch {
      // Not present or not a symlink.
    }
  }

  private async git(args: string[], cwd: string = this.repoPath): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000,
    });
    return stdout.trim();
  }

  async isGitRepository(): Promise<boolean> {
    try {
      const result = await this.git(["rev-parse", "--is-inside-work-tree"]);
      return result === "true";
    } catch {
      return false;
    }
  }

  async branchExists(branchName: string): Promise<boolean> {
    try {
      await this.git(["rev-parse", "--verify", `refs/heads/${branchName}`]);
      return true;
    } catch {
      return false;
    }
  }

  async getFixCommitOnBranch(branchName: string): Promise<string | null> {
    const exists = await this.branchExists(branchName);
    if (!exists) return null;
    try {
      const ahead = await this.git(["rev-list", "--count", `${this.baseBranch}..${branchName}`]);
      if (Number.parseInt(ahead, 10) > 0) {
        return await this.git(["rev-parse", branchName]);
      }
      return null;
    } catch {
      return null;
    }
  }

  async ensureWorktree(branchName: string, slug: string): Promise<{ worktreePath: string; created: boolean }> {
    assertNotProtectedBranch(branchName, this.baseBranch);
    mkdirSync(this.worktreesRoot, { recursive: true });
    const worktreePath = join(this.worktreesRoot, slug.replace(/[^a-zA-Z0-9._-]+/g, "-"));

    if (existsSync(join(worktreePath, ".git"))) {
      this.linkNodeModulesIfNeeded(worktreePath);
      return { worktreePath, created: false };
    }

    const exists = await this.branchExists(branchName);
    if (exists) {
      await this.git(["worktree", "add", worktreePath, branchName]);
    } else {
      await this.git(["worktree", "add", "-b", branchName, worktreePath, this.baseBranch]);
    }
    this.linkNodeModulesIfNeeded(worktreePath);
    return { worktreePath, created: true };
  }

  async getWorkingDiff(worktreePath: string): Promise<{ stats: DiffStats; patch: string }> {
    await this.git(["add", "-A"], worktreePath);
    const numstat = await this.git(["diff", "--cached", "--numstat"], worktreePath);
    const deleted = await this.git(["diff", "--cached", "--diff-filter=D", "--name-only"], worktreePath);
    const patch = await this.git(["diff", "--cached"], worktreePath);
    return {
      stats: parseNumstat(numstat, deleted),
      patch,
    };
  }

  async resetWorktree(worktreePath: string): Promise<void> {
    await this.git(["reset", "--hard", "HEAD"], worktreePath);
    await this.git(["clean", "-fd"], worktreePath);
  }

  async commitChanges(worktreePath: string, branchName: string, message: string): Promise<string> {
    assertNotProtectedBranch(branchName, this.baseBranch);
    await this.git(["add", "-A"], worktreePath);
    await this.git(["commit", "-m", message], worktreePath);
    return await this.git(["rev-parse", "HEAD"], worktreePath);
  }

  async pushBranch(branchName: string, worktreePath?: string): Promise<void> {
    assertNotProtectedBranch(branchName, this.baseBranch);
    await this.git(["push", "-u", "origin", branchName], worktreePath ?? this.repoPath);
  }

  async removeWorktree(worktreePath: string): Promise<void> {
    if (!existsSync(worktreePath)) return;
    this.unlinkNodeModulesIfLinked(worktreePath);
    try {
      await this.git(["worktree", "remove", "--force", worktreePath]);
    } catch {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  }
}
