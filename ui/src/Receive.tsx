// Receive: every network the account has an address on, each to copy or show as a QR code,
// and the QR code of the one picked.

import { chainByKey, chainList, NETWORKS } from "@choice-wallet/chain";
import { useMemo, useState } from "react";

import usdc from "./assets/tokens/usdc.png";
import { useBackend } from "./backend";
import { ChainMark, chainName } from "./Chains";
import { CheckIcon, ChevronRightIcon, CopyIcon, QrIcon, SearchIcon } from "./icons";
import { BackBar, Screen, shortAddress } from "./kit";
import type { ChainView, NetworkId } from "./protocol";
import { badgeDrop, encodeQr } from "./qr";
import { QrCode } from "./QrCode";

/** How far the chain mark on the code's edge reaches up from its bottom: 30 px, and its 3 px
 *  white ring above that (styles.css, .receive-badge). */
const BADGE_REACH = 30 + 3;

/** Which address is open: a chain, and for Injective which of its two forms. */
export type ReceiveOpen = { chain: ChainView; evm?: boolean };

type Entry = { id: string; open: ReceiveOpen; name: string; address: string; tag?: string };

/** The account's addresses, one row a network: Injective in both forms, Solana, then each
 *  EVM chain (the same 0x on all of them). The chain Home shows comes first. */
function entries(addresses: Record<string, string>, network: NetworkId, first: ChainView): Entry[] {
  const net = NETWORKS[network];
  const injective = chainName("injective", network);
  const list: Entry[] = [
    { id: "injective", open: { chain: "injective" }, name: injective, address: addresses[net.cosmos] ?? "" },
    { id: "injective-evm", open: { chain: "injective", evm: true }, name: injective, tag: "EVM", address: addresses[net.evm] ?? "" },
    { id: "solana", open: { chain: "solana" }, name: net.solana.name, address: addresses[net.solana.caip2] ?? "" },
    ...chainList(network)
      .filter((c) => c.kind === "evm")
      .map((c) => ({ id: c.key, open: { chain: c.key }, name: c.name, address: addresses[c.caip2] ?? "" })),
  ].filter((e) => e.address);
  const top = list.findIndex((e) => e.id === first);
  return top > 0 ? [list[top]!, ...list.slice(0, top), ...list.slice(top + 1)] : list;
}

