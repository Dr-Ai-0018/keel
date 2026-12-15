import { expect, test, type Page } from "@playwright/test";

const pulses = (page: Page) => page.locator('svg[aria-hidden="true"] > g');

async function writeArtifact(request: import("@playwright/test").APIRequestContext, title: string) {
  const res = await request.post("/api/board/items", {
    data: { zone: "artifacts", kind: "report", title, summary: "冒烟写入", author: "codex-member" },
  });
  expect(res.ok()).toBe(true);
}

async function waitLive(page: Page) {
  await expect(page.getByRole("status")).toHaveText(/实时/, { timeout: 15_000 });
  await expect(page.getByRole("banner").getByText("演示数据", { exact: true })).toBeVisible();
}

test("the canvas opens with readable tasks and the project goal before fitting everything on demand", async ({ page }) => {
  // The browser reports a ResizeObserver loop only as a window error event; count those.
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __resizeLoops: string[] }).__resizeLoops = seen;
    window.addEventListener("error", (event) => {
      if (String(event.message).includes("ResizeObserver loop")) seen.push(event.message);
    });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  const goal = page.locator(".react-flow__node-intent");
  const tasks = page.locator('[data-id="territory:tasks"]');
  const fullyVisible = { ratio: 0.999 };
  await expect(goal).toBeInViewport(fullyVisible);
  await expect(tasks).toBeInViewport();
  // Unfinished work sits nearest the goal; the finished cards are folded into one pile.
  const title = page.locator(".react-flow__node-item").getByText("路线图", { exact: true });
  await expect(title).toBeInViewport(fullyVisible);
  await expect(page.locator(".react-flow__node-item").getByText("任务与活动记录", { exact: true })).toHaveCount(0);
  const titleSize = () => title.evaluate((element) =>
    parseFloat(getComputedStyle(element).fontSize) * element.getBoundingClientRect().width / element.clientWidth,
  );
  await expect.poll(titleSize).toBeGreaterThanOrEqual(11);
  // Idle members wait beside the goal, in the first view.
  const rest = page.locator('[data-id="rest-area"]');
  await expect(rest).toBeInViewport(fullyVisible);
  await page.getByRole("button", { name: "适配全部" }).click();
  await expect(tasks).toBeInViewport(fullyVisible);
  await expect(rest).toBeInViewport(fullyVisible);
  // Fitting everything stops at a floor, and card titles are scaled back up to stay readable.
  const zoomNow = async () => Number(/scale\(([\d.]+)\)/.exec((await page.locator(".react-flow__viewport").getAttribute("style")) ?? "")![1]);
  expect(await zoomNow()).toBeGreaterThanOrEqual(0.35);
  await expect.poll(titleSize).toBeGreaterThanOrEqual(10);
  // The bigger titles stay on one line, so no card grows over the next.
  const overlaps = await page.locator(".react-flow__node-item").evaluateAll((els) => {
    const r = els.map((el) => el.getBoundingClientRect());
    let n = 0;
    for (let i = 0; i < r.length; i += 1)
      for (let j = i + 1; j < r.length; j += 1)
        if (r[i]!.left < r[j]!.right && r[i]!.right > r[j]!.left && r[i]!.top < r[j]!.bottom && r[i]!.bottom > r[j]!.top) n += 1;
    return n;
  });
  expect(overlaps).toBe(0);
  // The goal's enlarged progress line makes it taller; the layout leaves room, so it covers nothing.
  const underGoal = () =>
    page.locator(".react-flow__node").evaluateAll((els) => {
      const goal = document.querySelector(".react-flow__node-intent")!.getBoundingClientRect();
      return els
        .filter((el) => el.querySelector(".keel-node") && !el.classList.contains("react-flow__node-intent"))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.left < goal.right && r.right > goal.left && r.top < goal.bottom && r.bottom > goal.top).length;
    });
  expect(await underGoal()).toBe(0);
  // Zoomed all the way out, members are still big enough to tell apart.
  const tokens = page.locator("[data-agent] > span");
  await expect(tokens.first()).toBeVisible();
  const widths = await tokens.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
  expect(Math.min(...widths)).toBeGreaterThanOrEqual(23.5);
  // At the smallest zoom everything on the goal is at its largest; still nothing under it.
  await page.mouse.move(700, 450);
  for (let i = 0; i < 8; i += 1) await page.mouse.wheel(0, 400);
  await expect.poll(zoomNow).toBeLessThanOrEqual(0.21);
  expect(await underGoal()).toBe(0);
  // Measuring cards never feeds back into moving them within one frame.
  expect(await page.evaluate(() => (window as unknown as { __resizeLoops: string[] }).__resizeLoops)).toEqual([]);
});

