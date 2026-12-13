// The service worker's logic, without `chrome.*`, so it runs under test. It is the
// extension's host: it answers the UI's requests (`@choice-wallet/ui/protocol`).
//
// - The vault, each wallet's sealed secret, the public account list (names, addresses,
//   which one is in use) and the settings live in local storage (see ./wallets.ts).
// - While unlocked, the unlock key (the vault key: it opens every wallet's sealed secret,
//   without the password) lives in session storage, which Chrome keeps in memory and
//   clears on browser restart or extension update. Locking deletes it and any send waiting
//   for approval, and rejects every site request still waiting. A password change makes a
//   new vault key and replaces it.
// - The vault is stateless: every call that needs a key gets the keystore and unlock key
//   from here. UI pages never see either.

import { CHART_RANGES, chainByCaip2, chainByKey, chainDenom, cw20Address, evmAddress, EvmIndex, isNetworkId, isObject, isSolanaDenom, NETWORKS, Pool, type Fetch, type NetworkId } from "@choice-wallet/chain";
import { ALL_CHAINS } from "@choice-wallet/ui/protocol";
import type { AccountInfo, AccountPrefs, DappRequest, Balance, ChainHoldings, NotifyMode, Replies, Result, Settings, SnapshotView, Status, TokenFilter, UiRequest } from "@choice-wallet/ui/protocol";
import { DEFAULT_FILTER } from "@choice-wallet/ui/token-filter";

import { createDapps, type DappReply } from "./dapp";
import { createAddedChains } from "./addedchains";
import { createGov } from "./gov";
import { createChanges, createCharts, priced as withPrice, withChange } from "./changes";
import { createSpot, withSpot, withVolume } from "./spot";
import { createEvmChains, evmChains as evmChainsOf, type ChainEndpoints } from "./evmchains";
import { createSender, sourceOfChain } from "./send";
import { createApprovals } from "./approvals";
import { createInventory } from "./inventory";
import { createLogos } from "./logos";
import { createPerps } from "./perps";
import { createNfts } from "./nfts";
import { createRescue } from "./rescue";
import { createContacts } from "./contacts";
import { createStaking } from "./staking";
import { createBlocklist } from "./blocklist";
import { createBridge } from "./bridge";
import { createSolana } from "./solana";
import { createPermit2, lastUse, type Permit2Permit } from "./permit2";
import { createSeaport } from "./seaport";
import { createSwaps } from "./swap";
import { createWallets, isWatch, safetyWordsOn } from "./wallets";
import { settled as cachesSettled } from "./cache";
import { createSnapshots, type Part } from "./snapshots";
import { createLiquidationWatch, DEFAULT_LIQ, LIQ_CHOICES } from "./liquidation";
import { TURBO_CHOICES, turboOn, turboUntil, type TurboChoice } from "@choice-wallet/ui/turbo";
import { createWatcher, DEFAULT_MODE, type Notice } from "./watch";
import { addressKey, fail, turns } from "./util";

type UiResponse<T = unknown> = Result<T>;

/** A key-value store: `chrome.storage.local` / `.session`, or a map in tests. */
export interface Store {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** Every key stored, for a reset to clear what isn't a device setting. */
  keys?(): Promise<string[]>;
}

export interface Deps {
  vault<T>(method: string, params?: unknown): Promise<Result<T>>;
  local: Store;
  session: Store;
  fetch: Fetch;
  /** (Re)start the auto-lock timer. */
  scheduleLock(minutes: number): void;
  cancelLock(): void;
  /** Open the approval window for a site's request (of `kind`); its window ID. */
  openWindow(requestId: string, kind?: DappRequest["kind"]): Promise<number | undefined>;
  /** Tell connected sites' open pages that what they see (accounts, chain) may have
   *  changed; `also`, a site just disconnected, is told too. */
  notify(also?: string | readonly string[]): void;
  /** Tell the wallet's own open pages (the popup) to read their data again. */
  refresh?(): void;
  /** A browser notification; false when it wasn't shown (the popup is open). */
  showNotice?(n: Notice): Promise<boolean>;
  /** The count on the toolbar icon; "" clears it. */
  badge?(text: string): void;
  /** Start or stop the background watcher's alarm. */
  scheduleWatch?(on: boolean): void;
  /** An image made 64 pixels square, as a PNG data URL: an added chain's logo. */
  resizeImage?(bytes: Uint8Array): Promise<string | null>;
  /** The same as a WebP data URL: a token's logo. */
  resizeLogo?(bytes: Uint8Array): Promise<string | null>;
  /** Clear the clipboard in 30 s, from the worker: a copied key outlives the popup that
   *  copied it. */
  clearClipboardLater?(): void;
}

/** Minutes without activity before the wallet locks itself, unless the user picks another
 *  of `LOCK_CHOICES` in Settings. */
export const AUTO_LOCK_MINUTES = 15;
const LOCK_CHOICES = [5, 15, 60, 240];
/** Local storage that belongs to the wallet, not the device: removing the wallet clears it.
 *  Endpoints, the network and other settings stay. */
const WALLET_KEYS = ["vault", "wallets", "keystore", "kind", "accounts", "active_account", "connections", "custom_tokens", "custom_nfts", "custom_nft_ids", "talis_scans", "rescue", "token_filter", "address_book", "watch", "watch_own", "liq_watch", "account_prefs", "bridge_transfers", "chain_sent", "votes_cast", "solana_rent", "site_chains", "permit2_signed", "permit2_overflow", "seaport_signed", "seaport_overflow"];

/** What a reset keeps: the device's settings, and caches of public data (token details,
 *  pairs, prices, the phishing lists). Everything else in local storage goes. The lists' last
 *  copy stands in when a fetch fails, so erasing them would let a listed site connect while
 *  GitHub is out of reach (run-7). */
const DEVICE_KEYS = new Set(["network", "chain", "endpoints", "evm_endpoints", "evm_index", "solana_endpoints", "chain_endpoints", "chain_history", "added_chains", "auto_lock", "notify", "liq_alert", "prices", "dev_reopen", "cache_tokens", "cache_erc20", "cache_pairs", "cache_prices", "cache_price_floors", "cache_solana_tokens", "cache_blocklist_metamask", "cache_blocklist_keplr", "choice_seen", "anti_phishing", "safety_words"]);
/** Solana token descriptions, one item per mint, before they moved into a bounded cache:
 *  removed on the next start (run-2 C12). */
const OLD_SOLANA_TOKENS = "solana_token:";

/** The tokens seen for each Solana account, one key per network and owner. */
const solanaMintKeys = (accounts: AccountInfo[]) =>
  (["mainnet", "testnet"] as const).flatMap((n) => accounts.map((a) => a.addresses[NETWORKS[n].solana.caip2]).filter((x): x is string => !!x).map((owner) => `solana_mints:${n}:${owner}`));
const NOTIFY_MODES: readonly NotifyMode[] = ["off", "active", "all"];
/** The shortest password, as the keystore takes it. */
const MIN_PASSWORD = 8;

const err = (code: string, message: string): UiResponse<never> => ({ ok: false, error: { code, message } });

/** User-set LCD endpoints per network; absent means the defaults. */
type Endpoints = Partial<Record<NetworkId, string[]>>;