export function Receive({
  addresses,
  network,
  chain,
  open,
  ledger,
  watched,
  onOpen,
  onCopied,
  onBack,
  onBridgeIn,
}: {
  addresses: Record<string, string>;
  network: NetworkId;
  /** The chain Home shows: first in the list. */
  chain: ChainView;
  /** The address shown as a QR code; none, the list. */
  open: ReceiveOpen | undefined;
  /** The account is on a Ledger: its Solana key comes from the device, not a phrase. */
  ledger: boolean;
  /** A watched address: the user holds no key for it, so it isn't "yours". */
  watched: boolean;
  onOpen: (o: ReceiveOpen | undefined) => void;
  /** An address copied from the list: funds may come on that chain. */
  onCopied?: (chain: ChainView) => void;
  onBack: () => void;
  onBridgeIn: () => void;
}) {
  const backend = useBackend();
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const all = entries(addresses, network, chain);

  const copy = (e: Entry) =>
    void backend.copy(e.address).then(() => {
      const id = e.id;
      onCopied?.(e.open.chain);
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
    });

  if (open) {
    const id = open.chain === "injective" && open.evm ? "injective-evm" : open.chain;
    const entry = all.find((e) => e.id === id);
    if (entry) return <ReceiveQr entry={entry} network={network} ledger={ledger} watched={watched} copied={copied === entry.id} onCopy={() => copy(entry)} onBack={() => onOpen(undefined)} onBridgeIn={onBridgeIn} />;
  }

  const q = query.trim().toLowerCase();
  const shown = all.filter((e) => !q || `${e.name} ${e.tag ?? ""}`.toLowerCase().includes(q));
  return (
    <Screen top={<BackBar title="Receive" onBack={onBack} />}>
      <label className="search-field">
        <SearchIcon />
        <input className="input" placeholder="Search networks" aria-label="Search networks" autoComplete="off" spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {/* Funds sent on the wrong chain can be lost: said before any address is taken. */}
      <p className="lead">Pick the network you&apos;re sending from. Tokens sent on another network can be lost.</p>
      {shown.length === 0 ? (
        <p className="empty">No networks match.</p>
      ) : (
        <div className="receive-list">
          {shown.map((e) => {
            const label = e.tag ? `${e.name} ${e.tag}` : e.name;
            const done = copied === e.id;
            return (
              <div key={e.id} className="receive-row">
                <button type="button" className="receive-row-main" onClick={() => onOpen(e.open)} aria-label={`Show ${label} address`}>
                  <ChainMark chain={e.open.chain} network={network} />
                  <span className="receive-row-text">
                    <span className="receive-row-name">
                      {e.name}
                      {e.tag && <span className="receive-tag">{e.tag}</span>}
                    </span>
                    {/* Copied from the row, without the QR view's note: which chain it is for. */}
                    <span className={done ? "receive-row-address mono copied" : "receive-row-address mono"}>{done ? `Copied · ${e.name} only` : shortAddress(e.address)}</span>
                  </span>
                </button>
                <button type="button" className={done ? "icon-btn copied" : "icon-btn"} aria-label={`Copy ${label} address`} title="Copy address" onClick={() => copy(e)}>
                  {done ? <CheckIcon size={19} /> : <CopyIcon size={19} />}
                </button>
                <button type="button" className="icon-btn" aria-label={`Show QR code for ${label}`} title="Show QR code" onClick={() => onOpen(e.open)}>
                  <QrIcon size={19} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </Screen>
  );
}

/** One address: its QR code on a lit tile with the chain's mark on its edge, the address in
 *  full below, and the one action, copy. */
function ReceiveQr({ entry, network, ledger, watched, copied, onCopy, onBack, onBridgeIn }: { entry: Entry; network: NetworkId; ledger: boolean; watched: boolean; copied: boolean; onCopy: () => void; onBack: () => void; onBridgeIn: () => void }) {
  const { address } = entry;
  // The mark covers the quiet zone only, however small the modules come out.
  const drop = useMemo(() => badgeDrop(encodeQr(address).size, BADGE_REACH), [address]);
  const whose = watched ? "its" : "your";
  const cluster = NETWORKS[network].solana;
  const side = entry.id === "injective" ? "cosmos" : entry.id === "injective-evm" ? "evm" : entry.id === "solana" ? "solana" : "elsewhere";
  const name = entry.tag ? `${entry.name} ${entry.tag}` : entry.name;
  const elsewhere = side === "elsewhere" ? chainByKey(network, entry.open.chain) : undefined;
  const note =
    side === "solana"
      ? watched
        ? `Only ${cluster.name} tokens.`
        : `Only ${cluster.name} tokens. Same ${ledger ? "Ledger" : "phrase"}, its own key.`
      : side === "elsewhere"
        ? `Only ${elsewhere?.name ?? entry.name} tokens. Same 0x on every EVM chain.`
        : side === "cosmos"
          ? `The same account as ${whose} EVM (0x) address.`
          : `The same account as ${whose} inj address.`;
  return (
    <Screen
      top={<BackBar title="Receive" onBack={onBack} />}
      foot={
        <button className="btn btn-gold" onClick={onCopy}>
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy address"}
        </button>
      }
    >
      <div className="surface-hero receive-card">
        <div className="receive-qr" style={{ marginBottom: Math.max(8, drop - 7) }}>
          <QrCode key={address} text={address} />
          <span className="receive-badge" style={{ bottom: -drop }}>
            <ChainMark chain={entry.open.chain} network={network} />
          </span>
        </div>
        <div className="receive-name">
          <span className="receive-title">{watched ? `${name} address` : `Your ${name} address`}</span>
          <span className="meta">{note}</span>
        </div>
        <button type="button" className={copied ? "receive-address copied" : "receive-address"} onClick={onCopy} aria-label={`Copy address ${address}`}>
          <AddressText address={address} />
        </button>
      </div>
      {/* Bridging in needs a key to sign with: not for a watched address. */}
      {!watched && (side === "cosmos" || side === "evm") && (
        <button type="button" className="receive-bridge" onClick={onBridgeIn}>
          <img src={usdc} alt="" width={32} height={32} />
          <span className="receive-bridge-text">
            <span>USDC on another chain?</span>
            <span className="meta">Bring it in to Injective</span>
          </span>
          <ChevronRightIcon size={18} />
        </button>
      )}
    </Screen>
  );
}

/** An address in groups of four, its start and end bright: the parts people check. */
function AddressText({ address }: { address: string }) {
  const head = address.startsWith("0x") ? 2 : address.startsWith("inj1") ? 4 : 0;
  const prefix = address.slice(0, head);
  const rest = address.slice(head);
  // Grouped from the end, so the last group, the one people compare, is always four. A
  // shorter first group joins the next, so the bright start is never just a character or two.
  const groups: string[] = [];
  for (let end = rest.length; end > 0; end -= 4) groups.unshift(rest.slice(Math.max(0, end - 4), end));
  if (groups.length > 2 && groups[0]!.length < 4) groups.splice(0, 2, groups[0]! + groups[1]!);
  return (
    <code className="receive-text address">
      {groups.map((g, i) => (
        <span key={i} className={i === 0 || i === groups.length - 1 ? "hi" : undefined}>
          {i === 0 && prefix && <span className="prefix">{prefix}</span>}
          {g}
        </span>
      ))}
    </code>
  );
}
