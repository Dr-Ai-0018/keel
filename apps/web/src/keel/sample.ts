import { PRODUCT_LABEL } from "../lib/labels";
import { rollUp, type KeelNode, type KeelState, type KeelTree } from "./model";



let seq = 0;
function n(
  kind: KeelNode["kind"],
  title: string,
  state: KeelState,
  extra: Partial<KeelNode> = {},
): KeelNode {
  seq += 1;
  return { id: `sample:${seq}`, kind, title, state, lane: "main", children: [], branches: [], ...extra };
}

const done = (title: string, owner?: string) => n("task", title, "done", { owner });

function milestone(tag: string, title: string, children: KeelNode[], extra: Partial<KeelNode> = {}): KeelNode {
  return n("milestone", title, "todo", { tag, children, ...extra });
}

export function sampleKeel(): KeelTree {
  seq = 0;
  // Some past tasks carry their own steps, so folded stages still show where the work was.
  const did = (title: string, steps: string[]) => n("task", title, "done", { children: steps.map((s) => n("step", s, "done")) });
  const past = [
    milestone("阶段 1", "初始化", [did("项目初始化", ["目录骨架", "规则文件"]), done("MIT 署名")]),
    milestone("阶段 2", PRODUCT_LABEL.board, [did("任务与活动记录", ["事件活动记录", "任务表", "回放"]), done("单 Owner 锁"), did("决策操作", ["否决", "改向"]), done("HTTP/SSE 网关")]),
    milestone("阶段 3", "运行时", [did("原生可执行探测", ["PATH 扫描", "版本握手"]), done("进程树清理"), did("增量 JSONL", ["断点续读", "坏行跳过", "背压"])]),
    milestone("阶段 4", "唤醒", [done("定向邮件唤醒"), did("跳数熔断", ["计数", "冷却"]), did("六家适配器", ["Codex", "Claude", "其余四家"])]),
    milestone("阶段 5", "画布", [did("项目画布", ["分区", "任务"]), done("脉冲"), did(PRODUCT_LABEL.pendingDecision, ["分歧", "表决", "裁决"]), done("列表视图")]),
  ];

  const identity = n("task", "成员身份", "running", {
    owner: "codex-member",
    children: [
      n("step", "身份色", "done", { owner: "codex-member" }),
      n("step", "成员头像", "done", { owner: "codex-member" }),
      n("step", "运行光圈", "running", {
        owner: "codex-member",
        children: [
          n("step", "光圈样式", "done", { owner: "codex-member" }),
          n("step", "读写描边区分", "running", { owner: "codex-member" }),
        ],
      }),
      n("step", "空闲成员入画", "todo"),
    ],
  });

  const sideQuest = n("task", "OPFS 调研", "todo", {
    lane: "side",
    caption: "由你发起 · Claude 负责 · 完成后归档到产出",
    children: [
      n("task", "读 sqlite.ts", "done", { lane: "side", owner: "claude-member", ownerLabel: "Cl" }),
      n("task", "写调研笔记", "running", { lane: "side", owner: "claude-member", ownerLabel: "Cl" }),
    ],
  });

  const polish = milestone(
    "阶段 5.1",
    "视觉打磨",
    [
      done("构想居中", "claude-member"),
      done("分区有结构", "claude-member"),
      n("task", "连线降噪", "running", {
        owner: "claude-member",
        children: [
          n("step", "去掉辐射线", "done", { owner: "claude-member" }),
          n("step", "选中点亮关系", "running", { owner: "claude-member" }),
        ],
      }),
      identity,
      n("task", "人的侧栏", "claimed", {
        owner: "grok-member",
        children: [n("step", "调度助手入口", "claimed", { owner: "grok-member" }), n("step", "小地图", "todo")],
      }),
      n("task", "状态可视化", "todo"),
      n("task", PRODUCT_LABEL.roadmap, "todo", { isNew: true }),
    ],
    { branches: [sideQuest] },
  );

  const experiment = n("task", "Worker 直连 SQLite WAL", "todo", {
    lane: "experiment",
    caption: "若分歧选「另做试验」· 不合并即放弃",
    children: [n("task", "直连原型", "todo", { lane: "experiment" })],
  });

  const next = milestone(
    "阶段 6",
    "可动手的画布",
    [
      n("task", "画布建卡与发送指令", "todo"),
      n("task", "worktree 与写入提示", "todo"),
      n("task", "临时成员与支线", "todo"),
      n("task", "阅读提示与冲突检测", "todo"),
      n("task", "拖动整理项目任务", "todo"),
      n("task", "自治调度器方案", "todo"),
    ],
    { branches: [experiment] },
  );

  const root = n("root", "验证多模型共创闭环", "todo", { children: [...past, polish, next] });
  return { root: rollUp(root), goal: { title: "v0.1", caption: "成员自治跑通" }, sample: true };
}
