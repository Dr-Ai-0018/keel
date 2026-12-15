import { ReactFlowProvider } from "@xyflow/react";
import { AnimatePresence } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster } from "sonner";
import { t, useLanguage } from "../lib/i18n";
import { AgentPanel } from "../agents/AgentPanel";
import { SocietyCanvas, type CanvasApi } from "../canvas/SocietyCanvas";
import { ItemDrawer } from "../items/ItemDrawer";
import { KeelView } from "../keel/KeelView";
import { AutonomySheet } from "../loop/AutonomySheet";
import { CreateItemSheet } from "../loop/CreateItemSheet";
import { SecretaryDock } from "../secretary/SecretaryDock";
import { DecisionTheater } from "../sovereign/DecisionTheater";
import { society, useSociety } from "../store/society";
import { KeelTimeline } from "../timeline/KeelTimeline";
import { ListView } from "../views/ListView";
import { EmptyProject, ProjectGoalSheet } from "./ProjectGoal";
import { TopBar } from "./TopBar";
import { UiContext, isNarrow, type ActivityTarget, type UiActions, type View } from "./ui";

type Overlay =
  | { kind: "item"; id: string; returnFocus: HTMLElement | null }
  | { kind: "agent"; id: string; returnFocus: HTMLElement | null }
  | { kind: "theater"; id: string; returnFocus: HTMLElement | null }
  | { kind: "create"; id: string; parent?: string; returnFocus: HTMLElement | null }
  | { kind: "settings"; id: string; returnFocus: HTMLElement | null }
  | { kind: "goal"; id: string; returnFocus: HTMLElement }
  | null;

