import { useEffect, useId, useMemo, useRef, useState } from "react";
import { readKeelPayload, type BoardItem, type RunPurpose } from "@keel/shared";
import { AlertTriangle, ChevronDown, ChevronRight, Eye, Hourglass, Play, Square } from "lucide-react";
import { toast } from "sonner";
import { ApiError, UNSUPPORTED_HINT, api, errorText } from "../lib/api";
import { PURPOSE_LABEL, REVIEW_LABEL, exhaustedText, readItemAutonomy, resolveAutonomy, type PeerReview } from "../lib/autonomy";
import { HUMAN_ID, actorName, relativeTime } from "../lib/labels";
import { DEFAULT_TIMEOUT_MS, artifactRunId, lastReview, needsApproval, usageParts, usageTag, type RunDetail, type RunState, type RunSummary } from "../lib/loop-types";
import { society, useSociety } from "../store/society";
import { Chip, type ChipTone } from "../canvas/nodes/parts";
import { EscalationNotice, ItemAutonomyEditor, RecommendBox, SelfClaimNote, WorktreeBox } from "./AutonomyPanel";
import { useLatestRuns, useQueueLengths } from "./hooks";
import { peerReviewing } from "./status";

const RUN_STATE: Record<RunState, { text: string; tone: ChipTone }> = {
  queued: { text: "排队中", tone: "neutral" },
  running: { text: "运行中", tone: "write" },
  finished: { text: "已提交", tone: "decision" },
  failed: { text: "失败", tone: "danger" },
  cancelled: { text: "已取消", tone: "muted" },
  unsubmitted: { text: "未提交", tone: "attention" },
};

/** Remember a failure caused by an old kernel, so every loop control greys out together. */
function report(err: unknown, fallback: string): void {
  if (err instanceof ApiError && err.unsupported) society.markLoopUnsupported();
  // A conflict means this page is behind the kernel (another tab, or the card moved on): catch up now.
  if (err instanceof ApiError && err.status === 409) society.refreshNow();
  toast.error(errorText(err, fallback));
}

function hasChildren(item: BoardItem, items: Map<string, BoardItem>): boolean {
  for (const other of items.values()) {
    if (other.status === "superseded" || other.id === item.id) continue;
    const parent = (other.payload.keel as { parent?: unknown } | undefined)?.parent;
    if (parent === item.id) return true;
  }
  return false;
}

/**
 * The core loop on one card (§1): hand it to a member, watch the run, review what comes back.
 * Shown for task cards only; everything degrades to a greyed-out hint on a kernel without §12.
 */
