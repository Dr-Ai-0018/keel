import { rollUp, type KeelNode, type KeelState, type KeelTree } from "./model";

/**
 * Illustrative keel from the direction mock (frame D). Shown only with `?keel=sample`
 * and always labelled as sample data: it is a picture of the idea, not real progress.
 */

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
  const past = [
    milestone("M1", "初始化", [done("awz 初始化"), done("MIT 署名")]),
    milestone("M2", "黑板", [done("双轨黑板"), done("单 Owner 锁"), done("主权动作"), done("HTTP/SSE 网关")]),
    milestone("M3", "运行时", [done("原生可执行探测"), done("进程树清理"), done("增量 JSONL")]),
    milestone("M4", "唤醒", [done("定向邮件唤醒"), done("跳数熔断"), done("六家适配器")]),
    milestone("M5", "画布", [done("共享背景画布"), done("脉冲"), done("决策剧场"), done("列表视图")]),
  ];

  const identity = n("task", "成员身份", "running", {
    owner: "codex-member",
    children: [
      n("step", "身份色", "done", { owner: "codex-member" }),
      n("step", "就座头像", "done", { owner: "codex-member" }),
      n("step", "运行光圈", "running", {
        owner: "codex-member",
        children: [
          n("step", "光圈样式", "done", { owner: "codex-member" }),
          n("step", "读写描边区分", "running", { owner: "codex-member" }),
        ],
      }),
      n("step", "休息区入画", "todo"),
    ],
  });

  const sideQuest = n("task", "OPFS 调研", "todo", {
    lane: "side",
    caption: "由你发起 · 小苔在做 · 汇回后进「产出 · 报告」",
    children: [
      n("task", "读 sqlite.ts", "done", { lane: "side", owner: "claude-member", ownerLabel: "苔" }),
      n("task", "写调研笔记", "running", { lane: "side", owner: "claude-member", ownerLabel: "苔" }),
    ],
  });

  const polish = milestone(
    "M5.1",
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
        children: [n("step", "秘书胶囊", "claimed", { owner: "grok-member" }), n("step", "小地图", "todo")],
      }),
      n("task", "状态可视化", "todo"),
      n("task", "龙骨视图", "todo", { isNew: true }),
    ],
    { branches: [sideQuest] },
  );

  const experiment = n("task", "Worker 直连 SQLite WAL", "todo", {
    lane: "experiment",
    caption: "若分歧选「另做试验」· 不汇回即放弃",
    children: [n("task", "直连原型", "todo", { lane: "experiment" })],
  });

  const next = milestone(
    "M6",
    "可动手的画布",
    [
      n("task", "M6a 画布建卡与点名", "todo"),
      n("task", "M6b worktree 与写冒泡", "todo"),
      n("task", "M6c 临时成员与支线", "todo"),
      n("task", "M6d 读冒泡与撞车雷达", "todo"),
      n("task", "M6e 拖入背景板整理", "todo"),
      n("task", "自治调度器方案", "todo"),
    ],
    { branches: [experiment] },
  );

  const root = n("root", "验证多模型共创闭环", "todo", { children: [...past, polish, next] });
  return { root: rollUp(root), goal: { title: "v0.1", caption: "蜂群自治跑通" }, sample: true };
}
