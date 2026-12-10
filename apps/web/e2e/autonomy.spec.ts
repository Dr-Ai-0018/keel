import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * M6a autonomy and M6b worktrees on the web, against the in-page mock kernel (`?loop=mock`).
 * The mock follows docs/plans/keel-m6-autonomy-exp.md §3–4 and §8; titles pick its scripts
 * (「互审打回」「互审升级」「冲突」), see src/loop/mock-kernel.ts.
 */
const MOCK = "/?loop=mock&tick=300";

async function open(page: Page, url = MOCK) {
  await page.goto(url);
  await expect(page.getByRole("status").first()).toHaveText(/实时/, { timeout: 15_000 });
  await expect(page.getByText("模拟内核", { exact: true })).toBeVisible();
}

async function createCard(page: Page, title: string, opts: { summary?: string; selfClaim?: boolean; review?: "用户复核" | "成员互审" | "免复核" } = {}): Promise<Locator> {
  await page.getByRole("banner").getByRole("button", { name: "建卡" }).click();
  const sheet = page.getByRole("dialog", { name: "建一张卡" });
  await sheet.getByLabel("标题").fill(title);
  await sheet.getByLabel("描述").fill(opts.summary ?? "e2e：自治");
  if (opts.selfClaim) await sheet.getByLabel("允许成员自己领").check();
  if (opts.review) await sheet.getByLabel("复核方式").selectOption({ label: opts.review });
  await sheet.getByRole("button", { name: "建卡", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: title });
  await expect(drawer).toBeVisible();
  return drawer;
}

/** The top-bar pill opens the settings sheet. */
async function openSettings(page: Page): Promise<Locator> {
  await page.getByRole("banner").getByRole("button", { name: /打开自治与预算/ }).click();
  const sheet = page.getByRole("dialog", { name: "自治与预算" });
  await expect(sheet).toBeVisible();
  return sheet;
}

async function saveSettings(page: Page, sheet: Locator) {
  await sheet.getByRole("button", { name: "保存" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: /已保存/ }).first()).toBeVisible();
  await sheet.getByRole("button", { name: "关闭", exact: true }).first().click();
}

const runRows = (drawer: Locator) => drawer.getByRole("list", { name: "运行记录" }).locator(":scope > li");

test("recommendation: top three with reasons from the secretary brain; a click picks the member, then assign", async ({ page }) => {
  await open(page);
  const title = `写测试 ${Date.now()}`;
  const drawer = await createCard(page, title, { summary: "给解析器补单测" });
  const form = drawer.getByRole("form", { name: "点名派活" });
  const rec = form.getByRole("group", { name: "秘书推荐" });

  // The brain thinks for a while; the form works meanwhile.
  await expect(rec).toContainText("秘书大脑在挑人");
  await expect(form.getByRole("button", { name: "派活" })).toBeEnabled();

  const candidates = rec.getByRole("list", { name: "推荐候选" }).getByRole("listitem");
  await expect(candidates).toHaveCount(3);
  await expect(rec).toContainText("秘书大脑（Pi 秘书大脑）");
  // A testing card: the brain puts Codex first, with a score and a reason, and the form follows it.
  await expect(candidates.first()).toContainText("Codex");
  await expect(candidates.first()).toContainText("0.86");
  await expect(candidates.first()).toContainText("写测试最稳");
  await expect(form.getByLabel("派给")).toHaveValue("codex-member");

  // A click on another candidate selects that member.
  await rec.getByRole("button", { name: /^选 DeepSeek/ }).click();
  await expect(form.getByLabel("派给")).toHaveValue("dsh-member");
  await expect(rec.getByRole("button", { name: /^选 DeepSeek/ })).toHaveAttribute("aria-pressed", "true");

  await form.getByRole("button", { name: "派活" }).click();
  await expect(drawer.getByRole("status")).toContainText("DeepSeek 运行中");
  // The recommendation stays on the card, apart from the member runs.
  await expect(drawer.getByRole("list", { name: "推荐记录" })).toContainText("秘书大脑");
  await expect(runRows(drawer).first().getByLabel("用途：干活")).toBeVisible();
});

