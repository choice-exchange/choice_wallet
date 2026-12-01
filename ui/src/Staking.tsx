// Staking, the Stake tab's first pane: what is staked with which validator, rewards waiting to
// be claimed, what is unstaking and when it returns. Actions (stake, unstake, move, claim,
// cancel an unstaking) go to the same review screen as a send.

import { formatShort, parseUnits, usdValue } from "@choice-wallet/chain";
import { inputText, stakeMax } from "./amount";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";

import { useBackend } from "./backend";
import { CheckIcon, ClockIcon, GiftIcon, LockIcon } from "./icons";
import { BackBar, Callout, formatUsd, Screen, shortAddress } from "./kit";
import { TokenMark } from "./TokenMark";
import type { Balance, SendReview, StakeRequest, StakingSummary, ValidatorInfo } from "./protocol";
import { useRequest } from "./request";

const DECIMALS = 18;
const inj = (a: string | bigint) => `${formatShort(a, DECIMALS, 4)} INJ`;
const pct = (n: number) => `${Number((n * 100).toFixed(1))}%`;

type Sub =
  | { name: "main" }
  | { name: "stake"; validator: string }
  | { name: "pick"; purpose: "stake" | "move"; from?: string }
  | { name: "amount"; action: "stake" | "unstake" | "move"; validator: string; to?: string };

type ViewProps = {
  /** The INJ in the balance, to stake from; absent until it is read. */
  balance: Balance | undefined;
  /** Dollar values are on. */
  prices: boolean;
  canSign: boolean;
  /** The review, with validator names and each validator's unclaimed rewards. */
  onReview: (review: SendReview, names: Record<string, string>, rewards: Record<string, string>) => void;
  /** The tab bar, and what sits above the pane (the Stake tab's pills). */
  tabs: ReactNode;
  head: ReactNode;
};

/** The Stake tab's own screen, around the pane in view. */
export function StakeScreen({ tabs, head, children }: { tabs: ReactNode; head: ReactNode; children: ReactNode }) {
  return (
    <Screen tabs={tabs} top={<span className="title">Stake</span>}>
      {head}
      {children}
    </Screen>
  );
}

/** Shows the last summary the wallet had (if any) at once, and reads a fresh one. */
export function StakingView({ initial, ...props }: ViewProps & { initial: StakingSummary | null }) {
  const backend = useBackend();
  const [summary, setSummary] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void backend.send({ type: "staking" }).then((r) => {
      if (!live) return;
      if (r.ok) setSummary(r.result);
      else setError(r.error.message);
    });
    return () => {
      live = false;
    };
  }, []);
  if (!summary) {
    return (
      <StakeScreen tabs={props.tabs} head={props.head}>
        {error ? <Callout level="amber">{error}</Callout> : <div className="skeleton" style={{ height: 120 }} />}
      </StakeScreen>
    );
  }
  return <Staking summary={summary} {...props} />;
}

