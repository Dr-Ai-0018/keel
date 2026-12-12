import { t, localized, formatCost, formatTokens, formatNumber } from "./i18n";
import type { AutonomyConfig, BoardItem, BudgetLimits, BudgetSnapshot, BudgetUsage, ItemAutonomy, LedgerEvent, PeerReviewVerdict, RecommendCandidate, ReviewPolicy } from "@keel/shared";

/** The card's own settings, lenient: malformed fields are dropped. */
export function readItemAutonomy(item: Pick<BoardItem, "payload">): ItemAutonomy {
  const raw = item.payload.autonomy;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: ItemAutonomy = {};
  if (typeof r.selfClaim === "boolean") out.selfClaim = r.selfClaim;
  if (r.review === "human" || r.review === "peer" || r.review === "none") out.review = r.review;
  if (typeof r.reviewer === "string" && r.reviewer.trim()) out.reviewer = r.reviewer.trim();
  if (typeof r.useWorktree === "boolean") out.useWorktree = r.useWorktree;
  return out;
}

export interface ResolvedAutonomy {
  selfClaim: boolean;
  review: ReviewPolicy;
  reviewer?: string;
  useWorktree: boolean;
}

/** Same resolution as the kernel's `resolveItemAutonomy`: card first, then legacy skipReview, then project defaults. */
export function resolveAutonomy(item: Pick<BoardItem, "payload">, config: Pick<AutonomyConfig, "defaultSelfClaim" | "defaultReview"> | null): ResolvedAutonomy {
  const own = readItemAutonomy(item);
  const review = own.review ?? (item.payload.skipReview === true ? "none" : (config?.defaultReview ?? "human"));
  return {
    selfClaim: own.selfClaim ?? config?.defaultSelfClaim ?? false,
    review,
    reviewer: own.reviewer,
    useWorktree: own.useWorktree ?? true,
  };
}

/** An unowned, active, confirmed task a member may take on its own. Leaf-ness is the caller's business. */
export function selfClaimable(item: BoardItem, config: AutonomyConfig | null): boolean {
  if (item.zone !== "tasks" || item.status !== "active" || item.owner) return false;
  if (item.payload.needsApproval === true) return false;
  return resolveAutonomy(item, config).selfClaim;
}

/* ───────── budget ───────── */

