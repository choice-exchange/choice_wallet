// NFTs: the account's CW721 and ERC721 NFTs by collection, a collection added by its
// contract, and one NFT sent. Nothing is loaded from the NFTs' metadata links (that would
// tell their hosts what the account holds): names come from on-chain metadata, and a link
// shows as text to open on purpose.

import { useEffect, useState, type FormEvent } from "react";

import { useBackend } from "./backend";
import { useKept } from "./kept";
import { RecipientPicker } from "./Contacts";
import { BackBar, Callout, Screen, shortAddress } from "./kit";
import type { AccountInfo, Contact, Nft, NftCollection, SendReview, WalletInfo } from "./protocol";
import { useRequest } from "./request";
import { visible } from "./review";

/** A collection's or NFT's tile: its first letters, never a remote image. */
function Tile({ text, small }: { text: string; small?: boolean }) {
  const letters = (text.replace(/^#/, "").match(/[\p{L}\p{N}]/gu) ?? ["?"]).slice(0, 2).join("").toUpperCase();
  return (
    <span className={small ? "nft-tile small" : "nft-tile"} aria-hidden="true">
      {letters}
    </span>
  );
}

export const nftLabel = (n: Nft) => n.name || `#${n.tokenId}`;
const standardName = { cw721: "CW721", erc721: "ERC721", erc1155: "ERC1155" } as const;

/** The NFTs screen, opened from the every-chain Home. */
export function NftsView({ canSign, onOpen, onBack }: { canSign: boolean; onOpen: (c: NftCollection, n: Nft) => void; onBack: () => void }) {
  return (
    <Screen top={<BackBar title="NFTs" onBack={onBack} />}>
      <NftsPane canSign={canSign} onOpen={onOpen} />
    </Screen>
  );
}

/** The account's NFTs by collection, and a way to add a missing collection: the NFTs screen's
 *  body, and Home's NFTs pane. */
export function NftsPane({ canSign, onOpen }: { canSign: boolean; onOpen: (c: NftCollection, n: Nft) => void }) {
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

  const count = list?.collections.reduce((n, c) => n + c.items.length, 0) ?? 0;
  return (
    <>
      {problem && <Callout level="amber">{problem}</Callout>}
      {!list && !problem && <p className="meta">Looking for NFTs…</p>}
      {list && count === 0 && <p className="empty">No NFTs found. Add a collection by its contract if one is missing.</p>}
      {list?.collections.map((c) => (
        <div key={c.address} className="wallet-group">
          <div className="section-head">
            {/* One line: a long name ends in "…", the whole of it on hover. */}
            <span className="eyebrow collection-name" title={`${c.name}${c.symbol ? ` · ${c.symbol}` : ""}\n${c.address}`}>
              {c.name || shortAddress(c.address)}
              {c.symbol ? ` · ${c.symbol}` : ""}
            </span>
            {/* Talis's word, not the wallet's: said in plain text, never with the listed check. */}
            <span className="meta">{c.talis ? `${c.talis === "verified" ? "Verified on Talis" : "Talis"} · ${standardName[c.standard]}` : standardName[c.standard]}</span>
          </div>
          <div className="token-list">
            {c.items.map((n) => (
              <button key={n.tokenId} className="token" onClick={() => onOpen(c, n)} title={`${c.address} #${n.tokenId}`}>
                <Tile text={nftLabel(n)} />
                <span className="name">
                  <span className="symbol">{nftLabel(n)}</span>
                  <span className="sub denom">
                    {n.name ? `#${n.tokenId}` : shortAddress(c.address)}
                    {n.amount && n.amount !== "1" ? ` · ${n.amount} held` : ""}
                  </span>
                </span>
              </button>
            ))}
          </div>
          {c.more && <p className="meta">More are held than listed here.</p>}
        </div>
      ))}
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
          <span className="meta">A CW721, ERC721 or ERC1155 collection&apos;s contract.</span>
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
        list && (
          <button type="button" className="btn btn-quiet" onClick={() => setAdding(true)}>
            Add a collection
          </button>
        )
      )}
      <p className="footnote">{canSign ? "Found from your history and Talis's collections, and checked with each collection." : "Watch-only: this account can't send them."}</p>
    </>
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
  const [contacts, setContacts] = useState<Contact[] | null>(null);

  useEffect(() => {
    void backend.send({ type: "contacts" }).then((r) => r.ok && setContacts(r.result));
  }, []);


  async function review(e: FormEvent) {
    e.preventDefault();
    const r = await run({ type: "prepare_nft_send", standard: collection.standard, collection: collection.address, tokenId: nft.tokenId, to: to.trim(), ...(collection.standard === "erc1155" ? { amount: many ? count : "1" } : {}) });
    if (r) onReview(r, to.trim());
  }

  return (
    <Screen
      top={<BackBar title={nftLabel(nft)} onBack={onBack} />}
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
      <div className="surface-hero nft-hero">
        <Tile text={nftLabel(nft)} />
        <div className="name">
          <div className="symbol">{nftLabel(nft)}</div>
          <div className="meta">{collection.name || "Unnamed collection"}</div>
        </div>
      </div>
      <div className="well rows">
        <div className="row">
          <span>Token ID</span>
          <span className="mono" style={{ wordBreak: "break-all" }}>
            {visible(nft.tokenId)}
          </span>
        </div>
        <div className="row">
          <span>Collection</span>
          <span className="mono" title={collection.address}>
            {shortAddress(collection.address)} · {standardName[collection.standard]}
          </span>
        </div>
        {nft.uri && (
          <div className="row">
            <span>Metadata</span>
            {/* The creator's address: named before it opens (the browser's form of the host,
                so a look-alike shows as punycode). */}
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
      {canSign && (
        <form className="well add-token" onSubmit={(e) => void review(e)}>
          <span className="eyebrow">Send it</span>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input mono"
              placeholder={collection.standard === "cw721" ? "inj1… or 0x…" : "0x… or inj1…"}
              aria-label="Recipient"
              spellCheck={false}
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <button type="button" className="pill" onClick={() => setChoosing(true)}>
              Contacts
            </button>
          </div>
          {many && (
            <input className="input mono" inputMode="numeric" aria-label={`How many, up to ${nft.amount}`} placeholder={`How many, up to ${nft.amount}`} value={count} onChange={(e) => setCount(e.target.value.trim())} />
          )}
          {error && <p className="error">{error}</p>}
          <button className="btn btn-gold" disabled={busy || !to.trim() || !countOk}>
            {busy ? "Checking…" : "Review"}
          </button>
        </form>
      )}
      <p className="footnote">The wallet doesn&apos;t load NFT images or metadata, so their hosts don&apos;t learn what you hold.</p>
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
