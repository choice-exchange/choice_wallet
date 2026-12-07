// Send's recipient across a change of token: what was typed for one chain's token (an
// address, a memo) is kept only for a token on the same chain.

/** Whether the recipient typed for `was` still holds for `next`: only on the same chain, as
 *  an address meant for one chain may be nobody's on another (an exchange's Injective 0x
 *  deposit address isn't its Base one). `was` is the form's token, or the one it had when
 *  Back went to the token list; none, nothing was typed. */
export function keepsRecipient(was: { chain?: string | undefined } | null | undefined, next: { chain?: string | undefined }): boolean {
  return !was || (was.chain ?? "") === (next.chain ?? "");
}
