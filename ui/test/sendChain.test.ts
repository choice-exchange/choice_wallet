import assert from "node:assert/strict";
import { test } from "node:test";

import { keepsRecipient } from "../src/sendChain.ts";

test("a recipient typed for one chain's token isn't kept for another chain's", () => {
  const inj = { chain: undefined };
  const base = { chain: "eip155:8453" };
  const sol = { chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };
  // Nothing typed yet (Home's Send, first pick).
  assert.equal(keepsRecipient(null, base), true);
  // The same chain: kept (another Injective token, another Base token).
  assert.equal(keepsRecipient(inj, { chain: undefined }), true);
  assert.equal(keepsRecipient(base, { chain: "eip155:8453" }), true);
  // Another chain: dropped, whichever way.
  assert.equal(keepsRecipient(inj, base), false);
  assert.equal(keepsRecipient(base, inj), false);
  assert.equal(keepsRecipient(inj, sol), false);
});