/** A bank denom, as the Cosmos SDK allows them. */
const DENOM = /^[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$/;
/** Each of the filter's lists keeps at most this many denoms. */
const MAX_CHOICES = 500;
/** Tokens added by hand, per network. */
const MAX_CUSTOM = 100;


/** A filter from the UI or from storage, checked: null if it isn't one. */
function tokenFilterFrom(v: unknown): TokenFilter | null {
  if (typeof v !== "object" || v === null) return null;
  const f = v as Record<string, unknown>;
  const list = (x: unknown) =>
    Array.isArray(x) && x.length <= MAX_CHOICES && x.every((d) => typeof d === "string" && DENOM.test(d)) ? [...new Set(x as string[])] : null;
  const shown = list(f["shown"]);
  const hidden = list(f["hidden"]);
  if (typeof f["all"] !== "boolean" || typeof f["hideSmall"] !== "boolean" || !shown || !hidden) return null;
  if (shown.some((d) => hidden.includes(d))) return null;
  return { all: f["all"], hideSmall: f["hideSmall"], shown, hidden };
}

export function createService(d: Deps) {
  async function unlockKey(): Promise<string | undefined> {
    const { unlock_key } = await d.session.get(["unlock_key"]);
    return typeof unlock_key === "string" ? unlock_key : undefined;
  }

  async function network(): Promise<NetworkId> {
    const { network } = await d.local.get(["network"]);
    return isNetworkId(network) ? network : "mainnet";
  }

  async function endpoints(net: NetworkId): Promise<string[]> {
    const { endpoints } = (await d.local.get(["endpoints"])) as { endpoints?: Endpoints };
    return endpoints?.[net] ?? [...NETWORKS[net].lcd];
  }

  async function evmEndpoints(net: NetworkId): Promise<string[]> {
    const { evm_endpoints } = (await d.local.get(["evm_endpoints"])) as { evm_endpoints?: Endpoints };
    return evm_endpoints?.[net] ?? [...NETWORKS[net].evmRpc];
  }

  /** Solana endpoints for a network's cluster. */
  async function solanaEndpoints(net: NetworkId): Promise<string[]> {
    const { solana_endpoints } = (await d.local.get(["solana_endpoints"])) as { solana_endpoints?: Endpoints };
    return solana_endpoints?.[net] ?? [...NETWORKS[net].solana.rpc];
  }

  /** Blockscout instances for EVM history; an empty list is off. */
  async function evmIndexEndpoints(net: NetworkId): Promise<string[]> {
    const { evm_index } = (await d.local.get(["evm_index"])) as { evm_index?: Endpoints };
    return evm_index?.[net] ?? [...NETWORKS[net].evmIndex];
  }

  /** Minutes to stay unlocked without activity. */
  async function lockAfter(): Promise<number> {
    const { auto_lock } = await d.local.get(["auto_lock"]);
    return typeof auto_lock === "number" && LOCK_CHOICES.includes(auto_lock) ? auto_lock : AUTO_LOCK_MINUTES;
  }
  /** Activity: start the auto-lock timer again. */
  async function touch(): Promise<void> {
    d.scheduleLock(await lockAfter());
  }

  async function showPrices(): Promise<boolean> {
    const { prices } = await d.local.get(["prices"]);
    return prices !== false;
  }

  /** Turbo's end (unix seconds), 0 when off or past. */
  async function turbo(): Promise<number> {
    const { turbo_until } = await d.local.get(["turbo_until"]);
    return typeof turbo_until === "number" && turboOn(turbo_until, Math.floor(Date.now() / 1000)) ? turbo_until : 0;
  }
  /** How near liquidation (percent of the mark) a position is said to be; 0: off. */
  async function liqAlert(): Promise<number> {
    const { liq_alert } = await d.local.get(["liq_alert"]);
    return typeof liq_alert === "number" && LIQ_CHOICES.includes(liq_alert) ? liq_alert : DEFAULT_LIQ;
  }
  /** Whether the background check runs: only with Notifications on (Off means no checks in
   *  the background at all). Liquidation alerts ride on it, for the accounts it follows. */
  async function watchOn(): Promise<boolean> {
    return (await notifyMode()) !== "off";
  }

  async function notifyMode(): Promise<NotifyMode> {
    const { notify } = await d.local.get(["notify"]);
    return NOTIFY_MODES.includes(notify as NotifyMode) ? (notify as NotifyMode) : DEFAULT_MODE;
  }

  /** Whether an account on the list holds `address` now. A record for one written after it
   *  waited on the network is dropped when its account went away meanwhile (removed, or the
   *  wallet reset), so nothing naming it comes back (run-2 C14). */
  async function owned(address: string): Promise<boolean> {
    const want = addressKey(address);
    return (await wallets.stored()).accounts.some((a) => Object.values(a.addresses).some((x) => addressKey(x) === want));
  }

  /** The one queue for the records that name accounts and sites (grants and sites' chain
   *  picks, votes, sends on other chains, bridge transfers and their rent, rescue
   *  addresses): every writer and every pruning takes its turn, so none undoes another's
   *  change (run-2 C9, C11, C14). */
  const records = turns();

  const solana = createSolana({
    vault: d.vault,
    fetch: d.fetch,
    local: d.local,
    session: d.session,
    endpoints: solanaEndpoints,
    riskFacts: (n, recipient) => contacts.facts(n, recipient),
    owned,
    turn: records,
  });
  const evmChains = createEvmChains({ fetch: d.fetch, local: d.local, prices: showPrices, owned, turn: records });
  const changes = createChanges({ fetch: d.fetch, prices: showPrices });
  const spotDay = createSpot({ fetch: d.fetch, prices: showPrices });
  const charts = createCharts({ fetch: d.fetch, prices: showPrices });
  const added = createAddedChains({ fetch: d.fetch, local: d.local, turn: records, ...(d.resizeImage ? { resize: d.resizeImage } : {}) });
  const logos = createLogos({ fetch: d.fetch, local: d.local, allowed: showPrices, ...(d.resizeLogo ? { resize: d.resizeLogo } : {}) });
  const sender = createSender({
    vault: d.vault,
    fetch: d.fetch,
    local: d.local,
    session: d.session,
    endpoints,
    evmEndpoints,
    evmIndexEndpoints,
    prices: showPrices,
    launchNames: (n) => logos.names(n),
    riskFacts: (n, recipient) => contacts.facts(n, recipient),
    onBroadcast: (n, hash, from) => void watcher.track(n, hash, from).catch(() => {}),
    onDeposit: (n, deposit) => bridge.track(n, deposit),
    solanaBroadcast: (n, p, signed) => solana.broadcast(n, p, signed),
    chainRpc: (n, key) => evmChains.rpc(n, key),
    endpointFrom: (n, key) => evmChains.endpointFrom(n, key),
    onChainSent: (n, key, from, hash) => evmChains.recordSent(n, key, from, hash),
    onVoted: (n, voter, vote) => gov.voted(n, voter, vote),
  });
  const staking = createStaking(sender);
  const gov = createGov({ sender, local: d.local, owned, turn: records });
  // The Permit2 permits this wallet signs, kept in the records' turn (./permit2.ts).
  const permit2 = createPermit2(d.local, undefined, records);
  // The Seaport listings it signs, likewise (./seaport.ts).
  const seaport = createSeaport(d.local, undefined, records);
  const swaps = createSwaps(sender, d.session, d.fetch, async (net) => (await tokenFilter(net)).shown, Date.now, permit2, (net) => logos.trust(net), turbo);
  const bridge = createBridge(sender, d.session, d.local, d.fetch, Date.now, solana, { turn: records, owned });
  const approvals = createApprovals(sender, {
    historyEndpoints: (n, key) => evmChains.historyEndpoints(n, key),
    session: d.session,
    permit2,
    seaport,
    addedNfts: async (n) => {
      const { custom_nfts } = (await d.local.get(["custom_nfts"])) as { custom_nfts?: Partial<Record<NetworkId, unknown>> };
      const list = custom_nfts?.[n];
      return Array.isArray(list) ? list.filter((a): a is string => typeof a === "string") : [];
    },
    // Called once the services are made (nfts is made below).
    talisHeld: (n, owner) => nfts.talis(n, owner),
    fetch: d.fetch,
  });

  const wallets = createWallets({
    vault: d.vault,
    local: d.local,
    session: d.session,
    notify: d.notify,
    touch,
    cancelLock: d.cancelLock,
    network,
    async used(address) {
      const client = await sender.lcd(await network());
      try {
        if ((await client.balances(address)).length > 0) return true;
        return (await client.searchTxs(`message.sender='${address}'`, 1, 1)).txs.length > 0;
      } catch {
        return false;
      }
    },
  });
  /** The wallet's status, with the chains added read in first (the background asks for it
   *  directly too). */
  const status = async (): Promise<Status> => {
    await added.load();
    return wallets.status();
  };
  const nfts = createNfts({ sender, local: d.local, vault: d.vault, turn: records, owned });
  const inventory = createInventory({ sender, filter: tokenFilter, permit2 });
  const perps = createPerps({ sender, fetch: d.fetch, prices: showPrices, session: d.session });
  const rescue = createRescue({ sender, local: d.local, vault: d.vault, accounts: async () => (await wallets.stored()).accounts, turn: records, owned });
  const contacts = createContacts({
    vault: d.vault,
    local: d.local,
    turn: records,
    lcd: sender.lcd,
    accounts: async () => (await wallets.stored()).accounts,
    rescue: async () => {
      const u = await wallets.inUse();
      return u ? rescue.addressFor(u.account) : null;
    },
  });

  const snapshots = createSnapshots(d.local);
  const watcher = createWatcher({
    local: d.local,
    sender,
    network,
    accounts: async () => {
      const s = await wallets.stored();
      return { accounts: s.accounts, active: s.active };
    },
    mode: notifyMode,
    filter: tokenFilter,
    async names(net) {
      const out = new Map<string, string>();
      for (const c of await contacts.list()) {
        out.set(c.address, c.name);
        if (c.evm) out.set(c.evm.toLowerCase(), c.name);
      }
      for (const a of (await wallets.stored()).accounts) {
        const inj = a.addresses[NETWORKS[net].cosmos];
        const evm = a.addresses[NETWORKS[net].evm];
        if (inj) out.set(inj, a.name);
        if (evm) out.set(evm.toLowerCase(), a.name);
      }
      return out;
    },
    show: async (n) => (d.showNotice ? d.showNotice(n) : false),
    badge: (text) => d.badge?.(text),
    changed: () => d.refresh?.(),
  });
  const liquidation = createLiquidationWatch({
    local: d.local,
    sender,
    network,
    accounts: async () => {
      const s = await wallets.stored();
      return { accounts: s.accounts, active: s.active };
    },
    mode: notifyMode,
    threshold: liqAlert,
    show: async (n) => (d.showNotice ? d.showNotice(n) : false),
    fetch: d.fetch,
    turn: records,
  });

  /** After accounts went away: forget what was kept for them, in every per-account record,
   *  unless an account still here holds the same address (run-2 C11). */
  async function forgetGone(before?: AccountInfo[]): Promise<void> {
    const now = (await wallets.stored()).accounts;
    const left = now.flatMap((a) => Object.values(a.addresses));
    const held = new Set(left.map(addressKey));
    const has = (x: unknown) => typeof x === "string" && held.has(addressKey(x));
    // In the records' turn: a writer's read and write never straddle the pruning.
    await records(async () => {
      // A removed account's Solana records go with it (in the turn, as their writer is).
      if (before) {
        const kept = new Set(solanaMintKeys(now));
        const gone = solanaMintKeys(before).filter((k) => !kept.has(k));
        if (gone.length > 0) await d.local.remove(gone);
      }
    const got = (await d.local.get(["votes_cast", "chain_sent", "bridge_transfers", "solana_rent", "rescue", "permit2_signed", "permit2_overflow", "seaport_signed", "seaport_overflow", "account_prefs", "liq_watch", "talis_scans"])) as Record<string, unknown>;
    const only = (o: unknown, keep: (k: string) => boolean) => Object.fromEntries(Object.entries(isObject(o) ? o : {}).filter(([k]) => keep(k)));
    const next: Record<string, unknown> = {};
    // votes_cast[network][inj1]; chain_sent["<network> <chain> <0x>"]; rescue[inj1].
    if (isObject(got["votes_cast"])) next["votes_cast"] = Object.fromEntries(Object.entries(got["votes_cast"]).map(([n, v]) => [n, only(v, has)]));
    if (isObject(got["chain_sent"])) next["chain_sent"] = only(got["chain_sent"], (k) => has(k.split(" ")[2]));
    if (isObject(got["rescue"])) next["rescue"] = only(got["rescue"], has);
    // permit2_signed and seaport_signed["<chain> <0x>"]: the Permit2 permits and Seaport
    // listings an account signed, which the chain doesn't show until used. They outlive the
    // account: added back, the address would read as checked with none. A removed address's
    // stay until each ends, and its overflow markers until theirs do (run-8). A used allowance
    // permit ends with its allowance, not its signature, as the records measure it everywhere
    // else (run-8 NV14, run-9).
    const at = Math.floor(Date.now() / 1000);
    const open = (o: unknown, until: (x: Record<string, unknown>) => number) =>
      Object.fromEntries(
        Object.entries(isObject(o) ? o : {}).flatMap(([k, v]) => {
          if (has(k.split(" ")[1])) return [[k, v]];
          const left = Array.isArray(v) ? v.filter((x: unknown) => isObject(x) && until(x) >= at) : [];
          return left.length > 0 ? [[k, left]] : [];
        }),
      );
    const marked = (o: unknown) => Object.fromEntries(Object.entries(isObject(o) ? o : {}).filter(([k, v]) => has(k.split(" ")[1]) || Number(v) >= at));
    if (isObject(got["permit2_signed"])) next["permit2_signed"] = open(got["permit2_signed"], (x) => lastUse(x as unknown as Permit2Permit));
    if (isObject(got["permit2_overflow"])) next["permit2_overflow"] = marked(got["permit2_overflow"]);
    if (isObject(got["seaport_signed"])) next["seaport_signed"] = open(got["seaport_signed"], (x) => Number(x["end"]));
    if (isObject(got["seaport_overflow"])) next["seaport_overflow"] = marked(got["seaport_overflow"]);
    // talis_scans["<network> <inj1>"]: the Talis collections an account was found to hold (run-8).
    if (isObject(got["talis_scans"])) next["talis_scans"] = only(got["talis_scans"], (k) => has(k.split(" ")[1]));
    if (Array.isArray(got["bridge_transfers"])) next["bridge_transfers"] = got["bridge_transfers"].filter((t: unknown) => isObject(t) && has(t["account"]));
    if (Array.isArray(got["solana_rent"])) next["solana_rent"] = got["solana_rent"].filter((t: unknown) => isObject(t) && has(t["owner"]));
    // account_prefs {pinned, hidden}: inj1 addresses; liq_watch.alerted["<network> <0x> <nonce> <market>"]
    // and liq_watch.liquidated["<network> <0x>"].
    const prefs = got["account_prefs"];
    if (isObject(prefs)) next["account_prefs"] = { pinned: (Array.isArray(prefs["pinned"]) ? prefs["pinned"] : []).filter(has), hidden: (Array.isArray(prefs["hidden"]) ? prefs["hidden"] : []).filter(has) };
    const liq = got["liq_watch"];
    if (isObject(liq)) next["liq_watch"] = { ...liq, alerted: only(liq["alerted"], (k) => has(k.split(" ")[1])), liquidated: only(liq["liquidated"], (k) => has(k.split(" ")[1])) };
    if (Object.keys(next).length > 0) await d.local.set(next);
    });
    await snapshots.keepOnly(left);
    await watcher.forget(left);
  }

  /** Keep the account's latest answer for the next time the popup opens. Never in the way
   *  of the answer itself. */
  function keep(net: NetworkId, account: AccountInfo, part: Part, value: unknown) {
    const address = account.addresses[NETWORKS[net].cosmos] ?? "";
    // Checked in the snapshots' turn: an account removed while its answer was on the way
    // keeps no saved view.
    void snapshots.save(net, address, part, value, () => owned(address)).catch(() => {});
  }

  /** What the account holds beside Injective: Solana, and each EVM chain. Never an error: a
   *  side that can't be asked says so. The chain on screen (or `fresh`) is read now. */
  async function otherBalances(net: NetworkId, account: AccountInfo, fresh?: string): Promise<Pick<Replies["balances"], "solana"> & { chains: ChainHoldings[] }> {
    const picked = fresh ?? (await wallets.chain());
    // Prices are mainnet's only: a test token is worth nothing, so it shows none.
    const [held, sol, chains, moved] = await Promise.all([
      solana.holdings(net, account),
      sender.solanaPrices(net).catch(() => new Map<string, string>()),
      evmChains.all(net, account, picked),
      changes(net),
    ]);
    const priced = (x: Balance) => withChange(withPrice(x, sol), moved);
    const each = chains.map((c) => ({ ...c, balances: c.balances.map((x) => withChange(x, moved)) }));
    return { ...(held ? { solana: { ...held, balances: held.balances.map(priced) } } : {}), chains: each };
  }

  async function snapshot(net: NetworkId, account: AccountInfo): Promise<SnapshotView | null> {
    const snap = await snapshots.get(net, account.addresses[NETWORKS[net].cosmos] ?? "");
    if (!snap) return null;
    // The lists as the user's settings say now, not as they were then.
    const filter = await tokenFilter(net);
    const out: SnapshotView = {};
    type Value<K extends keyof SnapshotView> = NonNullable<SnapshotView[K]>["value"];
    if (snap.balances) out.balances = { at: snap.balances.at, value: { ...(snap.balances.value as Value<"balances">), ...(snap.others?.value as object | undefined), filter, prices: await showPrices() } };
    if (snap.staking) out.staking = { at: snap.staking.at, value: snap.staking.value as Value<"staking"> };
    if (snap.activity) out.activity = { at: snap.activity.at, value: { ...(snap.activity.value as Value<"activity">), filter } };
    return out;
  }

  // Phishing blocklists, fetched whole and matched here (./blocklist.ts).
  const blocklist = createBlocklist(d.local, d.fetch);
  const dapps = createDapps({
    vault: d.vault,
    local: d.local,
    turn: records,
    sender,
    blocked: blocklist.blocked,
    permit2,
    seaport,
    // The rules' floors: read whatever the USD display says (run-8).
    chainPrices: (n) => evmChains.prices(n, true),
    async evmIndexFor(n, key) {
      if (key === "injective") return sender.evmIndex(n);
      const urls = await evmChains.historyEndpoints(n, key);
      return urls.length > 0 ? new EvmIndex(urls, d.fetch) : null;
    },
    chains: added,
    solana,
    network,
    setNetwork: (n) => d.local.set({ network: n }),
    async unlocked() {
      // Sites see the account in use, and none while it is watch-only: it can't sign. A
      // site's reads are not the user's activity, so they don't hold off the auto-lock.
      const u = await wallets.inUse();
      if (!u || !u.signer || isWatch(u.account)) return null;
      return { account: u.account, key: u.key, ...u.signer };
    },
    touch,
    openWindow: d.openWindow,
    notify: d.notify,
  });

  /** Add a token by contract address: an EVM-only token or a CW20 joins the list (kept per
   *  network, at most `MAX_CUSTOM`), and either way the token is shown even if the filter
   *  would hide it, since the user asked for it. */
  async function addToken(address: unknown): Promise<UiResponse<{ denom: string; symbol: string; filter: TokenFilter }>> {
    const net = await network();
    const found = await sender.inspectToken(net, address);
    if (!found.ok) return found;
    const { denom } = found.result;
    const a = evmAddress(denom) ?? cw20Address(denom);
    if (a) {
      // In the records' turn, and only while a wallet exists: one whose look-up was under way
      // across a Reset doesn't show in the next wallet (run-8).
      const written = await records(async () => {
        if (!(await walletHere())) return "gone" as const;
        const { custom_tokens } = (await d.local.get(["custom_tokens"])) as { custom_tokens?: Partial<Record<NetworkId, string[]>> };
        const list = Array.isArray(custom_tokens?.[net]) ? custom_tokens[net] : [];
        if (list.includes(a)) return "kept" as const;
        if (list.length >= MAX_CUSTOM) return "too_many" as const;
        await d.local.set({ custom_tokens: { ...(custom_tokens ?? {}), [net]: [...list, a] } });
        return "kept" as const;
      });
      if (written === "gone") return err("locked", "Unlock the wallet first.");
      if (written === "too_many") return err("too_many", `At most ${MAX_CUSTOM} added tokens.`);
    }
    const f = await tokenFilter(net);
    const next = { ...f, hidden: f.hidden.filter((x) => x !== denom), shown: f.shown.includes(denom) ? f.shown : [...f.shown, denom] };
    const saved = await saveTokenFilter(next);
    if (!saved.ok) return saved;
    return { ok: true, result: { ...found.result, filter: saved.result } };
  }

  async function tokenFilter(net: NetworkId): Promise<TokenFilter> {
    const { token_filter } = (await d.local.get(["token_filter"])) as { token_filter?: Partial<Record<NetworkId, unknown>> };
    return tokenFilterFrom(token_filter?.[net]) ?? DEFAULT_FILTER;
  }

  async function saveTokenFilter(filter: unknown): Promise<UiResponse<TokenFilter>> {
    const f = tokenFilterFrom(filter);
    if (!f) return err("bad_request", "Not a token filter.");
    const net = await network();
    // In the records' turn, and only while a wallet exists (run-8).
    const written = await records(async () => {
      if (!(await walletHere())) return false;
      const { token_filter } = (await d.local.get(["token_filter"])) as { token_filter?: Partial<Record<NetworkId, unknown>> };
      await d.local.set({ token_filter: { ...(token_filter ?? {}), [net]: f } });
      return true;
    });
    if (!written) return err("locked", "Unlock the wallet first.");
    return { ok: true, result: f };
  }

  /** Whether a wallet exists (none after a Reset): records about it are written only then. */
  async function walletHere(): Promise<boolean> {
    return Boolean((await d.local.get(["vault"]))["vault"]);
  }

  async function lock(): Promise<UiResponse<Status>> {
    // First, before anything is awaited: a password change that read the session before
    // this lock can't write its new key after it.
    wallets.noteLock();
    dapps.rejectAll("The wallet locked.");
    // A Permit2 revoke's first-step mark names the account: it goes too (run-5).
    await d.session.remove(["unlock_key", "pending_send", "pending_device", "permit2_cancelled"]);
    d.cancelLock();
    d.notify();
    // The wallet's own open pages go back to the unlock screen.
    d.refresh?.();
    return { ok: true, result: await status() };
  }

  async function settings(): Promise<UiResponse<Settings>> {
    return {
      ok: true,
      result: {
        network: await network(),
        lcd: { mainnet: await endpoints("mainnet"), testnet: await endpoints("testnet") },
        lcdDefault: { mainnet: [...NETWORKS.mainnet.lcd], testnet: [...NETWORKS.testnet.lcd] },
        evm: { mainnet: await evmEndpoints("mainnet"), testnet: await evmEndpoints("testnet") },
        evmDefault: { mainnet: [...NETWORKS.mainnet.evmRpc], testnet: [...NETWORKS.testnet.evmRpc] },
        evmIndex: { mainnet: await evmIndexEndpoints("mainnet"), testnet: await evmIndexEndpoints("testnet") },
        evmIndexDefault: { mainnet: [...NETWORKS.mainnet.evmIndex], testnet: [...NETWORKS.testnet.evmIndex] },
        solana: { mainnet: await solanaEndpoints("mainnet"), testnet: await solanaEndpoints("testnet") },
        solanaDefault: { mainnet: [...NETWORKS.mainnet.solana.rpc], testnet: [...NETWORKS.testnet.solana.rpc] },
        chains: { mainnet: await chainEndpoints("mainnet"), testnet: await chainEndpoints("testnet") },
        chainsDefault: { mainnet: chainDefaults("mainnet"), testnet: chainDefaults("testnet") },
        chainHistory: { mainnet: await chainHistory("mainnet"), testnet: await chainHistory("testnet") },
        chainHistoryDefault: { mainnet: historyDefaults("mainnet"), testnet: historyDefaults("testnet") },
        prices: await showPrices(),
        autoLock: await lockAfter(),
        notify: await notifyMode(),
        liqAlert: await liqAlert(),
        words: await wallets.wordsForSettings(),
        safetyWords: safetyWordsOn(await d.local.get(["safety_words", "anti_phishing"])),
        turbo: await turbo(),
      },
    };
  }

  /** Each EVM chain's endpoints in use on a network (Injective's own are `evm`). */
  async function chainEndpoints(net: NetworkId): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    for (const c of evmChainsOf(net)) out[c.key] = [...(await evmChains.endpoints(net, c.key))];
    return out;
  }
  function chainDefaults(net: NetworkId): Record<string, string[]> {
    return Object.fromEntries(evmChainsOf(net).map((c) => [c.key, [...c.rpc]]));
  }
  /** Each EVM chain's history indexes in use (empty: off), and the defaults. */
  async function chainHistory(net: NetworkId): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    for (const c of evmChainsOf(net)) out[c.key] = [...(await evmChains.historyEndpoints(net, c.key))];
    return out;
  }
  function historyDefaults(net: NetworkId): Record<string, string[]> {
    return Object.fromEntries(evmChainsOf(net).map((c) => [c.key, [...(c.history ?? [])]]));
  }

  /** A network's endpoint list after a change: `null` is the defaults; `undefined` leaves it.
   *  An empty list is allowed only where it means "off" (`canBeEmpty`). */
  function nextEndpoints(all: Endpoints, net: NetworkId, urls: unknown, canBeEmpty = false): Endpoints | UiResponse<never> {
    if (urls === undefined) return all;
    const next = { ...all };
    if (urls === null) {
      delete next[net];
      return next;
    }
    if (!Array.isArray(urls) || !urls.every((u) => typeof u === "string")) return err("bad_request", "Endpoints must be a list.");
    if (canBeEmpty && urls.every((u) => !(u as string).trim())) {
      next[net] = [];
      return next;
    }
    try {
      next[net] = [...new Pool(urls as string[], { fetch: d.fetch, identify: async () => {} }).urls];
    } catch (e) {
      return err("invalid_endpoint", e instanceof Error ? `${e.message[0]?.toUpperCase()}${e.message.slice(1)}.` : "Invalid endpoint.");
    }
    return next;
  }

  async function saveSettings(net: unknown, lcd: unknown, evm: unknown, evmIndex: unknown, prices: unknown, autoLock: unknown, notify?: unknown, solana?: unknown, chain?: unknown, safetyWords?: unknown, liq?: unknown, turboChoice?: unknown): Promise<UiResponse<Settings>> {
    if (turboChoice !== undefined && !TURBO_CHOICES.includes(turboChoice as TurboChoice)) return err("bad_request", `turbo must be one of ${TURBO_CHOICES.join(", ")}.`);
    if (safetyWords !== undefined && typeof safetyWords !== "boolean") return err("bad_request", "safetyWords must be true or false.");
    if (liq !== undefined && !(typeof liq === "number" && LIQ_CHOICES.includes(liq))) return err("bad_request", `liqAlert must be one of ${LIQ_CHOICES.join(", ")}.`);
    // A switch tapped in Settings names no network: it saves on the one in use now, so a
    // Settings page opened before the network changed elsewhere doesn't switch it back.
    if (net === undefined) net = await network();
    if (!isNetworkId(net)) return err("bad_request", "Unknown network.");
    if (notify !== undefined && !NOTIFY_MODES.includes(notify as NotifyMode)) return err("bad_request", `notify must be one of ${NOTIFY_MODES.join(", ")}.`);
    if (prices !== undefined && typeof prices !== "boolean") return err("bad_request", "prices must be true or false.");
    if (autoLock !== undefined && !(typeof autoLock === "number" && LOCK_CHOICES.includes(autoLock))) return err("bad_request", `autoLock must be one of ${LOCK_CHOICES.join(", ")}.`);
    const stored = (await d.local.get(["endpoints", "evm_endpoints", "evm_index", "solana_endpoints"])) as { endpoints?: Endpoints; evm_endpoints?: Endpoints; evm_index?: Endpoints; solana_endpoints?: Endpoints };
    const lcdAll = nextEndpoints(stored.endpoints ?? {}, net, lcd);
    if ("ok" in lcdAll) return lcdAll as UiResponse<never>;
    const evmAll = nextEndpoints(stored.evm_endpoints ?? {}, net, evm);
    if ("ok" in evmAll) return evmAll as UiResponse<never>;
    const indexAll = nextEndpoints(stored.evm_index ?? {}, net, evmIndex, true);
    if ("ok" in indexAll) return indexAll as UiResponse<never>;
    const solanaAll = nextEndpoints(stored.solana_endpoints ?? {}, net, solana);
    if ("ok" in solanaAll) return solanaAll as UiResponse<never>;
    // One EVM chain's endpoints and history indexes: { key, rpc?, index? } (null for its
    // defaults; an empty index list turns its history off).
    const { chain_endpoints, chain_history } = (await d.local.get(["chain_endpoints", "chain_history"])) as { chain_endpoints?: ChainEndpoints; chain_history?: ChainEndpoints };
    let chainsAll: ChainEndpoints = chain_endpoints ?? {};
    let historyAll: ChainEndpoints = chain_history ?? {};
    if (chain !== undefined) {
      const c = chain as { key?: unknown; rpc?: unknown; index?: unknown };
      const info = typeof c === "object" && c !== null ? chainByKey(net, c.key) : undefined;
      if (!info || info.kind !== "evm") return err("bad_request", "Unknown chain.");
      const apply = (all: ChainEndpoints, urls: unknown, canBeEmpty: boolean): ChainEndpoints | UiResponse<never> => {
        const before = all[net]?.[info.key];
        const next = nextEndpoints(before === undefined ? {} : ({ [net]: before } as Endpoints), net, urls, canBeEmpty);
        if ("ok" in next) return next as UiResponse<never>;
        const mine = { ...(all[net] ?? {}) };
        const list = (next as Endpoints)[net];
        if (list === undefined) delete mine[info.key];
        else mine[info.key] = [...list];
        return { ...all, [net]: mine };
      };
      const rpcNext = apply(chainsAll, c.rpc, false);
      if ("ok" in rpcNext) return rpcNext as UiResponse<never>;
      const indexNext = apply(historyAll, c.index, true);
      if ("ok" in indexNext) return indexNext as UiResponse<never>;
      chainsAll = rpcNext as ChainEndpoints;
      historyAll = indexNext as ChainEndpoints;
    }
    const before = await network();
    await d.local.set({
      network: net,
      endpoints: lcdAll,
      evm_endpoints: evmAll,
      evm_index: indexAll,
      solana_endpoints: solanaAll,
      chain_endpoints: chainsAll,
      chain_history: historyAll,
      ...(prices === undefined ? {} : { prices }),
      ...(autoLock === undefined ? {} : { auto_lock: autoLock }),
      ...(notify === undefined ? {} : { notify }),
      ...(liq === undefined ? {} : { liq_alert: liq }),
      ...(safetyWords === undefined ? {} : { safety_words: safetyWords }),
      ...(turboChoice === undefined ? {} : { turbo_until: turboUntil(turboChoice as TurboChoice, Math.floor(Date.now() / 1000)) }),
    });
    if (autoLock !== undefined && (await unlockKey()) !== undefined) await touch();
    if (notify !== undefined || liq !== undefined) d.scheduleWatch?.(await watchOn());
    if (liq === 0) await liquidation.forget();
    if (notify !== undefined) {
      // Off forgets what was seen, so turning it on later starts from what is there then (and
      // liquidation alerts don't replay what happened while it was off).
      if (notify === "off") {
        await watcher.forget(null);
        await watcher.seen();
        await liquidation.forget();
      }
    }
    if (net !== before) d.notify();
    return settings();
  }

  /** The account in use and the network, for requests that need an unlocked wallet. A
   *  `poll` (a page's own timer, or its reload when the host says something landed) is not
   *  the user's use, so it doesn't restart the auto-lock timer (run-2 C10). */
  async function active(poll = false): Promise<{ account: AccountInfo; net: NetworkId; key: string } | UiResponse<never>> {
    const u = await wallets.inUse();
    if (!u) return err("locked", "Unlock the wallet first.");
    if (!poll) await touch();
    return { account: u.account, net: await network(), key: u.key };
  }

  /** Each account's Injective tokens in dollars, for the Accounts list: the tokens Choice
   *  prices (its own list, or one it has priced), so a token anyone can mint at any price
   *  doesn't count. The first 20 accounts. Every account is read from the same endpoints,
   *  which see them together, so only once the user chose that (Notifications for all
   *  accounts); empty otherwise, with USD values off, and on the test networks (nothing there
   *  has a price). A read that fails leaves its account out. */
  async function accountTotals(net: NetworkId): Promise<Record<string, number>> {
    if (net !== "mainnet" || !(await showPrices()) || (await notifyMode()) !== "all") return {};
    const out: Record<string, number> = {};
    const { accounts } = await status();
    await Promise.all(
      accounts.slice(0, 20).map(async (acc) => {
        const address = acc.addresses["cosmos:injective-1"];
        if (!address) return;
        const r = await sender.balances(net, acc).catch(() => null);
        if (!r?.ok) return;
        out[address] = r.result.balances.reduce((t, b) => t + (b.usd !== undefined && (b.known || b.onChoice) ? b.usd : 0), 0);
      }),
    );
    return out;
  }

  /** Pinned and hidden accounts, as kept. */
  async function accountPrefs(): Promise<AccountPrefs> {
    const got = (await d.local.get(["account_prefs"]))["account_prefs"] as Partial<AccountPrefs> | undefined;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return { pinned: list(got?.pinned), hidden: list(got?.hidden) };
  }

  async function setAccountPref(r: { address: unknown; pinned?: unknown; hidden?: unknown }): Promise<UiResponse<AccountPrefs>> {
    if (typeof r.address !== "string" || !r.address) return err("bad_request", "address must be an account's address.");
    if ((r.pinned !== undefined && typeof r.pinned !== "boolean") || (r.hidden !== undefined && typeof r.hidden !== "boolean")) return err("bad_request", "pinned and hidden must be true or false.");
    const address = r.address;
    // Only an account in the wallet: the list never fills with addresses it doesn't have.
    if (!(await status()).accounts.some((a) => a.addresses["cosmos:injective-1"] === address)) return err("bad_request", "address must be an account's address.");
    // In the records' turn, so it never puts back what an account's removal just pruned; the
    // account is looked for again there, so one queued behind a Reset, a forgotten password or
    // its removal writes nothing (run-8).
    return records(async () => {
      if (!(await owned(address))) return err("bad_request", "address must be an account's address.");
      const p = await accountPrefs();
      const set = (list: string[], on: boolean | undefined) => (on === undefined ? list : on ? [...list.filter((x) => x !== address), address] : list.filter((x) => x !== address));
      // A hidden account isn't pinned, and pinning one shows it again.
      const next: AccountPrefs = {
        pinned: set(p.pinned, r.hidden === true ? false : (r.pinned as boolean | undefined)),
        hidden: set(p.hidden, r.pinned === true ? false : (r.hidden as boolean | undefined)),
      };
      await d.local.set({ account_prefs: next });
      return { ok: true as const, result: next };
    });
  }

  /** Storage an older version kept that this one doesn't: removed once per start. */
  let tidied: Promise<void> | null = null;
  function tidy(): Promise<void> {
    tidied ??= (async () => {
      // What older versions kept that this one no longer reads: their Solana token names,
      // and per-account bridge records (bridge_in_pending, before bridge_transfers).
      const old = ((await d.local.keys?.()) ?? []).filter((k) => k.startsWith(OLD_SOLANA_TOKENS) || k === "bridge_in_pending");
      if (old.length > 0) await d.local.remove(old);
    })().catch(() => {});
    return tidied;
  }

  /** Handle one request from an extension page. */
  async function handle(req: unknown): Promise<UiResponse> {
    await tidy();
    // The chains the user added join the list before anything reads it.
    await added.load();
    const r = req as UiRequest;
    switch (r?.type) {
      case "status": {
        const s = await status();
        // A page's timer (the approval window's poll) is not the user's activity.
        if (s.unlocked && r.poll !== true) await touch();
        return { ok: true, result: s };
      }
      case "generate":
        return d.vault("generate_mnemonic", { words: r.words });
      case "create":
        return wallets.create(r.secret, r.password, r.imported === true);
      case "unlock": {
        const out = await wallets.unlock(r.password);
        // A wallet page a lock sent to the unlock screen comes back.
        if (out.ok) d.refresh?.();
        return out;
      }
      case "lock":
        return lock();
      case "add_account":
        return wallets.addAccount(r.wallet);
      case "add_watch":
        return wallets.addWatch(r.address);
      case "add_ledger":
        return wallets.addLedger(r.accounts, r.wallet);
      case "add_ledger_solana":
        return wallets.addLedgerSolana(r.accounts);
      case "add_wallet":
        return wallets.addWallet(r.secret, r.created === true);
      case "rename_wallet":
        return wallets.renameWallet(r.wallet, r.name);
      case "remove_wallet": {
        const before = (await wallets.stored()).accounts;
        const out = await wallets.removeWallet(r.wallet, r.password);
        if (out.ok) {
          await forgetGone(before);
          // Another open page showing the removed wallet's phrase drops it now (run-5).
          d.refresh?.();
        }
        return out;
      }
      case "switch_account":
        return wallets.changeAccount({ type: "switch", index: r.index });
      case "rename_account":
        return wallets.changeAccount({ type: "rename", index: r.index, name: r.name });
      case "remove_account": {
        const before = (await wallets.stored()).accounts;
        const out = await wallets.changeAccount({ type: "remove", index: r.index });
        if (out.ok) {
          await forgetGone(before);
          d.refresh?.();
        }
        return out;
      }
      case "reveal_secret":
        return wallets.reveal(r.password, r.wallet, r.index);
      case "change_password":
        return wallets.changePassword(r.password, r.new_password, MIN_PASSWORD);
      case "reset":
      case "forgot_password": {
        // The sites connected until now, told after the reset drops their grants.
        const wereConnected = Object.keys(((await d.local.get(["connections"])) as { connections?: Record<string, unknown> }).connections ?? {});
        // In the records' turn: a grant or record writer's read and write never straddle the
        // removal, so none puts back what it read before it (run-3).
        const out = await records(async () => {
          const per = solanaMintKeys((await wallets.stored()).accounts);
          const rest = ((await d.local.keys?.()) ?? []).filter((k) => !DEVICE_KEYS.has(k));
          const keys = [...new Set([...WALLET_KEYS, ...per, ...rest, ...(await snapshots.keys())])];
          return r.type === "reset" ? wallets.reset(r.password, keys) : wallets.forgotten(r.confirm, keys);
        });
        if (out.ok) {
          dapps.rejectAll("The wallet was reset.");
          d.notify(wereConnected);
          // The wallet's own open pages go back to the welcome screen, and a revealed phrase
          // or key goes with them, as after a lock (run-4).
          d.refresh?.();
          // In their own turns too, after anything they had under way (run-2 C14). Not
          // awaited: a check waiting on a slow endpoint doesn't hold up the reset.
          void watcher.clear().catch(() => {});
          void snapshots.keepOnly([]).catch(() => {});
          d.badge?.("");
        }
        return out;
      }
      case "settings":
        return settings();
      case "pick_chain": {
        if (r.network !== undefined && !isNetworkId(r.network)) return err("bad_request", "Unknown network.");
        const before = await network();
        const next = r.network ?? before;
        // Switching networks keeps the chain where it has one there (no Polygon on the test
        // networks: Injective's then).
        if (r.chain !== ALL_CHAINS && !chainByKey(next, r.chain) && !(r.network && r.network !== before && chainByKey(before, r.chain))) return err("bad_request", "Unknown chain.");
        const chain = r.chain === ALL_CHAINS || chainByKey(next, r.chain) ? r.chain : "injective";
        await d.local.set({ chain, ...(r.network ? { network: r.network } : {}) });
        if (r.network && r.network !== before) d.notify();
        return { ok: true, result: await status() };
      }
      case "chain_search":
        return added.search(await network(), r.query);
      case "price_chart":
        if (typeof r.denom !== "string" || !(CHART_RANGES as readonly string[]).includes(r.range)) return err("bad_request", "No such chart.");
        return { ok: true, result: await charts(await network(), r.denom, r.range) };
      case "perp_markets":
        return perps.markets(await network());
      case "token_logos":
        if (!Array.isArray(r.marks)) return err("bad_request", "Which tokens?");
        return { ok: true, result: await logos.logos(await network(), r.marks) };
      case "perp_book":
        return perps.book(await network(), r.market);
      case "add_chain":
      case "remove_chain": {
        const a = await active();
        if ("ok" in a) return a;
        const out = r.type === "add_chain" ? await added.add(r.chain) : await added.remove(r.chainId);
        if (!out.ok) return out;
        d.notify();
        return { ok: true, result: await status() };
      }
      case "account_totals": {
        const a = await active();
        if ("ok" in a) return a;
        return { ok: true, result: await accountTotals(a.net) };
      }
      case "account_prefs":
      case "set_account_pref": {
        const a = await active();
        if ("ok" in a) return a;
        if (r.type === "account_prefs") return { ok: true, result: await accountPrefs() };
        return setAccountPref(r);
      }
      case "save_settings":
        return saveSettings(r.network, r.lcd, r.evm, r.evmIndex, r.prices, r.autoLock, r.notify, r.solana, r.chain, r.safetyWords, r.liqAlert, r.turbo);
      case "seen":
        await watcher.seen();
        return { ok: true, result: null };
      case "clear_clipboard_later":
        d.clearClipboardLater?.();
        return { ok: true, result: null };
      case "save_token_filter":
        return saveTokenFilter(r.filter);
      case "add_token": {
        const a = await active();
        if ("ok" in a) return a;
        return addToken(r.address);
      }
      case "contacts":
      case "save_contact":
      case "remove_contact":
      case "check_recipient": {
        const a = await active();
        if ("ok" in a) return a;
        if (r.type === "contacts") return { ok: true, result: await contacts.list() };
        if (r.type === "save_contact") return contacts.save(r);
        if (r.type === "remove_contact") return contacts.remove(r.id);
        return contacts.check(a.net, r.to);
      }
      case "balances":
      case "other_balances":
      case "snapshot":
      case "activity":
      case "solana_activity":
      case "chain_activity":
      case "prepare_send":
      case "prepare_convert":
      case "staking":
      case "prepare_stake":
      case "governance":
      case "prepare_vote":
      case "approvals":
      case "swap_tokens":
      case "swap_quote":
      case "prepare_swap":
      case "bridge_routes":
      case "bridge_quote":
      case "prepare_bridge":
      case "bridge_status":
      case "bridge_pending":
      case "prepare_bridge_receive":
      case "bridge_reclaims":
      case "prepare_bridge_reclaim":
      case "prepare_revoke":
      case "prepare_revoke_erc20":
      case "prepare_revoke_evm":
      case "inventory":
      case "prepare_subaccount_withdraw":
      case "prepare_trading_move":
      case "prepare_perp_order":
      case "prepare_perp_close":
      case "prepare_perp_limit":
      case "prepare_perp_cancel":
      case "prepare_perp_trigger":
      case "prepare_perp_margin":
      case "prepare_perp_edit":
      case "prepare_perp_cancel_all":
      case "perp_orders":
      case "perp_all_orders":
      case "perp_fees":
      case "rescue":
      case "set_rescue":
      case "prepare_rescue_grant":
      case "prepare_rescue":
      case "nfts":
      case "add_nft_collection":
      case "prepare_nft_send":
      case "prepare_cl_collect":
      case "prepare_cl_remove":
      case "prepare_cl_add":
      case "confirm_send":
      case "ledger_signed":
      case "tx_status": {
        const a = await active((r as { poll?: unknown }).poll === true);
        if ("ok" in a) return a;
        if ((r.type === "prepare_send" || r.type === "prepare_convert" || r.type === "prepare_stake" || r.type === "prepare_vote" || r.type === "prepare_revoke" || r.type === "prepare_revoke_erc20" || r.type === "prepare_revoke_evm" || r.type === "prepare_swap" || r.type === "prepare_bridge" || r.type === "prepare_bridge_receive" || r.type === "prepare_bridge_reclaim" || r.type === "prepare_nft_send" || r.type === "prepare_rescue" || r.type === "prepare_rescue_grant" || r.type === "prepare_subaccount_withdraw" || r.type === "prepare_trading_move" || r.type === "prepare_perp_order" || r.type === "prepare_perp_close" || r.type === "prepare_perp_limit" || r.type === "prepare_perp_cancel" || r.type === "prepare_perp_trigger" || r.type === "prepare_perp_margin" || r.type === "prepare_perp_edit" || r.type === "prepare_perp_cancel_all" || r.type === "prepare_cl_collect" || r.type === "prepare_cl_remove" || r.type === "prepare_cl_add") && isWatch(a.account)) {
          return err("watch_only", "This account is watch-only. Switch to one that can sign.");
        }
        if (r.type === "snapshot") return { ok: true, result: await snapshot(a.net, a.account) };
        if (r.type === "balances") {
          const [read, others, moved, spot] = await Promise.all([sender.balances(a.net, a.account), r.part === "injective" ? null : otherBalances(a.net, a.account), changes(a.net), spotDay(a.net)]);
          if (!read.ok) return read;
          const b = { ...read, result: { ...read.result, balances: read.result.balances.map((x) => withSpot(withChange(x, moved), spot)) } };
          // Each side is kept as its own part, so neither's answer rewrites the other's.
          keep(a.net, a.account, "balances", b.result);
          if (others) keep(a.net, a.account, "others", others);
          return { ok: true, result: { ...b.result, ...others, filter: await tokenFilter(a.net), prices: await showPrices() } };
        }
        if (r.type === "other_balances") {
          const others = await otherBalances(a.net, a.account, typeof r.chain === "string" ? r.chain : undefined);
          keep(a.net, a.account, "others", others);
          return { ok: true, result: { network: a.net, ...others } };
        }
        if (r.type === "solana_activity") return solana.activity(a.net, a.account, typeof r.before === "string" ? r.before : undefined);
        if (r.type === "chain_activity") return evmChains.activity(a.net, a.account, String(r.chain), typeof r.page === "number" ? r.page : 1);
        if (r.type === "activity") {
          const page = await sender.activity(a.net, a.account, r.page);
          if (!page.ok) return page;
          const named = [...new Set(page.result.items.map((i) => i.counterparty ?? "").filter((c) => /^[a-z]+valoper1/.test(c)))];
          const result = { ...page.result, validators: await staking.names(a.net, named) };
          if (r.page === 1) keep(a.net, a.account, "activity", result);
          return { ok: true, result: { ...result, filter: await tokenFilter(a.net) } };
        }
        if (r.type === "prepare_send") {
          if (isSolanaDenom(r.denom)) return solana.prepareSend(a.net, a.account, r);
          if (chainDenom(r.denom)) return sender.prepareChainSend(a.net, a.account, r);
          return sender.prepare(a.net, a.account, r);
        }
        if (r.type === "prepare_convert") return sender.prepareConvert(a.net, a.account, r);
        if (r.type === "staking") {
          const st = await staking.summary(a.net, a.account);
          if (st.ok) keep(a.net, a.account, "staking", st.result);
          return st;
        }
        if (r.type === "prepare_stake") return staking.prepare(a.net, a.account, r);
        if (r.type === "governance") return gov.summary(a.net, a.account);
        if (r.type === "prepare_vote") return gov.prepareVote(a.net, a.account, r);
        if (r.type === "approvals") return approvals.summary(a.net, a.account, r.chain);
        if (r.type === "swap_tokens") {
          // Read ahead only with USD values on: off, Choice is asked once Swap is opened.
          if (r.ahead === true && !(await showPrices())) return fail("not_asked", "Read once Swap is opened.");
          const [got, spot] = await Promise.all([swaps.tokens(a.net, a.account), spotDay(a.net)]);
          return got.ok && spot ? { ok: true, result: got.result.map((t) => withVolume(t, spot)) } : got;
        }
        if (r.type === "swap_quote") return swaps.quote(a.net, a.account, r);
        if (r.type === "prepare_swap") return swaps.prepare(a.net, a.account, r.quote);
        if (r.type === "bridge_routes") return bridge.routes(a.net, a.account);
        if (r.type === "bridge_quote") return bridge.quote(a.net, a.account, r);
        if (r.type === "prepare_bridge") return bridge.prepare(a.net, a.account, r.quote);
        if (r.type === "bridge_pending") return bridge.pending(a.net, a.account);
        if (r.type === "bridge_status") return bridge.status(a.net, a.account, r);
        if (r.type === "prepare_bridge_receive") return bridge.prepareReceive(a.net, a.account, r);
        if (r.type === "bridge_reclaims") return bridge.reclaims(a.net, a.account);
        if (r.type === "prepare_bridge_reclaim") return bridge.prepareReclaim(a.net, a.account, r.hash);
        if (r.type === "prepare_revoke") return approvals.prepare(a.net, a.account, r.items);
        if (r.type === "prepare_revoke_erc20") return approvals.prepareErc20(a.net, a.account, r.token, r.spender);
        if (r.type === "prepare_revoke_evm") return approvals.prepareEvmRevoke(a.net, a.account, r);
        if (r.type === "inventory") return inventory.summary(a.net, a.account, r.part);
        if (r.type === "prepare_subaccount_withdraw") return inventory.prepareWithdraw(a.net, a.account, r.nonce);
        if (r.type === "prepare_trading_move") return inventory.prepareMove(a.net, a.account, r);
        if (r.type === "prepare_cl_collect") return inventory.prepareClDecrease(a.net, a.account, r.id, 0);
        if (r.type === "prepare_cl_remove") return inventory.prepareClDecrease(a.net, a.account, r.id, r.percent);
        if (r.type === "prepare_cl_add") return inventory.prepareClAdd(a.net, a.account, r);
        if (r.type === "prepare_perp_order") return perps.prepareOrder(a.net, a.account, r);
        if (r.type === "prepare_perp_close") return perps.prepareClose(a.net, a.account, r);
        if (r.type === "prepare_perp_limit") return perps.prepareLimit(a.net, a.account, r);
        if (r.type === "prepare_perp_cancel") return perps.prepareCancel(a.net, a.account, r);
        if (r.type === "prepare_perp_trigger") return perps.prepareTrigger(a.net, a.account, r);
        if (r.type === "prepare_perp_margin") return perps.prepareMargin(a.net, a.account, r);
        if (r.type === "prepare_perp_edit") return perps.prepareEdit(a.net, a.account, r);
        if (r.type === "prepare_perp_cancel_all") return perps.prepareCancelAll(a.net, a.account, r.market);
        if (r.type === "perp_orders") return perps.orders(a.net, a.account, r.market);
        if (r.type === "perp_fees") return perps.fees(a.net, a.account);
        if (r.type === "perp_all_orders") return perps.allOrders(a.net, a.account);
        if (r.type === "rescue") return rescue.summary(a.net, a.account);
        if (r.type === "set_rescue") return rescue.set(a.account, r.address);
        if (r.type === "prepare_rescue_grant") return rescue.prepareGrant(a.net, a.account);
        if (r.type === "prepare_rescue") return rescue.prepare(a.net, a.account, r.others === true);
        if (r.type === "nfts") return nfts.list(a.net, a.account);
        if (r.type === "add_nft_collection") return nfts.add(a.net, a.account, r.address, r.tokenIds);
        if (r.type === "prepare_nft_send") return nfts.prepare(a.net, a.account, r);
        if (r.type === "confirm_send") return sender.confirm(a.key, wallets.signer, r);
        if (r.type === "ledger_signed") return sender.deviceSigned(r);
        if (r.chain !== undefined && r.chain === NETWORKS[a.net].solana.caip2) return solana.status(a.net, r.hash);
        if (r.chain !== undefined) {
          // Any EVM chain on the wallet's list, by key ("base") or CAIP-2 ID.
          const c = chainByKey(a.net, r.chain) ?? (typeof r.chain === "string" ? chainByCaip2(a.net, r.chain) : undefined);
          if (!c || c.kind !== "evm") return err("bad_request", "Not a chain the wallet knows.");
          const st = await sender.status(a.net, r.hash, sourceOfChain(c));
          if (st.ok && st.result.state !== "pending") evmChains.landed(a.net, c.key);
          return st;
        }
        return sender.status(a.net, r.hash);
      }
      case "dapp_request":
        return dapps.request(r.id);
      case "dapp_review":
        return dapps.review(r.id);
      case "dapp_answer":
        return dapps.answer(r.id, r.approve, r.digest, r.confirm);
      case "dapp_ledger_signed":
        return dapps.deviceSigned(r.id, r.digest, r.signature, r.format);
      case "connections":
        return dapps.connections();
      case "disconnect":
        return dapps.disconnect(r.origin);
      default:
        return err("bad_request", "Unknown request.");
    }
  }

  /** A message from a web page, through the content script, at `origin` (from the browser). */
  async function dapp(origin: string, message: unknown): Promise<DappReply> {
    await added.load();
    return dapps.handle(origin, message);
  }

  return {
    handle,
    lock,
    status,
    dapp,
    windowClosed: dapps.windowClosed,
    /** The sites served as connected, who hear "changed" (a blocklisted one is not). */
    connectedOrigins: dapps.connectedOrigins,
    /** Whether a phishing blocklist names a site: it hears nothing (run-10). */
    blockedOrigin: dapps.onBlocklist,
    /** The background watcher's check (the alarm's), and whether it is on. */
    async watch() {
      await added.load();
      // Each on its own: one failing doesn't keep the other from running.
      await Promise.all([watcher.tick(), liquidation.tick().catch(() => [])]);
    },
    /** The liquidation check now, whenever the last one ran (tests). */
    liquidationCheck: () => liquidation.tick(true),
    watching: watchOn,
    /** Every write the caches and the watcher have started is done (tests). */
    async settled() {
      await watcher.settled();
      await cachesSettled();
    },
  };
}