/** Whether a whole element is inside the canvas and clear of the member bar and the assistant. */
async function inClearView(page: Page, selector: string): Promise<boolean[]> {
  return page.evaluate((sel) => {
    const pane = document.querySelector(".react-flow")!.getBoundingClientRect();
    const covers = [document.querySelector("section[data-member-bar]"), document.querySelector('aside[aria-label="调度助手"]')]
      .map((el) => el?.getBoundingClientRect())
      .filter((r): r is DOMRect => !!r && r.width > 0);
    return [...document.querySelectorAll(sel)].map((el) => {
      const r = el.getBoundingClientRect();
      const inside = r.left >= pane.left - 1 && r.right <= pane.right + 1 && r.top >= pane.top - 1 && r.bottom <= pane.bottom + 1;
      const hidden = covers.some((c) => r.left < c.right && r.right > c.left && r.top < c.bottom && r.bottom > c.top);
      return inside && !hidden;
    });
  }, selector);
}

/**
 * The card the first view promises to keep with the goal, picked in the page's own order: stuck or
 * waiting on you first, then work under way, then unclaimed work; within a stage, the one nearest
 * the canvas origin. Any other card may fall outside a phone-sized view, so picking it would make
 * the check depend on where the demo data happened to put things.
 */
async function nearestTask(page: Page): Promise<string> {
  const id = await page.evaluate(() => {
    const order = ["needsYou", "underway", "unclaimed"];
    const viewport = document.querySelector<HTMLElement>(".react-flow__viewport")!;
    const pane = document.querySelector(".react-flow")!.getBoundingClientRect();
    const shift = new DOMMatrixReadOnly(getComputedStyle(viewport).transform);
    const [ox, oy] = [pane.left + shift.e, pane.top + shift.f];
    const centre = (r: DOMRect) => [r.left + r.width / 2, r.top + r.height / 2] as const;
    let best: [number, number, string] | null = null;
    for (const el of document.querySelectorAll<HTMLElement>(".react-flow__node-item")) {
      const rank = order.indexOf(el.querySelector<HTMLElement>("[data-stage]")?.dataset.stage ?? "");
      if (rank < 0) continue;
      const [x, y] = centre(el.getBoundingClientRect());
      const d = Math.hypot(x - ox, y - oy);
      if (!best || rank < best[0] || (rank === best[0] && d < best[1])) best = [rank, d, el.dataset.id!];
    }
    return best?.[2] ?? "";
  });
  expect(id).not.toBe("");
  return `.react-flow__node[data-id="${id}"]`;
}

test("the first view keeps the goal and what waits on you, follows the window until moved, and comes back on request", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // The first view follows the board. The shared demo kernel changes while this test runs (its own
  // timer, other tests' writes), and then the right first view at the end is a different one.
  // The in-page sample project belongs to this page alone, so the two views stay comparable.
  await page.goto("/?loop=mock");
  await waitLive(page);
  const viewport = page.locator(".react-flow__viewport");
  await expect.poll(() => inClearView(page, ".react-flow__node-intent")).toEqual([true]);
  await expect.poll(() => inClearView(page, '[data-id="rest-area"]')).toEqual([true]);
  const first = await nearestTask(page);
  expect(await inClearView(page, first)).toEqual([true]);

  // From a wide window to a phone: framed again, the goal and the most pressing card still whole.
  const wide = await viewport.getAttribute("style");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => viewport.getAttribute("style")).not.toBe(wide);
  await expect.poll(() => inClearView(page, ".react-flow__node-intent")).toEqual([true]);
  expect(await inClearView(page, first)).toEqual([true]);

  // Once the person moves the view, a resize leaves it alone.
  await page.mouse.move(200, 400);
  await page.mouse.down();
  await page.mouse.move(260, 460, { steps: 4 });
  await page.mouse.up();
  const moved = await viewport.getAttribute("style");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);
  expect(await viewport.getAttribute("style")).toBe(moved);

  await page.getByRole("button", { name: "回到当前进展" }).click();
  await expect.poll(() => inClearView(page, ".react-flow__node-intent")).toEqual([true]);
  expect(await inClearView(page, first)).toEqual([true]);
  // From far out it comes back to the very same view as on opening.
  await page.getByRole("button", { name: "适配全部" }).click();
  await page.getByRole("button", { name: "回到当前进展" }).click();
  await expect.poll(() => viewport.getAttribute("style")).toBe(wide);
});

test("with decisions and outputs piling up, the goal and every open decision open clear of the panels", async ({ page, request }) => {
  const stamp = Date.now();
  const topics = [1, 2, 3].map((n) => `待定方案 ${stamp}-${n}`);
  for (const topic of topics) {
    const opened = await request.post("/api/divergences", {
      data: {
        actor: "codex-member",
        topic,
        summary: "两位成员意见不同",
        options: [
          { id: "a", label: "甲", rationale: "简单", proposedBy: "codex-member" },
          { id: "b", label: "乙", rationale: "干净", proposedBy: "claude-member" },
        ],
      },
    });
    expect(opened.ok()).toBe(true);
  }
  for (let n = 1; n <= 5; n += 1) await writeArtifact(request, `产出 ${stamp}-${n}`);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  await expect.poll(() => inClearView(page, ".react-flow__node-intent")).toEqual([true]);
  for (const topic of topics) {
    const id = await page.locator(".react-flow__node-divergence", { hasText: topic }).getAttribute("data-id");
    expect(await inClearView(page, `.react-flow__node[data-id="${id}"]`), topic).toEqual([true]);
  }
});

