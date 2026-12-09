//! The wallet's own transactions. Each builder returns a sign request in the same form a
//! dapp's would take, which then goes through `decode` and `sign` like any other: the
//! wallet's own sends get no shortcut past the checks.

use choice_wallet_core::PublicKey;
use choice_wallet_core::hexutil;
use choice_wallet_cosmos::builder::{self, Fee, TxOptions};
use choice_wallet_cosmos::gov::VoteOption;
use choice_wallet_cosmos::msg::Coin;
use choice_wallet_evm::{Eip1559Tx, U256};
use choice_wallet_injective::adapter;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::chains;
use crate::error::{INVALID, VaultError};
use crate::util::{U64, hex};

/// One message of a Cosmos transaction the wallet builds.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum OwnMsg {
    /// Bank send.
    BankSend { to: String, amount: Vec<Coin> },
    /// CW20 transfer of `amount` base units of the token at `contract`.
    Cw20Transfer {
        contract: String,
        to: String,
        amount: String,
    },
    /// CW721 `transfer_nft` of NFT `token_id` in the collection at `contract`.
    NftTransfer {
        contract: String,
        to: String,
        token_id: String,
    },
    /// Injective: CW20 → its bank denom, through the network's CW20 adapter.
    Cw20ToBank { contract: String, amount: String },
    /// Injective: adapter bank denom → the CW20 at `contract`, to `to` (default: the signer).
    BankToCw20 {
        contract: String,
        amount: String,
        #[serde(default)]
        to: Option<String>,
    },
    /// Stake `amount` with `validator` (`…valoper1…`).
    Delegate { validator: String, amount: Coin },
    /// Start unstaking `amount` from `validator`.
    Undelegate { validator: String, amount: Coin },
    /// Move `amount` of the stake with `from` to `to`.
    Redelegate { from: String, to: String, amount: Coin },
    /// Stake again `amount` of the unbonding entry with `validator` that started at `height`.
    CancelUnbonding {
        validator: String,
        amount: Coin,
        height: U64,
    },
    /// Claim the rewards of the stake with `validator`.
    WithdrawRewards { validator: String },
    /// Vote `option` (`yes`, `abstain`, `no`, `no_with_veto`) on proposal `proposal`.
    Vote { proposal: U64, option: String },
    /// Take back the authz permission for `msg_type_url` given to `grantee`.
    AuthzRevoke { grantee: String, msg_type_url: String },
    /// Take back the fee allowance given to `grantee`.
    FeeRevoke { grantee: String },
    /// Send staking rewards to the signer itself again.
    ResetWithdrawAddress {},
    /// Send staking rewards to `to` from now on (a rescue moves them to the rescue address).
    SetWithdrawAddress { to: String },
    /// Injective: give `amount` of the stake with `validator` to `to`, at once.
    TransferDelegation {
        validator: String,
        to: String,
        amount: Coin,
    },
    /// Injective: `amount` from the signer's trading subaccount back to its balance.
    ExchangeWithdraw { subaccount_id: String, amount: Coin },
    /// Injective: `amount` from the signer's balance into its own trading subaccount (not the
    /// default one).
    ExchangeDeposit { subaccount_id: String, amount: Coin },
    /// Injective: `amount` from one of the signer's trading subaccounts to another of its own.
    SubaccountTransfer {
        source_subaccount_id: String,
        destination_subaccount_id: String,
        amount: Coin,
    },
    /// Injective: a derivative market order from the signer's own subaccount: `side` `buy`
    /// or `sell`, plain decimals; margin "0" only reduces a position.
    DerivativeMarketOrder {
        market_id: String,
        subaccount_id: String,
        side: String,
        price: String,
        quantity: String,
        margin: String,
    },
    /// Injective: a derivative limit order from the signer's own subaccount, resting at
    /// `price`; `post_only` only rests, never fills on arrival. Margin "0" only reduces.
    DerivativeLimitOrder {
        market_id: String,
        subaccount_id: String,
        side: String,
        price: String,
        quantity: String,
        margin: String,
        #[serde(default)]
        post_only: bool,
    },
    /// Injective: a take profit (`kind` "take") or stop loss ("stop") from the signer's own
    /// subaccount: a market order of `side` at no worse than `price`, fired when the mark
    /// reaches `trigger_price`. Margin "0" only reduces.
    DerivativeTriggerOrder {
        market_id: String,
        subaccount_id: String,
        side: String,
        kind: String,
        price: String,
        quantity: String,
        margin: String,
        trigger_price: String,
        /// Once it fires, rest at `price` as a limit order rather than fill as a market one.
        #[serde(default)]
        limit: bool,
    },
    /// Injective: `amount` of margin into a position (`add`) or out of it, between the signer's
    /// own subaccounts.
    PositionMargin {
        add: bool,
        market_id: String,
        source_subaccount_id: String,
        destination_subaccount_id: String,
        amount: String,
    },
    /// Injective: cancel the derivative order `order_hash` in the signer's own subaccount.
    CancelDerivativeOrder {
        market_id: String,
        subaccount_id: String,
        order_hash: String,
    },
    /// A fee allowance for `grantee`: up to `spend_limit`, for `allowed_messages` only.
    FeeGrant {
        grantee: String,
        spend_limit: Vec<Coin>,
        allowed_messages: Vec<String>,
    },
    /// CW20 `decrease_allowance` of `spender` by `amount` on the token at `contract`.
    Cw20DecreaseAllowance {
        contract: String,
        spender: String,
        amount: String,
    },
    /// CW721 `revoke_all` of `operator` on the collection at `contract`.
    Cw721RevokeAll { contract: String, operator: String },
    /// CW721 `revoke` of `spender`'s approval for NFT `token_id` on `contract`.
    Cw721Revoke {
        contract: String,
        spender: String,
        token_id: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OwnFee {
    amount: Vec<Coin>,
    gas_limit: U64,
    #[serde(default)]
    granter: Option<String>,
}

#[derive(Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SignMode {
    /// SIGN_MODE_DIRECT, for software keys.
    #[default]
    Direct,
    /// LEGACY_AMINO_JSON, for Ledger's Cosmos app.
    AminoJson,
}

