// The approval window: a site's request, as the wallet reads it, and the user's answer.
//
// - A locked wallet unlocks here, as the popup does: the security phrase shows beside the
//   password (a page's look-alike window can't know it), and unlocking only unlocks. The
//   main button still arms from when it shows, after the unlock, so the Enter that
//   unlocked can't also approve.
// - Its main button wakes only after it has shown, with the window in front, visible and
//   focused, for a moment, so a site can't open it under a click meant for something else,
//   and a mouse click counts only once the pointer has come onto it since (./arm.ts).
// - A site's text shows its invisible characters (bidi, zero-width) as their code points.
// - What it shows is the vault's decode of what will be signed, prepared when it asks;
//   approving names that decode's digest.

import { chainByKey, contractNames, formatUnits, knownToken, NETWORKS, shortDenom } from "@choice-wallet/chain";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { UnlockForm } from "./App";
import { SeedMark } from "./Accounts";
import mark from "./assets/choice-mark.svg";
import inj from "./assets/tokens/inj.png";
import sol from "./assets/tokens/sol.svg";
import { arm, type ArmEnv } from "./arm";
import { useBackend } from "./backend";
import { ArrowDownIcon, CheckIcon, ChevronDownIcon, CloseIcon, CodeIcon, InfoIcon, LockIcon, WarningIcon } from "./icons";
import { Callout, compactAmount, Detailed, Phrase, Screen, shortAddress, tokenSub } from "./kit";
import { DeviceStep } from "./Ledger";
import { TokenMark } from "./TokenMark";
import type { Coin, CosmosDisplay, DappRequest, Finding, DappReview, DeviceRequest, DeviceSignature, ListedChain, NetworkId, NewChain, Status, TokenInfo } from "./protocol";
import { attached, shown, visible } from "./review";
import { ChainMark } from "./Chains";
import { Figure, formName, networkName, PositionCard, realName, SwapCards } from "./Send";

/** How often the window asks for the request and the lock state (it also keeps the
 *  service worker, which holds the request, awake). */
const POLL_MS = 1500;
/** What comes in, listed one by one; past this, counted. What leaves is always listed. */
const MAX_CHANGES = 40;

const browser: ArmEnv = {
  front: () => document.visibilityState === "visible" && document.hasFocus(),
  watch(f) {
    window.addEventListener("focus", f);
    window.addEventListener("blur", f);
    document.addEventListener("visibilitychange", f);
    return () => {
      window.removeEventListener("focus", f);
      window.removeEventListener("blur", f);
      document.removeEventListener("visibilitychange", f);
    };
  },
  later(f, ms) {
    const t = setTimeout(f, ms);
    return () => clearTimeout(t);
  },
  presses(down, up) {
    // Captured on the window: a disabled button gets no click, but the press still arrives.
    // A pointer by its ID, a key by its code (auto-repeat is the same key, held).
    const id = (e: Event) => (e instanceof KeyboardEvent ? `key:${e.code}` : `pointer:${(e as PointerEvent).pointerId}`);
    const d = (e: Event) => down(id(e), e instanceof PointerEvent && e.pointerType === "mouse");
    const u = (e: Event) => up?.(id(e));
    const events: [string, (e: Event) => void][] = [
      ["pointerdown", d],
      ["keydown", d],
      ["pointerup", u],
      ["pointercancel", u],
      ["keyup", u],
    ];
    for (const [name, f] of events) window.addEventListener(name, f, true);
    return () => {
      for (const [name, f] of events) window.removeEventListener(name, f, true);
    };
  },
  enters(f) {
    // The main button is marked `data-arm`; a mouse coming onto it (or into it) from another
    // part of this window. Not from nowhere (`relatedTarget` null): that is also the first
    // move of a pointer the window opened under, still where a page's click stream put it.
    const inside = (t: EventTarget | null) => t instanceof Element && t.closest("[data-arm]") !== null;
    const over = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && inside(e.target) && e.relatedTarget instanceof Element && !inside(e.relatedTarget)) f();
    };
    window.addEventListener("pointerover", over, true);
    return () => window.removeEventListener("pointerover", over, true);
  },
};

/** Whether the main button works, and whether the latest press counted (a pointer's click
 *  works only then): see ./arm.ts. Counted from when it shows. */
function useArmed(showing: boolean): [boolean, { current: boolean }] {
  const [armed, setArmed] = useState(false);
  const counted = useRef(false);
  useEffect(() => arm(showing, browser, setArmed, (c) => void (counted.current = c)), [showing]);
  return [armed, counted];
}

/** The name of the account the review signs as, by its address: not whichever account is
 *  in use now, which may have changed since the review. */
export function nameOf(status: Status | null, review: DappReview): string | undefined {
  const d = review.display as Record<string, unknown>;
  const signs = String(d["signer"] ?? d["from"] ?? "").toLowerCase();
  return signs ? status?.accounts.find((a) => Object.values(a.addresses).some((x) => x.toLowerCase() === signs))?.name : undefined;
}

const WHAT: Record<DappRequest["kind"], string> = { connect: "wants to connect", switch: "wants to switch network", add_chain: "wants to add a chain", sign: "wants a signature" };

/** The height the screen needs, all of it showing, told to `fit` whenever it changes: the
 *  window takes it (up to its most), so a short request isn't a tall window. */
function useFitWindow(fit: ((height: number) => void) | undefined) {
  const last = useRef(0);
  const measure = () => {
    const app = document.querySelector<HTMLElement>("#root > .app, #root .app");
    if (!fit || !app) return;
    const was = app.style.height;
    app.style.height = "auto";
    const h = Math.ceil(app.getBoundingClientRect().height);
    app.style.height = was;
    if (Math.abs(h - last.current) > 2) {
      last.current = h;
      fit(h);
    }
  };
  useLayoutEffect(measure);
  useEffect(() => {
    // The font and the site's icon change heights after the first draw.
    void document.fonts?.ready.then(measure);
    window.addEventListener("load", measure);
    return () => window.removeEventListener("load", measure);
  }, []);
}

