// Swap: one token for another through Choice, on Injective's EVM side. The quote is
// Choice's; the review shows the vault's own reading of the transaction, and the minimum
// in it is the only guarantee. A token that isn't INJ needs two approvals first, each for
// this swap's amount only; the flow walks through them.

import { formatShort, formatUnits, knownTokens, NETWORKS, parseUnits, sameCoin, usdValue } from "@choice-wallet/chain";
import { inputText, swapMax } from "./amount";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { ChevronDownIcon, SwapIcon } from "./icons";
import { useKept } from "./kept";
import { BackBar, Callout, compactAmount, readableAmount, formatUsd, ListedCheck, Screen, tokenSub, WalletAmount } from "./kit";
import { slippageText } from "./slippage";
import { SlippageRow } from "./SlippageRow";
import type { NetworkId, SendReview, SwapQuote, SwapToken } from "./protocol";
import { errorText, useRequest } from "./request";
import { byPopularity, byValue, byWorth, groupOf, GROUPS, isHeld, routeStops, worth } from "./swapList";
import { LOST_WARN, ValueLost } from "./valueLost";
import { TokenMark } from "./TokenMark";

/** What the user has typed, kept while they review and come back. */
export type SwapDraft = { from: string; to: string; amount: string; max: boolean; slippage: number };

/** Price protection, in basis points: these, or a value of one's own from 0.01% to 50% (the
 *  host's bounds). Past 3%, the picker says what it lets you lose. */
const SLIPPAGE_PRESETS: readonly number[] = [10, 50, 100, 300];
/** A value of one's own: 0.01% to 5%, as the host allows. */
const SLIPPAGE_RANGE = { min: 1, max: 500 };
const SLIPPAGE_WARN = 300;
/** A quote this old is asked for again before review (the host refuses at two minutes). */
const FRESH_MS = 60_000;

/** A new swap starts as USDC to INJ, the pair most swaps are. */
/** Keeps a figure on one line: its font steps down from the stylesheet's size until it fits
 *  the box (to 16px at the least), each time `key` (what it shows, and whether it's drawn)
 *  or the box's width changes. */
function useFit<T extends HTMLElement>(key: string) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.removeProperty("font-size");
      let size = parseFloat(getComputedStyle(el).fontSize);
      while (el.scrollWidth > el.clientWidth && size > 16) {
        size -= 1;
        el.style.setProperty("font-size", `${size}px`, "important");
      }
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [key]);
  return ref;
}

export function newDraft(network: NetworkId): SwapDraft {
  const net = NETWORKS[network];
  return { from: `erc20:${net.cctp.usdc}`, to: net.feeDenom, amount: "", max: false, slippage: 50 };
}

/** Before Swap's tokens come in, a token on the wallet's list is drawn from the list: the chips
 *  show at once what they will. */
const listed = (network: NetworkId, denom: string): SwapToken | undefined => (denom ? knownTokens(network).find((t) => isDenom(t, denom)) : undefined);

/** An ERC20's denom names its contract, whose letters' case is only a checksum. */
const isDenom = (t: SwapToken, d: string) => t.denom === d || (d.startsWith("erc20:") && t.denom.toLowerCase() === d.toLowerCase());

