// An account's mark, from its address: the same every time, different between accounts.

import assert from "node:assert/strict";
import { test } from "node:test";

import { identicon } from "../src/identicon.ts";

test("one address always draws the same mark, whatever its case", () => {
  const a = "inj1npvwllfr9dqr8erajqqr29s05kklsfcvhv90dz";
  assert.deepEqual(identicon(a), identicon(a));
  assert.deepEqual(identicon(a), identicon(` ${a.toUpperCase()} `));
});

test("accounts side by side draw marks apart", () => {
  const marks = Array.from({ length: 50 }, (_, i) => identicon(`inj1account${i}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`));
  const looks = new Set(marks.map((m) => `${m.from} ${m.to} ${m.shape}`));
  assert.equal(looks.size, marks.length);
  // Every shape turns up, and the two colours are never the same.
  assert.equal(new Set(marks.map((m) => m.shape)).size, 4);
  assert.ok(marks.every((m) => m.from !== m.to));
});
