import { expect, test, type Locator, type Page } from "@playwright/test";
import { pick } from "./pick";


const MOCK = "/?loop=mock&tick=200";

async function open(page: Page, url = MOCK) {
  await page.goto(url);
  await expect(page.getByRole("status").first()).toHaveText(/实时/, { timeout: 15_000 });
  await expect(page.getByRole("banner").getByText("演示数据", { exact: true })).toBeVisible();
}

/** Create a card from the top bar; the new card's drawer opens by itself. */
async function createCard(page: Page, title: string, parent?: string): Promise<Locator> {
  await page.getByRole("banner").getByRole("button", { name: "新建任务" }).click();
  const sheet = page.getByRole("dialog", { name: "新建任务" });
  await sheet.getByLabel("标题").fill(title);
  await sheet.getByLabel("描述").fill("e2e：闭环冒烟");
  if (parent) await pick(sheet.getByLabel("上级任务或里程碑"), { label: parent });
  await sheet.getByRole("button", { name: "创建任务", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: title });
  await expect(drawer).toBeVisible();
  if (!new URL(page.url()).searchParams.has("legacy")) {
    await drawer.locator("summary").filter({ hasText: "运行与推荐记录" }).click();
  }
  return drawer;
}

/** By id: a busy member's option reads "Codex（运行中）". */
async function assign(drawer: Locator, member: "Claude" | "Codex", opts: { skipReview?: boolean; hours?: string } = {}) {
  const form = drawer.getByRole("form", { name: "分配任务" });
  await pick(form.getByLabel("负责人"), { value: member === "Claude" ? "claude-member" : "codex-member" });
  if (opts.skipReview) await form.getByLabel("无需审核").check();
  await expect(form.getByLabel("超时（小时）")).toHaveValue("3");
  if (opts.hours) await form.getByLabel("超时（小时）").fill(opts.hours);
  await form.getByRole("button", { name: "分配" }).click();
}

const runRows = (drawer: Locator) => drawer.getByRole("list", { name: "运行记录" }).locator(":scope > li");
const statusField = (drawer: Locator) => drawer.locator("div:has(> dt)").filter({ has: drawer.page().locator("dt", { hasText: /^状态$/ }) }).locator("dd");

test("assign → run → submit → send back → re-run → approve → ticked on the keel", async ({ page }) => {
  await open(page);
  const title = `闭环冒烟 ${Date.now()}`;
  const drawer = await createCard(page, title, "网页闭环");

  await assign(drawer, "Claude");
  // The run row survives submission; the live status may last less than a browser command.
  await expect(runRows(drawer).first()).toContainText("Claude");

  // Submitted: the card waits for review.
  const review = drawer.getByRole("group", { name: "审核", exact: true });
  await expect(review).toBeVisible({ timeout: 10_000 });
  await expect(review).toContainText("已完成");
  await expect(statusField(drawer)).toHaveText("待审核");
  await expect(page.getByRole("group", { name: `${title}，单击或按回车查看详情` })).toContainText("待审核");

  // The secretary points at it once the drawer is out of the way, and leads straight back.
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  const dock = page.getByRole("complementary", { name: "调度助手" });
  await expect(dock).toContainText("待你审核");
  await dock.getByRole("button", { name: "查看审核" }).click();
  await expect(review).toBeVisible();

  // Sending back needs a comment.
  await review.getByRole("button", { name: "退回" }).click();
  await expect(review).toContainText("请填写退回意见");
  await review.getByLabel("审核意见（退回时必填）").fill("补一条边界测试");
  await review.getByRole("button", { name: "退回" }).click();

  // The same member picks it up again with the comment.
  await expect(review).toContainText("补一条边界测试", { timeout: 10_000 });
  await drawer.locator("summary").filter({ hasText: "运行与推荐记录" }).click();
  await expect(runRows(drawer)).toHaveCount(2);

  // The newest run's full output, result block and artifacts are one click away.
  await runRows(drawer).first().getByRole("button").click();
  const detail = drawer.getByLabel("运行详情");
  await expect(detail.getByLabel("完整输出")).toContainText("按审核意见修改：补一条边界测试");
  await expect(detail).toContainText("结果块");
  await expect(detail).toContainText("测试结果");
  await expect(detail.getByRole("heading", { name: "进度" })).toBeVisible();
  // Usage as the CLI reported it: the cost on the row, the breakdown in the detail.
  await expect(runRows(drawer).first().getByLabel(/^用量 /)).toHaveText(/^\$0\.04$/);
  await expect(detail.getByLabel("用量")).toContainText("缓存读 4.8 万");
  await expect(detail.getByLabel("用量")).toContainText("费用 $0.04");

  await review.getByRole("button", { name: "通过" }).click();
  await expect(review).toHaveCount(0);
  await expect(drawer).toContainText("已完成，已释放");
  await expect(statusField(drawer)).toHaveText("已完成");

  // Done only once approved: the keel ticks it.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "路线图", exact: true }).click();
  const bone = page.locator(`[data-state][aria-label^="${title}："]`).first();
  await expect(bone).toHaveAttribute("data-state", "done", { timeout: 10_000 });
});