/// Parameters of `build_cosmos`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CosmosParams {
    chain: String,
    /// The signer's compressed public key, hex.
    signer: String,
    messages: Vec<OwnMsg>,
    account_number: U64,
    sequence: U64,
    fee: OwnFee,
    #[serde(default)]
    memo: String,
    #[serde(default)]
    timeout_height: U64,
    #[serde(default)]
    sign_mode: SignMode,
}

/// `build_cosmos`: the sign request, and the same transaction with an empty signature for
/// the chain's simulate endpoint (`simulate_tx`, hex).
pub(crate) fn cosmos(p: CosmosParams) -> Result<Value, VaultError> {
    let entry = chains::find(&p.chain)?;
    let chain = entry.cosmos()?;
    let pk = PublicKey::from_sec1_bytes(&hex(&p.signer, "signer")?)
        .map_err(|_| VaultError::bad("signer is not a public key"))?;
    let from = chain.address(&pk);
    let adapter = || {
        entry
            .injective
            .and_then(|n| n.cw20_adapter)
            .ok_or_else(|| VaultError::new(INVALID, format!("no verified CW20 adapter on {}", entry.id)))
    };
    let network = || {
        entry
            .injective
            .ok_or_else(|| VaultError::new(INVALID, "CW20 adapter conversions are Injective only"))
    };
    let addr = |s: &str| entry.parse_address(s);

    let mut msgs = Vec::with_capacity(p.messages.len());
    for m in p.messages {
        msgs.push(match m {
            OwnMsg::BankSend { to, amount } => builder::bank_send(chain, &from, &addr(&to)?, &amount)?,
            OwnMsg::Cw20Transfer { contract, to, amount } => {
                builder::cw20_transfer(chain, &from, &addr(&contract)?, &addr(&to)?, &amount)?
            }
            OwnMsg::NftTransfer { contract, to, token_id } => {
                builder::nft_transfer(chain, &from, &addr(&contract)?, &addr(&to)?, &token_id)?
            }
            OwnMsg::Cw20ToBank { contract, amount } => {
                adapter::cw20_to_bank(network()?, &from, &addr(&contract)?, adapter()?, &amount)?
            }
            OwnMsg::BankToCw20 { contract, amount, to } => {
                let to = match to {
                    Some(t) => addr(&t)?,
                    None => from.clone(),
                };
                adapter::bank_to_cw20(network()?, &from, adapter()?, &addr(&contract)?, &amount, &to)?
            }
            OwnMsg::Delegate { validator, amount } => builder::delegate(chain, &from, &validator, &amount)?,
            OwnMsg::Undelegate { validator, amount } => builder::undelegate(chain, &from, &validator, &amount)?,
            OwnMsg::Redelegate { from: src, to, amount } => builder::redelegate(chain, &from, &src, &to, &amount)?,
            OwnMsg::CancelUnbonding {
                validator,
                amount,
                height,
            } => {
                let h = i64::try_from(height.0).map_err(|_| VaultError::bad("height"))?;
                builder::cancel_unbonding(chain, &from, &validator, &amount, h)?
            }
            OwnMsg::WithdrawRewards { validator } => builder::withdraw_rewards(chain, &from, &validator)?,
            OwnMsg::Vote { proposal, option } => {
                let option = VoteOption::from_name(&option)
                    .ok_or_else(|| VaultError::bad("option must be yes, abstain, no or no_with_veto"))?;
                builder::vote(chain, &from, proposal.0, option)?
            }
            OwnMsg::AuthzRevoke { grantee, msg_type_url } => {
                builder::authz_revoke(chain, &from, &addr(&grantee)?, &msg_type_url)?
            }
            OwnMsg::FeeRevoke { grantee } => builder::fee_revoke(chain, &from, &addr(&grantee)?)?,
            OwnMsg::ResetWithdrawAddress {} => builder::reset_withdraw_address(chain, &from)?,
            OwnMsg::SetWithdrawAddress { to } => builder::set_withdraw_address(chain, &from, &addr(&to)?)?,
            OwnMsg::TransferDelegation { validator, to, amount } => {
                builder::transfer_delegation(chain, &from, &validator, &addr(&to)?, &amount)?
            }
            OwnMsg::ExchangeWithdraw { subaccount_id, amount } => {
                builder::exchange_withdraw(chain, &from, &subaccount_id, &amount)?
            }
            OwnMsg::ExchangeDeposit { subaccount_id, amount } => {
                builder::exchange_deposit(chain, &from, &subaccount_id, &amount)?
            }
            OwnMsg::SubaccountTransfer {
                source_subaccount_id,
                destination_subaccount_id,
                amount,
            } => {
                builder::subaccount_transfer(chain, &from, &source_subaccount_id, &destination_subaccount_id, &amount)?
            }
            OwnMsg::DerivativeMarketOrder {
                market_id,
                subaccount_id,
                side,
                price,
                quantity,
                margin,
            } => {
                let buy = match side.as_str() {
                    "buy" => true,
                    "sell" => false,
                    _ => return Err(VaultError::bad("side must be buy or sell")),
                };
                builder::derivative_market_order(
                    chain,
                    &from,
                    &market_id,
                    &subaccount_id,
                    buy,
                    &price,
                    &quantity,
                    &margin,
                )?
            }
            OwnMsg::DerivativeLimitOrder {
                market_id,
                subaccount_id,
                side,
                price,
                quantity,
                margin,
                post_only,
            } => {
                let buy = match side.as_str() {
                    "buy" => true,
                    "sell" => false,
                    _ => return Err(VaultError::bad("side must be buy or sell")),
                };
                builder::derivative_limit_order(
                    chain,
                    &from,
                    &market_id,
                    &subaccount_id,
                    buy,
                    post_only,
                    &price,
                    &quantity,
                    &margin,
                )?
            }
            OwnMsg::DerivativeTriggerOrder {
                market_id,
                subaccount_id,
                side,
                kind,
                price,
                quantity,
                margin,
                trigger_price,
                limit,
            } => {
                let buy = match side.as_str() {
                    "buy" => true,
                    "sell" => false,
                    _ => return Err(VaultError::bad("side must be buy or sell")),
                };
                let take = match kind.as_str() {
                    "take" => true,
                    "stop" => false,
                    _ => return Err(VaultError::bad("kind must be take or stop")),
                };
                builder::derivative_trigger_order(
                    chain,
                    &from,
                    &market_id,
                    &subaccount_id,
                    buy,
                    take,
                    &price,
                    &quantity,
                    &margin,
                    &trigger_price,
                    limit,
                )?
            }
            OwnMsg::PositionMargin {
                add,
                market_id,
                source_subaccount_id,
                destination_subaccount_id,
                amount,
            } => builder::position_margin(
                chain,
                &from,
                add,
                &market_id,
                &source_subaccount_id,
                &destination_subaccount_id,
                &amount,
            )?,
            OwnMsg::CancelDerivativeOrder {
                market_id,
                subaccount_id,
                order_hash,
            } => builder::cancel_derivative_order(chain, &from, &market_id, &subaccount_id, &order_hash)?,
            OwnMsg::FeeGrant {
                grantee,
                spend_limit,
                allowed_messages,
            } => builder::fee_grant(chain, &from, &addr(&grantee)?, &spend_limit, &allowed_messages)?,
            OwnMsg::Cw20DecreaseAllowance {
                contract,
                spender,
                amount,
            } => builder::cw20_decrease_allowance(chain, &from, &addr(&contract)?, &addr(&spender)?, &amount)?,
            OwnMsg::Cw721RevokeAll { contract, operator } => {
                builder::cw721_revoke_all(chain, &from, &addr(&contract)?, &addr(&operator)?)?
            }
            OwnMsg::Cw721Revoke {
                contract,
                spender,
                token_id,
            } => builder::cw721_revoke(chain, &from, &addr(&contract)?, &addr(&spender)?, &token_id)?,
        });
    }
    let opts = TxOptions {
        account_number: p.account_number.0,
        sequence: p.sequence.0,
        fee: Fee {
            amount: p.fee.amount,
            gas_limit: p.fee.gas_limit.0,
            granter: p.fee.granter.map(|g| addr(&g)).transpose()?,
        },
        memo: p.memo,
        timeout_height: p.timeout_height.0,
    };
    let (req, kind) = if p.sign_mode == SignMode::AminoJson {
        (builder::amino_request(chain, &pk, msgs, &opts)?, "cosmos_amino_tx")
    } else {
        (builder::direct_request(chain, &pk, msgs, &opts)?, "cosmos_direct")
    };
    let tx = json!({
        "chain": entry.id,
        "signer": p.signer,
        "body_bytes": hexutil::encode(&req.body_bytes),
        "auth_info_bytes": hexutil::encode(&req.auth_info_bytes),
        "account_number": req.account_number.to_string(),
    });
    Ok(json!({
        "request": Value::Object([(kind.to_owned(), tx)].into_iter().collect()),
        "simulate_tx": hexutil::encode(&req.simulation_tx()),
    }))
}

