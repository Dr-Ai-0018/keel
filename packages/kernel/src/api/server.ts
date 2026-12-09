import http from "node:http";
import type { SovereignDecisionInput } from "@keel/shared";
import type { KeelKernel } from "../kernel.ts";

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeded limit (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

export function createHttpServer(kernel: KeelKernel): http.Server {
  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    try {
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, { ok: true, service: "keel-kernel", version: "0.1.0" });
        return;
      }

      if (method === "GET" && pathname === "/api/board") {
        const items = kernel.board.listItems({
          zone: url.searchParams.get("zone") ?? undefined,
          status: url.searchParams.get("status") ?? undefined,
          owner: url.searchParams.get("owner") ?? undefined,
        });
        sendJson(res, 200, { items });
        return;
      }

      if (method === "POST" && pathname === "/api/intent") {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const item = kernel.board.setIntent(
          String(body.actor ?? "human-owner"),
          String(body.title ?? ""),
          String(body.summary ?? ""),
          (body.payload as Record<string, unknown> | undefined) ?? {},
        );
        sendJson(res, 201, { item });
        return;
      }

      if (method === "POST" && pathname === "/api/board/items") {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const item = kernel.board.createItem({
          zone: String(body.zone ?? "tasks"),
          kind: String(body.kind ?? "card"),
          title: String(body.title ?? ""),
          summary: String(body.summary ?? ""),
          author: String(body.author ?? "human-owner"),
          filePath: body.filePath ? String(body.filePath) : null,
          payload: (body.payload as Record<string, unknown> | undefined) ?? {},
        });
        sendJson(res, 201, { item });
        return;
      }

      if (method === "POST" && pathname === "/api/divergences") {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const item = kernel.board.openDivergence(
          String(body.actor ?? "member"),
          String(body.topic ?? ""),
          String(body.summary ?? ""),
          (body.options as never) ?? [],
        );
        sendJson(res, 201, { item });
        return;
      }

      if (method === "GET" && pathname === "/api/briefings") {
        const status = url.searchParams.get("status") as "open" | "handled" | null;
        sendJson(res, 200, { briefings: kernel.secretary.listBriefings(status ?? undefined) });
        return;
      }

      if (method === "POST" && pathname === "/api/sovereign/decide") {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const result = kernel.secretary.applySovereignDecision(body as unknown as SovereignDecisionInput);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/agents") {
        sendJson(res, 200, { agents: kernel.runtime.listAgents() });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 500);
        sendJson(res, 200, { events: kernel.board.listEvents(afterSeq, limit) });
        return;
      }

      if (method === "GET" && pathname === "/api/events/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        const unsub = kernel.bus.subscribeAll((event) => {
          res.write(`id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
        });
        req.on("close", () => {
          unsub();
        });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });
}
