// The contract between the UI and its host: what the UI may ask for and what comes back.
// Every host answers these: the extension's service worker now, the desktop app's Rust
// side later. The UI never sees the keystore or the unlock key, only what's below.

/** The vault's and the host's error shape. */
/** `retry_at` (unix ms): when a refused password may be tried again. */
export type HostError = { code: string; message: string; retry_at?: number };
export type Result<T> = { ok: true; result: T } | { ok: false; error: HostError };

/** An account as the vault's `accounts` lists it. */
/** A source of keys: a recovery phrase or an imported key, sealed behind the one password,
 *  or a Ledger (whose keys never leave it; only their public keys are kept). Accounts
 *  belong to one. Watched addresses belong to none (their `wallet` is "watch"). */
export type WalletInfo = { id: string; type: "mnemonic" | "private_key" | "ledger"; name: string };

export type AccountInfo = {
  /** The wallet it comes from (`WalletInfo.id`), or "watch". */
  wallet: string;
  /** How the vault finds its key; "watch" has none (an address to follow, never to sign). */
  account:
    | { derivation: "default" | "ledger_live"; index: number }
    | { derivation: "imported" }
    | { derivation: "watch" }
    /** On a Ledger, at this BIP-32 path (`m/44'/60'/…`). */
    | { derivation: "ledger"; path: string };
  /** Empty for a watch-only account. */
  public_key: string;
  /** Address per CAIP-2 chain ID. */
  addresses: Record<string, string>;
  /** The user's name for it ("Account 2" until renamed). */
  name: string;
  /** On a Ledger, its key in the device's Solana app (`m/44'/501'/…`, 32 bytes hex), once
   *  read: its Solana address, and what that app signs with. */
  ledger_solana?: LedgerSolana;
};

export type LedgerSolana = { path: string; public_key: string };

export type NewSecret = { mnemonic: string } | { private_key: string };

export type { FeeDiscount, Nft, NftCollection, NftStandard, OpenOrder, PerpBook, PerpMarket } from "@choice-wallet/chain";
import type { TurboChoice } from "./turbo";
import type { AddedChain, ChartRange, FeeDiscount, NftCollection, NftStandard, OpenOrder, PerpBook, PerpMarket, PricePoint, Proposal, VoteCast, VoteOptionName } from "@choice-wallet/chain";
/** The account's NFTs by collection; `evmDown`: no EVM endpoint answered, so ERC721s may be
 *  missing. */
/** `evmDown` or `cwDown`: that side's endpoints didn't answer, so its NFTs may be missing.
 *  `incomplete`: a reader left some out (more transfers or collections than it reads, or a
 *  collection that didn't answer), so held NFTs may be missing too (run-6). */
export type NftList = { collections: NftCollection[]; incomplete?: true; evmDown?: true; cwDown?: true };

/** What a hardware wallet signs, as the vault gave it: the app (Ledger's Cosmos, Ethereum or
 *  Solana app), what kind of thing it is, the exact bytes (hex), and the path it signs at. */
export type DeviceRequest = { app: "cosmos" | "ethereum" | "solana"; kind: "amino" | "transaction" | "message"; payload: string; path: string };
/** A device's signature, as it wrote it: DER (the Cosmos app) or 64 bytes, `r || s` (the
 *  Ethereum app) or ed25519's (the Solana app), hex. */
export type DeviceSignature = { signature: string; format: "der" | "rs" };
/** A Ledger account found on the device: its path and public key (compressed, hex). */
export type LedgerKey = { path: string; public_key: string };

export type NetworkId = "mainnet" | "testnet";