/// Parameters of `build_evm`. Amounts and fees are decimal strings in base units / wei.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EvmParams {
    chain: String,
    from: String,
    to: String,
    /// The ERC20 contract, for a token transfer; absent for the native coin.
    #[serde(default)]
    token: Option<String>,
    /// Instead of a transfer: take back this spender's allowance of `token` (`approve(spender,
    /// 0)`). `to` must be the token and `amount` "0".
    #[serde(default)]
    revoke: Option<String>,
    /// Instead of a transfer: one step of a Choice swap. `amount` is the INJ sent with a
    /// swap, or the allowance an approval gives.
    #[serde(default)]
    call: Option<OwnCall>,
    amount: String,
    nonce: U64,
    gas_limit: U64,
    max_fee_per_gas: String,
    max_priority_fee_per_gas: String,
}

/// A contract call the wallet makes itself on Injective EVM: a step of a Choice swap, an NFT
/// transfer, or a step of a bridge transfer.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum OwnCall {
    /// The swap: calldata from Choice's routing API, sent to its executor (`to`). Built
    /// only when the vault reads it as a swap that pays the sender, with a minimum, any fee
    /// to Choice's treasury, and no adapter Choice doesn't trust.
    Swap { data: String },
    /// `approve(Permit2, amount)` on the ERC20 at `to`: exactly what one swap spends; with
    /// `turbo` (the user's Turbo setting), all of it (`amount` is 2^256 − 1), once per token.
    Approve {
        #[serde(default)]
        turbo: bool,
    },
    /// `Permit2.approve(token, spender, amount, expiration)` at Permit2 (`to`), for a Choice
    /// executor or its CL position manager; with `turbo`, all of it (`amount` is 2^160 − 1)
    /// for a Choice executor only, until `expiration`.
    Permit2Approve {
        token: String,
        spender: String,
        expiration: U64,
        #[serde(default)]
        turbo: bool,
    },
    /// ERC721 `safeTransferFrom(from, to, token_id)` on `collection`, to the recipient `to`.
    /// `amount` is "0".
    NftTransfer { collection: String, token_id: String },
    /// ERC1155 `safeTransferFrom(from, to, token_id, amount, "")` on `collection`, to the
    /// recipient `to`. The call's `amount` is how many; the coin `amount` is "0".
    #[serde(rename = "nft_transfer_1155")]
    NftTransfer1155 {
        collection: String,
        token_id: String,
        amount: String,
    },
    /// `approve(TokenMessengerV2, amount)` on the chain's USDC (`to`): exactly what one
    /// bridge transfer burns. On any chain on CCTP.
    BridgeApprove,
    /// A bridge transfer: `TokenMessengerV2` calldata (built by `injective-usdc-bridge`),
    /// sent to it (`to`), on any chain on CCTP. Built only when `cctp::transfer` reads it as
    /// one the wallet makes: the chain's USDC, to another chain the wallet names, at an
    /// address that chain can use, that someone is set to deliver, with every fee below the
    /// amount. `amount` is "0".
    Bridge { data: String },
    /// `MessageTransmitterV2.receiveMessage(message, attestation)` (`to`): mints a transfer
    /// Circle attested, from a chain the wallet names, of its USDC, to this chain, which
    /// anyone may submit (the review says when it pays someone else). `amount` is "0". Both
    /// are hex.
    BridgeReceive { message: String, attestation: String },
    /// `approve(spender, 0)` on the ERC20 at `to`, on any EVM chain the vault signs for: takes
    /// back an allowance. `amount` is "0".
    Erc20Revoke { spender: String },
    /// `setApprovalForAll(operator, false)` on the ERC721 or ERC1155 collection at `to`: takes
    /// back an operator's access to every NFT there. `amount` is "0".
    NftRevokeAll { operator: String },
    /// `approve(address(0), token_id)` on the ERC721 collection at `to`: clears that one NFT's
    /// approval. `amount` is "0".
    NftRevoke { token_id: String },
    /// `Permit2.approve(token, spender, 0, 0)` at Permit2 (`to`, its one address on every
    /// chain): takes back a Permit2 allowance. `amount` is "0".
    Permit2Revoke { token: String, spender: String },
    /// `Permit2.invalidateNonces(token, spender, nonce)` at Permit2 (`to`): cancels every
    /// permit signed for that spender and token with a lower nonce, which could otherwise set
    /// the allowance again after its revoke. `nonce` is the pair's next one, at most 65,535
    /// past its current one (Permit2's limit). `amount` is "0".
    Permit2CancelPermits { token: String, spender: String, nonce: U64 },
    /// `Permit2.invalidateUnorderedNonces(word, mask)` at Permit2 (`to`): cancels the one-off
    /// transfer permits (SignatureTransfer) the account signed with the nonces `mask` marks in
    /// bitmap word `word`, which could otherwise take what it approves to Permit2 (run-5).
    /// Both decimal; `mask` isn't 0. `amount` is "0".
    Permit2CancelTransfers { word: String, mask: String },
    /// Seaport's `incrementCounter()` at Seaport 1.6 (`to`): cancels every order the account
    /// signed there, which would otherwise come back with an approval given again. `amount` is
    /// "0".
    SeaportCancelAll,
    /// Seaport's `cancel(OrderComponents[])` at Seaport 1.6 (`to`): cancels these orders, each
    /// the account's own (its `offerer`), as signed. Where the counter can't move (Injective's
    /// EVM, whose BLOCKHASH is zero), the only way to end a listing (run-5). `amount` is "0".
    SeaportCancel { orders: Vec<Value> },
    /// `approveDelegation(delegatee, 0)` on an Aave debt token (`to`): takes back what
    /// `delegatee` may borrow on the account's credit. `amount` is "0".
    BorrowRevoke { delegatee: String },
    /// Takes `liquidity` (none: only the fees owed) out of position `token_id` at Choice's CL
    /// position manager (`to`), and pays both of its pool's tokens to the sender
    /// (`choice_wallet_injective::positions`). Each minimum is the least of that token the
    /// decrease may free. All decimal; `amount` is "0".
    ClDecrease {
        token_id: String,
        liquidity: String,
        amount0_min: String,
        amount1_min: String,
        currency0: String,
        currency1: String,
        deadline: U64,
    },
    /// Adds `liquidity` to position `token_id` at Choice's CL position manager (`to`), paying
    /// at most each cap of the pool's two tokens, both ERC20s (pulled through Permit2), and
    /// settling the rest of both (`choice_wallet_injective::positions`). All decimal;
    /// `amount` is "0".
    ClIncrease {
        token_id: String,
        liquidity: String,
        amount0_max: String,
        amount1_max: String,
        currency0: String,
        currency1: String,
        deadline: U64,
    },
}

