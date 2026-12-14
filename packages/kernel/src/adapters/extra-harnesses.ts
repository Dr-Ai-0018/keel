import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentDescriptor, ContextPacket, RunUsage } from "@keel/shared";
import type { AdapterInvokeOptions, AdapterInvokeResult, AgentAdapter } from "../services/runtime.ts";
import { discoverNativeExecutable, discoverNpmJsLauncher } from "../infrastructure/executable-discovery.ts";
import { runManagedJsonlProcess } from "../infrastructure/process-runner.ts";
import type { JsonlLineEvent } from "../infrastructure/jsonl-stream.ts";
import {
  accumulateUsage,
  cliFailure,
  extractGenericUsage,
  formatContextPrompt,
  parseClaudeEvents,
  type ParsedProtocolOutcome,
} from "./cli-harness.ts";
import { argsWithEffort } from "./effort.ts";

const MAX_CLI_ARG_PROMPT_CHARS = 6000;

function preparePromptArg(prompt: string): { promptArg: string; cleanup: () => void } {
  if (prompt.length <= MAX_CLI_ARG_PROMPT_CHARS) {
    return { promptArg: prompt, cleanup: () => undefined };
  }
  const filePath = path.join(os.tmpdir(), `keel-prompt-${crypto.randomBytes(6).toString("hex")}.md`);
  fs.writeFileSync(filePath, prompt, "utf8");
  return {
    promptArg: `Read and follow the complete task instructions stored in file: ${filePath}`,
    cleanup: () => {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore cleanup failure
      }
    },
  };
}

function compactStreamSnippet(text: string, maxChars = 200): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}

function summarizeAgyToolParams(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const obj = params as Record<string, unknown>;
  const priorityKeys = [
    "CommandLine",
    "command",
    "cmd",
    "AbsolutePath",
    "TargetFile",
    "Path",
    "path",
    "file_path",
    "DirectoryPath",
    "SearchPath",
    "Url",
    "url",
    "Query",
    "query",
    "Pattern",
    "pattern",
  ];
  for (const key of priorityKeys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return compactStreamSnippet(val, 160);
    }
  }
  for (const val of Object.values(obj)) {
    if (typeof val === "string" && val.trim().length > 0) {
      return compactStreamSnippet(val, 160);
    }
  }
  return undefined;
}

