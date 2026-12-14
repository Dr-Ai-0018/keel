import type { AgentDescriptor, ContextPacket, RunUsage } from "@keel/shared";
import {
  ensureKeelCliBinDir,
  prependDirToPath,
  removeKeelRunContextFile,
  writeKeelRunContextFile,
} from "../infrastructure/keel-bin.ts";
import type { BlackboardService } from "./blackboard.ts";
import { RunOutputBuffer } from "./run-output.ts";
import { AdapterEnvironmentError, invokeAdapter } from "./availability.ts";
import type { AgentAdapter, AdapterInvokeResult, EnqueueRunOptions, RunTokenContext } from "./runtime.ts";
import type { ScratchWorktree, WorktreeService } from "./worktree.ts";
import type { FileRadar } from "./file-radar.ts";

interface InvocationConfig {
  board: BlackboardService;
  worktree?: WorktreeService;
  radar?: FileRadar;
  agent: AgentDescriptor;
  adapter: AgentAdapter;
  context: RunTokenContext;
  options: EnqueueRunOptions;
  signal: AbortSignal;
  baseCwd: string;
  timeoutMs: number;
  resumeId?: string;
  onSessionId(sessionId: string): void;
  onUsage(usage: RunUsage): void;
  clearSavedSession(): void;
}

export class RunInvocation {
  private readonly config: InvocationConfig;
  private scratch: ScratchWorktree | null = null;
  private stopFileWatch: (() => Promise<void>) | null = null;
  private contextFile?: string;
  private cwd: string;
  private readonly output: RunOutputBuffer;
  observedSessionId?: string;
  observedUsage?: RunUsage;
  usedResumeId?: string;

  constructor(config: InvocationConfig) {
    this.config = config;
    this.cwd = config.baseCwd;
    this.observedSessionId = this.usedResumeId = config.resumeId;
    const { agentId, runId, itemId } = config.context;
    this.output = new RunOutputBuffer(config.board, agentId, runId, itemId);
    config.signal.addEventListener("abort", () => this.output.flush(), { once: true });
  }

  async prepareWorkspace(packet: ContextPacket): Promise<void> {
    const { board, worktree, context, options, baseCwd } = this.config;
    if (!worktree) return;
    const { purpose, agentId } = context;
    const onDivergence = packet.slice?.kind === "divergence";
    if ((purpose === "task" || purpose === "self_check") && packet.slice && !onDivergence) {
      try {
        const checkout = options.useWorktree !== false && await worktree.ensureWorktreeAsync(packet.slice, baseCwd);
        if (checkout) {
          this.cwd = checkout.path;
          this.stopFileWatch = this.config.radar?.watch(packet.slice.id, context.runId) ?? null;
          return;
        }
      } catch (error) {
        board.flagHighlight(packet.slice.id, "tianqing-secretary",
          `创建工作副本失败，已退回共享目录：${error instanceof Error ? error.message : String(error)}`);
      }
      context.sharedCwd = baseCwd;
      await worktree.rememberSharedBase(packet.slice, baseCwd);
      return;
    }
    const temporary = purpose === "swarm_offer" || purpose === "swarm_bid" || purpose === "review"
      || (purpose === "task" && onDivergence);
    if (!temporary || options.cwd) return;
    try {
      this.scratch = await worktree.createScratchWorktree(
        baseCwd, `${purpose}-${agentId}`, purpose === "review" ? packet.slice : null,
      );
      if (this.scratch) this.cwd = this.scratch.path;
    } catch {
      this.scratch = null;
    }
  }

  private environment(url: string, token: string): Record<string, string> {
    const { agent, context: { agentId, runId }, options } = this.config;
    const binDir = ensureKeelCliBinDir();
    this.contextFile = writeKeelRunContextFile({ url, agentId, runId, token });
    return {
      ...agent.env,
      PATH: prependDirToPath(binDir),
      KEEL_URL: url,
      KEEL_AGENT_ID: agentId,
      KEEL_RUN_ID: runId,
      KEEL_RUN_TOKEN: token,
      KEEL_RUN_FILE: this.contextFile,
      ...options.envOverrides,
    };
  }

  private async attempt(packet: ContextPacket, envOverrides: Record<string, string>): Promise<AdapterInvokeResult> {
    const { adapter, agent, signal, timeoutMs, onSessionId } = this.config;
    try {
      return await invokeAdapter(adapter, agent, packet, {
        cwd: this.cwd, timeoutMs, resumeSessionId: this.usedResumeId, signal, envOverrides,
        effort: this.config.options.effort,
        onSessionId: (sessionId) => {
          if (!sessionId) return;
          this.observedSessionId = sessionId;
          onSessionId(sessionId);
        },
        onUsage: (usage) => {
          this.observedUsage = usage;
          this.config.onUsage(usage);
        },
        onStreamEvent: (event) => {
          if (!signal.aborted) this.output.push(event);
        },
      });
    } finally {
      this.output.flush();
    }
  }

  async invoke(packet: ContextPacket, url: string, token: string): Promise<AdapterInvokeResult> {
    const { options, signal, clearSavedSession } = this.config;
    if (signal.aborted) throw new Error("Cancelled by user");
    const env = this.environment(url, token);
    const autoResume = !options.resumeSessionId && this.usedResumeId && options.sliceId;
    let result: AdapterInvokeResult;
    try {
      result = await this.attempt(packet, env);
    } catch (error) {
      if (!autoResume || signal.aborted || error instanceof AdapterEnvironmentError) throw error;
      clearSavedSession();
      this.usedResumeId = undefined;
      return this.attempt(packet, env);
    }
    if (this.usedResumeId && result.sessionId && result.sessionId !== this.usedResumeId) {
      if (!autoResume) {
        throw new Error(`Session ID mismatch on resume: expected ${this.usedResumeId}, got ${result.sessionId}`);
      }
      clearSavedSession();
    }
    return result;
  }

  async dispose(): Promise<void> {
    const { worktree, board, context: { runId, agentId, purpose, itemId } } = this.config;
    if (this.stopFileWatch) {
      const stop = this.stopFileWatch;
      this.stopFileWatch = null;
      await stop().catch(() => {});
    }
    if (this.scratch && worktree) {
      try {
        const files = await worktree.removeScratchWorktree(this.scratch);
        if (files.length > 0) {
          board.appendEvent(agentId, "worktree.scratch_dirty", { runId, purpose, files: files.slice(0, 50) }, itemId);
        }
      } catch {
        this.scratch = null;
      }
    }
    if (this.contextFile) removeKeelRunContextFile(this.contextFile);
  }
}
