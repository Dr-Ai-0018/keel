import { t, localized, formatScore, formatNumber } from "../lib/i18n";
import { type BoardItem, type RunPurpose } from "@keel/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Tip } from "../app/Tip";
import { Chip, type ChipTone } from "../canvas/nodes/parts";
import { ApiError, api, errorText } from "../lib/api";
import { type PeerReview } from "../lib/autonomy";
import { PURPOSE_LABEL, actorName, relativeTime } from "../lib/labels";
import { escalationComment, artifactRunId, usageParts, usageTag, type RunDetail, type RunState, type RunSummary } from "../lib/loop-types";
import { society, useSociety } from "../store/society";

const RUN_STATE: Record<RunState, { text: string; tone: ChipTone }> = localized(() => ({
  queued: { text: t("status.queued"), tone: "neutral" },
  running: { text: t("listView.running"), tone: "neutral" },
  finished: { text: t("runHistory.submitted"), tone: "write" },
  failed: { text: t("runHistory.failed"), tone: "danger" },
  cancelled: { text: t("runHistory.cancelled"), tone: "neutral" },
  unsubmitted: { text: t("runHistory.noSubmission"), tone: "attention" },
}));

/** Rows shown before "show all": the latest few say what is going on. */
const RECENT = 5;

export function RunHistory({ item }: { item: BoardItem }) {
  const support = useSociety((s) => s.loopSupport);
  const runsInLedger = useSociety((s) => s.runs);
  const recCount = useSociety((s) => s.autonomyLedger.recommendations[item.id]?.length ?? 0);
  // Refetch whenever a run on this card changes state in the ledger.
  const key = useMemo(
    () =>
      Object.values(runsInLedger)
        .filter((r) => r.itemId === item.id)
        .map((r) => `${r.runId}:${r.state}`)
        .join(",") + `|${item.status}:${item.ownerState}|${recCount}`,
    // The card moving on (a submit, before the run itself ends) also changes what the rows say; a new
    // recommendation may have left a `recommend` run, which files no run events of its own.
    [runsInLedger, item.id, item.status, item.ownerState, recCount],
  );
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Bumped by the retry button; coming back online also reloads.
  const [attempt, setAttempt] = useState(0);
  const online = useSociety((s) => s.connection === "live");
  const reviews = useSociety((s) => s.autonomyLedger.reviews[item.id]);
  const recommendations = useSociety((s) => s.autonomyLedger.recommendations[item.id]);
  const offers = useSociety((s) => s.autonomyLedger.offers);
  const reviewByRun = useMemo(() => new Map((reviews ?? []).filter((r) => r.runId).map((r) => [r.runId!, r])), [reviews]);
  // Offers have no card of their own (one offer lists every claimable card), so they come from the ledger
  // and sit between the runs by time. Recommendations are the secretary's calls, not member runs: they get

  const rows = useMemo((): HistoryRow[] | null => {
    if (!runs) return null;
    const seen = new Set(runs.map((r) => r.runId));
    const out: HistoryRow[] = runs.filter((run) => run.purpose !== "recommend").map((run) => ({ kind: "run", at: run.startedAt ?? "", run }));
    for (const o of offers) {
      if (!o.itemIds.includes(item.id)) continue;
      if (o.runId && seen.has(o.runId)) continue;
      out.push({ kind: "offer", at: o.at, agentId: o.agentId, runId: o.runId, count: o.itemIds.length });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }, [runs, offers, item.id]);
  const lastRec = recommendations?.at(-1);
  const recRun = useMemo(() => runs?.find((r) => r.purpose === "recommend"), [runs]);

  useEffect(() => {
    if (support === "no") return;
    let cancelled = false;
    api
      .runs({ itemId: item.id, limit: 20 })
      .then((list) => {
        if (cancelled) return;
        setRuns(list);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.unsupported) society.markLoopUnsupported();
        setError(errorText(err, t("runHistory.couldNotLoadRunHistory")));
      });
    return () => {
      cancelled = true;
    };
  }, [item.id, key, support, attempt, online]);

  if (support === "no") return null;
  const shownRows = rows && !showAll ? rows.slice(0, RECENT) : rows;
  return (
    <div>
      {error ? (
        <p className="flex flex-wrap items-center gap-2 text-body text-danger">
          {error}
          <button type="button" className="btn btn-sm" onClick={() => setAttempt((n) => n + 1)}>
            {t("runHistory.retry")}
          </button>
        </p>
      ) : rows === null ? (
        <p className="text-body text-ink-3">{t("runHistory.loading")}</p>
      ) : rows.length === 0 ? (
        <p className="text-body text-ink-3">{t("runHistory.noRunsYet")}</p>
      ) : (
        <ol className="divide-y divide-line overflow-hidden rounded-[8px] border border-line" aria-label={t("runHistory.runHistory")}>
          {shownRows!.map((row) => {
            const runId = row.kind === "run" ? row.run.runId : row.runId;
            const expanded = runId !== null && open === runId;
            const purpose: RunPurpose = row.kind === "run" ? (row.run.purpose ?? "task") : "swarm_offer";
            const agentId = row.kind === "run" ? row.run.agentId : row.agentId;
            const run = row.kind === "run" ? row.run : null;
            const state = !run ? null : run.state === "running" && run.submitted ? { text: t("runHistory.submittedFinishing"), tone: "write" as const } : purpose !== "task" && run.state === "finished" ? { text: t("runHistory.ended"), tone: "neutral" as const } : (RUN_STATE[run.state] ?? { text: run.state, tone: "neutral" as const });
            const usage = run ? usageTag(run.usage) : null;
            const peer = runId ? reviewByRun.get(runId) : undefined;
            const summary = row.kind === "offer" ? t("runHistory.claimInvitationAvailableTasksIncludingThisTask", { value1: row.count }) : (run?.summary ?? "");
            return (
              <li key={runId ?? `offer:${row.at}:${agentId}`} data-purpose={purpose}>
                <button
                  type="button"
                  aria-expanded={runId ? expanded : undefined}
                  disabled={!runId}
                  onClick={() => runId && setOpen(expanded ? null : runId)}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-body enabled:hover:bg-ink/[0.03] disabled:cursor-default"
                >
                  {!runId ? <span className="w-[13px] shrink-0" aria-hidden="true" /> : expanded ? <ChevronDown size={13} className="shrink-0 text-ink-3" aria-hidden="true" /> : <ChevronRight size={13} className="shrink-0 text-ink-3" aria-hidden="true" />}
                  <PurposeChip purpose={purpose} />
                  <span className="shrink-0 font-medium">{actorName(agentId)}</span>
                  {state && <Chip tone={state.tone}>{state.text}</Chip>}
                  {run?.effort && (
                    <Tip content={run.effortNote}>
                      <span>
                        <Chip tone="neutral">{run.effortNote ? t("runHistory.effortUnsupported") : run.effort === "max" ? t("runHistory.effortMax") : t("runHistory.effortHigh")}</Chip>
                      </span>
                    </Tip>
                  )}
                  <span className="min-w-0 flex-1 truncate text-ink-3">{summary}</span>
                  {usage && run && (
                    <Tip content={usageParts(run.usage).join(" · ")}>
                      <span className="shrink-0 font-mono text-meta text-ink-3" aria-label={t("runHistory.usage", { value1: usage })}>
                        {usage}
                      </span>
                    </Tip>
                  )}
                  <span className="shrink-0 text-meta text-ink-3">{row.at ? relativeTime(row.at) : ""}</span>
                </button>
                {peer && <PeerVerdict review={peer} />}
                {expanded && runId && <RunDetailView runId={runId} state={run?.state ?? "finished"} />}
              </li>
            );
          })}
        </ol>
      )}
      {rows && rows.length > RECENT && (
        <button type="button" className="btn btn-quiet btn-sm mt-1" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
          {showAll ? t("secretaryDock.collapse") : t("runHistory.showAll", { value1: rows.length })}
        </button>
      )}
      {lastRec && (
        <ul className="mt-1.5 overflow-hidden rounded-[8px] border border-dashed border-line" aria-label={t("runHistory.recommendationHistory")}>
          <li data-purpose="recommend">
            {/* The wrapper carries the hint: a disabled button gets no hover. */}
            <Tip content={recRun ? t("runHistory.viewTheAssistantSFullRecommendation") : lastRec.fallbackReason}>
            <div>
            <button
              type="button"
              disabled={!recRun}
              aria-expanded={recRun ? open === recRun.runId : undefined}
              onClick={() => recRun && setOpen(open === recRun.runId ? null : recRun.runId)}
              className="flex w-full items-center gap-2 px-2.5 py-1 text-left text-label enabled:hover:bg-ink/[0.03] disabled:cursor-default"
            >
              {recRun ? open === recRun.runId ? <ChevronDown size={13} className="shrink-0 text-ink-3" aria-hidden="true" /> : <ChevronRight size={13} className="shrink-0 text-ink-3" aria-hidden="true" /> : <span className="w-[13px] shrink-0" aria-hidden="true" />}
              <PurposeChip purpose="recommend" />
              <span className="min-w-0 flex-1 truncate text-ink-3">
                {lastRec.source === "llm" ? t("runHistory.schedulingAssistant", { value1: lastRec.brainAgentId ? t("common.parenthetical", { text: actorName(lastRec.brainAgentId) }) : "" }) : t("runHistory.ruleBasedRanking")}{t("common.separator")}{lastRec.candidates.slice(0, 3).map((c) => `${actorName(c.agentId)} ${formatScore(c.score)}`).join(t("common.listSeparator")) || t("runHistory.noCandidates")}
                {(recommendations?.length ?? 0) > 1 ? t("runHistory.recommendations", { value1: recommendations!.length }) : ""}
              </span>
              {recRun && usageTag(recRun.usage) && <span className="shrink-0 font-mono text-meta text-ink-3">{usageTag(recRun.usage)}</span>}
              <span className="shrink-0 text-meta text-ink-3">{relativeTime(lastRec.at)}</span>
            </button>
            </div>
            </Tip>
            {recRun && open === recRun.runId && <RunDetailView runId={recRun.runId} state={recRun.state} />}
          </li>
        </ul>
      )}
    </div>
  );
}

