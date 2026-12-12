import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { codexExperimentModel, experimentAgents, secretaryId } from "../members.mjs";
import { actualModelLabel, modelRows, modelWarning, observeAdapterModels, readModelConfigs, readRunModelEvidence } from "../models.mjs";
import { takeTrialEnv } from "../members.mjs";

test("试用变量按成员分开，不留在公共环境里", async () => {
  const shared = { KEEL_TRIAL_ENV_PI__EXAMPLE_KEY: "one", KEEL_TRIAL_ENV_DSH__EXAMPLE_KEY: "two", LANG: "zh" };
  const scoped = takeTrialEnv(shared);
  assert.deepEqual(shared, { LANG: "zh" });
  assert.deepEqual(scoped.get("pi-member"), { EXAMPLE_KEY: "one" });
  assert.deepEqual(scoped.get("dsh-member"), { EXAMPLE_KEY: "two" });
  const configs = await readModelConfigs([{ id: "claude-member", adapter: "claude-cli" }], {
    env: {}, read: async () => JSON.stringify({ env: { ANTHROPIC_MODEL: "claude-opus-5-5" } }),
  });
  assert.equal(configs["claude-member"].model, "claude-opus-5-5");
});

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
    [path.join(home, ".gemini", "antigravity-cli", "cli.log"),
      'I1210 10:00:00.123456 42 model_config_manager.go:1] Propagating selected model override to backend: label="Gemini 4 Neon (High)"'],
    [path.join(home, ".dsh", "cordis.patch.yml"),
      '- id: different-agent\n  config:\n    model: other\n- id: agent-default-model\n  config:\n    other: fixture\n    model: "workbuddy/deepseek-v4.1-flash" # comment\n- id: another-agent\n  model: other'],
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
    ["gpt-6.1-sol", "claude-opus-5-5", "grok-4.7", "alternate", "qwen4-35b-a3b", "Gemini 4 Neon (High)",
      "workbuddy/deepseek-v4.1-flash", null]);
  const rows = modelRows(["agy-member", "dsh-member"], configs);
  assert.deepEqual(rows.map(actualModelLabel), [
    "Gemini 4 Neon (High)（agy 运行日志（最近一次））", "workbuddy/deepseek-v4.1-flash（dsh 全局配置）",
  ]);
  assert.equal(modelWarning(rows), null);
});

test("legacy agy evidence picks the last model inside the run and labels a recent fallback", async () => {
  const line = (time, model) => `${time} 42 model_config_manager.go:1] Propagating selected model override to backend: label="${model}"`;
  const log = [
    line("I1210 10:00:01.123456", "Gemini 4 Neon (Low)"),
    line("I1210 10:00:02.123456", "GEMINI 4 NEON (High)"),
    line("I1210 10:00:03.123456", "https://example.invalid/model"),
    line("I1210 10:00:04.123456", "Another Model"),
  ].join("\r\n");
  const options = { read: async () => log };
  const metadata = { agentIds: ["agy-member"], modelConfigs: { "agy-member": null },
    startedAt: new Date(2026, 11, 10, 10, 0, 1).toISOString(),
    finishedAt: new Date(2026, 11, 10, 10, 0, 4).toISOString() };
  const evidence = await readRunModelEvidence(metadata, options);
  assert.deepEqual(evidence, { "agy-member": { model: "GEMINI 4 NEON (High)", source: "agy 运行日志" } });
  assert.equal(modelWarning(modelRows(metadata.agentIds, evidence)), null);
  const later = { ...metadata, startedAt: new Date(2026, 11, 11, 10).toISOString(),
    finishedAt: new Date(2026, 11, 11, 11).toISOString() };
  assert.deepEqual(await readRunModelEvidence(later, options),
    { "agy-member": { model: "Another Model", source: "agy 运行日志（最近一次）" } });
  const noReads = { read: async () => assert.fail("saved evidence and mock must skip local reads") };
  assert.deepEqual(await readRunModelEvidence({ ...later, runModelEvidence: evidence }, noReads), evidence);
  assert.deepEqual(await readRunModelEvidence({ ...later, dryRun: true }, noReads), {});
});

