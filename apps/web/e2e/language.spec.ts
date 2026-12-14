import { expect, test, type Page } from "@playwright/test";

const sampleContent = [
  "任务协作演示", "演示任务分配、运行、提交和审核。移除地址参数 ?loop=mock 可返回项目。",
  "网页闭环", "真实演练", "接口草案", "定义任务分配和审核接口。",
  "运行记录面板", "在任务详情中查看运行记录、输出和产出。",
  "验证成员任务执行", "运行成员并查看任务执行结果。",
];

async function expectEnglish(page: Page) {
  const labels = await page.locator("[aria-label], [title], [placeholder], [aria-valuetext], [alt]").evaluateAll((elements) =>
    elements.flatMap((element) => ["aria-label", "title", "placeholder", "aria-valuetext", "alt"].map((attr) => element.getAttribute(attr))),
  );
  const text = [await page.title(), await page.locator("body").innerText(), ...labels].join("\n");
  const ui = sampleContent.reduce((rest, value) => rest.replaceAll(value, ""), text);
  // The language switch names Chinese in Chinese, as language pickers do.
  const switchLabels = ["中", "中文"];
  expect(ui.split("\n").filter((line) => /\p{Script=Han}/u.test(line) && !switchLabels.includes(line.trim()))).toEqual([]);
}

test("switching to English updates the workspace and persists across reloads", async ({ page }) => {
  await page.goto("/?loop=mock");
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  await page.getByRole("group", { name: "界面语言" }).getByRole("button", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  await expect(page.getByRole("group", { name: /运行记录面板, click or press Enter for details/ })).toBeAttached();
  await expect(page.getByRole("button", { name: "Activity", exact: true })).toBeVisible();
  await expectEnglish(page);
  await page.getByRole("button", { name: "Roadmap", exact: true }).click();
  await expect(page.getByRole("region", { name: "Roadmap: tasks" })).toBeVisible();
  await expectEnglish(page);
  await page.getByRole("button", { name: "Illustration", exact: true }).click();
  await expect(page.getByRole("img", { name: /Illustrated roadmap/ })).toBeVisible();
  await expectEnglish(page);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Members" })).toBeVisible();
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await expectEnglish(page);
  await page.getByRole("button", { name: /网页闭环/ }).first().click();
  await expect(page.getByRole("dialog", { name: "网页闭环" })).toBeVisible();
  await expectEnglish(page);
  await page.reload();
  await expect(page.getByRole("status").first()).toHaveText("Live");
  await expectEnglish(page);
  await page.getByRole("group", { name: "Language" }).getByRole("button", { name: "中文" }).click();
  await expect(page.getByRole("button", { name: "活动记录", exact: true })).toBeVisible();
});

test.describe("browser preference", () => {
  test.use({ locale: "en-GB", viewport: { width: 390, height: 844 } });
  test("the page opens in Chinese even in an English browser, and the choice sticks", async ({ page }) => {
    await page.goto("/?loop=mock");
    await expect(page.getByRole("heading", { name: "成员" })).toBeVisible();
    // On a phone the bar is one row: language, budget and the other actions sit under "More".
    const header = page.getByRole("banner");
    expect((await header.boundingBox())?.height).toBeLessThanOrEqual(56);
    await header.getByRole("button", { name: "更多" }).click();
    await page.getByRole("menuitem", { name: "切换到英文" }).click();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Members" })).toBeVisible();
    await expectEnglish(page);
    await header.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Switch to Chinese" }).click();
    await page.reload();
    await expect(page.getByRole("button", { name: "列表", exact: true })).toHaveAttribute("aria-pressed", "true");
    // The assistant starts folded so it does not cover the list.
    await expect(page.getByRole("complementary", { name: "调度助手" }).getByRole("button").first()).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "画布", exact: true }).click();
    await expect(page.locator(".react-flow__minimap")).toHaveCount(0);
  });
});
