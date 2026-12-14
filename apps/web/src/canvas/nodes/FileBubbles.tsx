import { readFileOverlaps, readWorkingFiles, type BoardItem } from "@keel/shared";
import { Tip } from "../../app/Tip";
import { t } from "../../lib/i18n";

const SHOWN = 3;

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

/**
 * Files a card is changing, floated on the card while a member works on it. Files another open
 * card also changed turn orange and stay after the run, until one of the two is merged.
 */
export function FileBubbles({ item }: { item: BoardItem }) {
  const files = readWorkingFiles(item);
  if (!files || files.files.length === 0 || item.status !== "active") return null;
  const overlapping = new Set(readFileOverlaps(item).flatMap((o) => o.files));
  if (!files.live && overlapping.size === 0) return null;
  // Overlapping files first, so the warning is never hidden behind "+N".
  const ordered = [...files.files].sort((a, b) => Number(overlapping.has(b.path)) - Number(overlapping.has(a.path)));
  const shown = files.live ? ordered.slice(0, SHOWN) : ordered.filter((f) => overlapping.has(f.path)).slice(0, SHOWN);
  const rest = (files.live ? files.files.length : overlapping.size) - shown.length;
  return (
    <ul className="mt-2 flex flex-wrap gap-1" aria-label={overlapping.size ? t("workingFiles.bubblesOverlap") : t("workingFiles.bubbles")}>
      {shown.map((f) => {
        const hot = overlapping.has(f.path);
        return (
          <Tip key={f.path} content={hot ? t("workingFiles.bubbleOverlapTitle", { value1: f.path }) : <span className="font-mono break-all">{f.path}</span>}>
          <li
            className={`max-w-[150px] truncate rounded-full px-2 py-px font-mono text-meta leading-[18px] ${
              hot ? "bg-attention-soft text-attention ring-1 ring-attention-line" : "bg-write-soft text-write"
            } ${files.live ? "keel-file-live" : ""}`}
          >
            {baseName(f.path)}
          </li>
          </Tip>
        );
      })}
      {rest > 0 && <li className="px-1 text-meta text-ink-3">+{rest}</li>}
    </ul>
  );
}