export function ItemLoopPanel({ item }: { item: BoardItem }) {
  const items = useSociety((s) => s.items);
  const events = useSociety((s) => s.events);
  const support = useSociety((s) => s.loopSupport);
  const latest = useLatestRuns().get(item.id);
  const live = latest && (latest.state === "queued" || latest.state === "running") ? latest : undefined;
  const queues = useQueueLengths();

  const review = lastReview(item);
  const submission = item.payload.lastSubmission as { summary?: string; by?: string } | undefined;
  const blockedBy = useMemo(() => [...events].reverse().find((e) => e.kind === "task.blocked" && e.refId === item.id), [events, item.id]);
  // The member's own progress line; failing that (it never called `keel progress`), its latest message.
  const progress = useMemo(() => {
    if (!live) return undefined;
    const mine = [...events].reverse().filter((e) => e.payload.runId === live.runId);
    const line = mine.find((e) => (e.kind as string) === "run.progress") ?? mine.find((e) => e.kind === "run.output" && typeof e.payload.text === "string" && e.payload.text.trim());
    if (!line) return undefined;
    const text = String(line.payload.text ?? "").replace(/\s+/g, " ").trim();
    return { text: text.length > 140 ? `${text.slice(0, 140)}…` : text, fromOutput: (line.kind as string) !== "run.progress" };
  }, [events, live]);

  // The member submitted but its process has not exited yet (it is still wrapping up). Cancelling now
  // would throw the submission away (the kernel puts a reviewing card back to editing), so don't offer it.
  const wrappingUp = useMemo(
    () => live?.state === "running" && events.some((e) => (e.kind as string) === "item.submitted" && e.payload.runId === live.runId),
    [events, live],
  );

  const reviewing = item.status === "active" && item.ownerState === "reviewing";
  // M6a: a member is reviewing it now; the human review box waits until it answers (or doesn't).
  const peerLive = reviewing ? peerReviewing(latest) : null;
  const config = useSociety((s) => s.autonomy);
  const peerCard = resolveAutonomy(item, config).review === "peer";

  // The control just used (派活, 通过, 打回, 取消) unmounts as the card moves on. Park focus on the
  // drawer heading so it never falls to <body>, and Esc still closes the drawer.
  const sectionRef = useRef<HTMLElement>(null);
  const phase = `${live?.runId ?? ""}|${reviewing}|${item.status}|${item.ownerState}`;
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      sectionRef.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>("h2[tabindex]")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [phase]);

  if (item.zone !== "tasks") return null;
  const unsupported = support === "no";
  const legacyDone = item.status === "active" && item.ownerState === "done";

  return (
    <section ref={sectionRef} aria-label="派活与复核" className="mt-3 space-y-2.5">
      {unsupported && (
        <p className="rounded-[8px] border border-dashed border-line-strong px-3 py-2 text-[12.5px] text-ink-3">
          {UNSUPPORTED_HINT}：派活、复核和运行记录要等内核闭环（P1）上线。想先试界面，在地址后面加 <code className="font-mono">?loop=mock</code>。
        </p>
      )}

      {needsApproval(item) && <ApproveSubtask item={item} disabled={unsupported} />}

      <SelfClaimNote item={item} />
      <EscalationNotice item={item} />

      {(reviewing || legacyDone) && !peerLive && live?.purpose !== "self_check" && (
        <ReviewBox item={item} summary={submission?.summary} by={submission?.by ?? item.owner} disabled={unsupported || legacyDone} legacy={legacyDone} peer={peerCard} />
      )}

      {live && (
        <div className="rounded-[8px] border border-write/40 bg-write-soft px-3 py-2" role="status">
          <div className="flex items-center gap-2 text-[13px]">
            {live.state === "queued" ? <Hourglass size={14} className="text-ink-2" aria-hidden="true" /> : <span className="keel-breathe size-2 rounded-full bg-write" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              <b className="font-semibold">{actorName(live.agentId)}</b>
              {live.purpose === "self_check"
                ? live.state === "queued" ? " 等待自查" : " 正在自查"
                : live.purpose === "review"
                ? live.state === "queued"
                  ? ` 排队等着复核${submission?.by ? ` ${actorName(submission.by)} 的提交` : ""}`
                  : ` 正在复核${submission?.by ? ` ${actorName(submission.by)} 的提交` : ""} · 成员互审，结论会写回这里`
                : live.state === "queued"
                ? ` 排队中 · 等它手上的活做完${(queues.get(live.agentId) ?? 0) > 1 ? `（共 ${queues.get(live.agentId)} 项在排）` : ""}`
                : wrappingUp
                  ? " 已提交，收尾中 · 进程退出后这次运行就结束"
                  : ` 运行中 · 始于 ${relativeTime(live.at)}`}
            </span>
            {!wrappingUp && <CancelButton runId={live.runId} disabled={unsupported} />}
          </div>
          {progress && (
            <p className="mt-1 text-[12.5px] text-ink-2" title={progress.fromOutput ? "成员没有写进度，这是它最近的一段输出" : undefined}>
              {progress.fromOutput ? "… " : "› "}
              {progress.text}
            </p>
          )}
        </div>
      )}

      {!live && item.owner && item.ownerState === "waiting" && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          受阻{blockedBy ? `：${String(blockedBy.payload.reason ?? "")}` : ""}。解决后可以重新派给它或别人。
        </Notice>
      )}
      {!live && !reviewing && latest?.state === "unsubmitted" && item.ownerState !== "waiting" && item.status === "active" && (
        <Notice tone="attention" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {actorName(latest.agentId)} 的上一次运行结束了，但没有提交。不会自动重跑：看一眼运行输出，再决定重新派活还是改卡。
        </Notice>
      )}
      {!live && !reviewing && latest?.state === "failed" && item.status === "active" && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {actorName(latest.agentId)} 的上一次运行失败{latest.error ? `：${latest.error}` : ""}。
        </Notice>
      )}
      {review?.verdict === "changes" && item.status === "active" && !reviewing && (
        <p className="border-l-2 border-attention pl-2 text-[12.5px] text-ink-2">
          {!review.by || review.by === HUMAN_ID ? "你上次打回的意见" : `${actorName(review.by)} 互审打回的意见`}
          {typeof item.payload.rejectionCount === "number" && review.by && review.by !== HUMAN_ID ? `（第 ${item.payload.rejectionCount} 次）` : ""}：<span className="text-ink">{review.comment}</span>
        </p>
      )}

      {item.status === "active" && !reviewing && !live && <AssignForm item={item} parent={hasChildren(item, items) || readKeelPayload(item).keel.kind === "milestone"} disabled={unsupported} />}

      <WorktreeBox item={item} />
      <ItemAutonomyEditor item={item} />
      <RunHistory item={item} />
    </section>
  );
}

