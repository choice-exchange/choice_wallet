// Run-2 C10 and run-8: only the user's own use holds off the auto-lock. A screen's timer that
// re-reads through a kept read's `reload` (the user's) restarts the auto-lock on every tick,
// so a screen left open would keep the wallet unlocked for good. Timers use `poll`.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const dir = new URL("../src/", import.meta.url);
const sources = readdirSync(dir)
  .filter((f) => /\.tsx?$/.test(f))
  .map((f) => [f, readFileSync(new URL(f, dir), "utf8")] as const);
const source = (name: string) => sources.find(([f]) => f === name)![1];

/** Each timer call's text, from `setInterval(` or `setTimeout(` to its matching `)`. */
function timers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/set(?:Interval|Timeout)\(/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
    }
    out.push(src.slice(m.index, i));
  }
  return out;
}

test("no timer re-reads through reload, which counts as the user's use", () => {
  const bad = sources.flatMap(([f, s]) => timers(s).filter((t) => /\breload\(/.test(t)).map((t) => `${f}: ${t.slice(0, 100)}`));
  assert.deepEqual(bad, []);
});

test("the perps screens' order timers send polls", () => {
  assert.ok(timers(source("Perps.tsx")).some((t) => t.includes("listed(true)")), "Perps.tsx: the orders timer reads with poll");
  assert.ok(timers(source("Inventory.tsx")).some((t) => /\bpoll\(\)/.test(t)), "Inventory.tsx: the orders timer polls");
});
