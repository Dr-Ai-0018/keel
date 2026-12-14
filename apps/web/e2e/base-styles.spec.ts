import { expect, test } from "@playwright/test";

// Playwright's headless Chromium hides scrollbars; show them so their width can be measured.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("scrollbars, check boxes, drop-downs and number fields use the page's own look", async ({ page }) => {
  await page.goto("/?loop=mock");
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  await page.getByRole("button", { name: /预算/ }).first().click();
  const sheet = page.getByRole("dialog", { name: "自治与预算" });
  await expect(sheet).toBeVisible();

  const look = await sheet.evaluate((root) => {
    const style = (selector: string) => getComputedStyle(root.querySelector(selector)!);
    const body = root.querySelector<HTMLElement>(".overflow-y-auto")!;
    // Make the body short enough to scroll whatever the window height.
    body.style.flex = "none";
    body.style.height = "120px";
    return {
      scrollbar: body.offsetWidth - body.clientWidth,
      checkbox: style('input[type="checkbox"]').appearance,
      select: style("select").appearance,
      number: style('input[type="number"]').appearance,
    };
  });
  expect(look.scrollbar).toBeGreaterThan(0);
  expect(look.scrollbar).toBeLessThanOrEqual(10);
  expect(look.checkbox).toBe("none");
  expect(look.select).toBe("none");
  expect(look.number).toBe("textfield");
});

test("no browser hint boxes are left: every hover hint is the page's own, zoom buttons included", async ({ page }) => {
  const titled = () => page.evaluate(() => [...document.querySelectorAll("[title]")].map((el) => `${el.tagName}: ${el.getAttribute("title")}`));
  await page.goto("/");
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  expect(await titled()).toEqual([]);

  const zoomIn = page.getByRole("button", { name: "放大", exact: true });
  await zoomIn.hover();
  await expect(page.locator("[data-tip]")).toHaveText("放大");
  await page.getByRole("button", { name: /预算/ }).first().hover();
  await expect(page.locator("[data-tip]")).toContainText("自治与预算");

  // The settings name who makes the suggestions, never a member id.
  await page.getByRole("button", { name: /预算/ }).first().click();
  const sheet = page.getByRole("dialog", { name: "自治与预算" });
  await expect(sheet).toContainText("Token 用量");
  await expect(sheet).not.toContainText("pi-secretary");
  expect(await titled()).toEqual([]);
  await page.keyboard.press("Escape");

  // A task drawer with its run history, then the roadmap and the list.
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await page.getByRole("main").getByRole("button").filter({ hasText: "读写脉冲" }).first().click();
  await expect(page.getByRole("dialog", { name: "读写脉冲" })).toBeVisible();
  for (const summary of await page.getByRole("dialog").locator("summary").all()) await summary.click();
  expect(await titled()).toEqual([]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "路线图", exact: true }).click();
  await expect(page.locator("[data-node]").first()).toBeVisible();
  expect(await titled()).toEqual([]);
});

test("resetting the layout asks first only when cards were moved by hand, and icon buttons show the page's own hint", async ({ page }) => {
  await page.goto("/?loop=mock");
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  const reset = page.getByRole("button", { name: "恢复自动布局", exact: true });
  await expect(reset).not.toHaveAttribute("title");
  await reset.hover();
  await expect(page.locator("[data-tip]")).toHaveText("恢复自动布局");

  // Nothing moved: nothing to lose, so no question.
  await reset.click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem("keel.layout.v1", JSON.stringify({ moved: { x: 10, y: 10 } })));
  await page.reload();
  await expect(page.getByRole("status").first()).toHaveText(/实时/);
  await reset.click();
  const confirm = page.getByRole("alertdialog", { name: "要恢复自动布局吗？" });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("keel.layout.v1"))).toContain("moved");

  await reset.click();
  await confirm.getByRole("button", { name: "恢复自动布局" }).click();
  await expect(confirm).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("keel.layout.v1"))).toBe("{}");
});
