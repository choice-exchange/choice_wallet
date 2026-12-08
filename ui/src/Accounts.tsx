// Accounts, grouped by the wallet they come from (a recovery phrase or an imported key),
// then the addresses being watched. Tapping one makes it the account in use, for the wallet
// and for connected sites. Each shows its tokens on Injective in dollars, its 0x address
// (copied by a click), and opens to every address it has; its ⋮ renames it, shows those,
// pins it to the top, hides it (folded at the bottom), or removes it (not a wallet's last). A
// wallet's ⋮ renames it, shows its phrase or key, or removes it. Under a phrase's accounts,
// "Add account" adds its next one in a tap; "Add wallet" makes or imports another wallet
// behind the same password, connects a Ledger, or watches an address.

import { NETWORKS } from "@choice-wallet/chain";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Backup, Confirm, Import } from "./App";
import { AddressCard } from "./AddressMenu";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, EyeIcon, EyeOffIcon, KeyIcon, PencilIcon, PlusIcon, TrashIcon } from "./icons";
import { IconMenu, MenuItem, MoreIcon } from "./Menu";
import { BackBar, formatUsd, Screen, shortAddress } from "./kit";
import type { AccountInfo, AccountPrefs, NewSecret, Status, WalletInfo } from "./protocol";
import { useBackend } from "./backend";
import { useKept } from "./kept";
import { identicon } from "./identicon";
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
  /** The account whose addresses' card is open, by its Injective address. */
  const [expanded, setExpanded] = useState<string | null>(null);
  // The card closes on a click anywhere else, or Escape (which would otherwise close the popup).
  useEffect(() => {
    if (!expanded) return;
    const away = (e: MouseEvent) => !(e.target as Element | null)?.closest?.(".account-tools.open") && setExpanded(null);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setExpanded(null);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [expanded]);
  const backend = useBackend();
  /** Each account's Injective tokens in dollars: the last read at once (kept for the session),
   *  then read again; pinned and hidden accounts. */
  const { value: kept, reload: reloadTotals } = useKept({ type: "account_totals" });
  const totals: Record<string, number> = kept ?? {};
  const [prefs, setPrefs] = useState<AccountPrefs>({ pinned: [], hidden: [] });
  const [showHidden, setShowHidden] = useState(false);
  const accountsSeen = useRef(status.accounts.length);
  useEffect(() => {
    void backend.send({ type: "account_prefs" }).then((r) => r.ok && setPrefs(r.result));
    // An account added or removed since: its total too.
    if (accountsSeen.current !== status.accounts.length) {
      accountsSeen.current = status.accounts.length;
      void reloadTotals();
    }
  }, [status.accounts.length]);
  const setPref = (address: string, change: { pinned?: boolean; hidden?: boolean }) => void run({ type: "set_account_pref", address, ...change }).then((p) => p && setPrefs(p));
  const [sub, setSub] = useState<Sub>({ name: "list" });
  const list = () => setSub({ name: "list" });

  if (sub.name === "add") {
    return (
      <AddAccountView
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
      return <EditRow key={address} a={a} index={i} onStatus={onStatus} onClose={() => setEditing(null)} />;
    }
    const removable = isWatch(a) || status.accounts.filter((x) => x.wallet === a.wallet).length > 1;
    const open = expanded === address;
    const pinned = prefs.pinned.includes(address);
    const hidden = prefs.hidden.includes(address);
    return (
      <div key={address} className="account-item">
        {/* The whole row picks the account, by its name's button; the rest are buttons of their own. */}
        <div className="token account-row pick" onClick={() => !busy && void use(i)} aria-current={i === status.active ? "true" : undefined}>
          <AccountMark a={a} index={i} />
          <span className="name">
            <button type="button" className="symbol" disabled={busy}>
              {a.name}
            </button>
            <span className={open ? "account-tools open" : "account-tools"}>
              <button
                type="button"
                className={open ? "chip-btn open" : "chip-btn"}
                aria-label={`${open ? "Hide" : "Show"} the addresses of ${a.name}`}
                aria-haspopup="true"
                aria-expanded={open}
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded(open ? null : address);
                }}
              >
                <ChevronDownIcon size={14} />
              </button>
              <CopyChip address={(isWatch(a) ? Object.values(a.addresses)[0] : a.addresses[NETWORKS[status.network].evm]) ?? address} label={`Copy ${a.name}'s address`} />
              {/* A card over the list, as Home's address has, not a panel pushing the rows down. */}
              {open && (
                <span className="account-addresses" onClick={(e) => e.stopPropagation()}>
                  <AddressCard addresses={a.addresses} network={status.network} label={`${a.name}'s addresses`} />
                </span>
              )}
            </span>
          </span>
          <span className="value account-value">
            {/* Until it's read, a placeholder its size, so the row doesn't shift when it lands. */}
            {totals[address] !== undefined ? <span className="amount" title="Its tokens on Injective that Choice prices. Not staking, trading accounts or other networks.">{formatUsd(totals[address])}</span> : kept === null ? <span className="skeleton account-value-skeleton" aria-label="Loading balance" /> : null}
            {/* The one in use needs no mark: its row is tinted, its total gold. */}
          </span>
          <div className="row-menu" onClick={(e) => e.stopPropagation()}>
            <IconMenu label={`Options for ${a.name}`} icon={<MoreIcon />}>
              {(close) => (
                <>
                  <MenuItem
                    onClick={() => {
                      close();
                      setEditing(address);
                    }}
                  >
                    <span>Rename</span>
                    <PencilIcon size={16} />
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      close();
                      setExpanded(open ? null : address);
                    }}
                  >
                    <span>{open ? "Hide addresses" : "Addresses"}</span>
                    <ListIcon />
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      close();
                      setPref(address, { pinned: !pinned });
                    }}
                  >
                    <span>{pinned ? "Unpin" : "Pin to top"}</span>
                    <PinIcon />
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      close();
                      setPref(address, { hidden: !hidden });
                    }}
                  >
                    <span>{hidden ? "Show account" : "Hide account"}</span>
                    {hidden ? <EyeIcon size={16} /> : <EyeOffIcon size={16} />}
                  </MenuItem>
                  {removable && (
                    <MenuItem
                      danger
                      onClick={() => {
                        close();
                        void run({ type: "remove_account", index: i }).then((s) => s && onStatus(s));
                      }}
                    >
                      <span>{isWatch(a) ? "Stop watching" : "Remove account"}</span>
                      <TrashIcon size={16} />
                    </MenuItem>
                  )}
                </>
              )}
            </IconMenu>
          </div>
        </div>
      </div>
    );
  };
  const addressOf = (a: AccountInfo) => a.addresses[COSMOS] ?? "";
  const all = status.accounts.map((a, i) => [a, i] as const);
  // Pinned accounts sit together at the top, in the order pinned; hidden ones fold away at the
  // bottom. The rest stay under their wallets.
  const pinnedList = prefs.pinned.flatMap((p) => all.filter(([a]) => addressOf(a) === p && !prefs.hidden.includes(p)));
  const hiddenList = all.filter(([a]) => prefs.hidden.includes(addressOf(a)));
  const indexed = all.filter(([a]) => !prefs.pinned.includes(addressOf(a)) && !prefs.hidden.includes(addressOf(a)));
  const watched = indexed.filter(([a]) => isWatch(a));

  return (
    <Screen
      top={<BackBar title="Accounts" onBack={onBack} />}
      // Kept at the bottom while the list scrolls under it.
      foot={
        <button className="btn" onClick={() => setSub({ name: "add" })}>
          Add wallet
        </button>
      }
    >
      {error && <p className="error">{error}</p>}
      {pinnedList.length > 0 && (
        <div className="wallet-group">
          <div className="eyebrow wallet-head">Pinned</div>
          <div className="token-list">{pinnedList.map(([a, i]) => row(a, i))}</div>
        </div>
      )}
      {status.wallets.map((w) => (
        <div key={w.id} className="wallet-group">
          {editing === w.id ? (
            <WalletEdit wallet={w} onStatus={onStatus} onClose={() => setEditing(null)} />
          ) : (
            <div className="eyebrow wallet-head">
              <span>{w.name}</span>
              <IconMenu label={`Options for ${w.name}`} icon={<MoreIcon />}>
                {(close) => (
                  <>
                    <MenuItem
                      onClick={() => {
                        close();
                        setEditing(w.id);
                      }}
                    >
                      <span>Rename</span>
                      <PencilIcon size={16} />
                    </MenuItem>
                    {w.type !== "ledger" && (
                      <MenuItem
                        onClick={() => {
                          close();
                          setSub({ name: "reveal", wallet: w });
                        }}
                      >
                        <span>{w.type === "mnemonic" ? "Show recovery phrase" : "Show private key"}</span>
                        <KeyIcon size={16} />
                      </MenuItem>
                    )}
                    <MenuItem
                      danger
                      onClick={() => {
                        close();
                        setSub({ name: "remove", wallet: w });
                      }}
                    >
                      <span>Remove wallet</span>
                      <TrashIcon size={16} />
                    </MenuItem>
                  </>
                )}
              </IconMenu>
            </div>
          )}
          <div className="token-list">
            {indexed.filter(([a]) => a.wallet === w.id).map(([a, i]) => row(a, i))}
            {/* A recovery phrase has more accounts in it: the next one, in a tap. */}
            {w.type === "mnemonic" && (
              <button type="button" className="add-account-row" aria-label={`Add account to ${w.name}`} disabled={busy} onClick={() => void run({ type: "add_account", wallet: w.id }).then((s) => {
                if (!s) return;
                onStatus(s);
                onBack();
              })}>
                <span className="add-account-plus">
                  <PlusIcon size={16} />
                </span>
                Add account
              </button>
            )}
          </div>
        </div>
      ))}
      {watched.length > 0 && (
        <div className="wallet-group">
          <div className="eyebrow wallet-head">Watching</div>
          <div className="token-list">{watched.map(([a, i]) => row(a, i))}</div>
        </div>
      )}
      {hiddenList.length > 0 && (
        <div className="wallet-group">
          <button type="button" className="eyebrow wallet-head hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
            Hidden ({hiddenList.length}) <ChevronDownIcon size={14} />
          </button>
          {showHidden && <div className="token-list">{hiddenList.map(([a, i]) => row(a, i))}</div>}
        </div>
      )}
    </Screen>
  );
}

