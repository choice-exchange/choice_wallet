// The account's addresses, from the one under its name on Home: hovering it (or focusing it)
// opens a card with each address the account has, one a row, each copied by a click. Every EVM
// chain shares one 0x address, so they are one row under their stacked marks.

import { chainList, NETWORKS, type NetworkId } from "@choice-wallet/chain";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useBackend } from "./backend";
import { ChainMark } from "./Chains";
import { CheckIcon, CopyIcon } from "./icons";

type Row = { key: string; name: string; marks: string[]; address: string };

/** "inj1npv…90dz", "0x585A…4A89", "2XGRF…Czuh". */
function short(a: string): string {
  const head = a.startsWith("inj1") ? 7 : a.startsWith("0x") ? 6 : 5;
  return a.length > head + 5 ? `${a.slice(0, head)}…${a.slice(-4)}` : a;
}

/** Each address the account has on `network`: Injective's, the EVM chains' (one row per
 *  distinct 0x address, which is one), and Solana's when it has one. */
export function addressRows(addresses: Record<string, string>, network: NetworkId): Row[] {
  const net = NETWORKS[network];
  const rows: Row[] = [];
  const inj = addresses[net.cosmos] ?? addresses["cosmos:injective-1"];
  if (inj) rows.push({ key: "injective", name: "Injective", marks: ["injective"], address: inj });
  const evm = new Map<string, Row>();
  for (const c of chainList(network)) {
    if (c.kind === "solana") continue;
    const a = addresses[c.caip2];
    if (!a) continue;
    const row = evm.get(a.toLowerCase());
    if (row) row.marks.push(c.key);
    else evm.set(a.toLowerCase(), { key: `evm ${a}`, name: c.kind === "injective" ? "Injective EVM" : c.name, marks: [c.key], address: a });
  }
  // A row for several chains is named for all of them.
  for (const r of evm.values()) rows.push(r.marks.length > 1 ? { ...r, name: "EVM" } : r);
  const sol = addresses[net.solana.caip2];
  if (sol) rows.push({ key: "solana", name: "Solana", marks: ["solana"], address: sol });
  return rows;
}

export function AddressMenu({ addresses, network, children }: { addresses: Record<string, string>; network: NetworkId; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const rows = addressRows(addresses, network);
  useEffect(() => () => clearTimeout(closing.current), []);
  if (rows.length < 2) return <>{children}</>;
  const show = () => {
    clearTimeout(closing.current);
    setOpen(true);
  };
  // A moment's grace, so the pointer can cross the gap into the card.
  const hide = () => {
    clearTimeout(closing.current);
    closing.current = setTimeout(() => setOpen(false), 160);
  };
  return (
    <div
      className="address-menu"
      ref={root}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={(e) => !root.current?.contains(e.relatedTarget as Node) && hide()}
      onKeyDown={(e) => {
        // Escape would otherwise close the extension's popup.
        if (e.key === "Escape" && open) {
          e.preventDefault();
          setOpen(false);
        }
      }}
    >
      {children}
      {open && <AddressCard addresses={addresses} network={network} label="Your addresses" />}
    </div>
  );
}

/** The card itself: each address, one a row, copied by a click. Also opened from an
 *  account's row (Accounts.tsx). */
export function AddressCard({ addresses, network, label }: { addresses: Record<string, string>; network: NetworkId; label: string }) {
  const backend = useBackend();
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <div className="address-card" role="group" aria-label={label}>
      {addressRows(addresses, network).map((r) => (
        <button
          key={r.key}
          type="button"
          className={copied === r.key ? "address-row copied" : "address-row"}
          title={r.address}
          aria-label={`Copy ${r.name} address`}
          onClick={() =>
            void backend.copy(r.address).then(() => {
              setCopied(r.key);
              setTimeout(() => setCopied((c) => (c === r.key ? null : c)), 1500);
            })
          }
        >
          <span className="address-marks">
            {r.marks.slice(0, 3).map((m) => (
              <ChainMark key={m} chain={m} network={network} small />
            ))}
          </span>
          <span className="address-name">{r.name}</span>
          <span className="mono address-short">{copied === r.key ? "Copied" : short(r.address)}</span>
          {copied === r.key ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
        </button>
      ))}
    </div>
  );
}
