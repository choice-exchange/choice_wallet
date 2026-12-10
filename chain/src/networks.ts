// The networks the wallet talks to, with default endpoints. Users can replace the
// endpoints; the defaults are several independent public ones, never only Choice's.

export type NetworkId = "mainnet" | "testnet";

export interface Network {
  id: NetworkId;
  name: string;
  /** CAIP-2 ID of the Cosmos side, as the vault names it. */
  cosmos: string;
  /** Cosmos chain ID. */
  chainId: string;
  /** CAIP-2 ID of the EVM side. */
  evm: string;
  evmChainId: number;
  feeDenom: string;
  /** Transaction page, `{hash}` replaced. */
  explorerTx: string;
  /** EVM transaction page (by its 0x hash), `{hash}` replaced. */
  evmExplorerTx: string;
  /** Default LCD (Cosmos REST) endpoints, tried in order. */
  lcd: readonly string[];
  /** Default EVM JSON-RPC endpoints, tried in order. */
  evmRpc: readonly string[];
  /** Default Blockscout instances, to find ERC20 transfers someone else made to this
   *  account (see ./evmindex.ts). The user can clear them. */
  evmIndex: readonly string[];
  /** Injective's CW20 adapter: it wraps a CW20 into the bank denom `factory/{adapter}/{cw20}`
   *  and back. The vault holds the same address and builds conversions with its own copy. */
  cw20Adapter: string;
  /** Choice on the EVM side: its routing API, and the contracts a swap uses. The vault pins
   *  the same addresses (`choice_wallet_injective::choice`) and checks every swap against
   *  its own copy; these let the host read allowances and turn away a route early. */
  choice: {
    api: string;
    aggregator: string | null;
    universalRouter: string;
    permit2: string;
    wrappedInj: string;
    /** Choice's CLMM position manager (CosmWasm): each position is an NFT it issues. */
    clmmManager: string;
    /** Choice's XYK factory (CosmWasm): an XYK share counts only if its pair is one this
     *  factory lists. Null where the wallet doesn't know it, and then none count. */
    xykFactory: string | null;
    /** Choice's EVM pools (a PancakeSwap Infinity deployment): its CL position manager, whose
     *  ERC721s are the positions. Null where the wallet doesn't know it. */
    clPositionManager: string | null;
    /** Choice's own pool hooks (its launch pools' fee hook and guard hook). A position in a
     *  pool run by any other hook is in a pool outside Choice's, even at its manager, which
     *  takes any pool key: anyone can open one and mint a position to this account (run-8). */
    clHooks: readonly string[];
  };
  /** Circle's CCTP V2: native USDC (bank denom `erc20:` + `usdc`), TokenMessengerV2, which
   *  burns it to send it to another chain, and MessageTransmitterV2, which mints what comes
   *  in (or Choice's BridgeReceiver, for a transfer that also buys INJ for gas). The vault
   *  pins the same addresses (`choice_wallet_injective::cctp`), as does injective-usdc-bridge. */
  cctp: { usdc: string; tokenMessenger: string; messageTransmitter: string; bridgeReceiver: string | null };
  /** Talis's NFT marketplace on the EVM side, each contract by the name the screens give it.
   *  The vault pins the same addresses (`choice_wallet_injective::talis`) and names them in
   *  its review; these name them on the Approvals screen. */
  talis: { zone: string; contracts: readonly (readonly [name: string, address: string])[] };
  /** Solana beside this network: where each account's Solana key (its address is in the
   *  account's `addresses` under `caip2`) holds SOL and tokens, and where USDC bridges with
   *  Injective over CCTP (domain 5). The vault pins the same mint and Circle's programs
   *  (`choice_wallet_injective::cctp::SolanaSide`). */
  solana: {
    caip2: string;
    name: string;
    /** The cluster's genesis hash: every endpoint must serve it. */
    genesis: string;
    rpc: readonly string[];
    usdcMint: string;
    /** Transaction page, `{hash}` replaced. */
    explorerTx: string;
  };
}

