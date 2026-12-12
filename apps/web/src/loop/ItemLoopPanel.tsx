import { readKeelPayload,type BoardItem } from "@keel/shared";
import { AlertTriangle,Hourglass } from "lucide-react";
import { useEffect,useMemo,useRef } from "react";
import { UNSUPPORTED_HINT } from "../lib/api";
import { resolveAutonomy } from "../lib/autonomy";
import { HUMAN_ID,actorName,relativeTime } from "../lib/labels";
import { lastReview,needsApproval } from "../lib/loop-types";
import { useSociety } from "../store/society";
import { EscalationNotice,ItemAutonomyEditor,SelfClaimNote,WorktreeBox } from "./AutonomyPanel";
import { useLatestRuns,useQueueLengths } from "./hooks";
import { peerReviewing } from "./status";

import { DetailGroup } from "../ui/DetailGroup";
import { AssignForm } from "./AssignForm";
import { RunHistory } from "./RunHistory";
import { ApproveSubtask,CancelButton,Notice,ReviewBox } from "./TaskActions";

function hasChildren(item: BoardItem, items: Map<string, BoardItem>): boolean {
  for (const other of items.values()) {
    if (other.status === "superseded" || other.id === item.id) continue;
    const parent = (other.payload.keel as { parent?: unknown } | undefined)?.parent;
    if (parent === item.id) return true;
  }
  return false;
}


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
  // Wait for the assigned reviewer before offering manual review.
  const peerLive = reviewing ? peerReviewing(latest) : null;
  const config = useSociety((s) => s.autonomy);
  const peerCard = resolveAutonomy(item, config).review === "peer";

  // The control just used (分配, 通过, 退回, 取消) unmounts as the card moves on. Park focus on the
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
    <section ref={sectionRef} aria-label="分配与审核" className="mt-3 space-y-2.5">
      {unsupported && (
        <p className="rounded-[8px] border border-dashed border-line-strong px-3 py-2 text-body text-ink-3">
          任务分配、审核和运行记录{UNSUPPORTED_HINT}。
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
          <div className="flex items-center gap-2 text-body">
            {live.state === "queued" ? <Hourglass size={14} className="text-ink-2" aria-hidden="true" /> : <span className="keel-breathe size-2 rounded-full bg-write" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              <b className="font-semibold">{actorName(live.agentId)}</b>
              {live.purpose === "self_check"
                ? live.state === "queued" ? " 等待自查" : " 正在自查"
                : live.purpose === "review"
                ? live.state === "queued"
                  ? ` 排队等着审核${submission?.by ? ` ${actorName(submission.by)} 的提交` : ""}`
                  : ` 正在审核${submission?.by ? ` ${actorName(submission.by)} 的提交` : ""} · 成员交叉审核，结论会写回这里`
                : live.state === "queued"
                ? ` 排队中 · 等待该成员完成当前任务${(queues.get(live.agentId) ?? 0) > 1 ? `（共 ${queues.get(live.agentId)} 项在排）` : ""}`
                : wrappingUp
                  ? " 已提交，正在结束运行"
                  : ` 运行中 · 始于 ${relativeTime(live.at)}`}
            </span>
            {!wrappingUp && <CancelButton runId={live.runId} disabled={unsupported} />}
          </div>
          {progress && (
            <p className="mt-1 text-body text-ink-2" title={progress.fromOutput ? "暂无进度记录，显示最近输出" : undefined}>
              {progress.fromOutput ? "… " : "› "}
              {progress.text}
            </p>
          )}
        </div>
      )}

      {!live && item.owner && item.ownerState === "waiting" && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          受阻{blockedBy ? `：${String(blockedBy.payload.reason ?? "")}` : ""}。解决后可重新分配负责人。
        </Notice>
      )}
      {!live && !reviewing && latest?.state === "unsubmitted" && item.ownerState !== "waiting" && item.status === "active" && (
        <Notice tone="attention" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {actorName(latest.agentId)} 上次运行未提交。请查看输出后重新分配或修改任务。
        </Notice>
      )}
      {!live && !reviewing && latest?.state === "failed" && item.status === "active" && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />}>
          {actorName(latest.agentId)} 的上一次运行失败{latest.error ? `：${latest.error}` : ""}。
        </Notice>
      )}
      {review?.verdict === "changes" && item.status === "active" && !reviewing && (
        <p className="border-l-2 border-attention pl-2 text-body text-ink-2">
          {!review.by || review.by === HUMAN_ID ? "上次退回意见" : `${actorName(review.by)} 交叉审核退回的意见`}
          {typeof item.payload.rejectionCount === "number" && review.by && review.by !== HUMAN_ID ? `（第 ${item.payload.rejectionCount} 次）` : ""}：<span className="text-ink">{review.comment}</span>
        </p>
      )}

      {item.status === "active" && !reviewing && !live && <AssignForm item={item} parent={hasChildren(item, items) || readKeelPayload(item).keel.kind === "milestone"} disabled={unsupported} />}

      <DetailGroup title="运行与推荐记录"><RunHistory item={item} /></DetailGroup>
      <DetailGroup title="工作副本"><WorktreeBox item={item} /></DetailGroup>
      <DetailGroup title="自动化设置"><ItemAutonomyEditor item={item} /></DetailGroup>
    </section>
  );
}