export function extractAgyStreamText(parsed: Record<string, unknown>): string | undefined {
  const kind = String(parsed.event ?? parsed.type ?? "");
  const stepObj =
    (typeof parsed.step_update === "object" && parsed.step_update !== null
      ? (parsed.step_update as Record<string, unknown>)
      : kind === "step_update"
        ? parsed
        : undefined);

  if (stepObj) {
    const stepType = typeof stepObj.step_type === "string" ? stepObj.step_type : "";
    const state = typeof stepObj.state === "string" ? stepObj.state.toUpperCase() : "";

    if (stepType === "agent_response") {
      for (const candidate of [stepObj.text_delta, stepObj.text, stepObj.content]) {
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          return candidate;
        }
      }
      return undefined;
    }

    if (stepType === "tool" || stepType === "tool_use" || stepType === "tool_output") {
      const toolInfo =
        typeof stepObj.tool_info === "object" && stepObj.tool_info !== null
          ? (stepObj.tool_info as Record<string, unknown>)
          : undefined;
      const toolName =
        (typeof stepObj.tool_name === "string" && stepObj.tool_name) ||
        (typeof toolInfo?.name === "string" && toolInfo.name) ||
        (typeof stepObj.tool === "string" && stepObj.tool) ||
        "tool";
      const paramSummary = summarizeAgyToolParams(toolInfo?.parameters ?? stepObj.arguments ?? stepObj.parameters);
      const rawError = stepObj.error ?? toolInfo?.error;
      const rawOutput = toolInfo?.output ?? stepObj.output;

      if (typeof rawError === "string" && rawError.trim().length > 0) {
        return `[tool:error] ${toolName}: ${compactStreamSnippet(rawError)}`;
      }
      if (state === "DONE" || stepType === "tool_output") {
        if (typeof rawOutput === "string" && rawOutput.trim().length > 0) {
          return `[tool:done] ${toolName}: ${compactStreamSnippet(rawOutput)}`;
        }
        return `[tool:done] ${toolName}${paramSummary ? `: ${paramSummary}` : ""}`;
      }
      return `[tool] ${toolName}${paramSummary ? `: ${paramSummary}` : ""}`;
    }

    if (stepType === "thought") {
      for (const candidate of [stepObj.text_delta, stepObj.content, stepObj.text]) {
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          return `[thought] ${compactStreamSnippet(candidate)}`;
        }
      }
      return undefined;
    }

    return undefined;
  }

  const resultObj =
    (typeof parsed.result === "object" && parsed.result !== null
      ? (parsed.result as Record<string, unknown>)
      : kind === "result" || kind === "done" || kind === "complete"
        ? parsed
        : undefined);
  if (resultObj) {
    const status = typeof resultObj.status === "string" ? resultObj.status.toUpperCase() : "";
    if (resultObj.is_error === true || status === "ERROR" || status === "FAILED") {
      const errText = resultObj.error ?? resultObj.message ?? resultObj.response;
      if (typeof errText === "string" && errText.trim().length > 0) {
        return `[error] ${compactStreamSnippet(errText)}`;
      }
    }
    for (const candidate of [resultObj.response, resultObj.result, resultObj.text]) {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
    return undefined;
  }

  if (kind === "error") {
    const errText = parsed.message ?? parsed.error;
    if (typeof errText === "string" && errText.trim().length > 0) {
      return `[error] ${compactStreamSnippet(errText)}`;
    }
    return undefined;
  }

  for (const candidate of [parsed.content, parsed.text, parsed.delta]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return undefined;
}

function extractClaudeStyleStreamText(parsed: Record<string, unknown>): string | undefined {
  if (parsed.type === "assistant" && typeof parsed.message === "object" && parsed.message !== null) {
    const msg = parsed.message as Record<string, unknown>;
    if (Array.isArray(msg.content)) {
      const texts = msg.content
        .filter(
          (b): b is { type: string; text: string } =>
            typeof b === "object" &&
            b !== null &&
            (b as Record<string, unknown>).type === "text" &&
            typeof (b as Record<string, unknown>).text === "string",
        )
        .map((b) => b.text);
      if (texts.length > 0) return texts.join("\n");
    }
  }
  if (parsed.type === "result" && typeof parsed.result === "string") {
    return parsed.result;
  }
  return undefined;
}

function extractDshStreamText(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.text === "string") return parsed.text;
  if (typeof parsed.content === "string") return parsed.content;
  if (typeof parsed.result === "string") return parsed.result;
  if (typeof parsed.output === "string") return parsed.output;
  if (typeof parsed.message === "object" && parsed.message !== null) {
    const msg = parsed.message as Record<string, unknown>;
    if (typeof msg.content === "string") return msg.content;
  }
  return undefined;
}

function extractPiStreamText(parsed: Record<string, unknown>): string | undefined {
  if (parsed.type === "message_end" && typeof parsed.message === "object" && parsed.message !== null) {
    const msg = parsed.message as Record<string, unknown>;
    if (Array.isArray(msg.content)) {
      const texts = msg.content
        .filter(
          (b): b is { type: string; text: string } =>
            typeof b === "object" &&
            b !== null &&
            (b as Record<string, unknown>).type === "text" &&
            typeof (b as Record<string, unknown>).text === "string",
        )
        .map((b) => b.text);
      if (texts.length > 0) return texts.join("\n");
    }
  }
  if (parsed.type === "message_update" && typeof parsed.delta === "string") {
    return parsed.delta;
  }
  return undefined;
}

