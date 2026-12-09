import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentDescriptor, ContextPacket } from "@keel/shared";
import type { AdapterInvokeOptions, AdapterInvokeResult, AgentAdapter } from "../services/runtime.ts";
import { discoverNativeExecutable, discoverNpmJsLauncher } from "../infrastructure/executable-discovery.ts";
import { runManagedJsonlProcess } from "../infrastructure/process-runner.ts";
import type { JsonlLineEvent } from "../infrastructure/jsonl-stream.ts";
import { formatContextPrompt, parseClaudeEvents, type ParsedProtocolOutcome } from "./cli-harness.ts";

export function parseAgyEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;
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
      const id = initObj.conversation_id ?? initObj.session_id;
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

  return { sessionId, finalMessage, done, reportedError };
}

export function parseDshEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;
  const plainLines: string[] = [];

  for (const { raw, parsed } of events) {
    if (!parsed) {
      if (raw.trim().length > 0) {
        plainLines.push(raw);
      }
      continue;
    }
    const type = String(parsed.type ?? parsed.event ?? "");
    const maybeSession = parsed.sessionId ?? parsed.session_id ?? parsed.id;
    if (
      !sessionId &&
      typeof maybeSession === "string" &&
      (type.includes("session") || type === "init" || type === "run.started" || maybeSession.startsWith("session"))
    ) {
      sessionId = maybeSession;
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

    if (type.includes("complete") || type.includes("finish") || type.includes("end") || type === "result" || type === "done") {
      done = true;
    }
    if (type === "error" || parsed.is_error === true || type.includes("fail")) {
      reportedError = String(parsed.error ?? parsed.message ?? `dsh ${type}`);
    }
  }

  if (finalMessage === null && plainLines.length > 0) {
    finalMessage = plainLines.join("\n").trim();
    done = true;
  }

  return { sessionId, finalMessage, done, reportedError };
}

export function parsePiEvents(events: JsonlLineEvent[]): ParsedProtocolOutcome {
  let sessionId: string | undefined;
  let finalMessage: string | null = null;
  let done = false;
  let reportedError: string | null = null;

  for (const { parsed } of events) {
    if (!parsed) {
      continue;
    }
    const type = String(parsed.type ?? "");
    if (type === "session" && typeof parsed.id === "string" && parsed.id.length > 0) {
      sessionId = parsed.id;
    } else if (type === "message_end" && typeof parsed.message === "object" && parsed.message !== null) {
      const msg = parsed.message as Record<string, unknown>;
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

  return { sessionId, finalMessage, done, reportedError };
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

    const args: string[] = [
      ...launcher.prefixArgs,
      `--print=${prompt}`,
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
    ];
    if (options.resumeSessionId) {
      args.push("--conversation", options.resumeSessionId);
    }

    const run = await runManagedJsonlProcess({
      command: launcher.command,
      args,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      envOverrides: options.envOverrides,
      onJsonlEvent: (evt) => {
        if (evt.parsed) {
          options.onStreamEvent?.({ kind: "agy.event", raw: evt.parsed });
        }
      },
    });
    if (run.timedOut) {
      throw new Error(`agy CLI timed out after ${options.timeoutMs}ms`);
    }

    const outcome = parseAgyEvents(run.events);
    if (run.exitCode !== 0 || outcome.reportedError || outcome.finalMessage === null) {
      throw new Error(
        `agy CLI protocol failure (exit=${String(run.exitCode)}): ${outcome.reportedError ?? (run.stderr || "missing response")}`,
      );
    }
    return { output: outcome.finalMessage, sessionId: outcome.sessionId };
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

    const args: string[] = [
      ...launcher.prefixArgs,
      "-p",
      prompt,
      "--output-format",
      "stream-json",
    ];
    if (options.resumeSessionId) {
      args.push("--resume", options.resumeSessionId);
    }

    const defaultGrokEnv: Record<string, string> = {
      GROK_DISABLE_AUTOUPDATER: "1",
      ...(process.env.KEEL_GROK_HOME ? { GROK_HOME: process.env.KEEL_GROK_HOME } : {}),
    };
    const run = await runManagedJsonlProcess({
      command: launcher.command,
      args,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      envOverrides: { ...defaultGrokEnv, ...options.envOverrides },
      onJsonlEvent: (evt) => {
        if (evt.parsed) {
          options.onStreamEvent?.({ kind: "grok.event", raw: evt.parsed });
        }
      },
    });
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
      throw new Error(
        `Grok CLI protocol failure (exit=${String(run.exitCode)}): ${outcome.reportedError ?? (run.stderr || "empty output")}`,
      );
    }
    return { output: fallbackPlain, sessionId: outcome.sessionId };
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

    const args: string[] = [...launcher.prefixArgs, "--profile", "headless", "--json"];
    if (options.resumeSessionId) {
      args.push("--session-id", options.resumeSessionId);
    }
    args.push(prompt);

    const defaultDshEnv: Record<string, string> = {
      ...(process.env.KEEL_DSH_HOME ? { DSH_HOME: process.env.KEEL_DSH_HOME } : {}),
      ...(process.env.KEEL_DSH_AGENTS_HOME ? { DSH_AGENTS_HOME: process.env.KEEL_DSH_AGENTS_HOME } : {}),
    };
    const run = await runManagedJsonlProcess({
      command: launcher.command,
      args,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      envOverrides: { ...defaultDshEnv, ...options.envOverrides },
      onJsonlEvent: (evt) => {
        if (evt.parsed) {
          options.onStreamEvent?.({ kind: "dsh.event", raw: evt.parsed });
        }
      },
    });
    if (run.timedOut) {
      throw new Error(`DSH CLI timed out after ${options.timeoutMs}ms`);
    }

    const outcome = parseDshEvents(run.events);
    if (run.exitCode !== 0 || outcome.reportedError || outcome.finalMessage === null) {
      throw new Error(
        `DSH CLI protocol failure (exit=${String(run.exitCode)}): ${outcome.reportedError ?? (run.stderr || "missing output")}`,
      );
    }
    return { output: outcome.finalMessage, sessionId: outcome.sessionId };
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

    const args: string[] = [
      ...launcher.prefixArgs,
      "--mode",
      "json",
      "--print",
      prompt,
      "--no-extensions",
      "--no-approve",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
    ];
    if (options.resumeSessionId) {
      args.push("--session", options.resumeSessionId);
    }

    const run = await runManagedJsonlProcess({
      command: launcher.command,
      args,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      envOverrides: options.envOverrides,
      onJsonlEvent: (evt) => {
        if (evt.parsed) {
          options.onStreamEvent?.({ kind: "pi.event", raw: evt.parsed });
        }
      },
    });
    if (run.timedOut) {
      throw new Error(`Pi CLI timed out after ${options.timeoutMs}ms`);
    }

    const outcome = parsePiEvents(run.events);
    if (run.exitCode !== 0 || outcome.reportedError || !outcome.done || outcome.finalMessage === null) {
      throw new Error(
        `Pi CLI protocol failure (exit=${String(run.exitCode)}): ${outcome.reportedError ?? (run.stderr || "missing final message")}`,
      );
    }
    return { output: outcome.finalMessage, sessionId: outcome.sessionId };
  }
}
