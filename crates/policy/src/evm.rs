//! Rules for EVM transactions, including calls to Injective's precompiles, which change
//! Cosmos-side state (grants, orderbook funds, stakes) that an EVM state diff doesn't show.

use choice_wallet_core::EthAddress;
use choice_wallet_evm::U256;
use choice_wallet_evm::request::{Call, TxRequest};
use choice_wallet_evm::{abi, erc20};
use choice_wallet_injective::cctp::{self, Cctp};
use choice_wallet_injective::chain::Network;
use choice_wallet_injective::{choice, positions, talis};
use serde_json::json;

use crate::addresses::{known_contract, recipient};
use crate::amounts::{Outflows, UNLIMITED, balance, balance_unread};
use crate::text::short;
use crate::{Assessment, Context, Finding, Level, finding, site};
use crate::{bridge, swap};

/// Injective precompiles.
const BANK: u8 = 0x64;
const EXCHANGE: u8 = 0x65;
const STAKING: u8 = 0x66;
const ORACLE: u8 = 0x67;
/// The spot swap precompile (v1.20.4): sells the caller's bank balance on one INJ orderbook
/// market, with no approve, and pays `recipient`.
const SWAP: u8 = 0x68;
/// `swapExactInputV1(address tokenIn, string marketId, uint256 amountIn, uint256 minOut,
/// address recipient, uint256 deadline)`.
const SWAP_EXACT_INPUT: [u8; 4] = 0x8d90dc37u32.to_be_bytes();

/// A precompile method: selector, canonical signature (checked in tests), level, and what it
/// does. Signatures from injective-core v1.20.3's precompile bindings; selectors computed by
/// viem.
struct Method {
    selector: [u8; 4],
    signature: &'static str,
    level: Level,
    what: &'static str,
}

const fn m(selector: u32, signature: &'static str, level: Level, what: &'static str) -> Method {
    Method {
        selector: selector.to_be_bytes(),
        signature,
        level,
        what,
    }
}

/// Exchange precompile approve: creates authz grants for the INJ orderbook.
const EXCHANGE_APPROVE: [u8; 4] = 0xd7ca8d06u32.to_be_bytes();

const EXCHANGE_METHODS: &[Method] = &[
    m(
        0xd7ca8d06,
        "approve(address,(uint8,(uint256,string)[],uint256)[])",
        Level::Red,
        "",
    ),
    m(
        0x3f79e2b1,
        "revoke(address,uint8[])",
        Level::Info,
        "Removes INJ orderbook permissions.",
    ),
    m(
        0xe441dec9,
        "deposit(address,string,string,uint256)",
        Level::Info,
        "Moves funds into your INJ orderbook account.",
    ),
    m(
        0xeb28c205,
        "withdraw(address,string,string,uint256)",
        Level::Info,
        "Moves funds from your INJ orderbook account to your wallet.",
    ),
    m(
        0x42eba2ed,
        "subaccountTransfer(address,string,string,string,uint256)",
        Level::Info,
        "Moves funds between your INJ orderbook subaccounts.",
    ),
    m(
        0xc01307d2,
        "externalTransfer(address,string,string,string,uint256)",
        Level::Amber,
        "Sends funds from your INJ orderbook account to another account.",
    ),
    m(
        0x8ff96af4,
        "increasePositionMargin(address,string,string,string,uint256)",
        Level::Info,
        "Adds margin to a position.",
    ),
    m(
        0xaf78360b,
        "decreasePositionMargin(address,string,string,string,uint256)",
        Level::Info,
        "Takes margin out of a position.",
    ),
    m(
        0xf642485e,
        "createSpotLimitOrder(address,(string,string,string,uint256,uint256,string,string,uint256))",
        Level::Red,
        "Places an order on the INJ orderbook.",
    ),
    m(
        0x29d3d0e4,
        "createSpotMarketOrder(address,(string,string,string,uint256,uint256,string,string,uint256))",
        Level::Red,
        "Places an order on the INJ orderbook.",
    ),
    m(
        0x4881c7c6,
        "batchCreateSpotLimitOrders(address,(string,string,string,uint256,uint256,string,string,uint256)[])",
        Level::Red,
        "Places orders on the INJ orderbook.",
    ),
    m(
        0x25bf6b92,
        "cancelSpotOrder(address,string,string,string,string)",
        Level::Info,
        "Cancels an order.",
    ),
    m(
        0x438051ab,
        "batchCancelSpotOrders(address,(string,string,string,int32,string)[])",
        Level::Info,
        "Cancels orders.",
    ),
    m(
        0x20c69837,
        "createDerivativeLimitOrder(address,(string,string,string,uint256,uint256,string,string,uint256,uint256))",
        Level::Red,
        "Places an order on the INJ orderbook.",
    ),
    m(
        0xb84857a1,
        "createDerivativeMarketOrder(address,(string,string,string,uint256,uint256,string,string,uint256,uint256))",
        Level::Red,
        "Places an order on the INJ orderbook.",
    ),
    m(
        0x79374eab,
        "batchCreateDerivativeLimitOrders(address,(string,string,string,uint256,uint256,string,string,uint256,uint256)[])",
        Level::Red,
        "Places orders on the INJ orderbook.",
    ),
    m(
        0x44b9bf3a,
        "cancelDerivativeOrder(address,string,string,string,int32,string)",
        Level::Info,
        "Cancels an order.",
    ),
    m(
        0x8b073525,
        "batchCancelDerivativeOrders(address,(string,string,string,int32,string)[])",
        Level::Info,
        "Cancels orders.",
    ),
    m(
        0xcb0b6590,
        "batchUpdateOrders(address,(string,string[],(string,string,string,int32,string)[],(string,string,string,uint256,uint256,string,string,uint256)[],string[],(string,string,string,int32,string)[],(string,string,string,uint256,uint256,string,string,uint256,uint256)[]))",
        Level::Red,
        "Places and cancels orders on the INJ orderbook.",
    ),
];

const STAKING_METHODS: &[Method] = &[
    m(
        0x03f24de1,
        "delegate(string,uint256)",
        Level::Info,
        "Stakes INJ with a validator.",
    ),
    m(
        0x8dfc8897,
        "undelegate(string,uint256)",
        Level::Info,
        "Starts unstaking; the INJ returns after the unbonding period.",
    ),
    m(
        0x7dd0209d,
        "redelegate(string,string,uint256)",
        Level::Info,
        "Moves a stake to another validator.",
    ),
    m(
        0x6636125e,
        "withdrawDelegatorRewards(string)",
        Level::Info,
        "Claims staking rewards.",
    ),
];

const APPROVE: [u8; 4] = erc20::APPROVE_SELECTOR;
const INCREASE_ALLOWANCE: [u8; 4] = 0x39509351u32.to_be_bytes();
const SET_APPROVAL_FOR_ALL: [u8; 4] = 0xa22cb465u32.to_be_bytes();
/// ERC721 `safeTransferFrom(address,address,uint256)` and its `bytes` form.
pub(crate) const SAFE_TRANSFER_FROM: [u8; 4] = erc20::SAFE_TRANSFER_FROM_SELECTOR;
const SAFE_TRANSFER_FROM_DATA: [u8; 4] = 0xb88d4fdeu32.to_be_bytes();
/// `transferFrom(address,address,uint256)`: ERC20's and ERC721's alike.
const TRANSFER_FROM: [u8; 4] = 0x23b872ddu32.to_be_bytes();
/// Permit2 `approve(address token, address spender, uint160 amount, uint48 expiration)`.
const PERMIT2_APPROVE: [u8; 4] = 0x87517c45u32.to_be_bytes();
/// Permit2's `invalidateNonces(address,address,uint48)`.
const PERMIT2_INVALIDATE: [u8; 4] = 0x65d9723cu32.to_be_bytes();
/// Permit2's `invalidateUnorderedNonces(uint256,uint256)`: SignatureTransfer's cancel.
const PERMIT2_INVALIDATE_UNORDERED: [u8; 4] = 0x3ff9dcb1u32.to_be_bytes();
/// Aave debt tokens' `approveDelegation(address,uint256)`: credit delegation on chain.
const APPROVE_DELEGATION: [u8; 4] = 0xc04a8a10u32.to_be_bytes();
/// ERC-6909 `setOperator(address,bool)`: the operator may move every id the account holds at
/// the contract.
const SET_OPERATOR_6909: [u8; 4] = 0x558a7297u32.to_be_bytes();
/// ERC-6909 `approve(address,uint256,uint256)`: an allowance of one id.
const APPROVE_6909: [u8; 4] = 0x426a8493u32.to_be_bytes();
/// ERC20 `transfer(address,uint256)`. Its exact form is `Call::Erc20Transfer`; any other form
/// reaches `contract_call`.
const TRANSFER: [u8; 4] = erc20::TRANSFER_SELECTOR;
/// ERC-1363 `approveAndCall(address,uint256)`: an `approve`, then a call to the spender.
const APPROVE_AND_CALL: [u8; 4] = 0x3177029fu32.to_be_bytes();
/// ERC-1363 `approveAndCall(address,uint256,bytes)`.
const APPROVE_AND_CALL_DATA: [u8; 4] = 0xcae9ca51u32.to_be_bytes();
/// `increaseApproval(address,uint256)`: older OpenZeppelin ERC20s' `increaseAllowance`.
const INCREASE_APPROVAL: [u8; 4] = 0xd73dd623u32.to_be_bytes();
/// ERC-777 `authorizeOperator(address)`: the operator may send all of the holder's tokens.
const AUTHORIZE_OPERATOR: [u8; 4] = 0x959b8c3fu32.to_be_bytes();
/// ERC-1155 `safeTransferFrom(address,address,uint256,uint256,bytes)`.
const SAFE_TRANSFER_1155: [u8; 4] = 0xf242432au32.to_be_bytes();
/// ERC-1155 `safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)`.
const SAFE_BATCH_TRANSFER_1155: [u8; 4] = 0x2eb2c2d6u32.to_be_bytes();
/// ERC-1363 `transferAndCall(address,uint256)`: a `transfer`, then a call to the recipient.
const TRANSFER_AND_CALL: [u8; 4] = 0x1296ee62u32.to_be_bytes();
/// ERC-677 / ERC-1363 `transferAndCall(address,uint256,bytes)`.
const TRANSFER_AND_CALL_DATA: [u8; 4] = 0x4000aea0u32.to_be_bytes();
/// ERC-1363 `transferFromAndCall(address,address,uint256)`.
const TRANSFER_FROM_AND_CALL: [u8; 4] = 0xd8fbe994u32.to_be_bytes();
/// ERC-1363 `transferFromAndCall(address,address,uint256,bytes)`.
const TRANSFER_FROM_AND_CALL_DATA: [u8; 4] = 0xc1d34b89u32.to_be_bytes();

/// Token calls a contract runs whatever their exact byte form: Solidity's decoder ignores
/// bytes after the arguments, and ABI coder v1 masks an address's padding. The rules read
/// each one only in its exact form, so any other form of these is graded as unreadable.
const TOKEN_CALLS: [([u8; 4], &str); 21] = [
    (APPROVE, "approve"),
    (INCREASE_ALLOWANCE, "increaseAllowance"),
    (SET_APPROVAL_FOR_ALL, "setApprovalForAll"),
    (SAFE_TRANSFER_FROM, "safeTransferFrom"),
    (SAFE_TRANSFER_FROM_DATA, "safeTransferFrom"),
    (TRANSFER_FROM, "transferFrom"),
    (PERMIT2_APPROVE, "Permit2 approve"),
    (TRANSFER, "transfer"),
    (APPROVE_AND_CALL, "approveAndCall"),
    (APPROVE_AND_CALL_DATA, "approveAndCall"),
    (INCREASE_APPROVAL, "increaseApproval"),
    (AUTHORIZE_OPERATOR, "authorizeOperator"),
    (SAFE_TRANSFER_1155, "safeTransferFrom"),
    (SAFE_BATCH_TRANSFER_1155, "safeBatchTransferFrom"),
    (TRANSFER_AND_CALL, "transferAndCall"),
    (TRANSFER_AND_CALL_DATA, "transferAndCall"),
    (TRANSFER_FROM_AND_CALL, "transferFromAndCall"),
    (TRANSFER_FROM_AND_CALL_DATA, "transferFromAndCall"),
    // Aave credit delegation: a debt token runs a trailing byte too (run-8).
    (APPROVE_DELEGATION, "approveDelegation"),
    // ERC-6909 grants (run-8).
    (SET_OPERATOR_6909, "setOperator"),
    (APPROVE_6909, "approve"),
];

/// Permit2: one address on every chain.
fn permit2() -> EthAddress {
    EthAddress::parse_hex("0x000000000022D473030F116dDEE9F6B43aC78BA3").expect("pinned")
}

/// The arguments of a call with a dynamic argument, read only in their canonical encoding.
fn args(data: &[u8], tys: &[abi::Ty]) -> Option<Vec<abi::Val>> {
    abi::decode(tys, data.get(4..)?).ok()
}

fn token_call_name(sel: &[u8; 4]) -> Option<&'static str> {
    TOKEN_CALLS.iter().find(|(s, _)| s == sel).map(|(_, name)| *name)
}

/// 32-byte argument `i` after the selector.
fn word(data: &[u8], i: usize) -> Option<&[u8]> {
    data.get(4 + 32 * i..4 + 32 * (i + 1))
}

fn address_arg(data: &[u8], i: usize) -> Option<EthAddress> {
    let w = word(data, i)?;
    w[..12]
        .iter()
        .all(|&b| b == 0)
        .then(|| EthAddress::from_bytes(w[12..].try_into().expect("20 bytes")))
}

/// An address argument as a precompile unpacks it: the word's low 20 bytes.
fn low_address_arg(data: &[u8], i: usize) -> Option<EthAddress> {
    Some(EthAddress::from_bytes(word(data, i)?[12..].try_into().ok()?))
}

fn uint_arg(data: &[u8], i: usize) -> Option<U256> {
    Some(U256::from_be_bytes(word(data, i)?.try_into().ok()?))
}

/// The precompile at `to`, if it's one of Injective's system addresses (0x…00 to 0x…ff).
/// Another wallet chain's own system contract that moves the caller's funds with no
/// allowance and no value attached (to an L1 address, an IBC channel, a HyperCore account),
/// which the rules don't read: by chain ID. Read as unread calls, red (run-3). `pinned`: the
/// chain is one the wallet ships (CCTP names it); on any other, an added chain, the OP-stack
/// predeploys are matched too, since most added EVM chains are OP-stack ones (run-6).
fn chain_system_contract(chain_id: u64, to: &EthAddress, pinned: bool) -> Option<&'static str> {
    let b = to.as_bytes();
    let low = |n: u16| b[..18].iter().all(|&x| x == 0) && u16::from_be_bytes([b[18], b[19]]) == n;
    let predeploy = |n: u8| b[0] == 0x42 && b[1..19].iter().all(|&x| x == 0) && b[19] == n;
    // The predeploys that send funds or messages off the chain: to L1, and (Superchain
    // interop, run-6) to another OP chain, burning the caller's tokens or ETH with no allowance.
    // The interop ones have no implementation on the shipped chains yet (read 2026-11-30), so
    // a call there reverts today; they are named for when it doesn't.
    let op_stack = || match () {
        () if predeploy(0x07) => Some("the L2 cross-domain messenger"),
        () if predeploy(0x10) => Some("the L2 standard bridge"),
        () if predeploy(0x14) => Some("the L2 ERC-721 bridge"),
        () if predeploy(0x16) => Some("the L2-to-L1 message passer"),
        () if predeploy(0x23) => Some("the L2-to-L2 cross-domain messenger"),
        () if predeploy(0x24) => Some("the Superchain ETH bridge"),
        () if predeploy(0x28) => Some("the Superchain token bridge"),
        () => None,
    };
    if !pinned {
        return op_stack();
    }
    match chain_id {
        // OP-stack chains (OP, Base, Unichain, World Chain, Ink, and their test networks).
        10 | 11_155_420 | 8453 | 84_532 | 130 | 1301 | 480 | 4801 | 57_073 | 763_373 => op_stack(),
        // Arbitrum: ArbSys (withdrawEth, sendTxToL1), ArbRetryableTx, the L2 gateway router,
        // and the gateways it routes to: called directly, a gateway's outboundTransfer burns
        // the caller's bridged tokens with no allowance too (run-4).
        42_161 | 421_614 => {
            let is = |h: &str| *to == EthAddress::from_bytes(hex20(h));
            match () {
                () if low(0x64) => Some("ArbSys"),
                () if low(0x6e) => Some("ArbRetryableTx"),
                () if chain_id == 42_161 && is("5288c571fd7ad117bea99bf60fe0846c4e84f933") => {
                    Some("the L2 gateway router")
                }
                () if chain_id == 421_614 && is("9fdd1c4e4aa24eec1d913fabea925594a20d43c7") => {
                    Some("the L2 gateway router")
                }
                () if chain_id == 42_161
                    && [
                        "09e9222e96e7b4ae2a407b98d48e330053351eee",
                        "096760f208390250649e3e8763348e783aef5562",
                        "6c411ad3e74de3e7bd422b94a27770f5b86c623b",
                    ]
                    .iter()
                    .any(|h| is(h)) =>
                {
                    Some("an L2 token gateway")
                }
                // Arbitrum Sepolia's: the router's default and WETH gateways and the custom
                // gateway, each naming that router as its own (read on chain).
                () if chain_id == 421_614
                    && [
                        "6e244cd02bbb8a6dbd7f626f05b2ef82151ab502",
                        "8ca1e1ac0f260bc4da7dd60aca6ca66208e642c5",
                        "cfb1f08a4852699a979909e22c30263ca249556d",
                    ]
                    .iter()
                    .any(|h| is(h)) =>
                {
                    Some("an L2 token gateway")
                }
                () => None,
            }
        }
        // Ethereum: the EIP-7002 withdrawal and EIP-7251 consolidation request predeploys,
        // which act on validators whose withdrawal address is the caller.
        1 | 11_155_111 => match () {
            () if *to == EthAddress::from_bytes(hex20("00000961ef480eb55e80d19ad83579a64c007002")) => {
                Some("the validator withdrawal request contract")
            }
            () if *to == EthAddress::from_bytes(hex20("0000bbddc7ce488642fb579f8b00f3a590007251")) => {
                Some("the validator consolidation request contract")
            }
            () => None,
        },
        // HyperEVM: CoreWriter, whose actions move HyperCore balances.
        999 | 998 => b.iter().all(|&x| x == 0x33).then_some("CoreWriter"),
        // Sei EVM's precompiles (bank, wasm, staking, gov, distribution, IBC, pointers, …).
        1329 | 1328 => (0x1001..=0x100c).any(low).then_some("a Sei precompile"),
        _ => None,
    }
}

/// A name at the start of a sentence ("the Talis auction" → "The Talis auction").
fn capitalized(s: &str) -> String {
    let mut out = s.to_owned();
    if let Some(first) = out.get_mut(0..1) {
        first.make_ascii_uppercase();
    }
    out
}

/// Seaport 1.6's `incrementCounter()` and `cancel(OrderComponents[])`.
const SEAPORT_INCREMENT_COUNTER: [u8; 4] = [0x5b, 0x34, 0xb9, 0x66];
/// Seaport's `validate(Order[])`: sent by the offerer, it lists orders with no signature.
const SEAPORT_VALIDATE: [u8; 4] = [0x88, 0x14, 0x77, 0x32];
/// Seaport's other canonical deployments (1.1, 1.4, 1.5). Each fills orders through what
/// was approved to it or to a conduit, as 1.6 does (run-7).
const OTHER_SEAPORTS: [&str; 3] = [
    "0x00000000006c3852cbEf3e08E8dF289169EdE581",
    "0x00000000000001ad428e4906aE43D8F9852d0dD6",
    "0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC",
];

/// Whether `a` is Seaport: 1.6, or one of its other canonical deployments.
fn seaport_at(a: &EthAddress) -> bool {
    *a == talis::seaport()
        || OTHER_SEAPORTS
            .iter()
            .any(|s| EthAddress::parse_hex(s).is_ok_and(|x| x == *a))
}
const SEAPORT_CANCEL: [u8; 4] = [0xfd, 0x9f, 0x1e, 0x10];

/// 20 bytes from 40 hex digits (a constant written in source).
fn hex20(h: &str) -> [u8; 20] {
    let mut out = [0u8; 20];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&h[2 * i..2 * i + 2], 16).expect("hex");
    }
    out
}

fn system_address(to: &EthAddress) -> Option<u8> {
    let b = to.as_bytes();
    b[..19].iter().all(|&x| x == 0).then_some(b[19])
}

/// The EVM chain a transaction is for, as the rules need it.
#[derive(Debug, Clone, Copy)]
pub struct EvmSide<'a> {
    /// The Injective network, when the chain is Injective EVM: its precompiles and Choice's
    /// swap contracts are there.
    pub injective: Option<&'a Network>,
    /// CCTP on the chain's network, and the chain as CCTP names it.
    pub cctp: Option<(&'a Cctp, &'a cctp::EvmChain)>,
}

impl<'a> EvmSide<'a> {
    /// Injective EVM on network `n`.
    pub fn injective(n: &'a Network) -> Self {
        Self {
            injective: Some(n),
            cctp: Some((&n.cctp, &n.cctp.evm[0])),
        }
    }

    /// The name of a contract the wallet pins on this chain (Talis's on Injective EVM).
    fn name(&self, a: &EthAddress) -> Option<&'static str> {
        self.injective.and_then(|n| n.talis.name(a))
    }

    /// A contract as a sentence names it: by name when pinned, else "contract 0x12…cdef".
    fn contract(&self, a: &EthAddress) -> String {
        self.name(a)
            .map_or_else(|| format!("contract {}", short(&a.to_checksum_hex())), str::to_owned)
    }
}

/// Grade an EVM transaction on `chain`.
pub fn evm_transaction(req: &TxRequest, chain: &EvmSide<'_>, ctx: &Context) -> Assessment {
    let tx = &req.tx;
    let to = tx.to.to_checksum_hex();
    let mut out = site(ctx);
    let mut outflows = Outflows::default();
    let network = chain.injective;
    let swapped = network.and_then(|n| choice::swap(&n.choice, &tx.to, tx.value, &tx.data));
    // A swap that pays this account trades value rather than giving it away: its input isn't
    // counted as leaving. Its findings say what comes back.
    let to_self = matches!(&swapped, Some(Ok(s)) if swap::to_self(s, &req.from));
    if !tx.value.is_zero() && !to_self {
        outflows.add("native", tx.value);
    }
    let bridged = chain.cctp.and_then(|(c, _)| cctp::burn(c, &tx.to, tx.value, &tx.data));
    let minted = chain
        .cctp
        .and_then(|(c, _)| cctp::receive(c, &tx.to, tx.value, &tx.data));
    let decreased = network.and_then(|n| positions::decrease(&n.choice, &tx.to, tx.value, &tx.data));
    let increased = network.and_then(|n| positions::increase(&n.choice, &tx.to, tx.value, &tx.data));
    match (&swapped, &bridged, &minted, network, chain.cctp) {
        (Some(read), _, _, Some(n), _) => swap::swap(&n.choice, &req.from, tx.value, read, ctx, &mut out),
        (_, Some(read), _, _, Some((c, local))) => {
            bridge::burn(c, local, &req.from, read, ctx, &mut out, &mut outflows);
        }
        (_, _, Some(read), _, Some((c, local))) => bridge::receive(c, local, &req.from, read, &mut out),
        _ => match (&decreased, tx.call_kind()) {
            (Some(d), _) => position_decrease(d, &req.from, ctx, &mut out),
            (None, _) if let Some(i) = &increased => position_increase(i, &req.from, ctx, &mut out, &mut outflows),
            (None, Call::Transfer) => recipient(ctx, &to, None, &mut out),
            (None, Call::Erc20Transfer { to: r, amount }) => {
                recipient(ctx, &r.to_checksum_hex(), None, &mut out);
                outflows.add(&to, amount);
            }
            (None, Call::Contract { selector }) => {
                contract_call(req, selector, chain, ctx, &mut out, &mut outflows);
            }
        },
    }
    // Native coin a call carries besides what its calldata reads as. A token call never
    // needs it, so there it is a warning; Choice's swaps and CCTP have their own rules.
    if !tx.value.is_zero() && !tx.data.is_empty() && swapped.is_none() && bridged.is_none() && minted.is_none() {
        let token_call = matches!(tx.call_kind(), Call::Erc20Transfer { .. })
            || tx.data.first_chunk::<4>().is_some_and(|s| token_call_name(s).is_some());
        let amount = format!("{} {}", coin_units(&tx.value), ctx.token_name("native"));
        out.push(finding(
            "value_with_call",
            if token_call { Level::Amber } else { Level::Info },
            if token_call {
                format!("Also sends {amount} to {}, besides the token call.", short(&to))
            } else {
                format!("Sends {amount} to {}.", chain.contract(&tx.to))
            },
            json!({ "value": tx.value.to_string(), "to": to }),
        ));
    }
    outflows.check(ctx, &mut out);
    if let Some(moves) = &ctx.evm_transfers {
        simulated(moves, req, ctx, &mut out);
    }
    // Failing in the simulation (run-5): a call the wallet can't read may do otherwise once
    // signed, and nothing shows what it would move.
    if ctx.evm_simulation_reverted {
        // Any call with data: what the wallet reads of it is what the bytes say, not what the
        // contract runs, so only the simulation shows what it moves, and it didn't run.
        let unread = !req.tx.data.is_empty();
        out.push(finding(
            "simulation_reverted",
            if unread { Level::Red } else { Level::Amber },
            if unread {
                "It fails in simulation, so nothing shows what this call would move once signed.".into()
            } else {
                "It fails in simulation: it would likely fail on chain too, and still cost its fee.".into()
            },
            json!({}),
        ));
    }
    // Its answer unreadable (run-6): read as the network being down before, so a site whose
    // call made the answer too large kept an unread call amber.
    if ctx.evm_simulation_unread && !ctx.evm_simulation_reverted && !req.tx.data.is_empty() {
        out.push(finding(
            "simulation_unread",
            Level::Red,
            "The simulation's answer couldn't be read, so nothing shows what this call would move once signed.".into(),
            json!({}),
        ));
    }
    // The amount plus the most gas could cost, against the native balance.
    let max_gas = U256::product(u128::from(tx.gas_limit), tx.max_fee_per_gas);
    if let Some(bal) = balance(ctx, "native") {
        if tx.value.checked_add(&max_gas).is_none_or(|need| need > bal) {
            out.push(finding(
                "gas_over_balance",
                Level::Amber,
                "The amount plus the maximum fee is more than this account holds.".into(),
                json!({ "value": tx.value.to_string(), "max_gas_cost": max_gas.to_string(), "balance": bal.to_string() }),
            ));
        }
    } else if balance_unread(ctx, "native") && !out.iter().any(|f| f.rule == "balance_unread") {
        // Unread, it is weighed as unknown, never as covered (run-8 NV12).
        out.push(finding(
            "balance_unread",
            Level::Amber,
            "The wallet couldn't read how much this account holds, so it can't tell whether it covers the amount and the maximum fee.".into(),
            json!({ "token": "native", "value": tx.value.to_string(), "max_gas_cost": max_gas.to_string() }),
        ));
    }
    Assessment::from(out)
}

