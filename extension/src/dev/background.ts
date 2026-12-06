// Dev builds only: the real service worker, plus a DEV badge on the toolbar icon, the build it
// was installed from, and the reopening of a wallet tab that a dev reload closed (see
// ./page.ts).

// Made-up NFTs for the NFT screens, set before the service starts.
import "./nfts";
import "../background";

void chrome.action.setBadgeText({ text: "DEV" });
void chrome.action.setBadgeBackgroundColor({ color: "#fdc70c" });

chrome.runtime.onInstalled.addListener(() => {
  // The build this worker's code came from: it changes only on install or reload, so a page
  // that finds a newer one on disk knows the worker is stale, however long ago it was built.
  void fetch(chrome.runtime.getURL("dev-build.json"), { cache: "no-store" })
    .then((r) => r.json() as Promise<{ worker: string }>)
    .then(({ worker }) => chrome.storage.local.set({ dev_worker: worker }))
    .catch(() => {});
  void chrome.storage.local.get(["dev_reopen"]).then(({ dev_reopen }) => {
    if (typeof dev_reopen !== "string" || !dev_reopen.startsWith(chrome.runtime.getURL(""))) return;
    void chrome.storage.local.remove(["dev_reopen"]);
    void chrome.tabs.create({ url: dev_reopen });
  });
});
