// Content script, in the extension's isolated world: carries a page's requests (from
// ./inpage.ts) to the service worker, and the worker's "something changed" back. It adds
// only the page's icon, for the approval window to show beside the host: the worker learns
// the page's origin from the browser, and only the top frame of a tab gets this script.

import { MAX_REQUEST } from "./limits";

const TO_RELAY = "choice-wallet:relay";
const TO_PAGE = "choice-wallet:page";

/** The page's icon: the largest it names (a touch icon is drawn for a tile like the approval
 *  window's), else /favicon.ico. An address; the approval window loads it. */
function pageIcon(): string | undefined {
  if (typeof document === "undefined") return undefined;
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i], link[rel~="apple-touch-icon" i]')].filter((l) => l.href);
  const side = (l: HTMLLinkElement) => {
    if (/apple-touch-icon/i.test(l.rel)) return 180;
    if (/svg/i.test(l.type) || /\.svg(\?|$)/i.test(l.href)) return 512;
    return Math.max(16, ...[...l.sizes].map((s) => parseInt(s, 10) || 0));
  };
  const best = links.filter((l) => l.href.length <= 32_768).sort((a, b) => side(b) - side(a))[0];
  return best?.href ?? `${location.origin}/favicon.ico`;
}

type Reply = { result?: unknown; error?: { code: number; message: string } };

const gone = { code: 4900, message: "Choice Wallet isn't available here. Reload the page." };

window.addEventListener("message", (e: MessageEvent) => {
  // Only this window's own messages: never a frame's, never another window's.
  if (e.source !== window || typeof e.data !== "object" || e.data === null) return;
  const { target, id, method, params } = e.data as { target?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (target !== TO_RELAY || typeof id !== "number" || typeof method !== "string") return;
  const answer = (r: Reply) => window.postMessage({ target: TO_PAGE, id, ...("error" in r && r.error ? { error: r.error } : { result: r.result }) }, "/");
  // Too large is refused here, before the browser copies it into the worker.
  let size: number;
  try {
    size = JSON.stringify({ method, params }).length;
  } catch {
    return answer({ error: { code: -32602, message: "The request can't be read." } });
  }
  if (size > MAX_REQUEST) return answer({ error: { code: -32602, message: "Request too large." } });
  try {
    const icon = pageIcon();
    chrome.runtime.sendMessage({ method, params, ...(icon ? { icon } : {}) }).then(
      (r: Reply | undefined) => answer(r ?? { error: gone }),
      () => answer({ error: gone }),
    );
  } catch {
    // The extension was reloaded or removed under this page.
    answer({ error: gone });
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || typeof message !== "object" || message === null) return;
  const choice = (message as { choice?: unknown }).choice;
  // The worker asks which site this tab is on, to tell only connected sites (./notify.ts).
  // The answer stays in the extension; the page sees nothing.
  if (choice === "origin") sendResponse(window.location.origin);
  // Only for the site it was meant for: the tab may have moved on since it said which.
  if (choice === "changed" && (message as { origin?: unknown }).origin === window.location.origin) window.postMessage({ target: TO_PAGE, event: "changed" }, "/");
});
