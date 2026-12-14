import type { AgentDescriptor, RunEffort } from "@keel/shared";

type AdapterKind = AgentDescriptor["adapter"];

interface EffortFlag {
  /** Command-line arguments for the requested depth. */
  args(effort: RunEffort): string[];
  /** True when an argument (and possibly the next one) already sets the depth. */
  owns(arg: string, next: string | undefined): 0 | 1 | 2;
}

/** A plain `--flag value` / `--flag=value` option; returns how many arguments it spans. */
function plainFlag(names: string[]): EffortFlag["owns"] {
  return (arg) => {
    if (names.includes(arg)) return 2;
    return names.some((name) => arg.startsWith(`${name}=`)) ? 1 : 0;
  };
}

const CODEX_KEY = "model_reasoning_effort";

const FLAGS: Partial<Record<AdapterKind, EffortFlag>> = {
  "claude-cli": { args: (effort) => ["--effort", effort], owns: plainFlag(["--effort"]) },
  "codex-cli": {
    args: (effort) => ["-c", `${CODEX_KEY}="${effort === "max" ? "xhigh" : "high"}"`],
    owns: (arg, next) => {
      if ((arg === "-c" || arg === "--config") && next?.trim().startsWith(CODEX_KEY)) return 2;
      return /^(?:-c|--config)=/.test(arg) && arg.split("=").slice(1).join("=").trim().startsWith(CODEX_KEY) ? 1 : 0;
    },
  },
  "agy-cli": { args: (effort) => ["--effort", effort], owns: plainFlag(["--effort"]) },
  // Grok documents low..xhigh as the levels every reasoning model accepts; `max` depends on the model.
  "grok-cli": {
    args: (effort) => ["--reasoning-effort", effort === "max" ? "xhigh" : "high"],
    owns: plainFlag(["--reasoning-effort", "--effort"]),
  },
  "pi-cli": { args: (effort) => ["--thinking", effort], owns: plainFlag(["--thinking"]) },
};

export function supportsEffort(kind: AdapterKind): boolean {
  return FLAGS[kind] !== undefined;
}

/** The member's own arguments with the requested depth applied; a depth already set there is replaced. */
export function argsWithEffort(kind: AdapterKind, extraArgs: string[] | undefined, effort: RunEffort | undefined): string[] {
  const own = extraArgs ?? [];
  const flag = FLAGS[kind];
  if (!effort || !flag) return [...own];
  const kept: string[] = [];
  for (let index = 0; index < own.length; index += 1) {
    const span = flag.owns(own[index]!, own[index + 1]);
    if (span === 0) kept.push(own[index]!);
    else index += span - 1;
  }
  return [...kept, ...flag.args(effort)];
}
