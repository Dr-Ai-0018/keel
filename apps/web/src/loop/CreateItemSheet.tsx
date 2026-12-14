import { t } from "../lib/i18n";
import { readKeelPayload, type ItemAutonomy, type KeelPayload } from "@keel/shared";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { useUi } from "../app/ui";
import { api, errorText } from "../lib/api";
import { society, useSociety } from "../store/society";
import { Sheet } from "../ui/Sheet";
import { AllowedPathsField, AutonomyFields } from "./AutonomyPanel";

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
  const [critical, setCritical] = useState(false);
  const [allowedPaths, setAllowedPaths] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const agents = useSociety((s) => s.agents);
  const config = useSociety((s) => s.autonomy);
  const autonomySupport = useSociety((s) => s.autonomySupport);
  const members = useMemo(() => agents.filter((a) => a.role === "member" && !a.retired), [agents]);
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
      setError(t("createItemSheet.enterATitle"));
      return;
    }
    setSaving(true);
    setError(null);
    const keel: KeelPayload = milestone ? { kind: "milestone" } : parent ? { parent } : {};
    try {
      const item = await api.createItem({
        title: title.trim(), summary: summary.trim(), kind: milestone ? "milestone" : "task", keel,
        autonomy: milestone ? undefined : autonomy, critical: !milestone && critical,
        allowedPaths: milestone ? undefined : allowedPaths,
      });
      society.showItem(item);
      society.refreshNow();
      toast.success(t("createItemSheet.created", { value1: item.title }));
      // Straight to its drawer: the next step is usually to hand it to someone.
      ui.openItem(item.id);
    } catch (err) {
      setError(errorText(err, t("createItemSheet.couldNotCreateTryAgain")));
      setSaving(false);
    }
  };

  return (
    <Sheet
      side="left"
      width={360}
      onClose={onClose}
      eyebrow={t("createItemSheet.projectPlan")}
      title={milestone ? t("createItemSheet.newMilestone") : t("projectGoal.newTask")}
      footer={
        <div className="flex items-center gap-2">
          {error && (
            <p role="alert" className="min-w-0 flex-1 text-body text-danger">
              {error}
            </p>
          )}
          <button type="button" className="btn btn-ghost ml-auto" onClick={onClose}>
            {t("projectGoal.cancel")}
          </button>
          <button type="submit" form="create-item" className="btn btn-primary" disabled={saving}>
            {saving ? t("createItemSheet.creating") : milestone ? t("createItemSheet.createMilestone") : t("createItemSheet.createTask")}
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
          <label htmlFor={titleId} className="text-body font-medium">
            {t("createItemSheet.title")}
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
            placeholder={t("createItemSheet.forExampleGatherProjectRequirements")}
          />
        </div>
        <div>
          <label htmlFor={summaryId} className="text-body font-medium">
            {t("createItemSheet.description")}
          </label>
          <textarea id={summaryId} rows={4} className="field mt-1 resize-none" value={summary} onChange={(event) => setSummary(event.target.value)} placeholder={t("createItemSheet.describeTheTaskAndAcceptanceCriteria")} />
        </div>
        <label className="flex items-center gap-1.5 text-body text-ink-2">
          <input type="checkbox" checked={milestone} onChange={(event) => setMilestone(event.target.checked)} />
          {t("createItemSheet.createAsAMilestone")}
        </label>
        {!milestone && (
          <div>
            <label htmlFor={parentId} className="text-body font-medium">
              {t("createItemSheet.parentTaskOrMilestone")}
            </label>
            <select id={parentId} className="field mt-1" value={parent} onChange={(event) => setParent(event.target.value)}>
              <option value="">{t("createItemSheet.none")}</option>
              {milestones.length > 0 && (
                <optgroup label={t("createItemSheet.milestone")}>
                  {milestones.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {tasks.length > 0 && (
                <optgroup label={t("agentLayer.task")}>
                  {tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <p className="mt-1 text-meta leading-relaxed text-ink-3">{t("createItemSheet.onceSubtasksExistAssignTheSubtasksInstead")}</p>
          </div>
        )}
        {!milestone && (
          <fieldset className="rounded-[10px] border border-line px-3 pt-1 pb-2.5" disabled={autonomySupport === "no"}>
            <legend className="px-1 text-body font-medium">{t("keelTimeline.automation")}</legend>
            {autonomySupport === "no" && <p className="mb-1.5 text-meta text-ink-3">{t("autonomyPanel.settingsUnavailable")}</p>}
            <AutonomyFields value={autonomy} onChange={setAutonomy} critical={critical} onCriticalChange={setCritical} disabled={autonomySupport === "no"} members={members} config={config} idPrefix={autonomyId} />
            <AllowedPathsField initial={allowedPaths.join("\n")} disabled={autonomySupport === "no"} onChange={setAllowedPaths} />
          </fieldset>
        )}
      </form>
    </Sheet>
  );
}
