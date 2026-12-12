import { PRODUCT_LABEL, actorName, relativeTime } from "../lib/labels";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, Eye, Gauge, GitFork, ListChecks, Sparkles } from "lucide-react";
import { briefingText, budgetReasonText } from "../lib/autonomy";
import { toast } from "sonner";
import type { SecretaryBriefing } from "@keel/shared";
import { api } from "../lib/api";
import { useLoopInbox } from "../loop/hooks";
import { society, useSociety } from "../store/society";
import { useUi } from "../app/ui";

const KIND = {
  "divergence.opened": { icon: GitFork, tone: "text-attention", label: "分歧" },
  "task.blocked": { icon: AlertTriangle, tone: "text-danger", label: "受阻" },
  "highlight.flagged": { icon: Sparkles, tone: "text-attention", label: "发现" },
} as const;
const BUDGET_KIND = { icon: Gauge, tone: "text-danger", label: "预算" } as const;

/** Loop work waiting on you; not secretary briefings, but she points at them all the same. */
const INBOX = {
  review: { icon: Eye, tone: "text-attention", label: "待你审核", action: "查看审核" },
  approve: { icon: ListChecks, tone: "text-attention", label: "子任务待你确认", action: "查看并确认" },
  unsubmitted: { icon: AlertTriangle, tone: "text-attention", label: "运行结束但没提交", action: "查看详情" },
  failed: { icon: AlertTriangle, tone: "text-danger", label: "运行失败", action: "查看详情" },
} as const;

/**
 * The secretary sits beside the human, not above the swarm: quiet by default,
 * it only surfaces divergences, blocks and highlights, and never decides.
 */
