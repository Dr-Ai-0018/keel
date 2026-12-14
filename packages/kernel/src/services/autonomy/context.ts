import type { DatabaseSync } from "node:sqlite";
import type { AutonomyConfig, BoardItem, ReviewPolicy } from "@keel/shared";
import type { BlackboardService } from "../blackboard.ts";
import type { BudgetService } from "../budget.ts";
import type { RuntimeService } from "../runtime.ts";
import type { WorktreeService } from "../worktree.ts";

export interface ItemPolicy {
  selfClaim: boolean;
  review: ReviewPolicy;
  reviewer?: string;
  useWorktree: boolean;
}

export interface AutonomyContext {
  readonly db: DatabaseSync;
  readonly board: BlackboardService;
  readonly runtime: RuntimeService;
  readonly budget: BudgetService;
  readonly worktree: WorktreeService;
  readonly config: AutonomyConfig;
  readonly disposed: boolean;
  random(): number;
  resumeReview(item: BoardItem): boolean;
  resumeBudgetRevisions(): void;
  requestTransferDecision(item: BoardItem, reason: string, hasSubmission: boolean): BoardItem;
  resolveItemAutonomy(item: BoardItem): ItemPolicy;
}
