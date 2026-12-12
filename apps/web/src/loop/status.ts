import { readKeelPayload, type AutonomyConfig, type BoardItem } from "@keel/shared";
import type { ChipTone } from "../canvas/nodes/parts";
import { resolveAutonomy } from "../lib/autonomy";
import { actorName } from "../lib/labels";
import { awaitingReview, needsApproval } from "../lib/loop-types";
import type { LedgerRun } from "../store/loop-runs";

/** The live peer-review run on a card, if a member is reviewing it right now. */
export function peerReviewing(latestRun: LedgerRun | undefined): LedgerRun | null {
  return latestRun?.purpose === "review" && (latestRun.state === "queued" || latestRun.state === "running") ? latestRun : null;
}

/** The card's review goes to a member (its own setting, or the project default). */
export function isPeerReviewed(item: BoardItem, config: AutonomyConfig | null | undefined): boolean {
  return resolveAutonomy(item, config ?? null).review === "peer";
}

export interface CardStatus {
  tone: ChipTone;
  text: string;
  /** Wants the human: review, approval, an unsubmitted run, a block. */
  needsYou: boolean;
}

/**
 * One status word per card, shared by the list, the canvas and the drawer so they never disagree.
 * Done means `status = resolved` and nothing else (§5).
 */
export function cardStatus(item: BoardItem, latestRun?: LedgerRun, opts: { withOwner?: boolean } = {}): CardStatus | null {
  const who = opts.withOwner && item.owner ? `${actorName(item.owner)} · ` : "";
  if (item.status === "superseded") return { tone: "muted", text: "已被替代", needsYou: false };
  if (item.status === "archived") return { tone: "muted", text: "已归档", needsYou: false };
  if (item.status === "resolved") return { tone: "decision", text: item.zone === "tasks" ? "已完成" : "已了结", needsYou: false };
  if (needsApproval(item)) return { tone: "attention", text: "待你确认", needsYou: true };
  if (awaitingReview(item)) {
    if (latestRun?.purpose === "self_check" && (latestRun.state === "queued" || latestRun.state === "running")) {
      return { tone: "write", text: `${who}${latestRun.state === "queued" ? "等待自查" : "自查中"}`, needsYou: false };
    }
    // M6a: a member is reviewing it; only when nobody is (it could not start, or ended without a verdict) is it yours.
    const peer = peerReviewing(latestRun);
    if (peer) return { tone: "write", text: `${opts.withOwner ? `${actorName(peer.agentId)} · ` : ""}互审中`, needsYou: false };
    return { tone: "attention", text: `${who}待复核`, needsYou: true };
  }
  const live = latestRun && (latestRun.state === "queued" || latestRun.state === "running") ? latestRun : undefined;
  if (live) return { tone: "write", text: `${opts.withOwner ? `${actorName(live.agentId)} · ` : ""}${live.state === "queued" ? "排队中" : "运行中"}`, needsYou: false };
  if (item.owner && item.ownerState === "waiting") return { tone: "danger", text: `${who}受阻`, needsYou: true };
  if (item.owner && latestRun?.state === "unsubmitted") return { tone: "attention", text: `${who}运行未提交`, needsYou: true };
  if (item.owner && latestRun?.state === "failed") return { tone: "danger", text: `${who}运行失败`, needsYou: true };
  // What is left with an owner is "idle" or "editing": held, nothing running.
  if (item.owner) return { tone: "write", text: `${who}已认领`, needsYou: false };
  // A milestone is never claimed; its progress is on the keel, not in a chip.
  if (readKeelPayload(item).keel.kind === "milestone") return null;
  if (item.zone === "tasks") return { tone: "neutral", text: "待认领", needsYou: false };
  return null;
}
