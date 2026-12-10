// EVM JSON-RPC client: what the wallet needs to see EVM-only tokens (ERC20s with no bank
// denom) and send on Injective's EVM side, and to bridge USDC in from another EVM chain. Same rules as the LCD client: several
// user-settable endpoints, each checked to serve the expected chain (`eth_chainId`)
// before use, and a JSON-RPC error is the chain's answer while anything else moves on.
//
// Checked 2026-11-09 on both networks' defaults: CORS open to extension origins, batch
// requests answered in one round trip, Multicall3 deployed.

import type { Network } from "./networks.ts";
import { ChainError, Down, isObject, Pool, type Budget, type Fetch } from "./pool.ts";
import { cleanText } from "./tokens.ts";

/** JSON-RPC codes that mean the node, not the request, is the problem. */
const NODE_TROUBLE = new Set([-32005 /* limit exceeded */, -32603 /* internal */]);
/** Calls per batch request; public nodes cap batch sizes. */
const BATCH = 20;
/** A node behind a load-balanced endpoint that hasn't reached "latest" yet answers
 *  `header not found` (-32000); one missing the state, `missing trie node`. Seen 2026-11-23 on
 *  Injective's public endpoint about once in 400 calls: read as the chain's answer, an NFT
 *  check took it for "not yours" and the NFT went missing from the list. The same endpoint is
 *  asked again once (usually another node behind it), then the next endpoint. */
const BEHIND = /^(header not found|missing trie node)\b/i;

function behind(e: unknown): e is ChainError {
  return e instanceof ChainError && e.code === -32000 && BEHIND.test(e.message);
}

export interface Call {
  method: string;
  params: unknown[];
}

export class EvmRpc {
  /** The chain every endpoint must serve. */
  readonly network: Pick<Network, "evmChainId">;
  readonly pool: Pool;
  #id = 1;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number | undefined;

  /** `budget`: what its answers count against, when not the wallet's own (a site's endpoints). */
  constructor(network: Pick<Network, "evmChainId">, urls: readonly string[], fetch: Fetch, timeoutMs?: number, budget?: Budget, refusalEnds = false) {
    this.network = network;
    this.#fetch = fetch;
    this.#timeoutMs = timeoutMs;
    this.pool = new Pool(urls, {
      fetch,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(budget ? { budget } : {}),
      ...(refusalEnds ? { refusalEnds } : {}),
      identify: async (base) => {
        const served = await this.#send(base, { method: "eth_chainId", params: [] });
        if (typeof served !== "string" || BigInt(served) !== BigInt(network.evmChainId)) {
          throw new Down(`serves chain ${String(served)}, not ${network.evmChainId}`);
        }
      },
    });
  }