/** `fit`: the window should be this tall inside (its page sizes it; ./index.tsx). */
export function ApproveView({ id, fit }: { id: string; fit?: (height: number) => void }) {
  const backend = useBackend();
  const [req, setReq] = useState<DappRequest | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const [review, setReview] = useState<DappReview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"approved" | "rejected" | null>(null);
  /** A Ledger account's request, handed to the device after approving. */
  const [device, setDevice] = useState<DeviceRequest | null>(null);
  /** Bumped to read the review again: an order's review lapses as the market moves. */
  const [again, setAgain] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  useFitWindow(fit);
  /** Unlocking here: its error, and when a refused password may be tried again. */
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [retryAt, setRetryAt] = useState<number | null>(null);

  useEffect(() => {
    if (done) return;
    let live = true;
    const tick = async () => {
      const [r, s] = await Promise.all([backend.send({ type: "dapp_request", id }), backend.send({ type: "status", poll: true })]);
      if (!live) return;
      if (r.ok) setReq(r.result);
      else setClosed(r.error.message);
      if (s.ok) setStatus(s.result);
    };
    void tick();
    const t = setInterval(() => void tick(), POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id, done]);

  // The account in use answers; a watch-only one can't, so it reads like a locked wallet.
  const signer = status?.accounts[status.active];
  const watchOnly = signer?.account.derivation === "watch";
  const unlocked = status?.unlocked === true && !watchOnly;
  // The main button shows once the request (and a signature's review) is here.
  const ready = req !== null && unlocked && (req.kind !== "sign" || review !== null) && !closed;
  const [armed, pressCounted] = useArmed(ready && !problem && !device && !done);
  useEffect(() => {
    if (req?.kind !== "sign" || !unlocked || review || problem) return;
    void backend.send({ type: "dapp_review", id }).then((r) => (r.ok ? setReview(r.result) : setProblem(r.error.message)));
  }, [req?.kind, unlocked, again]);

  async function unlock(password: string) {
    setUnlockError(null);
    setUnlocking(true);
    const r = await backend.send({ type: "unlock", password }).catch(() => null);
    setUnlocking(false);
    if (!r) setUnlockError("The wallet didn't answer. Try again.");
    else if (r.ok) setStatus(r.result);
    else {
      setRetryAt(r.error.retry_at ?? null);
      setUnlockError(r.error.code === "wrong_password" && !r.error.retry_at ? "Wrong password." : r.error.message);
    }
  }

  async function answer(approve: boolean) {
    setBusy(true);
    const r = await backend.send({ type: "dapp_answer", id, approve, ...(review ? { digest: review.digest } : {}), ...(review?.risk.confirm ? { confirm: typed } : {}) });
    setBusy(false);
    if (!r.ok) {
      // Weighed against a market that has moved on: read again, for the user to look over.
      if (r.error.code === "expired") {
        setReview(null);
        setTyped("");
        setNotice(r.error.message);
        setAgain((n) => n + 1);
        return;
      }
      setProblem(r.error.message);
      return;
    }
    if ("device" in r.result) {
      setDevice(r.result.device);
      return;
    }
    // Answered: the window goes. Its "Done" screen shows only where a page can't close itself.
    setDone(approve ? "approved" : "rejected");
    window.close();
  }

  /** The Ledger's signature: the vault checks it, then the site gets its answer. */
  async function signed(sig: DeviceSignature): Promise<string | null> {
    if (!review) return "Nothing to sign.";
    const r = await backend.send({ type: "dapp_ledger_signed", id, digest: review.digest, ...sig });
    if (!r.ok) return r.error.message;
    setDone("approved");
    window.close();
    return null;
  }

  if (done || (closed && !req)) {
    return (
      <Screen foot={<button className="btn" onClick={() => window.close()}>Close</button>}>
        <div className="status">
          {done === "approved" && (
            <span className="status-icon success">
              <CheckIcon size={30} />
            </span>
          )}
          <h1 className="page-title">{done === "approved" ? "Done" : done === "rejected" ? "Rejected" : "Nothing to answer"}</h1>
          <p className="lead">{done ? "You can close this window." : closed}</p>
        </div>
      </Screen>
    );
  }
  if (!req) return <Screen>{null}</Screen>;

  // Every request's header: the site (its icon, its host) and what it asks.
  const site = (
    <div className="approve-site">
      <SiteIcon origin={req.origin} small />
      <span className="approve-site-text">
        <Origin origin={req.origin} />
        <span className="meta">{WHAT[req.kind]}</span>
      </span>
    </div>
  );
  // Locked: the unlock screen itself, under the site that asks; the request shows once open.
  if (status && !status.unlocked && !closed) {
    return (
      <div className="app approve-locked">
        <div className="locked-stage slide-in">
          <SiteLink origin={req.origin} locked>
            <img src={mark} alt="" />
          </SiteLink>
          <div className="locked-ask">
            <Origin origin={req.origin} />
            <span className="lead">{WHAT[req.kind]}</span>
          </div>
          <p className="meta">Unlock Choice Wallet to see the request.</p>
        </div>
        <div className="foot">
          <Phrase phrase={status.phrase} />
          <UnlockForm busy={unlocking} error={unlockError} retryAt={retryAt} focus={false} onSubmit={(p) => void unlock(p)} />
          <button className="btn btn-quiet" disabled={busy || unlocking} onClick={() => void answer(false)}>
            Reject
          </button>
        </div>
      </div>
    );
  }

  const net = NETWORKS[req.network];
  const account = signer;
  const risk = review?.risk;
  // A blocklisted site's connect, or a request the rules grade Blocked: nothing to approve.
  const blocked = risk?.level === "blocked" || req.blocked === true;
  const needsWord = risk?.confirm !== undefined && typed.trim() !== risk.confirm;
  const yes = { connect: "Connect", switch: "Switch", add_chain: "Add and switch", sign: req.method === "evm_transaction" ? "Confirm" : "Sign" }[req.kind];

  return (
    <Screen
      top={site}
      foot={
        device ? (
          <DeviceStep request={device} onSignature={signed} onCancel={() => void answer(false)} />
        ) : (
        <>
          <MoreBelow />
          {problem && <Callout level="red">{problem}</Callout>}
          {notice && !problem && <Callout level="amber">{notice}</Callout>}
          <div className="ap-actions">
          <button className="btn" disabled={busy} onClick={() => void answer(false)}>
            Reject
          </button>
          {ready && !problem && (
            <button
              className={risk && (risk.level === "red" || blocked) ? "btn btn-danger" : "btn btn-gold"}
              data-arm=""
              disabled={!armed || busy || blocked || needsWord}
              // A pointer's click (detail > 0) whose press didn't count is ignored; a key's
              // activation (detail 0) was held to the arm by its own press.
              onClick={(e) => {
                if (e.detail > 0 && !pressCounted.current) return;
                void answer(true);
              }}
            >
              {busy ? "Working…" : yes}
            </button>
          )}
          </div>
          <Phrase phrase={status?.phrase} />
        </>
        )
      }
    >
      {!req.origin.startsWith("https://") && <Callout level="amber">This page isn&apos;t https. Only for development on this machine.</Callout>}
      {req.blocked && <Callout level="red">This site is on a phishing blocklist, so the wallet won&apos;t connect it.</Callout>}
      {watchOnly ? (
        <div className="surface-hero locked-note">
          <LockIcon size={22} />
          <p className="lead">{`${signer?.name} is watch-only. Switch to an account that can sign, then come back to this window.`}</p>
        </div>
      ) : !unlocked ? null : req.kind === "connect" && account ? (
        <ConnectBody account={account} network={req.network} />
      ) : req.kind === "switch" ? (
        <>
          <Main label="Switch network">
            <Line
              mark={<ChainMark chain={req.toChain ?? "injective"} network={req.to ?? req.network} />}
              title={req.toChain ? (chainByKey(req.to ?? req.network, req.toChain)?.name ?? NETWORKS[req.to ?? req.network].name) : NETWORKS[req.to ?? req.network].name}
              sub={`From ${net.name}`}
            />
          </Main>
          <Notes>Every connected site sees the change.</Notes>
        </>
      ) : req.kind === "add_chain" && req.chain ? (
        <AddChainBody chain={req.chain} listed={req.listed} siteName={req.siteName} from={net.name} />
      ) : !review ? (
        !problem && [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 64 }} />)
      ) : (
        <SignBody review={review} network={req.network} typed={typed} onTyped={setTyped} account={nameOf(status, review)} />
      )}
    </Screen>
  );
}

