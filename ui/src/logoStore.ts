// Token logos the host keeps (Choice's, drawn again by the wallet), asked for as marks come on
// screen: the marks wanted in one moment go in one request, each is asked once while the
// popup is open (again, a few seconds on, while the host is still fetching logos), and every
// mark showing one is told when it arrives. A mark is a denom and the symbol drawn beside it:
// the host gives a logo only beside the name it was vetted under (run-8).

/** Denoms on other chains (Solana's, USDC elsewhere, an EVM chain's coin) and perp markets:
 *  Choice's lists are Injective's. */
const ELSEWHERE = /^(spl:|usdc:|native:|perp:|sol$)/;

/** The host's answer: the logos it keeps, by `markKey`, and whether it is fetching more. */
export type LogoAnswer = { logos: Record<string, string>; pending: boolean };
export type Mark = { denom: string; symbol: string };
/** A mark as the host's answer names it (a denom never holds "|"). */
export const markKey = (denom: string, symbol: string) => `${denom}|${symbol}`;

export class LogoStore {
  readonly #ask: (marks: Mark[]) => Promise<LogoAnswer>;
  readonly #retryMs: number;
  /** By `markKey`. */
  readonly #logos = new Map<string, string | null>();
  readonly #wanted = new Map<string, Mark>();
  readonly #listeners = new Set<() => void>();
  #scheduled = false;

  constructor(ask: (marks: Mark[]) => Promise<LogoAnswer>, retryMs = 5000) {
    this.#ask = ask;
    this.#retryMs = retryMs;
  }

  /** The logo kept for `denom` drawn beside `symbol`: a data URL, null when it has none,
   *  undefined until asked. */
  peek(denom: string, symbol: string): string | null | undefined {
    return this.#logos.get(markKey(denom, symbol));
  }

  /** Ask for `denom`'s logo beside `symbol`, with every other wanted now. */
  want(denom: string, symbol: string): void {
    const k = markKey(denom, symbol);
    if (ELSEWHERE.test(denom) || this.#logos.has(k) || this.#wanted.has(k)) return;
    this.#wanted.set(k, { denom, symbol });
    if (this.#scheduled) return;
    this.#scheduled = true;
    setTimeout(() => void this.#flush(), 0);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async #flush(): Promise<void> {
    this.#scheduled = false;
    const marks = [...this.#wanted.values()];
    this.#wanted.clear();
    for (const m of marks) this.#logos.set(markKey(m.denom, m.symbol), null);
    let logos: Record<string, unknown> = {};
    let pending = false;
    try {
      const got = await this.#ask(marks);
      if (typeof got?.logos === "object" && got.logos !== null) logos = got.logos;
      pending = got?.pending === true;
    } catch {
      // Letters, then: asked again only in a new popup.
    }
    let changed = false;
    const missing: Mark[] = [];
    for (const m of marks) {
      const k = markKey(m.denom, m.symbol);
      const logo = logos[k];
      if (typeof logo === "string" && logo.startsWith("data:image/")) {
        this.#logos.set(k, logo);
        changed = true;
      } else {
        missing.push(m);
      }
    }
    if (changed) for (const l of this.#listeners) l();
    // The host is still fetching Choice's logos: ask again for those it hadn't yet.
    if (pending && missing.length > 0) {
      setTimeout(() => {
        for (const m of missing) {
          const k = markKey(m.denom, m.symbol);
          if (this.#logos.get(k) !== null) continue;
          this.#logos.delete(k);
          this.want(m.denom, m.symbol);
        }
      }, this.#retryMs);
    }
  }
}
