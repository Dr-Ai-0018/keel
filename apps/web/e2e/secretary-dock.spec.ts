import { expect, test, type Page } from "@playwright/test";

const APPROVALS = ["导出运行记录", "成员列表排序", "路线图键盘缩放"];

/** Adds three subtasks waiting for approval to whatever the demo board holds. */
async function withWaitingSubtasks(page: Page) {
  await page.route("**/api/board", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const sample = data.items.find((item: { zone: string }) => item.zone === "tasks");
    APPROVALS.forEach((title, index) => {
      data.items.push({ ...sample, id: `waiting-${index}`, title, owner: null, ownerState: null, status: "active", payload: { needsApproval: true } });
    });
    await route.fulfill({ response, json: data });
  });
}

test("the assistant lists what waits on you one line each, grouped by kind, and its header agrees with the list", async ({ page }) => {
  await withWaitingSubtasks(page);
  await page.goto("/");
  const dock = page.getByRole("complementary", { name: "调度助手" });
  const header = dock.getByRole("button").first();
  // The header counts the same things the list shows, and no longer talks about running members when none are.
  // Something waiting unfolds the dock on its own.
  await expect(header).toContainText(/\d+ 件等你处理/);
  await expect(header).toHaveAttribute("aria-expanded", "true");
  const status = await header.textContent();
  const shown = Number(/(\d+) 件等你处理/.exec(status ?? "")?.[1]);
  expect(shown).toBeGreaterThanOrEqual(APPROVALS.length);
  expect(status).not.toContain("名成员在运行");

  const group = dock.getByRole("button", { name: /^子任务待你确认，\d+ 件，收起$/ });
  await expect(group).toBeVisible();
  for (const title of APPROVALS) await expect(dock.getByRole("button", { name: `查看并确认：${title}` })).toBeVisible();
  // One line per entry, no solid button on each.
  const row = dock.getByRole("button", { name: `查看并确认：${APPROVALS[0]}` });
  expect((await row.boundingBox())!.height).toBeLessThan(44);
  await expect(dock.locator(".btn-primary")).toHaveCount(0);

  await group.click();
  await expect(dock.getByRole("button", { name: `查看并确认：${APPROVALS[0]}` })).toHaveCount(0);
  await dock.getByRole("button", { name: /^子任务待你确认，\d+ 件，展开$/ }).click();
  await row.click();
  await expect(page.getByRole("dialog", { name: APPROVALS[0] })).toBeVisible();

  await page.keyboard.press("Escape");
  await page.getByRole("group", { name: "界面语言" }).getByRole("button", { name: "English" }).click();
  const dockEn = page.getByRole("complementary", { name: "Scheduling assistant" });
  await expect(dockEn.getByRole("button").first()).toContainText(/\d+ waiting on you/);
  await expect(dockEn.getByRole("button").first()).not.toContainText("Active members");
  await expect(dockEn.getByRole("button", { name: /^Subtask approval required, \d+ items, collapse$/i })).toBeVisible();
  // A board refresh still on its way must not fail the test as the page closes.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
