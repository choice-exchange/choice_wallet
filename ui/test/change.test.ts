import assert from "node:assert/strict";
import { test } from "node:test";

import { change24h, changeText } from "../src/change.ts";

const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test("24h change: today's amounts at yesterday's prices", () => {
  const one = change24h([{ usd: 110, change24h: 0.1 }]);
  near(one?.usd, 10);
  near(one?.pct, 0.1);
  // Up 10 and down 10 from 100 each.
  near(change24h([{ usd: 110, change24h: 0.1 }, { usd: 90, change24h: -0.1 }])?.usd, 0);
  near(change24h([{ usd: 50, change24h: -0.5 }])?.usd, -50);
});

test("24h change: only when nearly all of the total's value is covered", () => {
  // Nothing priced held: no move, shown as one.
  assert.deepEqual(change24h([]), { usd: 0, pct: 0 });
  assert.deepEqual(change24h([{ usd: 0, change24h: 0.1 }]), { usd: 0, pct: 0 });
  assert.equal(change24h([{ usd: 100 }]), null);
  assert.equal(change24h([{ usd: 80, change24h: 0.1 }, { usd: 20 }]), null);
  assert.ok(change24h([{ usd: 95, change24h: 0.1 }, { usd: 5 }]));
  // What has no price isn't in the total either.
  assert.ok(change24h([{ usd: 95, change24h: 0.1 }, {}]));
  assert.equal(change24h([{ usd: 1, change24h: -1 }]), null);
});

test("24h change in words", () => {
  assert.deepEqual(changeText({ usd: 0.21, pct: 0.062 }), { text: "+$0.21 (+6.20%)", dir: "up" });
  assert.deepEqual(changeText({ usd: -1234.5, pct: -0.1 }), { text: "-$1,234.50 (-10.00%)", dir: "down" });
  assert.deepEqual(changeText({ usd: 0.001, pct: 0.02 }), { text: "+<$0.01 (+2.00%)", dir: "up" });
  assert.deepEqual(changeText({ usd: 3, pct: 0.00001 }), { text: "+$3.00 (0.00%)", dir: "up" });
  assert.deepEqual(changeText({ usd: -0, pct: -0 }), { text: "+$0.00 (+0.00%)", dir: "flat" });
});