/// The most orders one Seaport cancel takes, and items one order may carry.
const MAX_SEAPORT_ORDERS: usize = 20;
const MAX_SEAPORT_ITEMS: usize = 100;

/// `cancel(OrderComponents[])`'s calldata for `orders`, each one `from`'s, read field by field
/// as EIP-712 signed it: an unsigned integer is a JSON number while exact, or a decimal or
/// `0x` string.
fn seaport_cancel_calldata(orders: &[Value], from: &choice_wallet_core::EthAddress) -> Result<Vec<u8>, VaultError> {
    let bad = |why: &str| VaultError::bad(format!("not a Seaport order: {why}"));
    if orders.is_empty() || orders.len() > MAX_SEAPORT_ORDERS {
        return Err(VaultError::bad(format!("one to {MAX_SEAPORT_ORDERS} orders at once")));
    }
    let uint = |v: &Value, what: &str| -> Result<U256, VaultError> {
        match v {
            Value::Number(n) => n.as_u64().map(|v| U256::from_u128(v.into())).ok_or_else(|| bad(what)),
            Value::String(s) => match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                Some(h) if !h.is_empty() && h.len() <= 64 => {
                    let mut out = [0u8; 32];
                    hexutil::decode_into(&format!("{h:0>64}"), &mut out).map_err(|_| bad(what))?;
                    Ok(U256::from_be_bytes(out))
                }
                Some(_) => Err(bad(what)),
                None if !s.is_empty() && s.len() <= 78 && s.bytes().all(|b| b.is_ascii_digit()) => {
                    U256::from_dec_str(s).map_err(|_| bad(what))
                }
                None => Err(bad(what)),
            },
            _ => Err(bad(what)),
        }
    };
    let address = |v: &Value, what: &str| -> Result<[u8; 32], VaultError> {
        let a = v
            .as_str()
            .and_then(|s| choice_wallet_core::EthAddress::parse_hex(s).ok())
            .ok_or_else(|| bad(what))?;
        let mut w = [0u8; 32];
        w[12..].copy_from_slice(a.as_bytes());
        Ok(w)
    };
    let bytes32 = |v: &Value, what: &str| -> Result<[u8; 32], VaultError> {
        let s = v.as_str().and_then(|s| s.strip_prefix("0x")).ok_or_else(|| bad(what))?;
        let b = hex(s, what)?;
        <[u8; 32]>::try_from(b.as_slice()).map_err(|_| bad(what))
    };
    let word = |n: usize| U256::from_u128(n as u128).to_be_bytes();
    let mut encoded: Vec<Vec<u8>> = Vec::with_capacity(orders.len());
    for o in orders {
        let o = o.as_object().ok_or_else(|| bad("an order is an object"))?;
        let field = |k: &str| o.get(k).ok_or_else(|| bad(k));
        let offerer = address(field("offerer")?, "offerer")?;
        if offerer[12..] != *from.as_bytes() {
            return Err(VaultError::bad("refused: only an order's own offerer cancels it here"));
        }
        let items = |k: &str, recipient: bool| -> Result<Vec<u8>, VaultError> {
            let list = field(k)?.as_array().ok_or_else(|| bad(k))?;
            if list.len() > MAX_SEAPORT_ITEMS {
                return Err(bad("too many items"));
            }
            let mut out = word(list.len()).to_vec();
            for i in list {
                let i = i.as_object().ok_or_else(|| bad(k))?;
                let get = |f: &str| i.get(f).ok_or_else(|| bad(f));
                let kind = uint(get("itemType")?, "itemType")?;
                if kind > U256::from_u128(5) {
                    return Err(bad("itemType"));
                }
                out.extend_from_slice(&kind.to_be_bytes());
                out.extend_from_slice(&address(get("token")?, "token")?);
                for f in ["identifierOrCriteria", "startAmount", "endAmount"] {
                    out.extend_from_slice(&uint(get(f)?, f)?.to_be_bytes());
                }
                if recipient {
                    out.extend_from_slice(&address(get("recipient")?, "recipient")?);
                }
            }
            Ok(out)
        };
        let (offer, consideration) = (items("offer", false)?, items("consideration", true)?);
        let order_type = uint(field("orderType")?, "orderType")?;
        if order_type > U256::from_u128(4) {
            return Err(bad("orderType"));
        }
        // Eleven head words; the offer and consideration lists follow, their offsets counted
        // from the order's start.
        let mut e = Vec::with_capacity(11 * 32 + offer.len() + consideration.len());
        e.extend_from_slice(&offerer);
        e.extend_from_slice(&address(field("zone")?, "zone")?);
        e.extend_from_slice(&word(11 * 32));
        e.extend_from_slice(&word(11 * 32 + offer.len()));
        e.extend_from_slice(&order_type.to_be_bytes());
        e.extend_from_slice(&uint(field("startTime")?, "startTime")?.to_be_bytes());
        e.extend_from_slice(&uint(field("endTime")?, "endTime")?.to_be_bytes());
        e.extend_from_slice(&bytes32(field("zoneHash")?, "zoneHash")?);
        e.extend_from_slice(&uint(field("salt")?, "salt")?.to_be_bytes());
        e.extend_from_slice(&bytes32(field("conduitKey")?, "conduitKey")?);
        e.extend_from_slice(&uint(field("counter")?, "counter")?.to_be_bytes());
        e.extend_from_slice(&offer);
        e.extend_from_slice(&consideration);
        encoded.push(e);
    }
    let mut data = vec![0xfd, 0x9f, 0x1e, 0x10]; // cancel(OrderComponents[])
    data.extend_from_slice(&word(32));
    data.extend_from_slice(&word(encoded.len()));
    let mut offset = 32 * encoded.len();
    for e in &encoded {
        data.extend_from_slice(&word(offset));
        offset += e.len();
    }
    for e in encoded {
        data.extend_from_slice(&e);
    }
    Ok(data)
}