test("skip review: a submit is a finish", async ({ page }) => {
  await open(page);
  const title = `无需审核 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await assign(drawer, "Codex", { skipReview: true });
  await expect(runRows(drawer).first()).toContainText("Codex");
  await expect(drawer).toContainText("已完成，已释放", { timeout: 10_000 });
  await expect(drawer.getByRole("group", { name: "审核", exact: true })).toHaveCount(0);
  await expect(runRows(drawer).first()).toContainText("已提交");
  // No cost reported: the row falls back to output tokens.
  await expect(runRows(drawer).first().getByLabel(/^用量 /)).toHaveText(/^出 [\d,]+ token$/);
});

test("sending back without a comment is announced, and Esc closes the drawer from outside it", async ({ page }) => {
  await open(page);
  const title = `退回提示 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await assign(drawer, "Claude");
  const review = drawer.getByRole("group", { name: "审核", exact: true });
  await expect(review).toBeVisible({ timeout: 10_000 });

  await review.getByRole("button", { name: "退回" }).click();
  await expect(review.getByRole("alert")).toContainText("请填写退回意见");
  const comment = review.getByLabel("审核意见（退回时必填）");
  await expect(comment).toBeFocused();
  await expect(comment).toHaveAttribute("aria-describedby", /.+/);

  // Focus leaves the drawer (as after clicking the canvas); Esc still closes it.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
});

