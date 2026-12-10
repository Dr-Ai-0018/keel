import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { codexExperimentModel, experimentAgents, secretaryId } from "../members.mjs";
import { actualModelLabel, modelRows, modelWarning, observeAdapterModels, readModelConfigs } from "../models.mjs";

test("experiment appends the Codex pin without mutating the source or giving mock a real adapter", async () => {
  const source = { id: "codex-member", adapter: "codex-cli", model: "ignored", extraArgs: ["--existing"] };
  const root = { agents: [source, { id: "pi-member", adapter: "pi-cli" }] };
  const options = { agentIds: ["codex-member"], secretary: true };
  const [codex, secretary] = experimentAgents(root, options);
  assert.deepEqual(codex.extraArgs, ["--existing", "-m", "gpt-6.1-sol"]);
  assert.deepEqual(source.extraArgs, ["--existing"]);
  assert.equal(codex.model, undefined);
  assert.equal(secretary.id, secretaryId);
  assert.equal(secretary.adapter, "pi-cli");
  assert.ok(experimentAgents(null, { ...options, dryRun: true }).every(({ adapter }) => adapter === "mock"));
});

test("preflight projects only model settings and honors flags and config directories", async () => {
  const home = "home";
  const env = { CLAUDE_CONFIG_DIR: "claude-profile", PI_CODING_AGENT_DIR: "pi-profile" };
  const files = new Map([
    [path.join("claude-profile", "settings.json"), '{"model":"claude-opus-5-5","unrelated":"fixture"}'],
    [path.join("pi-profile", "settings.json"), '{"defaultModel":"qwen4-35b-a3b","model":"wrong-field"}'],
    [path.join(home, ".grok", "config.toml"), '[models]\ndefault = "grok-4.7"\n[model.other]\nmodel = "example"'],
  ]);
  const reads = [];
  const configs = await readModelConfigs([
    { id: "codex-member", adapter: "codex-cli", extraArgs: ["-m", codexExperimentModel] },
    { id: "claude-member", adapter: "claude-cli" }, { id: "grok-member", adapter: "grok-cli" },
    { id: "pi-member", adapter: "pi-cli", extraArgs: ["--model=alternate"] },
    { id: secretaryId, adapter: "pi-cli" }, { id: "agy-member", adapter: "agy-cli" },
    { id: "dsh-member", adapter: "dsh-cli" }, { id: "mock", adapter: "mock" },
  ], { home, env, read: async (file) => { reads.push(file); return files.get(file); } });
  assert.deepEqual(reads.sort(), [...files.keys()].sort());
  assert.deepEqual(Object.values(configs).map((entry) => entry?.model ?? null),
    ["gpt-6.1-sol", "claude-opus-5-5", "grok-4.7", "alternate", "qwen4-35b-a3b", null, null, null]);
});

test("runtime evidence takes precedence and mismatch warnings use only verified model fields", async () => {
  const events = [];
  const board = { appendEvent: (actor, kind, payload, refId) => events.push({ actor, kind, payload, refId }) };
  function start(id, runId) { board.appendEvent(id, "run.started", { runId }); }
  async function emit(adapter, id, runId, rawEvents, onStreamEvent) {
    const wrapped = observeAdapterModels({
      kind: adapter,
      invoke: async (_agent, _packet, opts) => {
        for (const raw of rawEvents) opts.onStreamEvent({ text: "arbitrary output", raw });
        return "original result";
      },
    }, board);
    assert.equal(await wrapped.invoke({ id }, { runId }, { onStreamEvent }), "original result");
  }
  start("claude-member", "r1");
  let downstream = 0;
  await emit("claude-cli", "claude-member", "r1", [
    { type: "system", subtype: "init", model: "claude-opus-5-5", unrelated: "fixture-value" },
    { type: "assistant", message: { model: "claude-opus-5-5" } },
    { type: "assistant", message: { model: "claude-sonnet-5" } },
    { type: "assistant", message: { model: "https://example.invalid/path" } },
    { type: "result", model: "untrusted-result-field" },
  ], () => downstream++);
  start("agy-member", "r2");
  await emit("agy-cli", "agy-member", "r2", [{ init: { model: "gemini-4-neon" } }]);
  start(secretaryId, "r3");
  await emit("pi-cli", secretaryId, "r3", [{ type: "message_end", message: { role: "assistant", model: "qwen4-35b-a3b" } }]);
  start("grok-member", "r4");
  await emit("grok-cli", "grok-member", "r4", [{ type: "system", subtype: "init", model: "grok-4.7" }]);
  start("dsh-member", "r5");
  await emit("dsh-cli", "dsh-member", "r5", [{ type: "status", phase: "step_end", model: "deepseek-v4.1-flash" }]);
  board.appendEvent("pi-member", "run.output", { runId: "r1", streamKind: "experiment.model", model: "wrong-owner" });
  assert.equal(downstream, 5);
  assert.deepEqual(events[1].payload, { runId: "r1", streamKind: "experiment.model", model: "claude-opus-5-5" });
  assert.equal(events.filter(({ kind, actor }) => kind === "run.output" && actor === "claude-member").length, 2);
  const rows = modelRows(["claude-member", "agy-member", secretaryId, "grok-member", "dsh-member", "pi-member",
    "codex-member"], {
    "claude-member": { model: "configured-only", source: "CLI 参数" },
    "codex-member": { model: codexExperimentModel, source: "CLI 参数" },
  }, events);
  assert.deepEqual(rows.map(({ actual, mismatch }) => [actual, mismatch]), [
    [["claude-opus-5-5", "claude-sonnet-5"], true], [["gemini-4-neon"], false], [["qwen4-35b-a3b"], false],
    [["grok-4.7"], false], [["deepseek-v4.1-flash"], false], [[], false], [["gpt-6.1-sol"], false],
  ]);
  assert.equal(actualModelLabel(rows[5]), "未核实");
  assert.equal(actualModelLabel(rows[6]), "gpt-6.1-sol（CLI 参数）");
  assert.match(modelWarning(rows), /模型警告.*claude-sonnet-5/);
  assert.equal(modelWarning(rows.slice(1)), null);
});
