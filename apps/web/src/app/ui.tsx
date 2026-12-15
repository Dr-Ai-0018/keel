import { createContext, useContext, useSyncExternalStore } from "react";

export type View = "canvas" | "keel" | "list";
export type ActivityTarget = { kind: "item" | "agent"; id: string };

export interface UiActions {
  view: View;
  setView(view: View): void;
  activityTarget: ActivityTarget | null;
  /** The card whose details panel is open, if any. */
  openedItem: string | null;
  openActivity(target: ActivityTarget | null): void;
  /** Whether the activity log at the bottom is unfolded; views make room for it. */
  activityOpen: boolean;
  setActivityOpen(open: boolean): void;
  /** Open the reading drawer for a board item (and fly to it on the canvas). */
  openItem(itemId: string, opts?: { returnFocus?: HTMLElement | null }): void;
  /** Open the member panel: bypass the secretary and talk to an agent directly. */
  openAgent(agentId: string, opts?: { returnFocus?: HTMLElement | null }): void;
  /** Fly to a divergence and dock the decision theater under it. */
  openTheater(divergenceId: string, opts?: { returnFocus?: HTMLElement | null }): void;
  /** Open the "new card" sheet. */
  openCreate(opts?: { returnFocus?: HTMLElement | null; parent?: string }): void;
  openGoal(returnFocus: HTMLElement): void;
  /** Open the project's autonomy and budget settings. */
  openSettings(opts?: { returnFocus?: HTMLElement | null }): void;
  /** Unfold the scheduling assistant, closing whatever panel covers it. */
  openAssistant(): void;
  /** Move the camera to an item without opening anything. */
  focusItem(itemId: string): void;
  /** The secretary dock element, used as the far end of attention pulses. */
  secretaryAnchor: React.RefObject<HTMLElement | null>;
}

export const UiContext = createContext<UiActions | null>(null);

export function useUi(): UiActions {
  const ui = useContext(UiContext);
  if (!ui) throw new Error("useUi must be used inside <UiContext>");
  return ui;
}

/** Same breakpoint as Tailwind's `md`: below it the workspace is laid out for a phone. */
const NARROW_QUERY = "(max-width: 767px)";

export function isNarrow(): boolean {
  return typeof window !== "undefined" && window.matchMedia(NARROW_QUERY).matches;
}

/** Whether the window is phone-width right now; follows resizes and rotation. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(NARROW_QUERY);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    isNarrow,
    () => false,
  );
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
