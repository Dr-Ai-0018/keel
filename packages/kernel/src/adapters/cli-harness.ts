import type { AgentDescriptor, ContextPacket, RunUsage, TaskHistoryEntry } from "@keel/shared";
import type { AdapterInvokeOptions, AdapterInvokeResult, AgentAdapter } from "../services/runtime.ts";
import { discoverCodexLauncher, discoverNativeExecutable } from "../infrastructure/executable-discovery.ts";
import { runManagedJsonlProcess, type ManagedRunResult } from "../infrastructure/process-runner.ts";
import type { JsonlLineEvent } from "../infrastructure/jsonl-stream.ts";
import { argsWithEffort } from "./effort.ts";

const HISTORY_LINE_CHARS = 240;

function describeHistoryEntry(entry: TaskHistoryEntry): string {
  const flat = entry.text.replace(/\s+/g, " ").trim();
  const text = flat.length > HISTORY_LINE_CHARS ? `${flat.slice(0, HISTORY_LINE_CHARS - 1)}…` : flat;
  if (entry.kind === "submitted") return `${entry.by} submitted: ${text}`;
  if (entry.kind === "changes") return `${entry.by} requested changes: ${text}`;
  return `Acceptance check failed: ${text}`;
}

export function formatContextPrompt(packet: ContextPacket): string {
  const parts: string[] = [];
  if (packet.agentId || packet.runId) {
    parts.push(
      `# Identity\nAgent: ${packet.agentId ?? "member"}\nRun: ${packet.runId ?? "adhoc"}${packet.slice ? `\nAssigned Slice: ${packet.slice.id}` : ""}`,
    );
  }
  if (packet.intent) {
    parts.push(`# Project Intent\n${packet.intent.title}\n${packet.intent.summary}`);
  }
  if (packet.slice) {
    const sliceLines = [
      `# Assigned Slice (${packet.slice.id})`,
      `Title: ${packet.slice.title}`,
      `Summary: ${packet.slice.summary}`,
    ];
    if (packet.keelContext?.parentTitle) {
      sliceLines.push(`Parent Milestone/Task: ${packet.keelContext.parentTitle}`);
    }
    if (packet.keelContext?.siblingTitles && packet.keelContext.siblingTitles.length > 0) {
      sliceLines.push(`Sibling Tasks: ${packet.keelContext.siblingTitles.join(", ")}`);
    }
    sliceLines.push(...(packet.taskFacts ?? []));
    parts.push(sliceLines.join("\n"));
  }
  if (packet.history && packet.history.length > 0) {
    const lines = packet.history.map((entry) => `- ${entry.at.slice(0, 16).replace("T", " ")} ${describeHistoryEntry(entry)}`);
    if (packet.earlierHistoryCount) {
      const count = packet.earlierHistoryCount;
      lines.unshift(`(${count} earlier ${count === 1 ? "entry" : "entries"} not shown; run \`keel runs\` to look them up.)`);
    }
    parts.push(`# What Happened Before on This Task (oldest first)\n${lines.join("\n")}`);
  }
  if (packet.lastReviewComment) {
    parts.push(`# Previous Review Feedback (Changes Requested)\n${packet.lastReviewComment}`);
  }
  if (packet.reviewDiff) {
    parts.push(`# Git Diff / Workspace Changes to Review\n${packet.reviewDiff}`);
  }
  if (packet.sliceArtifacts && packet.sliceArtifacts.length > 0) {
    const lines = packet.sliceArtifacts.map(
      (a) => `- [${a.id}] (${a.kind}) ${a.title}: ${a.summary}${a.filePath ? ` (${a.filePath})` : ""}`,
    );
    parts.push(`# Existing Artifacts on This Slice\n${lines.join("\n")}`);
  }
  if (packet.relatedDivergences.length > 0) {
    const lines = packet.relatedDivergences.map((d) => `- [${d.id}] ${d.title}: ${d.summary}`);
    parts.push(`# Related Active Divergences\n${lines.join("\n")}`);
  }
  if (packet.inbox.length > 0) {
    const lines = packet.inbox.map(
      (m) =>
        `- From ${String(m.payload.from ?? m.actor)}: ${String(m.payload.subject ?? "")} — ${String(m.payload.body ?? "")}`,
    );
    parts.push(`# Direct Mail\n${lines.join("\n")}`);
  }
  if (packet.writebackInstructions) {
    parts.push(`# Write-Back Protocol\n${packet.writebackInstructions}`);
  }
  parts.push(`# Task Prompt\n${packet.prompt}`);
  return parts.join("\n\n");
}

