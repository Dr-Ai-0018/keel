import type { AgentDescriptor,BoardItem,BudgetSnapshot,LedgerEvent,LedgerEventKind,OwnerState,ReviewPolicy,RunPurpose } from "@keel/shared";
import { exhaustedText,readItemAutonomy } from "./autonomy";

export const HUMAN_ID = "human-owner";
export const SECRETARY_ID = "tianqing-secretary";

export const PRODUCT_LABEL = {
  task: "任务",
  milestone: "里程碑",
  decision: "决策",
  pendingDecision: "待决策",
  assistant: "调度助手",
  activity: "活动记录",
  board: "项目看板",
  roadmap: "路线图",
  selfClaim: "主动认领",
  claimable: "可主动认领",
  assign: "分配任务",
  reassign: "重新分配",
  recommendation: "成员推荐",
} as const;

export const REVIEW_LABEL: Record<ReviewPolicy, string> = {
  human: "用户审核",
  peer: "成员交叉审核",
  none: "无需审核",
};

export const PURPOSE_LABEL: Record<RunPurpose, string> = {
  task: "执行任务",
  self_check: "自查",
  review: "审核",
  swarm_offer: "认领邀请",
  swarm_bid: "报名",
  recommend: "推荐",
};

/** Every ledger kind the kernel can stream; EventSource needs one listener per named event. */
export const LEDGER_KINDS = [
  "intent.set",
  "item.created",
  "item.amended",
  "item.superseded",
  "keel.node.set",
  "keel.node.removed",
  "owner.claimed",
  "owner.released",
  "divergence.opened",
  "divergence.resolved",
  "task.blocked",
  "highlight.flagged",
  "mail.sent",
  "proposal.submitted",
  "briefing.created",
  "briefing.handled",
  "sovereign.decided",
  "run.started",
  "run.output",
  "run.finished",
] as const satisfies readonly LedgerEventKind[];

const INITIALS: Record<string, string> = {
  "codex-member": "Cx",
  "claude-member": "Cl",
  "agy-member": "Ag",
  "grok-member": "Gr",
  "dsh-member": "DS",
  "pi-member": "Pi",
  "pi-secretary": "Pi",
  [SECRETARY_ID]: "助",
};

const SHORT_NAMES: Record<string, string> = {
  "codex-member": "Codex",
  "claude-member": "Claude",
  "agy-member": "Agy",
  "grok-member": "Grok",
  "dsh-member": "DeepSeek",
  "pi-member": "Pi",
  "pi-secretary": "Pi 调度助手",
  [SECRETARY_ID]: PRODUCT_LABEL.assistant,
  [HUMAN_ID]: "你",
  "keel-dispatcher": "调度器",
};


const IDENTITY: Record<string, string> = {
  "codex-member": "var(--color-member-codex)",
  "claude-member": "var(--color-member-claude)",
  "agy-member": "var(--color-member-agy)",
  "grok-member": "var(--color-member-grok)",
  "dsh-member": "var(--color-member-deepseek)",
  "pi-member": "var(--color-member-pi)",
};

export function agentColor(agentId: string | null | undefined): string {
  return (agentId && IDENTITY[agentId]) || "var(--color-ink-2)";
}

export function initialsOf(agentId: string): string {
  return INITIALS[agentId] ?? agentId.slice(0, 2);
}

export function agentInitials(agent: Pick<AgentDescriptor, "id" | "name">): string {
  return INITIALS[agent.id] ?? agent.name.slice(0, 2);
}

/** The members the kernel last listed; the store keeps it current so `actorName(id)` needs no list. */
let knownNames = new Map<string, string>();

export function setKnownAgents(agents: Array<Pick<AgentDescriptor, "id" | "name">>): void {
  knownNames = new Map(agents.filter((a) => a.name).map((a) => [a.id, a.name]));
}

/** A member's display name: our short name for the known CLIs, else the name the kernel registered, else the id. */
export function actorName(actorId: string | null | undefined, agents?: AgentDescriptor[]): string {
  if (!actorId) return "未知";
  if (SHORT_NAMES[actorId]) return SHORT_NAMES[actorId]!;
  return agents?.find((agent) => agent.id === actorId)?.name ?? knownNames.get(actorId) ?? actorId;
}

export type ZoneKey = "intent" | "tasks" | "divergences" | "artifacts" | "ideas" | "proposals";

export const ZONE_META: Record<ZoneKey, { label: string; noun: string }> = {
  intent: { label: "项目目标", noun: "目标" },
  tasks: { label: "任务", noun: "任务" },
  divergences: { label: "分歧", noun: "分歧" },
  artifacts: { label: "产出", noun: "产出" },
  ideas: { label: "想法", noun: "想法" },
  proposals: { label: "提案", noun: "提案" },
};

