import { t, localized } from "../lib/i18n";
import { createContext, useContext } from "react";
import type { AgentDescriptor, BoardItem, SecretaryBriefing } from "@keel/shared";
import type { AgentRun } from "../store/society";
import type { LedgerRun } from "../store/loop-runs";

/** Participation depth, expressed through zoom. */
export type ZoomLevel = "overview" | "near" | "detail";

export function zoomLevelOf(zoom: number): ZoomLevel {
  if (zoom < 0.62) return "overview";
  if (zoom < 1.15) return "near";
  return "detail";
}

export const ZOOM_LEVEL_LABEL: Record<ZoomLevel, string> = localized(() => ({
  overview: t("scene.overviewProjectSummary"),
  near: t("scene.progressTaskStatus"),
  detail: t("scene.detailOutputsAndDiscussion"),
}));

export interface SceneContextValue {
  level: ZoomLevel;
  attention: Map<string, SecretaryBriefing>;
  agentsById: Map<string, AgentDescriptor>;
  running: Record<string, AgentRun>;
  items: Map<string, BoardItem>;
  /** Newest run per card (core loop). */
  latestRuns: Map<string, LedgerRun>;
  /** Runs waiting per member. */
  queues: Map<string, number>;
}

export const SceneContext = createContext<SceneContextValue | null>(null);

export function useScene(): SceneContextValue {
  const scene = useContext(SceneContext);
  if (!scene) throw new Error("useScene must be used inside <SceneContext>");
  return scene;
}

export type NodeData = { item: BoardItem };
