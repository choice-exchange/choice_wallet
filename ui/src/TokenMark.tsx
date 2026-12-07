// A token's mark: its logo, otherwise its first letters on a hue taken from its denom.
//
// The logo is chosen by DENOM, never by symbol. A token on the wallet's list has the logo the
// wallet ships; another, Choice's logo for that denom when the host keeps one (fetched with
// Choice's whole lists and drawn again by the wallet: host/logos.ts). A token whose creator
// named it "USDT" costs nothing to make, and painting the real USDT's logo on it is the one
// rendering mistake here worth money to someone: the host keeps no Choice logo for a token
// named like one on the wallet's list or like a verified one (chain's logos.ts). Its
// monogram's hue comes from the denom too, so two "USDT"s look different.

import { createContext, useContext, useEffect, useSyncExternalStore } from "react";

import { coinLogo } from "./chainLogos";
import type { LogoStore } from "./logoStore";
import atom from "./assets/tokens/atom.png";
import inj from "./assets/tokens/inj.png";
import sol from "./assets/tokens/sol.svg";
import usdc from "./assets/tokens/usdc.png";
import usdt from "./assets/tokens/usdt.png";
import weth from "./assets/tokens/weth.png";

const LOGOS: Record<string, string> = {
  inj,
  "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a": usdc,
  // Wrapped INJ, on mainnet and testnet alike: INJ's logo, badged (`WRAPPED`).
  "erc20:0x0000000088827d2d103ee2d9A6b781773AE03FfB": inj,
  "ibc/2CBC2EA121AE42563B08028466F37B600F2D7D4282342DE938283CC3FB2BC00E": usdc,
  peggy0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48: usdc,
  peggy0xdAC17F958D2ee523a2206206994597C13D831ec7: usdt,
  peggy0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2: weth,
  "ibc/C4CFF46FD6DE35CA4CF4CE031E643C8FDC9BA4B99AE598E9B0ED98FE3A2319F9": atom,
  // Injective testnet's.
  "erc20:0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d": usdc,
  peggy0x87aB3B4C8661e07D6372361211B96ed4Dc36B1B5: usdt,
  // On Solana: SOL, Circle's USDC (mainnet and devnet) and Tether's USDT, by mint.
  sol,
  "spl:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": usdc,
  "spl:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU": usdc,
  "spl:Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": usdt,
};

/** Listed tokens drawn with another's logo, and the letter that tells them apart: WINJ is
 *  INJ's logo with a "W", never INJ's mark exactly. */
const WRAPPED: Record<string, string> = { "erc20:0x0000000088827d2d103ee2d9A6b781773AE03FfB": "W" };

/** The kept Choice logos, for the account's network (none outside the wallet's screens). */
export const LogoContext = createContext<LogoStore | null>(null);

const never = () => () => {};

/** Choice's logo for `denom`, as the host keeps it, once it has answered (asked only when
 *  `wanted`: not for a token whose logo ships with the wallet). */
function useChoiceLogo(denom: string, wanted: boolean): string | undefined {
  const store = useContext(LogoContext);
  useEffect(() => {
    if (wanted) store?.want(denom);
  }, [store, denom, wanted]);
  const read = () => store?.peek(denom) ?? undefined;
  return useSyncExternalStore(store ? (l) => store.subscribe(l) : never, read, read);
}

export function TokenMark({ denom, symbol, known, small }: { denom: string; symbol: string; known: boolean; small?: boolean }) {
  // USDC on another chain (`usdc:<chain>`), and an EVM chain's coin (`native:<chain>`).
  const shipped = known ? (LOGOS[denom] ?? (denom.startsWith("usdc:") ? usdc : denom.startsWith("native:") ? coinLogo(denom.slice("native:".length)) : undefined)) : undefined;
  const choice = useChoiceLogo(denom, !shipped);
  const logo = shipped ?? choice;
  const cls = small ? "mark sm" : "mark";
  if (logo) {
    const badge = shipped ? WRAPPED[denom] : undefined;
    return (
      <span className={badge ? `${cls} badged` : cls} style={{ borderColor: "transparent" }} aria-hidden="true">
        <img src={logo} alt="" />
        {badge && <span className="mark-badge">{badge}</span>}
      </span>
    );
  }
  const hue = hueOf(denom);
  return (
    <span
      className={cls}
      aria-hidden="true"
      style={{ background: `hsl(${hue} 38% 16%)`, borderColor: `hsl(${hue} 40% 26%)`, color: `hsl(${hue} 70% 76%)` }}
    >
      {monogram(symbol)}
    </span>
  );
}

function monogram(symbol: string): string {
  const letters = symbol.replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();
  return letters.slice(0, symbol.length > 4 ? 2 : 3) || "?";
}

/** FNV-1a over the denom, to a hue. */
function hueOf(denom: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < denom.length; i++) {
    h ^= denom.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 360;
}
