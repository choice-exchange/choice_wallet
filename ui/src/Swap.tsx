// Swap: one token for another through Choice, on Injective's EVM side. The quote is
// Choice's; the review shows the vault's own reading of the transaction, and the minimum
// in it is the only guarantee. A token that isn't INJ needs two approvals first, each for
// this swap's amount only; the flow walks through them.

import { formatShort, formatUnits, parseUnits, usdValue } from "@choice-wallet/chain";
import { inputText, swapMax } from "./amount";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { ChevronDownIcon, SwapIcon } from "./icons";
import { useKept } from "./kept";
import { BackBar, Callout, formatUsd, Screen, Segmented, tokenSub } from "./kit";
import type { NetworkId, SendReview, SwapQuote, SwapToken } from "./protocol";
import { errorText, useRequest } from "./request";
import { LOST_WARN, ValueLost } from "./valueLost";
import { TokenMark } from "./TokenMark";

/** What the user has typed, kept while they review and come back. */
export type SwapDraft = { from: string; to: string; amount: string; max: boolean; slippage: Slippage };

type Slippage = "10" | "50" | "100" | "300";
const SLIPPAGE: readonly (readonly [Slippage, string])[] = [
  ["10", "0.1%"],
  ["50", "0.5%"],
  ["100", "1%"],
  ["300", "3%"],
];
/** A quote this old is asked for again before review (the host refuses at two minutes). */
const FRESH_MS = 60_000;

const VENUES: Record<string, string> = { "pumex-v2": "Pumex V2", pumex: "Pumex", choice: "Choice", helix: "INJ orderbook" };
export const venueName = (v: string) => VENUES[v] ?? v;

