import { t } from "../lib/i18n";
import { type BoardItem } from "@keel/shared";
import { Play } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Tip } from "../app/Tip";
import { api } from "../lib/api";
import { exhaustedText, readItemAutonomy } from "../lib/autonomy";
import { PRODUCT_LABEL, REVIEW_LABEL, actorName } from "../lib/labels";
import { DEFAULT_TIMEOUT_MS, needsApproval } from "../lib/loop-types";
import { society, useSociety } from "../store/society";
import { RecommendBox } from "./AutonomyPanel";

import { report } from "./run-errors";

function cardTimeoutMs(item: BoardItem): number | null {
  const raw = item.payload.timeoutMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** Hours with at most two decimals, so 90 minutes reads "1.5", not "1.5000000001". */
function roundHours(ms: number): number {
  return Math.round((ms / 3_600_000) * 100) / 100;
}

export function AssignForm({ item, parent, disabled }: { item: BoardItem; parent: boolean; disabled: boolean }) {
  const agents = useSociety((s) => s.agents);
  const members = useMemo(() => agents.filter((a) => a.role === "member" && !a.retired), [agents]);
  const memberId = useId();
  const timeoutId = useId();
  const [agentId, setAgentId] = useState(() => (item.owner && members.some((m) => m.id === item.owner) ? item.owner : (members[0]?.id ?? "")));
  // Once the human picks a member, a late recommendation must not take the choice back.
  const userPicked = useRef(false);
  const [skipReview, setSkipReview] = useState(item.payload.skipReview === true);
  const budget = useSociety((s) => s.budget);
  // The card's own review setting wins over the old checkbox, and the kernel honours an explicit
  // `skipReview` over it, so the form only sends one when the card has none.
  const cardReview = readItemAutonomy(item).review;
  // The kernel keeps the last per-card timeout on the card (`payload.timeoutMs`); show it again.
  const storedTimeout = cardTimeoutMs(item);
  const [hours, setHours] = useState(() => String(roundHours(storedTimeout ?? DEFAULT_TIMEOUT_MS)));
  // The form can mount from a board snapshot older than the last assign; follow the card when it catches up.
  useEffect(() => {
    if (storedTimeout !== null) setHours(String(roundHours(storedTimeout)));
  }, [storedTimeout]);
  const [busy, setBusy] = useState(false);
  const blocked = parent
    ? t("assignForm.thisTaskHasSubtasksOrIsAMilestone")
    : needsApproval(item)
      ? t("assignForm.approveThisSubtaskBeforeAssigningIt")
      : members.length === 0
        ? t("assignForm.noMembers")
        : null;

  useEffect(() => {
    if (!agentId && members[0]) setAgentId(members[0].id);
  }, [agentId, members]);

  const assign = async () => {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) {
      toast.error(t("assignForm.enterATimeoutGreaterThanHours"));
      return;
    }
    setBusy(true);
    try {
      const result = await api.assign(item.id, { agentId, ...(cardReview ? {} : { skipReview }), timeoutMs: Math.round(h * 3_600_000) });
      toast.success(result.queued ? t("assignForm.isBusyRunQueued", { value1: actorName(agentId) }) : t("assignForm.assignedToRunStarted", { value1: actorName(agentId) }));
      society.refreshNow();
    } catch (err) {
      report(err, t("assignForm.couldNotAssignTask"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="rounded-[10px] border border-line px-3 py-2.5"
      aria-label={PRODUCT_LABEL.assign}
      onSubmit={(event) => {
        event.preventDefault();
        void assign();
      }}
    >
      <div className="text-body font-semibold">{item.owner ? PRODUCT_LABEL.reassign : PRODUCT_LABEL.assign}</div>
      {blocked ? (
        <p className="mt-1 text-body text-ink-3">{blocked}</p>
      ) : (
        <>
          {budget?.exhausted && (
            <p className="mt-1.5 rounded-[6px] bg-danger-soft px-2 py-1 text-label text-danger" role="alert">
              {t("assignForm.budgetExhausted")}{exhaustedText(budget)}{t("assignForm.newAssignmentsArePausedRaiseLimitsOrReset")}
            </p>
          )}
          <div className="mt-2 grid grid-cols-[1fr_92px] gap-2">
            <div>
              <label htmlFor={memberId} className="text-meta text-ink-3">
                {t("assignForm.assignee")}
              </label>
              <select
                id={memberId}
                className="field mt-0.5 py-1.5"
                value={agentId}
                disabled={disabled}
                onChange={(event) => {
                  userPicked.current = true;
                  setAgentId(event.target.value);
                }}
              >
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {actorName(m.id) === m.id ? m.name : actorName(m.id)}
                    {(m as { queueLength?: number }).queueLength ? t("assignForm.queued", { value1: (m as { queueLength?: number }).queueLength }) : m.status === "running" ? t("assignForm.running") : ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={timeoutId} className="text-meta text-ink-3">
                {t("assignForm.timeoutHours")}
              </label>
              <input id={timeoutId} type="number" min={0.1} step="any" className="field mt-0.5 py-1.5 tabular-nums" value={hours} disabled={disabled} onChange={(event) => setHours(event.target.value)} />
            </div>
          </div>
          <div className="mt-2 flex items-center gap-2">
            {cardReview ? (
              <Tip content={t("assignForm.editInAutomationSettingsBelow")}>
                <span className="text-body text-ink-2">
                  {t("assignForm.review")}{REVIEW_LABEL[cardReview]}
                </span>
              </Tip>
            ) : (
              <Tip content={t("assignForm.completeTheTaskAutomaticallyOnSubmission")}>
                <label className="flex items-center gap-1.5 text-body text-ink-2">
                  <input type="checkbox" checked={skipReview} disabled={disabled} onChange={(event) => setSkipReview(event.target.checked)} />
                  {t("labels.noReview")}
                </label>
              </Tip>
            )}
            {/* The span carries the hint: a disabled button gets no hover. */}
            <Tip content={disabled ? t("api.unavailable") : budget?.exhausted ? t("assignForm.budgetOut") : null}>
              <span className="ml-auto inline-flex">
                <button type="submit" className="btn btn-primary" disabled={disabled || busy || !agentId || budget?.exhausted === true}>
                  <Play size={13} aria-hidden="true" />
                  {busy ? t("assignForm.assigning") : t("assignForm.assign")}
                </button>
              </span>
            </Tip>
          </div>
          {/* Below the button on purpose: the box grows when the (slow) answer lands, and must not move what you are about to click. */}
          <div className="mt-2">
            <RecommendBox
              item={item}
              selected={agentId}
              disabled={disabled}
              onPick={(id, byUser) => {
                if (byUser) userPicked.current = true;
                else if (userPicked.current || (item.owner && members.some((m) => m.id === item.owner))) return;
                if (members.some((m) => m.id === id)) setAgentId(id);
              }}
            />
          </div>
          <p className="mt-1.5 text-meta leading-relaxed text-ink-3">{t("assignForm.progressAndOutputsAppearInThisTaskRunning")}</p>
        </>
      )}
    </form>
  );
}
