import type { RefObject } from "react";
import { PRODUCT_LABEL } from "../lib/labels";
import { AlertTriangle, Gauge, GitCommitHorizontal, LayoutList, Map as MapIcon, Maximize, Plus, RotateCcw } from "lucide-react";
import { UNSUPPORTED_HINT } from "../lib/api";
import { budgetHeadline, budgetLines, exhaustedText } from "../lib/autonomy";
import { LOOP_MOCK } from "../lib/transport";
import { useSociety, type ConnectionState } from "../store/society";
import type { CanvasApi } from "../canvas/SocietyCanvas";
import { useUi } from "./ui";

const CONNECTION: Record<ConnectionState, { dot: string; text: string }> = {
  connecting: { dot: "bg-ink-3", text: "连接内核中" },
  live: { dot: "bg-write", text: "实时" },
  reconnecting: { dot: "bg-attention keel-breathe", text: "重连中，稍后自动补齐" },
  offline: { dot: "bg-danger", text: "内核离线" },
};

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
      <button type="button" disabled className="mr-1 flex h-8 items-center gap-1.5 rounded-full border border-dashed border-line-strong px-2.5 text-[12px] text-ink-3" title="当前连接不支持自治与预算设置" aria-label={`自治与预算：${UNSUPPORTED_HINT}`}>
        <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />
        预算 · {UNSUPPORTED_HINT}
      </button>
    );
  }
  if (!budget) return null;
  const head = budgetHeadline(budget);
  const all = budgetLines(budget)
    .map((l) => `${l.label} ${l.used}${l.limit ? ` / ${l.limit}` : "（不限）"}`)
    .join("；");
  const text = head.unlimited ? `已用 ${head.used} · 不限` : `${head.label} ${head.used} / ${head.limit}`;
  const warn = !budget.exhausted && head.ratio !== null && head.ratio >= 0.8;
  return (
    <button
      type="button"
      onClick={(event) => ui.openSettings({ returnFocus: event.currentTarget })}
      title={`${all}。点开设置自治与预算`}
      aria-label={budget.exhausted ? `预算已用完：${exhaustedText(budget)}。打开自治与预算` : `预算 ${text}${autonomy?.enabled ? "，自治已开" : ""}。打开自治与预算`}
      className={`mr-1 flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12px] tabular-nums transition-colors ${
        budget.exhausted
          ? "border-danger bg-danger text-white hover:bg-danger/90"
          : warn
            ? "border-attention-line bg-attention-soft text-attention hover:border-attention"
            : "border-line text-ink-2 hover:border-line-strong hover:text-ink"
      }`}
    >
      {budget.exhausted ? <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" /> : <Gauge size={14} strokeWidth={1.75} aria-hidden="true" />}
      {budget.exhausted ? <b className="font-semibold">预算已用完</b> : <span>预算</span>}
      <span className={budget.exhausted ? "text-white/85" : ""}>{budget.exhausted ? exhaustedText(budget) : text}</span>
      {autonomy?.enabled && !budget.exhausted && <span className="rounded-full bg-intent-soft px-1.5 text-[11px] leading-[18px] text-intent">自治</span>}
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
        <span className="text-[15px] font-semibold tracking-tight">Keel</span>
        {(demo || LOOP_MOCK || sample) && (
          <span className="shrink-0 rounded-full border border-attention-line bg-attention-soft px-2 text-[12px] font-medium leading-5 text-attention"
            title={LOOP_MOCK ? "刷新页面后重置演示数据" : demo ? "重启演示内核后重置数据" : "当前视图展示示例，操作仍会写入已连接的项目"}>
            演示数据
          </span>
        )}
        {intent && (
          <button
            type="button"
            onClick={(event) => ui.openItem(intent.id, { returnFocus: event.currentTarget })}
            className="min-w-0 truncate text-[13px] text-ink-2 hover:text-ink"
            title="查看项目目标"
          >
            {intent.title}
          </button>
        )}
      </div>

      <div className="ml-auto flex max-w-full flex-wrap items-center gap-1">
        <span className="mr-2 flex items-center gap-1.5 text-[12px] text-ink-2" role="status" aria-live="polite">
          <span className={`size-1.5 rounded-full ${status.dot}`} aria-hidden="true" />
          {status.text}
        </span>
        <BudgetPill />
        {connection === "live" && !empty && !sample && (
          <>
            <button type="button" className="btn h-8 min-h-0 px-2.5" onClick={(event) => ui.openGoal(event.currentTarget)}>
              {intent ? "修改项目目标" : "设置项目目标"}
            </button>
            <button type="button" className="btn mr-1 h-8 min-h-0 px-2.5" onClick={(event) => ui.openCreate({ returnFocus: event.currentTarget })}>
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
              新建任务
            </button>
          </>
        )}
        {!empty && ui.view === "canvas" && (
          <>
            <button type="button" className="icon-btn" aria-label="回到全景" title="回到全景" onClick={() => canvas.current?.overview()}>
              <Maximize size={16} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="恢复自动布局"
              title="恢复自动布局"
              onClick={() => canvas.current?.resetLayout()}
            >
              <RotateCcw size={16} strokeWidth={1.75} />
            </button>
          </>
        )}
        <div className="ml-1 flex rounded-[var(--radius-control)] border border-line p-0.5" role="group" aria-label="视图">
          {(
            [
              ["canvas", "画布", MapIcon],
              ["keel", PRODUCT_LABEL.roadmap, GitCommitHorizontal],
              ["list", "列表", LayoutList],
            ] as const
          ).map(([value, label, Icon]) => (
            <button
              key={value}
              type="button"
              aria-pressed={ui.view === value}
              onClick={() => ui.setView(value)}
              className={`flex h-7 items-center gap-1 rounded-[6px] px-2 text-[12.5px] ${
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