export type UiRequest =
  // `poll`: sent by a page's own timer, or its reload when the host says something landed:
  // not the user's use, so it doesn't restart the auto-lock timer.
  | { type: "status"; poll?: boolean }
  | { type: "generate"; words: 12 | 24 }
  /** The first wallet, and the password for all of them. `imported`: a phrase from before,
   *  so its other accounts with history are found and added. */
  | { type: "create"; secret: NewSecret; password: string; imported?: boolean }
  | { type: "unlock"; password: string }
  | { type: "lock" }
  /** Accounts: the next one from the recovery phrase; an address to watch (no key, can't
   *  sign); which one the wallet and connected sites use; a name; drop one from the list
   *  (the first can't go: it is the keystore's own). Each answers with the new status. */
  | { type: "add_account"; wallet?: string }
  | { type: "add_watch"; address: string }
  /** Accounts read from a Ledger: a new Ledger wallet, or more of `wallet`'s. */
  | { type: "add_ledger"; accounts: LedgerKey[]; wallet?: string }
  /** Solana keys read from a Ledger's Solana app, for its accounts here (by `public_key`). */
  | { type: "add_ledger_solana"; accounts: { public_key: string; solana: LedgerSolana }[] }
  /** Another wallet behind the same password: a new phrase (`created`), or an imported phrase
   *  (its accounts with history found and added) or private key. */
  | { type: "add_wallet"; secret: NewSecret; created?: boolean }
  | { type: "rename_wallet"; wallet: string; name: string }
  /** One wallet and its accounts out of the wallet, after the password. */
  | { type: "remove_wallet"; wallet: string; password: string }
  | { type: "switch_account"; index: number }
  | { type: "rename_account"; index: number; name: string }
  | { type: "remove_account"; index: number }
  /** Each account's Injective tokens in USD, by its Injective address (with USD values on). */
  | { type: "account_totals" }
  /** Accounts pinned to the top of the list, and hidden from it, by Injective address. */
  | { type: "account_prefs" }
  | { type: "set_account_pref"; address: string; pinned?: boolean; hidden?: boolean }
  /** Security, each behind the password: show a wallet's recovery phrase (or its imported
   *  key), or account `index`'s private key; a new password; take everything off this
   *  device. */
  | { type: "reveal_secret"; password: string; wallet?: string; index?: number }
  | { type: "change_password"; password: string; new_password: string }
  | { type: "reset"; password: string }
  /** The password is forgotten: the same reset without it, taken only while the wallet is
   *  locked, with the word the user typed. */
  | { type: "forgot_password"; confirm: "ERASE" }
  | { type: "settings" }
  /** Switch to `network`, with these LCD, EVM and Blockscout endpoints for it (`null`: the
   *  defaults; left out: unchanged; an empty Blockscout list turns it off). */
  /** The chain Home shows, and mainnet or test networks; endpoints stay as they are. */
  | { type: "pick_chain"; chain: ChainView; network?: NetworkId }
  /** Chains on chainlist.org's list matching a name or chain ID. */
  | { type: "chain_search"; query: string }
  /** Add an EVM chain: its endpoints must answer as its chain ID. */
  | { type: "add_chain"; chain: NewChain }
  | { type: "remove_chain"; chainId: number }
  /** Each endpoint list: `null` for the defaults, absent to leave it. `chain` is one EVM
   *  chain's (not Injective's own EVM side, which is `evm`): its endpoints, and the indexes
   *  that find its history (an empty list turns that off). */
  | {
      type: "save_settings";
      /** Left out: the network in use (a switch saved on its own). */
      network?: NetworkId;
      lcd?: string[] | null;
      evm?: string[] | null;
      evmIndex?: string[] | null;
      solana?: string[] | null;
      chain?: { key: string; rpc?: string[] | null; index?: string[] | null };
      prices?: boolean;
      autoLock?: number;
      notify?: NotifyMode;
      safetyWords?: boolean;
      /** Liquidation alerts: how near (percent of the mark), 0 for off. */
      liqAlert?: number;
      /** Turbo's standing swap approvals: off, or on for a while (ui/src/turbo.ts). */
      turbo?: TurboChoice;
    }
  | { type: "balances"; poll?: boolean; part?: "injective" }
  /** A token's USD price over `range`, for its screen. */
  | { type: "price_chart"; denom: string; range: ChartRange }
  /** The INJ orderbook's active perpetual markets, and one market's book. */
  | { type: "perp_markets" }
  | { type: "perp_book"; market: string }
  /** The account's trading fee tier and discount. */
  | { type: "perp_fees" }
  /** The account's orders resting on a market's book, by trading account. */
  | { type: "perp_orders"; market: string; poll?: boolean }
  /** Every order the account has on a perp market, in all its trading accounts. */
  | { type: "perp_all_orders"; poll?: boolean }
  /** What the account holds beside Injective (`balances` with `part: "injective"` leaves it
   *  out, so no other chain's endpoints hold Injective's answer up). `chain`: read again now,
   *  not from the minute's copy. */
  | { type: "other_balances"; chain?: ChainView; poll?: boolean }
  /** What the account in use showed last (balances, staking, the first page of activity),
   *  from disk: drawn at once while the chain is asked again. */
  | { type: "snapshot" }
  /** The wallet is open: clear the count on the toolbar icon. */
  | { type: "seen" }
  /** A private key was just copied: the worker takes it off the clipboard in 30 s, whether or
   *  not the page that copied it is still open. */
  | { type: "clear_clipboard_later" }
  /** Which tokens the current network's lists show (see `TokenFilter`). */
  | { type: "save_token_filter"; filter: TokenFilter }
  /** Add a token by its contract address: an ERC20 (0x…) with no bank denom, or a CW20
   *  (inj1…), joins the list; one a bank denom covers is just shown. */
  | { type: "add_token"; address: string }
  /** One page (from 1) of the account's activity, from the node's tx index. */
  | { type: "activity"; page: number; poll?: boolean }
  /** The account's Solana history, newest first; `before` continues after a page. */
  | { type: "solana_activity"; before?: string; poll?: boolean }
  /** A page of the account's history on an EVM chain beside Injective (by its key). */
  | { type: "chain_activity"; chain: string; page?: number; poll?: boolean }
  /** Burns on Solana whose record's rent comes back (5 days on), and taking one back. */
  | { type: "bridge_reclaims" }
  | { type: "prepare_bridge_reclaim"; hash: string }
  /** `amount` in base units, or "max" (the fee token: everything but the fee). `memo` goes
   *  in a Cosmos transaction; an EVM-only token's send can't carry one. */
  | { type: "prepare_send"; denom: string; to: string; amount: string; memo?: string }
  /** The address book: saved recipients, each with the memo an exchange needs, if any. */
  | { type: "contacts" }
  /** Save a contact: a new one, or `id`'s changes. */
  | { type: "save_contact"; id?: string; name: string; address: string; memo: string }
  | { type: "remove_contact"; id: string }
  /** What the wallet knows of a recipient before the review: a contact, one of the user's
   *  accounts, or an address whose deposits carry a memo (an exchange's). */
  | { type: "check_recipient"; to: string }
  /** Tokens to swap into: held ones, the wallet's list, and ones added by address. */
  /** `ahead`: read before the Swap tab is opened, which with USD values off isn't (Choice's
   *  lists are asked only once the user opens Swap). */
  | { type: "swap_tokens"; ahead?: boolean }
  /** A quote for `amount` (base units, or "max") of `from` into `to`. */
  | { type: "swap_quote"; from: string; to: string; amount: string; slippageBps?: number }
  /** The next step of a quoted swap, for review: an approval, or the swap itself. */
  | { type: "prepare_swap"; quote: string }
  /** The chains USDC moves between (Circle's CCTP): this account's address on each, and its
   *  USDC and gas coin there. */
  | { type: "bridge_routes" }
  /** Circle's fees for bridging `amount` (USDC base units, or "max") from chain `from` to
   *  chain `to` (keys of `bridge_routes`), for `recipient` there: a 0x address, or a Solana
   *  wallet. `gasDrop`, into Injective on mainnet, also buys INJ for gas. */
  | { type: "bridge_quote"; from: string; to: string; amount: string; recipient: string; gasDrop?: boolean }
  /** The next step of a quoted transfer, for review, on the chain the USDC is on: the
   *  approval, or the burn. */
  | { type: "prepare_bridge"; quote: string }
  /** Transfers this account sent that haven't landed. */
  | { type: "bridge_pending"; poll?: boolean }
  /** Where a transfer is, by its burn's hash on `from`. */
  | { type: "bridge_status"; from: string; hash: string; poll?: boolean }
  /** Mint an attested transfer on its destination from this account (when nobody has). */
  | { type: "prepare_bridge_receive"; from: string; hash: string }
  /** Convert `amount` (base units, or "max") of a token into its other form (`convertsTo`):
   *  a CW20 into its bank denom through the CW20 adapter, or back. Confirmed like a send. */
  | { type: "prepare_convert"; denom: string; amount: string }
  | { type: "staking"; poll?: boolean }
  /** Proposals in voting and the newest finished ones, and this account's votes. */
  | { type: "governance" }
  | { type: "prepare_vote"; proposal: string; option: VoteOptionName }
  | { type: "approvals"; chain?: string }
  | { type: "prepare_revoke"; items: RevokeItem[] }
  | { type: "prepare_revoke_erc20"; token: string; spender: string }
  | { type: "prepare_revoke_evm"; chain?: string; kind: EvmRevokeKind; contract: string; spender?: string; token?: string; token_id?: string; word?: string; mask?: string; order?: string }
  /** The rescue address: what's set, set or clear it, the rescue account's gas for this
   *  one, and the rescue itself. */
  | { type: "rescue" }
  | { type: "set_rescue"; address: string | null }
  | { type: "prepare_rescue_grant" }
  /** `others`: the coins and CW20s not on the wallet's list, which the rescue leaves for a
   *  second transaction so none can stop it (run-10). */
  | { type: "prepare_rescue"; others?: boolean }
  /** Trading accounts and liquidity; a trading account's free coins back to the balance. */
  /** `part`: only the trading accounts, or only the liquidity (each screen waits only for its
   *  own reads); both when absent. */
  | { type: "inventory"; part?: "trading" | "liquidity" }
  | { type: "prepare_subaccount_withdraw"; nonce: number }
  /** Kept logos (WebP data URLs the wallet drew) of these denoms, those that have one. Read
   *  from disk only. */
  /** Each token by its denom and the symbol drawn beside its logo: a logo shows only beside
   *  the name it was vetted under. Answered by `${denom}|${symbol}`. */
  | { type: "token_logos"; marks: { denom: string; symbol: string }[] }
  /** Coins between the balance and a trading account, or between two: by nonce, 0 for the
   *  balance (the default trading account). `amount` in base units, or "max". */
  | { type: "prepare_trading_move"; from: number; to: number; denom: string; amount: string }
  /** `nonce`: the trading account it trades from, the default (0) when absent. */
  | { type: "prepare_perp_order"; market: string; long: boolean; quantity: string; leverage: number; slippage?: number; nonce?: number }
  /** A limit order resting at `price`; `reduce`: reduce-only, shrinking the position on the
   *  other side (no leverage then). */
  /** `take`, `stop`: trigger prices of a take profit and stop loss on what it opens, placed in
   *  the same transaction (not with `reduce`); `slippage` is theirs. */
  | { type: "prepare_perp_limit"; market: string; long: boolean; quantity: string; price: string; leverage?: number; postOnly?: boolean; reduce?: boolean; nonce?: number; take?: string; stop?: string; slippage?: number; trigger?: string }
  | { type: "prepare_perp_cancel"; market: string; nonce: number; hash: string }
  /** `amount` of margin into the position in trading account `nonce` (`add`) or out of it. */
  | { type: "prepare_perp_margin"; market: string; nonce: number; amount: string; add: boolean }
  /** An order replaced in one transaction: a take profit or stop loss at a new `trigger`; a
   *  limit order at a new `price` and `quantity`. */
  | { type: "prepare_perp_edit"; market: string; nonce: number; hash: string; trigger?: string; price?: string; quantity?: string; postOnly?: boolean; slippage?: number }
  /** Every order on `market`, in every trading account, cancelled. */
  | { type: "prepare_perp_cancel_all"; market: string }
  /** A take profit and/or stop loss on the whole position in trading account `nonce`: trigger
   *  prices; one already waiting of the same kind is replaced. */
  | { type: "prepare_perp_trigger"; market: string; nonce: number; take?: string; takes?: { price: string; percent: number }[]; stop?: string; slippage?: number }
  /** `quantity`: that much of it (a reduce-only order); all of it when absent. */
  | { type: "prepare_perp_close"; market: string; nonce: number; slippage?: number; quantity?: string }
  /** NFTs the account holds; a collection added by its contract; one NFT sent. */
  | { type: "nfts" }
  /** `tokenIds`: for an EVM collection that can't list what is held, the IDs held (whole
   *  numbers, separated by commas or spaces). */
  | { type: "add_nft_collection"; address: string; tokenIds?: string }
  | { type: "prepare_nft_send"; standard: NftStandard; collection: string; tokenId: string; to: string; amount?: string }
  /** A position in Choice's EVM pools: collect only its fees, or take `percent` (1 to 100) of
   *  its liquidity out with them. Paid to this account. */
  | { type: "prepare_cl_collect"; id: string }
  | { type: "prepare_cl_remove"; id: string; percent: number }
  /** Add to that position at most these of its two tokens (base units): the next step of it,
   *  an approval while one is missing, then the add. Asked again after each step lands. */
  | { type: "prepare_cl_add"; id: string; amount0: string; amount1: string }
  | ({ type: "prepare_stake" } & StakeRequest)
  /** Sign and broadcast the prepared send whose review showed `digest`. `confirm` is the
   *  word the review asked for, if any. */
  | { type: "confirm_send"; digest: string; confirm?: string }
  /** The Ledger's signature for the prepared send `confirm_send` handed to it. */
  | ({ type: "ledger_signed"; digest: string } & DeviceSignature)
  /** A transaction's state; `chain` when it was signed on a chain USDC comes from. */
  | { type: "tx_status"; hash: string; chain?: string; poll?: boolean }
  /** A site's request waiting in an approval window (see `DappRequest`). */
  | { type: "dapp_request"; id: string }
  /** Prepare and decode a waiting signature request, for its approval screen. */
  | { type: "dapp_review"; id: string }
  /** Answer a waiting request. Approving a signature names the `digest` its review showed
   *  (and the typed word, if the review asked for one). */
  | { type: "dapp_answer"; id: string; approve: boolean; digest?: string; confirm?: string }
  /** The Ledger's signature for a site's request that `dapp_answer` handed to it. */
  | ({ type: "dapp_ledger_signed"; id: string; digest: string } & DeviceSignature)
  /** Sites this wallet is connected to, and cutting one off. */
  | { type: "connections" }
  | { type: "disconnect"; origin: string };

