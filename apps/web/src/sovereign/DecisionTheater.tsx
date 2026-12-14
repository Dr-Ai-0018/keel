import { t } from "../lib/i18n";
import type { BoardItem, DivergencePayload, SovereignActionType } from "@keel/shared";
import { X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { Tip } from "../app/Tip";
import { SOVEREIGN_LABEL, actorName, agentColor, agentInitials } from "../lib/labels";
import { society, useSociety } from "../store/society";

type Action = SovereignActionType;

/**
 * Docked under the divergence it concerns. Three first-class sovereign acts:
 * adopt a side, ask for another round, or run your own experiment while the
 * objections stay on record.
 */
export function DecisionTheater({ divergenceId, onClose }: { divergenceId: string; onClose: () => void }) {
  const item = useSociety((s) => s.items.get(divergenceId)) as BoardItem<DivergencePayload> | undefined;
  const agents = useSociety((s) => s.agents);
  const round = useSociety((s) => s.decisionRounds.get(divergenceId) ?? 1);
  const reduce = useReducedMotion();
  const headingId = useId();
  const noteId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<{ field: "option" | "note" | "submit"; text: string } | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const firstOption = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    firstOption.current?.focus({ preventScroll: true });
  }, [divergenceId]);

  if (!item) return null;
  const options = Array.isArray(item.payload.options) ? item.payload.options : [];
  const resolved = item.status !== "active";

  const submit = async (action: Action) => {
    if (action === "adopt" && !chosen) {
      setError({ field: "option", text: t("decisionTheater.selectAProposalToAdopt") });
      firstOption.current?.focus();
      return;
    }
    if (action !== "adopt" && !note.trim()) {
      setError({ field: "note", text: action === "debate" ? t("decisionTheater.enterAQuestionForFurtherDiscussion") : t("decisionTheater.enterAnExperimentHypothesisToUseAsThe") });
      noteRef.current?.focus();
      return;
    }
    setError(null);
    setPending(action);
    try {
      await api.decide({
        divergenceId: item.id,
        action,
        chosenOptionId: action === "adopt" ? (chosen ?? undefined) : undefined,
        note: note.trim(),
      });
      society.refreshNow();
      const label = options.find((o) => o.id === chosen)?.label;
      toast.success(
        action === "adopt"
          ? t("decisionTheater.adoptedObjectionsRetained", { value1: label })
          : action === "debate"
            ? t("decisionTheater.followUpSentToTheDiscussionParticipants")
            : t("decisionTheater.experimentTaskCreatedObjectionsRetained"),
      );
      onClose();
    } catch (err) {
      setError({ field: "submit", text: err instanceof Error ? err.message : t("decisionTheater.couldNotSubmitTryAgain") });
    } finally {
      setPending(null);
    }
  };

  // Choosing between proposals needs your full attention: a centred box over a dimmed page.
  return (
    <motion.div
      className="absolute inset-0 z-40 grid place-items-center bg-ink/25 p-3"
      data-backdrop
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
      initial={reduce ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.15 }}
    >
    <motion.section
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="panel flex max-h-full w-[min(760px,100%)] flex-col overflow-y-auto"
      initial={reduce ? false : { opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
    >
      <header className="flex items-start gap-3 px-5 pt-4">
        <div className="min-w-0 flex-1">
          <div className="eyebrow">{resolved ? t("decisionTheater.decided") : t("decisionTheater.pendingDecision")}{t("decisionTheater.round", { round })}</div>
          <h2 id={headingId} className="mt-0.5 text-title leading-snug font-semibold">
            {item.title}
          </h2>
          {item.summary && <p className="mt-0.5 text-body text-ink-2">{item.summary}</p>}
        </div>
        <button type="button" className="btn btn-quiet btn-icon -mr-2" aria-label={t("decisionTheater.closeDecisionPanel")} onClick={onClose}>
          <X size={16} strokeWidth={1.75} />
        </button>
      </header>

      {resolved ? (
        <p className="px-5 pt-3 pb-5 text-body text-ink-2">
          {t("decisionTheater.thisDiscussionWasResolvedBy")}{actorName(item.payload.resolution?.decidedBy)}
          {item.payload.resolution ? SOVEREIGN_LABEL[item.payload.resolution.action] : t("decisionTheater.resolved")}{t("common.period")}
        </p>
      ) : (
        <div className="px-5 pt-3 pb-4">
          <div role="radiogroup" aria-label={t("decisionTheater.proposals")} aria-describedby={error?.field === "option" ? `${noteId}-opt-err` : undefined} className="grid gap-2 sm:grid-cols-2">
            {options.map((option, index) => {
              const agent = agents.find((a) => a.id === option.proposedBy);
              const selected = chosen === option.id;
              return (
                <button
                  key={option.id}
                  ref={index === 0 ? firstOption : undefined}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setChosen(option.id);
                    if (error?.field === "option") setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowRight" && event.key !== "ArrowDown" && event.key !== "ArrowLeft" && event.key !== "ArrowUp") return;
                    event.preventDefault();
                    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                    const next = options[(index + step + options.length) % options.length]!;
                    setChosen(next.id);
                    (event.currentTarget.parentElement?.children[(index + step + options.length) % options.length] as HTMLElement | undefined)?.focus();
                  }}
                  className={`rounded-[10px] border p-3 text-left transition-colors duration-150 ${
                    selected ? "border-intent bg-intent-soft/40 ring-1 ring-intent" : "border-line bg-surface hover:border-line-strong hover:bg-surface-muted"
                  }`}
                >
                  <div className="flex items-center gap-2 text-label text-ink-3">
                    <span
                      className="grid size-5 place-items-center rounded-full border-2 bg-surface text-meta font-medium text-ink-2"
                      style={{ borderColor: agentColor(option.proposedBy) }}
                    >
                      {agent ? agentInitials(agent) : String.fromCharCode(65 + index)}
                    </span>
                    <span>{actorName(option.proposedBy, agents)} {t("decisionTheater.proposed")}</span>
                    {/* Drawn like the page's radio buttons, so it reads as "pick one". */}
                    <span
                      aria-hidden="true"
                      className={`ml-auto grid size-[18px] place-items-center rounded-full border-[1.5px] bg-surface ${selected ? "border-intent" : "border-line-strong"}`}
                    >
                      {selected && <span className="size-2.5 rounded-full bg-intent" />}
                    </span>
                  </div>
                  <div className="mt-1.5 text-body font-medium">{option.label}</div>
                  {option.rationale && <p className="mt-0.5 text-body leading-relaxed text-ink-2">{option.rationale}</p>}
                  {option.risks && option.risks.length > 0 && (
                    <p className="mt-1 text-label text-ink-2">
                      <span className="font-medium">{t("decisionTheater.risk")}</span>
                      {option.risks.join(t("common.semicolon"))}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
          {error?.field === "option" && (
            <p id={`${noteId}-opt-err`} className="mt-1.5 text-body text-danger">
              {error.text}
            </p>
          )}

          <label htmlFor={noteId} className="mt-3 block text-body text-ink-2">
            {t("decisionTheater.decisionNoteOrExperimentHypothesis")}<span className="text-ink-3">{t("decisionTheater.optionalWhenAdopting")}
          </span>
          </label>
          <textarea
            id={noteId}
            ref={noteRef}
            rows={2}
            value={note}
            onChange={(event) => {
              setNote(event.target.value);
              if (error?.field === "note") setError(null);
            }}
            aria-invalid={error?.field === "note"}
            aria-describedby={error?.field === "note" ? `${noteId}-err` : undefined}
            placeholder={t("decisionTheater.forExampleValidateTheAnimationExperienceBeforeDeciding")}
            className="field mt-1 resize-none"
          />
          {error?.field === "note" && (
            <p id={`${noteId}-err`} className="mt-1 text-body text-danger">
              {error.text}
            </p>
          )}

          <p className="mt-3 text-label text-ink-3">{t("decisionTheater.objectionsAreRetainedForEveryDecision")}</p>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
            <button type="button" className="btn mr-auto" onClick={onClose}>
              {t("projectGoal.cancel")}
            </button>
            <button type="button" className="btn" disabled={pending !== null} onClick={() => void submit("debate")}>
              {pending === "debate" ? t("decisionTheater.submitting") : t("decisionTheater.continueDiscussion")}
            </button>
            <button type="button" className="btn" disabled={pending !== null} onClick={() => void submit("override_experiment")}>
              {pending === "override_experiment" ? t("decisionTheater.submitting") : t("decisionTheater.runMyExperiment")}
            </button>
            {/* Nothing to adopt until a proposal is picked. */}
            <Tip content={chosen ? null : t("decisionTheater.selectAProposalToAdopt")}>
              <span className="inline-flex">
                <button type="button" className="btn btn-primary" disabled={pending !== null || !chosen} onClick={() => void submit("adopt")}>
                  {pending === "adopt" ? t("decisionTheater.submitting") : t("decisionTheater.adoptSelectedProposal")}
                </button>
              </span>
            </Tip>
          </div>
          {error?.field === "submit" && (
            <p role="alert" className="mt-2 text-body text-danger">
              {error.text}
            </p>
          )}
        </div>
      )}
    </motion.section>
    </motion.div>
  );
}