/** What an account's mark is drawn from: its Injective address, which every account has (a
 *  watched one may have only another). */
function markSeed(a: AccountInfo): string {
  return a.addresses["cosmos:injective-1"] ?? Object.values(a.addresses).sort()[0] ?? a.public_key ?? a.name;
}

export function AccountMark({ a, index }: { a: AccountInfo; index: number }) {
  const id = useId();
  // A watched address: the eye, so it never passes for an account that can sign.
  if (isWatch(a)) {
    return (
      <span className={`mark account-mark tone-${index % 4}`} aria-hidden="true">
        <EyeIcon size={16} />
      </span>
    );
  }
  return <SeedMark seed={markSeed(a)} id={id} />;
}

/** The drawn mark for any address: an account's, or a contact's. */
export function SeedMark({ seed, id: given }: { seed: string; id?: string }) {
  const own = useId();
  const id = given ?? own;
  const m = identicon(seed);
  const g = `${id}-g`;
  const r = (m.angle * Math.PI) / 180;
  const dx = Math.cos(r) / 2;
  const dy = Math.sin(r) / 2;
  return (
    <span className="mark account-mark drawn" aria-hidden="true">
      <svg viewBox="0 0 40 40" width="100%" height="100%">
        <defs>
          <linearGradient id={g} x1={0.5 - dx} y1={0.5 - dy} x2={0.5 + dx} y2={0.5 + dy}>
            <stop offset="0" stopColor={m.from} />
            <stop offset="1" stopColor={m.to} />
          </linearGradient>
        </defs>
        <rect width="40" height="40" fill={`url(#${g})`} />
        <g transform={`rotate(${m.turn} ${m.x} ${m.y})`} fill={m.tint}>
          {m.shape === "orb" && <circle cx={m.x} cy={m.y} r={m.size * 0.8} />}
          {m.shape === "ring" && <circle cx={m.x} cy={m.y} r={m.size * 0.8} fill="none" stroke={m.tint} strokeWidth={3.5} />}
          {m.shape === "crescent" && <path d={`M${m.x - m.size} ${m.y}a${m.size} ${m.size} 0 0 0 ${m.size * 2} 0z`} />}
          {m.shape === "band" && <rect x={-10} y={m.y - m.size / 3} width={60} height={(m.size * 2) / 3} />}
        </g>
      </svg>
    </span>
  );
}

