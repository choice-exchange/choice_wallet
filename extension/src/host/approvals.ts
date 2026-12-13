// Approvals and grants: what this account lets others do, and taking it back.
//
// - authz grants and fee allowances it gave, and where its staking rewards go (LCD);
// - CW20 allowances on the CW20s it holds or added (each contract's `all_allowances`);
// - EVM permissions: ERC20 allowances, NFT operators, single NFT approvals and Permit2
//   allowances. An index (Blockscout) names every candidate from the account's logs, and what
//   still stands comes from the contracts themselves on the user's endpoint. Injective's EVM
//   side by default; another EVM chain when the screen picks one (each through its own
//   history index), so the account's address goes only where the user looks.
//
// Revokes are the wallet's own transactions: the same prepare → review → confirm_send as a
// send, decoded and graded by the vault. Cosmos revokes go in one transaction; each ERC20
// revoke is its own (an `approve(spender, 0)` on that token).

import { chainByKey, contractNames, cw20Address, cw721CandidatesRead, cw721Tokens, evmAddress, evmDenom, EvmIndex, isObject, isTokenId, NETWORKS, SEAPORT, type EvmRpc, type Fetch, type Lcd, type NetworkId } from "@choice-wallet/chain";
import type { AccountInfo, ApprovalsSummary, EvmRevokeKind, Result, RevokeItem, SendReview, TokenInfo } from "@choice-wallet/ui/protocol";

import { evmChains } from "./evmchains";
import { PERMIT2, type Permit2Records } from "./permit2";
import { cancelAllState, type SeaportRecords } from "./seaport";
import { sourceOfChain, type createSender, type EvmDisplayLike } from "./send";
import type { Store } from "./service";
import { fail } from "./util";

type Sender = ReturnType<typeof createSender>;

/** Most messages in one revoke transaction. */
export const MAX_REVOKES = 30;
/** CW20 contracts asked at once. */
const CW20_PARALLEL = 6;
/** The largest CW20 amount (Uint128). */
const CW20_MAX = "340282366920938463463374607431768211455";

const TYPE_URL = /^\/[A-Za-z0-9._]{1,127}$/;

/** Standing permissions the wallet signs for sites but has no reader for yet: always named as
 *  not checked, so the screen never says nothing stands while one may (run-4). Every red rule
 *  for a standing authority the vault signs has a reader here or an entry in this list (run-5:
 *  Aave borrow allowances and forward requests were neither; run-6: EIP-3009 authorizations,
 *  other exchanges' orders, Safe transactions and Solana handovers were neither, so
 *  `STANDING_RULES` now maps each rule, and a test fails on a red rule it doesn't place).
 *  Permit2 permits signed in this wallet are read (./permit2.ts); one signed with the same key
 *  elsewhere isn't. */
export const NOT_READ_EVM = [
  "ERC-777 operators",
  "ERC-6909 operators and allowances",
  "Seaport listings signed outside this wallet or validated on chain",
  "Seaport listings signed for Seaport contracts other than 1.6",
  "token permits and transfer authorizations (EIP-3009) signed but not used",
  "orders signed for other exchanges not yet filled",
  "Safe transactions signed but not executed",
  "Safe messages signed",
  "Aave credit delegations signed but not used",
  "NFT operator permits (PermitForAll) signed but not used",
  "Permit2 permits signed outside this wallet",
  "Permit2 allowances and permits at other Permit2 deployments",
  "meta-transactions and forward requests signed but not sent",
];
export const NOT_READ: readonly string[] = [
  "Solana token delegates, close, stake and nonce authorities",
  "Solana token accounts and accounts handed to another owner or program",
  "CW20 allowances on CW20s the wallet doesn't list or you no longer hold",
  "CW721 operators and approvals in collections the wallet doesn't list",
  ...NOT_READ_EVM,
  "permissions given in requests the wallet couldn't read",
];

/** Each policy rule that grades a standing authority red (one that stays after signing and
 *  someone else can use later), and where the wallet answers for it: the Approvals section
 *  that reads it, or the not-checked line that names it. */
