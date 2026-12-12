import { t } from "../lib/i18n";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { useUi } from "../app/ui";
import { api, errorText } from "../lib/api";
import { OWNER_STATE_LABEL, actorName, agentInitials, describeEvent, relativeTime } from "../lib/labels";
import { useSociety } from "../store/society";
import { Field, Sheet } from "../ui/Sheet";

/** Bypass the secretary: see what a member is doing and call on it directly. */
export function AgentPanel({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const ui = useUi();
  const agents = useSociety((s) => s.agents);
  const items = useSociety((s) => s.items);
  const events = useSociety((s) => s.events);
  const running = useSociety((s) => s.running);
  const agent = agents.find((a) => a.id === agentId);
  const promptId = useId();
  const [prompt, setPrompt] = useState("");
  const [withSlice, setWithSlice] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const slice = useMemo(
    () => [...items.values()].find((item) => item.owner === agentId && item.status === "active"),
    [items, agentId],
  );
  const recent = useMemo(
    () =>
      events
        .filter((event) => event.actor === agentId && event.kind !== "run.output")
        .slice(-3)
        .reverse(),
    [events, agentId],
  );

  if (!agent) return null;
  const run = running[agentId];
  const pause = agent.unavailable && agent.unavailable.until > Date.now() ? agent.unavailable : null;
  const name = actorName(agent.id) === agent.id ? agent.name : actorName(agent.id);

  const send = async () => {
    if (!prompt.trim()) {
      setError(t("agentPanel.enterAnInstruction"));
      return;
    }
    setError(null);
    setSending(true);
    const text = prompt.trim();
    setPrompt("");
    toast(t("agentPanel.instructionSentTo", { value1: name }), { description: t("agentPanel.resultsWillAppearOnTheProjectBoard") });
    try {
      const answer = await api.invoke(agent.id, text, withSlice ? slice?.id : undefined);
      if (answer.kind === "started") toast(answer.queued ? t("assignForm.isBusyRunQueued", { value1: name }) : t("agentPanel.startedARun", { value1: name }), { description: t("agentPanel.progressWillAppearOnTheProjectBoard") });
      else if (answer.result.ok) toast.success(t("agentPanel.replied", { value1: name }), { description: answer.result.output.slice(0, 140) });
      else toast.error(t("agentPanel.runFailed", { value1: name }), { description: answer.result.error });
    } catch (err) {
      toast.error(errorText(err, t("agentPanel.couldNotSendInstruction")));
    } finally {
      setSending(false);
    }
  };

  return (
    <Sheet
      side="left"
      onClose={onClose}
      width={360}
      eyebrow={
        <>
          <span className="grid size-5 place-items-center rounded-full border border-line-strong text-meta font-semibold text-ink">
            {agentInitials(agent)}
          </span>
          {t("agentPanel.member")}{agent.adapter}
        </>
      }
      title={name}
      footer={
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <label htmlFor={promptId} className="text-body font-medium">
            {t("agentPanel.sendAnInstructionToThisMember")}
          </label>
          <textarea
            id={promptId}
            rows={3}
            value={prompt}
            onChange={(event) => {
              setPrompt(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void send();
            }}
            aria-invalid={Boolean(error)}
            placeholder={t("agentPanel.whyDoesThisSchedulerNeedAHopLimit")}
            className="field mt-1.5 resize-none"
          />
          {error && <p className="mt-1 text-body text-danger">{error}</p>}
          <div className="mt-2 flex items-center gap-2">
            {slice && (
              <label className="flex items-center gap-1.5 text-body text-ink-2">
                <input type="checkbox" checked={withSlice} onChange={(event) => setWithSlice(event.target.checked)} />
                {t("agentPanel.include", { task: slice.title })}
              </label>
            )}
            <button type="submit" className="btn btn-primary ml-auto" disabled={sending || Boolean(pause)}>
              {sending ? t("agentPanel.running") : t("agentPanel.sendInstruction")}
            </button>
          </div>
          <p className="mt-2 text-meta leading-relaxed text-ink-3">{t("agentPanel.startsThisMemberImmediatelyConnectedCliServicesMay")}</p>
        </form>
      }
    >
      <dl>
        <Field label={t("itemDrawer.status")}>
          {pause ? <span className="text-danger">{t(`agentPanel.pause.${pause.reason}`)}</span> :
            run ? <span className="text-write">{t("agentPanel.runningStarted")}{relativeTime(run.startedAt)}</span> : agent.status === "error" ? <span className="text-danger">{t("agentPanel.lastRunFailed")}</span> : t("listView.idle")}
        </Field>
        <Field label={t("itemDrawer.assignee")}>
          {slice ? (
            <button type="button" className="text-left underline decoration-line-strong underline-offset-2 hover:decoration-ink" onClick={() => ui.focusItem(slice.id)}>
              {slice.title} · {OWNER_STATE_LABEL[slice.ownerState]}
            </button>
          ) : (
            <span className="text-ink-3">{t("agentPanel.noAssignedTask")}</span>
          )}
        </Field>
        <Field label={t("agentPanel.costTier")}>
          {[t("agentPanel.free"), t("agentPanel.low"), t("agentPanel.medium"), t("agentPanel.high")][agent.costTier ?? 2]}
        </Field>
        <Field label={t("agentPanel.capabilities")}>
          <span className="flex flex-wrap gap-1">
            {agent.capabilities.map((cap) => (
              <span key={cap} className="rounded bg-ink/[0.06] px-1.5 text-label text-ink-2">
                {cap}
              </span>
            ))}
          </span>
        </Field>
      </dl>

      <h3 className="mt-4 mb-1 text-body font-medium text-ink-2">{t("agentPanel.recentActivity")}</h3>
      <button type="button" className="mb-2 text-label text-intent underline underline-offset-2" onClick={() => ui.openActivity({ kind: "agent", id: agentId })}>
        {t("agentPanel.viewThisMemberInActivity")}
      </button>
      {recent.length === 0 ? (
        <p className="text-body text-ink-3">{t("agentPanel.noActivityYet")}</p>
      ) : (
        <ol className="space-y-1.5">
          {recent.map((event) => (
            <li key={event.seq} className="text-body leading-snug">
              <span className="text-ink">{describeEvent(event, items, agents)}</span>
              <span className="ml-1.5 text-meta text-ink-3">{relativeTime(event.at)}</span>
            </li>
          ))}
        </ol>
      )}
    </Sheet>
  );
}