export function SwapView({
  network,
  prices,
  canSign,
  draft,
  onDraft,
  onReview,
  note,
  tabs,
}: {
  network: NetworkId;
  /** Dollar values are on: a price can be known and still not be shown. */
  prices: boolean;
  canSign: boolean;
  draft: SwapDraft;
  onDraft: (d: SwapDraft) => void;
  onReview: (review: SendReview, quote: SwapQuote) => void;
  /** Why the user is back here, if a swap stopped part way. */
  note?: string | null;
  tabs: ReactNode;
}) {
  const backend = useBackend();
  const { run, error, setError, busy } = useRequest();
  const tokens = useKept({ type: "swap_tokens" });
  const list = tokens.value;
  const [picking, setPicking] = useState<"from" | "to" | null>(null);
  const [quote, setQuote] = useState<{ q: SwapQuote; at: number } | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  /** The price protection editor is open; a value typed there isn't one yet. */
  const [protecting, setProtecting] = useState(false);
  const [slippageBad, setSlippageBad] = useState(false);
  const asked = useRef(0);
  // Before the picker's early return: hooks run in the same order on every render.
  const outBox = useFit<HTMLDivElement>(`${picking} ${quote?.q.amountOut ?? ""}`);
  const set = (p: Partial<SwapDraft>) => onDraft({ ...draft, ...p });

  useEffect(() => {
    if (tokens.error) setError(tokens.error);
  }, [tokens.error]);

  const from = list?.find((t) => isDenom(t, draft.from));
  const to = list?.find((t) => isDenom(t, draft.to));
  let amount: string | null = null;
  let problem: string | null = null;
  /** More than the balance: still quoted, so the price shows, but not reviewed. */
  let over = false;
  if (draft.max) amount = "max";
  else if (from && draft.amount.trim()) {
    try {
      const v = parseUnits(draft.amount, from.decimals);
      if (v === 0n) problem = "Enter an amount above zero.";
      else {
        over = v > BigInt(from.amount ?? "0");
        amount = v.toString();
      }
    } catch (e) {
      problem = errorText(e);
    }
  }

  // Ask Choice once the form is complete, after the typing stops.
  useEffect(() => {
    setQuote(null);
    setQuoteError(null);
    if (!from || !to || !amount) return;
    const n = ++asked.current;
    setQuoting(true);
    const t = setTimeout(() => {
      void backend
        .send({ type: "swap_quote", from: from.denom, to: to.denom, amount, slippageBps: draft.slippage })
        .then((r) => {
          if (n !== asked.current) return;
          if (r.ok) setQuote({ q: r.result, at: Date.now() });
          else setQuoteError(r.error.message);
        })
        .finally(() => n === asked.current && setQuoting(false));
    }, 450);
    return () => clearTimeout(t);
  }, [from?.denom, to?.denom, amount, draft.slippage]);

  async function review() {
    if (!from || !to || !amount || over) return;
    let q = quote?.q;
    // An old quote is asked for again first: the review must show today's minimum.
    if (!q || Date.now() - (quote?.at ?? 0) > FRESH_MS) {
      const fresh = await run({ type: "swap_quote", from: from.denom, to: to.denom, amount, slippageBps: draft.slippage });
      if (!fresh) return;
      setQuote({ q: fresh, at: Date.now() });
      // A new quote that pays much less than it costs is shown here first: Review again to go on.
      if ((fresh.valueLost ?? 0) >= LOST_WARN && (fresh.valueLost ?? 0) > (q?.valueLost ?? 0)) return;
      q = fresh;
    }
    const r = await run({ type: "prepare_swap", quote: q.id });
    if (r) onReview(r, q);
  }

  // To: never the token swapped from, nor INJ against WINJ (Choice won't quote a wrap).
  if (picking) {
    return (
      <TokenPicker
        title={picking === "from" ? "Swap from" : "Swap to"}
        prices={prices}
        popular={picking === "to"}
        tokens={(list ?? []).filter((t) => (picking === "from" ? BigInt(t.amount ?? "0") > 0n : !sameCoin(network, t.denom, draft.from)))}
        onPick={(d) => {
          if (picking === "from") set({ from: d, to: sameCoin(network, d, draft.to) ? "" : draft.to, max: false, amount: "" });
          else set({ to: d });
          setPicking(null);
        }}
        onBack={() => setPicking(null)}
      />
    );
  }

  const q = quote?.q;
  const out = q && to ? readableAmount(q.amountOut, to.decimals) : "";
  const steps = q?.steps.filter((s) => s !== "swap").length ?? 0;
  const usd = (t: SwapToken | undefined, a: string | undefined) => (prices && t?.priceUsd && a ? `≈ ${formatUsd(usdValue(a, t.decimals, t.priceUsd))}` : "");
  const paying = q?.amountIn ?? (amount === "max" ? (from && swapMax(from)) : (amount ?? undefined));
  const entry = draft.max ? (from ? inputText(swapMax(from), from.decimals) : "") : draft.amount;
  /** "1 INJ ≈ 6.05 USDT", from the quote's own amounts. */
  const rate = q && from && to && BigInt(q.amountIn) > 0n ? readableAmount(((BigInt(q.amountOut) * 10n ** BigInt(from.decimals)) / BigInt(q.amountIn)).toString(), to.decimals) : null;
  const held = BigInt(from?.amount ?? "0");
  /** `pct` percent of the balance, as typed: none when there's nothing to take a share of. */
  const share = (pct: number): string | null => {
    if (!from || held <= 0n) return null;
    const most = BigInt(swapMax(from));
    const v = (held * BigInt(pct)) / 100n;
    const take = v < most ? v : most;
    return take > 0n ? inputText(take.toString(), from.decimals) : null;
  };
  const stops = q ? routeStops(q.legs) : [];
  return (
    <Screen
      tabs={tabs}
      top={<span className="title">Swap</span>}
      foot={
        <>
          {error && <Callout level="amber">{error}</Callout>}
          <button className="btn btn-gold" disabled={!canSign || !q || busy || quoting || slippageBad || over} onClick={() => void review()}>
            {!canSign ? "Watch-only" : busy ? "Checking…" : !to ? "Choose a token" : !amount ? "Enter an amount" : over ? `That's more ${from?.symbol ?? ""} than you have` : slippageBad ? "Check price protection" : quoting ? "Finding the best price…" : steps > 0 ? `Review (${steps + 1} steps)` : "Review swap"}
          </button>
        </>
      }
    >
      {note && <Callout level="amber">{note}</Callout>}
      <div className="swap-cards">
        <section className="swap-card" aria-label="You pay">
          <div className="swap-line">
            <span className="eyebrow">You pay</span>
            {/* Always drawn, so the card doesn't grow when the balance comes in: off until there
                is something to take a share of. A share never takes more than Max does (Max keeps
                INJ for fees), and the one picked shows while the amount is still its own. */}
            <span className="swap-quick">
              {[25, 50, 75].map((pct) => {
                const v = from ? share(pct) : null;
                const on = v !== null && !draft.max && draft.amount === v;
                return (
                  <button key={pct} type="button" className={on ? "swap-pct on" : "swap-pct"} aria-pressed={on} disabled={v === null} onClick={() => v !== null && set({ max: false, amount: v })}>
                    {pct}%
                  </button>
                );
              })}
              <button type="button" className={draft.max ? "swap-pct on" : "swap-pct"} aria-pressed={draft.max} disabled={held <= 0n} onClick={() => set({ max: !draft.max, amount: "" })}>
                Max
              </button>
            </span>
          </div>
          <div className="swap-line">
            <input
              className={entry.length > 10 ? "amount-input long" : "amount-input"}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              aria-label="Amount to pay"
              value={entry}
              onChange={(e) => set({ amount: e.target.value, max: false })}
            />
            <Chip token={from ?? (list ? undefined : listed(network, draft.from))} placeholder="Choose" label="Choose the token to pay" onClick={() => setPicking("from")} />
          </div>
          <div className="swap-line meta num">
            <span>{usd(from, paying)}</span>
            {from && (
              <WalletAmount amount={from.amount ?? "0"} decimals={from.decimals} />
            )}
          </div>
          {draft.max && from?.denom === "inj" && <div className="meta">Keeps 0.01 INJ for fees.</div>}
        </section>
        <button
          type="button"
          className="swap-flip"
          aria-label="Swap the two tokens around"
          disabled={!to || busy}
          onClick={() => to && set({ from: to.denom, to: from?.denom ?? "", amount: "", max: false })}
        >
          <SwapIcon size={18} />
        </button>
        <section className={out ? "swap-card swap-get ready" : "swap-card swap-get"} aria-label="You get">
          <span className="eyebrow">You get</span>
          <div className="swap-line">
            <div className="hero num swap-out" ref={outBox}>
              {quoting ? <span className="skeleton" style={{ display: "inline-block", width: 110, height: 28 }} /> : out ? out : <span className="swap-none">0</span>}
            </div>
            <Chip token={to ?? (list ? undefined : listed(network, draft.to))} placeholder="Choose" label="Choose the token to get" onClick={() => setPicking("to")} />
          </div>
          <div className="swap-line meta num">
            <span>{usd(to, q?.amountOut)}</span>
            {to && <WalletAmount amount={to.amount ?? "0"} decimals={to.decimals} />}
          </div>
        </section>
      </div>
      {problem && <p className="error">{problem}</p>}
      {quoteError && <Callout level="amber">{quoteError}</Callout>}
      {q && from && to && <ValueLost lost={q.valueLost} />}
      {/* Kept up while a new quote comes in, so the price protection being changed stays open. */}
      {from && to && amount && (
        <div className="well rows swap-details">
          {rate !== null && from && to && (
            <div className="row">
              <span>Rate</span>
              <span className="num swap-rate">
                1 {from.symbol} ≈ {rate} {to.symbol}
              </span>
            </div>
          )}
          <div className="row">
            <span>Minimum received</span>
            <span className="num">{q ? `${formatShort(q.minimumOut, to.decimals, 6)} ${to.symbol}` : <span className="skeleton" style={{ display: "inline-block", width: 90, height: 14 }} />}</span>
          </div>
          <div className="row">
            <span>Price protection</span>
            <button type="button" className={draft.slippage > SLIPPAGE_WARN ? "pill swap-protect warn" : "pill pill-gold swap-protect"} aria-expanded={protecting} onClick={() => setProtecting(!protecting)}>
              {slippageBad ? "Enter a value" : slippageText(draft.slippage)}
              <ChevronDownIcon size={12} />
            </button>
          </div>
          {protecting && <SlippagePicker value={draft.slippage} onChange={(v) => set({ slippage: v })} onBad={setSlippageBad} />}
          {q?.fee && (
            <div className="row">
              <span>Choice fee</span>
              <span className="num">{(q.fee.bps / 100).toFixed(2)}%</span>
            </div>
          )}
          {q && (
            <div className="row">
              <span>Route</span>
              <span className="route">
                {stops.length === 0 ? (
                  <span className="route-stop">Choice</span>
                ) : (
                  stops.map((st, i) => (
                    <span key={i} className="route-part">
                      {i > 0 && <span className="route-sep">{st.share ? "+" : "→"}</span>}
                      <span className="route-stop">
                        {st.name}
                        {st.legs > 1 && <span className="route-note">×{st.legs}</span>}
                        {st.share && <span className="route-note">{st.share}</span>}
                      </span>
                    </span>
                  ))
                )}
              </span>
            </div>
          )}
        </div>
      )}
    </Screen>
  );
}

