import type { AgentDescriptor, BoardItem, BudgetSnapshot, LedgerEvent, LedgerEventKind, OwnerState } from "@keel/shared";
import { exhaustedText, readItemAutonomy } from "./autonomy";

export const HUMAN_ID = "human-owner";
export const SECRETARY_ID = "tianqing-secretary";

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
  "pi-secretary": "脑",
  [SECRETARY_ID]: "秘",
};

const SHORT_NAMES: Record<string, string> = {
  "codex-member": "Codex",
  "claude-member": "Claude",
  "agy-member": "Agy",
  "grok-member": "Grok",
  "dsh-member": "DeepSeek",
  "pi-member": "Pi",
  "pi-secretary": "Pi 秘书大脑",
  [SECRETARY_ID]: "天晴小秘书",
  [HUMAN_ID]: "你",
  "keel-dispatcher": "调度器",
};

/** Member identity colours (from the direction mock); unknown members fall back to ink. */
const IDENTITY: Record<string, string> = {
  "codex-member": "#0f766e",
  "claude-member": "#b85c38",
  "agy-member": "#0e7490",
  "grok-member": "#3f3f46",
  "dsh-member": "#4f6bd8",
  "pi-member": "#be185d",
};

export function agentColor(agentId: string | null | undefined): string {
  return (agentId && IDENTITY[agentId]) || "#55524c";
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
  ideas: { label: "灵感 · 假设", noun: "灵感" },
  proposals: { label: "提案 · 社会成长", noun: "提案" },
};

export function zoneOf(item: Pick<BoardItem, "zone">): ZoneKey {
  return (item.zone in ZONE_META ? item.zone : "tasks") as ZoneKey;
}

export const OWNER_STATE_LABEL: Record<OwnerState, string> = {
  idle: "无人认领",
  editing: "编辑中",
  waiting: "等待中",
  reviewing: "待复核",
  // Not "完成": only status = resolved means done (§5). A released "done" card was never approved.
  done: "待复核",
};

export function itemTitle(items: Map<string, BoardItem>, id: string | null | undefined): string {
  if (!id) return "";
  return items.get(id)?.title ?? "某张卡片";
}

