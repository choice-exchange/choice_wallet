//! The wallet's own Cosmos transactions.
//!
//! Build the messages, wrap them with [`direct_request`] (or [`amino_request`] for Ledger's
//! Cosmos app), then pass the request through [`crate::direct::decode`] (or
//! [`crate::amino::from_tx`]) like any dapp request before signing it.
//!
//! Addresses are bech32 strings on the chain being built for, and are checked against its
//! prefix. Chain crates add their own builders on top of [`execute_contract`] (Injective's
//! CW20 adapter conversions, for example).

use choice_wallet_core::PublicKey;
use prost::Message;

use crate::Error;
use crate::chain::Chain;
use crate::cosmwasm;
use crate::direct::Request;
use crate::gov::{self, VoteOption};
use crate::msg::{Coin, is_canonical_amount};
use crate::proto::cosmos::bank::v1beta1::MsgSend;
use crate::proto::cosmos::crypto::secp256k1::PubKey;
use crate::proto::cosmos::distribution::v1beta1::{MsgSetWithdrawAddress, MsgWithdrawDelegatorReward};
use crate::proto::cosmos::tx::signing::v1beta1::SignMode;
use crate::proto::cosmos::tx::v1beta1::{AuthInfo, Fee as ProtoFee, ModeInfo, SignerInfo, TxBody, mode_info};
use crate::proto::cosmos::{authz::v1beta1 as authz, feegrant::v1beta1 as feegrant};
use crate::proto::cosmwasm::wasm::v1::MsgExecuteContract;
use crate::staking;
use crate::wkt::Any;

/// Fee for a transaction the wallet builds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fee {
    /// Coins paid, usually one coin of the chain's fee denom.
    pub amount: Vec<Coin>,
    /// Gas limit.
    pub gas_limit: u64,
    /// Pay through this account's fee grant.
    pub granter: Option<String>,
}

/// Everything besides the messages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxOptions {
    /// The signer's account number.
    pub account_number: u64,
    /// The signer's next sequence number.
    pub sequence: u64,
    /// The fee.
    pub fee: Fee,
    /// Memo; empty for none. Exchanges often need one.
    pub memo: String,
    /// Block height after which the tx is invalid; 0 for none.
    pub timeout_height: u64,
}

/// Bank send of `amount` from `from` to `to`. Coins are sorted by denom, as the chain
/// requires; a denom listed twice is refused.
pub fn bank_send(chain: &Chain, from: &str, to: &str, amount: &[Coin]) -> Result<Any, Error> {
    chain.check_address(from)?;
    chain.check_address(to)?;
    if amount.is_empty() {
        return Err(Error::Amount(String::new()));
    }
    let mut coins = amount.to_vec();
    coins.sort();
    if let Some(w) = coins.windows(2).find(|w| w[0].denom() == w[1].denom()) {
        return Err(Error::Denom(w[0].denom().into()));
    }
    Ok(Any::pack(&MsgSend {
        from_address: from.into(),
        to_address: to.into(),
        amount: coins.iter().map(Coin::to_proto).collect(),
    }))
}

/// CW20 `transfer` of `amount` base units of the token at `cw20` to `recipient`.
pub fn cw20_transfer(chain: &Chain, from: &str, cw20: &str, recipient: &str, amount: &str) -> Result<Any, Error> {
    check_amount(amount)?;
    chain.check_address(recipient)?;
    execute_contract(chain, from, cw20, cosmwasm::transfer(recipient, amount), &[])
}

/// CW721 `transfer_nft` of NFT `token_id` in the collection at `cw721` to `recipient`.
pub fn nft_transfer(chain: &Chain, from: &str, cw721: &str, recipient: &str, token_id: &str) -> Result<Any, Error> {
    if !cosmwasm::is_token_id(token_id) {
        return Err(Error::ContractJson);
    }
    chain.check_address(recipient)?;
    if recipient == from {
        return Err(Error::Address(recipient.into()));
    }
    execute_contract(chain, from, cw721, cosmwasm::transfer_nft(recipient, token_id), &[])
}