export interface ParsedProtocolOutcome {
  sessionId?: string;
  finalMessage: string | null;
  done: boolean;
  reportedError: string | null;
  usage?: RunUsage;
}

export function cliFailure(tool: string, run: Pick<ManagedRunResult, "exitCode" | "stderr">, reportedError: string | null, missing: string): Error {
  const diagnostic = reportedError ?? (run.exitCode !== 0 && run.stderr || missing);
  return new Error(`${tool} CLI protocol failure (exit=${String(run.exitCode)}): ${diagnostic}`);
}

function toOptionalNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeCodexUsage(u: Record<string, unknown>): RunUsage | undefined {
  const rawInput = toOptionalNum(u.input_tokens);
  const cachedInput = toOptionalNum(u.cached_input_tokens);
  // Codex reports input_tokens inclusive of cached_input_tokens; normalize to non-cached input.
  const inputTokens =
    rawInput !== undefined && cachedInput !== undefined && rawInput >= cachedInput
      ? rawInput - cachedInput
      : rawInput;
  const outputTokens = toOptionalNum(u.output_tokens);
  const parsedUsage: RunUsage = {
    inputTokens,
    outputTokens,
    cachedInputTokens: cachedInput,
    inputTokensIncludesCache: false,
  };
  if (inputTokens !== undefined || outputTokens !== undefined || cachedInput !== undefined) {
    return parsedUsage;
  }
  return undefined;
}

export function extractGenericUsage(
  raw: Record<string, unknown> | null | undefined,
  costOverride?: number,
): RunUsage | undefined {
  if (!raw || typeof raw !== "object") {
    return costOverride !== undefined
      ? { totalCostUsd: costOverride, inputTokensIncludesCache: false }
      : undefined;
  }
  const inputTokens = toOptionalNum(raw.input_tokens ?? raw.inputTokens ?? raw.input);
  const outputTokens = toOptionalNum(raw.output_tokens ?? raw.outputTokens ?? raw.output);
  const cachedInputTokens = toOptionalNum(
    raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cache_read_tokens ?? raw.cacheRead,
  );
  const cacheCreationTokens = toOptionalNum(
    raw.cache_creation_input_tokens ?? raw.cacheWriteTokens ?? raw.cache_creation_tokens ?? raw.cacheWrite,
  );
  let totalCostUsd = costOverride ?? toOptionalNum(raw.total_cost_usd ?? raw.totalCostUsd);
  if (totalCostUsd === undefined && typeof raw.cost === "object" && raw.cost !== null) {
    const costObj = raw.cost as Record<string, unknown>;
    const total = toOptionalNum(costObj.total);
    if (total !== undefined && (costObj.totalFromProvider === true || total > 0)) {
      totalCostUsd = total;
    }
  }
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheCreationTokens === undefined &&
    totalCostUsd === undefined
  ) {
    return undefined;
  }
  const result: RunUsage = {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    inputTokensIncludesCache: false,
  };
  if (totalCostUsd !== undefined) {
    result.totalCostUsd = totalCostUsd;
  }
  return result;
}

function extractClaudeAssistantUsage(msg: Record<string, unknown>): RunUsage | undefined {
  if (typeof msg.usage !== "object" || msg.usage === null) {
    return undefined;
  }
  return extractGenericUsage(msg.usage as Record<string, unknown>);
}

export function accumulateUsage(base: RunUsage | undefined, delta: RunUsage): RunUsage {
  const add = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const out: RunUsage = {
    inputTokens: add(base?.inputTokens, delta.inputTokens),
    outputTokens: add(base?.outputTokens, delta.outputTokens),
    cachedInputTokens: add(base?.cachedInputTokens, delta.cachedInputTokens),
    cacheCreationTokens: add(base?.cacheCreationTokens, delta.cacheCreationTokens),
    inputTokensIncludesCache: false,
  };
  const cost =
    base?.totalCostUsd !== undefined || delta.totalCostUsd !== undefined
      ? Number(((base?.totalCostUsd ?? 0) + (delta.totalCostUsd ?? 0)).toFixed(6))
      : undefined;
  if (cost !== undefined) {
    out.totalCostUsd = cost;
  }
  return out;
}

