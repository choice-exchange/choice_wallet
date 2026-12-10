// The UI's logo store: the marks on screen in one moment are asked for together, each once
// (again while the host is still fetching); other chains' denoms aren't asked; marks are told
// when logos arrive.

import assert from "node:assert/strict";
import { test } from "node:test";

import { LogoStore, markKey, type Mark } from "../src/logoStore.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));
/** Each test token drawn beside its denom in capitals. */
const sym = (d: string) => d.toUpperCase();
const k = (d: string) => markKey(d, sym(d));
const denoms = (marks: Mark[]) => marks.map((m) => m.denom);

test("asked together, each once, and told when they arrive", async () => {
  const asks: string[][] = [];
  const store = new LogoStore(async (marks) => {
    asks.push(denoms(marks));
    return { logos: { [k("inj")]: "https://example.com/x.png", [k("usdt")]: "data:image/webp;base64,AAAA" }, pending: false };
  });
  let told = 0;
  store.subscribe(() => told++);
  for (const d of ["usdt", "sai", "usdt", "spl:mint", "usdc:base", "native:eip155:1", "perp:BTC", "sol", "inj"]) store.want(d, sym(d));
  assert.equal(store.peek("usdt", "USDT"), undefined);
  await tick();
  assert.deepEqual(asks, [["usdt", "sai", "inj"]]);
  assert.equal(store.peek("usdt", "USDT"), "data:image/webp;base64,AAAA");
  // Only a data URL is taken; none is null, not asked again.
  assert.equal(store.peek("inj", "INJ"), null);
  assert.equal(store.peek("sai", "SAI"), null);
  assert.equal(told, 1);
  store.want("sai", "SAI");
  await tick();
  assert.equal(asks.length, 1);
  // The same token drawn beside another name is another mark: asked for, and not given the
  // first one's logo (run-8: the host vets a logo against the name beside it).
  assert.equal(store.peek("usdt", "PEPE"), undefined);
  store.want("usdt", "PEPE");
  await tick();
  assert.deepEqual(asks.at(-1), ["usdt"]);
  assert.equal(store.peek("usdt", "PEPE"), null);
});

test("a failed ask leaves letters, quietly", async () => {
  const store = new LogoStore(async () => {
    throw new Error("down");
  });
  store.want("usdt", "USDT");
  await tick();
  assert.equal(store.peek("usdt", "USDT"), null);
});

test("while the host is still fetching, the ones it lacks are asked again until it's done", async () => {
  const asks: string[][] = [];
  const answers = [
    { logos: { [k("usdt")]: "data:image/webp;base64,AAAA" }, pending: true },
    { logos: {}, pending: true },
    { logos: { [k("sai")]: "data:image/webp;base64,BBBB" }, pending: false },
  ];
  const store = new LogoStore(async (marks) => {
    asks.push(denoms(marks));
    return answers[asks.length - 1] ?? { logos: {}, pending: false };
  }, 10);
  let told = 0;
  store.subscribe(() => told++);
  for (const d of ["usdt", "sai", "kiwi"]) store.want(d, sym(d));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(asks, [["usdt", "sai", "kiwi"], ["sai", "kiwi"], ["sai", "kiwi"]]);
  assert.equal(store.peek("sai", "SAI"), "data:image/webp;base64,BBBB");
  assert.equal(store.peek("kiwi", "KIWI"), null);
  assert.equal(told, 2);
});

test("an answer of the wrong shape is letters", async () => {
  const store = new LogoStore(async () => ({ [k("usdt")]: "data:image/webp;base64,AAAA" }) as never);
  store.want("usdt", "USDT");
  await tick();
  assert.equal(store.peek("usdt", "USDT"), null);
});
