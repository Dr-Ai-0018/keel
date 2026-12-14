import { expect, type Locator } from "@playwright/test";

/** Choose from one of the page's drop-downs: open it, click the option, wait for the list to close. */
export async function pick(field: Locator, choice: { label: string } | { value: string }) {
  await field.click();
  const list = field.page().getByRole("listbox");
  await expect(list).toBeVisible();
  const option =
    "label" in choice ? list.getByRole("option", { name: choice.label, exact: true }) : list.locator(`[role="option"][data-value="${choice.value}"]`);
  await option.click();
  await expect(list).toBeHidden();
}
