// The approval window: a site's request, as the wallet reads it, and the user's answer.
//
// - It never asks for a password. A locked wallet says so and waits: unlocking happens in
//   the toolbar popup, so a page can't train the user to type the password into windows
//   that appear by themselves.
// - Its main button wakes only after it has shown, with the window in front, visible and
//   focused, for a moment, so a site can't open it under a click meant for something else,
//   and a mouse click counts only once the pointer has come onto it since (./arm.ts).
// - A site's text shows its invisible characters (bidi, zero-width) as their code points.
// - What it shows is the vault's decode of what will be signed, prepared when it asks;
//   approving names that decode's digest.

import { chainByKey, formatUnits, NETWORKS, shortDenom } from "@choice-wallet/chain";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { arm, type ArmEnv } from "./arm";
import { useBackend } from "./backend";
import { ArrowDownIcon, CheckIcon, GlobeIcon, LockIcon } from "./icons";
import { Callout, compactAmount, Phrase, Screen, shortAddress, tokenSub } from "./kit";
import { DeviceStep } from "./Ledger";
import type { Coin, CosmosDisplay, DappRequest, DappReview, DeviceRequest, DeviceSignature, ListedChain, NetworkId, NewChain, Status, TokenInfo } from "./protocol";
import { attached, shown, visible } from "./review";
import { Figure, formName, networkName, realName, SwapCards } from "./Send";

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

