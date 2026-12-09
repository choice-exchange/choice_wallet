// The address book: saved recipients, each with the memo an exchange needs, if any. A send
// to a saved address is named in its review, one that only looks like a saved address is
// flagged, and a saved memo has to be on the send.

import { useEffect, useRef, useState, type FormEvent } from "react";

import { AccountMark, SeedMark } from "./Accounts";

import { BookIcon, ChevronRightIcon, CloseIcon, SearchIcon } from "./icons";
import { BackBar, Callout, Screen, shortAddress } from "./kit";
import type { AccountInfo, Contact, WalletInfo } from "./protocol";
import { useRequest } from "./request";

/** A contact not saved yet, from a send. */
export type Draft = { address: string; memo: string };

const COSMOS = "cosmos:injective-1";

export function ContactsView({ prefill, onBack }: { prefill?: Draft | undefined; onBack: () => void }) {
  const { run, error } = useRequest();
  const [list, setList] = useState<Contact[] | null>(null);
  const [editing, setEditing] = useState<Contact | Draft | null>(prefill ?? null);

  useEffect(() => {
    void run({ type: "contacts" }).then((r) => r && setList(r));
  }, []);

  if (editing) {
    return (
      <ContactEditor
        initial={editing}
        onDone={(next) => {
          if (next) setList(next);
          // Opened from a send: back to where it came from.
          if (prefill) onBack();
          else setEditing(null);
        }}
      />
    );
  }

  return (
    <Screen
      top={<BackBar title="Address book" onBack={onBack} />}
      foot={
        <button className="btn btn-gold" onClick={() => setEditing({ address: "", memo: "" })}>
          Add contact
        </button>
      }
    >
      {error && <Callout level="amber">{error}</Callout>}
      {list === null && !error && [0, 1].map((i) => <div key={i} className="skeleton" style={{ height: 44 }} />)}
      {list?.length === 0 && (
        <div className="empty-sites">
          <span className="setting-icon">
            <BookIcon size={22} />
          </span>
          <strong>No contacts yet</strong>
          <span>A send to a saved address is named in its review, and a lookalike is flagged.</span>
        </div>
      )}
      {list && list.length > 0 && (
        <div className="token-list">
          {list.map((c) => (
            <button key={c.id} className="token" title={c.address} onClick={() => setEditing(c)}>
              <span className="name">
                <span className="symbol">{c.name}</span>
                <span className="sub mono">
                  {shortAddress(c.address)}
                  {c.memo ? ` · memo ${c.memo}` : ""}
                </span>
              </span>
              <ChevronRightIcon size={16} />
            </button>
          ))}
        </div>
      )}
      {list && list.length > 0 && <p className="footnote">Sends to a saved address are named in the review. Lookalikes are flagged.</p>}
    </Screen>
  );
}

function ContactEditor({ initial, onDone }: { initial: Contact | Draft; onDone: (list: Contact[] | null) => void }) {
  const saved = "id" in initial ? initial : null;
  const [name, setName] = useState(saved?.name ?? "");
  const [address, setAddress] = useState(initial.address);
  const [memo, setMemo] = useState(initial.memo);
  const { run, error, busy } = useRequest();

  async function save(e: FormEvent) {
    e.preventDefault();
    const r = await run({ type: "save_contact", ...(saved ? { id: saved.id } : {}), name, address: address.trim(), memo });
    if (r) onDone(r);
  }
  async function remove() {
    if (!saved) return;
    const r = await run({ type: "remove_contact", id: saved.id });
    if (r) onDone(r);
  }

  return (
    <form onSubmit={(e) => void save(e)} style={{ height: "100%" }}>
      <Screen
        top={<BackBar title={saved ? "Edit contact" : "New contact"} onBack={() => onDone(null)} />}
        foot={
          <>
            {error && <Callout level="amber">{error}</Callout>}
            <button className="btn btn-gold" type="submit" disabled={busy || !name.trim() || !address.trim()}>
              {busy ? "Saving…" : "Save"}
            </button>
            {saved && (
              <button type="button" className="btn btn-quiet danger-text" disabled={busy} onClick={() => void remove()}>
                Delete contact
              </button>
            )}
          </>
        }
      >
        <label className="field">
          <span className="eyebrow">Name</span>
          <input className="input" aria-label="Contact name" autoComplete="off" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span className="eyebrow">Address</span>
          <input className="input mono" aria-label="Contact address" placeholder="inj1… or 0x…" autoComplete="off" spellCheck={false} value={address} onChange={(e) => setAddress(e.target.value)} />
        </label>
        <label className="field">
          <span className="eyebrow">Memo</span>
          <input className="input mono" aria-label="Contact memo" placeholder="Only for exchanges" autoComplete="off" spellCheck={false} value={memo} onChange={(e) => setMemo(e.target.value)} />
          <span className="meta">An exchange shows it beside its deposit address. Sends here will need it.</span>
        </label>
      </Screen>
    </form>
  );
}

