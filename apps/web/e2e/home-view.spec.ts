import { expect, test, type Page } from "@playwright/test";
import type { Box, HomeView, HomeViewInput } from "../src/canvas/home-view";

/** Runs the first-view calculation inside the page, where the app's own module is served. */
async function frame(page: Page, input: HomeViewInput): Promise<HomeView> {
  return page.evaluate(async (arg) => {
    const { homeView } = (await import("/src/canvas/home-view.ts" as string)) as typeof import("../src/canvas/home-view");
    return homeView(arg);
  }, input);
}

const W = 1440;
const H = 800;
const MARGIN = { top: 48, right: 32, bottom: 32, left: 32 };
const card = (x: number, y: number): Box => ({ x, y, w: 236, h: 112 });
/** The assistant in the top right corner and the member bar in the bottom left, gaps included. */
const ASSISTANT: Box = { x: W - 360, y: 0, w: 360, h: 340 };
const MEMBERS: Box = { x: 0, y: H - 420, w: 300, h: 420 };

const onScreen = (box: Box, v: HomeView) => ({
  x: v.x + box.x * v.zoom,
  y: v.y + box.y * v.zoom,
  w: box.w * v.zoom,
  h: box.h * v.zoom,
});
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w - 0.5 && a.x + a.w > b.x + 0.5 && a.y < b.y + b.h - 0.5 && a.y + a.h > b.y + 0.5;
const inside = (a: Box) => a.x >= -0.5 && a.y >= -0.5 && a.x + a.w <= W + 0.5 && a.y + a.h <= H + 0.5;
const clear = (box: Box, v: HomeView, covers: Box[]) => {
  const r = onScreen(box, v);
  return inside(r) && !covers.some((c) => overlaps(r, c));
};

test.beforeEach(async ({ page }) => {
  await page.goto("/?loop=mock");
});

test("cards beside a panel stay at full size instead of giving up the whole column", async ({ page }) => {
  // A row of cards whose right end reaches under the assistant only if the view is centred.
  // Giving up the assistant's whole column would leave too little width for the row at full size.
  const goal = card(0, 600);
  const wanted = [card(-250, 600), card(500, 600), card(776, 600)];
  const covers = [ASSISTANT];
  const v = await frame(page, { width: W, height: H, margin: MARGIN, covers, zoom: [0.6, 1], first: goal, wanted, extra: [], cards: [goal, ...wanted] });
  expect(v.zoom).toBe(1);
  expect(v.kept).toBe(3);
  for (const box of [goal, ...wanted]) expect(clear(box, v, covers)).toBe(true);
});

test("what does not fit is dropped from the end, and what was kept is never under a panel", async ({ page }) => {
  const goal = card(0, 0);
  // Waiting on you, then under way, then a card too far off to fit at the readable floor.
  const wanted = [card(0, -300), card(400, 0), card(5000, 0)];
  const covers = [ASSISTANT, MEMBERS];
  const v = await frame(page, { width: W, height: H, margin: MARGIN, covers, zoom: [0.6, 1], first: goal, wanted, extra: [], cards: [goal, ...wanted] });
  expect(v.zoom).toBeGreaterThanOrEqual(0.6);
  expect(v.kept).toBe(2);
  for (const box of [goal, wanted[0]!, wanted[1]!]) expect(clear(box, v, covers)).toBe(true);
});

test("among views that keep the wanted cards clear, the one showing more outputs wins", async ({ page }) => {
  const goal = card(0, 0);
  // Two outputs to the upper right of the goal: centred, the assistant would cover them.
  const outputs = [card(300, -250), card(300, -100)];
  const covers = [ASSISTANT];
  const base = { width: W, height: H, margin: MARGIN, covers, zoom: [0.6, 1] as const, first: goal, wanted: [], cards: [goal, ...outputs] };
  const plain = await frame(page, { ...base, extra: [] });
  expect(outputs.filter((box) => clear(box, plain, covers))).toHaveLength(0);
  const steered = await frame(page, { ...base, extra: outputs.map((box) => ({ box, weight: 1 })) });
  expect(steered.zoom).toBe(plain.zoom);
  for (const box of [goal, ...outputs]) expect(clear(box, steered, covers)).toBe(true);
});

test("outputs never pull the zoom below what the wanted cards need", async ({ page }) => {
  const goal = card(0, 0);
  const outputs = Array.from({ length: 12 }, (_, i) => card(1200 + (i % 2) * 260, -i * 140));
  const v = await frame(page, {
    width: W,
    height: H,
    margin: MARGIN,
    covers: [ASSISTANT, MEMBERS],
    zoom: [0.6, 1],
    first: goal,
    wanted: [],
    extra: outputs.map((box) => ({ box, weight: 1 })),
    cards: [goal, ...outputs],
  });
  expect(v.zoom).toBe(1);
  expect(clear(goal, v, [ASSISTANT, MEMBERS])).toBe(true);
});
