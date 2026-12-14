#!/usr/bin/env node
import fs from "node:fs";
import { readKeelRunContextFile } from "../infrastructure/keel-bin.ts";

const fileCtx =
  !process.env.KEEL_RUN_TOKEN || !process.env.KEEL_URL || !process.env.KEEL_RUN_ID || !process.env.KEEL_AGENT_ID
    ? readKeelRunContextFile(process.env.KEEL_RUN_FILE)
    : null;

const baseUrl = process.env.KEEL_URL || fileCtx?.url || "http://127.0.0.1:4318";
const runToken = process.env.KEEL_RUN_TOKEN || fileCtx?.token || "";
const runIdEnv = process.env.KEEL_RUN_ID || fileCtx?.runId || "";
const agentIdEnv = process.env.KEEL_AGENT_ID || fileCtx?.agentId || "";
const [command, ...rest] = process.argv.slice(2);

async function request(method: string, route: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (runToken) {
    headers.Authorization = `Bearer ${runToken}`;
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
}

function requireRunId(): string {
  if (!runIdEnv) {
    throw new Error("KEEL_RUN_ID is not set. This command is intended to run inside a Keel agent run.");
  }
  return runIdEnv;
}

function inferArtifactKindFromPath(filePath: string): "diff" | "doc" | "test" {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".diff") || lower.endsWith(".patch")) {
    return "diff";
  }
  if (/(^|[\\/._-])(test|spec)([\\/._-]|$)/.test(lower)) {
    return "test";
  }
  return "doc";
}

function looksLikeFilePath(raw: string): boolean {
  if (!raw || /\s/.test(raw)) {
    return false;
  }
  return /[\\/]/.test(raw) || /\.[a-z0-9]{1,8}$/i.test(raw);
}

