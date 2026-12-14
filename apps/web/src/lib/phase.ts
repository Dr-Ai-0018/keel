/**
 * Offsets for looping animations, so several things that pulse at once do not pulse in step.
 * Both return a negative `animation-delay`, which starts the loop part-way through instead of waiting.
 */

/** Length of one `.keel-breathe` loop in styles.css, in seconds. */
export const BREATHE_PERIOD = 1.4;

/** A steady offset from an id: the same member always gets the same one. */
export function phaseFromId(id: string, periodSeconds: number): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return `${(-((hash % 997) / 997) * periodSeconds).toFixed(2)}s`;
}

/**
 * An offset from a spot on the canvas, so live cards glow one after another like a slow wave
 * running left to right (and a little downward). `wavelength` is how far apart, in canvas pixels,
 * two cards glow at the same moment.
 */
export function phaseFromPlace(x: number, y: number, periodSeconds: number, wavelength = 1400): string {
  const along = (x + y * 0.35) / wavelength;
  const frac = along - Math.floor(along);
  return `${(-(1 - frac) * periodSeconds).toFixed(2)}s`;
}
