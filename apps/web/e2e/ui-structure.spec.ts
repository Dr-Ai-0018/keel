import { expect, test } from "@playwright/test";

test("shared activity and assistant stay available across views", async ({ page }) => {
  await page.goto("/?loop=mock");
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  for (const view of ["画布", "路线图", "列表"]) {
    await page.getByRole("button", { name: view, exact: true }).click();
    await expect(page.getByRole("complementary", { name: "调度助手", exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "活动记录", exact: true })).toHaveCount(1);
  }
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByRole("button", { name: "适配全部", exact: true })).toHaveCount(1);
});

test("member activity stays filtered across views", async ({ page }) => {
  await page.goto("/?loop=mock");
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await page.getByRole("button", { name: /Codex/ }).click();
  await expect(page.getByRole("dialog").getByText("价格档位")).toBeVisible();
  await expect(page.getByRole("dialog").getByText("2 · 中等")).toBeVisible();
  await page.getByRole("button", { name: "在时间线中查看此成员" }).click();
  await expect(page.locator("#keel-ledger")).toBeVisible();
  await page.getByRole("button", { name: "路线图", exact: true }).click();
  await expect(page.getByRole("button", { name: /Codex · 清除筛选/ })).toBeVisible();
  await expect(page.locator("#activity-toggle")).toHaveAttribute("aria-expanded", "true");
});

test("task details start with actions and link recent activity to the filtered timeline", async ({ page }) => {
  await page.goto("/?loop=mock");
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  await page.getByRole("button", { name: "新建任务", exact: true }).click();
  await page.getByLabel("标题", { exact: true }).fill("筛选活动测试");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "筛选活动测试" });
  await expect(drawer.getByRole("form", { name: "分配任务" })).toBeVisible();
  await expect(drawer.locator("details[open]")).toHaveCount(0);
  await expect(drawer.locator("summary").filter({ hasText: "工作副本" })).toHaveCount(0);
  await drawer.locator("summary").filter({ hasText: "自动化设置" }).click();
  await expect(drawer.getByLabel("审核方式")).toBeVisible();
  await drawer.getByRole("button", { name: "在时间线中查看此任务" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator("#activity-toggle")).toBeFocused();
  await expect(page.locator("#keel-ledger")).toBeVisible();
  await expect(page.getByRole("button", { name: /筛选活动测试 · 清除筛选/ })).toBeVisible();
  await page.getByRole("button", { name: /清除筛选/ }).click();
  await expect(page.getByRole("button", { name: /清除筛选/ })).toHaveCount(0);
});