export function newDraft(feeDenom: string): SwapDraft {
  return { from: feeDenom, to: "", amount: "", max: false, slippage: "50" };
}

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
  const asked = useRef(0);
  const set = (p: Partial<SwapDraft>) => onDraft({ ...draft, ...p });

  useEffect(() => {
    if (tokens.error) setError(tokens.error);
  }, [tokens.error]);

  const from = list?.find((t) => t.denom === draft.from);
  const to = list?.find((t) => t.denom === draft.to);
  let amount: string | null = null;
  let problem: string | null = null;
  if (draft.max) amount = "max";
  else if (from && draft.amount.trim()) {
    try {
      const v = parseUnits(draft.amount, from.decimals);
      if (v === 0n) problem = "Enter an amount above zero.";
      else if (v > BigInt(from.amount ?? "0")) problem = `That's more ${from.symbol} than you have.`;
      else amount = v.toString();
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
        .send({ type: "swap_quote", from: from.denom, to: to.denom, amount, slippageBps: Number(draft.slippage) })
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
    if (!from || !to || !amount) return;
    let q = quote?.q;
    // An old quote is asked for again first: the review must show today's minimum.
    if (!q || Date.now() - (quote?.at ?? 0) > FRESH_MS) {
      const fresh = await run({ type: "swap_quote", from: from.denom, to: to.denom, amount, slippageBps: Number(draft.slippage) });
      if (!fresh) return;
      setQuote({ q: fresh, at: Date.now() });
      // A new quote that pays much less than it costs is shown here first: Review again to go on.
      if ((fresh.valueLost ?? 0) >= LOST_WARN && (fresh.valueLost ?? 0) > (q?.valueLost ?? 0)) return;
      q = fresh;
    }
    const r = await run({ type: "prepare_swap", quote: q.id });
    if (r) onReview(r, q);
  }

  if (picking) {
    return (
      <TokenPicker
        title={picking === "from" ? "Swap from" : "Swap to"}
        prices={prices}
        tokens={(list ?? []).filter((t) => (picking === "from" ? BigInt(t.amount ?? "0") > 0n : t.denom !== draft.from))}
        onPick={(d) => {
          if (picking === "from") set({ from: d, to: d === draft.to ? "" : draft.to, max: false, amount: "" });
          else set({ to: d });
          setPicking(null);
        }}
        onBack={() => setPicking(null)}
      />
    );
  }

  const q = quote?.q;
  const out = q && to ? formatShort(q.amountOut, to.decimals, 6) : "";
  const steps = q?.steps.filter((s) => s !== "swap").length ?? 0;
  const usd = (t: SwapToken | undefined, a: string | undefined) => (prices && t?.priceUsd && a ? `≈ ${formatUsd(usdValue(a, t.decimals, t.priceUsd))}` : "");
  const paying = q?.amountIn ?? (amount === "max" ? (from && swapMax(from)) : (amount ?? undefined));
  const entry = draft.max ? (from ? inputText(swapMax(from), from.decimals) : "") : draft.amount;
  /** "1 INJ ≈ 6.05 USDT", from the quote's own amounts. */
  const rate = q && from && to && BigInt(q.amountIn) > 0n ? formatShort(((BigInt(q.amountOut) * 10n ** BigInt(from.decimals)) / BigInt(q.amountIn)).toString(), to.decimals, 6) : null;
  const held = BigInt(from?.amount ?? "0");
  const protection = SLIPPAGE.find(([v]) => v === draft.slippage)?.[1] ?? "";
  return (
    <Screen
      tabs={tabs}
      top={<span className="title">Swap</span>}
      foot={
        <>
          {error && <Callout level="amber">{error}</Callout>}
          <button className="btn btn-gold" disabled={!canSign || !q || busy || quoting} onClick={() => void review()}>
            {!canSign ? "Watch-only" : busy ? "Checking…" : !to ? "Choose a token" : !amount ? "Enter an amount" : quoting ? "Finding the best price…" : steps > 0 ? `Review (${steps + 1} steps)` : "Review swap"}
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
                is something to take half of. */}
            <span className="swap-quick">
              <button type="button" className="pill" disabled={held <= 0n} onClick={() => from && set({ max: false, amount: formatUnits((held / 2n).toString(), from.decimals) })}>
                Half
              </button>
              <button type="button" className={draft.max ? "pill pill-gold" : "pill"} disabled={held <= 0n} onClick={() => set({ max: !draft.max, amount: "" })}>
                {draft.max ? "Clear" : "Max"}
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
            <Chip token={from} placeholder="Choose" label="Choose the token to pay" onClick={() => setPicking("from")} />
          </div>
          <div className="swap-line meta num">
            <span>{usd(from, paying)}</span>
            {from && (
              <span>
                Balance {formatShort(from.amount ?? "0", from.decimals, 6)} {from.symbol}
              </span>
            )}
          </div>
          {draft.max && from?.denom === "inj" && <div className="meta">Keeps 0.01 INJ for fees.</div>}
          {from && !from.known && <div className="meta mono">{from.denom}</div>}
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
        <section className="swap-card" aria-label="You get">
          <span className="eyebrow">{out ? "You get about" : "You get"}</span>
          <div className="swap-line">
            <div className="hero num swap-out" style={{ fontSize: out.length > 10 ? 22 : 30 }}>
              {quoting ? <span className="skeleton" style={{ display: "inline-block", width: 110, height: 28 }} /> : out ? out : <span className="swap-none">0</span>}
            </div>
            <Chip token={to} placeholder="Choose" label="Choose the token to get" onClick={() => setPicking("to")} />
          </div>
          <div className="swap-line meta num">
            <span>{usd(to, q?.amountOut)}</span>
          </div>
          {to && !to.known && <div className="meta mono">{to.denom}</div>}
        </section>
      </div>
      {problem && <p className="error">{problem}</p>}
      {quoteError && <Callout level="amber">{quoteError}</Callout>}
      {q && from && to && <ValueLost lost={q.valueLost} />}
      {q && from && to && (
        <div className="well rows">
          <div className="row">
            <span>You&apos;ll get at least</span>
            <span className="num">
              {formatShort(q.minimumOut, to.decimals, 6)} {to.symbol}
            </span>
          </div>
          {rate !== null && (
            <div className="row">
              <span>Rate</span>
              <span className="num">
                1 {from.symbol} ≈ {rate} {to.symbol}
              </span>
            </div>
          )}
          <div className="row">
            <span>Choice fee</span>
            <span>{q.fee ? `${(q.fee.bps / 100).toFixed(2)}%` : "None"}</span>
          </div>
          <div className="row">
            <span>Price protection</span>
            <span>{protection}</span>
          </div>
        </div>
      )}
      {q && from && to && steps > 0 && (
        <Callout level="info">
          {steps === 2 ? "First, two quick approvals" : "First, one quick approval"}, for this amount only. Each has its own small network fee.
        </Callout>
      )}
      <details className="advanced">
        <summary>More options</summary>
        <div className="advanced-body">
          <span className="eyebrow">Price protection (slippage)</span>
          <Segmented label="Slippage" options={SLIPPAGE} value={draft.slippage} onChange={(v) => set({ slippage: v })} />
          <span className="meta">If the price moves against you by more than this, the swap stops and only the network fee is spent. Higher lets you get less.</span>
          {q && (
            <div className="row">
              <span>Route</span>
              <span>{q.legs.map((l) => `${venueName(l.venue)}${l.portionBps < 10_000 ? ` ${l.portionBps / 100}%` : ""}`).join(", ") || "Choice"}</span>
            </div>
          )}
          <span className="meta">Quotes and routes from Choice. Network: {network === "testnet" ? "Injective testnet" : "Injective"} (EVM).</span>
        </div>
      </details>
    </Screen>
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

/** Where a token sits in the picker: what you hold that trades, the wallet's own list,
 *  Choice's other tokens, then the rest (unlisted and unpriced), folded away. */
type Group = "held" | "listed" | "choice" | "other";
const GROUPS: readonly (readonly [Group, string])[] = [
  ["held", "Your tokens"],
  ["listed", "Verified"],
  ["choice", "On Choice"],
];
const isHeld = (t: SwapToken) => BigInt(t.amount ?? "0") > 0n;
/** A held amount's dollar value, when priced. */
const worth = (t: SwapToken) => t.usd ?? (isHeld(t) && t.priceUsd ? usdValue(t.amount!, t.decimals, t.priceUsd) : undefined);
function groupOf(t: SwapToken): Group {
  if (!t.known && !t.onChoice) return "other";
  if (isHeld(t)) return "held";
  return t.known ? "listed" : "choice";
}
/** Held first by dollar value, then the wallet's list, then by symbol. */
function byWorth(a: SwapToken, b: SwapToken): number {
  const d = (worth(b) ?? -1) - (worth(a) ?? -1);
  if (d !== 0) return d;
  if (isHeld(a) !== isHeld(b)) return isHeld(a) ? -1 : 1;
  if (a.known !== b.known) return a.known ? -1 : 1;
  return a.symbol.localeCompare(b.symbol);
}

const BIG = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const MID = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const SMALL = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 });
/** An amount short enough for a row: 15.15M, 77,945.6216, 0.007289, <0.000001. Display only. */
export function rowAmount(amount: string, decimals: number): string {
  const exact = formatShort(amount, decimals);
  if (exact.startsWith("<")) return exact;
  const n = Number(formatUnits(amount, decimals));
  if (n >= 1e6) return BIG.format(n);
  if (n >= 1) return MID.format(n);
  return SMALL.format(n);
}