/** One-line human description of a ledger event, used by the timeline and list view. */
export function describeEvent(event: LedgerEvent, items: Map<string, BoardItem>, agents: AgentDescriptor[]): string {
  const who = actorName(event.actor, agents);
  const p = event.payload;
  const title = itemTitle(items, event.refId) || String(p.title ?? "");
  switch (event.kind as string) {
    case "keel.node.set":
      return `${who}设置了「${title}」的龙骨结构`;
    case "keel.node.removed":
      return `${who}移除了「${title}」的龙骨结构`;
    case "run.queued":
      // The kernel files every run through the queue; `queued: false` means it starts right away.
      return p.queued === false ? `${who}接到「${title}」` : `${who}排队等着做「${title}」`;
    case "run.progress":
      return `${who}：${String(p.text ?? "")}`;
    case "run.cancelled": {
      // Since 8fdb835 the actor is whoever cancelled (human-owner) and the member is in payload.agentId.
      const member = typeof p.agentId === "string" && p.agentId !== event.actor ? actorName(p.agentId, agents) : null;
      const what = title ? `（「${title}」）` : "";
      return member ? `${who}取消了${member}的运行${what}` : `${who}的运行被取消${what}`;
    }
    case "artifact.added":
      return `${who}交了产物「${String(p.title ?? "")}」`;
    case "item.submitted": {
      if (p.skipReview) return `${who}提交了「${title}」，免复核直接完成`;
      const peer = event.refId ? readItemAutonomy(items.get(event.refId) ?? { payload: {} }).review === "peer" : false;
      return peer ? `${who}提交了「${title}」，等成员互审` : `${who}提交了「${title}」，等你复核`;
    }
    case "item.reviewed": {
      // `auto`: nobody reviewed it. Skip-review approves on submit; the one-off migration marks old done cards.
      if (p.auto === true) return p.migrated === true ? `「${title}」按旧流程记为完成` : `「${title}」免复核，自动记为完成`;
      const nth = typeof p.rejectionCount === "number" && p.verdict === "changes" ? `（第 ${p.rejectionCount} 次打回）` : "";
      return p.verdict === "approve" ? `${who}复核通过「${title}」` : `${who}打回了「${title}」${nth}${p.comment ? `：${String(p.comment)}` : ""}`;
    }
    /* ───── M6a autonomy / M6b worktree ───── */
    case "secretary.recommended": {
      const top = Array.isArray(p.candidates) ? (p.candidates[0] as { agentId?: string } | undefined) : undefined;
      const how = p.source === "llm" ? "秘书大脑" : "规则打分";
      return top?.agentId ? `秘书推荐「${title}」交给${actorName(top.agentId, agents)}（${how}）` : `秘书没找到适合「${title}」的成员`;
    }
    case "review.requested":
      return `秘书请${actorName(String(p.reviewerId ?? ""), agents)}复核${p.authorId ? `${actorName(String(p.authorId), agents)}交的` : ""}「${title}」`;
    case "swarm.offered": {
      const n = Array.isArray(p.itemIds) ? p.itemIds.length : 0;
      return `秘书邀请${actorName(String(p.agentId ?? ""), agents)}领卡：黑板上有 ${n} 张可自领的卡`;
    }
    case "claim.contested":
      return `${who}想领「${title}」，但${p.currentOwner ? actorName(String(p.currentOwner), agents) : "别人"}已经先领了`;
    case "budget.exhausted": {
      const reason = exhaustedText({ exhaustedReason: typeof p.reason === "string" ? p.reason : null, limits: (p.limits ?? {}) as BudgetSnapshot["limits"], used: (p.used ?? {}) as BudgetSnapshot["used"] });
      return `预算用完了（${reason}），内核不再派新活`;
    }
    case "worktree.created":
      return `为「${title}」开了工作副本，分支 ${String(p.branch ?? "")}`;
    case "worktree.merged": {
      const files = Array.isArray(p.filesChanged) ? p.filesChanged.length : 0;
      const sha = typeof p.commitSha === "string" && p.commitSha ? `，${p.commitSha.slice(0, 7)}` : "";
      return `「${title}」的分支 ${String(p.branch ?? "")} 已合回 ${String(p.targetBranch ?? "主分支")}（${files} 个文件${sha}）`;
    }
    case "worktree.conflict": {
      const files = Array.isArray(p.conflictFiles) ? (p.conflictFiles as string[]).join("、") : "";
      return `「${title}」的分支合回 ${String(p.targetBranch ?? "主分支")} 时冲突${files ? `：${files}` : ""}`;
    }
    case "worktree.removed":
      return `清理了「${title}」的工作副本${p.reason === "merged" ? "（已合回）" : p.reason === "abandoned" ? "（已放弃）" : ""}`;
  }
  switch (event.kind) {
    case "intent.set":
      return `${who}更新了项目目标「${String(p.title ?? "")}」`;
    case "item.created":
      return `${who}在${ZONE_META[(p.zone as ZoneKey) ?? "tasks"]?.noun ?? "黑板"}区写下「${String(p.title ?? title)}」`;
    case "proposal.submitted":
      return `${who}提交了提案「${String(p.title ?? title)}」`;
    case "item.amended":
      if (p.reason === "assign:options") return `${who}给「${title}」定了派活选项`;
      if (p.reason === "approve-subtask") return `${who}确认了子卡「${title}」`;
      return `${who}修订了「${title}」`;
    case "item.superseded":
      return `「${title}」被新版本替代`;
    case "owner.claimed":
      if (p.self === true) return `${who}自己领了「${title}」${typeof p.reason === "string" && p.reason ? `：${p.reason}` : ""}`;
      return `${who}认领了「${title}」`;
    case "owner.released":
      // Since the core loop, approval (or skip-review) releases the claim on the member's behalf.
      if (p.nextState === "done" && typeof p.previousOwner === "string" && p.previousOwner !== event.actor) {
        return `「${title}」完成，${actorName(p.previousOwner, agents)}的认领已释放`;
      }
      return `${who}放下了「${title}」`;
    case "divergence.opened":
      if (String(p.topic ?? "").startsWith("复核升级：")) return `${who}把复核升级成分歧「${String(p.topic)}」，等你拍板`;
      return `${who}发起分歧「${String(p.topic ?? title)}」`;
    case "divergence.resolved":
      return `分歧「${title}」已了结`;
    case "task.blocked":
      return `「${title}」受阻：${String(p.reason ?? "")}`;
    case "highlight.flagged":
      return `${who}标记了值得一看的发现「${title}」`;
    case "mail.sent":
      return `${who} → ${actorName(String(p.to ?? ""), agents)}：${String(p.subject ?? "")}`;
    case "briefing.created":
      return `秘书整理了简报：${String(p.headline ?? "")}`;
    case "briefing.handled":
      return `${who}已阅一条简报`;
    case "sovereign.decided":
      return `${who}行使主权：${SOVEREIGN_LABEL[String(p.action) as keyof typeof SOVEREIGN_LABEL] ?? String(p.action)}`;
    case "run.started":
      if (p.purpose === "self_check") return `${who}开始自查${title ? `「${title}」` : ""}`;
      if (p.purpose === "review") return `${who}开始复核${title ? `「${title}」` : ""}`;
      if (p.purpose === "swarm_offer") return `${who}在看黑板上可自领的卡`;
      return `${who}开始运行${title ? `，处理「${title}」` : ""}`;
    case "run.output": {
      const text = typeof p.text === "string" ? p.text.replace(/\s+/g, " ").trim() : "";
      return text ? `${who}：${text.length > 60 ? `${text.slice(0, 60)}…` : text}` : `${who}输出了一段内容`;
    }
    case "run.finished":
      // P1 kernels say the final state; older ones only ok / submitted.
      // Follows run.cancelled: this one says the member's process has actually stopped.
      if (p.state === "cancelled") return `${who}的进程已停下（取消生效）`;
      if (p.ok === false) return `${who}运行失败：${String(p.error ?? "")}`;
      if (p.purpose === "self_check") return `${who}完成自查${title ? `「${title}」` : ""}`;
      if (p.purpose === "review") return `${who}复核完毕${title ? `「${title}」` : ""}`;
      if (p.purpose === "swarm_offer") return `${who}看完了领卡邀请`;
      if (p.purpose === "recommend") return `秘书大脑给出了推荐`;
      if (p.state === "finished" && p.submitted === false) return `${who}运行结束，卡片受阻待处理`;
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
