import { useId, useMemo, useState } from "react";
import { readKeelPayload, type ItemAutonomy, type KeelPayload } from "@keel/shared";
import { toast } from "sonner";
import { UNSUPPORTED_HINT, api, errorText } from "../lib/api";
import { AutonomyFields } from "./AutonomyPanel";
import { society, useSociety } from "../store/society";
import { useUi } from "../app/ui";
import { Sheet } from "../ui/Sheet";

/** Write a new card on the board, optionally placed on the keel (`payload.keel`). */
export function CreateItemSheet({ onClose, defaultParent }: { onClose: () => void; defaultParent?: string }) {
  const ui = useUi();
  const items = useSociety((s) => s.items);
  const titleId = useId();
  const summaryId = useId();
  const parentId = useId();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [parent, setParent] = useState(defaultParent ?? "");
  const [milestone, setMilestone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const agents = useSociety((s) => s.agents);
  const config = useSociety((s) => s.autonomy);
  const autonomySupport = useSociety((s) => s.autonomySupport);
  const members = useMemo(() => agents.filter((a) => a.role === "member"), [agents]);
  const autonomyId = useId();
  // Only what the human set; untouched fields follow the project defaults.
  const [autonomy, setAutonomy] = useState<ItemAutonomy>({});

  // Milestones first, then open tasks a new card could sit under.
  const { milestones, tasks } = useMemo(() => {
    const milestones: Array<{ id: string; label: string }> = [];
    const tasks: Array<{ id: string; label: string }> = [];
    for (const item of items.values()) {
      if (item.status !== "active" && item.status !== "resolved") continue;
      const keel = readKeelPayload(item).keel;
      if (keel.kind === "milestone") milestones.push({ id: item.id, label: `${keel.tag ? `${keel.tag} ` : ""}${item.title}` });
      else if (item.zone === "tasks" && item.status === "active") tasks.push({ id: item.id, label: item.title });
    }
    return { milestones, tasks };
  }, [items]);

  const submit = async () => {
    if (!title.trim()) {
      setError("先给这张卡起个标题");
      return;
    }
    setSaving(true);
    setError(null);
    const keel: KeelPayload = milestone ? { kind: "milestone" } : parent ? { parent } : {};
    try {
      const item = await api.createItem({ title: title.trim(), summary: summary.trim(), kind: milestone ? "milestone" : "task", keel, autonomy: milestone ? undefined : autonomy });
      society.refreshNow();
      toast.success(`已建卡「${item.title}」`);
      // Straight to its drawer: the next step is usually to hand it to someone.
      ui.openItem(item.id);
    } catch (err) {
      setError(errorText(err, "建卡失败"));
      setSaving(false);
    }
  };

  return (
    <Sheet
      side="left"
      width={360}
      onClose={onClose}
      eyebrow="新卡片"
      title="建一张卡"
      footer={
        <div className="flex items-center gap-2">
          {error && (
            <p role="alert" className="min-w-0 flex-1 text-[12.5px] text-danger">
              {error}
            </p>
          )}
          <button type="button" className="btn btn-ghost ml-auto" onClick={onClose}>
            取消
          </button>
          <button type="submit" form="create-item" className="btn btn-primary" disabled={saving}>
            {saving ? "建卡中…" : "建卡"}
          </button>
        </div>
      }
    >
      <form
        id="create-item"
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor={titleId} className="text-[12.5px] font-medium">
            标题
          </label>
          <input
            id={titleId}
            className="field mt-1"
            value={title}
            autoFocus
            aria-invalid={Boolean(error && !title.trim())}
            onChange={(event) => {
              setTitle(event.target.value);
              if (error) setError(null);
            }}
            placeholder="例如：抽屉里加运行记录"
          />
        </div>
        <div>
          <label htmlFor={summaryId} className="text-[12.5px] font-medium">
            描述
          </label>
          <textarea id={summaryId} rows={4} className="field mt-1 resize-none" value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="要做什么、做到什么程度算完" />
        </div>
        <label className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
          <input type="checkbox" checked={milestone} onChange={(event) => setMilestone(event.target.checked)} />
          这是一个里程碑（龙骨上的一根肋骨）
        </label>
        {!milestone && (
          <div>
            <label htmlFor={parentId} className="text-[12.5px] font-medium">
              挂在哪
            </label>
            <select id={parentId} className="field mt-1" value={parent} onChange={(event) => setParent(event.target.value)}>
              <option value="">不挂，先放在「当前任务」</option>
              {milestones.length > 0 && (
                <optgroup label="里程碑">
                  {milestones.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {tasks.length > 0 && (
                <optgroup label="作为分任务挂在">
                  {tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-3">挂到一张任务下面以后，那张任务就成了父卡，不能再直接派活。</p>
          </div>
        )}
        {!milestone && (
          <fieldset className="rounded-[10px] border border-line px-3 pt-1 pb-2.5" disabled={autonomySupport === "no"}>
            <legend className="px-1 text-[12.5px] font-medium">自治</legend>
            {autonomySupport === "no" && <p className="mb-1.5 text-[11.5px] text-ink-3">{UNSUPPORTED_HINT}：自治设置要等内核 M6a。</p>}
            <AutonomyFields value={autonomy} onChange={setAutonomy} disabled={autonomySupport === "no"} members={members} config={config} idPrefix={autonomyId} />
          </fieldset>
        )}
      </form>
    </Sheet>
  );
}
