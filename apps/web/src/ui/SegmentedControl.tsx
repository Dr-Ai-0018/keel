import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface Segment<T extends string> {
  value: T;
  label: ReactNode;
  /** Shown before the label. */
  icon?: ReactNode;
  /** Read out instead of the label, e.g. when only the icon shows. */
  ariaLabel?: string;
  /** Wraps the button, e.g. to add a hover tip. */
  wrap?: (button: ReactNode) => ReactNode;
}

/**
 * The one switch for "pick one of a few": a pale track with the chosen option raised in white.
 * The white piece slides to the new option. Used for views, filters and language.
 */
export function SegmentedControl<T extends string>({
  value,
  onChange,
  segments,
  size = "md",
  className = "",
  ...rest
}: {
  value: T;
  onChange: (value: T) => void;
  segments: Segment<T>[];
  size?: "md" | "sm";
  className?: string;
  "aria-label": string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const place = () => {
      const pressed = el.querySelector<HTMLElement>(`[data-segment="${CSS.escape(value)}"]`);
      setThumb(pressed ? { left: pressed.offsetLeft, width: pressed.offsetWidth } : null);
    };
    place();
    // Labels change with the language and fonts load late, so follow the size.
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [value, segments.length]);

  return (
    <div ref={track} role="group" aria-label={rest["aria-label"]} className={`segmented ${size === "sm" ? "segmented-sm" : ""} ${className}`}>
      {thumb && <span aria-hidden="true" className="segmented-thumb" style={{ left: thumb.left, width: thumb.width }} />}
      {segments.map((segment) => {
        const button = (
          <button
            key={segment.value}
            type="button"
            data-segment={segment.value}
            aria-pressed={segment.value === value}
            aria-label={segment.ariaLabel}
            onClick={() => onChange(segment.value)}
            className="segmented-item"
          >
            {segment.icon}
            {segment.label}
          </button>
        );
        return segment.wrap ? <Fragment key={segment.value}>{segment.wrap(button)}</Fragment> : button;
      })}
    </div>
  );
}
