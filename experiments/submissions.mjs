export const submissionReminder = "你上次改了文件但没有执行 `keel submit`，请检查后提交。";
export const failureReminder = "你上次的运行意外中断（例如网络断开），没有完成提交。请检查该卡工作副本里的已有改动，完成后执行 `keel submit`。";

// A task run that ends without `keel submit` is recovered: retry the same member once, then transfer.
// "unsubmitted" means the CLI returned without submitting; "failed" means the run itself broke (network, CLI crash).
export function trackUnsubmitted(events, recovery, actions) {
  for (; recovery.offset < events.length; recovery.offset++) {
    const { kind, actor, refId, payload } = events[recovery.offset];
    if (kind !== "run.finished" || payload.purpose !== "task" || !["unsubmitted", "failed"].includes(payload.state)
        || payload.submitted === true || !refId) continue;
    const missed = recovery.missed.get(refId) ?? [];
    missed.push(actor);
    recovery.missed.set(refId, missed);
    recovery.pending.set(refId, actor);
    recovery.failed ??= new Map();
    recovery.failed.set(refId, payload.state === "failed");
    actions.push({ kind: payload.state === "failed" ? "failed" : "unsubmitted", itemId: refId, agentId: actor,
      runId: payload.runId, attempt: missed.length });
  }
}

export async function recoverSubmissions({ recovery, byId, activeItems, idle, assign }) {
  for (const [id, previousAgentId] of recovery.pending) {
    const item = byId.get(id);
    if (item?.status !== "active" || item.ownerState !== "editing" || item.owner !== previousAgentId
        || activeItems.has(id)) continue;
    const missed = recovery.missed.get(id);
    const retry = missed.length === 1;
    const agentId = retry ? (idle.has(previousAgentId) ? previousAgentId : undefined)
      : [...idle].find((id) => !missed.includes(id));
    if (!agentId) continue;
    const source = retry ? "retry" : "transfer";
    const feedback = retry ? (recovery.failed?.get(id) ? failureReminder : submissionReminder)
      : "前任成员结束运行时没有执行 `keel submit`。请检查该卡工作副本里的已有改动，完成后提交。";
    await assign(item, agentId, source, feedback);
    recovery.pending.delete(id);
    idle.delete(agentId);
  }
}
