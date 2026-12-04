// What a perpetual market tracks, as its mark (./assets/markets/, sources in its SOURCES.md),
// shipped with the wallet: nothing is loaded at runtime. Chosen by the base of a market the
// chain lists, by ticker: a market's ticker is set by governance, not by whoever made a token.
// Markets with none here (stocks, currencies and the rest) show their letters.

import { CHAIN_LOGOS } from "./chainLogos";
import atom from "./assets/tokens/atom.png";
import inj from "./assets/tokens/inj.png";
import sol from "./assets/tokens/sol.svg";
import aave from "./assets/markets/aave.png";
import ada from "./assets/markets/ada.png";
import algo from "./assets/markets/algo.png";
import apt from "./assets/markets/apt.png";
import bch from "./assets/markets/bch.png";
import bnb from "./assets/markets/bnb.png";
import bonk from "./assets/markets/bonk.png";
import btc from "./assets/markets/btc.png";
import crv from "./assets/markets/crv.png";
import doge from "./assets/markets/doge.png";
import dot from "./assets/markets/dot.png";
import egld from "./assets/markets/egld.png";
import ena from "./assets/markets/ena.png";
import etcCoin from "./assets/markets/etc.png";
import fil from "./assets/markets/fil.png";
import hbar from "./assets/markets/hbar.png";
import icp from "./assets/markets/icp.png";
import jup from "./assets/markets/jup.png";
import ldo from "./assets/markets/ldo.png";
import link from "./assets/markets/link.png";
import ltc from "./assets/markets/ltc.png";
import near from "./assets/markets/near.png";
import ondo from "./assets/markets/ondo.png";
import paxg from "./assets/markets/paxg.png";
import pepe from "./assets/markets/pepe.png";
import pyth from "./assets/markets/pyth.png";
import shib from "./assets/markets/shib.png";
import sui from "./assets/markets/sui.png";
import ton from "./assets/markets/ton.png";
import trx from "./assets/markets/trx.png";
import uni from "./assets/markets/uni.png";
import vet from "./assets/markets/vet.png";
import wif from "./assets/markets/wif.png";
import xlm from "./assets/markets/xlm.png";
import xrp from "./assets/markets/xrp.png";
import xtz from "./assets/markets/xtz.png";

const LOGOS: Readonly<Record<string, string>> = {
  AAVE: aave,
  ADA: ada,
  ALGO: algo,
  APT: apt,
  BCH: bch,
  BNB: bnb,
  BONK: bonk,
  BTC: btc,
  CRV: crv,
  DOGE: doge,
  DOT: dot,
  EGLD: egld,
  ENA: ena,
  ETC: etcCoin,
  FIL: fil,
  HBAR: hbar,
  ICP: icp,
  JUP: jup,
  LDO: ldo,
  LINK: link,
  LTC: ltc,
  NEAR: near,
  ONDO: ondo,
  PAXG: paxg,
  PEPE: pepe,
  PYTH: pyth,
  SHIB: shib,
  SUI: sui,
  TON: ton,
  TRX: trx,
  UNI: uni,
  VET: vet,
  WIF: wif,
  XLM: xlm,
  XRP: xrp,
  XTZ: xtz,
  INJ: inj,
  ATOM: atom,
  SOL: sol,
  ETH: CHAIN_LOGOS["ethereum"]!,
  AVAX: CHAIN_LOGOS["avalanche"]!,
  ARB: CHAIN_LOGOS["arbitrum"]!,
  OP: CHAIN_LOGOS["optimism"]!,
  POL: CHAIN_LOGOS["polygon"]!,
  SEI: CHAIN_LOGOS["sei"]!,
  S: CHAIN_LOGOS["sonic"]!,
  HYPE: CHAIN_LOGOS["hyperevm"]!,
  MON: CHAIN_LOGOS["monad"]!,
  LINEA: CHAIN_LOGOS["linea"]!,
};

/** The mark of what a market tracks, by its base ("BTC"), when the wallet ships one. */
export function marketLogo(base: string): string | undefined {
  return LOGOS[base.toUpperCase()];
}
