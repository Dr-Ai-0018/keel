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