/// Permit2: one address on every chain (a deterministic deployment).
const PERMIT2: [u8; 20] = [
    0x00, 0x00, 0x00, 0x00, 0x00, 0x22, 0xd4, 0x73, 0x03, 0x0f, 0x11, 0x6d, 0xde, 0xe9, 0xf6, 0xb4, 0x3a, 0xc7, 0x8b,
    0xa3,
];

fn own_call(
    entry: &chains::Entry,
    chain_id: u64,
    from: &choice_wallet_core::EthAddress,
    to: choice_wallet_core::EthAddress,
    amount: U256,
    call: &OwnCall,
) -> Result<Eip1559Tx, VaultError> {
    use choice_wallet_injective::choice;
    let coin = entry.native.0;
    // Bridge calls are made on any chain on CCTP; Choice's only on Injective EVM.
    let bridge = || {
        entry
            .bridge
            .ok_or_else(|| VaultError::new(INVALID, format!("{} isn't on Circle's bridge", entry.name)))
    };
    let injective = || {
        entry
            .injective
            .ok_or_else(|| VaultError::new(INVALID, "Choice's swaps are on Injective only"))
    };
    let parse = |s: &str| {
        choice_wallet_core::EthAddress::parse_hex(&entry.parse_address(s)?).map_err(|_| VaultError::bad("address"))
    };
    let unlimited = U256::from_dec_str("1267650600228229401496703205376")?; // 2^100, the risk rules' "unlimited"
    match call {
        OwnCall::Swap { data } => {
            let c = &injective()?.choice;
            let data = hex(data.strip_prefix("0x").unwrap_or(data), "data")?;
            let s = choice::swap(c, &to, amount, &data)
                .ok_or_else(|| VaultError::bad("that isn't a Choice swap contract on this network"))?
                .map_err(|e| VaultError::bad(format!("not a swap the wallet can read: {e}")))?;
            let refuse = |why: &str| Err(VaultError::bad(format!("refused: {why}")));
            if s.recipient.is_some_and(|r| r != *from) {
                return refuse("the swap pays someone else");
            }
            if s.minimum_out.is_zero() {
                return refuse("the swap has no minimum");
            }
            if s.fee_bps > 0 && s.fee_recipient != Some(c.treasury()) {
                return refuse("the fee goes somewhere other than Choice's treasury");
            }
            if s.venues
                .iter()
                .any(|v| matches!(v, choice::Venue::Adapter { adapter } if !c.trusts_adapter(adapter)))
            {
                return refuse("the route runs an adapter Choice doesn't trust");
            }
            if s.permit.is_some() {
                return refuse("the wallet approves on chain, not by a signed permit");
            }
            let inj = s.token_in == choice_wallet_core::EthAddress::from_bytes([0; 20]);
            if !amount.is_zero() && !(inj && amount == s.amount_in) {
                return refuse("the INJ sent doesn't match the swap");
            }
            Ok(Eip1559Tx::contract_call(chain_id, to, amount, data))
        }
        OwnCall::Approve { turbo } => {
            let c = &injective()?.choice;
            if *turbo {
                if amount != U256::MAX {
                    return Err(VaultError::bad("a Turbo approval to Permit2 is for all of the token"));
                }
            } else if amount.is_zero() || amount >= unlimited {
                return Err(VaultError::bad("an approval for a swap is for the exact amount"));
            }
            Ok(Eip1559Tx::contract_call(
                chain_id,
                to,
                U256::ZERO,
                choice_wallet_evm::erc20::approve_calldata(&c.permit2(), &amount),
            ))
        }
        OwnCall::NftTransfer { .. } | OwnCall::NftTransfer1155 { .. } => unreachable!("built in evm()"),
        OwnCall::BridgeApprove => {
            let (network, local) = bridge()?;
            if to != local.usdc() {
                return Err(VaultError::bad("a bridge approval is on USDC"));
            }
            if amount.is_zero() || amount >= unlimited {
                return Err(VaultError::bad(
                    "an approval for a bridge transfer is for the exact amount",
                ));
            }
            Ok(Eip1559Tx::contract_call(
                chain_id,
                to,
                U256::ZERO,
                choice_wallet_evm::erc20::approve_calldata(&network.cctp.token_messenger(), &amount),
            ))
        }
        OwnCall::Bridge { data } => {
            use choice_wallet_injective::cctp;
            let (network, local) = bridge()?;
            let c = &network.cctp;
            let data = hex(data.strip_prefix("0x").unwrap_or(data), "data")?;
            if !amount.is_zero() {
                return Err(VaultError::bad(format!("a bridge transfer sends no {coin}")));
            }
            let b = cctp::burn(c, &to, amount, &data)
                .ok_or_else(|| VaultError::bad("that isn't Circle's TokenMessengerV2 on this network"))?
                .map_err(|e| VaultError::bad(format!("not a burn the wallet can read: {e}")))?;
            cctp::transfer(c, local, b).map_err(|e| VaultError::bad(format!("refused: {e}")))?;
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::BridgeReceive { message, attestation } => {
            use choice_wallet_injective::cctp;
            let (network, local) = bridge()?;
            let c = &network.cctp;
            if !amount.is_zero() {
                return Err(VaultError::bad(format!("a mint sends no {coin}")));
            }
            let strip = |s: &str| s.strip_prefix("0x").unwrap_or(s).to_owned();
            let data = cctp::receive_calldata(
                &hex(&strip(message), "message")?,
                &hex(&strip(attestation), "attestation")?,
            );
            let m = cctp::receive(c, &to, U256::ZERO, &data)
                .ok_or_else(|| VaultError::bad("that isn't Circle's MessageTransmitterV2 on this network"))?
                .map_err(|e| VaultError::bad(format!("not a mint the wallet can read: {e}")))?;
            let refuse = |why: &str| Err(VaultError::bad(format!("refused: {why}")));
            let Some(source) = c.inbound(m.source_domain) else {
                return refuse("it comes from a chain the wallet doesn't name");
            };
            let tm = cctp::word(&c.token_messenger());
            if m.destination_domain != local.domain || m.sender != source.sender || m.recipient != tm {
                return refuse(&format!("it isn't a USDC transfer to {}", local.name));
            }
            if m.burn_token != source.burn_token {
                return refuse("it mints a token other than USDC");
            }
            // Anyone's transfer may be completed (the wallet pays the gas, as the review says),
            // but not one only some other address may submit, nor an empty one.
            if !m.permissionless() || m.paid().is_none() || m.amount.is_zero() {
                return refuse("it isn't one this account can complete");
            }
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::Erc20Revoke { .. }
        | OwnCall::NftRevokeAll { .. }
        | OwnCall::NftRevoke { .. }
        | OwnCall::Permit2Revoke { .. }
        | OwnCall::Permit2CancelPermits { .. }
        | OwnCall::Permit2CancelTransfers { .. }
        | OwnCall::SeaportCancelAll
        | OwnCall::SeaportCancel { .. }
        | OwnCall::BorrowRevoke { .. }
            if !amount.is_zero() =>
        {
            Err(VaultError::bad(format!("a revoke sends no {coin}")))
        }
        OwnCall::Erc20Revoke { spender } => Ok(Eip1559Tx::erc20_revoke(chain_id, to, &parse(spender)?)),
        OwnCall::BorrowRevoke { delegatee } => {
            let mut data = vec![0xc0, 0x4a, 0x8a, 0x10]; // approveDelegation(address,uint256)
            data.extend_from_slice(&[0u8; 12]);
            data.extend_from_slice(parse(delegatee)?.as_bytes());
            data.extend_from_slice(&[0u8; 32]);
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::NftRevokeAll { operator } => {
            let mut data = vec![0xa2, 0x2c, 0xb4, 0x65]; // setApprovalForAll(address,bool)
            data.extend_from_slice(&[0u8; 12]);
            data.extend_from_slice(parse(operator)?.as_bytes());
            data.extend_from_slice(&[0u8; 32]);
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::NftRevoke { token_id } => {
            let id = U256::from_dec_str(token_id)?;
            let zero = choice_wallet_core::EthAddress::from_bytes([0; 20]);
            Ok(Eip1559Tx::contract_call(
                chain_id,
                to,
                U256::ZERO,
                choice_wallet_evm::erc20::approve_calldata(&zero, &id),
            ))
        }
        OwnCall::Permit2Revoke { token, spender } => {
            if to != choice_wallet_core::EthAddress::from_bytes(PERMIT2) {
                return Err(VaultError::bad("a Permit2 revoke goes to Permit2"));
            }
            let data = choice::permit2_approve_calldata(&parse(token)?, &parse(spender)?, U256::ZERO, 0)
                .ok_or_else(|| VaultError::bad("out of range for Permit2"))?;
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::Permit2CancelPermits { token, spender, nonce } => {
            if to != choice_wallet_core::EthAddress::from_bytes(PERMIT2) {
                return Err(VaultError::bad("cancelling Permit2 permits goes to Permit2"));
            }
            if nonce.0 == 0 || nonce.0 >= 1 << 48 {
                return Err(VaultError::bad("out of range for Permit2"));
            }
            let mut data = vec![0x65, 0xd9, 0x72, 0x3c]; // invalidateNonces(address,address,uint48)
            for a in [parse(token)?, parse(spender)?] {
                data.extend_from_slice(&[0u8; 12]);
                data.extend_from_slice(a.as_bytes());
            }
            data.extend_from_slice(&U256::from_u128(u128::from(nonce.0)).to_be_bytes());
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::Permit2CancelTransfers { word, mask } => {
            if to != choice_wallet_core::EthAddress::from_bytes(PERMIT2) {
                return Err(VaultError::bad("cancelling Permit2 permits goes to Permit2"));
            }
            let (word, mask) = (U256::from_dec_str(word)?, U256::from_dec_str(mask)?);
            if mask.is_zero() {
                return Err(VaultError::bad("nothing to cancel"));
            }
            let mut data = vec![0x3f, 0xf9, 0xdc, 0xb1]; // invalidateUnorderedNonces(uint256,uint256)
            data.extend_from_slice(&word.to_be_bytes());
            data.extend_from_slice(&mask.to_be_bytes());
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::SeaportCancelAll => {
            if to != choice_wallet_injective::talis::seaport() {
                return Err(VaultError::bad("cancelling Seaport orders goes to Seaport"));
            }
            Ok(Eip1559Tx::contract_call(
                chain_id,
                to,
                U256::ZERO,
                vec![0x5b, 0x34, 0xb9, 0x66],
            ))
        }
        OwnCall::SeaportCancel { orders } => {
            if to != choice_wallet_injective::talis::seaport() {
                return Err(VaultError::bad("cancelling Seaport orders goes to Seaport"));
            }
            Ok(Eip1559Tx::contract_call(
                chain_id,
                to,
                U256::ZERO,
                seaport_cancel_calldata(orders, from)?,
            ))
        }
        OwnCall::ClDecrease {
            token_id,
            liquidity,
            amount0_min,
            amount1_min,
            currency0,
            currency1,
            deadline,
        } => {
            use choice_wallet_injective::positions;
            let c = &injective()?.choice;
            if c.cl_position_manager() != Some(to) {
                return Err(VaultError::bad("that isn't Choice's position manager on this network"));
            }
            if !amount.is_zero() {
                return Err(VaultError::bad(format!("taking liquidity out sends no {coin}")));
            }
            let d = positions::Decrease {
                token_id: U256::from_dec_str(token_id)?,
                liquidity: U256::from_dec_str(liquidity)?,
                amount0_min: U256::from_dec_str(amount0_min)?,
                amount1_min: U256::from_dec_str(amount1_min)?,
                currency0: parse(currency0)?,
                currency1: parse(currency1)?,
                recipient: *from,
                deadline: U256::from_u128(u128::from(deadline.0)),
            };
            if d.currency0 == d.currency1 {
                return Err(VaultError::bad("a pool has two different tokens"));
            }
            // The wallet's own removal always has a floor, as its own swap does.
            if !d.collects_only() && d.amount0_min.is_zero() && d.amount1_min.is_zero() {
                return Err(VaultError::bad("taking liquidity out needs a minimum"));
            }
            let data = positions::decrease_calldata(&d).ok_or_else(|| VaultError::bad("a minimum out of range"))?;
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::ClIncrease {
            token_id,
            liquidity,
            amount0_max,
            amount1_max,
            currency0,
            currency1,
            deadline,
        } => {
            use choice_wallet_injective::positions;
            let c = &injective()?.choice;
            if c.cl_position_manager() != Some(to) {
                return Err(VaultError::bad("that isn't Choice's position manager on this network"));
            }
            if !amount.is_zero() {
                return Err(VaultError::bad(format!("adding liquidity here sends no {coin}")));
            }
            let (c0, c1) = (parse(currency0)?, parse(currency1)?);
            if c0 == c1 {
                return Err(VaultError::bad("a pool has two different tokens"));
            }
            let zero = choice_wallet_core::EthAddress::from_bytes([0; 20]);
            if c0 == zero || c1 == zero {
                return Err(VaultError::bad(format!(
                    "adding {coin} itself to a position isn't supported"
                )));
            }
            let i = positions::Increase {
                token_id: U256::from_dec_str(token_id)?,
                liquidity: U256::from_dec_str(liquidity)?,
                amount0_max: U256::from_dec_str(amount0_max)?,
                amount1_max: U256::from_dec_str(amount1_max)?,
                currency0: c0,
                currency1: c1,
                deadline: U256::from_u128(u128::from(deadline.0)),
            };
            if i.liquidity.is_zero() {
                return Err(VaultError::bad("add some liquidity"));
            }
            let data = positions::increase_calldata(&i).ok_or_else(|| VaultError::bad("a cap out of range"))?;
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
        OwnCall::Permit2Approve {
            token,
            spender,
            expiration,
            turbo,
        } => {
            let c = &injective()?.choice;
            let spender = parse(spender)?;
            if to != c.permit2() || (c.executor(&spender).is_none() && c.cl_position_manager() != Some(spender)) {
                return Err(VaultError::bad(
                    "a Permit2 approval goes to Permit2, for a Choice swap contract or its position manager",
                ));
            }
            if *turbo {
                // Turbo is for swaps: Choice's swap contracts, never the position manager.
                let all = U256::from_dec_str("1461501637330902918203684832716283019655932542975")?; // 2^160 − 1
                if c.executor(&spender).is_none() || amount != all {
                    return Err(VaultError::bad(
                        "a Turbo Permit2 approval is for all of the token, for a Choice swap contract",
                    ));
                }
            } else if amount.is_zero() || amount >= unlimited {
                return Err(VaultError::bad("an approval for a swap is for the exact amount"));
            }
            let data = choice::permit2_approve_calldata(&parse(token)?, &spender, amount, expiration.0)
                .ok_or_else(|| VaultError::bad("amount or expiration out of range for Permit2"))?;
            Ok(Eip1559Tx::contract_call(chain_id, to, U256::ZERO, data))
        }
    }
}

pub(crate) fn evm(p: EvmParams) -> Result<Value, VaultError> {
    let entry = chains::find(&p.chain)?;
    let chain_id = entry.evm()?;
    let address = |s: &str| -> Result<choice_wallet_core::EthAddress, VaultError> {
        choice_wallet_core::EthAddress::parse_hex(&entry.parse_address(s)?).map_err(|_| VaultError::bad("address"))
    };
    let amount = U256::from_dec_str(&p.amount)?;
    let to = address(&p.to)?;
    let from = address(&p.from)?;
    let mut tx = match (&p.token, &p.revoke, &p.call) {
        (None, None, Some(OwnCall::NftTransfer { collection, token_id })) => {
            if !amount.is_zero() {
                return Err(VaultError::bad(format!("an NFT transfer sends no {}", entry.native.0)));
            }
            if to == from {
                return Err(VaultError::bad("that NFT is already this account's"));
            }
            let id = U256::from_dec_str(token_id)?;
            Eip1559Tx::contract_call(
                chain_id,
                address(collection)?,
                U256::ZERO,
                choice_wallet_evm::erc20::nft_transfer_calldata(&from, &to, &id),
            )
        }
        (
            None,
            None,
            Some(OwnCall::NftTransfer1155 {
                collection,
                token_id,
                amount: count,
            }),
        ) => {
            if !amount.is_zero() {
                return Err(VaultError::bad(format!("an NFT transfer sends no {}", entry.native.0)));
            }
            if to == from {
                return Err(VaultError::bad("that NFT is already this account's"));
            }
            let (id, count) = (U256::from_dec_str(token_id)?, U256::from_dec_str(count)?);
            if count.is_zero() {
                return Err(VaultError::bad("send at least one"));
            }
            // safeTransferFrom(address,address,uint256,uint256,bytes) with empty data.
            let mut data = vec![0xf2, 0x42, 0x43, 0x2a];
            for w in [from.as_bytes().as_slice(), to.as_bytes().as_slice()] {
                data.extend_from_slice(&[0u8; 12]);
                data.extend_from_slice(w);
            }
            data.extend_from_slice(&id.to_be_bytes());
            data.extend_from_slice(&count.to_be_bytes());
            let mut offset = [0u8; 32];
            offset[31] = 0xa0;
            data.extend_from_slice(&offset);
            data.extend_from_slice(&[0u8; 32]);
            Eip1559Tx::contract_call(chain_id, address(collection)?, U256::ZERO, data)
        }
        (None, None, Some(call)) => own_call(entry, chain_id, &from, to, amount, call)?,
        (_, _, Some(_)) => return Err(VaultError::bad("a call takes no token or revoke")),
        (Some(token), Some(spender), None) => {
            let token = address(token)?;
            if token != to || !amount.is_zero() {
                return Err(VaultError::bad("a revoke goes to the token, with amount 0"));
            }
            Eip1559Tx::erc20_revoke(chain_id, token, &address(spender)?)
        }
        (None, Some(_), None) => return Err(VaultError::bad("a revoke needs the token")),
        (Some(token), None, None) => Eip1559Tx::erc20_transfer(chain_id, address(token)?, &to, amount)?,
        (None, None, None) => Eip1559Tx::native_transfer(chain_id, to, amount)?,
    };
    with_fees(&mut tx, &p)?;
    Ok(request(entry.id, &from, &tx))
}

fn with_fees(tx: &mut Eip1559Tx, p: &EvmParams) -> Result<(), VaultError> {
    tx.nonce = p.nonce.0;
    tx.gas_limit = p.gas_limit.0;
    let fee = |s: &str| {
        U256::from_dec_str(s)?
            .to_u128()
            .ok_or_else(|| VaultError::new(INVALID, format!("fee {s} out of range")))
    };
    tx.max_fee_per_gas = fee(&p.max_fee_per_gas)?;
    tx.max_priority_fee_per_gas = fee(&p.max_priority_fee_per_gas)?;
    Ok(())
}

/// The sign request for `tx`, in the form a dapp's `eth_sendTransaction` takes.
fn request(chain: &str, from: &choice_wallet_core::EthAddress, tx: &Eip1559Tx) -> Value {
    let q = |n: u128| U256::from_u128(n).to_quantity();
    json!({
        "evm_transaction": {
            "chain": chain,
            "tx": {
                "type": "0x2",
                "chainId": q(u128::from(tx.chain_id)),
                "from": from.to_checksum_hex(),
                "to": tx.to.to_checksum_hex(),
                "value": tx.value.to_quantity(),
                "data": format!("0x{}", hexutil::encode(&tx.data)),
                "nonce": q(u128::from(tx.nonce)),
                "gas": q(u128::from(tx.gas_limit)),
                "maxFeePerGas": q(tx.max_fee_per_gas),
                "maxPriorityFeePerGas": q(tx.max_priority_fee_per_gas),
            }
        }
    })
}
