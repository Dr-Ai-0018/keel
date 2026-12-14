import { t, formatDate } from "../lib/i18n";
import type { AutonomyConfig, BudgetLimits, ReviewPolicy } from "@keel/shared";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Tip } from "../app/Tip";
import { Select } from "../ui/Select";
import { api, errorText } from "../lib/api";
import { budgetLines, exhaustedText } from "../lib/autonomy";
import { REVIEW_LABEL, actorName } from "../lib/labels";
import { society, useSociety } from "../store/society";
import { Sheet } from "../ui/Sheet";

/** Text inputs for the four limits; blank means no limit. Time is edited in minutes. */
type LimitDraft = { cost: string; tokens: string; runs: string; minutes: string };

function toDraft(limits: BudgetLimits | undefined): LimitDraft {
  const s = (n: number | null | undefined, f = (x: number) => x) => (typeof n === "number" ? String(f(n)) : "");
  return { cost: s(limits?.maxCostUsd), tokens: s(limits?.maxTokens), runs: s(limits?.maxRuns), minutes: s(limits?.maxWallMs, (ms) => Math.round((ms / 60_000) * 100) / 100) };
}

function parse(text: string, integer: boolean): number | null | "bad" {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) return "bad";
  return n;
}

/**
 * The project's switches: autonomy on or off, the defaults a card falls back to, and the budget.
 * When the budget runs out the kernel stops starting runs (the ones going finish) until the limit
 * is raised or the count restarts.
 */