/// Infinity's stand-in recipient for whoever calls the position manager
/// (`ActionConstants.MSG_SENDER`): PancakeSwap's own planner pays a removal to it. `0x…02`, the
/// manager itself (`ADDRESS_THIS`), leaves the tokens for anyone to sweep, and stays red.
const MSG_SENDER: [u8; 20] = {
    let mut a = [0u8; 20];
    a[19] = 1;
    a
};

/// Findings about liquidity (or only fees) taken out of a position in Choice's EVM pools: who
/// gets it, and the floor on what a removal frees. Nothing leaves the account itself. A site's
/// minimums can't be weighed against the price, so its removal is a warning.
fn position_decrease(d: &positions::Decrease, from: &EthAddress, ctx: &Context, out: &mut Vec<Finding>) {
    let id = d.token_id.to_string();
    out.push(finding(
        "position_decrease",
        Level::Info,
        if d.collects_only() {
            format!("Collects the fees position #{id} has earned in Choice's pools.")
        } else {
            format!("Takes liquidity out of position #{id} in Choice's pools, with its fees. At least the minimums shown come out, or nothing happens.")
        },
        json!({ "token_id": id, "liquidity": d.liquidity.to_string() }),
    ));
    if d.recipient != *from && d.recipient != EthAddress::from_bytes(MSG_SENDER) {
        let r = d.recipient.to_checksum_hex();
        out.push(finding(
            "position_recipient",
            Level::Red,
            format!("This pays position #{id}'s tokens to {}, not this account.", short(&r)),
            json!({ "recipient": r }),
        ));
    }
    if !d.collects_only() && d.amount0_min.is_zero() && d.amount1_min.is_zero() {
        out.push(finding(
            "position_no_minimum",
            Level::Amber,
            format!("Taking liquidity out of position #{id} has no minimum: a price moved against you first could leave you less."),
            json!({}),
        ));
    } else if !d.collects_only() && ctx.origin.is_some() {
        out.push(finding(
            "position_site_minimums",
            Level::Amber,
            format!("The site set the minimums for position #{id}. The wallet can't check them against the price: low ones let a price moved against you first leave you less."),
            json!({}),
        ));
    }
}

/// Findings about liquidity added to a position in Choice's EVM pools: at most its caps leave
/// this account, to the pool, counted against what it holds. A site's caps can't be weighed
/// against the price, so its add is a warning.
fn position_increase(
    i: &positions::Increase,
    from: &EthAddress,
    ctx: &Context,
    out: &mut Vec<Finding>,
    outflows: &mut Outflows,
) {
    let id = i.token_id.to_string();
    out.push(finding(
        "position_increase",
        Level::Info,
        format!("Adds liquidity to position #{id} in Choice's pools: at most the amounts shown leave this account, and its fees are collected."),
        json!({ "token_id": id, "liquidity": i.liquidity.to_string() }),
    ));
    // The manager lets anyone the owner approved add, and what is added becomes the owner's:
    // a site's add is checked against who holds the position (run-8). The wallet's own add
    // checks that before it asks.
    if ctx.origin.is_some() {
        match ctx.cl_position_owners.get(&id).map(|o| EthAddress::parse_hex(o)) {
            Some(Ok(owner)) if owner == *from => {}
            Some(Ok(owner)) => {
                let o = owner.to_checksum_hex();
                out.push(finding(
                    "position_not_owned",
                    Level::Red,
                    format!("Position #{id} belongs to {}: what you add becomes theirs.", short(&o)),
                    json!({ "token_id": id, "owner": o }),
                ));
            }
            _ => out.push(finding(
                "position_owner_unread",
                Level::Amber,
                format!("The wallet couldn't check who holds position #{id}: what you add goes to whoever does."),
                json!({ "token_id": id }),
            )),
        }
    }
    if ctx.origin.is_some() {
        out.push(finding(
            "position_site_caps",
            Level::Amber,
            format!("The site set the most this add to position #{id} may take of each token. The wallet can't check that against the price: high caps let a price moved against you first take more."),
            json!({}),
        ));
    }
    outflows.add(&i.currency0.to_checksum_hex(), i.amount0_max);
    outflows.add(&i.currency1.to_checksum_hex(), i.amount1_max);
}

/// A transfer of a position this account owns, or an approval to take one, at Choice's CL
/// position manager: Red, since a position carries all its liquidity and fees (run-8). A move
/// to this account itself, a move of another account's position, and an approval for no one
/// (a revoke) are left to the ordinary NFT rules. True when it graded the call.
fn position_handover(
    req: &TxRequest,
    sel: [u8; 4],
    data: &[u8],
    manager: &str,
    ctx: &Context,
    out: &mut Vec<Finding>,
) -> bool {
    match sel {
        SAFE_TRANSFER_FROM | SAFE_TRANSFER_FROM_DATA | TRANSFER_FROM => {
            let (Some(from), Some(dest), Some(id)) = (address_arg(data, 0), address_arg(data, 1), uint_arg(data, 2))
            else {
                return false;
            };
            if from != req.from || dest == req.from {
                return false;
            }
            let dest = dest.to_checksum_hex();
            recipient(ctx, &dest, None, out);
            out.push(finding(
                "position_give",
                Level::Red,
                format!(
                    "Gives position #{id} in Choice's pools, with all its liquidity and fees, to {}.",
                    short(&dest)
                ),
                json!({ "collection": manager, "to": dest, "token_id": id.to_string() }),
            ));
            true
        }
        // An operator over every position the account holds, Seaport included: red, as an
        // approval of one is and as PermitForAll at the manager is (run-9). A revoke stays the
        // ordinary NFT rule's Info.
        SET_APPROVAL_FOR_ALL if data.len() == 68 => {
            let (Some(operator), Some(flag)) = (address_arg(data, 0), uint_arg(data, 1)) else {
                return false;
            };
            if flag.is_zero() {
                return false;
            }
            let who = if operator == talis::seaport() {
                "Seaport".to_owned()
            } else {
                short(&operator.to_checksum_hex())
            };
            out.push(finding(
                "position_approve",
                Level::Red,
                format!(
                    "Lets {who} take every position this account holds in Choice's pools, now and later, with all their liquidity and fees."
                ),
                json!({ "collection": manager, "operator": operator.to_checksum_hex() }),
            ));
            true
        }
        APPROVE => {
            let (Some(spender), Some(id)) = (address_arg(data, 0), uint_arg(data, 1)) else {
                return false;
            };
            if spender == EthAddress::from_bytes([0; 20]) {
                return false;
            }
            let spender = spender.to_checksum_hex();
            out.push(finding(
                "position_approve",
                Level::Red,
                format!(
                    "Lets {} take position #{id} in Choice's pools, with all its liquidity and fees.",
                    short(&spender)
                ),
                json!({ "collection": manager, "spender": spender, "token_id": id.to_string() }),
            ));
            true
        }
        _ => false,
    }
}

/// Dollars for a review: whole above 100, else to the cent.
pub(crate) fn usd(v: f64) -> String {
    if v >= 100.0 {
        format!("{:.0}", v)
    } else {
        format!("{:.2}", v)
    }
}

