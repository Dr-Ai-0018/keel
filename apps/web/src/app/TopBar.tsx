import { t, localized, getLanguage, setLanguage } from "../lib/i18n";
import { AlertTriangle, Gauge, GitCommitHorizontal, LayoutList, Map as MapIcon, Maximize, Plus, RotateCcw } from "lucide-react";
import type { RefObject } from "react";
import type { CanvasApi } from "../canvas/SocietyCanvas";
import { budgetHeadline, budgetLines, exhaustedText } from "../lib/autonomy";
import { PRODUCT_LABEL } from "../lib/labels";
import { LOOP_MOCK } from "../lib/transport";
import { useSociety, type ConnectionState } from "../store/society";
import { useUi } from "./ui";

const CONNECTION: Record<ConnectionState, { dot: string; text: string }> = localized(() => ({
  connecting: { dot: "bg-ink-3", text: t("topBar.connectingToProject") },
  live: { dot: "bg-write", text: t("topBar.live") },
  reconnecting: { dot: "bg-attention keel-breathe", text: t("topBar.reconnectingUpdatesWillSyncAutomatically") },
  offline: { dot: "bg-danger", text: t("topBar.projectOffline") },
}));

/**
 * Always on: "已用 / 上限" for the limit closest to running out, and the way into the autonomy settings.
 * Out of budget it turns red and says so; unavailable controls are disabled.
 */
