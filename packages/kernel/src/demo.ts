import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readKeelPayload, type AgentDescriptor, type BoardItem, type DivergenceOption, type KeelPayload } from "@keel/shared";
import { createKernel, type KeelKernel } from "./kernel.ts";
import { createHttpServer } from "./api/server.ts";

/**
 * Demo society: an in-memory kernel whose six members all run on the mock adapter,
 * driven by a small scripted loop so visual clients get a realistic event stream
 * without invoking any real CLI harness.
 */

const MEMBER_IDS = ["codex-member", "claude-member", "agy-member", "grok-member", "dsh-member", "pi-member"] as const;

const TASK_POOL: Array<[string, string]> = [
  ["事件时间线", "把只追加账本画成可回溯的龙骨"],
  ["SSE 断线重连", "断线后按 afterSeq 补拉，seq 去重"],
  ["成员详情面板", "展示会话、能力标签与最近运行"],
  ["提案投票原型", "过半支持后提交人类审议"],
  ["workers 接入说明", "Python Worker 通过 HTTP 读写黑板"],
];

const ARTIFACT_POOL: Array<[string, string]> = [
  ["调度压测记录", "100 次邮件唤醒，0 次死循环"],
  ["黑板 schema 说明", "六分区字段与 payload 约定"],
  ["唤醒链路日志", "mail → run.started → run.finished 全链路"],
  ["会话续接实测", "六大 Harness 均提取到原生 sessionId"],
  ["前端事件映射表", "每类账本事件对应的画面反馈"],
  ["权限边界备忘", "提案不能自动改核心权限"],
];

const DIVERGENCE_POOL: Array<{ topic: string; summary: string; options: Array<[string, string]> }> = [
  {
    topic: "工作台前端框架选型",
    summary: "两位成员对 apps/web 的基础框架意见不同",
    options: [
      ["React + React Flow", "画布生态成熟，Agent 写起来稳定"],
      ["Svelte 5 + 自研画布", "包体更小，实时动画更轻"],
    ],
  },
  {
    topic: "Worker 回写黑板的方式",
    summary: "外部 Worker 应该走 HTTP 还是直接写 SQLite",
    options: [
      ["统一走 HTTP API", "跨语言友好，权限集中"],
      ["直连 SQLite WAL", "零网络开销，适合大批量写入"],
    ],
  },
];

export interface DemoSociety {
  step(): Promise<string>;
}

/** Milestones and parent cards are structure on the keel, not slices anyone claims. */
function isClaimableSlice(item: BoardItem, tasks: BoardItem[]): boolean {
  if (readKeelPayload(item).keel.kind === "milestone") return false;
  return !tasks.some((other) => readKeelPayload(other).keel.parent === item.id);
}

/** The milestone being worked on: the first open one in keel order. */
function currentMilestone(board: KeelKernel["board"]): BoardItem | undefined {
  return board
    .listItems({ zone: "tasks", status: "active" })
    .filter((item) => readKeelPayload(item).keel.kind === "milestone")
    .sort((a, b) => (readKeelPayload(a).keel.order ?? 0) - (readKeelPayload(b).keel.order ?? 0))[0];
}