export function parseAgyEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;
  let stepUsage: RunUsage | undefined;
  let resultUsage: RunUsage | undefined;
  const chunks: string[] = [];

  for (const { parsed } of events) {
    if (!parsed) {
      continue;
    }
    const kind = String(parsed.event ?? parsed.type ?? "");
    const initObj = (parsed.init as Record<string, unknown> | undefined) ?? parsed;
    const stepObj = parsed.step_update as Record<string, unknown> | undefined;
    const resultObj = (parsed.result as Record<string, unknown> | undefined) ?? parsed;

    if (kind === "init") {
      const id = parsed.conversation_id ?? parsed.session_id ?? initObj.conversation_id ?? initObj.session_id;
      if (typeof id === "string" && id.length > 0) {
        sessionId = id;
      }
    } else if (kind === "step_update" && stepObj) {
      if (!sessionId && typeof stepObj.conversation_id === "string" && stepObj.conversation_id.length > 0) {
        sessionId = stepObj.conversation_id;
      }
      if (stepObj.step_type === "agent_response" && typeof stepObj.text_delta === "string") {
        chunks.push(stepObj.text_delta);
        finalMessage = chunks.join("").trim();
      }
      if (stepObj.state === "DONE" && typeof stepObj.usage === "object" && stepObj.usage !== null) {
        const u = extractGenericUsage(stepObj.usage as Record<string, unknown>);
        if (u) {
          stepUsage = accumulateUsage(stepUsage, u);
        }
      }
    } else if (kind === "message" || kind === "assistant" || kind === "delta") {
      const role = typeof parsed.role === "string" ? parsed.role : "assistant";
      if (role === "assistant" || kind === "assistant" || kind === "delta") {
        const text =
          typeof parsed.content === "string"
            ? parsed.content
            : typeof parsed.text === "string"
              ? parsed.text
              : typeof parsed.delta === "string"
                ? parsed.delta
                : null;
        if (text) {
          chunks.push(text);
          finalMessage = chunks.join("").trim();
        }
      }
    } else if (kind === "result" || kind === "done" || kind === "complete") {
      done = true;
      if (!sessionId && typeof resultObj.conversation_id === "string" && resultObj.conversation_id.length > 0) {
        sessionId = resultObj.conversation_id;
      }
      if (typeof resultObj.usage === "object" && resultObj.usage !== null) {
        const u = extractGenericUsage(resultObj.usage as Record<string, unknown>);
        if (u) {
          resultUsage = u;
        }
      }
      const status = typeof resultObj.status === "string" ? resultObj.status.toUpperCase() : "";
      if (resultObj.is_error === true || status === "ERROR" || status === "FAILED") {
        reportedError = String(resultObj.error ?? resultObj.message ?? resultObj.response ?? "agy result error");
      } else if (typeof resultObj.response === "string") {
        finalMessage = resultObj.response.trim();
      } else if (typeof resultObj.result === "string") {
        finalMessage = resultObj.result.trim();
      } else if (typeof resultObj.text === "string") {
        finalMessage = resultObj.text.trim();
      }
    } else if (kind === "error") {
      reportedError = String(parsed.message ?? parsed.error ?? "agy error event");
    }
  }

  return { sessionId, finalMessage, done, reportedError, usage: resultUsage ?? stepUsage };
}

export function parseDshEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;
  let stepUsage: RunUsage | undefined;
  let finalUsage: RunUsage | undefined;
  const plainLines: string[] = [];

  for (const { raw, parsed } of events) {
    if (!parsed) {
      if (raw.trim().length > 0) {
        plainLines.push(raw);
      }
      continue;
    }
    const type = String(parsed.type ?? parsed.event ?? "");
    const phase = String(parsed.phase ?? "");
    const maybeSession = parsed.sessionId ?? parsed.session_id ?? parsed.id;
    if (
      !sessionId &&
      typeof maybeSession === "string" &&
      (type.includes("session") || type === "init" || type === "run.started" || maybeSession.startsWith("session"))
    ) {
      sessionId = maybeSession;
    }

    if (typeof parsed.usage === "object" && parsed.usage !== null) {
      const u = extractGenericUsage(parsed.usage as Record<string, unknown>);
      if (u) {
        if (type === "final" || type === "result") {
          finalUsage = u;
        } else if (type === "status" && phase === "step_end") {
          stepUsage = accumulateUsage(stepUsage, u);
        } else if (!stepUsage && !finalUsage) {
          stepUsage = u;
        }
      }
    }

    if (typeof parsed.text === "string" && (type.includes("message") || type.includes("final") || type.includes("result") || type.includes("assistant"))) {
      finalMessage = parsed.text;
    } else if (typeof parsed.content === "string" && (type.includes("message") || type.includes("assistant") || type.includes("final"))) {
      finalMessage = parsed.content;
    } else if (typeof parsed.result === "string") {
      finalMessage = parsed.result;
    } else if (typeof parsed.output === "string") {
      finalMessage = parsed.output;
    } else if (typeof parsed.message === "object" && parsed.message !== null) {
      const msg = parsed.message as Record<string, unknown>;
      if (typeof msg.content === "string") {
        finalMessage = msg.content;
      }
    }

    if (type.includes("complete") || type.includes("finish") || type.includes("end") || type === "result" || type === "done" || type === "final") {
      done = true;
    }
    if (type === "error" || type === "run.failed" || type === "failed" || (type === "result" && parsed.is_error === true)) {
      const detail = parsed.error as { code?: string; message?: string } | string | undefined;
      const code = typeof detail === "object" ? detail?.code : parsed.code;
      const message = typeof detail === "string" ? detail : detail?.message;
      reportedError = String(code === "MISSING_CREDENTIAL" ? code : message ?? parsed.message ?? code ?? `dsh ${type}`);
    }
  }

  if (finalMessage === null && plainLines.length > 0) {
    finalMessage = plainLines.join("\n").trim();
    done = true;
  }

  return { sessionId, finalMessage, done, reportedError, usage: finalUsage ?? stepUsage };
}

