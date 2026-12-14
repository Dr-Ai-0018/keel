import { t, localized, getLanguage, setLanguage, useLanguage } from "../lib/i18n";
import { Menu } from "@base-ui/react/menu";
import { AlertTriangle, Gauge, GitCommitHorizontal, Languages, LayoutList, Map as MapIcon, Maximize, MoreHorizontal, Plus, RotateCcw, Target } from "lucide-react";
import { useRef, type RefObject } from "react";
import type { CanvasApi } from "../canvas/SocietyCanvas";
import { budgetHeadline, budgetLines, exhaustedText } from "../lib/autonomy";
import { PRODUCT_LABEL } from "../lib/labels";
import { LOOP_MOCK } from "../lib/transport";
import { useSociety, type ConnectionState } from "../store/society";
import { Chip } from "../ui/Chip";
import { useConfirm } from "../ui/ConfirmDialog";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Tip } from "./Tip";
import { useNarrow, useUi } from "./ui";

const CONNECTION: Record<ConnectionState, { dot: string; text: string }> = localized(() => ({
  connecting: { dot: "bg-ink-3", text: t("topBar.connectingToProject") },
  live: { dot: "bg-write", text: t("topBar.live") },
  reconnecting: { dot: "bg-attention keel-breathe", text: t("topBar.reconnectingUpdatesWillSyncAutomatically") },
  offline: { dot: "bg-danger", text: t("topBar.projectOffline") },
}));

/** What the budget control says, shared by the pill on wide screens and the "More" menu on phones. */
function useBudgetDisplay() {
  const support = useSociety((s) => s.autonomySupport);
  const budget = useSociety((s) => s.budget);
  const autonomy = useSociety((s) => s.autonomy);
  if (support === "no") return { kind: "unsupported" as const };
  if (!budget) return null;
  const head = budgetHeadline(budget);
  const all = budgetLines(budget)
    .map((l) => `${l.label} ${l.used}${l.limit ? ` / ${l.limit}` : t("topBar.unlimited")}`)
    .join(t("common.semicolon"));
  const text = head.unlimited ? t("topBar.usedUnlimited", { value1: head.used }) : `${head.label} ${head.used} / ${head.limit}`;
  const warn = !budget.exhausted && head.ratio !== null && head.ratio >= 0.8;
  const label = budget.exhausted
    ? t("topBar.budgetExhaustedOpenAutomationAndBudget", { value1: exhaustedText(budget) })
    : t("topBar.budgetOpenAutomationAndBudget", { value1: text, value2: autonomy?.enabled ? t("topBar.automationEnabled") : "" });
  return { kind: "budget" as const, budget, autonomy, all, text, warn, label };
}

/**
 * Always on: "已用 / 上限" for the limit closest to running out, and the way into the autonomy settings.
 * Out of budget it turns red and says so; unavailable controls are disabled.
 */