/** The site and what answers it, joined: the wallet's mark while locked (the lock between),
 *  the account it would connect once open. */
function SiteLink({ origin, locked, children }: { origin: string; locked?: boolean; children: ReactNode }) {
  return (
    <div className={locked ? "site-link locked" : "site-link"} aria-hidden="true">
      <SiteIcon origin={origin} />
      <span className="site-link-wire">
        {locked && (
          <span className="site-link-chip">
            <LockIcon size={14} />
          </span>
        )}
      </span>
      <span className="site-link-end ours">{children}</span>
    </div>
  );
}

/** A connect request: the account it would see, and what the site may and may not do. */
function ConnectBody({ account, network }: { account: Status["accounts"][number]; network: NetworkId }) {
  const net = NETWORKS[network];
  const rows: [string, string, string | undefined][] = [
    [inj, "Injective", account.addresses[net.cosmos] ?? account.addresses[net.evm]],
    [sol, "Solana", account.addresses[net.solana.caip2]],
  ];
  return (
    <>
      <Main label="Connect account">
        <Line
          mark={<SeedMark seed={account.addresses[net.cosmos] ?? account.name} />}
          title={account.name}
          sub={shortAddress(account.addresses[net.cosmos] ?? "")}
          side={
            <span className="connect-chains" title={rows.flatMap(([, name, address]) => (address ? [`${name}: ${address}`] : [])).join("\n")}>
              {rows.map(([logo, name, address]) => (address ? <img key={name} src={logo} alt={name} /> : null))}
            </span>
          }
        />
      </Main>
      <ul className="well connect-grants">
        <li>
          <span className="grant-mark yes">
            <CheckIcon size={12} />
          </span>
          See this account&apos;s addresses
        </li>
        <li>
          <span className="grant-mark yes">
            <CheckIcon size={12} />
          </span>
          Ask you to approve each transaction
        </li>
        <li className="no">
          <span className="grant-mark">
            <CloseIcon size={12} />
          </span>
          It can&apos;t move funds without you
        </li>
      </ul>
    </>
  );
}

/** The approval window's main card: what the request does, under one label. Every request
 *  has one, and the same look. */
function Main({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <section className={className ? `ap-main ${className}` : "ap-main"}>
      <div className="eyebrow">{label}</div>
      {children}
    </section>
  );
}

/** One thing in a main card: its mark, its name, a line under, and anything at its end. */
function Line({ mark, title, sub, side }: { mark?: ReactNode; title: ReactNode; sub?: ReactNode; side?: ReactNode }) {
  return (
    <div className="ap-line">
      {mark && <span className="ap-line-mark">{mark}</span>}
      <span className="ap-line-text">
        <span className="ap-line-title">{title}</span>
        {sub && <span className="meta">{sub}</span>}
      </span>
      {side}
    </div>
  );
}

/** What only explains: small lines, under the cards. */
function Notes({ children }: { children: ReactNode }) {
  return (
    <div className="finding-notes">
      <p className="meta">
        <InfoIcon size={14} />
        <span>{children}</span>
      </p>
    </div>
  );
}

/** The site's mark: the first letter of its domain. Never the site's own icon: this page
 *  can read the unlock key, so it decodes no image a site chose (SECURITY.md). */
function SiteIcon({ origin, small }: { origin: string; small?: boolean }) {
  return <span className={small ? "site-icon-sm" : "site-link-end"}>{monogram(origin)}</span>;
}

/** The first letter of the domain a site's host was registered under: its mark beside the
 *  wallet's while locked (a site's own icon isn't fetched). */
