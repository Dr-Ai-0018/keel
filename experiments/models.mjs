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
const compare = (model) => model.toLowerCase().replace(/[\s._-]+/g, "");
const streamKind = "experiment.model";

function modelName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length <= 100 && /^[a-z0-9][-a-z0-9._/]*(?: [a-z0-9][-a-z0-9._/]*)*$/i.test(name)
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

async function configModel(agent, { home, env, read }) {
  const flags = ["codex-cli", "claude-cli", "grok-cli", "pi-cli"];
  const flag = flags.includes(agent.adapter) ? argModel(agent.extraArgs) : null;
  if (flag) return { model: flag, source: "CLI 参数" };
  const setting = (key) => agent.env?.[key] ?? env[key];
  try {
    if (agent.adapter === "claude-cli") {
      const override = modelName(setting("ANTHROPIC_MODEL"));
      if (override) return { model: override, source: "ANTHROPIC_MODEL" };
      if (agent.extraArgs?.some((arg) => /^--settings(?:=|$)/.test(arg))) return null;
      const file = path.join(setting("CLAUDE_CONFIG_DIR") || path.join(home, ".claude"), "settings.json");
      const model = modelName(JSON.parse(await read(file, "utf8")).model);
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

export async function readModelConfigs(agents, { home = homedir(), env = process.env, read = readFile } = {}) {
  return Object.fromEntries(await Promise.all(agents.map(async (agent) =>
    [agent.id, await configModel(agent, { home, env, read })])));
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

export function observeAdapterModels(adapter, board) {
  return {
    kind: adapter.kind,
    invoke(agent, packet, options) {
      const seen = new Set();
      return adapter.invoke(agent, packet, {
        ...options,
        onStreamEvent(event) {
          const model = streamModel(adapter.kind, event.raw);
          if (packet.runId && model && !seen.has(model)) {
            seen.add(model);
            board.appendEvent(agent.id, "run.output", { runId: packet.runId, streamKind, model },
              packet.slice?.id ?? null);
          }
          options.onStreamEvent?.(event);
        },
      });
    },
  };
}

export function modelRows(ids, configs = {}, events = []) {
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
    const expected = memberModels[member];
    const configured = modelName(configs[id]?.model);
    const models = [...observed.get(id)];
    const actual = models.length ? models : configured ? [configured] : [];
    const accepted = [expected, modelIds[member]].filter(Boolean).map(compare);
    const mismatch = actual.some((model) => !accepted.includes(compare(model)));
    return { id, expected, actual, source: models.length ? "运行事件" : configured ? configs[id].source : null, mismatch };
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

export function printModelConfigs(ids, configs, dryRun) {
  console.log(`开跑前模型清单（成员 → 预期模型 / 配置模型${dryRun ? "，mock 不调用模型" : ""}）`);
  const rows = modelRows(ids, configs);
  for (const row of rows) console.log(`  ${row.id} → ${row.expected} / ${actualModelLabel(row)}`);
  const warning = modelWarning(rows);
  if (warning) console.warn(warning.replace(/\*\*/g, ""));
}
