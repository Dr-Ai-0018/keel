import { t } from "../lib/i18n";
import { X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef } from "react";

/** Every side panel has this width, whatever it holds. */
export const SHEET_WIDTH = 420;

/**
 * Non-modal side panel over the canvas, always on the right and always the same width. Head: a small
 * kind label, the title and × at the top right. Foot: secondary "Cancel"/"Close", then the primary
 * action, both on the right. The ground stays live and pannable behind it; Esc closes and focus
 * returns to whatever opened it. `fit` lets a short form end below its last field instead of
 * running the full height.
 */
export function Sheet({
  title,
  eyebrow,
  onClose,
  children,
  footer,
  fit = false,
}: {
  title: React.ReactNode;
  eyebrow?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  fit?: boolean;
}) {
  const reduce = useReducedMotion();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // The sheet is non-modal, so focus may be on the canvas or top bar: Esc there closes it too,
  // unless the key is for a field being typed in.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && sheetRef.current?.contains(target)) return;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <motion.section
      ref={sheetRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      data-sheet
      className={`panel absolute top-3 right-3 z-30 flex max-w-[calc(100%-24px)] flex-col overflow-hidden ${fit ? "max-h-[calc(100%-24px)]" : "bottom-3"}`}
      style={{ width: SHEET_WIDTH }}
      initial={reduce ? false : { opacity: 0, x: 12 }}
      animate={{ opacity: 1, x: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, x: 12 }}
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
    >
      <header className="flex items-start gap-2 border-b border-line px-4 pt-3.5 pb-3">
        <div className="min-w-0 flex-1">
          {eyebrow && <div className="eyebrow mb-0.5 flex items-center gap-1.5">{eyebrow}</div>}
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-heading leading-snug font-semibold outline-none">
            {title}
          </h2>
        </div>
        <button type="button" className="btn btn-quiet btn-icon -mt-1 -mr-1.5" aria-label={t("autonomySheet.close")} onClick={onClose}>
          <X size={16} strokeWidth={1.75} />
        </button>
      </header>
      <div className={`min-h-0 overflow-y-auto px-4 py-3 ${fit ? "" : "flex-1"}`}>{children}</div>
      {footer && <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer>}
    </motion.section>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[68px_1fr] gap-2 py-1 text-body">
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 break-words text-ink">{children}</dd>
    </div>
  );
}
