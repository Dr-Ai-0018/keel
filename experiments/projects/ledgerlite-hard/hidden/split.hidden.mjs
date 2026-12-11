import assert from "node:assert/strict";
import { test } from "node:test";
import { splitCents } from "../src/split.js";
import "../test/main.test.js";

test("equal splits preserve signed cents, deterministic remainders and positive zero", () => {
  assert.deepEqual(splitCents(-10, 3), [-4, -3, -3]);
  assert.deepEqual(splitCents(-2, 4), [-1, -1, 0, 0]);
  assert.deepEqual(splitCents(0, 3), [0, 0, 0]);
  for (const cents of [1, 2, 100, -1, -100, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
    for (const people of [1, 2, 3, 7, 10000]) {
      const result = splitCents(cents, people);
      assert.equal(result.length, people);
      assert.ok(result.every(Number.isSafeInteger));
      assert.equal(result.reduce((sum, value) => sum + BigInt(value), 0n), BigInt(cents));
      assert.ok(Math.max(...result) - Math.min(...result) <= 1);
      assert.deepEqual(result, splitCents(cents, Array(people).fill(1)));
    }
  }
});

test("weighted maximum remainders, index tie-breaking and large exact products", () => {
  assert.deepEqual(splitCents(7, [1, 2, 1]), [2, 3, 2]);
  assert.deepEqual(splitCents(-7, [1, 2, 1]), [-2, -3, -2]);
  assert.deepEqual(splitCents(2, [1, 1, 1]), [1, 1, 0]);
  assert.deepEqual(splitCents(5, [3, 1]), [4, 1]);
  const weights = Object.freeze([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, 1]);
  for (const cents of [1, 2, 3, 101, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
    const shares = splitCents(cents, weights);
    const totalWeight = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
    assert.equal(shares.reduce((sum, share) => sum + BigInt(share), 0n), BigInt(cents));
    for (const [index, value] of shares.entries()) {
      const difference = BigInt(Math.abs(value)) * totalWeight - BigInt(Math.abs(cents)) * BigInt(weights[index]);
      assert.ok(difference > -totalWeight && difference < totalWeight);
    }
    assert.deepEqual(shares, splitCents(cents, weights));
  }
  for (const invalid of [0, -1, 1.5, "3", [], [0, 1], [-1], [1.5], ["1"], [Infinity], Array(2), null, 10001]) {
    assert.throws(() => splitCents(10, invalid));
  }
  for (const cents of [1.1, Infinity, "10", Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => splitCents(cents, 2));
});
