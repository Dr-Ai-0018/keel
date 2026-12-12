import type { ReactNode } from "react";

export function DetailGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="detail-group border-t border-line py-2">
      <summary className="cursor-pointer rounded py-1 text-body font-medium text-ink-2 hover:text-ink">{title}</summary>
      <div className="pt-2">{children}</div>
    </details>
  );
}
