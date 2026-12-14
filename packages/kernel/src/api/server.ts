import http from "node:http";
import type { AddressInfo } from "node:net";
import type {
  AgentDescriptor,
  ArtifactKind,
  AutonomyConfig,
  BudgetLimits,
  PeerReviewVerdict,
  ReviewVerdict,
  RunEffort,
  SovereignDecisionInput,
  WorktreeConfig,
} from "@keel/shared";
import { readWorkingFiles } from "@keel/shared";
import { KernelError } from "../infrastructure/errors.ts";
import type { KeelKernel } from "../kernel.ts";
import type { RunTokenContext } from "../services/runtime.ts";
import { submissionRef } from "../services/blackboard.ts";
import { sameToken } from "./human-token.ts";

/** Longest single-file diff the board can fetch; longer ones are cut and say so. */
export const MAX_FILE_DIFF_CHARS = 200 * 1024;

const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function resolveCorsHeaders(req: http.IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  const headers: Record<string, string> = {
    Vary: "Origin",
  };
  if (typeof origin === "string" && LOCAL_ORIGIN_RE.test(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new KernelError(`Request body exceeded limit (${maxBytes} bytes)`, 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KernelError("Invalid JSON request body", 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new KernelError("Request body must be a JSON object", 400);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Fields the workbench may see. Launch settings (env, command, args, cwd) can carry
 * credentials and host paths, so they stay inside the kernel.
 */
export function publicAgent(agent: AgentDescriptor): AgentDescriptor {
  return {
    id: agent.id,
    name: agent.name,
    adapter: agent.adapter,
    role: agent.role,
    capabilities: agent.capabilities,
    status: agent.status,
    costTier: agent.costTier,
    defaultTimeoutMs: agent.defaultTimeoutMs,
    queueLength: agent.queueLength,
    unavailable: agent.unavailable,
    retired: agent.retired,
  };
}

function sendJson(req: http.IncomingMessage, res: http.ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...resolveCorsHeaders(req),
  });
  res.end(JSON.stringify(data));
}

function extractBearerToken(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== "string") {
    return null;
  }
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1]!.trim() : null;
}

/**
 * Who is calling: a member's run (its run token), or the person. When the server was started with a
 * human token, the person's requests must carry it, so another page open in the browser cannot act
 * as the person. Health checks stay open.
 */
function resolveAuth(
  req: http.IncomingMessage,
  kernel: KeelKernel,
  humanToken: string | undefined,
  pathname: string,
): RunTokenContext | null {
  const token = extractBearerToken(req);
  const humanHeader = req.headers["x-keel-human-token"];
  if (humanToken && token && sameToken(token, humanToken)) {
    return null;
  }
  if (!token) {
    if (!humanToken || pathname === "/api/health") {
      return null;
    }
    if (typeof humanHeader === "string" && sameToken(humanHeader, humanToken)) {
      return null;
    }
    throw new KernelError("Missing or wrong human token", 401, "HUMAN_TOKEN_REQUIRED");
  }
  const ctx = kernel.runtime.verifyRunToken(token);
  if (!ctx) {
    throw new KernelError("Invalid or expired KEEL_RUN_TOKEN", 401);
  }
  return ctx;
}

function requireHuman(tokenCtx: RunTokenContext | null, action: string): void {
  if (tokenCtx) {
    throw new KernelError(`Agent run token is not permitted to ${action}.`, 403);
  }
}

function requireRunOwner(tokenCtx: RunTokenContext | null, runId: string): RunTokenContext {
  if (!tokenCtx) {
    throw new KernelError("Missing Authorization: Bearer <KEEL_RUN_TOKEN>", 401);
  }
  if (tokenCtx.runId !== runId) {
    throw new KernelError(`Run token does not match run ${runId}.`, 403);
  }
  return tokenCtx;
}

const managedFields = new Set([
  "autonomy", "critical", "skipReview", "acceptanceCommand", "allowedPaths", "timeoutMs", "needsApproval",
  "rejectionCount", "selfCheck", "spotCheck", "failedReviewers", "reviewStalled",
  "rejectionAuthor", "taskFailures", "escalationChain", "pendingEscalation",
  "previousAuthors", "environmentFailures", "environmentWait", "reviewWait", "reviewFailures", "budgetWait",
  "lastReview", "lastSubmission", "activeConflictRunId", "activeConflictDivergenceId",
  "conflictAttempts", "conflictExhausted", "conflictEscalationPath", "acceptanceLadder",
  "workingFiles", "fileOverlaps",
]);

function readEffort(value: unknown): RunEffort | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "high" || value === "max") return value;
  throw new KernelError("effort must be high or max.", 400, "INVALID_EFFORT");
}

