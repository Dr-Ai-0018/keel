import { useEffect, useId, useRef, useState } from "react";
import { REVIEW_LABEL } from "../lib/labels";
import type { AutonomyConfig, BudgetLimits, ReviewPolicy } from "@keel/shared";
import { toast } from "sonner";
import { UNSUPPORTED_HINT, api, errorText } from "../lib/api";
import { budgetLines, exhaustedText } from "../lib/autonomy";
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
      setError("请输入不小于 0 的上限，token 和次数需为整数；留空表示不限");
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
      toast.success(snap.exhausted ? "已保存，预算仍已耗尽" : "自治与预算已保存", { description: snap.exhausted ? exhaustedText(snap) : undefined });
    } catch (err) {
      setError(errorText(err, "保存失败，请重试"));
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
      eyebrow="项目设置"
      title="自治与预算"
      footer={
        <div className="flex items-center gap-2">
          {error && (
            <p role="alert" className="min-w-0 flex-1 text-[12.5px] text-danger">
              {error}
            </p>
          )}
          <button type="button" className="btn btn-ghost ml-auto" onClick={onClose}>
            关闭
          </button>
          <button type="submit" form="autonomy-settings" className="btn btn-primary" disabled={saving || !ready} title={unsupported ? UNSUPPORTED_HINT : undefined}>
            {saving ? "保存中…" : "保存"}
          </button>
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
          <p className="rounded-[8px] border border-dashed border-line-strong px-3 py-2 text-[12.5px] text-ink-3">
            自治与预算设置{UNSUPPORTED_HINT}。
          </p>
        )}
        {!unsupported && !config && <p className="text-[12.5px] text-ink-3">读取中…</p>}

        {budget?.exhausted && (
          <p className="rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 text-[12.5px] text-danger" role="alert">
            预算已用完：{exhaustedText(budget)}。将暂停启动新任务，正在运行的任务不受影响。调高上限或勾选「从现在重新计数」后保存。
          </p>
        )}

        <fieldset className="space-y-2" disabled={!ready || saving}>
          <legend className="mb-1 text-[12.5px] font-semibold">自治</legend>
          <label className="flex items-start gap-1.5 text-[12.5px] text-ink-2">
            <input type="checkbox" className="mt-0.5" checked={Boolean(view.enabled)} onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))} />
            <span>
              开启自治
              <span className="block text-[11.5px] text-ink-3">空闲成员可收到邀请并主动认领任务；提交后由其他成员交叉审核。</span>
            </span>
          </label>
          <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
            <input type="checkbox" checked={Boolean(view.defaultSelfClaim)} onChange={(e) => setDraft((d) => ({ ...d, defaultSelfClaim: e.target.checked }))} />
            默认允许成员主动认领新任务
          </label>
          <div className="grid grid-cols-[1fr_110px] gap-2">
            <div>
              <label htmlFor={`${ids}-review`} className="text-[11.5px] text-ink-3">
                默认审核方式
              </label>
              <select id={`${ids}-review`} className="field mt-0.5 py-1.5" value={view.defaultReview ?? "human"} onChange={(e) => setDraft((d) => ({ ...d, defaultReview: e.target.value as ReviewPolicy }))}>
                <option value="human">{REVIEW_LABEL.human}</option>
                <option value="peer">{REVIEW_LABEL.peer}</option>
                <option value="none">{REVIEW_LABEL.none}</option>
              </select>
            </div>
            <div>
              <label htmlFor={`${ids}-esc`} className="text-[11.5px] text-ink-3">
                转为待决策的退回次数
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
          <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
            <input type="checkbox" checked={Boolean(view.autoApproveSubtasks)} onChange={(e) => setDraft((d) => ({ ...d, autoApproveSubtasks: e.target.checked }))} />
            自动确认成员创建的子任务
          </label>
          {worktree && (
            <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2" title="每项任务使用独立工作副本，审核通过后合并到目标分支">
              <input type="checkbox" checked={worktreeOn ?? worktree.enabled} onChange={(e) => setWorktreeOn(e.target.checked)} />
              启用工作副本{worktree.targetBranch ? `（合并到 ${worktree.targetBranch}）` : ""}
            </label>
          )}
          {view.secretaryBrainAgentId !== undefined && (
            <p className="text-[11.5px] text-ink-3">调度助手：{view.secretaryBrainAgentId ?? "未配置（只用规则评分）"}{view.secretaryBrainTimeoutMs ? ` · 最多等 ${Math.round(view.secretaryBrainTimeoutMs / 1000)} 秒` : ""}</p>
          )}
        </fieldset>

        <fieldset className="space-y-2" disabled={!ready || saving}>
          <legend className="mb-1 text-[12.5px] font-semibold">预算上限（留空为不限）</legend>
          {(
            [
              ["cost", "费用（美元）", "cost", "any"],
              ["tokens", "token", "tokens", "1"],
              ["runs", "运行次数", "runs", "1"],
              ["minutes", "时长（分钟）", "wall", "any"],
            ] as const
          ).map(([key, label, dim, step]) => (
            <div key={key} className="grid grid-cols-[1fr_120px] items-center gap-2">
              <label htmlFor={`${ids}-${key}`} className="text-[12.5px] text-ink-2">
                {label}
                <span className="block text-[11px] text-ink-3">已用 {usedOf(dim)}</span>
              </label>
              <input id={`${ids}-${key}`} type="number" min={0} step={step} className="field py-1.5 tabular-nums" placeholder="不限" value={limits[key]} onChange={(e) => setLimits((l) => ({ ...l, [key]: e.target.value }))} />
            </div>
          ))}
          <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
            <input type="checkbox" checked={reset} onChange={(e) => setReset(e.target.checked)} />
            从现在重新计数
          </label>
          {budget && <p className="text-[11.5px] text-ink-3">从 {new Date(budget.startedAt).toLocaleString("zh-CN", { hour12: false })} 开始计数；成员推荐不计入。</p>}
        </fieldset>
      </form>
    </Sheet>
  );
}
