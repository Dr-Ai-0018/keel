import { useMemo, useState } from "react";
import { AlertTriangle, GitFork, Sparkles } from "lucide-react";
import { toast } from "sonner";
import type { SecretaryBriefing } from "@keel/shared";
import { api } from "../lib/api";
import { relativeTime } from "../lib/labels";
import { society, useSociety } from "../store/society";
import { useUi } from "../app/ui";

const KIND = {
  "divergence.opened": { icon: GitFork, tone: "text-attention", label: "分歧" },
  "task.blocked": { icon: AlertTriangle, tone: "text-danger", label: "受阻" },
  "highlight.flagged": { icon: Sparkles, tone: "text-attention", label: "发现" },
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

  const open = useMemo(
    () => briefings.filter((b) => b.status === "open").sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [briefings],
  );
  const owned = useMemo(() => [...items.values()].filter((item) => item.owner && item.status === "active").length, [items]);
  const busy = Object.keys(running).length;
  const shown = expanded ? open : open.slice(0, 3);

  const acknowledge = async (briefing: SecretaryBriefing) => {
    setAcking(briefing.id);
    try {
      await api.acknowledge(briefing.id);
      society.refreshNow();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "没能标记已阅");
    } finally {
      setAcking(null);
    }
  };

  return (
    <aside
      aria-label="天晴小秘书"
      className={inline ? "panel md:sticky md:top-5" : "panel pointer-events-auto absolute top-3 right-3 z-20 w-[300px] max-w-[calc(100%-24px)]"}
    >
      <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-2">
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
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold">天晴小秘书</div>
          <div className="text-[12px] text-ink-3">
            {busy} 名成员在运行 · {owned} 个切片在手
          </div>
        </div>
        {open.length > 0 && (
          <span className="rounded-full bg-attention-soft px-2 py-px text-[12px] font-medium text-attention tabular-nums" aria-label={`${open.length} 条需要你看`}>
            {open.length}
          </span>
        )}
      </div>

      {connection === "offline" ? (
        <p className="px-3.5 pb-3.5 text-[13px] leading-relaxed text-danger">内核暂时离线。恢复后我会把错过的事补齐。</p>
      ) : open.length === 0 ? (
        <p className="px-3.5 pb-3.5 text-[13px] leading-relaxed text-ink-2">大家各忙各的。有需要你拍板或值得你看的事，我会在这里叫你。</p>
      ) : (
        <ul className="border-t border-line">
          {shown.map((briefing) => {
            const meta = KIND[briefing.triggerKind];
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
                <p className="mt-0.5 line-clamp-2 text-[12.5px] leading-relaxed text-ink-2">{briefing.summary}</p>
                <div className="mt-2 flex gap-1.5">
                  {isDivergence ? (
                    <button
                      type="button"
                      className="btn btn-primary h-7 min-h-0"
                      disabled={!exists}
                      onClick={(event) => ui.openTheater(briefing.refItemId, { returnFocus: event.currentTarget })}
                    >
                      去拍板
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn h-7 min-h-0"
                        disabled={!exists}
                        onClick={(event) => ui.openItem(briefing.refItemId, { returnFocus: event.currentTarget })}
                      >
                        去看看
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost h-7 min-h-0 text-ink-2"
                        disabled={acking === briefing.id}
                        onClick={() => void acknowledge(briefing)}
                      >
                        {acking === briefing.id ? "标记中…" : "知道了"}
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
    </aside>
  );
}
