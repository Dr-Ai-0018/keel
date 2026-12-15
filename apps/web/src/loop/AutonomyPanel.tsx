import { formatNumber, t, formatScore } from "../lib/i18n";
import type { AcceptanceLadder, AgentDescriptor, AutonomyConfig, BoardItem, ItemAutonomy, RecommendResult, ReviewPolicy } from "@keel/shared";
import { GitBranch, GitFork, GitMerge, Hand, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Tip } from "../app/Tip";
import { Select } from "../ui/Select";
import { useUi } from "../app/ui";
import { Chip } from "../canvas/nodes/parts";
import { ApiError, api, errorText } from "../lib/api";
import { fallbackText, linkedDivergences, readItemAutonomy, resolveAutonomy, selfClaimable } from "../lib/autonomy";
import { PRODUCT_LABEL, REVIEW_LABEL, actorName, relativeTime } from "../lib/labels";
import { society, useSociety } from "../store/society";

const memberLabel = (m: AgentDescriptor) => (actorName(m.id) === m.id ? m.name : actorName(m.id));

/* ───────── marks: 可主动认领 / 主动认领 ───────── */

/**
 * The card's autonomy mark, the same on the canvas, the list and the drawer:
 * "主动认领" when a member took it on its own, "可主动认领" while members may.
 */
export function SelfClaimMark({ item, compact = false }: { item: BoardItem; compact?: boolean }) {
  const claim = useSociety((s) => s.autonomyLedger.claims[item.id]);
  const config = useSociety((s) => s.autonomy);
  if (claim && !claim.released && item.owner === claim.agentId && item.status === "active") {
    return (
      <Tip content={claim.reason ? t("autonomyPanel.claimedThisTask", { value1: actorName(claim.agentId), value2: claim.reason }) : t("autonomyPanel.claimedBy", { value1: actorName(claim.agentId) })}>
        <span>
          <Chip tone="intent">
            <Hand size={11} strokeWidth={2} aria-hidden="true" />
            {compact ? PRODUCT_LABEL.selfClaim : t("autonomyPanel.selfAssigned", { value1: actorName(claim.agentId) })}
          </Chip>
        </span>
      </Tip>
    );
  }
  if (item.kind !== "milestone" && selfClaimable(item, config)) {
    const off = config ? !config.enabled : false;
    return (
      <Tip content={off ? t("autonomyPanel.thisTaskIsAvailableToClaimButProject") : t("autonomyPanel.allowIdleMembersToClaimThisTaskAfter")}>
        <span data-hint={off ? "autonomy-off" : "claimable"}>
          <Chip tone={off ? "neutral" : "intent"}>
            <Hand size={11} strokeWidth={2} aria-hidden="true" />
            {PRODUCT_LABEL.claimable}
          </Chip>
        </span>
      </Tip>
    );
  }
  return null;
}

/** "Claude 主动认领了此任务：…" plus anyone who tried to take it too late. */
export function SelfClaimNote({ item }: { item: BoardItem }) {
  const claim = useSociety((s) => s.autonomyLedger.claims[item.id]);
  const contests = useSociety((s) => s.autonomyLedger.contests[item.id]);
  const holding = claim && !claim.released && item.owner === claim.agentId && item.status === "active";
  // Contests from around the last self-claim (or all of them, if nobody won one).
  const recent = (contests ?? []).filter((c) => !claim || c.seq > claim.seq - 50).slice(-3);
  if (!claim && recent.length === 0) return null;
  return (
    <div className={`rounded-[8px] border px-3 py-2 text-body leading-relaxed ${holding ? "border-intent/25 bg-intent-soft" : "border-line"}`} aria-label={PRODUCT_LABEL.selfClaim}>
      {claim && (
        <p className="flex gap-1.5 text-ink">
          <Hand size={14} className="mt-0.5 shrink-0 text-intent" aria-hidden="true" />
          <span>
            <b className="font-semibold">{actorName(claim.agentId)}</b> {holding ? t("autonomyPanel.activeClaim") : t("autonomyPanel.previouslyClaimedThisTask")}
            {claim.reason ? `${t("common.separator")}${claim.reason}` : ""}
            <span className="ml-1 text-meta text-ink-3">{relativeTime(claim.at)}</span>
          </span>
        </p>
      )}
      {recent.map((c) => (
        <p key={c.seq} className="mt-0.5 text-ink-2">
          {actorName(c.agentId)} {t("autonomyPanel.couldNotClaim")}{c.currentOwner ? actorName(c.currentOwner) : t("autonomyPanel.anotherMember")} {t("autonomyPanel.alreadyAssigned")}{c.reason ? t("autonomyPanel.reason", { value1: c.reason }) : ""}
        </p>
      ))}
    </div>
  );
}

