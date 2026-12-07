// NFTs: the account's CW721 and ERC721 NFTs by collection, a collection added by its
// contract, and one NFT sent. Nothing is loaded from the NFTs' metadata links (that would
// tell their hosts what the account holds): names come from on-chain metadata, and a link
// shows as text to open on purpose.

import { useEffect, useState, type FormEvent } from "react";

import { useBackend } from "./backend";
import { identicon } from "./identicon";
import { useKept } from "./kept";
import { RecipientPicker } from "./Contacts";
import { CheckIcon, CopyIcon, ImageIcon, PlusIcon } from "./icons";
import { BackBar, Callout, Screen, shortAddress } from "./kit";
import type { AccountInfo, Contact, Nft, NftCollection, SendReview, WalletInfo } from "./protocol";
import { useRequest } from "./request";
import { visible } from "./review";

/** A collection's or NFT's tile: its first letters on colours drawn from its address (and
 *  token ID), never a remote image. */
function Tile({ text, seed, big }: { text: string; seed: string; big?: boolean }) {
  const letters = (text.replace(/^#/, "").match(/[\p{L}\p{N}]/gu) ?? ["?"]).slice(0, 2).join("").toUpperCase();
  const m = identicon(seed);
  return (
    <span className={big ? "nft-tile big" : "nft-tile"} style={{ background: `linear-gradient(${m.angle}deg, ${m.from}, ${m.to})` }} aria-hidden="true">
      {letters}
    </span>
  );
}

/** "×25" for an ERC1155 holding of more than one. */
const heldText = (n: Nft) => (n.amount && n.amount !== "1" ? `×${n.amount}` : null);
const collectionName = (c: NftCollection) => c.name || shortAddress(c.address);
/** How many are held: "500+" when there are more than the wallet lists. */
const countText = (c: NftCollection) => `${c.items.length}${c.more ? "+" : ""}`;

/** One NFT as a card: its tile, name and collection. */
function NftCard({ c, n, onOpen }: { c: NftCollection; n: Nft; onOpen: () => void }) {
  const held = heldText(n);
  return (
    <button type="button" className="nft-card" onClick={onOpen} title={`${c.address} #${visible(n.tokenId)}`}>
      <span className="nft-art">
        <Tile text={n.name || c.name || "?"} seed={`${c.address}#${n.tokenId}`} big />
        {held && <span className="nft-badge">{held}</span>}
      </span>
      <span className="nft-card-name">{nftLabel(n)}</span>
      <span className="nft-card-sub">{n.name ? `#${visible(n.tokenId)}` : collectionName(c)}</span>
    </button>
  );
}

/** A collection as a card: its tile, name and how many are held. */
function CollectionCard({ c, onOpen }: { c: NftCollection; onOpen: () => void }) {
  return (
    <button type="button" className="nft-card collection" onClick={onOpen} title={c.address}>
      <span className="nft-art">
        <Tile text={c.name || "?"} seed={c.address} big />
        <span className="nft-badge">{countText(c)}</span>
      </span>
      <span className="nft-card-name">{collectionName(c)}</span>
      <span className="nft-card-sub">{c.symbol || `${countText(c)} NFTs`}</span>
    </button>
  );
}

/** Its name, else its ID (a CW721 ID is the creator's text: shown with visible()). */
export const nftLabel = (n: Nft) => n.name || `#${visible(n.tokenId)}`;
const standardName = { cw721: "CW721", erc721: "ERC721", erc1155: "ERC1155" } as const;
/** Its standard, and Talis's word when Talis lists it: plain text, never the listed check
 *  (that is the wallet's word, for tokens). */
const standardText = (c: NftCollection) => (c.talis ? `${c.talis === "verified" ? "Verified on Talis" : "Talis"} · ${standardName[c.standard]}` : standardName[c.standard]);

/** The NFTs screen, opened from the every-chain Home. */
export function NftsView({ canSign, onOpen, onCollection, onBack }: { canSign: boolean; onOpen: (c: NftCollection, n: Nft) => void; onCollection: (c: NftCollection) => void; onBack: () => void }) {
  return (
    <Screen top={<BackBar title="NFTs" onBack={onBack} />}>
      <NftsPane canSign={canSign} onOpen={onOpen} onCollection={onCollection} />
    </Screen>
  );
}

/** The account's NFTs, two to a row: a collection as one card that opens it, and a collection
 *  of one NFT as that NFT. And a way to add a missing collection. The NFTs screen's body, and
 *  Home's NFTs pane. */
export function NftsPane({ canSign, onOpen, onCollection }: { canSign: boolean; onOpen: (c: NftCollection, n: Nft) => void; onCollection: (c: NftCollection) => void }) {
  const { run, error, busy } = useRequest();
  const { value: list, error: problem, update } = useKept({ type: "nfts" });
  const [adding, setAdding] = useState(false);
  const [address, setAddress] = useState("");
  const [tokenIds, setTokenIds] = useState("");
  // An EVM collection may not list what is held: then it is added by the token IDs held.
  const evm = address.trim().startsWith("0x");

  async function add(e: FormEvent) {
    e.preventDefault();
    const r = await run({ type: "add_nft_collection", address: address.trim(), ...(evm && tokenIds.trim() ? { tokenIds: tokenIds.trim() } : {}) });
    if (r) {
      update(r);
      setAdding(false);
      setAddress("");
      setTokenIds("");
    }
  }

  return (
    <>
      {problem && <Callout level="amber">{problem}</Callout>}
      {!list && !problem && (
        <div className="nft-grid">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton nft-skeleton" />
          ))}
        </div>
      )}
      {/* Nothing found: one card, and adding a collection right there. */}
      {list && list.collections.length === 0 && !adding && (
        <div className="empty-card nft-empty">
          <span className="empty-icon">
            <ImageIcon size={24} />
          </span>
          <strong>No NFTs yet</strong>
          <button type="button" className="btn btn-quiet nft-add" onClick={() => setAdding(true)}>
            <PlusIcon size={16} /> Add collection
          </button>
        </div>
      )}
      {/* A collection added by hand stays when none of it is held (nfts.ts keeps it), with 0. */}
      {list && list.collections.length > 0 && (
        <div className="nft-grid">
          {list.collections.map((c) =>
              c.items.length === 1 && !c.more ? (
                <NftCard key={c.address} c={c} n={c.items[0]!} onOpen={() => onOpen(c, c.items[0]!)} />
              ) : (
                <CollectionCard key={c.address} c={c} onOpen={() => onCollection(c)} />
              ),
            )}
        </div>
      )}
      {list?.incomplete && <p className="meta warn">Some NFTs may not be listed here.</p>}
      {list?.evmDown && <p className="meta warn">EVM NFTs may be missing: no EVM endpoint answered.</p>}
      {list?.cwDown && <p className="meta warn">CW721 NFTs may be missing: no Injective endpoint answered.</p>}
      {adding ? (
        <form className="well add-token" onSubmit={(e) => void add(e)}>
          <input
            className="input mono"
            placeholder="inj1… or 0x…"
            aria-label="Collection contract"
            spellCheck={false}
            autoFocus
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
          {evm && (
            <input
              className="input mono"
              placeholder="Token IDs (optional)"
              aria-label="Token IDs"
              spellCheck={false}
              inputMode="numeric"
              value={tokenIds}
              onChange={(e) => setTokenIds(e.target.value)}
            />
          )}
          {error && <p className="error">{error}</p>}
          <div className="add-token-actions">
            <button type="button" className="btn btn-quiet" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button className="btn btn-gold" disabled={busy || !address.trim()}>
              {busy ? "Checking…" : "Add"}
            </button>
          </div>
        </form>
      ) : (
        list &&
        list.collections.length > 0 && (
          <button type="button" className="btn btn-quiet nft-add" onClick={() => setAdding(true)}>
            <PlusIcon size={16} /> Add collection
          </button>
        )
      )}
      {!canSign && <p className="footnote">Watch-only: can't send.</p>}
    </>
  );
}

