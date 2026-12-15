import { t, localized } from "../lib/i18n";
import { createContext, useContext } from "react";
import type { AgentDescriptor, BoardItem, SecretaryBriefing } from "@keel/shared";
import type { AgentRun } from "../store/society";
import type { LedgerRun } from "../store/loop-runs";
import type { NeedsTone } from "../loop/needs-you";
import type { TaskStage } from "../loop/stages";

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

/** The task area at a glance, for the goal card. */
export interface TaskProgress {
  done: number;
  total: number;
  inProgress: number;
  /** Stuck cards, nearest the goal first. */
  blocked: string[];
  /** Cards with something waiting on you, nearest the goal first. */
  waiting: string[];
  /** Everything waiting on you, the same count the assistant shows. */
  needsYou: number;
}

export interface SceneContextValue {
  level: ZoomLevel;
  attention: Map<string, SecretaryBriefing>;
  /** Cards with something waiting on you, and whether it is stuck (red) or just waiting. */
  needs: Map<string, NeedsTone>;
  /** Where each task stands; the first view frames by it. */
  stages: Map<string, TaskStage>;
  /** Stuck cards and why, in the member's words; empty when nobody said. */
  blockedReasons: Map<string, string>;
  progress: TaskProgress;
  agentsById: Map<string, AgentDescriptor>;
  running: Record<string, AgentRun>;
  items: Map<string, BoardItem>;
  /** Newest run per card (core loop). */
  latestRuns: Map<string, LedgerRun>;
  /** Runs waiting per member. */
  queues: Map<string, number>;
  /** How many members sit in each card's bottom row, so the card keeps that room clear. */
  seats: Map<string, number>;
}

export const SceneContext = createContext<SceneContextValue | null>(null);

export function useScene(): SceneContextValue {
  const scene = useContext(SceneContext);
  if (!scene) throw new Error("useScene must be used inside <SceneContext>");
  return scene;
}

export type NodeData = { item: BoardItem };
