// What a perpetual market tracks, as its mark (./assets/markets/, sources in its SOURCES.md),
// shipped with the wallet: nothing is loaded at runtime. Chosen by the base of a market the
// chain lists, by ticker: a market's ticker is set by governance, not by whoever made a token.
// Markets with none here (most stocks, currencies and the rest) show their letters.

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
// From Injective's token list (stocks, and what TrustWallet has none of).
import mk_1inch from "./assets/markets/1inch.png";
import mk_2z from "./assets/markets/2z.png";
import mk_aapl from "./assets/markets/aapl.png";
import mk_amzn from "./assets/markets/amzn.png";
import mk_ape from "./assets/markets/ape.png";
import mk_aster from "./assets/markets/aster.png";
import mk_axs from "./assets/markets/axs.png";
import mk_bera from "./assets/markets/bera.png";
import mk_chz from "./assets/markets/chz.png";
import mk_coin from "./assets/markets/coin.png";
import mk_comp from "./assets/markets/comp.png";
import mk_crcl from "./assets/markets/crcl.png";
import mk_dydx from "./assets/markets/dydx.png";
import mk_enj from "./assets/markets/enj.png";
import mk_fet from "./assets/markets/fet.png";
import mk_gme from "./assets/markets/gme.png";
import mk_googl from "./assets/markets/googl.png";
import mk_grt from "./assets/markets/grt.png";
import mk_hood from "./assets/markets/hood.png";
import mk_kaito from "./assets/markets/kaito.png";
import mk_lit from "./assets/markets/lit.png";
import mk_meta from "./assets/markets/meta.png";
import mk_move from "./assets/markets/move.png";
import mk_msft from "./assets/markets/msft.png";
import mk_mstr from "./assets/markets/mstr.png";
import mk_nflx from "./assets/markets/nflx.png";
import mk_nvda from "./assets/markets/nvda.png";
import mk_pengu from "./assets/markets/pengu.png";
import mk_pltr from "./assets/markets/pltr.png";
import mk_popcat from "./assets/markets/popcat.png";
import mk_pump from "./assets/markets/pump.png";
import mk_qnt from "./assets/markets/qnt.png";
import mk_rune from "./assets/markets/rune.png";
import mk_sky from "./assets/markets/sky.png";
import mk_snx from "./assets/markets/snx.png";
import mk_spx from "./assets/markets/spx.png";
import mk_stx from "./assets/markets/stx.png";
import mk_sushi from "./assets/markets/sushi.png";
import mk_tao from "./assets/markets/tao.png";
import mk_tia from "./assets/markets/tia.png";
import mk_trump from "./assets/markets/trump.png";
import mk_tsla from "./assets/markets/tsla.png";
import mk_w from "./assets/markets/w.png";
import mk_wlfi from "./assets/markets/wlfi.png";
import mk_wti from "./assets/markets/wti.png";
import mk_xmr from "./assets/markets/xmr.png";
import mk_xpl from "./assets/markets/xpl.png";
import mk_yfi from "./assets/markets/yfi.png";
import mk_zec from "./assets/markets/zec.png";
import mk_zk from "./assets/markets/zk.png";
import mk_zro from "./assets/markets/zro.png";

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
  "1INCH": mk_1inch,
  "2Z": mk_2z,
  AAPL: mk_aapl,
  AMZN: mk_amzn,
  APE: mk_ape,
  ASTER: mk_aster,
  AXS: mk_axs,
  BERA: mk_bera,
  CHZ: mk_chz,
  COIN: mk_coin,
  COMP: mk_comp,
  CRCL: mk_crcl,
  DYDX: mk_dydx,
  ENJ: mk_enj,
  FET: mk_fet,
  GME: mk_gme,
  GOOGL: mk_googl,
  GRT: mk_grt,
  HOOD: mk_hood,
  KAITO: mk_kaito,
  LIT: mk_lit,
  META: mk_meta,
  MOVE: mk_move,
  MSFT: mk_msft,
  MSTR: mk_mstr,
  NFLX: mk_nflx,
  NVDA: mk_nvda,
  PENGU: mk_pengu,
  PLTR: mk_pltr,
  POPCAT: mk_popcat,
  PUMP: mk_pump,
  QNT: mk_qnt,
  RUNE: mk_rune,
  SKY: mk_sky,
  SNX: mk_snx,
  SPX: mk_spx,
  STX: mk_stx,
  SUSHI: mk_sushi,
  TAO: mk_tao,
  TIA: mk_tia,
  TRUMP: mk_trump,
  TSLA: mk_tsla,
  W: mk_w,
  WLFI: mk_wlfi,
  WTI: mk_wti,
  XMR: mk_xmr,
  XPL: mk_xpl,
  YFI: mk_yfi,
  ZEC: mk_zec,
  ZK: mk_zk,
  ZRO: mk_zro,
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
