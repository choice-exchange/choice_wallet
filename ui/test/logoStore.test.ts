// The UI's logo store: the marks on screen in one moment are asked for together, each once
// (again while the host is still fetching); other chains' denoms aren't asked; marks are told
// when logos arrive.

import assert from "node:assert/strict";
import { test } from "node:test";

import { LogoStore } from "../src/logoStore.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

test("asked together, each once, and told when they arrive", async () => {
  const asks: string[][] = [];
  const store = new LogoStore(async (denoms) => {
    asks.push(denoms);
    return { logos: { inj: "https://example.com/x.png", usdt: "data:image/webp;base64,AAAA" }, pending: false };
  });
  let told = 0;
  store.subscribe(() => told++);
  for (const d of ["usdt", "sai", "usdt", "spl:mint", "usdc:base", "native:eip155:1", "perp:BTC", "sol", "inj"]) store.want(d);
  assert.equal(store.peek("usdt"), undefined);
  await tick();
  assert.deepEqual(asks, [["usdt", "sai", "inj"]]);
  assert.equal(store.peek("usdt"), "data:image/webp;base64,AAAA");
  // Only a data URL is taken; none is null, not asked again.
  assert.equal(store.peek("inj"), null);
  assert.equal(store.peek("sai"), null);
  assert.equal(told, 1);
  store.want("sai");
  await tick();
  assert.equal(asks.length, 1);
});

test("a failed ask leaves letters, quietly", async () => {
  const store = new LogoStore(async () => {
    throw new Error("down");
  });
  store.want("usdt");
  await tick();
  assert.equal(store.peek("usdt"), null);
});

test("while the host is still fetching, the ones it lacks are asked again until it's done", async () => {
  const asks: string[][] = [];
  const answers = [
    { logos: { usdt: "data:image/webp;base64,AAAA" }, pending: true },
    { logos: {}, pending: true },
    { logos: { sai: "data:image/webp;base64,BBBB" }, pending: false },
  ];
  const store = new LogoStore(async (denoms) => {
    asks.push(denoms);
    return answers[asks.length - 1] ?? { logos: {}, pending: false };
  }, 10);
  let told = 0;
  store.subscribe(() => told++);
  for (const d of ["usdt", "sai", "kiwi"]) store.want(d);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(asks, [["usdt", "sai", "kiwi"], ["sai", "kiwi"], ["sai", "kiwi"]]);
  assert.equal(store.peek("sai"), "data:image/webp;base64,BBBB");
  assert.equal(store.peek("kiwi"), null);
  assert.equal(told, 2);
});

test("an answer of the wrong shape is letters", async () => {
  const store = new LogoStore(async () => ({ usdt: "data:image/webp;base64,AAAA" }) as never);
  store.want("usdt");
  await tick();
  assert.equal(store.peek("usdt"), null);
});
