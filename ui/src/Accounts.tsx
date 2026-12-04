// Accounts, grouped by the wallet they come from (a recovery phrase or an imported key),
// then the addresses being watched. Tapping one makes it the account in use, for the wallet
// and for connected sites. The pencil by an account renames it, or drops it (not a wallet's
// last); the one by a wallet renames it, shows its phrase or key, or removes it. "Add
// account" adds one to a phrase, or makes or imports another wallet behind the same password.

import { useRef, useState, type FormEvent } from "react";

import { Backup, Confirm, Import } from "./App";
import { CheckIcon, EyeIcon, PencilIcon, PlusIcon } from "./icons";
import { BackBar, Screen, shortAddress } from "./kit";
import type { AccountInfo, NewSecret, Status, WalletInfo } from "./protocol";
import { useBackend } from "./backend";
import { useRequest } from "./request";
import { RemoveWalletView, RevealView } from "./Security";

const COSMOS = "cosmos:injective-1";

export const isWatch = (a: AccountInfo | undefined) => a?.account.derivation === "watch";

type Sub =
  | { name: "list" }
  | { name: "add" }
  | { name: "reveal"; wallet: WalletInfo }
  | { name: "remove"; wallet: WalletInfo };

export function AccountsView({ status, onStatus, onBack }: { status: Status; onStatus: (s: Status) => void; onBack: () => void }) {
  const { run, error, busy } = useRequest();
  /** What is being edited: an account by its address, or a wallet by its ID. */
  const [editing, setEditing] = useState<string | null>(null);
  const [sub, setSub] = useState<Sub>({ name: "list" });
  const list = () => setSub({ name: "list" });

  if (sub.name === "add") {
    return (
      <AddAccountView
        wallets={status.wallets}
        onDone={(s) => {
          onStatus(s);
          onBack();
        }}
        onBack={list}
      />
    );
  }
  if (sub.name === "reveal") return <RevealView what="phrase" wallet={sub.wallet} status={status} onBack={list} />;
  if (sub.name === "remove") {
    return (
      <RemoveWalletView
        wallet={sub.wallet}
        onRemoved={(s) => {
          onStatus(s);
          list();
        }}
        onBack={list}
      />
    );
  }

  const use = async (index: number) => {
    const s = await run({ type: "switch_account", index });
    if (s) {
      onStatus(s);
      onBack();
    }
  };
  const row = (a: AccountInfo, i: number) => {
    const address = a.addresses[COSMOS] ?? "";
    if (editing === address) {
      return <EditRow key={address} a={a} index={i} removable={isWatch(a) || status.accounts.filter((x) => x.wallet === a.wallet).length > 1} onStatus={onStatus} onClose={() => setEditing(null)} />;
    }
    return (
      // The whole row picks the account, by its name's button; the pencil is a button of its own.
      <div key={address} className="token account-row pick" onClick={() => !busy && void use(i)} aria-current={i === status.active ? "true" : undefined}>
        <AccountMark a={a} index={i} />
        <span className="name">
          <span className="account-name">
            <button type="button" className="symbol" disabled={busy}>
              {a.name}
            </button>
            <button
              type="button"
              className="edit-btn"
              aria-label={`Edit ${a.name}`}
              title="Rename"
              onClick={(e) => {
                e.stopPropagation();
                setEditing(address);
              }}
            >
              <PencilIcon size={14} />
            </button>
          </span>
          <span className="sub denom">{shortAddress(address)}</span>
        </span>
        <span className="value">{i === status.active && <CheckIcon size={18} />}</span>
      </div>
    );
  };
  const indexed = status.accounts.map((a, i) => [a, i] as const);
  const watched = indexed.filter(([a]) => isWatch(a));

  return (
    <Screen top={<BackBar title="Accounts" onBack={onBack} />}>
      {error && <p className="error">{error}</p>}
      {status.wallets.map((w) => (
        <div key={w.id} className="wallet-group">
          {editing === w.id ? (
            <WalletEdit
              wallet={w}
              onStatus={onStatus}
              onReveal={() => setSub({ name: "reveal", wallet: w })}
              onRemove={() => setSub({ name: "remove", wallet: w })}
              onClose={() => setEditing(null)}
            />
          ) : (
            <div className="eyebrow wallet-head">
              <span>{w.name}</span>
              <button type="button" className="edit-btn" aria-label={`Edit ${w.name}`} title={w.type === "ledger" ? "Rename or remove" : `Rename, show ${w.type === "mnemonic" ? "phrase" : "key"} or remove`} onClick={() => setEditing(w.id)}>
                <PencilIcon size={14} />
              </button>
            </div>
          )}
          <div className="token-list">{indexed.filter(([a]) => a.wallet === w.id).map(([a, i]) => row(a, i))}</div>
        </div>
      ))}
      {watched.length > 0 && (
        <div className="wallet-group">
          <div className="eyebrow wallet-head">Watching</div>
          <div className="token-list">{watched.map(([a, i]) => row(a, i))}</div>
        </div>
      )}
      <button className="btn" onClick={() => setSub({ name: "add" })}>
        <PlusIcon /> Add account
      </button>
    </Screen>
  );
}

