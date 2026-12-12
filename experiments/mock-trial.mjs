export async function mockTrial(agent, packet, { envOverrides, signal }) {
  const { KEEL_URL, KEEL_RUN_ID, KEEL_RUN_TOKEN } = envOverrides;
  const route = `${KEEL_URL}/api/runs/${KEEL_RUN_ID}`;
  const headers = { authorization: `Bearer ${KEEL_RUN_TOKEN}`, "content-type": "application/json" };
  const review = packet.writebackInstructions?.includes("keel review approve");
  const changes = packet.slice?.payload.mockTransfer && !packet.slice.payload.escalationChain?.length;
  const body = review ? { verdict: changes ? "changes" : "approve", comment: changes ? "模拟退回，检查转交" : "模拟审核通过" }
    : { summary: `${agent.id} 模拟提交` };
  const response = await fetch(`${route}/${review ? "review" : "submit"}`, {
    method: "POST", headers, signal, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`模拟提交失败：${response.status}`);
  return { output: body.comment ?? body.summary, usage: { totalCostUsd: 0, inputTokens: 10, outputTokens: 5 } };
}
