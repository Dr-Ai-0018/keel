import { expect, test, type Locator, type Page } from "@playwright/test";
import { pick } from "./pick";


const MOCK = "/?loop=mock&tick=300";

async function open(page: Page, url = MOCK) {
  await page.goto(url);
  await expect(page.getByRole("status").first()).toHaveText(/实时/, { timeout: 15_000 });
  await expect(page.getByRole("banner").getByText("演示数据", { exact: true })).toBeVisible();
}

async function createCard(page: Page, title: string, opts: { summary?: string; selfClaim?: boolean; review?: "用户审核" | "成员交叉审核" | "无需审核" } = {}): Promise<Locator> {
  await page.getByRole("banner").getByRole("button", { name: "新建任务" }).click();
  const sheet = page.getByRole("dialog", { name: "新建任务" });
  await sheet.getByLabel("标题").fill(title);
  await sheet.getByLabel("描述").fill(opts.summary ?? "e2e：自治");
  if (opts.selfClaim) await sheet.getByLabel("允许成员主动认领").check();
  if (opts.review) await pick(sheet.getByLabel("审核方式"), { label: opts.review });
  await sheet.getByRole("button", { name: "创建任务", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: title });
  await expect(drawer).toBeVisible();
  await drawer.locator("summary").filter({ hasText: "运行与推荐记录" }).click();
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
  const form = drawer.getByRole("form", { name: "分配任务" });
  const rec = form.getByRole("group", { name: "成员推荐" });

  // Loading can finish before the next browser command under parallel load.
  await expect(form.getByRole("button", { name: "分配" })).toBeEnabled();

  const candidates = rec.getByRole("list", { name: "推荐候选" }).getByRole("listitem");
  await expect(candidates).toHaveCount(3);
  await expect(rec).toContainText("调度助手（Pi 调度助手）");
  // A testing card: the brain puts Codex first, with a score and a reason, and the form follows it.
  await expect(candidates.first()).toContainText("Codex");
  await expect(candidates.first()).toContainText("0.86");
  await expect(candidates.first()).toContainText("适合编写测试");
  await expect(form.getByLabel("负责人")).toHaveText(/^Codex/);

  // A click on another candidate selects that member.
  await rec.getByRole("button", { name: /^选 DeepSeek/ }).click();
  await expect(form.getByLabel("负责人")).toHaveText(/^DeepSeek/);
  await expect(rec.getByRole("button", { name: /^选 DeepSeek/ })).toHaveAttribute("aria-pressed", "true");

  await form.getByRole("button", { name: "分配" }).click();
  await expect(runRows(drawer).first()).toContainText("DeepSeek");
  // The recommendation stays on the card, apart from the member runs.
  await expect(drawer.getByRole("list", { name: "推荐记录" })).toContainText("调度助手");
  // A plain work run carries no purpose label: on every row it would say nothing.
  await expect(runRows(drawer).first()).toBeVisible();
  await expect(runRows(drawer).first().getByLabel(/^用途：/)).toHaveCount(0);
});

test("recommendation: brain failure falls back to rule scoring with a Chinese reason; a slow brain never blocks assigning", async ({ page }) => {
  await open(page, `${MOCK}&brain=fail`);
  let drawer = await createCard(page, `规则兜底 ${Date.now()}`);
  let rec = drawer.getByRole("group", { name: "成员推荐" });
  await expect(rec).toContainText("规则评分");
  await expect(rec).toContainText("调度助手响应超时，已改用规则评分");
  await expect(rec).toContainText("当前空闲");
  await expect(rec).not.toContainText("timed out");

  await open(page, `${MOCK}&brain=slow`);
  drawer = await createCard(page, `慢大脑 ${Date.now()}`);
  rec = drawer.getByRole("group", { name: "成员推荐" });
  await expect(rec).toContainText("推荐期间可直接选择负责人并分配任务");
  await expect(drawer.getByRole("button", { name: "分配", exact: true })).toBeEnabled();
  // Don't wait: ask for the rule ranking, or just assign by hand.
  await rec.getByRole("button", { name: "先看规则评分" }).click();
  await expect(rec).toContainText("规则评分");
  await pick(drawer.getByRole("form", { name: "分配任务" }).getByLabel("负责人"), { value: "claude-member" });
  await drawer.getByRole("button", { name: "分配" }).click();
  await expect(runRows(drawer).first()).toContainText("Claude");
});

