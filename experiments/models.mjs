import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { codexExperimentModel, memberModels, secretaryId } from "./members.mjs";

const modelIds = {
  "codex-member": codexExperimentModel,
  "claude-member": "claude-opus-5-5",
  "agy-member": "gemini-4-neon",
  "grok-member": "grok-4.7",
  "dsh-member": "deepseek-v4.1-flash",
  "pi-member": "qwen4-35b-a3b",
};
const modelMember = (id) => id === secretaryId ? "pi-member" : id;
const tierSuffix = /(?: \([a-z][a-z -]*\)|-(?:none|low|medium|high|xhigh|max))$/i;
const compare = (model, member) => {
  const name = member === "dsh-member" ? model.replace(/^workbuddy\//i, "") : model;
  return name.replace(tierSuffix, "").toLowerCase().replace(/[\s._-]+/g, "");
};
const streamKind = "experiment.model";
const agyTranscript = "agy 会话日志";
const agyLog = "agy 运行日志";
const recentAgyLog = `${agyLog}（最近一次）`;
const localAdapters = { "agy-member": "agy-cli", "dsh-member": "dsh-cli" };
const safeSessionId = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function modelName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length <= 100 && /^[a-z0-9][-a-z0-9._/]*(?: [a-z0-9][-a-z0-9._/]*)*$/i.test(name.replace(tierSuffix, ""))
    && !/^(?:sk[-_]|gh[pousr]_|xai-|eyJ)/.test(name) ? name : null;
}

function argModel(args = []) {
  for (let index = args.length - 1; index >= 0; index--) {
    if (args[index] === "--") return null;
    if (args[index] === "-m" || args[index] === "--model") return modelName(args[index + 1]);
    const match = /^(?:--model|-m)=(.+)$/.exec(args[index]);
    if (match) return modelName(match[1]);
  }
  return null;
}

function agyTranscriptPath(home, sessionId) {
  if (typeof sessionId !== "string" || !safeSessionId.test(sessionId)) return null;
  return path.join(home, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

function agyTranscriptModels(text) {
  const models = [];
  const seen = new Set();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const model = modelName(entry?.model);
    if (model && !seen.has(model)) {
      seen.add(model);
      models.push(model);
    }
  }
  return models;
}

async function readAgyTranscriptModels(sessionIds, { home = homedir(), read = readFile } = {}) {
  const models = [];
  const seen = new Set();
  for (const sessionId of sessionIds) {
    const file = agyTranscriptPath(home, sessionId);
    if (!file) continue;
    let text;
    try {
      text = await read(file, "utf8");
    } catch {
      continue;
    }
    for (const model of agyTranscriptModels(text)) {
      if (!seen.has(model)) {
        seen.add(model);
        models.push(model);
      }
    }
  }
  return models;
}

function collectAgentSessionIds(agentId, { sessionIds, runs, events } = {}) {
  const ids = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value === "string" && safeSessionId.test(value) && !seen.has(value)) {
      seen.add(value);
      ids.push(value);
    }
  };
  if (Array.isArray(sessionIds)) {
    for (const sid of sessionIds) add(sid);
  } else if (sessionIds && typeof sessionIds === "object" && Array.isArray(sessionIds[agentId])) {
    for (const sid of sessionIds[agentId]) add(sid);
  }
  if (Array.isArray(runs)) {
    for (const run of runs) {
      if (run?.agentId === agentId) add(run.sessionId);
    }
  }
  if (Array.isArray(events)) {
    for (const event of events) {
      if (event?.actor !== agentId) continue;
      add(event.payload?.sessionId);
      add(event.payload?.resumeSessionId);
    }
  }
  return ids;
}

function agyLogInWindow(line, start, end) {
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\b/.exec(line);
  if (iso) {
    const time = Date.parse(iso[0]);
    return time >= start && time <= end;
  }
  // Go log timestamps are local time and omit the year.
  const local = /^[IWEF](\d\d)(\d\d) +(\d\d:\d\d:\d\d)(?:\.(\d+))? /.exec(line);
  if (!local) return false;
  const [, month, day, clock, fraction = ""] = local;
  const years = new Set([new Date(start).getFullYear(), new Date(end).getFullYear()]);
  return [...years].some((year) => {
    const time = Date.parse(`${year}-${month}-${day}T${clock}.${fraction.padEnd(3, "0").slice(0, 3)}`);
    return time >= start && time <= end;
  });
}

function agyLogModel(text, window) {
  const start = Date.parse(window?.startedAt);
  const end = Date.parse(window?.finishedAt);
  let recent = null;
  let inWindow = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /\bmodel_config_manager\.go:\d+\b[^\r\n]*?Propagating selected model override to backend: label="([^"\\]+)"/.exec(line);
    const model = modelName(match?.[1]);
    if (!model) continue;
    recent = model;
    if (start <= end && agyLogInWindow(line, start, end)) inWindow = model;
  }
  if (inWindow) return { model: inWindow, source: agyLog };
  return recent ? { model: recent, source: recentAgyLog } : null;
}

