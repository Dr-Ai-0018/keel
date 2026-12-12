import { t } from "../lib/i18n";
import { Plus, Target } from "lucide-react";
import { useState } from "react";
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
        <h1 id="empty-project" className="text-title font-semibold">{t("projectGoal.yourProjectIsEmpty")}</h1>
        <p className="mt-2 text-body leading-6 text-ink-2">
          {t("projectGoal.setAProjectGoalAssignTasksAndTrack")}
        </p>
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <button type="button" className="btn btn-primary" onClick={(event) => ui.openGoal(event.currentTarget)}>
            {t("projectGoal.setProjectGoal")}
          </button>
          <button type="button" className="btn" onClick={(event) => ui.openCreate({ returnFocus: event.currentTarget })}>
            <Plus size={15} aria-hidden="true" />
            {t("projectGoal.newTask")}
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
      toast.success(t("projectGoal.projectGoalSaved"));
      onClose();
    } catch (err) {
      setError(errorText(err, t("autonomySheet.couldNotSaveTryAgain")));
      setSaving(false);
    }
  }

  return (
    <Sheet
      side="left"
      title={goal ? t("topBar.editProjectGoal") : t("projectGoal.setProjectGoal")}
      onClose={onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t("projectGoal.cancel")}</button>
          <button type="submit" form="project-goal" className="btn btn-primary" disabled={saving || !title.trim()}>
            {saving ? t("projectGoal.saving") : t("projectGoal.saveGoal")}
          </button>
        </div>
      }
    >
      <form id="project-goal" className="space-y-4 text-body" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className="block font-medium">
          {t("projectGoal.goalTitle")}<input className="field mt-1" required value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="block font-medium">
          {t("projectGoal.goalDescriptionOptional")}<textarea className="field mt-1" rows={6} value={summary} onChange={(event) => setSummary(event.target.value)} />
        </label>
        {goal && <p className="text-ink-2">{t("projectGoal.thePreviousGoalWillRemainInProjectHistory")}</p>}
        {error && <p role="alert" className="text-danger">{error}</p>}
      </form>
    </Sheet>
  );
}
