import { t, localized, getLocale, formatDate } from "./i18n";
import type { AgentDescriptor, BoardItem, BudgetSnapshot, LedgerEvent, LedgerEventKind, OwnerState, ReviewPolicy, RunPurpose } from "@keel/shared";
import { exhaustedText, readItemAutonomy } from "./autonomy";

export const HUMAN_ID = "human-owner";
export const SECRETARY_ID = "tianqing-secretary";

export const PRODUCT_LABEL = localized(() => ({
  task: t("agentLayer.task"),
  milestone: t("createItemSheet.milestone"),
  decision: t("divergenceNode.decision"),
  pendingDecision: t("labels.pendingDecision"),
  assistant: t("labels.schedulingAssistant"),
  activity: t("labels.activity"),
  board: t("labels.projectBoard"),
  roadmap: t("labels.roadmap"),
  selfClaim: t("labels.selfAssigned"),
  claimable: t("labels.availableToClaim"),
  assign: t("labels.assignTask"),
  reassign: t("labels.reassign"),
  recommendation: t("labels.suggestedAssignees"),
} as const));

export const REVIEW_LABEL: Record<ReviewPolicy, string> = localized(() => ({
  human: t("labels.manualReview"),
  peer: t("labels.peerReview"),
  none: t("labels.noReview"),
}));

export const PURPOSE_LABEL: Record<RunPurpose, string> = localized(() => ({
  task: t("labels.taskExecution"),
  self_check: t("labels.selfCheck"),
  review: t("taskActions.review"),
  swarm_offer: t("labels.claimInvitation"),
  swarm_bid: t("labels.application"),
  recommend: t("labels.recommendation"),
}));

/** Every ledger kind the kernel can stream; EventSource needs one listener per named event. */
export const LEDGER_KINDS = [
  "intent.set",
  "item.created",
  "item.amended",
  "item.superseded",
  "keel.node.set",
  "keel.node.removed",
  "owner.claimed",
  "owner.released",
  "divergence.opened",
  "divergence.resolved",
  "task.blocked",
  "highlight.flagged",
  "mail.sent",
  "proposal.submitted",
  "briefing.created",
  "briefing.handled",
  "sovereign.decided",
  "run.started",
  "run.output",
  "run.finished",
  "review.stale",
] as const satisfies readonly LedgerEventKind[];

const INITIALS: Record<string, string> = localized(() => ({
  "codex-member": "Cx",
  "claude-member": "Cl",
  "agy-member": "Ag",
  "grok-member": "Gr",
  "dsh-member": "DS",
  "pi-member": "Pi",
  "pi-secretary": "Pi",
  [SECRETARY_ID]: t("labels.assistantInitial"),
}));

const SHORT_NAMES: Record<string, string> = localized(() => ({
  "codex-member": "Codex",
  "claude-member": "Claude",
  "agy-member": "Agy",
  "grok-member": "Grok",
  "dsh-member": "DeepSeek",
  "pi-member": "Pi",
  "pi-secretary": t("labels.piAssistant"),
  [SECRETARY_ID]: PRODUCT_LABEL.assistant,
  [HUMAN_ID]: t("labels.you"),
  "keel-dispatcher": t("labels.scheduler"),
}));

const IDENTITY: Record<string, string> = {
  "codex-member": "var(--color-member-codex)",
  "claude-member": "var(--color-member-claude)",
  "agy-member": "var(--color-member-agy)",
  "grok-member": "var(--color-member-grok)",
  "dsh-member": "var(--color-member-deepseek)",
  "pi-member": "var(--color-member-pi)",
};

export function agentColor(agentId: string | null | undefined): string {
  return (agentId && IDENTITY[agentId]) || "var(--color-ink-2)";
}

export function initialsOf(agentId: string): string {
  return INITIALS[agentId] ?? agentId.slice(0, 2);
}

export function agentInitials(agent: Pick<AgentDescriptor, "id" | "name">): string {
  return INITIALS[agent.id] ?? agent.name.slice(0, 2);
}

/** The members the kernel last listed; the store keeps it current so `actorName(id)` needs no list. */
let knownNames = new Map<string, string>();

export function setKnownAgents(agents: Array<Pick<AgentDescriptor, "id" | "name">>): void {
  knownNames = new Map(agents.filter((a) => a.name).map((a) => [a.id, a.name]));
}