function TokenPicker({ title, prices, tokens, onPick, onBack }: { title: string; prices: boolean; tokens: SwapToken[]; onPick: (denom: string) => void; onBack: () => void }) {
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const find = text.trim().toLowerCase();
  // By symbol, name or the whole denom: an unlisted token's name is its maker's to choose, so
  // its denom stays under it in the list.
  const matches = tokens.filter((t) => !find || t.symbol.toLowerCase().includes(find) || t.name.toLowerCase().includes(find) || t.denom.toLowerCase().includes(find));
  const sorted = [...matches].sort(byWorth);
  const others = sorted.filter((t) => groupOf(t) === "other");
  const row = (t: SwapToken) => (
    <button key={t.denom} className="token" title={t.denom} onClick={() => onPick(t.denom)}>
      <TokenMark denom={t.denom} symbol={t.symbol} known={t.known} />
      <span className="name">
        <span className="symbol">
          {t.symbol}
          {!t.known && (t.onChoice ? <span className="flag quiet">On Choice</span> : <span className="flag">Unlisted</span>)}
        </span>
        <span className={t.known ? "sub" : "sub denom"}>{tokenSub(t)}</span>
      </span>
      {isHeld(t) && (
        <span className="value">
          <span className="amount">{rowAmount(t.amount!, t.decimals)}</span>
          {prices && worth(t) !== undefined && <span className="usd">{formatUsd(worth(t)!)}</span>}
        </span>
      )}
    </button>
  );
  return (
    <Screen top={<BackBar title={title} onBack={onBack} />}>
      {tokens.length > 4 && <input className="input" placeholder="Search tokens" aria-label="Search tokens" autoComplete="off" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />}
      {tokens.length === 0 && <p className="empty">Nothing to swap here yet.</p>}
      {tokens.length > 0 && matches.length === 0 && <p className="empty">No token by that name.</p>}
      {GROUPS.map(([g, label]) => {
        const rows = sorted.filter((t) => groupOf(t) === g);
        return rows.length === 0 ? null : (
          <div key={g} className="token-group">
            <span className="eyebrow">{label}</span>
            <div className="token-list">{rows.map(row)}</div>
          </div>
        );
      })}
      {others.length > 0 &&
        (all || find ? (
          <div className="token-group">
            <span className="eyebrow">Unlisted</span>
            <div className="token-list">{others.map(row)}</div>
          </div>
        ) : (
          <button type="button" className="link token-more" onClick={() => setAll(true)}>
            Show {others.length} unlisted {others.length === 1 ? "token" : "tokens"}
          </button>
        ))}
      <p className="footnote">Unlisted tokens name themselves: check the contract before you swap. Add a token by its contract in Home, Manage.</p>
    </Screen>
  );
}