type HistoryRow = { kind: "run"; at: string; run: RunSummary } | { kind: "offer"; at: string; agentId: string; runId: string | null; count: number };

/** Only runs that are not plain work say what they were for; "task" on every row says nothing. */
function PurposeChip({ purpose }: { purpose: RunPurpose }) {
  if (purpose === "task") return null;
  return (
    <span className="shrink-0" aria-label={t("runHistory.purpose", { value1: PURPOSE_LABEL[purpose] })}>
      <Chip tone="neutral">{PURPOSE_LABEL[purpose]}</Chip>
    </span>
  );
}

/** Under a review run: who reviewed, what they said, and which send-back this was. */
function PeerVerdict({ review }: { review: PeerReview }) {
  const items = useSociety((s) => s.items);
  // The kernel escalates without an `item.reviewed` (a second send-back, or the reviewer's "escalate"):
  // the divergence it opens is the verdict.
  const escalation = review.verdict
    ? undefined
    : [...items.values()].find((d) => d.zone === "divergences" && d.payload.reason === "peer_review_escalated" && d.payload.reviewerId === review.reviewerId && d.createdAt >= review.requestedAt);
  if (escalation) {
    // A threshold escalation's summary is the kernel's sentence around the latest comment; show just the comment.
    const latest = escalationComment(escalation.summary);
    const threshold = latest !== undefined;
    const n = threshold && typeof escalation.payload.rejectionCount === "number" ? escalation.payload.rejectionCount : null;
    const note = latest ?? escalation.summary;
    return (
      <div className="px-2.5 pb-1.5 pl-[33px] text-label leading-relaxed" aria-label={t("runHistory.reviewOutcome")}>
        <span className="font-medium">{actorName(review.reviewerId)} {t("runHistory.review")}</span>
        <span className="text-attention">{n ? t("runHistory.changesRequestedAttemptEscalatedForDecision", { value1: n }) : t("runHistory.unableToAssessEscalatedForDecision")}</span>
        {note && <span className="text-ink-2"> · {note}</span>}
      </div>
    );
  }
  if (!review.verdict) {
    return <p className="px-2.5 pb-1.5 pl-[33px] text-label text-ink-3">{actorName(review.reviewerId)} {t("runHistory.pendingReview")}{review.authorId ? t("runHistory.ofSSubmission", { value1: actorName(review.authorId) }) : ""}{t("runHistory.noReviewOutcomeSubmittedYet")}</p>;
  }
  return (
    <div className="px-2.5 pb-1.5 pl-[33px] text-label leading-relaxed" aria-label={t("runHistory.reviewOutcome")}>
      <span className="font-medium">{review.overriddenBy ? t("runHistory.reviewedOnBehalfOfTheReviewer", { value1: actorName(review.overriddenBy) }) : t("runHistory.reviewBy", { value1: actorName(review.reviewerId) })}{t("common.separator")}</span>
      {review.verdict === "approve" ? (
        <span className="text-write">{t("taskActions.approve")}</span>
      ) : (
        <span className="text-attention">
          {t("runHistory.requestChanges")}{review.rejectionCount ? t("runHistory.attempt", { value1: review.rejectionCount }) : ""}
        </span>
      )}
      {review.comment && <span className="text-ink-2"> · {review.comment}</span>}
    </div>
  );
}