test("dsh ignores models outside the selected patch item and unreadable configuration", async () => {
  const agents = [{ id: "dsh-member", adapter: "dsh-cli" }];
  const text = '- id: agent-default-model\n  config:\n    other: fixture\n- id: other\n  model: should-not-match';
  for (const read of [async () => text, async () => { throw new Error("unreadable"); }]) {
    const configs = await readModelConfigs(agents, { read });
    assert.equal(actualModelLabel(modelRows(["dsh-member"], configs)[0]), "未核实");
  }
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

test("agy prefers per-session transcript.jsonl, lists multiple models, preserves tier text, and falls back to cli.log", async () => {
  const home = "home";
  const sid1 = "3de23675-018b-44ad-b8f7-cf81a31373c8";
  const sid2 = "4ef34786-129c-55be-c908-d092b42484d9";
  const transcriptPath = (sid) =>
    path.join(home, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", "transcript.jsonl");
  const cliLogPath = path.join(home, ".gemini", "antigravity-cli", "cli.log");

  const files = new Map([
    [transcriptPath(sid1), [
      '{"step_index":0,"type":"USER_INPUT","content":"secret prompt should be ignored"}',
      '{"step_index":1,"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":100}',
      "not-valid-json",
      '{"step_index":2,"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high"}',
      '{"step_index":3,"type":"PLANNER_RESPONSE","model":"gemini-4-neon-low"}',
      '{"step_index":4,"type":"PLANNER_RESPONSE","model":"https://example.invalid/bad"}',
    ].join("\n")],
    [transcriptPath(sid2), '{"step_index":1,"type":"PLANNER_RESPONSE","model":"gemini-4-neon-medium"}\n'],
    [cliLogPath, 'I1210 10:00:00.000000 1 model_config_manager.go:1] Propagating selected model override to backend: label="Fallback Model (High)"'],
  ]);
  const read = async (file) => {
    if (!files.has(file)) throw new Error(`ENOENT: ${file}`);
    return files.get(file);
  };

  // 1. readRunModelEvidence reads transcripts by sessionId from runs/events and skips cli.log
  const metadata = {
    agentIds: ["agy-member"],
    modelConfigs: { "agy-member": null },
    startedAt: "2026-12-10T12:00:00Z",
    finishedAt: "2026-12-10T13:00:00Z",
  };
  const evidence = await readRunModelEvidence(metadata, {
    home,
    read,
    runs: [{ agentId: "agy-member", sessionId: sid1 }, { agentId: "agy-member", sessionId: "../escape" }],
    events: [{ actor: "agy-member", kind: "run.finished", payload: { sessionId: sid2 } }],
  });
  assert.deepEqual(evidence, {
    "agy-member": {
      model: "gemini-4-neon-high",
      models: ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-neon-medium"],
      source: "agy 会话日志",
    },
  });
  const rows = modelRows(["agy-member"], evidence);
  assert.equal(rows[0].mismatch, false);
  assert.equal(actualModelLabel(rows[0]), "gemini-4-neon-high、gemini-4-neon-low、gemini-4-neon-medium（agy 会话日志）");
  assert.equal(modelWarning(rows), null);

  // 2. Falls back to cli.log when transcript is missing for the session
  const fallbackEvidence = await readRunModelEvidence(metadata, {
    home,
    read,
    runs: [{ agentId: "agy-member", sessionId: "00000000-0000-0000-0000-000000000000" }],
  });
  assert.deepEqual(fallbackEvidence, {
    "agy-member": { model: "Fallback Model (High)", source: "agy 运行日志（最近一次）" },
  });
  assert.equal(modelRows(["agy-member"], fallbackEvidence)[0].mismatch, true);

  // 3. observeAdapterModels reads transcript.jsonl using sessionId on invoke completion
  const liveEvents = [];
  const board = { appendEvent: (actor, kind, payload, refId) => liveEvents.push({ actor, kind, payload, refId }) };
  board.appendEvent("agy-member", "run.started", { runId: "r-agy" });
  const wrapped = observeAdapterModels({
    kind: "agy-cli",
    invoke: async (_agent, _packet, opts) => {
      opts.onSessionId?.(sid1);
      opts.onStreamEvent?.({ raw: { event: "init", conversation_id: sid1, init: { cwd: "." } } });
      return { output: "ok", sessionId: sid1 };
    },
  }, board, { home, read });
  await wrapped.invoke({ id: "agy-member" }, { runId: "r-agy" }, {});
  const liveRows = modelRows(["agy-member"], {}, liveEvents);
  assert.deepEqual(liveRows[0].actual, ["gemini-4-neon-high", "gemini-4-neon-low"]);
  assert.equal(liveRows[0].source, "运行事件");
  assert.equal(liveRows[0].mismatch, false);
  assert.equal(actualModelLabel(liveRows[0]), "gemini-4-neon-high、gemini-4-neon-low（运行事件）");
});