function BudgetPill() {
  const ui = useUi();
  const support = useSociety((s) => s.autonomySupport);
  const budget = useSociety((s) => s.budget);
  const autonomy = useSociety((s) => s.autonomy);
  if (support === "no") {
    return (
      <button type="button" disabled className="mr-1 flex h-8 items-center gap-1.5 rounded-full border border-dashed border-line-strong px-2.5 text-label text-ink-3" title={t("topBar.automationAndBudgetSettingsAreUnavailableOnThis")} aria-label={t("topBar.automationAndBudget", { value1: t("api.unavailable") })}>
        <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />
        {t("topBar.budget")}{t("api.unavailable")}
      </button>
    );
  }
  if (!budget) return null;
  const head = budgetHeadline(budget);
  const all = budgetLines(budget)
    .map((l) => `${l.label} ${l.used}${l.limit ? ` / ${l.limit}` : t("topBar.unlimited")}`)
    .join(t("common.semicolon"));
  const text = head.unlimited ? t("topBar.usedUnlimited", { value1: head.used }) : `${head.label} ${head.used} / ${head.limit}`;
  const warn = !budget.exhausted && head.ratio !== null && head.ratio >= 0.8;
  return (
    <button
      type="button"
      onClick={(event) => ui.openSettings({ returnFocus: event.currentTarget })}
      title={t("topBar.openAutomationAndBudget", { value1: all })}
      aria-label={budget.exhausted ? t("topBar.budgetExhaustedOpenAutomationAndBudget", { value1: exhaustedText(budget) }) : t("topBar.budgetOpenAutomationAndBudget", { value1: text, value2: autonomy?.enabled ? t("topBar.automationEnabled") : "" })}
      className={`mr-1 flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-label tabular-nums transition-colors ${
        budget.exhausted
          ? "border-danger bg-danger text-white hover:bg-danger/90"
          : warn
            ? "border-attention-line bg-attention-soft text-attention hover:border-attention"
            : "border-line text-ink-2 hover:border-line-strong hover:text-ink"
      }`}
    >
      {budget.exhausted ? <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" /> : <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />}
      {budget.exhausted ? <b className="font-semibold">{t("autonomy.budgetExhausted")}</b> : <span>{t("secretaryDock.budget")}</span>}
      <span className={budget.exhausted ? "text-white/85" : ""}>{budget.exhausted ? exhaustedText(budget) : text}</span>
      {autonomy?.enabled && !budget.exhausted && <span className="rounded-full bg-intent-soft px-1.5 text-meta leading-[18px] text-intent">{t("keelTimeline.automation")}</span>}
    </button>
  );
}

export function TopBar({ canvas, empty }: { canvas: RefObject<CanvasApi | null>; empty: boolean }) {
  const ui = useUi();
  const connection = useSociety((s) => s.connection);
  const demo = useSociety((s) => s.demo);
  const sample = ui.view === "keel" && new URLSearchParams(window.location.search).get("keel") === "sample";
  const items = useSociety((s) => s.items);
  const intent = [...items.values()].find((item) => item.zone === "intent" && item.status === "active");
  const status = CONNECTION[connection];

  return (
    <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface/80 px-4 py-1.5 backdrop-blur-sm">
      <div className="flex min-w-48 flex-1 items-center gap-2.5">
        <span className="text-heading font-semibold tracking-tight">Keel</span>
        {(demo || LOOP_MOCK || sample) && (
          <span className="shrink-0 rounded-full border border-attention-line bg-attention-soft px-2 text-label font-medium leading-5 text-attention"
            title={LOOP_MOCK ? t("topBar.reloadToResetDemoData") : demo ? t("topBar.restartTheDemoServerToResetData") : t("topBar.thisViewUsesSampleDataActionsStillUpdate")}>
            {t("topBar.demoData")}
          </span>
        )}
        {intent && (
          <button
            type="button"
            onClick={(event) => ui.openItem(intent.id, { returnFocus: event.currentTarget })}
            className="min-w-0 truncate text-body text-ink-2 hover:text-ink"
            title={t("topBar.viewProjectGoal")}
          >
            {intent.title}
          </button>
        )}
      </div>

      <div className="ml-auto flex max-w-full flex-wrap items-center gap-1">
        <span className="mr-2 flex items-center gap-1.5 text-label text-ink-2" role="status" aria-live="polite">
          <span className={`size-1.5 rounded-full ${status.dot}`} aria-hidden="true" />
          {status.text}
        </span>
        <button
          type="button"
          className="btn h-8 min-h-0 px-2 font-medium"
          aria-label={t("topBar.switchLanguage")}
          title={t("topBar.switchLanguage")}
          onClick={() => setLanguage(getLanguage() === "zh" ? "en" : "zh")}
        >
          {t("topBar.otherLanguage")}
        </button>
        <BudgetPill />
        {connection === "live" && !empty && !sample && (
          <>
            <button type="button" className="btn h-8 min-h-0 px-2.5" onClick={(event) => ui.openGoal(event.currentTarget)}>
              {intent ? t("topBar.editProjectGoal") : t("projectGoal.setProjectGoal")}
            </button>
            <button type="button" className="btn mr-1 h-8 min-h-0 px-2.5" onClick={(event) => ui.openCreate({ returnFocus: event.currentTarget })}>
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
              {t("projectGoal.newTask")}
            </button>
          </>
        )}
        {!empty && ui.view === "canvas" && (
          <>
            <button type="button" className="icon-btn" aria-label={t("topBar.fitCanvas")} title={t("topBar.fitCanvas")} onClick={() => canvas.current?.overview()}>
              <Maximize size={16} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("topBar.resetLayout")}
              title={t("topBar.resetLayout")}
              onClick={() => canvas.current?.resetLayout()}
            >
              <RotateCcw size={16} strokeWidth={1.75} />
            </button>
          </>
        )}
        <div className="ml-1 flex rounded-[var(--radius-control)] border border-line p-0.5" role="group" aria-label={t("topBar.views")}>
          {(
            [
              ["canvas", t("topBar.canvas"), MapIcon],
              ["keel", PRODUCT_LABEL.roadmap, GitCommitHorizontal],
              ["list", t("topBar.list"), LayoutList],
            ] as const
          ).map(([value, label, Icon]) => (
            <button
              key={value}
              type="button"
              aria-pressed={ui.view === value}
              onClick={() => ui.setView(value)}
              className={`flex h-7 items-center gap-1 rounded-[6px] px-2 text-body ${
                ui.view === value ? "bg-ink/[0.07] text-ink" : "text-ink-3 hover:text-ink"
              }`}
            >
              <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      </div>
    </header>
  );
}
