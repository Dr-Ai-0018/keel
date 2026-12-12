import { useState } from "react";
import { Plus, Target } from "lucide-react";
import { toast } from "sonner";
import { api, errorText } from "../lib/api";
import { society } from "../store/society";
import { Sheet } from "../ui/Sheet";
import { useUi } from "./ui";

export function EmptyProject() {
  const ui = useUi();
  return (
    <section aria-labelledby="empty-project" className="grid h-full place-items-center overflow-y-auto px-5 py-8 text-center">
      <div className="max-w-md">
        <Target size={32} strokeWidth={1.5} className="mx-auto mb-4 text-intent" aria-hidden="true" />
        <h1 id="empty-project" className="text-xl font-semibold">项目还没有内容</h1>
        <p className="mt-2 text-sm leading-6 text-ink-2">
          在这里记录项目目标、分配任务并跟踪进度。可以先写下目标，也可以直接创建第一项任务。
        </p>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <button type="button" className="btn btn-primary" onClick={(event) => ui.openGoal(event.currentTarget)}>
            设置项目目标
          </button>
          <button type="button" className="btn" onClick={(event) => ui.openCreate({ returnFocus: event.currentTarget })}>
            <Plus size={15} aria-hidden="true" />
            新建任务
          </button>
        </div>
      </div>
    </section>
  );
}

export function ProjectGoalSheet({ onClose }: { onClose: () => void }) {
  const [goal] = useState(() => [...society.getState().items.values()].find((item) => item.zone === "intent" && item.status === "active"));
  const [title, setTitle] = useState(goal?.title ?? "");
  const [summary, setSummary] = useState(goal?.summary ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    if (saving || !title.trim()) return;
    setSaving(true);
    setError("");
    try {
      await api.setIntent(title.trim(), summary.trim(), goal?.payload);
      society.refreshNow();
      toast.success("项目目标已保存");
      onClose();
    } catch (err) {
      setError(errorText(err, "保存失败，请重试"));
      setSaving(false);
    }
  }

  return (
    <Sheet
      side="left"
      title={goal ? "修改项目目标" : "设置项目目标"}
      onClose={onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button type="submit" form="project-goal" className="btn btn-primary" disabled={saving || !title.trim()}>
            {saving ? "正在保存…" : "保存目标"}
          </button>
        </div>
      }
    >
      <form id="project-goal" className="space-y-4 text-[13px]" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className="block font-medium">
          目标标题
          <input className="field mt-1" required value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="block font-medium">
          目标说明（选填）
          <textarea className="field mt-1" rows={6} value={summary} onChange={(event) => setSummary(event.target.value)} />
        </label>
        {goal && <p className="text-ink-2">保存后，原目标会保留在项目历史中。</p>}
        {error && <p role="alert" className="text-danger">{error}</p>}
      </form>
    </Sheet>
  );
}