/** 0.1%, 0.5%, 1%, 3% or a value of one's own. While what's typed isn't a value, `onBad` says
 *  so and the swap waits: the quote on screen is for the last good one. */
function SlippagePicker({ value, onChange, onBad }: { value: number; onChange: (bps: number) => void; onBad: (bad: boolean) => void }) {
  const [bad, setBad] = useState(false);
  return (
    <div className="swap-protect-body">
      <SlippageRow
        value={value}
        onChange={onChange}
        range={SLIPPAGE_RANGE}
        presets={SLIPPAGE_PRESETS}
        onBad={(b: boolean) => {
          setBad(b);
          onBad(b);
        }}
      />
      {bad ? null : value > SLIPPAGE_WARN ? (
        <span className="slippage-warn">You could get up to {slippageText(value)} less than quoted.</span>
      ) : (
        <span className="meta">The swap stops if the price moves more than this.</span>
      )}
    </div>
  );
}

function Chip({ token, placeholder, label, onClick }: { token: SwapToken | undefined; placeholder: string; label: string; onClick: () => void }) {
  return (
    <button type="button" className="token-chip" onClick={onClick} aria-label={label}>
      {token ? <TokenMark denom={token.denom} symbol={token.symbol} known={token.known} small /> : null}
      {token ? token.symbol : placeholder}
      <ChevronDownIcon size={16} />
    </button>
  );
}

