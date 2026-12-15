import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { SKULL, type KeelLayout } from "./layout";

const FIT_MIN = 0.6;
interface Camera { x: number; y: number; k: number }

export function useRoadmapCamera(layout: KeelLayout, focusId: string, look: string) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [cam, setCam] = useState<Camera>({ x: 40, y: 300, k: 1 });
  const fit = useCallback((l: KeelLayout) => {
    const el = stageRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const { minX, maxX, minY, maxY } = l.bounds;
    // The whole level if it fits at a readable size; otherwise read "now" at full size
    // and leave the rest of the dragon to a drag.
    const whole = Math.min((h - 40) / (maxY - minY), (w - 48) / (maxX - minX));
    let k: number;
    let x: number;
    if (whole >= 0.8) {
      k = Math.min(1, whole);
      x = 24 + (w - 48 - (maxX - minX) * k) / 2 - minX * k;
    } else {
      // "Now" — from a little of the walked body to past the skull — should sit left of the
      // rail: shrink below full size if that is what it takes, but not below a readable size.
      // When even that is too wide, "now" starts at the left and the head may leave the frame.
      const from = l.now - 90;
      const to = Math.min(maxX, (Number.isNaN(l.head) ? l.now : l.head) + SKULL + 40);
      k = Math.max(FIT_MIN, Math.min(1, (h - 40) / (maxY - minY), (w - 48) / Math.max(1, to - from)));
      x = 24 - from * k;
      // A stage capsule is shown whole or not at all, never cut at the left edge: bring it in
      // when "now" still fits, otherwise push it out.
      const cut = l.stages.find((s) => x + s.x * k < 0 && x + (s.x + s.width) * k > 0);
      if (cut) {
        const showWhole = 24 - (x + cut.x * k);
        x += x + showWhole + to * k <= w - 24 ? showWhole : -(x + (cut.x + cut.width) * k) - 8;
      }
    }
    const y = h / 2 - ((minY + maxY) / 2) * k;
    setCam({ x, y, k });
  }, []);
  // Re-frame when the level changes, not on every live update — but a frame taken while the
  // board was still empty (before the first fetch) does not count.
  const framedFor = useRef<string | null>(null);
  // (An empty board still draws one bare "当前任务" stage, so count what hangs on the spine.)
  const filled = layout.stages.length > 1 || layout.lanes.length + layout.vertebrae.length > 0;
  const frameKey = `${focusId}|${filled ? "full" : "empty"}`;
  useLayoutEffect(() => {
    if (look !== "structure") {
      framedFor.current = null;
      return;
    }
    if (framedFor.current === frameKey) return;
    framedFor.current = frameKey;
    fit(layout);
  }, [frameKey, layout, fit, look]);

  const drag = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (look !== "structure" || (e.target as HTMLElement).closest("button,a,input,[role=button]")) return;
    drag.current = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    setCam((c) => ({ ...c, x: d.cx + e.clientX - d.x, y: d.cy + e.clientY - d.y }));
  };
  const onPointerUp = () => {
    drag.current = null;
  };
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.dataset.look !== "structure") return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        setCam((c) => {
          const k = Math.min(1.6, Math.max(0.45, c.k * Math.exp(-e.deltaY * 0.0025)));
          return { k, x: px - ((px - c.x) / c.k) * k, y: py - ((py - c.y) / c.k) * k };
        });
      } else {
        const dx = e.shiftKey ? e.deltaY : e.deltaX;
        const dy = e.shiftKey ? 0 : e.deltaY;
        setCam((c) => ({ ...c, x: c.x - dx, y: c.y - dy }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return { stageRef, cam, setCam, fit, onPointerDown, onPointerMove, onPointerUp };
}
