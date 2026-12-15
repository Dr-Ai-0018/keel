import { t } from "../../lib/i18n";
import type { DivergencePayload } from "@keel/shared";
import type { Node, NodeProps } from "@xyflow/react";
import { GitFork, Scale } from "lucide-react";
import { memo, useRef } from "react";
import { Tip } from "../../app/Tip";
import { useUi } from "../../app/ui";
import { PRODUCT_LABEL, SOVEREIGN_LABEL, actorName, agentInitials } from "../../lib/labels";
import { DIVERGENCE_W, GAP_Y, nodeSize } from "../layout";
import { useFit } from "./fit";
import { useScene, type NodeData } from "../scene";
import { Chip, SideHandles } from "./parts";

export type DivergenceNodeType = Node<NodeData, "divergence">;

function DivergenceNodeImpl({ data, selected }: NodeProps<DivergenceNodeType>) {
  const item = data.item as NodeData["item"] & { payload: DivergencePayload };
  const { level, agentsById } = useScene();
  const ui = useUi();
  const options = Array.isArray(item.payload.options) ? item.payload.options : [];
  const resolution = item.payload.resolution;
  const open = item.status === "active";
  const debating = open && resolution?.action === "debate";
  const chosen = options.find((option) => option.id === resolution?.chosenOptionId);
  // Zoomed in, the card never reaches the next one: the decision note goes first, then options
  // from the bottom (the adopted one last), then the title's second line. The status and the
  // button always stay; the decision view lists every option. An open card may use the gap below
  // its place in the grid, so that the options waiting on you are on it.
  const cardRef = useRef<HTMLDivElement>(null);
  const showNote = !open && Boolean(resolution?.note) && level === "detail";
  const steps = level === "overview" ? 0 : (showNote ? 1 : 0) + options.length + 1;
  const room = nodeSize(item).h + (open ? GAP_Y - 4 : 0);
  let cut = useFit(cardRef, room, steps, `${level}|${JSON.stringify(item)}`);
  const note = showNote && cut === 0;
  if (showNote) cut = Math.max(0, cut - 1);
  const shown = options.slice(0, Math.max(0, options.length - cut));
  if (chosen && shown.length > 0 && !shown.includes(chosen)) shown[shown.length - 1] = chosen;
  const shortTitle = cut > options.length;
  // When some options are left out, the card says how many there are, inside a row it already has:
  // the button on an open card, else the end of the last option shown.
  const total =
    level !== "overview" && shown.length < options.length
      ? options.length === 1
        ? t("divergenceNode.optionCountOne")
        : t("divergenceNode.optionCount", { value1: options.length })
      : null;
  const count = total && (
    <span data-option-count className="ml-auto shrink-0 whitespace-nowrap text-meta text-ink-3">
      {total}
    </span>
  );

  // Open and waiting on you: pale amber with a thin amber edge. Settled: an ordinary card.
  const shell = open ? "border-attention-line bg-attention-soft" : "border-line bg-surface shadow-[var(--shadow-card)]";

  return (
    <div
      ref={cardRef}
      className={`keel-node relative rounded-[var(--radius-card)] border px-3 pt-2.5 pb-3 ${shell} ${selected ? "keel-selected" : ""}`}
      style={{ width: DIVERGENCE_W }}
    >
      <SideHandles />
      <div className={`flex items-center gap-1.5 text-label ${open ? "text-attention" : "text-ink-3"}`}>
        {open ? <GitFork size={13} strokeWidth={2} aria-hidden="true" /> : <Scale size={13} strokeWidth={2} aria-hidden="true" />}
        <span className="font-medium">{open ? t("divergenceNode.discussion") : t("divergenceNode.decision")}</span>
        <span className="ml-auto">
          {open ? (
            <Chip tone={debating ? "neutral" : "attention"}>{debating ? t("divergenceNode.inDiscussion") : PRODUCT_LABEL.pendingDecision}</Chip>
          ) : (
            <Chip tone="write">{resolution ? SOVEREIGN_LABEL[resolution.action] : t("divergenceNode.resolved")}</Chip>
          )}
        </span>
      </div>
      <div className={`keel-title mt-1 ${shortTitle ? "line-clamp-1" : "line-clamp-2"} text-heading leading-snug font-medium text-ink`}>{item.title}</div>

      {level !== "overview" && shown.length > 0 && (
        <ul className="mt-2 space-y-1">
          {shown.map((option, index) => {
            const agent = agentsById.get(option.proposedBy);
            const isChosen = chosen?.id === option.id;
            return (
              <li key={option.id} className="flex items-center gap-2 text-body text-ink-2">
                <Tip content={t("divergenceNode.proposedBy", { value1: actorName(option.proposedBy) })}>
                  <span
                    className={`grid size-5 shrink-0 place-items-center rounded-full border text-meta font-medium ${
                      isChosen ? "border-ink bg-ink text-white" : "border-line-strong bg-surface text-ink-2"
                    }`}
                  >
                    {agent ? agentInitials(agent) : String.fromCharCode(65 + options.indexOf(option))}
                  </span>
                </Tip>
                <span className={`truncate ${isChosen ? "font-medium text-ink" : ""}`}>{option.label}</span>
                {!open && index === shown.length - 1 && count}
              </li>
            );
          })}
        </ul>
      )}
      {!open && shown.length === 0 && count && <div className="mt-2 flex">{count}</div>}

      {note && resolution && (
        <p className="mt-2 border-t border-line pt-2 text-label leading-relaxed text-ink-2">“{resolution.note}”</p>
      )}

      {open && (
        <button
          type="button"
          className="nodrag btn mt-2.5 w-full whitespace-nowrap"
          onClick={(event) => ui.openTheater(item.id, { returnFocus: event.currentTarget })}
        >
          {t("itemDrawer.viewDecision")}
          {total && (
            <span data-option-count className="text-ink-3">
              {" · "}
              {total}
            </span>
          )}
        </button>
      )}
    </div>
  );
}

export const DivergenceNode = memo(DivergenceNodeImpl);