/** Pick a recipient: the user's other accounts, then the address book. */
export function RecipientPicker({
  accounts,
  wallets = [],
  contacts,
  chain,
  onPick,
  onBack,
}: {
  accounts: AccountInfo[];
  /** The wallets the accounts come from, for their names. */
  wallets?: WalletInfo[] | undefined;
  contacts: Contact[] | null;
  /** The chain the send is on (CAIP-2): each account shows its address there, and one with
   *  none there isn't offered. Injective's by default. */
  chain?: string | undefined;
  onPick: (address: string, memo: string) => void;
  onBack: () => void;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  useEffect(() => {
    sheet.current?.querySelector("input")?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => e.key === "Escape" && onBack();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  const q = query.trim().toLowerCase();
  const hit = (name: string, address: string) => !q || name.toLowerCase().includes(q) || address.toLowerCase().includes(q);
  const where = (a: AccountInfo) => a.addresses[chain ?? COSMOS];
  // The user's accounts by wallet, in the wallets' order, watched addresses last; then the address book.
  const own = accounts.filter((a) => where(a) && hit(a.name, where(a)!));
  const ids = [...new Set(own.map((a) => a.wallet))].sort((x, y) => (x === "watch" ? 1 : y === "watch" ? -1 : wallets.findIndex((w) => w.id === x) - wallets.findIndex((w) => w.id === y)));
  const groups = ids.map((id) => ({ id, title: id === "watch" ? "Watched" : (wallets.find((w) => w.id === id)?.name ?? "Your accounts"), list: own.filter((a) => a.wallet === id) }));
  // A contact is an Injective address (an exchange's, often): its 0x form on another chain
  // may be nobody's, so the address book is offered on Injective only, as Send's chips are.
  const book = (contacts ?? []).filter((c) => hit(c.name, c.address));
  return (
    <div className="sheet-backdrop" onClick={onBack}>
      <div ref={sheet} className="sheet recipient-sheet" role="dialog" aria-modal="true" aria-label="Select recipient" tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="title">Select recipient</span>
          <button type="button" className="icon-btn sheet-close" aria-label="Close" onClick={onBack}>
            <CloseIcon size={18} />
          </button>
        </div>
        <label className="search-field">
          <SearchIcon />
          <input
            className="input"
            placeholder={chain ? "Search your accounts" : "Search an account or contact"}
            aria-label={chain ? "Search your accounts" : "Search an account or contact"}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            // Enter picks nothing, and never sends a form the sheet is opened over.
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
          />
        </label>
        <div className="recipient-scroll">
          {groups.map((g) => (
            <section key={g.id} className="recipient-group">
              <span className="recipient-head">{g.title}</span>
              {g.list.map((a, i) => (
                <button key={where(a)} type="button" className="token recipient-row" title={where(a)} onClick={() => onPick(where(a)!, "")}>
                  <AccountMark a={a} index={i} />
                  <span className="name">
                    <span className="symbol">{a.name}</span>
                    <span className="sub mono">{shortAddress(where(a)!)}</span>
                  </span>
                </button>
              ))}
            </section>
          ))}
          {!chain && (
            <section className="recipient-group">
              <span className="recipient-head">Address book</span>
              {contacts === null && <div className="skeleton" style={{ height: 44 }} />}
              {contacts?.length === 0 && <p className="meta recipient-empty">No contacts yet. Add them in Settings.</p>}
              {book.map((c) => (
                <button key={c.id} type="button" className="token recipient-row" title={c.address} onClick={() => onPick(c.address, c.memo)}>
                  <SeedMark seed={c.address} />
                  <span className="name">
                    <span className="symbol">{c.name}</span>
                    <span className="sub mono">
                      {shortAddress(c.address)}
                      {c.memo ? ` · memo ${c.memo}` : ""}
                    </span>
                  </span>
                </button>
              ))}
            </section>
          )}
          {chain && groups.length === 0 && <p className="empty">{q ? "No one matches." : "No other account has an address here."}</p>}
          {!chain && q && groups.length === 0 && book.length === 0 && contacts !== null && <p className="empty">No one matches.</p>}
        </div>
      </div>
    </div>
  );
}
