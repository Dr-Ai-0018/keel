import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import { Fragment, type ReactNode } from "react";

export interface SelectOption {
  value: string;
  label: ReactNode;
}

export interface SelectGroup {
  label: ReactNode;
  options: SelectOption[];
}

export interface SelectProps {
  /** Put on the button, so `<label htmlFor>` names it. */
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** Plain options, or headed groups (both can be mixed: plain ones first, then the groups). */
  options?: SelectOption[];
  groups?: SelectGroup[];
  disabled?: boolean;
  /** Extra classes for the closed box, e.g. spacing like `mt-0.5 py-1.5`. */
  className?: string;
  "aria-label"?: string;
}

const ITEM =
  "relative flex min-h-8 cursor-default items-center gap-2 rounded-[6px] py-1.5 pr-2.5 pl-7 text-body text-ink outline-none select-none data-[disabled]:text-ink-3 data-[highlighted]:bg-ink/[0.06] data-[selected]:font-medium";

function Item({ option }: { option: SelectOption }) {
  return (
    <BaseSelect.Item value={option.value} className={ITEM} data-value={option.value}>
      <BaseSelect.ItemIndicator className="absolute left-2 inline-flex text-intent">
        <Check size={14} strokeWidth={2.25} aria-hidden="true" />
      </BaseSelect.ItemIndicator>
      <BaseSelect.ItemText className="min-w-0 flex-1 truncate">{option.label}</BaseSelect.ItemText>
    </BaseSelect.Item>
  );
}

/**
 * The page's own drop-down, in place of the browser's `<select>`: the closed box looks like a text
 * field, and the open list is drawn by the page (rounded panel, check on the chosen one, arrow keys,
 * Enter and Esc), so it no longer opens the system's grey list.
 */
export function Select({ id, value, onChange, options = [], groups = [], disabled, className = "", ...rest }: SelectProps) {
  const all = [...options, ...groups.flatMap((g) => g.options)];
  const labelOf = (v: unknown) => all.find((o) => o.value === v)?.label ?? "";

  return (
    <BaseSelect.Root value={value} onValueChange={(next) => onChange(String(next ?? ""))} disabled={disabled} modal={false}>
      <BaseSelect.Trigger
        id={id}
        aria-label={rest["aria-label"]}
        className={`field flex cursor-pointer items-center gap-2 text-left data-[disabled]:cursor-not-allowed data-[disabled]:bg-surface-muted data-[disabled]:text-ink-3 data-[popup-open]:border-intent ${className}`}
      >
        <BaseSelect.Value className="min-w-0 flex-1 truncate">{(v: unknown) => labelOf(v)}</BaseSelect.Value>
        <BaseSelect.Icon className="inline-flex shrink-0 text-ink-3 transition-transform duration-150 data-[popup-open]:rotate-180">
          <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner side="bottom" align="start" sideOffset={4} collisionPadding={8} alignItemWithTrigger={false} className="z-[80] outline-none">
          <BaseSelect.Popup className="panel max-w-[calc(100vw-16px)] origin-[var(--transform-origin)] p-1 outline-none transition-[opacity,scale] duration-120 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0">
            <BaseSelect.List className="max-h-[min(320px,var(--available-height))] min-w-[var(--anchor-width)] overflow-y-auto overscroll-contain">
              {options.map((o) => (
                <Item key={o.value} option={o} />
              ))}
              {groups.map((g, i) =>
                g.options.length === 0 ? null : (
                  <Fragment key={i}>
                    {(options.length > 0 || i > 0) && <BaseSelect.Separator className="mx-1 my-1 h-px bg-line" />}
                    <BaseSelect.Group>
                      <BaseSelect.GroupLabel className="px-2.5 pt-1 pb-0.5 text-meta text-ink-3">{g.label}</BaseSelect.GroupLabel>
                      {g.options.map((o) => (
                        <Item key={o.value} option={o} />
                      ))}
                    </BaseSelect.Group>
                  </Fragment>
                ),
              )}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