function BudgetPill() {
  const ui = useUi();
  const display = useBudgetDisplay();
  if (!display) return null;
  if (display.kind === "unsupported") {
    return (
      <Tip content={t("topBar.automationAndBudgetSettingsAreUnavailableOnThis")} side="bottom">
        <span className="inline-flex">
          <button type="button" disabled className="status-entry text-ink-3" aria-label={t("topBar.automationAndBudget", { value1: t("api.unavailable") })}>
            <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />
            {t("topBar.budget")}{t("api.unavailable")}
          </button>
        </span>
      </Tip>
    );
  }
  const { budget, autonomy, all, text, warn, label } = display;
  // A state with a way into its settings: icon and words, no frame. Red when spent; amber when close
  // to the limit, since that is the point you need to look.
  return (
    <Tip content={t("topBar.openAutomationAndBudget", { value1: all })} side="bottom">
      <button
        type="button"
        data-budget
        onClick={(event) => ui.openSettings({ returnFocus: event.currentTarget })}
        aria-label={label}
        className={`status-entry ${budget.exhausted ? "font-medium text-danger" : warn ? "text-attention" : ""}`}
      >
        {budget.exhausted ? <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" /> : <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />}
        <span>{budget.exhausted ? `${t("autonomy.budgetExhausted")} · ${exhaustedText(budget)}` : text}</span>
        {autonomy?.enabled && !budget.exhausted && <Chip tone="intent">{t("keelTimeline.automation")}</Chip>}
      </button>
    </Tip>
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
  const canEdit = connection === "live" && !empty && !sample;
  const onCanvas = !empty && ui.view === "canvas";
  const narrow = useNarrow();
  const goalLabel = intent ? t("topBar.editProjectGoal") : t("projectGoal.setProjectGoal");
  const language = useLanguage();
  const switchLanguage = () => setLanguage(getLanguage() === "zh" ? "en" : "zh");
  const [confirm, confirmDialog] = useConfirm();
  // Hand-placed cards are lost on reset, so ask first; with nothing moved there is nothing to lose.
  const resetLayout = async () => {
    const api = canvas.current;
    if (!api) return;
    if (api.hasManualLayout()) {
      const ok = await confirm({
        title: t("topBar.resetLayoutConfirmTitle"),
        description: t("topBar.resetLayoutConfirmBody"),
        confirmLabel: t("topBar.resetLayout"),
        cancelLabel: t("topBar.keepLayout"),
      });
      if (!ok) return;
    }
    canvas.current?.resetLayout();
  };

  return (
    <header className="flex min-h-12 shrink-0 items-center gap-x-3 gap-y-1 border-b border-line bg-surface/80 px-4 py-1.5 backdrop-blur-sm max-md:gap-x-2 max-md:px-3 md:flex-wrap">
      <div className="flex min-w-0 flex-1 items-center gap-2.5 max-md:gap-2 md:min-w-48">
        <span className="text-heading font-semibold tracking-tight">Keel</span>
        {(demo || LOOP_MOCK || sample) && (
          <Tip content={LOOP_MOCK ? t("topBar.reloadToResetDemoData") : demo ? t("topBar.restartTheDemoServerToResetData") : t("topBar.thisViewUsesSampleDataActionsStillUpdate")} side="bottom">
            <span className="chip chip-neutral" data-demo-badge>
              {t("topBar.demoData")}
            </span>
          </Tip>
        )}
        {intent && (
          <Tip content={t("topBar.viewProjectGoal")} side="bottom">
            <button
              type="button"
              onClick={(event) => ui.openItem(intent.id, { returnFocus: event.currentTarget })}
              className="min-w-0 truncate text-body text-ink-2 hover:text-ink"
            >
              {intent.title}
            </button>
          </Tip>
        )}
      </div>

      {/*
        Right side, in groups split by space rather than frames: states (live, budget), then actions
        (secondary, then the primary), then quiet icon buttons, then switches (view, language).
        The canvas-only icons stay in place, disabled, in the other views so nothing shifts.
      */}
      <div className="ml-auto flex shrink-0 items-center gap-4 max-md:gap-1 md:max-w-full md:flex-wrap md:gap-y-1">
        {confirmDialog}
        <div className="flex items-center gap-0.5" data-group="status">
          {/* On phones only the dot shows, so the words come up on hover. */}
          <Tip content={narrow ? status.text : null} side="bottom">
            <span className="status-entry max-md:px-1" role="status" aria-live="polite">
              <span className={`size-1.5 rounded-full ${status.dot}`} aria-hidden="true" />
              <span className="max-md:sr-only">{status.text}</span>
            </span>
          </Tip>
          <span className="contents max-md:hidden">
            <BudgetPill />
          </span>
        </div>
        {/* Wide screens: every action in the bar. Phones: the same actions behind "More". */}
        {canEdit && (
          <div className="flex items-center gap-2 max-md:hidden" data-group="actions">
            <button type="button" className="btn" onClick={(event) => ui.openGoal(event.currentTarget)}>
              {goalLabel}
            </button>
            <button type="button" className="btn btn-primary" onClick={(event) => ui.openCreate({ returnFocus: event.currentTarget })}>
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
              {t("projectGoal.newTask")}
            </button>
          </div>
        )}
        <div className="flex items-center gap-0.5 max-md:hidden" data-group="tools">
          <Tip content={onCanvas ? t("topBar.fitCanvas") : null} side="bottom">
            <button type="button" className="btn btn-quiet btn-icon" disabled={!onCanvas} aria-label={t("topBar.fitCanvas")} onClick={() => canvas.current?.overview()}>
              <Maximize size={16} strokeWidth={1.75} />
            </button>
          </Tip>
          <Tip content={onCanvas ? t("topBar.resetLayout") : null} side="bottom">
            <button type="button" className="btn btn-quiet btn-icon" disabled={!onCanvas} aria-label={t("topBar.resetLayout")} onClick={() => void resetLayout()}>
              <RotateCcw size={16} strokeWidth={1.75} />
            </button>
          </Tip>
        </div>
        <div className="flex items-center gap-2" data-group="switches">
          <SegmentedControl
            aria-label={t("topBar.views")}
            value={ui.view}
            onChange={ui.setView}
            segments={(
              [
                ["canvas", t("topBar.canvas"), MapIcon],
                ["keel", PRODUCT_LABEL.roadmap, GitCommitHorizontal],
                ["list", t("topBar.list"), LayoutList],
              ] as const
            ).map(([value, label, Icon]) => ({
              value,
              icon: <Icon size={14} strokeWidth={1.75} aria-hidden="true" />,
              label: <span className="max-md:sr-only">{label}</span>,
              // On phones only the icon shows, so name it on hover; on wide screens the word is already there.
              wrap: narrow ? (button) => <Tip content={label} side="bottom">{button as React.ReactElement}</Tip> : undefined,
            }))}
          />
          <span className="max-md:hidden">
            <SegmentedControl
              aria-label={t("topBar.language")}
              value={language}
              onChange={setLanguage}
              segments={[
                { value: "zh", label: "中", ariaLabel: "中文" },
                { value: "en", label: "EN", ariaLabel: "English" },
              ]}
            />
          </span>
        </div>
        <MoreMenu
          canvas={canvas}
          canEdit={canEdit}
          onCanvas={onCanvas}
          goalLabel={goalLabel}
          onSwitchLanguage={switchLanguage}
          onResetLayout={() => void resetLayout()}
        />
      </div>
    </header>
  );
}

const MENU_ITEM =
  "flex w-full cursor-default items-center gap-2.5 rounded-[6px] px-2.5 py-2 text-left text-body text-ink outline-none data-[disabled]:text-ink-3 data-[highlighted]:bg-ink/[0.06]";

/** Phones only: the bar's actions in one menu, so the bar stays a single row. */
function MoreMenu({
  canvas,
  canEdit,
  onCanvas,
  goalLabel,
  onSwitchLanguage,
  onResetLayout,
}: {
  canvas: RefObject<CanvasApi | null>;
  canEdit: boolean;
  onCanvas: boolean;
  goalLabel: string;
  onSwitchLanguage: () => void;
  onResetLayout: () => void;
}) {
  const ui = useUi();
  const budget = useBudgetDisplay();
  const trigger = useRef<HTMLButtonElement>(null);
  const exhausted = budget?.kind === "budget" && budget.budget.exhausted;
  const warn = budget?.kind === "budget" && budget.warn;
  return (
    <Menu.Root>
      <Menu.Trigger
        ref={trigger}
        className="btn btn-quiet btn-icon relative md:hidden"
        aria-label={exhausted ? `${t("topBar.more")}${t("common.separator")}${budget.label}` : t("topBar.more")}
      >
        <MoreHorizontal size={18} strokeWidth={1.75} aria-hidden="true" />
        {(exhausted || warn) && (
          <span aria-hidden="true" className={`absolute top-1 right-1 size-2 rounded-full border border-surface ${exhausted ? "bg-danger" : "bg-attention"}`} />
        )}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="end" sideOffset={6} className="z-50">
          <Menu.Popup className="panel min-w-56 max-w-[calc(100vw-24px)] p-1 shadow-[var(--shadow-float)] outline-none">
            <Menu.Item className={MENU_ITEM} onClick={onSwitchLanguage}>
              <Languages size={15} strokeWidth={1.75} aria-hidden="true" />
              {t("topBar.switchLanguage")}
            </Menu.Item>
            {budget?.kind === "unsupported" && (
              <Menu.Item className={MENU_ITEM} disabled>
                <Gauge size={15} strokeWidth={1.75} aria-hidden="true" />
                {t("topBar.budget")}
                {t("api.unavailable")}
              </Menu.Item>
            )}
            {budget?.kind === "budget" && (
              <Menu.Item
                className={`${MENU_ITEM} ${exhausted ? "text-danger" : warn ? "text-attention" : ""}`}
                aria-label={budget.label}
                onClick={() => ui.openSettings({ returnFocus: trigger.current })}
              >
                {exhausted ? <AlertTriangle size={15} strokeWidth={2} aria-hidden="true" /> : <Gauge size={15} strokeWidth={1.75} aria-hidden="true" />}
                <span className="min-w-0 truncate tabular-nums">
                  {exhausted ? `${t("autonomy.budgetExhausted")} · ${exhaustedText(budget.budget)}` : `${t("secretaryDock.budget")} ${budget.text}`}
                </span>
              </Menu.Item>
            )}
            {canEdit && (
              <>
                <Menu.Item className={MENU_ITEM} onClick={() => trigger.current && ui.openGoal(trigger.current)}>
                  <Target size={15} strokeWidth={1.75} aria-hidden="true" />
                  {goalLabel}
                </Menu.Item>
                <Menu.Item className={MENU_ITEM} onClick={() => ui.openCreate({ returnFocus: trigger.current })}>
                  <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
                  {t("projectGoal.newTask")}
                </Menu.Item>
              </>
            )}
            {onCanvas && (
              <>
                <Menu.Separator className="my-1 h-px bg-line" />
                <Menu.Item className={MENU_ITEM} onClick={() => canvas.current?.overview()}>
                  <Maximize size={15} strokeWidth={1.75} aria-hidden="true" />
                  {t("topBar.fitCanvas")}
                </Menu.Item>
                <Menu.Item className={MENU_ITEM} onClick={onResetLayout}>
                  <RotateCcw size={15} strokeWidth={1.75} aria-hidden="true" />
                  {t("topBar.resetLayout")}
                </Menu.Item>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
