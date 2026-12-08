import assert from "node:assert/strict";
import { test } from "node:test";

import { chainKey, keepsRecipient, UNKNOWN_CHAIN } from "../src/sendChain.ts";

test("a recipient entered for one chain's token isn't kept for another chain's", () => {
  const inj = chainKey({ chain: undefined });
  const base = chainKey({ chain: "eip155:8453" });
  // Nothing entered yet (Home's Send, first pick).
  assert.equal(keepsRecipient(null, { chain: "eip155:8453" }), true);
  // The same chain: kept (another Injective token, another Base token).
  assert.equal(keepsRecipient(inj, { chain: undefined }), true);
  assert.equal(keepsRecipient(base, { chain: "eip155:8453" }), true);
  // Another chain: dropped, whichever way.
  assert.equal(keepsRecipient(inj, { chain: "eip155:8453" }), false);
  assert.equal(keepsRecipient(base, { chain: undefined }), false);
  assert.equal(keepsRecipient(inj, { chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }), false);
  // Entered for a token the form can't name (a draft's, gone from the balances): no pick keeps it.
  assert.equal(keepsRecipient(UNKNOWN_CHAIN, { chain: undefined }), false);
  assert.equal(keepsRecipient(UNKNOWN_CHAIN, { chain: "eip155:8453" }), false);
});
