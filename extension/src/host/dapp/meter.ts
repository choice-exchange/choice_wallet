// What a site may have the wallet send for it on the user's endpoints: the reads it forwards
// (EVM READS) and the transactions it broadcasts (choice_sendTx). Those endpoints are the
// ones the wallet's own reads and a review's simulation use, so a site's requests are
// counted per origin (in flight, their bytes, and a rate), and all sites together get a
// share, the rest kept for the wallet's own reads. A request over any of them is answered
// at once, before anything is sent (run-8 NV9, NV13).

/** Requests one site may have in flight at once, and their bytes. */
export const SITE_IN_FLIGHT = 8;
export const SITE_REQUEST_BYTES = 2 * 1024 * 1024;
/** One site's rate: a burst, then this many a second. */
export const SITE_BURST = 60;
export const SITE_PER_SECOND = 6;
/** All sites together: requests in flight, and a rate. */
export const SITES_IN_FLIGHT = 16;
export const SITES_BURST = 120;
export const SITES_PER_SECOND = 12;

/** A site asked for more than its share: it isn't sent. */
export class Limited extends Error {
  override name = "Limited";
  constructor() {
    super("Too many requests from this site. Try again shortly.");
  }
}

interface Bucket {
  tokens: number;
  at: number;
}

interface Site extends Bucket {
  inFlight: number;
  bytes: number;
}

/** Sites kept at once: an idle one (nothing in flight, its bucket full) is forgotten first. */
const MAX_SITES = 256;

export type Metered = <T>(origin: string, bytes: number, work: () => Promise<T>) => Promise<T>;

export function createMeter(now: () => number = Date.now): Metered {
  const sites = new Map<string, Site>();
  const all: Bucket & { inFlight: number } = { tokens: SITES_BURST, at: now(), inFlight: 0 };

  const refill = (b: Bucket, burst: number, perSecond: number) => {
    const t = now();
    b.tokens = Math.min(burst, b.tokens + (Math.max(0, t - b.at) / 1000) * perSecond);
    b.at = t;
  };

  const siteOf = (origin: string): Site => {
    let s = sites.get(origin);
    if (s) return s;
    if (sites.size >= MAX_SITES) {
      for (const [o, x] of sites) {
        refill(x, SITE_BURST, SITE_PER_SECOND);
        if (x.inFlight === 0 && x.tokens >= SITE_BURST) sites.delete(o);
      }
    }
    s = { tokens: SITE_BURST, at: now(), inFlight: 0, bytes: 0 };
    sites.set(origin, s);
    return s;
  };

  return async (origin, bytes, work) => {
    const s = siteOf(origin);
    refill(s, SITE_BURST, SITE_PER_SECOND);
    refill(all, SITES_BURST, SITES_PER_SECOND);
    if (s.inFlight >= SITE_IN_FLIGHT || s.bytes + bytes > SITE_REQUEST_BYTES || s.tokens < 1) throw new Limited();
    if (all.inFlight >= SITES_IN_FLIGHT || all.tokens < 1) throw new Limited();
    s.tokens -= 1;
    all.tokens -= 1;
    s.inFlight++;
    s.bytes += bytes;
    all.inFlight++;
    try {
      return await work();
    } finally {
      s.inFlight--;
      s.bytes -= bytes;
      all.inFlight--;
    }
  };
}
