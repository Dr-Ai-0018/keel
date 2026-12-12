import { expect, test } from "@playwright/test";

test.use({ baseURL: "http://127.0.0.1:5175" });

test("空项目可以设置和修改目标、创建任务并在刷新后查看", async ({ page, request }) => {
  expect(await (await request.get("/api/health")).json()).toMatchObject({ ok: true, demo: false });
  expect(await (await request.get("/api/board")).json()).toEqual({ items: [] });
  await page.goto("/");
  const header = page.getByRole("banner");
  const empty = page.getByRole("region", { name: "项目还没有内容" });
  for (const view of ["画布", "路线图", "列表"]) {
    await header.getByRole("button", { name: view, exact: true }).click();
    await expect(empty).toBeVisible();
    await expect(header.getByText("演示数据")).toHaveCount(0);
    await expect(empty.getByRole("button", { name: "设置项目目标" })).toBeVisible();
    await expect(empty.getByRole("button", { name: "新建任务" })).toBeVisible();
  }
  await empty.getByRole("button", { name: "新建任务" }).click();
  await page.getByRole("dialog", { name: "新建任务" }).getByRole("button", { name: "取消" }).click();

  await empty.getByRole("button", { name: "设置项目目标" }).click();
  const goal = page.getByRole("dialog", { name: /项目目标/ });
  await goal.getByLabel("目标标题").fill("   ");
  await expect(goal.getByRole("button", { name: "保存目标" })).toBeDisabled();
  await goal.getByLabel("目标标题").fill("整理调研资料");
  await goal.getByLabel("目标说明").fill("按主题归档");
  await goal.getByRole("button", { name: "保存目标" }).click();
  await expect(empty).toBeHidden();
  await expect(header).toContainText("整理调研资料");

  await header.getByRole("button", { name: "修改项目目标" }).click();
  await expect(goal.getByLabel("目标说明")).toHaveValue("按主题归档");
  await goal.getByLabel("目标标题").fill("编写调研报告");
  await goal.getByRole("button", { name: "保存目标" }).click();
  await expect(header).toContainText("编写调研报告");
  await header.getByRole("button", { name: "新建任务" }).click();
  const task = page.getByRole("dialog", { name: "新建任务" });
  await task.getByLabel("标题").fill("核对参考文献");
  await task.getByLabel("关键任务").check();
  await task.getByLabel("允许改动的路径").fill(" docs/ \n\nnotes/**/*.md");
  await task.getByRole("button", { name: "创建任务" }).click();
  const drawer = page.getByRole("dialog", { name: "核对参考文献" });
  await drawer.locator("summary").filter({ hasText: "自动化设置" }).click();
  await expect(drawer.getByLabel("关键任务")).toBeChecked();
  await drawer.getByLabel("关键任务").click();
  await expect(drawer.getByLabel("关键任务")).not.toBeChecked();
  const paths = drawer.getByLabel("允许改动的路径");
  await expect(paths).toHaveValue("docs/\nnotes/**/*.md");
  await paths.fill("references/*.md");
  const savePaths = drawer.getByRole("button", { name: "保存改动范围" });
  await savePaths.click();
  await expect(savePaths).toBeHidden();
  const tasks = await (await request.get("/api/board?zone=tasks")).json();
  expect(tasks.items[0].payload.critical).toBe(false);
  expect(tasks.items[0].payload.allowedPaths).toEqual(["references/*.md"]);
  await paths.clear();
  await savePaths.click();
  await expect(savePaths).toBeHidden();
  expect((await (await request.get("/api/board?zone=tasks")).json()).items[0].payload.allowedPaths).toEqual([]);

  await page.reload();
  await expect(page.getByRole("group", { name: /核对参考文献/ })).toBeVisible();
  await header.getByRole("button", { name: "列表", exact: true }).click();
  await expect(page.getByRole("heading", { name: "编写调研报告" })).toBeVisible();
  await expect(page.getByText("按主题归档", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /核对参考文献/ }).first()).toBeVisible();
  expect(await (await request.get("/api/board?zone=intent&status=active")).json()).toEqual({
    items: [expect.objectContaining({ title: "编写调研报告", summary: "按主题归档" })],
  });
});
