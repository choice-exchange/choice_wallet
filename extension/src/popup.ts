// The toolbar popup (and a site's approval window, `popup.html?approve=<id>`): the shared
// UI, talking to this extension's service worker.

import { mount, type Backend, type LedgerHost } from "@choice-wallet/ui";
import { APPROVAL_MAX_HEIGHT, APPROVAL_MIN_HEIGHT } from "./approvalSize";

// The Ledger kit is most of this page's code, and most users never plug one in: it loads
// (a separate file, ./ledger.ts and its packages) the first time a Ledger is asked for.
let ledger: Promise<LedgerHost> | null = null;
const device = () => (ledger ??= import("./ledger").then((m) => m.createLedger()));
const lazyLedger: LedgerHost = {
  pair: async () => (await device()).pair(),
  publicKeys: async (paths, onStep) => (await device()).publicKeys(paths, onStep),
  solanaKeys: async (paths, onStep) => (await device()).solanaKeys(paths, onStep),
  show: async (path, onStep) => (await device()).show(path, onStep),
  sign: async (req, onStep) => (await device()).sign(req, onStep),
};

const backend: Backend = {
  send(request) {
    return chrome.runtime.sendMessage(request);
  },
  copy(text) {
    return navigator.clipboard.writeText(text);
  },
  openLink(url) {
    if (url.startsWith("https://")) void chrome.tabs.create({ url });
  },
  // WebHID reaches a Ledger from the wallet's pages; picking one needs a tab, since the
  // browser's device chooser closes the popup.
  ...("hid" in navigator ? { ledger: lazyLedger } : {}),
  openLedgerPage(step) {
    void chrome.tabs.create({ url: chrome.runtime.getURL(`popup.html?ledger=${step === "solana" ? "solana" : "add"}`) });
  },
  onRefresh(listener) {
    const on = (message: unknown, sender: chrome.runtime.MessageSender) => {
      // Content scripts share the extension's ID: only the worker (no tab) may ask.
      if (sender.id === chrome.runtime.id && !sender.tab && (message as { choice?: unknown } | null)?.choice === "refresh") listener();
    };
    chrome.runtime.onMessage.addListener(on);
    return () => chrome.runtime.onMessage.removeListener(on);
  },
};

// The side panel's page is marked (panel.html); a tab is anything wider than the popup.
const view = document.documentElement.dataset["view"] === "panel" ? "panel" : window.innerWidth > 400 ? "tab" : "popup";
document.documentElement.dataset["view"] = view;
backend.view = view;
// The side panel opens only straight from a click, so the window is known before one.
let windowId: number | undefined;
void chrome.windows
  .getCurrent()
  .then((w) => (windowId = w.id))
  .catch(() => undefined);
backend.openView = (to) => {
  if (to === "tab") void chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") });
  else if (windowId !== undefined) void chrome.sidePanel.open({ windowId }).catch(() => undefined);
  if (view === "popup") window.close();
};

const params = new URLSearchParams(location.search);
const approve = params.get("approve");
if (approve) document.documentElement.dataset["window"] = "approve";
const ledgerStep = params.get("ledger");
mount(
  document.getElementById("root"),
  backend,
  approve && /^[0-9a-f]{32}$/.test(approve)
    ? {
        approve,
        // The window as tall as what it shows (its frame added), within the least and the most.
        // Only the approval window the worker opened (a popup window, this page its one tab):
        // the same page in a browser tab must never resize the user's browser.
        fit: (inner: number) => {
          // Never past the screen's bottom from where the window's top is, so its buttons stay
          // on screen on a short display.
          const top = Math.max(0, window.screenY - ((window.screen as Screen & { availTop?: number }).availTop ?? 0));
          const most = Math.min(APPROVAL_MAX_HEIGHT, window.screen.availHeight - top - 8);
          const height = Math.round(Math.min(most, Math.max(APPROVAL_MIN_HEIGHT, inner + window.outerHeight - window.innerHeight)));
          if (Math.abs(height - window.outerHeight) <= 2) return;
          void chrome.windows
            .getCurrent({ populate: true })
            .then((w) => (w.id === undefined || w.type !== "popup" || (w.tabs?.length ?? 0) > 1 ? undefined : chrome.windows.update(w.id, { height })))
            .catch(() => undefined);
        },
      }
    : ledgerStep === "add" || ledgerStep === "solana" ? { ledger: ledgerStep } : {},
);