test("opening a decision, the activity log or a card's details leaves every card where it was", async ({ page, request }) => {
  const topic = `画布不动 ${Date.now()}`;
  const opened = await request.post("/api/divergences", {
    data: {
      actor: "codex-member",
      topic,
      summary: "两位成员对重连策略意见不同",
      options: [
        { id: "a", label: "按 seq 补拉", rationale: "实现简单", proposedBy: "codex-member" },
        { id: "b", label: "整页重载", rationale: "状态最干净", proposedBy: "claude-member" },
      ],
    },
  });
  expect(opened.ok()).toBe(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  const goal = page.locator(".react-flow__node-intent");
  await expect.poll(() => inClearView(page, ".react-flow__node-intent")).toEqual([true]);
  const where = () => goal.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width)];
  });
  const start = await where();
  const stays = async () => {
    await page.waitForTimeout(500);
    expect(await where()).toEqual(start);
  };

  await page.getByRole("complementary", { name: "调度助手" }).getByRole("button", { name: `查看决策：${topic}` }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await stays();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await stays();

  const log = page.getByRole("button", { name: "活动记录", exact: true });
  await log.click();
  await expect(log).toHaveAttribute("aria-expanded", "true");
  await stays();
  await log.click();
  await expect(log).toHaveAttribute("aria-expanded", "false");
  await stays();

  await page.locator(await nearestTask(page)).click();
  const details = page.getByRole("dialog");
  await expect(details).toBeVisible();
  for (const group of await details.locator("summary").all()) await group.click();
  await stays();
  for (const group of await details.locator("summary").all()) await group.click();
  await stays();
  await page.keyboard.press("Escape");
  await stays();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("the canvas opens on the goal and the most pressing card", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await waitLive(page);
    await page.getByRole("banner").getByRole("button", { name: "画布" }).click();
    await expect.poll(() => inClearView(page, ".react-flow__node-intent")).toEqual([true]);
    expect(await inClearView(page, await nearestTask(page))).toEqual([true]);
    // Not shrunk past reading.
    const zoom = Number(/scale\(([\d.]+)\)/.exec((await page.locator(".react-flow__viewport").getAttribute("style")) ?? "")![1]);
    expect(zoom).toBeGreaterThanOrEqual(0.45);
    // Card titles are helped up to readable, not blown up past the goal's own title.
    const onScreen = (selector: string) =>
      page.locator(selector).first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize) * el.getBoundingClientRect().width / el.clientWidth);
    const task = await onScreen(".react-flow__node-item .keel-title");
    const goal = await onScreen(".react-flow__node-intent .keel-goal-title");
    expect(task).toBeGreaterThanOrEqual(9.5);
    expect(task).toBeLessThanOrEqual(11.5);
    expect(goal).toBeGreaterThan(task);
    // No card is left cut in half at either side.
    const cut = await page.locator(".react-flow__node-item").evaluateAll((els) => {
      const pane = document.querySelector(".react-flow")!.getBoundingClientRect();
      return els
        .map((el) => el.getBoundingClientRect())
        .filter((r) => (r.left < pane.left && r.right > pane.left) || (r.left < pane.right && r.right > pane.right)).length;
    });
    expect(cut).toBe(0);
    // The goal's progress wraps on a phone; no line of it starts with a separating dot.
    const strayDots = await page.locator(".react-flow__node-intent [role=group]").evaluate((group) => {
      const left = group.getBoundingClientRect().left;
      const dots = [...group.querySelectorAll<HTMLElement>("[aria-hidden]")].map((dot) => dot.getBoundingClientRect());
      // A dot that starts a line must sit wholly outside the clipped box.
      return dots.filter((dot, i) => (i === 0 || Math.abs(dots[i - 1]!.top - dot.top) > 2) && dot.right > left + 0.5).length;
    });
    expect(strayDots).toBe(0);
  });
});

