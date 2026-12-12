// The wallet's storage is kept from content scripts by the browser's access level for it
// (`chrome.storage.local.setAccessLevel`). A browser that refuses the level would leave the
// vault, sealed secrets, grants and endpoints open to every page's content-script world, so
// nothing is read or written there until the browser has set it: refused, every read and
// write fails, and the wallet doesn't run rather than run open (run-8). A browser without
// the method at all stops the worker before this (it throws at start).

import type { Store } from "./host/service";

export const UNPROTECTED = "This browser didn't let Choice Wallet keep its storage from web pages, so the wallet won't run here. Update the browser.";

/** `s`, used only once `protectedBy` resolves; if it rejects, every call throws. */
export function guarded(s: Store, protectedBy: Promise<unknown>): Store {
  const ok = protectedBy.then(
    () => true,
    () => false,
  );
  const check = async () => {
    if (!(await ok)) throw new Error(UNPROTECTED);
  };
  return {
    get: async (keys) => (await check(), s.get(keys)),
    set: async (items) => (await check(), s.set(items)),
    remove: async (keys) => (await check(), s.remove(keys)),
    ...(s.keys ? { keys: async () => (await check(), s.keys!()) } : {}),
  };
}