/** A round mark with the account's first letter; an eye for a watched address. */
export function AccountMark({ a, index }: { a: AccountInfo; index: number }) {
  return (
    <span className={`mark account-mark tone-${index % 4}`} aria-hidden="true">
      {isWatch(a) ? <EyeIcon size={16} /> : (a.name.trim()[0] ?? "A").toUpperCase()}
    </span>
  );
}

/** A name being edited. Enter or the check saves and closes; leaving the field saves; Escape
 *  closes without saving. A name that can't be saved stays, with why. */
function NameEdit({ value, label, onSave, onClose }: { value: string; label: string; onSave: (name: string) => Promise<boolean>; onClose: () => void }) {
  const [name, setName] = useState(value);
  /** The name last saved, so leaving the field after Enter saves nothing again. */
  const saved = useRef(value);
  /** Escape was pressed: the field going away must not save. */
  const dropped = useRef(false);
  const save = async () => {
    const next = name.trim();
    if (dropped.current || next === saved.current) return true;
    if (!next) return false;
    if (!(await onSave(next))) return false;
    saved.current = next;
    return true;
  };
  const finish = () => void save().then((ok) => ok && onClose());
  return (
    <div className="name-edit">
      <input
        className="input"
        aria-label={label}
        maxLength={24}
        autoFocus
        value={name}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish();
          if (e.key === "Escape") {
            // Escape would otherwise close the extension's popup.
            e.preventDefault();
            dropped.current = true;
            onClose();
          }
        }}
      />
      {/* Keeps the focus in the field, so this saves once. */}
      <button type="button" className="icon-btn" aria-label="Save name" disabled={!name.trim()} onMouseDown={(e) => e.preventDefault()} onClick={finish}>
        <CheckIcon size={18} />
      </button>
    </div>
  );
}

function WalletEdit({ wallet, onStatus, onReveal, onRemove, onClose }: { wallet: WalletInfo; onStatus: (s: Status) => void; onReveal: () => void; onRemove: () => void; onClose: () => void }) {
  const { run, error } = useRequest();
  return (
    <div className="well wallet-edit">
      <NameEdit
        value={wallet.name}
        label={`Name of ${wallet.name}`}
        onClose={onClose}
        onSave={async (name) => {
          const s = await run({ type: "rename_wallet", wallet: wallet.id, name });
          if (s) onStatus(s);
          return s !== null;
        }}
      />
      {error && <span className="error">{error}</span>}
      <div className="add-token-actions">
        {wallet.type !== "ledger" && (
          <button type="button" className="pill" onClick={onReveal}>
            {wallet.type === "mnemonic" ? "Show phrase" : "Show key"}
          </button>
        )}
        <button type="button" className="pill danger" onClick={onRemove}>
          Remove
        </button>
      </div>
    </div>
  );
}

function EditRow({ a, index, removable, onStatus, onClose }: { a: AccountInfo; index: number; removable: boolean; onStatus: (s: Status) => void; onClose: () => void }) {
  const { run, error, busy } = useRequest();
  const remove = async () => {
    const s = await run({ type: "remove_account", index });
    if (!s) return;
    onStatus(s);
    onClose();
  };
  return (
    <div className="token account-row account-edit">
      <AccountMark a={a} index={index} />
      <span className="name">
        <NameEdit
          value={a.name}
          label={`Name of ${a.name}`}
          onClose={onClose}
          onSave={async (name) => {
            const s = await run({ type: "rename_account", index, name });
            if (s) onStatus(s);
            return s !== null;
          }}
        />
        {error && <span className="error">{error}</span>}
        {removable && (
          <button type="button" className="link danger" aria-label={`Remove ${a.name}`} disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={() => void remove()}>
            Remove account
          </button>
        )}
      </span>
    </div>
  );
}

