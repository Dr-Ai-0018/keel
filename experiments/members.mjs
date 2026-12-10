import path from "node:path";
import { writeFile } from "node:fs/promises";
import { readJson, repoDir } from "./common.mjs";

export const memberModels = Object.freeze({
  "codex-member": "GPT 6.1-sol",
  "claude-member": "Opus 5.5",
  "agy-member": "neno",
  "grok-member": "Grok 4.7",
  "dsh-member": "DeepSeek v4.1 flash",
  "pi-member": "本地 Qwen4",
});
export const defaultMembers = Object.keys(memberModels);
export const secretaryId = "pi-secretary";

export function warnMissingClaudeConfig(agentIds) {
  if (agentIds.includes("claude-member") && !process.env.CLAUDE_CONFIG_DIR?.trim()) {
    console.warn("警告：当前 shell 未设置 CLAUDE_CONFIG_DIR，Claude 成员可能无法读取预期配置。");
  }
}

export async function prepareAgents(configPath, { dryRun, agentIds, secretary }) {
  const root = dryRun ? null : await readJson(path.join(repoDir, "keel.agents.json"));
  function descriptor(sourceId, id = sourceId, role = "member") {
    if (dryRun) return { id, name: id, role, adapter: "mock", capabilities: [] };
    const source = root.agents.find((entry) => entry.id === sourceId);
    if (!source) throw new Error(`项目配置缺少成员 ${sourceId}`);
    const { cwd: _cwd, model: _model, ...agent } = source;
    return { ...agent, id, name: id === sourceId ? agent.name : id, role };
  }
  const agents = agentIds.map((id) => descriptor(id));
  if (secretary) {
    const sourceId = root?.agents.some(({ id, adapter }) => id === secretaryId && adapter === "pi-cli")
      ? secretaryId : "pi-member";
    agents.push(descriptor(sourceId, secretaryId, "secretary"));
  }
  await writeFile(configPath, JSON.stringify({ agents }, null, 2) + "\n", { mode: 0o600 });
}