test("a stuck card moves next to the goal, the goal card counts it and what needs you is counted once", async ({ page }) => {
  await open(page);
  const title = `接口受阻 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await assign(drawer, "Claude");
  await page.keyboard.press("Escape");
  const progress = page.locator(".react-flow__node-intent").getByRole("group", { name: "任务进度" });
  await expect(progress).toContainText(/卡住 1/, { timeout: 15_000 });
  // The count of what needs you lives in one place; the assistant only says something is waiting.
  await expect(page.getByRole("region", { name: "活动记录" }).getByRole("button", { name: "有 1 件事需要你处理，打开调度助手" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "调度助手" }).getByRole("button").first()).toContainText("有事等你处理");
  // Nearest the goal: no other card in the task area sits closer to it (allow the slide to finish).
  await page.waitForTimeout(600);
  const area = (await page.locator('[data-id="territory:tasks"]').boundingBox())!;
  const inArea = (box: { x: number; y: number }) => box.x >= area.x && box.x <= area.x + area.width && box.y >= area.y && box.y <= area.y + area.height;
  const goal = (await page.locator(".react-flow__node-intent").boundingBox())!;
  const distance = (box: { x: number; y: number; width: number; height: number }) =>
    Math.hypot(box.x + box.width / 2 - (goal.x + goal.width / 2), box.y + box.height / 2 - (goal.y + goal.height / 2));
  const stuck = distance((await page.getByRole("group", { name: `${title}，单击或按回车查看详情` }).boundingBox())!);
  const boxes = await page.locator(".react-flow__node-item").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  for (const box of boxes.filter(inArea)) expect(distance(box)).toBeGreaterThanOrEqual(stuck - 1);

  // The card says why, and the member holding it heads the member bar in red.
  const card = page.getByRole("group", { name: `${title}，单击或按回车查看详情` });
  const reason = card.getByText("卡住了：需要先定接口返回体");
  await expect(reason).toBeVisible();
  await expect(card.getByText("卡住了", { exact: true })).toBeVisible();
  const bar = page.locator("section[data-member-bar]");
  await expect(bar.locator("[data-member]").first()).toContainText("卡住了：「" + title + "」");

  // Zoomed all the way out, the reason is still big enough to read.
  await page.getByRole("button", { name: "适配全部" }).click();
  await page.waitForTimeout(800);
  // Height of one line of the text as drawn on screen (the text is set with a 1.375 line height).
  const lineHeight = await reason.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects()[0]!.height;
  });
  expect(lineHeight).toBeGreaterThanOrEqual(12);

  // The list says it the same way.
  await page.getByRole("banner").getByRole("button", { name: "列表" }).click();
  await expect(page.getByText("Claude · 卡住了", { exact: true })).toBeVisible();
  // So does the activity record.
  await page.locator("#activity-toggle").click();
  await expect(page.locator("#keel-ledger")).toContainText(`「${title}」卡住了：需要先定接口返回体`);
});

test("run history that failed to load offers a retry", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const mod = "/src/lib/api.ts";
    const { api } = await import(/* @vite-ignore */ mod);
    const runs = api.runs;
    // Only the drawer's list (by task) fails, until the test lets it through; the store's support probe asks without a task.
    (window as unknown as { failRuns: boolean }).failRuns = true;
    api.runs = (...args: [{ itemId?: string }?]) => {
      if ((window as unknown as { failRuns: boolean }).failRuns && args[0]?.itemId) {
        return Promise.reject(new Error("读取运行记录失败（测试）"));
      }
      return runs(...args);
    };
  });
  const drawer = await createCard(page, `运行记录重试 ${Date.now()}`);
  await expect(drawer).toContainText("读取运行记录失败（测试）");
  await page.evaluate(() => { (window as unknown as { failRuns: boolean }).failRuns = false; });
  await drawer.getByRole("button", { name: "重试", exact: true }).click();
  await expect(drawer).toContainText("暂无运行记录");
  await expect(drawer.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
});

test("a task that keeps failing its acceptance check shows where it stands and why", async ({ page }) => {
  await open(page);
  const title = `验收台阶 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await page.evaluate(async (t) => {
    const mod = "/src/loop/mock-kernel.ts";
    const { mockKernel } = await import(/* @vite-ignore */ mod);
    const kernel = mockKernel as unknown as {
      items: Map<string, { id: string; title: string }>;
      amendPayload(id: string, actor: string, patch: Record<string, unknown>, reason: string): void;
    };
    const item = [...kernel.items.values()].find((i) => i.title === t)!;
    kernel.amendPayload(item.id, "tianqing-secretary", {
      acceptanceLadder: {
        author: "claude-member", failures: 2, current: "claude-member", effort: "max", next: "retry_max",
        attempts: [
          { by: "claude-member", effort: null, reason: "npm test 退出码 1：缺少边界用例", at: new Date().toISOString() },
          { by: "claude-member", effort: "high", reason: "npm test 退出码 1：类型不对", at: new Date().toISOString() },
        ],
      },
    }, "acceptance:failed");
  }, title);
  const note = drawer.getByRole("group", { name: "自动验收没过" });
  await expect(note).toContainText("自动验收已没过 2 次。");
  await expect(note).toContainText("Claude 正在用最深思考重改。");
  await note.getByText("每次没过的原因").click();
  await expect(note).toContainText("第 1 次 · Claude · 平时的深度：npm test 退出码 1：缺少边界用例");
  await expect(note).toContainText("第 2 次 · Claude · 加深思考：npm test 退出码 1：类型不对");
});

