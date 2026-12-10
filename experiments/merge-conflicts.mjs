export const mergeConflictReason = "worktree_merge_conflict";
export const mergeConflictOption = "opt-rework";
export const mergeConflictFeedback = "请在最新主线上解决冲突后重新提交。";

export const isOpenMergeConflict = (item) =>
  item.zone === "divergences" && item.status === "active" && item.payload.reason === mergeConflictReason;

export async function recoverMergeConflicts({ condition, byId, events, actions, idle, assign, decide }) {
  if (condition !== "C0" && condition !== "C1") return;
  for (const divergence of byId.values()) {
    if (!isOpenMergeConflict(divergence) || !divergence.payload.options?.some(({ id }) => id === mergeConflictOption)) continue;
    const item = byId.get(divergence.payload.refItemId);
    if (!item) continue;
    const attempt = actions.find(({ source, divergenceId }) =>
      source === "merge-conflict" && divergenceId === divergence.id);
    if (attempt) {
      if (item.status === "resolved" && events.some(({ kind, refId, seq }) =>
        kind === "worktree.merged" && refId === item.id && seq > attempt.conflictSeq)) {
        await decide(divergence, item);
      }
      continue;
    }
    if (item.status !== "active" || item.ownerState !== "waiting" || !idle.has(item.owner)) continue;
    const opened = events.find(({ kind, refId }) => kind === "divergence.opened" && refId === divergence.id);
    const conflict = events.findLast(({ kind, refId, seq }) =>
      kind === "worktree.conflict" && refId === item.id && seq < opened?.seq);
    const target = conflict?.payload.targetBranch;
    if (!target) continue;
    const feedback = `${mergeConflictFeedback} 在当前保留的任务工作副本中合并本地 ${target} 分支，`
      + "保留主线已有改动与本卡需求，解决冲突并完成 Git 合并。运行本卡验收，通过后用 `keel submit` 交回。";
    const agentId = item.owner;
    const runId = await assign(item, agentId, feedback);
    actions.push({ kind: "assign", source: "merge-conflict", itemId: item.id, agentId, runId,
      divergenceId: divergence.id, conflictSeq: conflict.seq });
    idle.delete(agentId);
  }
}