function TokenPicker({ title, prices, popular = false, tokens, onPick, onBack }: { title: string; prices: boolean; /** One list, most traded first ("to"), not grouped. */ popular?: boolean; tokens: SwapToken[]; onPick: (denom: string) => void; onBack: () => void }) {
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const find = text.trim().toLowerCase();
  // By symbol, name or the whole denom: an unlisted token's name is its maker's to choose, so
  // its contract finds it too.
  const matches = tokens.filter((t) => !find || t.symbol.toLowerCase().includes(find) || t.name.toLowerCase().includes(find) || t.denom.toLowerCase().includes(find));
  const sorted = [...matches].sort(byWorth);
  const others = sorted.filter((t) => groupOf(t) === "other");
  const open = all || find !== "";
  // As Send draws its picker: a listed token's name under its symbol, an unlisted one nothing
  // (no check is the tell; its contract is on hover), and a held one's dollar value over its
  // amount, cut short.
  const row = (t: SwapToken) => {
    const usd = prices && isHeld(t) ? worth(t) : undefined;
    const amount = isHeld(t) ? compactAmount(t.amount!, t.decimals) : null;
    return (
      <button key={t.denom} className="token pick-row" title={t.denom} onClick={() => onPick(t.denom)}>
        <TokenMark denom={t.denom} symbol={t.symbol} known={t.known} />
        <span className="pick-name">
          <span className="symbol pick-symbol">
            {t.symbol}
            {t.known && <ListedCheck />}
          </span>
          {t.known && <span className="pick-sub">{tokenSub(t)}</span>}
        </span>
        {amount !== null && (
          <span className="pick-value num">
            <span className="pick-main" title={`${formatUnits(t.amount!, t.decimals)} ${t.symbol}`}>{usd !== undefined ? formatUsd(usd) : amount}</span>
            {usd !== undefined && <span className="pick-sub">{amount}</span>}
          </span>
        )}
      </button>
    );
  };
  return (
    <Screen top={<BackBar title={title} onBack={onBack} />}>
      {tokens.length > 4 && <input className="input" placeholder="Search tokens" aria-label="Search tokens" autoComplete="off" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />}
      {tokens.length === 0 && <p className="empty">Nothing to swap here yet.</p>}
      {tokens.length > 0 && matches.length === 0 && <p className="empty">No token by that name.</p>}
      {popular && sorted.some((t) => groupOf(t) !== "other") && (
        <div className="token-group">
          <span className="eyebrow">Popular</span>
          <div className="pick-list">{[...sorted.filter((t) => groupOf(t) !== "other").sort(byPopularity), ...(open ? others : [])].map(row)}</div>
        </div>
      )}
      {!popular &&
        GROUPS.map(([g, label]) => {
          // Shown, the folded tokens you hold close Your tokens; the rest get a group of their own.
          // Your tokens by value alone, the shown unlisted ones among them.
          const rows = g === "held" ? [...sorted.filter((t) => groupOf(t) === g), ...(open ? others.filter(isHeld) : [])].sort(byValue) : sorted.filter((t) => groupOf(t) === g);
          return rows.length === 0 ? null : (
            <div key={g} className="token-group">
              <span className="eyebrow">{label}</span>
              <div className="pick-list">{rows.map(row)}</div>
            </div>
          );
        })}
      {!popular && open && others.some((t) => !isHeld(t)) && (
        <div className="token-group">
          <span className="eyebrow">Unlisted</span>
          <div className="pick-list">{others.filter((t) => !isHeld(t)).map(row)}</div>
        </div>
      )}
      {/* A search shows them all already: nothing to fold. */}
      {others.length > 0 && !find && (
        <button type="button" className="link token-more" onClick={() => setAll(!all)}>
          {all ? "Hide unlisted tokens" : `Show ${others.length} unlisted ${others.length === 1 ? "token" : "tokens"}`}
        </button>
      )}
    </Screen>
  );
}