/** A saved recipient. `address` is its inj1 form and `evm` its 0x form; `memo` is what an
 *  exchange credits deposits by (empty when it needs none). */
export type Contact = { id: string; name: string; address: string; evm: string; memo: string };

/** What the wallet knows of a recipient. `takesMemo`: most deposits it receives carry a
 *  memo, from many senders, as an exchange's shared deposit address does. */
export type RecipientCheck = { contact?: Contact; mine?: string; takesMemo: boolean };

/** The chain the wallet shows: Injective (its inj1 and 0x forms), or the account's Solana key. */
/** A chain by its key in `CHAINS` (chain/src/chains.ts): "injective", "solana", "base"… */
export type ChainView = string;
/** Every chain together: what Home shows until a chain is picked. Never a chain's key. */
export const ALL_CHAINS = "all";

export type Status = {
  hasWallet: boolean;
  unlocked: boolean;
  network: NetworkId;
  /** The chain picked on Home. An account without that chain's key shows Injective. */
  chain: ChainView;
  /** Only while unlocked. */
  wallets: WalletInfo[];
  accounts: AccountInfo[];
  /** Which of `accounts` is in use. */
  active: number;
  /** The chains the user added, on both networks' lists. */
  added: AddedChain[];
  /** This install's safety words (anti-phishing): three random words the wallet's own screens
   *  show (unlock, approvals), so a page drawing a look-alike can't. Never given to sites.
   *  Empty unless turned on in Settings. */
  phrase: string;
};

/** How a token is shown. Symbols of tokens not on the wallet's list (`known: false`) are
 *  whatever their creator chose, so show the denom with them. */
export type TokenInfo = {
  denom: string;
  symbol: string;
  name: string;
  decimals: number;
  known: boolean;
  /** On a Solana cluster (its CAIP-2 ID): SOL (`sol`) or an SPL token (`spl:<mint>`), held
   *  by the account's Solana key. Absent for Injective's. */
  chain?: string;
  /** USD per whole token, from Choice's price index, when it has one (mainnet only). */
  priceUsd?: string;
};

export type Balance = TokenInfo & {
  amount: string;
  usd?: number;
  /** How far its price moved over the past 24 hours, as a fraction, when known. */
  change24h?: number;
  /** Its past day's dollar turnover across every venue Choice indexes, when known. */
  volume24hUsd?: number;
  /** Choice has priced it within the past week: it trades somewhere real. Filters only;
   *  `priceUsd` is the price to show. */
  onChoice?: boolean;
  /** The same token in another form, one for one, that the wallet can convert this into:
   *  a CW20's bank denom (`factory/{adapter}/{cw20}`), or the CW20 (`cw20:inj1…`) behind
   *  one. */
  convertsTo?: string;
};

/** Which tokens the lists show, per network. Anyone can send any token to any address, so
 *  by default only the fee token, the wallet's listed tokens and tokens Choice prices show.
 *  Hidden tokens stay in the account. */
export type TokenFilter = {
  /** Show every token, not only listed and priced ones. */
  all: boolean;
  /** Also hide priced tokens worth under $1. */
  hideSmall: boolean;
  /** The user's own choices, over the rules above. */
  shown: string[];
  hidden: string[];
};

export type Level = "info" | "amber" | "red" | "blocked";

export type Finding = { rule: string; level: Level; message: string; confirm?: string; params: unknown };

/** The risk rules' verdict on a request (choice-wallet-policy). */
export type Risk = { level: Level; confirm?: string; findings: Finding[] };

/** A coin as the vault decodes it. */
export type Coin = { denom: string; amount: string };

/** One decoded message (the vault's `Msg`); `bank_send` is the one this UI builds. */
export type DecodedMsg = { type: "bank_send"; from: string; to: string; amount: Coin[] } | { type: string; [k: string]: unknown };

/** The vault's decode of a Cosmos transaction: what gets signed. */
/** The vault's decode of a Solana transaction. Amounts in base units (lamports, or the
 *  token's); addresses base58. */
export type SolanaDisplay = {
  kind: "solana_transaction";
  chain: string;
  signer: string;
  fee_payer: string;
  signers: string[];
  version: "legacy" | "v0";
  fee: { base: string; priority: string; total: string; unit_limit: number | null; unit_price: string | null };
  durable_nonce: boolean;
  lookup_tables: string[];
  instructions: SolanaStep[];
};

export type SolanaStep = { program: string; program_name: string | null } & (
  | { type: "sol_transfer"; from: string; to: string; lamports: string }
  | { type: "create_account"; from: string; account: string; lamports: string; space: string; owner: string; owner_name: string | null }
  | { type: "create_account_with_seed"; from: string; account: string; base: string; lamports: string; space: string; owner: string; owner_name: string | null }
  | { type: "transfer_with_seed"; from: string; base: string; to: string; lamports: string }
  | { type: "assign"; account: string; owner: string; owner_name: string | null }
  | { type: "allocate"; account: string; space: string }
  | { type: "nonce_withdraw"; nonce: string; to: string; lamports: string; signers: string[] }
  | { type: "nonce_authorize"; nonce: string; new_authority: string; signers: string[] }
  | { type: "advance_nonce"; nonce: string; authority: string }
  | { type: "compute_budget"; unit_limit?: number; unit_price?: string }
  | {
      type: "token_transfer";
      source: string;
      destination: string;
      destination_owner: string | null;
      authority: string;
      amount: string;
      /** The token, when the instruction names it (TransferChecked). */
      mint: string | null;
      decimals: number | null;
      usdc: boolean;
      /** A plain Transfer's token, as the vault's rules read it from the source account (the
       *  transaction opening it, or the host's lookup); null when neither names it. */
      source_mint?: string | null;
    }
  | { type: "token_approve"; source: string; delegate: string; owner: string; amount: string; mint: string | null; decimals: number | null }
  | { type: "token_revoke"; source: string; owner: string }
  | { type: "token_set_authority"; account: string; authority_kind: number; new_authority: string | null; current: string }
  | { type: "token_close"; account: string; destination: string; owner: string }
  | { type: "token_burn"; account: string; mint: string; owner: string; amount: string; decimals: number | null }
  | { type: "token_sync_native"; account: string }
  | { type: "token_init"; account: string; mint: string; owner: string }
  | { type: "token_other"; kind: number }
  | { type: "create_token_account"; payer: string; account: string; owner: string; mint: string; idempotent: boolean }
  | { type: "memo"; text: string | null; hex: string }
  | SolanaBridgeStep
  | { type: "bridge_reclaim"; payee: string; event_account: string }
  | { type: "stake_authorize"; stake: string; signers: string[]; new_authority: string; authority_kind: "staker" | "withdrawer" }
  | { type: "stake_withdraw"; stake: string; to: string; authority: string; lamports: string }
  | { type: "unreadable"; reason: string }
  | { type: "program"; accounts: { address: string; signer: boolean; writable: boolean; table: { address: string; index: number } | null }[]; data: string }
);