/// An amount of an EVM chain's coin (18 decimals on every chain the wallet signs on).
/// What the node's simulation shows leaving the account, netted per token. A call that sends
/// the account's tokens away and brings nothing back is a payment at best; when some go anywhere but the
/// contract called (another address, or burned), it is how an approval or deposit is drained.
fn simulated(moves: &[crate::EvmTransfer], req: &TxRequest, ctx: &Context, out: &mut Vec<Finding>) {
    let me = req.from.to_checksum_hex().to_lowercase();
    let called = req.tx.to.to_checksum_hex().to_lowercase();
    let zero = format!("0x{}", "0".repeat(40));
    // Only part of the simulation was read: what it shows can't say what the rest moves.
    if ctx.evm_transfers_partial {
        out.push(finding(
            "simulation_partial",
            Level::Red,
            "The simulation moves more than the wallet could read. It can't say what leaves your account.".into(),
            json!({ "moves_read": moves.len() }),
        ));
    }
    // Each token's moves, netted for the account first: what leaves and comes back in the
    // same token (the call's own value bounced back, say) is neither a loss nor a return
    // (review-3). An NFT nets by its ID. An amount that doesn't parse counts as all leaving.
    // A mint (a Transfer from the zero address) never offsets what leaves: some tokens log one
    // inside every transfer for interest already in the balance (Aave's aTokens), so a drain of
    // up to that much would net to nothing.
    let key = |m: &crate::EvmTransfer| (m.token.clone(), m.nft.then(|| m.id.clone()).flatten());
    // Per token: (everything in, everything in but mints, out).
    let mut net: std::collections::BTreeMap<_, (U256, U256, U256)> = std::collections::BTreeMap::new();
    for m in moves.iter().filter(|m| (m.from == me) != (m.to == me)) {
        let e = net.entry(key(m)).or_insert((U256::ZERO, U256::ZERO, U256::ZERO));
        let amount = U256::from_dec_str(&m.amount);
        if m.to == me {
            let a = amount.unwrap_or(U256::ZERO);
            e.0 = e.0.checked_add(&a).unwrap_or(U256::MAX);
            if m.from != zero {
                e.1 = e.1.checked_add(&a).unwrap_or(U256::MAX);
            }
        } else {
            e.2 = e.2.checked_add(&amount.unwrap_or(U256::MAX)).unwrap_or(U256::MAX);
        }
    }
    let gone: Vec<&crate::EvmTransfer> = moves
        .iter()
        .filter(|m| m.from == me && m.to != me && net.get(&key(m)).is_some_and(|(_, i, o)| o > i))
        .collect();
    // Something comes back only when the wallet can value it: the chain's coin or a token it
    // lists, not an NFT or a token anyone can mint and log a Transfer of (run-4), and only
    // when more of it comes in than goes out.
    // What nets in of a token, and what that is worth in dollars at the host's price floor
    // (the base units a dollar buys), where it gave one.
    let net_in = |m: &crate::EvmTransfer| {
        net.get(&key(m))
            .map_or(U256::ZERO, |(i, _, o)| i.checked_sub(o).unwrap_or(U256::ZERO))
    };
    let net_out = |m: &crate::EvmTransfer| {
        net.get(&key(m))
            .map_or(U256::ZERO, |(_, i, o)| o.checked_sub(i).unwrap_or(U256::ZERO))
    };
    let dollars = |token: &str, amount: &U256| {
        ctx.price_floors
            .get(token)
            .and_then(|f| f.parse::<f64>().ok())
            .filter(|f| *f > 0.0)
            .map(|f| amount.to_string().parse::<f64>().unwrap_or(f64::MAX) / f)
    };
    // Dust is nothing (review-3 left this open; run-5's Seaport floor closes it here too): at
    // most a millionth of one token whatever it's worth, or under a dollar's worth where the
    // host priced it. Else a site keeps a drain amber by paying back a sliver of a listed token,
    // or the account's own coin wrapped.
    let dust = |m: &crate::EvmTransfer| {
        let decimals = if m.token == "native" {
            18
        } else {
            ctx.decimals.get(&m.token).copied().unwrap_or(0)
        };
        let millionth = U256::from_u128(10u128.pow(u32::from(decimals.saturating_sub(6).min(38))));
        let amount = net_in(m);
        amount <= millionth || dollars(&m.token, &amount).is_some_and(|d| d < 1.0)
    };
    let back: Vec<&crate::EvmTransfer> = moves
        .iter()
        .filter(|m| {
            m.to == me
                && m.from != me
                && !m.nft
                && (m.token == "native" || ctx.symbols.contains_key(&m.token))
                && net.get(&key(m)).is_some_and(|(i, _, o)| i > o)
                && !dust(m)
        })
        .collect();
    if gone.is_empty() {
        return;
    }
    if !back.is_empty() {
        let to: std::collections::BTreeSet<&str> = gone.iter().map(|m| m.to.as_str()).collect();
        let to_text = to.iter().map(|t| short(t)).collect::<Vec<_>>().join(", ");
        // What each token, once, nets out of the account (or in) is worth at the host's
        // prices, and whether some of it has none (an NFT never has one).
        let worth = |xs: &[&crate::EvmTransfer], amount: &dyn Fn(&crate::EvmTransfer) -> U256| {
            let mut seen = std::collections::BTreeSet::new();
            let (mut total, mut unpriced) = (0.0, false);
            for m in xs {
                if seen.insert(key(m)) {
                    match if m.nft { None } else { dollars(&m.token, &amount(m)) } {
                        Some(d) => total += d,
                        None => unpriced = true,
                    }
                }
            }
            (total, unpriced)
        };
        let params = json!({ "to": to, "back": back.iter().map(|m| &m.token).collect::<Vec<_>>() });
        // What comes back is weighed against the priced part of what leaves, as a site's swap
        // minimum is: a trade far below it is how a drain looks. Something unpriced leaving
        // can only add to that loss, so it never cancels the weighing: else one Transfer log of
        // a token without a price, which any contract in the call can emit, keeps a drain amber
        // (run-6). Something unpriced coming back can't be counted, so then the wallet can't
        // weigh it and says so.
        let ((out_usd, out_unpriced), (in_usd, in_unpriced)) = (worth(&gone, &net_out), worth(&back, &net_in));
        if out_usd > 0.0 && !in_unpriced {
            let lost_bps = ((out_usd - in_usd) / out_usd * 10_000.0).round() as i64;
            let both = format!(
                "Simulated: about ${}{} leaves your account for {to_text} and about ${} comes back.",
                usd(out_usd),
                if out_unpriced {
                    ", and more the wallet can't price,"
                } else {
                    ""
                },
                usd(in_usd)
            );
            if out_unpriced && lost_bps < crate::swap::LOST_WARN_BPS {
                // A fair trade for the priced part, with something unpriced leaving as well.
                out.push(finding(
                    "simulated_trade",
                    Level::Amber,
                    format!("{both} The wallet can't weigh the rest."),
                    params,
                ));
            } else if lost_bps >= crate::swap::LOST_WARN_BPS {
                let level = if lost_bps >= crate::swap::LOST_RED_BPS {
                    Level::Red
                } else {
                    Level::Amber
                };
                out.push(finding(
                    "simulated_value_lost",
                    level,
                    format!("{both} You would lose about {}% of it.", lost_bps / 100),
                    json!({ "to": to, "lost_bps": lost_bps, "out_usd": out_usd, "in_usd": in_usd }),
                ));
            } else {
                out.push(finding("simulated_trade", Level::Amber, both, params));
            }
            return;
        }
        // A trade the wallet can't weigh: nothing priced leaves, or something comes back that
        // it has no price for.
        out.push(finding(
            "simulated_trade",
            Level::Amber,
            format!(
                "Simulated: tokens leave your account for {to_text} and {} comes back. The wallet can't weigh one against the other.",
                back.iter()
                    .map(|m| ctx.token_name(&m.token))
                    .collect::<std::collections::BTreeSet<_>>()
                    .into_iter()
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            params,
        ));
        return;
    }
    let tokens = gone
        .iter()
        .map(|m| m.token.as_str())
        .collect::<std::collections::BTreeSet<_>>();
    // What the called contract passes on, in the same simulation, of a token it took from the
    // account: routing a drain through the contract the user calls (a router pulling an
    // allowance to itself and then sweeping it on) is the same drain as sending it there
    // directly (run-6).
    let forwarded = gone.iter().filter(|m| m.to == called).find_map(|m| {
        moves
            .iter()
            .find(|f| f.from == called && f.to != me && f.token == m.token && (!m.nft || f.id == m.id))
    });
    if let Some(m) = gone.iter().find(|m| m.to != called).copied().or(forwarded) {
        let what = match (m.to == zero, m.from == called) {
            (true, false) => "Some are burned".to_string(),
            (true, true) => "The contract you call burns them".to_string(),
            (false, false) => format!("Some go to {}, not to the contract you call", short(&m.to)),
            (false, true) => format!("The contract you call passes them to {}", short(&m.to)),
        };
        out.push(finding(
            "simulated_loss",
            Level::Red,
            format!("Simulated: tokens leave your account and nothing the wallet can value comes back. {what}."),
            json!({ "to": m.to, "token": m.token, "amount": m.amount, "tokens": tokens }),
        ));
    } else {
        out.push(finding(
            "simulated_payment",
            Level::Amber,
            "Simulated: tokens leave your account for this contract and nothing the wallet can value comes back."
                .into(),
            json!({ "contract": called, "tokens": tokens }),
        ));
    }
}

pub(crate) fn coin_units(v: &U256) -> String {
    units(v, 18)
}

/// `v` base units of a token with `decimals` decimals, in whole tokens.
pub(crate) fn units(v: &U256, decimals: u8) -> String {
    let d = usize::from(decimals);
    if d == 0 {
        return v.to_string();
    }
    let s = format!("{:0>width$}", v.to_string(), width = d + 1);
    let (whole, frac) = s.split_at(s.len() - d);
    match frac.trim_end_matches('0') {
        "" => whole.to_owned(),
        f => format!("{whole}.{f}"),
    }
}

fn contract_call(
    req: &TxRequest,
    selector: Option<[u8; 4]>,
    chain: &EvmSide<'_>,
    ctx: &Context,
    out: &mut Vec<Finding>,
    outflows: &mut Outflows,
) {
    let network = chain.injective;
    let tx = &req.tx;
    let data = tx.data.as_slice();
    let to = tx.to.to_checksum_hex();
    let choice = network.map(|n| &n.choice);
    if network.is_none()
        && let Some(name) = chain_system_contract(tx.chain_id, &tx.to, chain.cctp.is_some())
    {
        out.push(finding(
            "chain_system_contract",
            Level::Red,
            format!("Calls {name}, a system contract of this chain the wallet can't read. It can move your funds."),
            json!({ "contract": to, "name": name }),
        ));
        return;
    }
    if let Some(n) = system_address(&tx.to) {
        // A precompile takes coins from the bank balance, never as value: value sent with the
        // call lands on the precompile's own address, where no key can spend it (run-6). The
        // window shows it as the call's amount beside a deposit or stake sentence, so say so.
        if !tx.value.is_zero() {
            out.push(finding(
                "precompile_value",
                Level::Red,
                format!(
                    "Also sends {} {} to the precompile's own address, where no one can spend it. The call doesn't use it.",
                    coin_units(&tx.value),
                    ctx.token_name("native")
                ),
                json!({ "precompile": to, "value": tx.value.to_string() }),
            ));
        }
        if n == SWAP && network.is_some() {
            orderbook_swap(req, ctx, out, outflows);
            return;
        }
        out.push(system_call(req, n, selector, network.is_some()));
        return;
    }
    let Some(sel) = selector else {
        out.push(finding(
            "short_calldata",
            Level::Amber,
            "Calls a contract with data too short to name a function.".into(),
            json!({ "to": to }),
        ));
        return;
    };
    // Choice's CL position manager holds each position as an NFT with all its liquidity and
    // fees: giving one away is never an ordinary NFT gift (run-8).
    let at_manager = choice.and_then(|c| c.cl_position_manager()) == Some(tx.to);
    if at_manager && position_handover(req, sel, data, &to, ctx, out) {
        return;
    }
    // A well-formed call whose reading here would say less than it may do: graded below as
    // one the wallet can't read, not as a malformed token call.
    let mut read_as_unread = false;
    match sel {
        APPROVE | INCREASE_ALLOWANCE | INCREASE_APPROVAL | APPROVE_AND_CALL | APPROVE_AND_CALL_DATA
            if data.len() == 68
                || (sel == APPROVE_AND_CALL_DATA
                    && args(data, &[abi::Ty::Word, abi::Ty::Word, abi::Ty::Bytes]).is_some()) =>
        {
            if let (Some(spender), Some(amount)) = (address_arg(data, 0), uint_arg(data, 1)) {
                // approve(address(0), id) clears an ERC721 token's approval (no ERC20 spends for
                // the zero address).
                if sel == APPROVE && spender == EthAddress::from_bytes([0; 20]) {
                    out.push(finding(
                        "approval_clear",
                        Level::Info,
                        format!("Clears the approval on NFT #{amount} of this collection."),
                        json!({ "collection": to, "token_id": amount.to_string() }),
                    ));
                    return;
                }
                // approve(spender, 0) takes an ERC20 allowance back, but on an ERC721 the same
                // bytes approve `spender` for NFT #0, which it can then take. Only a token the
                // wallet itself vouches for (its own revoke or approval, or the chain's pinned
                // USDC) reads as a revoke.
                let vouched = ctx.erc20_contracts.iter().any(|c| c.eq_ignore_ascii_case(&to))
                    || chain.cctp.is_some_and(|(_, local)| local.usdc() == tx.to);
                if sel == APPROVE && amount.is_zero() && !vouched {
                    let s = spender.to_checksum_hex();
                    out.push(finding(
                        "approve_zero_ambiguous",
                        Level::Amber,
                        format!(
                            "On a token, removes {0}'s allowance. On an NFT collection, lets {0} take NFT #0.",
                            short(&s)
                        ),
                        json!({ "contract": to, "spender": s }),
                    ));
                    if !known_contract(ctx, &to) {
                        out.push(finding(
                            "new_contract",
                            Level::Info,
                            format!("First interaction with {}.", chain.contract(&tx.to)),
                            json!({ "contract": to }),
                        ));
                    }
                    return;
                }
                let named = network
                    .and_then(|n| swap::known_name(&n.choice, &spender))
                    .or_else(|| (spender == permit2()).then_some("Permit2"))
                    .or_else(|| chain.cctp.and_then(|(c, _)| bridge::known_name(c, &spender)))
                    .or_else(|| (spender == talis::seaport()).then_some("Seaport"))
                    .or_else(|| chain.name(&spender));
                let mut allowance = erc20_allowance(
                    ctx,
                    &to,
                    &spender.to_checksum_hex(),
                    named,
                    amount,
                    sel == APPROVE || sel == APPROVE_AND_CALL || sel == APPROVE_AND_CALL_DATA,
                );
                // On an ERC721 the same bytes let `spender` take NFT #amount: both readings,
                // unless the wallet vouches for the token as an ERC20 (review-3). An amount read
                // as unlimited is red already, and keeps its one reading.
                if sel == APPROVE && !vouched && amount < UNLIMITED {
                    let who = named.map_or_else(|| short(&spender.to_checksum_hex()), str::to_owned);
                    allowance.message = format!(
                        "On a token: {} On an NFT collection, lets {who} take NFT #{amount}.",
                        allowance.message
                    );
                    allowance.params["token_id"] = json!(amount.to_string());
                }
                // The wallet's own approval of a token it vouches for to Permit2, one of Choice's
                // contracts or Circle's bridge, capped within the balance: said, not warned of.
                // A site's, or one to any other spender, stays amber.
                let ours = spender == permit2()
                    || network.is_some_and(|n| swap::known_name(&n.choice, &spender).is_some())
                    || chain
                        .cctp
                        .is_some_and(|(c, _)| bridge::known_name(c, &spender).is_some());
                if ctx.origin.is_none() && vouched && ours && allowance.rule == "allowance" {
                    let who = named.map_or_else(|| short(&spender.to_checksum_hex()), str::to_owned);
                    allowance.level = Level::Info;
                    allowance.message = format!("Lets {who} move up to this amount of this token.");
                }
                // Turbo: the wallet's own approval of all of a token it vouches for, to Permit2
                // alone. Permit2 moves it only for whoever it lets, which the host checks is no
                // one but Choice (and the rule below is red if not).
                if ctx.origin.is_none() && ctx.turbo_until > 0 && vouched && spender == permit2() && amount >= UNLIMITED
                {
                    allowance.rule = "turbo_allowance";
                    allowance.level = Level::Info;
                    allowance.message =
                        "Turbo: lets Permit2 move all of this token, until you revoke it, for whoever Permit2 lets spend it.".into();
                }
                out.push(allowance);
                // Funding Permit2 funds whoever Permit2 already lets spend the token, as the
                // host found (run-5): they can take it before the site's own use does.
                if spender == permit2() && !amount.is_zero() {
                    if !ctx.permit2_spenders.is_empty() {
                        let names = ctx
                            .permit2_spenders
                            .iter()
                            .take(3)
                            .map(|s| short(s))
                            .collect::<Vec<_>>()
                            .join(", ");
                        out.push(finding(
                            "permit2_rearms",
                            Level::Red,
                            format!("Permit2 already lets {names} spend this token: this approval lets them take it."),
                            json!({ "spenders": ctx.permit2_spenders }),
                        ));
                    } else if ctx.permit2_unchecked {
                        out.push(finding(
                            "permit2_unchecked",
                            Level::Amber,
                            "The wallet couldn't check who else Permit2 lets spend this token. One could take what this approves.".into(),
                            json!({}),
                        ));
                    }
                }
                return;
            }
        }
        AUTHORIZE_OPERATOR if data.len() == 36 => {
            if let Some(operator) = address_arg(data, 0) {
                let operator = operator.to_checksum_hex();
                out.push(finding(
                    "token_operator",
                    Level::Red,
                    format!("{} could move ALL of this token, now and later.", short(&operator)),
                    json!({ "token": to, "operator": operator }),
                ));
                return;
            }
        }
        TRANSFER_AND_CALL | TRANSFER_AND_CALL_DATA
            if data.len() == 68
                || (sel == TRANSFER_AND_CALL_DATA
                    && args(data, &[abi::Ty::Word, abi::Ty::Word, abi::Ty::Bytes]).is_some()) =>
        {
            if let (Some(dest), Some(amount)) = (address_arg(data, 0), uint_arg(data, 1)) {
                let dest = dest.to_checksum_hex();
                recipient(ctx, &dest, None, out);
                out.push(finding(
                    "token_send_call",
                    Level::Info,
                    format!("Sends tokens to {}, then runs its code.", short(&dest)),
                    json!({ "token": to, "to": dest, "amount": amount.to_string() }),
                ));
                outflows.add(&to, amount);
                return;
            }
        }
        SAFE_TRANSFER_1155 | SAFE_BATCH_TRANSFER_1155 => {
            use abi::Ty::{Array, Bytes, Word};
            let read = if sel == SAFE_TRANSFER_1155 {
                args(data, &[Word, Word, Word, Word, Bytes]).and_then(|v| {
                    Some((
                        v[0].address().ok()?,
                        v[1].address().ok()?,
                        vec![(v[2].uint().ok()?, v[3].uint().ok()?)],
                    ))
                })
            } else {
                args(data, &[Word, Word, Array(&Word), Array(&Word), Bytes]).and_then(|v| {
                    let ids = v[2].array().ok()?;
                    let amounts = v[3].array().ok()?;
                    (ids.len() == amounts.len()).then_some(())?;
                    let pairs = ids
                        .iter()
                        .zip(amounts)
                        .map(|(i, a)| Some((i.uint().ok()?, a.uint().ok()?)))
                        .collect::<Option<Vec<_>>>()?;
                    Some((v[0].address().ok()?, v[1].address().ok()?, pairs))
                })
            };
            if let Some((from, dest, items)) = read {
                let dest_hex = dest.to_checksum_hex();
                let what = match items.as_slice() {
                    [(id, amount)] => format!("{amount} of token #{id} of collection {}", short(&to)),
                    _ => format!("{} kinds of token of collection {}", items.len(), short(&to)),
                };
                let params = json!({
                    "collection": to,
                    "from": from.to_checksum_hex(),
                    "to": dest_hex,
                    "items": items.iter().map(|(i, a)| json!({ "token_id": i.to_string(), "amount": a.to_string() })).collect::<Vec<_>>(),
                });
                if from == req.from {
                    recipient(ctx, &dest_hex, None, out);
                    out.push(finding(
                        "nft_send",
                        Level::Info,
                        format!("Gives {what} to {}.", short(&dest_hex)),
                        params,
                    ));
                } else {
                    out.push(finding(
                        "transfer_from_other",
                        Level::Amber,
                        format!(
                            "Moves {what} out of {}, using its approval.",
                            short(&from.to_checksum_hex())
                        ),
                        params,
                    ));
                }
                return;
            }
        }
        SAFE_TRANSFER_FROM
        | SAFE_TRANSFER_FROM_DATA
        | TRANSFER_FROM
        | TRANSFER_FROM_AND_CALL
        | TRANSFER_FROM_AND_CALL_DATA
            if data.len() == 4 + 3 * 32
                || (sel == SAFE_TRANSFER_FROM_DATA && data.len() >= 4 + 4 * 32)
                || (sel == TRANSFER_FROM_AND_CALL_DATA
                    && args(data, &[abi::Ty::Word, abi::Ty::Word, abi::Ty::Word, abi::Ty::Bytes]).is_some()) =>
        {
            if let (Some(from), Some(dest), Some(id)) = (address_arg(data, 0), address_arg(data, 1), uint_arg(data, 2))
            {
                let dest_hex = dest.to_checksum_hex();
                let either = matches!(
                    sel,
                    TRANSFER_FROM | TRANSFER_FROM_AND_CALL | TRANSFER_FROM_AND_CALL_DATA
                );
                let what = if either {
                    format!("an amount of {id} or NFT #{id} of contract {}", short(&to))
                } else {
                    format!("NFT #{id} of collection {}", short(&to))
                };
                let params = json!({ "collection": to, "from": from.to_checksum_hex(), "to": dest_hex, "token_id": id.to_string() });
                if from == req.from {
                    // On an ERC20 this is a transfer of that amount: weighed against the
                    // balance as one is (review-3).
                    if either {
                        outflows.add(&to, id);
                    }
                    recipient(ctx, &dest_hex, None, out);
                    out.push(finding(
                        "nft_send",
                        Level::Info,
                        format!("Gives {what} to {}.", short(&dest_hex)),
                        params,
                    ));
                } else {
                    out.push(finding(
                        "transfer_from_other",
                        Level::Amber,
                        format!(
                            "Moves {what} out of {}, using its approval.",
                            short(&from.to_checksum_hex())
                        ),
                        params,
                    ));
                }
                return;
            }
        }
        SET_APPROVAL_FOR_ALL if data.len() == 68 => {
            if let (Some(operator), Some(flag)) = (address_arg(data, 0), uint_arg(data, 1)) {
                let seaport = operator == talis::seaport();
                let who = if seaport {
                    "Seaport".to_owned()
                } else {
                    chain
                        .name(&operator)
                        .map_or_else(|| short(&operator.to_checksum_hex()), str::to_owned)
                };
                let operator = operator.to_checksum_hex();
                let params = json!({ "collection": to, "operator": operator });
                out.push(if flag.is_zero() {
                    finding(
                        "nft_approval_revoke",
                        Level::Info,
                        format!("Removes {who}'s access to your NFTs in this collection."),
                        params,
                    )
                } else if seaport {
                    // Listing on Talis (or any market on Seaport 1.6) starts here. Seaport has no
                    // owner and moves an approved NFT only for an order its owner signed or sent.
                    // The wallet reads every Seaport order before it is signed, and a call to
                    // Seaport it can't read is red. A listing signed before a revoke comes back
                    // with this, so it says so (run-4).
                    finding(
                        "nft_approval_seaport",
                        Level::Amber,
                        "Lets Seaport move NFTs in this collection for listings you sign, and any you signed before."
                            .into(),
                        params,
                    )
                } else {
                    finding(
                        "nft_approval_all",
                        Level::Red,
                        // Talis's auction escrows a listed NFT this way, and it is upgradeable:
                        // named, still red.
                        format!("{} could take ALL your NFTs in this collection.", capitalized(&who)),
                        params,
                    )
                });
                return;
            }
        }
        // Permit2's approve, at Permit2 or at a copy of it elsewhere (PancakeSwap's, say): a
        // grant there is what it says wherever it sits (run-5). Only the revoke reading, which
        // lowers the grade, is pinned to Permit2, as the vault's own revoke is built only for
        // it: amount 0 anywhere else is a call the wallet can't read.
        PERMIT2_APPROVE if data.len() == 4 + 4 * 32 => {
            let typed = |i: usize, bits: u32| {
                let w: [u8; 32] = word(data, i)?.try_into().ok()?;
                abi::Val::Word(w).uint_bits(bits).ok()
            };
            if let (Some(token), Some(spender), Some(amount), Some(expiration)) =
                (address_arg(data, 0), address_arg(data, 1), typed(2, 160), typed(3, 48))
            {
                // At Permit2 the call is what it says. Anywhere else it is still a contract the
                // wallet can't vouch for: graded as the grant (if one) and as an unread call,
                // so nothing that keys on an unread call (a failed simulation, Seaport) skips it.
                let expiration = expiration.to_u64().expect("48 bits");
                if !amount.is_zero() || tx.to == permit2() {
                    // Over what the account holds of the token: red, as the same grant made by
                    // an ERC20 approve is, from a site or the wallet's own (run-8). A balance the
                    // host asked for and couldn't read is weighed as unknown, as erc20_allowance
                    // weighs it (run-8 NV12), never as within it (run-9).
                    let key = token.to_checksum_hex();
                    let held = match crate::amounts::balance(ctx, &key) {
                        Some(b) if amount > b => swap::Held::Over,
                        Some(_) => swap::Held::Within,
                        None if crate::amounts::balance_unread(ctx, &key) => swap::Held::Unread,
                        None => swap::Held::Within,
                    };
                    let own = ctx.origin.is_none() && held == swap::Held::Within;
                    let mut f = swap::permit2_approve(choice, &token, &spender, amount, expiration, own, held);
                    // Turbo: the wallet's own, all of the token, to one of Choice's swap
                    // contracts (not its position manager), ending no later than Turbo does.
                    if ctx.origin.is_none()
                        && ctx.turbo_until > 0
                        && expiration <= ctx.turbo_until
                        && tx.to == permit2()
                        && amount >= UNLIMITED
                        && choice.is_some_and(|c| c.executor(&spender).is_some())
                    {
                        let name = choice.and_then(|c| swap::known_name(c, &spender)).unwrap_or("Choice");
                        f.rule = "permit2_turbo";
                        f.level = Level::Info;
                        f.message = format!(
                            "Turbo: lets {name} take this token through Permit2 for your swaps, {}.",
                            swap::until(expiration)
                        );
                    }
                    out.push(f);
                    if tx.to == permit2() {
                        return;
                    }
                }
                read_as_unread = true;
            }
        }
        // Permit2's cancel of permits the sender signed for a spender and token: it moves the
        // sender's nonce for them to `nonce`. Every permit signed below it is cancelled, but one
        // signed for exactly `nonce` becomes usable (run-5), so a site's choice of it is amber.
        // The wallet's own revoke picks one no one can know in advance.
        PERMIT2_INVALIDATE if data.len() == 4 + 3 * 32 && tx.to == permit2() => {
            if let (Some(token), Some(spender), Some(nonce)) =
                (address_arg(data, 0), address_arg(data, 1), uint_arg(data, 2))
                && nonce.to_u64().is_some_and(|n| n < 1 << 48)
            {
                let spender = spender.to_checksum_hex();
                let who = short(&spender);
                out.push(finding(
                    "permit2_cancel",
                    if ctx.origin.is_some() { Level::Amber } else { Level::Info },
                    if ctx.origin.is_some() {
                        format!("Cancels Permit2 permits you signed for {who} on this token, except one signed for nonce {nonce}, which it makes usable.")
                    } else {
                        format!("Cancels Permit2 permits you signed for {who} on this token.")
                    },
                    json!({ "token": token.to_checksum_hex(), "spender": spender, "nonce": nonce.to_string() }),
                ));
                return;
            }
        }
        // Aave's credit delegation on chain: the delegatee borrows against the sender's
        // collateral and the debt is the sender's, as with the signed DelegationWithSig. Taking
        // it back (amount 0) reads so only at a debt token the wallet vouches for, its own
        // revoke: at any other contract the bytes are an unread call.
        APPROVE_DELEGATION if data.len() == 4 + 2 * 32 => {
            if let (Some(delegatee), Some(amount)) = (address_arg(data, 0), uint_arg(data, 1)) {
                let d = delegatee.to_checksum_hex();
                let who = chain.name(&delegatee).map_or_else(|| short(&d), str::to_owned);
                let params = json!({ "debt_token": to, "delegatee": d, "amount": amount.to_string() });
                if !amount.is_zero() {
                    out.push(finding(
                        "credit_delegation",
                        Level::Red,
                        format!(
                            "{who} could borrow up to {amount} base units on your credit, and the debt would be yours."
                        ),
                        params,
                    ));
                    return;
                }
                if ctx.erc20_contracts.iter().any(|c| c.eq_ignore_ascii_case(&to)) {
                    out.push(finding(
                        "credit_delegation_revoke",
                        Level::Info,
                        format!("Takes back {who}'s borrowing on your credit."),
                        params,
                    ));
                    return;
                }
                // An exact revoke anywhere else is read but not vouched for: an unread call
                // (amber), not a malformed token call.
                read_as_unread = true;
            }
        }
        // ERC-6909 (multi-token contracts, such as a vault's claims): an operator may move every
        // id the account holds there, now and later; an allowance one id. The wallet never
        // knows an id's balance, so any allowance is red (run-8).
        SET_OPERATOR_6909 if data.len() == 4 + 2 * 32 => {
            if let (Some(operator), Some(flag)) = (address_arg(data, 0), uint_arg(data, 1))
                && flag <= U256::from_u128(1)
            {
                let o = operator.to_checksum_hex();
                let who = chain.name(&operator).map_or_else(|| short(&o), str::to_owned);
                let params = json!({ "contract": to, "operator": o });
                out.push(if flag.is_zero() {
                    finding(
                        "erc6909_operator_revoke",
                        Level::Info,
                        format!("Takes back {who}'s right to move your tokens at {}.", short(&to)),
                        params,
                    )
                } else {
                    finding(
                        "erc6909_operator",
                        Level::Red,
                        format!(
                            "{who} could move ALL of every token this account holds at {}, now and later.",
                            short(&to)
                        ),
                        params,
                    )
                });
                return;
            }
        }
        APPROVE_6909 if data.len() == 4 + 3 * 32 => {
            if let (Some(spender), Some(id), Some(amount)) =
                (address_arg(data, 0), uint_arg(data, 1), uint_arg(data, 2))
            {
                let s = spender.to_checksum_hex();
                let who = chain.name(&spender).map_or_else(|| short(&s), str::to_owned);
                let params =
                    json!({ "contract": to, "spender": s, "id": id.to_string(), "amount": amount.to_string() });
                out.push(if amount.is_zero() {
                    finding(
                        "erc6909_allowance_revoke",
                        Level::Info,
                        format!("Takes back {who}'s allowance of token #{id} at {}.", short(&to)),
                        params,
                    )
                } else if amount >= UNLIMITED {
                    finding(
                        "erc6909_allowance",
                        Level::Red,
                        format!("{who} could take ALL of token #{id} at {}, now and later.", short(&to)),
                        params,
                    )
                } else {
                    finding(
                        "erc6909_allowance",
                        Level::Red,
                        format!(
                            "{who} could take up to {amount} base units of token #{id} at {}.",
                            short(&to)
                        ),
                        params,
                    )
                });
                return;
            }
        }
        // Permit2's cancel of one-off transfer permits: it only marks the sender's nonces used,
        // so it takes nothing and makes nothing usable.
        PERMIT2_INVALIDATE_UNORDERED if data.len() == 4 + 2 * 32 && tx.to == permit2() => {
            out.push(finding(
                "permit2_cancel_transfers",
                Level::Info,
                "Cancels Permit2 transfer permits you signed.".into(),
                json!({ "word": uint_arg(data, 0).map(|w| w.to_string()), "mask": uint_arg(data, 1).map(|m| m.to_string()) }),
            ));
            return;
        }
        // Seaport's own cancels: of some of the sender's orders, or of all it ever signed.
        // Only an order's offerer or zone may cancel it, so either takes nothing.
        SEAPORT_INCREMENT_COUNTER if data.len() == 4 && tx.to == talis::seaport() => {
            // Seaport moves the counter by the last block's hash, which some chains answer
            // with zero: there it cancels nothing, and saying it does would leave listings
            // live that the user thinks gone (run-5).
            if ctx.seaport_counter_stuck {
                out.push(finding(
                    "seaport_cancel_none",
                    Level::Amber,
                    "Cancels nothing: Seaport's counter doesn't move on this chain. Cancel listings one by one.".into(),
                    json!({ "contract": to }),
                ));
            } else if ctx.seaport_counter_unknown {
                out.push(finding(
                    "seaport_cancel_unknown",
                    Level::Amber,
                    "May cancel nothing: the wallet couldn't check that Seaport's counter moves on this chain.".into(),
                    json!({ "contract": to }),
                ));
            } else {
                out.push(finding(
                    "seaport_cancel",
                    Level::Info,
                    "Cancels every Seaport listing you signed.".into(),
                    json!({ "contract": to }),
                ));
            }
            return;
        }
        SEAPORT_CANCEL if tx.to == talis::seaport() => {
            out.push(finding(
                "seaport_cancel",
                Level::Info,
                "Cancels Seaport listings you signed.".into(),
                json!({ "contract": to }),
            ));
            return;
        }
        _ => {}
    }
    // Any other call to Seaport (validate, match, fulfil) can sell what the account approved
    // to it on an order the calldata carries, which the wallet doesn't read (run-4). At any of
    // its deployments, and `validate` wherever it is sent (run-7).
    if seaport_at(&tx.to) || sel == SEAPORT_VALIDATE {
        out.push(finding(
            "seaport_call",
            Level::Red,
            "Calls Seaport in a way the wallet can't read. It can sell NFTs and tokens you approved to it.".into(),
            json!({ "contract": to, "selector": format!("0x{:08x}", u32::from_be_bytes(sel)) }),
        ));
        return;
    }
    // Every arm that read its call has returned. A token call left here has a trailing byte,
    // a dirty address word or the wrong length, and the token may still run it. Any other call
    // is one the wallet can't read: a contract the account approved, gave a Permit2 allowance
    // or deposited at (a router, a vault, a lending pool) can pay that out to whoever the
    // calldata names, so it is never shown as nothing unusual.
    if let Some(name) = token_call_name(&sel).filter(|_| !read_as_unread) {
        out.push(finding(
            "token_call_unreadable",
            Level::Red,
            format!("Calls {name} in a form the wallet can't read. The token may still run it."),
            json!({ "contract": to, "bytes": data.len() }),
        ));
    } else if at_manager {
        // The position reader read neither an add nor a take-out: the manager can still pay a
        // position this account owns to whoever the call names, as Choice's swap contracts
        // can pay a swap out (run-8).
        out.push(finding(
            "position_unreadable",
            Level::Red,
            "Calls Choice's position manager in a way the wallet can't read. It can pay your positions to anyone."
                .into(),
            json!({ "contract": to, "selector": format!("0x{:08x}", u32::from_be_bytes(sel)) }),
        ));
    } else {
        // A pinned name says whose contract this is, not what the call does: still amber.
        let who = chain.name(&tx.to).map_or_else(|| short(&to), str::to_owned);
        out.push(finding(
            "contract_call_unread",
            Level::Amber,
            format!("The wallet can't read what this call to {who} does. It can move tokens you approved or deposited there."),
            json!({ "contract": to, "name": chain.name(&tx.to), "selector": format!("0x{:08x}", u32::from_be_bytes(sel)) }),
        ));
    }
    if !known_contract(ctx, &to) {
        out.push(finding(
            "new_contract",
            Level::Info,
            format!("First interaction with {}.", chain.contract(&tx.to)),
            json!({ "contract": to }),
        ));
    }
}

pub(crate) fn erc20_allowance(
    ctx: &Context,
    token: &str,
    spender: &str,
    named: Option<&str>,
    amount: U256,
    approve: bool,
) -> Finding {
    let s = named.map_or_else(|| short(spender), str::to_owned);
    let params = json!({ "token": token, "spender": spender, "amount": amount.to_string() });
    if approve && amount.is_zero() {
        finding(
            "allowance_revoke",
            Level::Info,
            format!("Removes {s}'s allowance for this token."),
            params,
        )
    } else if amount >= UNLIMITED {
        finding(
            "unlimited_allowance",
            Level::Red,
            format!("{} could take ALL of this token, now and later.", capitalized(&s)),
            params,
        )
    } else if balance(ctx, token).is_some_and(|b| amount > b) {
        finding(
            "allowance_over_balance",
            Level::Red,
            format!("{} could take more of this token than you hold now.", capitalized(&s)),
            params,
        )
    } else if balance(ctx, token).is_none() && balance_unread(ctx, token) {
        // As a CW20's (run-7): a balance the wallet couldn't read is never below a read one
        // (run-8 NV12: a refused balanceOf left it amber).
        finding(
            "allowance_over_balance",
            Level::Red,
            format!(
                "{} could spend this token, and the wallet couldn't read how much you hold.",
                capitalized(&s)
            ),
            params,
        )
    } else {
        finding(
            "allowance",
            Level::Amber,
            format!("{} could spend this token up to the amount shown.", capitalized(&s)),
            params,
        )
    }
}

/// A swap sent straight to the spot swap precompile. It debits this account's bank balance
/// whatever `minOut` is (an order larger than the book fills partly), and the wallet can't
/// weigh the minimum against prices here: amber at best, red for someone else as recipient or
/// no minimum, and red unread.
/// A call to Injective's swap precompile (0x…68), `swapExactInputV1(tokenIn, marketId,
/// amountIn, minOut, recipient, deadline)`, read in its canonical encoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderbookSwap {
    /// The token sold: the zero address for INJ (from the bank balance), else its ERC20.
    pub token_in: EthAddress,
    /// The spot market's ID, as the call names it.
    pub market: String,
    /// What it sells, in the token's base units.
    pub amount_in: U256,
    /// The least the swap may return, in the other token's base units.
    pub minimum_out: U256,
    /// Who the swap pays.
    pub recipient: EthAddress,
}

/// `data` read as an orderbook swap, or `None` for any other call or encoding.
pub fn read_orderbook_swap(data: &[u8]) -> Option<OrderbookSwap> {
    use abi::Ty::{Bytes, Word};
    if data.first_chunk::<4>() != Some(&SWAP_EXACT_INPUT) {
        return None;
    }
    let v = abi::decode(&[Word, Bytes, Word, Word, Word, Word], &data[4..]).ok()?;
    // Exactly a market ID, `0x` and 64 hex digits: what is shown and weighed is then the
    // market the chain trades. A longer string was clipped to its first 66 characters for the
    // review, while a parser that keeps the last 32 bytes would trade another (run-8 NV4).
    let market = String::from_utf8(v[1].bytes().ok()?.to_vec()).ok()?;
    let id = market.strip_prefix("0x")?;
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(OrderbookSwap {
        token_in: v[0].address().ok()?,
        market,
        amount_in: v[2].uint().ok()?,
        minimum_out: v[3].uint().ok()?,
        recipient: v[4].address().ok()?,
    })
}

