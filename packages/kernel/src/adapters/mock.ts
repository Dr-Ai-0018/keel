import type { AgentDescriptor, ContextPacket } from "@keel/shared";
import type { AdapterInvokeOptions, AdapterInvokeResult, AgentAdapter } from "../services/runtime.ts";

export type MockHandler = (
  agent: AgentDescriptor,
  packet: ContextPacket,
  options: AdapterInvokeOptions,
) => Promise<string | AdapterInvokeResult> | string | AdapterInvokeResult;

export class MockAdapter implements AgentAdapter {
  readonly kind = "mock" as const;
  private readonly handler: MockHandler;

  constructor(handler?: MockHandler) {
    this.handler =
      handler ??
      ((agent, packet) =>
        `[${agent.name}] received prompt="${packet.prompt}" intent="${packet.intent?.title ?? "none"}" inbox=${packet.inbox.length}`);
  }

  async invoke(
    agent: AgentDescriptor,
    packet: ContextPacket,
    options: AdapterInvokeOptions,
  ): Promise<AdapterInvokeResult> {
    const result = await this.handler(agent, packet, options);
    if (typeof result === "string") {
      return { output: result, sessionId: options.resumeSessionId ?? `mock_${agent.id}` };
    }
    return result;
  }
}