export function zoneOf(item: Pick<BoardItem, "zone">): ZoneKey {
  return (item.zone in ZONE_META ? item.zone : "tasks") as ZoneKey;
}

export const OWNER_STATE_LABEL: Record<OwnerState, string> = {
  idle: "无人认领",
  editing: "编辑中",
  waiting: "等待中",
  reviewing: "待审核",
  // Releasing a claim does not approve the submitted result.
  done: "待审核",
};

export function itemTitle(items: Map<string, BoardItem>, id: string | null | undefined): string {
  if (!id) return "";
  return items.get(id)?.title ?? "未命名任务";
}

/** One-line human description of a ledger event, used by the timeline and list view. */
export function describeEvent(event: LedgerEvent, items: Map<string, BoardItem>, agents: AgentDescriptor[]): string {
  const who = actorName(event.actor, agents);
  const p = event.payload;
  const title = itemTitle(items, event.refId) || String(p.title ?? "");
  switch (event.kind as string) {
    case "keel.node.set":
      return `${who}设置了「${title}」的路线图结构`;
    case "keel.node.removed":
      return `${who}移除了「${title}」的路线图结构`;
    case "run.queued":
      // The kernel files every run through the queue; `queued: false` means it starts right away.
      return p.queued === false ? `${who}已接收「${title}」` : `${who}等待执行「${title}」`;
    case "run.progress":
      return `${who}：${String(p.text ?? "")}`;
    case "run.cancelled": {

      const member = typeof p.agentId === "string" && p.agentId !== event.actor ? actorName(p.agentId, agents) : null;
      const what = title ? `（「${title}」）` : "";
      return member ? `${who}取消了${member}的运行${what}` : `${who}的运行被取消${what}`;
    }
    case "artifact.added":
      return `${who}提交了产出「${String(p.title ?? "")}」`;
    case "item.submitted": {
      if (p.skipReview) return `${who}提交了「${title}」，无需审核直接完成`;
      const peer = event.refId ? readItemAutonomy(items.get(event.refId) ?? { payload: {} }).review === "peer" : false;
      return peer ? `${who}提交了「${title}」，等待成员交叉审核` : `${who}提交了「${title}」，等待审核`;
    }
    case "item.reviewed": {
      // `auto`: nobody reviewed it. Skip-review approves on submit; the one-off migration marks old done cards.
      if (p.auto === true) return p.migrated === true ? `「${title}」按旧流程记为完成` : `「${title}」无需审核，自动记为完成`;
      const nth = typeof p.rejectionCount === "number" && p.verdict === "changes" ? `（第 ${p.rejectionCount} 次退回）` : "";
      return p.verdict === "approve" ? `${who}审核通过「${title}」` : `${who}退回了「${title}」${nth}${p.comment ? `：${String(p.comment)}` : ""}`;
    }

    case "secretary.recommended": {
      const top = Array.isArray(p.candidates) ? (p.candidates[0] as { agentId?: string } | undefined) : undefined;
      const how = p.source === "llm" ? "调度助手" : "规则评分";
      return top?.agentId ? `成员推荐「${title}」交给${actorName(top.agentId, agents)}（${how}）` : `调度助手未找到适合「${title}」的成员`;
    }
    case "review.requested":
      return `调度助手请${actorName(String(p.reviewerId ?? ""), agents)}审核${p.authorId ? `${actorName(String(p.authorId), agents)}交的` : ""}「${title}」`;
    case "swarm.offered": {
      const n = Array.isArray(p.itemIds) ? p.itemIds.length : 0;
      return `调度助手邀请${actorName(String(p.agentId ?? ""), agents)}认领任务：项目看板上有 ${n} 项可认领任务`;
    }
    case "claim.contested":
      return `${who}申请认领「${title}」，但${p.currentOwner ? actorName(String(p.currentOwner), agents) : "其他成员"}已认领`;
    case "budget.exhausted": {
      const reason = exhaustedText({ exhaustedReason: typeof p.reason === "string" ? p.reason : null, limits: (p.limits ?? {}) as BudgetSnapshot["limits"], used: (p.used ?? {}) as BudgetSnapshot["used"] });
      return `预算已耗尽（${reason}），已暂停分配新任务`;
    }
    case "worktree.created":
      return `已为「${title}」创建工作副本，分支 ${String(p.branch ?? "")}`;
    case "worktree.merged": {
      const files = Array.isArray(p.filesChanged) ? p.filesChanged.length : 0;
      const sha = typeof p.commitSha === "string" && p.commitSha ? `，${p.commitSha.slice(0, 7)}` : "";
      return `「${title}」的分支 ${String(p.branch ?? "")} 已合并到 ${String(p.targetBranch ?? "主分支")}（${files} 个文件${sha}）`;
    }
    case "worktree.conflict": {
      const files = Array.isArray(p.conflictFiles) ? (p.conflictFiles as string[]).join("、") : "";
      return `「${title}」的分支合并到 ${String(p.targetBranch ?? "主分支")} 时冲突${files ? `：${files}` : ""}`;
    }
    case "worktree.removed":
      return `已清理「${title}」的工作副本${p.reason === "merged" ? "（已合并）" : p.reason === "abandoned" ? "（已放弃）" : ""}`;
  }
  switch (event.kind) {
    case "intent.set":
      return `${who}更新了项目目标「${String(p.title ?? "")}」`;
    case "item.created":
      return `${who}在${ZONE_META[(p.zone as ZoneKey) ?? "tasks"]?.noun ?? "项目看板"}区写下「${String(p.title ?? title)}」`;
    case "proposal.submitted":
      return `${who}提交了提案「${String(p.title ?? title)}」`;
    case "item.amended":
      if (p.reason === "assign:options") return `${who}给「${title}」设置了分配选项`;
      if (p.reason === "approve-subtask") return `${who}确认了子任务「${title}」`;
      return `${who}修订了「${title}」`;
    case "item.superseded":
      return `「${title}」被新版本替代`;
    case "owner.claimed":
      if (p.self === true) return `${who}主动认领了「${title}」${typeof p.reason === "string" && p.reason ? `：${p.reason}` : ""}`;
      return `${who}认领了「${title}」`;
    case "owner.released":

      if (p.nextState === "done" && typeof p.previousOwner === "string" && p.previousOwner !== event.actor) {
        return `「${title}」完成，${actorName(p.previousOwner, agents)}的认领已释放`;
      }
      return `${who}释放了「${title}」的认领`;
    case "divergence.opened":
      if (String(p.topic ?? "").startsWith("审核升级：")) return `${who}把审核升级成分歧「${String(p.topic)}」，待决策`;
      return `${who}发起分歧「${String(p.topic ?? title)}」`;
    case "divergence.resolved":
      return `分歧「${title}」已解决`;
    case "task.blocked":
      return `「${title}」受阻：${String(p.reason ?? "")}`;
    case "highlight.flagged":
      return `${who}标记了发现「${title}」`;
    case "mail.sent":
      return `${who} → ${actorName(String(p.to ?? ""), agents)}：${String(p.subject ?? "")}`;
    case "briefing.created":
      return `调度助手整理了简报：${String(p.headline ?? "")}`;
    case "briefing.handled":
      return `${who}已读一条简报`;
    case "sovereign.decided":
      return `${who}作出决策：${SOVEREIGN_LABEL[String(p.action) as keyof typeof SOVEREIGN_LABEL] ?? String(p.action)}`;
    case "run.started":
      if (p.purpose === "self_check") return `${who}开始自查${title ? `「${title}」` : ""}`;
      if (p.purpose === "review") return `${who}开始审核${title ? `「${title}」` : ""}`;
      if (p.purpose === "swarm_offer") return `${who}正在查看可认领任务`;
      return `${who}开始运行${title ? `，处理「${title}」` : ""}`;
    case "run.output": {
      const text = typeof p.text === "string" ? p.text.replace(/\s+/g, " ").trim() : "";
      return text ? `${who}：${text.length > 60 ? `${text.slice(0, 60)}…` : text}` : `${who}输出了一段内容`;
    }
    case "run.finished":

      // Follows run.cancelled: this one says the member's process has actually stopped.
      if (p.state === "cancelled") return `${who}的进程已停下（取消生效）`;
      if (p.ok === false) return `${who}运行失败：${String(p.error ?? "")}`;
      if (p.purpose === "self_check") return `${who}完成自查${title ? `「${title}」` : ""}`;
      if (p.purpose === "review") return `${who}审核完毕${title ? `「${title}」` : ""}`;
      if (p.purpose === "swarm_offer") return `${who}看完了认领邀请`;
      if (p.purpose === "recommend") return `调度助手给出了推荐`;
      if (p.state === "finished" && p.submitted === false) return `${who}运行结束，任务受阻待处理`;
      return p.submitted === false ? `${who}运行结束但没有提交${title ? `「${title}」` : ""}` : `${who}完成一次运行`;
    default:
      return `${who} · ${event.kind}`;
  }
}

export const SOVEREIGN_LABEL = {
  adopt: "采纳方案",
  debate: "继续辩论",
  override_experiment: "坚持做实验",
} as const;

export function relativeTime(iso: string, now = Date.now()): string {
  const diff = Math.max(0, now - new Date(iso).getTime());
  if (diff < 45_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}