export function seedDemoBoard(kernel: KeelKernel): BoardItem {
  const { board } = kernel;
  board.setIntent("human-owner", "多模型群聊工作台", "先做一个能看所有 Agent 聊天的窗口");
  const intent = board.setIntent(
    "human-owner",
    "验证多模型共创闭环",
    "人类轻主导、固定秘书协调、蜂群自治：让异构 Agent 围绕共享背景协作，并在关键分歧处把决定权交还给人",
  );
  const link = (ids: string[]) => ({ links: { derivedFrom: ids } });

  // The main checklist as keel structure (payload.keel): three walked milestones and the current one.
  const card = (title: string, summary: string, author: string, keel: KeelPayload, kind = "task") =>
    board.createItem({ zone: "tasks", kind, title, summary, author, payload: { ...link([keel.parent ?? intent.id]), keel } });
  const milestone = (order: number, tag: string, title: string, summary: string) =>
    card(title, summary, "human-owner", { kind: "milestone", order, tag }, "milestone");
  const finish = (item: BoardItem, owner: string) => {
    board.claimOwner(item.id, owner, "editing");
    board.releaseOwner(item.id, owner, "done");
    board.amendItem({ itemId: item.id, actor: owner, status: "resolved", reason: "done" });
  };
  const walked = (order: number, tag: string, title: string, summary: string, tasks: Array<[string, string, string]>) => {
    const stage = milestone(order, tag, title, summary);
    const done = tasks.map(([taskTitle, taskSummary, owner], index) => {
      const task = card(taskTitle, taskSummary, owner, { parent: stage.id, order: index + 1 });
      finish(task, owner);
      return task;
    });
    board.amendItem({ itemId: stage.id, actor: "human-owner", status: "resolved", reason: "milestone done" });
    return done;
  };

  const [blackboard] = walked(2, "M2", "双轨黑板", "活快照 + 只追加账本", [
    ["SQLite 双轨黑板", "WAL 活快照 + 只追加账本", "codex-member"],
    ["单 Owner 锁", "一个切片同一时刻只有一个持有人", "claude-member"],
    ["主权动作", "采纳、再议、另做试验", "grok-member"],
  ]);
  walked(3, "M3", "运行时", "六大 Harness 真机接入", [
    ["原生可执行探测", "PATH 扫描与版本握手", "agy-member"],
    ["增量 JSONL", "断点续读、坏行跳过", "pi-member"],
  ]);
  walked(4, "M4", "唤醒", "定向邮件自动唤醒", [
    ["自动唤醒调度", "定向邮件唤醒，最大跳数熔断", "dsh-member"],
    ["跳数熔断", "maxAutoWakeHops 防死循环", "codex-member"],
  ]);

  const canvas = milestone(5, "M5", "蜂群社会画布", "画布即共享背景");
  finish(card("共享背景画布", "分区与卡片", "claude-member", { parent: canvas.id, order: 1 }), "claude-member");
  const seating = card("成员就座与脉冲", "持有切片的成员坐在卡片上", "codex-member", { parent: canvas.id, order: 2 });
  finish(card("就座头像", "身份色与头像", "codex-member", { parent: seating.id, order: 1 }), "codex-member");
  card("读写脉冲", "读写事件画成脉冲", "codex-member", { parent: seating.id, order: 2 });
  card("决策剧场", "分歧时把三种动作交给人", "grok-member", { parent: canvas.id, order: 3 });
  card("龙骨视图", "把主线清单画成龙骨", "human-owner", { parent: canvas.id, order: 4 });
  card("OPFS 调研", "浏览器端能否直接读黑板快照", "human-owner", { parent: canvas.id, order: 5, lane: "side" });

  board.createItem({
    zone: "artifacts",
    kind: "report",
    title: "Harness 实测报告",
    summary: "六大成员 6/6 真机通过",
    author: "claude-member",
    filePath: "workspace/reports/harness-6of6.md",
    payload: link([blackboard!.id]),
  });
  board.createItem({
    zone: "ideas",
    kind: "hypothesis",
    title: "接入 PyTorch Worker",
    summary: "猜想：科研脚本可以作为专项成员加入",
    author: "pi-member",
    payload: link([intent.id]),
  });
  board.createItem({
    zone: "proposals",
    kind: "proposal",
    title: "秘书职位轮换制",
    summary: "秘书按任期轮换，任职前公开收益与代价",
    author: "grok-member",
    payload: { ...link([intent.id]), support: ["grok-member", "agy-member"], electorate: 6 },
  });
  return intent;
}

