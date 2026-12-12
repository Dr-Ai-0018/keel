import { type BoardItem } from "@keel/shared";
import { Eye,Square } from "lucide-react";
import { useId,useState } from "react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { actorName } from "../lib/labels";
import { society } from "../store/society";

import { report } from "./run-errors";

export function Notice({ tone, icon, children }: { tone: "attention" | "danger"; icon: React.ReactNode; children: React.ReactNode }) {
  const cls = tone === "danger" ? "border-danger/40 bg-danger-soft text-danger" : "border-attention-line bg-attention-soft text-attention";
  return (
    <p className={`flex gap-2 rounded-[8px] border px-3 py-2 text-body leading-relaxed ${cls}`}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span>{children}</span>
    </p>
  );
}

export function CancelButton({ runId, disabled }: { runId: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn h-7 min-h-0 px-2 text-body"
      disabled={busy || disabled}
      onClick={async () => {
        setBusy(true);
        try {
          await api.cancelRun(runId);
          toast("已取消运行", { description: "任务回到已认领，可以重新分配" });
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

export function ApproveSubtask({ item, disabled }: { item: BoardItem; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-[8px] border border-attention-line bg-attention-soft px-3 py-2">
      <p className="min-w-0 flex-1 text-body text-attention">
        <b className="font-semibold">待你确认</b> · {actorName(item.author)} 创建的子任务，确认后可分配。
      </p>
      <button
        type="button"
        className="btn btn-primary h-7 min-h-0"
        disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          try {
            await api.approveSubtask(item.id);
            toast.success("子任务已确认");
            society.refreshNow();
          } catch (err) {
            report(err, "确认失败");
          } finally {
            setBusy(false);
          }
        }}
      >
        确认子任务
      </button>
    </div>
  );
}

export function ReviewBox({ item, summary, by, disabled, legacy, peer = false }: { item: BoardItem; summary?: string; by: string | null; disabled: boolean; legacy: boolean; peer?: boolean }) {
  const commentId = useId();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<"approve" | "changes" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = async (verdict: "approve" | "changes") => {
    if (verdict === "changes" && !comment.trim()) {
      setError("请填写退回意见，成员将据此修改并重新运行");
      return;
    }
    setBusy(verdict);
    setError(null);
    try {
      const result = await api.review(item.id, verdict, comment.trim() || undefined);
      if (verdict === "approve") toast.success(`「${item.title}」审核通过，已完成`);
      else toast(`已退回，${actorName(by)} 将按意见重新运行`, { description: result.runId ? `新运行 ${result.runId}` : undefined });
      setComment("");
      society.refreshNow();
    } catch (err) {
      report(err, "审核失败");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rounded-[10px] border-[1.5px] border-attention bg-attention-soft/60 px-3 py-2.5" role="group" aria-label="审核">
      <div className="flex items-center gap-1.5 text-body font-semibold text-attention">
        <Eye size={14} aria-hidden="true" />
        待你审核
        {by && <span className="font-normal text-ink-2">· {actorName(by)} 提交</span>}
      </div>
      {peer && !legacy && <p className="mt-0.5 text-meta text-ink-2">当前没有成员正在审核，请查看提交内容并审核。</p>}
      {legacy ? (
        <p className="mt-1 text-body text-ink-2">这项任务已提交，但缺少审核记录，暂时无法确认完成。</p>
      ) : (
        summary && <p className="mt-1 text-body leading-relaxed whitespace-pre-wrap text-ink">{summary}</p>
      )}
      <label htmlFor={commentId} className="mt-2 block text-label text-ink-2">
        审核意见（退回时必填）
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
        placeholder="说明需要修改的内容"
      />
      {error && <p className="mt-1 text-label text-danger">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button type="button" className="btn btn-primary" disabled={disabled || busy !== null} onClick={() => void send("approve")}>
          {busy === "approve" ? "提交中…" : "通过"}
        </button>
        <button type="button" className="btn" disabled={disabled || busy !== null} onClick={() => void send("changes")}>
          {busy === "changes" ? "提交中…" : "退回"}
        </button>
      </div>
    </div>
  );
}