export const STANDING_RULES: Readonly<Record<string, string>> = {
  unlimited_allowance: "section: ERC20 and CW20 allowances",
  allowance_over_balance: "section: ERC20 and CW20 allowances",
  credit_delegation: "section: Aave borrow allowances",
  credit_delegation_signed: "Aave credit delegations signed but not used",
  operator_permit: "NFT operator permits (PermitForAll) signed but not used",
  exchange_grant: "section: authz grants",
  withdraw_address: "section: rewards address",
  nft_approval_all: "section: NFT operators",
  // A position at a Choice CL manager is an NFT: its approval is read with the others (run-8).
  position_approve: "section: NFT operators",
  permit2_allowance: "section: Permit2 allowances",
  permit2_rearms: "section: Permit2 allowances",
  permit2_signature: "section: Permit2 permits signed here",
  marketplace_listing: "section: Seaport listings signed here",
  seaport_criteria: "section: Seaport listings signed here",
  seaport_nothing_back: "section: Seaport listings signed here",
  seaport_nft_as_token: "section: Seaport listings signed here",
  seaport_call: "Seaport listings signed outside this wallet or validated on chain",
  token_operator: "ERC-777 operators",
  erc6909_operator: "ERC-6909 operators and allowances",
  erc6909_allowance: "ERC-6909 operators and allowances",
  permit: "token permits and transfer authorizations (EIP-3009) signed but not used",
  unlimited_permit: "token permits and transfer authorizations (EIP-3009) signed but not used",
  token_authorization: "token permits and transfer authorizations (EIP-3009) signed but not used",
  order_receiver_other: "orders signed for other exchanges not yet filled",
  safe_transaction: "Safe transactions signed but not executed",
  safe_message: "Safe messages signed",
  forward_request: "meta-transactions and forward requests signed but not sent",
  solana_unlimited_delegate: "Solana token delegates, close, stake and nonce authorities",
  solana_close_authority: "Solana token delegates, close, stake and nonce authorities",
  solana_stake_withdrawer: "Solana token delegates, close, stake and nonce authorities",
  solana_stake_lockup: "Solana token delegates, close, stake and nonce authorities",
  solana_nonce_authority: "Solana token delegates, close, stake and nonce authorities",
  solana_token_account_owner: "Solana token accounts and accounts handed to another owner or program",
  solana_assign: "Solana token accounts and accounts handed to another owner or program",
  solana_allocate: "Solana token accounts and accounts handed to another owner or program",
  solana_program_record: "Solana token accounts and accounts handed to another owner or program",
  solana_compressed_tree: "Solana token accounts and accounts handed to another owner or program",
  unknown_message: "permissions given in requests the wallet couldn't read",
  arbitrary_tx: "permissions given in requests the wallet couldn't read",
  hash_signature: "permissions given in requests the wallet couldn't read",
  token_call_unreadable: "permissions given in requests the wallet couldn't read",
  position_unreadable: "permissions given in requests the wallet couldn't read",
  precompile_unknown: "permissions given in requests the wallet couldn't read",
  solana_unreadable: "permissions given in requests the wallet couldn't read",
  solana_unread_unsimulated: "permissions given in requests the wallet couldn't read",
};
/** CW721 collections, and their NFTs, whose approvals are asked. */
const CW721_COLLECTIONS = 20;
const CW721_TOKENS = 60;
/** Candidates of each EVM kind checked on chain (each is an eth_call). */
const MAX_CHECKS = 100;

type EvmPermissions = Pick<ApprovalsSummary, "nftOperators" | "nftApprovals"> & {
  erc20: { token: string; spender: string; amount: string }[];
  permit2: { token: string; spender: string; amount: string; expiration: number; nonce: number }[];
  /** What each delegatee may still borrow on the account's credit, by Aave debt token. */
  borrow: { token: string; delegatee: string; amount: string }[];
  /** The index logged an approval to Seaport, standing or not: listings signed under it come
   *  back with any new one (run-5). */
  seaportEver: boolean;
  indexDown: boolean;
  rpcDown: boolean;
};

/** The EVM permissions `owner` gave on one chain: the index names candidates, the chain says
 *  what still stands. What couldn't be read is added to `unchecked`. */
async function evmPermissions(index: EvmIndex | null, rpc: () => Promise<EvmRpc>, owner: string, unchecked: string[], now: number): Promise<EvmPermissions> {
  const out: EvmPermissions = { erc20: [], nftOperators: [], nftApprovals: [], permit2: [], borrow: [], seaportEver: false, indexDown: false, rpcDown: false };
  const missing = (what: string) => {
    if (!unchecked.includes(what)) unchecked.push(what);
  };
  if (!index) {
    missing("EVM allowances and NFT approvals (EVM history is off in Settings)");
    return out;
  }
  let found;
  try {
    const [a, o, p, b] = await Promise.all([index.approvals(owner), index.operators(owner), index.permit2Approvals(owner, PERMIT2), index.borrowDelegations(owner)]);
    found = { a, o, p, b };
  } catch {
    out.indexDown = true;
    return out;
  }
  if (!found.a.complete) missing("ERC20 and NFT approvals past the first 5,000 records");
  if (!found.o.complete) missing("NFT operators past the first 5,000 records");
  if (!found.p.complete) missing("Permit2 allowances past the first 5,000 records");
  if (!found.b.complete) missing("Aave borrow allowances past the first 5,000 records");
  const seaport = SEAPORT.toLowerCase();
  out.seaportEver = found.o.pairs.some((o) => o.operator.toLowerCase() === seaport) || found.a.pairs.some((a) => a.spender.toLowerCase() === seaport);
  const cap = <T>(xs: T[], what: string) => {
    if (xs.length > MAX_CHECKS) missing(`some ${what}`);
    return xs.slice(0, MAX_CHECKS);
  };
  const pairs = cap(found.a.pairs, "ERC20 allowances");
  const nfts = cap(found.a.nfts, "NFT approvals");
  const ops = cap(found.o.pairs, "NFT operators");
  const p2 = cap(found.p.pairs, "Permit2 allowances");
  const borrows = cap(found.b.pairs, "Aave borrow allowances");
  if (pairs.length + nfts.length + ops.length + p2.length + borrows.length === 0) return out;
  try {
    const client = await rpc();
    const [left, approved, operators, allowed, borrowable] = await Promise.all([
      pairs.length ? client.erc20Allowances(pairs, owner) : [],
      nfts.length ? client.nftApproved(nfts) : [],
      ops.length ? client.nftOperators(ops, owner) : [],
      p2.length ? client.permit2Allowances(PERMIT2, p2, owner) : [],
      borrows.length ? client.borrowAllowances(borrows, owner) : [],
    ]);
    pairs.forEach((p, i) => {
      const a = left[i];
      if (a === null || a === undefined) missing("some ERC20 allowances");
      else if (a > 0n) out.erc20.push({ token: p.token, spender: p.spender, amount: a.toString() });
    });
    // A token sent away answers no one. A read that failed is named: a burned token's revert
    // and a node's error look the same here (run-4).
    nfts.forEach((t, i) => {
      const who = approved[i];
      if (who === null || who === undefined) missing("some NFT approvals");
      else if (who) out.nftApprovals.push({ ...t, approved: who });
    });
    ops.forEach((o, i) => {
      const on = operators[i];
      if (on === null || on === undefined) missing("some NFT operators");
      else if (on) out.nftOperators.push(o);
    });
    p2.forEach((p, i) => {
      const a = allowed[i];
      if (a === null || a === undefined) missing("some Permit2 allowances");
      else if (a.amount > 0n && a.expiration >= now) out.permit2.push({ ...p, amount: a.amount.toString(), expiration: a.expiration, nonce: a.nonce });
    });
    // A contract that logs a delegation but can't answer for one is named as not read.
    borrows.forEach((b, i) => {
      const a = borrowable[i];
      if (a === null || a === undefined) missing("some Aave borrow allowances");
      else if (a > 0n) out.borrow.push({ ...b, amount: a.toString() });
    });
  } catch {
    out.rpcDown = true;
  }
  return out;
}