function checkTaskFields(kernel: KeelKernel, auth: RunTokenContext | null, payload: Record<string, unknown>): void {
  if ("scopeBase" in payload) throw new KernelError("The task comparison base is managed by the kernel.", 403);
  if (payload.critical !== undefined && typeof payload.critical !== "boolean") {
    throw new KernelError("critical must be a boolean.", 400);
  }
  if (auth && kernel.runtime.getAgent(auth.agentId)?.role !== "secretary") {
    const field = Object.keys(payload).find((key) => managedFields.has(key));
    if (field) throw new KernelError(`Only a human or secretary can set ${field}.`, 403);
  }
  const paths = payload.allowedPaths;
  if (paths !== undefined && (!Array.isArray(paths) || paths.some((entry) =>
    typeof entry !== "string" || !entry.trim() || /^(?:[a-z]:|[\\/])/i.test(entry.trim()) ||
    entry.includes("\0") || entry.split(/[\\/]/).includes("..")))) {
    throw new KernelError("allowedPaths must be a list of relative paths or glob patterns.", 400);
  }
}

export interface HttpServerOptions {
  /** Token the person's requests must carry; without it every request lacking a run token counts as the person. */
  humanToken?: string;
}

export function createHttpServer(kernel: KeelKernel, options: HttpServerOptions = {}): http.Server {
  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...resolveCorsHeaders(req),
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type,Authorization",
      });
      res.end();
      return;
    }

    try {
      const tokenCtx = resolveAuth(req, kernel, options.humanToken, pathname);
      if (tokenCtx?.purpose === "review" || tokenCtx?.purpose === "self_check") {
        const action = method === "POST" && pathname.match(/^\/api\/runs\/[^/]+\/(progress|review)$/)?.[1];
        if (action !== "progress" && !(action === "review" && tokenCtx.purpose === "review")) {
          throw new KernelError("This run cannot perform that action.", 403);
        }
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(req, res, 200, { ok: true, service: "keel-kernel", version: "0.1.0", demo: kernel.config.demo });
        return;
      }

      if (method === "GET" && pathname === "/api/config/autonomy") {
        sendJson(req, res, 200, {
          autonomy: kernel.autonomy.getConfig(),
          worktree: kernel.worktree.getConfig(),
        });
        return;
      }

      if (method === "PATCH" && pathname === "/api/config/autonomy") {
        requireHuman(tokenCtx, "update autonomy configuration");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const autonomyPatch =
          body.autonomy && typeof body.autonomy === "object" && !Array.isArray(body.autonomy)
            ? (body.autonomy as Partial<AutonomyConfig>)
            : (body as Partial<AutonomyConfig>);
        const autonomy = kernel.autonomy.updateConfig(autonomyPatch);
        const worktree =
          body.worktree && typeof body.worktree === "object" && !Array.isArray(body.worktree)
            ? kernel.worktree.updateConfig(body.worktree as Partial<WorktreeConfig>)
            : kernel.worktree.getConfig();
        sendJson(req, res, 200, { autonomy, worktree });
        return;
      }

      if (method === "GET" && pathname === "/api/budget") {
        sendJson(req, res, 200, kernel.budget.getSnapshot());
        return;
      }

      if (method === "PATCH" && pathname === "/api/budget") {
        requireHuman(tokenCtx, "update budget limits");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const snapshot = kernel.budget.updateLimits(body as Partial<BudgetLimits> & { reset?: boolean });
        if (kernel.autonomy.getConfig().enabled) kernel.autonomy.scheduleSwarmCheck();
        else if (!snapshot.exhausted) kernel.autonomy.reviews.resumeBudgetRevisions();
        sendJson(req, res, 200, snapshot);
        return;
      }

      if (method === "GET" && pathname === "/api/board") {
        const items = kernel.board.listItems({
          zone: url.searchParams.get("zone") ?? undefined,
          status: url.searchParams.get("status") ?? undefined,
          owner: url.searchParams.get("owner") ?? undefined,
        });
        sendJson(req, res, 200, { items });
        return;
      }

      if (method === "GET" && pathname === "/api/keel") {
        sendJson(req, res, 200, { nodes: kernel.board.listKeelNodes() });
        return;
      }

      if (method === "POST" && pathname === "/api/intent") {
        requireHuman(tokenCtx, "update project intent");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const item = kernel.board.setIntent(
          String(body.actor ?? "human-owner"),
          String(body.title ?? ""),
          String(body.summary ?? ""),
          (body.payload as Record<string, unknown> | undefined) ?? {},
        );
        sendJson(req, res, 201, { item });
        return;
      }

      if (method === "POST" && (pathname === "/api/board/items" || pathname === "/api/items")) {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const rawPayload =
          body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
            ? { ...(body.payload as Record<string, unknown>) }
            : {};
        checkTaskFields(kernel, tokenCtx, rawPayload);
        if (Object.hasOwn(body, "keel") && !Object.hasOwn(rawPayload, "keel")) {
          rawPayload.keel = body.keel;
        }
        const item = kernel.board.createItem({
          zone: String(body.zone ?? "tasks"),
          kind: String(body.kind ?? "card"),
          title: String(body.title ?? ""),
          summary: String(body.summary ?? ""),
          author: tokenCtx ? tokenCtx.agentId : String(body.author ?? "human-owner"),
          filePath: body.filePath ? String(body.filePath) : null,
          payload: rawPayload,
        });
        sendJson(req, res, 201, { item });
        return;
      }

      const patchItemMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)$/);
      if (method === "PATCH" && patchItemMatch) {
        const itemId = decodeURIComponent(patchItemMatch[1] ?? "");
        if (tokenCtx && tokenCtx.itemId !== itemId) {
          throw new KernelError(`Agent run token can only modify its own slice (${tokenCtx.itemId ?? "none"}).`, 403);
        }
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        let payloadPatch: Record<string, unknown> | undefined;
        if (body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)) {
          payloadPatch = { ...(body.payload as Record<string, unknown>) };
          checkTaskFields(kernel, tokenCtx, payloadPatch);
        }
        const item = kernel.board.amendItem({
          itemId,
          actor: tokenCtx ? tokenCtx.agentId : String(body.actor ?? "human-owner"),
          title: typeof body.title === "string" ? body.title : undefined,
          summary: typeof body.summary === "string" ? body.summary : undefined,
          filePath:
            body.filePath === null
              ? null
              : typeof body.filePath === "string"
                ? body.filePath
                : undefined,
          payloadPatch,
          keelPatch: body.keel,
          reason: typeof body.reason === "string" ? body.reason : "patch",
        });
        sendJson(req, res, 200, { item });
        return;
      }

      const fileDiffMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/files\/diff$/);
      if (method === "GET" && fileDiffMatch) {
        const itemId = decodeURIComponent(fileDiffMatch[1] ?? "");
        const item = kernel.board.getItem(itemId);
        if (!item) throw new KernelError("找不到这张卡片。", 404, "ITEM_NOT_FOUND");
        const wanted = (url.searchParams.get("path") ?? "").replaceAll("\\", "/");
        const file = readWorkingFiles(item)?.files.find((entry) => entry.path === wanted);
        if (!file) throw new KernelError("这张卡片没有改过这个文件。", 404, "FILE_NOT_CHANGED");
        const diff = await kernel.worktree.fileDiff(itemId, kernel.runtime.getWorkspaceDir(), file, MAX_FILE_DIFF_CHARS);
        if (diff === null) throw new KernelError("这张卡片的工作副本已经不在了，看不到改动。", 404, "WORKTREE_MISSING");
        sendJson(req, res, 200, { path: file.path, diff });
        return;
      }

      const keelMatch = pathname.match(/^\/api\/items\/([^/]+)\/keel$/);
      if ((method === "PUT" || method === "DELETE") && keelMatch) {
        const itemId = decodeURIComponent(keelMatch[1] ?? "");
        if (tokenCtx && tokenCtx.itemId !== itemId) {
          throw new KernelError(`Agent run token can only modify its own slice (${tokenCtx.itemId ?? "none"}).`, 403);
        }
        const { actor = "human-owner", ...fields } = method === "PUT"
          ? await readJsonBody(req, kernel.config.maxBodyBytes)
          : {};
        const node = kernel.board.setKeelNode(itemId, tokenCtx?.agentId ?? String(actor), method === "PUT" ? fields : null);
        sendJson(req, res, 200, { node });
        return;
      }

      const recommendMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/recommend$/);
      if (method === "GET" && recommendMatch) {
        const itemId = decodeURIComponent(recommendMatch[1] ?? "");
        const mode = url.searchParams.get("mode") === "rule" ? "rule" : "llm";
        const recommendation = await kernel.autonomy.recommendAssignees(itemId, { mode });
        sendJson(req, res, 200, recommendation);
        return;
      }

      const assignMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/assign$/);
      if (method === "POST" && assignMatch) {
        requireHuman(tokenCtx, "assign tasks");
        const itemId = decodeURIComponent(assignMatch[1] ?? "");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
        if (!agentId) {
          throw new KernelError("agentId is required", 400);
        }
        const assigned = kernel.runtime.assignItem(itemId, agentId, {
          skipReview: typeof body.skipReview === "boolean" ? body.skipReview : undefined,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          prompt: typeof body.prompt === "string" ? body.prompt : undefined,
          effort: readEffort(body.effort),
        });
        sendJson(req, res, 202, assigned);
        return;
      }

      const reviewMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/review$/);
      if (method === "POST" && reviewMatch) {
        requireHuman(tokenCtx, "review tasks");
        const itemId = decodeURIComponent(reviewMatch[1] ?? "");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const verdict = body.verdict as ReviewVerdict;
        const comment = typeof body.comment === "string" ? body.comment : "";
        const effort = readEffort(body.effort);
        // Checking the version, merging and recording the verdict happen as one step for this card.
        const outcome = await kernel.worktree.forItem(itemId, async () => {
          const existingItem = kernel.board.getItem(itemId);
          if (existingItem) {
            const version = body.version === undefined ? submissionRef(existingItem).version : body.version;
            kernel.autonomy.reviews.checkVersion(existingItem, version, "human-owner");
          }
          if (verdict === "approve" && existingItem && existingItem.ownerState === "reviewing") {
            const merge = await kernel.worktree.mergeForApproval(existingItem, kernel.runtime.getWorkspaceDir());
            if (merge.conflict) {
              return { status: 409, body: {
                error: `Worktree merge conflict on files: ${(merge.conflictFiles ?? []).join(", ")}`,
                code: "WORKTREE_CONFLICT",
                conflictFiles: merge.conflictFiles ?? [],
                item: kernel.board.getItem(itemId),
              } };
            }
            if (merge.blocked) {
              return { status: 409, body: {
                error: `Worktree merge blocked by the main checkout: ${merge.error ?? "unknown reason"}`,
                code: "WORKTREE_MERGE_BLOCKED",
                blockedFiles: merge.blockedFiles ?? [],
                item: kernel.board.getItem(itemId),
              } };
            }
          }
          const reviewed = kernel.board.reviewItem(
            itemId,
            verdict,
            comment,
            String(body.actor ?? "human-owner"),
          );

          const runId = verdict === "changes"
            ? kernel.autonomy.reviews.rerunAfterChanges(reviewed.item, reviewed.previousOwner, comment, "human", effort)
            : undefined;
          return { status: 200, body: {
            item: kernel.board.getItem(itemId),
            event: reviewed.event,
            ...(runId ? { runId } : {}),
          } };
        });
        sendJson(req, res, outcome.status, outcome.body);
        return;
      }

      const approveSubtaskMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/approve-subtask$/);
      if (method === "POST" && approveSubtaskMatch) {
        requireHuman(tokenCtx, "approve subtasks");
        const itemId = decodeURIComponent(approveSubtaskMatch[1] ?? "");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const item = kernel.board.approveSubtask(itemId, String(body.actor ?? "human-owner"));
        sendJson(req, res, 200, { item });
        return;
      }

      if (method === "POST" && pathname === "/api/divergences") {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const actor = tokenCtx ? tokenCtx.agentId : String(body.actor ?? "member");
        const refItemId =
          typeof body.refItemId === "string" && body.refItemId.trim().length > 0
            ? body.refItemId.trim()
            : (tokenCtx?.itemId ?? undefined);
        const extraPayload = refItemId
          ? { refItemId, links: { derivedFrom: [refItemId] } }
          : undefined;
        const item = kernel.board.openDivergence(
          actor,
          String(body.topic ?? ""),
          String(body.summary ?? ""),
          (body.options as never) ?? [],
          extraPayload,
        );
        sendJson(req, res, 201, { item });
        return;
      }

      if (method === "POST" && pathname === "/api/mail") {
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const event = kernel.board.sendMail({
          from: tokenCtx ? tokenCtx.agentId : String(body.from ?? "human-owner"),
          to: String(body.to ?? ""),
          subject: String(body.subject ?? ""),
          body: String(body.body ?? ""),
          refItemId: body.refItemId ? String(body.refItemId) : (tokenCtx?.itemId ?? null),
          hop: tokenCtx ? tokenCtx.hop + 1 : (typeof body.hop === "number" ? body.hop : 0),
        });
        sendJson(req, res, 201, { event });
        return;
      }

      const bidMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/bid$/);
      if (method === "POST" && bidMatch) {
        if (!tokenCtx || tokenCtx.purpose !== "swarm_bid") {
          throw new KernelError("Only a bid run token can bid for a card.", 403, "BID_REQUIRES_BID_RUN");
        }
        const itemId = decodeURIComponent(bidMatch[1] ?? "");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        const bids = (tokenCtx.offerBids ??= []);
        if (!bids.includes(itemId) && bids.length >= 2) {
          throw new KernelError("You may bid for at most 2 cards per round; stop now.", 409, "BID_LIMIT");
        }
        const bid = kernel.autonomy.recordBid(itemId, tokenCtx.agentId, reason);
        if (!bids.includes(itemId)) bids.push(itemId);
        sendJson(req, res, 200, bid);
        return;
      }

      const claimMatch = pathname.match(/^\/api\/(?:board\/)?items\/([^/]+)\/(claim|release)$/);
      if (method === "POST" && claimMatch) {
        const itemId = decodeURIComponent(claimMatch[1] ?? "");
        const op = claimMatch[2];
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        if (op === "claim") {
          if (tokenCtx && tokenCtx.itemId && tokenCtx.itemId !== itemId) {
            throw new KernelError(`Agent run token cannot claim another slice (${itemId}).`, 403);
          }
          const agentId = tokenCtx
            ? tokenCtx.agentId
            : String(body.agentId ?? body.owner ?? "member");
          const reason = typeof body.reason === "string" ? body.reason : undefined;
          const isSelfClaim = Boolean(tokenCtx) || body.self === true;
          const existing = isSelfClaim ? kernel.board.getItem(itemId) : null;
          if (existing?.owner === agentId) {
            sendJson(req, res, 200, { item: existing });
            return;
          }
          if (tokenCtx && kernel.autonomy.getConfig().claimMode === "bid") {
            throw new KernelError(
              'Cards are allocated by the secretary in this mode; bid with keel bid <itemId> "<reason>" instead.',
              409,
              "BID_MODE",
            );
          }
          if (tokenCtx?.purpose === "swarm_offer" && tokenCtx.offerClaimedItemId) {
            throw new KernelError(
              `This offer already claimed ${tokenCtx.offerClaimedItemId}; stop now and start the work in its own run.`,
              409,
              "OFFER_ALREADY_CLAIMED",
            );
          }
          if (isSelfClaim) {
            const claimed = kernel.autonomy.claimItemForAgent(itemId, agentId, reason, {
              autoStart: body.autoStart !== false,
              self: true,
            });
            if (tokenCtx?.purpose === "swarm_offer") {
              tokenCtx.offerClaimedItemId = itemId;
            }
            sendJson(req, res, 200, claimed);
            return;
          }
          const item = kernel.board.claimOwner(itemId, agentId, (body.state as never) ?? "editing", {
            reason,
          });
          sendJson(req, res, 200, { item });
          return;
        }
        if (tokenCtx && tokenCtx.itemId && tokenCtx.itemId !== itemId) {
          throw new KernelError(`Agent run token cannot release another slice (${itemId}).`, 403);
        }
        const actor = tokenCtx ? tokenCtx.agentId : String(body.actor ?? body.owner ?? "member");
        const item = kernel.board.releaseOwner(itemId, actor, (body.nextState as never) ?? "done");
        sendJson(req, res, 200, { item });
        return;
      }

      // Runs query & lifecycle
      if (method === "GET" && pathname === "/api/runs") {
        const runs = kernel.runtime.listRuns({
          itemId: url.searchParams.get("itemId") ?? undefined,
          agentId: url.searchParams.get("agentId") ?? undefined,
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
        });
        sendJson(req, res, 200, { runs });
        return;
      }

      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (method === "GET" && runDetailMatch) {
        const runId = decodeURIComponent(runDetailMatch[1] ?? "");
        const run = kernel.runtime.getRun(runId);
        if (!run) {
          throw new KernelError(`Run not found: ${runId}`, 400, "RUN_NOT_FOUND");
        }
        // Run logs are open on demand: any member may look up another's run when it needs the detail.
        sendJson(req, res, 200, { run });
        return;
      }

      const runActionMatch = pathname.match(/^\/api\/runs\/([^/]+)\/(cancel|progress|artifacts|block|subtasks|submit|review)$/);
      if (method === "POST" && runActionMatch) {
        const runId = decodeURIComponent(runActionMatch[1] ?? "");
        const action = runActionMatch[2];
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);

        if (action === "cancel") {
          requireHuman(tokenCtx, "cancel runs");
          const cancelled = kernel.runtime.cancelRun(runId, String(body.actor ?? "human-owner"));
          sendJson(req, res, 200, cancelled);
          return;
        }

        const auth = requireRunOwner(tokenCtx, runId);

        if (action === "review") {
          if (auth.purpose !== "review" || !auth.reviewItemId) {
            throw new KernelError("Only a peer review run token can submit a peer review.", 403);
          }
          const verdict = body.verdict as PeerReviewVerdict;
          const comment = typeof body.comment === "string" ? body.comment : "";
          const reviewed = await kernel.autonomy.submitPeerReview(
            auth.reviewItemId,
            auth.agentId,
            verdict,
            comment,
            auth,
          );
          sendJson(req, res, 200, { ok: true, ...reviewed });
          return;
        }

        if (action === "progress") {
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) {
            throw new KernelError("text is required", 400);
          }
          const event = kernel.board.appendEvent(
            auth.agentId,
            "run.progress",
            { runId, text },
            auth.itemId,
          );
          sendJson(req, res, 200, { ok: true, event });
          return;
        }

        if (!auth.itemId) {
          throw new KernelError(`Run ${runId} is not bound to a board item.`, 400);
        }

        if (action === "artifacts") {
          const title = typeof body.title === "string" ? body.title.trim() : "";
          if (!title) {
            throw new KernelError("title is required", 400);
          }
          const added = kernel.board.addArtifact({
            itemId: auth.itemId,
            actor: auth.agentId,
            title,
            kind: (body.kind as ArtifactKind | undefined) ?? "note",
            body: typeof body.body === "string" ? body.body : undefined,
            path: typeof body.path === "string" ? body.path : undefined,
            runId,
          });
          sendJson(req, res, 201, { ok: true, ...added });
          return;
        }

        if (action === "block") {
          const reason = typeof body.reason === "string" ? body.reason.trim() : "";
          if (!reason) {
            throw new KernelError("reason is required", 400);
          }
          kernel.runtime.markRunBlocked(runId);
          const event = kernel.board.flagBlocked(auth.itemId, auth.agentId, reason);
          sendJson(req, res, 200, { ok: true, event });
          return;
        }

        if (action === "subtasks") {
          const title = typeof body.title === "string" ? body.title.trim() : "";
          if (!title) {
            throw new KernelError("title is required", 400);
          }
          const item = kernel.board.createSubtask(
            auth.itemId,
            auth.agentId,
            title,
            typeof body.body === "string" ? body.body : "",
            { autoApprove: kernel.autonomy.getConfig().autoApproveSubtasks },
          );
          sendJson(req, res, 201, { ok: true, item });
          return;
        }

        if (action === "submit") {
          const summary = typeof body.summary === "string" ? body.summary.trim() : "";
          if (!summary) {
            throw new KernelError("summary is required", 400);
          }
          const submitted = await kernel.autonomy.submitRun(auth, summary);
          sendJson(req, res, 200, { ok: true, ...submitted });
          return;
        }
      }

      const invokeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/invoke$/);
      if (method === "POST" && invokeMatch) {
        requireHuman(tokenCtx, "invoke agents directly");
        const agentId = decodeURIComponent(invokeMatch[1] ?? "");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const sync = url.searchParams.get("sync") === "1" || url.searchParams.get("sync") === "true";

        if (sync) {
          const result = await kernel.runtime.invokeAgent(agentId, String(body.prompt ?? ""), {
            sliceId: body.sliceId ? String(body.sliceId) : undefined,
            resumeSessionId: body.resumeSessionId ? String(body.resumeSessionId) : undefined,
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          });
          sendJson(req, res, 200, { result });
          return;
        }

        const { runId, queued } = kernel.runtime.enqueueRun(agentId, String(body.prompt ?? ""), {
          sliceId: body.sliceId ? String(body.sliceId) : undefined,
          resumeSessionId: body.resumeSessionId ? String(body.resumeSessionId) : undefined,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          requireSubmission: false,
        });
        sendJson(req, res, 202, { runId, queued });
        return;
      }

      if (method === "GET" && pathname === "/api/briefings") {
        const status = url.searchParams.get("status") as "open" | "handled" | null;
        sendJson(req, res, 200, { briefings: kernel.secretary.listBriefings(status ?? undefined) });
        return;
      }

      const ackMatch = pathname.match(/^\/api\/briefings\/([^/]+)\/ack$/);
      if (method === "POST" && ackMatch) {
        requireHuman(tokenCtx, "acknowledge briefings");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const briefing = kernel.secretary.acknowledgeBriefing(
          decodeURIComponent(ackMatch[1] ?? ""),
          String(body.actor ?? "human-owner"),
          String(body.note ?? ""),
        );
        sendJson(req, res, 200, { briefing });
        return;
      }

      if (method === "POST" && pathname === "/api/sovereign/decide") {
        requireHuman(tokenCtx, "apply sovereign decisions");
        const body = await readJsonBody(req, kernel.config.maxBodyBytes);
        const result = await kernel.secretary.applySovereignDecision(body as unknown as SovereignDecisionInput);
        sendJson(req, res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/agents") {
        sendJson(req, res, 200, { agents: kernel.runtime.listAgents().map(publicAgent) });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 500);
        sendJson(req, res, 200, { events: kernel.board.listEvents(afterSeq, limit) });
        return;
      }

      if (method === "GET" && pathname === "/api/events/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...resolveCorsHeaders(req),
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

      sendJson(req, res, 404, { error: `Not found: ${method} ${pathname}`, code: "ROUTE_NOT_FOUND" });
    } catch (err) {
      const statusCode = err instanceof KernelError ? err.statusCode : 500;
      const code = err instanceof KernelError ? err.code : "KERNEL_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      sendJson(req, res, statusCode, { error: message, code });
    }
  });

  server.on("listening", () => {
    const addr = server.address() as AddressInfo | null;
    if (addr && typeof addr === "object") {
      const host = addr.address === "::" || addr.address === "0.0.0.0" ? "127.0.0.1" : addr.address;
      kernel.runtime.setKeelUrl(`http://${host}:${addr.port}`);
    }
  });

  return server;
}