function Staking({ summary, balance, prices, canSign, onReview, tabs, head }: ViewProps & { summary: StakingSummary }) {
  const [sub, setSub] = useState<Sub>({ name: "main" });
  const { run, error, busy } = useRequest();
  const byAddress = useMemo(() => new Map(summary.validators.map((v) => [v.address, v])), [summary]);
  const names = useMemo(() => Object.fromEntries(summary.validators.map((v) => [v.address, v.moniker])), [summary]);
  const rewards = useMemo(() => Object.fromEntries(summary.stakes.map((s) => [s.validator, s.rewards])), [summary]);
  /** "≈ $1.23" for an amount of INJ, where dollar values are shown and it has a price. */
  const usd = (a: string | bigint) => (prices && balance?.priceUsd ? `≈ ${formatUsd(usdValue(a.toString(), DECIMALS, balance.priceUsd))}` : "");
  const name = (a: string) => byAddress.get(a)?.moniker || shortAddress(a);
  const prepare = async (req: StakeRequest) => {
    const r = await run({ type: "prepare_stake", ...req });
    if (r) onReview(r, names, rewards);
  };

  if (sub.name === "pick") {
    return (
      <ValidatorPicker
        validators={summary.validators.filter((v) => v.active && !v.jailed && v.address !== sub.from)}
        title={sub.purpose === "move" ? "Move to" : "Pick a validator"}
        onPick={(v) => setSub(sub.purpose === "move" ? { name: "amount", action: "move", validator: sub.from!, to: v } : { name: "amount", action: "stake", validator: v })}
        onBack={() => setSub(sub.from ? { name: "stake", validator: sub.from } : { name: "main" })}
      />
    );
  }
  if (sub.name === "amount") {
    const staked = summary.stakes.find((s) => s.validator === sub.validator)?.amount ?? "0";
    return (
      <AmountForm
        action={sub.action}
        validator={name(sub.action === "move" ? sub.to! : sub.validator)}
        from={sub.action === "move" ? name(sub.validator) : undefined}
        available={sub.action === "stake" ? (balance?.amount ?? null) : staked}
        days={summary.unbondingDays}
        usd={usd}
        busy={busy}
        error={error}
        onSubmit={(amount) =>
          void prepare(sub.action === "move" ? { action: "move", validator: sub.validator, to: sub.to!, amount } : { action: sub.action, validator: sub.validator, amount })
        }
        onBack={() => setSub(sub.action === "stake" && !summary.stakes.some((s) => s.validator === sub.validator) ? { name: "pick", purpose: "stake" } : { name: "stake", validator: sub.validator })}
      />
    );
  }
  if (sub.name === "stake") {
    const s = summary.stakes.find((x) => x.validator === sub.validator);
    const v = byAddress.get(sub.validator);
    return (
      <Screen top={<BackBar title={name(sub.validator)} onBack={() => setSub({ name: "main" })} />}>
        {error && <Callout level="red">{error}</Callout>}
        <div className="surface-hero">
          <div className="eyebrow">Staked</div>
          <div className="hero">{inj(s?.amount ?? "0")}</div>
          <div className="meta num">{usd(s?.amount ?? "0")}</div>
          <div className="meta">Rewards {inj(s?.rewards ?? "0")}</div>
        </div>
        {v && <ValidatorAlert v={v} />}
        {v && <ValidatorFacts v={v} />}
        {canSign && (
          <div className="well rows">
            {v?.active && !v.jailed && (
              <button className="row link-row" onClick={() => setSub({ name: "amount", action: "stake", validator: sub.validator })}>
                Stake more
              </button>
            )}
            <button className="row link-row" disabled={!s} onClick={() => setSub({ name: "amount", action: "unstake", validator: sub.validator })}>
              Unstake
            </button>
            <button className="row link-row" disabled={!s} onClick={() => setSub({ name: "pick", purpose: "move", from: sub.validator })}>
              Move to another validator
            </button>
            <button className="row link-row" disabled={busy || !s || s.rewards === "0"} onClick={() => void prepare({ action: "claim", validator: sub.validator })}>
              Claim rewards
            </button>
          </div>
        )}
        <p className="footnote">Unstaking takes {summary.unbondingDays} days. Moving is instant.</p>
      </Screen>
    );
  }

  return (
    <StakeScreen tabs={tabs} head={head}>
      {error && <Callout level="red">{error}</Callout>}
      {summary.stakes.length === 0 && summary.unbonding.length === 0 && summary.staked === "0" ? (
        <div className="stake-intro">
          <TokenMark denom="inj" symbol="INJ" known />
          <h1 className="page-title">Put your INJ to work</h1>
          <p className="lead">Stake it with a validator, who helps run Injective, and earn rewards.</p>
          <ul className="tips">
            <li>
              <GiftIcon size={18} />
              <span>Rewards build up as long as you&apos;re staked. Claim them any time</span>
            </li>
            <li>
              <ClockIcon size={18} />
              <span>Getting your INJ back takes {summary.unbondingDays} days</span>
            </li>
            <li>
              <LockIcon size={18} />
              <span>It stays yours, but you can lose some if your validator breaks the rules</span>
            </li>
          </ul>
          {canSign && (
            <button className="btn btn-gold" onClick={() => setSub({ name: "pick", purpose: "stake" })}>
              Stake
            </button>
          )}
        </div>
      ) : (
        <div className="plate-warm">
          <div className="eyebrow">You&apos;re staking</div>
          <div className="hero" style={{ margin: "4px 0 2px" }}>
            {formatShort(summary.staked, DECIMALS, 4)}
            <span className="unit">INJ</span>
          </div>
          <div className="meta num">{usd(summary.staked)}</div>
          <div className="reward-line">
            <span>
              <span className="meta">Rewards to claim</span>
              <strong className="num">{inj(summary.rewards)}</strong>
            </span>
            {canSign && (
              <button className="btn btn-gold" disabled={busy || summary.rewards === "0"} onClick={() => void prepare({ action: "claim" })}>
                {busy ? "Checking…" : "Claim all"}
              </button>
            )}
          </div>
          {canSign && (
            <button className="btn" onClick={() => setSub({ name: "pick", purpose: "stake" })}>
              Stake
            </button>
          )}
        </div>
      )}
      {summary.stakes.length > 0 && (
        <>
          <div className="section-head">
            <span className="eyebrow">Your validators</span>
          </div>
          <div className="token-list">
            {summary.stakes.map((s) => {
              const v = byAddress.get(s.validator);
              return (
                <button key={s.validator} className="token" title={s.validator} onClick={() => setSub({ name: "stake", validator: s.validator })}>
                  <span className="name">
                    <span className="symbol">{name(s.validator)}</span>
                    <span className="sub">{v && !v.active ? (v.jailed ? "Suspended, earning nothing" : "Inactive, earning nothing") : `Rewards ${inj(s.rewards)}`}</span>
                  </span>
                  <span className="value">
                    <span className="amount">{inj(s.amount)}</span>
                    <span className="usd">{usd(s.amount)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {summary.unbonding.length > 0 && (
        <>
          <div className="section-head">
            <span className="eyebrow">Unstaking</span>
          </div>
          <div className="token-list">
            {summary.unbonding.map((u) => (
              <div key={`${u.validator}-${u.height}`} className="token">
                <span className="name">
                  <span className="symbol">{inj(u.amount)}</span>
                  <span className="sub">
                    {name(u.validator)} · back {backOn(u.completes)}
                  </span>
                </span>
                {canSign && (
                  <button className="pill" disabled={busy} onClick={() => void prepare({ action: "cancel", validator: u.validator, height: u.height })}>
                    Keep staked
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      <p className="footnote">Unstaking takes {summary.unbondingDays} days.</p>
    </StakeScreen>
  );
}

/** A validator keeping this much or more of the rewards is pointed out. */
const HIGH_COMMISSION = 0.2;

/** "today", "tomorrow", "in 9 days (12/8/2026)". */
function backOn(completes: string, now = Date.now()): string {
  const at = new Date(completes);
  const days = Math.ceil((at.getTime() - now) / 86_400_000);
  const when = days <= 0 ? "any moment" : days === 1 ? "within a day" : `in ${days} days`;
  return `${when} (${at.toLocaleDateString()})`;
}

/** Staked with one that earns nothing, or little: said where it can be acted on. */
function ValidatorAlert({ v }: { v: ValidatorInfo }) {
  if (v.jailed) return <Callout level="red">This validator is suspended and earns you nothing. You can move your stake to another.</Callout>;
  if (!v.active) return <Callout level="amber">This validator is inactive and earns you nothing. You can move your stake to another.</Callout>;
  if (v.commission >= HIGH_COMMISSION) return <Callout level="amber">This validator keeps {pct(v.commission)} of your rewards.</Callout>;
  return null;
}

function ValidatorFacts({ v }: { v: ValidatorInfo }) {
  return (
    <div className="well rows">
      <div className="row">
        <span>Keeps of your rewards</span>
        <span className="num">{pct(v.commission)}</span>
      </div>
      <div className="row">
        <span>Status</span>
        <span>{v.jailed ? "Suspended (jailed)" : v.active ? `Active, #${v.rank}` : "Inactive"}</span>
      </div>
      {v.website && (
        <div className="row">
          <span>Website</span>
          <span className="mono">{v.website}</span>
        </div>
      )}
      <div className="row">
        <span>Address</span>
        <span className="mono" title={v.address}>
          {shortAddress(v.address)}
        </span>
      </div>
    </div>
  );
}

function ValidatorPicker({ validators, title, onPick, onBack }: { validators: ValidatorInfo[]; title: string; onPick: (address: string) => void; onBack: () => void }) {
  const [q, setQ] = useState("");
  const total = validators.reduce((a, v) => a + BigInt(v.tokens), 0n);
  const share = (v: ValidatorInfo) => (total > 0n ? Number((BigInt(v.tokens) * 10_000n) / total) / 10_000 : 0);
  const query = q.trim().toLowerCase();
  const list = validators.filter((v) => !query || v.moniker.toLowerCase().includes(query) || v.address === query);
  return (
    <Screen top={<BackBar title={title} onBack={onBack} />}>
      <input className="input" placeholder="Search validators" aria-label="Search validators" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <p className="lead">A validator helps run Injective and keeps a share of your rewards for it. You can move to another later.</p>
      <div className="token-list">
        {list.map((v) => (
          <button key={v.address} className="token" title={v.address} onClick={() => onPick(v.address)}>
            <span className="name">
              <span className="symbol">{v.moniker || shortAddress(v.address)}</span>
              <span className="sub">
                Keeps {pct(v.commission)} of rewards · {pct(share(v))} of all stake
              </span>
            </span>
            <span className="value">
              {v.commission >= HIGH_COMMISSION ? <span className="flag">High cut</span> : <span className="meta">#{v.rank}</span>}
            </span>
          </button>
        ))}
        {list.length === 0 && <p className="empty">No validator by that name.</p>}
      </div>
      <p className="footnote">In order of size, which isn&apos;t a recommendation. Validators name themselves. Smaller ones help keep the network spread out.</p>
    </Screen>
  );
}

const ACTION_TITLE = { stake: "Stake", unstake: "Unstake", move: "Move stake" } as const;

function AmountForm({
  action,
  validator,
  from,
  available,
  days,
  usd,
  busy,
  error,
  onSubmit,
  onBack,
}: {
  action: "stake" | "unstake" | "move";
  validator: string;
  from: string | undefined;
  /** What there is to stake, unstake or move; null when the balance isn't known. */
  available: string | null;
  /** How long unstaking takes. */
  days: number;
  usd: (a: string) => string;
  busy: boolean;
  error: string | null;
  onSubmit: (amount: string) => void;
  onBack: () => void;
}) {
  const [text, setText] = useState("");
  const [max, setMax] = useState(false);
  let problem: string | null = null;
  let parsed: string | null = null;
  if (max) parsed = "max";
  else if (text.trim()) {
    try {
      const n = parseUnits(text.trim(), DECIMALS);
      if (n <= 0n) problem = "Enter an amount above zero.";
      else if (available !== null && n > BigInt(available)) problem = action === "stake" ? "That's more INJ than you have." : "That's more than is staked.";
      else parsed = n.toString();
    } catch {
      problem = "Enter a number.";
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (parsed) onSubmit(parsed);
  }
  const all = available === null ? null : action === "stake" ? stakeMax(available) : available;
  const typed = max ? all : parsed;
  const entry = max ? (all === null ? "" : inputText(all, DECIMALS)) : text;
  return (
    <form style={{ height: "100%" }} onSubmit={submit}>
      <Screen
        top={<BackBar title={ACTION_TITLE[action]} onBack={onBack} />}
        foot={
          <>
            {error && <Callout level="amber">{error}</Callout>}
            <button className="btn btn-gold" type="submit" disabled={busy || !parsed}>
              {busy ? "Checking…" : parsed ? "Review" : "Enter an amount"}
            </button>
          </>
        }
      >
        <section className="send-amount" aria-label="How much">
          <span className="token-chip plain">
            <TokenMark denom="inj" symbol="INJ" known small />
            INJ
          </span>
          <input
            className={entry.length > 12 ? "amount-input long" : "amount-input"}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            aria-label="Amount in INJ"
            value={entry}
            onChange={(e) => {
              setMax(false);
              setText(e.target.value);
            }}
          />
          <div className="meta num send-usd">{typed ? usd(typed) : ""}</div>
          <div className="send-balance">
            {available !== null && (
              <span className="meta num">
                {action === "stake" ? "Balance" : "Staked"} {inj(available)}
              </span>
            )}
            <button
              type="button"
              className={max ? "pill pill-gold" : "pill"}
              disabled={all === null}
              onClick={() => {
                setMax((m) => !m);
                setText("");
              }}
            >
              {max ? "Clear" : "Max"}
            </button>
          </div>
          {max && action === "stake" && <span className="meta">Keeps 0.01 INJ for fees.</span>}
        </section>
        {problem && <p className="error">{problem}</p>}
        <div className="well rows">
          {from && (
            <div className="row">
              <span>From</span>
              <span>{from}</span>
            </div>
          )}
          <div className="row">
            <span>{from ? "To" : action === "stake" ? "With" : "From"}</span>
            <span>{validator}</span>
          </div>
        </div>
        <ul className="tips">
          {action === "stake" && (
            <li>
              <CheckIcon size={18} />
              <span>Starts earning as soon as it&apos;s confirmed</span>
            </li>
          )}
          {action !== "move" && (
            <li>
              <ClockIcon size={18} />
              <span>{action === "stake" ? `Getting it back takes ${days} days` : `Back in your balance in ${days} days. It earns nothing until then`}</span>
            </li>
          )}
          {action === "move" && (
            <li>
              <CheckIcon size={18} />
              <span>Moves at once and keeps earning. You may not be able to move it again for {days} days</span>
            </li>
          )}
        </ul>
      </Screen>
    </form>
  );
}