export function createDemoSociety(kernel: KeelKernel, random: () => number = Math.random): DemoSociety {
  const { board, runtime } = kernel;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const taskPool = [...TASK_POOL];
  const artifactPool = [...ARTIFACT_POOL];
  const divergencePool = [...DIVERGENCE_POOL];
  let steps = 0;

  const ownedBy = (agentId: string) =>
    board
      .listItems({ zone: "tasks", owner: agentId })
      .find((item) => item.ownerState === "editing" || item.ownerState === "reviewing");
  const openTasks = () => {
    const tasks = board.listItems({ zone: "tasks" });
    return tasks.filter((item) => item.status === "active" && !item.owner && item.ownerState !== "done" && isClaimableSlice(item, tasks));
  };
  const working = () => MEMBER_IDS.filter((id) => ownedBy(id));
  const idle = () => MEMBER_IDS.filter((id) => !ownedBy(id));
  const intentId = () => board.getActiveIntent()?.id;
  const keelUnderCurrent = (): { keel?: KeelPayload } => {
    const stage = currentMilestone(board);
    return stage ? { keel: { parent: stage.id } } : {};
  };

  async function claim(agentId: string, task: BoardItem, state: "editing" | "reviewing" = "editing"): Promise<string> {
    board.claimOwner(task.id, agentId, state);
    await runtime.invokeAgent(agentId, `开始处理「${task.title}」`, { sliceId: task.id });
    return `${agentId} claimed ${task.title}`;
  }

  async function step(): Promise<string> {
    steps += 1;
    const busy = working();
    const free = idle();
    const open = openTasks();
    const hasOpenDivergence = board.listItems({ zone: "divergences", status: "active" }).length > 0;

    if (!hasOpenDivergence && busy.length >= 2 && divergencePool.length > 0 && steps % 14 === 0) {
      const spec = divergencePool.shift()!;
      const [a, b] = busy;
      const options: DivergenceOption[] = spec.options.map(([label, rationale], index) => ({
        id: `opt-${index + 1}`,
        proposedBy: index === 0 ? a! : b!,
        label,
        rationale,
        risks: index === 0 ? ["依赖体量偏大"] : ["生态与组件储备不足"],
      }));
      board.sendMail({ from: a!, to: b!, subject: `关于「${spec.topic}」`, body: "我们意见不一致，交给人类看看？" });
      const divergence = board.openDivergence(a!, spec.topic, spec.summary, options);
      // Record which slice the disagreement came from, so an experiment grows from there on the keel.
      board.amendItem({ itemId: divergence.id, actor: a!, payloadPatch: { keel: { parent: ownedBy(a!)!.id } }, reason: "keel" });
      return `divergence ${spec.topic}`;
    }

    const roll = random();
    if ((roll < 0.25 || busy.length < 2) && free.length > 0 && open.length > 0) {
      return claim(pick(free), pick(open));
    }
    if (roll < 0.32 && free.length > 0 && open.length === 0 && taskPool.length > 0) {
      const [title, summary] = taskPool.shift()!;
      const agentId = pick(free);
      const task = board.createItem({
        zone: "tasks",
        kind: "task",
        title,
        summary,
        author: agentId,
        payload: { links: { derivedFrom: [intentId()].filter(Boolean) }, ...keelUnderCurrent() },
      });
      return claim(agentId, task);
    }
    if (roll < 0.32 && free.length > 0 && open.length === 0 && taskPool.length === 0) {
      // Nothing new to start: someone picks up a finished slice for review.
      const tasks = board.listItems({ zone: "tasks" });
      const done = tasks.filter((item) => item.status === "active" && !item.owner && item.ownerState === "done" && isClaimableSlice(item, tasks));
      if (done.length > 0) {
        const agentId = pick(free);
        const task = pick(done);
        await claim(agentId, task, "reviewing");
        return `${agentId} reviewing ${task.title}`;
      }
    }
    if (roll < 0.55 && busy.length > 0) {
      const agentId = pick(busy);
      const slice = ownedBy(agentId)!;
      if (artifactPool.length > 0) {
        const [title, summary] = artifactPool.shift()!;
        board.createItem({
          zone: "artifacts",
          kind: "artifact",
          title,
          summary,
          author: agentId,
          payload: { links: { derivedFrom: [slice.id] } },
        });
        return `${agentId} wrote ${title}`;
      }
      const base = slice.summary.replace(/（进度 \d+%）$/, "");
      const progress = Math.min(95, Number(/（进度 (\d+)%）$/.exec(slice.summary)?.[1] ?? 0) + 15);
      board.amendItem({ itemId: slice.id, actor: agentId, summary: `${base}（进度 ${progress}%）`, reason: "progress" });
      return `${agentId} amended ${slice.title}`;
    }
    if (roll < 0.72 && busy.length > 0) {
      const from = pick(busy);
      const to = pick(MEMBER_IDS.filter((id) => id !== from));
      const slice = ownedBy(from)!;
      board.sendMail({ from, to, subject: `请看「${slice.title}」`, body: "帮我核对一下思路", refItemId: slice.id });
      return `${from} mailed ${to}`;
    }
    if (roll < 0.82 && busy.length > 2) {
      const agentId = pick(busy);
      const slice = ownedBy(agentId)!;
      board.releaseOwner(slice.id, agentId, "done");
      return `${agentId} finished ${slice.title}`;
    }
    const openHighlights = kernel.secretary.listBriefings("open").filter((b) => b.triggerKind !== "divergence.opened");
    if (roll < 0.86 && busy.length > 0 && openHighlights.length === 0 && steps % 9 === 0) {
      const agentId = pick(busy);
      const slice = ownedBy(agentId)!;
      board.flagHighlight(slice.id, agentId, "这里有个意外发现，值得人类看一眼");
      return `${agentId} highlighted ${slice.title}`;
    }
    if (busy.length > 0) {
      const agentId = pick(busy);
      const slice = ownedBy(agentId)!;
      await runtime.invokeAgent(agentId, `继续推进「${slice.title}」`, { sliceId: slice.id });
      return `${agentId} re-read context`;
    }
    return "idle";
  }

  return { step };
}