/** The origin of a web page talking through this extension's content script, if it may:
 *  the top frame of a tab, https. Plain http on this machine only with `localSites`, which
 *  only a build for testing sites (`build.mjs --local-sites`, or `--dev`) sets. The origin
 *  is the browser's, never the page's say. */
export function dappOrigin(sender: { id?: string; origin?: string; url?: string; tab?: unknown; frameId?: number }, extensionId: string, localSites = false): string | null {
  if (sender.id !== extensionId || !sender.tab || sender.frameId !== 0 || typeof sender.origin !== "string") return null;
  let u: URL;
  try {
    u = new URL(sender.origin);
  } catch {
    return null;
  }
  const local = localSites && u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if ((u.protocol !== "https:" && !local) || u.origin !== sender.origin) return null;
  if (!(sender.url ?? "").startsWith(`${sender.origin}/`)) return null;
  return sender.origin;
}

/** Whether a message comes from one of this extension's own pages: never a web page or a
 *  content script, whose sender is the page it runs in. */
export function fromOwnPage(sender: { id?: string; origin?: string; url?: string }, extensionId: string): boolean {
  const origin = `chrome-extension://${extensionId}`;
  return sender.id === extensionId && sender.origin === origin && (sender.url ?? "").startsWith(`${origin}/`);
}