test("members on a card stand clear of its status and title, and of each other, at every zoom", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  // Members look in on one card (its holder's, if anyone holds one), so several stand on it together.
  const seat = async () => {
    await page.evaluate(async () => {
      const { society } = (await import("/src/store/society.ts" as string)) as typeof import("../src/store/society");
      const owner = document.querySelector<HTMLElement>('[data-agent][data-mode="owner"]');
      const held = owner?.dataset.card ?? document.querySelector<HTMLElement>("[data-stage]")!.closest<HTMLElement>(".react-flow__node")!.dataset.id!;
      const visitors = [...document.querySelectorAll<HTMLElement>("[data-agent]")].filter((el) => el.dataset.mode !== "owner").slice(0, owner ? 2 : 3);
      const now = new Date().toISOString();
      const running = { ...society.getState().running };
      visitors.forEach((el, i) => (running[el.dataset.agent!] = { runId: `look-${i}`, sliceId: held, startedAt: now }));
      (society as unknown as { set(patch: object): void }).set({ running });
    });
  };
  const clashes = () =>
    page.evaluate(() => {
      const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
      const tokens = [...document.querySelectorAll<HTMLElement>("[data-agent]")]
        .filter((el) => el.dataset.card && getComputedStyle(el).visibility !== "hidden")
        .map((el) => ({ card: el.dataset.card, r: el.firstElementChild!.getBoundingClientRect() }));
      const found: string[] = [];
      for (const card of document.querySelectorAll<HTMLElement>(".react-flow__node-item")) {
        const parts = [...card.querySelectorAll(".keel-key, .keel-title")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0);
        for (const t of tokens) if (t.card === card.dataset.id && parts.some((p) => hit(t.r, p))) found.push(`on ${card.dataset.id}`);
      }
      for (let i = 0; i < tokens.length; i += 1) for (let j = i + 1; j < tokens.length; j += 1) if (hit(tokens[i]!.r, tokens[j]!.r)) found.push("two tokens");
      return found;
    });
  await page.getByRole("button", { name: "适配全部" }).click();
  for (let step = 0; step < 6; step += 1) {
    await seat();
    await expect.poll(clashes).toEqual([]);
    await page.locator(".react-flow__controls-zoomin").click();
    await page.waitForTimeout(300);
  }
});

test("members at a decision or at the goal stand beside the card, and earlier goals keep their place, at every zoom", async ({ page, request }) => {
  const opened = await request.post("/api/divergences", {
    data: {
      actor: "codex-member",
      topic: `谁来看这张卡 ${Date.now()}`,
      summary: "两边各有理由",
      options: [
        { id: "a", label: "先做甲", rationale: "快", proposedBy: "codex-member" },
        { id: "b", label: "先做乙", rationale: "稳", proposedBy: "claude-member" },
      ],
    },
  });
  expect(opened.ok()).toBe(true);
  const decision = ((await opened.json()) as { item: { id: string } }).item.id;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  await expect(page.locator(`.react-flow__node[data-id="${decision}"]`)).toBeVisible();
  // Two members look at the decision and one at the goal, as they do when told of a decision.
  const look = () =>
    page.evaluate(async (decision) => {
      const { society } = (await import("/src/store/society.ts" as string)) as typeof import("../src/store/society");
      const goal = document.querySelector<HTMLElement>(".react-flow__node-intent")!.dataset.id!;
      const startedAt = new Date().toISOString();
      const running = { ...society.getState().running };
      ["codex-member", "claude-member", "agy-member"].forEach((id, i) => (running[id] = { runId: `look-${i}`, sliceId: i < 2 ? decision : goal, startedAt }));
      (society as unknown as { set(patch: object): void }).set({ running });
    }, decision);
  const state = () =>
    page.evaluate((decision) => {
      const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
      const goal = document.querySelector<HTMLElement>(".react-flow__node-intent")!.dataset.id!;
      const tokens = [...document.querySelectorAll<HTMLElement>("[data-agent][data-card]")].filter((el) => el.dataset.card === decision || el.dataset.card === goal);
      const cards = [...document.querySelectorAll<HTMLElement>(".react-flow__node-item, .react-flow__node-divergence, .react-flow__node-intent")];
      const found: string[] = [];
      const rects = tokens.map((el) => el.firstElementChild!.getBoundingClientRect());
      tokens.forEach((el, i) => {
        for (const card of cards) if (hit(rects[i]!, card.getBoundingClientRect())) found.push(`${el.dataset.agent} covers ${card.dataset.id}`);
        for (let j = i + 1; j < rects.length; j += 1) if (hit(rects[i]!, rects[j]!)) found.push("two tokens");
      });
      // Earlier goals: one line each, without a title of their own.
      const earlier = cards.filter((card) => card.matches(".react-flow__node-item") && !card.querySelector(".keel-title"));
      return { tokens: tokens.length, found, earlier: earlier.map((card) => card.style.transform) };
    }, decision);
  await page.getByRole("button", { name: "适配全部" }).click();
  await page.waitForTimeout(300);
  const { earlier } = await state();
  expect(earlier.length).toBeGreaterThan(0);
  const levels = new Set<string | null>();
  for (let step = 0; step < 8; step += 1) {
    await look();
    await expect.poll(state, `zoom step ${step}`).toEqual({ tokens: 3, found: [], earlier });
    levels.add(await page.locator("[data-level]").first().getAttribute("data-level"));
    await page.locator(".react-flow__controls-zoomin").click();
    await page.waitForTimeout(300);
  }
  expect([...levels]).toEqual(["overview", "near", "detail"]);
});

