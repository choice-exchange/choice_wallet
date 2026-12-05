// Trading accounts on the INJ orderbook: which one trades (the switcher on Perps and the order
// ticket), and moving coins between them and the balance.
//
// Account 0 is the default: the chain trades it from the balance itself, so moves name it
// "Your balance". Trading accounts 1 to 9 each hold their own coins, apart from the balance
// and each other: a position there can lose only what was moved in. Which one trades is kept
// per account and network on this device.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";

import { inputText } from "./amount";
import { ArrowDownIcon, CheckIcon, ChevronDownIcon, MoveIcon, PlusIcon } from "./icons";
import { useKept } from "./kept";
import { BackBar, Callout, formatUsd, Screen } from "./kit";
import { readable } from "./positions";
import type { Balance, SendReview } from "./protocol";
import { useRequest } from "./request";
import { TokenMark } from "./TokenMark";
import { heldIn, isTrading, moveAmount, moveName, moveRows, store, stored, tradingRows, tradingShort, type Held, type Row } from "./tradingAccounts";

/** The trading account orders go from, for `key` (network and address): kept on this device,
 *  the default until picked. */
export function useTradingAccount(key: string): [number, (n: number) => void] {
  const [n, setN] = useState(() => stored(key));
  useEffect(() => setN(stored(key)), [key]);
  return [
    n,
    (next: number) => {
      if (!isTrading(next)) return;
      store(key, next);
      setN(next);
    },
  ];
}