function dshConfigModel(text) {
  const lines = text.split(/\r?\n/);
  const item = lines.findIndex((line) => /^ *- +id: *(?:agent-default-model|"agent-default-model"|'agent-default-model') *(?:#.*)?$/.test(line));
  if (item < 0) return null;
  const indent = lines[item].match(/^ */)[0].length;
  for (const line of lines.slice(item + 1)) {
    if (/^ *(?:#.*)?$/.test(line)) continue;
    if (line.match(/^ */)[0].length <= indent) break;
    const match = /^ +model: *(?:"([^"]+)"|'([^']+)'|([^#]+?)) *(?:#.*)?$/.exec(line);
    if (match) return modelName(match[1] ?? match[2] ?? match[3]);
  }
  return null;
}

async function configModel(agent, { home, env, read, window, sessionIds, runs, events }) {
  const flags = ["codex-cli", "claude-cli", "grok-cli", "pi-cli"];
  const flag = flags.includes(agent.adapter) ? argModel(agent.extraArgs) : null;
  if (flag) return { model: flag, source: "CLI 参数" };
  const setting = (key) => agent.env?.[key] ?? env[key];
  try {
    if (agent.adapter === "agy-cli") {
      const sids = collectAgentSessionIds(agent.id, { sessionIds, runs, events });
      if (sids.length > 0) {
        const models = await readAgyTranscriptModels(sids, { home, read });
        if (models.length > 0) {
          return { model: models[0], models, source: agyTranscript };
        }
      }
      return agyLogModel(await read(path.join(home, ".gemini", "antigravity-cli", "cli.log"), "utf8"), window);
    }
    if (agent.adapter === "dsh-cli") {
      const model = dshConfigModel(await read(path.join(home, ".dsh", "cordis.patch.yml"), "utf8"));
      if (model) return { model, source: "dsh 全局配置" };
    }
    if (agent.adapter === "claude-cli") {
      const override = modelName(setting("ANTHROPIC_MODEL"));
      if (override) return { model: override, source: "ANTHROPIC_MODEL" };
      if (agent.extraArgs?.some((arg) => /^--settings(?:=|$)/.test(arg))) return null;
      const file = path.join(setting("CLAUDE_CONFIG_DIR") || path.join(home, ".claude"), "settings.json");
      const settings = JSON.parse(await read(file, "utf8"));
      const model = modelName(settings.model ?? settings.env?.ANTHROPIC_MODEL);
      if (model) return { model, source: "Claude settings.json" };
    }
    if (agent.adapter === "pi-cli") {
      const file = path.join(setting("PI_CODING_AGENT_DIR") || path.join(home, ".pi", "agent"), "settings.json");
      const model = modelName(JSON.parse(await read(file, "utf8")).defaultModel);
      if (model) return { model, source: "Pi settings.json" };
    }
    if (agent.adapter === "grok-cli") {
      const text = await read(path.join(home, ".grok", "config.toml"), "utf8");
      const section = /^\s*\[models\]\s*(?:#.*)?$/m.exec(text);
      const body = section && text.slice(section.index + section[0].length).split(/^\s*\[/m, 1)[0];
      const match = body && /^\s*default\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/m.exec(body);
      const model = modelName(match?.[1]);
      if (model) return { model, source: "Grok config.toml" };
    }
  } catch {
    // A missing or unreadable settings file supplies no model evidence.
  }
  return null;
}

export async function readModelConfigs(
  agents,
  { home = homedir(), env = process.env, read = readFile, window, sessionIds, runs, events } = {},
) {
  return Object.fromEntries(await Promise.all(agents.map(async (agent) =>
    [agent.id, await configModel(agent, { home, env, read, window, sessionIds, runs, events })])));
}

export async function readRunModelEvidence(metadata, options) {
  if (metadata.dryRun) return {};
  if (metadata.runModelEvidence) return metadata.runModelEvidence;
  const agents = Object.entries(localAdapters)
    .filter(([id, adapter]) => metadata.agentIds.includes(id)
      && (adapter === "agy-cli" || !metadata.modelConfigs?.[id]?.model))
    .map(([id, adapter]) => ({ id, adapter }));
  const evidence = await readModelConfigs(agents, { ...options, window: metadata });
  return Object.fromEntries(Object.entries(evidence).filter(([, entry]) => entry !== null));
}

function streamModel(kind, raw) {
  if (!raw || typeof raw !== "object") return null;
  if (kind === "claude-cli" || kind === "grok-cli") {
    if (raw.type === "system" && raw.subtype === "init") return modelName(raw.model);
    if (raw.type === "assistant") return modelName(raw.message?.model);
  }
  if (kind === "agy-cli") {
    if (raw.init || (raw.event ?? raw.type) === "init") {
      return modelName(raw.init?.model ?? raw.model);
    }
  }
  if (kind === "pi-cli" && raw.type === "message_end" && raw.message?.role === "assistant") {
    return modelName(raw.message.model);
  }
  if (kind === "dsh-cli" && raw.type === "status" && ["step_start", "step_end"].includes(raw.phase)) {
    return modelName(raw.model);
  }
  return null;
}

function agyRawSessionId(raw) {
  if (!raw || typeof raw !== "object") return null;
  const candidate =
    raw.conversation_id ??
    raw.session_id ??
    raw.init?.conversation_id ??
    raw.init?.session_id ??
    raw.step_update?.conversation_id ??
    raw.result?.conversation_id;
  return typeof candidate === "string" && safeSessionId.test(candidate) ? candidate : null;
}

export function observeAdapterModels(adapter, board, { home = homedir(), read = readFile } = {}) {
  return {
    kind: adapter.kind,
    async invoke(agent, packet, options = {}) {
      const seen = new Set();
      let observedSessionId = typeof options.resumeSessionId === "string" ? options.resumeSessionId : null;
      const recordModel = (model) => {
        if (packet.runId && model && !seen.has(model)) {
          seen.add(model);
          board.appendEvent(agent.id, "run.output", { runId: packet.runId, streamKind, model },
            packet.slice?.id ?? null);
        }
      };
      let result;
      try {
        result = await adapter.invoke(agent, packet, {
          ...options,
          onSessionId(sid) {
            if (typeof sid === "string" && sid.length > 0) observedSessionId = sid;
            options.onSessionId?.(sid);
          },
          onStreamEvent(event) {
            if (adapter.kind === "agy-cli") {
              const sid = agyRawSessionId(event?.raw);
              if (sid) observedSessionId = sid;
            }
            recordModel(streamModel(adapter.kind, event?.raw));
            options.onStreamEvent?.(event);
          },
        });
        if (typeof result?.sessionId === "string" && result.sessionId.length > 0) {
          observedSessionId = result.sessionId;
        }
        return result;
      } finally {
        if (adapter.kind === "agy-cli" && packet.runId && seen.size === 0 && observedSessionId) {
          const models = await readAgyTranscriptModels([observedSessionId], { home, read });
          for (const model of models) recordModel(model);
        }
      }
    },
  };
}

export function modelRows(ids, configs = {}, events = [], expectedModels = {}) {
  const owners = new Map();
  const observed = new Map(ids.map((id) => [id, new Set()]));
  for (const { kind, actor, payload } of events) {
    if (kind === "run.started") owners.set(payload.runId, actor);
    if (kind !== "run.output" || payload.streamKind !== streamKind || owners.get(payload.runId) !== actor) continue;
    const model = modelName(payload.model);
    if (model) observed.get(actor)?.add(model);
  }
  return ids.map((id) => {
    const member = modelMember(id);
    const expected = expectedModels[member] ?? memberModels[member];
    const configuredList = Array.isArray(configs[id]?.models)
      ? [...new Set(configs[id].models.map(modelName).filter(Boolean))]
      : [];
    const configuredSingle = modelName(configs[id]?.model);
    const configured = configuredList.length ? configuredList : configuredSingle ? [configuredSingle] : [];
    const models = [...observed.get(id)];
    const actual = models.length ? models : configured;
    const accepted = [expected, expectedModels[member] ?? modelIds[member]].filter(Boolean).map((model) => compare(model, member));
    const mismatch = actual.some((model) => !accepted.includes(compare(model, member)));
    return { id, expected, actual, source: models.length ? "运行事件" : configured.length ? configs[id].source : null, mismatch };
  });
}

export function actualModelLabel(row) {
  return row.actual.length ? `${row.actual.join("、")}（${row.source}）` : "未核实";
}

export function modelWarning(rows, prefix = "") {
  const mismatches = rows.filter(({ mismatch }) => mismatch);
  return mismatches.length ? `**模型警告** ${prefix}${mismatches.map((row) =>
    `${row.id} 预期 ${row.expected}，实际 ${actualModelLabel(row)}`).join("；")}` : null;
}

export function printModelConfigs(ids, configs, dryRun, expectedModels) {
  console.log(`开跑前模型清单（成员 → 预期模型 / 配置模型${dryRun ? "，mock 不调用模型" : ""}）`);
  const rows = modelRows(ids, configs, [], expectedModels);
  for (const row of rows) console.log(`  ${row.id} → ${row.expected} / ${actualModelLabel(row)}`);
  const warning = modelWarning(rows);
  if (warning) console.warn(warning.replace(/\*\*/g, ""));
}
