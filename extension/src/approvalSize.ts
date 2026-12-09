// The approval window's size. It opens about as tall as what it will show (the popup's own
// size plus the window's frame at most), then its page makes it exactly that tall, between
// the least and the most (./popup.ts): past the most, it scrolls.

export const APPROVAL = { width: 376, height: 620 };
/** The unlock screen's, and a connect's: frame included. */
export const APPROVAL_LOCKED_HEIGHT = 450;
export const APPROVAL_CONNECT_HEIGHT = 420;
export const APPROVAL_MIN_HEIGHT = 360;
/** The most its page grows it to, within the screen: past it, the request scrolls under an
 *  arrow, as MetaMask's does. */
export const APPROVAL_MAX_HEIGHT = 620;
