import { formatNumber, t } from "../lib/i18n";
import { Check, Eye } from "lucide-react";
import { useMemo } from "react";
import { agentColor, initialsOf } from "../lib/labels";
import { describeNode } from "./describe";
import { countDone, currentIndex, walk, type KeelNode, type KeelTree } from "./model";
import { CURRENT_ID } from "./source";

const SHOWN = 5;

/** The human's side of the keel view: how far the spine has come and what is in hand. */
export function KeelRail({
  tree,
  focus,
  onLocate,
  onRevealLoose,
  width,
}: {
  tree: KeelTree;
  focus: KeelNode;
  onLocate(id: string): void;
  onRevealLoose(): void;
  width: number;
}) {
  // Cards that named no usable place collect on the "当前任务" stage, which sits past the head.
  // It is a holding pen, not a milestone: it never counts towards progress.
  const ribs = focus.children.filter((n) => n.id !== CURRENT_ID);
  const loose = tree.root.children.find((n) => n.id === CURRENT_ID);
  const looseCount = loose ? loose.children.length + loose.branches.length : 0;
  const current = focus.children[currentIndex(focus)];
  const { busy, waiting, review } = useMemo(() => {
    const busy: KeelNode[] = [];
    const waiting: KeelNode[] = [];
    const review: KeelNode[] = [];
    for (const { node, depth } of walk(focus)) {
      if (depth === 0 || node.kind === "milestone" || node.children.length > 0) continue;
      if (node.state === "running" || node.state === "claimed") busy.push(node);
      else if (node.state === "review") review.push(node);
      else if (node.state === "todo") waiting.push(node);
    }
    busy.sort((a, b) => (a.state === b.state ? 0 : a.state === "running" ? -1 : 1));
    return { busy, waiting, review };
  }, [focus]);
  const unit = focus.kind === "root" ? t("keelRail.milestones") : t("keelRail.tasks");

  return (
    <aside
      aria-label={t("keelRail.roadmapOverview")}
      className="pointer-events-auto absolute top-20 right-3 bottom-3 z-20 flex flex-col gap-2.5 overflow-y-auto"
      style={{ width }}
      onPointerDown={(e) => e.stopPropagation()}
    >

      <section className="panel py-3" aria-label={t("keelRail.roadmapProgress")}>
        <div className="px-3.5">
          <div className="flex items-center justify-between text-meta text-ink-3">
            <span>{focus.kind === "root" ? t("keelRail.main") : focus.lane === "side" ? t("keelRail.branch") : focus.lane === "experiment" ? t("keelRail.experiment") : t("keelRail.thisSection")}</span>
            {tree.sample && <span className="rounded-full bg-attention-soft px-2 text-meta font-medium text-attention">{t("keelRail.sampleData")}</span>}
          </div>
          {ribs.length === 0 && focus.kind !== "root" ? (
            // Nothing below it, only branches off it (or nothing at all): say so instead of "0 / 0".
            <p className="mt-1 mb-1 text-body text-ink-2">
              <b className="font-semibold text-ink">{t("keelRail.noSubtasks")}</b>
              {branchSummary(focus) && ` · ${branchSummary(focus)}`}
              <span className="mt-0.5 block text-label text-ink-3">{describeNode(focus)}</span>
            </p>
          ) : (
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <b className="text-title font-semibold tabular-nums">
                {formatNumber(countDone(ribs))} / {formatNumber(ribs.length)}
              </b>
              <span className="text-label text-ink-3">{unit}</span>
            </div>
          )}
          <div className="my-2 flex gap-[3px]" aria-hidden="true">
            {ribs.map((rib) => {
              const total = rib.children.length || 1;
              const ratio = rib.state === "done" ? 1 : rib.children.length ? countDone(rib.children) / total : 0;
              return (
                <i
                  key={rib.id}
                  className="h-1.5 flex-1 rounded-[3px]"
                  style={{ background: `linear-gradient(90deg, var(--color-ink) ${ratio * 100}%, var(--color-progress-track) ${ratio * 100}%)` }}
                />
              );
            })}
          </div>
          {current ? (
            <button type="button" className="text-left text-label text-ink-2 hover:text-ink" onClick={() => onLocate(current.id)}>
              {t("keelRail.current")}<b className="font-semibold text-ink">
                {current.tag ? `${current.tag} ` : ""}
                {current.title}
              </b>
              {current.children.length > 0 && ` · ${formatNumber(countDone(current.children))}/${formatNumber(current.children.length)}`}
            </button>
          ) : ribs.length > 0 || focus.kind === "root" ? (
            <p className="text-label text-ink-2">{t("keelRail.thisStageIsComplete")}</p>
          ) : null}
          {looseCount > 0 && (
            <button
              type="button"
              onClick={onRevealLoose}
              title={t("keelRail.expandAndLocateCurrentTasks")}
              className="mt-1.5 flex w-full items-center justify-between rounded-[6px] border border-dashed border-ink-3/50 px-2 py-1 text-left text-label text-ink-2 hover:border-ink-3 hover:text-ink"
            >
              <span>
                {t("keelRail.another")}<b className="font-semibold text-ink tabular-nums">{formatNumber(looseCount)}</b> {t("keelRail.tasksAreOutsideTheRoadmap")}
              </span>
              <span className="text-meta text-ink-3">{t("keelRail.view")}</span>
            </button>
          )}
          {tree.sample && <p className="mt-1.5 text-meta leading-snug text-ink-3">{t("keelRail.thisIsASampleRoadmapRemoveKeelSample")}</p>}
        </div>

        {review.length > 0 && <RailList title={t("secretaryDock.reviewRequired")} nodes={review} onLocate={onLocate} empty="" />}
        <RailList title={t("keelRail.inProgress")} nodes={busy} onLocate={onLocate} empty={t("keelRail.noTasksInProgress")} />
        <RailList title={t("status.unassigned")} nodes={waiting} onLocate={onLocate} empty={t("keelRail.noUnassignedTasks")} />
      </section>

      <div className="flex-1" />
      <section className="panel grid grid-cols-2 gap-x-2.5 gap-y-2 px-3 py-2.5 text-meta text-ink-2" aria-label={t("keelRail.legend")}>
        <Legend dot={<span className="size-3.5 rounded-full border-[1.5px] border-dashed border-ink-3/70" />} text={t("status.unassigned")} />
        <Legend dot={<span className="size-3.5 rounded-full" style={{ background: agentColor("codex-member"), boxShadow: `0 0 0 3px color-mix(in srgb, ${agentColor("codex-member")} 25%, transparent)` }} />} text={t("keelRail.inProgress")} />
        <Legend
          dot={
            <span className="grid size-3.5 place-items-center rounded-full border-[1.5px] border-write/55 bg-progress-complete text-write">
              <Check size={8} strokeWidth={3} />
            </span>
          }
          text={t("keelRail.completedApproved")}
        />
        <Legend
          dot={
            <span className="grid size-3.5 place-items-center rounded-full border-[1.5px] border-attention bg-attention-soft text-attention">
              <Eye size={8} strokeWidth={3} />
            </span>
          }
          text={t("labels.pendingReview")}
        />
        <Legend dot={<span className="size-3.5 rounded-full border-[1.5px] border-dashed border-experiment bg-attention-soft" />} text={t("keelRail.experiment")} />
        <span className="col-span-2 flex items-center gap-1.5">
          <svg width="28" height="10" aria-hidden="true">
            <path d="M0 9 C8 9,8 1,16 1 H28" fill="none" stroke="var(--color-side)" strokeWidth="1.6" />
          </svg>
          {t("keelRail.branchDivergesFromMainThenMerges")}
        </span>
        {/* Same ends as on the bone: an open ring while it is still going, a cross once abandoned. */}
        <span className="col-span-2 flex items-center gap-1.5">
          <svg width="28" height="10" aria-hidden="true">
            <path d="M0 1 C8 1,8 6,14 6 H22" fill="none" stroke="var(--color-experiment)" strokeWidth="1.6" strokeDasharray="3 2" />
            <circle cx="25" cy="6" r="2.6" fill="var(--color-surface)" stroke="var(--color-experiment)" strokeWidth="1.3" />
          </svg>
          {t("keelRail.experimentEndsWithoutMerging")}<svg width="9" height="9" aria-hidden="true">
            <circle cx="4.5" cy="4.5" r="3" fill="var(--color-surface)" stroke="var(--color-experiment)" strokeWidth="1.3" />
          </svg>
          {t("keelRail.inProgress")}<svg width="9" height="9" aria-hidden="true">
            <path d="M1 1l7 7M8 1l-7 7" stroke="var(--color-experiment)" strokeWidth="1.4" />
          </svg>
          {t("describe.abandoned")}
        </span>
        <span className="col-span-2 text-ink-3">{t("keelRail.doubleClickToExploreDragToPanCtrl")}</span>
      </section>
    </aside>
  );
}