function parseFlags(args: string[]): { flags: Record<string, string>; positional: string[] } {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = "true";
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

interface RunListEntry {
  runId: string;
  agentId: string;
  purpose: string;
  state: string;
  startedAt: string;
  summary: string | null;
  error?: string | null;
}

/** One line per run, oldest first: id, member, purpose, state, start time, one-line result. */
function formatRunList(runs: RunListEntry[]): string {
  return [...runs]
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
    .map((run) => {
      const result = (run.summary || run.error || "").replace(/\s+/g, " ").trim();
      const short = result.length > 120 ? `${result.slice(0, 119)}…` : result;
      return [run.runId, run.agentId, run.purpose, run.state, run.startedAt.slice(0, 19).replace("T", " "), short || "-"].join("  ");
    })
    .join("\n");
}

async function main(): Promise<void> {
  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "Keel CLI (v0.1)",
        "Usage:",
        "  keel health",
        "  keel board [zone]",
        "  keel intent <title> <summary>",
        "  keel task",
        "  keel runs                  (runs on the current task)",
        "  keel run <runId>           (full output of one run)",
        "  keel progress <text>",
        "  keel artifact add <pathOrText> | --title <t> --kind <diff|doc|test|note> [--body <b>] [--path <p>]",
        "  keel mail <to> <message>   (inside run) | keel mail <from> <to> <subject> <body>",
        "  keel diverge <topic> <optionA> <optionB> [summary]",
        "  keel block <reason>",
        "  keel subtask <title> [body]",
        "  keel submit <summary>",
        "  keel review <approve|changes|escalate> <comment>",
        "  keel claim <itemId> [reason]",
        "  keel bid <itemId> <reason>",
        "  keel budget",
        "  keel propose <author> <title> <summary>",
        "  keel briefings [open|handled]",
        "  keel decide <divergenceId> <adopt|debate|override_experiment> <note>",
        "  keel invoke <agentId> <prompt>",
      ].join("\n"),
    );
    return;
  }

  if (command === "health") {
    console.log(JSON.stringify(await request("GET", "/api/health"), null, 2));
    return;
  }
  if (command === "board") {
    const zone = rest[0] ? `?zone=${encodeURIComponent(rest[0])}` : "";
    console.log(JSON.stringify(await request("GET", `/api/board${zone}`), null, 2));
    return;
  }
  if (command === "intent") {
    const [title, summary] = rest;
    if (!title || !summary) {
      throw new Error("Usage: keel intent <title> <summary>");
    }
    console.log(JSON.stringify(await request("POST", "/api/intent", { title, summary }), null, 2));
    return;
  }
  if (command === "task") {
    const runId = requireRunId();
    const runData = (await request("GET", `/api/runs/${encodeURIComponent(runId)}`)) as {
      run?: { itemId?: string | null };
    };
    const itemId = runData.run?.itemId;
    if (!itemId) {
      console.log(JSON.stringify({ run: runData.run ?? null, item: null }, null, 2));
      return;
    }
    const boardData = (await request("GET", "/api/board")) as { items?: Array<{ id: string }> };
    const item = boardData.items?.find((i) => i.id === itemId) ?? null;
    console.log(JSON.stringify({ run: runData.run, item }, null, 2));
    return;
  }
  if (command === "runs") {
    const own = (await request("GET", `/api/runs/${encodeURIComponent(requireRunId())}`)) as { run?: { itemId?: string | null } };
    const itemId = own.run?.itemId;
    if (!itemId) {
      console.log("This run is not attached to a task.");
      return;
    }
    const { runs } = (await request("GET", `/api/runs?itemId=${encodeURIComponent(itemId)}&limit=200`)) as {
      runs: RunListEntry[];
    };
    console.log(runs.length === 0 ? "No runs on this task yet." : formatRunList(runs));
    return;
  }
  if (command === "run") {
    const runId = rest[0];
    if (!runId) {
      throw new Error("Usage: keel run <runId>");
    }
    const { run } = (await request("GET", `/api/runs/${encodeURIComponent(runId)}`)) as {
      run: RunListEntry & { output?: string; error?: string | null };
    };
    console.log(formatRunList([run]));
    if (run.error) console.log(`Error: ${run.error}`);
    console.log("");
    console.log(run.output || "(no output recorded)");
    return;
  }
  if (command === "progress") {
    const runId = requireRunId();
    const text = rest.join(" ").trim();
    if (!text) {
      throw new Error('Usage: keel progress "<one-line update>"');
    }
    console.log(
      JSON.stringify(await request("POST", `/api/runs/${encodeURIComponent(runId)}/progress`, { text }), null, 2),
    );
    return;
  }
  if (command === "artifact") {
    const [sub, ...subArgs] = rest;
    if (sub !== "add") {
      throw new Error("Usage: keel artifact add <pathOrText> | --title <t> --kind <diff|doc|test|note> [--body <b>] [--path <p>]");
    }
    const runId = requireRunId();
    const { flags, positional } = parseFlags(subArgs);
    const rawPos = positional.join(" ").trim();
    let title = flags.title ?? "";
    let body = flags.body;
    let filePath = flags.path;

    if (!title && rawPos) {
      if (fs.existsSync(rawPos) || looksLikeFilePath(rawPos)) {
        filePath = filePath ?? rawPos;
        title = rawPos;
      } else {
        title = rawPos.slice(0, 60);
        body = body ?? rawPos;
      }
    }
    const kind = flags.kind ?? (filePath ? inferArtifactKindFromPath(filePath) : "note");
    if (!title) {
      throw new Error("Usage: keel artifact add <pathOrText> | --title <t> --kind <diff|doc|test|note> [--body <b>] [--path <p>]");
    }
    console.log(
      JSON.stringify(
        await request("POST", `/api/runs/${encodeURIComponent(runId)}/artifacts`, {
          title,
          kind,
          body,
          path: filePath,
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "block") {
    const runId = requireRunId();
    const reason = rest.join(" ").trim();
    if (!reason) {
      throw new Error('Usage: keel block "<reason>"');
    }
    console.log(
      JSON.stringify(await request("POST", `/api/runs/${encodeURIComponent(runId)}/block`, { reason }), null, 2),
    );
    return;
  }
  if (command === "subtask") {
    const runId = requireRunId();
    const [title, ...bodyParts] = rest;
    if (!title) {
      throw new Error('Usage: keel subtask "<title>" ["<body>"]');
    }
    console.log(
      JSON.stringify(
        await request("POST", `/api/runs/${encodeURIComponent(runId)}/subtasks`, {
          title,
          body: bodyParts.join(" ").trim() || undefined,
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "submit") {
    const runId = requireRunId();
    const summary = rest.join(" ").trim();
    if (!summary) {
      throw new Error('Usage: keel submit "<summary>"');
    }
    console.log(
      JSON.stringify(await request("POST", `/api/runs/${encodeURIComponent(runId)}/submit`, { summary }), null, 2),
    );
    return;
  }
  if (command === "review") {
    const runId = requireRunId();
    const [verdict, ...commentParts] = rest;
    if (!verdict || !["approve", "changes", "escalate"].includes(verdict)) {
      throw new Error('Usage: keel review <approve|changes|escalate> "<comment>"');
    }
    console.log(
      JSON.stringify(
        await request("POST", `/api/runs/${encodeURIComponent(runId)}/review`, {
          verdict,
          comment: commentParts.join(" ").trim(),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "claim") {
    const [itemId, ...reasonParts] = rest;
    if (!itemId) {
      throw new Error('Usage: keel claim <itemId> ["<reason>"]');
    }
    const reason = reasonParts.join(" ").trim() || undefined;
    console.log(
      JSON.stringify(
        await request("POST", `/api/items/${encodeURIComponent(itemId)}/claim`, {
          reason,
          self: true,
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "bid") {
    const [itemId, ...reasonParts] = rest;
    const reason = reasonParts.join(" ").trim();
    if (!itemId || !reason) {
      throw new Error('Usage: keel bid <itemId> "<why you fit, how you would do it, how confident you are>"');
    }
    console.log(
      JSON.stringify(await request("POST", `/api/items/${encodeURIComponent(itemId)}/bid`, { reason }), null, 2),
    );
    return;
  }
  if (command === "budget") {
    console.log(JSON.stringify(await request("GET", "/api/budget"), null, 2));
    return;
  }
  if (command === "diverge") {
    const [topic, optA, optB, ...summaryParts] = rest;
    if (!topic || !optA || !optB) {
      throw new Error("Usage: keel diverge <topic> <optionA> <optionB> [summary]");
    }
    const actor = agentIdEnv || "member";
    console.log(
      JSON.stringify(
        await request("POST", "/api/divergences", {
          topic,
          summary: summaryParts.join(" ").trim() || topic,
          options: [
            { id: "opt-a", proposedBy: actor, label: optA, rationale: optA },
            { id: "opt-b", proposedBy: actor, label: optB, rationale: optB },
          ],
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "briefings") {
    const status = rest[0] ? `?status=${encodeURIComponent(rest[0])}` : "";
    console.log(JSON.stringify(await request("GET", `/api/briefings${status}`), null, 2));
    return;
  }
  if (command === "decide") {
    const [divergenceId, action, ...noteParts] = rest;
    if (!divergenceId || !action || noteParts.length === 0) {
      throw new Error("Usage: keel decide <divergenceId> <adopt|debate|override_experiment> <note>");
    }
    console.log(
      JSON.stringify(
        await request("POST", "/api/sovereign/decide", {
          divergenceId,
          action,
          note: noteParts.join(" "),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "mail") {
    if (runToken) {
      const [to, ...bodyParts] = rest;
      if (!to || bodyParts.length === 0) {
        throw new Error('Usage (inside run): keel mail <to> "<message>"');
      }
      console.log(
        JSON.stringify(
          await request("POST", "/api/mail", {
            to,
            subject: "Agent Mail",
            body: bodyParts.join(" "),
          }),
          null,
          2,
        ),
      );
      return;
    }
    const [from, to, subject, ...bodyParts] = rest;
    if (!from || !to || !subject || bodyParts.length === 0) {
      throw new Error("Usage: keel mail <from> <to> <subject> <body>");
    }
    console.log(
      JSON.stringify(
        await request("POST", "/api/mail", { from, to, subject, body: bodyParts.join(" ") }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "propose") {
    const [author, title, ...summaryParts] = rest;
    if (!author || !title || summaryParts.length === 0) {
      throw new Error("Usage: keel propose <author> <title> <summary>");
    }
    console.log(
      JSON.stringify(
        await request("POST", "/api/board/items", {
          zone: "proposals",
          kind: "governance_proposal",
          author,
          title,
          summary: summaryParts.join(" "),
        }),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "invoke") {
    const [agentId, ...promptParts] = rest;
    if (!agentId || promptParts.length === 0) {
      throw new Error("Usage: keel invoke <agentId> <prompt>");
    }
    console.log(
      JSON.stringify(
        await request("POST", `/api/agents/${encodeURIComponent(agentId)}/invoke`, {
          prompt: promptParts.join(" "),
        }),
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