export function App() {
  useLanguage();
  useEffect(() => {
    society.start();
    return () => society.stop();
  }, []);

  const [view, setView] = useState<View>(() => {
    // ?keel=… opens straight into the keel view (sample data, demos, e2e).
    if (new URLSearchParams(window.location.search).has("keel")) return "keel";
    return isNarrow() ? "list" : "canvas";
  });
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [activityTarget, setActivityTarget] = useState<ActivityTarget | null>(null);
  const [assistantRequest, setAssistantRequest] = useState(0);
  const [activityOpen, setActivityOpen] = useState(false);
  const openedItem = overlay?.kind === "item" ? overlay.id : null;
  const sample = view === "keel" && new URLSearchParams(window.location.search).get("keel") === "sample";
  const empty = useSociety((state) => state.loaded && !state.demo && state.items.size === 0) && !sample;
  // Nothing loaded yet and the kernel cannot be reached: say so instead of an empty canvas.
  const loadFailed = useSociety((state) => !state.loaded && (state.error !== null || state.connection === "offline")) && !sample;
  const canvas = useRef<CanvasApi | null>(null);
  const secretaryAnchor = useRef<HTMLElement | null>(null);
  const onCanvasReady = useCallback((api: CanvasApi | null) => {
    canvas.current = api;
  }, []);

  const ui = useMemo<UiActions>(
    () => ({
      view,
      setView,
      activityTarget,
      openedItem,
      activityOpen,
      setActivityOpen,
      openActivity(target) {
        setOverlay(null);
        setActivityTarget(target);
        requestAnimationFrame(() => document.getElementById("activity-toggle")?.focus());
      },
      // Opening a panel leaves the canvas where the person put it; only "go to" actions move it.
      openItem(id, opts) {
        setOverlay({ kind: "item", id, returnFocus: opts?.returnFocus ?? null });
      },
      openAgent(id, opts) {
        setOverlay({ kind: "agent", id, returnFocus: opts?.returnFocus ?? null });
      },
      openTheater(id, opts) {
        setOverlay({ kind: "theater", id, returnFocus: opts?.returnFocus ?? null });
      },
      openCreate(opts) {
        setOverlay({ kind: "create", id: "create", parent: opts?.parent, returnFocus: opts?.returnFocus ?? null });
      },
      openGoal(returnFocus) {
        setOverlay({ kind: "goal", id: "goal", returnFocus });
      },
      openSettings(opts) {
        setOverlay({ kind: "settings", id: "settings", returnFocus: opts?.returnFocus ?? null });
      },
      openAssistant() {
        setOverlay(null);
        setAssistantRequest((n) => n + 1);
      },
      focusItem(id) {
        canvas.current?.flyTo(id);
      },
      secretaryAnchor,
    }),
    [view, activityTarget, openedItem, activityOpen],
  );

  const closeOverlay = useCallback(() => {
    if (!overlay) return;
    const { returnFocus, id } = overlay;
    setOverlay(null);
    // The opener may be gone (its row was handled); fall back to the card on the ground, so
    // focus never drops to <body>. A card taking keyboard focus pans the canvas to it, so only
    // a card already in view is used.
    requestAnimationFrame(() => {
      if (returnFocus?.isConnected) {
        returnFocus.focus();
        return;
      }
      const card = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
      const pane = card?.closest(".react-flow")?.getBoundingClientRect();
      const box = card?.getBoundingClientRect();
      const inView = !!pane && !!box && box.left >= pane.left && box.right <= pane.right && box.top >= pane.top && box.bottom <= pane.bottom;
      (inView ? card : document.getElementById("activity-toggle"))?.focus();
    });
  }, [overlay]);

  return (
    <UiContext.Provider value={ui}>
      <ReactFlowProvider>
        <div className="flex h-full flex-col">
          <TopBar canvas={canvas} empty={empty} />
          <main className="relative min-h-0 flex-1">
            {empty ? (
              <EmptyProject />
            ) : loadFailed ? (
              <LoadProblem />
            ) : view === "canvas" ? (
              <SocietyCanvas onReady={onCanvasReady} onOpenItem={(id, returnFocus) => ui.openItem(id, { returnFocus })} />
            ) : view === "keel" ? (
              <KeelView />
            ) : (
              <ListView />
            )}
            {!empty && <SecretaryDock hidden={overlay !== null} openRequest={assistantRequest} />}
            <AnimatePresence>
              {overlay?.kind === "goal" && <ProjectGoalSheet key="goal" onClose={closeOverlay} />}
              {overlay?.kind === "item" && <ItemDrawer key={`item:${overlay.id}`} itemId={overlay.id} onClose={closeOverlay} />}
              {overlay?.kind === "agent" && <AgentPanel key={`agent:${overlay.id}`} agentId={overlay.id} onClose={closeOverlay} />}
              {overlay?.kind === "create" && <CreateItemSheet key="create" defaultParent={overlay.parent} onClose={closeOverlay} />}
              {overlay?.kind === "settings" && <AutonomySheet key="settings" onClose={closeOverlay} />}
              {overlay?.kind === "theater" && (
                <DecisionTheater key={`theater:${overlay.id}`} divergenceId={overlay.id} onClose={closeOverlay} />
              )}
            </AnimatePresence>
          </main>
          {!empty && <KeelTimeline />}
        </div>
        <Toaster containerAriaLabel={t("app.notifications")} position="bottom-center" toastOptions={{ className: "font-sans" }} />
      </ReactFlowProvider>
    </UiContext.Provider>
  );
}

function LoadProblem() {
  const error = useSociety((state) => state.error);
  return (
    <section role="alert" aria-labelledby="load-problem" className="grid h-full place-items-center overflow-y-auto px-5 py-8 text-center">
      <div className="max-w-md">
        <h1 id="load-problem" className="text-title font-semibold">{t("app.loadFailed")}</h1>
        <p className="mt-2 text-body leading-6 text-ink-2">{t("app.loadFailedHint")}</p>
        {error && <p className="mt-2 break-words text-label text-ink-3">{error}</p>}
        <button type="button" className="btn mt-5" onClick={() => window.location.reload()}>
          {t("app.reloadPage")}
        </button>
      </div>
    </section>
  );
}