/** A member's display name: our short name for the known CLIs, else the name the kernel registered, else the id. */
export function actorName(actorId: string | null | undefined, agents?: AgentDescriptor[]): string {
  if (!actorId) return t("labels.unknown");
  if (SHORT_NAMES[actorId]) return SHORT_NAMES[actorId]!;
  return agents?.find((agent) => agent.id === actorId)?.name ?? knownNames.get(actorId) ?? actorId;
}

export type ZoneKey = "intent" | "tasks" | "divergences" | "artifacts" | "ideas" | "proposals";

export const ZONE_META: Record<ZoneKey, { label: string; noun: string }> = localized(() => ({
  intent: { label: t("intentNode.projectGoal"), noun: t("labels.goal") },
  tasks: { label: t("agentLayer.task"), noun: t("agentLayer.task") },
  divergences: { label: t("divergenceNode.discussion"), noun: t("divergenceNode.discussion") },
  artifacts: { label: t("labels.outputs"), noun: t("labels.outputs") },
  ideas: { label: t("labels.ideas"), noun: t("labels.ideas") },
  proposals: { label: t("labels.proposals"), noun: t("labels.proposals") },
}));

export function zoneOf(item: Pick<BoardItem, "zone">): ZoneKey {
  return (item.zone in ZONE_META ? item.zone : "tasks") as ZoneKey;
}

/** What a card is, as its header names it: a milestone is named as one, anything else by its zone. */
export function kindLabel(item: Pick<BoardItem, "zone" | "kind">, form: "label" | "noun" = "noun"): string {
  if (item.kind === "milestone") return PRODUCT_LABEL.milestone;
  return ZONE_META[zoneOf(item)][form];
}

export const OWNER_STATE_LABEL: Record<OwnerState, string> = localized(() => ({
  idle: t("labels.unassigned"),
  editing: t("labels.editing"),
  waiting: t("labels.waiting"),
  reviewing: t("labels.pendingReview"),
  // Releasing a claim does not approve the submitted result.
  done: t("labels.pendingReview"),
}));

export function itemTitle(items: Map<string, BoardItem>, id: string | null | undefined): string {
  if (!id) return "";
  return items.get(id)?.title ?? t("labels.untitledTask");
}

