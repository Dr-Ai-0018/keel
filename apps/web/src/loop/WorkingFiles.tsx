import { readFileOverlaps, readWorkingFiles, type BoardItem, type WorkingFileChange } from "@keel/shared";
import { AlertTriangle, FileDiff } from "lucide-react";
import { useEffect, useState } from "react";
import { useUi } from "../app/ui";
import { api, errorText } from "../lib/api";
import { t } from "../lib/i18n";
import { relativeTime } from "../lib/labels";

export function changeLabel(change: WorkingFileChange): string {
  return {
    modified: t("workingFiles.modified"),
    added: t("workingFiles.added"),
    deleted: t("workingFiles.deleted"),
    renamed: t("workingFiles.renamed"),
    untracked: t("workingFiles.added"),
  }[change];
}

/** Other open cards that changed the same files: shown at the top of the drawer, since merging both may conflict. */
export function FileOverlapNotice({ item }: { item: BoardItem }) {
  const ui = useUi();
  const overlaps = readFileOverlaps(item);
  if (overlaps.length === 0 || item.status !== "active") return null;
  return (
    <div className="rounded-[8px] border border-attention-line bg-attention-soft px-3 py-2 text-body text-attention" role="group" aria-label={t("workingFiles.overlapTitle")}>
      {overlaps.map((o) => (
        <div key={o.itemId} className="flex items-start gap-2">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {t("workingFiles.overlap", { value1: o.title, value2: o.files.join("、") })}
          </span>
          <button type="button" className="btn h-7 min-h-0 shrink-0" onClick={() => ui.openItem(o.itemId)}>
            {t("workingFiles.openOther")}
          </button>
        </div>
      ))}
    </div>
  );
}

function FileDiffView({ itemId, path }: { itemId: string; path: string }) {
  const [state, setState] = useState<{ diff?: string; error?: string } | null>(null);
  useEffect(() => {
    let alive = true;
    api.fileDiff(itemId, path).then(
      (r) => alive && setState({ diff: r.diff }),
      (err) => alive && setState({ error: errorText(err, t("workingFiles.diffFailed")) }),
    );
    return () => {
      alive = false;
    };
  }, [itemId, path]);
  if (!state) return <p className="mt-1 text-label text-ink-3">{t("workingFiles.loadingDiff")}</p>;
  if (state.error) return <p className="mt-1 text-label text-danger" role="alert">{state.error}</p>;
  return (
    <pre className="mt-1 max-h-64 overflow-auto rounded-[6px] bg-ink/[0.04] p-2 font-mono text-meta leading-snug text-ink-2">
      {(state.diff ?? "").split("\n").map((line, i) => (
        <div key={i} className={line.startsWith("+") && !line.startsWith("+++") ? "text-write" : line.startsWith("-") && !line.startsWith("---") ? "text-danger" : undefined}>
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

/** Every file the card has changed in its working copy; open one to see its changes. */
export function WorkingFilesList({ item }: { item: BoardItem }) {
  const files = readWorkingFiles(item);
  const overlapping = new Set(readFileOverlaps(item).flatMap((o) => o.files));
  const [open, setOpen] = useState<string | null>(null);
  if (!files || files.files.length === 0) return <p className="text-body text-ink-3">{t("workingFiles.none")}</p>;
  return (
    <div>
      <p className="mb-1 text-label text-ink-3">
        {files.live ? t("workingFiles.live") : t("workingFiles.updated", { value1: relativeTime(files.updatedAt) })}
      </p>
      <ul className="space-y-1" aria-label={t("workingFiles.title")}>
        {files.files.map((f) => (
          <li key={f.path}>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-body hover:bg-ink/[0.04]"
              aria-expanded={open === f.path}
              onClick={() => setOpen(open === f.path ? null : f.path)}
            >
              <FileDiff size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
              <span className={`min-w-0 flex-1 truncate font-mono text-meta ${overlapping.has(f.path) ? "text-attention" : "text-ink"}`}>{f.path}</span>
              {overlapping.has(f.path) && <span className="text-meta text-attention">{t("workingFiles.alsoElsewhere")}</span>}
              <span className="text-meta text-ink-3">{changeLabel(f.change)}</span>
            </button>
            {open === f.path && <FileDiffView key={`${f.path}:${files.updatedAt}`} itemId={item.id} path={f.path} />}
          </li>
        ))}
      </ul>
    </div>
  );
}
