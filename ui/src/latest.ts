// Reads that repeat (a timer, the user coming back, the host saying something landed), so a
// slow one is neither asked again on top of itself nor thrown away.
//
// - A timer's read is skipped while one is on its way; any other starts at once.
// - An answer counts unless a read started later was answered first, or the reads were for
//   another account or network (`reset`).

/** A read that never answers (a stopped service worker) holds off the timer's this long. */
export const GIVE_UP_MS = 60_000;

export class Latest {
  #seq = 0;
  /** The newest read that was answered, or the last one before a reset. */
  #done = 0;
  #out = new Map<number, number>();
  #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Nothing asked so far counts any more. */
  reset(): void {
    this.#done = this.#seq;
    this.#out.clear();
  }

  /** Ask, unless `timer` and a read is already out. `current()` says, once, whether the
   *  answer that just came still counts; called only for an answer to show. */
  async read(timer: boolean, ask: (current: () => boolean) => Promise<void>): Promise<void> {
    if (timer && [...this.#out.values()].some((at) => this.#now() - at < GIVE_UP_MS)) return;
    const n = ++this.#seq;
    this.#out.set(n, this.#now());
    try {
      await ask(() => {
        if (n <= this.#done) return false;
        this.#done = n;
        return true;
      });
    } finally {
      this.#out.delete(n);
    }
  }
}

/** Home's timer: every `REFRESH_MS`, or every `WAITING_MS` for `WAIT_FOR_MS` after the
 *  Receive screen was open, when funds are on their way. */
export const REFRESH_MS = 15_000;
export const WAITING_MS = 5_000;
export const WAIT_FOR_MS = 2 * 60_000;

/** Whether the timer reads now, and whether it is only for the funds on their way (`quick`:
 *  the rest waits for its own turn). `waiting`: when Receive was last open. */
export function due(now: number, lastFull: number, waiting: number | null): "full" | "quick" | null {
  // Half a tick early counts: a read starts a little after its tick, and would miss the third
  // one after it by that much.
  if (now - lastFull >= REFRESH_MS - WAITING_MS / 2) return "full";
  return waiting !== null && now >= waiting && now - waiting < WAIT_FOR_MS ? "quick" : null;
}