test("self-claim + peer review: a member takes the card, a peer sends it back, the redo passes, the branch merges", async ({ page }) => {
  await open(page, "/?loop=mock&tick=400");

  // Autonomy is off until the human turns it on.
  let sheet = await openSettings(page);
  await sheet.getByLabel(/开启自治/).check();
  await saveSettings(page, sheet);
  await expect(page.getByRole("banner").getByRole("button", { name: /自治已开/ })).toBeVisible();

  const title = `交叉审核退回 写代码 ${Date.now()}`;
  const drawer = await createCard(page, title, { selfClaim: true, review: "成员交叉审核" });

  // Members are offered the card; Claude (代码) takes it, the others are too late.
  const claim = drawer.getByLabel("主动认领", { exact: true });
  await expect(claim).toContainText(/Claude (?:主动认领了|曾主动认领)此任务：具备代码能力/, { timeout: 10_000 });
  await expect(claim).toContainText("认领未成功， Claude 已认领");
  // Review history remains visible after the short live status has ended.
  const reviews = drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="review"]');
  await expect(reviews.last().getByLabel("审核结论")).toContainText("Codex 审核：退回（第 1 次）", { timeout: 10_000 });
  await expect(reviews.last().getByLabel("审核结论")).toContainText("缺少空输入测试");
  // …Claude redoes it with the comment, and the second review passes.
  await expect(drawer).toContainText("已完成，已释放", { timeout: 15_000 });
  await expect(reviews).toHaveCount(2);
  await expect(reviews.first().getByLabel("审核结论")).toContainText("Codex 审核：通过");
  await expect(drawer.getByRole("group", { name: "审核", exact: true })).toHaveCount(0);

  // The swarm offer shows up on the card's runs as 认领邀请.
  await expect(drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="swarm_offer"]').first()).toContainText("认领邀请");

  // Its worktree merged back.
  await drawer.locator("summary").filter({ hasText: "工作副本" }).click();
  const wt = drawer.getByRole("group", { name: "工作副本" });
  await expect(wt).toContainText("已合并到 main");
  await expect(wt.getByLabel("分支")).toHaveText(/^keel\//);
  await expect(wt.getByLabel("提交")).toHaveText(/^[0-9a-f]{7}$/);
  await expect(wt.getByLabel("改动文件").getByRole("listitem")).toHaveCount(3);

  // The ledger tells it in words.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "活动记录" }).click();
  await page.getByRole("group", { name: "筛选事件" }).getByRole("button", { name: "自治" }).click();
  const ledger = page.locator("#keel-ledger");
  await expect(ledger).toContainText("调度助手邀请Claude认领任务");
  await expect(ledger).toContainText(`Claude主动认领了「${title}」`);
  await expect(ledger).toContainText(/Codex申请认领「.+」，但Claude已认领/);
  await expect(ledger).toContainText("（第 1 次退回）");
  await expect(ledger).toContainText("已合并到 main");
});

test("a self-claimable card is marked on the canvas and the list; with autonomy off the mark says nobody will come", async ({ page }) => {
  await open(page);
  const title = `可主动认领标记 ${Date.now()}`;
  const drawer = await createCard(page, title, { selfClaim: true });
  await drawer.locator("summary").filter({ hasText: "自动化设置" }).click();
  await expect(drawer.getByRole("group", { name: "自治设置" })).toContainText("可主动认领");
  await page.keyboard.press("Escape");
  const node = page.getByRole("group", { name: `${title}，单击或按回车查看详情` });
  await expect(node).toContainText("可主动认领");
  const mark = node.locator('[data-hint="autonomy-off"]');
  await mark.hover({ force: true });
  await expect(page.locator("[data-tip]")).toContainText(/项目自治已关闭/);
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await expect(page.getByRole("main").getByRole("button", { name: new RegExp(title) })).toContainText("可主动认领");
});

test("escalation: two send-backs open a divergence, reachable from the card", async ({ page }) => {
  await open(page);
  const title = `交叉审核升级 ${Date.now()}`;
  const drawer = await createCard(page, title, { review: "成员交叉审核" });
  const form = drawer.getByRole("form", { name: "分配任务" });
  await expect(form).toContainText("审核：成员交叉审核");
  await pick(form.getByLabel("负责人"), { value: "claude-member" });
  await form.getByRole("button", { name: "分配" }).click();

  const notice = drawer.getByRole("group", { name: "交叉审核升级" });
  await expect(notice).toContainText("交叉审核未通过，已转为待决策（退回 2 次）", { timeout: 20_000 });
  const reviews = drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="review"]');
  await expect(reviews.first().getByLabel("审核结论")).toContainText("退回（第 2 次），升级成分歧");
  await expect(reviews.last().getByLabel("审核结论")).toContainText("退回（第 1 次）");
  // Nobody is reviewing any more: it is the human's now.
  await expect(drawer.getByRole("group", { name: "审核", exact: true })).toContainText("当前没有成员正在审核");

  await notice.getByRole("button", { name: "查看决策" }).click();
  await expect(page.getByRole("dialog", { name: `审核升级：${title}` })).toBeVisible();
});