/** A bottom sheet of accounts to pick from. */
function AccountSheet({ title, rows, current, onPick, onMove, onClose }: { title: string; rows: Row[]; current: number; onPick: (n: number) => void; onMove?: () => void; onClose: () => void }) {
  const sheet = useRef<HTMLDivElement>(null);
  useEffect(() => {
    sheet.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div ref={sheet} className="sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="title">{title}</span>
        </div>
        <div className="token-list">
          {rows.map((r) => (
            <button key={`${r.nonce}${r.fresh ? "+" : ""}`} type="button" className="token chain-row account-row" aria-current={!r.fresh && r.nonce === current ? "true" : undefined} onClick={() => onPick(r.nonce)}>
              <span className={r.fresh ? "mark chain-mark add" : "mark account-mark"} aria-hidden="true">
                {r.fresh ? <PlusIcon size={18} /> : r.nonce === 0 ? "D" : r.nonce}
              </span>
              <span className="name">
                <span className="symbol">{r.name}</span>
                <span className="sub">{r.sub}</span>
              </span>
              <span className="value">{r.value !== null && <span className="amount">{formatUsd(r.value)}</span>}</span>
              <span className="chain-check">{!r.fresh && r.nonce === current && <CheckIcon size={16} />}</span>
            </button>
          ))}
        </div>
        {onMove && (
          <button type="button" className="btn" onClick={onMove}>
            <MoveIcon size={16} />
            Move funds
          </button>
        )}
      </div>
    </div>
  );
}

/** The trading account in use, as a pill that opens the switcher. */
export function TradingSwitch({ active, onActive, onMove, quote }: { active: number; onActive: (n: number) => void; onMove?: (to: number) => void; quote?: { denom: string; symbol: string; balance: Balance | null } }) {
  const { value: inv } = useKept({ type: "inventory", part: "trading" });
  const { value: markets } = useKept({ type: "perp_markets" });
  const [open, setOpen] = useState(false);
  const rows = tradingRows(inv, active, (id) => markets?.find((m) => m.id === id), quote);
  const pill = useRef<HTMLButtonElement>(null);
  // The sheet covers the screen, not the top bar the pill sits in.
  const screen = pill.current?.closest(".app") ?? null;
  return (
    <>
      <button ref={pill} type="button" className="pill account-pill" aria-haspopup="dialog" aria-label={`Trading from ${tradingShort(active)}. Change`} onClick={() => setOpen(true)}>
        <span className="account-dot" aria-hidden="true">
          {active === 0 ? "D" : active}
        </span>
        {tradingShort(active)}
        <ChevronDownIcon size={14} />
      </button>
      {open &&
        screen &&
        createPortal(
          <AccountSheet
            title="Trade from"
            rows={rows}
            current={active}
            onPick={(n) => {
              onActive(n);
              setOpen(false);
            }}
            {...(onMove
              ? {
                  onMove: () => {
                    setOpen(false);
                    onMove(active);
                  },
                }
              : {})}
            onClose={() => setOpen(false)}
          />,
          screen,
        )}
    </>
  );
}

/** Moving coins between the balance and a trading account, or between two of them. */
export function MoveView({ balances, from: startFrom, to: startTo, denom: startDenom, onBack, onReview }: { balances: Balance[] | null; from?: number; to?: number; denom?: string; onBack: () => void; onReview: (r: SendReview) => void }) {
  const { value: inv, error: down } = useKept({ type: "inventory", part: "trading" });
  const { value: markets } = useKept({ type: "perp_markets" });
  const marketOf = (id: string) => markets?.find((m) => m.id === id);
  const { run, error, busy } = useRequest();
  const [from, setFrom] = useState(isTrading(startFrom) ? startFrom : 0);
  const [to, setTo] = useState(isTrading(startTo) && startTo !== from ? startTo : from === 0 ? 1 : 0);
  const [denom, setDenom] = useState(startDenom ?? "");
  const [amount, setAmount] = useState("");
  const [max, setMax] = useState(false);
  const [picking, setPicking] = useState<"from" | "to" | "token" | null>(null);

  const held = heldIn(from, inv, balances);
  const token = held.find((h) => h.denom === denom) ?? held[0] ?? null;
  const { maxShown, parsed, problem, feeOut } = moveAmount(from, token, amount, max);
  const entry = max && token ? inputText(maxShown, token.decimals) : amount;

  function pick(which: "from" | "to", n: number) {
    setPicking(null);
    setMax(false);
    if (which === "from") {
      setFrom(n);
      if (n === to) setTo(from);
    } else {
      setTo(n);
      if (n === from) setFrom(to);
    }
  }

  function flip() {
    setFrom(to);
    setTo(from);
    setMax(false);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!token || !parsed) return;
    const r = await run({ type: "prepare_trading_move", from, to, denom: token.denom, amount: parsed });
    if (r) onReview(r);
  }

  const ready = token !== null && parsed !== null && !problem;
  return (
    <form style={{ height: "100%" }} onSubmit={(e) => void submit(e)}>
      <Screen
        top={<BackBar title="Move funds" onBack={onBack} />}
        foot={
          <>
            {error && <Callout level="amber">{error}</Callout>}
            <button className="btn btn-gold" type="submit" disabled={busy || !ready}>
              {busy ? "Checking…" : !token ? "Nothing to move" : ready ? "Review move" : "Enter an amount"}
            </button>
          </>
        }
        overlay={
          picking === "token" ? (
            <TokenSheet held={held} current={token?.denom ?? ""} onPick={(d) => (setDenom(d), setMax(false), setAmount(""), setPicking(null))} onClose={() => setPicking(null)} />
          ) : picking ? (
            <AccountSheet title={picking === "from" ? "Move from" : "Move to"} rows={moveRows(picking, from, to, inv, marketOf)} current={picking === "from" ? from : to} onPick={(n) => pick(picking, n)} onClose={() => setPicking(null)} />
          ) : undefined
        }
      >
        {down && <Callout level="amber">{down}</Callout>}
        <div className="move-ends">
          <button type="button" className="move-end" onClick={() => setPicking("from")} aria-label={`From ${moveName(from)}. Change`}>
            <span className="eyebrow">From</span>
            <span className="move-end-name">
              {moveName(from)}
              <ChevronDownIcon size={14} />
            </span>
          </button>
          <button type="button" className="icon-btn move-flip" aria-label="Swap from and to" onClick={flip}>
            <ArrowDownIcon size={18} />
          </button>
          <button type="button" className="move-end" onClick={() => setPicking("to")} aria-label={`To ${moveName(to)}. Change`}>
            <span className="eyebrow">To</span>
            <span className="move-end-name">
              {moveName(to)}
              <ChevronDownIcon size={14} />
            </span>
          </button>
        </div>
        {!inv && !down && from !== 0 && <div className="skeleton" style={{ height: 120 }} />}
        {(inv || from === 0) && !token && <p className="empty">{from === 0 ? "Nothing in your balance can go into a trading account." : `Nothing in trading account ${from} is free to move. What's there backs open orders.`}</p>}
        {token && (
          <section className="send-amount" aria-label="How much">
            <button type="button" className="token-chip" onClick={() => setPicking("token")} aria-label="Choose a token" disabled={held.length < 2}>
              <TokenMark denom={token.denom} symbol={token.symbol} known={token.known} small />
              {token.symbol}
              {held.length > 1 && <ChevronDownIcon size={16} />}
            </button>
            <input
              className={entry.length > 12 ? "amount-input long" : "amount-input"}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              aria-label="Amount"
              value={entry}
              onChange={(e) => {
                setMax(false);
                setAmount(e.target.value);
              }}
            />
            <div className="send-balance">
              <span className="meta num">
                {from === 0 ? "Balance" : "Free"} {readable(token.amount, token.decimals)} {token.symbol}
              </span>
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
            {max && feeOut && <span className="meta">The network fee comes out of this. The review shows the exact amount.</span>}
          </section>
        )}
        {problem && <p className="error">{problem}</p>}
        <p className="meta token-note">{note(from, to)}</p>
      </Screen>
    </form>
  );
}

function note(from: number, to: number): string {
  if (from === 0) return `Trading account ${to} keeps its own funds. A position there can only lose what's in it.`;
  if (to === 0) return "Back to your balance. Only free funds move: what backs open orders stays.";
  return "Between your own trading accounts. Only free funds move.";
}

/** The source's coins to pick from. */
function TokenSheet({ held, current, onPick, onClose }: { held: Held[]; current: string; onPick: (denom: string) => void; onClose: () => void }) {
  const sheet = useRef<HTMLDivElement>(null);
  useEffect(() => {
    sheet.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div ref={sheet} className="sheet" role="dialog" aria-modal="true" aria-label="Token" tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="title">Token</span>
        </div>
        <div className="token-list">
          {held.map((h) => (
            <button key={h.denom} type="button" className="token chain-row" aria-current={h.denom === current ? "true" : undefined} onClick={() => onPick(h.denom)} title={h.denom}>
              <TokenMark denom={h.denom} symbol={h.symbol} known={h.known} small />
              <span className="name">
                <span className="symbol">{h.symbol}</span>
              </span>
              <span className="value">
                <span className="amount num">{readable(h.amount, h.decimals)}</span>
              </span>
              <span className="chain-check">{h.denom === current && <CheckIcon size={16} />}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