function RunDetailView({ runId, state }: { runId: string; state: RunState }) {
  const events = useSociety((s) => s.events);
  const items = useSociety((s) => s.items);
  // Fallback for kernels whose run detail has no progress / artifacts: rebuild from the event window.
  const progressEvents = useMemo(() => events.filter((e) => (e.kind as string) === "run.progress" && e.payload.runId === runId), [events, runId]);
  const artifactsSeen = useMemo(() => [...items.values()].filter((i) => i.zone === "artifacts" && artifactRunId(i) === runId), [items, runId]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A live run's output grows: re-read on every progress line, new artifact, and when it ends.
  useEffect(() => {
    let cancelled = false;
    api
      .run(runId)
      .then((run) => {
        if (cancelled) return;
        setDetail(run);
        setError(null);
      })
      .catch((err) => !cancelled && setError(errorText(err, t("runHistory.couldNotLoadRunDetails"))));
    return () => {
      cancelled = true;
    };
  }, [runId, state, progressEvents.length, artifactsSeen.length]);

  const progress = useMemo(
    () => (detail?.progress ? detail.progress.map((p, i) => ({ key: p.seq ?? i, text: p.text, at: p.at })) : progressEvents.map((e) => ({ key: e.seq, text: String(e.payload.text ?? ""), at: e.at }))),
    [detail, progressEvents],
  );
  const artifacts = detail?.artifacts ?? artifactsSeen;

  return (
    <div className="space-y-2.5 border-t border-line bg-surface-muted px-3 py-2.5 text-body" aria-label={t("runHistory.runDetails")}>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-meta text-ink-3">
        <span className="font-mono">{runId}</span>
        {detail?.durationMs != null && <span>{t("runHistory.duration")}{formatNumber(Math.max(1, Math.round(detail.durationMs / 1000)))} {t("autonomyPanel.seconds")}</span>}
        {usageParts(detail?.usage).length > 0 && <span aria-label={t("runHistory.usageHeading")}>{usageParts(detail?.usage).join(" · ")}</span>}
        {/* A cancelled run's "error" is just the kernel noting the cancel; the chip already says 已取消. */}
        {detail?.error && detail.state !== "cancelled" && <span className="text-danger">{detail.error}</span>}
      </div>

      {progress.length > 0 && (
        <div>
          <h4 className="mb-0.5 font-medium text-ink-2">{t("runHistory.progress")}</h4>
          <ol className="space-y-0.5">
            {progress.map((p) => (
              <li key={p.key} className="text-ink">
                › {p.text} <span className="text-meta text-ink-3">{relativeTime(p.at)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {artifacts.length > 0 && (
        <div>
          <h4 className="mb-0.5 font-medium text-ink-2">{t("runHistory.artifacts")}</h4>
          <ul className="space-y-1.5">
            {artifacts.map((a) => (
              <li key={a.id}>
                <div className="flex items-center gap-1.5">
                  <Chip tone="neutral">{String(a.payload.artifactKind ?? a.kind)}</Chip>
                  <span className="font-medium">{a.title}</span>
                  {a.filePath && <span className="truncate font-mono text-meta text-ink-3">{a.filePath}</span>}
                </div>
                {typeof a.payload.body === "string" && a.payload.body && (
                  <pre className="mt-1 max-h-40 overflow-auto rounded-[6px] border border-line bg-surface px-2 py-1.5 font-mono text-meta leading-snug whitespace-pre-wrap">{a.payload.body}</pre>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error ? (
        <p className="text-danger">{error}</p>
      ) : !detail ? (
        <p className="text-ink-3">{t("runHistory.loadingOutput")}</p>
      ) : (
        <>
          {detail.resultBlock && (
            <div>
              <h4 className="mb-0.5 font-medium text-ink-2">{t("runHistory.resultData")}</h4>
              <pre className="max-h-40 overflow-auto rounded-[6px] border border-line bg-surface px-2 py-1.5 font-mono text-meta leading-snug whitespace-pre-wrap">{JSON.stringify(detail.resultBlock, null, 2)}</pre>
            </div>
          )}
          <div>
            <h4 className="mb-0.5 font-medium text-ink-2">{t("runHistory.fullOutput")}</h4>
            {detail.output ? (
              <pre className="max-h-64 overflow-auto rounded-[6px] border border-line bg-surface px-2 py-1.5 font-mono text-meta leading-snug whitespace-pre-wrap" aria-label={t("runHistory.fullOutput")}>
                {detail.output}
              </pre>
            ) : (
              <p className="text-ink-3">{state === "queued" ? t("runHistory.queuedNoOutputYet") : t("runHistory.noOutput")}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