export function parsePiEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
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
    if (type === "session" && typeof parsed.id === "string" && parsed.id.length > 0) {
      sessionId = parsed.id;
    } else if (type === "message_end" && typeof parsed.message === "object" && parsed.message !== null) {
      const msg = parsed.message as Record<string, unknown>;
      if (msg.role && msg.role !== "assistant") continue;
      if (msg.role === "assistant" && typeof msg.usage === "object" && msg.usage !== null) {
        const msgUsage = extractGenericUsage(msg.usage as Record<string, unknown>);
        if (msgUsage) {
          usage = accumulateUsage(usage, msgUsage);
        }
      }
      const stopReason = String(msg.stopReason ?? "");
      if (stopReason === "error" || stopReason === "aborted") {
        finalMessage = null;
        reportedError = String(msg.errorMessage ?? `Pi stopReason=${stopReason}`);
      } else if (Array.isArray(msg.content)) {
        const texts = msg.content
          .filter(
            (b): b is { type: string; text: string } =>
              typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text" && typeof (b as Record<string, unknown>).text === "string",
          )
          .map((b) => b.text);
        if (texts.length > 0) {
          finalMessage = texts.join("\n");
          reportedError = null;
        }
      }
    } else if (type === "agent_settled" || (type === "agent_end" && parsed.willRetry !== true)) {
      done = true;
    }
  }

  return { sessionId, finalMessage, done, reportedError, usage };
}

export class AgyCliAdapter implements AgentAdapter {
  readonly kind = "agy-cli" as const;

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const fallbackAgy = path.join(os.homedir(), ".gemini", "bin", "agy.exe");
    const explicit = agent.command ?? (fs.existsSync(fallbackAgy) ? fallbackAgy : undefined);
    const launcher = discoverNativeExecutable("agy", options.cwd, explicit);
    const prompt = formatContextPrompt(packet);
    const { promptArg, cleanup } = preparePromptArg(prompt);

    const args: string[] = [
      ...launcher.prefixArgs,
      `--print=${promptArg}`,
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      ...argsWithEffort(this.kind, agent.extraArgs, options.effort),
    ];
    if (options.resumeSessionId) {
      args.push("--conversation", options.resumeSessionId);
    }

    try {
      let streamedAgyUsage: RunUsage | undefined;
      const run = await runManagedJsonlProcess({
        command: launcher.command,
        args,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        envOverrides: options.envOverrides,
        onJsonlEvent: (evt) => {
          if (evt.parsed) {
            const initObj = (evt.parsed.init as Record<string, unknown> | undefined) ?? evt.parsed;
            const stepObj = evt.parsed.step_update as Record<string, unknown> | undefined;
            const resultObj = evt.parsed.result as Record<string, unknown> | undefined;
            const maybeSid =
              evt.parsed.conversation_id ??
              evt.parsed.session_id ??
              initObj.conversation_id ??
              initObj.session_id ??
              stepObj?.conversation_id ??
              resultObj?.conversation_id;
            if (typeof maybeSid === "string" && maybeSid.length > 0) {
              options.onSessionId?.(maybeSid);
            }
            if (stepObj?.state === "DONE" && typeof stepObj.usage === "object" && stepObj.usage !== null) {
              const u = extractGenericUsage(stepObj.usage as Record<string, unknown>);
              if (u) {
                streamedAgyUsage = accumulateUsage(streamedAgyUsage, u);
                options.onUsage?.(streamedAgyUsage);
              }
            }
            if (resultObj && typeof resultObj.usage === "object" && resultObj.usage !== null) {
              const u = extractGenericUsage(resultObj.usage as Record<string, unknown>);
              if (u) {
                options.onUsage?.(u);
              }
            }
            const streamText = extractAgyStreamText(evt.parsed);
            if (streamText) {
              options.onStreamEvent?.({
                kind: "agy.event",
                text: streamText,
                raw: evt.parsed,
              });
            }
          }
        },
      });
      if (run.cancelled) {
        const partial = parseAgyEvents(run.events);
        if (partial.usage) {
          options.onUsage?.(partial.usage);
        }
        throw new Error("Cancelled by user");
      }
      if (run.timedOut) {
        throw new Error(`agy CLI timed out after ${options.timeoutMs}ms`);
      }

      const outcome = parseAgyEvents(run.events);
      if (run.exitCode !== 0 || outcome.reportedError || outcome.finalMessage === null) {
        throw cliFailure("agy", run, outcome.reportedError, "missing response");
      }
      return { output: outcome.finalMessage, sessionId: outcome.sessionId, usage: outcome.usage };
    } finally {
      cleanup();
    }
  }
}