export function parseCodexEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;
  let usage: RunUsage | undefined;

  for (const { parsed } of events) {
    if (!parsed) {
      continue;
    }
    const type = String(parsed.type ?? "");
    if (type === "thread.started" && typeof parsed.thread_id === "string" && parsed.thread_id.length > 0) {
      sessionId = parsed.thread_id;
    } else if (type === "item.completed" && typeof parsed.item === "object" && parsed.item !== null) {
      const item = parsed.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        finalMessage = item.text;
      }
    } else if (type === "turn.completed") {
      done = true;
      if (typeof parsed.usage === "object" && parsed.usage !== null) {
        const normalized = normalizeCodexUsage(parsed.usage as Record<string, unknown>);
        if (normalized) {
          usage = normalized;
        }
      }
    } else if (type === "turn.failed" || type === "error") {
      const errObj = parsed.error as Record<string, unknown> | string | undefined;
      reportedError =
        typeof errObj === "string"
          ? errObj
          : typeof errObj?.message === "string"
            ? errObj.message
            : typeof parsed.message === "string"
              ? parsed.message
              : `Codex reported ${type}`;
    }
  }

  return { sessionId, finalMessage, done, reportedError, usage };
}

export function parseClaudeEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;
  let streamedUsage: RunUsage | undefined;
  let resultUsage: RunUsage | undefined;

  for (const { parsed } of events) {
    if (!parsed) {
      continue;
    }
    const type = String(parsed.type ?? "");
    // Crucial: only extract session_id from system/init, never from error/throwaway result events.
    if (
      type === "system" &&
      parsed.subtype === "init" &&
      typeof parsed.session_id === "string" &&
      parsed.session_id.length > 0
    ) {
      sessionId = parsed.session_id;
    } else if (type === "error") {
      const error = parsed.error as { message?: string } | string | undefined;
      reportedError = typeof error === "string" ? error : String(error?.message ?? parsed.message ?? "CLI error");
    } else if (type === "assistant" && typeof parsed.message === "object" && parsed.message !== null) {
      const msg = parsed.message as Record<string, unknown>;
      const msgUsage = extractClaudeAssistantUsage(msg);
      if (msgUsage) {
        streamedUsage = accumulateUsage(streamedUsage, msgUsage);
      }
      if (Array.isArray(msg.content)) {
        const texts = msg.content
          .filter(
            (block): block is { type: string; text: string } =>
              typeof block === "object" &&
              block !== null &&
              (block as Record<string, unknown>).type === "text" &&
              typeof (block as Record<string, unknown>).text === "string",
          )
          .map((block) => block.text);
        if (texts.length > 0) {
          finalMessage = texts.join("\n");
        }
      }
    } else if (type === "result") {
      done = true;
      const u = typeof parsed.usage === "object" && parsed.usage !== null
        ? (parsed.usage as Record<string, unknown>)
        : null;
      const totalCostUsd = toOptionalNum(parsed.total_cost_usd ?? parsed.totalCostUsd);
      const parsedResultUsage = extractGenericUsage(u, totalCostUsd);
      if (parsedResultUsage) {
        resultUsage = parsedResultUsage;
      }
      if (parsed.is_error === true || (typeof parsed.subtype === "string" && parsed.subtype !== "success")) {
        reportedError =
          typeof parsed.result === "string" && parsed.result.length > 0
            ? parsed.result
            : `Claude result error (${String(parsed.subtype ?? "unknown")})`;
      } else if (typeof parsed.result === "string") {
        finalMessage = parsed.result;
      }
    }
  }

  return { sessionId, finalMessage, done, reportedError, usage: resultUsage ?? streamedUsage };
}

export class CodexCliAdapter implements AgentAdapter {
  readonly kind = "codex-cli" as const;

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const prompt = formatContextPrompt(packet);
    if (prompt.trim() === "-") {
      throw new Error('Codex prompt cannot be literal "-" when stdin is closed.');
    }

    const launcher = discoverCodexLauncher(options.cwd, agent.command);
    const codexShellEnvArgs: string[] = [];
    if (options.envOverrides) {
      for (const key of ["KEEL_URL", "KEEL_AGENT_ID", "KEEL_RUN_ID", "KEEL_RUN_TOKEN", "KEEL_RUN_FILE", "PATH"]) {
        const val = options.envOverrides[key];
        if (typeof val === "string" && val.length > 0) {
          codexShellEnvArgs.push("-c", `shell_environment_policy.set.${key}=${JSON.stringify(val)}`);
        }
      }
    }
    const args: string[] = [
      ...launcher.prefixArgs,
      "exec",
      "--json",
      "--skip-git-repo-check",
      ...codexShellEnvArgs,
      ...argsWithEffort(this.kind, agent.extraArgs, options.effort),
      "-C",
      options.cwd,
    ];
    if (options.resumeSessionId) {
      args.push("resume", options.resumeSessionId);
    }
    args.push("-");

