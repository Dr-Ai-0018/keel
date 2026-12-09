import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentDescriptor, BoardItem, ContextPacket, DivergencePayload, RunResult } from "@keel/shared";
import type { BlackboardService } from "./blackboard.ts";

export interface AgentAdapter {
  readonly kind: AgentDescriptor["adapter"];
  invoke(agent: AgentDescriptor, packet: ContextPacket, timeoutMs: number): Promise<{ output: string }>;
}

export class RuntimeService {
  private readonly db: DatabaseSync;
  private readonly board: BlackboardService;
  private readonly adapters = new Map<AgentDescriptor["adapter"], AgentAdapter>();
  private readonly defaultTimeoutMs: number;

  constructor(db: DatabaseSync, board: BlackboardService, defaultTimeoutMs: number) {
    this.db = db;
    this.board = board;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  registerAdapter(adapter: AgentAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  registerAgent(agent: AgentDescriptor): AgentDescriptor {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agents (id, name, adapter, role, capabilities, status, command)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.name,
        agent.adapter,
        agent.role,
        JSON.stringify(agent.capabilities),
        agent.status,
        agent.command ?? null,
      );
    return agent;
  }

  listAgents(): AgentDescriptor[] {
    const rows = this.db.prepare(`SELECT * FROM agents ORDER BY id ASC`).all() as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      adapter: String(row.adapter) as AgentDescriptor["adapter"],
      role: String(row.role) as AgentDescriptor["role"],
      capabilities: JSON.parse(String(row.capabilities)) as string[],
      status: String(row.status) as AgentDescriptor["status"],
      command: row.command ? String(row.command) : undefined,
    }));
  }

  buildContextPacket(agentId: string, prompt: string, sliceId?: string): ContextPacket {
    const intent = this.board.getActiveIntent();
    const slice = sliceId ? this.board.getItem(sliceId) : null;
    const inbox = this.board.getInbox(agentId, 10);
    const relatedDivergences = this.board.listItems({
      zone: "divergences",
      status: "active",
    }) as BoardItem<DivergencePayload>[];

    return { intent, slice, inbox, relatedDivergences, prompt };
  }

  async invokeAgent(
    agentId: string,
    prompt: string,
    options: { sliceId?: string; timeoutMs?: number } = {},
  ): Promise<RunResult> {
    const agent = this.listAgents().find((item) => item.id === agentId);
    if (!agent) {
      throw new Error(`Agent not registered: ${agentId}`);
    }
    const adapter = this.adapters.get(agent.adapter);
    if (!adapter) {
      throw new Error(`No adapter registered for ${agent.adapter}`);
    }

    const runId = `run_${crypto.randomBytes(5).toString("hex")}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const packet = this.buildContextPacket(agentId, prompt, options.sliceId);

    this.db.prepare(`UPDATE agents SET status = 'running' WHERE id = ?`).run(agentId);
    this.db
      .prepare(`INSERT INTO runs (id, agent_id, slice_id, status, started_at) VALUES (?, ?, ?, 'running', ?)`)
      .run(runId, agentId, options.sliceId ?? null, startedAt);
    this.board.appendEvent(agentId, "run.started", { runId, sliceId: options.sliceId ?? null }, options.sliceId ?? null);

    try {
      const { output } = await adapter.invoke(agent, packet, options.timeoutMs ?? this.defaultTimeoutMs);
      const durationMs = Date.now() - startMs;
      this.db
        .prepare(`UPDATE runs SET status = 'done', output = ?, finished_at = ? WHERE id = ?`)
        .run(output, new Date().toISOString(), runId);
      this.db.prepare(`UPDATE agents SET status = 'idle' WHERE id = ?`).run(agentId);
      this.board.appendEvent(agentId, "run.finished", { runId, ok: true, durationMs }, options.sliceId ?? null);
      return { runId, agentId, ok: true, output, durationMs };
    } catch (err) {
      const durationMs = Date.now() - startMs;
      const error = err instanceof Error ? err.message : String(err);
      this.db
        .prepare(`UPDATE runs SET status = 'error', error = ?, finished_at = ? WHERE id = ?`)
        .run(error, new Date().toISOString(), runId);
      this.db.prepare(`UPDATE agents SET status = 'error' WHERE id = ?`).run(agentId);
      this.board.appendEvent(agentId, "run.finished", { runId, ok: false, error, durationMs }, options.sliceId ?? null);
      return { runId, agentId, ok: false, output: "", error, durationMs };
    }
  }
}