  /** A client on the same endpoints whose answers count against `budget`: a site's own reads,
   *  so what it asks for can't fill the wallet's (run-5). A read an endpoint refuses (a rate
   *  limit) isn't sent to the others, which the wallet's own reads need (run-8 NV13). */
  withBudget(budget: Budget): EvmRpc {
    return new EvmRpc(this.network, this.pool.urls, this.#fetch, this.#timeoutMs, budget, true);
  }

  /** One request to one endpoint (twice when the node answering is behind). */
  async #send(base: string, call: Call, nodeErrors = false): Promise<unknown> {
    for (let tries = 0; ; tries++) {
      const { status, body } = await this.pool.json(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.#id++, ...call }),
      }, { write: call.method === "eth_sendRawTransaction" });
      try {
        return answer(status, body, nodeErrors);
      } catch (e) {
        if (!behind(e)) throw e;
        if (tries > 0) throw new Down(`node behind: ${e.message}`);
      }
    }
  }

  /** One batch request: each answer in the calls' order, a `ChainError` for a call the chain
   *  refused. */
  async #sendBatch(base: string, calls: readonly Call[]): Promise<(unknown | ChainError)[]> {
    const chunk = calls.map((c) => ({ jsonrpc: "2.0", id: this.#id++, ...c }));
    const { status, body } = await this.pool.json(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chunk),
    });
    if (status !== 200 || !Array.isArray(body)) throw new Down(`batch: HTTP ${status}`);
    const byId = new Map(body.filter(isObject).map((r) => [r["id"], r]));
    return chunk.map((c) => {
      const r = byId.get(c.id);
      if (!r) throw new Down("batch: an answer is missing");
      try {
        return answer(200, r);
      } catch (e) {
        if (e instanceof ChainError) return e;
        throw e;
      }
    });
  }

  /** One call, on whichever endpoint answers. `nodeErrors`: the node's own error (-32603,
   *  -32005) is its answer to this call (a `ChainError`), not the endpoint failing: for a call
   *  a site's request can make the node give up on, as a simulation's time limit (geth answers
   *  -32603), which another endpoint would only give up on too (run-8 NV11). */
  call(method: string, params: unknown[] = [], opts: { nodeErrors?: boolean } = {}): Promise<unknown> {
    // A raw transaction goes only to an endpoint known to serve this chain.
    return this.pool.run((base) => this.#send(base, { method, params }, opts.nodeErrors ?? false), { write: method === "eth_sendRawTransaction" });
  }

  /** Several calls in batch requests, all on one endpoint. Each result is the call's value,
   *  or a `ChainError` for a call the chain refused (a revert, say): one bad call doesn't
   *  sink the others. A call a node that is behind answered is asked again once; still
   *  behind, the whole batch moves to the next endpoint, so a refusal is always the chain's. */
  async batch(calls: readonly Call[]): Promise<(unknown | ChainError)[]> {
    return (await this.pool.run(async (base) => {
      const out: (unknown | ChainError)[] = [];
      for (let i = 0; i < calls.length; i += BATCH) {
        const chunk = calls.slice(i, i + BATCH);
        const got = await this.#sendBatch(base, chunk);
        const again = got.flatMap((r, j) => (behind(r) ? [j] : []));
        if (again.length > 0) {
          const retried = await this.#sendBatch(base, again.map((j) => chunk[j]!));
          const still = retried.find(behind);
          if (still) throw new Down(`batch: node behind: ${still.message}`);
          again.forEach((j, k) => (got[j] = retried[k]));
        }
        out.push(...got);
      }
      return out;
    })) as (unknown | ChainError)[];
  }

  /** `holder`'s balance of each ERC20 (base units), or null where the call failed. */
  async erc20Balances(tokens: readonly string[], holder: string): Promise<(bigint | null)[]> {
    const data = `0x70a08231${word(holder)}`; // balanceOf(address)
    const results = await this.batch(tokens.map((to) => ({ method: "eth_call", params: [{ to, data }, "latest"] })));
    return results.map((r) => (typeof r === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(r) ? BigInt(r) : null));
  }

  /** What each spender may still take of each token from `owner` (`allowance(owner,
   *  spender)`), or null where the call failed. */
  async erc20Allowances(pairs: readonly { token: string; spender: string }[], owner: string): Promise<(bigint | null)[]> {
    const results = await this.batch(pairs.map((p) => ({ method: "eth_call", params: [{ to: p.token, data: `0xdd62ed3e${word(owner)}${word(p.spender)}` }, "latest"] })));
    return results.map((r) => (typeof r === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(r) ? BigInt(r) : null));
  }

  /** What each delegatee may still borrow on `owner`'s credit, by Aave debt token
   *  (`borrowAllowance(owner, delegatee)`), or null where the call failed. */
  async borrowAllowances(pairs: readonly { token: string; delegatee: string }[], owner: string): Promise<(bigint | null)[]> {
    const results = await this.batch(pairs.map((p) => ({ method: "eth_call", params: [{ to: p.token, data: `0x6bd76d24${word(owner)}${word(p.delegatee)}` }, "latest"] })));
    return results.map((r) => (typeof r === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(r) ? BigInt(r) : null));
  }

  /** Whether each operator may still move all of `owner`'s NFTs in its collection (null: the
   *  collection didn't answer). */
  async nftOperators(pairs: readonly { collection: string; operator: string }[], owner: string): Promise<(boolean | null)[]> {
    const results = await this.batch(pairs.map((p) => ({ method: "eth_call", params: [{ to: p.collection, data: `0xe985e9c5${word(owner)}${word(p.operator)}` }, "latest"] })));
    return results.map((r) => (typeof r === "string" && /^0x[0-9a-fA-F]{64}$/.test(r) ? BigInt(r) !== 0n : null));
  }

  /** Who each ERC721 token is approved for now: an address, "" for no one, or null when the
   *  collection didn't answer (a token burned or sent away reverts). */
  async nftApproved(items: readonly { collection: string; tokenId: string }[]): Promise<(string | null)[]> {
    const results = await this.batch(items.map((t) => ({ method: "eth_call", params: [{ to: t.collection, data: `0x081812fc${BigInt(t.tokenId).toString(16).padStart(64, "0")}` }, "latest"] })));
    return results.map((r) => (typeof r === "string" && /^0x0{64}$/.test(r) ? "" : typeof r === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(r) ? `0x${r.slice(26).toLowerCase()}` : null));
  }

  /** What Permit2 lets each spender take of `owner`'s token, when that ends, and the pair's
   *  next permit nonce (null: no answer). */
  async permit2Allowances(permit2: string, pairs: readonly { token: string; spender: string }[], owner: string): Promise<({ amount: bigint; expiration: number; nonce: number } | null)[]> {
    const results = await this.batch(pairs.map((p) => ({ method: "eth_call", params: [{ to: permit2, data: `0x927da105${word(owner)}${word(p.token)}${word(p.spender)}` }, "latest"] })));
    return results.map((r) => (typeof r === "string" ? permit2Answer(r) : null));
  }

  /** What Permit2 lets `spender` take of `owner`'s `token`: the amount, when it ends (unix
   *  seconds), and the pair's next permit nonce. */
  async permit2Allowance(permit2: string, owner: string, token: string, spender: string): Promise<{ amount: bigint; expiration: number; nonce: number }> {
    const r = await this.call("eth_call", [{ to: permit2, data: `0x927da105${word(owner)}${word(token)}${word(spender)}` }, "latest"]);
    const a = typeof r === "string" ? permit2Answer(r) : null;
    if (!a) throw new ChainError(-1, "Permit2 gave no allowance");
    return a;
  }

  /** Permit2's bitmap of `owner`'s used SignatureTransfer nonces, by word (`nonceBitmap`), or
   *  null where the call failed. A permit's nonce is word * 256 + bit. */
  async permit2NonceBitmaps(permit2: string, owner: string, words: readonly bigint[]): Promise<(bigint | null)[]> {
    const results = await this.batch(words.map((w) => ({ method: "eth_call", params: [{ to: permit2, data: `0x4fe02b44${word(owner)}${w.toString(16).padStart(64, "0")}` }, "latest"] })));
    return results.map((r) => (typeof r === "string" && /^0x[0-9a-fA-F]{64}$/.test(r) ? BigInt(r) : null));
  }

  /** An ERC20's symbol, name and decimals, or null if it doesn't answer like one. Symbols
   *  and names are whatever the deployer chose, cleaned like bank metadata. */
  async erc20Metadata(token: string): Promise<{ symbol: string; name: string; decimals: number } | null> {
    const call = (data: string): Call => ({ method: "eth_call", params: [{ to: token, data }, "latest"] });
    const [symbol, name, decimals] = await this.batch([call("0x95d89b41"), call("0x06fdde03"), call("0x313ce567")]);
    const d = typeof decimals === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(decimals) ? BigInt(decimals) : -1n;
    if (d < 0n || d > 36n) return null;
    const s = cleanText(abiString(symbol), 12);
    if (!s) return null;
    return { symbol: s, name: cleanText(abiString(name), 40), decimals: Number(d) };
  }
}