/** A CCTP burn on Solana, as the vault read it. */
export type SolanaBridgeStep = {
  type: "bridge";
  amount: string;
  token: string;
  usdc: boolean;
  domain: number;
  chain: string | null;
  /** Who gets it there: a 0x address (for a gas drop, the hook's), null if unusable. */
  recipient: string | null;
  max_fee: string;
  finality: number;
  delivery: "anyone" | "gas_drop" | "circle" | "caller" | "hook";
  max_drop_fee: string | null;
  least: string;
  owner: string;
  event_account: string;
};

export type CosmosDisplay = {
  kind: string;
  chain: string;
  signer: string;
  memo: string;
  fee: { amount: Coin[]; gas_limit: string; granter: string | null; payer: string | null };
  messages: DecodedMsg[];
};

/** The vault's decode of an EVM transaction: what gets signed. Amounts in base units. */
export type EvmDisplay = {
  kind: "evm_transaction";
  chain: string;
  from: string;
  to: string;
  value: string;
  nonce: string;
  gas_limit: string;
  max_fee_per_gas: string;
  max_priority_fee_per_gas: string;
  /** gas_limit × max_fee_per_gas: the most the fee can be. */
  max_gas_cost: string;
  data: string;
  call:
    | { type: "transfer" }
    | { type: "erc20_transfer"; to: string; amount: string }
    | { type: "contract"; selector: string | null; unreadable_swap?: true; unreadable_bridge?: true }
    | { type: "approve"; spender: string; amount: string }
    | { type: "permit2_approve"; token: string; spender: string; amount: string; expiration: number }
    | EvmSwapCall
    | EvmOrderbookSwapCall
    | EvmBridgeCall
    | EvmBridgeReceiveCall
    | EvmClDecreaseCall
    | EvmClIncreaseCall;
  /** The chain it is signed on: its name, and its gas coin. */
  network: { name: string; symbol: string; decimals: number };
};

/** Liquidity (none: only fees) taken out of a position in Choice's EVM pools, both tokens paid
 *  to `recipient`. Each minimum is the least of that token the liquidity frees. */
export type EvmClDecreaseCall = {
  type: "cl_decrease";
  token_id: string;
  liquidity: string;
  amount0_min: string;
  amount1_min: string;
  currency0: string;
  currency1: string;
  recipient: string;
  deadline: string;
};

/** Liquidity added to a position in Choice's EVM pools: at most each cap of its two tokens is
 *  paid; fees collected on the way come back to the caller. */
export type EvmClIncreaseCall = {
  type: "cl_increase";
  token_id: string;
  liquidity: string;
  amount0_max: string;
  amount1_max: string;
  currency0: string;
  currency1: string;
  deadline: string;
};

/** The mint of a transfer Circle attested (`receiveMessage`), on the chain it is signed on. */
export type EvmBridgeReceiveCall = {
  type: "bridge_receive";
  domain: number;
  /** Where it was burned, when the wallet knows the chain. */
  chain: string | null;
  /** The transfer is for this chain. */
  to_here: boolean;
  /** USDC on this chain. */
  token: string;
  known_token: boolean;
  amount: string;
  /** What Circle keeps; `minted` arrives. */
  fee: string;
  minted: string;
  recipient: string | null;
  nonce: string;
};

/** USDC burned over Circle's CCTP on the chain it is signed on, as the vault reads its
 *  calldata. */
export type EvmBridgeCall = {
  type: "bridge";
  amount: string;
  token: string;
  domain: number;
  /** The destination's name, when the wallet knows the domain. */
  chain: string | null;
  /** A 0x address, or a Solana account (base58); null when no address there can receive. */
  recipient: string | null;
  /** The most Circle keeps. */
  max_fee: string;
  /** For a gas drop on Injective: the most the INJ may cost. */
  max_drop_fee: string | null;
  /** The least that arrives. */
  least: string;
  finality: number;
  /** Who mints on the destination: Circle (forwarding), whoever claims, Choice's
   *  BridgeReceiver (a gas drop on Injective), or a hook's contract. */
  delivery: "circle" | "claim" | "gas_drop" | "hook";
  /** Solana: the wallet whose USDC account Circle opens. */
  account_owner: string | null;
  /** Set when only this address may mint. */
  destination_caller: string | null;
};

/** A swap through Choice's aggregator or router, as the vault reads its calldata. The zero
 *  address is native INJ. */
/** A sale through Injective's swap precompile (0x…68), as the vault read it. The host adds the
 *  market's two tokens from its LCD (`token_in_denom`, `token_out_denom`), where it read them. */
export type EvmOrderbookSwapCall = {
  type: "orderbook_swap";
  token_in: string;
  market: string;
  amount_in: string;
  minimum_out: string;
  recipient: string;
  token_in_denom?: string;
  token_out_denom?: string;
};

export type EvmSwapCall = {
  type: "swap";
  executor: "aggregator" | "router";
  token_in: string;
  token_out: string;
  amount_in: string;
  minimum_out: string;
  recipient: string;
  deadline: string | null;
  fee_bps: number;
  fee_recipient: string | null;
  venues: { venue: string; contract?: string; hops?: number; market?: string }[];
  permit: { token: string; spender: string; amount: string; expiration: number } | null;
};

export type SendReview = {
  /** Binds the approval to exactly this transaction. */
  digest: string;
  display: CosmosDisplay | EvmDisplay | SolanaDisplay;
  risk: Risk;
  /** How to show each denom in `display`. */
  tokens: Record<string, TokenInfo>;
  /** The endpoint that simulated it (host name). */
  checkedBy: string;
  /** One step of a swap: which tokens it trades (wallet keys, in `tokens`) and what
   *  Choice expects it to return (display only; the minimum in `display` is the guard). */
  swap?: SwapStepInfo;
  /** An NFT send: which NFT, as the host checked it is held (the vault's decode says
   *  where it goes). */
  nft?: { collection: string; tokenId: string; standard: NftStandard };
  /** A rescue: where everything goes, and how many messages didn't fit (run it again).
   *  `unrevocable`: grants that name no message type the wallet can tell, so stay.
   *  `skipped`: the coins and CW20s left out because the chain refuses to move them. */
  rescue?: { to: string; rest: number; unrevocable?: number; skipped?: string[]; others?: string[]; second?: boolean };
  /** One step of a bridge transfer: where it goes, as the quote said (the vault's reading in
   *  `display` is held to it). */
  bridge?: BridgeStepInfo;
  /** On an OP Stack chain: the most its Ethereum data fee can be (wei of its coin), which it
   *  charges besides gas. */
  dataFee?: string;
  /** A derivative order from the wallet's own screens: its market as the host read it to
   *  build and grade the order. */
  perp?: PerpReviewMarket;
  /** Liquidity taken out of a position in Choice's EVM pools, as the host read it to build
   *  the call (the vault's decode holds the minimums): the tokens (wallet keys, in `tokens`),
   *  what the liquidity taken should free at today's price, and the fees owed. Base units. */
  position?: ClReviewInfo;
};

