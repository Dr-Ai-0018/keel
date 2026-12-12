import { formatNumber, t } from "../lib/i18n";
import type { BoardItem } from "@keel/shared";
import { useMemo } from "react";
import { useUi } from "../app/ui";
import { membersOf } from "../canvas/layers/spots";
import { ZONE_ICON } from "../canvas/nodes/parts";
import { PRODUCT_LABEL, ZONE_META, actorName, agentInitials, type ZoneKey } from "../lib/labels";
import { SelfClaimMark } from "../loop/AutonomyPanel";
import { useLatestRuns, useQueueLengths } from "../loop/hooks";
import { cardStatus } from "../loop/status";
import { useSociety } from "../store/society";

const ORDER: ZoneKey[] = ["divergences", "tasks", "artifacts", "ideas", "proposals"];

/**
 * The same shared ground as a reading list: the keyboard and narrow-screen
 * path to everything the canvas offers.
 */
export function ListView() {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const agents = useSociety((s) => s.agents);
  const running = useSociety((s) => s.running);
  const loaded = useSociety((s) => s.loaded);
  const error = useSociety((s) => s.error);
  const latestRuns = useLatestRuns();
  const queues = useQueueLengths();

  const intent = useMemo(() => [...items.values()].find((i) => i.zone === "intent" && i.status === "active"), [items]);
  const byZone = useMemo(() => {
    const map = new Map<ZoneKey, BoardItem[]>();
    for (const item of items.values()) {
      if (item.zone === "intent") continue;
      const list = map.get(item.zone as ZoneKey) ?? [];
      list.push(item);
      map.set(item.zone as ZoneKey, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(a.status !== "active") - Number(b.status !== "active") || b.updatedAt.localeCompare(a.updatedAt));
    }
    return map;
  }, [items]);
  const members = useMemo(() => membersOf(agents), [agents]);

  if (!loaded) {
    return (
      <div className="grid h-full place-items-center px-6 text-center text-body text-ink-2">
        {error ?? t("listView.loadingProject")}
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto grid max-w-[980px] gap-6 px-4 pt-20 pb-5 md:px-6">
        <div className="min-w-0 space-y-6">
          {intent && (
            <section aria-labelledby="list-intent" className="rounded-[14px] border-[1.5px] border-intent bg-surface p-4">
              <div className="text-label font-medium text-intent">{t("intentNode.projectGoal")}</div>
              <h2 id="list-intent" className="mt-1 text-title font-semibold">
                <button type="button" className="text-left hover:underline" onClick={(e) => ui.openItem(intent.id, { returnFocus: e.currentTarget })}>
                  {intent.title}
                </button>
              </h2>
              <p className="mt-1 text-body leading-relaxed text-ink-2">{intent.summary}</p>
            </section>
          )}

          <section aria-labelledby="list-members">
            <h2 id="list-members" className="mb-2 text-body font-semibold text-ink-2">
              {t("listView.members")}
            </h2>
            <ul className="flex flex-wrap gap-2">
              {members.map((agent) => {
                const owned = [...items.values()].find((i) => i.owner === agent.id && i.status === "active");
                return (
                  <li key={agent.id}>
                    <button
                      type="button"
                      onClick={(e) => ui.openAgent(agent.id, { returnFocus: e.currentTarget })}
                      className="flex items-center gap-2 rounded-full border border-line bg-surface py-1 pr-3 pl-1 text-body hover:border-line-strong"
                    >
                      <span className={`grid size-7 place-items-center rounded-full border text-meta font-semibold ${owned ? "border-write border-2" : "border-line-strong"}`}>
                        {agentInitials(agent)}
                      </span>
                      <span className="text-left">
                        <span className="block leading-tight">{actorName(agent.id) === agent.id ? agent.name : actorName(agent.id)}</span>
                        <span className="block text-meta leading-tight text-ink-3">
                          {running[agent.id] ? t("listView.running") : owned ? t("listView.assigned", { value1: owned.title }) : t("listView.idle")}
                          {(queues.get(agent.id) ?? 0) > 0 && t("listView.queued", { value1: queues.get(agent.id) })}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {ORDER.map((zone) => {
            const list = byZone.get(zone) ?? [];
            if (list.length === 0) return null;
            const Icon = ZONE_ICON[zone];
            return (
              <section key={zone} aria-labelledby={`list-${zone}`}>
                <h2 id={`list-${zone}`} className="mb-1.5 flex items-center gap-1.5 text-body font-semibold text-ink-2">
                  <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                  {ZONE_META[zone].label}
                  <span className="font-normal text-ink-3 tabular-nums">{formatNumber(list.length)}</span>
                </h2>
                <ul className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-surface">
                  {list.map((item) => {
                    const action = zone === "divergences" && item.status === "active";
                    const status = cardStatus(item, latestRuns.get(item.id), { withOwner: true });
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={(e) =>
                            action ? ui.openTheater(item.id, { returnFocus: e.currentTarget }) : ui.openItem(item.id, { returnFocus: e.currentTarget })
                          }
                          className={`flex w-full items-center gap-3 px-3.5 py-2.5 text-left hover:bg-ink/[0.03] ${item.status !== "active" ? "text-ink-2" : ""}`}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-body">{item.title}</span>
                            {item.summary && <span className="block truncate text-body text-ink-3">{item.summary}</span>}
                          </span>
                          {zone === "tasks" && <SelfClaimMark item={item} compact />}
                          <span className={`shrink-0 text-label ${action || status?.needsYou ? "font-medium text-attention" : "text-ink-3"}`}>
                            {action ? PRODUCT_LABEL.pendingDecision : (status?.text ?? "")}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
