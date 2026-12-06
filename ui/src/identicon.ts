// An account's mark, drawn from its address: two colours in a gradient and one simple shape
// over it, the same wherever the account shows and different from account to account. Nothing
// is fetched or kept: the address alone decides it. A look, not a proof of anything: the
// address is still what says which account it is.

/** FNV-1a, 32 bits: small, and the same in every browser. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A run of numbers from one seed (xorshift32), each in [0, 1). */
function stream(seed: number): () => number {
  let x = seed || 0x9e3779b9;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

export type Shape = "orb" | "ring" | "crescent" | "band";
const SHAPES: readonly Shape[] = ["orb", "ring", "crescent", "band"];

export type Identicon = {
  /** The gradient's two colours, as CSS. */
  from: string;
  to: string;
  /** Which way the gradient runs, in degrees. */
  angle: number;
  shape: Shape;
  /** The shape's colour, as CSS, drawn over the gradient. */
  tint: string;
  /** Where the shape sits, on a 40-unit square; and its size and turn. */
  x: number;
  y: number;
  size: number;
  turn: number;
};

/** The mark for `seed` (an address). */
export function identicon(seed: string): Identicon {
  const next = stream(fnv(seed.trim().toLowerCase()));
  const hue = Math.floor(next() * 360);
  // The second colour a fair way round the wheel, either way: never muddy, never the same.
  const hue2 = (hue + (next() < 0.5 ? 1 : -1) * (50 + Math.floor(next() * 90)) + 360) % 360;
  const sat = 48 + Math.floor(next() * 20);
  return {
    from: `hsl(${hue} ${sat}% 56%)`,
    to: `hsl(${hue2} ${sat}% 36%)`,
    angle: Math.floor(next() * 360),
    shape: SHAPES[Math.floor(next() * SHAPES.length)]!,
    tint: `hsl(${(hue2 + 180) % 360} 80% 90% / 0.5)`,
    x: 12 + Math.floor(next() * 16),
    y: 12 + Math.floor(next() * 16),
    size: 9 + Math.floor(next() * 7),
    turn: Math.floor(next() * 360),
  };
}