export type ClReviewInfo = {
  id: string;
  /** Only the fees: no liquidity comes out. */
  collect: boolean;
  /** Of its liquidity, 1 to 100; 0 for a collect. */
  percent: number;
  token0: string;
  token1: string;
  /** The tokens' contracts (lowercase): the review names a decoded currency by its token
   *  only when it is this one. */
  currency0: string;
  currency1: string;
  expected0: string;
  expected1: string;
  owed0: string;
  owed1: string;
  /** Adding: this step (an approval of `token`, or the add itself), how many come after it,
   *  and the most of each token the add may take. `expected0/1` are what it should take at
   *  today's price. `permit2Unchecked`: who else Permit2 lets spend `token` couldn't be
   *  checked. */
  adding?: { step: "approve" | "permit2" | "add"; token?: string; left: number; max0: string; max1: string; permit2Unchecked?: boolean };
};

/** What the review names of an order's market. `takerFee`: a fraction, 0.0005 is 0.05%. */
export type PerpReviewMarket = {
  id: string;
  ticker: string;
  base: string;
  quote: string;
  quoteDecimals: number;
  takerFee: number;
  /** The maker fee, a fraction (below 0 a rebate): what a post-only order holds. */
  makerFee?: number;
  /** The mark price when the review was built: a trigger close to it may be passed before
   *  the transaction lands, and the chain then refuses it. */
  mark?: number;
  /** A close: the position's entry price, and where the book says the close fills now. */
  close?: { entryPrice: number; expectedPrice: number };
  /** A take profit or stop loss: the position it closes, for the profit or loss at each trigger. */
  position?: { entryPrice: number; quantity: number; long: boolean };
  /** Margin moved: the position's margin before, the market's maintenance ratio and the
   *  funding it owes (taken from the margin first), for its liquidation price before and after. */
  margin?: { before: number; maintenance: number; owed?: number };
  /** Each order cancelled, as the chain listed it: what it is, and what it gives back (an
   *  amount with its token) when it held any. */
  cancels?: { hash: string; what: string; back?: string }[];
};

/** One step of a bridge transfer, as its quote said: on the chain the USDC is on (the
 *  approval, the burn), or on the destination when nobody minted it (`receive`). */
export type BridgeStepInfo = {
  step: BridgeStep | "receive";
  /** Steps after this one. */
  left: number;
  /** Where it comes from and goes to: names, and keys. */
  from: string;
  to: string;
  fromKey: string;
  toKey: string;
  /** As the quote named it: a 0x address, or a Solana wallet. */
  recipient: string;
  amount: string;
  maxFee: string;
  gasDropFee: string;
  /** INJ the top-up buys, in wei. */
  gasDropInj: string;
  minReceived: string;
  /** USDC's wallet key where it leaves, and where it arrives. */
  usdc: string;
  arriving: string;
  delivery: BridgeQuote["delivery"];
};

export type BridgeStep = "approve" | "burn";

/** A chain USDC can be bridged from or to: this account's address there, and what it holds
 *  there (null where its endpoints didn't answer). */
export type BridgeEnd = {
  key: string;
  name: string;
  kind: "injective" | "solana" | "evm";
  address: string;
  usdc: string | null;
  native: string | null;
  /** Its gas coin. */
  symbol: string;
  decimals: number;
  /** Circle offers Fast Transfer from there. */
  fast: boolean;
  /** Circle delivers there. */
  forwarding: boolean;
};

export type BridgeRoutes = {
  chains: BridgeEnd[];
  /** Choice's INJ top-up is offered on transfers into Injective (mainnet). */
  gasDrop: boolean;
  /** The account's INJ on Injective. */
  inj: string;
};

/** Circle's quote for the wallet's own bridge transfer. USDC base units. */
export type BridgeQuote = {
  /** What `prepare_bridge` builds from. */
  id: string;
  from: string;
  fromName: string;
  to: string;
  toName: string;
  recipient: string;
  /** The recipient is one of the user's own addresses. */
  own: boolean;
  amount: string;
  /** The most Circle keeps; at least `minReceived` arrives. */
  maxFee: string;
  /** Choice's INJ top-up: the most it costs, and the INJ it buys. */
  gasDropFee: string;
  gasDropInj: string;
  minReceived: string;
  /** Solana: Circle also opens the recipient's USDC account (its fee covers the rent). */
  recipientSetup: boolean;
  fast: boolean;
  etaMs: number;
  steps: BridgeStep[];
  /** Who mints it there: Circle; anyone (on Injective Choice's bridge service; elsewhere,
   *  this wallet with gas there); Choice's bridge contract, with INJ for gas. */
  delivery: "circle" | "anyone" | "gas_drop";
  /** Gas the steps need on the source chain, and what the account holds there, in its coin. */
  gasNeed: string;
  gasHeld: string;
  gasSymbol: string;
  gasDecimals: number;
};

/** A transfer this account sent that hasn't landed yet. */
export type BridgePending = { from: string; fromName: string; to: string; toName: string; hash: string; amount: string; at: number };

/** Where a bridge transfer is. `track` is a page anyone can follow it on, and claim it from
 *  if Circle never delivers. `selfMint`: this account can mint it on the destination. */
export type BridgeStatus = {
  phase: "pending" | "attesting" | "delivering" | "ready" | "delivered" | "stuck";
  track: string;
  /** Where it goes (its key), once Circle's message says. */
  to: string;
  etaMs: number;
  selfMint: boolean;
  mintTx?: string;
  mintUrl?: string;
};

/** What the account holds beyond its balance: trading accounts (orderbook subaccounts),
 *  Choice XYK shares and CLMM positions. Amounts in base units; `tokens` names them. */
export type InventoryView = {
  subaccounts: {
    id: string;
    nonce: number;
    deposits: { denom: string; available: string; total: string }[];
    positions: { marketId: string; long: boolean; quantity: string; entryPrice: string; margin: string; cumulativeFundingEntry: string }[];
  }[];
  /** Trading-account deposits the token filter hides (anyone can deposit there). */
  hiddenDeposits?: number;
  /** Liquidity positions with a token the token filter hides (anyone can send a share or a
   *  position NFT). */
  hiddenPositions?: number;
  xyk: { pool: string; share: string; amount: string; totalShare: string; assets: Coin[] }[];
  clmm: {
    id: string;
    pool: string;
    token0: string;
    token1: string;
    tickLower: number;
    tickUpper: number;
    liquidity: string;
    inRange: boolean;
    amount0: string;
    amount1: string;
    owed0: string;
    owed1: string;
    /** The pool's price now, a Q96 square root (token1 per token0, base units). */
    sqrtPrice: string;
    /** A position in Choice's EVM pools: the pool's fee in hundredths of a basis point
     *  (500 = 0.05%), whether the pool's hook sets it, and its tick spacing. */
    fee?: number;
    dynamicFee?: true;
    tickSpacing?: number;
    /** The hook contract running the pool when it isn't one of Choice's: a pool outside
     *  Choice's, which the wallet won't add to. */
    hooks?: string;
  }[];
  /** Choice's EVM pools couldn't be read (an EVM endpoint, or the LCD naming their tokens,
   *  didn't answer): positions there may be missing. */
  evmDown?: true;
  /** Some of the account's positions in Choice's EVM pools weren't read: the transfer index
   *  didn't give them all, the chain wouldn't describe one, or there are more than the wallet
   *  shows. */
  evmIncomplete?: true;
  /** Some of the account's Choice CLMM positions weren't read: it holds more position NFTs
   *  than the wallet reads, or more positions than it shows (anyone can send them). */
  clmmIncomplete?: true;
  tokens: Record<string, TokenInfo>;
};

/** The rescue address set for the account in use, its name if it is one of the wallet's
 *  accounts, whether that account can sign here (to give gas), and the gas it gave. */
export type RescueSummary = {
  address: string | null;
  name?: string;
  canGrant?: boolean;
  /** `current`: it covers every message a rescue sends (else it can be renewed). */
  gas?: { limit: Coin[]; current: boolean } | null;
  /** The rescue address is on Injective's list of who a stake can be given to at once;
   *  otherwise a rescue unstakes. */
  stakesMove?: boolean;
};