export function SecretaryDock({ inline = false }: { inline?: boolean }) {
  const ui = useUi();
  const briefings = useSociety((s) => s.briefings);
  const items = useSociety((s) => s.items);
  const running = useSociety((s) => s.running);
  const connection = useSociety((s) => s.connection);
  const [expanded, setExpanded] = useState(false);
  const [acking, setAcking] = useState<string | null>(null);
  // null = follow the briefings (folded when quiet); a boolean is the human's own choice.
  const [userFolded, setUserFolded] = useState<boolean | null>(null);
  const bodyId = useId();

  const open = useMemo(
    () => briefings.filter((b) => b.status === "open").sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [briefings],
  );
  const owned = useMemo(() => [...items.values()].filter((item) => item.owner && item.status === "active").length, [items]);
  const busy = Object.keys(running).length;
  const shown = expanded ? open : open.slice(0, 3);
  const inbox = useLoopInbox();
  const pending = open.length + inbox.length;

  // Something new is worth unfolding for, even if the human folded the dock earlier.
  const seen = useRef(pending);
  useEffect(() => {
    if (pending > seen.current) setUserFolded(null);
    seen.current = pending;
  }, [pending]);
  const folded = !inline && (userFolded ?? (pending === 0 && connection !== "offline"));
  const status = connection === "offline" ? "连接已断开" : pending > 0 ? `${pending} 项待办` : "暂无待办事项";

  const acknowledge = async (briefing: SecretaryBriefing) => {
    setAcking(briefing.id);
    try {
      await api.acknowledge(briefing.id);
      society.refreshNow();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "标记已读失败");
    } finally {
      setAcking(null);
    }
  };

  return (
    <aside
      aria-label={PRODUCT_LABEL.assistant}
      className={
        inline
          ? "panel md:sticky md:top-5"
          : `panel pointer-events-auto absolute top-3 right-3 z-20 max-w-[calc(100%-24px)] ${folded ? "w-auto rounded-full" : "w-[300px]"}`
      }
    >
      {(() => {
        const avatar = (
          <span
            ref={
              inline
                ? undefined
                : (el) => {
                    ui.secretaryAnchor.current = el;
                  }
            }
            className="grid size-8 shrink-0 place-items-center rounded-full bg-write-soft text-[13px] font-semibold text-write"
            aria-hidden="true"
          >
            秘
          </span>
        );
        const badge = pending > 0 && (
          <span className="rounded-full bg-attention-soft px-2 py-px text-[12px] font-medium text-attention tabular-nums" aria-hidden="true">
            {pending}
          </span>
        );
        if (inline) {
          return (
            <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-2">
              {avatar}
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-semibold">{PRODUCT_LABEL.assistant}</div>
                <div className="text-[12px] text-ink-3">
                  {busy} 名成员在运行 · {owned} 项任务进行中
                </div>
              </div>
              {badge}
            </div>
          );
        }
        return (
          <button
            type="button"
            aria-expanded={!folded}
            aria-controls={bodyId}
            aria-label={`调度助手：${status}。${folded ? "展开" : "收起"}`}
            onClick={() => setUserFolded(!folded)}
            className={`flex w-full items-center gap-2.5 text-left ${folded ? "rounded-full py-1.5 pr-3 pl-1.5" : "rounded-t-[inherit] px-3.5 pt-3 pb-2"} hover:bg-ink/[0.02]`}
          >
            {avatar}
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-semibold">{PRODUCT_LABEL.assistant}</span>
              <span className={`block text-[12px] ${connection === "offline" ? "text-danger" : "text-ink-3"}`}>
                {folded ? status : `${busy} 名成员在运行 · ${owned} 项任务进行中`}
              </span>
            </span>
            {badge}
            {folded ? (
              <ChevronDown size={15} strokeWidth={1.75} className="text-ink-3" aria-hidden="true" />
            ) : (
              <ChevronUp size={15} strokeWidth={1.75} className="text-ink-3" aria-hidden="true" />
            )}
          </button>
        );
      })()}

      {folded ? null : (
      <div id={bodyId}>
      {connection === "offline" ? (
        <p className="px-3.5 pb-3.5 text-[13px] leading-relaxed text-danger">连接已断开，恢复后将同步最新记录。</p>
      ) : pending === 0 ? (
        <p className="px-3.5 pb-3.5 text-[13px] leading-relaxed text-ink-2">暂无待办事项。需要决策、审核或处理的问题会显示在这里。</p>
      ) : (
        <ul className="border-t border-line">
          {inbox.map((entry) => {
            const meta = INBOX[entry.kind];
            const Icon = meta.icon;
            const exists = items.has(entry.itemId);
            return (
              <li key={`${entry.kind}:${entry.itemId}`} className="border-b border-line px-3.5 py-2.5 last:border-b-0">
                <div className={`flex items-center gap-1.5 text-[12px] ${meta.tone}`}>
                  <Icon size={13} strokeWidth={2} aria-hidden="true" />
                  <span className="font-medium">{meta.label}</span>
                  {entry.agentId && <span className="ml-auto text-ink-3">{actorName(entry.agentId)}</span>}
                </div>
                <div className="mt-0.5 text-[13.5px] leading-snug font-medium">{entry.title}</div>
                <div className="mt-2 flex gap-1.5">
                  <button
                    type="button"
                    className={`btn h-7 min-h-0 ${entry.kind === "review" ? "btn-primary" : ""}`}
                    disabled={!exists}
                    onClick={(event) => ui.openItem(entry.itemId, { returnFocus: event.currentTarget })}
                  >
                    {meta.action}
                  </button>
                </div>
              </li>
            );
          })}
          {shown.map((briefing) => {
            // The kernel files "budget exhausted" as a highlight with no card and an English summary.
            const isBudget = budgetReasonText(briefing.summary) !== null;
            const meta = isBudget ? BUDGET_KIND : KIND[briefing.triggerKind];
            const Icon = meta.icon;
            const isDivergence = briefing.triggerKind === "divergence.opened";
            const exists = items.has(briefing.refItemId);
            return (
              <li key={briefing.id} className="border-b border-line px-3.5 py-2.5 last:border-b-0">
                <div className={`flex items-center gap-1.5 text-[12px] ${meta.tone}`}>
                  <Icon size={13} strokeWidth={2} aria-hidden="true" />
                  <span className="font-medium">{meta.label}</span>
                  <span className="ml-auto text-ink-3">{relativeTime(briefing.createdAt)}</span>
                </div>
                <div className="mt-0.5 text-[13.5px] leading-snug font-medium">{briefing.headline.replace(/^[^：]+：/, "")}</div>
                <p className="mt-0.5 line-clamp-2 text-[12.5px] leading-relaxed text-ink-2">{briefingText(briefing.summary)}</p>
                <div className="mt-2 flex gap-1.5">
                  {isBudget ? (
                    <>
                      <button type="button" className="btn h-7 min-h-0" onClick={(event) => ui.openSettings({ returnFocus: event.currentTarget })}>
                        调整预算
                      </button>
                      <button type="button" className="btn btn-ghost h-7 min-h-0 text-ink-2" disabled={acking === briefing.id} onClick={() => void acknowledge(briefing)}>
                        {acking === briefing.id ? "标记中…" : "标记已读"}
                      </button>
                    </>
                  ) : isDivergence ? (
                    <button
                      type="button"
                      className="btn btn-primary h-7 min-h-0"
                      disabled={!exists}
                      onClick={(event) => ui.openTheater(briefing.refItemId, { returnFocus: event.currentTarget })}
                    >
                      查看决策
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn h-7 min-h-0"
                        disabled={!exists}
                        onClick={(event) => ui.openItem(briefing.refItemId, { returnFocus: event.currentTarget })}
                      >
                        查看详情
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost h-7 min-h-0 text-ink-2"
                        disabled={acking === briefing.id}
                        onClick={() => void acknowledge(briefing)}
                      >
                        {acking === briefing.id ? "标记中…" : "标记已读"}
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
          {open.length > 3 && (
            <li>
              <button type="button" className="w-full px-3.5 py-2 text-left text-[12.5px] text-ink-2 hover:bg-ink/[0.03]" onClick={() => setExpanded((v) => !v)}>
                {expanded ? "收起" : `还有 ${open.length - 3} 条`}
              </button>
            </li>
          )}
        </ul>
      )}
      </div>
      )}
    </aside>
  );
}
