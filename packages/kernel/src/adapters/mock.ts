import type { AgentDescriptor, ContextPacket } from "@keel/shared";
import type { AgentAdapter } from "../services/runtime.ts";

export type MockHandler = (agent: AgentDescriptor, packet: ContextPacket) => Promise<string> | string;

export class MockAdapter implements AgentAdapter {
  readonly kind = "mock" as const;
  private readonly handler: MockHandler;

  constructor(handler?: MockHandler) {
    this.handler =
      handler ??
      ((agent, packet) =>
        `[${agent.name}] received prompt="${packet.prompt}" intent="${packet.intent?.title ?? "none"}" inbox=${packet.inbox.length}`);
  }

  async invoke(agent: AgentDescriptor, packet: ContextPacket): Promise<{ output: string }> {
    const output = await this.handler(agent, packet);
    return { output };
  }
}
