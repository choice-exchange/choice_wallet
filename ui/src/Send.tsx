// Send: the form (with its token picker), the review, and the sent screen.

import { chainByCaip2, closePnl, positionAt, plainPrice, cw20Address, evmAddress, formatShort, formatUnits, isSolanaAddress, NETWORKS, shortDenom, usdValue } from "@choice-wallet/chain";
import { amountToUsd, feeInMax, inputText, parseEntered, sendMax, usdToAmount } from "./amount";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";

import { useBackend } from "./backend";
import { RecipientPicker } from "./Contacts";
import { chainKey, keepsRecipient, UNKNOWN_CHAIN } from "./sendChain";
import { ArrowDownIcon, ArrowRightIcon, BookIcon, CheckIcon, ChevronDownIcon, ClockIcon, CloseIcon, ExternalIcon, PlusIcon, SearchIcon } from "./icons";
import { ChainMark, chainName } from "./Chains";
import { Dropdown } from "./Dropdown";
import { BackBar, Callout, compactAmount, Detailed, grouped, readableAmount, formatUsd, ListedCheck, Screen, shortAddress } from "./kit";
import { DeviceStep } from "./Ledger";
import { BridgeCard, MintCard } from "./Bridge";
import type { AccountInfo, Balance, BridgeStatus, BridgeStepInfo, ClReviewInfo, Coin, EvmDisplay, Contact, DeviceRequest, DeviceSignature, NetworkId, PerpReviewMarket, RecipientCheck, SendReview, Sent, SwapStepInfo, TokenInfo, TxState, WalletInfo } from "./protocol";
import { useRequest } from "./request";
import { permissionName } from "./permissions";
import { accountName, reviewName } from "./tradingAccounts";
import { TURBO_FOREVER } from "./turbo";
import { cardSays, movesByRoute, shown, spenderName, visible, type PositionLine, type Shown, type StakeLine, type TradeLine, type VoteLine } from "./review";
import { TokenMark } from "./TokenMark";
import { ValueLost } from "./valueLost";

/** What was typed into the form, kept while its review is open: cancelling comes back to it.
 *  `filled` goes with it, so a memo the wallet filled in still leaves with its recipient. */
export type SendDraft = { denom: string; to: string; memo: string; amount: string; max: boolean; filled: { to: string; memo: string } | null };

/** Shaped like an Injective address: an account's, a contract's, or a 0x one. */
const INJECTIVE_LIKE = /^(inj1([02-9ac-hj-np-z]{38}|[02-9ac-hj-np-z]{58})|0x[0-9a-f]{40})$/i;

/** An address worth asking the host about. */
const ADDRESS = /^(inj1[02-9ac-hj-np-z]{38}|0x[0-9a-fA-F]{40})$/;

export function SendForm({
  balances,
  network,
  prices,
  accounts,
  wallets,
  denom: initial,
  draft,
  chain: chainFilter,
  onReview,
  onBack,
}: {
  /** What can be sent: one chain's, or every chain's. */
  balances: Balance[];
  network: NetworkId;
  /** Dollar values are on: a price can be known and still not be shown. */
  prices: boolean;
  /** The user's other accounts, to send to. */
  accounts: AccountInfo[];
  /** Their wallets, to group them by. */
  wallets?: WalletInfo[] | undefined;
  denom?: string | undefined;
  /** What was typed before a review that was cancelled. */
  draft?: SendDraft | undefined;
  /** The network the picker starts on (a chain key), or every network. */
  chain?: string | undefined;
  onReview: (review: SendReview, entered: string, draft: SendDraft) => void;
  onBack: () => void;
}) {
  const backend = useBackend();
  // Without a token named (Home's Send), the picker comes first.
  const [denom, setDenom] = useState(draft?.denom ?? initial ?? "");
  const [picking, setPicking] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [to, setTo] = useState(draft?.to ?? "");
  const [memo, setMemo] = useState(draft?.memo ?? "");
  const [memoOpen, setMemoOpen] = useState(false);
  // A memo the wallet filled in, and for which recipient: it goes when the recipient
  // changes, unless the user has since changed it.
  const filled = useRef<{ to: string; memo: string } | null>(draft?.filled ?? null);
  const [amount, setAmount] = useState(draft?.amount ?? "");
  const [max, setMax] = useState(draft?.max ?? false);
  // Typing the amount in dollars: what was typed, beside `amount`, the token amount it buys.
  const [inUsd, setInUsd] = useState(false);
  const [usdText, setUsdText] = useState("");
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [check, setCheck] = useState<RecipientCheck | null>(null);
  const formId = useId();
  const { run, error, busy } = useRequest();
  const token = balances.find((b) => b.denom === denom);
  // The chain the recipient (To, a memo) was entered for: a token picked on another chain
  // drops it. A draft's token the balances no longer hold names none, so any pick drops it.
  const enteredFor = useRef<string | null>(draft && (draft.to || draft.memo) ? (token ? chainKey(token) : UNKNOWN_CHAIN) : null);
  const noteEntered = () => {
    enteredFor.current = token ? chainKey(token) : UNKNOWN_CHAIN;
  };
  /** Which chain a token is on: said wherever the same symbol could be on another. */
  const on = (b: Balance) => (b.chain ? chainByCaip2(network, b.chain)?.name : undefined) ?? NETWORKS[network].name;
  const several = new Set(balances.map((b) => b.chain ?? "")).size > 1;

  useEffect(() => {
    void backend.send({ type: "contacts" }).then((r) => setContacts(r.ok ? r.result : []));
  }, []);
  // What the wallet knows of the recipient, once it looks like an address: a contact (with
  // its memo), one of the user's accounts, or an exchange's deposit address.
  useEffect(() => {
    const entered = to.trim();
    setCheck(null);
    const was = filled.current;
    if (was && was.to !== entered) {
      filled.current = null;
      setMemo((m) => (m === was.memo ? "" : m));
    }
    if (!ADDRESS.test(entered)) return;
    let live = true;
    const timer = setTimeout(() => {
      void backend.send({ type: "check_recipient", to: entered }).then((r) => {
        if (!live || !r.ok) return;
        setCheck(r.result);
        const saved = r.result.contact?.memo;
        if (saved)
          setMemo((m) => {
            if (m) return m;
            filled.current = { to: entered, memo: saved };
            return saved;
          });
      });
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [to]);


  if (picking || !token) {
    return (
      <AssetPicker
        balances={balances}
        network={network}
        prices={prices}
        chain={chainFilter}
        // Opened from the form's token: back to the form. The first step (Home's Send): Home.
        onBack={() => (picking && token ? setPicking(false) : onBack())}
        onPick={(b) => {
          // Another chain: an address meant for one may be nobody's on the other.
          if (!keepsRecipient(enteredFor.current, b)) {
            setTo("");
            setMemo("");
            filled.current = null;
            enteredFor.current = null;
          }
          setDenom(b.denom);
          setMax(false);
          setAmount("");
          setUsdText("");
          if (!(prices && b.priceUsd)) setInUsd(false);
          setPicking(false);
        }}
      />
    );
  }

  const { parsed, problem } = parseEntered(amount, max, token);
  const price = prices && token.priceUsd && Number(token.priceUsd) > 0 ? token.priceUsd : null;
  const usdMode = inUsd && price !== null;
  const entry = max ? (usdMode ? amountToUsd(sendMax(token), token.decimals, price) : inputText(sendMax(token), token.decimals)) : usdMode ? usdText : amount;
  // An EVM-only token moves in an EVM transaction, which has no memo; nor does a send on
  // Solana or another EVM chain.
  const solana = token.chain?.startsWith("solana:") === true;
  const elsewhere = token.chain?.startsWith("eip155:") ? (chainByCaip2("mainnet", token.chain) ?? chainByCaip2("testnet", token.chain)) : undefined;
  const evmOnly = evmAddress(token.denom) !== null || token.chain !== undefined;
  const entered = to.trim();
  const badAddress = entered !== "" && (solana ? !isSolanaAddress(entered) : elsewhere ? !/^0x[0-9a-fA-F]{40}$/.test(entered) : false);

  // A hint only: the host decides what an Injective address is.
  const unlike = entered !== "" && !solana && !elsewhere && !INJECTIVE_LIKE.test(entered);
  const typedUsd = prices && parsed && token.priceUsd ? usdValue(max ? sendMax(token) : parsed, token.decimals, token.priceUsd) : undefined;
  const memoShown = !evmOnly && (memoOpen || memo !== "" || check?.takesMemo === true || Boolean(check?.contact?.memo));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!parsed || !token) return;
    const review = await run({ type: "prepare_send", denom: token.denom, to: entered, amount: parsed, ...(evmOnly || !memo.trim() ? {} : { memo: memo.trim() }) });
    if (review) onReview(review, entered, { denom: token.denom, to, memo, amount, max, filled: filled.current });
  }

  // The form holds the body only: the recipient sheet sits outside it, so Enter in its search
  // can't send the form. Continue, in the foot, belongs to it by its id.
  return (
    <Screen
      overlay={
        choosing && (
          <RecipientPicker
            accounts={accounts}
            wallets={wallets}
            contacts={contacts}
            chain={token.chain}
            onBack={() => setChoosing(false)}
            onPick={(address, m) => {
              // One of the user's accounts, for a Solana token: its Solana address.
              const own = token.chain ? accounts.find((a) => Object.values(a.addresses).includes(address))?.addresses[token.chain] : undefined;
              setTo(own ?? address);
              noteEntered();
              setMemo(token.chain ? "" : m);
              filled.current = !token.chain && m ? { to: own ?? address, memo: m } : null;
              setChoosing(false);
            }}
          />
        )
      }
      // Reached through the picker: back to it, and from there to Home.
      top={<BackBar title="Send" onBack={initial || draft ? onBack : () => setDenom("")} />}
      foot={
        <>
          {error && <Callout level="amber">{error}</Callout>}
          <button className="btn btn-gold" type="submit" form={formId} disabled={!parsed || !to.trim() || badAddress || busy}>
            {busy ? "Checking…" : "Continue"}
          </button>
        </>
      }
    >
      <form id={formId} className="contents" onSubmit={(e) => void submit(e)}>
        <button type="button" className="send-asset" onClick={() => setPicking(true)} aria-label={`Sending ${token.symbol}${several || solana || elsewhere ? ` on ${on(token)}` : ""}. Choose another token`}>
          <OnChain b={token} network={network} big />
          <span className="send-asset-name">
            {token.symbol}
            {token.known && <ListedCheck />}
            <ChevronDownIcon size={14} />
          </span>
          {/* Off Injective, always which network it leaves from; else a listed token's name. */}
          {(several || solana || elsewhere || token.known) && <span className="meta">{several || solana || elsewhere ? `On ${on(token)}` : token.name}</span>}
        </button>
        <div className="field">
          <span className="field-label">To</span>
          <div className="input-with">
            <input
              className={to ? "input mono" : "input"}
              placeholder={solana ? "Paste a Solana address" : elsewhere ? `Paste an address on ${elsewhere.name}` : "Enter or paste an address"}
              aria-label="To"
              autoComplete="off"
              spellCheck={false}
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                noteEntered();
              }}
            />
            <button type="button" className="icon-btn" aria-label="Contacts" onClick={() => setChoosing(true)}>
              <BookIcon />
            </button>
          </div>
          {badAddress && <span className="error">{solana ? "That isn't a Solana address." : `That isn't an address on ${elsewhere?.name ?? "this chain"}.`}</span>}
          {unlike && <span className="meta warn">That doesn&apos;t look like an Injective address. They start with inj1 or 0x.</span>}
          {check?.mine && (
            <span className="meta send-known">
              <CheckIcon size={14} /> Your account {check.mine}
            </span>
          )}
          {check?.contact && (
            <span className="meta send-known">
              <CheckIcon size={14} /> {check.contact.name}, from your address book
            </span>
          )}
        </div>
        <div className="field">
          <span className="field-label">Amount</span>
          <div className="input-with">
            {usdMode && <span className="input-prefix">$</span>}
            <input
              className={usdMode ? "input num with-prefix" : "input num"}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              aria-label={usdMode ? "Amount in dollars" : "Amount"}
              value={entry}
              onChange={(e) => {
                setMax(false);
                if (usdMode) {
                  setUsdText(e.target.value);
                  setAmount(usdToAmount(e.target.value, price, token.decimals));
                } else setAmount(e.target.value);
              }}
            />
            {price ? (
              <button
                type="button"
                className="unit-switch"
                aria-label={usdMode ? `Type the amount in ${token.symbol}` : "Type the amount in dollars"}
                onClick={() => {
                  // The other unit starts from what's typed now; Max stays Max. An amount that
                  // can't be sent starts over, so no error stays behind an empty field.
                  if (!usdMode) {
                    const ok = parsed !== null && parsed !== "max";
                    setUsdText(ok ? amountToUsd(parsed, token.decimals, price) : "");
                    if (!ok && !max) setAmount("");
                  }
                  setInUsd(!usdMode);
                }}
              >
                {usdMode ? "USD" : token.symbol}
                <SwitchIcon />
              </button>
            ) : (
              <span className="input-unit">{token.symbol}</span>
            )}
          </div>
          <div className="amount-under">
            <span className="meta num">{!price ? "" : usdMode ? `≈ ${parsed ? formatShort(parsed === "max" ? sendMax(token) : parsed, token.decimals) : "0"} ${token.symbol}` : formatUsd(typedUsd ?? 0)}</span>
            <span className="meta num send-available" title={`${formatUnits(token.amount, token.decimals)} ${token.symbol}`}>
              {compactAmount(token.amount, token.decimals)} {token.symbol} available
            </span>
            <button
              type="button"
              className={max ? "link on" : "link"}
              onClick={() => {
                setMax(!max);
                setAmount("");
                setUsdText("");
              }}
            >
              {max ? "Clear" : "Max"}
            </button>
          </div>
          {problem && <span className="error">{problem}</span>}
          {max && feeInMax(token) && <span className="meta">The network fee comes out of this. The review shows the exact amount.</span>}
        </div>
        {check?.takesMemo && evmOnly && !solana && !elsewhere && (
          <Callout level="red">This address needs a memo, which an EVM-only token&apos;s send can&apos;t carry.</Callout>
        )}
        {check?.takesMemo && !evmOnly && !check.contact?.memo && !memo.trim() && (
          <Callout level="amber">This looks like an exchange: its deposits carry a memo. Add yours below.</Callout>
        )}
        {!evmOnly && !memoShown && (
          <button type="button" className="link add-memo" onClick={() => setMemoOpen(true)}>
            <PlusIcon size={14} />
            Add a memo (exchanges often need one)
          </button>
        )}
        {memoShown && (
          <label className="field">
            <span className="eyebrow">Memo</span>
            <input
              className="input mono"
              placeholder={check?.takesMemo ? "The memo your exchange gave you" : "Optional"}
              aria-label="Memo"
              autoComplete="off"
              spellCheck={false}
              value={memo}
              onChange={(e) => {
                setMemoOpen(true);
                setMemo(e.target.value);
                noteEntered();
              }}
            />
            {check?.contact?.memo && memo.trim() === check.contact.memo && <span className="meta">The memo saved for {check.contact.name}.</span>}
          </label>
        )}
      </form>
    </Screen>
  );
}