export const minutes = (ms: number) => (ms >= 3_600_000 ? t("autonomy.h", { value1: formatNumber(ms / 3_600_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }) : t("autonomy.min", { value1: Math.max(0, Math.round(ms / 60_000)) }));

export type BudgetDim = "cost" | "tokens" | "runs" | "wall";

export const BUDGET_DIMS: Array<{ key: BudgetDim; label: string; limit: keyof BudgetLimits; used: keyof BudgetUsage; fmt: (n: number) => string }> = localized(() => ([
  { key: "cost", label: t("autonomy.cost"), limit: "maxCostUsd", used: "costUsd", fmt: formatCost },
  { key: "tokens", label: t("autonomy.tokens"), limit: "maxTokens", used: "tokens", fmt: formatTokens },
  { key: "runs", label: t("autonomySheet.runs"), limit: "maxRuns", used: "runs", fmt: (n) => t("autonomy.runs", { value1: n }) },
  { key: "wall", label: t("autonomy.duration"), limit: "maxWallMs", used: "wallMs", fmt: minutes },
]));

export interface BudgetLine {
  key: BudgetDim;
  label: string;
  used: string;
  limit: string | null;
  /** used / limit; null when there is no limit. */
  ratio: number | null;
}

export function budgetLines(snap: BudgetSnapshot): BudgetLine[] {
  return BUDGET_DIMS.map((d) => {
    const used = Number(snap.used[d.used] ?? 0);
    const limit = snap.limits[d.limit];
    const has = typeof limit === "number" && Number.isFinite(limit);
    return { key: d.key, label: d.label, used: d.fmt(used), limit: has ? d.fmt(limit) : null, ratio: has ? (limit > 0 ? used / limit : 1) : null };
  });
}

/** The line the top bar shows: the limit closest to running out; with no limits, the cost so far. */
export function budgetHeadline(snap: BudgetSnapshot): BudgetLine & { unlimited: boolean } {
  const lines = budgetLines(snap);
  const limited = lines.filter((l) => l.ratio !== null).sort((a, b) => b.ratio! - a.ratio!);
  if (limited[0]) return { ...limited[0], unlimited: false };
  return { ...lines[0]!, unlimited: true };
}

/**
 * The kernel's reason on its own, in Chinese: "Run count budget exhausted (1 / 1)" → "运行次数已用 1 次，上限 1 次".
 * Null when it is not one of the kernel's four sentences (see packages/kernel/src/services/budget.ts).
 */
export function budgetReasonText(reason: string | null | undefined): string | null {
  if (reason?.includes(", including estimates)")) return t("autonomy.insufficientBudget");
  const m = /^(Token|Cost|Run count|Wall time) budget exhausted \(\$?([\d.]+)(?:ms)? \/ \$?([\d.]+)(?:ms)?\)/i.exec((reason ?? "").trim());
  if (!m) return null;
  const key: BudgetDim = /^token/i.test(m[1]!) ? "tokens" : /^cost/i.test(m[1]!) ? "cost" : /^run/i.test(m[1]!) ? "runs" : "wall";
  const dim = BUDGET_DIMS.find((d) => d.key === key)!;
  return t("autonomy.usedLimit", { value1: dim.label, value2: dim.fmt(Number(m[2])), value3: dim.fmt(Number(m[3])) });
}

/** A briefing's summary, with the budget sentence the kernel writes in English said in Chinese. */
export function briefingText(summary: string): string {
  const said = budgetReasonText(summary);
  return said ? t("autonomy.budgetExhaustedRaiseLimitsOrResetUsageIn", { value1: said }) : summary;
}

/** The kernel's reason is English ("Run count budget exhausted (3 / 3)"); say which limit, in Chinese. */
export function exhaustedText(snap: Pick<BudgetSnapshot, "exhaustedReason" | "limits" | "used">): string {
  const reason = snap.exhaustedReason ?? "";
  if (reason.includes(", including estimates)")) return t("autonomy.insufficientBudget");
  const pick = /^Token/i.test(reason) ? "tokens" : /^Cost/i.test(reason) ? "cost" : /^Run/i.test(reason) ? "runs" : /^Wall/i.test(reason) ? "wall" : null;
  const lines = budgetLines(snap as BudgetSnapshot);
  const line = (pick && lines.find((l) => l.key === pick)) || lines.filter((l) => l.ratio !== null && l.ratio >= 1)[0];
  return line ? t("autonomy.usedLimit", { value1: line.label, value2: line.used, value3: line.limit ?? "—" }) : t("autonomy.budgetExhausted");
}

/* ───────── recommend ───────── */

/** Why the secretary fell back to rule scoring, as one Chinese sentence. The raw reason goes in a tooltip. */
export function fallbackText(source: "llm" | "rule", brainAgentId: string | null, fallbackReason?: string): string | null {
  if (source === "llm") return null;
  if (!brainAgentId) return t("autonomy.noAssistantConfiguredCandidatesAreRankedByCapabilities");
  const r = fallbackReason ?? "";
  if (!r) return t("autonomy.candidatesAreRankedByCapabilitiesAvailabilityAndRecent");
  if (/not registered/i.test(r)) return t("autonomy.assistantIsNotRegisteredUsingRuleBasedRanking", { value1: brainAgentId });
  if (/timed? ?out|timeout|超时/i.test(r)) return t("autonomy.theAssistantTimedOutUsingRuleBasedRanking");
  if (/json|parse|candidates|agentIds/i.test(r)) return t("autonomy.theAssistantReturnedNoValidRecommendationsUsingRule");
  if (/adapter/i.test(r)) return t("autonomy.theAssistantIsUnavailableUsingRuleBasedRanking");
  return t("autonomy.theAssistantReturnedNoValidResultUsingRule");
}

/* ───────── ledger fold ───────── */

export interface SelfClaim {
  agentId: string;
  reason: string | null;
  at: string;
  seq: number;

  released?: boolean;
}

export interface PeerReview {
  runId: string | null;
  reviewerId: string;
  authorId: string | null;
  requestedAt: string;
  requestedSeq: number;
  verdict?: PeerReviewVerdict;
  comment?: string;
  /** Which send-back this was (1 = first). */
  rejectionCount?: number;
  decidedAt?: string;
  /** The human answered instead of the member who was asked. */
  overriddenBy?: string;
}

export type WorktreePhase = "created" | "merged" | "conflict" | "removed";

export interface WorktreeState {
  branch: string;
  path: string | null;
  baseBranch: string | null;
  phase: WorktreePhase;
  /** Last merge, kept after the worktree is removed. */
  filesChanged?: string[];
  commitSha?: string;
  conflictFiles?: string[];
  removedReason?: string;
  at: string;
}

export interface SwarmOffer {
  agentId: string;
  runId: string | null;
  itemIds: string[];
  at: string;
  seq: number;
}

export interface Contest {
  agentId: string;
  currentOwner: string | null;
  reason: string | null;
  at: string;
  seq: number;
}

export interface Recommendation {
  source: "llm" | "rule";
  brainAgentId: string | null;
  fallbackReason?: string;
  candidates: RecommendCandidate[];
  at: string;
  seq: number;
}

export interface AutonomyLedger {
  /** Last self-claim per card; marked `released` when let go, dropped when the human assigns someone. */
  claims: Record<string, SelfClaim>;
  reviews: Record<string, PeerReview[]>;
  worktrees: Record<string, WorktreeState>;
  /** Newest last, capped. */
  offers: SwarmOffer[];
  contests: Record<string, Contest[]>;
  recommendations: Record<string, Recommendation[]>;
}

export const EMPTY_AUTONOMY: AutonomyLedger = { claims: {}, reviews: {}, worktrees: {}, offers: [], contests: {}, recommendations: {} };

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const itemOf = (e: LedgerEvent) => str(e.payload.itemId) ?? e.refId;

const KINDS = new Set(["owner.claimed", "owner.released", "item.reviewed", "review.requested", "swarm.offered", "claim.contested", "secretary.recommended", "worktree.created", "worktree.merged", "worktree.conflict", "worktree.removed"]);
// Escalations and merge conflicts are linked to their card by a follow-up amend on the divergence
// (`payload.refItemId`), so `linkedDivergences` reads them off the board rather than the ledger.

/** Fold the autonomy events, copying only the parts that change (like `foldRuns`). */
export function foldAutonomy(events: LedgerEvent[], base: AutonomyLedger = EMPTY_AUTONOMY): AutonomyLedger {
  if (!events.some((e) => KINDS.has(e.kind))) return base;
  const next: AutonomyLedger = {
    claims: { ...base.claims },
    reviews: { ...base.reviews },
    worktrees: { ...base.worktrees },
    offers: base.offers,
    contests: { ...base.contests },
    recommendations: { ...base.recommendations },
  };
  const pushReview = (itemId: string, fn: (list: PeerReview[]) => PeerReview[]) => {
    next.reviews[itemId] = fn([...(next.reviews[itemId] ?? [])]);
  };
  for (const e of events) {
    const p = e.payload;
    switch (e.kind) {
      case "owner.claimed": {
        if (!e.refId) break;
        if (p.self === true) next.claims[e.refId] = { agentId: str(p.owner) ?? e.actor, reason: str(p.reason), at: e.at, seq: e.seq };
        else delete next.claims[e.refId];
        break;
      }
      case "owner.released":
        // Kept as history ("曾主动认领过"); the marks check that the member still holds the card.
        if (e.refId && next.claims[e.refId]) next.claims[e.refId] = { ...next.claims[e.refId]!, released: true };
        break;
      case "review.requested": {
        const itemId = itemOf(e);
        const reviewerId = str(p.reviewerId);
        if (!itemId || !reviewerId) break;
        pushReview(itemId, (list) => [...list, { runId: str(p.runId), reviewerId, authorId: str(p.authorId), requestedAt: e.at, requestedSeq: e.seq }]);
        break;
      }
      case "item.reviewed": {
        const itemId = e.refId;
        const by = str(p.by) ?? e.actor;
        if (!itemId || p.auto === true) break;
        const list = next.reviews[itemId];
        // A member's verdict answers the open request it was asked for; a human verdict closes any open one too.
        const open = list ? [...list].reverse().find((r) => !r.verdict && (r.reviewerId === by || by === "human-owner")) : undefined;
        if (!open) break;
        const decided: PeerReview = {
          ...open,
          verdict: p.verdict === "changes" ? "changes" : "approve",
          comment: str(p.comment) ?? "",
          rejectionCount: typeof p.rejectionCount === "number" ? p.rejectionCount : undefined,
          decidedAt: e.at,
          overriddenBy: by === open.reviewerId ? undefined : by,
        };
        pushReview(itemId, (l) => l.map((r) => (r === open ? decided : r)));
        break;
      }
      case "swarm.offered": {
        const agentId = str(p.agentId);
        if (!agentId) break;
        next.offers = [...next.offers, { agentId, runId: str(p.runId), itemIds: strs(p.itemIds), at: e.at, seq: e.seq }].slice(-60);
        break;
      }
      case "claim.contested": {
        const itemId = itemOf(e);
        if (!itemId) break;
        next.contests[itemId] = [...(next.contests[itemId] ?? []), { agentId: e.actor, currentOwner: str(p.currentOwner), reason: str(p.reason), at: e.at, seq: e.seq }].slice(-10);
        break;
      }
      case "secretary.recommended": {
        const itemId = itemOf(e);
        if (!itemId) break;
        const candidates = Array.isArray(p.candidates) ? (p.candidates as RecommendCandidate[]).filter((c) => c && typeof c.agentId === "string") : [];
        next.recommendations[itemId] = [
          ...(next.recommendations[itemId] ?? []),
          { source: p.source === "llm" ? ("llm" as const) : ("rule" as const), brainAgentId: str(p.brainAgentId), fallbackReason: str(p.fallbackReason) ?? undefined, candidates, at: e.at, seq: e.seq },
        ].slice(-5);
        break;
      }
      case "worktree.created": {
        const itemId = itemOf(e);
        const branch = str(p.branch);
        if (!itemId || !branch) break;
        next.worktrees[itemId] = { branch, path: str(p.path), baseBranch: str(p.baseBranch), phase: "created", at: e.at };
        break;
      }
      case "worktree.merged":
      case "worktree.conflict":
      case "worktree.removed": {
        const itemId = itemOf(e);
        if (!itemId) break;
        const prev = next.worktrees[itemId];
        const branch = str(p.branch) ?? prev?.branch ?? `keel/${itemId}`;
        const baseBranch = str(p.targetBranch) ?? prev?.baseBranch ?? null;
        const common = { ...prev, branch, baseBranch, path: str(p.path) ?? prev?.path ?? null, at: e.at };
        if (e.kind === "worktree.merged") next.worktrees[itemId] = { ...common, phase: "merged", filesChanged: strs(p.filesChanged), commitSha: str(p.commitSha) ?? undefined, conflictFiles: undefined };
        else if (e.kind === "worktree.conflict") next.worktrees[itemId] = { ...common, phase: "conflict", conflictFiles: strs(p.conflictFiles) };
        // Keep the merge result on removal: the drawer still shows what was merged.
        else next.worktrees[itemId] = { ...common, phase: prev?.phase === "merged" ? "merged" : "removed", removedReason: str(p.reason) ?? undefined };
        break;
      }
    }
  }
  return next;
}

/** The divergence a card escalated into (peer review) or that its merge conflict opened. */
export function linkedDivergences(itemId: string, items: Iterable<BoardItem>): Array<{ item: BoardItem; reason: "peer_review_escalated" | "worktree_merge_conflict" | "other" }> {
  const out: Array<{ item: BoardItem; reason: "peer_review_escalated" | "worktree_merge_conflict" | "other" }> = [];
  for (const d of items) {
    if (d.zone !== "divergences" || d.payload.refItemId !== itemId) continue;
    const reason = d.payload.reason === "peer_review_escalated" || d.payload.reason === "worktree_merge_conflict" ? d.payload.reason : "other";
    out.push({ item: d, reason });
  }
  return out.sort((a, b) => b.item.createdAt.localeCompare(a.item.createdAt));
}
