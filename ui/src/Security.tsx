// Security, each step behind the password: show a wallet's recovery phrase (or its imported
// key) or an account's private key, set a new password, take one wallet off this device,
// or everything. What's shown lives only in this screen's state.

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { useBackend } from "./backend";
import { CheckIcon, CopyIcon } from "./icons";
import { BackBar, Callout, clock, PasswordInput, Screen, useCountdown } from "./kit";
import type { Status, WalletInfo } from "./protocol";
import { useRequest } from "./request";

const MIN_PASSWORD = 8;

export type SecurityView = "phrase" | "key" | "password" | "reset";

/** A screen with a password field that runs `onPassword` on submit. */
function PasswordStep({
  title,
  lead,
  warning,
  action,
  busy,
  error,
  retryAt = null,
  danger,
  placeholder = "Your password",
  ready = true,
  children,
  onPassword,
  onBack,
}: {
  title: string;
  lead?: string;
  warning?: ReactNode;
  /** The password field's placeholder. */
  placeholder?: string;
  action: string;
  busy: boolean;
  error: string | null;
  /** When the password may be tried again, after too many wrong ones (unix ms). */
  retryAt?: number | null;
  danger?: boolean;
  /** False while the rest of the form isn't filled in. */
  ready?: boolean;
  children?: ReactNode;
  onPassword: (password: string) => void;
  onBack: () => void;
}) {
  const [password, setPassword] = useState("");
  const wait = useCountdown(error ? retryAt : null);
  return (
    <form
      style={{ height: "100%" }}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (password && ready) onPassword(password.normalize("NFC"));
      }}
    >
      <Screen
        top={<BackBar title={title} onBack={onBack} />}
        foot={
          <>
            {error && <p className="error">{wait > 0 ? "Too many wrong tries. Wait, then try again." : error}</p>}
            <button className={danger ? "btn btn-danger" : "btn btn-gold"} type="submit" disabled={busy || !password || !ready || wait > 0}>
              {busy ? "Checking…" : wait > 0 ? `Try again in ${clock(wait)}` : action}
            </button>
          </>
        }
      >
        {lead && <p className="lead">{lead}</p>}
        {warning}
        <PasswordInput aria-label="Password" placeholder={placeholder} autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        {children}
      </Screen>
    </form>
  );
}

/** A wallet's recovery phrase (or its key), or the account in use's private key. */
/** How long a copied private key stays on the clipboard. */
const CLEAR_MS = 30_000;