/** A token's mark with its chain's in the corner. */
function OnChain({ b, network, big }: { b: Balance; network: NetworkId; big?: boolean }) {
  const chain = (b.chain ? chainByCaip2(network, b.chain)?.key : undefined) ?? "injective";
  return (
    <span className={big ? "on-chain big" : "on-chain"}>
      <TokenMark denom={b.denom} symbol={b.symbol} known={b.known} />
      <ChainMark chain={chain} network={network} small />
    </span>
  );
}

/** Send's first step: which token, from which network. A search over the symbol, name and
 *  denom, and the networks the account holds anything on. */
function AssetPicker({ balances, network, prices, chain, onPick, onBack }: { balances: Balance[]; network: NetworkId; prices: boolean; chain?: string | undefined; onPick: (b: Balance) => void; onBack: () => void }) {
  const keyOf = (b: Balance) => (b.chain ? chainByCaip2(network, b.chain)?.key : undefined) ?? "injective";
  const held = balances.filter((b) => BigInt(b.amount) > 0n);
  const nets = [...new Set(held.map(keyOf))];
  const [net, setNet] = useState(chain && nets.includes(chain) ? chain : ALL_NETS);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shownList = held.filter((b) => (net === ALL_NETS || keyOf(b) === net) && (!q || b.symbol.toLowerCase().includes(q) || b.name.toLowerCase().includes(q) || b.denom.toLowerCase().includes(q)));
  return (
    <Screen top={<BackBar title="Send" onBack={onBack} />}>
      <label className="search-field">
        <SearchIcon />
        <input className="input" placeholder="Search for an asset to send" aria-label="Search for an asset to send" autoComplete="off" spellCheck={false} autoFocus value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {nets.length > 1 && (
        <div>
          <Dropdown label="Network" value={net} options={[{ key: ALL_NETS, label: "All networks" }, ...nets.map((k) => ({ key: k, label: chainName(k, network) }))]} onChange={setNet} />
        </div>
      )}
      {held.length === 0 ? (
        <p className="empty">Nothing to send yet.</p>
      ) : shownList.length === 0 ? (
        <p className="empty">No tokens match.</p>
      ) : (
        <div className="pick-list">
          {shownList.map((b) => {
            const amount = compactAmount(b.amount, b.decimals);
            const usd = prices ? b.usd : undefined;
            return (
              <button key={`${b.chain ?? ""} ${b.denom}`} className="token pick-row" title={b.denom} onClick={() => onPick(b)}>
                <OnChain b={b} network={network} />
                <span className="pick-name">
                  <span className="symbol pick-symbol">
                    {b.symbol}
                    {b.known && <ListedCheck />}
                  </span>
                  {/* As on Home: a listed token's name under it; an unlisted one, nothing (no check is the tell). */}
                  {b.known && <span className="pick-sub">{b.name}</span>}
                </span>
                <span className="pick-value num">
                  {/* The symbol is on the left already. */}
                  <span className="pick-main" title={`${formatUnits(b.amount, b.decimals)} ${b.symbol}`}>{usd !== undefined ? formatUsd(usd) : amount}</span>
                  {usd !== undefined && <span className="pick-sub">{amount}</span>}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Screen>
  );
}

/** The picker's every-network choice (a chain key can't be this). */
const ALL_NETS = "*";

/** ⇅: the amount's unit turns over. */
function SwitchIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 20V5M4.5 8.5 8 5l3.5 3.5M16 4v15M12.5 15.5 16 19l3.5-3.5" />
    </svg>
  );
}


/** The approval screen. Everything on it comes from the vault's decode of the transaction
 *  that will be signed, not from what the form asked for. */
/** An address in full, in fours so it can be read against another. Every group looks the
 *  same: a lookalike copies an address's ends, so they mustn't stand out. The gaps are
 *  drawn, not typed: copied, it is the address. */
/** A collect or removal from a position in Choice's EVM pools. The minimums and who gets paid
 *  are the vault's reading; what the liquidity should free and the fees owed are the host's
 *  read of the position, shown only for the tokens it named. */
export function PositionCard({ line, info, tokens, network, from, usd }: { line: PositionLine; info: ClReviewInfo | undefined; tokens: Record<string, TokenInfo>; network: NetworkId; from: string; usd: (cs: Coin[]) => string | null }) {
  if (line.kind === "increase") return <AddCard line={line} info={info} tokens={tokens} network={network} usd={usd} />;
  const collect = line.liquidity === "0";
  const [d0, d1] = positionDenoms(line, info, network);
  const named = info !== undefined && d0 === info.token0 && d1 === info.token1;
  const text = (c: Coin) => {
    const t = tokens[c.denom];
    return t ? `${formatShort(c.amount, t.decimals, 6)} ${t.symbol}` : `${c.amount} ${shortDenom(c.denom)}`;
  };
  const pair = (a: string, b: string) => [{ denom: d0, amount: a }, { denom: d1, amount: b }];
  const fees = named ? pair(info.owed0, info.owed1) : null;
  const freed = named && !collect ? pair(info.expected0, info.expected1) : null;
  const shownCoins = collect ? fees : freed;
  // 0x…01 is Infinity's "whoever calls the manager": this account.
  const toSelf = line.recipient.toLowerCase() === from.toLowerCase() || /^0x0{39}1$/.test(line.recipient);
  return (
    <div className="surface-hero">
      <div className="eyebrow">{collect ? "You collect about" : named && info.percent > 0 ? `You take out ${info.percent}%, about` : "You take out"}</div>
      {shownCoins?.map((c) => <Figure key={c.denom} coin={c} t={tokens[c.denom]} />)}
      {shownCoins && usd(shownCoins) && <div className="meta num" style={{ marginTop: 4, marginLeft: 46 }}>{usd(shownCoins)}</div>}
      <hr className="divider" style={{ margin: "14px 0 12px" }} />
      <div className="rows">
        <div className="row">
          <span>Position</span>
          <span className="num">#{line.id}</span>
        </div>
        {!collect && (
          <div className="row">
            <span>At least</span>
            <span className="num">
              {text({ denom: d0, amount: line.min0 })}
              <br />
              {text({ denom: d1, amount: line.min1 })}
            </span>
          </div>
        )}
        {!collect && fees && (BigInt(info!.owed0) > 0n || BigInt(info!.owed1) > 0n) && (
          <div className="row">
            <span>Plus fees</span>
            <span className="num">
              {text(fees[0]!)}
              <br />
              {text(fees[1]!)}
            </span>
          </div>
        )}
        <div className="row">
          <span>To</span>
          <span>{toSelf ? "This account" : shortAddress(line.recipient)}</span>
        </div>
      </div>
    </div>
  );
}

/** A position's token by its contract: the host's named token only when the decoded contract
 *  is the one it read, else the contract's own key. */
function positionDenoms(line: { id: string; currency0: string; currency1: string }, info: ClReviewInfo | undefined, network: NetworkId): [string, string] {
  const named = info !== undefined && line.currency0.toLowerCase() === info.currency0.toLowerCase() && line.currency1.toLowerCase() === info.currency1.toLowerCase() && line.id === info.id;
  const own = (c: string) => (/^0x0{40}$/i.test(c) ? NETWORKS[network].feeDenom : `evm:${c.toLowerCase()}`);
  return named ? [info.token0, info.token1] : [own(line.currency0), own(line.currency1)];
}

/** Liquidity added to a position: what it should take at today's price (the host's), and the
 *  most it may (the vault's reading). */
function AddCard({ line, info, tokens, network, usd }: { line: Extract<PositionLine, { kind: "increase" }>; info: ClReviewInfo | undefined; tokens: Record<string, TokenInfo>; network: NetworkId; usd: (cs: Coin[]) => string | null }) {
  const [d0, d1] = positionDenoms(line, info, network);
  const named = d0 === info?.token0 && d1 === info?.token1;
  const text = (c: Coin) => {
    const t = tokens[c.denom];
    return t ? `${formatShort(c.amount, t.decimals, 6)} ${t.symbol}` : `${c.amount} ${shortDenom(c.denom)}`;
  };
  const expected = named ? [{ denom: d0, amount: info!.expected0 }, { denom: d1, amount: info!.expected1 }].filter((c) => c.amount !== "0") : null;
  const fees = named && (BigInt(info!.owed0) > 0n || BigInt(info!.owed1) > 0n);
  return (
    <div className="surface-hero">
      <div className="eyebrow">{expected ? "You add about" : "You add"}</div>
      {expected?.map((c) => <Figure key={c.denom} coin={c} t={tokens[c.denom]} />)}
      {expected && usd(expected) && <div className="meta num" style={{ marginTop: 4, marginLeft: 46 }}>{usd(expected)}</div>}
      <hr className="divider" style={{ margin: "14px 0 12px" }} />
      <div className="rows">
        <div className="row">
          <span>Position</span>
          <span className="num">#{line.id}</span>
        </div>
        <div className="row">
          <span>At most</span>
          <span className="num">
            {text({ denom: d0, amount: line.max0 })}
            <br />
            {text({ denom: d1, amount: line.max1 })}
          </span>
        </div>
        {fees && (
          <div className="row">
            <span>Fees collected</span>
            <span className="num">
              {text({ denom: d0, amount: info!.owed0 })}
              <br />
              {text({ denom: d1, amount: info!.owed1 })}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** An unlisted token's contract (or denom), in full, as a quiet tag under its amount: its
 *  symbol is whatever its creator chose. */
function TokenId({ text }: { text: string }) {
  const [kind, id] = text.includes(" ") ? [text.slice(0, text.lastIndexOf(" ")), text.slice(text.lastIndexOf(" ") + 1)] : ["Token", text];
  return (
    <div className="token-id">
      <span className="token-id-kind">Unlisted · {kind}</span>
      <span className="token-id-text">{id}</span>
    </div>
  );
}

function FullAddress({ address }: { address: string }) {
  return (
    <code className="mono recipient">
      {(address.match(/.{1,4}/gs) ?? []).map((g, i) => (
        <span key={i}>{g}</span>
      ))}
    </code>
  );
}

/** What a token is, in a word or two, for a review: an unlisted token's symbol is
 *  whatever its creator chose, so its contract or denom goes with it. */
export function realName(denom: string, t: TokenInfo | undefined): string | null {
  if (t?.known) return null;
  const evm = evmAddress(denom);
  if (evm) return `EVM token ${evm}`;
  const cw20 = cw20Address(denom);
  return cw20 ? `CW20 ${cw20}` : denom;
}

/** One amount, in full (never rounded), with its token, on one line: the type shrinks until
 *  it fits (down to 12px; past that, it breaks). `bare`: the number alone, the token named
 *  above it. */
export function Figure({ coin, t, bare = false, short = false, max = 28, group = false }: { coin: Coin; t: TokenInfo | undefined; bare?: boolean; /** Short (77.94K), the exact amount on hover. */ short?: boolean; /** The largest size it is drawn at. */ max?: number; /** The exact amount, its thousands grouped (152,099.479174). */ group?: boolean }) {
  const exact = t ? formatUnits(coin.amount, t.decimals) : coin.amount;
  const figure = short && t ? compactAmount(coin.amount, t.decimals) : group ? grouped(exact) : exact;
  const unit = t?.symbol ?? shortDenom(coin.denom);
  const ref = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState(max);
  // Start at the top size for each amount, then step down while it overflows.
  useLayoutEffect(() => setSize(max), [figure, unit, max]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && size > 12 && el.scrollWidth > el.clientWidth) setSize((s) => Math.max(12, s - 2));
  }, [size, figure, unit]);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8 }}>
      {!bare && <TokenMark denom={coin.denom} symbol={t?.symbol ?? coin.denom} known={t?.known ?? false} small={max < 28} />}
      <span ref={ref} className="hero" title={figure === exact ? undefined : exact} style={{ fontSize: size, lineHeight: `${size + 6}px`, minWidth: 0, flex: 1, ...(size > 12 ? { whiteSpace: "nowrap", overflow: "hidden" } : { wordBreak: "break-all" }) }}>
        {figure}
        {/* The symbol shrinks with the figure (18px beside 28px). */}
        {!bare && <> <span className="unit" style={{ fontSize: "0.65em" }}>{unit}</span></>}
      </span>
    </div>
  );
}

/** Which form a token is in, for a conversion. */
export const formName = (denom: string) => (cw20Address(denom) ? "CW20" : "Bank token");

export function Review({
  review,
  entered,
  network,
  onSent,
  onCancel,
  validators = {},
  rewards = {},
  proposals = {},
}: {
  review: SendReview;
  entered: string;
  network: NetworkId;
  onSent: (sent: Sent) => void;
  onCancel: () => void;
  /** Validator names by address, for a staking review. */
  validators?: Record<string, string>;
  /** Unclaimed rewards by validator when the review was made, for a claim. */
  rewards?: Record<string, string>;
  /** Proposal titles by ID, for a vote. */
  proposals?: Record<string, string>;
}) {
  const { risk, tokens } = review;
  const step = review.swap ?? (review.bridge ? { from: review.bridge.usdc, to: review.bridge.arriving } : undefined);
  const view = shown(review.display, network, step);
  /** Signed on another EVM chain than Injective's (a step of a transfer in, or a send there). */
  const evmDisplay = review.display.kind === "evm_transaction" ? (review.display as EvmDisplay) : undefined;
  const source = evmDisplay && evmDisplay.chain !== NETWORKS[network].evm ? evmDisplay.network : undefined;
  // The vault names only its built-in chains: an added one comes with an empty name and coin.
  const sourceCoin = source?.symbol || (evmDisplay ? chainByCaip2(network, evmDisplay.chain)?.native.symbol : undefined);
  const sourceLine = source && `On ${source.name || networkName(review.display, network)}${sourceCoin ? `, its fee paid in ${sourceCoin}` : ""}.`;
  const swapping = view.swaps.length > 0;
  const minting = view.mints.length > 0;
  const bridging = view.bridges.length > 0 || minting;
  const approving = view.approvals.length > 0 && !swapping;
  const converting = view.converts.length > 0 && view.sends.length === 0;
  const staking = view.stakes.length > 0 && view.sends.length === 0 && view.converts.length === 0;
  const revoking = view.revokes.length > 0 && view.sends.length === 0 && view.converts.length === 0 && view.stakes.length === 0;
  const voting = view.votes.length > 0 && view.sends.length === 0 && view.converts.length === 0 && view.stakes.length === 0;
  const trades = view.trades ?? [];
  // Take profits and a stop loss set together on one position: one card, a row each.
  const exitsOnly = trades.length > 1 && trades.every((t) => t.trigger && t.reduce && !t.limit && t.marketId === trades[0]!.marketId && t.nonce === trades[0]!.nonce && t.side === trades[0]!.side);
  const cancels = view.cancels ?? [];
  const margins = view.margins ?? [];
  // The margin card says what the vault's note does: for a take-out, that it moves the position
  // closer to liquidation only when the card can draw where liquidation goes.
  const marginCardSays = margins.length > 0 && margins.every((g) => g.add || (review.perp?.id === g.marketId && review.perp.margin?.before !== undefined && review.perp.position !== undefined));
  const trading = trades.length > 0 || cancels.length > 0 || margins.length > 0;
  const cancelling = cancels.length > 0 && trades.length === 0 && margins.length === 0;
  const marginOnly = margins.length > 0 && trades.length === 0 && cancels.length === 0;
  const positions = view.positions ?? [];
  const positioning = positions.length > 0;
  const collecting = positioning && positions.every((p) => p.kind === "decrease" && p.liquidity === "0");
  const adding = positioning && positions.some((p) => p.kind === "increase");
  const gasGrant = review.display.kind !== "evm_transaction" && ((review.display as { messages?: { type?: string }[] }).messages ?? []).some((m) => m.type === "fee_grant");
  const symbol = (key: string) => tokens[key]?.symbol ?? shortDenom(key);
  const named = (v: string) => validators[v] || shortAddress(v);
  const [typed, setTyped] = useState("");
  const { run, error, busy } = useRequest();
  const backend = useBackend();
  const coin = (c: Coin) => {
    const t = tokens[c.denom];
    return t ? `${formatUnits(c.amount, t.decimals)} ${t.symbol}` : `${c.amount} ${c.denom}`;
  };
  /** "0.000067 INJ": a fee's amount, short. */
  const shortCoin = (c: Coin) => {
    const t = tokens[c.denom];
    return t ? `${compactAmount(c.amount, t.decimals)} ${t.symbol}` : `${c.amount} ${c.denom}`;
  };
  /** "≈ $1.23" for coins Choice can price, else nothing. */
  const usd = (cs: Coin[]) => {
    let v = 0;
    for (const c of cs) {
      const t = tokens[c.denom];
      if (!t?.priceUsd) return null;
      v += usdValue(c.amount, t.decimals, t.priceUsd);
    }
    return cs.length ? `≈ ${formatUsd(v)}` : null;
  };
  const blocked = risk.level === "blocked";
  const needsWord = risk.confirm !== undefined && typed.trim() !== risk.confirm;

  const [device, setDevice] = useState<DeviceRequest | null>(null);
  async function confirm() {
    const sent = await run({ type: "confirm_send", digest: review.digest, ...(risk.confirm ? { confirm: typed.trim() } : {}) });
    if (!sent) return;
    if ("device" in sent) setDevice(sent.device);
    else onSent(sent);
  }
  /** The Ledger's signature, checked by the vault, then broadcast. */
  async function signed(sig: DeviceSignature): Promise<string | null> {
    const r = await backend.send({ type: "ledger_signed", digest: review.digest, ...sig });
    if (!r.ok) return r.error.message;
    onSent(r.result);
    return null;
  }

  return (
    <Screen
      top={
        <BackBar
          title={review.rescue ? "Review rescue" : positioning ? (adding ? "Review add" : collecting ? "Review collect" : "Review removal") : cancelling ? "Review cancel" : marginOnly ? "Review margin" : trading ? "Review order" : gasGrant ? "Review gas" : view.moves.length > 0 ? "Review move" : bridging ? "Review bridge" : swapping ? "Review swap" : approving ? "Review approval" : revoking ? "Review revoke" : voting ? "Review vote" : staking ? "Review staking" : converting ? "Review conversion" : "Review send"}
          onBack={onCancel}
        />
      }
      foot={
        device ? (
          <DeviceStep request={device} onSignature={signed} onCancel={() => setDevice(null)} />
        ) : (
        <>
          {error && <Callout level="red">{error}</Callout>}
          <button
            className={risk.level === "red" || blocked ? "btn btn-danger" : "btn btn-gold"}
            disabled={busy || blocked || needsWord}
            onClick={() => void confirm()}
          >
            {positioning
              ? busy
                ? adding
                  ? "Adding…"
                  : collecting
                  ? "Collecting…"
                  : "Removing…"
                : adding
                  ? "Confirm add"
                  : collecting
                  ? "Collect fees"
                  : "Confirm removal"
              : trading
              ? busy
                ? cancelling
                  ? "Cancelling…"
                  : "Placing…"
                : cancelling
                  ? "Confirm cancel"
                  : marginOnly
                  ? "Confirm margin"
                  : trades.every((t) => t.reduce && !t.limit && !t.trigger)
                    ? "Confirm close"
                    : "Confirm order"
              : bridging
              ? busy
                ? "Sending…"
                : minting
                  ? "Confirm"
                  : "Confirm and bridge"
              : swapping
              ? busy
                ? "Swapping…"
                : "Confirm swap"
              : approving
                ? busy
                  ? "Sending…"
                  : "Approve"
                : voting
                  ? busy
                    ? "Sending…"
                    : "Confirm vote"
                  : staking || revoking || view.moves.length > 0
                    ? busy
                      ? "Sending…"
                      : "Confirm"
                    : converting
                      ? busy
                        ? "Converting…"
                        : "Confirm and convert"
                      : busy
                        ? "Sending…"
                        : "Confirm and send"}
          </button>
          <button className="btn btn-quiet" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </>
        )
      }
    >
      {review.rescue && (
        <Callout level="amber">
          {review.rescue.second ? "Tokens not on the wallet's list go to your rescue address." : "Everything below goes to your rescue address."}{review.rescue.rest > 0 ? ` ${review.rescue.rest} more ${review.rescue.rest === 1 ? "message didn't" : "messages didn't"} fit: rescue again after this one.` : ""}
          {review.rescue.unrevocable ? ` ${review.rescue.unrevocable === 1 ? "A permission the wallet can't read stays" : `${review.rescue.unrevocable} permissions the wallet can't read stay`}: it can't revoke ${review.rescue.unrevocable === 1 ? "it" : "them"}.` : ""}
          {review.rescue.skipped?.length ? ` Left out, as the chain won't move ${review.rescue.skipped.length === 1 ? "it" : "them"}: ${review.rescue.skipped.join(", ")}.` : ""}
          {review.rescue.others?.length ? ` Next, with Rescue other tokens: ${review.rescue.others.length === 1 ? "1 token" : `${review.rescue.others.length} tokens`} not on the wallet's list, so none can stop this.` : ""}
        </Callout>
      )}
      {/* What the risk rules found comes first: it must never sit below the fold. */}
      {risk.findings
        // A plain description a card below says too, from the same decode (cardSays matches
        // them). Anything the rules warn about still shows.
        .filter((f) => !cardSays(f, view, marginCardSays))
        .map((f, i) => (
          <Callout key={i} level={f.level}>
            {visible(f.message)}
          </Callout>
        ))}
      {review.swap?.step === "swap" && <ValueLost lost={review.swap.valueLost} />}
      {review.position?.adding && review.position.adding.step !== "add" && (
        <p className="meta">
          To add to position #{review.position.id}, {review.position.adding.step === "approve" ? "Permit2 needs" : "the position manager needs Permit2's"} approval for {tokens[review.position.adding.token ?? ""]?.symbol ?? "this token"}, for this amount only.{" "}
          {review.position.adding.left === 0 ? "Then the add." : `${review.position.adding.left} more ${review.position.adding.left === 1 ? "approval" : "approvals"}, then the add.`}
        </p>
      )}
      {review.position?.adding?.permit2Unchecked && <Callout level="amber">The wallet couldn&apos;t check who else Permit2 lets spend this token. One could take what this approves.</Callout>}
      {review.swap?.permit2Unchecked && <Callout level="amber">The wallet couldn't check who else Permit2 lets spend this token. One could take what this approves.</Callout>}
      {/* A swap's steps still to come are said on its approval card. */}
      {review.swap && review.swap.left > 0 && view.approvals.length === 0 && <p className="meta">{review.swap.left === 1 ? "One more step after this." : "Two more steps after this."}</p>}
      {(review.bridge?.left || source) && (
        <p className="meta">
          {[source && sourceLine, review.bridge?.left && "Then the transfer itself."].filter(Boolean).join(" ")}
        </p>
      )}
      <SwapCards view={view} tokens={tokens} network={network} from={(review.display as { from?: string }).from ?? ""} {...(review.swap ? { step: review.swap } : {})} {...(review.bridge ? { bridge: review.bridge } : {})} usd={usd} />
      {view.sends.map((m, i) => (
        <div className="surface-hero" key={i}>
          <div className="eyebrow">You send</div>
          {m.coins.map((c) => (
            <Figure key={c.denom} coin={c} t={tokens[c.denom]} />
          ))}
          {usd(m.coins) && <div className="meta num" style={{ marginTop: 4, marginLeft: 46 }}>{usd(m.coins)}</div>}
          {m.coins.map((c) => {
            const real = realName(c.denom, tokens[c.denom]);
            return (
              real && (
                <div key={c.denom} className="meta mono" style={{ marginTop: 4, marginLeft: 46, wordBreak: "break-all" }}>
                  {real}
                </div>
              )
            );
          })}
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="eyebrow">To</div>
          <FullAddress address={m.to} />
          {entered.toLowerCase() !== m.to.toLowerCase() && (
            <div className="meta" style={{ marginTop: 4, wordBreak: "break-all" }}>
              You entered {entered}
            </div>
          )}
        </div>
      ))}
      {positions.map((p, i) => (
        <PositionCard key={`p${i}`} line={p} info={review.position} tokens={tokens} network={network} from={(review.display as { from?: string }).from ?? ""} usd={usd} />
      ))}
      {exitsOnly ? (
        <ExitsCard trades={trades} market={review.perp?.id === trades[0]!.marketId ? review.perp : null} />
      ) : (
        trades.map((t, i) => <TradeCard key={`t${i}`} trade={t} market={review.perp?.id === t.marketId ? review.perp : null} />)
      )}
      {margins.map((g, i) => {
        const m = review.perp?.id === g.marketId ? review.perp : null;
        const p = m?.position;
        const before = m?.margin?.before;
        const after = before === undefined ? undefined : before + (g.add ? 1 : -1) * Number(g.amount);
        // Where liquidation starts, as the chain counts it: with the funding the position owes.
        const liq = (margin: number) => (p && m?.margin ? positionAt({ long: p.long, quantity: p.quantity, entryPrice: p.entryPrice, margin: margin - (m.margin.owed ?? 0) }, p.entryPrice, m.margin.maintenance).liquidation : null);
        return (
          <div className="surface-hero" key={`g${i}`}>
            <div className="eyebrow">{g.add ? "You add margin" : "You take margin out"}</div>
            <div className="hero num" style={{ fontSize: 28 }}>
              {g.amount} {m?.quote ?? ""}
            </div>
            <div className="meta" title={g.marketId}>
              {m ? `${m.ticker}${p ? `, ${p.long ? "long" : "short"}` : ""}` : shortAddress(g.marketId)}
            </div>
            <hr className="divider" style={{ margin: "14px 0 12px" }} />
            <div className="rows">
              {before !== undefined && after !== undefined && (
                <div className="row">
                  <span>Margin</span>
                  <span className="num" title={`${before} → ${Number(after.toFixed(m!.quoteDecimals))} ${m!.quote}`}>
                    {before.toFixed(2)} → {after.toFixed(2)} {m!.quote}
                  </span>
                </div>
              )}
              {before !== undefined && after !== undefined && liq(before) !== null && (
                <div className="row">
                  <span>Liquidation near</span>
                  <span className="num">
                    {plainPrice(liq(before)!, 5)} → {liq(after) === null ? "None" : plainPrice(liq(after)!, 5)}
                  </span>
                </div>
              )}
              <div className="row">
                <span>{g.add ? "From" : "Back to"}</span>
                <span>{g.nonce === 0 ? "Your balance" : `Trading account ${g.nonce}`}</span>
              </div>
            </div>
          </div>
        );
      })}
      {/* Replacing an order (an edit): the old one in a line under the new one's card. */}
      {trades.length > 0 &&
        cancels.map((c, i) => {
          const m = review.perp?.id === c.marketId ? review.perp : null;
          const note = m?.cancels?.find((n) => n.hash.toLowerCase() === c.hash.toLowerCase());
          return (
            <p className="meta" key={`r${i}`} title={c.hash}>
              Replaces {note ? `your order (${note.what.charAt(0).toLowerCase()}${note.what.slice(1)})` : `order ${shortAddress(c.hash)}`}
              {m ? "" : ` on ${shortAddress(c.marketId)}`}
              {note?.back ? `. ${note.back} goes back to ${c.nonce === 0 ? "your balance" : `trading account ${c.nonce}`}.` : "."}
            </p>
          );
        })}
      {trades.length === 0 && cancels.map((c, i) => {
        const m = review.perp?.id === c.marketId ? review.perp : null;
        // The order as the host read it from the chain: what it is, and what it gives back.
        const note = m?.cancels?.find((n) => n.hash.toLowerCase() === c.hash.toLowerCase());
        return (
          <div className="surface-hero" key={`c${i}`}>
            <div className="eyebrow">You cancel an order</div>
            <div className="hero" style={{ fontSize: 22 }}>
              {m ? m.ticker : shortAddress(c.marketId)}
            </div>
            {note && <div className="meta">{note.what}</div>}
            <div className="meta mono" title={c.hash}>
              {shortAddress(c.hash)}
            </div>
            <hr className="divider" style={{ margin: "14px 0 12px" }} />
            <div className="rows">
              <div className="row">
                <span>Trading account</span>
                <span>{c.nonce === 0 ? "Default" : (accountName(c.nonce) ? `${accountName(c.nonce)} (${c.nonce})` : `${c.nonce}`)}</span>
              </div>
              {note ? (
                note.back && (
                  <div className="row">
                    <span>{c.nonce === 0 ? "Back to your balance" : `Back to trading account ${c.nonce}`}</span>
                    <span className="num">{note.back}</span>
                  </div>
                )
              ) : (
                <div className="row">
                  <span>What it held, if any</span>
                  <span>Back to the account</span>
                </div>
              )}
            </div>
          </div>
        );
      })}
      {movesByRoute(view.moves).map((r) => (
        <div className="surface-hero" key={`${r.from}-${r.to}`}>
          <div className="eyebrow">You move</div>
          {r.coins.map((coin, i) => (
            <Figure key={i} coin={coin} t={tokens[coin.denom]} />
          ))}
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="move-route">
            <span>
              <span className="eyebrow">From</span>
              <span>{reviewName(r.from)}</span>
            </span>
            <ArrowRightIcon size={16} aria-hidden="true" />
            <span>
              <span className="eyebrow">To</span>
              <span>{reviewName(r.to)}</span>
            </span>
          </div>
        </div>
      ))}
      {view.nfts.map((n, i) => (
        <div className="surface-hero" key={`n${i}`}>
          <div className="eyebrow">You send an NFT</div>
          <div className="hero num" style={{ fontSize: 24, wordBreak: "break-all" }}>
            {n.amount && n.amount !== "1" ? `${n.amount} × ` : ""}#{n.tokenId}
          </div>
          <div className="meta mono" style={{ marginTop: 4, wordBreak: "break-all" }}>
            Collection {n.collection}
          </div>
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="eyebrow">To</div>
          <FullAddress address={n.to} />
          {entered && entered.toLowerCase() !== n.to.toLowerCase() && (
            <div className="meta" style={{ marginTop: 4, wordBreak: "break-all" }}>
              You entered {entered}
            </div>
          )}
        </div>
      ))}
      {view.converts.map((cv, i) => (
        <div className="surface-hero" key={`c${i}`}>
          <div className="eyebrow">You convert · {formName(cv.from.denom)}</div>
          <Figure coin={cv.from} t={tokens[cv.from.denom]} />
          {realName(cv.from.denom, tokens[cv.from.denom]) && (
            <div className="meta mono" style={{ marginTop: 4, marginLeft: 46, wordBreak: "break-all" }}>
              {realName(cv.from.denom, tokens[cv.from.denom])}
            </div>
          )}
          <div className="convert-arrow" aria-hidden="true">
            <ArrowDownIcon size={18} />
          </div>
          <div className="eyebrow">You get · {formName(cv.to.denom)}</div>
          <Figure coin={cv.to} t={tokens[cv.to.denom]} />
          {usd([cv.to]) && <div className="meta num" style={{ marginTop: 4, marginLeft: 46 }}>{usd([cv.to])}</div>}
          {cv.recipient !== (review.display as { signer?: string }).signer && (
            <div className="meta" style={{ marginTop: 8, wordBreak: "break-all" }}>
              Delivered to {cv.recipient}
            </div>
          )}
          <p className="meta" style={{ marginTop: 10 }}>
            Same token, other form, one for one. Through Injective&apos;s CW20 adapter.
          </p>
        </div>
      ))}
      {view.votes.map((v, i) => (
        <div className="surface-hero" key={`v${i}`}>
          <div className="eyebrow">You vote</div>
          <div className="hero vote-choice">{VOTE_LABEL[v.option]}</div>
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="eyebrow">On proposal {v.proposal}</div>
          {proposals[v.proposal] && <div className="validator-name">{proposals[v.proposal]}</div>}
        </div>
      ))}
      {view.stakes.map((st, i) => (
        <div className="surface-hero" key={`s${i}`}>
          <div className="eyebrow">{STAKE_VERB[st.kind]}</div>
          {st.amount && <Figure coin={st.amount} t={tokens[st.amount.denom]} />}
          {st.kind === "claim" && rewards[st.validator] && rewards[st.validator] !== "0" && (
            <>
              <Figure coin={{ denom: "inj", amount: rewards[st.validator]! }} t={tokens["inj"]} />
              <div className="meta" style={{ marginTop: 4, marginLeft: 46 }}>
                At least this much: it grows each block.
              </div>
            </>
          )}
          {st.amount && usd([st.amount]) && <div className="meta num" style={{ marginTop: 4, marginLeft: 46 }}>{usd([st.amount])}</div>}
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="eyebrow">{st.to ? "From" : st.kind === "claim" ? "Rewards from" : "Validator"}</div>
          <div className="validator-name" title={st.validator}>
            {named(st.validator)}
          </div>
          {st.to && (
            <>
              <div className="eyebrow" style={{ marginTop: 10 }}>
                To
              </div>
              <div className="validator-name" title={st.to}>
                {named(st.to)}
              </div>
            </>
          )}
        </div>
      ))}
      {revoking && (
        <div className="surface-hero">
          <div className="eyebrow">You take back</div>
          <ul className="revoke-list">
            {view.revokes.map((r, i) => (
              <li key={i}>
                {r.kind === "grant" && (
                  <>
                    {permissionName(r.msgTypeUrl)} <span className="meta mono">· {shortAddress(r.grantee)}</span>
                  </>
                )}
                {r.kind === "fee" && (
                  <>
                    Fee allowance <span className="meta mono">· {shortAddress(r.grantee)}</span>
                  </>
                )}
                {r.kind === "rewards" && <>Staking rewards come to this account again</>}
                {r.kind === "allowance" && (
                  <>
                    {symbol(r.token)} allowance <span className="meta mono">· {shortAddress(r.spender)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {view.others.map((o, i) => (
        <div className="surface" key={`o${i}`}>
          <div className="eyebrow">Other message</div>
          <code className="mono">{o}</code>
        </div>
      ))}
      <div className="well rows">
        <div className="row">
          <span>Network fee</span>
          {/* In dollars when priced, else the amount short; on hover, a tap or a key press the
              exact amount, and the endpoint that simulated it (docs/SECURITY.md: the review
              names it). */}
          <Detailed more={[view.fee.map(coin).join(" + "), `${view.evm ? "Estimated" : "Simulated"} on ${review.checkedBy}`]}>{usd(view.fee)?.replace("≈ <", "Under ") ?? (view.fee.map(shortCoin).join(" + ") || "None")}</Detailed>
        </div>
        {review.dataFee && source && (
          <div className="row">
            <span>Ethereum data fee</span>
            <span className="num">Up to {coin({ denom: `native:${review.display.chain}`, amount: review.dataFee })}</span>
          </div>
        )}
        {view.swaps.map((sw, i) => (
          <div className="row" key={`fee${i}`}>
            <span>Choice fee</span>
            <span>{sw.feeBps > 0 ? `${(sw.feeBps / 100).toFixed(2)}%` : "None"}</span>
          </div>
        ))}
        <div className="row">
          <span>Network</span>
          <span>
            {review.display.kind === "solana_transaction" ? NETWORKS[network].solana.name : source ? networkName(review.display as unknown as Record<string, unknown>, network) : network === "testnet" ? "Injective testnet" : "Injective"}
            {view.evm && !source ? " (EVM)" : ""}
          </span>
        </div>
        {view.memo && (
          <div className="row">
            <span>Memo</span>
            <span>{view.memo}</span>
          </div>
        )}
      </div>
      {(view.sends.length > 0 || view.nfts.length > 0) && !review.rescue && <p className="meta">Check the amount and the whole address. A send can&apos;t be undone.</p>}
      {risk.confirm && (
        <label className="field">
          <span className="eyebrow">Type {risk.confirm} to continue</span>
          <input className="input" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
      )}
    </Screen>
  );
}


/** How the vault's venue names read in a sentence. */
const VENUE_TEXT: Record<string, string> = { Solidly: "a Solidly pool", "INJ orderbook": "the INJ orderbook", Adapter: "an adapter contract", Infinity: "an Infinity pool" };

/** A swap and the approvals before it, as the vault read them. `step` is the wallet's own
 *  swap step (Choice's expected amount; approvals are this swap's amount). */
export function SwapCards({
  view,
  tokens,
  network,
  from,
  step,
  bridge,
  usd,
  compact = false,
}: {
  view: Shown;
  tokens: Record<string, TokenInfo>;
  network: NetworkId;
  from: string;
  step?: SwapStepInfo;
  /** A bridge transfer's step, as its quote said. */
  bridge?: BridgeStepInfo;
  usd?: (cs: Coin[]) => string | null;
  /** Smaller figures, for the approval window. */
  compact?: boolean;
}) {
  const max = compact ? 20 : 28;
  // A minimum shown to 6 decimals, rounded down: what arrives is never less than it says.
  const floored = (c: Coin): Coin => {
    const t = tokens[c.denom];
    if (!t || t.decimals <= 6) return c;
    const unit = 10n ** BigInt(t.decimals - 6);
    return { ...c, amount: (BigInt(c.amount) - (BigInt(c.amount) % unit)).toString() };
  };
  return (
    <>
      {view.bridges.map((b, i) => (
        <BridgeCard key={`b${i}`} line={b} tokens={tokens} from={from} {...(bridge ? { info: bridge } : {})} />
      ))}
      {view.mints.map((m, i) => (
        <MintCard key={`m${i}`} line={m} tokens={tokens} from={from} />
      ))}
      {view.swaps.map((sw, i) => {
        // The approval window's: two rows, what goes and what comes, the arrow between.
        if (compact)
          return (
            <div className="surface-hero swap-card compact" key={`w${i}`}>
              <div className="eyebrow swap-label">Swap</div>
              <div className="swap-line">
                <Figure coin={sw.from} t={tokens[sw.from.denom]} max={max} />
                <span className="meta">You pay</span>
              </div>
              {realName(sw.from.denom, tokens[sw.from.denom]) && (
                <div className="meta mono" style={{ marginTop: 4, wordBreak: "break-all" }}>
                  {realName(sw.from.denom, tokens[sw.from.denom])}
                </div>
              )}
              <div className="swap-divider" aria-hidden="true">
                <span className="convert-arrow">
                  <ArrowDownIcon size={14} />
                </span>
              </div>
              <div className="swap-line">
                <Figure coin={floored(sw.minimum)} t={tokens[sw.minimum.denom]} max={max} />
                <span className="meta">At least</span>
              </div>
              {realName(sw.minimum.denom, tokens[sw.minimum.denom]) && (
                <div className="meta mono" style={{ marginTop: 4, wordBreak: "break-all" }}>
                  {realName(sw.minimum.denom, tokens[sw.minimum.denom])}
                </div>
              )}
              {sw.recipient.toLowerCase() !== from.toLowerCase() && (
                <div className="meta danger-text" style={{ marginTop: 8, wordBreak: "break-all" }}>
                  Paid to {sw.recipient}
                </div>
              )}
              {sw.venues.length > 0 && (
                <p className="meta swap-via" title="If less than the minimum would arrive, the swap fails and only the network fee is spent.">
                  Through {sw.venues.map((v) => VENUE_TEXT[v] ?? v).join(", ")} · at least the minimum, or no swap
                </p>
              )}
            </div>
          );
        // The swap form's two cards, as signed: what goes, and the least that comes (the
        // headline, exact); Choice's expected amount, the rate and the route beneath.
        const tFrom = tokens[sw.from.denom];
        const tTo = tokens[sw.minimum.denom];
        const rate =
          step && tFrom && tTo && BigInt(sw.from.amount) > 0n ? readableAmount(((BigInt(step.expectedOut) * 10n ** BigInt(tFrom.decimals)) / BigInt(sw.from.amount)).toString(), tTo.decimals) : null;
        return (
          <div className="swap-review" key={`w${i}`}>
            <section className="swap-card" aria-label="You swap">
              <span className="eyebrow">You swap</span>
              <Figure coin={sw.from} t={tFrom} max={max} group />
              {usd?.([sw.from]) && <div className="meta num swap-review-sub">{usd?.([sw.from])}</div>}
              {realName(sw.from.denom, tFrom) && <TokenId text={realName(sw.from.denom, tFrom)!} />}
            </section>
            <span className="swap-flip" aria-hidden="true">
              <ArrowDownIcon size={16} />
            </span>
            <section className="swap-card swap-get ready" aria-label="You get at least">
              <span className="eyebrow">You get at least</span>
              <Figure coin={floored(sw.minimum)} t={tTo} max={max} group />
              {usd?.([floored(sw.minimum)]) && <div className="meta num swap-review-sub">{usd?.([floored(sw.minimum)])}</div>}
              {realName(sw.minimum.denom, tTo) && <TokenId text={realName(sw.minimum.denom, tTo)!} />}
            </section>
            {sw.recipient.toLowerCase() !== from.toLowerCase() && <div className="meta danger-text swap-review-paid">Paid to {sw.recipient}</div>}
            <div className="rows swap-review-facts">
              {step && tTo && (
                <div className="row">
                  <span>Expected</span>
                  <span className="num">
                    {readableAmount(step.expectedOut, tTo.decimals)} {tTo.symbol}
                  </span>
                </div>
              )}
              {rate && tFrom && tTo && (
                <div className="row">
                  <span>Rate</span>
                  <span className="num">
                    1 {tFrom.symbol} ≈ {rate} {tTo.symbol}
                  </span>
                </div>
              )}
              {sw.venues.length > 0 && (
                <div className="row" title="If less than the minimum would arrive, the swap fails and only the network fee is spent.">
                  <span>Route</span>
                  <span>{sw.venues.map((v) => VENUE_TEXT[v] ?? v).join(", ")}</span>
                </div>
              )}
            </div>
          </div>
        );
      })}
      {view.approvals.map((a, i) => {
        const who = spenderName(network, a.spender) ?? shortAddress(a.spender);
        const until = a.until ? new Date(a.until * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
        // What comes after, said once here: the swap's own steps (a bridge says its own).
        const then = step ? (step.left === 0 ? "" : step.left === 1 ? "Then the swap." : "Then one more approval, and the swap.") : "";
        // Turbo's: all of the token, standing (Permit2's until the setting ends).
        const all = BigInt(a.amount) >= 2n ** 100n;
        // How long, as signed: Permit2's end decoded from the call (never the setting's), and
        // the token's own approval to Permit2, which has none.
        const allEnd = a.via === "permit2" && a.until !== undefined && a.until < TURBO_FOREVER ? `until ${new Date(a.until * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "until you revoke it";
        if (all) {
          return (
            <div className="surface-hero" key={`a${i}`}>
              <div className="eyebrow" title={a.token}>
                Approve <span style={{ textTransform: "none" }}>{tokens[a.token]?.symbol ?? shortDenom(a.token)}</span> for {step ? "swaps" : "spending"}
              </div>
              <div className="hero" style={{ fontSize: 28, marginTop: 8 }}>Unlimited</div>
              <p className="meta" style={{ marginTop: 10 }}>
                {step?.turbo !== undefined ? "Turbo: " : ""}
                <span title={a.spender}>{who}</span> can take any amount
                {a.via === "permit2" ? " through Permit2" : ""}
                , {allEnd}. {then}
              </p>
            </div>
          );
        }
        return (
          <div className="surface-hero" key={`a${i}`}>
            <div className="eyebrow" title={a.token}>
              {step ? "Approve" : bridge ? "Approve" : "You approve"} <span style={{ textTransform: "none" }}>{tokens[a.token]?.symbol ?? shortDenom(a.token)}</span>
              {step ? " for this swap" : bridge ? " for this transfer" : ""}
            </div>
            <Figure coin={{ denom: a.token, amount: a.amount }} t={tokens[a.token]} bare />
            <p className="meta" style={{ marginTop: 10 }}>
              <span title={a.spender}>{who}</span> can take {step || bridge ? "exactly this" : "up to this"}
              {a.via === "permit2" ? " through Permit2" : ""}
              {until ? `, until ${until}` : ""}. {then}
            </p>
          </div>
        );
      })}
    </>
  );
}

export const VOTE_LABEL: Record<VoteLine["option"], string> = { yes: "Yes", no: "No", abstain: "Abstain", no_with_veto: "No with veto" };

const STAKE_VERB: Record<StakeLine["kind"], string> = {
  stake: "You stake",
  unstake: "You unstake",
  move: "You move",
  claim: "You claim",
  cancel: "You stake again",
  give: "You give stake",
};

const POLL_MS = 1500;
const POLL_TRIES = 40;
/** A bridge transfer takes Circle seconds to minutes (about 20 from a chain Circle waits on
 *  Ethereum's finality for): asked every 3 s for 40 minutes. */
const BRIDGE_POLL_MS = 3000;
const BRIDGE_TRIES = 800;

/** "30 seconds", "2 minutes", "20 minutes". */
export function about(ms: number): string {
  if (ms < 90_000) return `${Math.max(1, Math.round(ms / 1000))} seconds`;
  return `${Math.round(ms / 60_000)} minutes`;
}

export function SentView({
  sent,
  onDone,
  onLanded,
  onSave,
  onNext,
  nextLabel = "Next step",
  summary,
  converting = false,
  done,
  bridge,
  finishAfterMs = 60_000,
  onFinish,
  onRetry,
  onCloseNow,
}: {
  sent: Sent;
  onDone: () => void;
  /** It landed (or failed): what it changed is read again. */
  onLanded?: () => void;
  /** Offered when the recipient isn't saved yet: save it to the address book. */
  onSave?: (() => void) | undefined;
  /** A swap's next step, offered once this one is in a block. */
  onNext?: (() => void) | undefined;
  /** What the next step's button says. */
  nextLabel?: string;
  /** A plain send, in words: how much, and to whom. */
  summary?: { amount: string; to: string } | undefined;
  converting?: boolean;
  done?: string;
  /** A bridge transfer's burn, on `from` (a chain key): followed, once in a block, until it
   *  lands on `to` (a name). */
  bridge?: { from: string; to: string } | undefined;
  /** How long a confirmed transfer waits for someone else to mint it (Choice's bridge service,
   *  into Injective) before this account is offered to (`onFinish`). */
  finishAfterMs?: number;
  onFinish?: (() => void) | undefined;
  /** Offered when it failed: the same request built again, on what the chain says now (a
   *  fresh mark). Resolves to why it can't be, if it can't. */
  onRetry?: (() => Promise<string | null>) | undefined;
  /** Offered when the mark passed a trigger order's price before it landed: close the
   *  position at the mark now. Resolves to why it can't be, if it can't. */
  onCloseNow?: (() => Promise<string | null>) | undefined;
}) {
  const backend = useBackend();
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [state, setState] = useState<TxState | { state: "slow" }>({ state: "pending" });
  const [crossing, setCrossing] = useState<BridgeStatus | null>(null);
  /** When the transfer was first seen confirmed and not yet minted. */
  const [readyAt, setReadyAt] = useState<number | null>(null);
  const [, setNow] = useState(0);

  useEffect(() => {
    let live = true;
    let tries = 0;
    async function tick() {
      if (!live) return;
      try {
        // A poll: it doesn't restart the auto-lock timer (run-2 C10).
        const r = await backend.send({ type: "tx_status", hash: sent.hash, ...(sent.chain ? { chain: sent.chain } : {}), poll: true });
        if (!live) return;
        if (r.ok && r.result.state !== "pending") {
          setState(r.result);
          onLanded?.();
          return;
        }
      } catch {
        // Keep polling; the next try may get through.
      }
      if (++tries < POLL_TRIES) setTimeout(() => void tick(), POLL_MS);
      else setState({ state: "slow" });
    }
    void tick();
    return () => {
      live = false;
    };
  }, [sent.hash]);

  // Once the burn is in a block: Circle attests it, then it is minted on the destination
  // (by Circle, Choice's bridge service, or this account).
  useEffect(() => {
    if (!bridge || state.state !== "success") return;
    let live = true;
    let tries = 0;
    async function tick() {
      if (!live) return;
      try {
        const r = await backend.send({ type: "bridge_status", from: bridge!.from, hash: sent.hash, poll: true });
        if (!live) return;
        if (r.ok) {
          setCrossing(r.result);
          if (r.result.phase === "ready" || r.result.phase === "stuck") setReadyAt((t) => t ?? Date.now());
          if (r.result.phase === "delivered") return;
        }
      } catch {
        // Keep asking; the next try may get through.
      }
      setNow(Date.now());
      if (++tries < BRIDGE_TRIES) setTimeout(() => void tick(), BRIDGE_POLL_MS);
    }
    void tick();
    return () => {
      live = false;
    };
  }, [sent.hash, state.state, bridge?.from]);

  const s = state.state;
  let title = { pending: converting ? "Converting" : "Sending", slow: "Not confirmed yet", success: done ?? (converting ? "Converted" : "Sent"), failed: "Failed" }[s];
  let lead = {
    pending: "This usually takes a few seconds.",
    slow: "Check the explorer for its status.",
    success: "It went through.",
    failed: ("log" in state && state.log) || "The network rejected it.",
  }[s];
  // It went out and no answer said it arrived: it may still land, so it isn't sent again.
  if (sent.unconfirmed && s === "pending") lead = "It went out, but no node confirmed it. Wait for it here before sending again.";
  if (sent.unconfirmed && s === "slow") lead = "No node has confirmed it. Check the explorer before sending again.";
  let icon: string = s;
  // This account may mint it, once whoever else would has had its chance.
  const finish = bridge && onFinish && crossing?.selfMint && (crossing.phase === "stuck" || (crossing.phase === "ready" && readyAt !== null && Date.now() - readyAt >= finishAfterMs));
  if (bridge && s === "success") {
    const phase = crossing?.phase ?? "pending";
    const to = bridge.to;
    title = phase === "delivered" ? `Arrived on ${to}` : finish ? "Not minted yet" : phase === "stuck" ? "Not delivered yet" : `Bridging to ${to}`;
    lead = finish
      ? `Nobody has minted it on ${to} yet. You can, for its network fee.`
      : {
          pending: "Circle is picking it up.",
          attesting: `Circle is confirming it, usually in ${about(crossing?.etaMs ?? 30_000)}.`,
          delivering: `Circle is delivering it on ${to}.`,
          ready: crossing?.selfMint ? `Confirmed. It's being minted on ${to}.` : `Confirmed. Choice's bridge contract mints it on ${to}.`,
          delivered: `It's in your balance on ${to}.`,
          stuck: "Circle hasn't delivered it. Anyone can complete it from the bridge site.",
        }[phase];
    icon = phase === "delivered" ? "success" : finish || phase === "stuck" ? "slow" : "pending";
  }
  // A failed trigger order whose price the mark passed: close the whole position at the mark
  // (the failure doesn't say which level of several it was), or build it again.
  const closeOffered = !!onCloseNow && s === "failed" && "passed" in state && !!state.passed && !retryError;
  const retryOffered = !!onRetry && s === "failed" && !retryError;
  return (
    <Screen
      foot={
        <>
          {finish ? (
            <button className="btn btn-gold" onClick={onFinish}>
              Finish it here
            </button>
          ) : onNext && s === "success" ? (
            <button className="btn btn-gold" onClick={onNext}>
              {nextLabel}
            </button>
          ) : closeOffered ? (
            <button
              className="btn btn-gold"
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                const why = await onCloseNow();
                setRetrying(false);
                setRetryError(why);
              }}
            >
              {retrying ? "Checking…" : "Close whole position"}
            </button>
          ) : null}
          {retryOffered ? (
            <button
              className={closeOffered ? "btn" : "btn btn-gold"}
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                const why = await onRetry();
                setRetrying(false);
                setRetryError(why);
              }}
            >
              {retrying ? "Checking…" : "Try again"}
            </button>
          ) : null}
          {finish || (onNext && s === "success") ? null : (
            <button className={onNext || closeOffered || retryOffered ? "btn" : "btn btn-gold"} onClick={onDone}>
              Done
            </button>
          )}
          {crossing?.mintUrl ? (
            <button className="btn btn-quiet" onClick={() => backend.openLink(crossing.mintUrl!)}>
              View on {bridge?.to} <ExternalIcon size={16} />
            </button>
          ) : (
            <button className="btn btn-quiet" onClick={() => backend.openLink(crossing?.phase === "stuck" ? crossing.track : sent.explorer)}>
              {crossing?.phase === "stuck" ? "Open the bridge site" : "View on explorer"} <ExternalIcon size={16} />
            </button>
          )}
          {onSave && s !== "failed" && (
            <button className="btn btn-quiet" onClick={onSave}>
              Save address
            </button>
          )}
        </>
      }
    >
      <div className="status">
        <span className={`status-icon ${icon}`}>
          {icon === "success" && <CheckIcon size={30} />}
          {icon === "failed" && <CloseIcon size={28} />}
          {icon === "slow" && <ClockIcon size={28} />}
        </span>
        <h1 className="page-title">{title}</h1>
        {summary && s !== "failed" && (
          <p className="sent-summary">
            <strong className="num">{summary.amount}</strong>
            <span className="meta" title={summary.to}>to {shortAddress(summary.to)}</span>
          </p>
        )}
        <p className={s === "failed" ? "error" : "lead"}>{retryError ?? lead}</p>
        <code className="pill mono" title={sent.hash} data-hash={sent.hash}>
          {shortAddress(sent.hash)}
        </code>
      </div>
    </Screen>
  );
}

/** The chain a request is signed for: an EVM chain by its name (Injective's EVM side marked
 *  so; an added one with its ID, said to be added), Solana's cluster, or Injective. */
export function networkName(d: Record<string, unknown>, network: NetworkId): string {
  const net = NETWORKS[network];
  const kind = d["kind"];
  if (kind === "solana_transaction" || kind === "solana_message") return net.solana.name;
  const chain = typeof d["chain"] === "string" ? d["chain"] : "";
  // Injective's EIP-712 domain is an Injective transaction, whichever EVM chain the site
  // asked on: it takes effect on Injective (run-2 C16).
  if (kind === "evm_typed_data" && typeof d["injective_tx"] === "object" && d["injective_tx"] !== null) {
    const via = chainByCaip2(network, chain);
    if (via?.kind !== "evm") return net.name;
    // An added chain is named by the user or a site: its ID goes with the name.
    return `${net.name} (asked on ${via.added ? `${via.name}, added chain ${via.chainId}` : via.name})`;
  }
  if (chain.startsWith("eip155:")) {
    const c = chainByCaip2(network, chain);
    // An added chain is named by the user (or a site), so its ID goes with the name.
    if (c?.kind === "evm") return c.added ? `${c.name} (added chain ${c.chainId})` : c.name;
    const added = typeof d["network"] === "object" && d["network"] !== null && (d["network"] as { added?: unknown }).added === true;
    if (added) return `Added chain ${chain.slice("eip155:".length)}`;
    return `${net.name}${kind === "evm_transaction" ? " (EVM)" : ""}`;
  }
  return net.name;
}

/** A derivative market order: what it opens or closes, its worst price and the margin. The
 *  market's name and units are the host's read it was graded against (`market`); without
 *  one, its ID and no units. */
/** Take profits and a stop loss on one position, set together: its size once, then each order
 *  in a row, where it fires and what closing there makes after the fee. How it fills (the
 *  worst price, and what that makes) and the fee, on hover. */
/** Under 0.5% from the mark: it can move that far while the review is open, and the chain
 *  checks a trigger against the mark when the transaction lands. */
const NEAR_MARK = 0.005;

function NearMark({ triggers, m }: { triggers: number[]; m: PerpReviewMarket | null }) {
  if (!m?.mark) return null;
  const gap = Math.min(...triggers.map((t) => Math.abs(t - m.mark!) / m.mark!));
  if (!(gap < NEAR_MARK)) return null;
  return (
    <p className="meta warn" style={{ marginTop: 10 }}>
      The mark is {plainPrice(m.mark)}, {(gap * 100).toFixed(2)}% away. If it passes before this lands, the chain refuses it.
    </p>
  );
}

function ExitsCard({ trades, market: m }: { trades: TradeLine[]; market: PerpReviewMarket | null }) {
  const first = trades[0]!;
  const base = m?.base ?? "";
  const quote = m?.quote ?? "";
  const long = first.side === "sell";
  const entry = m?.position?.entryPrice;
  const dp = Math.min(m?.quoteDecimals ?? 6, 6);
  const pnl = (t: TradeLine, price: number) => (entry !== undefined && m ? closePnl({ long, quantity: Number(t.quantity), entryPrice: entry }, price, m.takerFee) : null);
  const exact = (v: number) => `${v >= 0 ? "+" : "-"}${String(Number(Math.abs(v).toFixed(dp)))} ${quote}`;
  const short = (v: number) => (Math.abs(v) >= 0.01 ? `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(2)} ${quote}` : exact(v));
  const takes = trades.filter((t) => t.trigger!.kind === "take").length;
  const stops = trades.length - takes;
  const size = m?.position?.quantity !== undefined ? String(m.position.quantity) : first.quantity;
  return (
    <div className="surface-hero">
      <div className="eyebrow">
        {[takes > 0 && (takes > 1 ? `${takes} take profits` : "Take profit"), stops > 0 && (stops > 1 ? `${stops} stop losses` : "stop loss")].filter(Boolean).join(" and ").replace(/^s/, "S")} on a {long ? "long" : "short"}
      </div>
      <div className="hero num" style={{ fontSize: 28 }}>
        {size} {base}
      </div>
      <div className="meta" title={first.marketId}>
        {m ? m.ticker : shortAddress(first.marketId)}
      </div>
      <hr className="divider" style={{ margin: "14px 0 12px" }} />
      <div className="rows">
        {trades.map((t, i) => {
          const trig = t.trigger!;
          const atTrigger = pnl(t, Number(trig.price));
          const atWorst = pnl(t, Number(t.price));
          const fee = m ? String(Number((Number(t.price) * Number(t.quantity) * m.takerFee).toFixed(dp))) : null;
          const how = [
            `Fires when the mark ${trig.rising ? "rises" : "falls"} to ${trig.price}, then ${t.side === "buy" ? "buys at most" : "sells at least"} ${t.price} ${quote}${base ? ` per ${base}` : ""}.`,
            atWorst !== null ? `At that price: ${exact(atWorst)}.` : "",
            fee !== null ? `Trading fee at most ${fee} ${quote}.` : "",
          ].filter(Boolean).join(" ");
          return (
            <div className="row" key={i} title={how}>
              <span>
                {trig.kind === "take" ? "Take profit" : "Stop loss"} at <span className="num">{trig.price}</span>
                {t.quantity !== size ? `, ${t.quantity} ${base}` : ""}
              </span>
              <span className={`num ${atTrigger === null ? "" : atTrigger >= 0 ? "up" : "down"}`}>{atTrigger === null ? "" : short(atTrigger)}</span>
            </div>
          );
        })}
        {first.nonce !== 0 && (
          <div className="row">
            <span>Trading account</span>
            <span>{accountName(first.nonce) ? `${accountName(first.nonce)} (${first.nonce})` : `${first.nonce}`}</span>
          </div>
        )}
      </div>
      <NearMark triggers={trades.map((t) => Number(t.trigger!.price))} m={m} />
    </div>
  );
}

function TradeCard({ trade, market: m }: { trade: TradeLine; market: PerpReviewMarket | null }) {
  const base = m?.base ?? "";
  const quote = m?.quote ?? "";
  const long = trade.side === "buy" ? !trade.reduce : trade.reduce;
  // The chain takes the taker fee with the margin; the order doesn't carry it, so it is worked
  // out here from the market's rate: at most, since it is on the worst price. A post-only
  // order only makes, so the maker rate (none for a rebate).
  const feeMost = m ? Number(trade.price) * Number(trade.quantity) * (trade.postOnly ? Math.max(0, m.makerFee ?? m.takerFee) : m.takerFee) : null;
  // A close: what it makes or loses after the fee, where the book says it fills and at the
  // worst price the order allows.
  const closing = trade.reduce && m?.close ? m.close : null;
  // A take profit or stop loss: the profit or loss when it fires, from the position's entry.
  const trig = trade.trigger ?? null;
  // A stop-limit opens a position when it fires; the others close one.
  const opening = trig !== null && !trade.reduce;
  const entry = closing?.entryPrice ?? (trig && !opening ? m?.position?.entryPrice : undefined);
  const pnlAt = (price: number) => (entry !== undefined && m ? closePnl({ long, quantity: Number(trade.quantity), entryPrice: entry }, price, m.takerFee) : 0);
  const quoteAmount = (v: number) => `${v >= 0 ? "+" : "-"}${String(Number(Math.abs(v).toFixed(Math.min(m?.quoteDecimals ?? 6, 6))))} ${quote}`;
  /** A PnL to the cent (the exact one on hover); under a cent, its digits. */
  const short = (v: number) => (Math.abs(v) >= 0.01 ? `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(2)} ${quote}` : quoteAmount(v));
  // A market close: what it comes to is the point, so the PnL leads and the rest stays small.
  // The fee is in the PnL; the worst price is what the order allows, and what that would make.
  if (closing && !trig && !trade.limit) {
    const expected = pnlAt(closing.expectedPrice);
    const worst = pnlAt(Number(trade.price));
    const cents = (v: number) => `${v >= 0 ? "+" : "-"}${Math.abs(v) >= 0.01 ? Math.abs(v).toFixed(2) : String(Number(Math.abs(v).toFixed(Math.min(m?.quoteDecimals ?? 6, 6))))}`;
    return (
      <div className="surface-hero close-card">
        <div className="close-head">
          <span className="eyebrow">Close {long ? "long" : "short"}</span>
          <span className="meta" title={trade.marketId}>
            {m ? m.ticker : shortAddress(trade.marketId)}
          </span>
        </div>
        <div className="hero num" style={{ fontSize: 28 }}>
          {trade.quantity}<span className="unit">{base}</span>
        </div>
        <div className={`close-pnl ${expected >= 0 ? "up" : "down"}`}>
          <span className="close-label">Expected PnL</span>
          <span className="close-big num" title={`${quoteAmount(expected)}, after a fee of at most ${feeMost === null ? "?" : String(Number(feeMost.toFixed(Math.min(m!.quoteDecimals, 6))))} ${quote}`}>
            {cents(expected)} <span className="unit">{quote}</span>
          </span>
          <span className="close-label">
            At worst, {trade.price} {quote}
          </span>
          <span className={`num close-small ${worst >= 0 ? "up" : "down"}`} title={quoteAmount(worst)}>
            {cents(worst)} {quote}
          </span>
        </div>
        {trade.nonce !== 0 && (
          <div className="meta close-account">From {accountName(trade.nonce) ? `${accountName(trade.nonce)} (${trade.nonce})` : `trading account ${trade.nonce}`}</div>
        )}
      </div>
    );
  }
  return (
    <div className="surface-hero">
      <div className="eyebrow">
        {opening
          ? `Stop-limit order: open a ${long ? "long" : "short"}`
          : trig
          ? `${trig.kind === "take" ? "Take profit" : "Stop loss"} on a ${long ? "long" : "short"}${trade.limit ? ", at its price" : ""}`
          : trade.limit
          ? `${trade.postOnly ? "Post-only limit" : "Limit"} order: ${trade.reduce ? `reduce a ${long ? "long" : "short"}` : `open a ${long ? "long" : "short"}`}`
          : trade.reduce
            ? `You close a ${long ? "long" : "short"}`
            : `You open a ${long ? "long" : "short"}`}
      </div>
      <div className="hero num" style={{ fontSize: 28 }}>
        {trade.quantity} {base}
      </div>
      <div className="meta" title={trade.marketId}>
        {m ? m.ticker : shortAddress(trade.marketId)}
      </div>
      <hr className="divider" style={{ margin: "14px 0 12px" }} />
      <div className="rows">
        {trig && (
          <div className="row">
            <span>Mark {trig.rising ? "rises" : "falls"} to</span>
            <span className="num">{trig.price}</span>
          </div>
        )}
        <div className="row">
          <span>{trig ? (trade.limit ? (trade.side === "buy" ? "Then buys at or under" : "Then sells at or over") : trade.side === "buy" ? "Then buys at most" : "Then sells at least") : trade.limit ? (trade.side === "buy" ? "Buys at or under" : "Sells at or over") : trade.side === "buy" ? "Price, at most" : "Price, at least"}</span>
          <span className="num" title={`${trade.price} ${quote}${base ? ` per ${base}` : ""}`}>
            {trade.price}
          </span>
        </div>
        {!trade.reduce && (
          <div className="row">
            <span>{trade.nonce === 0 ? "Margin from your balance" : `Margin from trading account ${trade.nonce}`}</span>
            <span className="num">
              {trade.margin} {quote}
            </span>
          </div>
        )}
        {feeMost !== null && (
          <div className="row">
            <span>Trading fee, at most</span>
            <span className="num">
              {String(Number(feeMost.toFixed(Math.min(m!.quoteDecimals, 6))))} {quote}
            </span>
          </div>
        )}
        {trig && entry !== undefined && (
          <>
            <div className="row">
              <span>PnL at the trigger</span>
              <span className={`num ${pnlAt(Number(trig.price)) >= 0 ? "up" : "down"}`} title={`${quoteAmount(pnlAt(Number(trig.price)))}, after the fee`}>
                {short(pnlAt(Number(trig.price)))}
              </span>
            </div>
            {!trade.limit && (
              <div className="row">
                <span>PnL at the worst price</span>
                <span className={`num ${pnlAt(Number(trade.price)) >= 0 ? "up" : "down"}`} title={quoteAmount(pnlAt(Number(trade.price)))}>
                  {short(pnlAt(Number(trade.price)))}
                </span>
              </div>
            )}
          </>
        )}
        {closing && (
          <>
            <div className="row">
              <span>Expected PnL, after fee</span>
              <span className={`num ${pnlAt(closing.expectedPrice) >= 0 ? "up" : "down"}`}>{quoteAmount(pnlAt(closing.expectedPrice))}</span>
            </div>
            <div className="row">
              <span>PnL at the worst price</span>
              <span className={`num ${pnlAt(Number(trade.price)) >= 0 ? "up" : "down"}`}>{quoteAmount(pnlAt(Number(trade.price)))}</span>
            </div>
          </>
        )}
        <div className="row">
          <span>Trading account</span>
          <span>{trade.nonce === 0 ? "Default" : (accountName(trade.nonce) ? `${accountName(trade.nonce)} (${trade.nonce})` : `${trade.nonce}`)}</span>
        </div>
      </div>
      {trade.trigger && <NearMark triggers={[Number(trade.trigger.price)]} m={m} />}
    </div>
  );
}