test("review guard: reviewing a card that is not awaiting review is a readable 409", async ({ page }) => {
  await open(page, "/?loop=mock&tick=5000");
  const title = `审核守卫 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await assign(drawer, "Claude");
  await expect(drawer.getByRole("status")).toContainText("Claude 运行中");
  // The page only offers review buttons while reviewing, so go behind it, like a stale tab would.
  const result = await page.evaluate(async (t) => {
    // Same URL the app imports, so this is the app's module instance (and its mock kernel).
    const mod = "/src/lib/api.ts";
    const { api, errorText, ApiError } = await import(/* @vite-ignore */ mod);
    const item = (await api.board()).find((i: { title: string }) => i.title === t);
    try {
      await api.review(item.id, "approve");
      return null;
    } catch (err) {
      const e = err instanceof ApiError ? (err as { status: number; code: string | null }) : null;
      return { status: e?.status ?? 0, code: e?.code ?? null, text: errorText(err, "") as string };
    }
  }, title);
  expect(result).toEqual({ status: 409, code: "ITEM_NOT_REVIEWING", text: expect.stringContaining("不在待审核") });
  await expect(drawer.getByRole("status")).toContainText("Claude 运行中");
});

test("only cards a member is working on breathe, each a little after the other; the rest stay still", async ({ page }) => {
  await open(page, "/?loop=mock&tick=5000");
  const stamp = Date.now();
  let drawer = await createCard(page, `呼吸一 ${stamp}`);
  await assign(drawer, "Claude");
  await expect(drawer.getByRole("status")).toContainText("Claude 运行中");
  drawer = await createCard(page, `呼吸二 ${stamp}`);
  await assign(drawer, "Codex");
  await expect(drawer.getByRole("status")).toContainText("Codex 运行中");
  await page.keyboard.press("Escape");

  const glows = page.locator(".react-flow__node-item [data-working]");
  await expect(glows).toHaveCount(2);
  const motion = await page.evaluate(() => {
    const cards = [...document.querySelectorAll(".react-flow__node-item")];
    const moving = (card: Element) =>
      [card, ...card.querySelectorAll("*")].filter((el) => getComputedStyle(el).animationName !== "none" && getComputedStyle(el).animationPlayState === "running");
    return {
      glows: [...document.querySelectorAll(".react-flow__node-item [data-working]")].map((el) => ({ name: getComputedStyle(el).animationName, delay: getComputedStyle(el).animationDelay })),
      stillCardsMoving: cards.filter((card) => !card.querySelector("[data-working]")).flatMap(moving).length,
    };
  });
  expect(motion.glows.map((g) => g.name)).toEqual(["keel-work", "keel-work"]);
  expect(new Set(motion.glows.map((g) => g.delay)).size).toBe(2);
  expect(motion.stillCardsMoving).toBe(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await glows.first().evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
});

test("a kernel without the loop routes: controls grey out with a hint, nothing breaks", async ({ page }) => {
  await open(page, "/?loop=mock&legacy=1");
  // Creating still works (existing route); the drawer then says the loop is not there yet.
  const drawer = await createCard(page, `旧内核 ${Date.now()}`);
  await expect(drawer).toContainText("任务分配、审核和运行记录暂不可用");
  await expect(drawer.getByRole("button", { name: "分配" })).toBeDisabled();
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

  // Cancelling asks first; backing out leaves the run alone.
  await drawer.getByRole("button", { name: "取消运行" }).click();
  const confirm = page.getByRole("alertdialog", { name: "要取消这次运行吗？" });
  await expect(confirm.getByRole("button", { name: "继续运行" })).toBeFocused();
  await confirm.getByRole("button", { name: "继续运行" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(drawer.getByRole("status")).toContainText("Codex 排队中");
  await drawer.getByRole("button", { name: "取消运行" }).click();
  await confirm.getByRole("button", { name: "取消运行" }).click();
  await expect(runRows(drawer).first()).toContainText("已取消");
  const again = drawer.getByRole("form", { name: "分配任务" });
  await expect(again).toContainText("重新分配");
  // The per-card timeout is kept on the card and shown again.
  await expect(again.getByLabel("超时（小时）")).toHaveValue("1.5");

  // Back to the first card through the list view, and stop it too.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await page.getByRole("region", { name: /^任务/ }).getByRole("button", { name: new RegExp(first) }).click();
  drawer = page.getByRole("dialog", { name: first });
  await drawer.locator("summary").filter({ hasText: "运行与推荐记录" }).click();
  await drawer.getByRole("button", { name: "取消运行" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "取消运行" }).click();
  await expect(runRows(drawer).first()).toContainText("已取消");
  await expect(drawer.getByRole("status")).toHaveCount(0);
});

test("two cards changing the same file float their files and warn before merging", async ({ page }) => {
  await open(page);
  const first = `撞车甲 ${Date.now()}`;
  const second = `撞车乙 ${Date.now()}`;
  const a = await createCard(page, first);
  await assign(a, "Claude");
  await page.keyboard.press("Escape");
  const b = await createCard(page, second);
  await assign(b, "Codex");

  // Both cards changed the shared file: the drawer says which card and which file, and leads there.
  const clash = b.getByRole("group", { name: "可能撞车" });
  await expect(clash).toContainText(`和「${first}」都改了 apps/web/src/lib/api.ts`, { timeout: 10_000 });

  // The changed-file list marks the shared file and opens its changes.
  await b.locator("summary").filter({ hasText: "改动的文件" }).click();
  const files = b.getByRole("list", { name: "改动的文件" });
  await expect(files).toContainText("别的卡也改了");
  await files.getByRole("button", { name: /apps\/web\/src\/lib\/api\.ts/ }).click();
  await expect(b.locator("pre")).toContainText("+export const timeoutMs = 8000;");

  // On the canvas the other card keeps the shared file as an orange bubble after its run.
  await clash.getByRole("button", { name: "打开那张卡" }).click();
  await expect(page.getByRole("dialog", { name: first })).toBeVisible();
  await page.keyboard.press("Escape");
  const card = page.getByRole("group", { name: `${first}，单击或按回车查看详情` });
  await expect(card.getByRole("list", { name: "正在改的文件，橙色的别的卡也改了" })).toContainText("api.ts");
});
