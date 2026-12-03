// One token: what it is, and what to do with it (send it, or convert it to its other form).

import { CHART_RANGES, cw20Address, evmAddress, formatShort, formatUnits, type ChartRange, type PricePoint } from "@choice-wallet/chain";
import { inputText, parseEntered } from "./amount";
import { useEffect, useState, type FormEvent } from "react";

import { useBackend } from "./backend";
import { changeText } from "./change";
import { ActivityRow, txUrl } from "./Activity";
import { QuickAction } from "./Home";
import { BackIcon, CheckIcon, ClockIcon, CopyIcon, GlobeIcon, ReceiveIcon, SendIcon, StakeIcon, SwapIcon } from "./icons";
import { BackBar, Callout, formatUsd, Screen } from "./kit";
import { pointTime, PriceChart, usdPrice } from "./PriceChart";
import type { ActivityPage, Balance, NetworkId, SendReview } from "./protocol";
import { useRequest } from "./request";
import { TokenMark } from "./TokenMark";

/** What kind of token this is, in a word or two. */
function kindOf(t: Balance, feeDenom: string): string {
  if (t.denom === feeDenom) return "Native";
  if (evmAddress(t.denom)) return "ERC20 (EVM only)";
  if (cw20Address(t.denom)) return "CW20";
  return "Bank token";
}

/** The other form's name, for the convert button. */
export const otherFormName = (t: Balance) => (cw20Address(t.denom) ? "bank token" : "CW20");

