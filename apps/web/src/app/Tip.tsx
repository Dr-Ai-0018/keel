import { Tooltip } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";

/**
 * A hover and focus hint drawn by the page, in place of the browser's own title box:
 * it shows up sooner, can hold a few lines and matches the rest of the interface.
 * `children` is the element it belongs to; it is rendered as is. With no content there is no hint.
 * Line breaks in text content are kept. A disabled button gets no hover events, so wrap it in a span first.
 */
export function Tip({ content, children, side = "top" }: { content: ReactNode; children: ReactElement; side?: "top" | "bottom" | "left" | "right" }) {
  if (content === null || content === undefined || content === false || content === "") return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger delay={250} closeDelay={0} render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={8} collisionPadding={8} className="z-[60]">
          <Tooltip.Popup
            data-tip
            className="max-w-[280px] rounded-[8px] bg-ink px-2.5 py-1.5 text-label leading-snug whitespace-pre-line text-white shadow-[var(--shadow-float)]"
          >
            {content}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** A member at a glance: full name, what they are doing, how today has gone. */
export function MemberTipContent({ name, status, today }: { name: string; status: string; today: string }) {
  return (
    <span className="flex flex-col gap-0.5">
      <span className="font-semibold">{name}</span>
      <span>{status}</span>
      <span className="text-meta text-white/70 tabular-nums">{today}</span>
    </span>
  );
}