function Notice({ tone, icon, children }: { tone: "attention" | "danger"; icon: React.ReactNode; children: React.ReactNode }) {
  const cls = tone === "danger" ? "border-danger/40 bg-danger-soft text-danger" : "border-attention-line bg-attention-soft text-attention";
  return (
    <p className={`flex gap-2 rounded-[8px] border px-3 py-2 text-[12.5px] leading-relaxed ${cls}`}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span>{children}</span>
    </p>
  );
}

function CancelButton({ runId, disabled }: { runId: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn h-7 min-h-0 px-2 text-[12.5px]"
      disabled={busy || disabled}
      onClick={async () => {
        setBusy(true);
        try {
          await api.cancelRun(runId);
          toast("已取消运行", { description: "卡片回到已认领，可以重新派活" });
          society.refreshNow();
        } catch (err) {
          report(err, "取消失败");
        } finally {
          setBusy(false);
        }
      }}
    >
      <Square size={12} aria-hidden="true" />
      {busy ? "取消中…" : "取消运行"}
    </button>
  );
}

function ApproveSubtask({ item, disabled }: { item: BoardItem; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-[8px] border border-attention-line bg-attention-soft px-3 py-2">
      <p className="min-w-0 flex-1 text-[12.5px] text-attention">
        <b className="font-semibold">待你确认</b> · {actorName(item.author)} 拆出来的子卡，确认后才能派活。
      </p>
      <button
        type="button"
        className="btn btn-primary h-7 min-h-0"
        disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          try {
            await api.approveSubtask(item.id);
            toast.success("子卡已确认，可以派活了");
            society.refreshNow();
          } catch (err) {
            report(err, "确认失败");
          } finally {
            setBusy(false);
          }
        }}
      >
        确认子卡
      </button>
    </div>
  );
}