test("recommendation: brain failure falls back to rule scoring with a Chinese reason; a slow brain never blocks assigning", async ({ page }) => {
  await open(page, `${MOCK}&brain=fail`);
  let drawer = await createCard(page, `规则兜底 ${Date.now()}`);
  let rec = drawer.getByRole("group", { name: "秘书推荐" });
  await expect(rec).toContainText("规则打分");
  await expect(rec).toContainText("秘书大脑超时没回话，先按规则打分");
  await expect(rec).toContainText("当前空闲");
  await expect(rec).not.toContainText("timed out");

  await open(page, `${MOCK}&brain=slow`);
  drawer = await createCard(page, `慢大脑 ${Date.now()}`);
  rec = drawer.getByRole("group", { name: "秘书推荐" });
  await expect(rec).toContainText("本地模型可能要几十秒");
  // Don't wait: ask for the rule ranking, or just assign by hand.
  await rec.getByRole("button", { name: "先看规则打分" }).click();
  await expect(rec).toContainText("规则打分");
  await drawer.getByRole("form", { name: "点名派活" }).getByLabel("派给").selectOption("claude-member");
  await drawer.getByRole("button", { name: "派活" }).click();
  await expect(drawer.getByRole("status")).toContainText("Claude 运行中");
});

test("self-claim + peer review: a member takes the card, a peer sends it back, the redo passes, the branch merges", async ({ page }) => {
  await open(page, "/?loop=mock&tick=400");

  // Autonomy is off until the human turns it on.
  let sheet = await openSettings(page);
  await sheet.getByLabel(/开启自治/).check();
  await saveSettings(page, sheet);
  await expect(page.getByRole("banner").getByRole("button", { name: /自治已开/ })).toBeVisible();

  const title = `互审打回 写代码 ${Date.now()}`;
  const drawer = await createCard(page, title, { selfClaim: true, review: "成员互审" });

  // Members are offered the card; Claude (代码) takes it, the others are too late.
  const claim = drawer.getByLabel("自领");
  await expect(claim).toContainText("Claude 自己领了这张卡：代码是我擅长的", { timeout: 10_000 });
  await expect(claim).toContainText("也想领，但 Claude 先领了");
  // The canvas card says so too.
  await expect(page.getByRole("group", { name: `${title}，按回车查看详情` })).toContainText("自领");

  // Codex reviews (a different harness), sends it back once…
  await expect(drawer.getByRole("status")).toContainText("Codex 正在复核 Claude 的提交", { timeout: 10_000 });
  const reviews = drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="review"]');
  await expect(reviews.last().getByLabel("复核结论")).toContainText("Codex 复核：打回（第 1 次）", { timeout: 10_000 });
  await expect(reviews.last().getByLabel("复核结论")).toContainText("空输入没有测试");
  // …Claude redoes it with the comment, and the second review passes.
  await expect(drawer).toContainText("已完成，已释放", { timeout: 15_000 });
  await expect(reviews).toHaveCount(2);
  await expect(reviews.first().getByLabel("复核结论")).toContainText("Codex 复核：通过");
  await expect(drawer.getByRole("group", { name: "复核" })).toHaveCount(0);

  // The swarm offer shows up on the card's runs as 领卡邀请.
  await expect(drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="swarm_offer"]').first()).toContainText("领卡邀请");

  // Its worktree merged back.
  const wt = drawer.getByRole("group", { name: "工作副本" });
  await expect(wt).toContainText("已合回 main");
  await expect(wt.getByLabel("分支")).toHaveText(/^keel\//);
  await expect(wt.getByLabel("提交")).toHaveText(/^[0-9a-f]{7}$/);
  await expect(wt.getByLabel("改动文件").getByRole("listitem")).toHaveCount(3);

  // The ledger tells it in words.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "龙骨账本" }).click();
  await page.getByRole("group", { name: "筛选事件" }).getByRole("button", { name: "自治" }).click();
  const ledger = page.locator("#keel-ledger");
  await expect(ledger).toContainText("秘书邀请Claude领卡");
  await expect(ledger).toContainText(`Claude自己领了「${title}」`);
  await expect(ledger).toContainText(/Codex想领「.+」，但Claude已经先领了/);
  await expect(ledger).toContainText("（第 1 次打回）");
  await expect(ledger).toContainText("已合回 main");
});

test("a self-claimable card is marked on the canvas and the list; with autonomy off the mark says nobody will come", async ({ page }) => {
  await open(page);
  const title = `可自领标记 ${Date.now()}`;
  const drawer = await createCard(page, title, { selfClaim: true });
  await expect(drawer.getByRole("group", { name: "自治设置" })).toContainText("可自领");
  await page.keyboard.press("Escape");
  const node = page.getByRole("group", { name: `${title}，按回车查看详情` });
  await expect(node).toContainText("可自领");
  await expect(node.getByTitle(/自治总开关关着/)).toBeVisible();
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(title) })).toContainText("可自领");
});

