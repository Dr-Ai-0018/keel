import { formatNumber, t, localized } from "../lib/i18n";
import { actorName } from "../lib/labels";
import type { KeelNode } from "./model";

const STATE_WORD = localized(() => ({ todo: t("status.unassigned"), claimed: t("describe.assigned"), running: t("keelRail.inProgress"), review: t("labels.pendingReview"), done: t("describe.done"), abandoned: t("describe.abandoned") } as const));

/** One short line: who holds it and how far along it is. */
export function describeNode(node: KeelNode): string {
  const who = node.owner ? (node.ownerLabel ?? actorName(node.owner)) : "";
  const progress = node.children.length > 0 ? `${formatNumber(node.children.filter((c) => c.state === "done").length)}/${formatNumber(node.children.length)}` : "";
  if (node.state === "todo") return progress ? t("describe.unassigned", { value1: progress }) : t("status.unassigned");
  if (node.state === "done") return who || t("describe.done");
  if (node.state === "abandoned") return t("describe.abandoned");
  if (node.state === "review" && !progress) return [who, STATE_WORD.review].filter(Boolean).join(" · ");
  return [who, progress || STATE_WORD[node.state]].filter(Boolean).join(" · ");
}
