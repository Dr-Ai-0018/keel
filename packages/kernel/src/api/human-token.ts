import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where a kernel on this port leaves the person's access token. The web dev server
 * (apps/web/vite.config.ts) reads the same path, so keep the two in step.
 */
export function humanTokenFile(port: number): string {
  return process.env.KEEL_HUMAN_TOKEN_FILE || path.join(os.tmpdir(), "keel", `human-token-${port}`);
}

/**
 * Pick the token a person's requests must carry (fresh each start unless KEEL_HUMAN_TOKEN is set)
 * and write it where the web dev server can find it. Other pages in the browser never see it.
 */
export function prepareHumanToken(port: number): { token: string; file: string } {
  const token = process.env.KEEL_HUMAN_TOKEN || randomBytes(32).toString("hex");
  const file = humanTokenFile(port);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, token, { encoding: "utf8", mode: 0o600 });
  return { token, file };
}

export function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