fn orderbook_swap(req: &TxRequest, ctx: &Context, out: &mut Vec<Finding>, outflows: &mut Outflows) {
    let read = read_orderbook_swap(req.tx.data.as_slice())
        .map(|s| (s.token_in, s.market, s.amount_in, s.minimum_out, s.recipient));
    let Some((token_in, market, amount_in, min_out, recipient)) = read else {
        out.push(finding(
            "precompile_unknown",
            Level::Red,
            "Calls Injective's swap precompile in a way the wallet can't read. It can sell your tokens.".into(),
            json!({ "precompile": req.tx.to.to_checksum_hex() }),
        ));
        return;
    };
    let native = token_in == EthAddress::from_bytes([0; 20]);
    outflows.add(
        if native {
            "native".to_owned()
        } else {
            token_in.to_checksum_hex()
        }
        .as_str(),
        amount_in,
    );
    let params = json!({
        "token_in": token_in.to_checksum_hex(),
        "market": crate::text::clip(&market, 66),
        "amount_in": amount_in.to_string(),
        "minimum_out": min_out.to_string(),
        "recipient": recipient.to_checksum_hex(),
    });
    if recipient != req.from {
        out.push(finding(
            "swap_recipient",
            Level::Red,
            format!(
                "This swap pays {}, not this account.",
                short(&recipient.to_checksum_hex())
            ),
            params.clone(),
        ));
    }
    if min_out.is_zero() {
        out.push(finding(
            "swap_no_minimum",
            Level::Red,
            "This swap has no minimum: it could return nothing.".into(),
            params.clone(),
        ));
    }
    // Its minimum weighed against Choice's prices, as a site's swap through Choice is (run-6:
    // run-4 C1's 0x68 half; a sale at a minimum of 1 was amber, the same sale as a 0x65 order
    // red). The orderbook fills a sale against resting bids down to the minimum.
    let lost = ctx.site_swap.as_ref().and_then(|s| s.lost_bps);
    match lost {
        Some(l) if l >= crate::swap::LOST_WARN_BPS && !min_out.is_zero() => out.push(finding(
            "swap_value_lost",
            if l >= crate::swap::LOST_RED_BPS {
                Level::Red
            } else {
                Level::Amber
            },
            format!("At the minimum shown, you could lose {}% of what you swap.", l / 100),
            json!({ "lost_bps": l }),
        )),
        _ => {}
    }
    out.push(finding(
        "orderbook_swap",
        Level::Amber,
        if lost.is_some() {
            "Sells on the INJ orderbook directly, at the minimum shown.".into()
        } else {
            "Sells on the INJ orderbook directly, at the minimum shown: the wallet can't check it against prices."
                .into()
        },
        params,
    ));
}

fn system_call(req: &TxRequest, n: u8, selector: Option<[u8; 4]>, injective: bool) -> Finding {
    let to = req.tx.to.to_checksum_hex();
    let data = req.tx.data.as_slice();
    let params = |extra: serde_json::Value| {
        let mut p = json!({ "precompile": to, "selector": selector.map(u32::from_be_bytes) });
        if let (Some(p), Some(e)) = (p.as_object_mut(), extra.as_object()) {
            p.extend(e.clone());
        }
        p
    };
    let unreadable = || {
        finding(
            "precompile_unknown",
            Level::Red,
            "Calls an Injective precompile in a way the wallet can't read.".into(),
            params(json!({})),
        )
    };
    if !injective {
        return finding(
            "system_address",
            Level::Amber,
            "Calls a system address, not a normal contract.".into(),
            params(json!({})),
        );
    }
    let table = match n {
        EXCHANGE => EXCHANGE_METHODS,
        STAKING => STAKING_METHODS,
        BANK => {
            return finding(
                "bank_precompile",
                Level::Amber,
                "Calls the bank precompile directly, which normally only token contracts do.".into(),
                params(json!({})),
            );
        }
        ORACLE => {
            return finding(
                "oracle_precompile",
                Level::Info,
                "Calls the oracle precompile.".into(),
                params(json!({})),
            );
        }
        // Injective's own range: a precompile the wallet doesn't know may move funds as the
        // swap one does, so it is graded as the unread call it is.
        0x60..=0xff => return unreadable(),
        _ => {
            return finding(
                "system_address",
                Level::Amber,
                "Calls a system address, not a normal contract.".into(),
                params(json!({})),
            );
        }
    };
    let Some(method) = selector.and_then(|s| table.iter().find(|m| m.selector == s)) else {
        return unreadable();
    };
    if method.selector == EXCHANGE_APPROVE {
        let Some(grantee) = address_arg(data, 0) else {
            return unreadable();
        };
        let grantee = grantee.to_checksum_hex();
        return Finding {
            confirm: Some("GRANT"),
            ..finding(
                "exchange_grant",
                Level::Red,
                format!(
                    "{} could trade and move funds in your INJ orderbook account.",
                    short(&grantee)
                ),
                params(json!({ "grantee": grantee })),
            )
        };
    }
    // Exchange methods name the account they act for first. Anything but the sender means
    // using a grant that account gave. The precompile takes the word's low 20 bytes whatever
    // the high ones hold (go-ethereum's BytesToAddress), so that is what is read here.
    if n == EXCHANGE
        && method.selector != 0x3f79e2b1u32.to_be_bytes()
        && low_address_arg(data, 0).is_some_and(|a| a != req.from)
    {
        let acting_for = low_address_arg(data, 0).expect("checked").to_checksum_hex();
        return finding(
            "exchange_for_other",
            Level::Amber,
            format!("Acts for {} using a permission it gave you.", short(&acting_for)),
            params(json!({ "for": acting_for, "method": method.signature })),
        );
    }
    let sel = u32::from_be_bytes(method.selector);
    if n == EXCHANGE && sel == EXCHANGE_DEPOSIT {
        return deposit(data, &req.from).unwrap_or_else(unreadable);
    }
    if n == EXCHANGE && ORDER_METHODS.contains(&sel) {
        return order(data, sel, method).unwrap_or_else(unreadable);
    }
    if n == EXCHANGE && BETWEEN_SUBACCOUNTS.contains(&sel) {
        return between_subaccounts(data, &req.from, method).unwrap_or_else(unreadable);
    }
    finding(
        "precompile_call",
        method.level,
        method.what.into(),
        params(json!({ "method": method.signature })),
    )
}

/// `deposit(address sender, string subaccountID, string denom, uint256 amount)`.
const EXCHANGE_DEPOSIT: u32 = 0xe441dec9;

/// Exchange methods that move funds or margin from a source subaccount to a destination one:
/// `subaccountTransfer`, `increasePositionMargin`, `decreasePositionMargin` and
/// `externalTransfer`, each `(address sender, string sourceSubaccountID, string
/// destinationSubaccountID, string, uint256)`.
const BETWEEN_SUBACCOUNTS: [u32; 4] = [0x42eba2ed, 0x8ff96af4, 0xaf78360b, EXCHANGE_EXTERNAL_TRANSFER];
/// `externalTransfer`: to any account's subaccount, which is what it is for.
const EXCHANGE_EXTERNAL_TRANSFER: u32 = 0xc01307d2;

/// A move between subaccounts, info only when both are the sender's. Margin added to another
/// account's position is that account's (review-3: only the sender was read before). The
/// exchange module refuses a foreign subaccount on either side of the first three messages
/// (ValidateBasic's CheckValidSubaccountIDOrNonce, injective-core v1.20), so such a call
/// reverts; red here is defence in depth. `externalTransfer` sends to another account's by
/// design: the owner who can withdraw it is named, red as the Cosmos message is (run-5).
/// IDs are read as a deposit's; one that reading refuses is unreadable.
fn between_subaccounts(data: &[u8], from: &EthAddress, method: &Method) -> Option<Finding> {
    use abi::Ty::{Bytes, Word};
    let v = args(data, &[Word, Bytes, Bytes, Bytes, Word])?;
    let (source, dest) = (v[1].bytes().ok()?, v[2].bytes().ok()?);
    let (source_owner, dest_owner) = (subaccount_owner(source, from)?, subaccount_owner(dest, from)?);
    let params = json!({
        "precompile": "0x0000000000000000000000000000000000000065",
        "method": method.signature,
        "source_subaccount_id": crate::text::clip(&String::from_utf8_lossy(source), 66),
        "destination_subaccount_id": crate::text::clip(&String::from_utf8_lossy(dest), 66),
        "source_owner": source_owner.to_checksum_hex(),
        "destination_owner": dest_owner.to_checksum_hex(),
        "amount": v[4].uint().ok()?.to_string(),
    });
    Some(if dest_owner != *from {
        finding(
            "exchange_subaccount_other",
            Level::Red,
            format!(
                "Moves funds into the INJ orderbook account of {}, which can withdraw them.",
                short(&dest_owner.to_checksum_hex())
            ),
            params,
        )
    } else if source_owner != *from {
        finding(
            "exchange_subaccount_other",
            Level::Red,
            format!(
                "Moves funds out of the INJ orderbook account of {}.",
                short(&source_owner.to_checksum_hex())
            ),
            params,
        )
    } else if !subaccount_nonce(dest).is_some_and(|n| n < crate::cosmos::SHOWN_TRADING_ACCOUNTS) {
        // Into an own trading account the wallet doesn't read, by any of the four (run-8: the
        // run-7 rule covered the deposit only).
        finding(
            "exchange_subaccount_unshown",
            Level::Amber,
            format!(
                "Moves funds into your trading account {}, which this wallet doesn't show.",
                subaccount_nonce(dest).map_or_else(|| "with that ID".to_owned(), |n| n.to_string())
            ),
            params,
        )
    } else if u32::from_be_bytes(method.selector) == EXCHANGE_EXTERNAL_TRANSFER {
        finding(
            "precompile_call",
            Level::Info,
            "Moves funds between your INJ orderbook subaccounts.".into(),
            params,
        )
    } else {
        finding("precompile_call", method.level, method.what.into(), params)
    })
}

/// The owner a subaccount ID names, read as the exchange module reads a deposit's
/// (`GetSubaccountIDOrDeriveFromNonce`): up to 3 characters is a nonce of the sender's own
/// account; otherwise 64 hex digits, after an optional lowercase "0x", whose first 20 bytes
/// are the owner. `None` for anything else, which the module refuses.
fn subaccount_owner(id: &[u8], sender: &EthAddress) -> Option<EthAddress> {
    if id.len() <= 3 {
        return Some(*sender);
    }
    let hex = id.strip_prefix(b"0x").unwrap_or(id);
    if hex.len() != 64 || !hex.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let mut owner = [0u8; 20];
    for (i, b) in owner.iter_mut().enumerate() {
        *b = u8::from_str_radix(std::str::from_utf8(&hex[2 * i..2 * i + 2]).ok()?, 16).ok()?;
    }
    Some(EthAddress::from_bytes(owner))
}

/// The trading account a subaccount ID names, read as the module reads it
/// (`GetSubaccountNonce`): a short ID is the nonce itself, empty being 0; a full one ends in
/// it. `None` when unreadable.
fn subaccount_nonce(id: &[u8]) -> Option<u128> {
    let t = std::str::from_utf8(id).ok()?;
    if id.len() <= 3 {
        if t.is_empty() { Some(0) } else { t.parse::<u128>().ok() }
    } else {
        u128::from_str_radix(t.get(t.len().checked_sub(24)?..)?, 16).ok()
    }
}

/// A deposit into an INJ orderbook (exchange) account. The module takes it from the sender's
/// bank balance into whichever subaccount the ID names, another account's included, and that
/// account's owner can withdraw it: a deposit anywhere but the sender's own is a transfer.
fn deposit(data: &[u8], from: &EthAddress) -> Option<Finding> {
    use abi::Ty::{Bytes, Word};
    let v = args(data, &[Word, Bytes, Bytes, Word])?;
    let (id, denom, amount) = (v[1].bytes().ok()?, v[2].bytes().ok()?, v[3].uint().ok()?);
    let owner = subaccount_owner(id, from)?;
    // The trading account's number. Unreadable reads as one the wallet doesn't show.
    let nonce = subaccount_nonce(id);
    let shown = nonce.is_some_and(|n| n < crate::cosmos::SHOWN_TRADING_ACCOUNTS);
    let denom = String::from_utf8(denom.to_vec()).ok()?;
    let params = json!({
        "precompile": "0x0000000000000000000000000000000000000065",
        "method": "deposit(address,string,string,uint256)",
        "subaccount_id": crate::text::clip(&String::from_utf8_lossy(id), 66),
        "owner": owner.to_checksum_hex(),
        "denom": crate::text::clip(&denom, 128),
        "amount": amount.to_string(),
    });
    Some(if owner == *from && shown {
        finding(
            "precompile_call",
            Level::Info,
            "Moves funds into your INJ orderbook account.".into(),
            params,
        )
    } else if owner == *from {
        finding(
            "exchange_deposit_unshown",
            Level::Amber,
            format!(
                "Moves funds into your trading account {}, which this wallet doesn't show.",
                nonce.map_or_else(|| "with that ID".to_owned(), |n| n.to_string())
            ),
            params,
        )
    } else {
        finding(
            "exchange_deposit_other",
            Level::Red,
            format!(
                "Sends funds into the INJ orderbook account of {}, which can withdraw them.",
                short(&owner.to_checksum_hex())
            ),
            params,
        )
    })
}

/// Exchange methods that place orders. Each spends this account's bank balance (its default
/// trading account) or a trading account's deposits, at a worst price the site chose, and a
/// market order fills at the resting orders' prices. The wallet can't weigh that price here,
/// so an order is the unread sale it is: red, as the same order signed as a Cosmos message is.
const ORDER_METHODS: [u32; 7] = [
    0xf642485e, // createSpotLimitOrder
    0x29d3d0e4, // createSpotMarketOrder
    0x4881c7c6, // batchCreateSpotLimitOrders
    0x20c69837, // createDerivativeLimitOrder
    0xb84857a1, // createDerivativeMarketOrder
    0x79374eab, // batchCreateDerivativeLimitOrders
    0xcb0b6590, // batchUpdateOrders
];

/// `(marketID, subaccountID, feeRecipient, price, quantity, cid, orderType, triggerPrice)`.
const SPOT_ORDER: abi::Ty = abi::Ty::Tuple(&[
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Word,
    abi::Ty::Word,
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Word,
]);
/// The spot order's fields with `margin` before `triggerPrice`.
const DERIVATIVE_ORDER: abi::Ty = abi::Ty::Tuple(&[
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Word,
    abi::Ty::Word,
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Word,
    abi::Ty::Word,
]);

/// `(marketID, subaccountID, orderHash, orderMask, cid)`.
const CANCEL: abi::Ty = abi::Ty::Tuple(&[
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Bytes,
    abi::Ty::Word,
    abi::Ty::Bytes,
]);
/// `batchUpdateOrders`' request: subaccount, spot markets to cancel all in, spot cancels, spot
/// orders to create, derivative markets to cancel all in, derivative cancels, derivative
/// orders to create.
const BATCH_UPDATE: abi::Ty = abi::Ty::Tuple(&[
    abi::Ty::Bytes,
    abi::Ty::Array(&abi::Ty::Bytes),
    abi::Ty::Array(&CANCEL),
    abi::Ty::Array(&SPOT_ORDER),
    abi::Ty::Array(&abi::Ty::Bytes),
    abi::Ty::Array(&CANCEL),
    abi::Ty::Array(&DERIVATIVE_ORDER),
]);

/// An order's market, side, worst price, quantity and margin, as the precompile reads them.
fn order_fields(v: &abi::Val) -> Option<serde_json::Value> {
    let abi::Val::Tuple(f) = v else { return None };
    let text = |i: usize| String::from_utf8(f.get(i)?.bytes().ok()?.to_vec()).ok();
    let side = text(6)?;
    if !["buy", "sell", "buyPostOnly", "sellPostOnly"].contains(&side.as_str()) {
        return None;
    }
    let mut o = json!({
        "market": crate::text::clip(&text(0)?, 66),
        "order_type": side,
        "price": f.get(3)?.uint().ok()?.to_string(),
        "quantity": f.get(4)?.uint().ok()?.to_string(),
    });
    if f.len() == 9 {
        o["margin"] = json!(f.get(7)?.uint().ok()?.to_string());
    }
    Some(o)
}

