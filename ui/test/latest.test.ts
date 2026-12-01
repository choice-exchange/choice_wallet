// Repeated reads: none on top of another, none dropped, and the timer's pace.

import assert from "node:assert/strict";
import { test } from "node:test";

import { due, GIVE_UP_MS, Latest, WAIT_FOR_MS } from "../src/latest.ts";

/** A read whose answer the test gives. */
function held(l: Latest, timer: boolean, shown: string[], name: string) {
  let answer = () => {};
  let asked = false;
  const done = l.read(timer, async (current) => {
    asked = true;
    await new Promise<void>((r) => (answer = r));
    if (current()) shown.push(name);
  });
  return { asked: () => asked, answer: () => (answer(), done) };
}

test("the timer never asks on top of a read still out, and the slow answer is shown", async () => {
  const l = new Latest();
  const shown: string[] = [];
  const slow = held(l, true, shown, "slow");
  assert.equal(held(l, true, shown, "tick").asked(), false);
  await slow.answer();
  assert.deepEqual(shown, ["slow"]);
  const next = held(l, true, shown, "next");
  assert.ok(next.asked(), "once it answered, the timer asks again");
  await next.answer();
  assert.deepEqual(shown, ["slow", "next"]);
});

test("what isn't the timer's asks at once; an older answer never replaces a newer one", async () => {
  const l = new Latest();
  const shown: string[] = [];
  const before = held(l, true, shown, "before");
  const landed = held(l, false, shown, "landed");
  assert.ok(landed.asked());
  await landed.answer();
  await before.answer();
  assert.deepEqual(shown, ["landed"]);
});

test("after a reset, what was asked for the last account is dropped and doesn't hold off the next", async () => {
  const l = new Latest();
  const shown: string[] = [];
  const old = held(l, true, shown, "old account");
  l.reset();
  const now = held(l, true, shown, "new account");
  assert.ok(now.asked());
  await old.answer();
  assert.deepEqual(shown, []);
  await now.answer();
  assert.deepEqual(shown, ["new account"]);
});

test("a read that fails, or never answers, doesn't stop the timer", async () => {
  let at = 0;
  const l = new Latest(() => at);
  await assert.rejects(l.read(true, () => Promise.reject(new Error("down"))));
  held(l, true, [], "hung");
  assert.equal(held(l, true, [], "tick").asked(), false);
  at = GIVE_UP_MS;
  assert.ok(held(l, true, [], "tick").asked());
});

test("the timer: every third tick, every one for two minutes after Receive", () => {
  const t = 1_000_000;
  assert.equal(due(t + 5_000, t, null), null);
  assert.equal(due(t + 10_000, t, null), null);
  assert.equal(due(t + 14_990, t, null), "full", "a read started just after its tick");
  assert.equal(due(t + 5_000, t, t), "quick");
  assert.equal(due(t + 15_000, t, t), "full");
  assert.equal(due(t + WAIT_FOR_MS, t + WAIT_FOR_MS - 5_000, t), null);
  assert.equal(due(t, t, t + 60_000), null, "a time still to come (the clock was set back)");
});