function monogram(origin: string): string {
  const host = origin.replace(/^[a-z]+:\/\//, "").replace(/:\d+$/, "");
  const labels = host.split(".");
  const name = labels.length >= 2 ? labels[labels.length - 2]! : host;
  return (name[0] ?? "?").toUpperCase();
}

/** A site's host, whole: never cut short, since a phishing host hides its real domain at the
 *  end of a long name. Its last two labels (the domain someone registered) stand out. */
export function Origin({ origin }: { origin: string }) {
  const site = origin.replace(/^https:\/\//, "");
  const m = /^(.*?)([^.]+\.[^.]+)$/.exec(site);
  return (
    <span className="approve-origin" title={origin}>
      {m?.[1] && <span className="origin-head">{m[1]}</span>}
      {m ? m[2] : site}
    </span>
  );
}

/** `account`: the name of the account in use, which signs (the review's own address beside it). */
export function SignBody({ review, network, typed, onTyped, account }: { review: DappReview; network: NetworkId; typed: string; onTyped: (s: string) => void; account?: string | undefined }) {
  const { risk, tokens, display } = review;
  const d = display as Record<string, unknown>;
  const net = NETWORKS[network];
  const amount = (c: Coin) => {
    const t = tokens[c.denom];
    return t ? `${formatUnits(c.amount.replace("-", ""), t.decimals)} ${t.symbol}` : `${c.amount.replace("-", "")} ${shortDenom(c.denom)}`;
  };
  // An Injective tx sent as EIP-712 typed data reads like any Cosmos tx.
  const injTx = d["kind"] === "evm_typed_data" && typeof d["injective_tx"] === "object" && d["injective_tx"] !== null ? (d["injective_tx"] as Record<string, unknown>) : null;
  const txLike: CosmosDisplay | null = injTx
    ? {
        kind: "cosmos_eip712",
        chain: net.cosmos,
        signer: String(d["signer"] ?? ""),
        memo: String(injTx["memo"] ?? ""),
        fee: { amount: ((injTx["fee"] as { amount?: Coin[] } | undefined)?.amount ?? []) as Coin[], gas_limit: "0", granter: null, payer: null },
        messages: (injTx["messages"] ?? []) as CosmosDisplay["messages"],
      }
    : null;
  const solana = d["kind"] === "solana_transaction";
  const isTx = d["kind"] === "evm_transaction" || d["kind"] === "cosmos_direct" || d["kind"] === "cosmos_amino" || solana || txLike !== null;
  const view = isTx ? shown((txLike ?? display) as CosmosDisplay, network, undefined, risk.findings) : null;
  const messages = (txLike ?? (display as CosmosDisplay)).messages ?? [];
  // The signer's bech32 address. Typed data names it in 0x form; its messages' senders are
  // the signer (the vault checks).
  const sender = messages.map((m) => (m as { sender?: unknown }).sender).find((x): x is string => typeof x === "string");
  const me = (txLike ? sender : undefined) ?? String(d["signer"] ?? "");
  // Contracts the wallet knows by name (Choice's own on Injective's EVM side, Permit2).
  const names = contractNames(net, d["chain"] === net.evm || d["chain"] === undefined);
  // What the cards below show: the contracts called (each on its own card) and the tokens
  // the estimate moves. A finding about one of them goes with it.
  const cardContracts = new Set(
    isTx && d["kind"] !== "evm_transaction"
      ? messages.flatMap((m, i) => (view?.carded?.has(i) || (m as { type?: unknown }).type !== "execute_contract" ? [] : [String((m as { contract?: unknown }).contract)]))
      : [],
  );
  const changedTokens = new Set(review.simulation?.ok ? review.simulation.changes.map((c) => c.denom) : []);
  const about = (f: Finding) => f.params as { contract?: unknown; token?: unknown } | null;
  const forContract = (c: string) => risk.findings.filter((f) => f.level !== "red" && CONTRACT_RULES.has(f.rule) && about(f)?.contract === c);
  const forToken = (dn: string) => risk.findings.filter((f) => f.level !== "red" && TOKEN_RULES.has(f.rule) && about(f)?.token === dn);
  const onScreen = (f: Finding) =>
    (CONTRACT_RULES.has(f.rule) && cardContracts.has(String(about(f)?.contract))) || (TOKEN_RULES.has(f.rule) && changedTokens.has(String(about(f)?.token)));

  return (
    <>
      {/* The vault names hidden characters in its sentences already; this is the second
          lock, and a contract's own error text gets the same. */}
      {/* Warnings first, but only those no line below is about: one about a contract shows
          on its call's card, one about a token's amount on that token's line. Red always
          stays here. A note that only explains (info) goes under what it explains. */}
      {risk.findings.map((f, i) =>
        f.level === "info" || (f.level !== "red" && onScreen(f)) ? null : (
          <Callout key={i} level={f.level}>
            {visible(tokenNamed(named(f, names), tokens))}
          </Callout>
        ),
      )}
      {review.simulation && !review.simulation.ok && <Callout level="red">{visible(simulationError(review.simulation.error))}</Callout>}
      {review.simulation?.ok && (
        <Main label="Estimated changes">
          {review.simulation.changes.length === 0 ? (
            !review.simulation.partial && <p className="meta">No balance changes, besides the fee.</p>
          ) : (
            <>
              {/* Everything that leaves, first, so a flood of NFTs coming in can't push it below
                  the fold (run-5); past a few dozen, what comes in is counted. */}
              {[...review.simulation.changes.filter((c) => c.amount.startsWith("-")), ...review.simulation.changes.filter((c) => !c.amount.startsWith("-")).slice(0, MAX_CHANGES)].map((c) => {
                const out = c.amount.startsWith("-");
                const sign = out ? "−" : "+";
                // An NFT: its collection (an EVM one, or a CW721) and ID, never a balance. A
                // CW721 ID is any text, shown with hidden characters named.
                const nft = /^nft:(0x[0-9a-f]{40}|inj1[02-9ac-hj-np-z]{38,58}):([\s\S]{1,128})$/.exec(c.denom);
                if (nft) {
                  const n = c.amount.replace(/^-/, "");
                  return (
                    <Line
                      key={c.denom}
                      title={
                        <span className={out ? "change-out" : "change-in"}>
                          {sign}
                          {n === "1" ? "" : `${n} of `}NFT #{visible(nft[2]!.length > 40 ? `${nft[2]!.slice(0, 39)}…` : nft[2]!)}
                        </span>
                      }
                      sub={<span className="mono">{shortAddress(nft[1]!)}</span>}
                    />
                  );
                }
                // An unlisted token's symbol proves nothing: say where it lives.
                const t = tokens[c.denom];
                const flags = forToken(c.denom);
                const n = c.amount.replace(/^-/, "");
                return (
                  <Line
                    key={c.denom}
                    mark={<TokenMark denom={c.denom} symbol={t?.symbol ?? shortDenom(c.denom)} known={t?.known ?? false} small />}
                    title={
                      // Short (0.082424), the exact amount on hover.
                      <span className={out ? "change-out" : "change-in"} title={amount(c)}>
                        {sign}
                        {t ? `${compactAmount(n, t.decimals)} ${t.symbol}` : amount(c)}
                      </span>
                    }
                    {...(t && !t.known
                      ? {
                          sub: (
                            <>
                              <span className="flag">Unlisted</span> <span className="mono">{tokenSub(t)}</span>
                            </>
                          ),
                        }
                      : {})}
                    {...(flags.length > 0 ? { side: <Flags findings={flags} short={TOKEN_SHORT} /> } : {})}
                  />
                );
              })}
              {(() => {
                const more = review.simulation.changes.filter((c) => !c.amount.startsWith("-")).length - MAX_CHANGES;
                return more > 0 && <p className="meta">and {more} more coming in</p>;
              })()}
            </>
          )}
          {review.simulation.partial && <p className="meta">Only partly read: more may move than this shows.</p>}
        </Main>
      )}

      {view?.sends.map((m, i) => (
        <Main label="You send" key={`s${i}`}>
          {m.coins.map((c) => (
            <Figure key={c.denom} coin={c} t={tokens[c.denom]} max={20} />
          ))}
          {m.coins.map((c) => {
            const real = realName(c.denom, tokens[c.denom]);
            return real ? (
              <div key={`r${c.denom}`} className="meta mono" style={{ wordBreak: "break-all" }}>
                {real}
              </div>
            ) : null;
          })}
          {/* The whole address: a look-alike shares its first and last characters. */}
          <div className="ap-to">
            <span className="meta">To</span>
            <span className="mono recipient">{m.to}</span>
          </div>
        </Main>
      ))}
      {view?.converts.map((cv, i) => (
        <Main label="You convert" key={`c${i}`}>
          <Figure coin={cv.from} t={tokens[cv.from.denom]} max={20} />
          <p className="meta swap-via">{formName(cv.from.denom)}</p>
          <div className="swap-divider" aria-hidden="true">
            <ArrowDownIcon size={14} />
          </div>
          <Figure coin={cv.to} t={tokens[cv.to.denom]} max={20} />
          <p className="meta swap-via">You get it as {formName(cv.to.denom)}</p>
          {cv.recipient.toLowerCase() !== me.toLowerCase() && (
            <div className="ap-to">
              <span className="meta">Delivered to {cv.recipient}</span>
            </div>
          )}
        </Main>
      ))}

      {view && <SwapCards view={view} tokens={tokens} network={network} from={String(d["from"] ?? "")} compact />}
      {/* A site's add to or removal from a Choice position: the floors or caps its notes cite,
          and who is paid (run-8: these fell to the bare contract call). */}
      {view?.positions?.map((p, i) => <PositionCard key={`p${i}`} line={p} info={review.position} tokens={tokens} network={network} from={String(d["from"] ?? "")} usd={() => null} />)}
      {/* The swap rule's note says what the swap card's last line says: there, not twice. */}
      {risk.findings.some((f) => f.level === "info" && !(f.rule === "swap" && view?.swaps.length) && !onScreen(f)) && (
        <div className="finding-notes">
          {risk.findings.map((f, i) =>
            f.level === "info" && !(f.rule === "swap" && view?.swaps.length) && !onScreen(f) ? (
              <p key={i} className="meta">
                <InfoIcon size={14} />
                <span>{visible(named(f, names))}</span>
              </p>
            ) : null,
          )}
        </div>
      )}
      {/* An NFT transfer has no card of its own: the call shows it, beside any coin sent with it. */}
      {d["kind"] === "evm_transaction" && view && (view.sends.length === 0 || view.nfts.length > 0) && view.swaps.length === 0 && view.approvals.length === 0 && <EvmCall d={d} coin={tokens[view.fee[0]?.denom ?? ""]} names={names} findings={forContract(String(d["to"] ?? "").toLowerCase())} />}
      {solana && view && view.others.length > 0 && (
        <Main label="It also">
          <ul className="grant-list">
            {view.others.map((o, i) => (
              <li key={i}>{o}</li>
            ))}
          </ul>
        </Main>
      )}
      {/* Every message no card above stands for, in full. */}
      {isTx &&
        d["kind"] !== "evm_transaction" &&
        messages.map((m, i) => (view?.carded?.has(i) ? null : <MessageCard key={`m${i}`} m={m as Record<string, unknown>} tokens={tokens} network={network} findings={forContract(String((m as { contract?: unknown }).contract))} />))}

      {(d["kind"] === "evm_personal_sign" || d["kind"] === "cosmos_arbitrary" || d["kind"] === "solana_message") && (
        <Main label="Message">
          <pre className="message-box ap-message">{typeof d["text"] === "string" ? visible(d["text"]) : String(d["hex"])}</pre>
          {typeof d["text"] !== "string" && <p className="meta">Not text: shown as bytes.</p>}
        </Main>
      )}
      {d["kind"] === "evm_typed_data" && !txLike && <TypedData d={d} tokens={tokens} names={names} />}

      <div className="well rows">
        {isPermit2(d) && !txLike && <PermitRows d={d} names={names} />}
        {view && (
          <div className="row">
            <span>Network fee</span>
            <Detailed more={[view.fee.map(amount).join(" + "), review.checkedBy ? `${d["kind"] === "evm_transaction" ? "Estimated" : "Simulated"} on ${review.checkedBy}` : ""]}>
              {view.fee.map((c) => (tokens[c.denom] ? `${compactAmount(c.amount.replace("-", ""), tokens[c.denom]!.decimals)} ${tokens[c.denom]!.symbol}` : amount(c))).join(" + ") || "None"}
            </Detailed>
          </div>
        )}
        <div className="row">
          <span>Signs as</span>
          <span>
            {account ? `${account} · ` : ""}
            <span className="mono">{shortAddress(String(d["signer"] ?? d["from"] ?? ""))}</span>
          </span>
        </div>
        <div className="row">
          <span>Network</span>
          <span>{networkName(d, network)}</span>
        </div>
        {view?.memo && (
          <div className="row">
            <span>Memo</span>
            <span>{visible(view.memo)}</span>
          </div>
        )}
        {/* Solana: every memo, each on its row. */}
        {view?.memos?.map((m, i, all) => (
          <div className="row" key={`memo-${i}`}>
            <span>{all.length > 1 ? `Memo ${i + 1} of ${all.length}` : "Memo"}</span>
            <span>{visible(m)}</span>
          </div>
        ))}
      </div>
      {risk.confirm && (
        <label className="field">
          <span className="eyebrow">Type {risk.confirm} to continue</span>
          <input className="input" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => onTyped(e.target.value)} />
        </label>
      )}
      <Raw title="Raw data">
        <pre className="message-box">{visible(JSON.stringify(display, null, 2))}</pre>
      </Raw>
    </>
  );
}

/** A site's chain to add: as it would be added, and what chainlist.org's list says of it. */
function AddChainBody({ chain, listed, siteName, from }: { chain: NewChain; listed: ListedChain | undefined; siteName: string | undefined; from: string }) {
  const host = (u: string | undefined) => {
    if (!u) return "None";
    try {
      return new URL(u).host || u;
    } catch {
      return u;
    }
  };
  return (
    <>
      <Main label={chain.testnet ? "Add test network" : "Add network"}>
        <Line mark={<span className="mark chain-mark">{chain.name.slice(0, 2).toUpperCase()}</span>} title={chain.name} sub={`Then switch from ${from}`} />
      </Main>
      {!listed && <Callout level="amber">Not on chainlist.org&apos;s list, so its checks run on this site&apos;s endpoint. Set your own in Settings.</Callout>}
      {listed?.flags.includes("reusedChainId") && <Callout level="amber">chainlist.org says another chain uses this chain ID too.</Callout>}
      {siteName && <Callout level="amber">The site calls it {siteName}. The list says {chain.name}.</Callout>}
      <Rows>
        <div className="row">
          <span>Chain ID</span>
          <span className="num">{chain.chainId}</span>
        </div>
        <div className="row">
          <span>Coin</span>
          <span>{chain.symbol}</span>
        </div>
        <div className="row">
          <span>Endpoint</span>
          <span>{host(chain.rpc[0])}</span>
        </div>
        <div className="row">
          <span>Explorer</span>
          <span>{host(chain.explorer)}</span>
        </div>
      </Rows>
      <Notes>The wallet signs there by chain ID. The name and coin are labels. Every connected site sees the switch.</Notes>
    </>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return <div className="well rows">{children}</div>;
}

/** `coin`: the signing chain's coin, as the fee row names it. */
function EvmCall({ d, coin, names, findings = [] }: { d: Record<string, unknown>; coin: TokenInfo | undefined; names: Record<string, string>; findings?: Finding[] }) {
  const call = d["call"] as { type: string; selector?: string | null } & Record<string, unknown>;
  const value = String(d["value"] ?? "0");
  const network = (d["network"] ?? {}) as { symbol?: unknown; decimals?: unknown };
  const decimals = coin?.decimals ?? (typeof network.decimals === "number" ? network.decimals : 18);
  const symbol = coin?.symbol ?? (typeof network.symbol === "string" && network.symbol ? network.symbol : "coin");
  const to = String(d["to"]);
  const name = names[to.toLowerCase()];
  const nft = call.type === "nft_transfer";
  const bytes = (String(d["data"] ?? "0x").length - 2) / 2;
  return (
    <Main label="Contract call">
      <Line
        mark={
          <span className="mark ap-code">
            <CodeIcon size={16} />
          </span>
        }
        title={nft ? `Send NFT #${String(call["token_id"])}` : (name ?? (bytes === 0 ? "Plain transfer" : "A call it can't name"))}
        sub={
          <span className="mono" title={to}>
            {shortAddress(to)}
          </span>
        }
        {...(value !== "0" ? { side: <span className="ap-line-side-amount">{formatUnits(value, decimals)} {symbol}</span> } : {})}
      />
      {nft && (
        <p className="meta">
          Sends {call["amount"] ? `${String(call["amount"])} of ` : ""}NFT #{String(call["token_id"])} to <span className="mono">{String(call["to"])}</span>
        </p>
      )}
      <ContractFlags findings={findings} />
      {/* A call the rules warn about (one the wallet can't read, say) shows what it carries. */}
      <ArgsFold
        open={findings.some((f) => f.level !== "info")}
        title="Contract and data"
        head={
          <>
            <div className="row">
              <span>Contract</span>
              <Value v={to} />
            </div>
            {value !== "0" && (
              <div className="row">
                <span>Sends</span>
                <span>
                  {formatUnits(value, decimals)} {symbol}
                </span>
              </div>
            )}
            <div className="row">
              <span>Function</span>
              <span className="mono">{call.selector ?? "None"}</span>
            </div>
            <div className="row">
              <span>Data</span>
              <span>{bytes} bytes</span>
            </div>
          </>
        }
        args={[]}
      />
    </Main>
  );
}

/** Staking messages a site may ask for, by the vault's decoded type. */
const STAKING_CARD: Record<string, { title: string }> = {
  delegate: { title: "Stake" },
  undelegate: { title: "Unstake" },
  redelegate: { title: "Move stake" },
  withdraw_rewards: { title: "Claim staking rewards" },
  cancel_unbonding: { title: "Cancel unstaking" },
  transfer_delegation: { title: "Give away stake" },
};

/** Findings about one contract (by `params.contract`): shown on its call's card. */
const CONTRACT_RULES = new Set(["contract_call_unread", "new_contract"]);
/** Findings about one token's amount (by `params.token`): shown on its estimated change. */
const TOKEN_RULES = new Set(["most_of_balance", "more_than_balance", "balance_unread"]);
/** What each says beside the thing it is about, which names the contract or token already. */
const CONTRACT_SHORT: Record<string, string> = {
  contract_call_unread: "The wallet can't read what this does. It can move tokens you approved or deposited there.",
};
const TOKEN_SHORT: Record<string, string> = { most_of_balance: "Over half", more_than_balance: "More than you hold", balance_unread: "Balance unread" };

/** The arrow MetaMask shows above its buttons while the request goes on below: the window
 *  stays small, and a click scrolls on. Gone at the bottom. */
function MoreBelow() {
  const ref = useRef<HTMLButtonElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const body = ref.current?.closest(".app")?.querySelector<HTMLElement>(".body");
    if (!body) return;
    const check = () => setMore(body.scrollHeight - body.scrollTop - body.clientHeight > 8);
    check();
    body.addEventListener("scroll", check, { passive: true });
    const seen = new ResizeObserver(check);
    seen.observe(body);
    for (const c of Array.from(body.children)) seen.observe(c);
    // A fold opening grows a child without resizing the body: watch what's inside too.
    const changed = new MutationObserver(() => {
      for (const c of Array.from(body.children)) seen.observe(c);
      check();
    });
    changed.observe(body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    return () => {
      body.removeEventListener("scroll", check);
      seen.disconnect();
      changed.disconnect();
    };
  }, []);
  return (
    <button
      ref={ref}
      type="button"
      className={`more-below${more ? " shown" : ""}`}
      aria-label="Scroll down"
      tabIndex={more ? 0 : -1}
      onClick={() => {
        const body = ref.current?.closest(".app")?.querySelector<HTMLElement>(".body");
        body?.scrollBy({ top: body.clientHeight * 0.7, behavior: "smooth" });
      }}
    >
      <ArrowDownIcon size={18} />
    </button>
  );
}

/** An argument's value: a denom the wallet knows as its token; anything else whole, never cut
 *  (two amounts, or two addresses alike at their ends, must not read the same), a long one
 *  wrapping. A long value or a token's denom is copied on click. */
function Value({ v, token }: { v: string; token?: TokenInfo | null }) {
  const [copied, setCopied] = useState(false);
  const long = !/\s/.test(v) && v.length > 22;
  const text = token ? `${token.symbol}${token.known ? "" : " (unlisted)"}` : v;
  if (!token && !long) return <span>{visible(v)}</span>;
  return (
    <button
      type="button"
      className="ap-value"
      title={v}
      onClick={() => {
        void navigator.clipboard?.writeText(v).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? "Copied" : visible(text)}
      {/* A token's denom stays in the page's text, for reading it out and for tests. */}
      {token && <span className="sr-only">{visible(v)}</span>}
    </button>
  );
}

/** A simulation's error in words, where the wallet knows what it means. */
function simulationError(e: string): string {
  if (/timeout height/i.test(e)) return "This transaction has expired: the chain has passed the block it was valid until. Reject it and try again on the site.";
  if (/account sequence mismatch|incorrect account sequence/i.test(e)) return "This transaction is out of date: another one from this account went first. Reject it and try again on the site.";
  if (/insufficient funds/i.test(e)) return "This account doesn't hold enough to pay for it, so it will fail.";
  return `Simulation failed: ${e}`;
}

/** A token line's flags: a word each, the rules' full sentence on hover. */
function Flags({ findings, short }: { findings: Finding[]; short: Record<string, string> }) {
  return (
    <span className="ap-flags">
      {findings.map((f, i) => (
        <span key={i} className={`flag ${f.level}`} title={f.message}>
          {short[f.rule] ?? f.rule}
        </span>
      ))}
    </span>
  );
}

/** A finding's sentence with the denoms in it named as the tokens they are: a listed token by
 *  its symbol; an unlisted one's symbol is its creator's, which proves nothing, so it says so. */
function tokenNamed(message: string, tokens: Record<string, TokenInfo>): string {
  let out = message;
  for (const [dn, t] of Object.entries(tokens)) if (dn.length > 8 && out.includes(dn)) out = out.split(dn).join(t.known ? t.symbol : `${t.symbol || shortDenom(dn)} (unlisted)`);
  return out;
}

/** The rules' word on a contract, on its card rather than above. "New" is the card's tag. */
function ContractFlags({ findings }: { findings: Finding[] }) {
  return (
    <>
      {findings
        .filter((f) => f.rule !== "new_contract")
        .map((f, i) => (
          <p key={i} className={`ap-flag ${f.level}`}>
            <WarningIcon size={13} />
            <span>{CONTRACT_SHORT[f.rule] ?? visible(f.message)}</span>
          </p>
        ))}
    </>
  );
}

/** What a call or message carries, as one-line rows under a fold, as MetaMask folds a
 *  message. Folded, it is still in the page (and its text): a click away. */
function ArgsFold({ title, head, args, tokens = {}, network = "mainnet", open = false }: { title: string; head?: ReactNode; args: [string, string][]; tokens?: Record<string, TokenInfo>; network?: NetworkId; open?: boolean }) {
  const shown = args.slice(0, MAX_ARGS);
  return (
    <details className="ap-args-fold" open={open}>
      <summary>
        {title}
        <ChevronDownIcon size={14} />
      </summary>
      <div className="rows ap-args">
        {head}
        {shown.map(([k, v], i) => (
          <div className="row" key={i}>
            <span>{visible(k)}</span>
            <Value v={v} token={tokens[v] ?? knownToken(network, v)} />
          </div>
        ))}
        {args.length > shown.length && <p className="meta">and {args.length - shown.length} more under Raw data</p>}
      </div>
    </details>
  );
}

/** A contract call's arguments shown as rows; past this many, counted (all under Raw data). A
 *  recipient deep in a call shows as surely as one at its top. */
const MAX_ARGS = 200;

/** A call's arguments, every leaf by its path in words ("Offer asset · Amount", an array's
 *  items numbered), in the call's own order, so a route's hops read hop by hop and two
 *  "Amount"s say which is which. */
function leaves(v: unknown, path: readonly string[] = [], out: [string, string][] = []): [string, string][] {
  if (out.length > MAX_ARGS) return out;
  const key = path.join(" · ") || "Value";
  if (v === null || typeof v !== "object") {
    out.push([key, typeof v === "string" ? v : JSON.stringify(v)]);
  } else if (Array.isArray(v)) {
    if (v.length === 0) out.push([key, "none"]);
    v.forEach((x, i) => leaves(x, v.length > 1 ? [...path, `${i + 1}`] : path, out));
  } else {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) out.push([key, "nothing"]);
    for (const [k, x] of entries) leaves(x, [...path, words(k)], out);
  }
  return out;
}

/** A key in words: "minimum_receive" and "minimumReceive" read "Minimum receive". */
function words(k: string): string {
  const w = k
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/ [A-Z](?=[a-z])/g, (c) => c.toLowerCase())
    .trim();
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** `network`: the wallet's token list for it names the denoms a call passes. */
function MessageCard({ m, tokens, network, findings = [] }: { m: Record<string, unknown>; tokens: Record<string, TokenInfo>; network: NetworkId; findings?: Finding[] }) {
  const type = String(m["type"] ?? "message");
  if (type === "execute_contract") {
    const funds = Array.isArray(m["funds"]) ? (m["funds"] as Coin[]) : [];
    const contract = String(m["contract"]);
    // What it asks the contract to do: the message's one top-level key, in words
    // ("execute_swap_operations": Execute swap operations), and what it passes, as rows.
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(String(m["json"] ?? ""));
    } catch {
      // Not JSON: shown as sent, below.
    }
    const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
    const method = keys.length === 1 && keys[0]!.length <= 64 ? keys[0]! : null;
    const args = method ? leaves((parsed as Record<string, unknown>)[method]) : parsed === null ? [] : leaves(parsed);
    return (
      <Main label="Contract call">
        <Line
          mark={
            <span className="mark ap-code">
              <CodeIcon size={16} />
            </span>
          }
          title={method ? visible(words(method)) : "A call it can't name"}
          sub={
            <span className="mono" title={contract}>
              {shortAddress(contract)}
            </span>
          }
          {...(findings.some((f) => f.rule === "new_contract") ? { side: <span className="flag quiet">New</span> } : {})}
        />
        <ContractFlags findings={findings} />
        <ArgsFold
          open={findings.some((f) => f.level !== "info")}
          title="Contract and arguments"
          tokens={tokens}
          network={network}
          args={args}
          head={
            <>
              <div className="row">
                <span>Contract</span>
                <Value v={contract} />
              </div>
              {funds.length > 0 && (
                <div className="row">
                  <span>Attaches</span>
                  <span>{funds.map((c) => attached(c, tokens[c.denom])).join(", ")} </span>
                </div>
              )}
              {parsed === null && (
                <div className="row">
                  <span>Message</span>
                  <span>{visible(String(m["json"] ?? ""))}</span>
                </div>
              )}
            </>
          }
        />
      </Main>
    );
  }
  const staking = STAKING_CARD[type];
  if (staking) {
    const coin = m["amount"] as Coin | undefined;
    const t = coin ? (tokens[coin.denom] ?? knownToken(network, coin.denom)) : undefined;
    const validator = String(m[type === "redelegate" ? "from_validator" : "validator"] ?? "");
    return (
      <Main label={staking.title}>
        {coin && typeof coin.amount === "string" ? (
          <Figure coin={coin} t={t ?? undefined} max={20} />
        ) : (
          <Line mark={<span className="mark ap-code"><CodeIcon size={16} /></span>} title={staking.title} />
        )}
        <div className="rows ap-args">
          {validator && (
            <div className="row">
              <span>{type === "redelegate" ? "From validator" : "Validator"}</span>
              <Value v={validator} />
            </div>
          )}
          {type === "redelegate" && typeof m["to_validator"] === "string" && (
            <div className="row">
              <span>To validator</span>
              <Value v={m["to_validator"]} />
            </div>
          )}
          {type === "transfer_delegation" && typeof m["receiver"] === "string" && (
            <div className="row">
              <span>Given to</span>
              <span className="mono recipient">{m["receiver"]}</span>
            </div>
          )}
        </div>
      </Main>
    );
  }
  // Any other message: its type in words, and what it carries as rows, folded.
  const { type: _t, ...rest } = m;
  return (
    <Main label="Message">
      <Line
        mark={
          <span className="mark ap-code">
            <CodeIcon size={16} />
          </span>
        }
        title={visible(words(type))}
      />
      <ArgsFold title="Details" tokens={tokens} network={network} args={leaves(rest)} />
    </Main>
  );
}