test("cards keep to their place in the grid at every zoom, on wide and narrow screens", async ({ page, request }) => {
  test.setTimeout(90_000);
  const long = "这段摘要写得很长：先读现有实现，再对比三种做法的读写开销，最后写一份结论和下一步建议，附上测量数据和复现步骤。";
  // Decisions with a title of two lines and of one; most with three options, one with two that all fit.
  const stamp = Date.now();
  const options = [
    { id: "a", label: "改用 OPFS，读写更快", rationale: "快", proposedBy: "codex-member" },
    { id: "b", label: "继续用 IndexedDB，少改动", rationale: "稳", proposedBy: "claude-member" },
    { id: "c", label: "先做一层抽象再决定", rationale: "缓", proposedBy: "agy-member" },
  ];
  const decisions = [
    { topic: `存储用 OPFS 还是继续用 IndexedDB，迁移的成本由谁来承担 ${stamp}`, options: 3, settle: false },
    { topic: `存储选型 ${stamp}`, options: 3, settle: false },
    { topic: `已定：日志放哪里，按天切还是按大小切，旧日志怎么搬 ${stamp}`, options: 3, settle: true },
    { topic: `两个都放得下 ${stamp}`, options: 2, settle: false },
  ];
  const totals: Record<string, number> = {};
  for (const decision of decisions) {
    const opened = await request.post("/api/divergences", {
      data: { actor: "codex-member", topic: decision.topic, summary: "两边各有理由", options: options.slice(0, decision.options) },
    });
    expect(opened.ok()).toBe(true);
    const id = ((await opened.json()) as { item: { id: string } }).item.id;
    totals[id] = decision.options;
    if (!decision.settle) continue;
    const decided = await request.post("/api/sovereign/decide", { data: { divergenceId: id, action: "adopt", chosenOptionId: "b", note: "少改动，先稳住" } });
    expect(decided.ok()).toBe(true);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  // Four open tasks, each with more than fits: a holder and files, a holder and a stuck reason,
  // a holder and visitors, an assistant's note; every one with a long title and summary.
  // Earlier tests may have left members holding cards; use the free ones.
  const free = await page.evaluate(async () => {
    const { society } = (await import("/src/store/society.ts" as string)) as typeof import("../src/store/society");
    const holding = new Set([...society.getState().items.values()].filter((i) => i.owner && i.status === "active").map((i) => i.owner));
    return ["codex-member", "claude-member", "pi-member", "dsh-member", "agy-member", "grok-member"].filter((id) => !holding.has(id));
  });
  expect(free.length).toBeGreaterThanOrEqual(5);
  const title = "把下一阶段要做的事排出先后顺序，并写清楚每一步怎么验收";
  const ids: string[] = [];
  for (let n = 0; n < 4; n += 1) {
    const made = await request.post("/api/board/items", { data: { zone: "tasks", kind: "task", title, summary: long, author: "codex-member" } });
    expect(made.ok()).toBe(true);
    ids.push(((await made.json()) as { item: { id: string } }).item.id);
  }
  const [files, stuck, visited, noted] = ids as [string, string, string, string];
  for (const [id, holder] of [[files, free[0]!], [stuck, free[1]!], [visited, free[2]!]] as const) {
    expect((await request.post(`/api/board/items/${id}/claim`, { data: { agentId: holder } })).ok()).toBe(true);
  }
  const working = { workingFiles: { files: ["src/a.ts", "src/bb.ts", "src/ccc.ts", "d.md"].map((path) => ({ path })), live: true } };
  expect((await request.patch(`/api/board/items/${files}`, { data: { payload: working } })).ok()).toBe(true);
  await expect.poll(() => page.locator(".react-flow__node-item", { hasText: title }).count()).toBe(4);
  // Members told of a decision look at it for a few seconds, and the board is read again when they
  // finish, which would undo the state set below: wait until everyone is done and nothing new comes in.
  let before = -1;
  await expect
    .poll(async () => {
      await page.waitForTimeout(1500);
      const now = await page.evaluate(async () => {
        const { society } = (await import("/src/store/society.ts" as string)) as typeof import("../src/store/society");
        const { running, lastSeq } = society.getState();
        return { running: Object.keys(running).length, lastSeq };
      });
      const quiet = now.running === 0 && now.lastSeq === before;
      before = now.lastSeq;
      return quiet;
    }, { timeout: 40_000 })
    .toBe(true);
  await page.evaluate(
    async ({ stuck, visited, noted, free }) => {
      const { society } = (await import("/src/store/society.ts" as string)) as typeof import("../src/store/society");
      const state = society.getState();
      const items = Object.assign(new Map(state.items), { keelNodes: state.items.keelNodes });
      items.set(stuck, { ...state.items.get(stuck)!, ownerState: "waiting" });
      const at = new Date().toISOString();
      const blocked = { seq: 1e9, kind: "task.blocked", refId: stuck, actor: free[1], payload: { reason: "要等你确认先做哪一块，测试机的登录也过期了，重新登录后才能继续跑" }, at };
      const note = { id: "note", triggerEventSeq: 1, triggerKind: "highlight.flagged", refItemId: noted, headline: "这张卡的结论和上周的测量对不上，建议先看一眼再往下做", summary: "", suggestedActions: [], status: "open", createdAt: at };
      const running = { ...state.running, [free[3]!]: { runId: "look-a", sliceId: visited, startedAt: at }, [free[4]!]: { runId: "look-b", sliceId: visited, startedAt: at } };
      (society as unknown as { set(patch: object): void }).set({ items, events: [...state.events, blocked], briefings: [...state.briefings, note], running });
    },
    { stuck, visited, noted, free },
  );
  await expect(page.locator(".react-flow__node-item .text-danger", { hasText: "测试机" })).toBeVisible();

  const seen = new Set<string>();
  const check = () =>
    page.evaluate((totals) => {
      const zoom = Number(/matrix\(([^,]+)/.exec(getComputedStyle(document.querySelector(".react-flow__viewport")!).transform)![1]);
      const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
      const inside = (a: DOMRect, b: DOMRect) => a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
      const cards = [...document.querySelectorAll<HTMLElement>(".react-flow__node-item, .react-flow__node-divergence")].map((node) => ({
        id: node.dataset.id!,
        node,
        r: node.getBoundingClientRect(),
        at: node.style.transform,
        slot: node.classList.contains("react-flow__node-divergence") ? 136 : 112,
        stuck: Boolean(node.querySelector(".border-danger")),
        open: node.classList.contains("react-flow__node-divergence") && Boolean(node.querySelector("button")),
      }));
      const found: string[] = [];
      // Zoomed far out the words are drawn larger than the card, so there only overlaps count.
      const far = document.querySelector("[data-level]")?.getAttribute("data-level") === "overview";
      for (const card of cards) {
        // A stuck card keeps its reason and its holder whole, and an open decision its options, so
        // those may reach into the gap below, never further.
        const room = card.stuck ? 142 : card.open ? 162 : card.slot;
        if (!far && card.r.height / zoom > room + 0.5) found.push(`${card.id} is ${Math.round(card.r.height / zoom)} tall`);
        for (const part of card.node.querySelectorAll(".keel-key, [data-owner-row], button")) if (!inside(part.getBoundingClientRect(), card.r)) found.push(`${card.id} cuts off a part`);
      }
      for (let i = 0; i < cards.length; i += 1) for (let j = i + 1; j < cards.length; j += 1) if (hit(cards[i]!.r, cards[j]!.r)) found.push(`${cards[i]!.id} overlaps ${cards[j]!.id}`);
      const labels = [...document.querySelectorAll<HTMLElement>(".react-flow__node .keel-key, .react-flow__node .keel-title")]
        .map((el) => ({ r: el.getBoundingClientRect(), on: `${el.closest<HTMLElement>(".react-flow__node")!.dataset.id} ${el.className.includes("keel-title") ? "title" : "label"}` }))
        .filter((label) => label.r.width > 0);
      for (const token of document.querySelectorAll<HTMLElement>("[data-agent][data-card]")) {
        if (getComputedStyle(token).visibility === "hidden") continue;
        const r = token.firstElementChild!.getBoundingClientRect();
        const covered = labels.find((label) => hit(r, label.r));
        if (covered) found.push(`${token.dataset.agent} on ${token.dataset.card} covers ${covered.on} at zoom ${zoom.toFixed(2)}`);
      }
      // A decision that leaves options out says how many there are, on one line inside a row it
      // already has, without pushing out its status; one that shows them all, or is zoomed far out, says nothing.
      const decisions: string[] = [];
      for (const [id, total] of Object.entries(totals)) {
        const card = cards.find((c) => c.id === id);
        if (!card) continue;
        const shown = card.node.querySelectorAll("li").length;
        const counts = [...card.node.querySelectorAll<HTMLElement>("[data-option-count]")];
        const title = card.node.querySelector<HTMLElement>(".keel-title")!;
        const lines = Math.round(title.getBoundingClientRect().height / zoom / parseFloat(getComputedStyle(title).lineHeight));
        const open = card.open;
        // Whatever else is left out, a settled card shows the option that was adopted.
        if (!open && !far && !card.node.querySelector("li .bg-ink")) found.push(`${id} leaves out the adopted option`);
        const status = card.node.querySelector(".ml-auto")!.getBoundingClientRect();
        if (shown < total && !far) {
          if (counts.length !== 1 || !counts[0]!.textContent!.includes(String(total))) found.push(`${id} hides options without the total`);
          for (const count of counts) {
            const r = count.getBoundingClientRect();
            if (count.getClientRects().length !== 1 || r.right > card.r.right + 0.5 || hit(r, status)) found.push(`${id} total wraps, spills or covers the status`);
            const button = count.closest("button");
            if (button && button.scrollWidth > button.clientWidth + 1) found.push(`${id} button text is cut`);
          }
          if (status.width === 0 || status.right > card.r.right + 0.5) found.push(`${id} status pushed out`);
        } else if (counts.length) found.push(`${id} shows a total with nothing hidden`);
        decisions.push(`${open ? "open" : "settled"} ${lines} ${far ? "far" : shown === total ? "all" : shown === 0 ? "none" : "some"}`);
      }
      return { found, decisions, at: Object.fromEntries(cards.map((card) => [card.id, card.at])) };
    }, totals);

  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    if (size.width < 600) {
      // On a phone "fit everything" sits in a menu; zooming all the way out does the same here.
      await page.locator("header button[data-segment=canvas]").click();
      for (let n = 0; n < 8; n += 1) await page.locator(".react-flow__controls-zoomout").click();
    } else await page.getByRole("button", { name: "适配全部" }).click();
    // Settling a decision brings follow-up cards a moment later; start once the board holds still.
    let first = await check();
    await expect
      .poll(async () => {
        await page.waitForTimeout(1000);
        const again = await check();
        const still = JSON.stringify(again.at) === JSON.stringify(first.at);
        first = again;
        return still;
      }, { timeout: 15_000 })
      .toBe(true);
    // Zoom in step by step until two steps into the closest level.
    let closest = 0;
    for (let step = 0; step < 12 && closest < 2; step += 1) {
      if (step > 0) {
        await page.locator(".react-flow__controls-zoomin").click();
        await page.waitForTimeout(300);
      }
      const now = await check();
      expect(now.found, `${size.width} wide, zoom step ${step}`).toEqual([]);
      for (const kind of now.decisions) seen.add(kind);
      // Changing zoom never moves a card.
      expect(now.at).toEqual(first.at);
      if ((await page.locator("[data-level]").first().getAttribute("data-level")) === "detail") closest += 1;
    }
    expect(closest, `${size.width} wide reaches the closest level`).toBe(2);
  }
  // Both title lengths came up with some options left out, and a card showing them all.
  for (const kind of ["open 1 some", "open 2 some", "open 1 all", "settled 2 some"]) expect([...seen], kind).toContain(kind);
  for (const id of [files, stuck, visited]) await request.post(`/api/board/items/${id}/release`, { data: {} });
});

test("the member bar stays in the corner, says what each member is doing and brings one into view", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  const bar = page.locator('section[aria-label="成员"]');
  await expect(bar).toBeInViewport({ ratio: 0.999 });
  await expect(bar).toContainText("Codex");
  // Under what each member is doing, one quiet line on how today went, naming only what is not zero.
  const todayLines = bar.locator("[data-member-today]");
  await expect(todayLines.first()).toBeVisible();
  for (const line of await todayLines.allTextContents()) {
    expect(line).toMatch(/^今天/);
    expect(line).not.toMatch(/ 0\b/);
  }
  // Hovering a member, in the bar or on the canvas, shows who, what and how today went.
  const tip = page.locator("[data-tip]");
  const first = bar.locator("[data-member]").first();
  await expect(first).not.toHaveAttribute("title");
  await first.hover();
  await expect(tip).toContainText(/今天/);
  await expect(tip).toContainText((await first.getAttribute("aria-label"))!.split("：")[0]!);
  await page.mouse.move(800, 30);
  await expect(tip).toHaveCount(0);
  const token = page.locator("[data-agent]").first();
  await expect(token).not.toHaveAttribute("title");
  await token.hover({ force: true });
  await expect(tip).toContainText(/今天/);
  await page.mouse.move(800, 30);
  const viewport = page.locator(".react-flow__viewport");
  const before = await viewport.getAttribute("style");
  // Moving the canvas does not move the bar.
  const box = (await bar.boundingBox())!;
  await page.mouse.move(800, 450);
  await page.mouse.down();
  await page.mouse.move(600, 300, { steps: 4 });
  await page.mouse.up();
  expect((await bar.boundingBox())!.y).toBeCloseTo(box.y, 0);
  await bar.locator("[data-member]").first().click();
  await expect.poll(() => viewport.getAttribute("style")).not.toBe(before);
});

