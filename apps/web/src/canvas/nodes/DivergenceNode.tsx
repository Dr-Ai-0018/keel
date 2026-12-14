import { t } from "../../lib/i18n";
import type { DivergencePayload } from "@keel/shared";
import type { Node, NodeProps } from "@xyflow/react";
import { GitFork, Scale } from "lucide-react";
import { memo } from "react";
import { Tip } from "../../app/Tip";
import { useUi } from "../../app/ui";
import { PRODUCT_LABEL, SOVEREIGN_LABEL, actorName, agentInitials } from "../../lib/labels";
import { DIVERGENCE_W } from "../layout";
import { useScene, type NodeData } from "../scene";
import { Beacon, Chip, SideHandles } from "./parts";

export type DivergenceNodeType = Node<NodeData, "divergence">;

function DivergenceNodeImpl({ data, selected }: NodeProps<DivergenceNodeType>) {
  const item = data.item as NodeData["item"] & { payload: DivergencePayload };
  const { level, attention, agentsById } = useScene();
  const ui = useUi();
  const options = Array.isArray(item.payload.options) ? item.payload.options : [];
  const resolution = item.payload.resolution;
  const open = item.status === "active";
  const debating = open && resolution?.action === "debate";
  const chosen = options.find((option) => option.id === resolution?.chosenOptionId);
  const waiting = attention.has(item.id);

  const shell = open
    ? "border-attention-line bg-attention-soft"
    : "border-decision/40 bg-decision-soft";

  return (
    <div
      className={`keel-node relative rounded-[var(--radius-card)] border px-3 pt-2.5 pb-3 ${shell} ${selected ? "ring-2 ring-ink/10" : ""}`}
      style={{ width: DIVERGENCE_W }}
    >
      {waiting && <Beacon />}
      <SideHandles />
      <div className={`flex items-center gap-1.5 text-label ${open ? "text-attention" : "text-decision"}`}>
        {open ? <GitFork size={13} strokeWidth={2} aria-hidden="true" /> : <Scale size={13} strokeWidth={2} aria-hidden="true" />}
        <span className="font-medium">{open ? t("divergenceNode.discussion") : t("divergenceNode.decision")}</span>
        <span className="ml-auto">
          {open ? (
            <Chip tone="attention">{debating ? t("divergenceNode.inDiscussion") : PRODUCT_LABEL.pendingDecision}</Chip>
          ) : (
            <Chip tone="decision">{resolution ? SOVEREIGN_LABEL[resolution.action] : t("divergenceNode.resolved")}</Chip>
          )}
        </span>
      </div>
      <div className="keel-title mt-1 line-clamp-2 text-heading leading-snug font-medium text-ink">{item.title}</div>

      {level !== "overview" && (
        <ul className="mt-2 space-y-1">
          {options.map((option, index) => {
            const agent = agentsById.get(option.proposedBy);
            const isChosen = chosen?.id === option.id;
            return (
              <li key={option.id} className="flex items-center gap-2 text-body text-ink-2">
                <Tip content={t("divergenceNode.proposedBy", { value1: actorName(option.proposedBy) })}>
                  <span
                    className={`grid size-5 shrink-0 place-items-center rounded-full border text-meta font-medium ${
                      isChosen ? "border-decision bg-decision text-white" : "border-line-strong bg-surface text-ink-2"
                    }`}
                  >
                    {agent ? agentInitials(agent) : String.fromCharCode(65 + index)}
                  </span>
                </Tip>
                <span className={`truncate ${isChosen ? "font-medium text-ink" : ""}`}>{option.label}</span>
              </li>
            );
          })}
        </ul>
      )}

      {!open && resolution?.note && level === "detail" && (
        <p className="mt-2 border-t border-decision/20 pt-2 text-label leading-relaxed text-ink-2">“{resolution.note}”</p>
      )}

      {open && (
        <button
          type="button"
          className="nodrag btn mt-2.5 w-full border-attention-line text-attention hover:bg-surface"
          onClick={(event) => ui.openTheater(item.id, { returnFocus: event.currentTarget })}
        >
          {t("itemDrawer.viewDecision")}
        </button>
      )}
    </div>
  );
}

export const DivergenceNode = memo(DivergenceNodeImpl);
