import { formatNumber, t, localized } from "../lib/i18n";
import { readItemLinks, type DivergencePayload } from "@keel/shared";
import { useMemo } from "react";
import { toast } from "sonner";
import { useUi } from "../app/ui";
import { ZONE_ICON } from "../canvas/nodes/parts";
import { api } from "../lib/api";
import { briefingText } from "../lib/autonomy";
import { OWNER_STATE_LABEL, SOVEREIGN_LABEL, actorName, kindLabel, describeEvent, relativeTime, zoneOf } from "../lib/labels";
import { awaitingReview } from "../lib/loop-types";
import { SelfClaimMark } from "../loop/AutonomyPanel";
import { useLatestRuns } from "../loop/hooks";
import { ItemLoopPanel } from "../loop/ItemLoopPanel";
import { peerReviewing } from "../loop/status";
import { society, useSociety } from "../store/society";
import { Field, Sheet } from "../ui/Sheet";

const STATUS_LABEL = localized(() => ({ active: t("keelRail.inProgress"), resolved: t("divergenceNode.resolved"), superseded: t("status.superseded"), archived: t("status.archived") } as const));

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
          {kindLabel(item, "label")}
        </>
      }
      title={item.title}
      footer={
        briefing ? (
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-body text-attention">{t("itemNode.assistant")}{briefingText(briefing.summary)}</p>
            {briefing.triggerKind === "divergence.opened" ? (
              <button type="button" className="btn btn-primary" onClick={(event) => ui.openTheater(item.id, { returnFocus: event.currentTarget })}>
                {t("itemDrawer.viewDecision")}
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
                    toast.error(err instanceof Error ? err.message : t("secretaryDock.couldNotMarkAsRead"));
                  }
                }}
              >
                {t("itemDrawer.markAsRead")}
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
              <div className="text-label text-ink-3">{actorName(option.proposedBy, agents)} {t("decisionTheater.proposed")}</div>
              <div className="text-body font-medium">{option.label}</div>
              {option.rationale && <p className="text-body text-ink-2">{option.rationale}</p>}
            </li>
          ))}
          {divergence.resolution && (
            <li className="text-body text-ink-2">
              {actorName(divergence.resolution.decidedBy)}{t("common.separator")}{SOVEREIGN_LABEL[divergence.resolution.action]}
              {divergence.resolution.note && ` ——“${divergence.resolution.note}”`}
            </li>
          )}
        </ul>
      )}

      <dl className="mt-3 border-t border-line pt-2">
        <Field label={t("itemDrawer.status")}>{awaitingReview(item) ? (peerReviewing(latestRun) ? t("itemDrawer.peerReviewInProgress") : t("labels.pendingReview")) : item.status === "resolved" && item.zone === "tasks" ? t("status.completed") : STATUS_LABEL[item.status]}</Field>
        <Field label={t("itemDrawer.createdBy")}>
          {actorName(item.author, agents)} · {relativeTime(item.createdAt)}
        </Field>
        <Field label={t("itemDrawer.assignee")}>
          <span className="inline-flex flex-wrap items-center gap-1.5">
            {item.status === "resolved"
              ? t("itemDrawer.completedAssignmentReleased")
              : item.owner
                ? `${actorName(item.owner, agents)} · ${item.ownerState === "editing" ? t("describe.assigned") : OWNER_STATE_LABEL[item.ownerState]}`
                : OWNER_STATE_LABEL[item.ownerState]}
            <SelfClaimMark item={item} compact />
          </span>
        </Field>
        {item.filePath && (
          <Field label={t("itemDrawer.file")}>
            <span className="font-mono text-label">{item.filePath}</span>
          </Field>
        )}
        {parents.length > 0 && (
          <Field label={t("itemDrawer.derivedFrom")}>
            <span className="flex flex-col items-start gap-0.5">
              {parents.map((parent) => (
                <ItemLink key={parent!.id} id={parent!.id} title={parent!.title} />
              ))}
            </span>
          </Field>
        )}
        {children.length > 0 && (
          <Field label={t("itemDrawer.relatedTasks")}>
            <span className="flex flex-col items-start gap-0.5">
              {children.map((child) => (
                <ItemLink key={child.id} id={child.id} title={child.title} />
              ))}
            </span>
          </Field>
        )}
        {item.supersededBy && items.get(item.supersededBy) && (
          <Field label={t("itemDrawer.newVersion")}>
            <ItemLink id={item.supersededBy} title={items.get(item.supersededBy)!.title} />
          </Field>
        )}
      </dl>

      <h3 className="mt-4 mb-1 text-body font-medium text-ink-2">{t("itemDrawer.recentTaskActivity", { value1: kindLabel(item) })}</h3>
      <button type="button" className="mb-2 text-label text-intent underline underline-offset-2" onClick={() => ui.openActivity({ kind: "item", id: itemId })}>
        {t("itemDrawer.viewThisTaskInActivity", { value1: kindLabel(item).toLocaleLowerCase() })}
      </button>
      {history.length === 0 ? (
        <p className="text-body text-ink-3">{t("itemDrawer.noRelatedActivityInTheRecentEventWindow")}</p>
      ) : (
        <ol className="space-y-1.5 border-l border-line pl-3">
          {history.map((event) => (
            <li key={event.seq} className="text-body leading-snug">
              <span className="mr-1.5 font-mono text-meta text-ink-3 tabular-nums">#{formatNumber(event.seq)}</span>
              {describeEvent(event, items, agents)}
              <span className="ml-1.5 text-meta text-ink-3">{relativeTime(event.at)}</span>
            </li>
          ))}
        </ol>
      )}
    </Sheet>
  );
}
