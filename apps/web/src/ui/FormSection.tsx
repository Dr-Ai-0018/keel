import type { ReactNode } from "react";

/**
 * A group of settings in a form: a thin line on top and a heading in the same type as a
 * DetailGroup, so the same settings look the same in new task, task details and settings.
 */
export function FormSection({ title, disabled, children }: { title: string; disabled?: boolean; children: ReactNode }) {
  return (
    <fieldset className="border-t border-line py-2 first:border-t-0 first:pt-0" disabled={disabled}>
      <legend className="float-left w-full py-1 text-body font-medium text-ink-2">{title}</legend>
      <div className="clear-left space-y-2 pt-2">{children}</div>
    </fieldset>
  );
}
