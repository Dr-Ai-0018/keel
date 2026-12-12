import { REVIEW_LABEL, PRODUCT_LABEL, actorName, relativeTime } from "../lib/labels";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AgentDescriptor, AutonomyConfig, BoardItem, ItemAutonomy, RecommendResult, ReviewPolicy } from "@keel/shared";
import { GitBranch, GitFork, GitMerge, Hand, RefreshCw, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { ApiError, UNSUPPORTED_HINT, api, errorText } from "../lib/api";
import { fallbackText, linkedDivergences, readItemAutonomy, resolveAutonomy, selfClaimable } from "../lib/autonomy";
import { society, useSociety } from "../store/society";
import { useUi } from "../app/ui";
import { Chip } from "../canvas/nodes/parts";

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
      <span title={claim.reason ? `${actorName(claim.agentId)}主动认领：${claim.reason}` : `${actorName(claim.agentId)}主动认领`}>
        <Chip tone="intent">
          <Hand size={11} strokeWidth={2} aria-hidden="true" />
          {compact ? PRODUCT_LABEL.selfClaim : `${actorName(claim.agentId)} 主动认领`}
        </Chip>
      </span>
    );
  }
  if (item.kind !== "milestone" && selfClaimable(item, config)) {
    const off = config ? !config.enabled : false;
    return (
      <span title={off ? "此任务允许主动认领；项目自治已关闭，暂不发送认领邀请" : "允许空闲成员收到邀请后主动认领任务"}>
        <Chip tone={off ? "muted" : "intent"}>
          <Hand size={11} strokeWidth={2} aria-hidden="true" />
          {PRODUCT_LABEL.claimable}
        </Chip>
      </span>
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
    <div className={`rounded-[8px] border px-3 py-2 text-[12.5px] leading-relaxed ${holding ? "border-intent/25 bg-intent-soft" : "border-line"}`} aria-label={PRODUCT_LABEL.selfClaim}>
      {claim && (
        <p className="flex gap-1.5 text-ink">
          <Hand size={14} className="mt-0.5 shrink-0 text-intent" aria-hidden="true" />
          <span>
            <b className="font-semibold">{actorName(claim.agentId)}</b> {holding ? "主动认领了此任务" : "曾主动认领此任务"}
            {claim.reason ? `：${claim.reason}` : ""}
            <span className="ml-1 text-[11.5px] text-ink-3">{relativeTime(claim.at)}</span>
          </span>
        </p>
      )}
      {recent.map((c) => (
        <p key={c.seq} className="mt-0.5 text-ink-2">
          {actorName(c.agentId)} 认领未成功， {c.currentOwner ? actorName(c.currentOwner) : "别人"} 已认领{c.reason ? `（申请理由：${c.reason}）` : ""}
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
        else setState({ phase: "error", text: errorText(err, "获取推荐失败") });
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
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink-2">
        <Sparkles size={13} className="text-intent" aria-hidden="true" />
        {PRODUCT_LABEL.recommendation}
        {state.phase === "done" && (
          <span className="font-normal text-ink-3" title={state.result.fallbackReason ?? undefined}>
            · {state.result.source === "llm" ? `调度助手${state.result.brainAgentId ? `（${actorName(state.result.brainAgentId)}）` : ""}` : "规则评分"}
          </span>
        )}
        {(state.phase === "done" || state.phase === "error") && (
          <button type="button" className="ml-auto inline-flex items-center gap-1 text-[11.5px] font-normal text-ink-3 hover:text-ink" onClick={() => again("llm")}>
            <RefreshCw size={11} aria-hidden="true" />
            重新推荐
          </button>
        )}
      </div>

      {state.phase === "loading" && (
        <div className="mt-1 flex items-center gap-2 text-[12px] text-ink-2" aria-live="polite" aria-busy="true">
          <span className="keel-breathe size-1.5 shrink-0 rounded-full bg-intent" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {state.mode === "llm" ? "正在推荐成员" : "按规则评分中"}… {Math.round((Date.now() - state.since) / 1000)} 秒
            {state.mode === "llm" && <span className="text-ink-3">（推荐期间可直接选择负责人并分配任务）</span>}
          </span>
          {state.mode === "llm" && (
            <button type="button" className="shrink-0 text-[11.5px] text-ink-3 underline underline-offset-2 hover:text-ink" onClick={() => again("rule")}>
              先看规则评分
            </button>
          )}
        </div>
      )}
      {state.phase === "unsupported" && <p className="mt-1 text-[12px] text-ink-3">{PRODUCT_LABEL.recommendation}{UNSUPPORTED_HINT}，请手动选择负责人。</p>}
      {state.phase === "error" && <p className="mt-1 text-[12px] text-ink-3">获取推荐失败（{state.text}），请手动选择负责人并分配任务。</p>}
      {state.phase === "done" && (
        <>
          {fallbackText(state.result.source, state.result.brainAgentId, state.result.fallbackReason) && (
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-3" title={state.result.fallbackReason ?? undefined}>
              {fallbackText(state.result.source, state.result.brainAgentId, state.result.fallbackReason)}
            </p>
          )}
          {state.result.candidates.length === 0 ? (
            <p className="mt-1 text-[12px] text-ink-3">没有可推荐的成员。</p>
          ) : (
            <ol className="mt-1.5 space-y-1" aria-label="推荐候选">
              {state.result.candidates.slice(0, 3).map((c, i) => {
                const on = c.agentId === selected;
                return (
                  <li key={c.agentId}>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-pressed={on}
                      aria-label={`选 ${actorName(c.agentId)}，第 ${i + 1} 名，分数 ${c.score.toFixed(2)}：${c.reason}`}
                      onClick={() => onPick(c.agentId, true)}
                      className={`flex w-full items-start gap-2 rounded-[6px] border px-2 py-1 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed ${
                        on ? "border-intent/50 bg-surface" : "border-transparent hover:border-line hover:bg-surface"
                      }`}
                    >
                      <span className={`mt-px w-4 shrink-0 text-center font-mono text-[11px] ${on ? "text-intent" : "text-ink-3"}`}>{i + 1}</span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <b className="font-semibold">{actorName(c.agentId)}</b>
                          <ScoreBar score={c.score} />
                        </span>
                        <span className="block text-[11.5px] leading-snug text-ink-2">{c.reason}</span>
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
    <span className="flex items-center gap-1 text-[11px] text-ink-3 tabular-nums">
      <span className="h-1 w-10 overflow-hidden rounded-full bg-ink/[0.08]" aria-hidden="true">
        <span className="block h-full rounded-full bg-intent" style={{ width: `${pct}%` }} />
      </span>
      {score.toFixed(2)}
    </span>
  );
}

/* ───────── per-card autonomy settings ───────── */

/**
 * `payload.autonomy`: who may take the card, who reviews it, and whether it gets its own worktree.
 * "跟随项目默认" leaves the key out, so the kernel's project default applies.
 */
export function AutonomyFields({ value, onChange, disabled, members, config, idPrefix }: { value: ItemAutonomy; onChange: (next: ItemAutonomy) => void; disabled: boolean; members: AgentDescriptor[]; config: AutonomyConfig | null; idPrefix: string }) {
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
      <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
        <input type="checkbox" checked={resolved.selfClaim} disabled={disabled} onChange={(e) => set({ selfClaim: e.target.checked })} />
        允许成员主动认领
        {value.selfClaim === undefined && <span className="text-[11.5px] text-ink-3">（项目默认）</span>}
      </label>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label htmlFor={`${idPrefix}-review`} className="text-[11.5px] text-ink-3">
            审核方式
          </label>
          <select
            id={`${idPrefix}-review`}
            className="field mt-0.5 py-1.5"
            value={value.review ?? ""}
            disabled={disabled}
            onChange={(e) => set({ review: (e.target.value || undefined) as ReviewPolicy | undefined })}
          >
            <option value="">跟随项目默认（{defaultReview}）</option>
            <option value="human">{REVIEW_LABEL.human}</option>
            <option value="peer">{REVIEW_LABEL.peer}</option>
            <option value="none">{REVIEW_LABEL.none}</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${idPrefix}-reviewer`} className="text-[11.5px] text-ink-3">
            审核人（可选）
          </label>
          <select
            id={`${idPrefix}-reviewer`}
            className="field mt-0.5 py-1.5"
            value={value.reviewer ?? ""}
            disabled={disabled || resolved.review !== "peer"}
            title={resolved.review !== "peer" ? "选「成员交叉审核」后才能指定审核人" : undefined}
            onChange={(e) => set({ reviewer: e.target.value || undefined })}
          >
            <option value="">自动选择（优先使用不同模型）</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {memberLabel(m)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2" title="在独立工作副本中执行任务，审核通过后合并到目标分支">
        <input type="checkbox" checked={resolved.useWorktree} disabled={disabled} onChange={(e) => set({ useWorktree: e.target.checked })} />
        用独立工作副本
      </label>
    </div>
  );
}

/** The drawer's editor: every change is saved to the card right away. */
export function ItemAutonomyEditor({ item }: { item: BoardItem }) {
  const agents = useSociety((s) => s.agents);
  const config = useSociety((s) => s.autonomy);
  const support = useSociety((s) => s.autonomySupport);
  const members = useMemo(() => agents.filter((a) => a.role === "member"), [agents]);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const bodyId = useId();
  const own = readItemAutonomy(item);
  const resolved = resolveAutonomy(item, config);
  const unsupported = support === "no";
  const locked = item.status !== "active";

  const save = async (next: ItemAutonomy) => {
    setSaving(true);
    try {
      await api.patchItem(item.id, { payload: { autonomy: next } });
      society.refreshNow();
    } catch (err) {
      toast.error(errorText(err, "保存自治设置失败"));
    } finally {
      setSaving(false);
    }
  };

  const summary = [resolved.selfClaim ? PRODUCT_LABEL.claimable : "不可主动认领", REVIEW_LABEL[resolved.review] + (resolved.review === "peer" && resolved.reviewer ? `（${actorName(resolved.reviewer)}）` : ""), resolved.useWorktree ? "独立副本" : "共享目录"].join(" · ");

  return (
    <div className="rounded-[10px] border border-line" role="group" aria-label="自治设置">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px] hover:bg-ink/[0.02]">
        <span className="font-semibold">自治</span>
        <span className="min-w-0 flex-1 truncate text-ink-3">{summary}</span>
        {saving && <span className="text-[11.5px] text-ink-3">保存中…</span>}
        <span className="text-[11.5px] text-ink-3">{open ? "收起" : "改"}</span>
      </button>
      {open && (
        <div id={bodyId} className="border-t border-line px-3 py-2.5">
          {unsupported && <p className="mb-2 text-[12px] text-ink-3">自治设置{UNSUPPORTED_HINT}。</p>}
          {locked && !unsupported && <p className="mb-2 text-[12px] text-ink-3">此任务已结束，无法修改自治设置。</p>}
          <AutonomyFields value={own} onChange={(next) => void save(next)} disabled={unsupported || locked || saving} members={members} config={config} idPrefix={bodyId} />
          {config && !config.enabled && !unsupported && <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">项目自治已关闭。可在「自治与预算」中启用主动认领。</p>}
        </div>
      )}
    </div>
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
  const base = wt.baseBranch ?? "主分支";
  const tone = wt.phase === "conflict" ? "border-danger/40 bg-danger-soft" : "border-line";
  return (
    <div className={`rounded-[10px] border px-3 py-2 text-[12.5px] ${tone}`} role="group" aria-label="工作副本">
      <div className="flex items-center gap-1.5">
        {wt.phase === "merged" ? <GitMerge size={14} className="text-decision" aria-hidden="true" /> : <GitBranch size={14} className={wt.phase === "conflict" ? "text-danger" : "text-read"} aria-hidden="true" />}
        <span className="font-semibold">工作副本</span>
        <code className="min-w-0 truncate font-mono text-[11.5px]" aria-label="分支">
          {wt.branch}
        </code>
        <span className="ml-auto shrink-0">
          {wt.phase === "created" && <Chip tone="write">工作中</Chip>}
          {wt.phase === "merged" && <Chip tone="decision">已合并到 {base}</Chip>}
          {wt.phase === "conflict" && <Chip tone="danger">合并冲突</Chip>}
          {wt.phase === "removed" && <Chip tone="muted">已清理</Chip>}
        </span>
      </div>
      {wt.phase === "created" && (
        <p className="mt-1 text-[11.5px] text-ink-3">
          从 {base} 分出{wt.path ? <> · <span className="font-mono">{wt.path}</span></> : null}。审核通过后合并到 {base}。
        </p>
      )}
      {wt.phase === "merged" && (
        <div className="mt-1">
          <p className="text-[11.5px] text-ink-2">
            提交{" "}
            <code className="font-mono" title={wt.commitSha} aria-label="提交">
              {wt.commitSha ? wt.commitSha.slice(0, 7) : "—"}
            </code>
            {" · "}变更 {wt.filesChanged?.length ?? 0} 个文件
          </p>
          {wt.filesChanged && wt.filesChanged.length > 0 && (
            <ul className="mt-1 max-h-28 overflow-auto font-mono text-[11.5px] text-ink-2" aria-label="改动文件">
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
          <p className="text-[12px] text-danger">合并到 {base} 时发生冲突。工作副本已保留，请解决冲突后继续。</p>
          <ul className="mt-1 font-mono text-[11.5px] text-ink" aria-label="冲突文件">
            {(wt.conflictFiles ?? []).map((f) => (
              <li key={f} className="truncate">
                {f}
              </li>
            ))}
            {(wt.conflictFiles ?? []).length === 0 && <li className="font-sans text-ink-3">未提供具体文件</li>}
          </ul>
          {divergence && (
            <button type="button" className="btn mt-2 h-7 min-h-0" onClick={(e) => (divergence.item.status === "active" ? ui.openTheater(divergence.item.id, { returnFocus: e.currentTarget }) : ui.openItem(divergence.item.id))}>
              <GitFork size={13} aria-hidden="true" />
              {divergence.item.status === "active" ? "查看分歧" : "查看分歧（已解决）"}
            </button>
          )}
        </div>
      )}
      {wt.phase === "removed" && <p className="mt-1 text-[11.5px] text-ink-3">副本{wt.removedReason === "abandoned" ? "随任务放弃" : ""}已清理。</p>}
    </div>
  );
}

/* ───────── escalation ───────── */

/** Peer review went back and forth (or the reviewer was unsure): the human decides, from here. */
export function EscalationNotice({ item }: { item: BoardItem }) {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const d = linkedDivergences(item.id, items.values()).find((x) => x.reason === "peer_review_escalated");
  if (!d) return null;
  const n = typeof d.item.payload.rejectionCount === "number" ? d.item.payload.rejectionCount : null;
  const open = d.item.status === "active";
  return (
    <div className={`flex items-center gap-2 rounded-[8px] border px-3 py-2 text-[12.5px] ${open ? "border-attention-line bg-attention-soft text-attention" : "border-line text-ink-2"}`} role="group" aria-label="交叉审核升级">
      <GitFork size={14} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        {open ? "交叉审核未通过，已转为待决策" : "审核分歧已解决"}
        {n ? `（退回 ${n} 次）` : ""}
        {typeof d.item.payload.reviewerId === "string" ? ` · 审核人 ${actorName(d.item.payload.reviewerId)}` : ""}
      </span>
      <button type="button" className={`btn h-7 min-h-0 ${open ? "btn-primary" : ""}`} onClick={(e) => (open ? ui.openTheater(d.item.id, { returnFocus: e.currentTarget }) : ui.openItem(d.item.id))}>
        {open ? "查看决策" : "查看分歧"}
      </button>
    </div>
  );
}
