import path from "node:path";
import { writeFile } from "node:fs/promises";
import { readJson, repoDir } from "./common.mjs";

export const codexExperimentModel = "gpt-6.1-sol";
export const memberModels = Object.freeze({
  "codex-member": "GPT 6.1-sol",
  "claude-member": "Opus 5.5",
  "agy-member": "Gemini 4 Neon",
  "grok-member": "Grok 4.7",
  "dsh-member": "DeepSeek v4.1 flash",
  "pi-member": "Qwen4（qwen4-35b-a3b）",
});
export const defaultMembers = Object.keys(memberModels);
export const secretaryId = "pi-secretary";

export function takeTrialEnv(env) {
  const scoped = new Map();
  for (const key of Object.keys(env)) {
    const match = /^KEEL_TRIAL_ENV_([A-Z]+)__([A-Z][A-Z0-9_]*)$/.exec(key);
    if (!match) continue;
    const id = `${match[1].toLowerCase()}-member`;
    if (!defaultMembers.includes(id)) throw new Error("请检查试用环境变量中的成员名");
    scoped.set(id, { ...scoped.get(id), [match[2]]: env[key] });
    delete env[key];
  }
  return scoped;
}

export function warnMissingClaudeConfig(agentIds) {
  if (agentIds.includes("claude-member") && !process.env.CLAUDE_CONFIG_DIR?.trim()) {
    console.warn("警告：当前 shell 未设置 CLAUDE_CONFIG_DIR，Claude 成员可能无法读取预期配置。");
  }
}

export function experimentAgents(root, { dryRun, agentIds, secretary, codexModel = codexExperimentModel, codexProfile }) {
  function descriptor(sourceId, id = sourceId, role = "member") {
    if (dryRun) return { id, name: id, role, adapter: "mock", capabilities: [] };
    const source = root.agents.find((entry) => entry.id === sourceId);
    if (!source) throw new Error(`项目配置缺少成员 ${sourceId}`);
    const { cwd: _cwd, model: _model, ...agent } = source;
    if (sourceId === "codex-member") {
      agent.extraArgs = [...(agent.extraArgs ?? []), ...(codexProfile ? ["-p", codexProfile] : []), "-m", codexModel];
    }
    return { ...agent, id, name: id === sourceId ? agent.name : id, role };
  }
  const agents = agentIds.map((id) => descriptor(id));
  if (secretary) {
    const sourceId = root?.agents.some(({ id, adapter }) => id === secretaryId && adapter === "pi-cli")
      ? secretaryId : "pi-member";
    agents.push(descriptor(sourceId, secretaryId, "secretary"));
  }
  return agents;
}

export async function loadExperimentAgents(options) {
  const root = options.dryRun ? null : await readJson(path.join(repoDir, "keel.agents.json"));
  return experimentAgents(root, options);
}

export async function writeAgents(configPath, agents) {
  await writeFile(configPath, JSON.stringify({ agents }, null, 2) + "\n", { mode: 0o600 });
}