/// An order placed through the exchange precompile, read in its canonical encoding.
fn order(data: &[u8], sel: u32, method: &Method) -> Option<Finding> {
    use abi::Ty::{Array, Word};
    let orders: Vec<serde_json::Value> = match sel {
        0xf642485e | 0x29d3d0e4 => vec![order_fields(&args(data, &[Word, SPOT_ORDER])?[1])?],
        0x20c69837 | 0xb84857a1 => vec![order_fields(&args(data, &[Word, DERIVATIVE_ORDER])?[1])?],
        0x4881c7c6 => args(data, &[Word, Array(&SPOT_ORDER)])?[1]
            .array()
            .ok()?
            .iter()
            .map(order_fields)
            .collect::<Option<_>>()?,
        0x79374eab => args(data, &[Word, Array(&DERIVATIVE_ORDER)])?[1]
            .array()
            .ok()?
            .iter()
            .map(order_fields)
            .collect::<Option<_>>()?,
        // batchUpdateOrders: the orders it creates sit among cancels in one struct. With none
        // to create it only cancels.
        _ => {
            let batch = &args(data, &[Word, BATCH_UPDATE])?[1];
            let abi::Val::Tuple(f) = batch else { return None };
            let mut created = Vec::new();
            for i in [3, 6] {
                for o in f.get(i)?.array().ok()? {
                    created.push(order_fields(o)?);
                }
            }
            if created.is_empty() {
                return Some(finding(
                    "precompile_call",
                    Level::Info,
                    "Cancels orders on the INJ orderbook.".into(),
                    json!({ "precompile": "0x0000000000000000000000000000000000000065", "method": method.signature }),
                ));
            }
            created
        }
    };
    let what = match orders.as_slice() {
        [o] if o["order_type"].as_str().is_some_and(|t| t.starts_with("buy")) => "Places a buy order".to_owned(),
        [_] => "Places a sell order".to_owned(),
        many => format!("Places {} orders", many.len()),
    };
    Some(finding(
        "order_unweighed",
        Level::Red,
        format!("{what} on the INJ orderbook at a price the wallet can't check. It can spend all of what it trades."),
        json!({
            "precompile": "0x0000000000000000000000000000000000000065",
            "method": method.signature,
            "orders": orders,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use choice_wallet_core::secp256k1::keccak256;
    use choice_wallet_evm::{Eip1559Tx, erc20};
    use choice_wallet_injective::chain::{MAINNET, TESTNET};

    #[test]
    fn selectors_match_their_signatures() {
        for m in EXCHANGE_METHODS.iter().chain(STAKING_METHODS) {
            assert_eq!(keccak256(m.signature.as_bytes())[..4], m.selector, "{}", m.signature);
        }
        for (sel, sig) in [
            (APPROVE, "approve(address,uint256)"),
            (INCREASE_ALLOWANCE, "increaseAllowance(address,uint256)"),
            (SET_APPROVAL_FOR_ALL, "setApprovalForAll(address,bool)"),
            (PERMIT2_APPROVE, "approve(address,address,uint160,uint48)"),
            (TRANSFER, "transfer(address,uint256)"),
            (TRANSFER_FROM, "transferFrom(address,address,uint256)"),
            (SAFE_TRANSFER_FROM, "safeTransferFrom(address,address,uint256)"),
            (
                SAFE_TRANSFER_FROM_DATA,
                "safeTransferFrom(address,address,uint256,bytes)",
            ),
            (
                SWAP_EXACT_INPUT,
                "swapExactInputV1(address,string,uint256,uint256,address,uint256)",
            ),
            (APPROVE_AND_CALL, "approveAndCall(address,uint256)"),
            (APPROVE_AND_CALL_DATA, "approveAndCall(address,uint256,bytes)"),
            (INCREASE_APPROVAL, "increaseApproval(address,uint256)"),
            (AUTHORIZE_OPERATOR, "authorizeOperator(address)"),
            (
                SAFE_TRANSFER_1155,
                "safeTransferFrom(address,address,uint256,uint256,bytes)",
            ),
            (
                SAFE_BATCH_TRANSFER_1155,
                "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)",
            ),
            (TRANSFER_AND_CALL, "transferAndCall(address,uint256)"),
            (TRANSFER_AND_CALL_DATA, "transferAndCall(address,uint256,bytes)"),
            (TRANSFER_FROM_AND_CALL, "transferFromAndCall(address,address,uint256)"),
            (
                TRANSFER_FROM_AND_CALL_DATA,
                "transferFromAndCall(address,address,uint256,bytes)",
            ),
        ] {
            assert_eq!(keccak256(sig.as_bytes())[..4], sel, "{sig}");
        }
    }

    /// Run-3: another wallet chain's own fund-moving system contracts are unread calls, red;
    /// the same addresses on other chains, and the predeploys that are ordinary tokens (WETH
    /// at 0x4200…0006), are not.
    /// Run-5: a site's approve(token, Permit2) funds whoever Permit2 already lets spend the
    /// token: red naming them, amber when the host couldn't check.
    #[test]
    fn funding_permit2_names_who_else_it_lets_spend() {
        let token = EthAddress::from_bytes([0x44; 20]);
        let approve = req(
            token,
            call(
                APPROVE,
                &[
                    addr_word(*permit2().as_bytes()),
                    U256::from_u128(5_000_000).to_be_bytes(),
                ],
            ),
        );
        let grade_with = |ctx: Context| evm_transaction(&approve, &EvmSide::injective(&MAINNET), &ctx);
        let a = grade_with(Context {
            permit2_spenders: vec![format!("0x{}", "55".repeat(20))],
            ..Default::default()
        });
        assert_eq!(a.level, Level::Red);
        let f = a.findings.iter().find(|f| f.rule == "permit2_rearms").expect("named");
        assert!(f.message.contains("0x5555…5555"), "{}", f.message);
        let a = grade_with(Context {
            permit2_unchecked: true,
            ..Default::default()
        });
        assert!(rules_of(&a).contains(&"permit2_unchecked"));
        assert_eq!(a.level, Level::Amber);
        // Nothing found, all checked: as before.
        assert_eq!(rules_of(&grade_with(Context::default())), ["allowance"]);
        // A revoke funds no one.
        let revoke = req(token, call(APPROVE, &[addr_word(*permit2().as_bytes()), [0; 32]]));
        let ctx = Context {
            permit2_spenders: vec![format!("0x{}", "55".repeat(20))],
            ..Default::default()
        };
        assert!(!rules_of(&evm_transaction(&revoke, &EvmSide::injective(&MAINNET), &ctx)).contains(&"permit2_rearms"));
    }

    #[test]
    fn a_call_failing_in_simulation_is_said() {
        let failed = Context {
            evm_simulation_reverted: true,
            ..Default::default()
        };
        // An unread call that fails in simulation: nothing shows what it moves.
        let unread = req(EthAddress::from_bytes([0x77; 20]), call([0xde, 0xad, 0xbe, 0xef], &[]));
        let a = evm_transaction(&unread, &EvmSide::injective(&MAINNET), &failed);
        assert_eq!(a.level, Level::Red);
        assert!(rules_of(&a).contains(&"simulation_reverted"));
        // Run-6: a simulation whose answer couldn't be read (too large, garbled, the node's
        // error) shows nothing either: red for a call with data, nothing for a plain send.
        let unreadable = Context {
            evm_simulation_unread: true,
            ..Default::default()
        };
        let a = evm_transaction(&unread, &EvmSide::injective(&MAINNET), &unreadable);
        assert_eq!(
            (a.level, rules_of(&a).contains(&"simulation_unread")),
            (Level::Red, true)
        );
        let plain = req(EthAddress::from_bytes([0x77; 20]), vec![]);
        assert!(
            !rules_of(&evm_transaction(&plain, &EvmSide::injective(&MAINNET), &unreadable))
                .contains(&"simulation_unread")
        );
        // Any call with data is what its contract runs, not what the wallet reads: a token
        // transfer, or a Permit2-shaped call to a copy of Permit2, is red too (review).
        let t = req(
            EthAddress::from_bytes([0x44; 20]),
            erc20::transfer_calldata(&EthAddress::from_bytes([0x22; 20]), &U256::from_u128(5)),
        );
        assert_eq!(
            evm_transaction(&t, &EvmSide::injective(&MAINNET), &failed).level,
            Level::Red
        );
        let limited = U256::from_u128(1 << 99).to_be_bytes();
        let copy = req(
            EthAddress::from_bytes([0x31; 20]),
            call(
                PERMIT2_APPROVE,
                &[addr_word([0x11; 20]), addr_word([0x22; 20]), limited, [0; 32]],
            ),
        );
        let a = evm_transaction(&copy, &EvmSide::injective(&MAINNET), &failed);
        assert_eq!(a.level, Level::Red);
        for rule in ["simulation_reverted", "permit2_limited", "contract_call_unread"] {
            assert!(rules_of(&a).contains(&rule), "{rule}: {:?}", rules_of(&a));
        }
        // A coin send with no data: amber, it would fail on chain too.
        let mut coin = req(EthAddress::from_bytes([0x22; 20]), vec![]);
        coin.tx.value = U256::from_u128(1);
        let a = evm_transaction(&coin, &EvmSide::injective(&MAINNET), &failed);
        assert!(
            a.findings
                .iter()
                .any(|f| f.rule == "simulation_reverted" && f.level == Level::Amber),
            "{:?}",
            a.findings
        );
    }

    #[test]
    fn simulated_moves_show_what_leaves() {
        let me = format!("0x{}", hex::encode(FROM));
        let router = format!("0x{}", hex::encode([0x6f; 20]));
        let payee = format!("0x{}", "bb".repeat(20));
        let zero = format!("0x{}", "00".repeat(20));
        let usdc = format!("0x{}", "83".repeat(20));
        let mv = |from: &str, to: &str| crate::EvmTransfer {
            token: usdc.clone(),
            from: from.into(),
            to: to.into(),
            amount: "5000000000".into(),
            nft: false,
            id: None,
        };
        let grade_partial = |moves: Option<Vec<crate::EvmTransfer>>, partial: bool| {
            let r = req(
                EthAddress::from_bytes([0x6f; 20]),
                call(0x3593564cu32.to_be_bytes(), &[[0x60; 32]]),
            );
            let ctx = Context {
                evm_transfers: moves,
                evm_transfers_partial: partial,
                // USDC is a token the wallet lists here.
                symbols: [(usdc.clone(), "USDC".to_owned())].into(),
                ..Context::default()
            };
            evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx)
        };
        let grade_with = |moves: Option<Vec<crate::EvmTransfer>>| grade_partial(moves, false);
        // A router paying the account's tokens to someone else: red.
        let drained = grade_with(Some(vec![mv(&me, &payee)]));
        assert_eq!(drained.level, Level::Red);
        assert!(rules_of(&drained).contains(&"simulated_loss"));
        // A vault burning the account's shares and paying the assets elsewhere: red too.
        let mut burned = mv(&me, &zero);
        burned.token = router.clone();
        let paid_out = mv(&router, &payee);
        assert!(rules_of(&grade_with(Some(vec![burned.clone(), paid_out]))).contains(&"simulated_loss"));
        // Paying the contract called, nothing back: amber.
        let pay = grade_with(Some(vec![mv(&me, &router)]));
        assert_eq!(pay.level, Level::Amber);
        assert!(rules_of(&pay).contains(&"simulated_payment"));
        // Run-6: the same drain routed through the contract called (a router pulling the
        // allowance to itself, then sweeping it on, or burning it) is red as well, naming
        // where it goes.
        for (onward, says) in [
            (mv(&router, &payee), "The contract you call passes them to 0xbbbb…bbbb."),
            (mv(&router, &zero), "The contract you call burns them."),
        ] {
            let a = grade_with(Some(vec![mv(&me, &router), onward]));
            assert_eq!(a.level, Level::Red);
            let f = a.findings.iter().find(|f| f.rule == "simulated_loss").unwrap();
            assert!(f.message.ends_with(says), "{}", f.message);
        }
        // What the contract passes on of another token, or back to the account, isn't that.
        let mut other = mv(&router, &payee);
        other.token = format!("0x{}", "66".repeat(20));
        for onward in [other, mv(&router, &me)] {
            let a = grade_with(Some(vec![mv(&me, &router), mv(&me, &router), onward]));
            assert!(!rules_of(&a).contains(&"simulated_loss"), "{:?}", rules_of(&a));
        }
        // A listed token comes back (a swap, a withdrawal to the account): a trade the wallet
        // can't weigh, amber, naming where the tokens go.
        let mut coin_back = mv(&router, &me);
        coin_back.token = "native".into();
        coin_back.amount = "1000000000000000000".into();
        let swap = grade_with(Some(vec![mv(&me, &router), coin_back]));
        assert_eq!(
            (swap.level, rules_of(&swap).contains(&"simulated_trade")),
            (Level::Amber, true)
        );
        let withdraw = grade_with(Some(vec![burned.clone(), mv(&router, &me)]));
        assert!(rules_of(&withdraw).contains(&"simulated_trade"));
        // Run-4: an NFT, an unlisted token or a zero amount coming back is nothing: the
        // contract that drains the account can log any of them.
        let mut nft_back = mv(&payee, &me);
        (nft_back.nft, nft_back.id, nft_back.amount) = (true, Some("1".into()), "1".into());
        let mut junk_back = mv(&payee, &me);
        junk_back.token = format!("0x{}", "66".repeat(20));
        let mut nothing_back = mv(&payee, &me);
        nothing_back.amount = "0".into();
        for back in [nft_back, junk_back, nothing_back] {
            let a = grade_with(Some(vec![mv(&me, &payee), back]));
            assert_eq!((a.level, rules_of(&a).contains(&"simulated_loss")), (Level::Red, true));
        }
        // Only part of the simulation read: red, whatever the part shows.
        let a = grade_partial(Some(vec![]), true);
        assert_eq!(
            (a.level, rules_of(&a).contains(&"simulation_partial")),
            (Level::Red, true)
        );
        // Not simulated, or nothing moved: no simulated finding.
        assert!(!rules_of(&grade_with(None)).iter().any(|r| r.starts_with("simulated_")));
        assert!(
            !rules_of(&grade_with(Some(vec![])))
                .iter()
                .any(|r| r.starts_with("simulated_"))
        );
    }

    /// Review-3: a drain with the call's own wei bounced back is still a drain. The coin nets
    /// to nothing, so nothing comes back; and a token that partly comes back still leaves.
    #[test]
    fn echoed_wei_doesnt_turn_simulated_loss_into_trade() {
        let me = format!("0x{}", hex::encode(FROM));
        let router = format!("0x{}", "6f".repeat(20));
        let attacker = format!("0x{}", "bb".repeat(20));
        let usdc = format!("0x{}", "83".repeat(20));
        let t = |token: &str, from: &str, to: &str, amount: &str| crate::EvmTransfer {
            token: token.into(),
            from: from.into(),
            to: to.into(),
            amount: amount.into(),
            nft: false,
            id: None,
        };
        let grade_moves = |moves: Vec<crate::EvmTransfer>, value: u128| {
            let mut r = req(
                EthAddress::from_bytes([0x6f; 20]),
                call(0x3593564cu32.to_be_bytes(), &[[0x60; 32]]),
            );
            r.tx.value = U256::from_u128(value);
            let ctx = Context {
                origin: Some("https://x.example".into()),
                origin_known: true,
                evm_transfers: Some(moves),
                symbols: [
                    (usdc.clone(), "USDC".to_owned()),
                    ("native".to_owned(), "INJ".to_owned()),
                ]
                .into(),
                ..Context::default()
            };
            evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx)
        };
        let drain = t(&usdc, &me, &attacker, "5000000000");
        let alone = grade_moves(vec![drain.clone()], 0);
        assert_eq!(alone.level, Level::Red);
        // Same drain; the call carries 1 wei, which the router sends straight back.
        let echoed = grade_moves(
            vec![
                drain.clone(),
                t("native", &me, &router, "1"),
                t("native", &router, &me, "1"),
            ],
            1,
        );
        assert_eq!(echoed.level, Level::Red);
        assert!(rules_of(&echoed).contains(&"simulated_loss"));
        assert!(!rules_of(&echoed).contains(&"simulated_trade"));
        // Some of the same token back: it still nets out of the account.
        let refunded = grade_moves(vec![drain.clone(), t(&usdc, &router, &me, "1")], 0);
        assert!(rules_of(&refunded).contains(&"simulated_loss"));
        // The coin out and a listed token back, more than went out of it: a trade, amber.
        let swap = grade_moves(
            vec![
                t("native", &me, &router, "1000000000000000000"),
                t(&usdc, &attacker, &me, "5000000"),
            ],
            10u128.pow(18),
        );
        assert!(rules_of(&swap).contains(&"simulated_trade"));
        // Everything that leaves comes back: nothing moved.
        let round = grade_moves(vec![t(&usdc, &me, &router, "5"), t(&usdc, &router, &me, "5")], 0);
        assert!(!rules_of(&round).iter().any(|r| r.starts_with("simulated_")));
        // A token that logs a mint to the account inside a transfer (an aToken's interest,
        // already in its balance) doesn't offset what leaves: the drain stays red.
        let atoken = format!("0x{}", "a7".repeat(20));
        let zero = format!("0x{}", "0".repeat(40));
        let minted = grade_moves(vec![t(&atoken, &zero, &me, "50"), t(&atoken, &me, &attacker, "50")], 0);
        assert_eq!(minted.level, Level::Red);
        assert!(rules_of(&minted).contains(&"simulated_loss"));
    }

    /// Review-3 left this open: a drain kept amber by paying back a sliver of another listed
    /// token, or the account's own coin wrapped. Dust is nothing (a millionth of a token, or
    /// under a dollar where priced), and where the host priced both sides, what comes back is
    /// weighed against what leaves as a site swap's minimum is.
    #[test]
    fn simulated_returns_are_weighed() {
        let me = format!("0x{}", hex::encode(FROM));
        let router = format!("0x{}", "6f".repeat(20));
        let attacker = format!("0x{}", "bb".repeat(20));
        let (usdc, usdt, winj, junk) = (
            format!("0x{}", "83".repeat(20)),
            format!("0x{}", "88".repeat(20)),
            format!("0x{}", "0d".repeat(20)),
            format!("0x{}", "99".repeat(20)),
        );
        let t = |token: &str, from: &str, to: &str, amount: &str| crate::EvmTransfer {
            token: token.into(),
            from: from.into(),
            to: to.into(),
            amount: amount.into(),
            nft: false,
            id: None,
        };
        let listed = Context {
            origin: Some("https://x.example".into()),
            origin_known: true,
            symbols: [
                (usdc.clone(), "USDC".to_owned()),
                (usdt.clone(), "USDT".to_owned()),
                (winj.clone(), "WINJ".to_owned()),
                ("native".to_owned(), "INJ".to_owned()),
            ]
            .into(),
            decimals: [(usdc.clone(), 6), (usdt.clone(), 6), (winj.clone(), 18)].into(),
            ..Context::default()
        };
        // INJ at $8; USDC and USDT at $1.
        let priced = Context {
            price_floors: [
                ("native".to_owned(), "125000000000000000".to_owned()),
                (winj.clone(), "125000000000000000".to_owned()),
                (usdc.clone(), "1000000".to_owned()),
                (usdt.clone(), "1000000".to_owned()),
            ]
            .into(),
            ..listed.clone()
        };
        let grade = |moves: Vec<crate::EvmTransfer>, value: u128, ctx: &Context| {
            let mut r = req(
                EthAddress::from_bytes([0x6f; 20]),
                call(0x3593564cu32.to_be_bytes(), &[[0x60; 32]]),
            );
            r.tx.value = U256::from_u128(value);
            let ctx = Context {
                evm_transfers: Some(moves),
                ..ctx.clone()
            };
            evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx)
        };
        let drain = t(&usdc, &me, &attacker, "100000000");
        let red_loss = |a: &Assessment, why: &str| {
            assert_eq!(a.level, Level::Red, "{why}: {:?}", rules_of(a));
            assert!(rules_of(a).contains(&"simulated_loss"), "{why}: {:?}", rules_of(a));
            assert!(!rules_of(a).contains(&"simulated_trade"), "{why}");
        };
        // A sliver of another listed token, priced or not.
        for ctx in [&listed, &priced] {
            red_loss(
                &grade(vec![drain.clone(), t(&usdt, &router, &me, "1")], 0, ctx),
                "1 base unit of USDT",
            );
            // The call's own wei, wrapped and sent back.
            red_loss(
                &grade(
                    vec![
                        drain.clone(),
                        t("native", &me, &router, "1"),
                        t(&winj, &router, &me, "1"),
                    ],
                    1,
                    ctx,
                ),
                "the coin wrapped",
            );
        }
        // Under a dollar's worth, where priced.
        red_loss(
            &grade(vec![drain.clone(), t(&usdt, &router, &me, "500000")], 0, &priced),
            "$0.50 of USDT",
        );
        assert!(
            rules_of(&grade(
                vec![drain.clone(), t(&usdt, &router, &me, "500000")],
                0,
                &listed
            ))
            .contains(&"simulated_trade")
        );
        // Weighed: $100 out and $5 back is red, $90 back amber, $99 back a plain trade.
        let weighed = |back: &str| grade(vec![drain.clone(), t(&usdt, &router, &me, back)], 0, &priced);
        let a = weighed("5000000");
        assert_eq!(
            (a.level, rules_of(&a).contains(&"simulated_value_lost")),
            (Level::Red, true)
        );
        let msg = |a: &Assessment, rule: &str| a.findings.iter().find(|f| f.rule == rule).unwrap().message.clone();
        assert_eq!(
            msg(&a, "simulated_value_lost"),
            "Simulated: about $100 leaves your account for 0xbbbb…bbbb and about $5.00 comes back. You would lose about 95% of it."
        );
        let a = weighed("90000000");
        assert_eq!(
            (a.level, rules_of(&a).contains(&"simulated_value_lost")),
            (Level::Amber, true)
        );
        let a = weighed("99000000");
        assert_eq!(a.level, Level::Amber);
        assert_eq!(
            msg(&a, "simulated_trade"),
            "Simulated: about $100 leaves your account for 0xbbbb…bbbb and about $99.00 comes back."
        );
        // Something leaves that the wallet has no price for: it can't weigh, as before.
        let a = grade(
            vec![t(&junk, &me, &attacker, "7"), t(&usdt, &router, &me, "50000000")],
            0,
            &priced,
        );
        assert_eq!(a.level, Level::Amber);
        assert!(msg(&a, "simulated_trade").ends_with("The wallet can't weigh one against the other."));
        // Run-6: but something unpriced leaving beside a priced drain (one Transfer log of a
        // token without a price, or of an NFT, which any contract in the call can emit) only
        // adds to the loss. It never cancels the weighing.
        let mut nft = t(&junk, &me, &attacker, "1");
        (nft.nft, nft.id) = (true, Some("7".into()));
        for extra in [t(&junk, &me, &attacker, "1"), nft] {
            let a = grade(
                vec![drain.clone(), extra, t(&usdt, &router, &me, "5000000")],
                0,
                &priced,
            );
            assert_eq!(
                (a.level, rules_of(&a).contains(&"simulated_value_lost")),
                (Level::Red, true)
            );
            assert_eq!(
                msg(&a, "simulated_value_lost"),
                "Simulated: about $100, and more the wallet can't price, leaves your account for 0xbbbb…bbbb and about $5.00 comes back. You would lose about 95% of it."
            );
        }
        // A fair price for the priced part, with something unpriced leaving too: amber, unweighed.
        let a = grade(
            vec![
                drain.clone(),
                t(&junk, &me, &attacker, "1"),
                t(&usdt, &router, &me, "99000000"),
            ],
            0,
            &priced,
        );
        assert_eq!(a.level, Level::Amber);
        assert!(msg(&a, "simulated_trade").ends_with("The wallet can't weigh the rest."));
    }

    #[test]
    fn calls_the_wallet_cant_read_are_never_info() {
        // A router, vault or lending pool the account approved or deposited at can pay that out
        // to whoever the calldata names: UniversalRouter execute (PERMIT2_TRANSFER_FROM to a
        // payee), ERC-4626 redeem(shares, receiver, owner), Aave withdraw(asset, max, to).
        let payee = [0xbb; 32];
        let mut user = [0u8; 32];
        user[12..].copy_from_slice(&FROM);
        let max = [0xff; 32];
        let grade_on = |chain_id: u64, cctp: Option<u64>, data: Vec<u8>| {
            let mut r = req(EthAddress::from_bytes([0x6f; 20]), data);
            r.tx.chain_id = chain_id;
            let side = match cctp {
                Some(c) => EvmSide {
                    injective: None,
                    cctp: Some((&MAINNET.cctp, MAINNET.cctp.evm_chain(c).unwrap())),
                },
                None => EvmSide::injective(&MAINNET),
            };
            evm_transaction(&r, &side, &Context::default())
        };
        for data in [
            call(0x3593564cu32.to_be_bytes(), &[[0x60; 32], payee]),
            call(0xba087652u32.to_be_bytes(), &[max, payee, user]),
            call(0x69328decu32.to_be_bytes(), &[payee, max, payee]),
        ] {
            for (chain_id, cctp) in [(8453, Some(8453)), (1776, None)] {
                let a = grade_on(chain_id, cctp, data.clone());
                assert_eq!(a.level, Level::Amber, "{chain_id} {}", hex::encode(&data[..4]));
                assert!(rules_of(&a).contains(&"contract_call_unread"));
            }
        }
    }

    #[test]
    fn other_chains_system_contracts() {
        let on = |chain_id: u64, to: [u8; 20], cctp: u64| {
            let mut r = req(EthAddress::from_bytes(to), vec![1, 2, 3, 4]);
            r.tx.chain_id = chain_id;
            let side = EvmSide {
                injective: None,
                cctp: Some((&MAINNET.cctp, MAINNET.cctp.evm_chain(cctp).unwrap())),
            };
            evm_transaction(&r, &side, &Context::default())
        };
        let mut bridge = [0u8; 20];
        bridge[0] = 0x42;
        bridge[19] = 0x10;
        let mut weth = bridge;
        weth[19] = 0x06;
        let mut arbsys = [0u8; 20];
        arbsys[19] = 0x64;
        let mut sei = [0u8; 20];
        sei[18] = 0x10;
        sei[19] = 0x09;
        assert_eq!(on(8453, bridge, 8453).level, Level::Red);
        assert!(rules_of(&on(8453, bridge, 8453)).contains(&"chain_system_contract"));
        assert!(!rules_of(&on(8453, weth, 8453)).contains(&"chain_system_contract"));
        assert_eq!(on(42_161, arbsys, 42_161).level, Level::Red);
        assert_eq!(on(999, [0x33; 20], 999).level, Level::Red);
        assert_eq!(on(1329, sei, 1329).level, Level::Red);
        assert_eq!(
            on(1, hex20("0000bbddc7ce488642fb579f8b00f3a590007251"), 1).level,
            Level::Red
        );
        assert_eq!(
            on(42_161, hex20("5288c571fd7ad117bea99bf60fe0846c4e84f933"), 42_161).level,
            Level::Red
        );
        // Base's predeploy address means nothing on Arbitrum.
        assert!(!rules_of(&on(42_161, bridge, 42_161)).contains(&"chain_system_contract"));
        // Run-6: the Superchain interop bridges on an OP chain, and every OP-stack predeploy
        // on an added chain (one the wallet doesn't pin, so no CCTP), are red too.
        let mut token_bridge = bridge;
        token_bridge[19] = 0x28;
        assert!(rules_of(&on(10, token_bridge, 10)).contains(&"chain_system_contract"));
        let added = |to: [u8; 20]| {
            let mut r = req(EthAddress::from_bytes(to), vec![1, 2, 3, 4]);
            r.tx.chain_id = 7_777_777;
            evm_transaction(
                &r,
                &EvmSide {
                    injective: None,
                    cctp: None,
                },
                &Context::default(),
            )
        };
        assert!(rules_of(&added(bridge)).contains(&"chain_system_contract"));
        assert!(!rules_of(&added(weth)).contains(&"chain_system_contract"));
        // Run-4: the gateways the router routes to burn the caller's tokens when called
        // directly; Arbitrum Sepolia has its own router, and One's means nothing there.
        for g in [
            "09e9222e96e7b4ae2a407b98d48e330053351eee",
            "096760f208390250649e3e8763348e783aef5562",
            "6c411ad3e74de3e7bd422b94a27770f5b86c623b",
        ] {
            assert!(
                rules_of(&on(42_161, hex20(g), 42_161)).contains(&"chain_system_contract"),
                "{g}"
            );
        }
        let sepolia = hex20("9fdd1c4e4aa24eec1d913fabea925594a20d43c7");
        assert!(rules_of(&on(421_614, sepolia, 42_161)).contains(&"chain_system_contract"));
        let one = hex20("5288c571fd7ad117bea99bf60fe0846c4e84f933");
        assert!(!rules_of(&on(421_614, one, 42_161)).contains(&"chain_system_contract"));
        // Run-5: Sepolia's own gateways, and One's mean nothing there (nor Sepolia's on One).
        let sepolia_gateways = [
            "6e244cd02bbb8a6dbd7f626f05b2ef82151ab502",
            "8ca1e1ac0f260bc4da7dd60aca6ca66208e642c5",
            "cfb1f08a4852699a979909e22c30263ca249556d",
        ];
        for g in sepolia_gateways {
            let on_sepolia = on(421_614, hex20(g), 42_161);
            assert!(rules_of(&on_sepolia).contains(&"chain_system_contract"), "{g}");
            assert_eq!(on_sepolia.level, Level::Red, "{g}");
            assert!(
                !rules_of(&on(42_161, hex20(g), 42_161)).contains(&"chain_system_contract"),
                "{g}"
            );
        }
        assert!(
            !rules_of(&on(421_614, hex20("09e9222e96e7b4ae2a407b98d48e330053351eee"), 42_161))
                .contains(&"chain_system_contract")
        );
    }

    /// Run-8: ERC-6909 grants are read whether or not the review has a simulation (Injective's
    /// node has none): an operator or an allowance is Red, taking one back Info, and any other
    /// byte form of either a token call the wallet can't read.
    #[test]
    fn erc6909_grants() {
        assert_eq!(abi::selector("setOperator(address,bool)"), SET_OPERATOR_6909);
        assert_eq!(abi::selector("approve(address,uint256,uint256)"), APPROVE_6909);
        let vault = EthAddress::from_bytes([0x66; 20]);
        let who = [0x77u8; 20];
        let n = |v: u8| {
            let mut w = [0u8; 32];
            w[31] = v;
            w
        };
        let first = |data: Vec<u8>| {
            let a = grade(&req(vault, data));
            (a.level, a.findings[0].rule)
        };
        assert_eq!(
            first(call(SET_OPERATOR_6909, &[addr_word(who), n(1)])),
            (Level::Red, "erc6909_operator")
        );
        assert_eq!(
            first(call(SET_OPERATOR_6909, &[addr_word(who), n(0)])),
            (Level::Info, "erc6909_operator_revoke")
        );
        assert_eq!(
            first(call(APPROVE_6909, &[addr_word(who), n(9), n(5)])),
            (Level::Red, "erc6909_allowance")
        );
        assert_eq!(
            first(call(APPROVE_6909, &[addr_word(who), n(9), [0xff; 32]])),
            (Level::Red, "erc6909_allowance")
        );
        assert_eq!(
            first(call(APPROVE_6909, &[addr_word(who), n(9), n(0)])),
            (Level::Info, "erc6909_allowance_revoke")
        );
        let mut trailing = call(SET_OPERATOR_6909, &[addr_word(who), n(1)]);
        trailing.push(0);
        for data in [trailing, call(SET_OPERATOR_6909, &[addr_word(who), n(2)])] {
            assert_eq!(first(data), (Level::Red, "token_call_unreadable"));
        }
    }

    /// Aave credit delegation on chain is red, as the signed kind is; taking it back is info
    /// only at a debt token the wallet vouches for (its own revoke).
    #[test]
    fn credit_delegation_on_chain() {
        let debt = EthAddress::from_bytes([0x66; 20]);
        let who = [0x77u8; 20];
        let mut five = [0u8; 32];
        five[31] = 5;
        let elsewhere = EvmSide {
            injective: None,
            cctp: None,
        };
        let grant = evm_transaction(
            &req(debt, call(APPROVE_DELEGATION, &[addr_word(who), five])),
            &elsewhere,
            &Context::default(),
        );
        assert_eq!((grant.level, grant.findings[0].rule), (Level::Red, "credit_delegation"));
        assert_eq!(
            grant.findings[0].message,
            "0x7777…7777 could borrow up to 5 base units on your credit, and the debt would be yours."
        );
        // Run-8: a trailing byte or a dirty delegatee word still runs at a debt token: Red,
        // never the Amber of an unread call.
        let mut trailing = call(APPROVE_DELEGATION, &[addr_word(who), five]);
        trailing.push(0);
        let mut dirty = addr_word(who);
        dirty[0] = 1;
        for data in [trailing, call(APPROVE_DELEGATION, &[dirty, five])] {
            let a = evm_transaction(&req(debt, data), &elsewhere, &Context::default());
            assert_eq!((a.level, a.findings[0].rule), (Level::Red, "token_call_unreadable"));
        }
        let revoke = req(debt, call(APPROVE_DELEGATION, &[addr_word(who), [0u8; 32]]));
        let unvouched = evm_transaction(&revoke, &elsewhere, &Context::default());
        assert!(!rules_of(&unvouched).contains(&"credit_delegation_revoke"));
        // The exact revoke at a token the wallet doesn't vouch for: read, so an unread call.
        assert_eq!(unvouched.level, Level::Amber);
        assert!(
            rules_of(&unvouched).contains(&"contract_call_unread"),
            "{:?}",
            rules_of(&unvouched)
        );
        let vouched = Context {
            erc20_contracts: vec![debt.to_checksum_hex()],
            ..Context::default()
        };
        let own = evm_transaction(&revoke, &elsewhere, &vouched);
        assert_eq!(
            (own.level, own.findings[0].rule),
            (Level::Info, "credit_delegation_revoke")
        );
        assert_eq!(
            own.findings[0].message,
            "Takes back 0x7777…7777's borrowing on your credit."
        );
    }

    /// INJ/USDT's spot market ID.
    const MARKET: &str = "0xa508cb32923323679f29a032c70342c147c17d0145625922b0ef22e955c844c0";

    /// Run-3: a swap sent straight to the spot swap precompile (0x68) is read: someone else
    /// as recipient or no minimum is red, and it is never below amber. Another Injective
    /// system address the wallet doesn't know is an unread call, red.
    #[test]
    fn orderbook_swap_precompile() {
        use abi::Val;
        let swap = |recipient: [u8; 20], min: u128| {
            let mut d = SWAP_EXACT_INPUT.to_vec();
            d.extend(abi::encode(&[
                Val::Word(addr_word([0; 20])),
                Val::Bytes(b"0xa508cb32923323679f29a032c70342c147c17d0145625922b0ef22e955c844c0".to_vec()),
                Val::Word(U256::from_u128(10u128.pow(21)).to_be_bytes()),
                Val::Word(U256::from_u128(min).to_be_bytes()),
                Val::Word(addr_word(recipient)),
                Val::Word(U256::from_u128(9_999_999_999).to_be_bytes()),
            ]));
            grade(&req(precompile(SWAP), d))
        };
        let own = swap(FROM, 5_000_000);
        assert_eq!(own.level, Level::Amber);
        assert!(rules_of(&own).contains(&"orderbook_swap"));
        let theirs = swap([0x22; 20], 5_000_000);
        assert_eq!(theirs.level, Level::Red);
        assert!(rules_of(&theirs).contains(&"swap_recipient"));
        let free = swap(FROM, 0);
        assert!(rules_of(&free).contains(&"swap_no_minimum"));
        // Most of the balance going in is said, as for a send.
        let ctx = Context {
            balances: [("native".to_owned(), "1100000000000000000000".to_owned())].into(),
            ..Context::default()
        };
        let mut d = req(precompile(SWAP), vec![]);
        d.tx.data = {
            let mut x = SWAP_EXACT_INPUT.to_vec();
            x.extend(abi::encode(&[
                Val::Word(addr_word([0; 20])),
                Val::Bytes(MARKET.as_bytes().to_vec()),
                Val::Word(U256::from_u128(10u128.pow(21)).to_be_bytes()),
                Val::Word(U256::from_u128(1).to_be_bytes()),
                Val::Word(addr_word(FROM)),
                Val::Word([0; 32]),
            ]));
            x
        };
        assert!(rules_of(&evm_transaction(&d, &EvmSide::injective(&MAINNET), &ctx)).contains(&"most_of_balance"));
        // Run-6 (run-4 C1's 0x68 half): its minimum weighed at the host's prices. A minimum of
        // 1 that loses 99.99% is red, as the same sale as a 0x65 order is; 1% is the plain
        // amber; unweighed it says it can't check.
        let weighed = |lost_bps: Option<i64>| {
            let ctx = Context {
                site_swap: Some(crate::SiteSwap { lost_bps }),
                ..Context::default()
            };
            evm_transaction(&d, &EvmSide::injective(&MAINNET), &ctx)
        };
        let a = weighed(Some(9_999));
        assert_eq!((a.level, rules_of(&a).contains(&"swap_value_lost")), (Level::Red, true));
        let a = weighed(Some(100));
        assert_eq!(
            (a.level, rules_of(&a).contains(&"swap_value_lost")),
            (Level::Amber, false)
        );
        let says = |a: &Assessment| {
            a.findings
                .iter()
                .find(|f| f.rule == "orderbook_swap")
                .unwrap()
                .message
                .clone()
        };
        assert_eq!(says(&a), "Sells on the INJ orderbook directly, at the minimum shown.");
        assert!(says(&weighed(None)).ends_with("the wallet can't check it against prices."));
        // The reader the vault's display uses reads the same call.
        let read = read_orderbook_swap(&d.tx.data).unwrap();
        assert_eq!((read.market.as_str(), read.minimum_out), (MARKET, U256::from_u128(1)));
        // Run-8 NV4: the market is exactly an ID. Another market's ID after it, a byte after
        // it, or a short name: unread, red, so the review never names a market the chain might
        // not trade.
        let other = "0x0611780ba69656949525013d947713300f56c37b6175e02f26bffa495c3208fe";
        for market in [
            format!("{MARKET}{}", &other[2..]),
            format!("{MARKET}\0"),
            "m".to_owned(),
            MARKET[..65].to_owned(),
        ] {
            let mut x = SWAP_EXACT_INPUT.to_vec();
            x.extend(abi::encode(&[
                Val::Word(addr_word([0; 20])),
                Val::Bytes(market.as_bytes().to_vec()),
                Val::Word(U256::from_u128(10u128.pow(21)).to_be_bytes()),
                Val::Word(U256::from_u128(1).to_be_bytes()),
                Val::Word(addr_word(FROM)),
                Val::Word([0; 32]),
            ]));
            assert!(read_orderbook_swap(&x).is_none(), "{market:?}");
            let a = grade(&req(precompile(SWAP), x));
            assert_eq!(
                (a.level, a.findings[0].rule),
                (Level::Red, "precompile_unknown"),
                "{market:?}"
            );
        }
        // Unread forms, and an unknown Injective precompile: red.
        assert_eq!(grade(&req(precompile(SWAP), vec![1, 2, 3, 4])).level, Level::Red);
        assert_eq!(grade(&req(precompile(0x69), vec![1, 2, 3, 4])).level, Level::Red);
        // An Ethereum precompile (ecrecover) called directly: odd, not dangerous.
        assert_eq!(grade(&req(precompile(0x01), vec![1, 2, 3, 4])).level, Level::Amber);
    }

    /// Run-3: the other standard ways to grant an allowance or operator rights are graded
    /// like approve, and the other standard sends go through the recipient rules.
    #[test]
    fn other_token_standards_grant_and_send() {
        use abi::Val;
        let token = EthAddress::from_bytes([0x11; 20]);
        let them = addr_word([0x22; 20]);
        let me = addr_word(FROM);
        let max = U256::MAX.to_be_bytes();
        let five = U256::from_u128(5).to_be_bytes();
        let with_data = |sel: [u8; 4], vals: Vec<Val>| {
            let mut d = sel.to_vec();
            d.extend(abi::encode(&vals));
            d
        };
        let one = |data: Vec<u8>| grade(&req(token, data));
        for data in [
            call(APPROVE_AND_CALL, &[them, max]),
            with_data(
                APPROVE_AND_CALL_DATA,
                vec![Val::Word(them), Val::Word(max), Val::Bytes(vec![1, 2])],
            ),
            call(INCREASE_APPROVAL, &[them, max]),
        ] {
            let a = one(data);
            assert_eq!(a.level, Level::Red);
            assert!(rules_of(&a).contains(&"unlimited_allowance"), "{:?}", rules_of(&a));
        }
        let op = one(call(AUTHORIZE_OPERATOR, &[them]));
        assert_eq!(op.level, Level::Red);
        assert!(rules_of(&op).contains(&"token_operator"));
        // approveAndCall(x, 0) takes an allowance back, as approve(x, 0) does.
        assert!(rules_of(&one(call(APPROVE_AND_CALL, &[them, [0; 32]]))).contains(&"allowance_revoke"));
        // Sends: named, and through the recipient rules.
        let sent = one(call(TRANSFER_AND_CALL, &[them, five]));
        assert!(rules_of(&sent).contains(&"token_send_call"), "{:?}", rules_of(&sent));
        let sent = one(with_data(
            TRANSFER_AND_CALL_DATA,
            vec![Val::Word(them), Val::Word(five), Val::Bytes(vec![])],
        ));
        assert!(rules_of(&sent).contains(&"token_send_call"), "{:?}", rules_of(&sent));
        let nft = one(with_data(
            SAFE_TRANSFER_1155,
            vec![
                Val::Word(me),
                Val::Word(them),
                Val::Word(five),
                Val::Word(five),
                Val::Bytes(vec![]),
            ],
        ));
        assert!(rules_of(&nft).contains(&"nft_send"), "{:?}", rules_of(&nft));
        let batch = one(with_data(
            SAFE_BATCH_TRANSFER_1155,
            vec![
                Val::Word(me),
                Val::Word(them),
                Val::Array(vec![Val::Word(five), Val::Word(max)]),
                Val::Array(vec![Val::Word(five), Val::Word(five)]),
                Val::Bytes(vec![]),
            ],
        ));
        let f = batch.findings.iter().find(|f| f.rule == "nft_send").expect("named");
        assert!(f.message.contains("2 kinds of token"), "{}", f.message);
        let other = one(with_data(
            SAFE_TRANSFER_1155,
            vec![
                Val::Word(them),
                Val::Word(them),
                Val::Word(five),
                Val::Word(five),
                Val::Bytes(vec![]),
            ],
        ));
        assert!(rules_of(&other).contains(&"transfer_from_other"));
        let other = one(call(TRANSFER_FROM_AND_CALL, &[them, them, five]));
        assert!(rules_of(&other).contains(&"transfer_from_other"));
        // Any other form of these is unreadable, and red.
        let mut trailing = call(AUTHORIZE_OPERATOR, &[them]);
        trailing.push(0);
        let mut uneven = with_data(
            SAFE_BATCH_TRANSFER_1155,
            vec![
                Val::Word(me),
                Val::Word(them),
                Val::Array(vec![Val::Word(five)]),
                Val::Array(vec![Val::Word(five), Val::Word(five)]),
                Val::Bytes(vec![]),
            ],
        );
        let mut extra = call(INCREASE_APPROVAL, &[them, max]);
        extra.push(0);
        let mut dirty = them;
        dirty[0] = 1;
        for data in [trailing, uneven.clone(), extra, call(APPROVE_AND_CALL, &[dirty, max])] {
            let a = one(data);
            assert_eq!(a.level, Level::Red);
            assert!(rules_of(&a).contains(&"token_call_unreadable"), "{:?}", rules_of(&a));
        }
        uneven.push(0);
        assert!(rules_of(&one(uneven)).contains(&"token_call_unreadable"));
    }

    const FROM: [u8; 20] = [0xaa; 20];

    fn req(to: EthAddress, data: Vec<u8>) -> TxRequest {
        TxRequest {
            from: EthAddress::from_bytes(FROM),
            tx: Eip1559Tx {
                chain_id: 1776,
                nonce: 0,
                max_priority_fee_per_gas: 1,
                max_fee_per_gas: 1,
                gas_limit: 100_000,
                to,
                value: U256::ZERO,
                data,
            },
        }
    }

    fn call(selector: [u8; 4], words: &[[u8; 32]]) -> Vec<u8> {
        let mut d = selector.to_vec();
        for w in words {
            d.extend_from_slice(w);
        }
        d
    }

    fn addr_word(a: [u8; 20]) -> [u8; 32] {
        let mut w = [0u8; 32];
        w[12..].copy_from_slice(&a);
        w
    }

    fn grade(r: &TxRequest) -> Assessment {
        evm_transaction(r, &EvmSide::injective(&MAINNET), &Context::default())
    }

    /// Talis on Injective EVM: its contracts named on their own network only, never graded
    /// lower for it; NFTs approved to Seaport (how a Talis listing starts) amber, on any chain.
    #[test]
    fn talis_contracts_are_named() {
        let pinned = |s: &str| EthAddress::parse_hex(s).unwrap();
        let auction = pinned("0xa4174A3aA35a04Fc6fA53817E74416B61CcC2C5F");
        let seaport = talis::seaport();
        let collection = EthAddress::from_bytes([0x44; 20]);
        let mut yes = [0u8; 32];
        yes[31] = 1;

        // A bid: an unread call carrying INJ, to the auction by name, still amber.
        let mut bid = req(auction, call([0x45, 0x4a, 0x2a, 0xb3], &[[0u8; 32]]));
        bid.tx.value = U256::from_u128(10u128.pow(18));
        let inj = Context {
            symbols: [("native".to_owned(), "INJ".to_owned())].into(),
            ..Context::default()
        };
        let a = evm_transaction(&bid, &EvmSide::injective(&MAINNET), &inj);
        assert_eq!(a.level, Level::Amber);
        let msg = |a: &Assessment, rule: &str| a.findings.iter().find(|f| f.rule == rule).unwrap().message.clone();
        assert_eq!(
            msg(&a, "contract_call_unread"),
            "The wallet can't read what this call to the Talis auction does. It can move tokens you approved or deposited there."
        );
        assert_eq!(msg(&a, "value_with_call"), "Sends 1 INJ to the Talis auction.");
        assert_eq!(msg(&a, "new_contract"), "First interaction with the Talis auction.");
        // Mainnet's address on testnet is someone else's.
        let t = evm_transaction(&bid, &EvmSide::injective(&TESTNET), &Context::default());
        assert!(
            msg(&t, "contract_call_unread").contains("0xa417"),
            "{}",
            msg(&t, "contract_call_unread")
        );

        // Escrowing NFTs with the auction (upgradeable): named, still red.
        let a = grade(&req(
            collection,
            call(SET_APPROVAL_FOR_ALL, &[addr_word(*auction.as_bytes()), yes]),
        ));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "nft_approval_all"));
        assert_eq!(
            a.findings[0].message,
            "The Talis auction could take ALL your NFTs in this collection."
        );

        // Seaport: amber here and on a chain the wallet pins nothing for; its revoke is named.
        let to_seaport = req(
            collection,
            call(SET_APPROVAL_FOR_ALL, &[addr_word(*seaport.as_bytes()), yes]),
        );
        let elsewhere = EvmSide {
            injective: None,
            cctp: None,
        };
        for a in [
            grade(&to_seaport),
            evm_transaction(&to_seaport, &elsewhere, &Context::default()),
        ] {
            assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "nft_approval_seaport"));
            assert_eq!(
                a.findings[0].message,
                "Lets Seaport move NFTs in this collection for listings you sign, and any you signed before."
            );
        }
        // Run-4: a call to Seaport the wallet can't read (validate, fulfil, match) is red; its
        // own cancels are info. The selectors are keccak256 of their signatures.
        let order = "(address,address,(uint8,address,uint256,uint256,uint256)[],(uint8,address,uint256,uint256,uint256,address)[],uint8,uint256,uint256,bytes32,uint256,bytes32,uint256)";
        let sel = |sig: &str| <[u8; 4]>::try_from(&keccak256(sig.as_bytes())[..4]).unwrap();
        assert_eq!(sel("incrementCounter()"), SEAPORT_INCREMENT_COUNTER);
        assert_eq!(sel(&format!("cancel({order}[])")), SEAPORT_CANCEL);
        let validate = sel(&format!("validate(({order},bytes)[])"));
        assert_eq!(validate, SEAPORT_VALIDATE);
        let a = grade(&req(seaport, call(validate, &[[0u8; 32]])));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "seaport_call"));
        // Run-7: the same at Seaport's other deployments, and validate sent anywhere.
        for other in OTHER_SEAPORTS
            .iter()
            .chain(["0x1111111111111111111111111111111111111111"].iter())
        {
            let a = grade(&req(
                EthAddress::parse_hex(other).unwrap(),
                call(validate, &[[0u8; 32]]),
            ));
            assert_eq!((a.level, a.findings[0].rule), (Level::Red, "seaport_call"), "{other}");
        }
        let a = grade(&req(
            EthAddress::parse_hex(OTHER_SEAPORTS[2]).unwrap(),
            call([0xde, 0xad, 0xbe, 0xef], &[[0u8; 32]]),
        ));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "seaport_call"));
        let a = grade(&req(seaport, SEAPORT_INCREMENT_COUNTER.to_vec()));
        assert_eq!((a.level, a.findings[0].rule), (Level::Info, "seaport_cancel"));
        // Run-5: where the host saw the counter not move, it says it cancels nothing.
        let stuck = Context {
            seaport_counter_stuck: true,
            ..Context::default()
        };
        let a = evm_transaction(
            &req(seaport, SEAPORT_INCREMENT_COUNTER.to_vec()),
            &EvmSide::injective(&MAINNET),
            &stuck,
        );
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "seaport_cancel_none"));
        // Run-6: where the host couldn't tell, it says it may cancel nothing.
        let unknown = Context {
            seaport_counter_unknown: true,
            ..Context::default()
        };
        let a = evm_transaction(
            &req(seaport, SEAPORT_INCREMENT_COUNTER.to_vec()),
            &EvmSide::injective(&MAINNET),
            &unknown,
        );
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "seaport_cancel_unknown"));
        let off = grade(&req(
            collection,
            call(SET_APPROVAL_FOR_ALL, &[addr_word(*seaport.as_bytes()), [0u8; 32]]),
        ));
        assert_eq!(
            off.findings[0].message,
            "Removes Seaport's access to your NFTs in this collection."
        );
        // An ERC20 allowance to Seaport (an offer in WINJ) is named, and unlimited is still red.
        let a = grade(&req(
            collection,
            call(APPROVE, &[addr_word(*seaport.as_bytes()), U256::MAX.to_be_bytes()]),
        ));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "unlimited_allowance"));
        assert_eq!(
            a.findings[0].message,
            "Seaport could take ALL of this token, now and later."
        );
    }

    fn precompile(n: u8) -> EthAddress {
        let mut b = [0u8; 20];
        b[19] = n;
        EthAddress::from_bytes(b)
    }

    /// Review of #8: a transaction checked through an endpoint a site gave (a chain it
    /// added that the list doesn't have) says so, the wallet's own sends too.
    #[test]
    fn a_site_endpoint_is_said() {
        let r = req(EthAddress::from_bytes([0x22; 20]), vec![]);
        let ctx = Context {
            endpoint_from: Some("https://app.example".into()),
            ..Default::default()
        };
        let a = evm_transaction(
            &r,
            &EvmSide {
                injective: None,
                cctp: None,
            },
            &ctx,
        );
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "site_endpoint"));
        assert_eq!(
            a.findings[0].message,
            "Checked through app.example's endpoint, which can make this look safe. Set your own in Settings."
        );
        assert!(grade(&r).findings.iter().all(|f| f.rule != "site_endpoint"));
    }

    /// F4: native coin attached to a token call is named, with its amount.
    #[test]
    fn value_attached_to_a_call_is_named() {
        let token = EthAddress::from_bytes([0x11; 20]);
        let them = EthAddress::from_bytes([0x22; 20]);
        let ctx = Context {
            symbols: [("native".to_owned(), "INJ".to_owned())].into(),
            ..Default::default()
        };
        let with_value = |data: Vec<u8>, value: u128| {
            let mut r = req(token, data);
            r.tx.value = U256::from_u128(value);
            evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx)
        };
        let transfer = erc20::transfer_calldata(&them, &U256::from_u128(1));
        let approve = call(APPROVE, &[addr_word([0x22; 20]), U256::from_u128(1).to_be_bytes()]);
        for data in [transfer.clone(), approve] {
            let a = with_value(data, 2_000_000_000_000_000_000);
            let f = a
                .findings
                .iter()
                .find(|f| f.rule == "value_with_call")
                .expect("value_with_call");
            assert_eq!(f.level, Level::Amber);
            assert_eq!(f.message, "Also sends 2 INJ to 0x1111…1111, besides the token call.");
        }
        // Any other call: named at info. No value, no finding.
        let a = with_value(vec![0x12, 0x34, 0x56, 0x78], 500_000_000_000_000_000);
        let f = a.findings.iter().find(|f| f.rule == "value_with_call").unwrap();
        assert_eq!(
            (f.level, f.message.as_str()),
            (Level::Info, "Sends 0.5 INJ to contract 0x1111…1111.")
        );
        assert!(
            !with_value(transfer, 0)
                .findings
                .iter()
                .any(|f| f.rule == "value_with_call")
        );
    }

    #[test]
    fn approvals() {
        let token = EthAddress::from_bytes([0x11; 20]);
        let approve = |amount: U256| req(token, call(APPROVE, &[addr_word([0x22; 20]), amount.to_be_bytes()]));
        let a = grade(&approve(U256::MAX));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "unlimited_allowance"));
        assert_eq!(grade(&approve(U256::from_u128(5))).level, Level::Amber);
        // Review-3: approve(x, 7) on an ERC721 lets x take NFT #7. A contract the wallet
        // doesn't vouch for as an ERC20 gets both readings; one it does, the allowance alone.
        let a = grade(&approve(U256::from_u128(7)));
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "allowance"));
        assert_eq!(
            a.findings[0].message,
            "On a token: 0x2222…2222 could spend this token up to the amount shown. On an NFT collection, lets 0x2222…2222 take NFT #7."
        );
        assert_eq!(a.findings[0].params["token_id"], "7");
        let own = Context {
            erc20_contracts: vec![token.to_checksum_hex()],
            ..Default::default()
        };
        let a = evm_transaction(&approve(U256::from_u128(7)), &EvmSide::injective(&MAINNET), &own);
        assert_eq!(
            a.findings[0].message,
            "0x2222…2222 could spend this token up to the amount shown."
        );
        // approve(x, 0) is a revoke on an ERC20 and a grant of NFT #0 on an ERC721: amber,
        // naming both, unless the wallet itself vouches for the token (its own revoke).
        let a = grade(&approve(U256::ZERO));
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "approve_zero_ambiguous"));
        assert!(a.findings[0].message.contains("NFT #0"), "{}", a.findings[0].message);
        let own = Context {
            erc20_contracts: vec![token.to_checksum_hex().to_lowercase()],
            ..Default::default()
        };
        let a = evm_transaction(&approve(U256::ZERO), &EvmSide::injective(&MAINNET), &own);
        assert_eq!((a.level, rules_of(&a)), (Level::Info, vec!["allowance_revoke"]));

        // Permit2's approve reads as a revoke only at Permit2; amount 0 elsewhere is unread.
        let p2 = |to: EthAddress, amount: U256| {
            req(
                to,
                call(
                    PERMIT2_APPROVE,
                    &[
                        addr_word([0x11; 20]),
                        addr_word([0x22; 20]),
                        amount.to_be_bytes(),
                        [0; 32],
                    ],
                ),
            )
        };
        assert_eq!(rules_of(&grade(&p2(permit2(), U256::ZERO))), ["allowance_revoke"]);
        let a = grade(&p2(EthAddress::from_bytes([0x6f; 20]), U256::ZERO));
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "contract_call_unread"));
        // Run-5: a grant at a copy of Permit2 (PancakeSwap's) is read as one, unlimited red and
        // limited amber, as at Permit2; a malformed form is red there as anywhere.
        let pancake = EthAddress::parse_hex("0x31c2f6fcff4f8759b3bd5bf0e1084a055615c768").unwrap();
        let max160 = U256::from_dec_str("1461501637330902918203684832716283019655932542975").unwrap();
        for at in [permit2(), pancake] {
            let a = grade(&p2(at, max160));
            assert_eq!(
                (a.level, a.findings[0].rule),
                (Level::Red, "permit2_allowance"),
                "{at:?}"
            );
            let a = grade(&p2(at, U256::from_u128(1 << 99)));
            assert_eq!(
                (a.level, a.findings[0].rule),
                (Level::Amber, "permit2_limited"),
                "{at:?}"
            );
            let mut long = p2(at, max160);
            long.tx.data.push(0);
            let a = grade(&long);
            assert_eq!(
                (a.level, a.findings[0].rule),
                (Level::Red, "token_call_unreadable"),
                "{at:?}"
            );
        }
        // Run-5: a site's invalidateNonces moves the nonce to its own choice, which makes a
        // permit signed for it usable: amber, saying so. The wallet's own (no origin) is info.
        let cancel = req(
            permit2(),
            call(
                PERMIT2_INVALIDATE,
                &[
                    addr_word([0x11; 20]),
                    addr_word([0x22; 20]),
                    U256::from_u128(65_541).to_be_bytes(),
                ],
            ),
        );
        let site = Context {
            origin: Some("https://app.example".into()),
            origin_known: true,
            ..Default::default()
        };
        let a = evm_transaction(&cancel, &EvmSide::injective(&MAINNET), &site);
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "permit2_cancel"));
        assert!(
            a.findings[0].message.contains("65541, which it makes usable"),
            "{}",
            a.findings[0].message
        );
        assert_eq!(
            (grade(&cancel).level, grade(&cancel).findings[0].rule),
            (Level::Info, "permit2_cancel")
        );
        // Permit2 is named as a spender on every chain, not only Injective's.
        let base = EvmSide {
            injective: None,
            cctp: None,
        };
        let a = evm_transaction(
            &req(
                token,
                call(
                    APPROVE,
                    &[addr_word(*permit2().as_bytes()), U256::from_u128(5).to_be_bytes()],
                ),
            ),
            &base,
            &Context::default(),
        );
        assert!(
            a.findings.iter().any(|f| f.message.contains("Permit2 could spend")),
            "{:?}",
            a.findings
        );

        let mut yes = [0u8; 32];
        yes[31] = 1;
        let a = grade(&req(token, call(SET_APPROVAL_FOR_ALL, &[addr_word([0x22; 20]), yes])));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "nft_approval_all"));

        // A plain transfer is just a send.
        let t = req(
            token,
            erc20::transfer_calldata(&EthAddress::from_bytes([0x22; 20]), &U256::from_u128(5)),
        );
        assert_eq!(grade(&t).findings.len(), 0);
    }

    /// Review-3: transferFrom(me, x, n) is an ERC20 transfer of n or NFT #n: named both ways,
    /// and n weighed against the balance as a transfer is.
    #[test]
    fn transfer_from_self_is_weighed() {
        let token = EthAddress::from_bytes([0x44; 20]);
        let ctx = Context {
            balances: [(token.to_checksum_hex(), "100".to_owned())].into(),
            ..Context::default()
        };
        let mut all = [0u8; 32];
        all[31] = 100;
        let r = req(
            token,
            call(TRANSFER_FROM, &[addr_word(FROM), addr_word([0xbb; 20]), all]),
        );
        let a = evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx);
        let f = a.findings.iter().find(|f| f.rule == "nft_send").expect("named");
        assert!(f.message.contains("an amount of 100 or NFT #100"), "{}", f.message);
        assert!(rules_of(&a).contains(&"most_of_balance"), "{:?}", rules_of(&a));
        // The same as transfer(x, 100) on the token.
        let t = req(
            token,
            erc20::transfer_calldata(&EthAddress::from_bytes([0xbb; 20]), &U256::from_u128(100)),
        );
        assert!(rules_of(&evm_transaction(&t, &EvmSide::injective(&MAINNET), &ctx)).contains(&"most_of_balance"));
        // safeTransferFrom is ERC721 only: no amount to weigh.
        let s = req(
            token,
            call(SAFE_TRANSFER_FROM, &[addr_word(FROM), addr_word([0xbb; 20]), all]),
        );
        assert!(!rules_of(&evm_transaction(&s, &EvmSide::injective(&MAINNET), &ctx)).contains(&"most_of_balance"));
    }

    /// Run-2 C1: a token call the rules can't read in its exact form (a trailing byte, a dirty
    /// address word) still runs on a Solidity token, so it is red, never an ungraded call.
    #[test]
    fn token_calls_the_wallet_cant_read_are_red() {
        let token = EthAddress::from_bytes([0x11; 20]);
        let them = addr_word([0x22; 20]);
        let me = addr_word(FROM);
        let mut yes = [0u8; 32];
        yes[31] = 1;
        let plus = |mut d: Vec<u8>| {
            d.push(0);
            d
        };
        let mut dirty = them;
        dirty[..12].fill(0xff);
        let max = U256::MAX.to_be_bytes();
        let unreadable = [
            plus(call(APPROVE, &[them, max])),
            call(APPROVE, &[dirty, max]),
            plus(call(INCREASE_ALLOWANCE, &[them, max])),
            plus(call(SET_APPROVAL_FOR_ALL, &[them, yes])),
            call(SET_APPROVAL_FOR_ALL, &[dirty, yes]),
            plus(erc20::transfer_calldata(
                &EthAddress::from_bytes([0x22; 20]),
                &U256::from_u128(5),
            )),
            plus(call(TRANSFER_FROM, &[me, them, yes])),
            plus(call(SAFE_TRANSFER_FROM, &[me, them, yes])),
        ];
        let base = MAINNET.cctp.evm_chain(8453).unwrap();
        let sides = [
            EvmSide::injective(&MAINNET),
            EvmSide {
                injective: None,
                cctp: Some((&MAINNET.cctp, base)),
            },
        ];
        // Known site and contract: nothing else is said about them.
        let ctx = Context {
            origin_known: true,
            known_contracts: vec![token.to_checksum_hex()],
            ..Default::default()
        };
        for side in &sides {
            for data in &unreadable {
                let a = evm_transaction(&req(token, data.clone()), side, &ctx);
                assert_eq!(a.level, Level::Red, "{}", hex::encode(data));
                assert_eq!(rules_of(&a), ["token_call_unreadable"], "{}", hex::encode(data));
            }
        }
        let a = grade(&req(token, unreadable[0].clone()));
        assert_eq!(
            a.findings[0].message,
            "Calls approve in a form the wallet can't read. The token may still run it."
        );
        // A contract never used before still says so: a lookalike token is that signal.
        assert_eq!(rules_of(&a), ["token_call_unreadable", "new_contract"]);
        // The exact forms keep their own rules.
        assert_eq!(
            rules_of(&grade(&req(token, call(APPROVE, &[them, max])))),
            ["unlimited_allowance"]
        );
        assert_eq!(
            rules_of(&grade(&req(token, call(SET_APPROVAL_FOR_ALL, &[them, yes])))),
            ["nft_approval_all"]
        );
        // Any other function of the same shape is a call the wallet can't read: never Info.
        let other = plus(call(0x12345678u32.to_be_bytes(), &[them, max]));
        let a = evm_transaction(&req(token, other), &sides[0], &ctx);
        assert_eq!(a.level, Level::Amber);
        assert!(rules_of(&a).contains(&"contract_call_unread"));
    }

    #[test]
    fn precompiles() {
        // The exchange approve creates grants: red, typed confirmation.
        let a = grade(&req(
            precompile(EXCHANGE),
            call(EXCHANGE_APPROVE, &[addr_word([0x33; 20])]),
        ));
        assert_eq!(
            (a.level, a.confirm, a.findings[0].rule),
            (Level::Red, Some("GRANT"), "exchange_grant")
        );

        // A deposit names its sender first: anyone but this account means using a grant it gave.
        let deposit = |sender: [u8; 32], id: &str| {
            let mut d = 0xe441dec9u32.to_be_bytes().to_vec();
            d.extend(abi::encode(&[
                abi::Val::Word(sender),
                abi::Val::Bytes(id.as_bytes().to_vec()),
                abi::Val::Bytes(b"inj".to_vec()),
                abi::Val::Word(U256::from_u128(500).to_be_bytes()),
            ]));
            req(precompile(EXCHANGE), d)
        };
        let a = grade(&deposit(addr_word(FROM), "1"));
        assert_eq!((a.level, a.findings[0].rule), (Level::Info, "precompile_call"));
        // Run-6: value sent with a precompile call lands on its keyless address: red, beside
        // the call's own reading, for a known precompile and an unknown one alike.
        for to in [EXCHANGE, 0x6f] {
            let mut d = deposit(addr_word(FROM), "1");
            d.tx.to = precompile(to);
            d.tx.value = U256::from_u128(400 * 10u128.pow(18));
            let a = grade(&d);
            assert_eq!(a.level, Level::Red, "{:?}", rules_of(&a));
            let f = a.findings.iter().find(|f| f.rule == "precompile_value").unwrap();
            assert!(
                f.message.starts_with("Also sends 400 ") && f.message.contains("to the precompile's own address"),
                "{}",
                f.message
            );
        }
        let a = grade(&deposit(addr_word([0x44; 20]), "1"));
        assert_eq!(a.findings[0].rule, "exchange_for_other");
        // Dirty high bytes: the precompile still acts for the low 20 bytes' account.
        let mut dirty = addr_word([0x44; 20]);
        dirty[0] = 0xff;
        assert_eq!(grade(&deposit(dirty, "1")).findings[0].rule, "exchange_for_other");
        let mut mine = addr_word(FROM);
        mine[0] = 0xff;
        assert_eq!(grade(&deposit(mine, "1")).findings[0].rule, "precompile_call");

        // Where it goes is the subaccount ID's, read as the exchange module reads it: the
        // sender's own (a nonce, or an ID that starts with the sender) is info; another
        // account's is a transfer it can withdraw (run-4: graded info before).
        let id = |owner: [u8; 20], prefix: &str| format!("{prefix}{}{}", hex::encode(owner), "0".repeat(23) + "1");
        for own in [id(FROM, "0x"), id(FROM, "")] {
            let a = grade(&deposit(addr_word(FROM), &own));
            assert_eq!((a.level, a.findings[0].rule), (Level::Info, "precompile_call"), "{own}");
        }
        // Run-7: an own trading account the wallet never reads is amber, as a Cosmos deposit
        // there is: by a full ID or a short nonce.
        let far = format!("0x{}{:024x}", hex::encode(FROM), 0x1000);
        for (own, level, rule) in [
            ("", Level::Info, "precompile_call"),
            ("1", Level::Info, "precompile_call"),
            ("9", Level::Info, "precompile_call"),
            ("10", Level::Amber, "exchange_deposit_unshown"),
            ("999", Level::Amber, "exchange_deposit_unshown"),
            (far.as_str(), Level::Amber, "exchange_deposit_unshown"),
        ] {
            let a = grade(&deposit(addr_word(FROM), own));
            assert_eq!((a.level, a.findings[0].rule), (level, rule), "{own}");
        }
        for other in [
            id([0xab; 20], "0x"),
            id([0xab; 20], ""),
            id([0xab; 20], "0x").to_uppercase().replacen("0X", "0x", 1),
        ] {
            let a = grade(&deposit(addr_word(FROM), &other));
            assert_eq!(
                (a.level, a.findings[0].rule),
                (Level::Red, "exchange_deposit_other"),
                "{other}"
            );
            assert_eq!(a.findings[0].params["denom"], "inj");
            assert_eq!(a.findings[0].params["amount"], "500");
        }
        // An ID the module refuses, and calldata not in its canonical form: unreadable.
        for bad in [id([0x44; 20], "0X"), "abcd".to_owned(), id([0x44; 20], "0x") + "0"] {
            assert_eq!(
                grade(&deposit(addr_word(FROM), &bad)).findings[0].rule,
                "precompile_unknown",
                "{bad}"
            );
        }
        let short_form = req(
            precompile(EXCHANGE),
            call(0xe441dec9u32.to_be_bytes(), &[addr_word(FROM)]),
        );
        assert_eq!(grade(&short_form).findings[0].rule, "precompile_unknown");

        // Review-3: margin and subaccount moves read both subaccounts. Margin added to another
        // account's position is theirs: red, as a deposit there is (info before).
        let between = |sel: u32, source: &str, dest: &str| {
            let mut d = sel.to_be_bytes().to_vec();
            d.extend(abi::encode(&[
                abi::Val::Word(addr_word(FROM)),
                abi::Val::Bytes(source.as_bytes().to_vec()),
                abi::Val::Bytes(dest.as_bytes().to_vec()),
                abi::Val::Bytes(format!("0x{}", "11".repeat(32)).into_bytes()),
                abi::Val::Word(U256::from_u128(10u128.pow(24)).to_be_bytes()),
            ]));
            grade(&req(precompile(EXCHANGE), d))
        };
        // Run-5: externalTransfer too, which names another account's subaccount by design.
        for sel in [0x8ff96af4, 0xaf78360b, 0x42eba2ed, EXCHANGE_EXTERNAL_TRANSFER] {
            for (source, dest) in [("0", "1"), ("0", id(FROM, "0x").as_str()), (id(FROM, "").as_str(), "2")] {
                let a = between(sel, source, dest);
                assert_eq!(
                    (a.level, a.findings[0].rule),
                    (Level::Info, "precompile_call"),
                    "{sel:x}"
                );
            }
            for (source, dest) in [
                ("0".to_owned(), id([0xbb; 20], "0x")),
                (id([0xbb; 20], "0x"), "0".to_owned()),
            ] {
                let a = between(sel, &source, &dest);
                assert_eq!(
                    (a.level, a.findings[0].rule),
                    (Level::Red, "exchange_subaccount_other"),
                    "{sel:x} {source} {dest}"
                );
            }
            for bad in ["abcd".to_owned(), id(FROM, "0X")] {
                assert_eq!(between(sel, "0", &bad).findings[0].rule, "precompile_unknown");
            }
            // Run-8: into an own trading account the wallet doesn't read, by a short or a full
            // ID: amber, as the deposit is; out of one, or to an empty ID (nonce 0), info.
            for dest in ["10", "999", far.as_str()] {
                let a = between(sel, "1", dest);
                assert_eq!(
                    (a.level, a.findings[0].rule),
                    (Level::Amber, "exchange_subaccount_unshown"),
                    "{sel:x} {dest}"
                );
            }
            for (source, dest) in [("10", "1"), ("1", "")] {
                let a = between(sel, source, dest);
                assert_eq!(
                    (a.level, a.findings[0].rule),
                    (Level::Info, "precompile_call"),
                    "{sel:x}"
                );
            }
            let short_form = req(precompile(EXCHANGE), call(sel.to_be_bytes(), &[addr_word(FROM)]));
            assert_eq!(grade(&short_form).findings[0].rule, "precompile_unknown");
        }
        // The reviewer's case: the sender's own funds into another account's position.
        let other = format!("0x{}{}", "bb".repeat(20), "0".repeat(24));
        let a = between(0x8ff96af4, "0", &other);
        assert_eq!(a.level, Level::Red);
        // An external transfer names who can withdraw it.
        let a = between(EXCHANGE_EXTERNAL_TRANSFER, "0", &other);
        assert!(
            a.findings[0].message.contains("0xbBbB…BBbB"),
            "{}",
            a.findings[0].message
        );
        assert_eq!(
            a.findings[0].params["destination_owner"],
            EthAddress::from_bytes([0xbb; 20]).to_checksum_hex()
        );

        // An order spends this account's balance at a worst price the site chose: red, as the
        // same Cosmos message is (run-4: a fixed amber before). A batch that only cancels is info.
        let spot = |order_type: &str, price: u128| {
            abi::Val::Tuple(vec![
                abi::Val::Bytes(format!("0x{}", "22".repeat(32)).into_bytes()),
                abi::Val::Bytes(id(FROM, "0x").into_bytes()),
                abi::Val::Bytes(Vec::new()),
                abi::Val::Word(U256::from_u128(price).to_be_bytes()),
                abi::Val::Word(U256::from_u128(1_000_000_000_000_000_000).to_be_bytes()),
                abi::Val::Bytes(Vec::new()),
                abi::Val::Bytes(order_type.as_bytes().to_vec()),
                abi::Val::Word([0; 32]),
            ])
        };
        let with = |sel: u32, vals: Vec<abi::Val>| {
            let mut d = sel.to_be_bytes().to_vec();
            d.extend(abi::encode(&vals));
            req(precompile(EXCHANGE), d)
        };
        let a = grade(&with(0x29d3d0e4, vec![abi::Val::Word(addr_word(FROM)), spot("buy", 1)]));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "order_unweighed"));
        assert!(
            a.findings[0].message.starts_with("Places a buy order"),
            "{}",
            a.findings[0].message
        );
        assert_eq!(a.findings[0].params["orders"][0]["price"], "1");
        let a = grade(&with(
            0x4881c7c6,
            vec![
                abi::Val::Word(addr_word(FROM)),
                abi::Val::Array(vec![spot("sell", 1), spot("sellPostOnly", 2)]),
            ],
        ));
        assert_eq!(
            (a.level, a.findings[0].message.as_str()),
            (
                Level::Red,
                "Places 2 orders on the INJ orderbook at a price the wallet can't check. It can spend all of what it trades."
            )
        );
        let batch = |creates: Vec<abi::Val>| {
            with(
                0xcb0b6590,
                vec![
                    abi::Val::Word(addr_word(FROM)),
                    abi::Val::Tuple(vec![
                        abi::Val::Bytes(id(FROM, "0x").into_bytes()),
                        abi::Val::Array(vec![abi::Val::Bytes(b"0x22".to_vec())]),
                        abi::Val::Array(Vec::new()),
                        abi::Val::Array(creates),
                        abi::Val::Array(Vec::new()),
                        abi::Val::Array(Vec::new()),
                        abi::Val::Array(Vec::new()),
                    ]),
                ],
            )
        };
        assert_eq!(
            (
                grade(&batch(Vec::new())).level,
                grade(&batch(Vec::new())).findings[0].rule
            ),
            (Level::Info, "precompile_call")
        );
        assert_eq!(grade(&batch(vec![spot("sell", 1)])).findings[0].rule, "order_unweighed");
        // An order type the module refuses, or a non-canonical order: unreadable, red.
        let a = grade(&with(
            0x29d3d0e4,
            vec![abi::Val::Word(addr_word(FROM)), spot("buyAtomic", 1)],
        ));
        assert_eq!(a.findings[0].rule, "precompile_unknown");
        let mut d = with(0x29d3d0e4, vec![abi::Val::Word(addr_word(FROM)), spot("buy", 1)]);
        d.tx.data.push(0);
        assert_eq!(grade(&d).findings[0].rule, "precompile_unknown");

        // Unknown methods on a precompile are red; staking is readable.
        assert_eq!(grade(&req(precompile(EXCHANGE), vec![1, 2, 3, 4])).level, Level::Red);
        let a = grade(&req(precompile(STAKING), 0x03f24de1u32.to_be_bytes().to_vec()));
        assert_eq!(a.findings[0].message, "Stakes INJ with a validator.");
        assert_eq!(grade(&req(precompile(BANK), vec![0; 4])).level, Level::Amber);
        // Off Injective, a system address is just unusual.
        let a = evm_transaction(
            &req(precompile(EXCHANGE), vec![0; 4]),
            &EvmSide {
                injective: None,
                cctp: None,
            },
            &Context::default(),
        );
        assert_eq!(a.findings[0].rule, "system_address");
    }

    #[test]
    fn value_and_gas_against_balance() {
        let mut r = req(EthAddress::from_bytes([0x55; 20]), vec![]);
        r.tx.value = U256::from_u128(60);
        let ctx = Context {
            balances: [("native".to_owned(), "100".to_owned())].into(),
            ..Default::default()
        };
        let rules: Vec<_> = evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx)
            .findings
            .iter()
            .map(|f| f.rule)
            .collect();
        // 60 is over half; 60 + 100,000 gas at 1 wei is over the balance.
        assert_eq!(rules, ["most_of_balance", "gas_over_balance"]);
    }

    /// Run-8 NV12: a native or ERC20 balance the host couldn't read is weighed as unknown:
    /// the value, the fee and an approval aren't graded as covered by it.
    #[test]
    fn an_unread_balance_is_weighed_as_unknown() {
        let rules = |r: &TxRequest, ctx: &Context| {
            evm_transaction(r, &EvmSide::injective(&MAINNET), ctx)
                .findings
                .iter()
                .map(|f| (f.rule, f.level))
                .collect::<Vec<_>>()
        };
        // Injective's bank read failed: a value send, and a call paying only its fee.
        let bank = Context {
            bank_unread: true,
            ..Default::default()
        };
        let mut send = req(EthAddress::from_bytes([0x55; 20]), vec![]);
        send.tx.value = U256::from_u128(60);
        assert_eq!(rules(&send, &bank), [("balance_unread", Level::Amber)]);
        send.tx.value = U256::ZERO;
        assert_eq!(rules(&send, &bank), [("balance_unread", Level::Amber)]);
        // Elsewhere, its coin's read failed.
        let native = Context {
            balances_unread: vec!["native".into()],
            ..Default::default()
        };
        assert_eq!(rules(&send, &native), [("balance_unread", Level::Amber)]);
        // Read, or not asked for: as before.
        assert_eq!(rules(&send, &Context::default()), []);
        // An ERC20 whose balanceOf was refused: an approval is red, as over a read balance.
        let token = EthAddress::from_bytes([0x44; 20]);
        let approve = req(
            token,
            call(
                APPROVE,
                &[addr_word([0x66; 20]), U256::from_u128(5_000_000).to_be_bytes()],
            ),
        );
        let unread = Context {
            balances_unread: vec![token.to_checksum_hex().to_lowercase()],
            ..Default::default()
        };
        let a = evm_transaction(&approve, &EvmSide::injective(&MAINNET), &unread);
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "allowance_over_balance"));
        let a = evm_transaction(&approve, &EvmSide::injective(&MAINNET), &Context::default());
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "allowance"));
        // The bank's read says nothing of an ERC20's.
        let a = evm_transaction(&approve, &EvmSide::injective(&MAINNET), &bank);
        assert_eq!(a.findings[0].rule, "allowance");
    }

    fn route(name: &str) -> (EthAddress, U256, Vec<u8>, EthAddress) {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../injective/tests/choice_routes.json")).unwrap();
        let c = v["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let hex = |k: &str| hex::decode(c[k].as_str().unwrap().trim_start_matches("0x")).unwrap();
        (
            EthAddress::from_bytes(hex("to").try_into().unwrap()),
            U256::from_dec_str(c["value"].as_str().unwrap()).unwrap(),
            hex("data"),
            EthAddress::parse_hex(c["api"]["recipient"].as_str().unwrap()).unwrap(),
        )
    }

    /// A position decrease the wallet built: info when it pays this account, red when it pays
    /// another, amber when a removal has no floor. Any other plan at the manager is unread.
    #[test]
    fn position_decreases() {
        use choice_wallet_injective::positions::{Decrease, decrease_calldata};
        let pm = MAINNET.choice.cl_position_manager().expect("pinned");
        let base = Decrease {
            token_id: U256::from_u128(77),
            liquidity: U256::ZERO,
            amount0_min: U256::ZERO,
            amount1_min: U256::ZERO,
            currency0: EthAddress::from_bytes([0x11; 20]),
            currency1: EthAddress::from_bytes([0x22; 20]),
            recipient: EthAddress::from_bytes(FROM),
            deadline: U256::from_u128(1_893_456_000),
        };
        let grade = |d: &Decrease| {
            evm_transaction(
                &req(pm, decrease_calldata(d).unwrap()),
                &EvmSide::injective(&MAINNET),
                &Context::default(),
            )
        };
        let a = grade(&base);
        assert_eq!(rules_of(&a), ["position_decrease"]);
        assert_eq!(a.level, Level::Info);
        assert!(a.findings[0].message.starts_with("Collects the fees position #77"));

        let removal = Decrease {
            liquidity: U256::from_u128(1_000),
            amount0_min: U256::from_u128(5),
            ..base.clone()
        };
        assert_eq!(rules_of(&grade(&removal)), ["position_decrease"]);
        let floorless = Decrease {
            liquidity: U256::from_u128(1_000),
            ..base.clone()
        };
        let a = grade(&floorless);
        assert_eq!(rules_of(&a), ["position_no_minimum", "position_decrease"]);
        assert_eq!(a.level, Level::Amber);

        let elsewhere = Decrease {
            recipient: EthAddress::from_bytes([0x99; 20]),
            ..base.clone()
        };
        let a = grade(&elsewhere);
        assert!(rules_of(&a).contains(&"position_recipient"));
        assert_eq!(a.level, Level::Red);
        // Infinity's "whoever calls" is this account; the manager itself is anyone's to sweep.
        let mut one = [0u8; 20];
        one[19] = 1;
        let caller = Decrease {
            recipient: EthAddress::from_bytes(one),
            ..removal.clone()
        };
        assert_eq!(rules_of(&grade(&caller)), ["position_decrease"]);
        let mut two = [0u8; 20];
        two[19] = 2;
        let manager = Decrease {
            recipient: EthAddress::from_bytes(two),
            ..removal.clone()
        };
        assert_eq!(grade(&manager).level, Level::Red);

        // A site's removal: its minimums are the site's word, so a warning; its collect isn't.
        let site = Context {
            origin: Some("https://app.example".into()),
            origin_known: true,
            ..Context::default()
        };
        let from_site = |d: &Decrease| {
            evm_transaction(
                &req(pm, decrease_calldata(d).unwrap()),
                &EvmSide::injective(&MAINNET),
                &site,
            )
        };
        let a = from_site(&removal);
        assert!(rules_of(&a).contains(&"position_site_minimums"), "{:?}", rules_of(&a));
        assert_eq!(a.level, Level::Amber);
        assert!(!rules_of(&from_site(&base)).contains(&"position_site_minimums"));

        // The same bytes to another contract: unread, as before. Another plan at the manager,
        // which can pay a position to anyone, is Red (run-8).
        let other = evm_transaction(
            &req(EthAddress::from_bytes([0x33; 20]), decrease_calldata(&base).unwrap()),
            &EvmSide::injective(&MAINNET),
            &Context::default(),
        );
        assert!(rules_of(&other).contains(&"contract_call_unread"));
        let mut plan = decrease_calldata(&base).unwrap();
        plan.push(0);
        let unread = evm_transaction(&req(pm, plan), &EvmSide::injective(&MAINNET), &Context::default());
        assert!(
            rules_of(&unread).contains(&"position_unreadable"),
            "{:?}",
            rules_of(&unread)
        );
        assert_eq!(unread.level, Level::Red);
    }

    /// Run-8: a position at Choice's CL position manager carries all its liquidity and fees.
    /// Giving one away, or letting someone take it, is Red in every ERC721 form; a revoke, a
    /// move to this account and another account's position keep the ordinary NFT rules.
    #[test]
    fn position_handovers_at_the_manager() {
        let pm = MAINNET.choice.cl_position_manager().expect("pinned");
        let id = {
            let mut w = [0u8; 32];
            w[31] = 7;
            w
        };
        let them = [0x55; 20];
        let bytes = |len: usize| {
            let mut w = [0u8; 32];
            w[31] = len as u8;
            w
        };
        for (sel, extra) in [
            (TRANSFER_FROM, vec![]),
            (SAFE_TRANSFER_FROM, vec![]),
            (
                SAFE_TRANSFER_FROM_DATA,
                vec![
                    {
                        let mut w = [0u8; 32];
                        w[31] = 0x80;
                        w
                    },
                    bytes(0),
                ],
            ),
        ] {
            let mut words = vec![addr_word(FROM), addr_word(them), id];
            words.extend(extra);
            let a = grade(&req(pm, call(sel, &words)));
            assert!(rules_of(&a).contains(&"position_give"), "{sel:x?}: {:?}", rules_of(&a));
            assert_eq!(a.level, Level::Red, "{sel:x?}");
            // The same transfer at any other collection is still the ordinary NFT gift.
            let elsewhere = grade(&req(EthAddress::from_bytes([0x33; 20]), call(sel, &words)));
            assert!(!rules_of(&elsewhere).contains(&"position_give"), "{sel:x?}");
        }
        let a = grade(&req(pm, call(APPROVE, &[addr_word(them), id])));
        assert_eq!(
            (a.level, rules_of(&a).contains(&"position_approve")),
            (Level::Red, true),
            "{:?}",
            rules_of(&a)
        );
        // A revoke, a move to this account, and another account's position: not a handover.
        let revoke = grade(&req(pm, call(APPROVE, &[addr_word([0; 20]), id])));
        assert!(
            !rules_of(&revoke).contains(&"position_approve"),
            "{:?}",
            rules_of(&revoke)
        );
        let home = grade(&req(pm, call(TRANSFER_FROM, &[addr_word(FROM), addr_word(FROM), id])));
        assert!(!rules_of(&home).contains(&"position_give"));
        let theirs = grade(&req(pm, call(TRANSFER_FROM, &[addr_word(them), addr_word(FROM), id])));
        assert!(!rules_of(&theirs).contains(&"position_give"));
        // Run-9: an operator over every position, Seaport included, is red; its revoke is the
        // ordinary Info. At another collection, Seaport's grant stays the listing amber.
        let mut yes = [0u8; 32];
        yes[31] = 1;
        for operator in [*talis::seaport().as_bytes(), them] {
            let a = grade(&req(pm, call(SET_APPROVAL_FOR_ALL, &[addr_word(operator), yes])));
            assert_eq!(
                (a.level, rules_of(&a).contains(&"position_approve")),
                (Level::Red, true),
                "{:?}",
                rules_of(&a)
            );
        }
        let off = grade(&req(
            pm,
            call(
                SET_APPROVAL_FOR_ALL,
                &[addr_word(*talis::seaport().as_bytes()), [0; 32]],
            ),
        ));
        assert_eq!((off.level, off.findings[0].rule), (Level::Info, "nft_approval_revoke"));
        let elsewhere = grade(&req(
            EthAddress::from_bytes([0x33; 20]),
            call(SET_APPROVAL_FOR_ALL, &[addr_word(*talis::seaport().as_bytes()), yes]),
        ));
        assert!(
            rules_of(&elsewhere).contains(&"nft_approval_seaport"),
            "{:?}",
            rules_of(&elsewhere)
        );
    }

    /// Liquidity added: info, its caps counted as leaving; the review names the manager as a
    /// Permit2 spender.
    #[test]
    fn position_increases() {
        use choice_wallet_injective::positions::{Increase, increase_calldata};
        let pm = MAINNET.choice.cl_position_manager().expect("pinned");
        let add = Increase {
            token_id: U256::from_u128(77),
            liquidity: U256::from_u128(1_000),
            amount0_max: U256::from_u128(5),
            amount1_max: U256::from_u128(7),
            currency0: EthAddress::from_bytes([0x11; 20]),
            currency1: EthAddress::from_bytes([0x22; 20]),
            deadline: U256::from_u128(1_893_456_000),
        };
        let a = evm_transaction(
            &req(pm, increase_calldata(&add).unwrap()),
            &EvmSide::injective(&MAINNET),
            &Context::default(),
        );
        assert_eq!(rules_of(&a), ["position_increase"]);
        assert_eq!(a.level, Level::Info);
        // A site's: its caps are the site's word, so a warning.
        let site = Context {
            origin: Some("https://app.example".into()),
            origin_known: true,
            ..Context::default()
        };
        let a = evm_transaction(
            &req(pm, increase_calldata(&add).unwrap()),
            &EvmSide::injective(&MAINNET),
            &site,
        );
        assert!(rules_of(&a).contains(&"position_site_caps"), "{:?}", rules_of(&a));
        assert_eq!(a.level, Level::Amber);
        // Run-8: what a site's add puts in becomes the position owner's. Held by this account:
        // no more than the caps warning; by another: Red; owner unread: a warning that says so.
        assert!(rules_of(&a).contains(&"position_owner_unread"), "{:?}", rules_of(&a));
        let owned_by = |owner: &str| {
            let ctx = Context {
                cl_position_owners: [("77".to_string(), owner.to_string())].into(),
                ..site.clone()
            };
            evm_transaction(
                &req(pm, increase_calldata(&add).unwrap()),
                &EvmSide::injective(&MAINNET),
                &ctx,
            )
        };
        let mine = owned_by(&EthAddress::from_bytes(FROM).to_checksum_hex().to_lowercase());
        assert_eq!(rules_of(&mine), ["position_site_caps", "position_increase"]);
        assert_eq!(mine.level, Level::Amber);
        let theirs = owned_by("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        assert!(
            rules_of(&theirs).contains(&"position_not_owned"),
            "{:?}",
            rules_of(&theirs)
        );
        assert_eq!(theirs.level, Level::Red);
        let named = crate::swap::permit2_approve(
            Some(&MAINNET.choice),
            &add.currency0,
            &pm,
            U256::from_u128(5),
            1_893_456_000,
            false,
            crate::swap::Held::Within,
        );
        assert!(
            named.message.starts_with("Choice's position manager could spend"),
            "{}",
            named.message
        );
    }

    fn rules_of(a: &Assessment) -> Vec<&'static str> {
        a.findings.iter().map(|f| f.rule).collect()
    }

    #[test]
    fn choice_swaps() {
        let (to, value, data, recipient) = route("m-inj-usdt");
        let mut r = req(to, data.clone());
        r.tx.value = value;
        r.from = recipient;
        // All of this account's INJ into the swap: it pays this account, so nothing "leaves".
        let ctx = Context {
            balances: [("native".to_owned(), value.to_string())].into(),
            ..Context::default()
        };
        let a = evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx);
        // The gas is on top of a balance the swap takes whole; nothing about the swap itself.
        assert_eq!(rules_of(&a), ["gas_over_balance", "swap"]);
        assert_eq!(
            a.findings[1].params["token_in"],
            "0x0000000000000000000000000000000000000000"
        );
        assert_eq!(a.findings[1].params["minimum_out"], "8145811");
        // A site's swap, weighed by the host: a minimum worth far less than the input is red,
        // one the wallet can't price is amber, a fair one adds nothing.
        let site = |lost_bps: Option<i64>| {
            let ctx = Context {
                site_swap: Some(crate::SiteSwap { lost_bps }),
                ..Context::default()
            };
            evm_transaction(&r, &EvmSide::injective(&MAINNET), &ctx)
        };
        let dust = site(Some(9_999));
        assert_eq!(dust.level, Level::Red);
        assert!(rules_of(&dust).contains(&"swap_value_lost"));
        assert_eq!(site(Some(800)).level, Level::Amber);
        assert!(rules_of(&site(None)).contains(&"swap_unweighed"));
        assert_eq!(rules_of(&site(Some(100))), ["swap"]);
        // Signed by another account, the same route pays someone else.
        r.from = EthAddress::from_bytes(FROM);
        let a = grade(&r);
        assert_eq!(a.level, Level::Red);
        assert!(rules_of(&a).contains(&"swap_recipient"));
        // Testnet has no aggregator there: a contract call the wallet can't read.
        let mut t = req(to, data);
        t.tx.chain_id = 1439;
        assert_eq!(
            rules_of(&evm_transaction(&t, &EvmSide::injective(&TESTNET), &Context::default())),
            ["contract_call_unread", "new_contract"]
        );
        // Junk to the aggregator.
        assert_eq!(
            rules_of(&grade(&req(to, vec![0xdd, 0xab, 0x6e, 0x8d, 1]))),
            ["swap_unreadable"]
        );
        // The router: value it doesn't use.
        let (rt, _, rdata, _) = route("t-winj-usdt");
        let mut rr = req(rt, rdata);
        rr.tx.chain_id = 1439;
        rr.tx.value = U256::from_u128(1);
        let a = evm_transaction(&rr, &EvmSide::injective(&TESTNET), &Context::default());
        assert_eq!(rules_of(&a), ["swap_value", "swap"]);
    }

    #[test]
    fn permit2_and_choice_are_named() {
        let permit2 = MAINNET.choice.permit2();
        let aggregator = EthAddress::parse_hex(MAINNET.choice.aggregator.unwrap()).unwrap();
        let token = addr_word([0x11; 20]);
        let small = U256::from_u128(5_000_000).to_be_bytes();
        let soon = U256::from_u128(1_800_000_000).to_be_bytes();
        let p2 = |amount: [u8; 32], exp: [u8; 32]| {
            req(
                permit2,
                call(
                    PERMIT2_APPROVE,
                    &[token, addr_word(*aggregator.as_bytes()), amount, exp],
                ),
            )
        };
        // From a site: a warning.
        let site = Context {
            origin: Some("https://app.example".into()),
            origin_known: true,
            ..Context::default()
        };
        let a = evm_transaction(&p2(small, soon), &EvmSide::injective(&MAINNET), &site);
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "permit2_limited"));
        assert!(
            a.findings[0]
                .message
                .starts_with("Choice's aggregator could spend this token through Permit2"),
            "{}",
            a.findings[0].message
        );
        // The wallet's own swap step: said, not warned of; over the balance it is red.
        let a = grade(&p2(small, soon));
        assert_eq!((a.level, a.findings[0].rule), (Level::Info, "permit2_limited"));
        assert_eq!(
            a.findings[0].message,
            "Lets Choice's aggregator take up to this amount through Permit2, for a short time."
        );
        let poor = Context {
            balances: [(
                EthAddress::from_bytes([0x11; 20]).to_checksum_hex(),
                "4999999".to_owned(),
            )]
            .into(),
            ..Context::default()
        };
        let a = evm_transaction(&p2(small, soon), &EvmSide::injective(&MAINNET), &poor);
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "allowance_over_balance"));
        // Run-8: a site's, over what the account holds, is red on Injective EVM and elsewhere,
        // as the same grant made by an ERC20 approve is; within it, the amber it was.
        let poor_site = Context {
            origin: Some("https://app.example".into()),
            origin_known: true,
            ..poor.clone()
        };
        let elsewhere = EvmSide {
            injective: None,
            cctp: None,
        };
        for side in [EvmSide::injective(&MAINNET), elsewhere] {
            let a = evm_transaction(&p2(small, soon), &side, &poor_site);
            assert_eq!((a.level, a.findings[0].rule), (Level::Red, "allowance_over_balance"));
            let erc20 = evm_transaction(
                &req(
                    EthAddress::from_bytes([0x11; 20]),
                    call(APPROVE, &[addr_word(*aggregator.as_bytes()), small]),
                ),
                &side,
                &poor_site,
            );
            assert_eq!((erc20.level, erc20.findings[0].rule), (a.level, a.findings[0].rule));
            let rich = Context {
                balances: [(
                    EthAddress::from_bytes([0x11; 20]).to_checksum_hex(),
                    "5000000".to_owned(),
                )]
                .into(),
                ..poor_site.clone()
            };
            let a = evm_transaction(&p2(small, soon), &side, &rich);
            assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "permit2_limited"));
            // Run-9: a balance the host asked for and couldn't read is weighed as unknown, as
            // the ERC20 approve twin weighs it (run-8 NV12): red, never the amber it was.
            let unread = Context {
                balances: Default::default(),
                balances_unread: vec![EthAddress::from_bytes([0x11; 20]).to_checksum_hex()],
                ..poor_site.clone()
            };
            let a = evm_transaction(&p2(small, soon), &side, &unread);
            assert_eq!((a.level, a.findings[0].rule), (Level::Red, "allowance_over_balance"));
            assert!(
                a.findings[0].message.contains("couldn't read how much you hold"),
                "{}",
                a.findings[0].message
            );
            let erc20 = evm_transaction(
                &req(
                    EthAddress::from_bytes([0x11; 20]),
                    call(APPROVE, &[addr_word(*aggregator.as_bytes()), small]),
                ),
                &side,
                &unread,
            );
            assert_eq!((erc20.level, erc20.findings[0].rule), (a.level, a.findings[0].rule));
        }
        // Nor is it the wallet's own Info step: an unread balance is never within the amount.
        let own_unread = Context {
            balances_unread: vec![EthAddress::from_bytes([0x11; 20]).to_checksum_hex()],
            ..Context::default()
        };
        let a = evm_transaction(&p2(small, soon), &EvmSide::injective(&MAINNET), &own_unread);
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "allowance_over_balance"));
        // To a spender that isn't Choice's: amber, the wallet's own or not.
        let other = req(
            permit2,
            call(PERMIT2_APPROVE, &[token, addr_word([0x33; 20]), small, soon]),
        );
        assert_eq!(grade(&other).level, Level::Amber);
        let mut max160 = [0u8; 32];
        max160[12..].fill(0xff);
        assert_eq!(grade(&p2(max160, soon)).level, Level::Red);
        assert_eq!(grade(&p2([0; 32], soon)).findings[0].rule, "allowance_revoke");
        // Out of range for uint160: not read as an approval, so red as unreadable (and Permit2
        // is a contract this context hasn't seen).
        assert_eq!(
            rules_of(&grade(&p2([0xff; 32], soon))),
            ["token_call_unreadable", "new_contract"]
        );
        // An ERC20 approval to Permit2 names it.
        let a = grade(&req(
            EthAddress::from_bytes([0x11; 20]),
            call(APPROVE, &[addr_word(*permit2.as_bytes()), small]),
        ));
        assert!(
            a.findings[0]
                .message
                .starts_with("On a token: Permit2 could spend this token up to the amount shown."),
            "{}",
            a.findings[0].message
        );
    }

    /// A burn on mainnet, built like the wallet's Bridge screen builds one.
    fn burn_req(domain: u32, recipient: [u8; 32], hook: cctp::Hook, max_fee: u128) -> TxRequest {
        let b = cctp::Burn {
            amount: U256::from_u128(25_000_000),
            domain,
            mint_recipient: recipient,
            burn_token: MAINNET.cctp.usdc(),
            destination_caller: [0; 32],
            max_fee: U256::from_u128(max_fee),
            min_finality: cctp::STANDARD,
            hook,
        };
        req(MAINNET.cctp.token_messenger(), cctp::burn_calldata(&b))
    }

    #[test]
    fn cctp_bridges() {
        let me = addr_word(FROM);
        // To this account's own address on Base, delivered by Circle: nothing to warn about.
        let a = grade(&burn_req(6, me, cctp::Hook::Forward, 200_000));
        assert_eq!(rules_of(&a), ["bridge", "bridge_to_self", "bridge_forward"]);
        assert_eq!(a.level, Level::Info);
        assert_eq!(a.findings[0].params["chain"], "Base");
        assert_eq!(
            a.findings[0].params["recipient"],
            EthAddress::from_bytes(FROM).to_checksum_hex()
        );
        // Someone else's address there.
        let other = grade(&burn_req(6, addr_word([0x33; 20]), cctp::Hook::Forward, 200_000));
        assert_eq!(other.level, Level::Amber);
        assert!(rules_of(&other).contains(&"bridge_recipient"));
        // Solana: the owner Circle opens the account for is the one named, when the account
        // is that owner's USDC account; otherwise the account paid, with a warning.
        let ata = choice_wallet_solana::pda::associated_token_address(
            &[9; 32],
            &MAINNET.cctp.solana.usdc_mint(),
            &choice_wallet_solana::program::TOKEN.key(),
        );
        let sol = grade(&burn_req(
            5,
            ata,
            cctp::Hook::ForwardWithAccount { owner: [9; 32] },
            300_000,
        ));
        let named = sol.findings.iter().find(|f| f.rule == "bridge_recipient").unwrap();
        assert_eq!(named.params["recipient"], cctp::base58(&[9; 32]));
        assert!(!rules_of(&sol).contains(&"bridge_solana_account"));
        let elsewhere = grade(&burn_req(
            5,
            [7; 32],
            cctp::Hook::ForwardWithAccount { owner: [9; 32] },
            300_000,
        ));
        let named = elsewhere
            .findings
            .iter()
            .find(|f| f.rule == "bridge_recipient")
            .unwrap();
        assert_eq!(named.params["recipient"], cctp::base58(&[7; 32]));
        assert!(rules_of(&elsewhere).contains(&"bridge_solana_account"));
        // Run-8 NV3: the user's own Solana wallet named as the mint recipient can't receive a
        // CCTP mint (a USDC account must): red, never "arrives at your account". Its USDC
        // account is that wallet's.
        let mine = Context {
            address_book: vec![crate::Contact {
                address: cctp::base58(&[9; 32]),
                name: "Main".into(),
                mine: true,
                ..Default::default()
            }],
            ..Default::default()
        };
        let with = |r: &TxRequest| evm_transaction(r, &EvmSide::injective(&MAINNET), &mine);
        let wallet = with(&burn_req(5, [9; 32], cctp::Hook::Forward, 300_000));
        assert_eq!(
            (wallet.level, wallet.findings[0].rule),
            (Level::Red, "bridge_recipient_unusable")
        );
        let account = with(&burn_req(5, ata, cctp::Hook::Forward, 300_000));
        assert_eq!(account.level, Level::Info, "{:?}", rules_of(&account));
        let to_self = account.findings.iter().find(|f| f.rule == "bridge_to_self").unwrap();
        assert_eq!(to_self.params["recipient"], cctp::base58(&[9; 32]));
        // Someone else's: a warning, as before.
        let theirs = with(&burn_req(5, [7; 32], cctp::Hook::Forward, 300_000));
        assert!(rules_of(&theirs).contains(&"bridge_recipient"));
        // Run-9: a ForwardWithAccount hook doesn't skip that check. The own wallet named as
        // the mint recipient is red whoever the hook opens an account for; a stranger's
        // account stays the warning, and the honest hook (the owner's USDC account) is fine.
        for owner in [[7; 32], [9; 32]] {
            let forward = with(&burn_req(5, [9; 32], cctp::Hook::ForwardWithAccount { owner }, 300_000));
            assert_eq!(
                (forward.level, forward.findings[0].rule),
                (Level::Red, "bridge_recipient_unusable"),
                "{:?}",
                rules_of(&forward)
            );
            assert!(!rules_of(&forward).contains(&"bridge_to_self"));
        }
        let stranger = with(&burn_req(
            5,
            [7; 32],
            cctp::Hook::ForwardWithAccount { owner: [8; 32] },
            300_000,
        ));
        assert!(rules_of(&stranger).contains(&"bridge_recipient"));
        assert!(rules_of(&stranger).contains(&"bridge_solana_account"));
        let honest = with(&burn_req(
            5,
            ata,
            cctp::Hook::ForwardWithAccount { owner: [9; 32] },
            300_000,
        ));
        assert!(rules_of(&honest).contains(&"bridge_to_self"), "{:?}", rules_of(&honest));
        // Nobody delivers; a chain Circle doesn't forward to; an unknown domain; an EVM
        // recipient no address can be; Circle keeping all of it, or more than 5%.
        assert!(rules_of(&grade(&burn_req(6, me, cctp::Hook::None, 0))).contains(&"bridge_claim"));
        assert!(rules_of(&grade(&burn_req(33, me, cctp::Hook::Forward, 200_000))).contains(&"bridge_no_forwarding"));
        assert_eq!(
            rules_of(&grade(&burn_req(29, me, cctp::Hook::Forward, 0))),
            ["bridge_unknown_chain"]
        );
        assert_eq!(grade(&burn_req(6, [7; 32], cctp::Hook::Forward, 0)).level, Level::Red);
        assert_eq!(
            grade(&burn_req(6, me, cctp::Hook::Forward, 25_000_000)).level,
            Level::Red
        );
        assert!(rules_of(&grade(&burn_req(6, me, cctp::Hook::Forward, 1_250_001))).contains(&"bridge_fee_high"));
        assert!(!rules_of(&grade(&burn_req(6, me, cctp::Hook::Forward, 1_250_000))).contains(&"bridge_fee_high"));
        // Junk to TokenMessengerV2.
        assert_eq!(
            rules_of(&grade(&req(MAINNET.cctp.token_messenger(), vec![1, 2, 3, 4]))),
            ["bridge_unreadable"]
        );
        // The approval it needs names Circle's bridge.
        let approve = grade(&req(
            MAINNET.cctp.usdc(),
            call(
                APPROVE,
                &[
                    addr_word(*MAINNET.cctp.token_messenger().as_bytes()),
                    U256::from_u128(25_000_000).to_be_bytes(),
                ],
            ),
        ));
        // The wallet's own, capped: said, not warned of.
        assert_eq!(
            (approve.level, approve.findings[0].message.as_str()),
            (
                Level::Info,
                "Lets Circle's bridge (CCTP) move up to this amount of this token."
            )
        );
        // A site's: a warning, naming it.
        let site = Context {
            origin: Some("https://app.example".into()),
            origin_known: true,
            ..Context::default()
        };
        let from_site = evm_transaction(
            &req(
                MAINNET.cctp.usdc(),
                call(
                    APPROVE,
                    &[
                        addr_word(*MAINNET.cctp.token_messenger().as_bytes()),
                        U256::from_u128(25_000_000).to_be_bytes(),
                    ],
                ),
            ),
            &EvmSide::injective(&MAINNET),
            &site,
        );
        assert_eq!(from_site.level, Level::Amber);
        assert!(
            from_site.findings[0]
                .message
                .starts_with("Circle's bridge (CCTP) could spend"),
            "{}",
            from_site.findings[0].message
        );
        // All of this account's USDC to someone else counts as leaving; to itself it doesn't.
        let ctx = Context {
            balances: [(MAINNET.cctp.usdc().to_checksum_hex(), "25000000".to_owned())].into(),
            ..Context::default()
        };
        let mine = evm_transaction(
            &burn_req(6, me, cctp::Hook::Forward, 200_000),
            &EvmSide::injective(&MAINNET),
            &ctx,
        );
        assert!(!rules_of(&mine).contains(&"most_of_balance"));
        let theirs = evm_transaction(
            &burn_req(6, addr_word([0x33; 20]), cctp::Hook::Forward, 200_000),
            &EvmSide::injective(&MAINNET),
            &ctx,
        );
        assert!(rules_of(&theirs).contains(&"most_of_balance"));
    }

    /// The same burns from another EVM chain: Base's USDC, read against Base.
    #[test]
    fn cctp_from_any_evm_chain() {
        let base = MAINNET.cctp.evm_chain(8453).unwrap();
        let side = EvmSide {
            injective: None,
            cctp: Some((&MAINNET.cctp, base)),
        };
        let me = addr_word(FROM);
        let on_base = |domain: u32, recipient: [u8; 32], hook: cctp::Hook, token: EthAddress| {
            let b = cctp::Burn {
                amount: U256::from_u128(25_000_000),
                domain,
                mint_recipient: recipient,
                burn_token: token,
                destination_caller: [0; 32],
                max_fee: U256::from_u128(3_000),
                min_finality: cctp::FAST,
                hook,
            };
            evm_transaction(
                &req(MAINNET.cctp.token_messenger(), cctp::burn_calldata(&b)),
                &side,
                &Context::default(),
            )
        };
        // To this account on Injective, minted by Choice's bridge service or the wallet.
        let a = on_base(29, me, cctp::Hook::None, base.usdc());
        assert_eq!(rules_of(&a), ["bridge", "bridge_to_self", "bridge_in_delivery"]);
        assert_eq!(a.findings[0].params["chain"], "Injective");
        // Base to Arbitrum, forwarded.
        assert_eq!(
            rules_of(&on_base(3, me, cctp::Hook::Forward, base.usdc())),
            ["bridge", "bridge_to_self", "bridge_forward"]
        );
        // To Base itself; Injective's USDC burned on Base.
        assert_eq!(
            rules_of(&on_base(6, me, cctp::Hook::Forward, base.usdc())),
            ["bridge_unknown_chain"]
        );
        assert_eq!(
            on_base(3, me, cctp::Hook::Forward, MAINNET.cctp.usdc()).level,
            Level::Red
        );
        // A gas drop through Choice's contract pays its recipient; through anything else, red.
        let receiver = addr_word(*MAINNET.cctp.bridge_receiver().unwrap().as_bytes());
        let mut b = cctp::Burn {
            amount: U256::from_u128(25_000_000),
            domain: 29,
            mint_recipient: receiver,
            burn_token: base.usdc(),
            destination_caller: receiver,
            max_fee: U256::from_u128(3_000),
            min_finality: cctp::FAST,
            hook: cctp::Hook::GasDrop {
                recipient: EthAddress::from_bytes(FROM),
                max_drop_fee: U256::from_u128(500_000),
            },
        };
        let drop = evm_transaction(
            &req(MAINNET.cctp.token_messenger(), cctp::burn_calldata(&b)),
            &side,
            &Context::default(),
        );
        assert_eq!(rules_of(&drop), ["bridge", "bridge_to_self", "bridge_gas_drop"]);
        b.mint_recipient = me;
        let wrong = evm_transaction(
            &req(MAINNET.cctp.token_messenger(), cctp::burn_calldata(&b)),
            &side,
            &Context::default(),
        );
        assert_eq!(rules_of(&wrong), ["bridge_gas_drop_wrong"]);
        // The approval names Circle's bridge on Base too.
        let approve = evm_transaction(
            &req(
                base.usdc(),
                call(
                    APPROVE,
                    &[
                        addr_word(*MAINNET.cctp.token_messenger().as_bytes()),
                        U256::from_u128(25_000_000).to_be_bytes(),
                    ],
                ),
            ),
            &side,
            &Context::default(),
        );
        assert!(
            approve.findings[0]
                .message
                .starts_with("Lets Circle's bridge (CCTP) move")
        );
    }
}
