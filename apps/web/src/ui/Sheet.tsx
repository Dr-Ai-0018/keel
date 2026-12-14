import { t } from "../lib/i18n";
import { X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef } from "react";

/**
 * Non-modal side sheet over the canvas. The ground stays live and pannable
 * behind it; Esc closes and focus returns to whatever opened it.
 */
export function Sheet({
  side,
  title,
  eyebrow,
  onClose,
  children,
  footer,
  width = 380,
}: {
  side: "left" | "right";
  title: React.ReactNode;
  eyebrow?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: number;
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
      className={`panel absolute top-3 bottom-3 z-30 flex max-w-[calc(100%-24px)] flex-col overflow-hidden ${side === "left" ? "left-3" : "right-3"}`}
      style={{ width }}
      initial={reduce ? false : { opacity: 0, x: side === "left" ? -12 : 12 }}
      animate={{ opacity: 1, x: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, x: side === "left" ? -12 : 12 }}
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
    >
      <header className="flex items-start gap-2 border-b border-line px-4 pt-3.5 pb-3">
        <div className="min-w-0 flex-1">
          {eyebrow && <div className="eyebrow mb-0.5 flex items-center gap-1.5">{eyebrow}</div>}
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-heading leading-snug font-semibold outline-none">
            {title}
          </h2>
        </div>
        <button type="button" className="icon-btn -mt-1 -mr-1.5" aria-label={t("autonomySheet.close")} onClick={onClose}>
          <X size={16} strokeWidth={1.75} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{children}</div>
      {footer && <footer className="border-t border-line px-4 py-3">{footer}</footer>}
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
