// Run-8: the worker discarded a refusal of storage.local's access level, so on such a browser
// the vault and sealed secrets stayed open to content scripts. Refused, the store is unusable.

import assert from "node:assert/strict";
import { test } from "node:test";

import { guarded, UNPROTECTED } from "../src/storageGuard";
import type { Store } from "../src/host/service";

function memory(): Store & { writes: number } {
  const m = new Map<string, unknown>();
  const s = {
    writes: 0,
    get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => m.has(k)).map((k) => [k, m.get(k)])),
    set: async (items: Record<string, unknown>) => {
      s.writes++;
      for (const [k, v] of Object.entries(items)) m.set(k, v);
    },
    remove: async (keys: string[]) => void keys.forEach((k) => m.delete(k)),
    keys: async () => [...m.keys()],
  };
  return s;
}

test("storage the browser refused to protect is never read or written", async () => {
  const inner = memory();
  const refused = Promise.reject(new Error("setAccessLevel failed"));
  const s = guarded(inner, refused);
  for (const call of [() => s.set({ vault: "x" }), () => s.get(["vault"]), () => s.remove(["vault"]), () => s.keys!()]) await assert.rejects(call(), { message: UNPROTECTED });
  assert.equal(inner.writes, 0);
});

test("storage is used once the browser protects it, and not before", async () => {
  const inner = memory();
  let protect!: () => void;
  const s = guarded(
    inner,
    new Promise<void>((r) => (protect = r)),
  );
  const write = s.set({ vault: "x" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inner.writes, 0, "written before the level was set");
  protect();
  await write;
  assert.deepEqual(await s.get(["vault"]), { vault: "x" });
});
