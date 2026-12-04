// Token logos the host keeps (Choice's, drawn again by the wallet), asked for as marks come on
// screen: the denoms wanted in one moment go in one request, each is asked once while the
// popup is open (again, a few seconds on, while the host is still fetching logos), and every
// mark showing one is told when it arrives.

/** Denoms on other chains (Solana's, USDC elsewhere, an EVM chain's coin) and perp markets:
 *  Choice's lists are Injective's. */
const ELSEWHERE = /^(spl:|usdc:|native:|perp:|sol$)/;

/** The host's answer: the logos it keeps, and whether it is fetching more. */
export type LogoAnswer = { logos: Record<string, string>; pending: boolean };

export class LogoStore {
  readonly #ask: (denoms: string[]) => Promise<LogoAnswer>;
  readonly #retryMs: number;
  readonly #logos = new Map<string, string | null>();
  readonly #wanted = new Set<string>();
  readonly #listeners = new Set<() => void>();
  #scheduled = false;

  constructor(ask: (denoms: string[]) => Promise<LogoAnswer>, retryMs = 5000) {
    this.#ask = ask;
    this.#retryMs = retryMs;
  }

  /** The logo kept for `denom`: a data URL, null when it has none, undefined until asked. */
  peek(denom: string): string | null | undefined {
    return this.#logos.get(denom);
  }

  /** Ask for `denom`'s logo, with every other wanted now. */
  want(denom: string): void {
    if (ELSEWHERE.test(denom) || this.#logos.has(denom) || this.#wanted.has(denom)) return;
    this.#wanted.add(denom);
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
    const denoms = [...this.#wanted];
    this.#wanted.clear();
    for (const d of denoms) this.#logos.set(d, null);
    let logos: Record<string, unknown> = {};
    let pending = false;
    try {
      const got = await this.#ask(denoms);
      if (typeof got?.logos === "object" && got.logos !== null) logos = got.logos;
      pending = got?.pending === true;
    } catch {
      // Letters, then: asked again only in a new popup.
    }
    let changed = false;
    const missing: string[] = [];
    for (const d of denoms) {
      const logo = logos[d];
      if (typeof logo === "string" && logo.startsWith("data:image/")) {
        this.#logos.set(d, logo);
        changed = true;
      } else {
        missing.push(d);
      }
    }
    if (changed) for (const l of this.#listeners) l();
    // The host is still fetching Choice's logos: ask again for those it hadn't yet.
    if (pending && missing.length > 0) {
      setTimeout(() => {
        for (const d of missing) {
          if (this.#logos.get(d) !== null) continue;
          this.#logos.delete(d);
          this.want(d);
        }
      }, this.#retryMs);
    }
  }
}
