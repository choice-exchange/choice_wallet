// A fake mainnet for the host's tests: LCD and EVM JSON-RPC answers shaped as Injective's
// (recorded 2026-11-08/09), memory stores, and a service on them with the real vault.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { ed25519 } from "@noble/curves/ed25519";
import { handle, initSync } from "choice-wallet-vault-glue";

import { ethMessage, rawTx, resultData, type Log } from "../../chain/test/evm-fixture";
import { CHAINS } from "@choice-wallet/chain";

import { createService, type Store } from "../src/host/service";
import { callVault } from "../src/host/vault";

initSync({ module: readFileSync(new URL("./choice_wallet_wasm_bg.wasm", import.meta.url)) });

export { callVault, handle };

// The BIP-39 test phrase: published, owned by no one. Its account exists on mainnet.
export const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
export const ME = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
export const ME_EVM = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
// The EIP-155 example key (published) and its address, as a recipient.
export const THEM_KEY = "4646464646464646464646464646464646464646464646464646464646464646";
export const THEM_EVM = "0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F";
export const PASSWORD = "correct horse battery staple";
/** The phrase's Solana account 0 (Phantom's path), and another wallet there (its account 1). */
export const ME_SOL = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
export const THEM_SOL = "Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb";
export const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Hosts of the other EVM chains' default endpoints, which the fake has down. */
const OTHER_EVM_HOSTS = new Set(
  [...CHAINS.mainnet, ...CHAINS.testnet]
    .filter((c) => c.kind === "evm")
    .flatMap((c) => c.rpc.map((u) => new URL(u).host))
    .filter((h) => h !== "mainnet.base.org"),
);
/** Their associated USDC accounts (web3.js agrees). */
export const ME_SOL_USDC = "5N3f1tj9v1vc5TUZ8S7mCAnVmjVKrfnzXWhxLaxyZAgt";
export const THEM_SOL_USDC = "8X8ts1CnpZmtqApE2rREA97xEJuSRcomPGVcMFdS2cgY";
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const INJ = 10n ** 18n;
export const GAS_PRICE = 160_000_000n;
export const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
/** The INJ/USDT spot market's ID (mainnet's). */
/** Sites the fake blocklists name: under MetaMask's list, and on Keplr's. */
export const BLOCKED_SITE = "https://app.drainer.example";
export const BLOCKED_COSMOS_SITE = "https://injective-claim.example";
const BLOCKLIST_FILLER = Array.from({ length: 1000 }, (_, i) => `filler-${i}.example`);
export const INJ_USDT_MARKET = "0xa508cb32923323679f29a032c70342c147c17d0145625922b0ef22e955c844c0";
/** INJ/USDC PERP, as mainnet's (2026-12-03), at a mark of 6 with 5.99 bid and 6.01 ask. */
export const INJ_PERP = "0x790aee464fbbd02cf4476444554c71d1225f7edfe15e6dc7f874c455fd883d31";
export const INJ_PERP_JSON = {
  market: {
    ticker: "INJ/USDC PERP",
    quote_denom: "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
    market_id: INJ_PERP,
    initial_margin_ratio: "0.033333000000000000",
    maintenance_margin_ratio: "0.015000000000000000",
    reduce_margin_ratio: "0.100000000000000000",
    maker_fee_rate: "-0.000050000000000000",
    taker_fee_rate: "0.000500000000000000",
    isPerpetual: true,
    status: "Active",
    min_price_tick_size: "0.000100000000000000",
    min_quantity_tick_size: "0.010000000000000000",
    min_notional: "1.000000000000000000",
    quote_decimals: 6,
  },
  mark_price: "6.000000000000000000",
  mid_price_and_tob: { mid_price: "6.000000000000000000", best_buy_price: "5.990000000000000000", best_sell_price: "6.010000000000000000" },
};
/** An expiry futures market: a derivative market the wallet doesn't read as a perp. */
export const INJ_FUTURE = `0x${"fe".repeat(32)}`;
export const SCAM = "factory/inj1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqe2hm49/usdt";

export function memory(): Store & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(keys) {
      return Object.fromEntries(keys.filter((k) => data.has(k)).map((k) => [k, structuredClone(data.get(k))]));
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of keys) data.delete(k);
    },
    async keys() {
      return [...data.keys()];
    },
  };
}

// Indexed transactions, shaped like mainnet's: a send ME signed, a receive, and junk.
export const THEM = "inj1nk9x9ajk4rgkzhqjjn7hr6w0k0jg2kj0knl55v";
export const FEE_COLLECTOR = "inj17xpfvakm2amg962yls6f84z3kell8c5l6s5ye9";
export const attrs = (o: Record<string, string>) => Object.entries(o).map(([key, value]) => ({ key, value, index: true }));
export const moved = (from: string, to: string, amount: string) => [
  { type: "coin_spent", attributes: attrs({ spender: from, amount }) },
  { type: "coin_received", attributes: attrs({ receiver: to, amount }) },
  { type: "transfer", attributes: attrs({ recipient: to, sender: from, amount }) },
];
export const indexed = (height: number, from: string, to: string, amount: string) => ({
  txhash: height.toString(16).padStart(64, "0"),
  height: String(height),
  timestamp: "2026-11-09T08:00:00Z",
  code: 0,
  tx: {
    body: { messages: [{ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: from, to_address: to, amount: [] }] },
    auth_info: { fee: { amount: [{ denom: "inj", amount: "17216480000000" }], gas_limit: "107603" } },
  },
  events: [...moved(from, FEE_COLLECTOR, "17216480000000inj"), { type: "tx", attributes: attrs({ fee: "17216480000000inj", fee_payer: from }) }, ...moved(from, to, amount)],
});
export const SIGNED = [indexed(100, ME, THEM, "1000000000000000000inj")];

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const AGGREGATOR = "0xa705d0D5f549Af25024038dc575E3074B9Bd37c9";
/** Choice's real /route answers (2026-11-09; they pay the test phrase's account 0, ME_EVM),
 *  by `tokenIn tokenOut amountIn`, rebuilt from the vault's fixture of them. */
export const CHOICE_ROUTES: Record<string, Record<string, unknown>> = (() => {
  const v = JSON.parse(readFileSync(new URL("../../crates/injective/tests/choice_routes.json", import.meta.url), "utf8")) as {
    cases: { name: string; network: string; to: string; value: string; data: string; api: Record<string, unknown> }[];
  };
  const out: Record<string, Record<string, unknown>> = {};
  for (const c of v.cases) {
    if (c.network !== "mainnet") continue;
    const a = c.api;
    out[`${String(a["tokenIn"]).toLowerCase()} ${String(a["tokenOut"]).toLowerCase()} ${String(a["amountIn"])}`] = {
      tokenIn: a["tokenIn"],
      tokenOut: a["tokenOut"],
      amountIn: a["amountIn"],
      amountOut: String((BigInt(String(a["amountOutMinimum"])) * 10_000n) / 9_950n + 1n),
      amountOutMinimum: a["amountOutMinimum"],
      executor: a["executor"],
      fee: null,
      gasEstimate: "245000",
      legs: (a["legs"] as string[]).map((venue) => ({ venue, portionBps: 10000 })),
      tx: { to: c.to, data: c.data, value: c.value },
    };
  }
  return out;
})();

/** Deposits to an exchange's shared address: each from its own sender, with a memo. */
export function exchangeDeposits(exchange: string, n = 12): unknown[] {
  return Array.from({ length: n }, (_, i) => {
    const t = indexed(200 - i, `inj1sender${i}`, exchange, "1000000000000000000inj");
    return { ...t, tx: { ...t.tx, body: { ...t.tx.body, memo: `10${i}234567` } } };
  });
}

/** An EVM transaction as the LCD indexes it: the fee (no fee payer named), the `message`
 *  event with the bech32 sender, then `events`; the logs in its result. Its EVM hash is
 *  the height's, so tests can name it. */
export const evmHashAt = (height: number) => `0x${height.toString(16).padStart(64, "e")}`;
export function evmIndexed(height: number, o: { from: string; fromInj: string; to: string; input?: string; value?: bigint; logs?: Log[]; events?: unknown[] }) {
  const hash = evmHashAt(height);
  return {
    txhash: height.toString(16).padStart(64, "c"),
    height: String(height),
    timestamp: "2026-11-09T08:00:00Z",
    code: 0,
    raw_log: "",
    data: resultData(hash, o.logs ?? []),
    tx: { body: { messages: [ethMessage(o.from, rawTx({ to: o.to, value: o.value ?? 0n, input: o.input ?? "0x" }))] }, auth_info: { fee: { amount: [{ denom: "inj", amount: "4032160000000" }], gas_limit: "25201" } } },
    events: [
      ...moved(o.fromInj, FEE_COLLECTOR, "4032160000000inj"),
      { type: "tx", attributes: attrs({ fee: "4032160000000inj" }) },
      { type: "message", attributes: attrs({ action: "/injective.evm.v1.MsgEthereumTx", sender: o.fromInj }) },
      ...(o.events ?? []),
      { type: "ethereum_tx", attributes: attrs({ ethereumTxHash: hash, recipient: o.to }) },
    ],
  };
}
export const RECEIVED = [indexed(120, THEM, ME, `2500000${USDT}`), indexed(90, THEM, ME, `7000000${SCAM}`)];

// EVM-only tokens (no bank denom): one Choice prices, one to add by hand, and a contract
// that isn't a token. The USDT ERC20 (0x88f7…) is bank-backed through its token pair.
export const LUMA = "0xb0d94f200998997cf8175ae7ddf039927a8b3ef4";
export const ADDED = "0x1111111111111111111111111111111111111111";
export const NOT_A_TOKEN = "0x2222222222222222222222222222222222222222";
export const USDT_ERC20 = "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13";
export const abiString = (s: string) => {
  const hex = Buffer.from(s).toString("hex");
  return `0x${"20".padStart(64, "0")}${(hex.length / 2).toString(16).padStart(64, "0")}${hex.padEnd(64, "0")}`;
};
/** Native USDC on Injective EVM (Circle's), and its bank denom; Circle's TokenMessengerV2. */
export const USDC_ERC20 = "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a";
export const USDC = "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a";
export const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
export const MESSAGE_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
export const BRIDGE_RECEIVER = "0xcA5A96ECF72B3656eF7cF60BDAA42FCdb218cd4A";
/** A governance proposal as the LCD gives it. */
export function proposalRecord(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    messages: [],
    status,
    final_tally_result: { yes_count: "600", abstain_count: "100", no_count: "200", no_with_veto_count: "100" },
    voting_start_time: "2026-11-08T10:00:00Z",
    voting_end_time: "2026-11-12T10:00:00Z",
    title: `Proposal number ${id}`,
    summary: "What it does.",
    expedited: false,
    failed_reason: "",
    ...extra,
  };
}

/** A 1×1 PNG: a chain's logo as DefiLlama serves it. */
export const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** chainlist.org's list, as much of it as the tests need: BNB Smart Chain (its endpoints, the
 *  one that tracks least first), a test network, a coin that isn't 18 decimals, a chain the
 *  wallet has built in, and one the list flags. */
