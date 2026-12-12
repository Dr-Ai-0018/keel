import type { AgentDescriptor } from "@keel/shared";
import type { AutonomyContext } from "./context.ts";

export function availableMembers(context: AutonomyContext, members: AgentDescriptor[]): AgentDescriptor[] {
  const load = new Map<string, number>();
  for (const item of context.board.listItems({ zone: "tasks", status: "active" })) {
    if (item.owner) load.set(item.owner, (load.get(item.owner) ?? 0) + 1);
  }
  const limit = context.config.maxOpenCardsPerMember;
  const count = (member: AgentDescriptor) => load.get(member.id) ?? 0;
  return members
    .filter((member) => member.status === "idle" && !member.queueLength && (limit <= 0 || count(member) < limit))
    .sort((left, right) => (left.costTier ?? 2) - (right.costTier ?? 2) || count(left) - count(right));
}
