import { formatNumber, t } from "../lib/i18n";
import type { LedgerEvent } from "@keel/shared";
import { Pause, Play, Radio } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { describeEvent } from "../lib/labels";
import { useSociety } from "../store/society";

const BUCKETS = 64;
const PLAY_MS = 9000;

/**
 * Replay: the append-only ledger makes any moment recoverable. Dragging the handle
 * rebuilds the keel as it stood after that event; "回到现在" returns to live.
 */
export function ReplayBar({
  hidden = false,
  disabled,
  history,
  loading,
  lastSeq,
  value,
  onActivate,
  onSeek,
}: {
  hidden?: boolean;
  disabled: boolean;
  history: LedgerEvent[] | null;
  loading: boolean;
  lastSeq: number;
  value: number | null;
  onActivate(): void;
  onSeek(seq: number | null): void;
}) {
  const items = useSociety((s) => s.items);
  const agents = useSociety((s) => s.agents);
  const [playing, setPlaying] = useState(false);
  const first = history?.[0]?.seq ?? 1;
  const last = Math.max(lastSeq, history?.at(-1)?.seq ?? 0, first);

  const bars = useMemo(() => {
    if (!history || history.length === 0) return [];
    const counts = new Array<number>(BUCKETS).fill(0);
    const span = Math.max(1, last - first + 1);
    for (const e of history) {
      if (e.kind === "run.output") continue;
      counts[Math.min(BUCKETS - 1, Math.floor(((e.seq - first) / span) * BUCKETS))]! += 1;
    }
    const max = Math.max(1, ...counts);
    return counts.map((c) => c / max);
  }, [history, first, last]);

  // Play from the start (or from where the handle is) to now.
  const raf = useRef<number | null>(null);
  useEffect(() => {
    if (!playing || !history) return;
    const from = value ?? first;
    const started = performance.now() - ((from - first) / Math.max(1, last - first)) * PLAY_MS;
    const tick = (now: number) => {
      const p = Math.min(1, (now - started) / PLAY_MS);
      const seq = Math.round(first + p * (last - first));
      if (p >= 1) {
        setPlaying(false);
        onSeek(null);
        return;
      }
      onSeek(seq);
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, history]);

  const at = value === null ? null : (history?.findLast((e) => e.seq <= value) ?? null);
  const position = value === null ? 1 : (value - first) / Math.max(1, last - first);

  if (hidden) return null;
  if (disabled) {
    return (
      <footer className="col-span-full flex min-h-11 shrink-0 items-center gap-3 border-t border-line bg-surface px-4 py-1 text-body text-ink-3">
        <span className="grid size-[26px] place-items-center rounded-full bg-ink/10 text-ink-3" aria-hidden="true">
          <Play size={11} strokeWidth={2.4} />
        </span>
        <b className="font-medium text-ink-2">{t("roadmapNodes.replay")}</b>
        {t("replayBar.sampleDataHasNoActivityHistoryReplayIs")}
      </footer>
    );
  }

  return (
    <footer
      className="col-span-full flex h-11 shrink-0 items-center gap-3 border-t border-line bg-surface px-4"
      onPointerEnter={onActivate}
      onFocusCapture={onActivate}
      aria-label={t("roadmapNodes.replay")}
    >
      <button
        type="button"
        className="grid size-[26px] shrink-0 place-items-center rounded-full bg-ink text-white disabled:opacity-40"
        disabled={!history}
        aria-label={playing ? t("replayBar.pauseReplay") : t("replayBar.replayFromStart")}
        onClick={() => {
          if (!playing && value === null) onSeek(first);
          setPlaying((p) => !p);
        }}
      >
        {playing ? <Pause size={11} strokeWidth={2.4} /> : <Play size={11} strokeWidth={2.4} />}
      </button>
      <b className="shrink-0 text-body font-medium">{t("roadmapNodes.replay")}</b>

      <div className="relative h-6 min-w-0 flex-1">
        <div className="absolute inset-0 flex items-end gap-[2px]" aria-hidden="true">
          {bars.length === 0
            ? Array.from({ length: BUCKETS }, (_, i) => <i key={i} className="h-[3px] flex-1 rounded-[1.5px] bg-line" />)
            : bars.map((b, i) => (
                <i
                  key={i}
                  className="flex-1 rounded-[1.5px]"
                  style={{
                    height: `${Math.max(3, b * 24)}px`,
                    background: i / BUCKETS <= position ? "var(--color-replay-marker)" : "var(--color-line)",
                  }}
                />
              ))}
        </div>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-1.5 -bottom-1.5 w-0.5 bg-intent"
          style={{ left: `calc(${position * 100}% - 1px)` }}
        />
        <input
          type="range"
          className="keel-scrub absolute inset-0 h-full w-full cursor-ew-resize opacity-0"
          min={first}
          max={last}
          step={1}
          value={value ?? last}
          disabled={!history}
          aria-label={t("replayBar.dragToExploreHistory")}
          aria-valuetext={value === null ? t("roadmapNodes.now") : t("replayBar.event", { value1: value })}
          onPointerDown={onActivate}
          onChange={(e) => {
            setPlaying(false);
            const seq = Number(e.target.value);
            onSeek(seq >= last ? null : seq);
          }}
        />
      </div>

      <p className="max-md:sr-only w-[min(340px,30vw)] shrink-0 truncate text-label text-ink-3" aria-live="polite">
        {loading
          ? t("replayBar.loadingActivity")
          : value === null
            ? t("replayBar.dragTheTimelineToExplorePastTaskAnd")
            : at
              ? `#${formatNumber(at.seq)} · ${describeEvent(at, items, agents)}`
              : `#${formatNumber(value)}`}
      </p>
      <button
        type="button"
        className="btn shrink-0 disabled:opacity-40"
        disabled={value === null}
        onClick={() => {
          setPlaying(false);
          onSeek(null);
        }}
      >
        <Radio size={13} strokeWidth={1.75} aria-hidden="true" />
        {t("replayBar.returnToLive")}
      </button>
    </footer>
  );
}
