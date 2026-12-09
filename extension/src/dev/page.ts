// Dev builds only (`npm run dev`; never in dist/). Polls the build stamp: a new UI reloads
// this page; a service worker, vault or manifest newer than the one running (the worker
// notes its build when installed) reloads the whole extension, which closes this page, so a
// page open in a tab asks the worker to reopen it.

const STAMP = chrome.runtime.getURL("dev-build.json");
let last: { page: string; worker: string } | null = null;

setInterval(() => {
  void (async () => {
    try {
      const now = (await (await fetch(STAMP, { cache: "no-store" })).json()) as { page: string; worker: string };
      // Against the build the running worker was installed from, not the first one this page
      // saw: a worker rebuilt while no wallet page was open is caught too.
      const { dev_worker } = await chrome.storage.local.get(["dev_worker"]);
      if (now.worker !== dev_worker) {
        // Not an approval window: its request goes with the worker, and reopened in a tab it
        // would only say so.
        if ((await chrome.tabs.getCurrent()) && !new URLSearchParams(location.search).has("approve")) await chrome.storage.local.set({ dev_reopen: location.href });
        chrome.runtime.reload();
      } else if (last && now.page !== last.page) {
        location.reload();
      }
      last = now;
    } catch {
      // Mid-build: try again next tick.
    }
  })();
}, 1000);
