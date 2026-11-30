// The chain picker: a pill on Home's top bar, and the sheet it opens. The sheet lists each
// chain with what the account holds there (those holding something first), so nothing is out
// of sight while Home shows one chain, and holds the switch between mainnet and the test
// networks.

import { chainByKey, type NetworkId } from "@choice-wallet/chain";
import { useEffect, useRef } from "react";

import { CHAIN_LOGOS } from "./chainLogos";
import { CheckIcon, ChevronDownIcon, GlobeIcon, PlusIcon } from "./icons";
import { Switch } from "./kit";
import { ALL_CHAINS, type ChainView } from "./protocol";
import { TokenMark } from "./TokenMark";

/** One chain in the sheet. No address: the account has no key there (an imported key, a
 *  watched address, a Ledger account). `total` is null while it loads. */
/** `add`: the account has no address there yet, but can get one (a Ledger, from its app). */
export type ChainRow = { chain: ChainView; address?: string; total: string | null; holds?: string; add?: { label: string; run: () => void } };

/** A chain's name on a network: "Injective Testnet", "Solana Devnet", "Base Sepolia". */
export function chainName(chain: ChainView, network: NetworkId): string {
  if (chain === ALL_CHAINS) return "All networks";
  return chainByKey(network, chain)?.name ?? chain;
}

/** An address short enough to sit beside what's held: "inj1npvw…90dz", "HAgk…Kpqk". */
function compact(a: string): string {
  const head = a.startsWith("inj1") ? 8 : a.startsWith("0x") ? 6 : 4;
  return a.length > head + 6 ? `${a.slice(0, head)}…${a.slice(-4)}` : a;
}

/** A chain's mark: its logo (./chainLogos.ts), or a monogram on its colour for one the wallet
 *  ships none for. */
export function ChainMark({ chain, small, network = "mainnet" }: { chain: ChainView; small?: boolean; network?: NetworkId }) {
  if (chain === ALL_CHAINS) {
    return (
      <span className={small ? "mark sm chain-mark add" : "mark chain-mark add"} aria-hidden="true">
        <GlobeIcon size={small ? 14 : 20} />
      </span>
    );
  }
  if (chain === "injective" || chain === "solana") {
    return <TokenMark denom={chain === "solana" ? "sol" : "inj"} symbol={chain === "solana" ? "SOL" : "INJ"} known small={small === true} />;
  }
  // An added chain's logo was fetched once, when it was added, and kept with it.
  const c = chainByKey(network, chain);
  const logo = CHAIN_LOGOS[chain] ?? (c?.added ? c.logo : undefined);
  if (logo) {
    return (
      <span className={small ? "mark sm" : "mark"} style={{ borderColor: "transparent" }} aria-hidden="true">
        <img src={logo} alt="" />
      </span>
    );
  }
  const mark = c?.mark ?? { letters: chain.slice(0, 2).toUpperCase(), color: "#555" };
  return (
    <span className={small ? "mark sm chain-mark" : "mark chain-mark"} aria-hidden="true" style={{ background: mark.color, borderColor: "transparent" }}>
      {mark.letters}
    </span>
  );
}

export function ChainPill({ chain, network, onClick }: { chain: ChainView; network: NetworkId; onClick: () => void }) {
  return (
    <button className="pill chain-pill" aria-haspopup="dialog" aria-label={`Chain: ${chainName(chain, network)}. Change chain`} onClick={onClick}>
      <span className="chain-pill-mark">
        <ChainMark chain={chain} network={network} small />
        {network === "testnet" && <span className="dot testnet" />}
      </span>
      <span className="chain-pill-name">{chain === ALL_CHAINS ? "All" : (chainByKey("mainnet", chain)?.name ?? chainName(chain, network))}</span>
      <ChevronDownIcon size={14} />
    </button>
  );
}

export function ChainSheet({
  chain,
  network,
  rows,
  all,
  onPick,
  onTestnet,
  onAdd,
  onClose,
}: {
  chain: ChainView;
  network: NetworkId;
  rows: ChainRow[];
  /** Every chain's total together, when there is one. */
  all?: string;
  onPick: (c: ChainView) => void;
  onTestnet: (on: boolean) => void;
  /** Open the screen that adds an EVM chain. */
  onAdd: () => void;
  onClose: () => void;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Without scrolling: the sheet starts below its place, and a scroll to it would stay.
    sheet.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div ref={sheet} className="sheet" role="dialog" aria-modal="true" aria-label="Chains" tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <span className="title">Chains</span>
        </div>
        <div className="token-list">
          <button className="token chain-row" aria-current={chain === ALL_CHAINS ? "true" : undefined} onClick={() => onPick(ALL_CHAINS)}>
            <ChainMark chain={ALL_CHAINS} />
            <span className="name">
              <span className="symbol">All networks</span>
              <span className="sub">Everything in one place</span>
            </span>
            <span className="value">{all && <span className="amount">{all}</span>}</span>
            <span className="chain-check">{chain === ALL_CHAINS && <CheckIcon size={16} />}</span>
          </button>
          {rows.map((r) => (
            <button
              key={r.chain}
              className="token chain-row"
              aria-current={r.chain === chain ? "true" : undefined}
              disabled={!r.address && !r.add}
              onClick={() => (r.address ? onPick(r.chain) : r.add?.run())}
            >
              <ChainMark chain={r.chain} network={network} />
              <span className="name">
                <span className="symbol">{chainName(r.chain, network)}</span>
                <span className="sub">{r.address ? [compact(r.address), r.holds].filter(Boolean).join(" · ") : (r.add?.label ?? "Not on this account")}</span>
              </span>
              <span className="value">
                {r.address && (r.total === null ? <span className="skeleton" style={{ width: 56, height: 16 }} /> : <span className="amount">{r.total}</span>)}
              </span>
              <span className="chain-check">{r.chain === chain && <CheckIcon size={16} />}</span>
            </button>
          ))}
          <button className="token chain-row add-chain" onClick={onAdd}>
            <span className="mark chain-mark add" aria-hidden="true">
              <PlusIcon size={18} />
            </span>
            <span className="name">
              <span className="symbol">Add a chain</span>
              <span className="sub">Any EVM chain{network === "testnet" ? " or test network" : ""}</span>
            </span>
          </button>
        </div>
        <Switch label="Test networks" checked={network === "testnet"} onChange={onTestnet} />
        <p className="meta">{network === "testnet" ? "Each chain's test network. Test tokens only." : "Turn on for each chain's test network."}</p>
      </div>
    </div>
  );
}