/* ───────── secretary recommendation ───────── */

const REUSE_MS = 10 * 60_000;

/**
 * One brain call per card, mode and ask: a remount (StrictMode, or the drawer reopening while the brain is
 * still thinking) joins the request in flight instead of starting a second recommend run.
 */
const inflight = new Map<string, Promise<RecommendResult>>();
function recommendOnce(itemId: string, mode: "llm" | "rule", ask: number): Promise<RecommendResult> {
  const key = `${itemId}|${mode}|${ask}`;
  let pending = inflight.get(key);
  if (!pending) {
    pending = api.recommend(itemId, mode === "rule" ? "rule" : undefined).finally(() => {
      // Keep the settled promise briefly so StrictMode's second mount still joins it.
      setTimeout(() => inflight.delete(key), 1000);
    });
    inflight.set(key, pending);
  }
  return pending;
}

type RecState ={ phase: "loading"; mode: "llm" | "rule"; since: number } | { phase: "done"; result: RecommendResult } | { phase: "error"; text: string } | { phase: "unsupported" };

/**
 * The secretary's top three for this card. The brain may take tens of seconds (a local model), so this
 * never blocks the form: the member select works throughout, and a click on a candidate just selects it.
 */
export function RecommendBox({ item, selected, onPick, disabled }: { item: BoardItem; selected: string; onPick: (agentId: string, byUser: boolean) => void; disabled: boolean }) {
  // The form remounts after every run; a recommendation from the last few minutes is reused instead of
  // asking the brain again ("重新推荐" always asks).
  const cached = useSociety((s) => s.autonomyLedger.recommendations[item.id]?.at(-1));
  const fresh = useRef(cached && Date.now() - Date.parse(cached.at) < REUSE_MS ? cached : null);
  const [state, setState] = useState<RecState>(() =>
    fresh.current
      ? { phase: "done", result: { itemId: item.id, source: fresh.current.source, brainAgentId: fresh.current.brainAgentId, fallbackReason: fresh.current.fallbackReason, candidates: fresh.current.candidates } }
      : { phase: "loading", mode: "llm", since: Date.now() },
  );
  const [nonce, setNonce] = useState(0);
  const mode = state.phase === "loading" ? state.mode : "llm";
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  useEffect(() => {
    // Until the first "重新推荐" (nonce 0), a reused recommendation stands; idempotent under StrictMode.
    if (fresh.current && nonce === 0) {
      const top = fresh.current.candidates[0];
      if (top) pickRef.current(top.agentId, false);
      return;
    }
    let cancelled = false;
    recommendOnce(item.id, mode, nonce)
      .then((result) => {
        if (cancelled) return;
        setState({ phase: "done", result });
        const top = result.candidates[0];
        if (top) pickRef.current(top.agentId, false);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.unsupported) setState({ phase: "unsupported" });
        else setState({ phase: "error", text: errorText(err, t("autonomyPanel.couldNotLoadSuggestions")) });
      });
    return () => {
      cancelled = true;
    };
    // `mode` changes only through a new loading state; `nonce` is the retry button.
  }, [item.id, mode, nonce]);

  // A ticking count while the brain thinks, so a long wait reads as work, not a hang.
  const [, tick] = useState(0);
  useEffect(() => {
    if (state.phase !== "loading") return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [state.phase]);

  const again = (next: "llm" | "rule") => {
    setState({ phase: "loading", mode: next, since: Date.now() });
    setNonce((n) => n + 1);
  };

  return (
    <div className="rounded-[8px] border border-line bg-surface-muted px-2.5 py-2" role="group" aria-label={PRODUCT_LABEL.recommendation}>
      <div className="flex items-center gap-1.5 text-label font-medium text-ink-2">
        <Sparkles size={13} className="text-intent" aria-hidden="true" />
        {PRODUCT_LABEL.recommendation}
        {state.phase === "done" && (
          <Tip content={state.result.fallbackReason}>
            <span className="font-normal text-ink-3">
              · {state.result.source === "llm" ? t("runHistory.schedulingAssistant", { value1: state.result.brainAgentId ? t("common.parenthetical", { text: actorName(state.result.brainAgentId) }) : "" }) : t("runHistory.ruleBasedRanking")}
            </span>
          </Tip>
        )}
        {(state.phase === "done" || state.phase === "error") && (
          <button type="button" className="ml-auto inline-flex items-center gap-1 text-meta font-normal text-ink-3 hover:text-ink" onClick={() => again("llm")}>
            <RefreshCw size={11} aria-hidden="true" />
            {t("autonomyPanel.refreshSuggestions")}
          </button>
        )}
      </div>

      {state.phase === "loading" && (
        <div className="mt-1 flex items-center gap-2 text-label text-ink-2" aria-live="polite" aria-busy="true">
          <span className="keel-breathe size-1.5 shrink-0 rounded-full bg-intent" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {state.mode === "llm" ? t("autonomyPanel.findingSuggestedAssignees") : t("autonomyPanel.rankingByRules")}… {formatNumber(Math.round((Date.now() - state.since) / 1000))} {t("autonomyPanel.seconds")}{state.mode === "llm" && <span className="text-ink-3">{t("autonomyPanel.youCanSelectAnAssigneeAndAssignThe")}</span>}
          </span>
          {state.mode === "llm" && (
            <button type="button" className="link shrink-0 text-meta" onClick={() => again("rule")}>
              {t("autonomyPanel.useRuleBasedRanking")}
            </button>
          )}
        </div>
      )}
      {state.phase === "unsupported" && <p className="mt-1 text-label text-ink-3">{t("autonomyPanel.suggestionsUnavailable")}</p>}
      {state.phase === "error" && <p className="mt-1 text-label text-ink-3">{t("autonomyPanel.suggestionError", { reason: state.text })}</p>}
      {state.phase === "done" && (
        <>
          {fallbackText(state.result.source, state.result.brainAgentId, state.result.fallbackReason) && (
            <Tip content={state.result.fallbackReason}>
              <p className="mt-0.5 text-meta leading-relaxed text-ink-3">
                {fallbackText(state.result.source, state.result.brainAgentId, state.result.fallbackReason)}
              </p>
            </Tip>
          )}
          {state.result.candidates.length === 0 ? (
            <p className="mt-1 text-label text-ink-3">{t("autonomyPanel.noEligibleAssignees")}</p>
          ) : (
            <ol className="mt-1.5 space-y-1" aria-label={t("autonomyPanel.suggestedCandidates")}>
              {state.result.candidates.slice(0, 3).map((c, i) => {
                const on = c.agentId === selected;
                return (
                  <li key={c.agentId}>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-pressed={on}
                      aria-label={t("autonomyPanel.selectRankScore", { value1: actorName(c.agentId), value2: i + 1, value3: formatScore(c.score), value4: c.reason })}
                      onClick={() => onPick(c.agentId, true)}
                      className={`flex w-full items-start gap-2 rounded-[6px] border px-2 py-1 text-left text-body transition-colors disabled:cursor-not-allowed ${
                        on ? "border-intent/50 bg-surface" : "border-transparent hover:border-line hover:bg-surface"
                      }`}
                    >
                      <span className={`mt-px w-4 shrink-0 text-center font-mono text-meta ${on ? "text-intent" : "text-ink-3"}`}>{i + 1}</span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <b className="font-semibold">{actorName(c.agentId)}</b>
                          <ScoreBar score={c.score} />
                        </span>
                        <span className="block text-meta leading-snug text-ink-2">{c.reason}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </>
      )}
    </div>
  );
}

function ScoreBar({ score }: { score: number }) {
  const pct = Math.round(Math.max(0, Math.min(1, score)) * 100);
  return (
    <span className="flex items-center gap-1 text-meta text-ink-3 tabular-nums">
      <span className="h-1 w-10 overflow-hidden rounded-full bg-ink/[0.08]" aria-hidden="true">
        <span className="block h-full rounded-full bg-intent" style={{ width: `${pct}%` }} />
      </span>
      {formatScore(score)}
    </span>
  );
}

/* ───────── per-card autonomy settings ───────── */

/**
 * `payload.autonomy`: who may take the card, who reviews it, and whether it gets its own worktree.
 * "跟随项目默认" leaves the key out, so the kernel's project default applies.
 */
export function AutonomyFields({ value, onChange, critical, onCriticalChange, disabled, members, config, idPrefix }: {
  value: ItemAutonomy; onChange: (next: ItemAutonomy) => void;
  critical: boolean; onCriticalChange: (next: boolean) => void;
  disabled: boolean; members: AgentDescriptor[]; config: AutonomyConfig | null; idPrefix: string;
}) {
  const resolved = resolveAutonomy({ payload: { autonomy: value } }, config);
  const set = (patch: Partial<ItemAutonomy>) => {
    const next: ItemAutonomy = { ...value, ...patch };
    for (const key of Object.keys(next) as Array<keyof ItemAutonomy>) if (next[key] === undefined) delete next[key];
    if (next.review !== "peer" && !(next.review === undefined && config?.defaultReview === "peer")) delete next.reviewer;
    onChange(next);
  };
  const defaultReview = REVIEW_LABEL[config?.defaultReview ?? "human"];
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-1.5 text-body text-ink-2">
        <input type="checkbox" checked={resolved.selfClaim} disabled={disabled} onChange={(e) => set({ selfClaim: e.target.checked })} />
        {t("autonomyPanel.allowMembersToClaimTasks")}{value.selfClaim === undefined && <span className="text-meta text-ink-3">{t("autonomyPanel.projectDefault")}</span>}
      </label>
      <label className="flex items-center gap-1.5 text-body text-ink-2">
        <input type="checkbox" checked={critical} disabled={disabled} onChange={(event) => onCriticalChange(event.target.checked)} />
        {t("autonomyPanel.critical")}
      </label>
      <div className="grid gap-2">
        <div>
          <label htmlFor={`${idPrefix}-review`} className="text-label text-ink-2">
            {t("autonomyPanel.reviewPolicy")}
          </label>
          <Select
            id={`${idPrefix}-review`}
            className="mt-1"
            value={value.review ?? ""}
            disabled={disabled}
            onChange={(next) => set({ review: (next || undefined) as ReviewPolicy | undefined })}
            options={[
              { value: "", label: t("autonomyPanel.useProjectDefault", { policy: defaultReview }) },
              { value: "human", label: REVIEW_LABEL.human },
              { value: "peer", label: REVIEW_LABEL.peer },
              { value: "none", label: REVIEW_LABEL.none },
            ]}
          />
        </div>
        {/* The wrapper carries the hint: a disabled drop-down gets no hover. */}
        <Tip content={resolved.review !== "peer" ? t("autonomyPanel.choosePeerReviewToSelectAReviewer") : null}>
        <div>
          <label htmlFor={`${idPrefix}-reviewer`} className="text-label text-ink-2">
            {t("autonomyPanel.reviewerOptional")}
          </label>
          <Select
            id={`${idPrefix}-reviewer`}
            className="mt-1"
            value={value.reviewer ?? ""}
            disabled={disabled || resolved.review !== "peer"}
            onChange={(next) => set({ reviewer: next || undefined })}
            options={[
              { value: "", label: t("autonomyPanel.selectAutomaticallyPreferADifferentModel") },
              ...members.map((m) => ({ value: m.id, label: memberLabel(m) })),
            ]}
          />
        </div>
        </Tip>
      </div>
      <Tip content={t("autonomyPanel.runInAnIsolatedWorkingCopyAndMerge")}>
        <label className="flex items-center gap-1.5 text-body text-ink-2">
          <input type="checkbox" checked={resolved.useWorktree} disabled={disabled} onChange={(e) => set({ useWorktree: e.target.checked })} />
          {t("autonomyPanel.useAnIsolatedWorkingCopy")}
        </label>
      </Tip>
    </div>
  );
}

export function AllowedPathsField({ initial = "", disabled, onChange, onSave }: {
  initial?: string;
  disabled: boolean;
  onChange?: (paths: string[]) => void;
  onSave?: (paths: string[]) => void;
}) {
  const fieldId = useId();
  const [draft, setDraft] = useState(initial);
  const parse = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
  return (
    <div className="mt-2 space-y-1">
      <label htmlFor={fieldId} className="text-label text-ink-2">{t("autonomyPanel.allowedPaths")}</label>
      <textarea id={fieldId} className="field font-mono" rows={2} disabled={disabled}
        spellCheck={false} aria-describedby={`${fieldId}-hint`} value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          onChange?.(parse(event.target.value));
        }} />
      <p id={`${fieldId}-hint`} className="text-meta text-ink-3">{t("autonomyPanel.pathsHint")}</p>
      {onSave && draft !== initial && (
        <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => onSave(parse(draft))}>
          {t("autonomyPanel.savePaths")}
        </button>
      )}
    </div>
  );
}

export function ItemAutonomyEditor({ item }: { item: BoardItem }) {
  const agents = useSociety((s) => s.agents);
  const config = useSociety((s) => s.autonomy);
  const support = useSociety((s) => s.autonomySupport);
  const members = useMemo(() => agents.filter((a) => a.role === "member" && !a.retired), [agents]);
  const [saving, setSaving] = useState(false);
  const bodyId = useId();
  const own = readItemAutonomy(item);
  const resolved = resolveAutonomy(item, config);
  const unsupported = support === "no";
  const locked = item.status !== "active";

  const paths = Array.isArray(item.payload.allowedPaths) ? item.payload.allowedPaths.join("\n") : "";
  const save = async (payload: { autonomy: ItemAutonomy } | { critical: boolean } | { allowedPaths: string[] }) => {
    setSaving(true);
    try {
      await api.patchItem(item.id, { payload });
      society.refreshNow();
    } catch (err) {
      toast.error(errorText(err, t("autonomyPanel.couldNotSaveAutomationSettings")));
    } finally {
      setSaving(false);
    }
  };

  const summary = [resolved.selfClaim ? PRODUCT_LABEL.claimable : t("autonomyPanel.notAvailableToClaim"), REVIEW_LABEL[resolved.review] + (resolved.review === "peer" && resolved.reviewer ? t("common.parenthetical", { text: actorName(resolved.reviewer) }) : ""), resolved.useWorktree ? t("autonomyPanel.isolatedCopy") : t("autonomyPanel.sharedDirectory")].join(" · ");

  return (
    <div className="space-y-2 pb-2" role="group" aria-label={t("createItemSheet.automationSettings")}>
      <p className="text-label text-ink-3" role="status">{saving ? t("autonomySheet.saving") : summary}</p>
      {unsupported && <p className="text-label text-ink-3">{t("autonomyPanel.settingsUnavailable")}</p>}
      {locked && !unsupported && <StatusNote state={t("autonomyPanel.taskEnded")} hint={t("autonomyPanel.thisTaskHasEndedAutomationSettingsAreRead")} />}
      {config && !config.enabled && !unsupported && !locked && <StatusNote state={t("autonomyPanel.projectAutomationOff")} hint={t("autonomyPanel.projectAutomationIsDisabledEnableSelfAssignmentIn")} />}
      <AutonomyFields value={own} onChange={(autonomy) => void save({ autonomy })}
        critical={item.payload.critical === true} onCriticalChange={(critical) => void save({ critical })}
        disabled={unsupported || locked || saving} members={members} config={config} idPrefix={bodyId} />
      <AllowedPathsField key={`${item.id}:${paths}`} initial={paths} disabled={unsupported || locked || saving}
        onSave={(allowedPaths) => void save({ allowedPaths })} />
    </div>
  );
}

/** A state worth noticing (a chip), then what it means in plain grey text; set apart from field hints. */
function StatusNote({ state, hint }: { state: string; hint: string }) {
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-label text-ink-2">
      <Chip tone="neutral">{state}</Chip>
      {hint}
    </p>
  );
}

/* ───────── worktree ───────── */

/** The card's own branch: where it is, what was merged, or which files conflicted (and the divergence about it). */
export function WorktreeBox({ item }: { item: BoardItem }) {
  const ui = useUi();
  const wt = useSociety((s) => s.autonomyLedger.worktrees[item.id]);
  const items = useSociety((s) => s.items);
  if (!wt) return null;
  const divergence = wt.phase === "conflict" ? linkedDivergences(item.id, items.values()).find((d) => d.reason === "worktree_merge_conflict") : undefined;
  const base = wt.baseBranch ?? t("autonomyPanel.mainBranch");
  const tone = wt.phase === "conflict" ? "border-danger/40 bg-danger-soft" : "border-line";
  return (
    <div className={`rounded-[10px] border px-3 py-2 text-body ${tone}`} role="group" aria-label={t("itemLoopPanel.workingCopy")}>
      <div className="flex items-center gap-1.5">
        {wt.phase === "merged" ? <GitMerge size={14} className="text-write" aria-hidden="true" /> : <GitBranch size={14} className={wt.phase === "conflict" ? "text-danger" : "text-ink-3"} aria-hidden="true" />}
        <span className="font-semibold">{t("itemLoopPanel.workingCopy")}</span>
        <code className="min-w-0 truncate font-mono text-meta" aria-label={t("autonomyPanel.branch")}>
          {wt.branch}
        </code>
        <span className="ml-auto shrink-0">
          {wt.phase === "created" && <Chip tone="write">{t("autonomyPanel.inProgress")}</Chip>}
          {wt.phase === "merged" && <Chip tone="write">{t("autonomyPanel.mergedInto")}{base}</Chip>}
          {wt.phase === "conflict" && <Chip tone="danger">{t("autonomyPanel.mergeConflict")}</Chip>}
          {wt.phase === "removed" && <Chip tone="neutral">{t("autonomyPanel.removed")}</Chip>}
        </span>
      </div>
      {wt.phase === "created" && (
        <p className="mt-1 text-meta text-ink-3">
          {t("autonomyPanel.branchedFrom", { branch: base })}{wt.path ? <> · <span className="font-mono">{wt.path}</span></> : null}{t("autonomyPanel.afterApprovalMergeInto")}{base}{t("common.period")}
        </p>
      )}
      {wt.phase === "merged" && (
        <div className="mt-1">
          <p className="text-meta text-ink-2">
            {t("autonomyPanel.commit")}{" "}
            <Tip content={wt.commitSha}>
              <code className="font-mono" aria-label={t("autonomyPanel.commit")}>
                {wt.commitSha ? wt.commitSha.slice(0, 7) : "—"}
              </code>
            </Tip>
            {" · "}{t("autonomyPanel.changed")}{formatNumber(wt.filesChanged?.length ?? 0)} {t("autonomyPanel.files")}</p>
          {wt.filesChanged && wt.filesChanged.length > 0 && (
            <ul className="mt-1 max-h-28 overflow-auto font-mono text-meta text-ink-2" aria-label={t("autonomyPanel.changedFiles")}>
              {wt.filesChanged.map((f) => (
                <li key={f} className="truncate">
                  {f}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {wt.phase === "conflict" && (
        <div className="mt-1">
          <p className="text-label text-danger">{t("autonomyPanel.conflictsOccurredWhileMergingInto")}{base} {t("autonomyPanel.theWorkingCopyHasBeenKeptResolveConflicts")}</p>
          <ul className="mt-1 font-mono text-meta text-ink" aria-label={t("autonomyPanel.conflictingFiles")}>
            {(wt.conflictFiles ?? []).map((f) => (
              <li key={f} className="truncate">
                {f}
              </li>
            ))}
            {(wt.conflictFiles ?? []).length === 0 && <li className="font-sans text-ink-3">{t("autonomyPanel.noFileDetailsProvided")}</li>}
          </ul>
          {divergence && (
            <button type="button" className="btn btn-sm mt-2" onClick={(e) => (divergence.item.status === "active" ? ui.openTheater(divergence.item.id, { returnFocus: e.currentTarget }) : ui.openItem(divergence.item.id))}>
              <GitFork size={13} aria-hidden="true" />
              {divergence.item.status === "active" ? t("autonomyPanel.viewDiscussion") : t("autonomyPanel.viewDiscussionResolved")}
            </button>
          )}
        </div>
      )}
      {wt.phase === "removed" && <p className="mt-1 text-meta text-ink-3">{wt.removedReason === "abandoned" ? t("autonomyPanel.copyAbandoned") : t("autonomyPanel.copyRemoved")}</p>}
    </div>
  );
}

/* ───────── escalation ───────── */

/** Peer review went back and forth (or the reviewer was unsure): the human decides, from here. */
/** Where a task stands after failing its acceptance check: deeper retries, a hand-over, then a person. */
export function AcceptanceLadderNote({ item }: { item: BoardItem }) {
  const ladder = item.payload.acceptanceLadder as AcceptanceLadder | null | undefined;
  if (!ladder || !Array.isArray(ladder.attempts) || ladder.attempts.length === 0) return null;
  const who = actorName(ladder.current);
  const text = {
    retry_high: t("acceptanceLadder.retryHigh", { value1: who }),
    retry_max: t("acceptanceLadder.retryMax", { value1: who }),
    handover: t("acceptanceLadder.handover", { value1: who }),
    human: t("acceptanceLadder.human"),
  }[ladder.next];
  const waiting = ladder.next === "human";
  return (
    <div className={`rounded-[8px] border px-3 py-2 text-body ${waiting ? "border-attention-line bg-attention-soft text-attention" : "border-line text-ink-2"}`} role="group" aria-label={t("acceptanceLadder.title")}>
      <p>
        {t("acceptanceLadder.failed", { value1: ladder.failures })}
        {text}
      </p>
      <details className="mt-1">
        <summary className="cursor-pointer text-label text-ink-3">{t("acceptanceLadder.attempts")}</summary>
        <ol className="mt-1 space-y-0.5 text-label text-ink-2">
          {ladder.attempts.map((attempt, index) => (
            <li key={`${attempt.at}:${index}`}>
              {t("acceptanceLadder.attempt", {
                value1: index + 1,
                value2: actorName(attempt.by),
                value3: attempt.effort === "max" ? t("runHistory.effortMax") : attempt.effort === "high" ? t("runHistory.effortHigh") : t("acceptanceLadder.usualDepth"),
                value4: attempt.reason,
              })}
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

export function EscalationNotice({ item }: { item: BoardItem }) {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const d = linkedDivergences(item.id, items.values()).find((x) => x.reason === "peer_review_escalated");
  if (!d) return null;
  const n = typeof d.item.payload.rejectionCount === "number" ? d.item.payload.rejectionCount : null;
  const open = d.item.status === "active";
  return (
    <div className={`flex items-center gap-2 rounded-[8px] border px-3 py-2 text-body ${open ? "waiting-box text-ink" : "border-line text-ink-2"}`} role="group" aria-label={t("autonomyPanel.reviewEscalation")}>
      <GitFork size={14} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        {open ? t("autonomyPanel.peerReviewRequiresADecision") : t("autonomyPanel.reviewDiscussionResolved")}
        {n ? t("autonomyPanel.changesRequestedTimes", { value1: n }) : ""}
        {typeof d.item.payload.reviewerId === "string" ? t("autonomyPanel.reviewer", { value1: actorName(d.item.payload.reviewerId) }) : ""}
      </span>
      <button type="button" className={`btn btn-sm ${open ? "btn-primary" : ""}`} onClick={(e) => (open ? ui.openTheater(d.item.id, { returnFocus: e.currentTarget }) : ui.openItem(d.item.id))}>
        {open ? t("itemDrawer.viewDecision") : t("autonomyPanel.viewDiscussion")}
      </button>
    </div>
  );
}
