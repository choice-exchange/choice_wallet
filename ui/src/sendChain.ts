// Send's recipient across a change of token: what was typed for one chain's token (an
// address, a memo) is kept only for a token on the same chain.

/** The chain a recipient was entered for, as `enteredFor` takes it: Injective is "". */
export const chainKey = (t: { chain?: string | undefined }): string => t.chain ?? "";

/** Entered for a token the form can't name (a draft's, gone from the balances): no chain's. */
export const UNKNOWN_CHAIN = "?";

/** Whether the recipient entered for the chain `enteredFor` (chainKey, UNKNOWN_CHAIN, or null
 *  when nothing was entered) still holds for `next`: only on the same chain, as an address
 *  meant for one chain may be nobody's on another (an exchange's Injective 0x deposit
 *  address isn't its Base one). */
export function keepsRecipient(enteredFor: string | null, next: { chain?: string | undefined }): boolean {
  return enteredFor === null || enteredFor === chainKey(next);
}