/** What a swap step's review needs beyond the vault's reading. */
export type SwapStepInfo = {
  step: SwapStep;
  /** Steps after this one. */
  left: number;
  from: string;
  to: string;
  expectedOut: string;
  /** The swap step's quote by the wallet's prices, as `SwapQuote.valueLost` (it may be a new
   *  quote, asked for again after the approvals). */
  valueLost?: number | null;
  /** The approve step: the wallet couldn't check who else Permit2 lets spend this token (its
   *  EVM history is off or didn't answer), so one may take what it approves (run-5). */
  permit2Unchecked?: true;
  /** Turbo is on: the approvals are for all of the token, Permit2's until this (unix
   *  seconds; TURBO_FOREVER, until revoked). */
  turbo?: number;
};

export type SwapStep = "approve" | "permit2" | "swap";

/** A quote from Choice for the wallet's own swap. Amounts in base units. */
export type SwapQuote = {
  /** What `prepare_swap` builds from. */
  id: string;
  from: string;
  to: string;
  amountIn: string;
  amountOut: string;
  minimumOut: string;
  slippageBps: number;
  executor: "aggregator" | "router";
  legs: { venue: string; portionBps: number }[];
  /** Choice's fee, if it takes one; it comes out of `amountOut` and is in the calldata. */
  fee: { bps: number } | null;
  /** What it takes, in order: approvals first, when the token needs them. */
  steps: SwapStep[];
  tokens: Record<string, TokenInfo>;
  /** How much less it pays than it costs by the wallet's prices (Choice's price index, apart
   *  from its router), as a fraction; null without a price for both tokens. */
  valueLost: number | null;
};

/** A token the swap screen offers. `onChoice`: Choice prices it now, and its lists neither
 *  flag it nor name it like another token (it may still have no route: the quote says).
 *  `shown`: the user added it or chose to show it. `usd`: a held amount's dollar value, when
 *  priced. */
/** `volume24hUsd`: its day's turnover across venues, when known (mainnet, USD values on). */
export type SwapToken = TokenInfo & { amount?: string; usd?: number; onChoice?: boolean; shown?: boolean; volume24hUsd?: number };

/** A broadcast transaction. `chain` names the chain (its key) when it was signed on another
 *  chain than Injective. */
/** `unconfirmed`: it went out, and no answer said it arrived (it may still land). */
export type Sent = { hash: string; explorer: string; chain?: string; unconfirmed?: true };

/** A staking action. Amounts are base units of INJ, or "max". `validator` is where the
 *  stake is (for "move", where it leaves; for "claim", absent to claim from every one). */
export type StakeRequest =
  | { action: "stake"; validator: string; amount: string }
  | { action: "unstake"; validator: string; amount: string }
  | { action: "move"; validator: string; to: string; amount: string }
  | { action: "claim"; validator?: string; amount?: undefined }
  | { action: "cancel"; validator: string; height: string; amount?: undefined };

/** What this account lets others do. */
export type ApprovalsSummary = {
  network: NetworkId;
  /** authz grants it gave. `msgTypeUrl` is what a revoke names; null when the wallet can't
   *  tell (shown, not revocable here). `unread`: an authorization type the wallet doesn't
   *  read, its `msgTypeUrl` (if any) the message type it names itself. */
  grants: { grantee: string; type: string; msgTypeUrl: string | null; unread?: true; spendLimit?: Coin[]; allowList?: string[]; expiration: string | null }[];
  /** Fee allowances it gave; an empty limit is none. */
  feeGrants: { grantee: string; type: string; spendLimit: Coin[]; expiration: string | null; allowedMessages?: string[] }[];
  /** Where staking rewards go, when it isn't this account. */
  rewardsTo: string | null;
  /** By the token's `cw20:` key. */
  cw20: { token: string; spender: string; amount: string; expires: string }[];
  /** By the token's `evm:` key; what is left of each, from the token. */
  erc20: { token: string; spender: string; amount: string }[];
  tokens: Record<string, TokenInfo>;
  /** What the account holds of the tokens above (and of INJ), by key, where the wallet read
   *  it. An allowance (or fee allowance) below it is amber; with none known, red. */
  balances?: Record<string, string>;
  /** Contracts the screen names instead of showing the address, by lowercase `0x` address:
   *  Seaport and Permit2, and on Injective Choice's and Talis's contracts. */
  names?: Record<string, string>;
  /** What wasn't read (no reader yet, a source off or failing): named on the screen, which
   *  then never says nothing stands. */
  unchecked: string[];
  /** The EVM chain checked, by key, when it isn't Injective's own EVM side (then only its EVM
   *  permissions are listed). */
  chain?: string;
  /** The other EVM chains whose permissions can be checked (each has a history index). */
  chains: { key: string; name: string }[];
  /** CW721 operators (`approve_all`) and single NFT approvals, on Injective's Cosmos side. */
  cw721Operators: { collection: string; operator: string }[];
  cw721Approvals: { collection: string; tokenId: string; spender: string }[];
  /** ERC721 and ERC1155 operators: each may move every NFT the account holds there. */
  nftOperators: { collection: string; operator: string }[];
  /** ERC721 tokens approved for someone: each may move that one NFT. */
  nftApprovals: { collection: string; tokenId: string; approved: string }[];
  /** Permit2 allowances: what each spender may take through Permit2, and until when (unix s). */
  /** `permitsCancelled`: the revoke's first step landed; the next takes the allowance back. */
  permit2: { token: string; spender: string; amount: string; expiration: number; permitsCancelled?: boolean }[];
  /** Permit2 permits signed in this wallet that may still be used (run-5): an AllowanceTransfer
   *  permit (`allowance`) sets an allowance when used, a SignatureTransfer one (`transfer`)
   *  moves `amount` once. Each can take what the account approves to Permit2 until `deadline`. */
  permit2Signed?: { token: string; spender: string; kind: "allowance" | "transfer"; amount: string; deadline: number; nonce: string }[];
  /** Seaport, shown while it holds an approval, the index logged one, or a listing signed here
   *  may still be filled (run-5). `stuck`: its cancel-all can't work on this chain (its counter
   *  doesn't move), so listings end one by one. `signed`: listings signed in this wallet that
   *  may still be filled, each by its order hash, with up to three offered items. */
  /** Aave credit delegations: what each delegatee may still borrow on the account's credit,
   *  by debt token (`evm:0x…`). Always red: the debt is the account's, against whatever
   *  collateral it holds there. */
  borrow?: { token: string; delegatee: string; amount: string }[];
  seaport?: { ever?: true; stuck?: true; signed: { hash: string; offer: { kind: number; token: string; id: string; amount: string }[]; ends: number }[] };
  /** Blockscout didn't answer: ERC20 allowances may be missing. */
  evmIndexDown?: true;
  /** No EVM endpoint answered: ERC20 allowances couldn't be checked. */
  evmDown?: true;
};

/** An EVM permission to take back: an ERC20 allowance, an NFT operator, one NFT's approval,
 *  or a Permit2 allowance. */
/** `permit2` takes two steps: its permits cancelled, then its allowance taken back.
 *  `permit2_transfer` cancels one-off Permit2 permits by their nonces (`word`, `mask`).
 *  `seaport_cancel` cancels every Seaport order the account signed, where Seaport's counter
 *  moves; `seaport_order` one listing signed here, by its order hash (`order`). `borrow`
 *  takes back an Aave borrow allowance (`contract` the debt token, `spender` the delegatee). */
export type EvmRevokeKind = "erc20" | "nft_all" | "nft_token" | "permit2" | "permit2_transfer" | "seaport_cancel" | "seaport_order" | "borrow";

/** One Cosmos-side permission to take back. */
export type RevokeItem =
  | { type: "authz"; grantee: string; msg_type_url: string }
  | { type: "fee"; grantee: string }
  | { type: "rewards" }
  | { type: "cw20"; contract: string; spender: string }
  | { type: "cw721_all"; contract: string; operator: string }
  | { type: "cw721_token"; contract: string; spender: string; token_id: string };