export const CHAIN_DIRECTORY = [
  {
    name: "BNB Smart Chain Mainnet",
    chain: "BSC",
    rpc: [{ url: "https://wrong-rpc.example", tracking: "yes" }, { url: "https://bnb-rpc.example", tracking: "none" }, { url: "https://${API_KEY}.bnb.example" }, "wss://bnb.example"],
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    shortName: "bnb",
    chainId: 56,
    icon: "bnbchain",
    explorers: [{ name: "bscscan", url: "https://bscscan.com/", standard: "EIP3091" }],
    tvl: 5_000_000_000,
    chainSlug: "binance",
    isTestnet: false,
  },
  { name: "BNB Smart Chain Testnet", rpc: ["https://bnb-testnet.example"], nativeCurrency: { symbol: "tBNB", decimals: 18 }, chainId: 97, isTestnet: true },
  { name: "Six Decimals Chain", rpc: ["https://six.example"], nativeCurrency: { symbol: "SIX", decimals: 6 }, chainId: 66666, isTestnet: false },
  { name: "Base", rpc: ["https://mainnet.base.org"], nativeCurrency: { symbol: "ETH", decimals: 18 }, chainId: 8453, isTestnet: false },
  { name: "Reused <b>Chain</b>", rpc: ["https://reused.example"], nativeCurrency: { symbol: "RE", decimals: 18 }, chainId: 77777, isTestnet: false, redFlags: ["reusedChainId"] },
  "not a chain",
];

/** USDC on Base, where the fake's second chain is (mainnet.base.org, chain 8453). */
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const ERC20: Record<string, { symbol: string; name: string; decimals: number }> = {
  [LUMA]: { symbol: "LUMA", name: "Luma", decimals: 18 },
  [USDC_ERC20]: { symbol: "USDC", name: "USD Coin", decimals: 6 },
  [ADDED]: { symbol: "TEST", name: "Test token", decimals: 6 },
  [USDT_ERC20]: { symbol: "USDT", name: "Tether USD", decimals: 6 },
};

// CW20s (published mainnet contracts): SHROOM's, whose adapter bank form has an ERC20 pair
// Choice prices, and NONJA's, to add by hand. The adapter itself is a contract but no CW20.
export const ADAPTER = "inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk";
export const CW = "inj1300xcg9naqy00fujsr9r8alwk7dh65uqu87xm8";
export const CW_ADDED = "inj1fu5u29slsg2xtsj7v5la22vl4mr4ywl7wlqeck";
export const CW_BANK = `factory/${ADAPTER}/${CW}`;
export const CW_PAIR = "0x3333333333333333333333333333333333333333";
export const CW20: Record<string, { symbol: string; name: string; decimals: number }> = {
  [CW]: { symbol: "SHROOM", name: "shroomin", decimals: 18 },
  [CW_ADDED]: { symbol: "NONJA", name: "nonja", decimals: 18 },
};

/** A fake mainnet LCD and EVM JSON-RPC. `balances`, `evm` and `account` can be changed per test. */
/** Test validators (addresses of fixed bytes, not real ones). */
export const VAL_A = "injvaloper1qyqszqgpqyqszqgpqyqszqgpqyqszqgp0url7q";
export const VAL_B = "injvaloper1qgpqyqszqgpqyqszqgpqyqszqgpqyqsz7c964k";
/** Jailed, out of the active set. */
export const VAL_JAILED = "injvaloper1qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrlgymlh";
const validatorJson = (address: string, moniker: string, tokens: bigint, jailed = false) => ({
  operator_address: address,
  jailed,
  status: jailed ? "BOND_STATUS_UNBONDING" : "BOND_STATUS_BONDED",
  tokens: tokens.toString(),
  description: { moniker, website: "" },
  commission: { commission_rates: { rate: "0.050000000000000000" } },
});

