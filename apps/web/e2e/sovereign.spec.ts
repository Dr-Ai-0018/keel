import { expect, test } from "@playwright/test";

test("secretary beacon → keyboard into the theater → adopt → briefing handled, focus restored", async ({ page, request }) => {
  const topic = `冒烟分歧 ${Date.now()}`;
  const opened = await request.post("/api/divergences", {
    data: {
      actor: "codex-member",
      topic,
      summary: "两位成员对重连策略意见不同",
      options: [
        { id: "a", label: "按 seq 补拉", rationale: "实现简单", proposedBy: "codex-member" },
        { id: "b", label: "整页重载", rationale: "状态最干净", proposedBy: "claude-member" },
      ],
    },
  });
  expect(opened.ok()).toBe(true);

  await page.goto("/");

  const dock = page.getByRole("complementary", { name: "调度助手" });
  const brief = dock.getByRole("listitem").filter({ hasText: topic });
  const decide = brief.getByRole("button", { name: "查看决策" });
  await expect(decide).toBeVisible({ timeout: 15_000 });

  await decide.focus();
  await page.keyboard.press("Enter");

  const theater = page.getByRole("dialog");
  await expect(theater.getByText("待你决定 · 第 1 轮")).toBeVisible();
  await expect(theater.getByRole("heading", { name: topic })).toBeVisible();

  for (const round of [2, 3]) {
    await theater.getByRole("textbox").fill("请补充重连失败时的处理方式");
    await theater.getByRole("button", { name: "继续辩论一轮" }).click();
    await expect(theater).toBeHidden();
    if (round === 3) await page.reload();
    await decide.click();
    await expect(theater.getByText(`待你决定 · 第 ${round} 轮`)).toBeVisible();
  }

  // Adopting without a choice is refused inline.
  await theater.getByRole("button", { name: "采纳所选方案" }).click();
  await expect(theater.getByText("请选择要采纳的方案")).toBeVisible();

  // The first option now has focus; choose it with the keyboard.
  const first = theater.getByRole("radio").first();
  await expect(first).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toHaveAttribute("aria-checked", "true");

  await theater.getByRole("button", { name: "采纳所选方案" }).focus();
  await page.keyboard.press("Enter");

  await expect(page.getByText(/已采纳「.+」/)).toBeVisible();
  await expect(theater).toBeHidden();

  const board = await (await request.get("/api/board?zone=divergences")).json();
  const divergence = board.items.find((item: { title: string }) => item.title === topic);
  expect(divergence?.status).toBe("resolved");

  const { briefings } = await (await request.get("/api/briefings")).json();
  const mine = briefings.filter((b: { refItemId: string }) => b.refItemId === divergence.id);
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every((b: { status: string }) => b.status !== "open")).toBe(true);

  // Focus lands back on the shared ground, on the card that was decided.
  await expect(page.locator(`.react-flow__node[data-id="${divergence.id}"]`)).toBeFocused();
});