function ReviewBox({ item, summary, by, disabled, legacy, peer = false }: { item: BoardItem; summary?: string; by: string | null; disabled: boolean; legacy: boolean; peer?: boolean }) {
  const commentId = useId();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<"approve" | "changes" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = async (verdict: "approve" | "changes") => {
    if (verdict === "changes" && !comment.trim()) {
      setError("打回要写上意见，成员会带着它重跑");
      return;
    }
    setBusy(verdict);
    setError(null);
    try {
      const result = await api.review(item.id, verdict, comment.trim() || undefined);
      if (verdict === "approve") toast.success(`「${item.title}」复核通过，已完成`);
      else toast(`已打回，${actorName(by)} 会带着意见重跑`, { description: result.runId ? `新运行 ${result.runId}` : undefined });
      setComment("");
      society.refreshNow();
    } catch (err) {
      report(err, "复核失败");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rounded-[10px] border-[1.5px] border-attention bg-attention-soft/60 px-3 py-2.5" role="group" aria-label="复核">
      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-attention">
        <Eye size={14} aria-hidden="true" />
        待你复核
        {by && <span className="font-normal text-ink-2">· {actorName(by)} 提交</span>}
      </div>
      {peer && !legacy && <p className="mt-0.5 text-[11.5px] text-ink-2">这张卡是成员互审，但现在没有成员在审（没给出结论、升级给你，或者没能开审），由你来定。</p>}
      {legacy ? (
        <p className="mt-1 text-[12.5px] text-ink-2">这张卡在旧流程里被"放下为完成"，没有经过复核，所以还不算完成。内核支持复核后可以在这里通过或打回。</p>
      ) : (
        summary && <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">{summary}</p>
      )}
      <label htmlFor={commentId} className="mt-2 block text-[12px] text-ink-2">
        意见（打回时必填）
      </label>
      <textarea
        id={commentId}
        rows={2}
        className="field mt-1 resize-none bg-surface"
        value={comment}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        onChange={(event) => {
          setComment(event.target.value);
          if (error) setError(null);
        }}
        placeholder="哪里不对、要怎么改"
      />
      {error && <p className="mt-1 text-[12px] text-danger">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button type="button" className="btn btn-primary" disabled={disabled || busy !== null} onClick={() => void send("approve")}>
          {busy === "approve" ? "提交中…" : "通过"}
        </button>
        <button type="button" className="btn" disabled={disabled || busy !== null} onClick={() => void send("changes")}>
          {busy === "changes" ? "提交中…" : "打回"}
        </button>
      </div>
    </div>
  );
}

function cardTimeoutMs(item: BoardItem): number | null {
  const raw = item.payload.timeoutMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** Hours with at most two decimals, so 90 minutes reads "1.5", not "1.5000000001". */
function roundHours(ms: number): number {
  return Math.round((ms / 3_600_000) * 100) / 100;
}

function AssignForm({ item, parent, disabled }: { item: BoardItem; parent: boolean; disabled: boolean }) {
  const agents = useSociety((s) => s.agents);
  const members = useMemo(() => agents.filter((a) => a.role === "member"), [agents]);
  const memberId = useId();
  const timeoutId = useId();
  const [agentId, setAgentId] = useState(() => (item.owner && members.some((m) => m.id === item.owner) ? item.owner : (members[0]?.id ?? "")));
  // Once the human picks a member, a late recommendation must not take the choice back.
  const userPicked = useRef(false);
  const [skipReview, setSkipReview] = useState(item.payload.skipReview === true);
  const budget = useSociety((s) => s.budget);
  // The card's own review setting wins over the old checkbox, and the kernel honours an explicit
  // `skipReview` over it, so the form only sends one when the card has none.
  const cardReview = readItemAutonomy(item).review;
  // The kernel keeps the last per-card timeout on the card (`payload.timeoutMs`); show it again.
  const storedTimeout = cardTimeoutMs(item);
  const [hours, setHours] = useState(() => String(roundHours(storedTimeout ?? DEFAULT_TIMEOUT_MS)));
  // The form can mount from a board snapshot older than the last assign; follow the card when it catches up.
  useEffect(() => {
    if (storedTimeout !== null) setHours(String(roundHours(storedTimeout)));
  }, [storedTimeout]);
  const [busy, setBusy] = useState(false);
  const blocked = parent ? "这张卡下面还有分任务（或是里程碑），只有叶子卡能派活" : needsApproval(item) ? "先确认这张子卡" : null;

  useEffect(() => {
    if (!agentId && members[0]) setAgentId(members[0].id);
  }, [agentId, members]);

  const assign = async () => {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) {
      toast.error("超时要填一个大于 0 的小时数");
      return;
    }
    setBusy(true);
    try {
      const result = await api.assign(item.id, { agentId, ...(cardReview ? {} : { skipReview }), timeoutMs: Math.round(h * 3_600_000) });
      toast.success(result.queued ? `${actorName(agentId)} 正忙，已排队` : `已派给 ${actorName(agentId)}，开始运行`);
      society.refreshNow();
    } catch (err) {
      report(err, "派活失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="rounded-[10px] border border-line px-3 py-2.5"
      aria-label="点名派活"
      onSubmit={(event) => {
        event.preventDefault();
        void assign();
      }}
    >
      <div className="text-[12.5px] font-semibold">{item.owner ? "重新派活" : "点名派活"}</div>
      {blocked ? (
        <p className="mt-1 text-[12.5px] text-ink-3">{blocked}</p>
      ) : (
        <>
          {budget?.exhausted && (
            <p className="mt-1.5 rounded-[6px] bg-danger-soft px-2 py-1 text-[12px] text-danger" role="alert">
              预算已用完（{exhaustedText(budget)}），内核会拒绝新派活。到顶栏「自治与预算」里调高上限或重新计数。
            </p>
          )}
          <div className="mt-2 grid grid-cols-[1fr_92px] gap-2">
            <div>
              <label htmlFor={memberId} className="text-[11.5px] text-ink-3">
                派给
              </label>
              <select
                id={memberId}
                className="field mt-0.5 py-1.5"
                value={agentId}
                disabled={disabled}
                onChange={(event) => {
                  userPicked.current = true;
                  setAgentId(event.target.value);
                }}
              >
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {actorName(m.id) === m.id ? m.name : actorName(m.id)}
                    {(m as { queueLength?: number }).queueLength ? `（排队 ${(m as { queueLength?: number }).queueLength}）` : m.status === "running" ? "（运行中）" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={timeoutId} className="text-[11.5px] text-ink-3">
                超时（小时）
              </label>
              <input id={timeoutId} type="number" min={0.1} step="any" className="field mt-0.5 py-1.5 tabular-nums" value={hours} disabled={disabled} onChange={(event) => setHours(event.target.value)} />
            </div>
          </div>
          <div className="mt-2 flex items-center gap-2">
            {cardReview ? (
              <span className="text-[12.5px] text-ink-2" title="在下方「自治」里改">
                复核：{REVIEW_LABEL[cardReview]}
              </span>
            ) : (
              <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2" title="成员提交后直接算完成，不经过你复核">
                <input type="checkbox" checked={skipReview} disabled={disabled} onChange={(event) => setSkipReview(event.target.checked)} />
                免复核
              </label>
            )}
            <button type="submit" className="btn btn-primary ml-auto" disabled={disabled || busy || !agentId} title={disabled ? UNSUPPORTED_HINT : undefined}>
              <Play size={13} aria-hidden="true" />
              {busy ? "派活中…" : "派活"}
            </button>
          </div>
          {/* Below the button on purpose: the box grows when the (slow) answer lands, and must not move what you are about to click. */}
          <div className="mt-2">
            <RecommendBox
              item={item}
              selected={agentId}
              disabled={disabled}
              onPick={(id, byUser) => {
                if (byUser) userPicked.current = true;
                else if (userPicked.current || (item.owner && members.some((m) => m.id === item.owner))) return;
                if (members.some((m) => m.id === id)) setAgentId(id);
              }}
            />
          </div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">成员在后台运行，进度和产物会写回这张卡；接入真实 CLI 时会消耗对应额度。</p>
        </>
      )}
    </form>
  );
}

/* ───────── run history ───────── */

function RunHistory({ item }: { item: BoardItem }) {
  const support = useSociety((s) => s.loopSupport);
  const runsInLedger = useSociety((s) => s.runs);
  const recCount = useSociety((s) => s.autonomyLedger.recommendations[item.id]?.length ?? 0);
  // Refetch whenever a run on this card changes state in the ledger.
  const key = useMemo(
    () =>
      Object.values(runsInLedger)
        .filter((r) => r.itemId === item.id)
        .map((r) => `${r.runId}:${r.state}`)
        .join(",") + `|${item.status}:${item.ownerState}|${recCount}`,
    // The card moving on (a submit, before the run itself ends) also changes what the rows say; a new
    // recommendation may have left a `recommend` run, which files no run events of its own.
    [runsInLedger, item.id, item.status, item.ownerState, recCount],
  );
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const reviews = useSociety((s) => s.autonomyLedger.reviews[item.id]);
  const recommendations = useSociety((s) => s.autonomyLedger.recommendations[item.id]);
  const offers = useSociety((s) => s.autonomyLedger.offers);
  const reviewByRun = useMemo(() => new Map((reviews ?? []).filter((r) => r.runId).map((r) => [r.runId!, r])), [reviews]);
  // Offers have no card of their own (one offer lists every claimable card), so they come from the ledger
  // and sit between the runs by time. Recommendations are the secretary's calls, not member runs: they get
  // their own line under the list (expandable to the brain's output when the kernel recorded a run, b69b87d+).
  const rows = useMemo((): HistoryRow[] | null => {
    if (!runs) return null;
    const seen = new Set(runs.map((r) => r.runId));
    const out: HistoryRow[] = runs.filter((run) => run.purpose !== "recommend").map((run) => ({ kind: "run", at: run.startedAt ?? "", run }));
    for (const o of offers) {
      if (!o.itemIds.includes(item.id)) continue;
      if (o.runId && seen.has(o.runId)) continue;
      out.push({ kind: "offer", at: o.at, agentId: o.agentId, runId: o.runId, count: o.itemIds.length });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }, [runs, offers, item.id]);
  const lastRec = recommendations?.at(-1);
  const recRun = useMemo(() => runs?.find((r) => r.purpose === "recommend"), [runs]);

  useEffect(() => {
    if (support === "no") return;
    let cancelled = false;
    api
      .runs({ itemId: item.id, limit: 20 })
      .then((list) => {
        if (cancelled) return;
        setRuns(list);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.unsupported) society.markLoopUnsupported();
        setError(errorText(err, "读不到运行记录"));
      });
    return () => {
      cancelled = true;
    };
  }, [item.id, key, support]);

  if (support === "no") return null;
  return (
    <div>
      <h3 className="mt-1 mb-1 text-[12.5px] font-medium text-ink-2">运行记录</h3>
      {error ? (
        <p className="text-[12.5px] text-danger">{error}</p>
      ) : rows === null ? (
        <p className="text-[12.5px] text-ink-3">读取中…</p>
      ) : rows.length === 0 ? (
        <p className="text-[12.5px] text-ink-3">还没有派过活。</p>
      ) : (
        <ol className="divide-y divide-line overflow-hidden rounded-[8px] border border-line" aria-label="运行记录">
          {rows.map((row) => {
            const runId = row.kind === "run" ? row.run.runId : row.runId;
            const expanded = runId !== null && open === runId;
            const purpose: RunPurpose = row.kind === "run" ? (row.run.purpose ?? "task") : "swarm_offer";
            const agentId = row.kind === "run" ? row.run.agentId : row.agentId;
            const run = row.kind === "run" ? row.run : null;
            const state = !run ? null : run.state === "running" && run.submitted ? { text: "已提交 · 收尾中", tone: "write" as const } : purpose !== "task" && run.state === "finished" ? { text: "已结束", tone: "neutral" as const } : (RUN_STATE[run.state] ?? { text: run.state, tone: "neutral" as const });
            const usage = run ? usageTag(run.usage) : null;
            const peer = runId ? reviewByRun.get(runId) : undefined;
            const summary = row.kind === "offer" ? `收到邀请：黑板上有 ${row.count} 张可自领的卡（含这张）` : (run?.summary ?? "");
            return (
              <li key={runId ?? `offer:${row.at}:${agentId}`} data-purpose={purpose}>
                <button
                  type="button"
                  aria-expanded={runId ? expanded : undefined}
                  disabled={!runId}
                  onClick={() => runId && setOpen(expanded ? null : runId)}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] enabled:hover:bg-ink/[0.03] disabled:cursor-default"
                >
                  {!runId ? <span className="w-[13px] shrink-0" aria-hidden="true" /> : expanded ? <ChevronDown size={13} className="shrink-0 text-ink-3" aria-hidden="true" /> : <ChevronRight size={13} className="shrink-0 text-ink-3" aria-hidden="true" />}
                  <PurposeChip purpose={purpose} />
                  <span className="shrink-0 font-medium">{actorName(agentId)}</span>
                  {state && <Chip tone={state.tone}>{state.text}</Chip>}
                  <span className="min-w-0 flex-1 truncate text-ink-3">{summary}</span>
                  {usage && run && (
                    <span className="shrink-0 font-mono text-[11px] text-ink-3" title={usageParts(run.usage).join(" · ")} aria-label={`用量 ${usage}`}>
                      {usage}
                    </span>
                  )}
                  <span className="shrink-0 text-[11px] text-ink-3">{row.at ? relativeTime(row.at) : ""}</span>
                </button>
                {peer && <PeerVerdict review={peer} />}
                {expanded && runId && <RunDetailView runId={runId} state={run?.state ?? "finished"} />}
              </li>
            );
          })}
        </ol>
      )}
      {lastRec && (
        <ul className="mt-1.5 overflow-hidden rounded-[8px] border border-dashed border-line" aria-label="推荐记录">
          <li data-purpose="recommend">
            <button
              type="button"
              disabled={!recRun}
              aria-expanded={recRun ? open === recRun.runId : undefined}
              onClick={() => recRun && setOpen(open === recRun.runId ? null : recRun.runId)}
              className="flex w-full items-center gap-2 px-2.5 py-1 text-left text-[12px] enabled:hover:bg-ink/[0.03] disabled:cursor-default"
              title={recRun ? "展开看秘书大脑的原始回答" : lastRec.fallbackReason}
            >
              {recRun ? open === recRun.runId ? <ChevronDown size={13} className="shrink-0 text-ink-3" aria-hidden="true" /> : <ChevronRight size={13} className="shrink-0 text-ink-3" aria-hidden="true" /> : <span className="w-[13px] shrink-0" aria-hidden="true" />}
              <PurposeChip purpose="recommend" />
              <span className="min-w-0 flex-1 truncate text-ink-3">
                {lastRec.source === "llm" ? `秘书大脑${lastRec.brainAgentId ? `（${actorName(lastRec.brainAgentId)}）` : ""}` : "规则打分"}：{lastRec.candidates.slice(0, 3).map((c) => `${actorName(c.agentId)} ${c.score.toFixed(2)}`).join("、") || "没有候选"}
                {(recommendations?.length ?? 0) > 1 ? `（共 ${recommendations!.length} 次）` : ""}
              </span>
              {recRun && usageTag(recRun.usage) && <span className="shrink-0 font-mono text-[11px] text-ink-3">{usageTag(recRun.usage)}</span>}
              <span className="shrink-0 text-[11px] text-ink-3">{relativeTime(lastRec.at)}</span>
            </button>
            {recRun && open === recRun.runId && <RunDetailView runId={recRun.runId} state={recRun.state} />}
          </li>
        </ul>
      )}
    </div>
  );
}

type HistoryRow = { kind: "run"; at: string; run: RunSummary } | { kind: "offer"; at: string; agentId: string; runId: string | null; count: number };

const PURPOSE_TONE: Record<RunPurpose, ChipTone> = {
  task: "neutral", self_check: "neutral", review: "attention",
  swarm_offer: "intent", swarm_bid: "intent", recommend: "intent",
};

function PurposeChip({ purpose }: { purpose: RunPurpose }) {
  return (
    <span className="shrink-0" aria-label={`用途：${PURPOSE_LABEL[purpose]}`}>
      <Chip tone={PURPOSE_TONE[purpose]}>{PURPOSE_LABEL[purpose]}</Chip>
    </span>
  );
}

/** Under a review run: who reviewed, what they said, and which send-back this was. */
function PeerVerdict({ review }: { review: PeerReview }) {
  const items = useSociety((s) => s.items);
  // The kernel escalates without an `item.reviewed` (a second send-back, or the reviewer's "escalate"):
  // the divergence it opens is the verdict.
  const escalation = review.verdict
    ? undefined
    : [...items.values()].find((d) => d.zone === "divergences" && d.payload.reason === "peer_review_escalated" && d.payload.reviewerId === review.reviewerId && d.createdAt >= review.requestedAt);
  if (escalation) {
    // A threshold escalation's summary is the kernel's sentence around the latest comment; show just the comment.
    const latest = /最新意见：(.*)）/.exec(escalation.summary)?.[1];
    const threshold = latest !== undefined;
    const n = threshold && typeof escalation.payload.rejectionCount === "number" ? escalation.payload.rejectionCount : null;
    const note = threshold ? (latest === "无补充说明" ? "" : latest) : escalation.summary;
    return (
      <div className="px-2.5 pb-1.5 pl-[33px] text-[12px] leading-relaxed" aria-label="复核结论">
        <span className="font-medium">{actorName(review.reviewerId)} 复核：</span>
        <span className="text-attention">{n ? `打回（第 ${n} 次），升级成分歧` : "拿不准，升级成分歧"}</span>
        {note && <span className="text-ink-2"> · {note}</span>}
      </div>
    );
  }
  if (!review.verdict) {
    return <p className="px-2.5 pb-1.5 pl-[33px] text-[12px] text-ink-3">{actorName(review.reviewerId)} 复核{review.authorId ? ` ${actorName(review.authorId)} 的提交` : ""}，还没给结论。</p>;
  }
  return (
    <div className="px-2.5 pb-1.5 pl-[33px] text-[12px] leading-relaxed" aria-label="复核结论">
      <span className="font-medium">{review.overriddenBy ? `${actorName(review.overriddenBy)}代复核` : `${actorName(review.reviewerId)} 复核`}：</span>
      {review.verdict === "approve" ? (
        <span className="text-decision">通过</span>
      ) : (
        <span className="text-attention">
          打回{review.rejectionCount ? `（第 ${review.rejectionCount} 次）` : ""}
        </span>
      )}
      {review.comment && <span className="text-ink-2"> · {review.comment}</span>}
    </div>
  );
}

function RunDetailView({ runId, state }: { runId: string; state: RunState }) {
  const events = useSociety((s) => s.events);
  const items = useSociety((s) => s.items);
  // Fallback for kernels whose run detail has no progress / artifacts: rebuild from the event window.
  const progressEvents = useMemo(() => events.filter((e) => (e.kind as string) === "run.progress" && e.payload.runId === runId), [events, runId]);
  const artifactsSeen = useMemo(() => [...items.values()].filter((i) => i.zone === "artifacts" && artifactRunId(i) === runId), [items, runId]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A live run's output grows: re-read on every progress line, new artifact, and when it ends.
  useEffect(() => {
    let cancelled = false;
    api
      .run(runId)
      .then((run) => !cancelled && setDetail(run))
      .catch((err) => !cancelled && setError(errorText(err, "读不到这次运行")));
    return () => {
      cancelled = true;
    };
  }, [runId, state, progressEvents.length, artifactsSeen.length]);

  const progress = useMemo(
    () => (detail?.progress ? detail.progress.map((p, i) => ({ key: p.seq ?? i, text: p.text, at: p.at })) : progressEvents.map((e) => ({ key: e.seq, text: String(e.payload.text ?? ""), at: e.at }))),
    [detail, progressEvents],
  );
  const artifacts = detail?.artifacts ?? artifactsSeen;

  return (
    <div className="space-y-2.5 border-t border-line bg-surface-muted px-3 py-2.5 text-[12.5px]" aria-label="运行详情">
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-ink-3">
        <span className="font-mono">{runId}</span>
        {detail?.durationMs != null && <span>用时 {Math.max(1, Math.round(detail.durationMs / 1000))} 秒</span>}
        {usageParts(detail?.usage).length > 0 && <span aria-label="用量">{usageParts(detail?.usage).join(" · ")}</span>}
        {/* A cancelled run's "error" is just the kernel noting the cancel; the chip already says 已取消. */}
        {detail?.error && detail.state !== "cancelled" && <span className="text-danger">{detail.error}</span>}
      </div>

      {progress.length > 0 && (
        <div>
          <h4 className="mb-0.5 font-medium text-ink-2">进度</h4>
          <ol className="space-y-0.5">
            {progress.map((p) => (
              <li key={p.key} className="text-ink">
                › {p.text} <span className="text-[11px] text-ink-3">{relativeTime(p.at)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {artifacts.length > 0 && (
        <div>
          <h4 className="mb-0.5 font-medium text-ink-2">产物</h4>
          <ul className="space-y-1.5">
            {artifacts.map((a) => (
              <li key={a.id}>
                <div className="flex items-center gap-1.5">
                  <Chip tone="neutral">{String(a.payload.artifactKind ?? a.kind)}</Chip>
                  <span className="font-medium">{a.title}</span>
                  {a.filePath && <span className="truncate font-mono text-[11px] text-ink-3">{a.filePath}</span>}
                </div>
                {typeof a.payload.body === "string" && a.payload.body && (
                  <pre className="mt-1 max-h-40 overflow-auto rounded-[6px] border border-line bg-surface px-2 py-1.5 font-mono text-[11.5px] leading-snug whitespace-pre-wrap">{a.payload.body}</pre>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error ? (
        <p className="text-danger">{error}</p>
      ) : !detail ? (
        <p className="text-ink-3">读取输出中…</p>
      ) : (
        <>
          {detail.resultBlock && (
            <div>
              <h4 className="mb-0.5 font-medium text-ink-2">结果块</h4>
              <pre className="max-h-40 overflow-auto rounded-[6px] border border-line bg-surface px-2 py-1.5 font-mono text-[11.5px] leading-snug whitespace-pre-wrap">{JSON.stringify(detail.resultBlock, null, 2)}</pre>
            </div>
          )}
          <div>
            <h4 className="mb-0.5 font-medium text-ink-2">完整输出</h4>
            {detail.output ? (
              <pre className="max-h-64 overflow-auto rounded-[6px] border border-line bg-surface px-2 py-1.5 font-mono text-[11.5px] leading-snug whitespace-pre-wrap" aria-label="完整输出">
                {detail.output}
              </pre>
            ) : (
              <p className="text-ink-3">{state === "queued" ? "还在排队，没有输出。" : "没有输出。"}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
