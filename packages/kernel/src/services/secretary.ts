import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  BoardItem,
  DivergencePayload,
  LedgerEvent,
  SecretaryBriefing,
  SovereignActionType,
  SovereignDecisionInput,
} from "@keel/shared";
import { KernelError } from "../infrastructure/errors.ts";
import type { BlackboardService } from "./blackboard.ts";
import type { KernelEventBus } from "./event-bus.ts";
import { divergenceSource } from "./keel-nodes.ts";

function rowToBriefing(row: Record<string, unknown>): SecretaryBriefing {
  return {
    id: String(row.id),
    triggerEventSeq: Number(row.trigger_event_seq),
    triggerKind: String(row.trigger_kind) as SecretaryBriefing["triggerKind"],
    refItemId: String(row.ref_item_id),
    headline: String(row.headline),
    summary: String(row.summary),
    suggestedActions: JSON.parse(String(row.suggested_actions)) as SovereignActionType[],
    status: String(row.status) as SecretaryBriefing["status"],
    createdAt: String(row.created_at),
  };
}

export type SovereignPostDecisionHandler = (
  divergence: BoardItem<DivergencePayload>,
  input: SovereignDecisionInput,
) => Promise<{
  refItem?: BoardItem | null;
  rerunId?: string;
  dispatchedAgentId?: string;
  mergeConflict?: boolean;
  mergeBlocked?: boolean;
}>;

export class SecretaryService {
  private readonly db: DatabaseSync;
  private readonly board: BlackboardService;
  private readonly bus: KernelEventBus;
  private readonly secretaryId: string;
  private readonly unsubscribers: Array<() => void> = [];
  private onSovereignDecided?: SovereignPostDecisionHandler;

  constructor(db: DatabaseSync, board: BlackboardService, bus: KernelEventBus, secretaryId = "tianqing-secretary") {
    this.db = db;
    this.board = board;
    this.bus = bus;
    this.secretaryId = secretaryId;
    this.attachListeners();
  }

  setOnSovereignDecided(handler: SovereignPostDecisionHandler): void {
    this.onSovereignDecided = handler;
  }

  private attachListeners(): void {
    this.unsubscribers.push(
      this.bus.subscribe("divergence.opened", (event) => {
        this.recordBriefing(
          event,
          "divergence.opened",
          `发现关键分歧：${String(event.payload.topic ?? "未命名议题")}`,
          `团队产生了 ${String(event.payload.optionCount ?? 2)} 种不同方案，已保留各方论据等待你过目或决策。`,
          ["adopt", "debate", "override_experiment"],
        );
      }),
      this.bus.subscribe("task.blocked", (event) => {
        this.recordBriefing(
          event,
          "task.blocked",
          `任务受阻：${String(event.payload.title ?? event.refId)}`,
          String(event.payload.reason ?? "执行受阻，需要确认方向或解除阻塞。"),
          ["debate", "override_experiment"],
        );
      }),
      this.bus.subscribe("highlight.flagged", (event) => {
        this.recordBriefing(
          event,
          "highlight.flagged",
          `发现：${String(event.payload.title ?? event.refId)}`,
          String(event.payload.note ?? "成员标记了一条与项目目标相关的发现。"),
          ["adopt", "debate"],
        );
      }),
      this.bus.subscribe("budget.exhausted", (event) => {
        this.recordBriefing(
          event,
          "highlight.flagged",
          "项目预算已耗尽，已暂停派发新运行",
          String(event.payload.reason ?? "达到预算上限，如需继续请调整预算设置。"),
          ["adopt", "debate"],
        );
      }),
    );
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
  }