type AddStep = { name: "choose" } | { name: "backup"; phrase: string } | { name: "confirm"; phrase: string } | { name: "import"; what: "mnemonic" | "private_key" } | { name: "watch" };

/** Another account from a phrase already here, or another wallet behind the same password: a new phrase (written down and checked), an
 *  imported phrase or key, or an address to watch. */
function AddAccountView({ wallets, onDone, onBack }: { wallets: readonly WalletInfo[]; onDone: (s: Status) => void; onBack: () => void }) {
  const { run, error, busy, setError } = useRequest();
  const backend = useBackend();
  const [step, setStep] = useState<AddStep>({ name: "choose" });
  const go = (s: AddStep) => {
    setError(null);
    setStep(s);
  };
  const add = (secret: NewSecret, created: boolean) => void run({ type: "add_wallet", secret, created }).then((s) => s && onDone(s));

  switch (step.name) {
    case "backup":
      return <Backup phrase={step.phrase} title="Add account" steps={2} onNext={() => go({ name: "confirm", phrase: step.phrase })} onBack={() => go({ name: "choose" })} />;
    case "confirm":
      return (
        <Confirm
          phrase={step.phrase}
          title="Add account"
          steps={2}
          busy={busy}
          error={error}
          onDone={() => add({ mnemonic: step.phrase }, true)}
          onBack={() => go({ name: "backup", phrase: step.phrase })}
        />
      );
    case "import":
      return <Import what={step.what} title="Add account" busy={busy} error={error} onNext={(secret) => add(secret, false)} onBack={() => go({ name: "choose" })} />;
    case "watch":
      return (
        <Screen top={<BackBar title="Watch an address" onBack={() => go({ name: "choose" })} />}>
          <WatchForm onDone={onDone} onCancel={() => go({ name: "choose" })} />
        </Screen>
      );
    case "choose":
      return (
        <Screen top={<BackBar title="Add account" onBack={onBack} />}>
          {error && <p className="error">{error}</p>}
          <div className="well rows">
            {wallets
              .filter((w) => w.type === "mnemonic")
              .map((w) => (
                <button key={w.id} type="button" className="row link-row" disabled={busy} onClick={() => void run({ type: "add_account", wallet: w.id }).then((s) => s && onDone(s))}>
                  New account from {w.name}
                </button>
              ))}
            <button
              type="button"
              className="row link-row"
              disabled={busy}
              onClick={() => void run({ type: "generate", words: 12 }).then((r) => r && go({ name: "backup", phrase: r.phrase }))}
            >
              Create a new recovery phrase
            </button>
            <button type="button" className="row link-row" onClick={() => go({ name: "import", what: "mnemonic" })}>
              Import a recovery phrase
            </button>
            <button type="button" className="row link-row" onClick={() => go({ name: "import", what: "private_key" })}>
              Import a private key
            </button>
            <button type="button" className="row link-row" onClick={() => go({ name: "watch" })}>
              Watch an address
            </button>
            {backend.ledger && backend.openLedgerPage && (
              <button type="button" className="row link-row" onClick={() => backend.openLedgerPage?.()}>
                Connect a Ledger
              </button>
            )}
          </div>
          <p className="footnote">It opens with the password you use now.</p>
        </Screen>
      );
  }
}

function WatchForm({ onDone, onCancel }: { onDone: (s: Status) => void; onCancel: () => void }) {
  const { run, error, busy } = useRequest();
  const [address, setAddress] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    const s = await run({ type: "add_watch", address: address.trim() });
    if (s) onDone(s);
  }
  return (
    <form className="well add-token" onSubmit={(e) => void submit(e)}>
      <input
        className="input mono"
        placeholder="inj1… or 0x…"
        aria-label="Address to watch"
        spellCheck={false}
        autoFocus
        value={address}
        onChange={(e) => setAddress(e.target.value)}
      />
      {error && <p className="error">{error}</p>}
      <span className="meta">See its balances and activity. It can't sign.</span>
      <div className="add-token-actions">
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn btn-gold" disabled={busy || !address.trim()}>
          {busy ? "Checking…" : "Watch"}
        </button>
      </div>
    </form>
  );
}
