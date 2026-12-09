import { spawn } from "node:child_process";
import type { AgentDescriptor, ContextPacket } from "@keel/shared";
import type { AgentAdapter } from "../services/runtime.ts";

const MAX_OUTPUT_CHARS = 256_000;

function formatContextPrompt(packet: ContextPacket): string {
  const parts: string[] = [];
  if (packet.intent) {
    parts.push(`# Project Intent\n${packet.intent.title}\n${packet.intent.summary}`);
  }
  if (packet.slice) {
    parts.push(`# Assigned Slice (${packet.slice.id})\n${packet.slice.title}\n${packet.slice.summary}`);
  }
  if (packet.relatedDivergences.length > 0) {
    const lines = packet.relatedDivergences.map((d) => `- [${d.id}] ${d.title}: ${d.summary}`);
    parts.push(`# Active Divergences\n${lines.join("\n")}`);
  }
  if (packet.inbox.length > 0) {
    const lines = packet.inbox.map(
      (m) => `- From ${String(m.payload.from ?? m.actor)}: ${String(m.payload.subject ?? "")} — ${String(m.payload.body ?? "")}`,
    );
    parts.push(`# Direct Mail\n${lines.join("\n")}`);
  }
  parts.push(`# Task Prompt\n${packet.prompt}`);
  return parts.join("\n\n");
}

function runSubprocess(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        reject(new Error(`CLI harness timed out after ${timeoutMs}ms: ${command}`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) {
        stdout += chunk.toString("utf8");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) {
        stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(new Error(`CLI harness exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
        }
      }
    });
  });
}

export class CodexCliAdapter implements AgentAdapter {
  readonly kind = "codex-cli" as const;

  async invoke(agent: AgentDescriptor, packet: ContextPacket, timeoutMs: number): Promise<{ output: string }> {
    const bin = agent.command ?? "codex";
    const prompt = formatContextPrompt(packet);
    const output = await runSubprocess(bin, ["exec", prompt], timeoutMs);
    return { output };
  }
}

export class ClaudeCliAdapter implements AgentAdapter {
  readonly kind = "claude-cli" as const;

  async invoke(agent: AgentDescriptor, packet: ContextPacket, timeoutMs: number): Promise<{ output: string }> {
    const bin = agent.command ?? "claude";
    const prompt = formatContextPrompt(packet);
    const output = await runSubprocess(bin, ["-p", prompt], timeoutMs);
    return { output };
  }
}