test("budget: limits from the settings, the top bar turns red when spent, assigning is refused in Chinese", async ({ page }) => {
  await open(page);
  const pill = page.getByRole("banner").getByRole("button", { name: /打开自治与预算/ });
  await expect(pill).toContainText("不限");

  // One run, then a one-run limit.
  let drawer = await createCard(page, `预算一 ${Date.now()}`);
  await drawer.getByRole("form", { name: "分配任务" }).getByLabel("无需审核").check();
  await drawer.getByRole("button", { name: "分配" }).click();
  await expect(drawer).toContainText("已完成，已释放", { timeout: 10_000 });

  const sheet = await openSettings(page);
  await sheet.getByLabel(/运行次数/).fill("1");
  await sheet.getByRole("button", { name: "保存" }).click();
  await expect(sheet.getByRole("alert")).toContainText("预算已用完：运行次数已用 1 次，上限 1 次");
  await sheet.getByRole("button", { name: "关闭", exact: true }).first().click();

  await expect(pill).toContainText("预算已用完");
  await expect(pill).toContainText("运行次数已用 1 次，上限 1 次");

  const second = `预算二 ${Date.now()}`;
  drawer = await createCard(page, second);
  await expect(drawer.getByRole("form", { name: "分配任务" }).getByRole("alert")).toContainText("预算已用完");
  // The page holds the button back; a stale tab that still sends the request gets a Chinese refusal.
  await expect(drawer.getByRole("button", { name: "分配" })).toBeDisabled();
  const refusal = await page.evaluate(async (title) => {
    const mod = "/src/lib/api.ts";
    const { api, errorText } = await import(/* @vite-ignore */ mod);
    const item = (await api.board()).find((i: { title: string }) => i.title === title);
    try {
      await api.assign(item.id, { agentId: "claude-member", skipReview: true });
      return null;
    } catch (err) {
      return errorText(err, "") as string;
    }
  }, second);
  expect(refusal).toContain("预算已耗尽");
  expect(refusal).not.toContain("BUDGET_EXHAUSTED");
  await expect(runRows(drawer)).toHaveCount(0);

  // The secretary says it in the same Chinese as the top bar (the kernel's summary is English) and leads to the settings.
  await drawer.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(drawer).toBeHidden();
  const dock = page.getByRole("complementary", { name: "调度助手" });
  await expect(dock).toContainText("预算已用完：运行次数已用 1 次，上限 1 次");
  await expect(dock).not.toContainText(/budget exhausted/i);
  await dock.getByRole("button", { name: "调整预算" }).click();

  // Raising the limit lifts it.
  const again = page.getByRole("dialog", { name: "自治与预算" });
  await expect(again).toBeVisible();
  await again.getByLabel(/运行次数/).fill("");
  await saveSettings(page, again);
  await expect(pill).toContainText("不限");
});

/** Change settings on the kernel behind this page's back, as another tab or the CLI would. */
async function changeElsewhere(page: Page, change: { autonomy?: Record<string, unknown>; budget?: Record<string, unknown> }) {
  await page.evaluate((c) => (globalThis as unknown as { __keelMock: { changeElsewhere(c: unknown): void } }).__keelMock.changeElsewhere(c), change);
}

test("settings changed elsewhere: coming back to the tab re-reads them, and a save in one tab tells the others", async ({ context, page }) => {
  await open(page);
  const pill = page.getByRole("banner").getByRole("button", { name: /打开自治与预算/ });
  await expect(pill).toContainText("不限");

  // The kernel sends no event for these; the page re-reads when it comes back to the front.
  await changeElsewhere(page, { autonomy: { enabled: true }, budget: { maxRuns: 5 } });
  await page.waitForTimeout(2100); // past the re-read throttle
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(pill).toContainText("运行次数 0 次 / 5 次", { timeout: 3000 });
  await expect(page.getByRole("banner").getByRole("button", { name: /自治已开/ })).toBeVisible();

  // Two tabs: saving in one makes the other re-read at once (well before its 15 s poll).
  const other = await context.newPage();
  await open(other);
  const otherPill = other.getByRole("banner").getByRole("button", { name: /打开自治与预算/ });
  await expect(otherPill).toContainText("不限");
  await changeElsewhere(other, { budget: { maxRuns: 0 } }); // what the shared kernel will say on re-read
  const sheet = await openSettings(page);
  await sheet.getByLabel(/运行次数/).fill("5");
  await saveSettings(page, sheet);
  await expect(otherPill).toContainText("预算已用完", { timeout: 3000 });
  await other.close();
});