/** CW721 operators and single NFT approvals `owner` gave: at Choice's CLMM position manager
 *  (`manager`, always asked first, as the Liquidity pane reads it: run-8), and in the
 *  collections it holds NFTs in (found from its transactions) or added by hand. Expired ones
 *  are left out by the query. */
async function cw721Permissions(lcd: Lcd, owner: string, added: readonly string[], unchecked: string[], manager: string | null): Promise<Pick<ApprovalsSummary, "cw721Operators" | "cw721Approvals">> {
  const out: Pick<ApprovalsSummary, "cw721Operators" | "cw721Approvals"> = { cw721Operators: [], cw721Approvals: [] };
  const missing = (what: string) => {
    if (!unchecked.includes(what)) unchecked.push(what);
  };
  const pinned = manager ? [manager] : [];
  let collections: string[];
  try {
    const found = await cw721CandidatesRead(lcd, owner);
    // The tx index's newest transactions only, or a query that failed: collections may be
    // missing, and the screen says so (run-4).
    if (!found.complete) missing("CW721 approvals in collections the tx index couldn't list in full (add a collection by hand)");
    collections = [...new Set([...pinned, ...added, ...found.contracts])];
  } catch {
    missing("CW721 approvals");
    // Choice's position manager and those added by hand are still read.
    collections = [...new Set([...pinned, ...added])];
  }
  if (collections.length > CW721_COLLECTIONS) missing(`CW721 approvals past the first ${CW721_COLLECTIONS} collections`);
  const spenders = (r: unknown, key: string) =>
    isObject(r) && Array.isArray(r[key]) ? (r[key] as unknown[]).flatMap((a) => (isObject(a) && typeof a["spender"] === "string" ? [a["spender"]] : [])) : null;
  let budget = CW721_TOKENS;
  for (const collection of collections.slice(0, CW721_COLLECTIONS)) {
    try {
      // Choice's position manager answers no operator query: its operators can't be listed,
      // and the screen says so where the account holds a position there.
      const ops = spenders(await lcd.smart(collection, { all_operators: { owner, include_expired: false, limit: 100 } }).catch((e: unknown) => {
        if (collection === manager) return null;
        throw e;
      }), "operators");
      for (const operator of ops ?? []) out.cw721Operators.push({ collection, operator });
      const held = await cw721Tokens(lcd, collection, owner, budget);
      if (ops === null && collection !== manager) missing("some CW721 operators");
      if (ops === null && collection === manager && (held?.ids.length ?? 0) > 0) missing("operators at Choice's CLMM position manager (it can't list them)");
      for (const tokenId of held?.ids ?? []) {
        if (budget-- <= 0) break;
        const who = spenders(await lcd.smart(collection, { approvals: { token_id: tokenId, include_expired: false } }), "approvals");
        if (who === null) missing("some CW721 approvals");
        for (const spender of who ?? []) out.cw721Approvals.push({ collection, tokenId, spender });
      }
      if (budget <= 0 || held?.more) missing("some CW721 approvals");
    } catch {
      missing("some CW721 approvals");
    }
  }
  return out;
}

export interface ApprovalChains {
  /** The user's history indexes for an EVM chain (empty: off), or its defaults. */
  historyEndpoints(network: NetworkId, key: string): Promise<readonly string[]>;
  /** Where a Permit2 revoke's first step (its permits cancelled) is kept until the second:
   *  the session only, so no record of the account stays on disk. */
  session?: Store;
  /** The NFT collections added by hand on a network. */
  addedNfts?(network: NetworkId): Promise<string[]>;
  /** The Talis collections the NFT list finds the account holding one in (its scan), and
   *  whether the scan missed some. */
  talisHeld?(network: NetworkId, owner: string): Promise<{ held: string[]; incomplete: boolean }>;
  /** The Permit2 permits this wallet signed, shown until used, cancelled or ended. */
  permit2?: Permit2Records;
  /** The Seaport listings this wallet signed, shown until filled, cancelled or ended. */
  seaport?: SeaportRecords;
  fetch: Fetch;
  now?: () => number;
}