export function chain(opts: { balances?: Record<string, bigint>; evm?: Record<string, bigint>; cw20?: Record<string, bigint>; account?: boolean; gasUsed?: string; pricesDown?: boolean } = {}) {
  const state = {
    balances: opts.balances ?? { inj: 5n * INJ },
    slashingDown: false,
    evm: opts.evm ?? {},
    /** More 0x accounts that hold `evm` and may send, like ME (a Ledger's, say). */
    evmAlso: [] as string[],
    cw20: opts.cw20 ?? {},
    /** CW20 contracts asked for a balance. */
    cw20Calls: [] as string[],
    evmDown: false,
    /** Contracts asked for a balance on the EVM side. */
    evmBalanceCalls: [] as string[],
    /** Raw EVM transactions broadcast. */
    evmSent: [] as string[],
    account: opts.account ?? true,
    broadcasts: [] as string[],
    simulations: 0,
    /** Text whose presence in a simulated transaction makes the chain refuse it (a coin or
     *  CW20 whose sends are blocked). */
    simulateRefuses: [] as string[],
    /** Sets the chain refuses only together: a simulation naming every one of a set fails. */
    simulateRefusesTogether: [] as string[][],
    /** Gas a simulation uses beyond its base for each of these it names. */
    simulateGas: {} as Record<string, number>,
    priceCalls: 0,
    /** Choice's whole-list day reads (host/spot.ts), by path. */
    spotAsks: [] as string[],
    /** Jupiter and DefiLlama requests, as sent. */
    priceAsks: [] as string[],
    pricesDown: opts.pricesDown ?? false,
    /** More rows on Choice's price list, and more ERC20s the EVM side answers for. */
    choiceExtra: [] as { address: string; symbol: string; priceUsd: string; source: string }[],
    erc20Extra: {} as Record<string, { symbol: string; name: string; decimals: number }>,
    /** ERC20s whose reads the EVM endpoint refuses (a rate limit, say), lowercase. */
    erc20Refused: new Set<string>(),
    /** More token pairs the LCD claims. */
    pairsExtra: [] as { bank_denom: string; erc20_address: string }[],
    /** Bank metadata for more denoms (a held token's symbol and name). */
    metadataExtra: {} as Record<string, { symbol: string; name: string; decimals: number }>,
    /** The testnet LCDs answer as testnet (by default every LCD says it is mainnet's). */
    testnetLcd: false,
    hosts: new Set<string>(),
    /** More of what ME signed (EVM transactions), and what the LCD finds by EVM hash. */
    signedEvm: [] as unknown[],
    byEvmHash: {} as Record<string, unknown>,
    /** EVM hashes asked of the LCD. */
    evmLookups: [] as string[],
    /** Blockscout's ERC20 transfers for ME (newest first), or down. */
    blockscout: [] as { hash: string; blockNumber: number }[] | "down",
    /** Blockscout queries asked. */
    blockscoutCalls: [] as string[],
    /** Accounts whose bank balances were asked. */
    balanceAsked: [] as string[],
    /** Requests no route answered (501). */
    unhandled: [] as string[],
    /** Trading accounts' margin modes by subaccount ID (none: the node has no such query, 501);
     *  `riskModesDown`: the query answers 503. */
    riskModes: {} as Record<string, string>,
    riskModesDown: false,
    /** More indexed transactions in which ME received and spent coins (newest first). */
    receivedTxs: [] as unknown[],
    spentTxs: [] as unknown[],
    /** A broadcast's result as the chain gives it: failed with this code and log. */
    txFail: null as { code: number; raw_log: string } | null,
    /** Denoms the chain refuses only when a transaction is delivered (a permissions hook that
     *  reads the transaction, which a simulation doesn't carry): a broadcast naming one fails. */
    deliveryRefuses: [] as string[],
    /** Transactions whose CW20 events moved tokens to ME (`wasm.to`). */
    cw20In: [] as unknown[],
    /** Other accounts' bank balances and received transactions, where set. */
    otherBalances: {} as Record<string, { denom: string; amount: string }[]>,
    otherReceived: {} as Record<string, unknown[]>,
    /** Times the token pairs and denom metadata were asked. */
    pairCalls: 0,
    metadataCalls: 0,
    /** ME's derivative positions, by subaccount nonce (chain decimals). */
    perpPositions: {} as Record<number, { market_id: string; isLong: boolean; quantity: string; entry_price: string; margin: string }[]>,
    /** ME's resting derivative orders, by subaccount nonce, as the chain lists them. */
    perpOrders: {} as Record<number, { order_hash: string; price: string; quantity: string; fillable: string; margin: string; isBuy: boolean }[]>,
    /** ME's waiting stops and takes, by subaccount nonce, as the chain lists them. */
    perpTriggers: {} as Record<number, { order_hash: string; price: string; quantity: string; margin: string; triggerPrice: string; isBuy: boolean; isLimit: boolean }[]>,
    /** ME's trading accounts' deposits, by nonce then denom: free and total, in base units. */
    subDeposits: {} as Record<number, Record<string, { available: bigint; total: bigint }>>,
    /** The one-market reads a site's review made (host/dapp/markets.ts), by path. */
    marketReads: [] as string[],
    /** INJ/USDC PERP's mark price as the single-market read gives it; `perpMarketDown`
     *  fails that read. */
    perpMark: "6.000000000000000000",
    perpMarketDown: false,
    /** Derivative trades Injective's indexer has (its JSON, newest first), and what it was
     *  asked; `indexerDown` answers 503; `indexerOverfull` answers every trade whatever the
     *  limit. */
    perpTrades: [] as Record<string, unknown>[],
    tradeAsks: [] as { subaccountIds: string[]; skip: string | null; limit: string | null; startTime: string | null; executionTypes: string | null }[],
    indexerDown: false,
    indexerOverfull: false,
    /** Transactions in a block, by height, as the index has them; the liquidation lookups
     *  (`tx.height=… AND message.action=…`, "<height>" for a single liquidation's and
     *  "<height> batch" for a batch's) made, the most at once, and those that fail. */
    blockTxs: {} as Record<string, unknown[]>,
    blockLookups: [] as string[],
    blockLookupsAtOnce: 0,
    blockLookupsDown: false,
    /** Other accounts (inj1…) that exist and hold 5 INJ. */
    funded: new Set<string>(),
    /** ME's stakes, unbonding entries and rewards (chain decimals) by validator. */
    delegations: {} as Record<string, bigint>,
    unbonding: [] as { validator: string; amount: bigint; height: number; completes: string }[],
    rewards: {} as Record<string, string>,
    /** What ME lets others do: authz grants and fee allowances (LCD JSON, granter filled in),
     *  the rewards address, CW20 allowances by contract, Approval logs Blockscout has, and
     *  what each (token spender) allowance is now. */
    grants: [] as Record<string, unknown>[],
    feeGrants: [] as Record<string, unknown>[],
    /** Fee allowances other accounts gave, by granter (a rescue address's gas). */
    issuedBy: {} as Record<string, Record<string, unknown>[]>,
    rewardsTo: null as string | null,
    cw20Allowances: {} as Record<string, { spender: string; allowance: string }[]>,
    /** CW721 collections: the tokens ME holds, its operators, and each token's approvals. */
    cw721: {} as Record<string, { tokens: string[]; operators: string[]; approvals: Record<string, string[]> }>,
    /** Who holds each position at a CLMM manager, by contract then token ID (`owner_of`). */
    positionOwners: {} as Record<string, Record<string, string>>,
    /** Contracts asked which tokens an account holds (`tokens`), each time; and those that
     *  fail every query. Any other contract holds none of anyone's. */
    cw721Asked: [] as string[],
    cw721Down: [] as string[],
    approvalLogs: [] as { token: string; spender: string }[],
    /** ERC721 single-token approvals, operators and Permit2 allowances ME logged, and what
     *  each collection says now. */
    nftApprovalLogs: [] as { collection: string; tokenId: string; approved: string }[],
    operatorLogs: [] as { collection: string; operator: string }[],
    /** Aave debt tokens' BorrowAllowanceDelegated logs from ME, and what each delegatee may
     *  still borrow ("debtToken delegatee", lowercase). */
    borrowLogs: [] as { token: string; delegatee: string }[],
    borrowAllowance: {} as Record<string, bigint>,
    permit2Logs: [] as { token: string; spender: string }[],
    nftOperatorOn: {} as Record<string, boolean>,
    nftApproved: {} as Record<string, string>,
    /** ERC1155 balances ME holds, by "collection id". */
    erc1155: {} as Record<string, bigint>,
    /** ERC721 owners (lowercase), by "collection id"; the collections that enumerate. */
    erc721: {} as Record<string, string>,
    erc721Enumerable: [] as string[],
    erc20Allowance: {} as Record<string, bigint>,
    /** Position #77 in Choice's EVM pools, as the chain answered for it on 2026-12-07 (WINJ/
     *  USDC, full range), held by this owner (lowercase); none when null. */
    cl77: null as string | null,
    /** The hook contract #77's pool key names, and its parameters word ("0", "a0000": none). */
    cl77Hooks: "0",
    cl77Parameters: "a0000",
    /** What other accounts (inj1…) received, newest first (indexed txs), and whose were asked. */
    deposits: {} as Record<string, unknown[]>,
    depositChecks: [] as string[],
    /** Accounts whose deposit check the endpoint fails (an error, as when it is down). */
    depositsDown: [] as string[],
    /** Choice's /route: the real answers recorded on 2026-11-09 (they pay ME_EVM), by
     *  `tokenIn tokenOut amountIn`; the questions asked; and what Permit2 lets each (token spender) take. */
    routes: CHOICE_ROUTES,
    routeAsks: [] as URLSearchParams[],
    permit2: {} as Record<string, { amount: bigint; expiration: number; nonce?: number }>,
    /** Permit2's nonceBitmap for ME, by word (decimal): SignatureTransfer nonces used. */
    permit2Bitmap: {} as Record<string, bigint>,
    /** Seaport 1.6: ME's counter, whether incrementCounter() leaves it where it is (as on
     *  Injective's EVM, whose BLOCKHASH is zero), and orders' status by hash. */
    /** `probeFails`: the node errors on incrementCounter's eth_call (run-6). */
    seaport: { counter: 0n, stuck: false, probeFails: false, status: {} as Record<string, { cancelled?: boolean; filled?: bigint; size?: bigint }> },
    /** Circle's Iris: its messages by burn hash, and the requests it saw (with their headers). */
    iris: {} as Record<string, unknown[]>,
    irisAsks: [] as { path: string; headers: Record<string, string> }[],
    irisDown: false,
    /** Solana accounts that exist (by base58 address), for the recipient check. */
    solanaAccounts: {} as Record<string, { owner: string }>,
    /** Solana mainnet: ME_SOL's lamports and USDC, transactions sent (base64, each one's
     *  signatures checked), their statuses, the block height, and ME_SOL's history. */
    solana: {
      lamports: 2_000_000_000n,
      usdc: 5_000_000n,
      sent: [] as string[],
      landed: {} as Record<string, boolean>,
      height: 1_000,
      history: [] as { signature: string; slot: number; tx: Record<string, unknown> }[],
      simulateErr: null as unknown,
      /** What a simulation takes from the account's SOL (a site's transaction). */
      simulateSpend: 0n,
      /** Changes a simulation makes to an account, as base64 `getMultipleAccounts` gives it. */
      simulateAfter: null as ((address: string, account: unknown) => unknown) | null,
      /** Other accounts on the cluster (a stake account), as base64 `getMultipleAccounts` gives them. */
      accounts: {} as Record<string, unknown>,
      /** The blockhashes this cluster holds: the tests' (32 bytes of 9) and its latest. */
      blockhashes: new Set([bs58(new Uint8Array(32).fill(9)), "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw"]),
      down: false,
      /** A base64 getMultipleAccounts naming this account answers the node's error. */
      refuseReadOf: null as string | null,
    },
    /** Base: ME's USDC and ETH there, what TokenMessengerV2 may take, what was broadcast. */
    base: {
      usdc: 0n,
      eth: 10n ** 16n,
      allowance: 0n,
      sent: [] as string[],
      down: false,
      /** The logs eth_simulateV1 gives for any call (null: the node can't simulate). */
      simulate: null as null | { address: string; topics: string[]; data: string }[],
      /** The simulated call reverts (with the logs above still null-or-not). */
      simulateReverted: false,
      /** The node's error for eth_simulateV1 (a time limit, say), and how often it was asked. */
      simulateError: null as null | { code: number; message: string },
      simulateAsks: 0,
      /** Transactions on Base by hash, for history. */
      txs: {} as Record<string, { from: string; to: string; value: bigint; input: string; logs: { address: string; topics: string[]; data: string }[]; block: bigint }>,
      /** What a test's Base index finds: hashes of transactions and of token transfers. */
      index: { txs: [] as string[], transfers: [] as string[] },
    },
    /** Governance: proposals as the LCD gives them (`proposalRecord`), each one's count so
     *  far, votes by "id voter" (`VOTE_OPTION_…`, while voting is open), INJ bonded. */
    gov: { proposals: [] as ReturnType<typeof proposalRecord>[], tallies: {} as Record<string, Record<string, string>>, votes: {} as Record<string, string>, bonded: (1000n * INJ).toString() },
    /** BNB Smart Chain (56), a chain the user can add: ME's BNB there, what was broadcast. */
    bnb: { coin: 3n * 10n ** 17n, sent: [] as string[] },
    /** chainlist.org's list (null: it doesn't answer), and the logo hosts asked. */
    directory: CHAIN_DIRECTORY as unknown[] | null,
    logos: [] as string[],
    /** The phishing blocklists on GitHub: MetaMask's names BLOCKED_SITE's domain, Keplr's
     *  BLOCKED_COSMOS_SITE; `down` answers 503. Filler makes each a list, not a broken publish. */
    blocklists: { metamask: [...BLOCKLIST_FILLER, "drainer.example"], allow: ["safe.drainer.example"], keplr: [...BLOCKLIST_FILLER.slice(0, 100), "injective-claim.example"], down: false, asks: 0 },
    /** Injective's MessageTransmitterV2: the nonces it has used (minted). */
    usedNonces: new Set<string>(),
    /** BridgeReceiver's INJ top-up: wei, its fee in USDC, paused. */
    gasDrop: { wei: 2n * 10n ** 16n, fee: 500_000n, paused: false },
  };
  const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
  const baseRpc = (r: Rpc) => {
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id: r.id, result });
    const reverted = { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
    if (r.method === "eth_chainId") return answer("0x2105");
    if (r.method === "eth_getTransactionCount") return answer(`0x${state.base.sent.length.toString(16)}`);
    if (r.method === "eth_getBlockByNumber") return answer({ number: "0x1000", baseFeePerGas: "0x5f5e100" });
    if (r.method === "eth_maxPriorityFeePerGas") return answer("0xf4240");
    if (r.method === "eth_getBalance") return answer(r.params[0] as unknown as string === ME_EVM ? `0x${state.base.eth.toString(16)}` : "0x0");
    if (r.method === "eth_simulateV1") {
      state.base.simulateAsks++;
      if (state.base.simulateError) return { jsonrpc: "2.0", id: r.id, error: state.base.simulateError };
      if (state.base.simulateReverted) return answer([{ number: "0x1000", calls: [{ status: "0x0", returnData: "0x", gasUsed: "0x30000", logs: [], error: { code: 3, message: "execution reverted" } }] }]);
      return state.base.simulate ? answer([{ number: "0x1000", calls: [{ status: "0x1", returnData: "0x", gasUsed: "0x30000", logs: state.base.simulate }] }]) : { jsonrpc: "2.0", id: r.id, error: { code: -32601, message: "the method eth_simulateV1 does not exist" } };
    }
    if (r.method === "eth_estimateGas") {
      const tx = r.params[0] as unknown as { from: string; to: string; data: string };
      assert.equal(tx.from.toLowerCase(), ME_EVM.toLowerCase());
      if (tx.data.startsWith("0x095ea7b3")) return answer("0xb3b0");
      // Revokes: an NFT operator's, a Permit2 allowance.
      if (/^0x(a22cb465|87517c45)/.test(tx.data)) return answer("0xb3b0");
      // A UniversalRouter execute, to any router.
      if (tx.data.startsWith("0x3593564c")) return answer("0x30000");
      if (/^0x(779b432d|8e0250ee)/.test(tx.data)) return BigInt(`0x${tx.data.slice(10, 74)}`) > state.base.allowance ? reverted : answer("0x29810");
      // A USDC transfer within what ME holds; a plain ETH transfer.
      if (tx.data.startsWith("0xa9059cbb")) return BigInt(`0x${tx.data.slice(74, 138)}`) > state.base.usdc ? reverted : answer("0xc350");
      if (tx.data === "0x" || tx.data === "") return answer("0x5208");
      return reverted;
    }
    if (r.method === "eth_sendRawTransaction") {
      state.base.sent.push(r.params[0] as unknown as string);
      return answer(`0x${"ba".repeat(31)}${state.base.sent.length.toString(16).padStart(2, "0")}`);
    }
    // Transactions by hash, as a test lays them out in `base.txs`.
    const known = (hash: string) => state.base.txs[hash];
    if (r.method === "eth_getTransactionByHash") {
      const t = known(String(r.params[0]));
      return answer(t ? { from: t.from.toLowerCase(), to: t.to.toLowerCase(), value: `0x${t.value.toString(16)}`, input: t.input, gasPrice: "0x5f5e100" } : null);
    }
    if (r.method === "eth_getTransactionReceipt") {
      const t = known(String(r.params[0]));
      if (t) return answer({ status: "0x1", blockNumber: `0x${t.block.toString(16)}`, gasUsed: "0xc350", effectiveGasPrice: "0x5f5e100", logs: t.logs });
      return answer(state.base.sent.length ? { status: "0x1" } : null);
    }
    if (r.method === "eth_getBlockByNumber" && r.params[0] !== ("latest" as unknown)) return answer({ number: r.params[0], timestamp: "0x6911c000" });
    const { to, data } = r.params[0]!;
    // OP Stack's GasPriceOracle: the most a transaction's Ethereum data fee can be.
    if (r.method === "eth_call" && to.toLowerCase() === "0x420000000000000000000000000000000000000f" && data.startsWith("0xf1c7a58b")) return answer(word(4_660_000_000n));
    if (r.method === "eth_call" && to.toLowerCase() === BASE_USDC.toLowerCase()) {
      const mine = data.slice(34, 74) === ME_EVM.slice(2).toLowerCase();
      if (data.startsWith("0x70a08231")) return answer(word(mine ? state.base.usdc : 0n));
      if (data.startsWith("0xdd62ed3e")) return answer(word(mine && data.slice(98, 138) === TOKEN_MESSENGER.slice(2).toLowerCase() ? state.base.allowance : 0n));
    }
    return reverted;
  };
  /** BNB Smart Chain at bnb-rpc.example: its ID, ME's BNB, plain transfers. */
  const bnbRpc = (r: Rpc) => {
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id: r.id, result });
    if (r.method === "eth_chainId") return answer("0x38");
    if (r.method === "eth_blockNumber") return answer("0x3000000");
    if (r.method === "eth_getTransactionCount") return answer(`0x${state.bnb.sent.length.toString(16)}`);
    if (r.method === "eth_getBlockByNumber") return answer({ number: "0x3000000", baseFeePerGas: "0x0" });
    if (r.method === "eth_maxPriorityFeePerGas") return answer("0x3b9aca00");
    if (r.method === "eth_getBalance") return answer((r.params[0] as unknown as string).toLowerCase() === ME_EVM.toLowerCase() ? `0x${state.bnb.coin.toString(16)}` : "0x0");
    if (r.method === "eth_estimateGas") return answer("0x5208");
    if (r.method === "eth_sendRawTransaction") {
      state.bnb.sent.push(r.params[0] as unknown as string);
      return answer(`0x${"b0".repeat(31)}${state.bnb.sent.length.toString(16).padStart(2, "0")}`);
    }
    if (r.method === "eth_getTransactionReceipt") return answer(state.bnb.sent.length ? { status: "0x1", blockNumber: "0x3000000" } : null);
    return { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  /** Liquidation lookups in flight. */
  let lookupsOut = 0;
  type Rpc = { id: number; method: string; params: { to: string; data: string }[] };
  const rpc = (r: Rpc) => {
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id: r.id, result });
    if (r.method === "eth_chainId") return answer("0x6f0");
    if (r.method === "eth_getTransactionCount") return answer("0x3");
    if (r.method === "eth_getBlockByNumber") return answer({ number: "0xb6137d8", baseFeePerGas: "0x9896800" });
    if (r.method === "eth_maxPriorityFeePerGas") return answer("0x0");
    if (r.method === "eth_getBalance") return answer(`0x${(state.balances["inj"] ?? 0n).toString(16)}`);
    if (r.method === "eth_estimateGas") {
      const tx = r.params[0] as unknown as { from: string; to: string; data: string };
      assert.ok([ME_EVM, ...state.evmAlso].some((a) => a.toLowerCase() === tx.from.toLowerCase()), `estimate from ${tx.from}`);
      if (tx.data === "0xdeadbeef") return { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
      // 46,576 for an ERC20 transfer; approvals 46,000; a swap 250,000; a mint 200,000; 21,000 for a plain send.
      const est = tx.data.startsWith("0xa9059cbb") ? "0xb5f0" : /^0x(095ea7b3|87517c45)/.test(tx.data) ? "0xb3b0" : /^0x(ddab6e8d|3593564c)/.test(tx.data) ? "0x3d090" : /^0x(779b432d|8e0250ee)/.test(tx.data) ? "0x76530" : tx.data.startsWith("0x57ecfd28") ? "0x30d40" : tx.data.startsWith("0xdd46508f") ? "0x74b66" : "0x5208";
      return answer(est);
    }
    if (r.method === "eth_blockNumber") return answer("0xb6137d8");
    if (r.method === "eth_sendRawTransaction") {
      state.evmSent.push(r.params[0] as unknown as string);
      return answer(`0x${"ab".repeat(32)}`);
    }
    if (r.method === "eth_getTransactionReceipt") return answer(state.evmSent.length ? { status: "0x1" } : null);
    const { to, data } = r.params[0]!;
    // Position #77 at Choice's CL position manager, and its pool.
    if (r.method === "eth_call" && state.cl77) {
      const w = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
      const neg = (n: number) => BigInt.asUintN(256, BigInt(n)).toString(16);
      const pools = "0x6a4085bb379e5213df84dc2dd52562559602b029";
      const is77 = data.slice(10, 74) === w("4d");
      if (to.toLowerCase() === "0x97bd3c29ad3826bca9f548847f3734b10751841f") {
        if (data.startsWith("0x6352211e")) return is77 ? answer(`0x${w(state.cl77)}`) : { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
        if (data.startsWith("0x99fbab88") && is77) {
          return answer(`0x${["0x0000000088827d2d103ee2d9a6b781773ae03ffb", "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a", state.cl77Hooks, pools, "1f4", state.cl77Parameters, neg(-887270), "d89e6", "85cb2d2dbb", "8cf1d977d0546fdef7bd722e5690be8c7b2", "4a6b98ad17cbf792dc423cadb5", "0"].map(w).join("")}`);
        }
      }
      if (to.toLowerCase() === pools) {
        if (data.startsWith("0xc815641c")) return answer(`0x${["26cbcccce5db17b11ec5", neg(-259558), "0", "1f4"].map(w).join("")}`);
        if (data.startsWith("0x9ec538c8")) return answer(`0x${["f7cef57a4c706fe49877e4fa88d16b4e695", "77ade68bfad24a2e4ebb6054fb"].map(w).join("")}`);
        if (data.startsWith("0x5aa208a4")) return answer(`0x${["3e82fad563aa3", data.slice(74) === w(neg(-887270)) ? "3e82fad563aa3" : neg(-1), "0", "0"].map(w).join("")}`);
      }
    }
    // ERC721 collections (`erc721`, owners by "collection id"), and ERC-165 for them and for
    // the ERC1155 ones.
    const at = to.toLowerCase();
    const is721 = Object.keys(state.erc721).some((k) => k.startsWith(`${at} `));
    const is1155 = Object.keys(state.erc1155).some((k) => k.startsWith(`${at} `));
    if (r.method === "eth_call" && data.startsWith("0x01ffc9a7") && (is721 || is1155)) {
      const iface = data.slice(10, 18);
      return answer(`0x${(is721 ? iface === "80ac58cd" || (iface === "780e9d63" && state.erc721Enumerable.includes(at)) : iface === "d9b67a26") ? "1".padStart(64, "0") : "0".repeat(64)}`);
    }
    if (r.method === "eth_call" && is721) {
      const owned = (who: string) => Object.entries(state.erc721).filter(([k, o]) => k.startsWith(`${at} `) && o === who).map(([k]) => BigInt(k.split(" ")[1]!)).sort((a, b) => (a < b ? -1 : 1));
      const reverted = { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
      if (data.startsWith("0x6352211e")) {
        const o = state.erc721[`${at} ${BigInt(`0x${data.slice(10)}`)}`];
        return o ? answer(`0x${o.slice(2).padStart(64, "0")}`) : reverted;
      }
      if (data.startsWith("0x70a08231")) return answer(`0x${owned(`0x${data.slice(34, 74)}`).length.toString(16).padStart(64, "0")}`);
      if (data.startsWith("0x2f745c59")) {
        const id = state.erc721Enumerable.includes(at) ? owned(`0x${data.slice(34, 74)}`)[Number(BigInt(`0x${data.slice(74)}`))] : undefined;
        return id === undefined ? reverted : answer(`0x${id.toString(16).padStart(64, "0")}`);
      }
      if (data === "0x06fdde03") return answer(abiString("Test Cats"));
      if (data === "0x95d89b41") return answer(abiString("CAT"));
      return reverted;
    }
    if (r.method === "eth_call" && to.toLowerCase() === PERMIT2.toLowerCase() && data.startsWith("0x927da105")) {
      // allowance(owner, token, spender): ME's, by token and spender.
      const token = `0x${data.slice(98, 138)}`;
      const spender = `0x${data.slice(162, 202)}`;
      const a = data.slice(34, 74) === ME_EVM.slice(2).toLowerCase() ? state.permit2[`${token} ${spender}`] : undefined;
      const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
      return { jsonrpc: "2.0", id: r.id, result: `0x${w(a?.amount ?? 0n)}${w(a?.expiration ?? 0)}${w(a?.nonce ?? 0)}` };
    }
    if (r.method === "eth_call" && to.toLowerCase() === PERMIT2.toLowerCase() && data.startsWith("0x4fe02b44")) {
      // nonceBitmap(owner, word): ME's used SignatureTransfer nonces.
      const at = BigInt(`0x${data.slice(74, 138)}`).toString();
      const b = data.slice(34, 74) === ME_EVM.slice(2).toLowerCase() ? (state.permit2Bitmap[at] ?? 0n) : 0n;
      return { jsonrpc: "2.0", id: r.id, result: `0x${b.toString(16).padStart(64, "0")}` };
    }
    if (r.method === "eth_call" && to.toLowerCase() === "0x0000000000000068f116a894984e2db1123eb395") {
      // Seaport: getCounter(owner), incrementCounter() (as a call, its new counter), and
      // getOrderStatus(hash): isValidated, isCancelled, totalFilled, totalSize.
      if (data.startsWith("0xf07ec373")) return answer(word(data.slice(34, 74) === ME_EVM.slice(2).toLowerCase() ? state.seaport.counter : 0n));
      if (data === "0x5b34b966" && state.seaport.probeFails) return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "internal error" } };
      if (data === "0x5b34b966") return answer(word(state.seaport.stuck ? state.seaport.counter : state.seaport.counter + (1n << 128n)));
      if (data.startsWith("0x46423aa7")) {
        const st = state.seaport.status[`0x${data.slice(10)}`] ?? {};
        return answer(`0x${[0n, st.cancelled ? 1n : 0n, st.filled ?? 0n, st.size ?? 0n].map((n) => n.toString(16).padStart(64, "0")).join("")}`);
      }
    }
    if (r.method === "eth_call" && data.startsWith("0x6bd76d24")) {
      // An Aave debt token's borrowAllowance(fromUser, toUser).
      const mine = data.slice(34, 74) === ME_EVM.slice(2).toLowerCase();
      return answer(word(mine ? (state.borrowAllowance[`${to.toLowerCase()} 0x${data.slice(98, 138)}`] ?? 0n) : 0n));
    }
    if (r.method === "eth_call" && data.startsWith("0xe985e9c5")) {
      // isApprovedForAll(owner, operator)
      const on = data.slice(34, 74) === ME_EVM.slice(2).toLowerCase() && state.nftOperatorOn[`${to.toLowerCase()} 0x${data.slice(98, 138)}`];
      return answer(word(on ? 1n : 0n));
    }
    if (r.method === "eth_call" && data.startsWith("0x00fdd58e")) {
      // ERC1155 balanceOf(owner, id)
      const mine = data.slice(34, 74) === ME_EVM.slice(2).toLowerCase();
      return answer(word(mine ? (state.erc1155[`${to.toLowerCase()} ${BigInt(`0x${data.slice(74)}`)}`] ?? 0n) : 0n));
    }
    if (r.method === "eth_call" && data.startsWith("0x081812fc")) {
      // getApproved(tokenId)
      const who = state.nftApproved[`${to.toLowerCase()} ${BigInt(`0x${data.slice(10)}`)}`];
      return answer(who ? `0x${who.slice(2).toLowerCase().padStart(64, "0")}` : word(0n));
    }
    if (r.method === "eth_call" && to.toLowerCase() === MESSAGE_TRANSMITTER.toLowerCase() && data.startsWith("0xfeb61724")) {
      return answer(word(state.usedNonces.has(`0x${data.slice(10)}`) ? 1n : 0n));
    }
    if (r.method === "eth_call" && to.toLowerCase() === BRIDGE_RECEIVER.toLowerCase()) {
      const g = state.gasDrop;
      const v = { "0x2806f1c2": g.wei, "0xba3c944e": g.fee, "0xa424e452": g.paused ? 1n : 0n }[data];
      if (v !== undefined) return answer(word(v));
    }
    const t = ERC20[to.toLowerCase()] ?? state.erc20Extra[to.toLowerCase()];
    if (r.method !== "eth_call" || !t) return { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
    if (data.startsWith("0xdd62ed3e")) {
      // allowance(owner, spender): ME's, by token and spender.
      const owner = `0x${data.slice(34, 74)}`;
      const spender = `0x${data.slice(98, 138)}`;
      const left = owner === ME_EVM.toLowerCase() ? (state.erc20Allowance[`${to.toLowerCase()} ${spender}`] ?? 0n) : 0n;
      return { jsonrpc: "2.0", id: r.id, result: `0x${left.toString(16).padStart(64, "0")}` };
    }
    if (data.startsWith("0x70a08231")) {
      state.evmBalanceCalls.push(to.toLowerCase());
      // ME holds `evm`; any other account, none.
      const mine = [ME_EVM, ...state.evmAlso].some((a) => data.slice(34).toLowerCase() === a.slice(2).toLowerCase());
      return { jsonrpc: "2.0", id: r.id, result: `0x${(mine ? (state.evm[to.toLowerCase()] ?? 0n) : 0n).toString(16)}` };
    }
    const result = data === "0x95d89b41" ? abiString(t.symbol) : data === "0x06fdde03" ? abiString(t.name) : `0x${t.decimals.toString(16).padStart(64, "0")}`;
    return { jsonrpc: "2.0", id: r.id, result };
  };
  const fetch = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    state.hosts.add(url.host);
    const p = url.pathname;
    if (init?.method === "POST" && url.host === "mainnet.base.org") {
      if (state.base.down) return new Response("down", { status: 503 });
      const body = JSON.parse(String(init.body)) as Rpc | Rpc[];
      return json(200, Array.isArray(body) ? body.map(baseRpc) : baseRpc(body));
    }
    // A chain to add: BNB Smart Chain's endpoint, and one that serves another chain.
    if (init?.method === "POST" && (url.host === "bnb-rpc.example" || url.host === "wrong-rpc.example")) {
      const body = JSON.parse(String(init.body)) as Rpc | Rpc[];
      const one = url.host === "bnb-rpc.example" ? bnbRpc : (r: Rpc) => ({ jsonrpc: "2.0", id: r.id, result: r.method === "eth_chainId" ? "0x1" : "0x10" });
      return json(200, Array.isArray(body) ? body.map(one) : one(body));
    }
    if (url.host === "chainlist.org" && p === "/rpcs.json") return state.directory ? json(200, state.directory) : new Response("down", { status: 503 });
    if (url.host === "raw.githubusercontent.com") {
      state.blocklists.asks++;
      if (state.blocklists.down) return new Response("down", { status: 503 });
      if (p === "/MetaMask/eth-phishing-detect/main/src/config.json") return json(200, { version: 2, tolerance: 1, fuzzylist: [], whitelist: state.blocklists.allow, blacklist: state.blocklists.metamask });
      if (p === "/chainapsis/phishing-block-list/main/block-list.txt") return new Response(state.blocklists.keplr.join("\n"));
    }
    // Derivative markets, and ME's trading accounts (`subDeposits`, `perpPositions`).
    if (p === "/injective/exchange/v2/derivative/markets") return json(200, { markets: [{ ...INJ_PERP_JSON, mark_price: state.perpMark }] });
    // Down on every LCD (cosmos.directory's paths carry a prefix).
    if (state.riskModesDown && p.includes("/exchange/v2/exchange/subaccount_risk_profile/")) return new Response("down", { status: 503 });
    if (p.startsWith("/injective/exchange/v2/exchange/subaccount_risk_profile/")) {
      const mode = state.riskModes[p.split("/").pop()!];
      if (mode) return json(200, { profile: { mode, reservation_policy: "RESERVATION_POLICY_UNSPECIFIED", credit_line_id: "" }, is_default: false });
    }
    if (p === "/injective/exchange/v2/exchange/subaccountDeposits") {
      const id = url.searchParams.get("subaccount_id") ?? "";
      const nonce = id.slice(2, 42) === ME_EVM.slice(2).toLowerCase() ? parseInt(id.slice(42), 16) : -1;
      // Chain decimals of base units, as the chain gives them.
      const dec = (v: bigint) => `${v}.000000000000000000`;
      return json(200, { deposits: Object.fromEntries(Object.entries(state.subDeposits[nonce] ?? {}).map(([denom, d]) => [denom, { available_balance: dec(d.available), total_balance: dec(d.total) }])) });
    }
    const subPositions = /^\/injective\/exchange\/v2\/subaccount_positions\/(0x[0-9a-f]{64})$/.exec(p)?.[1];
    if (subPositions) {
      const nonce = subPositions.slice(2, 42) === ME_EVM.slice(2).toLowerCase() ? parseInt(subPositions.slice(42), 16) : -1;
      return json(200, { state: (state.perpPositions[nonce] ?? []).map(({ market_id, ...position }) => ({ market_id, subaccount_id: subPositions, position })) });
    }
    // Each account's order counts by market, from the orders listed above (a spot market's
    // too, which the list across markets leaves out).
    const metadata = /^\/injective\/exchange\/v2\/order_metadata\/(0x[0-9a-f]{64})$/.exec(p);
    if (metadata) {
      const sub = metadata[1]!;
      const nonce = sub.slice(2, 42) === ME_EVM.slice(2).toLowerCase() ? parseInt(sub.slice(42), 16) : -1;
      const resting = state.perpOrders[nonce]?.length ?? 0;
      const waiting = state.perpTriggers[nonce]?.length ?? 0;
      const counts = (limit: number, conditional: number) => ({ vanilla_limit_order_count: limit, reduce_only_limit_order_count: 0, vanilla_conditional_order_count: 0, reduce_only_conditional_order_count: conditional });
      const list = resting + waiting > 0 ? [{ metadata: counts(resting, waiting), market_id: INJ_PERP, isBuy: true }, { metadata: counts(1, 0), market_id: `0x${"ee".repeat(32)}`, isBuy: false }] : [];
      return json(200, { metadata: list });
    }
    const subTriggers = /^\/injective\/exchange\/v2\/derivative\/orders\/conditional\/(0x[0-9a-f]{64})\/(0x[0-9a-f]{64})$/.exec(p);
    if (subTriggers) {
      const [, market, sub] = subTriggers;
      const nonce = sub!.slice(2, 42) === ME_EVM.slice(2).toLowerCase() ? parseInt(sub!.slice(42), 16) : -1;
      return json(200, { orders: market === INJ_PERP ? (state.perpTriggers[nonce] ?? []) : [] });
    }
    const subOrders = /^\/injective\/exchange\/v2\/derivative\/orders\/(0x[0-9a-f]{64})\/(0x[0-9a-f]{64})$/.exec(p);
    if (subOrders) {
      const [, market, sub] = subOrders;
      const nonce = sub!.slice(2, 42) === ME_EVM.slice(2).toLowerCase() ? parseInt(sub!.slice(42), 16) : -1;
      return json(200, { orders: market === INJ_PERP ? (state.perpOrders[nonce] ?? []) : [] });
    }
    // One market at a time, as a site's review reads them: INJ/USDC PERP, and INJ/USDT with
    // 5.9 bid and 6.1 ask.
    if (p === `/injective/exchange/v2/derivative/markets/${INJ_PERP}`) {
      state.marketReads.push(p);
      if (state.perpMarketDown) return json(500, { code: 13, message: "internal error" });
      return json(200, { market: { ...INJ_PERP_JSON, mark_price: state.perpMark } });
    }
    if (p === `/injective/exchange/v2/derivative/markets/${INJ_FUTURE}`) {
      state.marketReads.push(p);
      return json(200, { market: { ...INJ_PERP_JSON, market: { ...INJ_PERP_JSON.market, ticker: "INJ/USDC 26DEC", market_id: INJ_FUTURE, isPerpetual: false } } });
    }
    if (p === `/injective/exchange/v2/spot/full_market/${INJ_USDT_MARKET}`) {
      state.marketReads.push(p);
      const market = { ticker: "INJ/USDT", base_denom: "inj", quote_denom: USDT, market_id: INJ_USDT_MARKET, taker_fee_rate: "0.001000000000000000", base_decimals: 18, quote_decimals: 6 };
      return json(200, { market: { market, mid_price_and_tob: { best_buy_price: "5.900000000000000000", best_sell_price: "6.100000000000000000" } } });
    }
    // A spot market: INJ/USDT (run-6, the swap precompile's sales).
    if (p === `/injective/exchange/v2/spot/markets/${INJ_USDT_MARKET}`) return json(200, { market: { ticker: "INJ/USDT", base_denom: "inj", quote_denom: USDT, market_id: INJ_USDT_MARKET } });
    if (url.host === "sentry.exchange.grpc-web.injective.network" && p === "/api/exchange/derivative/v2/trades") {
      const ids = url.searchParams.getAll("subaccountIds");
      const types = url.searchParams.getAll("executionTypes").join(",") || null;
      const since = url.searchParams.get("startTime");
      state.tradeAsks.push({ subaccountIds: ids, skip: url.searchParams.get("skip"), limit: url.searchParams.get("limit"), startTime: since, executionTypes: types });
      if (state.indexerDown) return new Response("down", { status: 503 });
      const skip = Number(url.searchParams.get("skip") ?? 0);
      const size = Number(url.searchParams.get("limit") ?? 100);
      const all = state.perpTrades.filter((t) => ids.includes(String(t["subaccountId"])) && (!types || types.split(",").includes(String(t["tradeExecutionType"]))) && (!since || Number(t["executedAt"]) >= Number(since)));
      const page = state.indexerOverfull ? all : all.slice(skip, skip + size);
      // As the indexer answers: no `trades` key at all when none match.
      return json(200, { ...(page.length > 0 ? { trades: page } : {}), paging: { total: all.length, from: skip + 1, to: Math.min(all.length, skip + size) } });
    }
    if (url.host === "icons.llamao.fi") {
      state.logos.push(p);
      return p === "/icons/chains/rsz_binance.jpg" ? new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } }) : new Response("no", { status: 404 });
    }
    // Prices: Jupiter for Solana's tokens, DefiLlama for the EVM chains' (Base's here).
    if (url.host === "lite-api.jup.ag" && p === "/price/v3") {
      state.priceAsks.push(url.toString());
      const known: Record<string, number> = { So11111111111111111111111111111111111111112: 150, [SOL_USDC]: 0.9999 };
      return json(200, Object.fromEntries((url.searchParams.get("ids") ?? "").split(",").filter((m) => known[m]).map((m) => [m, { usdPrice: known[m], decimals: 6 }])));
    }
    if (url.host === "coins.llama.fi" && p.startsWith("/percentage/")) {
      state.priceAsks.push(url.toString());
      return json(200, { coins: { "injective:0x0000000000000000000000000000000000000000": 7, "ethereum:0x0000000000000000000000000000000000000000": -2.5 } });
    }
    if (url.host === "coins.llama.fi" && p.startsWith("/prices/current/")) {
      state.priceAsks.push(url.toString());
      const known: Record<string, number> = { [`base:${BASE_USDC}`.toLowerCase()]: 0.9998, "base:0x0000000000000000000000000000000000000000": 3000, "binance:0x0000000000000000000000000000000000000000": 600, "ethereum:0x0000000000000000000000000000000000000000": 3000 };
      const keys = decodeURIComponent(p.slice("/prices/current/".length)).split(",");
      return json(200, { coins: Object.fromEntries(keys.filter((k) => known[k.toLowerCase()]).map((k) => [k, { price: known[k.toLowerCase()], symbol: "?", confidence: 0.99 }])) });
    }
    // An Etherscan-style index for Base, at the address a test sets in Settings.
    if (url.host === "base-index.example" && p === "/api") {
      const list = url.searchParams.get("action") === "tokentx" ? state.base.index.transfers : state.base.index.txs;
      return json(200, { status: list.length ? "1" : "0", message: list.length ? "OK" : "No transactions found", result: list.map((hash, i) => ({ hash, blockNumber: String(5000 - i) })) });
    }
    // The other EVM chains' endpoints (all but Base's first): down.
    if (init?.method === "POST" && OTHER_EVM_HOSTS.has(url.host)) return new Response("down", { status: 503 });
    if (init?.method === "POST" && p === "/" && url.host !== "solana-rpc.publicnode.com") {
      // EVM JSON-RPC.
      if (state.evmDown) return new Response("down", { status: 503 });
      const body = JSON.parse(String(init.body)) as Rpc | Rpc[];
      const calls = Array.isArray(body) ? body : [body];
      if (calls.some((c) => state.erc20Refused.has(String(c.params?.[0]?.to ?? "").toLowerCase()))) return new Response("rate limited", { status: 429 });
      return json(200, Array.isArray(body) ? body.map(rpc) : rpc(body));
    }
    if (p.endsWith("/node_info")) return json(200, { default_node_info: { network: state.testnetLcd && url.host.includes("testnet") ? "injective-888" : "injective-1" } });
    const other = /^\/cosmos\/auth\/v1beta1\/accounts\/(inj1[a-z0-9]+)$/.exec(p)?.[1];
    if (other && other !== ME && state.funded.has(other)) {
      return json(200, { account: { "@type": "/injective.types.v1beta1.EthAccount", base_account: { address: other, pub_key: null, account_number: "7", sequence: "0" } } });
    }
    if (p === `/cosmos/auth/v1beta1/accounts/${ME}`) {
      return state.account
        ? json(200, { account: { "@type": "/injective.types.v1beta1.EthAccount", base_account: { address: ME, pub_key: null, account_number: "1680321", sequence: "2" } } })
        : json(404, { code: 5, message: `account ${ME} not found`, details: [] });
    }
    if (p.startsWith("/cosmos/bank/v1beta1/spendable_balances/")) {
      // ME holds `balances`; any other account, nothing.
      const who = p.split("/").pop()!;
      state.balanceAsked.push(who);
      const list =
        who === ME
          ? Object.entries(state.balances).map(([denom, a]) => ({ denom, amount: a.toString() }))
          : (state.otherBalances[who] ?? (state.funded.has(who) ? [{ denom: "inj", amount: (5n * INJ).toString() }] : []));
      return json(200, { balances: list, pagination: { next_key: null } });
    }
    if (p === "/injective/txfees/v1beta1/cur_eip_base_fee") return json(200, { base_fee: { base_fee: "160000000.000000000000000000" } });
    if (p === "/injective/erc20/v1beta1/all_token_pairs") {
      state.pairCalls++;
      return json(200, {
        token_pairs: [
          { bank_denom: USDT, erc20_address: "0x88f7F2b685F9692caf8c478f5BADF09eE9B1Cc13" },
          { bank_denom: CW_BANK, erc20_address: CW_PAIR },
          ...state.pairsExtra,
        ],
        pagination: null,
      });
    }
    const smart = /^\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/smart\/([^/]+)$/.exec(p);
    if (smart) {
      const nft = state.cw721[smart[1]!];
      const asked = JSON.parse(atob(decodeURIComponent(smart[2]!))) as { tokens?: { owner?: string } };
      if (asked.tokens?.owner) state.cw721Asked.push(smart[1]!);
      if (state.cw721Down.includes(smart[1]!)) return json(500, { code: 2, message: "query wasm contract failed: out of gas", details: [] });
      const ownerOf = (asked as { owner_of?: { token_id: string } }).owner_of;
      const owners = state.positionOwners[smart[1]!];
      if (owners && ownerOf) {
        const owner = owners[ownerOf.token_id];
        return owner ? json(200, { data: { owner, approvals: [] } }) : json(500, { code: 2, message: "query wasm contract failed: token not found", details: [] });
      }
      if (!nft && asked.tokens?.owner && !CW20[smart[1]!]) return json(200, { data: { tokens: [] } });
      if (nft) {
        const q = JSON.parse(atob(decodeURIComponent(smart[2]!))) as { tokens?: { owner: string }; all_operators?: { owner: string }; approvals?: { token_id: string } };
        const approval = (spender: string) => ({ spender, expires: { never: {} } });
        if (q.tokens) return json(200, { data: { tokens: q.tokens.owner === ME ? nft.tokens : [] } });
        if (q.all_operators) return json(200, { data: { operators: q.all_operators.owner === ME ? nft.operators.map(approval) : [] } });
        if (q.approvals) return json(200, { data: { approvals: (nft.approvals[q.approvals.token_id] ?? []).map(approval) } });
        return json(500, { code: 2, message: "query wasm contract failed: unknown variant", details: [] });
      }
      // CW20 queries as wasmd answers them; any other contract refuses.
      const t = CW20[smart[1]!];
      const q = JSON.parse(atob(decodeURIComponent(smart[2]!))) as { balance?: { address: string }; token_info?: object; all_allowances?: { owner: string } };
      if (t && q.all_allowances) {
        const list = q.all_allowances.owner === ME ? (state.cw20Allowances[smart[1]!] ?? []) : [];
        return json(200, { data: { allowances: list.map((a) => ({ ...a, expires: { never: {} } })) } });
      }
      if (!t) return json(500, { code: 2, message: "query wasm contract failed: Error parsing into type", details: [] });
      if (q.token_info) return json(200, { data: { ...t, total_supply: "1000000000000000000000000000" } });
      if (q.balance) {
        state.cw20Calls.push(smart[1]!);
        // ME holds `cw20`; any other account, none.
        return json(200, { data: { balance: (q.balance.address === ME ? (state.cw20[smart[1]!] ?? 0n) : 0n).toString() } });
      }
      return json(500, { code: 2, message: "unknown variant", details: [] });
    }
    if (url.host === "blockscout.injective.network" && p === "/api") {
      state.blockscoutCalls.push(url.search);
      if (state.blockscout === "down") return new Response("<html>502</html>", { status: 502 });
      if (url.searchParams.get("action") === "getLogs") {
        const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
        const mine = url.searchParams.get("topic1") === pad(ME_EVM);
        const topic0 = url.searchParams.get("topic0");
        const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
        const FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
        const P2 = "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b";
        const BORROW = "0xda919360433220e13b51e8c211e490d148e61a3bd53de8c097194e458b97f3e1";
        const logs = !mine
          ? []
          : topic0 === APPROVAL
            ? [
                ...state.approvalLogs.map((l) => ({ address: l.token, topics: [APPROVAL, pad(ME_EVM), pad(l.spender), null], data: `0x${"f".repeat(64)}` })),
                ...state.nftApprovalLogs.map((l) => ({ address: l.collection, topics: [APPROVAL, pad(ME_EVM), pad(l.approved), `0x${BigInt(l.tokenId).toString(16).padStart(64, "0")}`], data: "0x" })),
              ]
            : topic0 === FOR_ALL
              ? state.operatorLogs.map((l) => ({ address: l.collection, topics: [FOR_ALL, pad(ME_EVM), pad(l.operator)], data: pad("0x01") }))
              : topic0 === P2
                ? state.permit2Logs.map((l) => ({ address: PERMIT2, topics: [P2, pad(ME_EVM), pad(l.token), pad(l.spender)], data: "0x" }))
                : topic0 === BORROW
                  ? state.borrowLogs.map((l) => ({ address: l.token, topics: [BORROW, pad(ME_EVM), pad(l.delegatee), pad(USDT_ERC20)], data: pad("0x05") }))
                  : [];
        return json(200, logs.length ? { message: "OK", result: logs, status: "1" } : { message: "No logs found", result: [], status: "0" });
      }
      const rows = state.blockscout.map((t) => ({ blockNumber: String(t.blockNumber), hash: t.hash, from: THEM_EVM.toLowerCase(), to: ME_EVM.toLowerCase(), value: "1" }));
      return json(200, rows.length ? { message: "OK", result: rows, status: "1" } : { message: "No token transfers found", result: [], status: "0" });
    }
    if (url.host === "iris-api.circle.com") {
      state.irisAsks.push({ path: `${p}${url.search}`, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      if (state.irisDown) return new Response("down", { status: 503 });
      // Circle's fees as of 2026-11-10's shape, for any route: Fast costs 1 bp; Standard is
      // free; Circle's delivery (forwarding) is a flat fee per destination (Solana's more, and
      // more again when it opens the recipient's USDC account).
      const fees = /^\/v2\/burn\/USDC\/fees\/(\d+)\/(\d+)$/.exec(p);
      if (fees) {
        const setup = url.searchParams.get("includeRecipientSetup") === "true";
        const fwd = fees[2] === "5" ? (setup ? 290_000 : 130_000) : 54_000;
        const forwardFee = url.searchParams.get("forward") === "true" ? { forwardFee: { low: fwd - 4000, med: fwd, high: fwd + 6000 } } : {};
        return json(200, [
          { finalityThreshold: 1000, minimumFee: 1, ...forwardFee },
          { finalityThreshold: 2000, minimumFee: 0, ...forwardFee },
        ]);
      }
      if (/^\/v2\/messages\/\d+$/.test(p)) {
        const m = state.iris[url.searchParams.get("transactionHash") ?? ""];
        return m ? json(200, { messages: m }) : json(404, { error: "Message not found" });
      }
      return json(404, { error: "not found" });
    }
    if (url.host === "solana-rpc.publicnode.com" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] };
      const sol = state.solana;
      if (sol.down) return json(503, "down");
      const ok = (result: unknown) => json(200, { jsonrpc: "2.0", id: body.id, result });
      const ctx = { context: { slot: 400_000_000 } };
      const tokenAccount = (owner: string, mint: string, amount: bigint) => ({
        owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        lamports: 2039280,
        data: { parsed: { type: "account", info: { mint, owner, tokenAmount: { amount: amount.toString(), decimals: 6 } } }, program: "spl-token", space: 165 },
      });
      /** An account as base64 `getMultipleAccounts` gives it: the account's own (less `spent`),
       *  and its USDC account. */
      const rawSolana = (a: string, spent: bigint) => {
        if (a === ME_SOL) return { lamports: Number(sol.lamports - spent), owner: "11111111111111111111111111111111", data: ["", "base64"], executable: false, rentEpoch: 0, space: 0 };
        if (sol.accounts[a] !== undefined) return sol.accounts[a];
        if (a !== ME_SOL_USDC || sol.usdc === 0n) return null;
        const data = new Uint8Array(165);
        data.set(base58Decode(SOL_USDC), 0);
        data.set(base58Decode(ME_SOL), 32);
        new DataView(data.buffer).setBigUint64(64, sol.usdc, true);
        return { lamports: 2039280, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: [Buffer.from(data).toString("base64"), "base64"], executable: false, rentEpoch: 0, space: 165 };
      };
      switch (body.method) {
        case "getGenesisHash":
          return ok(SOLANA_GENESIS);
        case "getAccountInfo": {
          const a = state.solanaAccounts[body.params[0] as string];
          return ok({ ...ctx, value: a ? { owner: a.owner, lamports: 2039280, data: ["", "base64"], executable: false, rentEpoch: 0, space: 165 } : null });
        }
        case "getBalance":
          return ok({ ...ctx, value: body.params[0] === ME_SOL ? Number(sol.lamports) : 0 });
        case "getTokenAccountsByOwner":
          // As publicnode: refused.
          return ok_err(body.id, -32602, "Request blocked");
        case "getMultipleAccounts":
          if (sol.refuseReadOf && (body.params[0] as string[]).includes(sol.refuseReadOf)) return json(200, { jsonrpc: "2.0", id: body.id, error: { code: -32010, message: "excluded from account secondary indexes" } });
          if ((body.params[1] as { encoding?: string } | undefined)?.encoding === "base64") return ok({ ...ctx, value: (body.params[0] as string[]).map((a) => rawSolana(a, 0n)) });
          return ok({ ...ctx, value: (body.params[0] as string[]).map((a) => (a === ME_SOL_USDC && sol.usdc > 0n ? tokenAccount(ME_SOL, SOL_USDC, sol.usdc) : null)) });
        case "getLatestBlockhash":
          return ok({ ...ctx, value: { blockhash: "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw", lastValidBlockHeight: sol.height + 150 } });
        case "isBlockhashValid":
          return ok({ ...ctx, value: sol.blockhashes.has(body.params[0] as string) });
        case "getBlockHeight":
          return ok(sol.height);
        case "getRecentPrioritizationFees":
          return ok([{ slot: 1, prioritizationFee: 0 }, { slot: 2, prioritizationFee: 5000 }]);
        case "getMinimumBalanceForRentExemption":
          return ok(2039280);
        case "simulateTransaction": {
          const watch = (body.params[1] as { accounts?: { addresses: string[] } }).accounts?.addresses;
          const afterOf = (a: string) => (sol.simulateAfter ? sol.simulateAfter(a, rawSolana(a, sol.simulateSpend)) : rawSolana(a, sol.simulateSpend));
          const after = watch && !sol.simulateErr ? { accounts: watch.map(afterOf) } : {};
          return ok({ ...ctx, value: { err: sol.simulateErr, logs: sol.simulateErr ? ["Program log: Error: insufficient funds"] : [], unitsConsumed: 30_000, ...after } });
        }
        case "sendTransaction": {
          const wire = Buffer.from(body.params[0] as string, "base64");
          const n = wire[0]!;
          const message = wire.subarray(1 + 64 * n);
          const keys = message[0] & 0x80 ? message.subarray(5) : message.subarray(4);
          for (let i = 0; i < n; i++) {
            const sig = wire.subarray(1 + 64 * i, 1 + 64 * (i + 1));
            assert.ok(ed25519.verify(sig, message, keys.subarray(32 * i, 32 * (i + 1))), `signature ${i} of a Solana transaction`);
          }
          sol.sent.push(body.params[0] as string);
          const signature = bs58(wire.subarray(1, 65));
          sol.landed[signature] ??= true;
          return ok(signature);
        }
        case "getSignatureStatuses":
          return ok({
            ...ctx,
            value: (body.params[0] as string[]).map((s) => (sol.landed[s] ? { slot: 400_000_000, confirmations: null, err: null, confirmationStatus: "confirmed" } : null)),
          });
        case "getSignaturesForAddress":
          return ok(body.params[0] === ME_SOL ? sol.history.map((h) => ({ signature: h.signature, slot: h.slot, blockTime: 1_794_249_151, err: null, confirmationStatus: "finalized" })) : []);
        case "getTransaction":
          return ok(sol.history.find((h) => h.signature === body.params[0])?.tx ?? null);
        default:
          state.unhandled.push(`solana ${body.method}`);
          return ok_err(body.id, -32601, "Method not found");
      }
    }
    if (url.host === "evm-api.choice.exchange" && p === "/route") {
      state.routeAsks.push(url.searchParams);
      const r = state.routes[`${url.searchParams.get("tokenIn")?.toLowerCase()} ${url.searchParams.get("tokenOut")?.toLowerCase()} ${url.searchParams.get("amountIn")}`];
      return r ? json(200, r) : json(404, { error: "no route" });
    }
    // Each venue's past day (host/spot.ts): INJ trades in an EVM pool (as wINJ), on the
    // orderbook and in a CosmWasm pool; USDT in the orderbook market and an EVM pool.
    if (url.host === "evm-api.choice.exchange" && ["/tokens", "/markets", "/wasm-pools", "/pumex-pools"].includes(p) && !(p === "/markets" && url.searchParams.get("kind") !== "spot")) {
      state.spotAsks.push(p);
      if (state.pricesDown) return new Response("down", { status: 503 });
      if (p === "/tokens") {
        return json(200, {
          items: [
            { address: "0x0000000088827d2d103ee2d9a6b781773ae03ffb", bankDenom: "inj", stats: { "24h": { volumeUsd: 1000, priceChangePct: 3 } } },
            { address: "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13", bankDenom: USDT, stats: { "24h": { volumeUsd: 400, priceChangePct: null } } },
            { address: LUMA, bankDenom: `erc20:${LUMA}`, stats: { "24h": { volumeUsd: 50, priceChangePct: -12.5 } } },
          ],
        });
      }
      if (p === "/markets") return json(200, { items: [{ base: { assetId: "inj" }, quote: { assetId: USDT }, day: { volumeUsd: 200 } }] });
      if (p === "/wasm-pools") return json(200, { items: [{ assets: [{ assetId: "inj" }, { assetId: "inj1junkjunkjunk" }], day: { volumeUsd: 30 } }] });
      return json(200, { items: [] });
    }
    if (url.host === "evm-api.choice.exchange" && p === "/prices") {
      state.priceCalls++;
      if (state.pricesDown) return new Response("down", { status: 503 });
      return json(200, {
        observedAt: "2026-11-08T11:30:00.000Z",
        prices: [
          { address: "0x0000000000000000000000000000000000000000", symbol: "INJ", priceUsd: "8", source: "oracle" },
          { address: "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13", symbol: "USDT", priceUsd: "1", source: "oracle" },
          { address: LUMA, symbol: "LUMA", priceUsd: "0.002", source: "pool" },
          { address: CW_PAIR, symbol: "SHROOM", priceUsd: "0.5", source: "wasm" },
          ...state.choiceExtra,
        ],
      });
    }
    if (p === "/cosmos/bank/v1beta1/denoms_metadata_by_query_string") {
      state.metadataCalls++;
      const denom = url.searchParams.get("denom");
      if (denom === SCAM) return json(200, { metadata: { base: SCAM, display: "USDT", symbol: "USDT", name: "Tether USD", decimals: 6, denom_units: [] } });
      const m = denom ? state.metadataExtra[denom] : undefined;
      if (m) return json(200, { metadata: { base: denom, display: m.symbol, symbol: m.symbol, name: m.name, decimals: m.decimals, denom_units: [] } });
      return json(404, { code: 5, message: "client metadata for denom", details: [] });
    }
    if (p === "/cosmos/staking/v1beta1/validators") {
      return json(200, { validators: [{ ...validatorJson(VAL_B, "Bravo", 900n * INJ), consensus_pubkey: { "@type": "/cosmos.crypto.ed25519.PubKey", key: "Z78utMFhMjee0HZVQSjfmHOYFXTrGhIXVVBJKzTU+ic=" } }, validatorJson(VAL_A, "Alpha", 100n * INJ)], pagination: { next_key: null } });
    }
    if (p === `/cosmos/staking/v1beta1/validators/${VAL_JAILED}`) return json(200, { validator: validatorJson(VAL_JAILED, "Jailed", 5n * INJ, true) });
    // Bravo's uptime is on record; Alpha's isn't.
    if (p === "/cosmos/slashing/v1beta1/params") return json(200, { params: { signed_blocks_window: "100000" } });
    if (p === "/cosmos/slashing/v1beta1/signing_infos") {
      if (state.slashingDown) return json(501, { code: 12, message: "Not Implemented", details: [] });
      return json(200, { info: [{ address: "injvalcons16rq58g3h562knnruajcd4sh2jhugkf4nd7gcad", index_offset: "62625663", missed_blocks_counter: "110" }], pagination: { next_key: null } });
    }
    if (p === "/cosmos/staking/v1beta1/params") return json(200, { params: { unbonding_time: "1814400s", bond_denom: "inj" } });
    if (p === "/cosmos/gov/v1/proposals") {
      const voting = url.searchParams.get("proposal_status") === "PROPOSAL_STATUS_VOTING_PERIOD";
      return json(200, { proposals: state.gov.proposals.filter((x) => !voting || x.status === "PROPOSAL_STATUS_VOTING_PERIOD"), pagination: { next_key: null } });
    }
    const govOne = /^\/cosmos\/gov\/v1\/proposals\/([0-9]+)(\/tally|\/votes\/(inj1[0-9a-z]+))?$/.exec(p);
    if (govOne) {
      const [, id, part, voter] = govOne;
      const prop = state.gov.proposals.find((x) => x.id === id);
      if (!prop) return json(404, { code: 5, message: `proposal ${id} doesn't exist: key not found`, details: [] });
      if (part === "/tally") return json(200, { tally: state.gov.tallies[id!] ?? prop.final_tally_result });
      if (voter) {
        const v = state.gov.votes[`${id} ${voter}`];
        return v ? json(200, { vote: { proposal_id: id, voter, options: [{ option: v, weight: "1.000000000000000000" }], metadata: "" } }) : json(404, { code: 5, message: `voter: ${voter} not found for proposal: ${id}`, details: [] });
      }
      return json(200, { proposal: prop });
    }
    if (p === "/cosmos/staking/v1beta1/pool") return json(200, { pool: { bonded_tokens: state.gov.bonded, not_bonded_tokens: "0" } });
    const stakingOf = /^\/cosmos\/(?:staking\/v1beta1\/delegations|staking\/v1beta1\/delegators|distribution\/v1beta1\/delegators)\/(inj1[0-9a-z]+)/.exec(p)?.[1];
    if (stakingOf && stakingOf !== ME) {
      // Anyone else has nothing staked.
      return json(200, { delegation_responses: [], unbonding_responses: [], rewards: [], total: [], withdraw_address: stakingOf });
    }
    if (p === `/cosmos/authz/v1beta1/grants/granter/${ME}`) return json(200, { grants: state.grants.map((g) => ({ granter: ME, ...g })), pagination: { next_key: null } });
    if (p.startsWith("/cosmos/authz/v1beta1/grants/granter/")) return json(200, { grants: [], pagination: { next_key: null } });
    if (p.startsWith("/cosmos/feegrant/v1beta1/issued/")) {
      const granter = p.split("/").pop()!;
      const list = granter === ME ? state.feeGrants : (state.issuedBy[granter] ?? []);
      return json(200, { allowances: list.map((g) => ({ granter, ...g })), pagination: { next_key: null } });
    }
    if (p === `/cosmos/distribution/v1beta1/delegators/${ME}/withdraw_address`) return json(200, { withdraw_address: state.rewardsTo ?? ME });
    if (p === `/cosmos/staking/v1beta1/delegations/${ME}`) {
      return json(200, {
        delegation_responses: Object.entries(state.delegations).map(([v, a]) => ({
          delegation: { delegator_address: ME, validator_address: v, shares: `${a}.000000000000000000` },
          balance: { denom: "inj", amount: a.toString() },
        })),
      });
    }
    if (p === `/cosmos/staking/v1beta1/delegators/${ME}/unbonding_delegations`) {
      return json(200, {
        unbonding_responses: state.unbonding.map((u) => ({
          delegator_address: ME,
          validator_address: u.validator,
          entries: [{ creation_height: String(u.height), completion_time: u.completes, initial_balance: u.amount.toString(), balance: u.amount.toString() }],
        })),
      });
    }
    if (p === `/cosmos/distribution/v1beta1/delegators/${ME}/rewards`) {
      return json(200, { rewards: Object.entries(state.rewards).map(([v, a]) => ({ validator_address: v, reward: [{ denom: "inj", amount: a }] })), total: [] });
    }
    if (p === "/cosmos/tx/v1beta1/simulate") {
      state.simulations++;
      // A bank send's events, as mainnet's simulate returns them: the fee, then the send.
      const { tx_bytes } = JSON.parse(String(init?.body)) as { tx_bytes: string };
      const raw = Buffer.from(tx_bytes, "base64").toString("latin1");
      const refused = state.simulateRefuses.find((x) => raw.includes(x)) ?? state.simulateRefusesTogether.find((set) => set.every((x) => raw.includes(x)))?.join(" with ");
      if (refused) return json(400, { code: 3, message: `failed to execute message; message index: 0: ${refused} sends are disabled: unauthorized`, details: [] });
      const extraGas = Object.entries(state.simulateGas).reduce((g, [x, n]) => (raw.includes(x) ? g + BigInt(n) : g), 0n);
      const sendsTo = raw.includes(THEM);
      const events = [
        ...moved(ME, FEE_COLLECTOR, "16000000000000inj"),
        { type: "tx", attributes: attrs({ fee: "16000000000000inj", fee_payer: ME }) },
        ...(sendsTo ? moved(ME, THEM, "1000000000000000000inj") : []),
      ];
      return json(200, { gas_info: { gas_wanted: "150000000", gas_used: (BigInt(opts.gasUsed ?? "82771") + extraGas).toString() }, result: { data: "", log: "", events } });
    }
    if (p === "/cosmos/tx/v1beta1/txs" && init?.method === "POST") {
      const { tx_bytes, mode } = JSON.parse(String(init.body)) as { tx_bytes: string; mode: string };
      assert.equal(mode, "BROADCAST_MODE_SYNC");
      state.broadcasts.push(tx_bytes);
      const hash = createHash("sha256").update(Buffer.from(tx_bytes, "base64")).digest("hex").toUpperCase();
      return json(200, { tx_response: { txhash: hash, code: 0, raw_log: "" } });
    }
    if (p === "/cosmos/tx/v1beta1/txs") {
      // The tx index: what ME signed, and what it received.
      const q = url.searchParams.get("query") ?? "";
      if (url.searchParams.get("page") !== "1") {
        return json(500, { code: 13, message: "failed to search for txs: page should be within [1, 1] range, given 2", details: [] });
      }
      const lookup = /^tx\.height=([0-9]+) AND message\.action='(\/injective\.exchange\.v2\.(?:MsgLiquidatePosition|MsgBatchLiquidatePositions))'$/.exec(q);
      if (lookup) {
        const [, block, action] = lookup as unknown as [string, string, string];
        const batch = action.endsWith("MsgBatchLiquidatePositions");
        state.blockLookups.push(batch ? `${block} batch` : block);
        lookupsOut++;
        state.blockLookupsAtOnce = Math.max(state.blockLookupsAtOnce, lookupsOut);
        await new Promise((r) => setTimeout(r, 2));
        lookupsOut--;
        if (state.blockLookupsDown) return json(500, { code: 2, message: "index unavailable" });
        // Every transaction at that height, whatever the message asked for: the wallet checks.
        const list = (state.blockTxs[block] ?? []).slice(0, Number(url.searchParams.get("limit") ?? 100));
        return json(200, { tx_responses: list, total: String(list.length) });
      }
      const byHash = /^ethereum_tx\.ethereumTxHash='(0x[0-9a-f]{64})'$/.exec(q);
      if (byHash) {
        state.evmLookups.push(byHash[1]!);
        const t = state.byEvmHash[byHash[1]!];
        return json(200, { tx_responses: t ? [t] : [], total: t ? "1" : "0" });
      }
      // The signed list goes on for pages; the received one fits in this page.
      if (q === `message.sender='${ME}'`) return json(200, { tx_responses: [...SIGNED, ...state.signedEvm], total: "120" });
      if (q === `coin_received.receiver='${ME}'`) return json(200, { tx_responses: [...state.receivedTxs, ...RECEIVED], total: String(2 + state.receivedTxs.length) });
      if (q === `coin_spent.spender='${ME}'`) return json(200, { tx_responses: state.spentTxs, total: String(state.spentTxs.length) });
      if (q === `wasm.to='${ME}'`) return json(200, { tx_responses: state.cw20In, total: String(state.cw20In.length) });
      const to = /^coin_received\.receiver='(inj1[0-9a-z]+)'$/.exec(q)?.[1];
      if (to && state.otherReceived[to]) return json(200, { tx_responses: state.otherReceived[to], total: String(state.otherReceived[to].length) });
      if (to) {
        state.depositChecks.push(to);
        if (state.depositsDown.includes(to)) return json(500, { code: 2, message: "index unavailable" });
        const list = state.deposits[to] ?? [];
        return json(200, { tx_responses: list, total: String(list.length) });
      }
      return json(200, { tx_responses: [], total: "0" });
    }
    if (p.startsWith("/cosmos/tx/v1beta1/txs/")) {
      // A broadcast is in a block at once: a bank send of 1 INJ from ME to THEM, as the
      // index has it.
      const hash = p.split("/").pop()!;
      const sent = state.broadcasts.find((b) => createHash("sha256").update(Buffer.from(b, "base64")).digest("hex").toUpperCase() === hash);
      const hooked = sent !== undefined && state.deliveryRefuses.some((dn) => Buffer.from(sent, "base64").includes(Buffer.from(dn)));
      return sent !== undefined
        ? json(200, { tx_response: { ...sentTx(190861703, hash), raw_log: "", ...(state.txFail ?? {}), ...(hooked ? { code: 5, raw_log: "send blocked by the denom's permissions hook" } : {}) } })
        : json(404, { code: 5, message: `tx not found: ${hash}`, details: [] });
    }
    state.unhandled.push(`${init?.method ?? "GET"} ${url.host}${p}`);
    return json(501, { code: 12, message: "Not Implemented", details: [] });
  };
  return { state, fetch };
}