export type ValidatorInfo = {
  address: string;
  /** Written by the validator: not proof of who runs it. */
  moniker: string;
  website: string;
  /** 0 to 1. */
  commission: number;
  tokens: string;
  jailed: boolean;
  /** In the active set (earning rewards). */
  active: boolean;
  /** Place in the active set by voting power, 1 first. */
  rank: number | null;
  /** The share of recent blocks it signed, 0 to 1; absent when the chain didn't say. */
  uptime?: number;
};

export type StakingSummary = {
  network: NetworkId;
  denom: string;
  staked: string;
  unbondingTotal: string;
  /** Unclaimed, rounded down. */
  rewards: string;
  stakes: { validator: string; amount: string; rewards: string }[];
  /** Soonest first. */
  unbonding: { validator: string; amount: string; height: string; completes: string }[];
  /** The active set by voting power, then any other validator a stake is with. */
  validators: ValidatorInfo[];
  unbondingDays: number;
};

export type ActivityKind =
  | "send"
  | "receive"
  | "swap"
  | "convert"
  | "approve"
  | "bridge"
  | "contract"
  | "evm"
  | "orderbook"
  | "ibc"
  | "stake"
  | "unstake"
  | "redelegate"
  | "rewards"
  | "liquidation"
  | "other";

/** One transaction as it touched this account (choice-wallet-chain `summarize`). */
export type ActivityItem = {
  hash: string;
  height: string;
  time: string;
  ok: boolean;
  kind: ActivityKind;
  /** The message's own name, for kind "other"; for kind "orderbook", what it did ("Moved
   *  to trading account 1"). */
  label?: string;
  /** For kind "orderbook": coins moved between two of the account's trading accounts (the
   *  balance doesn't change, so `changes` doesn't show them). */
  moved?: Coin[];
  counterparty?: string;
  /** This account paid the fee. */
  signed: boolean;
  /** Net change per denom, signed base units, fee left out. */
  changes: Coin[];
  fee: Coin[];
  /** An EVM transaction's 0x hash: its explorer page is Blockscout's. */
  evmHash?: string;
  /** For kind "approve": who may spend how much of which token ("0" takes it back). */
  approval?: { denom: string; spender: string; amount: string };
  /** For an EVM swap: every token it moved, in order (0x addresses, this account's "self";
   *  base units): the INJ the call paid, each ERC20 transfer in its logs, and the INJ that
   *  came back. */
  moves?: { denom: string; from: string; to: string; amount: string }[];
  /** For kind "bridge": USDC sent to another chain over Circle's CCTP. `chain` and
   *  `recipient` (a 0x address, or a Solana USDC account) when the wallet knows the domain. */
  bridge?: { domain: number; mintRecipient: string; incoming?: true; chain?: string; recipient?: string };
  /** A Solana transaction: its cluster (CAIP-2). The hash is its signature, its explorer
   *  Solana's. */
  chain?: string;
  /** For kind "liquidation": one of the account's perp positions, closed by a liquidator.
   *  `hash` is the row's own key (`liquidation:<trade ID>`); `changes`, what the
   *  liquidator's transaction moved in the balance, when it moved any there. */
  liquidation?: {
    marketId: string;
    market: string;
    base: string;
    long: boolean;
    /** Size, a plain decimal of the base asset. */
    quantity: string;
    /** Where it closed, a plain decimal in the quote token. */
    price: string;
    /** The margin it held, all lost. */
    margin?: Coin;
    /** The loss went past the margin: the most also taken from the trading account. */
    shortfall?: Coin;
    /** Which trading account held it. */
    account: number;
    /** The liquidator's transaction, confirmed on the user's node; absent when it couldn't
     *  be (the row is then the indexer's word alone). */
    tx?: string;
  };
  /** For kind "orderbook": a perp order's market and side; `close`: reduce-only. `base`
   *  ("ZETA") when the wallet read the market. */
  perp?: {
    marketId: string;
    subaccountId: string;
    long: boolean;
    close: boolean;
    base?: string;
    /** A limit order: the price it rests at and its size (plain decimals). */
    limit?: { price: string; quantity: string };
    /** A resting order of the account's (or a take profit or stop loss) that filled in someone
     *  else's transaction: the row is Injective's indexer's, `hash` its key (`fill:<trade
     *  ID>`) unless the payout into the balance folded in. `account`: the trading account. */
    resting?: { tradeId: string; account: number };
    /** What it did, as Injective's indexer says: its size and average price (plain
     *  decimals), and a close's PnL after fees, its trading fee, and what a close paid back
     *  (quote token, base units; PnL signed). */
    fill?: { quantity: string; price: string; pnl?: Coin; fee?: Coin; payout?: Coin };
  };
};

export type ActivityPage = {
  /** Names of the validators the rows name, from the active set. */
  validators?: Record<string, string>;
  network: NetworkId;
  items: ActivityItem[];
  /** How to show each denom in `items`. */
  tokens: Record<string, TokenInfo & { onChoice?: boolean }>;
  /** Another page may hold more. */
  more: boolean;
  /** Items below this height may still be missing newer neighbours from the next page: show
   *  down to here. Null when nothing is left to load. */
  cutoff: string | null;
  filter: TokenFilter;
  /** Blockscout didn't answer: ERC20s others sent may be missing. */
  evmIndexDown?: true;
  /** Injective's indexer didn't answer: perp liquidations may be missing. */
  liquidationsDown?: true;
};

export type Settings = {
  network: NetworkId;
  /** LCD endpoints in use per network, tried in order. */
  lcd: Record<NetworkId, string[]>;
  /** The wallet's defaults per network. */
  lcdDefault: Record<NetworkId, string[]>;
  /** EVM JSON-RPC endpoints in use per network, and the defaults. */
  evm: Record<NetworkId, string[]>;
  evmDefault: Record<NetworkId, string[]>;
  /** Blockscout instances per network (empty: off), and the defaults. */
  evmIndex: Record<NetworkId, string[]>;
  evmIndexDefault: Record<NetworkId, string[]>;
  /** Solana endpoints for each network's cluster, and the defaults. */
  solana: Record<NetworkId, string[]>;
  solanaDefault: Record<NetworkId, string[]>;
  /** Each EVM chain's endpoints by chain key, and the defaults. */
  chains: Record<NetworkId, Record<string, string[]>>;
  chainsDefault: Record<NetworkId, Record<string, string[]>>;
  /** Each EVM chain's history indexes (Etherscan-style; empty: off), and the defaults. */
  chainHistory: Record<NetworkId, Record<string, string[]>>;
  chainHistoryDefault: Record<NetworkId, Record<string, string[]>>;
  /** Show USD values (Choice's price index). */
  prices: boolean;
  /** Minutes without activity before the wallet locks: 5, 15, 60 or 240. */
  autoLock: number;
  /** Notifications for tokens in and out, and the wallet's own transactions landing. */
  notify: NotifyMode;
  /** A notification when a position's mark comes within this percent of its liquidation
   *  price (0: off); checked in the background on the user's own endpoints. */
  liqAlert: number;
  /** Show the safety words on the unlock and approval screens (off unless turned on), and
   *  the words. */
  safetyWords: boolean;
  words: string;
  /** Turbo: when its standing swap approvals end (unix seconds; TURBO_FOREVER, until it's
   *  turned off), 0 when off or ended. */
  turbo: number;
};

/** What an account holds on one EVM chain (`chain` is its key). */
export type ChainHoldings = { chain: string; address: string; balances: Balance[]; down?: true };

/** How the Accounts list is laid out: pinned first, hidden folded away. Injective addresses. */
export type AccountPrefs = { pinned: string[]; hidden: string[] };

/** Who the background watcher follows: nobody, the account in use, or every account. */
export type NotifyMode = "off" | "active" | "all";

/** What the account in use showed last, each part with when (ms since 1970) it was read. */
export type SnapshotView = {
  balances?: { at: number; value: Replies["balances"] };
  staking?: { at: number; value: StakingSummary };
  activity?: { at: number; value: ActivityPage };
};

