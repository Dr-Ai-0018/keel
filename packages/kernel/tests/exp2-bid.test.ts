import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createKernel } from "../src/kernel.ts";
import { createHttpServer } from "../src/api/server.ts";

type Brain = (prompt: string) => string;

async function bidScenario(brain: Brain) {
  const cards: string[] = [];
  const responses: Record<string, Array<{ status: number; code?: string }>> = {};
  let baseUrl = "";
  const kernel = createKernel(
    { dbPath: ":memory:" },
    {
      autoWake: false,
      mockHandler: async (agent, packet, options) => {
        if (agent.id === "brain") return brain(packet.prompt);
        if (packet.prompt.includes("Cards open for bidding")) {
          const headers = { "Content-Type": "application/json", Authorization: `Bearer ${options.envOverrides?.KEEL_RUN_TOKEN ?? ""}` };
          const post = async (url: string, body: unknown) => {
            const res = await fetch(`${baseUrl}${url}`, { method: "POST", headers, body: JSON.stringify(body) });
            (responses[agent.id] ??= []).push({ status: res.status, code: ((await res.json()) as { code?: string }).code });
          };
          if (agent.id === "fast") {
            await post(`/api/items/${cards[0]}/claim`, { reason: "mine!" });
            await post(`/api/items/${cards[0]}/bid`, { reason: "I wrote similar storage code" });
            await post(`/api/items/${cards[1]}/bid`, { reason: "also fine" });
            await post(`/api/items/${cards[2]}/bid`, { reason: "greedy third bid" });
          }
          if (agent.id === "careful") await post(`/api/items/${cards[0]}/bid`, { reason: "storage is my strength, 90% sure" });
          return "bid done";
        }
        return '```keel-result\n{"submit":"done"}\n```';
      },
    },
  );
  const server = createHttpServer(kernel);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  kernel.db.prepare(`DELETE FROM agents WHERE id != 'tianqing-secretary'`).run();
  kernel.runtime.registerAgent({ id: "brain", name: "brain", adapter: "mock", role: "secretary", capabilities: [], status: "idle" });
  for (const id of ["fast", "careful", "quiet"]) {
    kernel.runtime.registerAgent({ id, name: id, adapter: "mock", role: "member", capabilities: [], status: "idle" });
  }
  for (const title of ["Storage", "Report", "Docs"]) {
    cards.push(kernel.board.createItem({
      zone: "tasks", kind: "task", title, summary: `${title} card`, author: "human-owner",
      payload: { autonomy: { selfClaim: true, review: "none" } },
    }).id);
  }
  kernel.autonomy.updateConfig({
    enabled: true, defaultSelfClaim: true, claimMode: "bid", bidWindowMs: 1_000, maxOpenCardsPerMember: 1,
    secretaryBrainAgentId: "brain", memberProfileBrief: "careful: storage 5/5 first pass", swarmCooldownMs: 60_000,
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !cards.every((id) => kernel.board.getItem(id)?.status === "resolved")) {
    await kernel.runtime.waitIdle();
    await new Promise((r) => setTimeout(r, 50));
  }
  await kernel.runtime.waitIdle();
  const allocations = kernel.board.listEvents(0, 1000).filter((e) => e.kind === "secretary.allocated");
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    kernel.close();
  };
  return { kernel, cards, responses, allocations, close };
}

test("bid mode: members bid with reasons, the secretary allocates with reasons, racing claims are refused", async () => {
  let seenPrompt = "";
  const s = await bidScenario((prompt) => {
    seenPrompt = prompt;
    const line = prompt.split("\n").find((l) => l.startsWith("Open cards: "))!;
    const open = JSON.parse(line.slice("Open cards: ".length)) as Array<{ itemId: string; title: string }>;
    const id = (title: string) => open.find((c) => c.title === title)?.itemId;
    const [storage, report, docs] = [id("Storage"), id("Report"), id("Docs")];
    return JSON.stringify({ assignments: [
      { itemId: storage, agentId: "careful", reason: "报名理由和画像都更贴合存储" },
      { itemId: report, agentId: "fast", reason: "fast 也报了这张" },
      { itemId: docs, agentId: "quiet", reason: "无人报名，负责人空闲的 quiet" },
    ] });
  });
  try {
    assert.deepEqual(s.responses.fast?.map((r) => r.code ?? r.status), ["BID_MODE", 200, 200, "BID_LIMIT"]);
    assert.match(seenPrompt, /storage is my strength/);
    assert.match(seenPrompt, /careful: storage 5\/5 first pass/);
    const byCard = Object.fromEntries(s.allocations.map((e) => [e.payload.itemId, e.payload]));
    assert.equal(byCard[s.cards[0]!]?.agentId, "careful");
    assert.deepEqual([...(byCard[s.cards[0]!]?.bidders as string[])].sort(), ["careful", "fast"]);
    assert.equal(byCard[s.cards[2]!]?.agentId, "quiet");
    assert.ok(s.allocations.every((e) => e.payload.source === "llm"));
    for (const id of s.cards) assert.equal(s.kernel.board.getItem(id)?.status, "resolved");
  } finally {
    await s.close();
  }
});

test("bid mode: if the secretary fails, a rule allocates without exceeding each member's open-card limit", async () => {
  const s = await bidScenario(() => "sorry, no JSON today");
  try {
    assert.ok(s.allocations.length > 0);
    assert.ok(s.allocations.every((e) => e.payload.source === "rule" && e.payload.fallbackReason));
    // Allocations made in the same window never give one member two cards (limit 1).
    const firstWindow = new Map<string, number>();
    for (const e of s.allocations.slice(0, 3)) {
      const agent = String(e.payload.agentId);
      firstWindow.set(agent, (firstWindow.get(agent) ?? 0) + 1);
    }
    assert.ok([...firstWindow.values()].every((n) => n <= 1));
    for (const id of s.cards) assert.equal(s.kernel.board.getItem(id)?.status, "resolved");
  } finally {
    await s.close();
  }
});
