// A site's icon, as its page names it: only what an <img> in the approval window may load.

import assert from "node:assert/strict";
import { test } from "node:test";

import { siteIcon } from "../src/host/service";

test("a site's icon: https or a small image data URL, nothing else", () => {
  assert.equal(siteIcon("https://evm.choice.exchange/favicon.ico"), "https://evm.choice.exchange/favicon.ico");
  assert.equal(siteIcon("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(siteIcon("data:image/svg+xml;base64,PHN2Zy8+"), "data:image/svg+xml;base64,PHN2Zy8+");
  for (const no of ["http://site.example/favicon.ico", "javascript:alert(1)", "data:text/html;base64,PGgxPg==", "https://user:pw@site.example/i.png", "chrome-extension://abc/i.png", "", 42, null]) {
    assert.equal(siteIcon(no), null, String(no));
  }
  assert.equal(siteIcon(`data:image/png;base64,${"A".repeat(40_000)}`), null);
});