export class GrokCliAdapter implements AgentAdapter {
  readonly kind = "grok-cli" as const;

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const fallbackGrok = path.join(os.homedir(), ".grok", "bin", "grok.exe");
    const explicit = agent.command ?? (fs.existsSync(fallbackGrok) ? fallbackGrok : undefined);
    const launcher = discoverNativeExecutable("grok", options.cwd, explicit);
    const prompt = formatContextPrompt(packet);
    const { promptArg, cleanup } = preparePromptArg(prompt);

    const args: string[] = [
      ...launcher.prefixArgs,
      "-p",
      promptArg,
      "--output-format",
      "stream-json",
      ...argsWithEffort(this.kind, agent.extraArgs, options.effort),
    ];
    if (options.resumeSessionId) {
      args.push("--resume", options.resumeSessionId);
    }

    try {
      const run = await runManagedJsonlProcess({
        command: launcher.command,
        args,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        envOverrides: { GROK_DISABLE_AUTOUPDATER: "1", ...options.envOverrides },
        onJsonlEvent: (evt) => {
          if (evt.parsed) {
            if (
              evt.parsed.type === "system" &&
              evt.parsed.subtype === "init" &&
              typeof evt.parsed.session_id === "string" &&
              evt.parsed.session_id.length > 0
            ) {
              options.onSessionId?.(evt.parsed.session_id);
            }
            if (evt.parsed.type === "result" && typeof evt.parsed.usage === "object" && evt.parsed.usage !== null) {
              const u = extractGenericUsage(evt.parsed.usage as Record<string, unknown>);
              if (u) {
                options.onUsage?.(u);
              }
            }
            options.onStreamEvent?.({
              kind: "grok.event",
              text: extractClaudeStyleStreamText(evt.parsed),
              raw: evt.parsed,
            });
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
        throw new Error(`Grok CLI timed out after ${options.timeoutMs}ms`);
      }

      const outcome = parseClaudeEvents(run.events);
      const fallbackPlain =
        outcome.finalMessage ??
        run.events
          .filter((e) => !e.parsed && e.raw.trim().length > 0)
          .map((e) => e.raw)
          .join("\n")
          .trim();

      if (run.exitCode !== 0 || outcome.reportedError || !fallbackPlain) {
        throw cliFailure("Grok", run, outcome.reportedError, "empty output");
      }
      return { output: fallbackPlain, sessionId: outcome.sessionId, usage: outcome.usage };
    } finally {
      cleanup();
    }
  }
}

export class DshCliAdapter implements AgentAdapter {
  readonly kind = "dsh-cli" as const;

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const launcher = discoverNpmJsLauncher(
      "dsh",
      ["node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"],
      options.cwd,
      agent.command,
    );
    const prompt = formatContextPrompt(packet);
    if (prompt.trim() === "-") {
      throw new Error('DSH prompt cannot be literal "-" when stdin is closed.');
    }
    const { promptArg, cleanup } = preparePromptArg(prompt);

    const args: string[] = [
      ...launcher.prefixArgs,
      "--profile",
      "headless",
      "--json",
      ...argsWithEffort(this.kind, agent.extraArgs, options.effort),
    ];
    if (options.resumeSessionId) {
      args.push("--session-id", options.resumeSessionId);
    }
    args.push(promptArg);

    try {
      let streamedDshUsage: RunUsage | undefined;
      const run = await runManagedJsonlProcess({
        command: launcher.command,
        args,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        envOverrides: options.envOverrides,
        onJsonlEvent: (evt) => {
          if (evt.parsed) {
            const maybeSid = evt.parsed.sessionId ?? evt.parsed.session_id;
            if (typeof maybeSid === "string" && maybeSid.length > 0) {
              options.onSessionId?.(maybeSid);
            }
            if (
              evt.parsed.type === "status" &&
              evt.parsed.phase === "step_end" &&
              typeof evt.parsed.usage === "object" &&
              evt.parsed.usage !== null
            ) {
              const u = extractGenericUsage(evt.parsed.usage as Record<string, unknown>);
              if (u) {
                streamedDshUsage = accumulateUsage(streamedDshUsage, u);
                options.onUsage?.(streamedDshUsage);
              }
            }
            options.onStreamEvent?.({
              kind: "dsh.event",
              text: extractDshStreamText(evt.parsed),
              raw: evt.parsed,
            });
          } else if (evt.raw.trim().length > 0) {
            options.onStreamEvent?.({ kind: "dsh.text", text: evt.raw });
          }
        },
      });
      if (run.cancelled) {
        const partial = parseDshEvents(run.events);
        if (partial.usage) {
          options.onUsage?.(partial.usage);
        }
        throw new Error("Cancelled by user");
      }
      if (run.timedOut) {
        throw new Error(`DSH CLI timed out after ${options.timeoutMs}ms`);
      }

      const outcome = parseDshEvents(run.events);
      if (run.exitCode !== 0 || outcome.reportedError || outcome.finalMessage === null) {
        throw cliFailure("DSH", run, outcome.reportedError, "missing output");
      }
      return { output: outcome.finalMessage, sessionId: outcome.sessionId, usage: outcome.usage };
    } finally {
      cleanup();
    }
  }
}

export class PiCliAdapter implements AgentAdapter {
  readonly kind = "pi-cli" as const;

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const launcher = discoverNpmJsLauncher(
      "pi",
      ["node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"],
      options.cwd,
      agent.command ?? process.env.KEEL_PI_CLI_ENTRY,
    );
    const prompt = formatContextPrompt(packet);
    const { promptArg, cleanup } = preparePromptArg(prompt);

