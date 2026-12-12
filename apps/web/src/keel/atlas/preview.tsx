import { t } from "../../lib/i18n";
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../styles.css";
import { rollUp, type KeelNode, type KeelState, type KeelTree } from "../model";
import { sampleKeel } from "../sample";
import { DragonAtlas } from "./DragonAtlas";

type PresetKey = "3" | "7" | "12";

function makeNode(
  id: string,
  kind: KeelNode["kind"],
  title: string,
  state: KeelState,
  extra: Partial<KeelNode> = {},
): KeelNode {
  return { id, kind, title, state, lane: "main", children: [], branches: [], ...extra };
}

function makeMilestone(
  idx: number,
  tag: string,
  title: string,
  doneCount: number,
  totalCount: number,
  runningOne = false,
): KeelNode {
  const tasks: KeelNode[] = Array.from({ length: totalCount }, (_, i) => {
    const state: KeelState =
      i < doneCount ? "done" : runningOne && i === doneCount ? "running" : "todo";
    return makeNode(`m${idx}-t${i + 1}`, "task", `任务 ${i + 1}`, state);
  });
  return makeNode(`m-${idx}`, "milestone", title, "todo", { tag, children: tasks });
}

function presetThree(): KeelTree {
  const root = makeNode("root-3", "root", "轻量原型验证", "todo", {
    children: [
      makeMilestone(1, "阶段 1", "脚手架与协议", 3, 3),
      makeMilestone(2, "阶段 2", "核心流转闭环", 2, 4, true),
      makeMilestone(3, "阶段 3", "首版联调发布", 0, 3),
    ],
  });
  return {
    root: rollUp(root),
    goal: { title: "v0.1 原型", caption: "最小闭环跑通" },
    sample: true,
  };
}

function presetTwelve(): KeelTree {
  const specs: Array<[string, string, number, number, boolean?]> = [
    ["阶段 1", "仓库骨架", 3, 3],
    ["阶段 2", "任务与活动记录", 4, 4],
    ["阶段 3", "单主锁定", 3, 3],
    ["阶段 4", "任务调度", 4, 4],
    ["阶段 5", "六家接入", 6, 6],
    ["阶段 6", "邮件唤醒", 4, 4],
    ["阶段 7", "共享画布", 5, 5],
    ["阶段 8", "路线图结构", 5, 5],
    ["阶段 9", "图鉴路线图", 3, 6, true],
    ["阶段 10", "工作树隔离", 0, 5],
    ["阶段 11", "自主调度", 0, 4],
    ["阶段 12", "正式发布", 0, 4],
  ];
  const root = makeNode("root-12", "root", "Keel 全周期共创蓝图", "todo", {
    children: specs.map(([tag, title, done, total, run], i) =>
      makeMilestone(i + 1, tag, title, done, total, Boolean(run)),
    ),
  });
  return {
    root: rollUp(root),
    goal: { title: "v1.0 正式版", caption: "成员自治协同" },
    sample: true,
  };
}

const DARK_VARS: Record<string, string> = {
  "--color-canvas": "#161513",
  "--color-canvas-dot": "#2b2824",
  "--color-surface": "#211f1c",
  "--color-surface-muted": "#292622",
  "--color-ink": "#f2efe9",
  "--color-ink-2": "#c7c1b6",
  "--color-ink-3": "#979084",
  "--color-line": "#35312b",
  "--color-line-strong": "#4c463d",
  "--color-intent": "#818cf8",
  "--color-bone": "#e8e4da",
  "--color-bone-shade": "#bab4a6",
  "--color-bone-deep": "#7d776b",
  "--color-bone-line": "#2a2723",
};

function AtlasPreviewApp() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialPreset = (params.get("preset") as PresetKey) || "7";
  const clean = params.get("clean") === "1";
  const [preset, setPreset] = useState<PresetKey>(
    initialPreset === "3" || initialPreset === "12" ? initialPreset : "7",
  );
  const [dark, setDark] = useState(params.get("theme") === "dark");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const tree = useMemo(() => {
    if (preset === "3") return presetThree();
    if (preset === "12") return presetTwelve();
    return sampleKeel();
  }, [preset]);

  return (
    <div
      className="relative w-screen h-screen overflow-hidden"
      style={dark ? (DARK_VARS as React.CSSProperties) : undefined}
    >
      <DragonAtlas tree={tree} onSelect={(id) => setSelectedId(id)} />
      {!clean && (
        <div
          className="fixed top-3 left-3 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
          style={{
            backgroundColor: "var(--color-surface)",
            borderColor: "var(--color-line)",
            color: "var(--color-ink)",
          }}
        >
          <span className="font-medium">{t("atlas.preview")}</span>
          {(["3", "7", "12"] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setPreset(k)}
              className="rounded px-2 py-0.5 border"
              style={{
                borderColor: preset === k ? "var(--color-intent)" : "var(--color-line)",
                color: preset === k ? "var(--color-intent)" : "var(--color-ink-2)",
              }}
            >
              {t("atlas.milestones", { count: k })}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setDark((d) => !d)}
            className="rounded px-2 py-0.5 border"
            style={{
              borderColor: "var(--color-line)",
              color: "var(--color-ink-2)",
            }}
          >
            {dark ? t("atlas.light") : t("atlas.dark")}
          </button>
          {selectedId && (
            <span style={{ color: "var(--color-ink-3)" }}>{t("atlas.selected", { id: selectedId })}</span>
          )}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AtlasPreviewApp />
  </StrictMode>,
);
