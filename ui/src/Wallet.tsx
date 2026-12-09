// The unlocked wallet: four tabs (Home, Swap, Stake, Activity), and the flows that open
// over them full screen (receive, a token, send, convert, manage tokens).

import { chainByKey, chainList, formatShort, formatUnits, NETWORKS, shortDenom, usdValue } from "@choice-wallet/chain";
import { useEffect, useMemo, useRef, useState } from "react";

import { AccountMark, AccountsView, isWatch } from "./Accounts";
import { AddChainView } from "./AddChain";
import { GovernanceView } from "./Governance";
import { ApprovalsView } from "./Approvals";
import { BridgeView, newBridgeDraft, type BridgeDraft } from "./Bridge";
import { AllHome } from "./AllHome";
import { DEFAULT_SORT, TokensBar, HoldingSortContext, type HoldingSort } from "./TokensBar";
import { AddressMenu } from "./AddressMenu";
import { ChainPill, ChainSheet, chainName, type ChainRow } from "./Chains";
import { everywhere, type Part } from "./everywhere";
import { ContactsView, type Draft } from "./Contacts";
import { ActivityPane } from "./Activity";
import { merge, type ActivityState } from "./activityState";
import { Kept, KeptContext } from "./kept";
import { useBackend } from "./backend";
import { ago, chainTotal, EvmHome, InjectiveHome, SolanaHome, solanaTotal } from "./Home";
import { ChartIcon, TrendIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, ClockIcon, CopyIcon, SettingsIcon, WalletIcon } from "./icons";
import { formatUsd, PillTabs, Screen } from "./kit";
import { due, Latest, WAITING_MS } from "./latest";
import { NftCollectionView, NftsPane, NftsView, NftView } from "./Nfts";
import { PerpMarketView, PerpOrderView, PerpsView, type LimitClose } from "./Perps";
import { LiquidityPane, LiquidityView, TradingPane, type LiquidityKey } from "./Inventory";
import { MoveView, useTradingAccount } from "./Trading";
import { RescueView } from "./Rescue";
import { ALL_CHAINS } from "./protocol";
import type { ActivityPage, Balance, ChainHoldings, Coin, TokenInfo, ChainView, NetworkId, Nft, NftCollection, Replies, Result, SendReview, Sent, StakingSummary, Status, TokenFilter, UiRequest } from "./protocol";
import { newDraft, SwapView, type SwapDraft } from "./Swap";
import { Receive, type ReceiveOpen } from "./Receive";
import { useRequest } from "./request";
import { Review, SendForm, SentView, type SendDraft } from "./Send";
import { noteTx, sentTitle } from "./txNotes";
import { SettingsView } from "./Settings";
import { StakingView } from "./Staking";
import { ConvertForm, TokenView } from "./Token";
import { shown } from "./review";
import { applyFilter, DEFAULT_FILTER } from "./tokenFilter";
import { LogoContext, TokenMark } from "./TokenMark";
import { LogoStore } from "./logoStore";
import { TokensView } from "./Tokens";

/** Swap, Bridge and Stake have no button in the tab bar: they open from Home and a token's
 *  screen. */
type Tab = "wallet" | "perps" | "swap" | "bridge" | "stake" | "positions" | "activity";
/** What Home lists: its tokens, or the NFTs (Injective's, on its Home and All's). */
type Pane = "tokens" | "nfts";
/** The Positions tab's panes: INJ orderbook trading accounts, and Choice liquidity. */
type PositionsPane = "trading" | "liquidity";

/** A flow opened over the tabs; "home" is the tabs themselves. */
/** A market order's take profit and stop loss, set once it has filled. */
/** Adding to a position: what was asked, asked again for each step, and where it returns. */
type ClAdd = { id: string; amount0: string; amount1: string; back: View };
type Triggers = { market: string; nonce: number; take?: string; stop?: string; slippage: number };

type View =
  | { name: "home" }
  | { name: "accounts" }
  /** `chain`: whose address, once chosen (Home showing every chain asks first). */
  | { name: "receive"; open?: ReceiveOpen }
  | { name: "token"; denom: string }
  | { name: "send"; denom?: string; draft?: SendDraft }
  | { name: "convert"; denom: string }
  | { name: "review"; review: SendReview; entered: string; back: View; again?: UiRequest; validators?: Record<string, string>; rewards?: Record<string, string>; proposals?: Record<string, string>; quote?: string; bridgeQuote?: string; done?: string; triggers?: Triggers }
  | { name: "sent"; sent: Sent; converting: boolean; again?: { ask: UiRequest; back: View; done?: string }; summary?: { amount: string; to: string }; done?: string; save?: Draft; next?: string; nextBridge?: string; nextTriggers?: Triggers; nextAdd?: ClAdd; bridge?: { from: string; to: string; waitMs: number }; then?: View }
  | { name: "settings" }
  | { name: "approvals" }
  | { name: "rescue" }
  | { name: "contacts"; prefill?: Draft }
  | { name: "nfts" }
  | { name: "liquidity"; which: LiquidityKey; note?: string }
  /** A perpetual market, from the Perps tab or a position. */
  /** `note`: why a step sent here didn't happen (a TP / SL with no position to set it on). */
  /** `position`: opened from a position (the trading account holding it), so it leads, with
   *  its actions in place of Long and Short. */
  | { name: "perp"; market: string; note?: string; position?: number }
  /** `position`: Add on that position (its trading account), which Back returns to. */
  | { name: "perp_order"; market: string; long: boolean; position?: number; close?: LimitClose }
  /** Coins between the balance and a trading account, or two of them (0 is the balance). */
  | { name: "move"; from?: number; to?: number; denom?: string; back: View }
  /** `back`: the screen it was opened from (the NFTs screen or a collection), which Back
   *  returns to; else Home. */
  | { name: "nft_collection"; collection: NftCollection; back?: View }
  | { name: "nft"; collection: NftCollection; nft: Nft; back?: View }
  | { name: "tokens" }
  | { name: "add_chain" };

const COSMOS = "cosmos:injective-1";
/** When Receive was last open, and on which chain. */
const WAITING_KEY = "choice_waiting";
type Waiting = { at: number; chain: string };
function setWaiting(w: Waiting) {
  try {
    localStorage.setItem(WAITING_KEY, JSON.stringify(w));
  } catch {
    // Home only reads less often.
  }
}
function waiting(): Waiting | null {
  try {
    const w = JSON.parse(localStorage.getItem(WAITING_KEY) ?? "null") as Partial<Waiting> | null;
    return typeof w?.at === "number" && typeof w.chain === "string" ? { at: w.at, chain: w.chain } : null;
  } catch {
    return null;
  }
}

const TABS: readonly (readonly [Tab, string, typeof WalletIcon])[] = [
  ["wallet", "Home", WalletIcon],
  ["perps", "Perps", TrendIcon],
  ["positions", "Positions", ChartIcon],
  ["activity", "Activity", ClockIcon],
];