/** A name being edited. Enter or the check saves and closes; leaving the field saves; Escape
 *  closes without saving. A name that can't be saved stays, with why. */
export function NameEdit({ value, label, onSave, onClose }: { value: string; label: string; onSave: (name: string) => Promise<boolean>; onClose: () => void }) {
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

function WalletEdit({ wallet, onStatus, onClose }: { wallet: WalletInfo; onStatus: (s: Status) => void; onClose: () => void }) {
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
    </div>
  );
}

function EditRow({ a, index, onStatus, onClose }: { a: AccountInfo; index: number; onStatus: (s: Status) => void; onClose: () => void }) {
  const { run, error } = useRequest();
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
      </span>
    </div>
  );
}

/** An address, short, that copies in full on a click (and doesn't pick the row it's on). */
function CopyChip({ address, label }: { address: string; label: string }) {
  const backend = useBackend();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={copied ? "chip-btn address-chip copied" : "chip-btn address-chip"}
      title={address}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        void backend.copy(address).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      <span className="mono">{copied ? "Copied" : shortAddress(address)}</span>
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  );
}

/** A pin, for Pin to top. */
function PinIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
    </svg>
  );
}

/** Rows of addresses. */
function ListIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
      <path d="M4 6h.01M4 12h.01M4 18h.01M8 6h12M8 12h12M8 18h12" />
    </svg>
  );
}

