import { expect, test, type Page } from "@playwright/test";

async function waitLive(page: Page) {
  await expect(page.getByRole("status")).toHaveText(/实时/, { timeout: 15_000 });
}

test("sample keel draws the spine, drills into a milestone and climbs back with Esc", async ({ page }) => {
  await page.goto("/?keel=sample");
  await expect(page.getByRole("region", { name: "路线图：任务列表" })).toBeVisible();
  await expect(page.getByText("示例数据", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /成员身份：Codex · 2\/4/ })).toBeVisible();

  await page.getByRole("button", { name: "查看下级任务 阶段 5.1 视觉打磨" }).click();
  const crumbs = page.getByRole("navigation", { name: "路线图层级" });
  await expect(crumbs).toContainText("阶段 5.1 视觉打磨");
  // One level down, the milestone's tasks are the ribs and the busy one opens its steps.
  // The previous level fades out first; once it is gone exactly one copy remains.
  await expect(page.getByRole("button", { name: /运行光圈：/ })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /运行光圈：/ })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(crumbs).toHaveCount(0);
});

test("a real task shows on the keel, opens its card, and replay rewinds past it", async ({ page, request }) => {
  const title = `路线图冒烟 ${Date.now()}`;
  await page.goto("/?keel=live");
  await waitLive(page);
  // "当前任务" is a holding pen, not a milestone: how many milestones there are never changes because of it.
  const progress = page.getByRole("region", { name: "主线进度" });
  const milestones = async () => (await progress.textContent())?.match(/\d+ \/ (\d+)\s*个里程碑/)?.[1];
  await expect(progress).toContainText("个里程碑");
  const total = await milestones();
  expect(total).toBeTruthy();
  const res = await request.post("/api/board/items", { data: { zone: "tasks", kind: "task", title, summary: "路线图冒烟", author: "human-owner" } });
  expect(res.ok()).toBe(true);

  // A card without payload.keel lands on the "当前任务" rib, folded past the demo's head.
  // The rail counts such cards; its entry brings that stage in, opens it and focuses its first card.
  const entry = page.getByRole("button", { name: /^还有 \d+ 项任务未归入路线图/ });
  await expect(entry).toBeVisible({ timeout: 5_000 });
  expect(await milestones()).toBe(total);
  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^当前任务，.*收起这一段$/ })).toBeVisible();
  // Focus is on the stage's first card (an earlier run may have left one ahead of ours), not on its capsule.
  await expect(page.locator("[data-node]:focus")).toHaveCount(1);
  expect(await milestones()).toBe(total);
  const vertebra = page.getByRole("button", { name: `${title}：待认领` });
  await expect(vertebra).toBeVisible();

  await vertebra.focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText(title);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(vertebra).toBeFocused();

  // Rewind to the very first event: the task did not exist yet.
  await page.locator('footer[aria-label="回放"]').hover();
  const scrub = page.getByLabel("拖动查看历史状态");
  await expect(scrub).toBeEnabled({ timeout: 5_000 });
  await scrub.evaluate((el: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, el.min);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.getByRole("button", { name: "回到现在", exact: true })).toBeEnabled();
  await expect(vertebra).toHaveCount(0);

  await page.getByRole("button", { name: "回到现在", exact: true }).click();
  await expect(vertebra).toBeVisible();
});