// Checked 2026-11-08: each answers with CORS for an extension origin, and serves the right
// chain ID. LCDs: Injective's sentry, Allnodes' publicnode, cosmos.directory's proxy.
// CW20 adapters checked 2026-11-09: mainnet's is labelled "Injective CW20 Adapter" and has
// no admin; testnet's is Injective's "Cw20Adapter" (it has an admin, as testnet contracts do).
// Blockscout checked 2026-11-09: Injective's instances, CORS open, 300 requests per window.
// Choice checked 2026-11-09: code at each address on its chain, the aggregator's VERSION()
// is "1.1.0", and each routing API answered a quote.
export const NETWORKS: Readonly<Record<NetworkId, Network>> = {
  mainnet: {
    id: "mainnet",
    name: "Injective",
    cosmos: "cosmos:injective-1",
    chainId: "injective-1",
    evm: "eip155:1776",
    evmChainId: 1776,
    feeDenom: "inj",
    explorerTx: "https://injscan.com/transaction/{hash}",
    evmExplorerTx: "https://blockscout.injective.network/tx/{hash}",
    lcd: [
      "https://sentry.lcd.injective.network",
      "https://injective-rest.publicnode.com",
      "https://rest.cosmos.directory/injective",
    ],
    evmRpc: ["https://sentry.evm-rpc.injective.network", "https://injective-evm-rpc.publicnode.com"],
    evmIndex: ["https://blockscout.injective.network"],
    cw20Adapter: "inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk",
    choice: {
      api: "https://evm-api.choice.exchange",
      aggregator: "0xa705d0D5f549Af25024038dc575E3074B9Bd37c9",
      universalRouter: "0xDF242D1937Cfaf2F3f5245CFBd5A8F2012cda856",
      permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
      wrappedInj: "0x0000000088827d2d103ee2d9A6b781773AE03FfB",
      // "Choice CLMM Manager", code 2041 (checked 2026-11-09).
      clmmManager: "inj1eag2kjzs5ma5sflxvlhaacdxxpvdjg4ny7yg3g",
      // "Choice Factory", code 1693; its pairs issue `factory/{pair}/lp` (checked 2026-12-11).
      xykFactory: "inj1k9lcqtn3y92h4t3tdsu7z8qx292mhxhgsssmxg",
      // "Pancakeswap Infinity Positions NFT" (PCS-INFINITY-POSM), CLPositionManager (checked 2026-12-07).
      clPositionManager: "0x97Bd3c29ad3826bcA9f548847f3734B10751841F",
      // LaunchPoolFeeHook and LaunchPoolGuardHook, as Choice's address book names them (2026-12-10).
      clHooks: ["0x4baC811606b5b91A9cE6187330d255B8134169B4", "0x700924558Af21DB531090E19B104702414Aabf2B"],
    },
    cctp: {
      usdc: "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
      tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
      messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
      bridgeReceiver: "0xcA5A96ECF72B3656eF7cF60BDAA42FCdb218cd4A",
    },
    // Read off chain 2026-11-23 (see choice_wallet_injective::talis for how).
    talis: {
      zone: "0x4669c6ebB602a1f7E8F0E7a0862ad45d813e9029",
      contracts: [
        ["Talis listing zone", "0x4669c6ebB602a1f7E8F0E7a0862ad45d813e9029"],
        ["Talis auction", "0xa4174A3aA35a04Fc6fA53817E74416B61CcC2C5F"],
        ["Talis drop minter", "0xcF29d983D2b96dfAcC1be8546D8F60bB74d6BC4F"],
        ["Talis collection factory", "0xf7025e41677037D82f090Bd944704B8fE3f08B2f"],
        ["Talis editions factory", "0xD0602659535d430105Dc82f92336066EFab38D18"],
        ["Talis royalty registry", "0x73e57544c006c665C4B86A226891AbbD9ee978d4"],
        ["Talis restore contract", "0x0E728ab3CdeB98C6a9cAb810E93De465D8f43cC0"],
        ["Talis restore contract", "0xb909F629793916ad377507EA1386B1053d43071f"],
      ],
    },
    // Checked 2026-11-10: publicnode answers extension origins (but refuses
    // getTokenAccountsByOwner); Solana's own mainnet endpoint refuses browser origins.
    solana: {
      caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      name: "Solana",
      genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
      rpc: ["https://solana-rpc.publicnode.com"],
      usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      explorerTx: "https://explorer.solana.com/tx/{hash}",
    },
  },
  testnet: {
    id: "testnet",
    name: "Injective testnet",
    cosmos: "cosmos:injective-888",
    chainId: "injective-888",
    evm: "eip155:1439",
    evmChainId: 1439,
    feeDenom: "inj",
    explorerTx: "https://testnet.injscan.com/transaction/{hash}",
    evmExplorerTx: "https://testnet.blockscout.injective.network/tx/{hash}",
    lcd: ["https://testnet.sentry.lcd.injective.network", "https://injective-testnet-rest.publicnode.com"],
    evmRpc: ["https://k8s.testnet.json-rpc.injective.network", "https://injective-testnet-evm-rpc.publicnode.com"],
    evmIndex: ["https://testnet.blockscout.injective.network"],
    cw20Adapter: "inj1hdvy6tl89llqy3ze8lv6mz5qh66sx9enn0jxg6",
    // No aggregator on testnet: only routes on Choice's own pools, through the router.
    choice: {
      api: "https://testnet-api-v2.choice.exchange",
      aggregator: null,
      universalRouter: "0x6F82761E0103846E4F4588DB5B7A5505A2907B04",
      permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
      wrappedInj: "0x0000000088827d2d103ee2d9A6b781773AE03FfB",
      // "Choice CLMM Manager", code 39613, as Choice's testnet app uses it (2026-11-09).
      clmmManager: "inj1srtw4f8yzf4dvnmqr02n7qhpt2px0zf0v9lz5e",
      xykFactory: null,
      clPositionManager: null,
      clHooks: [],
    },
    cctp: {
      usdc: "0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d",
      tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
      messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
      bridgeReceiver: null,
    },
    talis: {
      zone: "0xA2939D38f463304BbffB479d08C8d263C81e02E8",
      contracts: [
        ["Talis listing zone", "0xA2939D38f463304BbffB479d08C8d263C81e02E8"],
        ["Talis auction", "0xE081a2a5521e7eC96A0DB8f94a1910eA4f127595"],
        ["Talis drop minter", "0x286B5baA1663cDa19ebe80E25aE06B3ACE1E5eA3"],
        ["Talis collection factory", "0x51d9fee048FD0d52c98c9A273a8690E0D3C99606"],
        ["Talis editions factory", "0x49fe97e6Ce491C59270c8b77508DcB761F248AbF"],
        ["Talis royalty registry", "0x1F263E28399cA8DFF8aEFA86050349D3554a3AcB"],
        ["Talis restore contract", "0x06D54D49b1812Cd39Ef0Ff24E8d0EBF15e5B0F25"],
        ["Talis restore contract", "0x640d2D843d7a5AC16AA1834c94b2b9c4B534c66F"],
      ],
    },
    // Devnet's own endpoint answers extension origins and every method (2026-11-10).
    solana: {
      caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
      name: "Solana Devnet",
      genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
      rpc: ["https://api.devnet.solana.com"],
      usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      explorerTx: "https://explorer.solana.com/tx/{hash}?cluster=devnet",
    },
  },
};