/// CW20 `send` of `amount` base units of the token at `cw20` to the contract `to`, calling
/// its receive hook with `msg` (base64; empty for none).
pub fn cw20_send(chain: &Chain, from: &str, cw20: &str, to: &str, amount: &str, msg: &str) -> Result<Any, Error> {
    check_amount(amount)?;
    chain.check_address(to)?;
    execute_contract(chain, from, cw20, cosmwasm::send(to, amount, msg), &[])
}

/// Vote on proposal `proposal_id`, as gov v1beta1's `MsgVote` (what every Ledger Cosmos app and
/// SDK version reads).
pub fn vote(chain: &Chain, voter: &str, proposal_id: u64, option: VoteOption) -> Result<Any, Error> {
    chain.check_address(voter)?;
    if proposal_id == 0 {
        return Err(Error::Decode("proposal_id"));
    }
    Ok(Any::pack(&gov::MsgVoteV1beta1 {
        proposal_id,
        voter: voter.into(),
        option: option.number(),
    }))
}

/// Stake `amount` with `validator`.
pub fn delegate(chain: &Chain, delegator: &str, validator: &str, amount: &Coin) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_validator(validator)?;
    Ok(Any::pack(&staking::MsgDelegate {
        delegator_address: delegator.into(),
        validator_address: validator.into(),
        amount: Some(amount.to_proto()),
    }))
}

/// Start unstaking `amount` from `validator`.
pub fn undelegate(chain: &Chain, delegator: &str, validator: &str, amount: &Coin) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_validator(validator)?;
    Ok(Any::pack(&staking::MsgUndelegate {
        delegator_address: delegator.into(),
        validator_address: validator.into(),
        amount: Some(amount.to_proto()),
    }))
}

/// Move `amount` of the stake with `from` to `to`. Moving to the same validator is refused,
/// as the chain would.
pub fn redelegate(chain: &Chain, delegator: &str, from: &str, to: &str, amount: &Coin) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_validator(from)?;
    chain.check_validator(to)?;
    if from == to {
        return Err(Error::Address(to.into()));
    }
    Ok(Any::pack(&staking::MsgBeginRedelegate {
        delegator_address: delegator.into(),
        validator_src_address: from.into(),
        validator_dst_address: to.into(),
        amount: Some(amount.to_proto()),
    }))
}

/// Stake again `amount` of the unbonding entry with `validator` that started at
/// `creation_height`.
pub fn cancel_unbonding(
    chain: &Chain,
    delegator: &str,
    validator: &str,
    amount: &Coin,
    creation_height: i64,
) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_validator(validator)?;
    if creation_height <= 0 {
        return Err(Error::Decode("creation_height"));
    }
    Ok(Any::pack(&staking::MsgCancelUnbondingDelegation {
        delegator_address: delegator.into(),
        validator_address: validator.into(),
        amount: Some(amount.to_proto()),
        creation_height,
    }))
}

/// Claim the rewards of the stake with `validator`.
pub fn withdraw_rewards(chain: &Chain, delegator: &str, validator: &str) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_validator(validator)?;
    Ok(Any::pack(&MsgWithdrawDelegatorReward {
        delegator_address: delegator.into(),
        validator_address: validator.into(),
    }))
}

/// Take back every permission of one message type that `granter` gave `grantee` (authz).
pub fn authz_revoke(chain: &Chain, granter: &str, grantee: &str, msg_type_url: &str) -> Result<Any, Error> {
    chain.check_address(granter)?;
    chain.check_address(grantee)?;
    let ok = msg_type_url.len() <= 128
        && msg_type_url.starts_with('/')
        && msg_type_url[1..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_');
    if !ok {
        return Err(Error::Decode("msg_type_url"));
    }
    Ok(Any::pack(&authz::MsgRevoke {
        granter: granter.into(),
        grantee: grantee.into(),
        msg_type_url: msg_type_url.into(),
    }))
}

/// Take back the fee allowance `granter` gave `grantee`.
pub fn fee_revoke(chain: &Chain, granter: &str, grantee: &str) -> Result<Any, Error> {
    chain.check_address(granter)?;
    chain.check_address(grantee)?;
    Ok(Any::pack(&feegrant::MsgRevokeAllowance {
        granter: granter.into(),
        grantee: grantee.into(),
    }))
}

/// Send `delegator`'s staking rewards to `delegator` itself again.
pub fn reset_withdraw_address(chain: &Chain, delegator: &str) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    Ok(Any::pack(&MsgSetWithdrawAddress {
        delegator_address: delegator.into(),
        withdraw_address: delegator.into(),
    }))
}

