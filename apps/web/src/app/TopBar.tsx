import type { RefObject } from "react";
import { GitCommitHorizontal, LayoutList, Map as MapIcon, Maximize, Plus, RotateCcw } from "lucide-react";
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

export function TopBar({ canvas }: { canvas: RefObject<CanvasApi | null> }) {
  const ui = useUi();
  const connection = useSociety((s) => s.connection);
  const items = useSociety((s) => s.items);
  const intent = [...items.values()].find((item) => item.zone === "intent" && item.status === "active");
  const status = CONNECTION[connection];

  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface/80 px-4 backdrop-blur-sm">
      <div className="flex min-w-0 items-baseline gap-2.5">
        <span className="text-[15px] font-semibold tracking-tight">Keel</span>
        {intent && (
          <button
            type="button"
            onClick={(event) => ui.openItem(intent.id, { returnFocus: event.currentTarget })}
            className="min-w-0 truncate text-[13px] text-ink-2 hover:text-ink"
            title="查看原始构想"
          >
            {intent.title}
          </button>
        )}
      </div>

      <div className="ml-auto flex items-center gap-1">
        {LOOP_MOCK && (
          <span className="mr-1 rounded-full bg-attention-soft px-2 text-[11.5px] leading-[20px] font-medium text-attention" title="网页内的模拟内核，数据刷新即丢；去掉地址里的 ?loop=mock 回到真实内核">
            模拟内核
          </span>
        )}
        <span className="mr-2 flex items-center gap-1.5 text-[12px] text-ink-2" role="status" aria-live="polite">
          <span className={`size-1.5 rounded-full ${status.dot}`} aria-hidden="true" />
          {status.text}
        </span>
        <button type="button" className="btn mr-1 h-8 min-h-0 px-2.5" onClick={(event) => ui.openCreate({ returnFocus: event.currentTarget })}>
          <Plus size={15} strokeWidth={2} aria-hidden="true" />
          建卡
        </button>
        {ui.view === "canvas" && (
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
              ["keel", "龙骨", GitCommitHorizontal],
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