export function AutonomySheet({ onClose }: { onClose: () => void }) {
  const support = useSociety((s) => s.autonomySupport);
  const config = useSociety((s) => s.autonomy);
  const worktree = useSociety((s) => s.worktreeConfig);
  const budget = useSociety((s) => s.budget);
  const ids = useId();
  const unsupported = support === "no";
  const [draft, setDraft] = useState<Partial<AutonomyConfig>>({});
  const [worktreeOn, setWorktreeOn] = useState<boolean | null>(null);
  const [limits, setLimitsRaw] = useState<LimitDraft>(() => toDraft(budget?.limits));
  // Follow the kernel's limits (they may arrive after the sheet opens) until the human types.
  const touched = useRef(false);
  const setLimits = (fn: (l: LimitDraft) => LimitDraft) => {
    touched.current = true;
    setLimitsRaw(fn);
  };
  const limitsKey = JSON.stringify(budget?.limits ?? null);
  useEffect(() => {
    if (!touched.current) setLimitsRaw(toDraft(budget?.limits));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on content, not identity
  }, [limitsKey]);
  const [reset, setReset] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = { ...config, ...draft } as AutonomyConfig;
  const ready = Boolean(config) && !unsupported;

  const save = async () => {
    const parsed = { maxCostUsd: parse(limits.cost, false), maxTokens: parse(limits.tokens, true), maxRuns: parse(limits.runs, true), minutes: parse(limits.minutes, false) };
    if (Object.values(parsed).includes("bad")) {
      setError(t("autonomySheet.enterANonNegativeLimitTokensAndRuns"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const patch: Partial<BudgetLimits> & { reset?: boolean } = {
        maxCostUsd: parsed.maxCostUsd as number | null,
        maxTokens: parsed.maxTokens as number | null,
        maxRuns: parsed.maxRuns as number | null,
        maxWallMs: parsed.minutes === null ? null : Math.round((parsed.minutes as number) * 60_000),
        ...(reset ? { reset: true } : {}),
      };
      const [cfg, snap] = await Promise.all([
        Object.keys(draft).length || worktreeOn !== null
          ? api.patchAutonomyConfig({ ...(Object.keys(draft).length ? { autonomy: draft } : {}), ...(worktreeOn !== null ? { worktree: { enabled: worktreeOn } } : {}) })
          : Promise.resolve(null),
        api.patchBudget(patch),
      ]);
      if (cfg) society.setAutonomy(cfg);
      society.setBudget(snap);
      setDraft({});
      setWorktreeOn(null);
      setReset(false);
      touched.current = false;
      setLimitsRaw(toDraft(snap.limits));
      toast.success(snap.exhausted ? t("autonomySheet.savedBudgetIsStillExhausted") : t("autonomySheet.automationAndBudgetSaved"), { description: snap.exhausted ? exhaustedText(snap) : undefined });
    } catch (err) {
      setError(errorText(err, t("autonomySheet.couldNotSaveTryAgain")));
    } finally {
      setSaving(false);
    }
  };

  const lines = budget ? budgetLines(budget) : [];
  const usedOf = (key: string) => lines.find((l) => l.key === key)?.used ?? "—";

  return (
    <Sheet
      side="right"
      width={380}
      onClose={onClose}
      eyebrow={t("autonomySheet.projectSettings")}
      title={t("autonomySheet.automationAndBudget")}
      footer={
        <div className="flex items-center gap-2">
          {error && (
            <p role="alert" className="min-w-0 flex-1 text-body text-danger">
              {error}
            </p>
          )}
          <button type="button" className="btn btn-ghost ml-auto" onClick={onClose}>
            {t("autonomySheet.close")}
          </button>
          <Tip content={unsupported ? t("api.unavailable") : null}>
            <span className="inline-flex">
              <button type="submit" form="autonomy-settings" className="btn btn-primary" disabled={saving || !ready}>
                {saving ? t("autonomySheet.saving") : t("autonomySheet.save")}
              </button>
            </span>
          </Tip>
        </div>
      }
    >
      <form
        id="autonomy-settings"
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {unsupported && (
          <p className="rounded-[8px] border border-dashed border-line-strong px-3 py-2 text-body text-ink-3">
            {t("autonomySheet.settingsUnavailable")}
          </p>
        )}
        {!unsupported && !config && <p className="text-body text-ink-3">{t("runHistory.loading")}</p>}

        {budget?.exhausted && (
          <p className="rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 text-body text-danger" role="alert">
            {t("autonomySheet.budgetExhausted")}{exhaustedText(budget)}{t("autonomySheet.newRunsArePausedActiveRunsContinueRaise")}
          </p>
        )}

        <fieldset className="space-y-2" disabled={!ready || saving}>
          <legend className="mb-1 text-body font-semibold">{t("keelTimeline.automation")}</legend>
          <label className="flex items-start gap-1.5 text-body text-ink-2">
            <input type="checkbox" className="mt-0.5" checked={Boolean(view.enabled)} onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))} />
            <span>
              {t("autonomySheet.enableAutomation")}<span className="block text-meta text-ink-3">{t("autonomySheet.idleMembersCanClaimInvitedTasksSubmissionsAre")}
            </span>
            </span>
          </label>
          <label className="flex items-center gap-1.5 text-body text-ink-2">
            <input type="checkbox" checked={Boolean(view.defaultSelfClaim)} onChange={(e) => setDraft((d) => ({ ...d, defaultSelfClaim: e.target.checked }))} />
            {t("autonomySheet.allowSelfAssignmentForNewTasksByDefault")}
          </label>
          <div className="grid grid-cols-[1fr_110px] gap-2">
            <div>
              <label htmlFor={`${ids}-review`} className="text-meta text-ink-3">
                {t("autonomySheet.defaultReviewPolicy")}
              </label>
              <Select
                id={`${ids}-review`}
                className="mt-0.5 py-1.5"
                value={view.defaultReview ?? "human"}
                onChange={(next) => setDraft((d) => ({ ...d, defaultReview: next as ReviewPolicy }))}
                options={[
                  { value: "human", label: REVIEW_LABEL.human },
                  { value: "peer", label: REVIEW_LABEL.peer },
                  { value: "none", label: REVIEW_LABEL.none },
                ]}
              />
            </div>
            <div>
              <label htmlFor={`${ids}-esc`} className="text-meta text-ink-3">
                {t("autonomySheet.revisionLimitBeforeRequestingADecision")}
              </label>
              <input
                id={`${ids}-esc`}
                type="number"
                min={1}
                step={1}
                className="field mt-0.5 py-1.5 tabular-nums"
                value={view.maxRejectionsBeforeEscalate ?? 2}
                onChange={(e) => setDraft((d) => ({ ...d, maxRejectionsBeforeEscalate: Math.max(1, Math.round(Number(e.target.value) || 1)) }))}
              />
            </div>
          </div>
          <label className="flex items-center gap-1.5 text-body text-ink-2">
            <input type="checkbox" checked={Boolean(view.autoApproveSubtasks)} onChange={(e) => setDraft((d) => ({ ...d, autoApproveSubtasks: e.target.checked }))} />
            {t("autonomySheet.automaticallyApproveMemberCreatedSubtasks")}
          </label>
          {worktree && (
            <Tip content={t("autonomySheet.useAnIsolatedWorkingCopyForEachTask")}>
              <label className="flex items-center gap-1.5 text-body text-ink-2">
                <input type="checkbox" checked={worktreeOn ?? worktree.enabled} onChange={(e) => setWorktreeOn(e.target.checked)} />
                {t("autonomySheet.enableWorkingCopies")}{worktree.targetBranch ? t("autonomySheet.mergeInto", { value1: worktree.targetBranch }) : ""}
              </label>
            </Tip>
          )}
          {view.secretaryBrainAgentId !== undefined && (
            <p className="text-meta text-ink-3">{view.secretaryBrainAgentId ? t("autonomySheet.suggestionsFrom", { value1: actorName(view.secretaryBrainAgentId) }) : t("autonomySheet.notConfiguredRuleBasedRankingOnly")}{view.secretaryBrainTimeoutMs ? t("autonomySheet.waitUpToSeconds", { value1: Math.round(view.secretaryBrainTimeoutMs / 1000) }) : ""}</p>
          )}
        </fieldset>

        <fieldset className="space-y-2" disabled={!ready || saving}>
          <legend className="mb-1 text-body font-semibold">{t("autonomySheet.budgetLimitsBlankMeansUnlimited")}</legend>
          {(
            [
              ["cost", t("autonomySheet.costUsd"), "cost", "any"],
              ["tokens", t("autonomy.tokens"), "tokens", "1"],
              ["runs", t("autonomySheet.runs"), "runs", "1"],
              ["minutes", t("autonomySheet.durationMinutes"), "wall", "any"],
            ] as const
          ).map(([key, label, dim, step]) => (
            <div key={key} className="grid grid-cols-[1fr_120px] items-center gap-2">
              <label htmlFor={`${ids}-${key}`} className="text-body text-ink-2">
                {label}
                <span className="block text-meta text-ink-3">{t("autonomySheet.used")}{usedOf(dim)}</span>
              </label>
              <input id={`${ids}-${key}`} type="number" min={0} step={step} className="field py-1.5 tabular-nums" placeholder={t("autonomySheet.unlimited")} value={limits[key]} onChange={(e) => setLimits((l) => ({ ...l, [key]: e.target.value }))} />
            </div>
          ))}
          <label className="flex items-center gap-1.5 text-body text-ink-2">
            <input type="checkbox" checked={reset} onChange={(e) => setReset(e.target.checked)} />
            {t("autonomySheet.resetUsageFromNow")}
          </label>
          {budget && <p className="text-meta text-ink-3">{t("autonomySheet.countingFrom")}{formatDate(budget.startedAt, { dateStyle: "short", timeStyle: "medium" })} {t("autonomySheet.recommendationsAreExcluded")}</p>}
        </fieldset>
      </form>
    </Sheet>
  );
}
