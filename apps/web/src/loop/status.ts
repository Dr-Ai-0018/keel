import { t } from "../lib/i18n";
import { actorName } from "../lib/labels";
import { readKeelPayload, type AutonomyConfig, type BoardItem } from "@keel/shared";
import type { ChipTone } from "../canvas/nodes/parts";
import { resolveAutonomy } from "../lib/autonomy";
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

export function cardStatus(item: BoardItem, latestRun?: LedgerRun, opts: { withOwner?: boolean } = {}): CardStatus | null {
  const who = opts.withOwner && item.owner ? `${actorName(item.owner)} · ` : "";
  if (item.status === "superseded") return { tone: "muted", text: t("status.superseded"), needsYou: false };
  if (item.status === "archived") return { tone: "muted", text: t("status.archived"), needsYou: false };
  if (item.status === "resolved") return { tone: "decision", text: item.zone === "tasks" ? t("status.completed") : t("divergenceNode.resolved"), needsYou: false };
  if (needsApproval(item)) return { tone: "attention", text: t("taskActions.approvalRequired"), needsYou: true };
  if (awaitingReview(item)) {
    if (latestRun?.purpose === "self_check" && (latestRun.state === "queued" || latestRun.state === "running")) {
      return { tone: "write", text: `${who}${latestRun.state === "queued" ? t("status.awaitingSelfCheck") : t("status.selfCheckInProgress")}`, needsYou: false };
    }

    const peer = peerReviewing(latestRun);
    if (peer) return { tone: "write", text: t("status.peerReviewInProgress", { value1: opts.withOwner ? `${actorName(peer.agentId)} · ` : "" }), needsYou: false };
    return { tone: "attention", text: t("status.pendingReview", { value1: who }), needsYou: true };
  }
  const live = latestRun && (latestRun.state === "queued" || latestRun.state === "running") ? latestRun : undefined;
  if (live) return { tone: "write", text: `${opts.withOwner ? `${actorName(live.agentId)} · ` : ""}${live.state === "queued" ? t("status.queued") : t("listView.running")}`, needsYou: false };
  if (item.owner && item.ownerState === "waiting") return { tone: "danger", text: t("status.blocked", { value1: who }), needsYou: true };
  if (item.owner && latestRun?.state === "unsubmitted") return { tone: "attention", text: t("status.runEndedWithoutSubmission", { value1: who }), needsYou: true };
  if (item.owner && latestRun?.state === "failed") return { tone: "danger", text: t("status.runFailed", { value1: who }), needsYou: true };
  // What is left with an owner is "idle" or "editing": held, nothing running.
  if (item.owner) return { tone: "write", text: t("status.assigned", { value1: who }), needsYou: false };
  // A milestone is never claimed; its progress is on the keel, not in a chip.
  if (readKeelPayload(item).keel.kind === "milestone") return null;
  if (item.zone === "tasks") return { tone: "neutral", text: t("status.unassigned"), needsYou: false };
  return null;
}