const ok_err = (id: number, code: number, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status: 200 });

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A 32-byte Solana address's bytes. */
/** A legacy SOL transfer from the account, as a site would build it: unsigned. */
export function solTransfer(lamports: bigint): Uint8Array {
  const data = new Uint8Array(12);
  new DataView(data.buffer).setUint32(0, 2, true);
  new DataView(data.buffer).setBigUint64(4, lamports, true);
  const keys = [ME_SOL, THEM_SOL, "11111111111111111111111111111111"].map(base58Decode);
  const message = Uint8Array.from([1, 0, 1, 3, ...keys.flatMap((k) => [...k]), ...new Uint8Array(32).fill(9), 1, 2, 2, 0, 1, 12, ...data]);
  return Uint8Array.from([1, ...new Uint8Array(64), ...message]);
}
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const hex = n.toString(16).padStart(64, "0");
  return Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16));
}
export function bs58(b: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(b).toString("hex") || "0"}`);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)]! + out;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** A bank send of 1 INJ from ME to THEM, as the index has it, at `height`, now. */
export function sentTx(height: number, hash = height.toString(16).padStart(64, "0").toUpperCase()) {
  const fee = "16000000000000inj";
  return {
    txhash: hash,
    height: String(height),
    timestamp: new Date().toISOString(),
    code: 0,
    tx: {
      body: { messages: [{ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: ME, to_address: THEM, amount: [{ denom: "inj", amount: INJ.toString() }] }], memo: "" },
      auth_info: { fee: { amount: [{ denom: "inj", amount: "16000000000000" }], gas_limit: "100000" } },
    },
    events: [
      ...moved(ME, FEE_COLLECTOR, fee),
      { type: "tx", attributes: attrs({ fee, fee_payer: ME }) },
      { type: "message", attributes: attrs({ action: "/cosmos.bank.v1beta1.MsgSend", sender: ME, module: "bank" }) },
      ...moved(ME, THEM, `${INJ}inj`),
    ],
  };
}

/** A service on these stores: a second one on the same stores is a service worker restart. */
/** What the service asked of the browser: approval windows opened (by request ID),
 *  "something changed" notices to pages, notifications shown (none while `popupOpen`),
 *  the toolbar count, refreshes asked of the wallet's pages, and the watcher's alarm. */
export type Ui = { opened: string[]; notified: number; noWindowId?: boolean; locks?: number[]; onLockTimer?: () => void; notices?: { id: string; title: string; message: string }[]; badge?: string; refreshed?: number; popupOpen?: boolean; watching?: boolean; resize?: (bytes: Uint8Array) => Promise<string | null> };

export function serviceOn(net: ReturnType<typeof chain>, local: Store, session: Store, ui: Ui = { opened: [], notified: 0 }) {
  return createService({
    vault: async (method, params) => callVault(handle, method, params),
    local,
    session,
    fetch: net.fetch,
    scheduleLock: (minutes) => {
      (ui.locks ??= []).push(minutes);
      ui.onLockTimer?.();
    },
    cancelLock: () => {},
    openWindow: async (id) => {
      ui.opened.push(id);
      return ui.noWindowId ? undefined : ui.opened.length;
    },
    notify: () => {
      ui.notified++;
    },
    refresh: () => {
      ui.refreshed = (ui.refreshed ?? 0) + 1;
    },
    async showNotice(n) {
      if (ui.popupOpen) return false;
      (ui.notices ??= []).push(n);
      return true;
    },
    badge: (text) => {
      ui.badge = text;
    },
    scheduleWatch: (on) => {
      ui.watching = on;
    },
    ...(ui.resize ? { resizeImage: ui.resize } : {}),
  });
}

export async function wallet(net = chain(), ui: Ui = { opened: [], notified: 0 }) {
  const local = memory();
  const session = memory();
  const service = serviceOn(net, local, session, ui);
  const r = await service.handle({ type: "create", secret: { mnemonic: PHRASE }, password: PASSWORD });
  assert.ok(r.ok, JSON.stringify(r));
  return { service, session, local, net, ui };
}

/** The inj1 address of a private key, from the vault. */
export async function bech32Of(key: string): Promise<string> {
  const v = callVault<{ vault: string; unlock_key: string }>(handle, "create_vault", { password: PASSWORD });
  assert.ok(v.ok);
  const sealed = callVault<{ secret: string }>(handle, "seal_secret", { unlock_key: v.result.unlock_key, wallet: "w", secret: { private_key: key } });
  assert.ok(sealed.ok);
  const a = callVault<{ accounts: { addresses: Record<string, string> }[] }>(handle, "accounts", {
    secret: sealed.result.secret,
    wallet: "w",
    unlock_key: v.result.unlock_key,
    accounts: [{ derivation: "imported" }],
  });
  assert.ok(a.ok);
  return a.result.accounts[0]!.addresses["cosmos:injective-1"]!;
}

export const ok = <T>(r: { ok: boolean; result?: unknown; error?: unknown }): T => {
  assert.ok(r.ok, JSON.stringify(r));
  return r.result as T;
};
export const code = (r: { ok: boolean; error?: { code: string; message: string } }) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  return r.error!.code;
};