/** A JSON-RPC response: its result, or the chain's error. */
function answer(status: number, body: unknown, nodeErrors = false): unknown {
  if (isObject(body) && "result" in body && body["result"] !== undefined) return body["result"];
  const err = isObject(body) ? body["error"] : undefined;
  if (isObject(err) && typeof err["code"] === "number" && typeof err["message"] === "string") {
    // -32005 is a limit: the node refused the request rather than failed it.
    if (NODE_TROUBLE.has(err["code"]) && !nodeErrors) throw new Down(`code ${err["code"]}: ${err["message"]}`, { refused: err["code"] === -32005 });
    throw new ChainError(err["code"], err["message"].slice(0, 300));
  }
  throw new Down(`HTTP ${status}, not a JSON-RPC answer`, { refused: status >= 400 && status < 500 });
}

/** A 20-byte address as a 32-byte ABI word (hex, no 0x). */
export function word(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new RangeError(`not an address: ${address}`);
  return address.slice(2).toLowerCase().padStart(64, "0");
}

/** An ABI-encoded `string` return, or a `bytes32` one (older tokens); "" if neither. */
export function abiString(r: unknown): string {
  if (typeof r !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(r)) return "";
  const hex = r.slice(2);
  const bytes = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((b) => parseInt(b, 16)));
  const utf8 = (h: string) => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes(h));
    } catch {
      return "";
    }
  };
  if (hex.length === 64) return utf8(hex.replace(/(00)+$/, "")); // bytes32
  if (hex.length < 128) return "";
  const offset = Number(BigInt(`0x${hex.slice(0, 64)}`));
  if (offset * 2 + 64 > hex.length) return "";
  const length = Number(BigInt(`0x${hex.slice(offset * 2, offset * 2 + 64)}`));
  const start = offset * 2 + 64;
  if (length > 256 || start + length * 2 > hex.length) return "";
  return utf8(hex.slice(start, start + length * 2));
}

/** Permit2's `allowance(owner, token, spender)` answer: amount (uint160), expiration and nonce
 *  (uint48 each). */
function permit2Answer(r: string): { amount: bigint; expiration: number; nonce: number } | null {
  if (!/^0x[0-9a-fA-F]{192}$/.test(r)) return null;
  const [amount, expiration, nonce] = [BigInt(`0x${r.slice(2, 66)}`), BigInt(`0x${r.slice(66, 130)}`), BigInt(`0x${r.slice(130, 194)}`)];
  // Each as wide as Permit2 keeps it (uint160, uint48, uint48): anything wider isn't its answer.
  if (amount >= 1n << 160n || expiration >= 1n << 48n || nonce >= 1n << 48n) return null;
  return { amount, expiration: Number(expiration), nonce: Number(nonce) };
}
