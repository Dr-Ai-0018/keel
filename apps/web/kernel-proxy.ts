import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import type { ProxyOptions } from "vite";

/**
 * The kernel only takes the person's requests when they carry the token it writes at start
 * (packages/kernel/src/api/human-token.ts uses the same path). This proxy adds it, and only for
 * requests coming from this page itself, so another site open in the browser cannot act as you.
 */
function tokenFile(kernelUrl: string): string {
  const port = new URL(kernelUrl).port || "80";
  return process.env.KEEL_HUMAN_TOKEN_FILE || path.join(os.tmpdir(), "keel", `human-token-${port}`);
}

function readToken(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** True for requests another site made: browsers mark those, and a foreign Origin gives them away too. */
export function fromAnotherSite(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") return true;
  const origin = req.headers.origin;
  if (typeof origin !== "string") return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

export function kernelProxy(kernelUrl: string): ProxyOptions {
  const file = tokenFile(kernelUrl);
  return {
    target: kernelUrl,
    changeOrigin: true,
    // Returning false makes the dev server answer 404 itself instead of forwarding.
    bypass: (req) => (fromAnotherSite(req) ? false : undefined),
    configure: (proxy) => {
      proxy.on("proxyReq", (proxyReq) => {
        // Read on every request: a restarted kernel writes a new token.
        const token = readToken(file);
        if (token) proxyReq.setHeader("X-Keel-Human-Token", token);
      });
    },
  };
}