test("finished tasks fold into a pile, one click opens a card, and what needs you is counted once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  const cards = page.locator(".react-flow__node-item");
  const done = cards.getByText("任务与活动记录", { exact: true });
  await expect(done).toHaveCount(0);
  // Lines from the folded cards now start at the pile instead of vanishing.
  await expect(page.locator('.react-flow__edge[data-id*="done-stack"]').first()).toBeAttached();
  const pile = page.getByRole("button", { name: /^已完成 \d+ 张任务，点开查看$/ });
  await pile.dispatchEvent("click");
  await expect(done).toHaveCount(1);
  await page.getByRole("button", { name: /^收起已完成的 \d+ 张任务$/ }).dispatchEvent("click");
  await expect(done).toHaveCount(0);

  // What waits on you is counted in one place, "needs you" at the bottom right; the goal card and
  // the assistant's header do not repeat the number.
  const goal = page.locator(".react-flow__node-intent");
  const progress = goal.getByRole("group", { name: "任务进度" });
  await expect(progress).toContainText(/完成 \d+\/\d+\s*·\s*进行中 \d+\s*·\s*卡住 \d+/);
  await expect(progress).not.toContainText("等你");
  const activityCount = page.getByRole("region", { name: "活动记录" }).getByRole("button", { name: /件事需要你处理/ });
  const header = page.getByRole("complementary", { name: "调度助手" }).getByRole("button").first();
  if (await activityCount.count()) {
    await expect(activityCount).toHaveAccessibleName(/^有 \d+ 件事需要你处理，打开调度助手$/);
    await expect(header).toContainText("有事等你处理");
    await expect(header).not.toContainText(/\d/);
  } else {
    await expect(page.getByRole("complementary", { name: "调度助手" })).toContainText("暂无待办事项");
  }

  // A single click on a card opens it.
  await cards.getByText("路线图", { exact: true }).click();
  await expect(page.getByRole("dialog", { name: "路线图" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "路线图" })).toHaveCount(0);

  // The newest line of the folded activity bar takes you to its card.
  const viewport = page.locator(".react-flow__viewport");
  const latest = page.getByRole("region", { name: "活动记录" }).locator("button", { hasText: /^#[\d,]+/ });
  if (await latest.count()) {
    // Look somewhere else first, so the jump has somewhere to go.
    await page.mouse.move(700, 500);
    await page.mouse.down();
    await page.mouse.move(200, 150, { steps: 4 });
    await page.mouse.up();
    const before = await viewport.getAttribute("style");
    await latest.click();
    await expect.poll(() => viewport.getAttribute("style")).not.toBe(before);
  }
});

test("a live write draws a pulse with a travelling dot", async ({ page, request }) => {
  await page.goto("/");
  await waitLive(page);
  await writeArtifact(request, `写入脉冲 ${Date.now()}`);
  await expect(pulses(page).locator("circle").first()).toBeAttached({ timeout: 5_000 });
});

test("reduced motion keeps the path but drops the travelling dot", async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitLive(page);
  await writeArtifact(request, `静态脉冲 ${Date.now()}`);
  await expect(pulses(page).locator("path").first()).toBeAttached({ timeout: 5_000 });
  await expect(pulses(page).locator("circle")).toHaveCount(0);
});