test("settings changed elsewhere: the poll keeps the top bar and an open settings sheet current", async ({ page }) => {
  await open(page, `${MOCK}&autonomyPoll=400`);
  const pill = page.getByRole("banner").getByRole("button", { name: /打开自治与预算/ });
  await changeElsewhere(page, { autonomy: { enabled: true }, budget: { maxRuns: 0 } });
  await expect(pill).toContainText("预算已用完", { timeout: 3000 });

  const sheet = await openSettings(page);
  await expect(sheet.getByLabel(/开启自治/)).toBeChecked();
  await expect(sheet.getByRole("alert")).toContainText("预算已用完");
  // The other tab turns autonomy off and clears the run limit: this sheet follows, nothing stale.
  await changeElsewhere(page, { autonomy: { enabled: false }, budget: { maxRuns: null } });
  await expect(sheet.getByLabel(/开启自治/)).not.toBeChecked({ timeout: 3000 });
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await expect(sheet.getByLabel(/运行次数/)).toHaveValue("");
  await sheet.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(pill).toContainText("不限");
  await expect(page.getByRole("banner").getByRole("button", { name: /自治已开/ })).toHaveCount(0);
});

test("a member we have no short name for shows its registered name everywhere, never its id", async ({ page }) => {
  await open(page, "/?loop=mock&tick=300&reviewer=1");
  const title = `审核清单 ${Date.now()}`;
  await page.getByRole("banner").getByRole("button", { name: "新建任务" }).click();
  const create = page.getByRole("dialog", { name: "新建任务" });
  await create.getByLabel("标题").fill(title);
  await pick(create.getByLabel("审核方式"), { label: "成员交叉审核" });
  await pick(create.getByLabel("审核人（可选）"), { label: "审核员" });
  await create.getByRole("button", { name: "创建任务", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: title });

  await drawer.locator("summary").filter({ hasText: "运行与推荐记录" }).click();
  await drawer.locator("summary").filter({ hasText: "自动化设置" }).click();

  // Recommendation and the autonomy summary.
  const rec = drawer.getByRole("group", { name: "成员推荐" });
  await expect(rec.getByRole("list", { name: "推荐候选" }).getByRole("listitem").first()).toContainText("审核员");
  await expect(rec).not.toContainText("mock-reviewer");
  await expect(drawer.getByRole("group", { name: "自治设置" })).toContainText("成员交叉审核（审核员）");

  // Peer review by it: the live line, the verdict and the run row.
  const form = drawer.getByRole("form", { name: "分配任务" });
  await pick(form.getByLabel("负责人"), { value: "claude-member" });
  await form.getByRole("button", { name: "分配" }).click();
  const reviews = drawer.getByRole("list", { name: "运行记录" }).locator(':scope > li[data-purpose="review"]');
  await expect(reviews.first().getByLabel("审核结论")).toContainText("审核员 审核：通过", { timeout: 15_000 });
  await expect(reviews.first()).not.toContainText("mock-reviewer");

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "活动记录" }).click();
  const ledger = page.locator("#keel-ledger");
  await expect(ledger).toContainText("调度助手请审核员审核Claude交的");
  await expect(ledger).not.toContainText("mock-reviewer");
});

test("worktree conflict: approving reports it in Chinese, the drawer lists the files and leads to the divergence", async ({ page }) => {
  await open(page);
  const title = `冲突 ${Date.now()}`;
  const drawer = await createCard(page, title);
  await pick(drawer.getByRole("form", { name: "分配任务" }).getByLabel("负责人"), { value: "claude-member" });
  await drawer.getByRole("button", { name: "分配" }).click();

  await drawer.locator("summary").filter({ hasText: "工作副本" }).click();
  const wt = drawer.getByRole("group", { name: "工作副本" });
  await expect(wt).toContainText("工作中");
  await expect(wt.getByLabel("分支")).toHaveText(/^keel\//);

  const review = drawer.getByRole("group", { name: "审核", exact: true });
  await expect(review).toBeVisible({ timeout: 10_000 });
  await review.getByRole("button", { name: "通过" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "工作副本合并到主分支时发生冲突" })).toBeVisible();

  await expect(wt).toContainText("合并冲突");
  await expect(wt.getByLabel("冲突文件").getByRole("listitem")).toHaveCount(2);
  await expect(wt.getByLabel("冲突文件")).toContainText("apps/web/src/styles.css");
  await wt.getByRole("button", { name: "查看分歧" }).click();
  await expect(page.getByRole("dialog", { name: `工作副本合并冲突：${title}` })).toBeVisible();
});

test("manual assignment works when budget settings and recommendations are unavailable", async ({ page }) => {
  await open(page, `${MOCK}&m6=0`);
  const pill = page.getByRole("banner").getByRole("button", { name: /自治与预算/ });
  await expect(pill).toBeDisabled();
  await expect(pill).toContainText("暂不可用");
  const drawer = await createCard(page, `手动分配 ${Date.now()}`);
  await expect(drawer.getByRole("group", { name: "成员推荐" })).toContainText("暂不可用");
  await drawer.getByRole("button", { name: "分配" }).click();
  await expect(runRows(drawer).first()).toBeVisible();
});