export function TokenView({
  token,
  feeDenom,
  network,
  prices = true,
  onSend,
  onReceive,
  onSwap,
  onStake,
  onConvert,
  onBridge,
  onActivity,
  canSign = true,
  onBack,
}: {
  token: Balance;
  feeDenom: string;
  network: NetworkId;
  /** The USD values setting: off, no price, chart or dollar figures. */
  prices?: boolean;
  onSend: () => void;
  onReceive: () => void;
  onSwap: () => void;
  /** The network's own coin (INJ): stake it, on the Stake tab. */
  onStake?: () => void;
  onConvert: () => void;
  /** USDC: bridge it to another chain. */
  onBridge?: () => void;
  /** The whole Activity pane. */
  onActivity: () => void;
  /** False for a watch-only account: nothing to send or convert with. */
  canSign?: boolean;
  onBack: () => void;
}) {
  const backend = useBackend();
  const [copied, setCopied] = useState(false);
  const [range, setRange] = useState<ChartRange>("1D");
  const [chart, setChart] = useState<PricePoint[] | null | undefined>(() => CHARTS.get(`${token.denom} ${range}`));
  const [at, setAt] = useState<number | null>(null);
  const [activity, setActivity] = useState<ActivityPage | null>(null);
  const id = evmAddress(token.denom) ?? cw20Address(token.denom) ?? token.denom;
  const isContract = id !== token.denom;
  const price = prices && token.priceUsd !== undefined ? Number(token.priceUsd) : undefined;

  useEffect(() => {
    if (price === undefined) return;
    const key = `${token.denom} ${range}`;
    let live = true;
    setChart(CHARTS.get(key));
    setAt(null);
    void backend.send({ type: "price_chart", denom: token.denom, range }).then((r) => {
      if (!r.ok) return live && setChart((c) => c ?? null);
      if (r.result) CHARTS.set(key, r.result);
      if (live) setChart(r.result);
    });
    return () => {
      live = false;
    };
  }, [token.denom, range, price === undefined]);

  useEffect(() => {
    let live = true;
    void backend.send({ type: "activity", page: 1 }).then((r) => live && r.ok && setActivity(r.result));
    return () => {
      live = false;
    };
  }, [token.denom]);

  // The headline: the price now, or at the point under the finger, and how far it moved.
  const shown = chart && at !== null ? chart[at]![1] : price;
  const first = chart?.[0]?.[1];
  const moved = shown !== undefined && first ? shown / first - 1 : range === "1D" && at === null ? token.change24h : undefined;
  const up = (moved ?? 0) >= 0;
  /** The price's move in dollars and percent, like Home's line: "+$0.06 (+1.02%)". */
  const priceMove = moved !== undefined && shown !== undefined && moved > -1 ? move(shown - shown / (1 + moved), moved, usdPrice) : null;
  /** The holding's day move, as Home shows the total's ("$0.00 (0.00%)" for a stablecoin's);
   *  nothing when the move isn't known. The name is in the bar, not repeated here. */
  const day = prices && token.usd !== undefined && token.change24h !== undefined && token.change24h > -1 ? changeText({ usd: token.usd - token.usd / (1 + token.change24h), pct: token.change24h }) : null;
  /** The line's colour: the whole range's move, steady under the finger. */
  const rangeUp = chart && price !== undefined ? price >= chart[0]![1] : up;
  const mine = activity?.items.filter((a) => a.changes.some((c) => c.denom === token.denom) || a.approval?.denom === token.denom).slice(0, 5) ?? null;

  const actions = [
    canSign && (
      <QuickAction key="send" label="Send" disabled={BigInt(token.amount) === 0n} onClick={onSend}>
        <SendIcon size={20} />
      </QuickAction>
    ),
    <QuickAction key="receive" label="Receive" onClick={onReceive}>
      <ReceiveIcon size={20} />
    </QuickAction>,
    canSign && (
      <QuickAction key="swap" label="Swap" onClick={onSwap}>
        <SwapIcon size={20} />
      </QuickAction>
    ),
    onStake && token.denom === feeDenom && (
      <QuickAction key="stake" label="Stake" onClick={onStake}>
        <StakeIcon size={20} />
      </QuickAction>
    ),
    canSign && onBridge && (
      <QuickAction key="bridge" label="Bridge" onClick={onBridge}>
        <GlobeIcon size={20} />
      </QuickAction>
    ),
    canSign && token.convertsTo && (
      <QuickAction key="convert" label="Convert" title={`Convert to ${otherFormName(token)}`} onClick={onConvert}>
        <SwapIcon size={20} />
      </QuickAction>
    ),
  ].filter(Boolean);

  return (
    <Screen
      top={
        <>
          <button type="button" className="icon-btn" aria-label="Back" onClick={onBack} style={{ marginLeft: -8 }}>
            <BackIcon size={20} />
          </button>
          <TokenMark denom={token.denom} symbol={token.symbol} known={token.known} />
          <span className="token-title">
            <span>{token.name || token.symbol}</span>
            <span>{token.symbol}</span>
          </span>
        </>
      }
    >
      {price !== undefined ? (
        <div className="price-head">
          <div className="price-figure num">{usdPrice(shown ?? price)}</div>
          <div className="price-move num">
            {priceMove && <span className={priceMove.dir}>{priceMove.text}</span>}
            {chart && at !== null && <span>{pointTime(chart[at]![0], range)}</span>}
          </div>
        </div>
      ) : (
        <div className="price-head">
          <div className="price-figure num">
            {formatShort(token.amount, token.decimals)} <span className="unit">{token.symbol}</span>
          </div>
          <div className="price-move">
            <span>{prices ? "No price for this token" : "Dollar values are off"}</span>
          </div>
        </div>
      )}
      {price !== undefined && chart !== null && (
        <>
          {chart ? <PriceChart key={range} points={chart} up={rangeUp} onScrub={setAt} /> : <div className="price-chart loading" aria-label="Loading chart" />}
          <div className="ranges" role="group" aria-label="Chart range">
            {CHART_RANGES.map((r) => (
              <button key={r} type="button" aria-pressed={r === range} onClick={() => setRange(r)}>
                {r}
              </button>
            ))}
          </div>
        </>
      )}
      <div className={`quick-actions ${COLUMNS[actions.length] ?? ""}`}>{actions}</div>

      <h2 className="token-section">Your balance</h2>
      <div className="token held">
        <TokenMark denom={token.denom} symbol={token.symbol} known={token.known} />
        <span className="name">
          <span className="symbol">{token.symbol}</span>
          {day && <span className={`sub ${day.dir}`}>{day.text}</span>}
        </span>
        <span className="value">
          {prices && token.usd !== undefined ? (
            <>
              <span className="amount">{formatUsd(token.usd)}</span>
              <span className="usd">
                {formatShort(token.amount, token.decimals)} {token.symbol}
              </span>
            </>
          ) : (
            <span className="amount">
              {formatShort(token.amount, token.decimals)} {token.symbol}
            </span>
          )}
        </span>
      </div>

      <h2 className="token-section">Token details</h2>
      <div className="facts">
        <div className="fact">
          <span>Network</span>
          <span className="fact-with-mark">
            <TokenMark denom="inj" symbol="INJ" known small />
            {network === "testnet" ? "Injective testnet" : "Injective"}
          </span>
        </div>
        <div className="fact">
          <span>Type</span>
          <span>{kindOf(token, feeDenom)}</span>
        </div>
        <div className="fact">
          <span>On the wallet&apos;s list</span>
          {token.known ? (
            <span className="fact-yes">
              <CheckIcon size={14} /> Yes
            </span>
          ) : (
            <span className="flag">No</span>
          )}
        </div>
        {token.denom !== feeDenom && (
          <button
            className={copied ? "fact fact-copy copied" : "fact fact-copy"}
            title={id}
            aria-label={isContract ? `Copy contract ${id}` : `Copy denom ${id}`}
            onClick={() =>
              void backend.copy(id).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              })
            }
          >
            <span>{isContract ? "Contract" : "Denom"}</span>
            <span>
              <span className="mono">{copied ? "Copied" : shortId(id)}</span>
              {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
            </span>
          </button>
        )}
      </div>
      {token.convertsTo && (
        <p className="lead token-note">
          {cw20Address(token.denom) ? "Most apps on Injective use the bank form of this token." : "Some older CosmWasm apps take only the CW20 form."}
        </p>
      )}

      <div className="token-section-row">
        <h2 className="token-section">Your activity</h2>
        {mine && mine.length > 0 && (
          <button type="button" className="link" onClick={onActivity}>
            See all
          </button>
        )}
      </div>
      {mine === null ? (
        <div className="meta" style={{ padding: "0 4px" }}>
          Loading…
        </div>
      ) : mine.length === 0 ? (
        <div className="empty-card token-empty">
          <span className="empty-icon">
            <ClockIcon size={24} />
          </span>
          <span>No {token.symbol} in or out among your recent transactions.</span>
        </div>
      ) : (
        <div className="activity-list">
          {mine.map((a) => (
            <ActivityRow key={a.hash} a={a} tokens={activity!.tokens} validators={activity!.validators ?? {}} dim={false} onOpen={() => backend.openLink(txUrl(network, a))} />
          ))}
        </div>
      )}
    </Screen>
  );
}