    const run = await runManagedJsonlProcess({
      command: launcher.command,
      args,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      stdinText: prompt,
      signal: options.signal,
      envOverrides: options.envOverrides,
      onJsonlEvent: (evt) => {
        const parsed = evt.parsed;
        if (!parsed) {
          return;
        }
        const type = String(parsed.type ?? "");
        if (type === "thread.started" && typeof parsed.thread_id === "string" && parsed.thread_id.length > 0) {
          options.onSessionId?.(parsed.thread_id);
        }
        if (type === "turn.completed" && typeof parsed.usage === "object" && parsed.usage !== null) {
          const normalized = normalizeCodexUsage(parsed.usage as Record<string, unknown>);
          if (normalized) {
            options.onUsage?.(normalized);
          }
        }
        if (type === "item.completed" && typeof parsed.item === "object" && parsed.item !== null) {
          const item = parsed.item as Record<string, unknown>;
          if (item.type === "agent_message" && typeof item.text === "string") {
            options.onStreamEvent?.({ kind: "codex.message", text: item.text, raw: parsed });
          }
        }
      },
    });

    if (run.cancelled) {
      const partial = parseCodexEvents(run.events);
      if (partial.usage) {
        options.onUsage?.(partial.usage);
      }
      throw new Error("Cancelled by user");
    }
    if (run.timedOut) {
      throw new Error(`Codex CLI timed out after ${options.timeoutMs}ms`);
    }

    const outcome = parseCodexEvents(run.events);
    if (run.exitCode !== 0 || outcome.reportedError || !outcome.done || outcome.finalMessage === null) {
      throw cliFailure("Codex", run, outcome.reportedError, "missing terminal agent_message");
    }

    return {
      output: outcome.finalMessage,
      sessionId: outcome.sessionId,
      usage: outcome.usage,
    };
  }
}

export class ClaudeCliAdapter implements AgentAdapter {
  readonly kind = "claude-cli" as const;

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const prompt = formatContextPrompt(packet);
    const launcher = discoverNativeExecutable("claude", options.cwd, agent.command);

    const args: string[] = [
      ...launcher.prefixArgs,
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--disable-slash-commands",
      ...argsWithEffort(this.kind, agent.extraArgs, options.effort),
    ];
    if (options.resumeSessionId) {
      args.push("--resume", options.resumeSessionId);
    }

    let streamedClaudeUsage: RunUsage | undefined;
    const run = await runManagedJsonlProcess({
      command: launcher.command,
      args,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      stdinText: prompt,
      signal: options.signal,
      envOverrides: options.envOverrides,
      onJsonlEvent: (evt) => {
        const parsed = evt.parsed;
        if (!parsed) {
          return;
        }
        if (
          parsed.type === "system" &&
          parsed.subtype === "init" &&
          typeof parsed.session_id === "string" &&
          parsed.session_id.length > 0
        ) {
          options.onSessionId?.(parsed.session_id);
        }
        if (parsed.type === "assistant" && typeof parsed.message === "object" && parsed.message !== null) {
          const msg = parsed.message as Record<string, unknown>;
          const msgUsage = extractClaudeAssistantUsage(msg);
          if (msgUsage) {
            streamedClaudeUsage = accumulateUsage(streamedClaudeUsage, msgUsage);
            options.onUsage?.(streamedClaudeUsage);
          }
          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (
                typeof block === "object" &&
                block !== null &&
                (block as Record<string, unknown>).type === "text" &&
                typeof (block as Record<string, unknown>).text === "string"
              ) {
                options.onStreamEvent?.({
                  kind: "claude.message",
                  text: String((block as Record<string, unknown>).text),
                  raw: parsed,
                });
              }
            }
          }
        }
      },
    });

    if (run.cancelled) {
      const partial = parseClaudeEvents(run.events);
      if (partial.usage) {
        options.onUsage?.(partial.usage);
      }
      throw new Error("Cancelled by user");
    }
    if (run.timedOut) {
      throw new Error(`Claude CLI timed out after ${options.timeoutMs}ms`);
    }

    const outcome = parseClaudeEvents(run.events);
    if (run.exitCode !== 0 || outcome.reportedError || !outcome.done || outcome.finalMessage === null) {
      throw cliFailure("Claude", run, outcome.reportedError, "missing terminal result event");
    }

    return {
      output: outcome.finalMessage,
      sessionId: outcome.sessionId,
      usage: outcome.usage,
    };
  }
}