export function createDemoKernel(options: { simulateThinking?: boolean } = {}): KeelKernel {
  const simulateThinking = options.simulateThinking ?? true;
  const kernel = createKernel(
    { dbPath: ":memory:", workspaceDir: path.join(os.tmpdir(), "keel-demo-workspace") },
    {
      autoWake: true,
      maxAutoWakeHops: 2,
      mockHandler: async (agent, packet) => {
        if (simulateThinking) {
          // Long enough that a running member stays visibly running for a few seconds.
          await new Promise((resolve) => setTimeout(resolve, 3500 + Math.random() * 2500));
        }
        return `[${agent.name}] 已阅读构想「${packet.intent?.title ?? "无"}」，收件 ${packet.inbox.length} 封`;
      },
    },
  );
  for (const agent of kernel.runtime.listAgents()) {
    if ((MEMBER_IDS as readonly string[]).includes(agent.id)) {
      const mocked: AgentDescriptor = { ...agent, adapter: "mock" };
      kernel.runtime.registerAgent(mocked);
    }
  }
  return kernel;
}

async function main(): Promise<void> {
  const kernel = createDemoKernel();
  seedDemoBoard(kernel);
  const society = createDemoSociety(kernel);
  const server = createHttpServer(kernel);
  const intervalMs = Number(process.env.KEEL_DEMO_INTERVAL_MS ?? 1600);
  let running = false;

  server.listen(kernel.config.port, kernel.config.host, () => {
    console.log(`Keel demo society listening at http://${kernel.config.host}:${kernel.config.port}`);
    console.log("All members run on the mock adapter; data lives in memory only.");
  });

  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    society
      .step()
      .catch((err: unknown) => console.error("[demo] step failed:", err instanceof Error ? err.message : err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  const shutdown = () => {
    clearInterval(timer);
    server.close(() => {
      kernel.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
