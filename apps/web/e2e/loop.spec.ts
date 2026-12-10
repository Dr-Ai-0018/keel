import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The core loop end to end, against the in-page mock kernel (`?loop=mock`).
 * The mock follows docs/plans/keel-core-loop.md §12; a fast tick keeps each run to about a second.
 */
const MOCK = "/?loop=mock&tick=200";

async function open(page: Page, url = MOCK) {
  await page.goto(url);
  await expect(page.getByRole("status").first()).toHaveText(/实时/, { timeout: 15_000 });
  await expect(page.getByText("模拟内核", { exact: true })).toBeVisible();
}

/** Create a card from the top bar; the new card's drawer opens by itself. */
async function createCard(page: Page, title: string, parent?: string): Promise<Locator> {
  await page.getByRole("banner").getByRole("button", { name: "建卡" }).click();
  const sheet = page.getByRole("dialog", { name: "建一张卡" });
  await sheet.getByLabel("标题").fill(title);
  await sheet.getByLabel("描述").fill("e2e：闭环冒烟");
  if (parent) await sheet.getByLabel("挂在哪").selectOption({ label: parent });
  await sheet.getByRole("button", { name: "建卡", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: title });
  await expect(drawer).toBeVisible();
  return drawer;
}

/** By id: a busy member's option reads "Codex（运行中）". */
async function assign(drawer: Locator, member: "Claude" | "Codex", opts: { skipReview?: boolean; hours?: string } = {}) {
  const form = drawer.getByRole("form", { name: "点名派活" });
  await form.getByLabel("派给").selectOption(member === "Claude" ? "claude-member" : "codex-member");
  if (opts.skipReview) await form.getByLabel("免复核").check();
  await expect(form.getByLabel("超时（小时）")).toHaveValue("3");
  if (opts.hours) await form.getByLabel("超时（小时）").fill(opts.hours);
  await form.getByRole("button", { name: "派活" }).click();
}

const runRows = (drawer: Locator) => drawer.getByRole("list", { name: "运行记录" }).locator(":scope > li");
const statusField = (drawer: Locator) => drawer.locator("div:has(> dt)").filter({ has: drawer.page().locator("dt", { hasText: /^状态$/ }) }).locator("dd");

test("assign → run → submit → send back → re-run → approve → ticked on the keel", async ({ page }) => {
  await open(page);
  const title = `闭环冒烟 ${Date.now()}`;
  const drawer = await createCard(page, title, "P2 网页闭环");

  await assign(drawer, "Claude");
  await expect(drawer.getByRole("status")).toContainText("Claude 运行中");
  await expect(drawer.getByRole("status")).toContainText("›");

  // Submitted: the card waits for review.
  const review = drawer.getByRole("group", { name: "复核" });
  await expect(review).toBeVisible({ timeout: 10_000 });
  await expect(review).toContainText("做完了");
  await expect(statusField(drawer)).toHaveText("待复核");
  await expect(page.getByRole("group", { name: `${title}，按回车查看详情` })).toContainText("待复核");

  // The secretary points at it once the drawer is out of the way, and leads straight back.
  await page.keyboard.press("Escape");
  const dock = page.getByRole("complementary", { name: "天晴小秘书" });
  await expect(dock).toContainText("待你复核");
  await dock.getByRole("button", { name: "去复核" }).click();
  await expect(review).toBeVisible();

  // Sending back needs a comment.
  await review.getByRole("button", { name: "打回" }).click();
  await expect(review).toContainText("打回要写上意见");
  await review.getByLabel("意见（打回时必填）").fill("补一条边界测试");
  await review.getByRole("button", { name: "打回" }).click();

  // The same member picks it up again with the comment.
  await expect(drawer.getByRole("status")).toContainText("Claude 运行中");
  await expect(runRows(drawer)).toHaveCount(2);
  await expect(review).toBeVisible({ timeout: 10_000 });
  await expect(review).toContainText("补一条边界测试");

  // The newest run's full output, result block and artifacts are one click away.
  await runRows(drawer).first().getByRole("button").click();
  const detail = drawer.getByLabel("运行详情");
  await expect(detail.getByLabel("完整输出")).toContainText("按复核意见修改：补一条边界测试");
  await expect(detail).toContainText("结果块");
  await expect(detail).toContainText("测试结果");
  await expect(detail.getByRole("heading", { name: "进度" })).toBeVisible();

  await review.getByRole("button", { name: "通过" }).click();
  await expect(review).toHaveCount(0);
  await expect(drawer).toContainText("已完成，已释放");
  await expect(statusField(drawer)).toHaveText("已完成");

  // Done only once approved: the keel ticks it.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "龙骨", exact: true }).click();
  const bone = page.locator(`[data-state][aria-label^="${title}："]`).first();
  await expect(bone).toHaveAttribute("data-state", "done", { timeout: 10_000 });
});

test("skip review: a submit is a finish", async ({ page }) => {
  await open(page);
  const title = `免复核 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await assign(drawer, "Codex", { skipReview: true });
  await expect(drawer.getByRole("status")).toContainText("Codex 运行中");
  await expect(drawer).toContainText("已完成，已释放", { timeout: 10_000 });
  await expect(drawer.getByRole("group", { name: "复核" })).toHaveCount(0);
  await expect(runRows(drawer).first()).toContainText("已提交");
});

test("a kernel without the loop routes: controls grey out with a hint, nothing breaks", async ({ page }) => {
  await open(page, "/?loop=mock&legacy=1");
  // Creating still works (existing route); the drawer then says the loop is not there yet.
  const drawer = await createCard(page, `旧内核 ${Date.now()}`);
  await expect(drawer).toContainText("内核尚未支持");
  await expect(drawer.getByRole("button", { name: "派活" })).toBeDisabled();
  await expect(drawer.getByRole("list", { name: "运行记录" })).toHaveCount(0);
});

test("cancel: a queued run and a running one both stop, the card stays claimed", async ({ page }) => {
  // Long steps so both runs are still going when we cancel.
  await open(page, "/?loop=mock&tick=5000");

  const first = `取消一 ${Date.now()}`;
  let drawer = await createCard(page, first);
  await assign(drawer, "Codex");
  await expect(drawer.getByRole("status")).toContainText("Codex 运行中");

  const second = `取消二 ${Date.now()}`;
  drawer = await createCard(page, second);
  await assign(drawer, "Codex", { hours: "1.5" });
  await expect(drawer.getByRole("status")).toContainText("Codex 排队中");

  await drawer.getByRole("button", { name: "取消运行" }).click();
  await expect(runRows(drawer).first()).toContainText("已取消");
  const again = drawer.getByRole("form", { name: "点名派活" });
  await expect(again).toContainText("重新派活");
  // The per-card timeout is kept on the card and shown again.
  await expect(again.getByLabel("超时（小时）")).toHaveValue("1.5");

  // Back to the first card through the list view, and stop it too.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(first) }).click();
  drawer = page.getByRole("dialog", { name: first });
  await drawer.getByRole("button", { name: "取消运行" }).click();
  await expect(runRows(drawer).first()).toContainText("已取消");
  await expect(drawer.getByRole("status")).toHaveCount(0);
});
