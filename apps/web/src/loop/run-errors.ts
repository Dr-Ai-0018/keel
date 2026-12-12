import { toast } from "sonner";
import { ApiError,errorText } from "../lib/api";
import { society } from "../store/society";

/** Remember a failure caused by an old kernel, so every loop control greys out together. */
export function report(err: unknown, fallback: string): void {
  if (err instanceof ApiError && err.unsupported) society.markLoopUnsupported();
  // A conflict means this page is behind the kernel (another tab, or the card moved on): catch up now.
  if (err instanceof ApiError && err.status === 409) society.refreshNow();
  toast.error(errorText(err, fallback));
}

