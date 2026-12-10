import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { BoardItem, ItemAutonomy, WorktreeConfig } from "@keel/shared";
import { DEFAULT_WORKTREE_CONFIG } from "../config/agents.ts";
import type { BlackboardService } from "./blackboard.ts";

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
  error?: string;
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
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function formatCommitMessage(template: string, item: Pick<BoardItem, "id" | "title">): string {
  const cleanTitle = item.title.replace(/[\r\n]+/g, " ").trim() || item.id;
  return template.replace(/\{title\}/g, cleanTitle).replace(/\{itemId\}/g, item.id);
}

export class WorktreeService {
  private readonly board: BlackboardService;
  private config: WorktreeConfig;
  private readonly activeWorktrees = new Map<string, WorktreeInfo>();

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

    // Reuse if directory already exists as a valid git worktree
    if (fs.existsSync(worktreePath)) {
      const verify = runGit(worktreePath, ["rev-parse", "--is-inside-work-tree"]);
      if (verify.status === 0 && verify.stdout === "true") {
        const info: WorktreeInfo = {
          itemId: item.id,
          repoRoot,
          branch,
          targetBranch,
          path: worktreePath,
          created: false,
        };
        this.activeWorktrees.set(item.id, info);
        return info;
      }
    }

    fs.mkdirSync(baseDir, { recursive: true });
    const branchExists = runGit(repoRoot, ["show-ref", "--verify", `refs/heads/${branch}`]).status === 0;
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
      targetBranch,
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
        baseBranch: targetBranch,
      },
      item.id,
    );

    return info;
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

  mergeWorktree(item: BoardItem, workspaceDir: string): WorktreeMergeResult {
    const info = this.findOrRecoverWorktree(item.id, workspaceDir);
    if (!info) {
      return { ok: true, skipped: true };
    }

    // Auto-commit any uncommitted work in the worktree before merging.
    const wtStatus = runGit(info.path, ["status", "--porcelain"]);
    if (wtStatus.stdout.length > 0) {
      const staged = runGit(info.path, ["add", "-A"]);
      if (staged.status !== 0) {
        return { ok: false, error: `git add failed in worktree: ${staged.stderr}` };
      }
      const msg = formatCommitMessage(this.config.commitMessageTemplate, item);
      const committed = runGit(info.path, ["commit", "-m", msg]);
      if (committed.status !== 0 && !committed.stdout.includes("nothing to commit")) {
        return { ok: false, error: `git commit failed in worktree: ${committed.stderr || committed.stdout}` };
      }
    }

    const filesRes = runGit(info.repoRoot, ["diff", "--name-only", `${info.targetBranch}...${info.branch}`]);
    const filesChanged = filesRes.stdout
      ? filesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [];

    // Ensure repoRoot is on targetBranch before merging
    const currentHead = runGit(info.repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (currentHead.stdout !== info.targetBranch) {
      const checkout = runGit(info.repoRoot, ["checkout", info.targetBranch]);
      if (checkout.status !== 0) {
        return { ok: false, error: `Failed to checkout ${info.targetBranch}: ${checkout.stderr}` };
      }
    }

    const merge = runGit(info.repoRoot, ["merge", "--no-ff", "--no-edit", info.branch]);
    if (merge.status !== 0) {
      const conflictRes = runGit(info.repoRoot, ["diff", "--name-only", "--diff-filter=U"]);
      const conflictFiles = conflictRes.stdout
        ? conflictRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        : [];
      runGit(info.repoRoot, ["merge", "--abort"]);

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
      );
      const divergence = this.board.openDivergence(
        "tianqing-secretary",
        `工作副本合并冲突：${item.title}`,
        `分支 ${info.branch} 合回 ${info.targetBranch} 冲突，涉及文件：${fileList}。工作副本已保留在 ${info.path}。`,
        [
          {
            id: "opt-manual",
            proposedBy: "tianqing-secretary",
            label: "人工解决冲突后合回",
            rationale: `在 ${info.path} 中手工解决冲突并合并分支 ${info.branch}`,
          },
          {
            id: "opt-rework",
            proposedBy: "tianqing-secretary",
            label: "让成员基于最新主分支重做",
            rationale: `保留当前改动参考，通知原成员基于 ${info.targetBranch} 重新整合`,
          },
        ],
      );
      this.board.amendItem({
        itemId: divergence.id,
        actor: "tianqing-secretary",
        payloadPatch: {
          refItemId: item.id,
          reason: "worktree_merge_conflict",
          conflictFiles,
          worktreePath: info.path,
          branch: info.branch,
          links: { derivedFrom: [item.id] },
        },
        reason: "worktree:conflict-link",
      });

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
    const info = this.findOrRecoverWorktree(itemId, workspaceDir);
    if (!info) {
      return false;
    }

    if (fs.existsSync(info.path)) {
      runGit(info.repoRoot, ["worktree", "remove", "--force", info.path]);
    }
    runGit(info.repoRoot, ["worktree", "prune"]);
    runGit(info.repoRoot, ["branch", reason === "merged" ? "-d" : "-D", info.branch]);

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
    const worktreePath = path.join(baseDir, sanitizeSegment(itemId));
    if (!fs.existsSync(worktreePath)) {
      return null;
    }
    const info: WorktreeInfo = {
      itemId,
      repoRoot,
      branch: this.branchNameFor(itemId),
      targetBranch: this.resolveTargetBranch(repoRoot),
      path: worktreePath,
      created: false,
    };
    this.activeWorktrees.set(itemId, info);
    return info;
  }
}