  private recordBriefing(
    event: LedgerEvent,
    triggerKind: SecretaryBriefing["triggerKind"],
    headline: string,
    summary: string,
    suggestedActions: SovereignActionType[],
  ): SecretaryBriefing {
    const id = `brf_${crypto.randomBytes(5).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const refItemId = event.refId ?? "";
    this.db
      .prepare(
        `INSERT INTO briefings
         (id, trigger_event_seq, trigger_kind, ref_item_id, headline, summary, suggested_actions, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(id, event.seq, triggerKind, refItemId, headline, summary, JSON.stringify(suggestedActions), createdAt);

    this.board.appendEvent(
      this.secretaryId,
      "briefing.created",
      { briefingId: id, triggerKind, headline },
      refItemId || null,
    );

    return {
      id,
      triggerEventSeq: event.seq,
      triggerKind,
      refItemId,
      headline,
      summary,
      suggestedActions,
      status: "open",
      createdAt,
    };
  }

  listBriefings(status?: "open" | "handled"): SecretaryBriefing[] {
    const rows = status
      ? (this.db
          .prepare(`SELECT * FROM briefings WHERE status = ? ORDER BY created_at DESC`)
          .all(status) as Record<string, unknown>[])
      : (this.db.prepare(`SELECT * FROM briefings ORDER BY created_at DESC`).all() as Record<
          string,
          unknown
        >[]);
    return rows.map(rowToBriefing);
  }

  /** Human marks a non-divergence briefing (blocked / highlight) as seen. Divergences close via sovereign decisions. */
  acknowledgeBriefing(briefingId: string, actor = "human-owner", note = ""): SecretaryBriefing {
    const row = this.db.prepare(`SELECT * FROM briefings WHERE id = ?`).get(briefingId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new KernelError(`Briefing not found: ${briefingId}`, 400, "BRIEFING_NOT_FOUND");
    }
    const briefing = rowToBriefing(row);
    if (briefing.triggerKind === "divergence.opened") {
      throw new KernelError("Divergence briefings are closed by a sovereign decision, not by acknowledgement.",
        400, "DECISION_REQUIRED");
    }
    if (briefing.status === "open") {
      this.board.handleBriefings(briefing.refItemId, actor, note, briefingId);
    }
    return { ...briefing, status: "handled" };
  }

  async applySovereignDecision(input: SovereignDecisionInput): Promise<{
    divergence: BoardItem<DivergencePayload>;
    experimentTask: BoardItem | null;
    mergeBlocked?: boolean;
    refItem?: BoardItem | null;
    rerunId?: string;
    mergeConflict?: boolean;
  }> {
    const actor = input.actor ?? "human-owner";
    const existing = this.board.getItem(input.divergenceId) as BoardItem<DivergencePayload> | null;
    if (!existing || existing.zone !== "divergences") {
      throw new KernelError(`Divergence item not found: ${input.divergenceId}`, 400, "ITEM_NOT_FOUND");
    }

    if (input.chosenOptionId !== undefined) {
      const matched = existing.payload.options.some((opt) => opt.id === input.chosenOptionId);
      if (!matched) {
        throw new KernelError(
          `Invalid chosenOptionId "${input.chosenOptionId}" for divergence ${existing.id}.`,
          400,
        );
      }
    }

    let experimentTask: BoardItem | null = null;
    if (input.action === "override_experiment") {
      experimentTask = this.board.createItem({
        zone: "tasks",
        kind: "sovereign_experiment",
        title: input.experimentTitle ?? `决策验证实验：${existing.title}`,
        summary: input.note,
        author: actor,
        keel: {
          spineKind: "task",
          lane: "experiment",
          parentId: divergenceSource(existing, this.board.getKeelNode(existing.id)?.parentId ?? null, (id) => this.board.getItem(id)),
        },
        payload: {
          sourceDivergenceId: existing.id,
          links: { derivedFrom: [existing.id] },
          preservedOpposition: existing.payload.options,
          sovereignOverride: true,
        },
      });
    }

    const resolution = {
      action: input.action,
      decidedBy: actor,
      chosenOptionId: input.chosenOptionId,
      note: input.note,
      decidedAt: new Date().toISOString(),
      experimentTaskId: experimentTask?.id,
      resolutionPath: "human" as const,
    };

    const followUp = (await this.onSovereignDecided?.(existing, input)) ?? {};
    if (followUp.mergeConflict || followUp.mergeBlocked) {
      return { divergence: existing, experimentTask, ...followUp };
    }
    const nextStatus = input.action === "debate" ? "active" : "resolved";
    const updated = this.board.amendItem({
      itemId: existing.id,
      actor,
      status: nextStatus,
      payloadPatch: { resolution },
      reason: `sovereign:${input.action}`,
    }) as BoardItem<DivergencePayload>;

    if (nextStatus === "resolved") {
      this.board.handleBriefings(existing.id, actor, "分歧已处理");
      this.board.appendEvent(actor, "divergence.resolved", resolution, existing.id);
    }

    this.board.appendEvent(actor, "sovereign.decided", resolution, existing.id);

    const participants = new Set(
      existing.payload.options
        .map((opt) => opt.proposedBy)
        .filter(
          (id): id is string =>
            typeof id === "string" &&
            id.length > 0 &&
            id !== actor &&
            id !== followUp.dispatchedAgentId,
        ),
    );
    for (const memberId of participants) {
      this.board.sendMail({
        from: this.secretaryId,
        to: memberId,
        subject: `分歧已决策：${existing.title}`,
        body: `决策动作：${input.action}${input.chosenOptionId ? `（方案 ${input.chosenOptionId}）` : ""}。说明：${input.note}`,
        refItemId: experimentTask?.id ?? existing.id,
        hop: 0,
      });
    }

    return {
      divergence: updated,
      experimentTask,
      ...(followUp.refItem !== undefined ? { refItem: followUp.refItem } : {}),
      ...(followUp.rerunId ? { rerunId: followUp.rerunId } : {}),
      ...(followUp.mergeConflict ? { mergeConflict: true } : {}),
    };
  }
}