/** A uniform random integer in [0, n), n at most 2^32. */
function randomBelow(n: number): number {
  const limit = Math.floor(2 ** 32 / n) * n;
  const b = new Uint32Array(1);
  do crypto.getRandomValues(b);
  while (b[0]! >= limit);
  return b[0]! % n;
}

export function createApprovals(sender: Sender, chains: ApprovalChains) {
  const now = () => Math.floor((chains.now ?? Date.now)() / 1000);

  // A Permit2 revoke is two steps. Permits signed for the pair could set its allowance again
  // after `approve(…, 0, 0)` (run-4), so the first step moves the pair's nonce past them
  // (`invalidateNonces`, by Permit2's most at once), and the second takes the allowance back.
  // The nonce the first step sets is kept here; once the chain shows it, the second comes.
  const cancelKey = (network: NetworkId, chain: string, owner: string, token: string, spender: string) => [network, chain, owner, token, spender].join(" ").toLowerCase();
  async function cancelled(): Promise<Record<string, number>> {
    const { permit2_cancelled } = (await chains.session?.get(["permit2_cancelled"])) ?? {};
    return typeof permit2_cancelled === "object" && permit2_cancelled !== null ? (permit2_cancelled as Record<string, number>) : {};
  }
  /** The nonces of the Permit2 allowance permits signed here for a pair, still unexpired. */
  async function signedFor(caip2: string, owner: string, token: string, spender: string): Promise<Set<string>> {
    const live = (await chains.permit2?.live(caip2, owner, null))?.permits ?? [];
    return new Set(live.filter((p) => p.kind === "allowance" && p.token === token.toLowerCase() && p.spender === spender.toLowerCase()).map((p) => p.nonce));
  }
  /** Whether a permit signed here for the pair may still set its allowance: one at the pair's
   *  nonce is usable now, and one past it once those before it are used, as far as one
   *  cancel reaches. One signed after the cancel landed is that (run-6). */
  const pendingAt = (signed: Set<string>, nonce: number) => [...signed].some((n) => Number(n) >= nonce && Number(n) < nonce + 65_536);
  /** The summary's Permit2 rows: whether each one's permits are cancelled already, which is
   *  so only while the pair's nonce is the one the first step set (run-5) and no permit signed
   *  here since may set it again (run-6): else the next revoke cancels again. */
  async function permit2Rows(network: NetworkId, chain: string, caip2: string, owner: string, rows: EvmPermissions["permit2"]) {
    const marks = await cancelled();
    return Promise.all(
      rows.map(async ({ nonce, ...p }) => {
        const mark = marks[cancelKey(network, chain, owner, p.token, p.spender)];
        const done = mark !== undefined && nonce === mark && !pendingAt(await signedFor(caip2, owner, p.token, p.spender), nonce);
        return { ...p, token: evmDenom(p.token), ...(done ? { permitsCancelled: true } : {}) };
      }),
    );
  }

  /** The Permit2 permits this account signed here on `caip2` that may still be used. */
  async function signedRows(caip2: string, owner: string, rpc: () => Promise<EvmRpc>, unchecked: string[]): Promise<NonNullable<ApprovalsSummary["permit2Signed"]>> {
    if (!chains.permit2) return [];
    let client: EvmRpc | null = null;
    try {
      client = await rpc();
    } catch {
      client = null;
    }
    const live = await chains.permit2.live(caip2, owner, client);
    if (live.unchecked && !unchecked.includes("whether some Permit2 permits signed here were used")) unchecked.push("whether some Permit2 permits signed here were used");
    return live.permits.map((p) => ({ token: evmDenom(p.token), spender: p.spender, kind: p.kind, amount: p.amount, deadline: p.deadline, nonce: p.nonce }));
  }

  /** Seaport's part of a summary, or nothing while it holds no approval, the index logged
   *  none, and no listing signed here may still be filled. */
  async function seaportPart(caip2: string, owner: string, rpc: () => Promise<EvmRpc>, perms: EvmPermissions, unchecked: string[]): Promise<ApprovalsSummary["seaport"]> {
    const seaport = SEAPORT.toLowerCase();
    const held = perms.nftOperators.some((o) => o.operator.toLowerCase() === seaport) || perms.erc20.some((a) => a.spender.toLowerCase() === seaport);
    let client: EvmRpc | null = null;
    try {
      client = await rpc();
    } catch {
      client = null;
    }
    const live = chains.seaport ? await chains.seaport.live(caip2, owner, client) : { orders: [], unchecked: false };
    if (live.unchecked && !unchecked.includes("whether some Seaport listings signed here were filled or cancelled")) unchecked.push("whether some Seaport listings signed here were filled or cancelled");
    if (!held && !perms.seaportEver && live.orders.length === 0) return undefined;
    // Whether cancel-all would cancel anything here: where it couldn't be told, it's offered,
    // but not on Injective's EVM, where it never does (run-6).
    const stuck = (await cancelAllState(client, owner, caip2)) === "stuck";
    return {
      ...(perms.seaportEver || held ? { ever: true as const } : {}),
      ...(stuck ? { stuck: true as const } : {}),
      signed: live.orders.map((o) => ({ hash: o.hash, offer: o.offer, ends: o.end })),
    };
  }

  /** The other EVM chains whose permissions can be checked: those with a history index. */
  async function checkable(network: NetworkId): Promise<ApprovalsSummary["chains"]> {
    const out: ApprovalsSummary["chains"] = [];
    for (const c of evmChains(network)) if ((await chains.historyEndpoints(network, c.key)).length > 0) out.push({ key: c.key, name: c.name });
    return out;
  }

  async function summary(network: NetworkId, account: AccountInfo, chain?: unknown): Promise<Result<ApprovalsSummary>> {
    if (chain !== undefined) return chainSummary(network, account, chain);
    const net = NETWORKS[network];
    const address = account.addresses[net.cosmos];
    const evm0x = account.addresses[net.evm];
    if (!address || !evm0x) return fail("bad_request", "This account has no address on this network.");
    try {
      const client = await sender.lcd(network);
      const [grants, feeGrants, rewardsTo, held] = await Promise.all([
        client.authzGrants(address),
        client.feeGrants(address),
        client.withdrawAddress(address),
        sender.balances(network, account),
      ]);
      // CW20 allowances on every CW20 the wallet lists for this account.
      // What wasn't read: classes the wallet has no reader for yet, and sources that were off
      // or failed. The screen names them, and never says nothing stands while any is left.
      const unchecked: string[] = [...NOT_READ];
      if (!held.ok) unchecked.push("CW20 allowances");
      const contracts = held.ok ? held.result.balances.map((b) => cw20Address(b.denom)).filter((c): c is string => c !== null) : [];
      const cw20: ApprovalsSummary["cw20"] = [];
      for (let i = 0; i < contracts.length; i += CW20_PARALLEL) {
        const batch = contracts.slice(i, i + CW20_PARALLEL);
        const answers = await Promise.all(batch.map((c) => client.cw20Allowances(c, address).catch(() => null)));
        batch.forEach((c, j) => {
          if (answers[j] === null && !unchecked.includes("some CW20 allowances")) unchecked.push("some CW20 allowances");
          for (const a of answers[j] ?? []) cw20.push({ token: `cw20:${c}`, spender: a.spender, amount: a.amount.toString(), expires: a.expires });
        });
      }

      const manager = NETWORKS[network].choice.clmmManager || null;
      // Talis's collections the NFT list finds held are asked too: the tx index may not name
      // them, and the list shows them anyway (run-8 NV8).
      const talis = chains.talisHeld ? await chains.talisHeld(network, address).catch(() => ({ held: [], incomplete: true })) : { held: [], incomplete: false };
      if (talis.incomplete && !unchecked.includes("CW721 approvals in Talis collections the wallet couldn't scan in full")) unchecked.push("CW721 approvals in Talis collections the wallet couldn't scan in full");
      const added = [...((await chains.addedNfts?.(network)) ?? []), ...talis.held];
      const cw721 = await cw721Permissions(client, address, [...new Set(added)].filter((a) => a.startsWith("inj1") && a !== manager), unchecked, manager);

      // Other EVM chains: those with a history index are picked above; the rest are named,
      // since the screen can't check them at all (run-6: "pick one above" pointed at tabs
      // they weren't among).
      const tabs = await checkable(network);
      const dark = evmChains(network).filter((c) => !tabs.some((t) => t.key === c.key)).map((c) => c.name);
      if (tabs.length > 0) unchecked.push("other EVM chains (pick one above)");
      if (dark.length > 0) unchecked.push(`permissions on ${dark.join(", ")} (add a history index in Settings to check them)`);
      // EVM permissions on Injective's EVM side: Blockscout finds, the contracts answer.
      const perms = await evmPermissions(await sender.evmIndex(network), () => sender.evm(network), evm0x, unchecked, now());
      const erc20 = perms.erc20.map((e) => ({ ...e, token: evmDenom(e.token) }));
      const permit2 = await permit2Rows(network, "", NETWORKS[network].evm, evm0x, perms.permit2);
      const permit2Signed = await signedRows(`eip155:${net.evmChainId}`, evm0x, () => sender.evm(network), unchecked);
      const seaport = await seaportPart(`eip155:${net.evmChainId}`, evm0x, () => sender.evm(network), perms, unchecked);
      const borrow = perms.borrow.map((b) => ({ ...b, token: evmDenom(b.token) }));
      const tokens = await sender.tokensFor(network, [...cw20.map((c) => c.token), ...erc20.map((e) => e.token), ...permit2.map((p) => p.token), ...permit2Signed.map((p) => p.token), ...borrow.map((b) => b.token)]);
      // What the account holds of them (and of INJ, for fee allowances), where the balance
      // list read it: an allowance below that is amber on the screen, every other one red.
      // An `erc20:` bank denom is the ERC20 itself.
      const wanted = new Set([net.feeDenom, ...cw20.map((c) => c.token), ...erc20.map((e) => e.token), ...permit2.map((p) => p.token)]);
      const balances: Record<string, string> = {};
      for (const b of held.ok ? held.result.balances : []) {
        if (b.chain) continue;
        const key = b.denom.startsWith("erc20:") ? `evm:${b.denom.slice(6).toLowerCase()}` : b.denom;
        if (wanted.has(key)) balances[key] = b.amount;
      }
      return {
        ok: true,
        result: {
          network,
          grants,
          feeGrants,
          rewardsTo: rewardsTo === address ? null : rewardsTo,
          cw20,
          erc20,
          ...cw721,
          nftOperators: perms.nftOperators,
          nftApprovals: perms.nftApprovals,
          permit2,
          ...(permit2Signed.length > 0 ? { permit2Signed } : {}),
          ...(seaport ? { seaport } : {}),
          ...(borrow.length > 0 ? { borrow } : {}),
          chains: tabs,
          tokens,
          balances,
          names: contractNames(net, true),
          unchecked,
          ...(perms.indexDown ? { evmIndexDown: true as const } : {}),
          ...(perms.rpcDown ? { evmDown: true as const } : {}),
        },
      };
    } catch (e) {
      return sender.chainFailure(e);
    }
  }

  /** Another EVM chain's permissions: its own history index and endpoints. */
  async function chainSummary(network: NetworkId, account: AccountInfo, key: unknown): Promise<Result<ApprovalsSummary>> {
    const c = typeof key === "string" ? evmChains(network).find((x) => x.key === key) : undefined;
    if (!c) return fail("bad_request", "Not an EVM chain on this network.");
    const owner = account.addresses[c.caip2] ?? account.addresses[NETWORKS[network].evm];
    if (!owner) return fail("bad_request", "This account has no EVM address.");
    try {
      const urls = await chains.historyEndpoints(network, c.key);
      const unchecked: string[] = [...NOT_READ_EVM];
      const perms = await evmPermissions(urls.length > 0 ? new EvmIndex(urls, chains.fetch) : null, () => sender.chainRpc(network, c.key), owner, unchecked, now());
      const permit2Signed = await signedRows(c.caip2, owner, () => sender.chainRpc(network, c.key), unchecked);
      const seaport = await seaportPart(c.caip2, owner, () => sender.chainRpc(network, c.key), perms, unchecked);
      // Token names from the chain itself, for a few.
      const tokens: Record<string, TokenInfo> = {};
      const named = [...new Set([...perms.erc20, ...perms.permit2, ...perms.borrow, ...permit2Signed.map((p) => ({ token: p.token.slice(4) }))].map((x) => x.token))].slice(0, 12);
      if (named.length > 0) {
        const rpc = await sender.chainRpc(network, c.key);
        await Promise.all(
          named.map(async (t) => {
            const m = await rpc.erc20Metadata(t).catch(() => null);
            if (m) tokens[evmDenom(t)] = { denom: evmDenom(t), symbol: m.symbol, name: m.name || m.symbol, decimals: m.decimals, known: false, chain: c.caip2 };
          }),
        );
      }
      return {
        ok: true,
        result: {
          network,
          chain: c.key,
          chains: await checkable(network),
          grants: [],
          feeGrants: [],
          rewardsTo: null,
          cw20: [],
          cw721Operators: [],
          cw721Approvals: [],
          erc20: perms.erc20.map((e) => ({ ...e, token: evmDenom(e.token) })),
          nftOperators: perms.nftOperators,
          nftApprovals: perms.nftApprovals,
          permit2: await permit2Rows(network, c.key, c.caip2, owner, perms.permit2),
          ...(permit2Signed.length > 0 ? { permit2Signed } : {}),
          ...(seaport ? { seaport } : {}),
          ...(perms.borrow.length > 0 ? { borrow: perms.borrow.map((b) => ({ ...b, token: evmDenom(b.token) })) } : {}),
          tokens,
          names: contractNames(NETWORKS[network], false),
          unchecked,
          ...(perms.indexDown ? { evmIndexDown: true as const } : {}),
          ...(perms.rpcDown ? { evmDown: true as const } : {}),
        },
      };
    } catch (e) {
      return sender.chainFailure(e);
    }
  }

  /** One transaction taking back Cosmos-side permissions: grants, fee allowances, the
   *  rewards address and CW20 allowances. */
  async function prepare(network: NetworkId, account: AccountInfo, items: unknown): Promise<Result<SendReview>> {
    if (!Array.isArray(items) || items.length === 0) return fail("bad_request", "Nothing to revoke.");
    if (items.length > MAX_REVOKES) return fail("bad_request", `At most ${MAX_REVOKES} at once.`);
    const messages: unknown[] = [];
    for (const raw of items as RevokeItem[]) {
      const str = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 128;
      switch (raw?.type) {
        case "authz":
          if (!str(raw.grantee) || !TYPE_URL.test(String(raw.msg_type_url))) return fail("bad_request", "Not a grant.");
          messages.push({ type: "authz_revoke", grantee: raw.grantee, msg_type_url: raw.msg_type_url });
          break;
        case "fee":
          if (!str(raw.grantee)) return fail("bad_request", "Not a fee grant.");
          messages.push({ type: "fee_revoke", grantee: raw.grantee });
          break;
        case "rewards":
          messages.push({ type: "reset_withdraw_address" });
          break;
        case "cw20":
          // Down by the most a CW20 amount can be, not by what the LCD said is left: the
          // contract clears the allowance whatever it really is.
          if (!str(raw.contract) || !str(raw.spender)) return fail("bad_request", "Not an allowance.");
          messages.push({ type: "cw20_decrease_allowance", contract: raw.contract, spender: raw.spender, amount: CW20_MAX });
          break;
        case "cw721_all":
          if (!str(raw.contract) || !str(raw.operator)) return fail("bad_request", "Not an operator.");
          messages.push({ type: "cw721_revoke_all", contract: raw.contract, operator: raw.operator });
          break;
        case "cw721_token":
          if (!str(raw.contract) || !str(raw.spender) || !isTokenId(raw.token_id)) return fail("bad_request", "Not an NFT approval.");
          messages.push({ type: "cw721_revoke", contract: raw.contract, spender: raw.spender, token_id: raw.token_id });
          break;
        default:
          return fail("bad_request", "Unknown revoke.");
      }
    }
    return sender.prepareCosmos(network, account, {
      denom: NETWORKS[network].feeDenom,
      amount: "",
      noAmount: true,
      messages: () => messages,
    });
  }

  /** `approve(spender, 0)` on one ERC20. */
  async function prepareErc20(network: NetworkId, account: AccountInfo, token: unknown, spender: unknown): Promise<Result<SendReview>> {
    if (typeof token !== "string" || !evmAddress(token) || typeof spender !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(spender)) {
      return fail("bad_request", "Not an allowance.");
    }
    return sender.prepareEvm(network, account, { denom: token, to: evmAddress(token)!, amount: "0", revoke: spender });
  }

  /** The account's address, CAIP-2 chain and endpoint on Injective's EVM side, or on another
   *  EVM chain (`chain`, its key). */
  async function evmSide(network: NetworkId, account: AccountInfo, chain: unknown): Promise<Result<{ caip2: string; owner: string; rpc: EvmRpc }>> {
    const other = chain === undefined ? null : typeof chain === "string" ? chainByKey(network, chain) : undefined;
    if (other === undefined || (other && other.kind !== "evm")) return fail("bad_request", "Not an EVM chain on this network.");
    const owner = (other ? account.addresses[other.caip2] : undefined) ?? account.addresses[NETWORKS[network].evm];
    if (!owner) return fail("bad_request", "This account has no EVM address.");
    try {
      const rpc = other ? await sender.chainRpc(network, other.key) : await sender.evm(network);
      return { ok: true, result: { caip2: other ? other.caip2 : `eip155:${NETWORKS[network].evmChainId}`, owner, rpc } };
    } catch (e) {
      return sender.chainFailure(e);
    }
  }

  /** One EVM permission taken back, on Injective's EVM side or another chain (`chain`). */
  async function prepareEvmRevoke(
    network: NetworkId,
    account: AccountInfo,
    r: { chain?: unknown; kind?: unknown; contract?: unknown; spender?: unknown; token?: unknown; token_id?: unknown; word?: unknown; mask?: unknown; order?: unknown },
  ): Promise<Result<SendReview>> {
    const addr = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null);
    const contract = addr(r.contract);
    if (!contract) return fail("bad_request", "Not a contract.");
    const kind = r.kind as EvmRevokeKind;
    const lower = (v: unknown) => String(v ?? "").toLowerCase();
    const at = (d: EvmDisplayLike) => d.to.toLowerCase() === contract;
    let call: Record<string, unknown>;
    let expect: (d: EvmDisplayLike) => string | null;
    let rules: Record<string, unknown> | undefined;
    const wrong = "The vault didn't read this as that revoke.";
    switch (kind) {
      case "erc20": {
        const spender = addr(r.spender);
        if (!spender) return fail("bad_request", "Not an allowance.");
        if (r.chain === undefined) return prepareErc20(network, account, evmDenom(contract), spender);
        call = { type: "erc20_revoke", spender };
        expect = (d) => (at(d) && d.call["type"] === "approve" && d.call["amount"] === "0" && lower(d.call["spender"]) === spender ? null : wrong);
        break;
      }
      case "nft_all": {
        const operator = addr(r.spender);
        if (!operator) return fail("bad_request", "Not an operator.");
        call = { type: "nft_revoke_all", operator };
        expect = (d) => (at(d) && d.call["selector"] === "0xa22cb465" ? null : wrong);
        break;
      }
      case "nft_token": {
        const id = typeof r.token_id === "string" && /^[0-9]{1,78}$/.test(r.token_id) ? r.token_id : null;
        if (!id) return fail("bad_request", "Not an NFT.");
        call = { type: "nft_revoke", token_id: id };
        expect = (d) => (at(d) && d.call["type"] === "approve" && /^0x0{40}$/i.test(String(d.call["spender"])) && d.call["amount"] === id ? null : wrong);
        break;
      }
      case "permit2": {
        const [token, spender] = [addr(r.token), addr(r.spender)];
        if (!token || !spender || contract !== PERMIT2) return fail("bad_request", "Not a Permit2 allowance.");
        const other = r.chain === undefined ? null : typeof r.chain === "string" ? chainByKey(network, r.chain) : undefined;
        if (other === undefined || (other && other.kind !== "evm")) return fail("bad_request", "Not an EVM chain on this network.");
        const owner = (other ? account.addresses[other.caip2] : undefined) ?? account.addresses[NETWORKS[network].evm];
        if (!owner) return fail("bad_request", "This account has no EVM address.");
        let nonce: number;
        try {
          const rpc = other ? await sender.chainRpc(network, other.key) : await sender.evm(network);
          nonce = (await rpc.permit2Allowance(PERMIT2, owner, token, spender)).nonce;
        } catch (e) {
          return sender.chainFailure(e);
        }
        const key = cancelKey(network, other?.key ?? "", owner, token, spender);
        const marks = await cancelled();
        const mark = marks[key];
        const caip2 = other ? other.caip2 : `eip155:${NETWORKS[network].evmChainId}`;
        const signed = await signedFor(caip2, owner, token, spender);
        if (mark !== undefined && nonce === mark && !pendingAt(signed, nonce)) {
          // The first step landed, no permit was used since, and none signed here since may
          // set the allowance again (run-6): the allowance goes now, and the mark with it, so a
          // later revoke of the pair cancels again (run-5).
          const { [key]: _, ...rest } = marks;
          await chains.session?.set({ permit2_cancelled: rest });
          call = { type: "permit2_revoke", token, spender };
          expect = (d) => (at(d) && ((d.call["type"] === "permit2_approve" && d.call["amount"] === "0") || d.call["selector"] === "0x87517c45") ? null : wrong);
        } else {
          // Permit2 sets the pair's nonce to the target: every permit below it is cancelled, but
          // one signed for exactly the target becomes usable. So the target is one no one can
          // know in advance, and never a nonce of a permit signed here (run-5).
          // Past every permit signed here when one revoke can reach that far.
          const ahead = Math.max(0, ...[...signed].map(Number).filter((n) => n < nonce + 65_536).map((n) => n + 1 - nonce));
          const low = ahead < 65_536 ? Math.max(32_768, ahead) : 32_768;
          let next = 0;
          for (let i = 0; i < 16 && (next === 0 || signed.has(String(next))); i++) next = nonce + low + randomBelow(65_536 - low);
          if (next >= 2 ** 48) return fail("bad_request", "Permit2 can't cancel more permits for this allowance.");
          if (signed.has(String(next))) return fail("internal", "Couldn't pick a nonce to cancel permits with. Try again.");
          await chains.session?.set({ permit2_cancelled: { ...marks, [key]: next } });
          call = { type: "permit2_cancel_permits", token, spender, nonce: String(next) };
          expect = (d) => (at(d) && d.call["selector"] === "0x65d9723c" ? null : wrong);
        }
        break;
      }
      case "permit2_transfer": {
        // One-off transfer permits signed here: their nonces' bits, one bitmap word at a time.
        const word = typeof r.word === "string" && /^[0-9]{1,78}$/.test(r.word) ? r.word : null;
        const mask = typeof r.mask === "string" && /^[1-9][0-9]{0,77}$/.test(r.mask) ? r.mask : null;
        if (!word || !mask || contract !== PERMIT2 || BigInt(mask) >= 1n << 256n || BigInt(word) >= 1n << 248n) return fail("bad_request", "Not a Permit2 permit.");
        call = { type: "permit2_cancel_transfers", word: BigInt(word).toString(), mask };
        expect = (d) => (at(d) && d.call["selector"] === "0x3ff9dcb1" ? null : wrong);
        break;
      }
      case "borrow": {
        // An Aave debt token's borrow allowance: approveDelegation(delegatee, 0), the token
        // vouched for as the revoke's own, as an ERC20 revoke's is.
        const delegatee = addr(r.spender);
        if (!delegatee) return fail("bad_request", "Not a borrow allowance.");
        call = { type: "borrow_revoke", delegatee };
        expect = (d) => (at(d) && d.call["selector"] === "0xc04a8a10" ? null : wrong);
        break;
      }
      case "seaport_cancel": {
        if (contract !== SEAPORT.toLowerCase()) return fail("bad_request", "Not Seaport.");
        // Where the counter doesn't move (Injective's EVM), this would cancel nothing (run-5).
        const where = await evmSide(network, account, r.chain);
        if (!where.ok) return where;
        const state = await cancelAllState(where.result.rpc, where.result.owner, where.result.caip2);
        if (state === "stuck") return fail("bad_request", "Seaport's cancel-all does nothing on this chain. Cancel each listing.");
        if (state === "unknown") rules = { seaport_counter_unknown: true };
        call = { type: "seaport_cancel_all" };
        expect = (d) => (at(d) && d.call["selector"] === "0x5b34b966" ? null : wrong);
        break;
      }
      case "seaport_order": {
        // One listing signed here, as signed: only its offerer can cancel it.
        if (contract !== SEAPORT.toLowerCase() || typeof r.order !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(r.order)) return fail("bad_request", "Not a Seaport listing.");
        const where = await evmSide(network, account, r.chain);
        if (!where.ok) return where;
        const o = await chains.seaport?.find(where.result.caip2, where.result.owner, r.order);
        if (!o) return fail("bad_request", "That listing isn't one signed here, or it has ended.");
        call = { type: "seaport_cancel", orders: [o.order] };
        expect = (d) => (at(d) && d.call["selector"] === "0xfd9f1e10" ? null : wrong);
        break;
      }
      default:
        return fail("bad_request", "Unknown revoke.");
    }
    if (r.chain === undefined) return sender.prepareEvmCall(network, account, { to: contract, amount: 0n, call, tokens: [], expect, ...(rules ? { rules } : {}), ...(kind === "borrow" ? { erc20: contract } : {}) });
    const c = typeof r.chain === "string" ? chainByKey(network, r.chain) : undefined;
    if (!c || c.kind !== "evm") return fail("bad_request", "Not an EVM chain on this network.");
    return sender.prepareSourceCall(network, account, sourceOfChain(c), { to: contract, amount: 0n, call, expect, ...(rules ? { rules } : {}), ...(kind === "erc20" || kind === "borrow" ? { erc20: contract } : {}) });
  }

  return { summary, prepare, prepareErc20, prepareEvmRevoke };
}
