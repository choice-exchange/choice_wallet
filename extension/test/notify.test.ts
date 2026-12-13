// Review: "something changed" reaches only connected sites' tabs. It used to go to every
// tab, so a site that never connected saw a ping each time the user locked, unlocked,
// switched account, or connected another site.

import assert from "node:assert/strict";
import { test } from "node:test";

import { notifyConnected, type NotifyIo } from "../src/notify";

function tabs(origins: Record<number, string | null>, connected: string[], listed: string[] = []) {
  const told: number[] = [];
  const said: string[] = [];
  const io: NotifyIo = {
    connected: async () => connected,
    blocked: async (o) => {
      if (o === "https://unchecked.example") throw new Error("no list");
      return listed.includes(o);
    },
    tabs: async () => Object.keys(origins).map(Number),
    originOf: async (t) => {
      if (origins[t] === null) throw new Error("no relay in this tab");
      return origins[t]!;
    },
    tell: (t, origin) => {
      told.push(t);
      said.push(origin);
    },
  };
  return { io, told, said };
}

test("only connected sites' tabs hear that something changed", async () => {
  const { io, told, said } = tabs({ 1: "https://app.example", 2: "https://tracker.example", 3: "https://app.example", 4: null }, ["https://app.example"]);
  await notifyConnected(io);
  assert.deepEqual(told.sort(), [1, 3]);
  // Each ping names the site it is for, which the relay checks against its page.
  assert.deepEqual(said, ["https://app.example", "https://app.example"]);
});

test("nobody connected: no tab hears anything", async () => {
  const { io, told } = tabs({ 1: "https://app.example", 2: "https://tracker.example" }, []);
  await notifyConnected(io);
  assert.deepEqual(told, []);
});

test("a site just disconnected (or every site a reset dropped) still hears it", async () => {
  let t = tabs({ 1: "https://app.example", 2: "https://tracker.example" }, []);
  await notifyConnected(t.io, "https://app.example");
  assert.deepEqual(t.told, [1]);
  t = tabs({ 1: "https://a.example", 2: "https://b.example", 3: "https://tracker.example" }, []);
  await notifyConnected(t.io, ["https://a.example", "https://b.example"]);
  assert.deepEqual(t.told.sort(), [1, 2]);
});

test("a site a blocklist names hears nothing, even as one just disconnected or reset (run-10)", async () => {
  // Reset and Forgot password pass every grant, and a removal its site, as `also`: the list
  // applies to them as to the connected sites.
  const t = tabs({ 1: "https://app.example", 2: "https://phish.example", 3: "https://unchecked.example" }, [], ["https://phish.example"]);
  await notifyConnected(t.io, ["https://app.example", "https://phish.example", "https://unchecked.example"]);
  assert.deepEqual(t.told, [1]);
  const u = tabs({ 1: "https://phish.example" }, [], ["https://phish.example"]);
  await notifyConnected(u.io, "https://phish.example");
  assert.deepEqual(u.told, []);
});