/** A finding's sentence with a contract the wallet knows named, not cut to its address. */
function named(f: { message: string; params: unknown }, names: Record<string, string>): string {
  const spender = (f.params as { spender?: unknown } | null)?.spender;
  if (typeof spender !== "string" || spender.length < 12) return f.message;
  const name = names[spender.toLowerCase()];
  // The rules' own short form (../../crates/policy/src/text.rs): six characters, …, four.
  return name ? f.message.replace(`${spender.slice(0, 6)}…${spender.slice(-4)}`, name) : f.message;
}

/** Permit2's most: an allowance this large (uint160) never runs out; an expiry this late
 *  (uint48) never comes. */
const MAX_U160 = (1n << 160n) - 1n;
const MAX_U48 = (1n << 48n) - 1n;

function big(v: unknown): bigint | null {
  try {
    return typeof v === "string" || typeof v === "number" ? BigInt(v) : null;
  } catch {
    return null;
  }
}

/** A time (unix seconds) as a date, or "Never" past any that will come. */
function when(v: unknown): string {
  const n = big(v);
  if (n === null) return "Unknown";
  if (n >= MAX_U48 || n > 10_000_000_000n) return "Never";
  return new Date(Number(n) * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A Permit2 signature, read: which tokens and how much (who and until when are the details
 *  card's, PermitRows). The vault's rules and the host read the same message
 *  (../../extension/src/host/permit2.ts). */
function Permit2Card({ d, tokens }: { d: Record<string, unknown>; tokens: Record<string, TokenInfo> }) {
  const m = (d["message"] ?? {}) as Record<string, unknown>;
  const primary = String(d["primary_type"]);
  const allowance = primary === "PermitSingle" || primary === "PermitBatch";
  const items = (allowance ? (primary === "PermitSingle" ? [m["details"]] : m["details"]) : primary.includes("Batch") ? m["permitted"] : [m["permitted"]]) as unknown;
  const list = (Array.isArray(items) ? items : []) as Record<string, unknown>[];
  return (
    <>
      <Main label={allowance ? "Allow spending" : "Allow one transfer"}>
        {list.map((x, i) => {
          const token = String(x["token"] ?? "").toLowerCase();
          const t = tokens[`evm:${token}`];
          const amount = big(x["amount"]);
          const unlimited = amount !== null && amount >= MAX_U160;
          return (
            <Line
              key={i}
              mark={<TokenMark denom={`evm:${token}`} symbol={t?.symbol ?? "?"} known={t?.known ?? false} />}
              title={
                <span title={token}>
                  {unlimited ? "Unlimited" : amount === null ? "?" : t ? formatUnits(amount.toString(), t.decimals) : amount.toString()} {t?.symbol ?? "tokens"}
                </span>
              }
              // A listed token is its symbol; any other's symbol proves nothing, so its address.
              sub={
                t?.known ? (
                  t.name
                ) : (
                  <>
                    <span className="flag">Unlisted</span> <span className="mono">{shortAddress(token)}</span>
                  </>
                )
              }
            />
          );
        })}
      </Main>
    </>
  );
}

/** A Permit2 signature's who and until when: rows for the details card. */
function PermitRows({ d, names }: { d: Record<string, unknown>; names: Record<string, string> }) {
  const m = (d["message"] ?? {}) as Record<string, unknown>;
  const primary = String(d["primary_type"]);
  const allowance = primary === "PermitSingle" || primary === "PermitBatch";
  const details = (primary === "PermitSingle" ? [m["details"]] : Array.isArray(m["details"]) ? m["details"] : []) as Record<string, unknown>[];
  const ends = [...new Set((allowance ? details.map((x) => x?.["expiration"]) : [m["deadline"]]).map(when))];
  const spender = String(m["spender"] ?? "");
  return (
    <>
      <div className="row">
        <span>Spender</span>
        <span title={spender}>{names[spender.toLowerCase()] ?? <span className="mono">{shortAddress(spender)}</span>}</span>
      </div>
      <div className="row">
        <span>{allowance ? "Expires" : "Use by"}</span>
        <span>{ends.join(", ")}</span>
      </div>
    </>
  );
}

/** Whether typed data is a Permit2 permit the wallet reads (at Permit2's own address). */
function isPermit2(d: Record<string, unknown>): boolean {
  const domain = (d["domain"] ?? {}) as Record<string, unknown>;
  return d["kind"] === "evm_typed_data" && domain["name"] === "Permit2" && String(domain["verifyingContract"] ?? "").toLowerCase() === "0x000000000022d473030f116ddee9f6b43ac78ba3";
}

/** What was asked, word for word: folded away under the reading above it. */
function Raw({ title, children, open = false }: { title: string; children: ReactNode; open?: boolean }) {
  return (
    <details className="raw" open={open}>
      <summary>
        {title}
        <ChevronDownIcon size={16} />
      </summary>
      <div className="raw-body">{children}</div>
    </details>
  );
}

function TypedData({ d, tokens, names }: { d: Record<string, unknown>; tokens: Record<string, TokenInfo>; names: Record<string, string> }) {
  const domain = (d["domain"] ?? {}) as Record<string, unknown>;
  const contract = domain["verifyingContract"] === undefined ? undefined : String(domain["verifyingContract"]);
  const permit2 = isPermit2(d);
  const name = domain["name"] === undefined ? undefined : String(domain["name"]);
  const fields = leaves(d["message"] ?? {});
  // Permit2's message is read above (word for word under Raw data); anything else, its
  // fields are what there is to read: open, one line each.
  return permit2 ? (
    <Permit2Card d={d} tokens={tokens} />
  ) : (
    <Main label="Sign data">
      <Line
        mark={
          <span className="mark ap-code">
            <CodeIcon size={16} />
          </span>
        }
        title={visible(words(String(d["primary_type"])))}
        sub={
          <>
            {name === undefined ? "App not named" : visible(name)}
            {contract !== undefined && (
              <>
                {" · "}
                <span className="mono" title={contract}>
                  {names[contract.toLowerCase()] ?? shortAddress(contract)}
                </span>
              </>
            )}
          </>
        }
      />
      <ArgsFold title="Message" args={fields} tokens={tokens} open />
    </Main>
  );
}