test("escalation: two send-backs open a divergence, reachable from the card", async ({ page }) => {
  await open(page);
  const title = `互审升级 ${Date.now()}`;
  const drawer = await createCard(page, title, { review: "成员互审" });
  const form = drawer.getByRole("form", { name: "点名派活" });
  await expect(form).toContainText("复核：成员互审");
  await form.getByLabel("派给").selectOption("claude-member");
  await form.getByRole("button", { name: "派活" }).click();

  const notice = drawer.getByRole("group", { name: "互审升级" });
  await expect(notice).toContainText("互审没谈拢，已升级成分歧等你拍板（打回 2 次）", { timeout: 20_000 });
  const reviews = drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="review"]');
  await expect(reviews.first().getByLabel("复核结论")).toContainText("打回（第 2 次），升级成分歧");
  await expect(reviews.last().getByLabel("复核结论")).toContainText("打回（第 1 次）");
  // Nobody is reviewing any more: it is the human's now.
  await expect(drawer.getByRole("group", { name: "复核" })).toContainText("没有成员在审");

  await notice.getByRole("button", { name: "去拍板" }).click();
  await expect(page.getByRole("dialog", { name: `复核升级：${title}` })).toBeVisible();
});

test("budget: limits from the settings, the top bar turns red when spent, assigning is refused in Chinese", async ({ page }) => {
  await open(page);
  const pill = page.getByRole("banner").getByRole("button", { name: /打开自治与预算/ });
  await expect(pill).toContainText("不限");

  // One run, then a one-run limit.
  let drawer = await createCard(page, `预算一 ${Date.now()}`);
  await drawer.getByRole("form", { name: "点名派活" }).getByLabel("免复核").check();
  await drawer.getByRole("button", { name: "派活" }).click();
  await expect(drawer).toContainText("已完成，已释放", { timeout: 10_000 });

  const sheet = await openSettings(page);
  await sheet.getByLabel(/运行次数/).fill("1");
  await sheet.getByRole("button", { name: "保存" }).click();
  await expect(sheet.getByRole("alert")).toContainText("预算已用完：运行次数已用 1 次，上限 1 次");
  await sheet.getByRole("button", { name: "关闭", exact: true }).first().click();

  await expect(pill).toContainText("预算已用完");
  await expect(pill).toContainText("运行次数已用 1 次，上限 1 次");

  drawer = await createCard(page, `预算二 ${Date.now()}`);
  await expect(drawer.getByRole("form", { name: "点名派活" }).getByRole("alert")).toContainText("预算已用完");
  await drawer.getByRole("button", { name: "派活" }).click();
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "预算已经用完" });
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText("BUDGET_EXHAUSTED");
  await expect(toast).not.toContainText("409");
  await expect(runRows(drawer)).toHaveCount(0);

  // Raising the limit lifts it.
  const again = await openSettings(page);
  await again.getByLabel(/运行次数/).fill("");
  await saveSettings(page, again);
  await expect(pill).toContainText("不限");
});

test("worktree conflict: approving reports it in Chinese, the drawer lists the files and leads to the divergence", async ({ page }) => {
  await open(page);
  const title = `冲突 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await drawer.getByRole("form", { name: "点名派活" }).getByLabel("派给").selectOption("claude-member");
  await drawer.getByRole("button", { name: "派活" }).click();

  const wt = drawer.getByRole("group", { name: "工作副本" });
  await expect(wt).toContainText("工作中");
  await expect(wt.getByLabel("分支")).toHaveText(/^keel\//);

  const review = drawer.getByRole("group", { name: "复核" });
  await expect(review).toBeVisible({ timeout: 10_000 });
  await review.getByRole("button", { name: "通过" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "工作副本合回主分支时冲突了" })).toBeVisible();

  await expect(wt).toContainText("合并冲突");
  await expect(wt.getByLabel("冲突文件").getByRole("listitem")).toHaveCount(2);
  await expect(wt.getByLabel("冲突文件")).toContainText("apps/web/src/styles.css");
  await wt.getByRole("button", { name: "去看分歧" }).click();
  await expect(page.getByRole("dialog", { name: `工作副本合并冲突：${title}` })).toBeVisible();
});

test("a kernel without the M6a routes: budget and recommendation grey out with a hint, assigning still works", async ({ page }) => {
  await open(page, `${MOCK}&m6=0`);
  const pill = page.getByRole("banner").getByRole("button", { name: /自治与预算/ });
  await expect(pill).toBeDisabled();
  await expect(pill).toContainText("内核尚未支持");
  const drawer = await createCard(page, `旧内核 M6 ${Date.now()}`);
  await expect(drawer.getByRole("group", { name: "秘书推荐" })).toContainText("内核尚未支持");
  await drawer.getByRole("button", { name: "派活" }).click();
  await expect(drawer.getByRole("status")).toContainText("运行中");
});