/** Charts read while the wallet is open, so going back to a range draws it at once. */
const CHARTS = new Map<string, PricePoint[]>();
const PCT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "+$0.06 (+1.02%)", the dollars in `money`'s format; "$0.00 (0.00%)" with no sign when the
 *  move rounds to nothing. Home's line, for a price that may be well under a cent. */
function move(usd: number, pct: number, money: (v: number) => string): { text: string; dir: "up" | "down" | "flat" } {
  const p = PCT.format(Math.abs(pct) * 100);
  if (p === "0.00") return { text: "$0.00 (0.00%)", dir: "flat" };
  const sign = pct < 0 ? "-" : "+";
  return { text: `${sign}${money(Math.abs(usd))} (${sign}${p}%)`, dir: pct < 0 ? "down" : "up" };
}

const COLUMNS: Record<number, string> = { 1: "one", 2: "two", 3: "three", 5: "five" };

/** `0x0C382e…E84C5d`: both ends, to check by eye, without an `erc20:` kind of prefix; the
 *  copy is whole. */
function shortId(id: string): string {
  const bare = id.replace(/^[a-z0-9]+:(?=0x)/, "");
  return bare.length > 18 ? `${bare.slice(0, 8)}…${bare.slice(-6)}` : bare;
}


export function ConvertForm({ token, onReview, onBack }: { token: Balance; onReview: (review: SendReview) => void; onBack: () => void }) {
  const [amount, setAmount] = useState("");
  const [max, setMax] = useState(false);
  const { run, error, busy } = useRequest();
  const { parsed, problem } = parseEntered(amount, max, token);
  const fromCw20 = cw20Address(token.denom) !== null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!parsed) return;
    const review = await run({ type: "prepare_convert", denom: token.denom, amount: parsed });
    if (review) onReview(review);
  }

  return (
    <form onSubmit={(e) => void submit(e)} style={{ height: "100%" }}>
      <Screen
        top={<BackBar title={`Convert ${token.symbol}`} onBack={onBack} />}
        foot={
          <>
            {error && <Callout level="amber">{error}</Callout>}
            <button className="btn btn-gold" type="submit" disabled={!parsed || busy}>
              {busy ? "Checking…" : "Review"}
            </button>
          </>
        }
      >
        <div className="surface-hero">
          <div className="eyebrow">{fromCw20 ? "From CW20 to bank token" : "From bank token to CW20"}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
            <input
              className="amount-input"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.0"
              aria-label="Amount"
              value={max ? inputText(token.amount, token.decimals) : amount}
              onChange={(e) => {
                setMax(false);
                setAmount(e.target.value);
              }}
            />
            <button
              type="button"
              className={max ? "pill pill-gold" : "pill"}
              onClick={() => {
                setMax(!max);
                setAmount("");
              }}
            >
              {max ? "Clear" : "Max"}
            </button>
          </div>
          <div className="meta" style={{ marginTop: 6 }}>
            Balance {formatUnits(token.amount, token.decimals)} {token.symbol}
          </div>
        </div>
        {problem && <p className="error">{problem}</p>}
        <p className="lead">You get the same amount of {token.symbol} in its other form. The fee is in INJ.</p>
      </Screen>
    </form>
  );
}
