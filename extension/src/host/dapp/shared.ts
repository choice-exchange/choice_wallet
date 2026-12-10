// What the site handlers share (./index.ts puts them together): the page's answers and
// error codes, the host, a waiting request, and the encodings pages send.

import { base64ToBytes, bytesToHex, type AddedChain, type EvmIndex, type NetworkId } from "@choice-wallet/chain";
import type { AccountInfo, DappRequest, DappReview, DeviceRequest, ListedChain, NewChain, Result } from "@choice-wallet/ui/protocol";

import type { Permit2Records } from "../permit2";
import type { SeaportRecords } from "../seaport";
import type { createSender } from "../send";
import type { Store } from "../service";
import type { createSolana } from "../solana";
import type { Turn } from "../util";
import type { Metered } from "./meter";

export type Sender = ReturnType<typeof createSender>;

/** An answer to the page: EIP-1193's shape. */
export type DappReply = { result: unknown } | { error: { code: number; message: string } };

// EIP-1193 and JSON-RPC error codes.
export const USER_REJECTED = 4001;
export const UNAUTHORIZED = 4100;
export const UNSUPPORTED = 4200;
export const CHAIN_DISCONNECTED = 4901;
export const UNRECOGNIZED_CHAIN = 4902;
export const INVALID_PARAMS = -32602;
export const INTERNAL = -32603;
export const PENDING = -32002;
export const LIMIT_EXCEEDED = -32005;

export const no = (code: number, message: string): DappReply => ({ error: { code, message } });

/** The most data `signArbitrary` signs (the vault's own limit). */
export const MAX_ARBITRARY = 64 * 1024;
/** The most typed data a site may ask to sign, as JSON: decoding it holds the worker. */
export const MAX_TYPED = 128 * 1024;

export interface DappHost {
  vault<T>(method: string, params?: unknown): Promise<Result<T>>;
  local: Store;
  /** The queue the grants, sites' chain picks and the account records share (absent: the
   *  dapps keep their own). */
  turn?: Turn;
  sender: Sender;
  solana: ReturnType<typeof createSolana>;
  /** The Permit2 permits this wallet signs (../permit2.ts): kept when a site's is signed,
   *  and asked when a site's transaction funds Permit2. */
  permit2?: Permit2Records;
  /** The Seaport listings this wallet signs (../seaport.ts): kept when a site's is signed. */
  seaport?: SeaportRecords;
  /** USD prices of each EVM chain's coin and USDC, by `native:`/`usdc:` key (empty while USD
   *  values are off): a Seaport order's payment is weighed against a dollar's worth. */
  chainPrices?(network: NetworkId): Promise<Map<string, string>>;
  /** The EVM history index for a chain (`injective`, or another EVM chain's key); null when off. */
  evmIndexFor?(network: NetworkId, key: string): Promise<EvmIndex | null>;
  /** Whether a phishing blocklist names the site (../blocklist.ts): it isn't connected, and
   *  its requests are graded Blocked. */
  blocked?(origin: string): Promise<boolean>;
  network(): Promise<NetworkId>;
  setNetwork(n: NetworkId): Promise<void>;
  /** The account in use, its wallet's sealed secret and ID, and the unlock key, while
   *  unlocked and it can sign; else null. */
  unlocked(): Promise<{ account: AccountInfo; secret: string; wallet: string; key: string } | null>;
  /** The user acted in an approval window: start the auto-lock timer again. A site's own
   *  requests never do. */
  touch(): Promise<void>;
  /** Open the approval window for request `id` (of `kind`, for the height it opens at); its
   *  window ID, to notice it closing. */
  openWindow(id: string, kind?: DappRequest["kind"]): Promise<number | undefined>;
  /** Tell connected sites' pages that their view (accounts, chain) may have changed;
   *  `also`, a site just disconnected, is told too. */
  notify(also?: string | readonly string[]): void;
  /** The chains the user adds (../addedchains.ts). */
  chains: {
    listed(chainId: number): Promise<ListedChain | undefined>;
    add(chain: NewChain & { rpcFrom?: string }): Promise<Result<AddedChain>>;
  };
}

/** What was reviewed; `expiresAt` (Unix ms) when it was weighed against prices that move: a
 *  site's order, against the market as read then. */
export type Prepared = { request: unknown; digest: string; confirm: string | null; blocked: boolean; expiresAt?: number };

export interface Waiting {
  req: DappRequest;
  resolve: (r: DappReply) => void;
  /** Its approval window was opened (a site's next request waits until this one is gone). */
  shown?: boolean;
  windowId?: number;
  /** An answer is being worked on: claimed before anything is awaited, so two answers to
   *  one request can't both sign. */
  busy?: boolean;
  /** connect, switch and add_chain: what approving does, and the page's answer. */
  approve?: () => Promise<DappReply>;
  /** Run before `approve`: a failure goes to the approval window, and the request stays
   *  open (a chain whose endpoints don't answer, say). */
  check?: () => Promise<Result<null>>;
  /** sign: build the vault request (fresh, at review time). `tokens` and `context` replace
   *  what the review would read from Injective (a Solana transaction's own). */
  build?: (account: AccountInfo) => Promise<{
    request: unknown;
    checkedBy?: string;
    simulation?: DappReview["simulation"];
    tokens?: DappReview["tokens"];
    context?: Record<string, unknown>;
    /** Facts added on top of whichever context the review uses (an EVM simulation's moves). */
    extra?: Record<string, unknown>;
  }>;
  /** sign: what to hand the page once signed. */
  finish?: (signed: Record<string, unknown>) => Promise<unknown>;
  /** sign: the account the site named (normalized), and how to read it off an account. Only
   *  that account answers: a review for another one is refused. */
  named?: Named;
  /** sign, on a Ledger: what the device was handed, waiting for its signature. */
  /** The device request, for the review digest it was made from. */
  device?: { request: DeviceRequest; publicKey: string; digest: string };
  prepared?: Prepared;
}

export type Named = { address: string; of: (account: AccountInfo) => string | undefined };

export type Grants = Record<string, { since: number; approvals?: number }>;

export const quantity = (n: bigint) => `0x${n.toString(16)}`;
export const bytesHex = (s: string) => /^(0x)?([0-9a-fA-F]{2})*$/.test(s);
export const b64 = (hex: string) => {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
};
/** Base64 to hex, or null if it isn't base64. */
export const fromB64 = (s: unknown): string | null => {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  return bytesToHex(base64ToBytes(s));
};

/** What a chain's handler uses from the shared part. */
export interface SiteCore {
  h: DappHost;
  isConnected(origin: string): Promise<boolean>;
  /** Connect (asking the user if need be), then answer with `then`. */
  connect(origin: string, then: () => Promise<DappReply>): Promise<DappReply>;
  ask(w: Omit<Waiting, "req" | "resolve">, req: Omit<DappRequest, "id">): Promise<DappReply>;
  /** `network` is the one the handler built the request for, never a second read. */
  sign(origin: string, network: NetworkId, method: string, build: NonNullable<Waiting["build"]>, finish: NonNullable<Waiting["finish"]>, named?: Named): Promise<DappReply>;
  disconnect(origin: unknown): Promise<unknown>;
  /** Run `work` in the grants' turn, after any grant change already queued. */
  inGrantTurn<T>(work: () => Promise<T>): Promise<T>;
  /** Send a site's request (a read it forwards, a transaction it broadcasts) on the user's
   *  endpoints within its share (./meter.ts): over it, `Limited` is thrown and nothing goes. */
  metered: Metered;
}
