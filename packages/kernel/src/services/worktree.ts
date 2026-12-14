import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { BoardItem, ItemAutonomy, WorkingFile, WorktreeConfig } from "@keel/shared";
import { DEFAULT_WORKTREE_CONFIG } from "../config/agents.ts";
import { KernelError } from "../infrastructure/errors.ts";
import { submissionRef, type BlackboardService } from "./blackboard.ts";

export interface WorktreeInfo {
  itemId: string;
  repoRoot: string;
  branch: string;
  targetBranch: string;
  path: string;
  created: boolean;
}

export interface WorktreeMergeResult {
  ok: boolean;
  skipped?: boolean;
  commitSha?: string;
  filesChanged?: string[];
  conflict?: boolean;
  conflictFiles?: string[];
  /** The main checkout is not ready for a merge. */
  blocked?: boolean;
  blockedFiles?: string[];
  error?: string;
}

export interface ScratchWorktree {
  repoRoot: string;
  path: string;
  ref: string;
}

/** Files git refuses to overwrite during a merge ("... would be overwritten by merge"). */
export function parseMergeBlockedFiles(output: string): string[] | null {
  if (!/would be overwritten by merge|commit your changes or stash them|Please move or remove them/i.test(output)) {
    return null;
  }
  const files: string[] = [];
  let inList = false;
  for (const line of output.split(/\r?\n/)) {
    if (/would be overwritten by merge:?\s*$/i.test(line)) {
      inList = true;
      continue;
    }
    if (inList) {
      if (/^\s+\S/.test(line)) {
        files.push(line.trim());
      } else {
        inList = false;
      }
    }
  }
  return files;
}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: string[]): GitResult {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "Never",
    },
  });
  return {
    status: res.status,
    stdout: args.includes("-z") ? res.stdout ?? "" : (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

/** Non-blocking git: offers and reviews start/stop often and must not stall the kernel's HTTP loop. */
function runGitAsync(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout: stdout.trim(), stderr: `${stderr}${err.message}`.trim() });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/** Path from a `git status --porcelain` line (runGit trims, so the first line may lose its leading space). */
function porcelainPath(line: string): string {
  return line.replace(/^\s*\S{1,2}\s+/, "").trim();
}

/** Entries of `git worktree list --porcelain -z`. */
function listedWorktrees(stdout: string): Array<{ path: string; branch: string | null }> {
  return stdout.split("\0\0").flatMap((entry) => {
    const [root, ...fields] = entry.replace(/^\0+/, "").split("\0");
    if (!root?.startsWith("worktree ")) return [];
    const branch = fields.find((field) => field.startsWith("branch "))?.slice(7) ?? null;
    return [{ path: root.slice(9), branch }];
  });
}

function samePath(left: string, right: string): boolean {
  return path.relative(path.resolve(left), path.resolve(right)) === "";
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

const MAIN_STASH_NOTE = /keel: 合并 (\S+) 前暂存主目录改动/;

export function formatCommitMessage(template: string, item: Pick<BoardItem, "id" | "title">): string {
  const cleanTitle = item.title.replace(/[\r\n]+/g, " ").trim() || item.id;
  return template.replace(/\{title\}/g, cleanTitle).replace(/\{itemId\}/g, item.id);
}

export class WorktreeService {
  private readonly board: BlackboardService;
  private config: WorktreeConfig;
  private readonly activeWorktrees = new Map<string, WorktreeInfo>();
  private readonly repoRootCache = new Map<string, string | null>();

  constructor(board: BlackboardService, config: Partial<WorktreeConfig> = {}) {
    this.board = board;
    this.config = { ...DEFAULT_WORKTREE_CONFIG, ...config };
  }

  getConfig(): WorktreeConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<WorktreeConfig>): WorktreeConfig {
    this.config = { ...this.config, ...patch };
    return this.getConfig();
  }

  detectRepoRoot(cwd: string): string | null {
    if (!fs.existsSync(cwd)) {
      return null;
    }
    const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (res.status !== 0 || !res.stdout) {
      return null;
    }
    return path.resolve(res.stdout);
  }

  private resolveTargetBranch(repoRoot: string): string {
    if (this.config.targetBranch && this.config.targetBranch.trim().length > 0) {
      return this.config.targetBranch.trim();
    }
    const res = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (res.status === 0 && res.stdout && res.stdout !== "HEAD") {
      return res.stdout;
    }
    return "main";
  }

  private originalTarget(itemId: string, fallback: string): string {
    const base = this.board.latestItemEvent(itemId, "worktree.created")?.payload.baseBranch;
    return typeof base === "string" && base ? base : fallback;
  }

  private resolveWorktreeBaseDir(repoRoot: string): string {
    if (this.config.baseDir && this.config.baseDir.trim().length > 0) {
      return path.resolve(this.config.baseDir.trim());
    }
    return path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-worktrees`);
  }

  private branchNameFor(itemId: string): string {
    return `keel/${sanitizeSegment(itemId)}`;
  }

  getActiveWorktree(itemId: string): WorktreeInfo | null {
    return this.activeWorktrees.get(itemId) ?? null;
  }

  ensureWorktree(item: BoardItem, workspaceDir: string): WorktreeInfo | null {
    if (!this.config.enabled) {
      return null;
    }
    const autonomy = item.payload.autonomy as ItemAutonomy | undefined;
    if (autonomy?.useWorktree === false) {
      return null;
    }

    const repoRoot = this.detectRepoRoot(workspaceDir);
    if (!repoRoot) {
      return null;
    }

    // Must have at least one commit so worktree branching works.
    const headCheck = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    if (headCheck.status !== 0) {
      return null;
    }

    const branch = this.branchNameFor(item.id);
    const targetBranch = this.resolveTargetBranch(repoRoot);
    const baseDir = this.resolveWorktreeBaseDir(repoRoot);
    const worktreePath = path.join(baseDir, sanitizeSegment(item.id));

    const cached = this.activeWorktrees.get(item.id);
    if (cached && fs.existsSync(cached.path)) {
      return { ...cached, created: false };
    }

    // Reuse an existing folder only when it is this repository's copy on the card's branch.
    if (fs.existsSync(worktreePath)) {
      const listed = runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
      if (this.existingCopyUsable(listed, worktreePath, branch)) {
        const info: WorktreeInfo = {
          itemId: item.id,
          repoRoot,
          branch,
          targetBranch: this.originalTarget(item.id, targetBranch),
          path: worktreePath,
          created: false,
        };
        this.activeWorktrees.set(item.id, info);
        return info;
      }
    }

    fs.mkdirSync(baseDir, { recursive: true });
    const branchExists = runGit(repoRoot, ["show-ref", "--verify", `refs/heads/${branch}`]).status === 0;
    // A branch that already exists keeps merging into the branch it was started from.
    const baseBranch = branchExists ? this.originalTarget(item.id, targetBranch) : targetBranch;
    const addArgs = branchExists
      ? ["worktree", "add", worktreePath, branch]
      : ["worktree", "add", "-b", branch, worktreePath, targetBranch];
    const added = runGit(repoRoot, addArgs);
    if (added.status !== 0) {
      throw new Error(`Failed to create worktree for ${item.id}: ${added.stderr || added.stdout}`);
    }

    const info: WorktreeInfo = {
      itemId: item.id,
      repoRoot,
      branch,
      targetBranch: baseBranch,
      path: worktreePath,
      created: true,
    };
    this.activeWorktrees.set(item.id, info);

    this.board.appendEvent(
      "tianqing-secretary",
      "worktree.created",
      {
        itemId: item.id,
        branch,
        path: worktreePath,
        baseBranch,
      },
      item.id,
    );

    return info;
  }

  /**
   * Repo root of a workspace with at least one commit, or null. A workspace does not change between
   * runs, so the answer is cached: runs then start without waiting on git (non-repo workspaces stay instant).
   */
  private async resolveRepoRootCached(workspaceDir: string): Promise<string | null> {
    const key = path.resolve(workspaceDir);
    const cached = this.repoRootCache.get(key);
    if (cached !== undefined) return cached;
    // One quick synchronous probe per workspace keeps run start-up deterministic; the slow part
    // (checking out a worktree) stays asynchronous.
    let root: string | null = null;
    const top = runGit(workspaceDir, ["rev-parse", "--show-toplevel"]);
    if (top.status === 0 && top.stdout) {
      const candidate = path.resolve(top.stdout);
      if (runGit(candidate, ["rev-parse", "--verify", "HEAD"]).status === 0) root = candidate;
    }
    // Only cache a negative answer for non-repos; a repo without commits may gain one later.
    if (root || top.status !== 0) this.repoRootCache.set(key, root);
    return root;
  }

  /** Same as ensureWorktree, but git runs without blocking the kernel (used when starting runs). */
  async ensureWorktreeAsync(item: BoardItem, workspaceDir: string): Promise<WorktreeInfo | null> {
    if (!this.config.enabled) return null;
    const autonomy = item.payload.autonomy as ItemAutonomy | undefined;
    if (autonomy?.useWorktree === false || !fs.existsSync(workspaceDir)) return null;
    const cachedEarly = this.activeWorktrees.get(item.id);
    if (cachedEarly && fs.existsSync(cachedEarly.path)) return { ...cachedEarly, created: false };

    const repoRoot = await this.resolveRepoRootCached(workspaceDir);
    if (!repoRoot) return null;

    const branch = this.branchNameFor(item.id);
    let targetBranch = this.config.targetBranch?.trim() || "";
    if (!targetBranch) {
      const head = await runGitAsync(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
      targetBranch = head.status === 0 && head.stdout && head.stdout !== "HEAD" ? head.stdout : "main";
    }
    const baseDir = this.resolveWorktreeBaseDir(repoRoot);
    const worktreePath = path.join(baseDir, sanitizeSegment(item.id));
    let branchExists = false;
    const reuse = (created: boolean): WorktreeInfo => {
      const info: WorktreeInfo = {
        itemId: item.id, repoRoot, branch, path: worktreePath, created,
        // A branch that already exists keeps merging into the branch it was started from.
        targetBranch: created && !branchExists ? targetBranch : this.originalTarget(item.id, targetBranch),
      };
      this.activeWorktrees.set(item.id, info);
      return info;
    };

    if (fs.existsSync(worktreePath)) {
      const listed = await runGitAsync(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
      if (this.existingCopyUsable(listed, worktreePath, branch)) return reuse(false);
    }

    await fs.promises.mkdir(baseDir, { recursive: true });
    branchExists =
      (await runGitAsync(repoRoot, ["show-ref", "--verify", `refs/heads/${branch}`])).status === 0;
    const added = await runGitAsync(
      repoRoot,
      branchExists
        ? ["worktree", "add", worktreePath, branch]
        : ["worktree", "add", "-b", branch, worktreePath, targetBranch],
    );
    if (added.status !== 0) {
      // Another start may have created it concurrently; reuse if it is valid now.
      const cached = this.activeWorktrees.get(item.id);
      if (cached && fs.existsSync(cached.path)) return { ...cached, created: false };
      throw new Error(`Failed to create worktree for ${item.id}: ${added.stderr || added.stdout}`);
    }
    const info = reuse(true);
    this.board.appendEvent(
      "tianqing-secretary",
      "worktree.created",
      { itemId: item.id, branch, path: worktreePath, baseBranch: info.targetBranch },
      item.id,
    );
    return info;
  }

  /**
   * An existing folder at the card's path is reused only when it is this repository's
   * copy on the card's branch. An empty leftover folder is replaced by a new copy;
   * anything else stops with an explanation instead of working in the wrong place.
   */
  private existingCopyUsable(listed: GitResult, worktreePath: string, branch: string): boolean {
    const entry = listed.status === 0
      ? listedWorktrees(listed.stdout).find((candidate) => samePath(candidate.path, worktreePath))
      : undefined;
    if (entry?.branch === `refs/heads/${branch}`) return true;
    if (!entry && fs.readdirSync(worktreePath).length === 0) return false;
    const found = entry ? `它在分支 ${entry.branch?.replace(/^refs\/heads\//, "") ?? "（分离的 HEAD）"} 上` : "它不是本仓库的工作副本";
    throw new KernelError(
      `任务工作副本的位置 ${worktreePath} 已有文件夹，但${found}，不是任务分支 ${branch}。请检查后移走或删除这个文件夹再重试。`,
      409,
      "WORKTREE_MISMATCH",
    );
  }

  /**
   * Files the card's working copy changed since it branched off: commits on the card branch,
   * uncommitted edits and new files git does not ignore. Null when the copy cannot be read.
   */
  async changedFiles(itemId: string): Promise<WorkingFile[] | null> {
    const info = this.activeWorktrees.get(itemId);
    if (!info || !fs.existsSync(info.path)) return null;
    const tracked = await runGitAsync(info.path,
      ["-c", "core.quotepath=false", "diff", "--name-status", "-z", "-M", "--merge-base", info.targetBranch, "--"]);
    const untracked = await runGitAsync(info.path, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (tracked.status !== 0 || untracked.status !== 0) return null;
    const files = new Map<string, WorkingFile>();
    const fields = tracked.stdout.split("\0");
    for (let i = 0; i < fields.length; i++) {
      const code = fields[i]?.trim()[0];
      if (!code) continue;
      if (code === "R" || code === "C") {
        const next = fields[i + 2];
        i += 2;
        if (next) files.set(next, { path: next, change: code === "R" ? "renamed" : "added" });
        continue;
      }
      const file = fields[++i];
      if (!file) continue;
      const change = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
      files.set(file, { path: file, change });
    }
    for (const file of untracked.stdout.split("\0")) {
      if (file && !files.has(file)) files.set(file, { path: file, change: "untracked" });
    }
    return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /**
   * Unified diff of one file in the card's working copy against where the card branched off.
   * A file git does not track yet shows as new. Null when the working copy is gone.
   */
  async fileDiff(itemId: string, workspaceDir: string, file: WorkingFile, maxChars: number): Promise<string | null> {
    const info = this.findOrRecoverWorktree(itemId, workspaceDir);
    if (!info) return null;
    const result = file.change === "untracked"
      ? await runGitAsync(info.path, ["diff", "--no-index", "--", "/dev/null", file.path])
      : await runGitAsync(info.path, ["diff", "-M", "--merge-base", info.targetBranch, "--", file.path]);
    // --no-index exits with 1 when the files differ.
    if (result.status !== 0 && !(file.change === "untracked" && result.status === 1)) return null;
    const diff = result.stdout;
    return diff.length > maxChars
      ? `${diff.slice(0, maxChars)}\n…（改动太长，只显示前 ${Math.round(maxChars / 1024)}KB）`
      : diff;
  }

  rememberSharedBase(item: BoardItem, cwd: string): void {
    if (!Array.isArray(item.payload.allowedPaths) || !item.payload.allowedPaths.length || item.payload.scopeBase) return;
    const head = runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
    if (head.status === 0) {
      this.board.amendItem({ itemId: item.id, actor: "tianqing-secretary", payloadPatch: { scopeBase: head.stdout } });
    }
  }

  outsideAllowedPaths(item: BoardItem, workspaceDir: string, sharedCwd?: string): string[] | null {
    const allowed = item.payload.allowedPaths;
    if (!Array.isArray(allowed) || !allowed.length) return [];
    if (allowed.some((entry) => typeof entry !== "string" || !entry.trim())) return null;
    const rules = allowed.map((entry: string) => entry.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, ""));
    const info = sharedCwd ? null : this.findOrRecoverWorktree(item.id, workspaceDir);
    const cwd = info?.path ?? this.detectRepoRoot(sharedCwd ?? workspaceDir);
    if (!cwd) return null;
    const sharedBase = item.payload.scopeBase;
    if (!info && (typeof sharedBase !== "string" || !/^[a-f0-9]{40,64}$/.test(sharedBase))) return null;
    const base = info ? ["--merge-base", info.targetBranch] : [String(sharedBase)];
    const tracked = runGit(cwd, ["diff", "--name-only", "--no-renames", "-z", ...base, "--"]);
    const untracked = runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (tracked.status !== 0 || untracked.status !== 0) return null;
    const files = new Set((tracked.stdout + untracked.stdout).split("\0").filter(Boolean));
    return [...files].filter((file) => !rules.some((rule) =>
      file === rule || file.startsWith(`${rule}/`) || path.posix.matchesGlob(file, rule)));
  }

  getDiffSummary(itemId: string, workspaceDir: string, maxChars = 12_000): string | null {
    const info = this.activeWorktrees.get(itemId);
    if (!info || !fs.existsSync(info.path)) {
      const repoRoot = this.detectRepoRoot(workspaceDir);
      if (!repoRoot) return null;
      const status = runGit(repoRoot, ["status", "--short"]);
      return status.stdout ? `Working tree status:\n${status.stdout.slice(0, maxChars)}` : null;
    }

    const parts: string[] = [];
    const status = runGit(info.path, ["status", "--short"]);
    if (status.stdout) {
      parts.push(`Uncommitted changes:\n${status.stdout}`);
    }
    const diff = runGit(info.path, ["diff", info.targetBranch]);
    if (diff.stdout) {
      parts.push(`Diff against ${info.targetBranch}:\n${diff.stdout}`);
    }
    const combined = parts.join("\n\n").trim();
    if (!combined) {
      return null;
    }
    return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n... (diff truncated)` : combined;
  }

  snapshotSubmission(item: BoardItem, workspaceDir: string): string | null {
    const info = this.findOrRecoverWorktree(item.id, workspaceDir);
    if (!info) {
      if (this.board.latestItemEvent(item.id, "worktree.created")) {
        throw new KernelError("请恢复任务工作副本后再提交。", 409, "WORKTREE_MERGE_BLOCKED");
      }
      return null;
    }
    const error = this.commitPendingWork(item, info);
    if (error) throw new KernelError(error, 409, "WORKTREE_MERGE_FAILED");
    const head = runGit(info.path, ["rev-parse", "HEAD"]);
    if (head.status !== 0 || !head.stdout) throw new KernelError("无法读取工作副本的提交版本。", 409);
    return head.stdout;
  }

  private commitPendingWork(item: BoardItem, info: WorktreeInfo): string | null {
    const wtStatus = runGit(info.path, ["status", "--porcelain"]);
    if (wtStatus.status !== 0) return `git status 失败：${wtStatus.stderr || "无法读取工作副本，请重试。"}`;
    if (wtStatus.stdout.length === 0) {
      return null;
    }
    const staged = runGit(info.path, ["add", "-A"]);
    if (staged.status !== 0) {
      return `git add failed in worktree: ${staged.stderr}`;
    }
    const msg = formatCommitMessage(this.config.commitMessageTemplate, item);
    const committed = runGit(info.path, ["commit", "-m", msg]);
    if (committed.status !== 0) {
      return `git commit failed in worktree: ${committed.stderr || committed.stdout}`;
    }
    return null;
  }

  /**
   * Create a throwaway detached checkout for runs that must not write to the main checkout
   * (swarm offers, peer reviews). With an item, the checkout shows that card's branch
   * (pending work is committed first); otherwise it shows the target branch.
   */
  async createScratchWorktree(
    workspaceDir: string,
    label: string,
    item?: BoardItem | null,
  ): Promise<ScratchWorktree | null> {
    if (!this.config.enabled || !fs.existsSync(workspaceDir)) {
      return null;
    }
    const top = await runGitAsync(workspaceDir, ["rev-parse", "--show-toplevel"]);
    if (top.status !== 0 || !top.stdout) {
      return null;
    }
    const repoRoot = path.resolve(top.stdout);
    if ((await runGitAsync(repoRoot, ["rev-parse", "--verify", "HEAD"])).status !== 0) {
      return null;
    }
    let ref = this.config.targetBranch?.trim() || "HEAD";
    if (item) {
      const info = this.findOrRecoverWorktree(item.id, workspaceDir);
      const commitSha = submissionRef(item).commitSha;
      if (commitSha) {
        ref = commitSha;
      } else if (info) {
        if (this.commitPendingWork(item, info)) return null;
        ref = info.branch;
      } else if (
        (await runGitAsync(repoRoot, ["show-ref", "--verify", `refs/heads/${this.branchNameFor(item.id)}`])).status === 0
      ) {
        ref = this.branchNameFor(item.id);
      }
    }
    const scratchDir = path.join(this.resolveWorktreeBaseDir(repoRoot), "_scratch");
    fs.mkdirSync(scratchDir, { recursive: true });
    const scratchPath = path.join(scratchDir, `${sanitizeSegment(label)}-${Date.now().toString(36)}`);
    const added = await runGitAsync(repoRoot, ["worktree", "add", "--detach", scratchPath, ref]);
    if (added.status !== 0) {
      return null;
    }
    return { repoRoot, path: scratchPath, ref };
  }

  /** Remove a scratch checkout; returns the files the run changed there (they are discarded). */
  async removeScratchWorktree(scratch: ScratchWorktree): Promise<string[]> {
    const status = await runGitAsync(scratch.path, ["status", "--porcelain"]);
    const dirtyFiles = status.stdout
      ? status.stdout.split(/\r?\n/).map(porcelainPath).filter(Boolean)
      : [];
    const removed = await runGitAsync(scratch.repoRoot, ["worktree", "remove", "--force", scratch.path]);
    if (removed.status !== 0) {
      if (fs.existsSync(scratch.path)) {
        await fs.promises.rm(scratch.path, { recursive: true, force: true });
      }
      await runGitAsync(scratch.repoRoot, ["worktree", "prune"]);
    }
    return dirtyFiles;
  }

  /**
   * Clean up after a kernel that stopped in the middle of a check or a merge: remove throwaway
   * check copies and put back main-checkout changes that a merge set aside.
   */
  recoverAfterRestart(workspaceDir: string): void {
    const repoRoot = this.detectRepoRoot(workspaceDir);
    if (!repoRoot) return;
    this.removeLeftoverScratch(repoRoot);
    this.restoreLeftoverStashes(repoRoot);
  }

  private removeLeftoverScratch(repoRoot: string): void {
    const scratchDir = path.join(this.resolveWorktreeBaseDir(repoRoot), "_scratch");
    const listed = runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
    for (const entry of listedWorktrees(listed.stdout)) {
      if (isInside(entry.path, scratchDir)) runGit(repoRoot, ["worktree", "remove", "--force", entry.path]);
    }
    if (fs.existsSync(scratchDir)) {
      for (const name of fs.readdirSync(scratchDir)) {
        try {
          fs.rmSync(path.join(scratchDir, name), { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // Still in use; the next start tries again.
        }
      }
    }
    runGit(repoRoot, ["worktree", "prune"]);
  }

  private restoreLeftoverStashes(repoRoot: string): void {
    const listed = runGit(repoRoot, ["stash", "list", "--format=%H%x00%gs"]);
    if (listed.status !== 0 || !listed.stdout) return;
    const leftovers = listed.stdout.split(/\r?\n/).flatMap((line) => {
      const [hash, subject = ""] = line.split("\0");
      const itemId = MAIN_STASH_NOTE.exec(subject)?.[1];
      return hash && itemId ? [{ hash, itemId }] : [];
    });
    for (const { hash, itemId } of leftovers) {
      const index = runGit(repoRoot, ["stash", "list", "--format=%H"]).stdout.split(/\r?\n/).indexOf(hash);
      if (index < 0) continue;
      const ref = `stash@{${index}}`;
      // Only put changes back into a clean main checkout, so nothing there gets mixed or overwritten.
      const status = runGit(repoRoot, ["status", "--porcelain"]);
      const merging = runGit(repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]).status === 0;
      const restored = status.status === 0 && !status.stdout && !merging &&
        runGit(repoRoot, ["stash", "pop", "--index", ref]).status === 0;
      this.noteMainCheckout(itemId, restored
        ? `上次合并时暂存的主目录改动已放回主目录（原暂存项 ${hash}）。`
        : `上次合并时暂存的主目录改动没能自动放回，仍保存在 ${ref}（${hash}）。请检查 git status 后用 git stash pop 放回。`);
    }
  }

  private noteMainCheckout(itemId: string, note: string): void {
    if (this.board.getItem(itemId)) {
      this.board.flagHighlight(itemId, "tianqing-secretary", note);
    } else {
      this.board.appendEvent("tianqing-secretary", "highlight.flagged", { title: "主目录暂存的改动", note }, null);
    }
  }

  private listUnmergedFiles(repoRoot: string): string[] {
    const res = runGit(repoRoot, ["diff", "--name-only", "--diff-filter=U"]);
    return res.stdout ? res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  }

  private stashMainCheckout(repoRoot: string, item: BoardItem): { hash?: string; files: string[] } {
    const status = runGit(repoRoot, ["status", "--porcelain"]);
    const files = status.stdout
      ? status.stdout.split(/\r?\n/).map(porcelainPath).filter(Boolean)
      : [];
    if (files.length === 0) {
      return { files };
    }
    const previous = runGit(repoRoot, ["rev-parse", "--verify", "refs/stash"]).stdout;
    const stash = runGit(repoRoot, [
      "stash",
      "push",
      "--include-untracked",
      "-m",
      `keel: 合并 ${item.id} 前暂存主目录改动`,
    ]);
    if (stash.status !== 0) return { files };
    const hash = runGit(repoRoot, ["rev-parse", "--verify", "refs/stash"]).stdout;
    return { hash: hash && hash !== previous ? hash : undefined, files };
  }

  private restoreMainCheckout(info: WorktreeInfo, hash: string): void {
    // Other worktrees share the stash stack. Never pop an unrelated entry.
    const entries = runGit(info.repoRoot, ["stash", "list", "--format=%H"]).stdout.split(/\r?\n/);
    const index = entries.indexOf(hash);
    const ref = index < 0 ? hash : `stash@{${index}}`;
    if (index >= 0 && runGit(info.repoRoot, ["stash", "pop", "--index", ref]).status === 0) return;
    this.board.flagHighlight(info.itemId, "tianqing-secretary",
      `主目录的改动未能完全恢复。请检查 git status 和 git stash list，原改动保存在 ${ref}（${hash}）。`);
  }

  private blockedMerge(info: WorktreeInfo, reason: string, blockedFiles: string[] = [], stashed = false): WorktreeMergeResult {
    const { itemId, branch, targetBranch } = info;
    this.board.appendEvent("tianqing-secretary", "worktree.merge_blocked",
      { itemId, branch, targetBranch, blockedFiles, stashed, reason }, itemId);
    this.board.flagHighlight(itemId, "tianqing-secretary", reason);
    return { ok: false, blocked: true, blockedFiles, error: reason };
  }

  mergeForApproval(item: BoardItem, workspaceDir: string): WorktreeMergeResult {
    const result = this.mergeWorktree(item, workspaceDir);
    if (!result.ok && !result.conflict && !result.blocked) {
      const reason = result.error || "合并失败，请检查工作副本后重试。";
      this.board.appendEvent("tianqing-secretary", "worktree.merge_blocked", { itemId: item.id, reason }, item.id);
      this.board.flagHighlight(item.id, "tianqing-secretary", reason);
      throw new KernelError(reason, 409, "WORKTREE_MERGE_FAILED");
    }
    return result;
  }

  mergeWorktree(item: BoardItem, workspaceDir: string): WorktreeMergeResult {
    const info = this.findOrRecoverWorktree(item.id, workspaceDir);
    if (!info) {
      const created = this.board.latestItemEvent(item.id, "worktree.created");
      const repo = this.detectRepoRoot(workspaceDir);
      const branch = this.branchNameFor(item.id);
      const probe = repo && runGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (created || (probe && probe.status !== 1)) {
        return this.blockedMerge({ itemId: item.id, branch, targetBranch: this.originalTarget(item.id, ""),
          repoRoot: repo ?? workspaceDir, path: String(created?.payload.path ?? ""), created: false },
          "无法找到任务的工作副本，请恢复原目录并检查任务分支后重试。");
      }
      return { ok: true, skipped: true };
    }

    const registered = runGit(info.repoRoot, ["worktree", "list", "--porcelain", "-z"]);
    const matches = listedWorktrees(registered.stdout).some((entry) =>
      samePath(entry.path, info.path) && entry.branch === `refs/heads/${info.branch}`);
    if (registered.status !== 0 || !matches) return this.blockedMerge(info, "工作副本与任务分支不匹配，请检查后重试。");

    const head = runGit(info.repoRoot, ["symbolic-ref", "--short", "HEAD"]);
    if (head.status !== 0 || head.stdout !== info.targetBranch) {
      return this.blockedMerge(info,
        `主目录当前为 ${head.stdout || "分离的 HEAD"}，请切换到 ${info.targetBranch} 后重试合并。`);
    }
    if (runGit(info.repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]).status === 0) {
      return this.blockedMerge(info, "主目录还有未完成的合并，请处理后重试。");
    }

    const { version, commitSha: submitted } = submissionRef(item);
    if (submitted) {
      const status = runGit(info.path, ["status", "--porcelain"]);
      if (status.status !== 0) return { ok: false, error: "git status 失败，请检查工作副本后重试。" };
      const head = runGit(info.path, ["rev-parse", "HEAD"]);
      if (head.status !== 0 || head.stdout !== submitted || status.stdout) {
        this.board.appendEvent("tianqing-secretary", "review.stale", { version, commitSha: submitted }, item.id);
        throw new KernelError("工作副本与待审版本不一致，请退回后重新提交。", 409, "STALE_REVIEW");
      }
    } else {
      const commitError = this.commitPendingWork(item, info);
      if (commitError) return { ok: false, error: commitError };
    }

    const filesRes = runGit(info.repoRoot, ["diff", "--name-only", `${info.targetBranch}...${info.branch}`]);
    const filesChanged = filesRes.stdout
      ? filesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [];

    const mergeArgs = ["merge", "--no-ff", "--no-edit", submitted ?? info.branch];
    let merge = runGit(info.repoRoot, mergeArgs);
    let conflictFiles: string[] = [];
    if (merge.status !== 0) {
      conflictFiles = this.listUnmergedFiles(info.repoRoot);
      if (conflictFiles.length === 0) {
        // Not a content conflict: usually local changes in the main checkout are in the way.
        // Stash them (recoverable) and retry once instead of bouncing the card back to its member.
        const blockedOutput = `${merge.stderr}\n${merge.stdout}`;
        const blockedFiles = parseMergeBlockedFiles(blockedOutput) ?? [];
        runGit(info.repoRoot, ["merge", "--abort"]);
        const stash = this.stashMainCheckout(info.repoRoot, item);
        if (stash.hash) {
          this.board.appendEvent(
            "tianqing-secretary",
            "worktree.main_dirty_stashed",
            { itemId: item.id, branch: info.branch, targetBranch: info.targetBranch, files: stash.files, blockedFiles, stash: stash.hash },
            item.id,
          );
          merge = runGit(info.repoRoot, mergeArgs);
          if (merge.status !== 0) {
            conflictFiles = this.listUnmergedFiles(info.repoRoot);
            runGit(info.repoRoot, ["merge", "--abort"]);
          }
          this.restoreMainCheckout(info, stash.hash);
        }
        if (merge.status !== 0 && conflictFiles.length === 0) {
          const reason = (merge.stderr || merge.stdout || "git merge failed").slice(0, 500);
          return this.blockedMerge(info, reason, blockedFiles.length ? blockedFiles : stash.files, Boolean(stash.hash));
        }
      } else {
        runGit(info.repoRoot, ["merge", "--abort"]);
      }
    }
    if (merge.status !== 0) {
      this.board.appendEvent(
        "tianqing-secretary",
        "worktree.conflict",
        {
          itemId: item.id,
          branch: info.branch,
          targetBranch: info.targetBranch,
          conflictFiles,
        },
        item.id,
      );

      const fileList = conflictFiles.length > 0 ? conflictFiles.join(", ") : "(unknown files)";
      this.board.flagBlocked(
        item.id,
        "tianqing-secretary",
        `合并分支 ${info.branch} 到 ${info.targetBranch} 发生冲突：${fileList}`,
        { keepTransfer: true },
      );
      this.board.openDivergence(
        "tianqing-secretary",
        `工作副本合并冲突：${item.title}`,
        `分支 ${info.branch} 合并到 ${info.targetBranch} 冲突，涉及文件：${fileList}。工作副本已保留在 ${info.path}。`,
        [
          {
            id: "opt-manual",
            proposedBy: "tianqing-secretary",
            label: "人工解决冲突后合并",
            rationale: `在 ${info.path} 中手工解决冲突并合并分支 ${info.branch}`,
          },
          {
            id: "opt-rework",
            proposedBy: "tianqing-secretary",
            label: "让成员基于最新主分支重做",
            rationale: `保留当前改动参考，通知原成员基于 ${info.targetBranch} 重新整合`,
          },
        ],
        {
          refItemId: item.id,
          reason: "worktree_merge_conflict",
          conflictFiles,
          worktreePath: info.path,
          branch: info.branch,
          targetBranch: info.targetBranch,
          links: { derivedFrom: [item.id] },
        },
      );

      return { ok: false, conflict: true, conflictFiles };
    }

    const shaRes = runGit(info.repoRoot, ["rev-parse", "HEAD"]);
    const commitSha = shaRes.stdout || "";

    this.board.appendEvent(
      "tianqing-secretary",
      "worktree.merged",
      {
        itemId: item.id,
        branch: info.branch,
        targetBranch: info.targetBranch,
        commitSha,
        filesChanged,
      },
      item.id,
    );

    if (!this.config.keepOnDone) {
      this.removeWorktree(item.id, workspaceDir, "merged");
    }

    return { ok: true, commitSha, filesChanged };
  }

  removeWorktree(itemId: string, workspaceDir: string, reason: "merged" | "abandoned" = "abandoned"): boolean {
    // A copy whose folder is gone but whose cleanup failed earlier stays cached so it can be retried.
    const info = this.findOrRecoverWorktree(itemId, workspaceDir) ?? this.activeWorktrees.get(itemId) ?? null;
    if (!info) {
      return false;
    }

    const failed: string[] = [];
    const step = (label: string, args: string[]) => {
      const result = runGit(info.repoRoot, args);
      if (result.status !== 0) failed.push(`${label}：${(result.stderr || result.stdout || "git 未返回原因").slice(0, 300)}`);
    };
    if (fs.existsSync(info.path)) {
      step("移除工作副本", ["worktree", "remove", ...(reason === "merged" ? [] : ["--force"]), info.path]);
    }
    if (failed.length === 0) {
      step("清理工作副本登记", ["worktree", "prune"]);
      if (runGit(info.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${info.branch}`]).status === 0) {
        step(`删除分支 ${info.branch}`, ["branch", reason === "merged" ? "-d" : "-D", info.branch]);
      }
    }
    if (failed.length > 0) {
      this.board.flagHighlight(itemId, "tianqing-secretary",
        `任务工作副本没有清理干净，请手动检查：\n${failed.join("\n")}`);
      return false;
    }

    this.activeWorktrees.delete(itemId);
    this.board.appendEvent(
      "tianqing-secretary",
      "worktree.removed",
      {
        itemId,
        branch: info.branch,
        path: info.path,
        reason,
      },
      itemId,
    );
    return true;
  }

  private findOrRecoverWorktree(itemId: string, workspaceDir: string): WorktreeInfo | null {
    const cached = this.activeWorktrees.get(itemId);
    if (cached && fs.existsSync(cached.path)) {
      return cached;
    }
    const repoRoot = this.detectRepoRoot(workspaceDir);
    if (!repoRoot) {
      return null;
    }
    const baseDir = this.resolveWorktreeBaseDir(repoRoot);
    const recorded = this.board.latestItemEvent(itemId, "worktree.created")?.payload.path;
    const worktreePath = typeof recorded === "string" ? recorded : path.join(baseDir, sanitizeSegment(itemId));
    if (!fs.existsSync(worktreePath)) {
      return null;
    }
    const info: WorktreeInfo = {
      itemId,
      repoRoot,
      branch: this.branchNameFor(itemId),
      targetBranch: this.originalTarget(itemId, this.resolveTargetBranch(repoRoot)),
      path: worktreePath,
      created: false,
    };
    this.activeWorktrees.set(itemId, info);
    return info;
  }
}