export function ApproveView({ id }: { id: string }) {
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
    setDone(approve ? "approved" : "rejected");
    setTimeout(() => window.close(), approve ? 1500 : 400);
  }

  /** The Ledger's signature: the vault checks it, then the site gets its answer. */
  async function signed(sig: DeviceSignature): Promise<string | null> {
    if (!review) return "Nothing to sign.";
    const r = await backend.send({ type: "dapp_ledger_signed", id, digest: review.digest, ...sig });
    if (!r.ok) return r.error.message;
    setDone("approved");
    setTimeout(() => window.close(), 1500);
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

  const net = NETWORKS[req.network];
  const account = signer;
  const risk = review?.risk;
  // A blocklisted site's connect, or a request the rules grade Blocked: nothing to approve.
  const blocked = risk?.level === "blocked" || req.blocked === true;
  const needsWord = risk?.confirm !== undefined && typed.trim() !== risk.confirm;
  const yes = { connect: "Connect", switch: "Switch", add_chain: "Add and switch", sign: req.method === "evm_transaction" ? "Confirm" : "Sign" }[req.kind];

  return (
    <Screen
      top={
        <div className="approve-site">
          <GlobeIcon size={18} />
          <Origin origin={req.origin} />
          <span className="meta">{WHAT[req.kind]}</span>
        </div>
      }
      foot={
        device ? (
          <DeviceStep request={device} onSignature={signed} onCancel={() => void answer(false)} />
        ) : (
        <>
          {problem && <Callout level="red">{problem}</Callout>}
          {notice && !problem && <Callout level="amber">{notice}</Callout>}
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
          <button className="btn btn-quiet" disabled={busy} onClick={() => void answer(false)}>
            Reject
          </button>
          <Phrase phrase={status?.phrase} />
        </>
        )
      }
    >
      {!req.origin.startsWith("https://") && <Callout level="amber">This page isn&apos;t https. Only for development on this machine.</Callout>}
      {req.blocked && <Callout level="red">This site is on a phishing blocklist, so the wallet won&apos;t connect it.</Callout>}
      {!unlocked ? (
        <div className="surface-hero locked-note">
          <LockIcon size={22} />
          <p className="lead">
            {watchOnly
              ? `${signer?.name} is watch-only. Switch to an account that can sign, then come back to this window.`
              : "Choice Wallet is locked. Unlock it from its toolbar button, then come back to this window."}
          </p>
        </div>
      ) : req.kind === "connect" ? (
        <div className="surface-hero">
          <div className="eyebrow">
            <Origin origin={req.origin} /> will
          </div>
          <ul className="grant-list">
            <li>See this account&apos;s addresses</li>
            <li>Ask you to approve transactions and signatures, here, one at a time</li>
          </ul>
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="eyebrow">{account?.name}</div>
          <code className="mono address" style={{ display: "block", marginTop: 6 }}>
            {account?.addresses[net.cosmos]}
          </code>
          <code className="mono address meta" style={{ display: "block", marginTop: 4 }}>
            {account?.addresses[net.evm]}
          </code>
          {account?.addresses[net.solana.caip2] && (
            <code className="mono address meta" style={{ display: "block", marginTop: 4 }}>
              {account.addresses[net.solana.caip2]}
            </code>
          )}
          <p className="meta" style={{ marginTop: 12 }}>
            Connect only to sites you trust. You can disconnect in Settings.
          </p>
        </div>
      ) : req.kind === "switch" ? (
        <div className="surface-hero">
          <div className="eyebrow">Switch the wallet to</div>
          <div className="hero" style={{ fontSize: 24, marginTop: 6 }}>
            {req.toChain ? (chainByKey(req.to ?? req.network, req.toChain)?.name ?? NETWORKS[req.to ?? req.network].name) : NETWORKS[req.to ?? req.network].name}
          </div>
          <p className="meta" style={{ marginTop: 8 }}>
            From {net.name}. Every connected site sees the change.
          </p>
        </div>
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

  return (
    <>
      {/* The vault names hidden characters in its sentences already; this is the second
          lock, and a contract's own error text gets the same. */}
      {risk.findings.map((f, i) => (
        <Callout key={i} level={f.level}>
          {visible(f.message)}
        </Callout>
      ))}
      {review.simulation && !review.simulation.ok && <Callout level="red">Simulation failed: {visible(review.simulation.error)}</Callout>}
      {review.simulation?.ok && (
        <div className="well">
          <div className="eyebrow">Simulated: what this account would see</div>
          {review.simulation.partial && <p className="meta" style={{ marginTop: 6 }}>Only partly read: more may move than this shows.</p>}
          {review.simulation.changes.length === 0 ? (
            !review.simulation.partial && <p className="meta" style={{ marginTop: 6 }}>No balance changes, besides the fee.</p>
          ) : (
            <ul className="changes">
              {/* Everything that leaves, first, so a flood of NFTs coming in can't push it below
                  the fold (run-5); past a few dozen, what comes in is counted. */}
              {[...review.simulation.changes.filter((c) => c.amount.startsWith("-")), ...review.simulation.changes.filter((c) => !c.amount.startsWith("-")).slice(0, MAX_CHANGES)].map((c) => {
                // An NFT: its collection (an EVM one, or a CW721) and ID, never a balance. A
                // CW721 ID is any text, shown with hidden characters named.
                const nft = /^nft:(0x[0-9a-f]{40}|inj1[02-9ac-hj-np-z]{38,58}):([\s\S]{1,128})$/.exec(c.denom);
                if (nft) {
                  const n = c.amount.replace(/^-/, "");
                  return (
                    <li key={c.denom} className={c.amount.startsWith("-") ? "out" : "in"}>
                      {c.amount.startsWith("-") ? "−" : "+"}
                      {n === "1" ? "" : `${n} of `}NFT #{visible(nft[2]!.length > 40 ? `${nft[2]!.slice(0, 39)}…` : nft[2]!)} <span className="meta mono">{shortAddress(nft[1]!)}</span>
                    </li>
                  );
                }
                // An unlisted token's symbol proves nothing: say where it lives.
                const t = tokens[c.denom];
                return (
                  <li key={c.denom} className={c.amount.startsWith("-") ? "out" : "in"}>
                    {c.amount.startsWith("-") ? "−" : "+"}
                    {amount(c)}
                    {t && !t.known && (
                      <>
                        {" "}
                        <span className="meta mono">{tokenSub(t)}</span> <span className="flag">Unlisted</span>
                      </>
                    )}
                  </li>
                );
              })}
              {(() => {
                const more = review.simulation.changes.filter((c) => !c.amount.startsWith("-")).length - MAX_CHANGES;
                return more > 0 && <li className="meta">and {more} more coming in</li>;
              })()}
            </ul>
          )}
        </div>
      )}

      {view?.sends.map((m, i) => (
        <div className="surface-hero" key={`s${i}`}>
          <div className="eyebrow">You send</div>
          {m.coins.map((c) => (
            <Figure key={c.denom} coin={c} t={tokens[c.denom]} />
          ))}
          {m.coins.map((c) => {
            const real = realName(c.denom, tokens[c.denom]);
            return real ? (
              <div key={`r${c.denom}`} className="meta mono" style={{ marginTop: 4, marginLeft: 46, wordBreak: "break-all" }}>
                {real}
              </div>
            ) : null;
          })}
          <hr className="divider" style={{ margin: "14px 0 12px" }} />
          <div className="eyebrow">To</div>
          <code className="mono recipient" style={{ display: "block", marginTop: 6, fontSize: 14 }}>
            {m.to}
          </code>
        </div>
      ))}
      {view?.converts.map((cv, i) => (
        <div className="surface-hero" key={`c${i}`}>
          <div className="eyebrow">You convert · {formName(cv.from.denom)}</div>
          <Figure coin={cv.from} t={tokens[cv.from.denom]} />
          <div className="convert-arrow" aria-hidden="true">
            <ArrowDownIcon size={18} />
          </div>
          <div className="eyebrow">You get · {formName(cv.to.denom)}</div>
          <Figure coin={cv.to} t={tokens[cv.to.denom]} />
          {cv.recipient.toLowerCase() !== me.toLowerCase() && (
            <div className="meta" style={{ marginTop: 8, wordBreak: "break-all" }}>
              Delivered to {cv.recipient}
            </div>
          )}
        </div>
      ))}

      {view && <SwapCards view={view} tokens={tokens} network={network} from={String(d["from"] ?? "")} />}
      {/* An NFT transfer has no card of its own: the call shows it, beside any coin sent with it. */}
      {d["kind"] === "evm_transaction" && view && (view.sends.length === 0 || view.nfts.length > 0) && view.swaps.length === 0 && view.approvals.length === 0 && <EvmCall d={d} coin={tokens[view.fee[0]?.denom ?? ""]} />}
      {solana && view && view.others.length > 0 && (
        <div className="surface">
          <div className="eyebrow">It also</div>
          <ul className="grant-list">
            {view.others.map((o, i) => (
              <li key={i}>{o}</li>
            ))}
          </ul>
        </div>
      )}
      {/* Every message no card above stands for, in full. */}
      {isTx &&
        d["kind"] !== "evm_transaction" &&
        messages.map((m, i) => (view?.carded?.has(i) ? null : <MessageCard key={`m${i}`} m={m as Record<string, unknown>} tokens={tokens} />))}

      {(d["kind"] === "evm_personal_sign" || d["kind"] === "cosmos_arbitrary" || d["kind"] === "solana_message") && (
        <div className="surface-hero">
          <div className="eyebrow">Message</div>
          <pre className="message-box">{typeof d["text"] === "string" ? visible(d["text"]) : String(d["hex"])}</pre>
          {typeof d["text"] !== "string" && <p className="meta">Not text: shown as bytes.</p>}
        </div>
      )}
      {d["kind"] === "evm_typed_data" && !txLike && <TypedData d={d} />}

      <div className="well rows">
        {view && (
          <div className="row">
            <span>Network fee</span>
            <span className="num" title={[view.fee.map(amount).join(" + "), review.checkedBy ? `${d["kind"] === "evm_transaction" ? "Estimated" : "Simulated"} on ${review.checkedBy}` : ""].filter(Boolean).join("\n") || undefined}>
              {view.fee.map((c) => (tokens[c.denom] ? `${compactAmount(c.amount.replace("-", ""), tokens[c.denom]!.decimals)} ${tokens[c.denom]!.symbol}` : amount(c))).join(" + ") || "None"}
            </span>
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
      <details className="raw">
        <summary>Everything the wallet decoded</summary>
        <pre className="message-box">{visible(JSON.stringify(display, null, 2))}</pre>
      </details>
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
      <div className="surface-hero">
        <div className="eyebrow">Add to {chain.testnet ? "the test networks" : "the chain list"}, then switch to</div>
        <div className="hero" style={{ fontSize: 24, marginTop: 6 }}>
          {chain.name}
        </div>
        <p className="meta" style={{ marginTop: 8 }}>
          From {from}. Every connected site sees the change.
        </p>
      </div>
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
      <p className="meta">The wallet signs there by chain ID. The name and coin are labels.</p>
    </>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return <div className="well rows">{children}</div>;
}

/** `coin`: the signing chain's coin, as the fee row names it. */
function EvmCall({ d, coin }: { d: Record<string, unknown>; coin: TokenInfo | undefined }) {
  const call = d["call"] as { type: string; selector?: string | null };
  const value = String(d["value"] ?? "0");
  const network = (d["network"] ?? {}) as { symbol?: unknown; decimals?: unknown };
  const decimals = coin?.decimals ?? (typeof network.decimals === "number" ? network.decimals : 18);
  const symbol = coin?.symbol ?? (typeof network.symbol === "string" && network.symbol ? network.symbol : "coin");
  return (
    <div className="surface-hero">
      <div className="eyebrow">Contract call</div>
      <code className="mono recipient" style={{ display: "block", marginTop: 6, fontSize: 14 }}>
        {String(d["to"])}
      </code>
      {value !== "0" && (
        <div className="hero" style={{ fontSize: 20, marginTop: 8 }}>
          {formatUnits(value, decimals)} <span className="unit">{symbol}</span>
        </div>
      )}
      {call.type === "nft_transfer" ? (
        <div className="meta" style={{ marginTop: 8 }}>
          Sends {(call as Record<string, unknown>)["amount"] ? `${String((call as Record<string, unknown>)["amount"])} of ` : ""}NFT #{String((call as Record<string, unknown>)["token_id"])} to <code className="mono">{String((call as Record<string, unknown>)["to"])}</code>
        </div>
      ) : (
        <div className="meta mono" style={{ marginTop: 8 }}>
          Function {call.selector ?? "none"} · {(String(d["data"]).length - 2) / 2} bytes of data
        </div>
      )}
    </div>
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

function MessageCard({ m, tokens }: { m: Record<string, unknown>; tokens: Record<string, TokenInfo> }) {
  const type = String(m["type"] ?? "message");
  if (type === "execute_contract") {
    let json = String(m["json"] ?? "");
    try {
      json = JSON.stringify(JSON.parse(json), null, 2);
    } catch {
      // Shown as sent.
    }
    const funds = Array.isArray(m["funds"]) ? (m["funds"] as Coin[]) : [];
    return (
      <div className="surface">
        <div className="eyebrow">Contract call</div>
        <code className="mono" style={{ display: "block", marginTop: 6, wordBreak: "break-all" }}>
          {String(m["contract"])}
        </code>
        {funds.length > 0 && <div className="meta" style={{ marginTop: 6 }}>Attaches {funds.map((c) => attached(c, tokens[c.denom])).join(", ")}</div>}
        <pre className="message-box">{visible(json)}</pre>
      </div>
    );
  }
  const staking = STAKING_CARD[type];
  if (staking) {
    const coin = m["amount"] as Coin | undefined;
    const field = (label: string, key: string) =>
      typeof m[key] === "string" && (
        <>
          <div className="eyebrow" style={{ marginTop: 10 }}>
            {label}
          </div>
          <code className="mono" style={{ display: "block", marginTop: 4, wordBreak: "break-all" }}>
            {String(m[key])}
          </code>
        </>
      );
    return (
      <div className="surface">
        <div className="eyebrow">{staking.title}</div>
        {coin && typeof coin.amount === "string" && (
          <div className="hero" style={{ fontSize: 20, marginTop: 6 }}>
            {coin.denom === "inj" ? formatUnits(coin.amount, 18) : coin.amount} <span className="unit">{coin.denom === "inj" ? "INJ" : shortDenom(coin.denom)}</span>
          </div>
        )}
        {field(type === "redelegate" ? "From validator" : "Validator", type === "redelegate" ? "from_validator" : "validator")}
        {type === "redelegate" && field("To validator", "to_validator")}
        {type === "transfer_delegation" && field("Given to", "receiver")}
      </div>
    );
  }
  const { type: _t, ...rest } = m;
  return (
    <div className="surface">
      <div className="eyebrow">{type.replace(/_/g, " ")}</div>
      <pre className="message-box">{visible(JSON.stringify(rest, null, 2))}</pre>
    </div>
  );
}

function TypedData({ d }: { d: Record<string, unknown> }) {
  const domain = (d["domain"] ?? {}) as Record<string, unknown>;
  return (
    <>
      <Rows>
        <div className="row">
          <span>App</span>
          <span>{domain["name"] === undefined ? "Not named" : visible(String(domain["name"]))}</span>
        </div>
        {domain["verifyingContract"] !== undefined && (
          <div className="row">
            <span>Contract</span>
            <span className="mono">{shortAddress(String(domain["verifyingContract"]))}</span>
          </div>
        )}
        <div className="row">
          <span>Type</span>
          <span>{visible(String(d["primary_type"]))}</span>
        </div>
      </Rows>
      <div className="surface">
        <div className="eyebrow">Message</div>
        <pre className="message-box">{visible(JSON.stringify(d["message"], null, 2))}</pre>
      </div>
    </>
  );
}

