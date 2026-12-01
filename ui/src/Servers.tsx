// The servers the wallet talks to for the chain picked on Home (and only those), from Settings.
// Unlike the rest of Settings these are typed, so they are saved by a button, once valid.

import type { AnyChain } from "@choice-wallet/chain";
import { useState, type FormEvent } from "react";

import { BackBar, Callout, Screen } from "./kit";
import type { Settings, Status } from "./protocol";
import { useRequest } from "./request";

export function ServersView({ picked, settings, onSaved, onStatus, onBack }: { picked: AnyChain; settings: Settings; onSaved: (s: Settings) => void; onStatus: (s: Status) => void; onBack: () => void }) {
  const { run, error, busy } = useRequest();
  const net = settings.network;
  const kind = picked.kind;
  const key = picked.key;
  const [text, setText] = useState(settings.lcd[net].join("\n"));
  const [evmText, setEvmText] = useState(settings.evm[net].join("\n"));
  const [indexText, setIndexText] = useState(settings.evmIndex[net].join("\n"));
  const [solanaText, setSolanaText] = useState(settings.solana[net].join("\n"));
  /** The picked EVM chain's endpoints (not Injective's own EVM side), and its history indexes. */
  const [chainText, setChainText] = useState((settings.chains[net][key] ?? []).join("\n"));
  const [historyText, setHistoryText] = useState((settings.chainHistory[net][key] ?? []).join("\n"));

  async function save(e: FormEvent) {
    e.preventDefault();
    const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
    const same = (a: string[], b: string[]) => a.join("\n") === b.join("\n");
    // Only the picked chain's endpoints are on screen, so only they are saved.
    const own = (t: string, defaults: string[]) => {
      const l = lines(t);
      return same(l, defaults) ? null : l;
    };
    const endpoints =
      kind === "solana"
        ? { solana: own(solanaText, settings.solanaDefault[net]) }
        : kind === "evm"
          ? { chain: { key, rpc: own(chainText, settings.chainsDefault[net][key] ?? []), index: own(historyText, settings.chainHistoryDefault[net][key] ?? []) } }
          : { lcd: own(text, settings.lcdDefault[net]), evm: own(evmText, settings.evmDefault[net]), evmIndex: own(indexText, settings.evmIndexDefault[net]) };
    const saved = await run({ type: "save_settings", network: net, ...endpoints });
    if (saved) onSaved(saved);
  }

  function defaults() {
    if (kind === "injective") {
      setText(settings.lcdDefault[net].join("\n"));
      setEvmText(settings.evmDefault[net].join("\n"));
      setIndexText(settings.evmIndexDefault[net].join("\n"));
    }
    if (kind === "solana") setSolanaText(settings.solanaDefault[net].join("\n"));
    if (kind === "evm") {
      setChainText((settings.chainsDefault[net][key] ?? []).join("\n"));
      setHistoryText((settings.chainHistoryDefault[net][key] ?? []).join("\n"));
    }
  }

  return (
    <form onSubmit={(e) => void save(e)} style={{ height: "100%" }}>
      <Screen
        top={
          <>
            <BackBar title="Network servers" onBack={onBack} />
            <button type="button" className="pill" onClick={defaults}>
              Use the defaults
            </button>
          </>
        }
        foot={
          <>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-gold" type="submit" disabled={busy}>
              Save
            </button>
          </>
        }
      >
        <p className="lead">One per line, tried in order.</p>
        {kind === "injective" && (
          <div className="server-fields">
            <label className="eyebrow" htmlFor="lcd-endpoints">
              Injective (LCD)
            </label>
            <textarea
              id="lcd-endpoints"
              className="textarea"
              rows={3}
              spellCheck={false}
              aria-label="Endpoints"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <label className="eyebrow" htmlFor="evm-endpoints">
              EVM (JSON-RPC)
            </label>
            <textarea
              id="evm-endpoints"
              className="textarea"
              rows={2}
              spellCheck={false}
              aria-label="EVM endpoints"
              value={evmText}
              onChange={(e) => setEvmText(e.target.value)}
            />
            <label className="eyebrow" htmlFor="evm-index">
              EVM history (Blockscout)
            </label>
            <textarea
              id="evm-index"
              className="textarea"
              rows={1}
              spellCheck={false}
              aria-label="Blockscout"
              value={indexText}
              onChange={(e) => setIndexText(e.target.value)}
            />
            <span className="meta">Finds tokens others send you. Empty turns it off.</span>
          </div>
        )}
        {kind === "solana" && (
          <div className="server-fields">
            <label className="eyebrow" htmlFor="solana-endpoints">
              {picked.name} (JSON-RPC)
            </label>
            <textarea
              id="solana-endpoints"
              className="textarea"
              rows={2}
              spellCheck={false}
              aria-label="Solana endpoints"
              value={solanaText}
              onChange={(e) => setSolanaText(e.target.value)}
            />
          </div>
        )}
        {kind === "evm" && (
          <div className="server-fields">
            <label className="eyebrow" htmlFor="chain-endpoints">
              {picked.name} (JSON-RPC)
            </label>
            <textarea
              id="chain-endpoints"
              className="textarea"
              rows={3}
              spellCheck={false}
              aria-label={`${picked.name} endpoints`}
              value={chainText}
              onChange={(e) => setChainText(e.target.value)}
            />
            <label className="eyebrow" htmlFor="chain-history">
              {picked.name} history (Blockscout or Etherscan-style)
            </label>
            <textarea
              id="chain-history"
              className="textarea"
              rows={1}
              spellCheck={false}
              aria-label={`${picked.name} history`}
              value={historyText}
              onChange={(e) => setHistoryText(e.target.value)}
            />
            <span className="meta">Finds your history there. Empty: only what this wallet sent.</span>
          </div>
        )}
        {picked.added && <RemoveChain chainId={picked.chainId} name={picked.name} onStatus={onStatus} />}
      </Screen>
    </form>
  );
}

/** Take an added chain off the list, with its endpoints. What the account holds there stays
 *  on the chain: adding it again shows it. */
function RemoveChain({ chainId, name, onStatus }: { chainId: number; name: string; onStatus: (s: Status) => void }) {
  const { run, error, busy } = useRequest();
  const [sure, setSure] = useState(false);
  return (
    <>
      {error && <Callout level="amber">{error}</Callout>}
      <button
        type="button"
        className="btn btn-quiet danger-text"
        disabled={busy}
        onClick={() => {
          if (!sure) return setSure(true);
          void run({ type: "remove_chain", chainId }).then((s) => s && onStatus(s));
        }}
      >
        {sure ? `Remove ${name}? Tap again` : `Remove ${name}`}
      </button>
    </>
  );
}