export type TxState = {
  state: "pending" | "success" | "failed";
  log?: string;
  /** Failed because the mark passed this kind of trigger order's price before it landed:
   *  what it was set for is there now, so closing at the mark is offered. */
  passed?: "take" | "stop";
};

/** What a site asked for, waiting for the user in an approval window. `origin` comes from
 *  the browser, never from the page. */
export type DappRequest = {
  id: string;
  origin: string;
  network: NetworkId;
  /** connect: see the account and ask for approvals. switch: move the wallet to `to`.
   *  add_chain: add `chain` to the list and move the site to it. sign: one of the vault's
   *  request kinds (`method` names it). */
  kind: "connect" | "switch" | "add_chain" | "sign";
  /** For sign: evm_transaction, evm_personal_sign, evm_typed_data, cosmos_direct,
   *  cosmos_amino or cosmos_arbitrary (ADR-036). */
  method?: string;
  /** For switch: the network asked for, and the chain on it (a key) for an EVM site. */
  to?: NetworkId;
  toChain?: string;
  /** For add_chain: the chain as it would be added (the list's details where it has the
   *  chain, else the site's), and the list's entry. */
  chain?: NewChain;
  listed?: ListedChain;
  /** The name the site gave, when it isn't the list's. */
  siteName?: string;
  /** For connect: a phishing blocklist names the site, so the wallet won't connect it. */
  blocked?: true;
};

/** Governance: proposals in voting (with the count so far), the newest finished ones, how
 *  this account voted by proposal ID (the chain's word while voting is open, the wallet's
 *  record after), and the INJ bonded, which turnout is a share of. */
export type GovView = { voting: Proposal[]; past: Proposal[]; votes: Record<string, VoteCast>; bonded: string | null };
export type { Proposal, VoteCast, VoteOptionName } from "@choice-wallet/chain";

/** A chain to add, as the form (or a site) gives it. */
export type NewChain = { chainId: number; name: string; symbol: string; rpc: string[]; explorer?: string; testnet: boolean };

/** A chain on chainlist.org's list. `rpc`: its https endpoints, those tracking least first.
 *  `llama`: DefiLlama's name (its price and logo). `flags`: the list's warnings, such as
 *  `reusedChainId`. */
export type ListedChain = {
  chainId: number;
  name: string;
  symbol: string;
  decimals: number;
  testnet: boolean;
  rpc: string[];
  explorer?: string;
  llama?: string;
  icon?: string;
  flags: string[];
  tvl?: number;
};

/** A signature request's approval screen: the vault's decode and the risk rules' verdict,
 *  as for the wallet's own sends. */
export type DappReview = Omit<SendReview, "display"> & {
  display: CosmosDisplay | EvmDisplay | { kind: string; [k: string]: unknown };
  /** A Cosmos tx's simulation: what it would move for this account (the fee apart), or why
   *  it would fail. */
  simulation?: { ok: true; changes: Coin[]; partial?: boolean } | { ok: false; error: string };
};

export type Connection = { origin: string; since: number };

/** What each request returns. */
export type Replies = {
  status: Status;
  generate: { phrase: string };
  create: Status;
  unlock: Status;
  lock: Status;
  add_account: Status;
  add_watch: Status;
  switch_account: Status;
  rename_account: Status;
  remove_account: Status;
  account_totals: Record<string, number>;
  account_prefs: AccountPrefs;
  set_account_pref: AccountPrefs;
  add_wallet: Status;
  rename_wallet: Status;
  reveal_secret: { phrase?: string; private_key?: string };
  change_password: Status;
  remove_wallet: Status;
  reset: Status;
  forgot_password: Status;
  settings: Settings;
  pick_chain: Status;
  chain_search: ListedChain[];
  add_chain: Status;
  remove_chain: Status;
  save_settings: Settings;
  /** Every balance; the UI applies `filter`. `prices` is the USD values setting. EVM-only
   *  tokens (denom `evm:0x…`) and CW20s (`cw20:inj1…`) are in the list; `evmDown` says the
   *  EVM endpoints didn't answer, so EVM-only tokens may be missing. */
  balances: {
    network: NetworkId;
    balances: Balance[];
    filter: TokenFilter;
    prices: boolean;
    evmDown?: true;
    /** The account's Solana side: its address and holdings (SOL first); `down` when the
     *  cluster couldn't be asked. Absent for an account with no Solana key. */
    solana?: { address: string; balances: Balance[]; down?: true };
    /** Each EVM chain beside Injective: the account's address there (the same 0x), its coin
     *  and USDC; `down` when the chain's endpoints didn't answer. */
    chains?: ChainHoldings[];
  };
  /** `[unix seconds, USD]`, oldest first; null when nothing charts this token. */
  price_chart: PricePoint[] | null;
  perp_markets: PerpMarket[];
  perp_book: PerpBook;
  perp_fees: FeeDiscount;
  perp_orders: { nonce: number; orders: OpenOrder[] }[];
  perp_all_orders: { nonce: number; market: string; orders: OpenOrder[] }[];
  other_balances: Required<Pick<Replies["balances"], "chains">> & Pick<Replies["balances"], "network" | "solana">;
  solana_activity: { items: ActivityItem[]; tokens: Record<string, TokenInfo>; next: string | null };
  /** `indexed`: an index looked for history; without one, only what the wallet sent there. */
  chain_activity: { items: ActivityItem[]; tokens: Record<string, TokenInfo>; next: number | null; indexed: boolean; indexDown?: true };
  bridge_reclaims: { hash: string; event: string; ready: boolean; at: number }[];
  prepare_bridge_reclaim: SendReview;
  snapshot: SnapshotView | null;
  seen: null;
  clear_clipboard_later: null;
  add_token: { denom: string; symbol: string; filter: TokenFilter };
  save_token_filter: TokenFilter;
  activity: ActivityPage;
  prepare_send: SendReview;
  contacts: Contact[];
  save_contact: Contact[];
  remove_contact: Contact[];
  check_recipient: RecipientCheck;
  swap_tokens: SwapToken[];
  swap_quote: SwapQuote;
  prepare_swap: SendReview;
  bridge_routes: BridgeRoutes;
  bridge_quote: BridgeQuote;
  prepare_bridge: SendReview;
  bridge_pending: BridgePending[];
  bridge_status: BridgeStatus;
  prepare_bridge_receive: SendReview;
  prepare_convert: SendReview;
  staking: StakingSummary;
  governance: GovView;
  prepare_vote: SendReview;
  approvals: ApprovalsSummary;
  prepare_revoke: SendReview;
  prepare_revoke_erc20: SendReview;
  prepare_revoke_evm: SendReview;
  inventory: InventoryView;
  prepare_subaccount_withdraw: SendReview;
  prepare_trading_move: SendReview;
  /** The kept logos by denom; `pending` while the host is fetching more. */
  token_logos: { logos: Record<string, string>; pending: boolean };
  prepare_perp_order: SendReview;
  prepare_perp_limit: SendReview;
  prepare_perp_cancel: SendReview;
  prepare_perp_trigger: SendReview;
  prepare_perp_margin: SendReview;
  prepare_perp_edit: SendReview;
  prepare_perp_cancel_all: SendReview;
  prepare_perp_close: SendReview;
  rescue: RescueSummary;
  set_rescue: RescueSummary;
  prepare_rescue_grant: SendReview;
  prepare_rescue: SendReview;
  nfts: NftList;
  add_nft_collection: NftList;
  prepare_nft_send: SendReview;
  prepare_cl_collect: SendReview;
  prepare_cl_remove: SendReview;
  prepare_cl_add: SendReview;
  prepare_stake: SendReview;
  /** Sent, or (for a Ledger account) what the device must sign first. */
  confirm_send: Sent | { device: DeviceRequest };
  ledger_signed: Sent;
  add_ledger: Status;
  add_ledger_solana: Status;
  tx_status: TxState;
  dapp_request: DappRequest;
  dapp_review: DappReview;
  dapp_answer: { done: true; hash?: string } | { device: DeviceRequest };
  dapp_ledger_signed: { done: true; hash?: string };
  connections: Connection[];
  disconnect: Connection[];
};

export type Reply<R extends UiRequest> = Replies[R["type"]];