/** "1 条试验 · 2 条支线", or "" when nothing branches off. */
function branchSummary(node: KeelNode): string {
  const experiments = node.branches.filter((b) => b.lane === "experiment").length;
  const sides = node.branches.length - experiments;
  return [experiments && t("keelRail.experiments", { value1: experiments }), sides && t("keelRail.branches", { value1: sides })].filter(Boolean).join(" · ");
}

function Legend({ dot, text }: { dot: React.ReactNode; text: string }) {
  return (
    <span className="flex items-center gap-1.5">
      {dot}
      {text}
    </span>
  );
}

function RailList({ title, nodes, onLocate, empty }: { title: string; nodes: KeelNode[]; onLocate(id: string): void; empty: string }) {
  return (
    <div className="mt-3">
      <div className="flex items-center justify-between border-t border-line px-3.5 pt-2.5 pb-1 text-label">
        <b className="font-semibold">{title}</b>
        <span className="text-ink-3 tabular-nums">{formatNumber(nodes.length)}</span>
      </div>
      {nodes.length === 0 && <p className="px-3.5 py-1 text-label text-ink-3">{empty}</p>}
      <ul>
        {nodes.slice(0, SHOWN).map((node) => (
          <li key={node.id}>
            <button
              type="button"
              onClick={() => onLocate(node.id)}
              className="flex w-full items-center gap-2 px-3.5 py-1 text-left text-label hover:bg-ink/[0.03]"
            >
              {node.owner ? (
                <span
                  className={`grid size-5 shrink-0 place-items-center rounded-full text-meta font-bold text-white ${node.ownerLabel ? "border border-dashed border-side" : ""}`}
                  style={{ background: agentColor(node.owner) }}
                  aria-hidden="true"
                >
                  {node.ownerLabel ?? initialsOf(node.owner)}
                </span>
              ) : (
                <span className="size-5 shrink-0 rounded-full border-[1.5px] border-dashed border-ink-3/70" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">{node.title}</span>
              <span className={`shrink-0 text-meta ${node.lane === "side" ? "text-side" : node.lane === "experiment" ? "text-experiment" : "text-ink-3"}`}>
                {node.lane === "side" ? t("keelRail.branch") : node.lane === "experiment" ? t("keelRail.experiment") : describeNode(node).split(" · ").pop()}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {nodes.length > SHOWN && <p className="px-3.5 pt-0.5 text-meta text-ink-3">{t("keelRail.moreTasks", { count: nodes.length - SHOWN })}</p>}
    </div>
  );
}
