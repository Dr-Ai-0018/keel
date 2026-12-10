import type { ArtifactKind, RunResultBlock } from "@keel/shared";

const FENCE_RE = /```keel-result\s*([\s\S]*?)```/gi;
const VALID_ARTIFACT_KINDS = new Set<ArtifactKind>(["diff", "doc", "test", "note"]);

/**
 * Extract the last ```keel-result {...}``` JSON block from a run's final output.
 * Returns null if no valid block is found.
 */
export function parseKeelResultBlock(output: string): RunResultBlock | null {
  if (!output) {
    return null;
  }
  let lastRaw: string | null = null;
  for (const match of output.matchAll(FENCE_RE)) {
    if (match[1]) {
      lastRaw = match[1].trim();
    }
  }
  if (!lastRaw) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastRaw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const result: RunResultBlock = {};

  if (typeof obj.submit === "string" && obj.submit.trim().length > 0) {
    result.submit = obj.submit.trim();
  }
  if (typeof obj.progress === "string" && obj.progress.trim().length > 0) {
    result.progress = obj.progress.trim();
  }
  if (typeof obj.block === "string" && obj.block.trim().length > 0) {
    result.block = obj.block.trim();
  }
  if (Array.isArray(obj.artifacts)) {
    const items = obj.artifacts
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => {
        const title = typeof entry.title === "string" ? entry.title.trim() : "";
        const rawKind = typeof entry.kind === "string" ? entry.kind : "note";
        const kind: ArtifactKind = VALID_ARTIFACT_KINDS.has(rawKind as ArtifactKind)
          ? (rawKind as ArtifactKind)
          : "note";
        const body = typeof entry.body === "string" ? entry.body : undefined;
        const filePath = typeof entry.path === "string" ? entry.path : undefined;
        return { title, kind, body, path: filePath };
      })
      .filter((entry) => entry.title.length > 0);
    if (items.length > 0) {
      result.artifacts = items;
    }
  }
  if (Array.isArray(obj.subtasks)) {
    const items = obj.subtasks
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => ({
        title: typeof entry.title === "string" ? entry.title.trim() : "",
        body: typeof entry.body === "string" ? entry.body : undefined,
      }))
      .filter((entry) => entry.title.length > 0);
    if (items.length > 0) {
      result.subtasks = items;
    }
  }
  if (Array.isArray(obj.mail)) {
    const items = obj.mail
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => ({
        to: typeof entry.to === "string" ? entry.to.trim() : "",
        subject: typeof entry.subject === "string" ? entry.subject.trim() : "Follow-up",
        body: typeof entry.body === "string" ? entry.body.trim() : "",
      }))
      .filter((entry) => entry.to.length > 0 && entry.body.length > 0);
    if (items.length > 0) {
      result.mail = items;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

export function truncateSummary(output: string, maxChars = 400): string {
  const cleaned = output
    .replace(FENCE_RE, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxChars - 1)}…`;
}