function TabBar({ tab, onTab }: { tab: Tab; onTab: (t: Tab) => void }) {
  return (
    <nav className="tabbar" aria-label="Sections">
      {TABS.map(([t, label, Icon]) => (
        <button key={t} type="button" aria-current={t === tab || (t === "wallet" && tab === "bridge") ? "page" : undefined} onClick={() => onTab(t)}>
          <Icon size={20} />
          <span>{label}</span>
        </button>
      ))}
    </nav>
  );
}

export function Wallet({ status, onLock, onStatus }: { status: Status; onLock: () => void; onStatus: (s?: Status) => void }) {
  const backend = useBackend();
  const [tab, setTab] = useState<Tab>("wallet");
  const [pane, setPane] = useState<Pane>("tokens");
  const [positionsPane, setPositionsPane] = useState<PositionsPane>("trading");
  /** The Stake tab's pane: staking, or governance. */
  const [stakePane, setStakePane] = useState<"staking" | "governance">("staking");
  const [view, setView] = useState<View>({ name: "home" });
  const [balances, setBalances] = useState<Balance[] | null>(null);
  const [filter, setFilter] = useState<TokenFilter>(DEFAULT_FILTER);
  const [prices, setPrices] = useState(true);
  const [evmDown, setEvmDown] = useState(false);
  /** The account's Solana side (its own key): null for an account without one. */
  const [solana, setSolana] = useState<Replies["balances"]["solana"] | null>(null);
  /** The EVM chains beside Injective: the account's coin and USDC on each. */
  const [chains, setChains] = useState<ChainHoldings[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  /** Advanced by the tokens bar's Refresh alone: the NFTs pane reads again then. */
  const [nftsRead, setNftsRead] = useState(0);
  /** How Home's tokens are sorted, kept while the wallet is open. */
  const [holdingSort, setHoldingSort] = useState<HoldingSort>(DEFAULT_SORT);
  const [staking, setStaking] = useState<StakingSummary | null>(null);
  /** The last staking read failed: with none kept, the staked INJ isn't known. */
  const [stakingDown, setStakingDown] = useState(false);
  /** Whose history Activity shows while Home shows every chain. */
  const [history, setHistory] = useState<ChainView>("injective");
  const [swapDraft, setSwapDraft] = useState<SwapDraft>(() => newDraft(status.network));
  const [swapNote, setSwapNote] = useState<string | null>(null);
  const [bridgeDraft, setBridgeDraft] = useState<BridgeDraft>(newBridgeDraft);
  const [bridgeNote, setBridgeNote] = useState<string | null>(null);
  /** When the balances on screen were read: from disk at first, then each answer. */
  const [readAt, setReadAt] = useState<number | null>(null);
  /** The chain answered for this account: what's on disk is older. */
  const answered = useRef(false);
  /** The same, for the chains beside Injective, and whether they couldn't be read. */
  const othersAnswered = useRef(false);
  const [othersDown, setOthersDown] = useState(false);
  /** The next reload is a timer's or a broadcast's, not the user's. */
  const polled = useRef<"full" | "quick" | "landed" | null>(null);
  /** When Home last read everything, for the timer. */
  const lastFull = useRef(0);
  const [reads] = useState(() => ({ injective: new Latest(), others: new Latest(), staking: new Latest() }));
  /** Filter changes so far: an answer read before one doesn't put the old filter back. */
  const filterSaves = useRef(0);
  /** The screen, tab, network and account the last reload was for. */
  const shownFor = useRef("");
  const [savedActivity, setSavedActivity] = useState<ActivityPage | null>(null);
  /** What the Activity tab showed, for the next visit while the popup is open. */
  const activity = useRef<ActivityState | null>(null);
  const { run, error, setError } = useRequest();

  // The last filter save, so a refresh never reads the filter before it lands.
  const saving = useRef<Promise<unknown>>(Promise.resolve());

  const account = status.accounts[status.active] ?? status.accounts[0];
  const address = account?.addresses[COSMOS] ?? "";
  const watch = isWatch(account);
  /** The trading account orders go from, kept on this device per account and network. */
  const [trading, setTrading] = useTradingAccount(`${status.network}:${address}`);
  const solAddress = account?.addresses[NETWORKS[status.network].solana.caip2];
  /** The chain Home shows: the one picked, when this account has a key there. */
  const picked = chainByKey(status.network, status.chain);
  /** Home shows every chain together. What opens from it is Injective's unless it says. */
  const showAll = status.chain === ALL_CHAINS;
  const chain: ChainView = picked && picked.kind !== "injective" && account?.addresses[picked.caip2] ? picked.key : "injective";
  /** Home is on an EVM chain beside Injective: which, and what the account holds there. */
  const evmChain = picked?.kind === "evm" && chain === picked.key ? picked : undefined;
  const evmHeld = evmChain ? (chains?.find((h) => h.chain === evmChain.key) ?? null) : null;
  const [picking, setPicking] = useState(false);
  // Which opening of the chain picker a pick belongs to: a pick's answer closes the picker
  // only if it wasn't opened again meanwhile.
  const pickerOpened = useRef(0);
  /** What other screens read (NFTs, trading and liquidity, approvals, swap tokens), for this
   *  account and network while the popup is open. */
  const kept = useMemo(() => new Kept(), [address, status.network]);
  /** Choice's token logos the host keeps, asked for as marks show, per network. */
  const logoStore = useMemo(() => new LogoStore((denoms) => backend.send({ type: "token_logos", denoms }).then((r) => (r.ok ? r.result : { logos: {}, pending: false }))), [status.network]);
  /** Something happened (a send, the watcher's word): every screen asks again next time. */
  const activityStale = () => {
    if (activity.current) activity.current = { ...activity.current, at: 0 };
    kept.stale();
  };
  // Another account: its balances, never the last one's while they load. What it showed
  // last comes from disk at once, while the chain is asked.
  useEffect(() => {
    setBalances(null);
    setSolana(null);
    setChains(null);
    setStaking(null);
    setStakingDown(false);
    setHistory("injective");
    setReadAt(null);
    setSavedActivity(null);
    activity.current = null;
    answered.current = false;
    othersAnswered.current = false;
    setOthersDown(false);
    // Reads still out were for the last account.
    for (const r of Object.values(reads)) r.reset();
    lastFull.current = 0;
    setSwapDraft(newDraft(status.network));
    setBridgeDraft(newBridgeDraft());
    let live = true;
    void backend.send({ type: "snapshot" }).then((r) => {
      if (!live || !r.ok || !r.result) return;
      const { balances: b, staking: st, activity } = r.result;
      if (b && !answered.current) {
        setBalances(b.value.balances);
        setFilter(b.value.filter);
        setPrices(b.value.prices);
        setReadAt(b.at);
      }
      if (b && !othersAnswered.current) {
        setSolana(b.value.solana ?? null);
        setChains(b.value.chains ?? null);
      }
      if (st) setStaking((now) => now ?? st.value);
      if (activity) setSavedActivity(activity.value);
    });
    return () => {
      live = false;
    };
  }, [address, status.network]);

  // Swap's tokens, read ahead a moment after the wallet opens: the Swap tab draws them at once
  // instead of waiting on Choice's lists (kept, as the tab itself keeps them). Only with USD
  // values on, which the host knows: off, Choice is asked once Swap is opened.
  useEffect(() => {
    const key = JSON.stringify({ type: "swap_tokens" });
    const t = setTimeout(() => {
      if (kept.get(key)) return;
      void backend
        .send({ type: "swap_tokens", ahead: true })
        .then((r) => r.ok && !kept.get(key) && kept.set(key, r.result))
        .catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [kept]);

  // The wallet is open: the count on the toolbar icon is read.
  useEffect(() => {
    void backend.send({ type: "seen" }).catch(() => {});
  }, []);

  // Read again every few seconds while the wallet is on screen, and whenever the host says
  // something landed.
  useEffect(() => {
    // A timer's or a broadcast's reload is a poll, not the user's use (run-2 C10); one that
    // follows the user's own input (a tab, back home) isn't.
    const again = (why: "full" | "quick" | "landed") => {
      if (document.visibilityState === "visible") {
        polled.current = why;
        setRefresh((n) => n + 1);
      }
    };
    const timer = setInterval(() => {
      const why = due(Date.now(), lastFull.current, waiting()?.at ?? null);
      if (why) again(why);
    }, WAITING_MS);
    const off = backend.onRefresh?.(() => {
      activityStale();
      again("landed");
    });
    return () => {
      clearInterval(timer);
      off?.();
    };
  }, []);

  // Receive is open: funds may be on their way, so Home reads more often for a while. Kept
  // past the popup, which closes when the user goes to send them.
  // The chain read is the one whose address was last shown or copied from the list.
  const [receivedOn, setReceivedOn] = useState<ChainView | null>(null);
  const receiving = view.name === "receive" ? (view.open?.chain ?? receivedOn ?? chain) : null;
  // Forgotten once Receive is left, however it's left (Back, bridge-in, a tab).
  useEffect(() => {
    if (view.name !== "receive") setReceivedOn(null);
  }, [view.name]);
  useEffect(() => {
    if (receiving === null) return;
    const mark = () => setWaiting({ at: Date.now(), chain: receiving });
    mark();
    return mark;
  }, [receiving]);

  useEffect(() => {
    // A poll only when the timer or a broadcast alone asked: a tick on another screen, or
    // one that lands with the user's own move (home, a tab, the network, the account), is
    // not, so the user's return home still counts as use.
    const key = `${view.name} ${tab} ${status.network} ${address}`;
    const poll = polled.current !== null && key === shownFor.current;
    // The timer's reads wait for the one on its way; a broadcast's are asked at once, since
    // that one may have been read before what landed.
    const timer = poll && polled.current !== "landed";
    const quick = poll && polled.current === "quick";
    // Something landed: the balances are read on any screen (a market's, Swap's), which show
    // them too; the timer's reads are Home's alone.
    const landed = polled.current === "landed";
    polled.current = null;
    shownFor.current = key;
    if ((view.name !== "home" || tab !== "wallet") && !landed) return;
    if (!quick) lastFull.current = Date.now();
    void reads.injective.read(timer, async (current) => {
      await saving.current;
      const saved = filterSaves.current;
      const r = await run({ type: "balances", part: "injective", poll });
      if (!r || !current()) return;
      setBalances(r.balances);
      // What the user changed while this was read stands.
      if (saved === filterSaves.current) setFilter(r.filter);
      setPrices(r.prices);
      setEvmDown(r.evmDown === true);
      setReadAt(Date.now());
      answered.current = true;
    });
    const fresh = quick ? waiting()?.chain : undefined;
    // Quick reads are for the chain funds are coming to.
    if (!quick || (fresh && fresh !== "injective")) {
      void reads.others.read(timer, async (current) => {
        let r: Result<Replies["other_balances"]> | null = null;
        try {
          r = await backend.send({ type: "other_balances", poll, ...(fresh ? { chain: fresh } : {}) });
        } catch {
          // Counted as down below.
        }
        if (!current()) return;
        setOthersDown(!r?.ok);
        if (!r?.ok) return;
        setSolana(r.result.solana ?? null);
        setChains(r.result.chains);
        othersAnswered.current = true;
      });
    }
    // Staking loads beside the balances; if it fails the wallet still shows.
    // A failure keeps what's on screen (the saved summary, or the last answer).
    if (!quick) {
      void reads.staking.read(timer, async (current) => {
        let r: Result<StakingSummary> | null = null;
        try {
          r = await backend.send({ type: "staking", poll });
        } catch {
          // Counted as down below.
        }
        if (!current()) return;
        setStakingDown(!r?.ok);
        if (r?.ok) setStaking(r.result);
      });
    }
  }, [view.name, tab, refresh, status.network, address]);

  /** Back to the tabs, on the one in use: a flow started from Stake ends on Stake. */
  const home = () => {
    setRefresh((n) => n + 1);
    setView({ name: "home" });
  };
  const tabs = (
    <TabBar
      tab={tab}
      onTab={(t) => {
        if (t === "wallet" && tab !== "wallet") setRefresh((n) => n + 1);
        setTab(t);
      }}
    />
  );
  /** Apply a filter change now; put it back if the host refuses it. */
  const changeFilter = (next: TokenFilter) => {
    const before = filter;
    filterSaves.current++;
    setFilter(next);
    saving.current = saving.current
      .then(() => backend.send({ type: "save_token_filter", filter: next }))
      .then((r) => {
        if (!r.ok) {
          setFilter(before);
          setError(r.error.message);
        }
      });
  };
  /** Add a token by contract; null when it worked, else what went wrong. */
  const addToken = async (contract: string): Promise<string | null> => {
    await saving.current;
    const r = await backend.send({ type: "add_token", address: contract });
    if (!r.ok) return r.error.message;
    filterSaves.current++;
    setFilter(r.result.filter);
    // In the reads' order: one that started before the token was added can't put back a list
    // without it.
    await reads.injective.read(false, async (current) => {
      const b = await backend.send({ type: "balances", part: "injective" });
      if (!b.ok || !current()) return;
      setBalances(b.result.balances);
      setFilter(b.result.filter);
      setEvmDown(b.result.evmDown === true);
      answered.current = true;
    });
    return null;
  };
  const sorted = balances ? applyFilter(balances, filter, NETWORKS[status.network].feeDenom) : null;
  const injPrice = balances?.find((b) => b.denom === "inj")?.priceUsd;
  // Staked, unstaking and unclaimed INJ are still yours: they count in the total.
  const stakedAll = staking ? BigInt(staking.staked) + BigInt(staking.unbondingTotal) + BigInt(staking.rewards) : 0n;
  // In dollars when something is priced; otherwise (dollar values off, the test networks) in INJ.
  const totalUsd = sorted?.totalUsd === undefined ? undefined : sorted.totalUsd + (injPrice && prices ? usdValue(stakedAll.toString(), 18, injPrice) : 0);
  const solTotal = solana ? solanaTotal(solana.balances, prices) : null;

  /** Show another chain, or switch between mainnet and the test networks (the sheet stays
   *  open for that, its totals reading again). */
  async function pickChain(next: ChainView, network: NetworkId = status.network) {
    const opened = pickerOpened.current;
    const r = await backend.send({ type: "pick_chain", chain: next, network });
    if (!r.ok) {
      setError(r.error.message);
      return;
    }
    if (network === status.network && opened === pickerOpened.current) setPicking(false);
    onStatus(r.result);
  }
  /** Each chain in the picker, with what the account holds there: Injective, Solana, then
   *  the EVM chains, those holding something first. */
  const evmRows = chainList(status.network)
    .filter((c) => c.kind === "evm")
    .map((c) => {
      const h = chains?.find((x) => x.chain === c.key);
      const t = h ? chainTotal(c, h.balances, prices) : null;
      const row: ChainRow = {
        chain: c.key,
        ...(account?.addresses[c.caip2] ? { address: account.addresses[c.caip2]! } : {}),
        total: t?.text ?? (chains === null ? null : `0 ${c.native.symbol}`),
      };
      return { row, usd: t?.usd, held: h?.balances.some((b) => BigInt(b.amount) > 0n) === true };
    });
  const chainRows: ChainRow[] = [
    {
      chain: "injective",
      address,
      total: balances === null ? null : totalUsd !== undefined ? formatUsd(totalUsd) : `${formatShort((BigInt(balances.find((b) => b.denom === "inj")?.amount ?? "0") + stakedAll).toString(), 18, 4)} INJ`,
    },
    {
      chain: "solana",
      ...(solAddress ? { address: solAddress } : {}),
      // A Ledger account's Solana key comes from the device's Solana app.
      ...(!solAddress && account?.account.derivation === "ledger" && backend.ledger && backend.openLedgerPage
        ? { add: { label: "Add from your Ledger", run: () => backend.openLedgerPage?.("solana") } }
        : {}),
      total: solTotal?.text ?? (chains === null ? null : "0 SOL"),
    },
    ...evmRows.filter((r) => r.held).map((r) => r.row),
    ...evmRows.filter((r) => !r.held).map((r) => r.row),
  ];
  // Every chain together. One that didn't answer reports zeros, so it counts as missing.
  const stakedUsd = injPrice && prices ? usdValue(stakedAll.toString(), 18, injPrice) : undefined;
  const parts: Part[] = [
    { chain: "injective", name: chainName("injective", status.network), state: balances !== null ? "ready" : error ? "down" : "loading", balances: sorted?.shown ?? [] },
    ...(evmDown ? [{ chain: "injective", name: "Injective's EVM tokens", state: "down" as const, balances: [] }] : []),
    ...(staking === null ? [{ chain: "injective", name: "staked INJ", state: stakingDown ? ("down" as const) : ("loading" as const), balances: [] }] : []),
    ...(solAddress
      ? [{ chain: "solana", name: chainName("solana", status.network), state: chains === null ? (othersDown ? ("down" as const) : ("loading" as const)) : !solana || solana.down ? ("down" as const) : ("ready" as const), balances: solana?.balances ?? [] }]
      : []),
    ...chainList(status.network)
      .filter((c) => c.kind === "evm" && account?.addresses[c.caip2])
      .map((c): Part => {
        const h = chains?.find((x) => x.chain === c.key);
        return { chain: c.key, name: chainName(c.key, status.network), state: chains === null ? (othersDown ? "down" : "loading") : !h || h.down ? "down" : "ready", balances: h?.balances ?? [] };
      }),
  ];
  const all = everywhere(parts, prices, { held: stakedAll > 0n, ...(stakedUsd !== undefined ? { usd: stakedUsd } : {}) });
  const allUsd = all.usd === undefined ? undefined : formatUsd(all.usd);
  /** Nothing on any network (every one answered): Home asks to fund the wallet in place of the
   *  balance, on every network's Home. A watched address just shows its $0.00. */
  const fund = !watch && !error && staking !== null && !all.loading && all.missing.length === 0 && all.holdings.length === 0 && stakedAll === 0n;
  /** Chains to read history on: Injective, Solana, and wherever something is held. */
  const histories = chainRows.filter((r) => r.address && (r.chain === "injective" || r.chain === "solana" || all.holdings.some((h) => h.chain === r.chain)));

  /** A market order's take profit and stop loss, once it has filled: their review, or back to
   *  the market saying why not (it filled nothing, or a price is now on the wrong side). */
  async function nextTriggers(t: Triggers) {
    const ask: UiRequest = { type: "prepare_perp_trigger", market: t.market, nonce: t.nonce, slippage: t.slippage, ...(t.take ? { take: t.take } : {}), ...(t.stop ? { stop: t.stop } : {}) };
    const r = await backend.send(ask);
    if (r.ok) {
      setView({ name: "review", review: r.result as SendReview, entered: "", back: { name: "perp", market: t.market, position: t.nonce }, done: "TP / SL set", again: ask });
      return;
    }
    setView({ name: "perp", market: t.market, position: t.nonce, note: `The take profit and stop loss weren't set: ${r.error.message}` });
  }

  /** The next step of a swap, once the last one landed; back to the form if its quote ran out. */
  async function nextSwapStep(quote: string) {
    const r = await backend.send({ type: "prepare_swap", quote });
    if (r.ok) {
      setView({ name: "review", review: r.result, entered: "", back: { name: "home" }, quote });
      return;
    }
    // The quote went while the approval landed: the form asks Choice again on its own, so
    // the note points at its button rather than at nothing.
    setSwapNote(r.error.code === "not_found" ? "The approval went through, but its quote ran out. A new one is below: review it to swap." : r.error.message);
    setTab("swap");
    setView({ name: "home" });
  }

  /** Adding to a position: its next step, once the last one landed; back to the position,
   *  saying why, if the host refuses it now. */
  async function nextAddStep(a: ClAdd) {
    const r = await backend.send({ type: "prepare_cl_add", id: a.id, amount0: a.amount0, amount1: a.amount1 });
    if (r.ok) {
      setView({ name: "review", review: r.result, entered: "", back: a.back, done: r.result.position?.adding?.step === "add" ? "Liquidity added" : "Approved" });
      return;
    }
    const note = `The add stopped: ${r.error.message}`;
    setView(a.back.name === "liquidity" ? { ...a.back, note } : a.back);
  }

  /** A bridge transfer's next step (the burn, after its approval landed); back to the form if
   *  its quote ran out. */
  async function nextBridgeStep(quote: string) {
    const r = await backend.send({ type: "prepare_bridge", quote });
    if (r.ok) {
      setView({ name: "review", review: r.result, entered: "", back: { name: "home" }, bridgeQuote: quote });
      return;
    }
    // The quote went while the approval landed: the form asks Choice again on its own, so
    // the note points at its button rather than at nothing.
    setBridgeNote(r.error.code === "not_found" ? "The approval went through, but its quote ran out. A new one is below: review it to send." : r.error.message);
    setTab("bridge");
    setView({ name: "home" });
  }

  /** Mint a transfer on its destination from this account, when nobody has. */
  async function finishBridge(from: string, hash: string) {
    const r = await backend.send({ type: "prepare_bridge_receive", from, hash });
    if (r.ok) {
      setView({ name: "review", review: r.result, entered: "", back: { name: "home" } });
      return;
    }
    setBridgeNote(r.error.message);
    setTab("bridge");
    setView({ name: "home" });
  }

  /** The bridge form, from `from` (empty: wherever the USDC is), to Injective unless that's
   *  where it starts. */
  /** Home's Bridge: one not started yet goes from the chain on screen. */
  function goBridge() {
    // With every chain shown, it starts wherever the USDC is.
    if (!bridgeDraft.amount) openBridge(showAll ? "" : chain);
    else setTab("bridge");
  }

  function openBridge(from: string) {
    setBridgeDraft((d) => ({ ...d, from, to: d.to && d.to !== from ? d.to : from === "injective" ? "" : "injective" }));
    setTab("bridge");
    setView({ name: "home" });
  }

  return (
    <KeptContext.Provider value={kept}>
      <LogoContext.Provider value={logoStore}>{screen()}</LogoContext.Provider>
    </KeptContext.Provider>
  );

  function screen() {
    switch (view.name) {
      case "accounts":
        return <AccountsView status={status} onStatus={(s) => onStatus(s)} onBack={home} />;
      case "receive":
        return (
          <Receive
            addresses={account?.addresses ?? {}}
            network={status.network}
            chain={chain}
            open={view.open}
            ledger={account?.account.derivation === "ledger"}
            watched={watch}
            onOpen={(open) => {
              if (open) setReceivedOn(open.chain);
              setView(open ? { name: "receive", open } : { name: "receive" });
            }}
            onCopied={setReceivedOn}
            onBack={home}
            onBridgeIn={() => openBridge("")}
          />
        );
      case "tokens":
        return (
          <TokensView
            balances={balances ?? []}
            filter={filter}
            network={status.network}
            prices={prices}
            onChange={changeFilter}
            onAdd={addToken}
            onBack={() => setView({ name: "home" })}
          />
        );
      case "token": {
        const t = balances?.find((b) => b.denom === view.denom);
        if (!t) return null;
        return (
          <TokenView
            token={t}
            feeDenom={NETWORKS[status.network].feeDenom}
            network={status.network}
            prices={prices}
            canSign={!watch}
            onSend={() => setView({ name: "send", denom: t.denom })}
            onReceive={() => setView({ name: "receive" })}
            onSwap={() => {
              setSwapDraft({ ...newDraft(status.network), from: t.denom, to: t.denom === NETWORKS[status.network].feeDenom ? "" : NETWORKS[status.network].feeDenom });
              setTab("swap");
              setView({ name: "home" });
            }}
            onActivity={() => {
              setTab("activity");
              setView({ name: "home" });
            }}
            onStake={() => {
              setTab("stake");
              setView({ name: "home" });
            }}
            onConvert={() => setView({ name: "convert", denom: t.denom })}
            {...(t.denom.toLowerCase() === `erc20:${NETWORKS[status.network].cctp.usdc}`.toLowerCase() ? { onBridge: () => openBridge("injective") } : {})}
            onBack={home}
          />
        );
      }
      case "send":
        return (
          <SendForm
            // Every network's: the picker starts on the one Home shows, and can show them all.
            balances={all.holdings.map((h) => h.balance)}
            chain={showAll ? undefined : chain}
            network={status.network}
            prices={prices}
            accounts={status.accounts.filter((_, i) => i !== status.active)}
            wallets={status.wallets}
            denom={view.denom}
            draft={view.draft}
            onReview={(review, entered, draft) => setView({ name: "review", review, entered, back: { name: "send", denom: draft.denom, draft } })}
            onBack={home}
          />
        );
      case "convert": {
        const t = balances?.find((b) => b.denom === view.denom);
        if (!t) return null;
        return (
          <ConvertForm
            token={t}
            onReview={(review) => setView({ name: "review", review, entered: "", back: { name: "convert", denom: t.denom } })}
            onBack={() => setView({ name: "token", denom: t.denom })}
          />
        );
      }
      case "settings":
        return (
          <SettingsView
            status={status}
            onStatus={(s) => onStatus(s)}
            onLock={onLock}
            onApprovals={() => setView({ name: "approvals" })}
            onRescue={() => setView({ name: "rescue" })}
            onContacts={() => setView({ name: "contacts" })}
            onBack={home}
            onRefresh={() => onStatus()}
          />
        );
      case "rescue":
        return <RescueView status={status} onReview={(review) => setView({ name: "review", review, entered: "", back: { name: "rescue" }, done: "Confirmed" })} onBack={() => setView({ name: "settings" })} />;
      case "approvals":
        return <ApprovalsView canSign={!watch} onReview={(review) => setView({ name: "review", review, entered: "", back: { name: "approvals" }, done: "Confirmed" })} onBack={() => setView({ name: "settings" })} />;
      case "review":
        return (
          <Review
            review={view.review}
            entered={view.entered}
            network={status.network}
            {...(view.validators ? { validators: view.validators } : {})}
            {...(view.rewards ? { rewards: view.rewards } : {})}
            {...(view.proposals ? { proposals: view.proposals } : {})}
            onSent={(sent) => {
              activityStale();
              // What it was, for Activity, which reads an edit or a Permit2 call as less.
              const said = sentTitle(view.review, status.network);
              if (said) noteTx(sent.hash, said);
              // Home reads every few seconds while it lands, on the chain it was sent on.
              setWaiting({ at: Date.now(), chain: sent.chain ?? "injective" });
              const back = view.back;
              // What a conversion makes is what the user asked for: show it, like a token added by hand.
              const made = back.name === "convert" ? balances?.find((b) => b.denom === back.denom)?.convertsTo : undefined;
              if (made && !filter.shown.includes(made)) changeFilter({ ...filter, shown: [...filter.shown, made], hidden: filter.hidden.filter((x) => x !== made) });
              // A send to an address the review didn't name (no contact, not an account here): offer to save it.
              const sentTo = back.name === "send" ? shown(view.review.display, status.network) : null;
              const named = view.review.risk.findings.some((f) => f.rule === "address_book");
              // (The address book holds Injective addresses, not Solana's yet.)
              const save = sentTo && sentTo.sends.length === 1 && !named && view.review.display.kind !== "solana_transaction" ? { address: sentTo.sends[0]!.to, memo: sentTo.memo } : undefined;
              const step = view.review.swap;
              const crossing = view.review.bridge;
              const add = view.review.position?.adding;
              // A swap sent: the next starts from the default price protection again, so a wide
              // one set for one token isn't kept for the next.
              if (step?.step === "swap") setSwapDraft((d) => ({ ...d, slippage: newDraft(status.network).slippage }));
              setView({
                name: "sent",
                sent,
                converting: back.name === "convert",
                // A trade goes back to its market, where the position shows; a move, to where
                // it was opened from.
                ...(back.name === "perp" || back.name === "liquidity" ? { then: back } : back.name === "move" ? { then: back.back } : {}),
                ...(view.done ? { done: view.done } : {}),
                ...(step ? { done: step.step === "swap" ? "Swapped" : "Approved" } : {}),
                ...(step && step.left > 0 && view.quote ? { next: view.quote } : {}),
                ...(view.triggers ? { nextTriggers: view.triggers } : {}),
                // An approval for an add: the next step (another approval, or the add) is asked for.
                ...(add && add.step !== "add" ? { nextAdd: { id: view.review.position!.id, amount0: add.max0, amount1: add.max1, back }, then: back } : {}),
                ...(crossing?.step === "approve" ? { done: "Approved", ...(view.bridgeQuote ? { nextBridge: view.bridgeQuote } : {}) } : {}),
                // Into Injective on mainnet Choice's bridge service mints it; this account is
                // offered to once it had a minute.
                ...(crossing?.step === "burn" ? { bridge: { from: crossing.fromKey, to: crossing.to, waitMs: crossing.toKey === "injective" && crossing.delivery === "anyone" && status.network === "mainnet" ? 60_000 : 0 } } : {}),
                ...(crossing?.step === "receive" ? { done: "Minted" } : {}),
                ...(save ? { save } : {}),
                ...(view.again ? { again: { ask: view.again, back, ...(view.done ? { done: view.done } : {}) } } : {}),
                ...(sentTo?.sends.length === 1 && sentTo.sends[0]!.coins.length === 1 ? { summary: summaryOf(sentTo.sends[0]!, view.review.tokens) } : {}),
              });
            }}
            onCancel={() => setView(view.back)}
          />
        );
      case "sent":
        return (
          <SentView
            sent={view.sent}
            onDone={view.then ? () => setView(view.then!) : home}
            onLanded={() => {
              // Every screen reads what it changed again, the next time it shows.
              activityStale();
              polled.current = "landed";
              setRefresh((n) => n + 1);
            }}
            onSave={view.save ? () => setView({ name: "contacts", prefill: view.save! }) : undefined}
            onRetry={
              view.again
                ? async () => {
                    // Built again by the host on a fresh mark: a new review, or why it can't be.
                    const { ask, back, done } = view.again!;
                    const r = await backend.send(ask);
                    if (!r.ok) return r.error.message;
                    setView({ name: "review", review: r.result as SendReview, entered: "", back, again: ask, ...(done ? { done } : {}) });
                    return null;
                  }
                : undefined
            }
            onCloseNow={
              view.again && (view.again.ask.type === "prepare_perp_trigger" || view.again.ask.type === "prepare_perp_edit")
                ? async () => {
                    // The whole position, at the mark, within the same price protection.
                    const { ask, back } = view.again!;
                    const a = ask as { market: string; nonce: number; slippage?: number };
                    const r = await backend.send({ type: "prepare_perp_close", market: a.market, nonce: a.nonce, ...(a.slippage === undefined ? {} : { slippage: a.slippage }) });
                    if (!r.ok) return r.error.message;
                    setView({ name: "review", review: r.result as SendReview, entered: "", back, done: "Closed" });
                    return null;
                  }
                : undefined
            }
            onNext={view.nextAdd ? () => void nextAddStep(view.nextAdd!) : view.next ? () => void nextSwapStep(view.next!) : view.nextBridge ? () => void nextBridgeStep(view.nextBridge!) : view.nextTriggers ? () => void nextTriggers(view.nextTriggers!) : undefined}
            {...(view.nextTriggers ? { nextLabel: "Set TP / SL" } : {})}
            {...(view.nextAdd ? { nextLabel: "Next step" } : {})}
            converting={view.converting}
            summary={view.summary}
            bridge={view.bridge}
            finishAfterMs={view.bridge?.waitMs ?? 0}
            onFinish={view.bridge ? () => void finishBridge(view.bridge!.from, view.sent.hash) : undefined}
            {...(view.done ? { done: view.done } : {})}
          />
        );
      case "contacts":
        return <ContactsView prefill={view.prefill} onBack={view.prefill ? home : () => setView({ name: "settings" })} />;
      case "add_chain":
        return (
          <AddChainView
            network={status.network}
            onAdded={(s, key, network) => {
              onStatus(s);
              void pickChain(key, network).then(() => {
                setPicking(false);
                setTab("wallet");
                setView({ name: "home" });
              });
            }}
            onBack={home}
          />
        );
      case "perp": {
        const market = view.market;
        return (
          <PerpMarketView
            key={`${market} ${view.position ?? ""}`}
            id={market}
            canSign={!watch}
            onBack={home}
            onOrder={(long, from, close) => {
              // A limit close trades from the position's own trading account.
              if (close && from !== undefined) setTrading(from);
              setView({ name: "perp_order", market, long, ...(from !== undefined ? { position: from } : {}), ...(close ? { close } : {}) });
            }}
            {...(view.note ? { note: view.note } : {})}
            {...(view.position !== undefined ? { focus: view.position } : {})}
            balances={balances}
            onReview={(review, done, again) => setView({ name: "review", review, entered: "", back: view.position !== undefined ? { name: "perp", market, position: view.position } : { name: "perp", market }, done: done ?? "Closed", ...(again ? { again } : {}) })}
          />
        );
      }
      case "perp_order": {
        const market = view.market;
        const here: View = view;
        const back: View = view.position !== undefined ? { name: "perp", market, position: view.position } : { name: "perp", market };
        return (
          <PerpOrderView
            id={market}
            long={view.long}
            {...(view.close ? { close: view.close } : {})}
            balances={balances}
            trading={trading}
            onTrading={setTrading}
            onMove={(p) => setView({ name: "move", ...p, back: here })}
            onBack={() => setView(back)}
            onReview={(review, then) =>
              setView({ name: "review", review, entered: "", back, done: "Order placed", ...(then ? { triggers: { market, nonce: trading, ...then } } : {}) })
            }
          />
        );
      }
      case "move": {
        const here = view;
        return (
          <MoveView
            balances={balances}
            {...(view.from !== undefined ? { from: view.from } : {})}
            {...(view.to !== undefined ? { to: view.to } : {})}
            {...(view.denom ? { denom: view.denom } : {})}
            onBack={() => (view.back.name === "home" ? home() : setView(view.back))}
            onReview={(review) => setView({ name: "review", review, entered: "", back: here, done: "Moved" })}
          />
        );
      }
      case "liquidity":
        return (
          <LiquidityView
            which={view.which}
            canSign={!watch}
            {...(view.note ? { note: view.note } : {})}
            held={Object.fromEntries((balances ?? []).map((b) => [b.denom, b.amount]))}
            onReview={(review, done) => setView({ name: "review", review, entered: "", back: { name: "liquidity", which: view.which }, done })}
            onAdd={(review) => setView({ name: "review", review, entered: "", back: { name: "liquidity", which: view.which }, done: review.position?.adding?.step === "add" ? "Liquidity added" : "Approved" })}
            onBack={home}
          />
        );
      case "nfts":
        return (
          <NftsView
            canSign={!watch}
            onOpen={(collection, nft) => setView({ name: "nft", collection, nft, back: view })}
            onCollection={(collection) => setView({ name: "nft_collection", collection, back: view })}
            onBack={home}
          />
        );
      case "nft_collection":
        return <NftCollectionView collection={view.collection} onOpen={(nft) => setView({ name: "nft", collection: view.collection, nft, back: view })} onBack={() => (view.back ? setView(view.back) : home())} />;
      case "nft":
        return (
          <NftView
            collection={view.collection}
            nft={view.nft}
            canSign={!watch}
            accounts={status.accounts.filter((_, i) => i !== status.active)}
            wallets={status.wallets}
            onReview={(review, entered) => setView({ name: "review", review, entered, back: view })}
            onBack={() => (view.back ? setView(view.back) : home())}
          />
        );
      case "home": {
        if (tab === "bridge") {
          return (
            <BridgeView
              key={`${address} ${status.network}`}
              network={status.network}
              canSign={!watch}
              prices={prices}
              draft={bridgeDraft}
              onDraft={setBridgeDraft}
              note={bridgeNote}
              onReview={(review, quote) => {
                setBridgeNote(null);
                setView({ name: "review", review, entered: "", back: { name: "home" }, ...(quote ? { bridgeQuote: quote } : {}) });
              }}
              onFinish={(from, hash) => void finishBridge(from, hash)}
              tabs={tabs}
            />
          );
        }
        if (tab === "stake") {
          const stakePills = (
            <PillTabs
              label="Stake"
              options={[
                ["staking", "Staking"],
                ["governance", "Governance"],
              ]}
              value={stakePane}
              onChange={setStakePane}
            />
          );
          if (stakePane === "governance") {
            return (
              <GovernanceView
                key={`${address} ${status.network}`}
                canSign={!watch}
                staked={BigInt(staking?.staked ?? "0")}
                tabs={tabs}
                head={stakePills}
                onReview={(review, proposals) => setView({ name: "review", review, entered: "", back: { name: "home" }, proposals, done: "Voted" })}
              />
            );
          }
          return (
            <StakingView
              key={`${address} ${status.network}`}
              initial={staking}
              balance={balances?.find((b) => b.denom === "inj")}
              prices={prices}
              canSign={!watch}
              onReview={(review, validators, rewards) => setView({ name: "review", review, entered: "", back: { name: "home" }, validators, rewards, done: "Confirmed" })}
              tabs={tabs}
              head={stakePills}
            />
          );
        }
        if (tab === "swap" && chain !== "injective") {
          return (
            <Screen tabs={tabs} top={<span className="title">Swap</span>}>
              <div className="empty-card">
                <TokenMark denom="inj" symbol="INJ" known />
                <strong>Swaps happen on Injective</strong>
                <span>Bring USDC over from {chainName(chain, status.network)} to swap it.</span>
              </div>
              <button
                className="btn btn-gold"
                onClick={() => openBridge(chain)}
              >
                Bridge USDC
              </button>
              <button className="btn btn-quiet" onClick={() => void pickChain("injective")}>
                Use Injective
              </button>
            </Screen>
          );
        }
        if (tab === "swap") {
          return (
            <SwapView
              key={`${address} ${status.network}`}
              network={status.network}
              prices={prices}
              canSign={!watch}
              draft={swapDraft}
              onDraft={setSwapDraft}
              note={swapNote}
              onReview={(review, quote) => {
                setSwapNote(null);
                setView({ name: "review", review, entered: "", back: { name: "home" }, quote: quote.id });
              }}
              tabs={tabs}
            />
          );
        }
        if (tab === "perps") {
          if (chain !== "injective" && !showAll) {
            return (
              <Screen tabs={tabs} top={<span className="title">Perps</span>}>
                <div className="empty-card">
                  <TokenMark denom="inj" symbol="INJ" known />
                  <strong>Perps are on Injective</strong>
                  <span>Perpetual markets trade on Injective&apos;s orderbook.</span>
                </div>
                <button className="btn btn-quiet" onClick={() => void pickChain("injective")}>
                  Use Injective
                </button>
              </Screen>
            );
          }
          return <PerpsView tabs={tabs} onMarket={(market) => setView({ name: "perp", market })} trading={trading} onTrading={setTrading} {...(watch ? {} : { onMove: (to: number) => setView({ name: "move", ...(to > 0 ? { to } : {}), back: { name: "home" } }) })} />;
        }
        if (tab === "positions") {
          // INJ orderbook accounts and Choice liquidity are Injective's.
          if (chain !== "injective" && !showAll) {
            return (
              <Screen tabs={tabs} top={<span className="title">Positions</span>}>
                <div className="empty-card">
                  <TokenMark denom="inj" symbol="INJ" known />
                  <strong>Positions are on Injective</strong>
                  <span>Trading accounts and liquidity live on Injective.</span>
                </div>
                <button className="btn btn-quiet" onClick={() => void pickChain("injective")}>
                  Use Injective
                </button>
              </Screen>
            );
          }
          return (
            <Screen tabs={tabs} top={<span className="title">Positions</span>}>
              <PillTabs
                label="Positions"
                options={[
                  ["trading", "Trading"],
                  ["liquidity", "Liquidity"],
                ]}
                value={positionsPane}
                onChange={setPositionsPane}
              />
              {positionsPane === "trading" ? (
                <TradingPane
                  canSign={!watch}
                  active={trading}
                  onActive={setTrading}
                  onMove={(p) => setView({ name: "move", ...p, back: { name: "home" } })}
                  onReview={(review) => setView({ name: "review", review, entered: "", back: { name: "home" }, done: "Moved" })}
                  onMarket={(market, position) => setView({ name: "perp", market, ...(position !== undefined ? { position } : {}) })}
                  onPerps={() => setTab("perps")}
                />
              ) : (
                <LiquidityPane onOpen={(which) => setView({ name: "liquidity", which })} />
              )}
            </Screen>
          );
        }
        if (tab === "activity") {
          /** Whose history is on screen. */
          const seen = !showAll ? chain : histories.some((r) => r.chain === history) ? history : "injective";
          return (
            <Screen tabs={tabs} top={<span className="title">Activity</span>}>
              {showAll && histories.length > 1 && (
                <div className="pill-tabs chain-tabs" role="tablist" aria-label="Network">
                  {histories.map((r) => (
                    <button key={r.chain} type="button" role="tab" aria-selected={r.chain === seen} className={r.chain === seen ? "pill pill-gold" : "pill"} onClick={() => setHistory(r.chain)}>
                      {chainName(r.chain, status.network)}
                    </button>
                  ))}
                </div>
              )}
              {seen === "solana" ? (
              <ActivityPane key={`${address} solana`} network={status.network} chain="solana" />
            ) : seen !== "injective" ? (
              <ActivityPane key={`${address} ${seen}`} network={status.network} chain={seen} />
            ) : (
              // This session's, or else the copy saved on disk (shown, then read again).
              <ActivityPane
                key={address}
                network={status.network}
                chain="injective"
                kept={activity.current ?? (savedActivity ? merge(null, savedActivity, 1, 0) : null)}
                onKeep={(s) => (activity.current = s)}
              />
            )}
            </Screen>
          );
        }
        // Home: the chain's figure, the actions, and the tokens, or the NFTs (Injective's, which
        // All shows too) by the button beside the network.
        const hasNfts = showAll || chain === "injective";
        const shownPane: Pane = hasNfts ? pane : "tokens";
        const pills = null;
        const openAccounts = () => setView({ name: "accounts" });
        const bar = (
          <TokensBar
            network={<ChainPill chain={showAll ? ALL_CHAINS : chain} network={status.network} onClick={() => {
                  pickerOpened.current++;
                  setPicking(true);
                }} />}
            {...(hasNfts ? { nfts: { on: shownPane === "nfts", onToggle: () => setPane(shownPane === "nfts" ? "tokens" : "nfts") } } : {})}
            onManage={showAll || chain === "injective" ? () => setView({ name: "tokens" }) : undefined}
            onRefresh={() => {
              setRefresh((n) => n + 1);
              setNftsRead((n) => n + 1);
            }}
          />
        );
        const paneBody =
          shownPane === "nfts" ? (
            <>
              {bar}
              {/* Read again on Refresh only: keyed by the poll's counter, a list slower to read
                  than a poll (many NFTs, a slow index) would start over each time and never show. */}
              <NftsPane
                key={nftsRead}
                canSign={!watch}
                onOpen={(collection, nft) => setView({ name: "nft", collection, nft })}
                onCollection={(collection) => setView({ name: "nft_collection", collection })}
              />
            </>
          ) : null;
        return (
          <Screen
            tabs={tabs}
            top={
              <>
                <div className="account-head">
                  {account && (
                    // The mark opens the accounts too; the name beside it is the button screen readers get.
                    <span className="account-head-mark" aria-hidden="true" onClick={openAccounts}>
                      <AccountMark a={account} index={status.active} />
                    </span>
                  )}
                  <button className="account-switch" aria-label={`Account: ${account?.name ?? ""}. Switch accounts`} onClick={openAccounts}>
                    <span className="account-name">{account?.name}</span>
                    <ChevronDownIcon size={16} />
                  </button>
                  <AddressMenu addresses={account?.addresses ?? {}} network={status.network}>
                    {showAll ? (
                      // Which address depends on the chain: Receive asks (the card has each one too).
                      <button className="address-copy" onClick={() => setView({ name: "receive" })}>
                        <span>My addresses</span>
                        <ChevronRightIcon size={12} />
                      </button>
                    ) : (
                      <CopyAddress address={chain !== "injective" ? (account?.addresses[picked?.caip2 ?? ""] ?? address) : address} />
                    )}
                  </AddressMenu>
                </div>
                {/* Lock is in Settings ("Lock now"), and the wallet locks itself when idle. */}
                <button className="icon-btn" aria-label="Settings" onClick={() => setView({ name: "settings" })}>
                  <SettingsIcon />
                </button>
              </>
            }
            overlay={
              picking && (
                <ChainSheet
                  chain={showAll ? ALL_CHAINS : chain}
                  network={status.network}
                  rows={chainRows}
                  {...(allUsd ? { all: allUsd } : {})}
                  onPick={(c) => void pickChain(c)}
                  onTestnet={(on) => void pickChain(showAll ? ALL_CHAINS : chain, on ? "testnet" : "mainnet")}
                  onAdd={() => {
                    setPicking(false);
                    setView({ name: "add_chain" });
                  }}
                  onClose={() => setPicking(false)}
                />
              )
            }
          >
            <HoldingSortContext.Provider value={{ sort: holdingSort, onSort: setHoldingSort }}>
            {showAll ? (
              <AllHome
                key={`${address}:${status.network}`}
                fund={fund}
                all={all}
                network={status.network}
                prices={prices}
                watch={watch}
                staked={stakedAll > 0n ? { amount: stakedAll.toString(), usd: stakedUsd, change24h: balances?.find((b) => b.denom === "inj")?.change24h } : null}
                hidden={sorted?.hidden.length ?? 0}
                error={error}
                note={error && balances !== null && readAt !== null ? `Couldn't update. Showing balances from ${ago(readAt)}.` : null}
                onSend={() => setView({ name: "send" })}
                onReceive={() => setView({ name: "receive" })}
                onSwap={() => setTab("swap")}
                onBridge={goBridge}
                onHolding={(h) => setView(h.chain === "injective" ? { name: "token", denom: h.balance.denom } : { name: "send", denom: h.balance.denom })}
                onStake={() => setTab("stake")}
                onTokens={() => setView({ name: "tokens" })}
                bar={bar}
                pane={paneBody}
              />
            ) : chain === "solana" && solAddress ? (
              <SolanaHome
                key={`${address}:${status.network}`}
                fund={fund}
                prices={prices}
                network={status.network}
                holdings={solana ?? null}
                total={solTotal}
                watch={watch}
                onSend={(denom) => setView({ name: "send", ...(denom ? { denom } : {}) })}
                onReceive={() => setView({ name: "receive" })}
                onSwap={() => setTab("swap")}
                onBridge={goBridge}
                pills={pills}
                pane={paneBody}
                bar={bar}
              />
            ) : evmChain ? (
              <EvmHome
                key={`${address}:${status.network}:${evmChain.caip2}`}
                network={status.network}
                fund={fund}
                prices={prices}
                chain={evmChain}
                holdings={evmHeld}
                total={evmHeld ? chainTotal(evmChain, evmHeld.balances, prices) : null}
                watch={watch}
                onSend={(denom) => setView({ name: "send", ...(denom ? { denom } : {}) })}
                onReceive={() => setView({ name: "receive" })}
                onSwap={() => setTab("swap")}
                {...(evmChain.added ? {} : { onBridge: goBridge })}
                pills={pills}
                pane={paneBody}
                bar={bar}
              />
            ) : (
              <InjectiveHome
                key={`${address}:${status.network}`}
                network={status.network}
                fund={fund}
                balances={balances}
                sorted={sorted}
                totalUsd={totalUsd}
                stakedAll={stakedAll}
                injPrice={injPrice}
                prices={prices}
                staking={staking}
                watch={watch}
                error={error}
                readAt={readAt}
                evmDown={evmDown}
                onSend={() => setView({ name: "send" })}
                onReceive={() => setView({ name: "receive" })}
                onSwap={() => setTab("swap")}
                onBridge={goBridge}
                onStake={() => setTab("stake")}
                onTokens={() => setView({ name: "tokens" })}
                onToken={(denom) => setView({ name: "token", denom })}
                pills={pills}
                pane={paneBody}
                bar={bar}
              />
            )}
            </HoldingSortContext.Provider>
          </Screen>
        );
      }
    }
  }
}

/** A send in words, from the vault's decode. */
function summaryOf(s: { to: string; coins: Coin[] }, tokens: Record<string, TokenInfo>): { amount: string; to: string } {
  const c = s.coins[0]!;
  const t = tokens[c.denom];
  return { amount: t ? `${formatUnits(c.amount, t.decimals)} ${t.symbol}` : `${c.amount} ${shortDenom(c.denom)}`, to: s.to };
}

/** The account's address under its name: copies on a click. */
function CopyAddress({ address }: { address: string }) {
  const backend = useBackend();
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={copied ? "address-copy copied" : "address-copy"}
      title={address}
      aria-label="Copy address"
      onClick={() =>
        void backend.copy(address).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      <span>{copied ? "Copied" : "Copy address"}</span>
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  );
}