    const args: string[] = [
      ...launcher.prefixArgs,
      "--mode",
      "json",
      "--print",
      promptArg,
      "--no-extensions",
      "--no-approve",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      ...argsWithEffort(this.kind, agent.extraArgs, options.effort),
    ];
    if (options.resumeSessionId) {
      args.push("--session", options.resumeSessionId);
    }

    try {
      let streamedPiUsage: RunUsage | undefined;
      const run = await runManagedJsonlProcess({
        command: launcher.command,
        args,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        envOverrides: options.envOverrides,
        onJsonlEvent: (evt) => {
          if (evt.parsed) {
            if (evt.parsed.type === "session" && typeof evt.parsed.id === "string" && evt.parsed.id.length > 0) {
              options.onSessionId?.(evt.parsed.id);
            }
            if (evt.parsed.type === "message_end" && typeof evt.parsed.message === "object" && evt.parsed.message !== null) {
              const msg = evt.parsed.message as Record<string, unknown>;
              if (msg.role === "assistant" && typeof msg.usage === "object" && msg.usage !== null) {
                const u = extractGenericUsage(msg.usage as Record<string, unknown>);
                if (u) {
                  streamedPiUsage = accumulateUsage(streamedPiUsage, u);
                  options.onUsage?.(streamedPiUsage);
                }
              }
            }
            const text = extractPiStreamText(evt.parsed);
            if (text) options.onStreamEvent?.({ kind: "pi.event", text, raw: evt.parsed });
          }
        },
      });
      if (run.cancelled) {
        const partial = parsePiEvents(run.events);
        if (partial.usage) {
          options.onUsage?.(partial.usage);
        }
        throw new Error("Cancelled by user");
      }
      if (run.timedOut) {
        throw new Error(`Pi CLI timed out after ${options.timeoutMs}ms`);
      }

      const outcome = parsePiEvents(run.events);
      if (run.exitCode !== 0 || outcome.reportedError || !outcome.done || outcome.finalMessage === null) {
        throw cliFailure("Pi", run, outcome.reportedError, "missing final message");
      }
      return { output: outcome.finalMessage, sessionId: outcome.sessionId, usage: outcome.usage };
    } finally {
      cleanup();
    }
  }
}
