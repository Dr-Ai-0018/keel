import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useCallback, useRef, useState, type ReactNode } from "react";

export interface ConfirmOptions {
  title: ReactNode;
  description?: ReactNode;
  /** Text on the button that goes ahead, e.g. "Cancel run". */
  confirmLabel: string;
  /** Text on the button that backs out, e.g. "Keep running". */
  cancelLabel: string;
  /** "danger" paints the go-ahead button red, for things that cannot be undone. */
  tone?: "default" | "danger";
}

type Pending = ConfirmOptions & { resolve: (ok: boolean) => void };

/**
 * The page's own confirmation box, in place of the browser's confirm():
 * `const [confirm, dialog] = useConfirm()`, render `dialog`, then `if (await confirm({...}))`.
 * Esc, a click outside and the back-out button all answer false.
 */
export function useConfirm(): [(options: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<Pending | null>(null);
  // Keep the last text on screen while the box fades out.
  const shown = useRef<ConfirmOptions | null>(null);
  if (pending) shown.current = pending;

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setPending((previous) => {
          previous?.resolve(false);
          return { ...options, resolve };
        });
      }),
    [],
  );
  const answer = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  return [confirm, <ConfirmDialog key="confirm" open={pending !== null} options={shown.current} onAnswer={answer} />];
}

export function ConfirmDialog({ open, options, onAnswer }: { open: boolean; options: ConfirmOptions | null; onAnswer: (ok: boolean) => void }) {
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => !next && onAnswer(false)}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-[70] bg-ink/25 transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <AlertDialog.Popup
          className="panel fixed top-1/2 left-1/2 z-[71] w-[min(400px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 p-5 outline-none transition-[opacity,scale] duration-150 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0"
        >
          {options && (
            <>
              <AlertDialog.Title className="text-heading leading-snug font-semibold text-ink">{options.title}</AlertDialog.Title>
              {options.description && <AlertDialog.Description className="mt-1.5 text-body leading-relaxed text-ink-2">{options.description}</AlertDialog.Description>}
              <div className="mt-5 flex justify-end gap-2">
                <AlertDialog.Close className="btn btn-text">{options.cancelLabel}</AlertDialog.Close>
                <button type="button" className={`btn ${options.tone === "danger" ? "btn-danger" : "btn-primary"}`} onClick={() => onAnswer(true)}>
                  {options.confirmLabel}
                </button>
              </div>
            </>
          )}
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