export function isNetworkId(v: unknown): v is NetworkId {
  return v === "mainnet" || v === "testnet";
}

/** The explorer page for a transaction: a Cosmos hash on injscan, an EVM (0x) hash on
 *  Blockscout. */
export function explorerTxUrl(network: Network, hash: string): string {
  return (hash.startsWith("0x") ? network.evmExplorerTx : network.explorerTx).replace("{hash}", hash);
}

/** The explorer page for a block (injscan's), for a row with no transaction of its own. */
export function explorerBlockUrl(network: Network, height: string): string {
  return `${new URL(network.explorerTx).origin}/block/${height}`;
}

/** Seaport 1.6, at its canonical address on every chain: Talis lists through it, and an NFT
 *  approved to it moves only for an order its owner signed. */
export const SEAPORT = "0x0000000000000068F116a894984e2DB1123eB395";

/** Contracts the screens name instead of showing their address, by lowercase address: Seaport
 *  and Permit2 on every chain; on Injective's own EVM side (`injective`), Choice's swap
 *  contracts and Talis's too. */
export function contractNames(network: Network, injective: boolean): Record<string, string> {
  const out: Record<string, string> = { [SEAPORT.toLowerCase()]: "Seaport", [network.choice.permit2.toLowerCase()]: "Permit2" };
  if (!injective) return out;
  if (network.choice.aggregator) out[network.choice.aggregator.toLowerCase()] = "Choice aggregator";
  out[network.choice.universalRouter.toLowerCase()] = "Choice router";
  for (const [name, address] of network.talis.contracts) out[address.toLowerCase()] = name;
  return out;
}

/** Injective's minimum gas price (txfees `min_gas_price`), used if the chain can't say. */
export const MIN_GAS_PRICE = 160_000_000n;