/// Send `delegator`'s staking rewards to `to` from now on.
pub fn set_withdraw_address(chain: &Chain, delegator: &str, to: &str) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_address(to)?;
    Ok(Any::pack(&MsgSetWithdrawAddress {
        delegator_address: delegator.into(),
        withdraw_address: to.into(),
    }))
}

/// Injective's `MsgTransferDelegation`: give `amount` of the stake with `validator` to
/// `receiver`, at once (no unbonding period).
pub fn transfer_delegation(
    chain: &Chain,
    delegator: &str,
    validator: &str,
    receiver: &str,
    amount: &Coin,
) -> Result<Any, Error> {
    chain.check_address(delegator)?;
    chain.check_validator(validator)?;
    chain.check_address(receiver)?;
    if receiver == delegator {
        return Err(Error::Address(receiver.into()));
    }
    check_amount(amount.amount())?;
    Ok(Any::pack(&staking::MsgTransferDelegation {
        delegator_address: delegator.into(),
        validator_address: validator.into(),
        receiver_address: receiver.into(),
        amount: Some(amount.to_proto()),
    }))
}

/// A fee allowance from `granter` to `grantee`: up to `spend_limit` in all, with no end
/// date, for `allowed_messages` only (`AllowedMsgAllowance` around a `BasicAllowance`).
pub fn fee_grant(
    chain: &Chain,
    granter: &str,
    grantee: &str,
    spend_limit: &[Coin],
    allowed_messages: &[String],
) -> Result<Any, Error> {
    chain.check_address(granter)?;
    chain.check_address(grantee)?;
    if granter == grantee {
        return Err(Error::Address(grantee.into()));
    }
    // A limit, and a list of messages: an allowance without either could pay for anything.
    if spend_limit.is_empty() || allowed_messages.is_empty() || allowed_messages.len() > 16 {
        return Err(Error::Decode("fee allowance"));
    }
    for c in spend_limit {
        check_amount(c.amount())?;
    }
    for m in allowed_messages {
        let ok = m.len() <= 128
            && m.starts_with('/')
            && m[1..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_');
        if !ok {
            return Err(Error::Decode("allowed message type"));
        }
    }
    let basic = feegrant::BasicAllowance {
        spend_limit: spend_limit.iter().map(Coin::to_proto).collect(),
        expiration: None,
    };
    let allowed = feegrant::AllowedMsgAllowance {
        allowance: Some(Any::pack(&basic)),
        allowed_messages: allowed_messages.to_vec(),
    };
    Ok(Any::pack(&feegrant::MsgGrantAllowance {
        granter: granter.into(),
        grantee: grantee.into(),
        allowance: Some(Any::pack(&allowed)),
    }))
}

/// Injective: move `amount` from the signer's trading subaccount `subaccount_id` to its bank
/// balance (exchange `MsgWithdraw`). Only the signer's own subaccounts.
pub fn exchange_withdraw(chain: &Chain, from: &str, subaccount_id: &str, amount: &Coin) -> Result<Any, Error> {
    chain.check_address(from)?;
    check_amount(amount.amount())?;
    let own = choice_wallet_core::address::decode_bech32(from, chain.bech32_prefix)
        .ok()
        .is_some_and(|b| {
            b.len() == 20 && subaccount_id.get(2..42) == Some(choice_wallet_core::hexutil::encode(&b).as_str())
        });
    if !crate::msg::is_subaccount_id(subaccount_id) || !own {
        return Err(Error::Decode("subaccount_id"));
    }
    Ok(Any {
        type_url: crate::msg::EXCHANGE_WITHDRAW.into(),
        value: crate::msg::ExchangeMsgWithdraw {
            sender: from.into(),
            subaccount_id: subaccount_id.into(),
            amount: Some(amount.to_proto()),
        }
        .encode_to_vec(),
    })
}

/// Injective: move `amount` from the signer's bank balance into its own trading subaccount
/// `subaccount_id` (exchange `MsgDeposit`). Not the default subaccount, which trades from the
/// balance itself (the chain refuses it); never another owner's.
pub fn exchange_deposit(chain: &Chain, from: &str, subaccount_id: &str, amount: &Coin) -> Result<Any, Error> {
    chain.check_address(from)?;
    check_amount(amount.amount())?;
    if !own_subaccount(chain, from, subaccount_id) || is_default_subaccount(subaccount_id) {
        return Err(Error::Decode("subaccount_id"));
    }
    Ok(Any {
        type_url: crate::msg::EXCHANGE_DEPOSIT.into(),
        value: crate::msg::ExchangeMsgDeposit {
            sender: from.into(),
            subaccount_id: subaccount_id.into(),
            amount: Some(amount.to_proto()),
        }
        .encode_to_vec(),
    })
}

/// Injective: move `amount` from one of the signer's trading subaccounts to another of its own
/// (exchange `MsgSubaccountTransfer`). Neither may be the default subaccount (the chain
/// refuses it: to or from the balance is a deposit or a withdrawal).
pub fn subaccount_transfer(
    chain: &Chain,
    from: &str,
    source: &str,
    destination: &str,
    amount: &Coin,
) -> Result<Any, Error> {
    chain.check_address(from)?;
    check_amount(amount.amount())?;
    for id in [source, destination] {
        if !own_subaccount(chain, from, id) || is_default_subaccount(id) {
            return Err(Error::Decode("subaccount_id"));
        }
    }
    if source == destination {
        return Err(Error::Decode("subaccount_id"));
    }
    Ok(Any {
        type_url: crate::msg::EXCHANGE_SUBACCOUNT_TRANSFER.into(),
        value: crate::msg::ExchangeMsgSubaccountTransfer {
            sender: from.into(),
            source_subaccount_id: source.into(),
            destination_subaccount_id: destination.into(),
            amount: Some(amount.to_proto()),
        }
        .encode_to_vec(),
    })
}

/// Whether `subaccount_id` is its owner's default subaccount (nonce 0).
fn is_default_subaccount(subaccount_id: &str) -> bool {
    subaccount_id.get(42..).is_some_and(|n| n.bytes().all(|b| b == b'0'))
}

/// Whether `subaccount_id` is one of `from`'s own trading subaccounts.
fn own_subaccount(chain: &Chain, from: &str, subaccount_id: &str) -> bool {
    crate::msg::is_subaccount_id(subaccount_id)
        && choice_wallet_core::address::decode_bech32(from, chain.bech32_prefix)
            .ok()
            .is_some_and(|b| {
                b.len() == 20 && subaccount_id.get(2..42) == Some(choice_wallet_core::hexutil::encode(&b).as_str())
            })
}

/// Injective: a derivative market order (`MsgCreateDerivativeMarketOrder`, v2) from the
/// signer's own subaccount `subaccount_id`: `buy` or sell `quantity` of market `market_id`'s
/// base at no worse than `price`, putting up `margin` (plain decimals in human-readable
/// units; margin "0" only reduces a position). The fee's rebate share goes to the signer.
#[allow(clippy::too_many_arguments)]
pub fn derivative_market_order(
    chain: &Chain,
    from: &str,
    market_id: &str,
    subaccount_id: &str,
    buy: bool,
    price: &str,
    quantity: &str,
    margin: &str,
) -> Result<Any, Error> {
    let kind = if buy {
        crate::msg::ORDER_BUY
    } else {
        crate::msg::ORDER_SELL
    };
    derivative_order(
        chain,
        from,
        crate::msg::DERIVATIVE_MARKET_ORDER,
        market_id,
        subaccount_id,
        kind,
        price,
        quantity,
        margin,
        None,
    )
}

/// Injective: a derivative limit order (`MsgCreateDerivativeLimitOrder`, v2) from the signer's
/// own subaccount: `buy` or sell `quantity` at `price`, resting on the book until it fills or
/// is cancelled, putting up `margin` ("0" only reduces a position). `post_only`: it only
/// rests, never fills on arrival (the chain refuses it if it would).
#[allow(clippy::too_many_arguments)]
pub fn derivative_limit_order(
    chain: &Chain,
    from: &str,
    market_id: &str,
    subaccount_id: &str,
    buy: bool,
    post_only: bool,
    price: &str,
    quantity: &str,
    margin: &str,
) -> Result<Any, Error> {
    use crate::msg::{ORDER_BUY, ORDER_BUY_PO, ORDER_SELL, ORDER_SELL_PO};
    let kind = match (buy, post_only) {
        (true, false) => ORDER_BUY,
        (false, false) => ORDER_SELL,
        (true, true) => ORDER_BUY_PO,
        (false, true) => ORDER_SELL_PO,
    };
    derivative_order(
        chain,
        from,
        crate::msg::DERIVATIVE_LIMIT_ORDER,
        market_id,
        subaccount_id,
        kind,
        price,
        quantity,
        margin,
        None,
    )
}

/// Injective: a take profit or stop loss (a conditional `MsgCreateDerivativeMarketOrder`,
/// v2) from the signer's own subaccount: when the mark price reaches `trigger`, `buy` or sell
/// `quantity` at no worse than `price`, putting up `margin` ("0" only reduces a position).
/// `take`: TAKE_BUY / TAKE_SELL, else STOP_BUY / STOP_SELL; the chain fires a stop buy and a
/// take sell when the mark rises to the trigger, the others when it falls to it.
#[allow(clippy::too_many_arguments)]
pub fn derivative_trigger_order(
    chain: &Chain,
    from: &str,
    market_id: &str,
    subaccount_id: &str,
    buy: bool,
    take: bool,
    price: &str,
    quantity: &str,
    margin: &str,
    trigger: &str,
    limit: bool,
) -> Result<Any, Error> {
    use crate::msg::{ORDER_STOP_BUY, ORDER_STOP_SELL, ORDER_TAKE_BUY, ORDER_TAKE_SELL};
    let kind = match (buy, take) {
        (true, false) => ORDER_STOP_BUY,
        (false, false) => ORDER_STOP_SELL,
        (true, true) => ORDER_TAKE_BUY,
        (false, true) => ORDER_TAKE_SELL,
    };
    // A limit one rests at `price` once it fires; a market one fills no worse than it.
    let type_url = if limit {
        crate::msg::DERIVATIVE_LIMIT_ORDER
    } else {
        crate::msg::DERIVATIVE_MARKET_ORDER
    };
    derivative_order(
        chain,
        from,
        type_url,
        market_id,
        subaccount_id,
        kind,
        price,
        quantity,
        margin,
        Some(trigger),
    )
}

/// The order both of those send: one wire format, told apart by its type URL.
#[allow(clippy::too_many_arguments)]
fn derivative_order(
    chain: &Chain,
    from: &str,
    type_url: &str,
    market_id: &str,
    subaccount_id: &str,
    order_type: i32,
    price: &str,
    quantity: &str,
    margin: &str,
    trigger: Option<&str>,
) -> Result<Any, Error> {
    use crate::msg::{dec_to_wire, is_market_id};
    chain.check_address(from)?;
    if !is_market_id(market_id) {
        return Err(Error::Decode("market_id"));
    }
    if !own_subaccount(chain, from, subaccount_id) {
        return Err(Error::Decode("subaccount_id"));
    }
    let positive = |d: &str, what: &'static str| dec_to_wire(d).filter(|w| w != "0").ok_or(Error::Decode(what));
    let price = positive(price, "price")?;
    let quantity = positive(quantity, "quantity")?;
    let margin = dec_to_wire(margin).ok_or(Error::Decode("margin"))?;
    let trigger_price = match trigger {
        Some(t) => Some(positive(t, "trigger_price")?),
        None => None,
    };
    Ok(Any {
        type_url: type_url.into(),
        value: crate::msg::ExchangeMsgCreateDerivativeMarketOrder {
            sender: from.into(),
            order: Some(crate::msg::ExchangeDerivativeOrder {
                market_id: market_id.into(),
                order_info: Some(crate::msg::ExchangeOrderInfo {
                    subaccount_id: subaccount_id.into(),
                    fee_recipient: from.into(),
                    price,
                    quantity,
                    cid: String::new(),
                }),
                order_type,
                margin,
                trigger_price,
                expiration_block: 0,
            }),
        }
        .encode_to_vec(),
    })
}

/// Injective: cancel the derivative order `order_hash` resting in the signer's own subaccount
/// (`MsgCancelDerivativeOrder`, v2). The mask is "any": the hash alone names the order.
pub fn cancel_derivative_order(
    chain: &Chain,
    from: &str,
    market_id: &str,
    subaccount_id: &str,
    order_hash: &str,
) -> Result<Any, Error> {
    use crate::msg::{is_market_id, is_order_hash};
    chain.check_address(from)?;
    if !is_market_id(market_id) {
        return Err(Error::Decode("market_id"));
    }
    if !own_subaccount(chain, from, subaccount_id) {
        return Err(Error::Decode("subaccount_id"));
    }
    if !is_order_hash(order_hash) {
        return Err(Error::Decode("order_hash"));
    }
    Ok(Any {
        type_url: crate::msg::CANCEL_DERIVATIVE_ORDER.into(),
        value: crate::msg::ExchangeMsgCancelDerivativeOrder {
            sender: from.into(),
            market_id: market_id.into(),
            subaccount_id: subaccount_id.into(),
            order_hash: order_hash.into(),
            order_mask: 1,
            cid: String::new(),
        }
        .encode_to_vec(),
    })
}

/// Injective: margin into a derivative position (`add`, `MsgIncreasePositionMargin`) or out of
/// it (`MsgDecreasePositionMargin`), v2: `amount` of the quote token, a plain decimal, from
/// `source` to `destination`. Both are the signer's own subaccounts: adding, from a trading
/// account to the position's; removing, from the position's back to a trading account.
pub fn position_margin(
    chain: &Chain,
    from: &str,
    add: bool,
    market_id: &str,
    source: &str,
    destination: &str,
    amount: &str,
) -> Result<Any, Error> {
    use crate::msg::{dec_to_wire, is_market_id};
    chain.check_address(from)?;
    if !is_market_id(market_id) {
        return Err(Error::Decode("market_id"));
    }
    if !own_subaccount(chain, from, source) {
        return Err(Error::Decode("source_subaccount_id"));
    }
    if !own_subaccount(chain, from, destination) {
        return Err(Error::Decode("destination_subaccount_id"));
    }
    let amount = dec_to_wire(amount)
        .filter(|w| w != "0")
        .ok_or(Error::Decode("amount"))?;
    Ok(Any {
        type_url: if add {
            crate::msg::INCREASE_POSITION_MARGIN
        } else {
            crate::msg::DECREASE_POSITION_MARGIN
        }
        .into(),
        value: crate::msg::ExchangeMsgPositionMargin {
            sender: from.into(),
            source_subaccount_id: source.into(),
            destination_subaccount_id: destination.into(),
            market_id: market_id.into(),
            amount,
        }
        .encode_to_vec(),
    })
}

/// CW20 `decrease_allowance` of `spender` by `amount` on the token at `cw20`.
pub fn cw20_decrease_allowance(
    chain: &Chain,
    owner: &str,
    cw20: &str,
    spender: &str,
    amount: &str,
) -> Result<Any, Error> {
    check_amount(amount)?;
    chain.check_address(spender)?;
    execute_contract(chain, owner, cw20, cosmwasm::decrease_allowance(spender, amount), &[])
}

/// CW721 `revoke_all` of `operator` on the collection at `cw721`.
pub fn cw721_revoke_all(chain: &Chain, owner: &str, cw721: &str, operator: &str) -> Result<Any, Error> {
    chain.check_address(operator)?;
    execute_contract(chain, owner, cw721, cosmwasm::revoke_all(operator), &[])
}

/// CW721 `revoke` of `spender`'s approval for NFT `token_id` on the collection at `cw721`.
pub fn cw721_revoke(chain: &Chain, owner: &str, cw721: &str, spender: &str, token_id: &str) -> Result<Any, Error> {
    if !cosmwasm::is_token_id(token_id) {
        return Err(Error::ContractJson);
    }
    chain.check_address(spender)?;
    execute_contract(chain, owner, cw721, cosmwasm::revoke(spender, token_id), &[])
}

/// `MsgExecuteContract` calling `contract` with the JSON `msg`, attaching `funds`.
pub fn execute_contract(
    chain: &Chain,
    sender: &str,
    contract: &str,
    msg: Vec<u8>,
    funds: &[Coin],
) -> Result<Any, Error> {
    chain.check_address(sender)?;
    chain.check_address(contract)?;
    cosmwasm::parse(&msg)?;
    Ok(Any::pack(&MsgExecuteContract {
        sender: sender.into(),
        contract: contract.into(),
        msg,
        funds: funds.iter().map(Coin::to_proto).collect(),
    }))
}

/// Wrap `messages` into a SIGN_MODE_DIRECT request for `signer`.
pub fn direct_request(
    chain: &Chain,
    signer: &PublicKey,
    messages: Vec<Any>,
    opts: &TxOptions,
) -> Result<Request, Error> {
    tx_request(chain, signer, messages, opts, SignMode::Direct)
}

/// Wrap `messages` into a LEGACY_AMINO_JSON transaction for `signer`, for hardware wallets
/// that sign amino JSON (Ledger's Cosmos app). Pass it to [`crate::amino::from_tx`].
pub fn amino_request(
    chain: &Chain,
    signer: &PublicKey,
    messages: Vec<Any>,
    opts: &TxOptions,
) -> Result<Request, Error> {
    tx_request(chain, signer, messages, opts, SignMode::LegacyAminoJson)
}

fn tx_request(
    chain: &Chain,
    signer: &PublicKey,
    messages: Vec<Any>,
    opts: &TxOptions,
    mode: SignMode,
) -> Result<Request, Error> {
    if messages.is_empty() {
        return Err(Error::NoMessages);
    }
    if let Some(g) = &opts.fee.granter {
        chain.check_address(g)?;
    }
    let body = TxBody {
        messages,
        memo: opts.memo.clone(),
        timeout_height: opts.timeout_height,
        extension_options: vec![],
        non_critical_extension_options: vec![],
    };
    let auth = AuthInfo {
        signer_infos: vec![SignerInfo {
            public_key: Some(Any {
                type_url: chain.pub_key_type_url().into(),
                value: PubKey {
                    key: signer.compressed().to_vec(),
                }
                .encode_to_vec(),
            }),
            mode_info: Some(ModeInfo {
                sum: Some(mode_info::Sum::Single(mode_info::Single { mode: mode as i32 })),
            }),
            sequence: opts.sequence,
        }],
        fee: Some(ProtoFee {
            amount: opts.fee.amount.iter().map(Coin::to_proto).collect(),
            gas_limit: opts.fee.gas_limit,
            payer: String::new(),
            granter: opts.fee.granter.clone().unwrap_or_default(),
        }),
        ..Default::default() // `tip`: deprecated, never set
    };
    Ok(Request {
        body_bytes: body.encode_to_vec(),
        auth_info_bytes: auth.encode_to_vec(),
        chain_id: chain.chain_id.into(),
        account_number: opts.account_number,
    })
}

/// A canonical, positive amount.
pub fn check_amount(amount: &str) -> Result<(), Error> {
    if is_canonical_amount(amount) && amount != "0" {
        Ok(())
    } else {
        Err(Error::Amount(amount.into()))
    }
}
