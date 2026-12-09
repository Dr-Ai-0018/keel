#!/usr/bin/env node
const baseUrl = process.env.KEEL_URL ?? "http://127.0.0.1:4318";
const [command, ...rest] = process.argv.slice(2);

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }
  return data;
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
        "  keel mail <from> <to> <subject> <body>",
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