export function RevealView({ what, wallet, status, onBack }: { what: "phrase" | "key"; wallet?: WalletInfo | undefined; status: Status; onBack: () => void }) {
  const { run, error, busy, retryAt } = useRequest();
  const backend = useBackend();
  const [shown, setShown] = useState<{ phrase?: string; private_key?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // A copied key is taken off the clipboard after 30 s by the worker, and here too when this
  // screen goes while the page is still open.
  const clearing = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (clearing.current === null) return;
    clearTimeout(clearing.current);
    clearing.current = null;
    void backend.copy("").catch(() => {});
  };
  useEffect(() => clear, []);
  const account = status.accounts[status.active];
  const phrase = wallet?.type === "mnemonic";
  const title = what === "phrase" ? (phrase ? "Recovery phrase" : "Private key") : "Private key";

  if (!shown) {
    return (
      <PasswordStep
        title={title}
        lead={
          what === "phrase"
            ? phrase
              ? `The words that restore every account in ${wallet?.name ?? "this wallet"}.`
              : `The key that restores ${wallet?.name ?? "this wallet"}.`
            : `The key to ${account?.name ?? "this account"} alone, to import it into another wallet.`
        }
        warning={<Callout level="red">Anyone who sees it can take your funds. Never type it into a site.</Callout>}
        action="Show"
        busy={busy}
        error={error}
        retryAt={retryAt}
        onPassword={(password) =>
          void run({ type: "reveal_secret", password, ...(what === "key" ? { index: status.active } : wallet ? { wallet: wallet.id } : {}) }).then((r) => r && setShown(r))
        }
        onBack={onBack}
      />
    );
  }
  const key = shown.private_key;
  return (
    <Screen
      top={<BackBar title={title} onBack={onBack} />}
      foot={
        key ? (
          <button
            className="btn"
            onClick={() => {
              // The worker clears it in 30 s: this page may be gone by then (a popup closes as
              // soon as the user goes to paste). Asked first, so the key is never on the
              // clipboard with no clear set (run-5).
              void backend.send({ type: "clear_clipboard_later" }).catch(() => {});
              void backend.copy(key).then(() => {
                setCopied(true);
                if (clearing.current !== null) clearTimeout(clearing.current);
                clearing.current = setTimeout(() => {
                  clear();
                  setCopied(false);
                }, CLEAR_MS);
              });
            }}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
            {copied ? "Copied. Cleared in 30 s" : "Copy key"}
          </button>
        ) : (
          <button className="btn" onClick={onBack}>
            Done
          </button>
        )
      }
    >
      <Callout level="red">Anyone who sees it can take your funds. Never type it into a site.</Callout>
      {shown.phrase ? (
        <div className="surface">
          <ol className="words">
            {shown.phrase.split(" ").map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ol>
        </div>
      ) : (
        <div className="well">
          <code className="mono address" style={{ fontSize: 14, lineHeight: "21px", wordBreak: "break-all" }}>
            {key}
          </code>
        </div>
      )}
    </Screen>
  );
}

export function ChangePasswordView({ onDone, onBack }: { onDone: (s: Status) => void; onBack: () => void }) {
  const { run, error, busy, retryAt } = useRequest();
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [shown, setShown] = useState(false);
  const ok = [...next].length >= MIN_PASSWORD && next === again;
  const mismatch = again.length > 0 && next !== again && again.length >= next.length;
  return (
    <PasswordStep
      title="Change password"
      placeholder="Current password"
      action="Change password"
      busy={busy}
      ready={ok}
      error={error}
      retryAt={retryAt}
      onPassword={(password) => void run({ type: "change_password", password, new_password: next.normalize("NFC") }).then((s) => s && onDone(s))}
      onBack={onBack}
    >
      <PasswordInput aria-label="New password" placeholder={`New password, at least ${MIN_PASSWORD} characters`} shown={shown} onShow={setShown} value={next} onChange={(e) => setNext(e.target.value)} />
      <PasswordInput aria-label="Repeat the new password" placeholder="Repeat the new password" shown={shown} value={again} onChange={(e) => setAgain(e.target.value)} />
      {mismatch && <p className="error">The new passwords don&apos;t match.</p>}
      <p className="meta setting-note">Your keys stay the same. If someone may know the old password, move your funds to a new wallet.</p>
    </PasswordStep>
  );
}

/** Every wallet and account out of the wallet. Chrome's storage files may keep copies until it
 *  compacts them, which an extension can't force; removing the extension deletes them (run-6). */
export function ResetView({ onRemoved, onBack }: { onRemoved: (s: Status) => void; onBack: () => void }) {
  const { run, error, busy, retryAt } = useRequest();
  return (
    <PasswordStep
      title="Reset Choice Wallet"
      lead="This removes every wallet from Choice Wallet. To clear Chrome's copies too, then remove the extension."
      warning={<Callout level="red">Only your recovery phrases and keys bring them back. Check you have them first.</Callout>}
      action="Reset"
      danger
      busy={busy}
      error={error}
      retryAt={retryAt}
      onPassword={(password) => void run({ type: "reset", password }).then((s) => s && onRemoved(s))}
      onBack={onBack}
    />
  );
}

/** One wallet and its accounts out of the wallet (Chrome's storage files may keep a copy, as
 *  for a reset). */
export function RemoveWalletView({ wallet, onRemoved, onBack }: { wallet: WalletInfo; onRemoved: (s: Status) => void; onBack: () => void }) {
  const { run, error, busy, retryAt } = useRequest();
  return (
    <PasswordStep
      title={`Remove ${wallet.name}`}
      lead="This removes the wallet and its accounts from Choice Wallet. Their funds stay on chain."
      warning={
        wallet.type === "ledger" ? (
          <Callout level="amber">Its keys stay on the Ledger. Add it again from the Ledger any time.</Callout>
        ) : (
          <Callout level="red">{wallet.type === "mnemonic" ? "Only its recovery phrase brings it back. Check you have it first." : "Only its private key brings it back. Check you have it first."}</Callout>
        )
      }
      action="Remove"
      danger
      busy={busy}
      error={error}
      retryAt={retryAt}
      onPassword={(password) => void run({ type: "remove_wallet", wallet: wallet.id, password }).then((s) => s && onRemoved(s))}
      onBack={onBack}
    />
  );
}
