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

test("the member panel explains a login pause in both languages", async ({ page }) => {
  await page.route("**/api/agents", async route => {
    const response = await route.fetch();
    const data = await response.json();
    for (const agent of data.agents) agent.unavailable = { reason: "login", until: Date.now() + 60_000 };
    await route.fulfill({ response, json: data });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await page.getByRole("button", { name: /Codex/ }).first().click();
  await expect(page.getByRole("dialog")).toContainText("暂时不可用：请在终端登录");
  await page.keyboard.press("Escape");
  await page.getByRole("group", { name: "界面语言" }).getByRole("button", { name: "English" }).click();
  await page.getByRole("button", { name: /Codex/ }).first().click();
  await expect(page.getByRole("dialog")).toContainText("Temporarily unavailable: sign in");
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

test("a first load that fails says so and recovers on its own", async ({ page }) => {
  await page.route("**/api/board", route => route.fulfill({ status: 500, json: { error: "board unavailable" } }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "项目数据没能加载出来" })).toBeVisible();
  await expect(page.getByRole("button", { name: "刷新页面", exact: true })).toBeVisible();
  await page.unroute("**/api/board");
  await expect(page.getByRole("heading", { name: "项目数据没能加载出来" })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole("button", { name: "适配全部", exact: true })).toHaveCount(1);
});