type AddStep = { name: "choose" } | { name: "backup"; phrase: string } | { name: "confirm"; phrase: string } | { name: "import"; what: "mnemonic" | "private_key" } | { name: "watch" };

/** Another account from a phrase already here, or another wallet behind the same password: a new phrase (written down and checked), an
 *  imported phrase or key, or an address to watch. */
/** A row of Add wallet: what it adds, and how. */
function AddRow({ icon, label, sub, disabled, onClick }: { icon: ReactNode; label: string; sub: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="setting" disabled={disabled} onClick={onClick}>
      <span className="setting-icon">{icon}</span>
      <span className="setting-text">
        <span className="setting-label">{label}</span>
        <span className="setting-sub">{sub}</span>
      </span>
      <ChevronRightIcon size={16} className="setting-go" />
    </button>
  );
}

/** A recovery phrase: numbered words. */
function PhraseIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
      <path d="M4 6h.01M4 12h.01M4 18h.01M8 6h12M8 12h9M8 18h11" />
    </svg>
  );
}

/** A hardware wallet, plugged in. */
function DeviceIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="7" y="3" width="10" height="13" rx="2" />
      <path d="M10 16v3M14 16v3M9 21h6M10 7h4" />
    </svg>
  );
}

/** Another wallet behind the same password: a new phrase, one imported, a key, a Ledger, or
 *  an address to watch. */
function AddAccountView({ onDone, onBack }: { onDone: (s: Status) => void; onBack: () => void }) {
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
      return <Backup phrase={step.phrase} title="Add wallet" steps={2} onNext={() => go({ name: "confirm", phrase: step.phrase })} onBack={() => go({ name: "choose" })} />;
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
      return <Import what={step.what} title="Add wallet" busy={busy} error={error} onNext={(secret) => add(secret, false)} onBack={() => go({ name: "choose" })} />;
    case "watch":
      return (
        <Screen top={<BackBar title="Watch an address" onBack={() => go({ name: "choose" })} />}>
          <WatchForm onDone={onDone} onCancel={() => go({ name: "choose" })} />
        </Screen>
      );
    case "choose":
      return (
        <Screen
          top={<BackBar title="Add wallet" onBack={onBack} />}
          // A wallet made here, at the bottom; above it, one brought in from elsewhere.
          foot={
            <button type="button" className="btn btn-gold" disabled={busy} onClick={() => void run({ type: "generate", words: 12 }).then((r) => r && go({ name: "backup", phrase: r.phrase }))}>
              <PlusIcon /> Create a new wallet
            </button>
          }
        >
          {error && <p className="error">{error}</p>}
          <section className="setting-section" aria-label="Import">
            <h2 className="eyebrow">Import</h2>
            <div className="setting-group">
              <AddRow icon={<PhraseIcon />} label="Recovery phrase" sub="12 or 24 words, from any wallet" onClick={() => go({ name: "import", what: "mnemonic" })} />
              <AddRow icon={<KeyIcon />} label="Private key" sub="A single account" onClick={() => go({ name: "import", what: "private_key" })} />
              {backend.ledger && backend.openLedgerPage && <AddRow icon={<DeviceIcon />} label="Ledger" sub="Connect over USB" onClick={() => backend.openLedgerPage?.()} />}
            </div>
          </section>
          <section className="setting-section" aria-label="Watch only">
            <h2 className="eyebrow">Watch only</h2>
            <div className="setting-group">
              <AddRow icon={<EyeIcon />} label="Watch an address" sub="Follow its balances, without signing" onClick={() => go({ name: "watch" })} />
            </div>
          </section>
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
