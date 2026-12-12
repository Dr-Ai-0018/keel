import { readItemLinks,type DivergencePayload } from "@keel/shared";
import { useMemo } from "react";
import { toast } from "sonner";
import { useUi } from "../app/ui";
import { ZONE_ICON } from "../canvas/nodes/parts";
import { api } from "../lib/api";
import { briefingText } from "../lib/autonomy";
import { OWNER_STATE_LABEL,SOVEREIGN_LABEL,ZONE_META,actorName,describeEvent,relativeTime,zoneOf } from "../lib/labels";
import { awaitingReview } from "../lib/loop-types";
import { SelfClaimMark } from "../loop/AutonomyPanel";
import { useLatestRuns } from "../loop/hooks";
import { ItemLoopPanel } from "../loop/ItemLoopPanel";
import { peerReviewing } from "../loop/status";
import { society,useSociety } from "../store/society";
import { Field,Sheet } from "../ui/Sheet";

const STATUS_LABEL = { active: "进行中", resolved: "已解决", superseded: "已被替代", archived: "已归档" } as const;

/** Close reading of one card: its content, relations, and its own slice of the ledger. */
export function ItemDrawer({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const agents = useSociety((s) => s.agents);
  const events = useSociety((s) => s.events);
  const briefings = useSociety((s) => s.briefings);
  const item = items.get(itemId);
  const latestRun = useLatestRuns().get(itemId);

  const history = useMemo(() => events.filter((event) => event.refId === itemId && event.kind !== "run.output").slice(-3).reverse(), [events, itemId]);
  const children = useMemo(
    () => [...items.values()].filter((other) => readItemLinks(other).derivedFrom?.includes(itemId)),
    [items, itemId],
  );
  const briefing = briefings.find((b) => b.refItemId === itemId && b.status === "open");

  if (!item) return null;
  const zone = zoneOf(item);
  const Icon = ZONE_ICON[zone];
  const parents = (readItemLinks(item).derivedFrom ?? []).map((id) => items.get(id)).filter(Boolean);
  const divergence = item.zone === "divergences" ? (item.payload as unknown as DivergencePayload) : null;
  const ItemLink = ({ id, title }: { id: string; title: string }) => (
    <button type="button" className="text-left underline decoration-line-strong underline-offset-2 hover:decoration-ink" onClick={() => ui.openItem(id)}>
      {title}
    </button>
  );

  return (
    <Sheet
      side="right"
      onClose={onClose}
      width={item.zone === "tasks" ? 420 : 380}
      eyebrow={
        <>
          <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
          {ZONE_META[zone].label} · {item.kind}
        </>
      }
      title={item.title}
      footer={
        briefing ? (
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-body text-attention">调度助手：{briefingText(briefing.summary)}</p>
            {briefing.triggerKind === "divergence.opened" ? (
              <button type="button" className="btn btn-primary" onClick={(event) => ui.openTheater(item.id, { returnFocus: event.currentTarget })}>
                查看决策
              </button>
            ) : (
              <button
                type="button"
                className="btn"
                onClick={async () => {
                  try {
                    await api.acknowledge(briefing.id);
                    society.refreshNow();
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : "标记已读失败");
                  }
                }}
              >
                标记已读
              </button>
            )}
          </div>
        ) : undefined
      }
    >
      {item.summary && <p className="text-body leading-relaxed whitespace-pre-wrap text-ink">{item.summary}</p>}
      <ItemLoopPanel item={item} />

      {divergence && Array.isArray(divergence.options) && (
        <ul className="mt-3 space-y-2">
          {divergence.options.map((option) => (
            <li key={option.id} className={`rounded-[8px] border px-3 py-2 ${divergence.resolution?.chosenOptionId === option.id ? "border-decision/50 bg-decision-soft" : "border-line"}`}>
              <div className="text-label text-ink-3">{actorName(option.proposedBy, agents)} 提出</div>
              <div className="text-body font-medium">{option.label}</div>
              {option.rationale && <p className="text-body text-ink-2">{option.rationale}</p>}
            </li>
          ))}
          {divergence.resolution && (
            <li className="text-body text-ink-2">
              {actorName(divergence.resolution.decidedBy)}：{SOVEREIGN_LABEL[divergence.resolution.action]}
              {divergence.resolution.note && ` ——“${divergence.resolution.note}”`}
            </li>
          )}
        </ul>
      )}

      <dl className="mt-3 border-t border-line pt-2">
        <Field label="状态">{awaitingReview(item) ? (peerReviewing(latestRun) ? "交叉审核中" : "待审核") : item.status === "resolved" && item.zone === "tasks" ? "已完成" : STATUS_LABEL[item.status]}</Field>
        <Field label="写下">
          {actorName(item.author, agents)} · {relativeTime(item.createdAt)}
        </Field>
        <Field label="持有">
          <span className="inline-flex flex-wrap items-center gap-1.5">
            {item.status === "resolved"
              ? "已完成，已释放"
              : item.owner
                ? `${actorName(item.owner, agents)} · ${item.ownerState === "editing" ? "已认领" : OWNER_STATE_LABEL[item.ownerState]}`
                : OWNER_STATE_LABEL[item.ownerState]}
            <SelfClaimMark item={item} compact />
          </span>
        </Field>
        {item.filePath && (
          <Field label="文件">
            <span className="font-mono text-label">{item.filePath}</span>
          </Field>
        )}
        {parents.length > 0 && (
          <Field label="源自">
            <span className="flex flex-col items-start gap-0.5">
              {parents.map((parent) => (
                <ItemLink key={parent!.id} id={parent!.id} title={parent!.title} />
              ))}
            </span>
          </Field>
        )}
        {children.length > 0 && (
          <Field label="派生">
            <span className="flex flex-col items-start gap-0.5">
              {children.map((child) => (
                <ItemLink key={child.id} id={child.id} title={child.title} />
              ))}
            </span>
          </Field>
        )}
        {item.supersededBy && items.get(item.supersededBy) && (
          <Field label="新版本">
            <ItemLink id={item.supersededBy} title={items.get(item.supersededBy)!.title} />
          </Field>
        )}
      </dl>

      <h3 className="mt-4 mb-1 text-body font-medium text-ink-2">此任务的活动记录</h3>
      <button type="button" className="mb-2 text-label text-intent underline underline-offset-2" onClick={() => ui.openActivity({ kind: "item", id: itemId })}>
        在时间线中查看此任务
      </button>
      {history.length === 0 ? (
        <p className="text-body text-ink-3">最近窗口内没有相关事件。</p>
      ) : (
        <ol className="space-y-1.5 border-l border-line pl-3">
          {history.map((event) => (
            <li key={event.seq} className="text-body leading-snug">
              <span className="mr-1.5 font-mono text-meta text-ink-3 tabular-nums">#{event.seq}</span>
              {describeEvent(event, items, agents)}
              <span className="ml-1.5 text-meta text-ink-3">{relativeTime(event.at)}</span>
            </li>
          ))}
        </ol>
      )}
    </Sheet>
  );
}
