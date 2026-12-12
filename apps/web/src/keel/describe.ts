import { actorName } from "../lib/labels";
import type { KeelNode } from "./model";

const STATE_WORD = { todo: "待认领", claimed: "已认领", running: "进行中", review: "待审核", done: "完成", abandoned: "已放弃" } as const;

/** One short line: who holds it and how far along it is. */
export function describeNode(node: KeelNode): string {
  const who = node.owner ? (node.ownerLabel ?? actorName(node.owner)) : "";
  const progress = node.children.length > 0 ? `${node.children.filter((c) => c.state === "done").length}/${node.children.length}` : "";
  if (node.state === "todo") return progress ? `待认领 · ${progress}` : "待认领";
  if (node.state === "done") return who || "完成";
  if (node.state === "abandoned") return "已放弃";
  if (node.state === "review" && !progress) return [who, STATE_WORD.review].filter(Boolean).join(" · ");
  return [who, progress || STATE_WORD[node.state]].filter(Boolean).join(" · ");
}
