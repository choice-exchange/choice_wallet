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
// Stocks and funds (nvstly/icons), currencies (Twemoji flags), metals (drawn).
import mk_abnb from "./assets/markets/abnb.png";
import mk_adbe from "./assets/markets/adbe.png";
import mk_afrm from "./assets/markets/afrm.png";
import mk_amc from "./assets/markets/amc.png";
import mk_amd from "./assets/markets/amd.png";
import mk_amgn from "./assets/markets/amgn.png";
import mk_amt from "./assets/markets/amt.png";
import mk_anet from "./assets/markets/anet.png";
import mk_apo from "./assets/markets/apo.png";
import mk_arm from "./assets/markets/arm.png";
import mk_asml from "./assets/markets/asml.png";
import mk_avgo from "./assets/markets/avgo.png";
import mk_axp from "./assets/markets/axp.png";
import mk_azn from "./assets/markets/azn.png";
import mk_ba from "./assets/markets/ba.png";
import mk_baba from "./assets/markets/baba.png";
import mk_bac from "./assets/markets/bac.png";
import mk_be from "./assets/markets/be.png";
import mk_bidu from "./assets/markets/bidu.png";
import mk_biib from "./assets/markets/biib.png";
import mk_bili from "./assets/markets/bili.png";
import mk_bkng from "./assets/markets/bkng.png";
import mk_blk from "./assets/markets/blk.png";
import mk_bx from "./assets/markets/bx.png";
import mk_bynd from "./assets/markets/bynd.png";
import mk_cci from "./assets/markets/cci.png";
import mk_chtr from "./assets/markets/chtr.png";
import mk_cme from "./assets/markets/cme.png";
import mk_cmg from "./assets/markets/cmg.png";
import mk_cof from "./assets/markets/cof.png";
import mk_cost from "./assets/markets/cost.png";
import mk_crdo from "./assets/markets/crdo.png";
import mk_crm from "./assets/markets/crm.png";
import mk_crwd from "./assets/markets/crwd.png";
import mk_dash from "./assets/markets/dash.png";
import mk_dell from "./assets/markets/dell.png";
import mk_dis from "./assets/markets/dis.png";
import mk_dkng from "./assets/markets/dkng.png";
import mk_dlr from "./assets/markets/dlr.png";
import mk_enph from "./assets/markets/enph.png";
import mk_eqix from "./assets/markets/eqix.png";
import mk_fslr from "./assets/markets/fslr.png";
import mk_gd from "./assets/markets/gd.png";
import mk_gild from "./assets/markets/gild.png";
import mk_grab from "./assets/markets/grab.png";
import mk_gs from "./assets/markets/gs.png";
import mk_hims from "./assets/markets/hims.png";
import mk_hpe from "./assets/markets/hpe.png";
import mk_ibm from "./assets/markets/ibm.png";
import mk_ice from "./assets/markets/ice.png";
import mk_ilmn from "./assets/markets/ilmn.png";
import mk_intc from "./assets/markets/intc.png";
import mk_iren from "./assets/markets/iren.png";
import mk_isrg from "./assets/markets/isrg.png";
import mk_jd from "./assets/markets/jd.png";
import mk_jpm from "./assets/markets/jpm.png";
import mk_kkr from "./assets/markets/kkr.png";
import mk_ko from "./assets/markets/ko.png";
import mk_li from "./assets/markets/li.png";
import mk_lly from "./assets/markets/lly.png";
import mk_lmt from "./assets/markets/lmt.png";
import mk_lulu from "./assets/markets/lulu.png";
import mk_lvs from "./assets/markets/lvs.png";
import mk_lyv from "./assets/markets/lyv.png";
import mk_ma from "./assets/markets/ma.png";
import mk_mcd from "./assets/markets/mcd.png";
import mk_meli from "./assets/markets/meli.png";
import mk_mgm from "./assets/markets/mgm.png";
import mk_mnst from "./assets/markets/mnst.png";
import mk_mo from "./assets/markets/mo.png";
import mk_mrk from "./assets/markets/mrk.png";
import mk_mrna from "./assets/markets/mrna.png";
import mk_mrvl from "./assets/markets/mrvl.png";
import mk_ms from "./assets/markets/ms.png";
import mk_mu from "./assets/markets/mu.png";
import mk_nbis from "./assets/markets/nbis.png";
import mk_nee from "./assets/markets/nee.png";
import mk_nio from "./assets/markets/nio.png";
import mk_nke from "./assets/markets/nke.png";
import mk_noc from "./assets/markets/noc.png";
import mk_now from "./assets/markets/now.png";
import mk_ntes from "./assets/markets/ntes.png";
import mk_nvo from "./assets/markets/nvo.png";
import mk_oklo from "./assets/markets/oklo.png";
import mk_orcl from "./assets/markets/orcl.png";
import mk_panw from "./assets/markets/panw.png";
import mk_pbr from "./assets/markets/pbr.png";
import mk_pdd from "./assets/markets/pdd.png";
import mk_pep from "./assets/markets/pep.png";
import mk_pfe from "./assets/markets/pfe.png";
import mk_pins from "./assets/markets/pins.png";
import mk_pld from "./assets/markets/pld.png";
import mk_plug from "./assets/markets/plug.png";
import mk_pm from "./assets/markets/pm.png";
import mk_pypl from "./assets/markets/pypl.png";
import mk_qcom from "./assets/markets/qcom.png";
import mk_rblx from "./assets/markets/rblx.png";
import mk_regn from "./assets/markets/regn.png";
import mk_rio from "./assets/markets/rio.png";
import mk_rivn from "./assets/markets/rivn.png";
import mk_rklb from "./assets/markets/rklb.png";
import mk_rtx from "./assets/markets/rtx.png";
import mk_sap from "./assets/markets/sap.png";
import mk_sbux from "./assets/markets/sbux.png";
import mk_schw from "./assets/markets/schw.png";
import mk_smci from "./assets/markets/smci.png";
import mk_snap from "./assets/markets/snap.png";
import mk_snow from "./assets/markets/snow.png";
import mk_sofi from "./assets/markets/sofi.png";
import mk_sony from "./assets/markets/sony.png";
import mk_spgi from "./assets/markets/spgi.png";
import mk_spot from "./assets/markets/spot.png";
import mk_tem from "./assets/markets/tem.png";
import mk_tgt from "./assets/markets/tgt.png";
import mk_tme from "./assets/markets/tme.png";
import mk_tmo from "./assets/markets/tmo.png";
import mk_tsm from "./assets/markets/tsm.png";
import mk_ttd from "./assets/markets/ttd.png";
import mk_ttwo from "./assets/markets/ttwo.png";
import mk_uber from "./assets/markets/uber.png";
import mk_upst from "./assets/markets/upst.png";
import mk_v from "./assets/markets/v.png";
import mk_vale from "./assets/markets/vale.png";
import mk_vod from "./assets/markets/vod.png";
import mk_vrt from "./assets/markets/vrt.png";
import mk_vrtx from "./assets/markets/vrtx.png";
import mk_vst from "./assets/markets/vst.png";
import mk_wfc from "./assets/markets/wfc.png";
import mk_wmt from "./assets/markets/wmt.png";
import mk_wynn from "./assets/markets/wynn.png";
import mk_xom from "./assets/markets/xom.png";
import mk_xpev from "./assets/markets/xpev.png";
import mk_audusd from "./assets/markets/audusd.png";
import mk_eurusd from "./assets/markets/eurusd.png";
import mk_gbpusd from "./assets/markets/gbpusd.png";
import mk_nzdusd from "./assets/markets/nzdusd.png";
import mk_usdcad from "./assets/markets/usdcad.png";
import mk_usdchf from "./assets/markets/usdchf.png";
import mk_usdhkd from "./assets/markets/usdhkd.png";
import mk_usdjpy from "./assets/markets/usdjpy.png";
import mk_usdnok from "./assets/markets/usdnok.png";
import mk_usdsek from "./assets/markets/usdsek.png";
import mk_usdsgd from "./assets/markets/usdsgd.png";
import mk_xau from "./assets/markets/xau.png";
import mk_xag from "./assets/markets/xag.png";
import mk_xpt from "./assets/markets/xpt.png";
import mk_xpd from "./assets/markets/xpd.png";
import mk_copper from "./assets/markets/copper.png";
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
  ABNB: mk_abnb,
  ADBE: mk_adbe,
  AFRM: mk_afrm,
  AMC: mk_amc,
  AMD: mk_amd,
  AMGN: mk_amgn,
  AMT: mk_amt,
  ANET: mk_anet,
  APO: mk_apo,
  ARM: mk_arm,
  ASML: mk_asml,
  AVGO: mk_avgo,
  AXP: mk_axp,
  AZN: mk_azn,
  BA: mk_ba,
  BABA: mk_baba,
  BAC: mk_bac,
  BE: mk_be,
  BIDU: mk_bidu,
  BIIB: mk_biib,
  BILI: mk_bili,
  BKNG: mk_bkng,
  BLK: mk_blk,
  BX: mk_bx,
  BYND: mk_bynd,
  CCI: mk_cci,
  CHTR: mk_chtr,
  CME: mk_cme,
  CMG: mk_cmg,
  COF: mk_cof,
  COST: mk_cost,
  CRDO: mk_crdo,
  CRM: mk_crm,
  CRWD: mk_crwd,
  DASH: mk_dash,
  DELL: mk_dell,
  DIS: mk_dis,
  DKNG: mk_dkng,
  DLR: mk_dlr,
  ENPH: mk_enph,
  EQIX: mk_eqix,
  FSLR: mk_fslr,
  GD: mk_gd,
  GILD: mk_gild,
  GRAB: mk_grab,
  GS: mk_gs,
  HIMS: mk_hims,
  HPE: mk_hpe,
  IBM: mk_ibm,
  ICE: mk_ice,
  ILMN: mk_ilmn,
  INTC: mk_intc,
  IREN: mk_iren,
  ISRG: mk_isrg,
  JD: mk_jd,
  JPM: mk_jpm,
  KKR: mk_kkr,
  KO: mk_ko,
  LI: mk_li,
  LLY: mk_lly,
  LMT: mk_lmt,
  LULU: mk_lulu,
  LVS: mk_lvs,
  LYV: mk_lyv,
  MA: mk_ma,
  MCD: mk_mcd,
  MELI: mk_meli,
  MGM: mk_mgm,
  MNST: mk_mnst,
  MO: mk_mo,
  MRK: mk_mrk,
  MRNA: mk_mrna,
  MRVL: mk_mrvl,
  MS: mk_ms,
  MU: mk_mu,
  NBIS: mk_nbis,
  NEE: mk_nee,
  NIO: mk_nio,
  NKE: mk_nke,
  NOC: mk_noc,
  NOW: mk_now,
  NTES: mk_ntes,
  NVO: mk_nvo,
  OKLO: mk_oklo,
  ORCL: mk_orcl,
  PANW: mk_panw,
  PBR: mk_pbr,
  PDD: mk_pdd,
  PEP: mk_pep,
  PFE: mk_pfe,
  PINS: mk_pins,
  PLD: mk_pld,
  PLUG: mk_plug,
  PM: mk_pm,
  PYPL: mk_pypl,
  QCOM: mk_qcom,
  RBLX: mk_rblx,
  REGN: mk_regn,
  RIO: mk_rio,
  RIVN: mk_rivn,
  RKLB: mk_rklb,
  RTX: mk_rtx,
  SAP: mk_sap,
  SBUX: mk_sbux,
  SCHW: mk_schw,
  SMCI: mk_smci,
  SNAP: mk_snap,
  SNOW: mk_snow,
  SOFI: mk_sofi,
  SONY: mk_sony,
  SPGI: mk_spgi,
  SPOT: mk_spot,
  TEM: mk_tem,
  TGT: mk_tgt,
  TME: mk_tme,
  TMO: mk_tmo,
  TSM: mk_tsm,
  TTD: mk_ttd,
  TTWO: mk_ttwo,
  UBER: mk_uber,
  UPST: mk_upst,
  V: mk_v,
  VALE: mk_vale,
  VOD: mk_vod,
  VRT: mk_vrt,
  VRTX: mk_vrtx,
  VST: mk_vst,
  WFC: mk_wfc,
  WMT: mk_wmt,
  WYNN: mk_wynn,
  XOM: mk_xom,
  XPEV: mk_xpev,
  AUDUSD: mk_audusd,
  EURUSD: mk_eurusd,
  GBPUSD: mk_gbpusd,
  NZDUSD: mk_nzdusd,
  USDCAD: mk_usdcad,
  USDCHF: mk_usdchf,
  USDHKD: mk_usdhkd,
  USDJPY: mk_usdjpy,
  USDNOK: mk_usdnok,
  USDSEK: mk_usdsek,
  USDSGD: mk_usdsgd,
  XAU: mk_xau,
  XAG: mk_xag,
  XPT: mk_xpt,
  XPD: mk_xpd,
  COPPER: mk_copper,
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
