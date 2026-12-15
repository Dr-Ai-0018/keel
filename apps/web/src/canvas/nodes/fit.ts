import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How far a card has to cut back to stay within `room` (its place in the grid), from 0 (show
 * everything) up to `steps`. The card decides what each step leaves out. Whenever `content`
 * changes it starts again from everything, and steps down before the browser paints.
 */
export function useFit(card: RefObject<HTMLElement | null>, room: number, steps: number, content: string): number {
  const [fit, setFit] = useState({ content, step: 0 });
  const step = fit.content === content ? fit.step : 0;
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    // offsetHeight is the card's own height, untouched by the canvas zoom.
    if (step < steps && el.offsetHeight > room) setFit({ content, step: step + 1 });
    else if (fit.content !== content) setFit({ content, step });
  });
  return step;
}