test("after a dropped stream the ground catches up on what it missed", async ({ page, request }) => {
  // Keep handles on the page's EventSources so the test can sever one mid-session.
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const live: EventSource[] = [];
    (window as unknown as { __keelStreams: EventSource[] }).__keelStreams = live;
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        live.push(this);
      }
    } as typeof EventSource;
  });
  await page.goto("/");
  await waitLive(page);

  // A native retry emits open on the original stream, without constructing a new one.
  const health = page.waitForResponse("**/api/health");
  await page.evaluate(() => {
    const streams = (window as unknown as { __keelStreams: EventSource[] }).__keelStreams;
    const stream = streams.find((es) => es.readyState === EventSource.OPEN)!;
    stream.dispatchEvent(new Event("error"));
    stream.dispatchEvent(new Event("open"));
  });
  expect(await (await health).json()).toMatchObject({ demo: true });
  await waitLive(page);

  // Refuse new streams, then drop the open one the way a network blip would.
  await page.route("**/api/events/stream**", (route) => route.abort());
  await page.evaluate(() => {
    for (const es of (window as unknown as { __keelStreams: EventSource[] }).__keelStreams) {
      es.close();
      es.onerror?.(new Event("error"));
    }
  });
  await expect(page.getByRole("status")).toHaveText(/重连中|内核离线/, { timeout: 5_000 });

  const title = `断线期间写入 ${Date.now()}`;
  await writeArtifact(request, title);

  await page.unroute("**/api/events/stream**");
  await waitLive(page);
  const card = page.getByRole("group", { name: new RegExp(title) });
  await expect(card).toBeAttached({ timeout: 15_000 });
  // Caught up exactly once: no duplicate card from replay + live overlap.
  await expect(card).toHaveCount(1);
});