/** A contract's address, short, that copies in full on a tap. */
function CopyAddress({ address }: { address: string }) {
  const backend = useBackend();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={copied ? "chip-btn address-chip copied" : "chip-btn address-chip"}
      title={address}
      aria-label="Copy the contract's address"
      onClick={() =>
        void backend.copy(address).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      <span className="mono">{copied ? "Copied" : shortAddress(address)}</span>
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  );
}

/** One collection: what it is, and its NFTs two to a row. */
export function NftCollectionView({ collection: c, onOpen, onBack }: { collection: NftCollection; onOpen: (n: Nft) => void; onBack: () => void }) {
  return (
    <Screen top={<BackBar title={collectionName(c)} onBack={onBack} />}>
      <div className="nft-collection-head">
        <span className="meta">
          {standardText(c)} · {countText(c)}
        </span>
        <CopyAddress address={c.address} />
      </div>
      {c.items.length === 0 ? (
        <p className="empty">None held by this account.</p>
      ) : (
        <div className="nft-grid">
          {c.items.map((n) => (
            <NftCard key={n.tokenId} c={c} n={n} onOpen={() => onOpen(n)} />
          ))}
        </div>
      )}
    </Screen>
  );
}

/** One NFT: what it is, and a send. */
export function NftView({
  collection,
  nft,
  canSign,
  accounts,
  wallets,
  onReview,
  onBack,
}: {
  collection: NftCollection;
  nft: Nft;
  canSign: boolean;
  accounts: AccountInfo[];
  wallets?: WalletInfo[] | undefined;
  onReview: (review: SendReview, entered: string) => void;
  onBack: () => void;
}) {
  const backend = useBackend();
  const { run, error, busy } = useRequest();
  const [to, setTo] = useState("");
  // How many of an ERC1155 token to send: one by default.
  const [count, setCount] = useState("1");
  const many = collection.standard === "erc1155" && (nft.amount ?? "1") !== "1";
  const countOk = !many || (/^[1-9][0-9]{0,77}$/.test(count) && BigInt(count) <= BigInt(nft.amount ?? "1"));
  const [choosing, setChoosing] = useState(false);
  /** The send form is open (a Send button until then). */
  const [sending, setSending] = useState(false);
  const [contacts, setContacts] = useState<Contact[] | null>(null);

  useEffect(() => {
    void backend.send({ type: "contacts" }).then((r) => r.ok && setContacts(r.result));
  }, []);

  async function review(e: FormEvent) {
    e.preventDefault();
    const r = await run({ type: "prepare_nft_send", standard: collection.standard, collection: collection.address, tokenId: nft.tokenId, to: to.trim(), ...(collection.standard === "erc1155" ? { amount: many ? count : "1" } : {}) });
    if (r) onReview(r, to.trim());
  }

  const held = heldText(nft);
  return (
    <Screen
      top={<BackBar title={collectionName(collection)} onBack={onBack} />}
      overlay={
        choosing && (
          <RecipientPicker
            accounts={accounts}
            wallets={wallets}
            contacts={contacts}
            onBack={() => setChoosing(false)}
            onPick={(address) => {
              setTo(address);
              setChoosing(false);
            }}
          />
        )
      }
    >
      <div className="nft-show">
        <span className="nft-art">
          <Tile text={nft.name || collection.name || "?"} seed={`${collection.address}#${nft.tokenId}`} big />
          {held && <span className="nft-badge">{held}</span>}
        </span>
        <span className="nft-show-name">{nftLabel(nft)}</span>
      </div>
      <div className="well rows">
        <div className="row">
          <span>Token ID</span>
          <span className="mono" style={{ wordBreak: "break-all" }}>
            {visible(nft.tokenId)}
          </span>
        </div>
        <div className="row">
          <span>Contract</span>
          <CopyAddress address={collection.address} />
        </div>
        <div className="row">
          <span>Standard</span>
          <span>{standardText(collection)}</span>
        </div>
        {nft.uri && (
          <div className="row">
            <span>Metadata</span>
            {/* The creator's address: named before it opens (the browser's form of the host,
                so a look-alike shows as punycode). Never loaded by the wallet itself. */}
            {linkHost(nft.uri) ? (
              <button type="button" className="link" onClick={() => backend.openLink(nft.uri!)} title={visible(nft.uri)}>
                Open {linkHost(nft.uri)}
              </button>
            ) : (
              <span className="mono" style={{ wordBreak: "break-all" }}>
                {visible(nft.uri)}
              </span>
            )}
          </div>
        )}
      </div>
      {canSign &&
        (sending ? (
          <form className="well add-token" onSubmit={(e) => void review(e)}>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="input mono"
                placeholder={collection.standard === "cw721" ? "inj1… or 0x…" : "0x… or inj1…"}
                aria-label="Recipient"
                spellCheck={false}
                autoFocus
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
              <button type="button" className="pill" onClick={() => setChoosing(true)}>
                Contacts
              </button>
            </div>
            {many && (
              <label className="nft-count">
                <input className="input mono" inputMode="numeric" aria-label={`How many, up to ${nft.amount}`} placeholder="How many" value={count} onChange={(e) => setCount(e.target.value.trim())} />
                <span className="meta">of {nft.amount}</span>
              </label>
            )}
            {error && <p className="error">{error}</p>}
            <div className="add-token-actions">
              <button type="button" className="btn btn-quiet" onClick={() => setSending(false)}>
                Cancel
              </button>
              <button className="btn btn-gold" disabled={busy || !to.trim() || !countOk}>
                {busy ? "Checking…" : "Review"}
              </button>
            </div>
          </form>
        ) : (
          <button type="button" className="btn btn-gold" onClick={() => setSending(true)}>
            Send
          </button>
        ))}
    </Screen>
  );
}

/** An https link's host as the browser reads it, or null for anything else. */
function linkHost(uri: string): string | null {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" && !u.username && !u.password && u.host ? u.host : null;
  } catch {
    return null;
  }
}