/** One-line human description of a ledger event, used by the timeline and list view. */
export function describeEvent(event: LedgerEvent, items: Map<string, BoardItem>, agents: AgentDescriptor[]): string {
  const who = actorName(event.actor, agents);
  const p = event.payload;
  const title = itemTitle(items, event.refId) || String(p.title ?? "");
  switch (event.kind as string) {
    case "keel.node.set":
      return t("labels.updatedTheRoadmapStructureFor", { value1: who, value2: title });
    case "keel.node.removed":
      return t("labels.removedFromTheRoadmap", { value1: who, value2: title });
    case "run.queued":
      // The kernel files every run through the queue; `queued: false` means it starts right away.
      return p.queued === false ? t("labels.received", { value1: who, value2: title }) : t("labels.isWaitingToRun", { value1: who, value2: title });
    case "run.progress":
      return `${who}${t("common.separator")}${String(p.text ?? "")}`;
    case "run.cancelled": {

      const member = typeof p.agentId === "string" && p.agentId !== event.actor ? actorName(p.agentId, agents) : null;
      const what = title ? t("common.parenthetical", { text: t("common.quote", { text: title }) }) : "";
      return member ? t("labels.cancelledSRun", { value1: who, value2: member, value3: what }) : t("labels.sRunWasCancelled", { value1: who, value2: what });
    }
    case "artifact.added":
      return t("labels.submittedOutput", { value1: who, value2: String(p.title ?? "") });
    case "item.submitted": {
      if (p.skipReview) return t("labels.submittedCompletedWithoutReview", { value1: who, value2: title });
      const peer = event.refId ? readItemAutonomy(items.get(event.refId) ?? { payload: {} }).review === "peer" : false;
      return peer ? t("labels.submittedForPeerReview", { value1: who, value2: title }) : t("labels.submittedForReview", { value1: who, value2: title });
    }
    case "item.reviewed": {
      // `auto`: nobody reviewed it. Skip-review approves on submit; the one-off migration marks old done cards.
      if (p.auto === true) return p.migrated === true ? t("labels.wasMarkedCompleteByThePreviousWorkflow", { value1: title }) : t("labels.requiresNoReviewAndWasMarkedComplete", { value1: title });
      const nth = typeof p.rejectionCount === "number" && p.verdict === "changes" ? t("labels.revision", { value1: p.rejectionCount }) : "";
      return p.verdict === "approve" ? t("labels.approved", { value1: who, value2: title }) : t("labels.requestedChangesTo", { value1: who, value2: title, value3: nth, value4: p.comment ? `${t("common.separator")}${String(p.comment)}` : "" });
    }

    case "secretary.recommended": {
      const top = Array.isArray(p.candidates) ? (p.candidates[0] as { agentId?: string } | undefined) : undefined;
      const how = p.source === "llm" ? t("labels.schedulingAssistant") : t("runHistory.ruleBasedRanking");
      return top?.agentId ? t("labels.suggestedFor", { value1: title, value2: actorName(top.agentId, agents), value3: how }) : t("labels.noSuitableAssigneeFoundFor", { value1: title });
    }
    case "task.escalation_waiting":
      return `${title}${t("common.separator")}${t("labels.waitForTier", { tier: String(p.targetTier) })}`;
    case "task.escalated":
      return t("labels.taskTransferred", {
        title, from: actorName(String(p.from), agents), to: actorName(String(p.to), agents), reason: String(p.reason),
      });
    case "review.stale":
      return t("labels.staleReview", { title });
    case "review.requested":
      return t("labels.assistantAskedToReview", { value1: actorName(String(p.reviewerId ?? ""), agents), value2: p.authorId ? t("labels.sSubmissionOf", { value1: actorName(String(p.authorId), agents) }) : "", value3: title });
    case "swarm.offered": {
      const n = Array.isArray(p.itemIds) ? p.itemIds.length : 0;
      return t("labels.assistantInvitedToClaimTasksAvailableOnThe", { value1: actorName(String(p.agentId ?? ""), agents), value2: n });
    }
    case "claim.contested":
      return t("labels.requestedAlreadyAssignedTo", { value1: who, value2: title, value3: p.currentOwner ? actorName(String(p.currentOwner), agents) : t("labels.anotherMember") });
    case "budget.exhausted": {
      const reason = exhaustedText({ exhaustedReason: typeof p.reason === "string" ? p.reason : null, limits: (p.limits ?? {}) as BudgetSnapshot["limits"], used: (p.used ?? {}) as BudgetSnapshot["used"] });
      return t("labels.budgetExhaustedNewAssignmentsPaused", { value1: reason });
    }
    case "worktree.created":
      return t("labels.workingCopyCreatedForOnBranch", { value1: title, value2: String(p.branch ?? "") });
    case "worktree.merged": {
      const files = Array.isArray(p.filesChanged) ? p.filesChanged.length : 0;
      const sha = typeof p.commitSha === "string" && p.commitSha ? `${t("common.comma")}${p.commitSha.slice(0, 7)}` : "";
      return t("labels.branchMergedIntoFiles", { value1: title, value2: String(p.branch ?? ""), value3: String(p.targetBranch ?? t("autonomyPanel.mainBranch")), value4: files, value5: sha });
    }
    case "worktree.conflict": {
      const files = Array.isArray(p.conflictFiles) ? (p.conflictFiles as string[]).join(t("common.listSeparator")) : "";
      return t("labels.conflictedWhileMergingInto", { value1: title, value2: String(p.targetBranch ?? t("autonomyPanel.mainBranch")), value3: files ? `${t("common.separator")}${files}` : "" });
    }
    case "worktree.removed":
      return t("labels.workingCopyRemovedFor", { value1: title, value2: p.reason === "merged" ? t("labels.merged") : p.reason === "abandoned" ? t("labels.abandoned") : "" });
  }
  switch (event.kind) {
    case "intent.set":
      return t("labels.updatedProjectGoal", { value1: who, value2: String(p.title ?? "") });
    case "item.created":
      return t("labels.createdIn", { value1: who, value2: ZONE_META[(p.zone as ZoneKey) ?? "tasks"]?.noun ?? t("labels.projectBoard"), value3: String(p.title ?? title) });
    case "proposal.submitted":
      return t("labels.submittedProposal", { value1: who, value2: String(p.title ?? title) });
    case "item.amended":
      if (p.reason === "assign:options") return t("labels.updatedAssignmentOptionsFor", { value1: who, value2: title });
      if (p.reason === "approve-subtask") return t("labels.approvedSubtask", { value1: who, value2: title });
      return t("labels.revised", { value1: who, value2: title });
    case "item.superseded":
      return t("labels.wasSuperseded", { value1: title });
    case "owner.claimed":
      if (p.self === true) return t("labels.claimed", { value1: who, value2: title, value3: typeof p.reason === "string" && p.reason ? `${t("common.separator")}${p.reason}` : "" });
      return t("labels.assigneeClaimed", { value1: who, value2: title });
    case "owner.released":

      if (p.nextState === "done" && typeof p.previousOwner === "string" && p.previousOwner !== event.actor) {
        return t("labels.completedSAssignmentReleased", { value1: title, value2: actorName(p.previousOwner, agents) });
      }
      return t("labels.released", { value1: who, value2: title });
    case "divergence.opened":
      if (String(p.topic ?? "").startsWith("审核升级：")) return t("labels.escalatedReviewToPendingDecision", { value1: who, value2: String(p.topic) });
      return t("labels.openedDiscussion", { value1: who, value2: String(p.topic ?? title) });
    case "divergence.resolved":
      return t("labels.discussionResolved", { value1: title });
    case "task.blocked":
      return t("labels.blocked", { value1: title, value2: String(p.reason ?? "") });
    case "highlight.flagged":
      return t("labels.flaggedFinding", { value1: who, value2: title });
    case "mail.sent":
      return `${who} → ${actorName(String(p.to ?? ""), agents)}${t("common.separator")}${String(p.subject ?? "")}`;
    case "briefing.created":
      return t("labels.assistantPreparedABriefing", { value1: String(p.headline ?? "") });
    case "briefing.handled":
      return t("labels.readABriefing", { value1: who });
    case "sovereign.decided":
      return t("labels.recordedADecision", { value1: who, value2: SOVEREIGN_LABEL[String(p.action) as keyof typeof SOVEREIGN_LABEL] ?? String(p.action) });
    case "run.started":
      if (p.purpose === "self_check") return t("labels.startedASelfCheck", { value1: who, value2: title ? t("common.quote", { text: title }) : "" });
      if (p.purpose === "review") return t("labels.startedAReview", { value1: who, value2: title ? t("common.quote", { text: title }) : "" });
      if (p.purpose === "swarm_offer") return t("labels.isCheckingAvailableTasks", { value1: who });
      return t("labels.startedARun", { value1: who, value2: title ? t("labels.for", { value1: title }) : "" });
    case "run.output": {
      const text = typeof p.text === "string" ? p.text.replace(/\s+/g, " ").trim() : "";
      return text ? `${who}${t("common.separator")}${text.length > 60 ? `${text.slice(0, 60)}…` : text}` : t("labels.producedOutput", { value1: who });
    }
    case "run.finished":

      // Follows run.cancelled: this one says the member's process has actually stopped.
      if (p.state === "cancelled") return t("labels.sProcessStoppedAfterCancellation", { value1: who });
      if (p.ok === false) return t("labels.runFailed", { value1: who, value2: String(p.error ?? "") });
      if (p.purpose === "self_check") return t("labels.completedASelfCheck", { value1: who, value2: title ? t("common.quote", { text: title }) : "" });
      if (p.purpose === "review") return t("labels.completedAReview", { value1: who, value2: title ? t("common.quote", { text: title }) : "" });
      if (p.purpose === "swarm_offer") return t("labels.checkedTheClaimInvitation", { value1: who });
      if (p.purpose === "recommend") return t("labels.assistantProvidedRecommendations");
      // A member that stopped on a block says so; the kernel also files task.blocked with the reason.
      if (p.blocked === true) return t("labels.runEndedTaskBlocked", { value1: who });
      // "unsubmitted" is a run that had to submit and did not. Other runs without a submission
      // (woken by mail, reading the goal) never had to submit: they simply finished.
      if (p.state === "unsubmitted" || (p.state === undefined && p.submitted === false)) {
        return t("labels.runEndedWithoutASubmission", { value1: who, value2: title ? t("common.quote", { text: title }) : "" });
      }
      return t("labels.completedARun", { value1: who });
    default:
      return `${who} · ${event.kind}`;
  }
}

export const SOVEREIGN_LABEL = localized(() => ({
  adopt: t("labels.adoptProposal"),
  debate: t("labels.continueDiscussion"),
  override_experiment: t("labels.runExperiment"),
} as const));

export function relativeTime(iso: string, now = Date.now()): string {
  const diff = Math.max(0, now - new Date(iso).getTime());
  if (diff < 45_000) return t("labels.justNow");
  if (diff >= 86_400_000) return formatDate(iso);
  const minutes = diff < 3_600_000;
  return new Intl.RelativeTimeFormat(getLocale()).format(-Math.round(diff / (minutes ? 60_000 : 3_600_000)), minutes ? "minute" : "hour");
}
