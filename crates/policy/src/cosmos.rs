//! Rules for Cosmos messages, whichever sign path decoded them.

use choice_wallet_cosmos::cosmwasm::{ContractCall, RED_ACTIONS, ignored_fields};
use choice_wallet_cosmos::msg::{Allowance, Authorization, Coin, Msg};
use choice_wallet_evm::U256;
use serde_json::json;

use crate::addresses::{known_contract, own_name, recipient, same};
use crate::amounts::{Outflows, UNLIMITED, balance, decimal_units, product_units};
use crate::text::{clip, date, msg_name, short};
use crate::{Assessment, Context, Finding, Level, finding, site};

/// The fee of a Cosmos transaction, as any sign path decodes it.
#[derive(Debug, Clone, Copy, Default)]
pub struct CosmosFee<'a> {
    /// Coins paid.
    pub amount: &'a [Coin],
    /// Account whose fee grant pays.
    pub granter: Option<&'a str>,
    /// Account that pays (EIP-712 fee delegation).
    pub payer: Option<&'a str>,
}

const MSG_SEND: &str = "/cosmos.bank.v1beta1.MsgSend";
const MSG_EXEC: &str = "/cosmos.authz.v1beta1.MsgExec";
/// The word to type before granting.
const GRANT: &str = "GRANT";

/// Grade a Cosmos transaction's messages, signed by `signer` (its bech32 address), with
/// its memo.
pub fn cosmos(messages: &[Msg], signer: &str, memo: &str, fee: CosmosFee, ctx: &Context) -> Assessment {
    let mut out = site(ctx);
    let mut outflows = Outflows::default();
    for m in messages {
        message(m, signer, memo, ctx, Some(&mut outflows), &mut out);
    }
    // As x/auth's DeductFeeDecorator charges: the granter when there is one (with no grant
    // when it is the payer), else the payer, else the signer.
    let other = |a: &&str| !same(a, signer);
    match (fee.granter.filter(other), fee.payer.filter(other)) {
        (Some(g), _) => out.push(finding(
            "fee_grant_used",
            Level::Info,
            format!("The fee is paid from {}'s fee grant.", short(g)),
            json!({ "granter": g }),
        )),
        (None, Some(p)) if fee.granter.is_none() => out.push(finding(
            "fee_payer",
            Level::Info,
            format!("{} pays the fee.", short(p)),
            json!({ "payer": p }),
        )),
        _ => {
            for c in fee.amount {
                outflows.add_str(c.denom(), c.amount());
            }
        }
    }
    outflows.check(ctx, &mut out);
    Assessment::from(out)
}

fn until(expiration: Option<i64>) -> String {
    match expiration {
        None => ", with no end date".into(),
        Some(t) => format!(", until {}", date(t)),
    }
}

fn grant_finding(rule: &'static str, message: String, params: serde_json::Value) -> Finding {
    Finding {
        confirm: Some(GRANT),
        ..finding(rule, Level::Red, message, params)
    }
}

fn new_contract(contract: &str) -> Finding {
    finding(
        "new_contract",
        Level::Info,
        format!("First interaction with contract {}.", short(contract)),
        json!({ "contract": contract }),
    )
}

/// A call the wallet can't read, to a contract the host doesn't know: amber, as on EVM,
/// since the contract can pay out whatever was approved or deposited there.
fn unread_call(contract: &str, out: &mut Vec<Finding>) {
    out.push(finding(
        "contract_call_unread",
        Level::Amber,
        format!(
            "The wallet can't read what this call to contract {} does. It can move tokens you approved or deposited there.",
            short(contract)
        ),
        json!({ "contract": contract }),
    ));
    out.push(new_contract(contract));
}

/// `outflows` is `None` for a message in `MsgExec` signed by another account: it moves that
/// granter's funds.
fn message(
    m: &Msg,
    signer: &str,
    memo: &str,
    ctx: &Context,
    mut outflows: Option<&mut Outflows>,
    out: &mut Vec<Finding>,
) {
    match m {
        Msg::BankSend { from, to, amount } => {
            recipient(ctx, to, Some(memo), out);
            if let Some(o) = outflows.as_deref_mut()
                && same(from, signer)
            {
                for c in amount {
                    o.add_str(c.denom(), c.amount());
                }
            }
        }
        Msg::ExecuteContract {
            contract,
            funds,
            call,
            json,
            ..
        } => {
            if let Some(o) = outflows.as_deref_mut() {
                for c in funds {
                    o.add_str(c.denom(), c.amount());
                }
            }
            // The standard contracts ignore fields they don't define, so the call is read
            // without them; a contract that only looks like a token may act on them.
            let ignored = ignored_fields(json.as_bytes());
            if !ignored.is_empty() {
                let mut names: Vec<String> = ignored.iter().take(3).map(|f| clip(f, 40)).collect();
                if ignored.len() > 3 {
                    names.push(format!("{} more", ignored.len() - 3));
                }
                out.push(finding(
                    "contract_call_extra_fields",
                    Level::Amber,
                    format!(
                        "Carries fields standard tokens ignore ({}); this contract might not.",
                        names.join(", ")
                    ),
                    json!({ "contract": contract, "fields": ignored }),
                ));
            }
            match call {
                ContractCall::Cw20Transfer { recipient: to, amount } => {
                    recipient(ctx, to, Some(memo), out);
                    if let Some(o) = outflows {
                        o.add_str(contract, amount);
                    }
                }
                ContractCall::Cw20Send {
                    contract: to, amount, ..
                } => {
                    // A contract the host knows (the CW20 adapter, for the wallet's own
                    // conversions) needs no note; the amount still counts below.
                    if !known_contract(ctx, to) {
                        out.push(finding(
                            "cw20_send",
                            Level::Info,
                            format!(
                                "Sends tokens to contract {}, which runs its own code with them.",
                                short(to)
                            ),
                            json!({ "token": contract, "to": to, "amount": amount }),
                        ));
                    }
                    if let Some(o) = outflows {
                        o.add_str(contract, amount);
                    }
                }
                ContractCall::Cw20IncreaseAllowance {
                    spender,
                    amount,
                    expires,
                } => {
                    out.push(allowance(ctx, contract, spender, amount, expires.as_deref()));
                }
                ContractCall::Cw20DecreaseAllowance {
                    spender,
                    amount,
                    expires: None,
                } => out.push(finding(
                    "allowance_decrease",
                    Level::Info,
                    format!("Lowers {}'s allowance for this token.", short(spender)),
                    json!({ "token": contract, "spender": spender, "amount": amount }),
                )),
                // A new end for what's left: a lowered allowance that was about to end can
                // last for good.
                ContractCall::Cw20DecreaseAllowance {
                    spender,
                    amount,
                    expires: Some(expires),
                } => out.push(finding(
                    "allowance_expiry",
                    Level::Amber,
                    format!(
                        "Lowers {}'s allowance for this token and sets when the rest ends: it can still spend it{}.",
                        short(spender),
                        cw_until(Some(expires))
                    ),
                    json!({ "token": contract, "spender": spender, "amount": amount, "expires": expires }),
                )),
                ContractCall::Cw20Burn { amount } => {
                    out.push(finding(
                        "token_burn",
                        Level::Amber,
                        "Burns some of this token: it's destroyed, not sent.".into(),
                        json!({ "token": contract, "amount": amount }),
                    ));
                    if let Some(o) = outflows {
                        o.add_str(contract, amount);
                    }
                }
                ContractCall::Cw20UpdateMinter { new_minter } => out.push(match new_minter {
                    Some(m) => finding(
                        "token_minter",
                        Level::Red,
                        format!("Hands minting of token {} to {}.", short(contract), short(m)),
                        json!({ "token": contract, "new_minter": m }),
                    ),
                    None => finding(
                        "token_minter",
                        Level::Red,
                        format!("Ends minting of token {} for good.", short(contract)),
                        json!({ "token": contract, "new_minter": null }),
                    ),
                }),
                ContractCall::NftBurn { token_id } => out.push(finding(
                    "nft_burn",
                    Level::Amber,
                    format!(
                        "Burns NFT {} of collection {}: it's destroyed, not sent.",
                        nft_name(token_id),
                        short(contract)
                    ),
                    json!({ "collection": contract, "token_id": token_id }),
                )),
                ContractCall::OwnershipTransfer { new_owner, expiry } => out.push(finding(
                    "contract_owner",
                    Level::Red,
                    format!(
                        "Hands ownership of contract {} to {}.",
                        short(contract),
                        short(new_owner)
                    ),
                    json!({ "contract": contract, "new_owner": new_owner, "expiry": expiry }),
                )),
                ContractCall::OwnershipRenounce => out.push(finding(
                    "contract_owner",
                    Level::Red,
                    format!("Gives up ownership of contract {} for good.", short(contract)),
                    json!({ "contract": contract }),
                )),
                ContractCall::Unread { action } => {
                    if !known_contract(ctx, contract) {
                        out.push(new_contract(contract));
                    }
                    // As severe as what the call could be.
                    out.push(finding(
                        "contract_call_unread",
                        if RED_ACTIONS.contains(&action.as_str()) {
                            Level::Red
                        } else {
                            Level::Amber
                        },
                        format!(
                            "Named like a token call ({action}) but not shaped like one, so the wallet can't say what it moves."
                        ),
                        json!({ "contract": contract, "action": action }),
                    ));
                }
                ContractCall::NftTransfer {
                    recipient: to,
                    token_id,
                } => {
                    recipient(ctx, to, Some(memo), out);
                    out.push(finding(
                        "nft_send",
                        Level::Info,
                        format!(
                            "Gives NFT {} of collection {} to {}.",
                            nft_name(token_id),
                            short(contract),
                            short(to)
                        ),
                        json!({ "collection": contract, "token_id": token_id, "to": to }),
                    ));
                }
                ContractCall::NftSend {
                    contract: to, token_id, ..
                } => out.push(finding(
                    "nft_send_contract",
                    Level::Info,
                    format!(
                        "Gives NFT {} to contract {}, which runs its own code with it.",
                        nft_name(token_id),
                        short(to)
                    ),
                    json!({ "collection": contract, "token_id": token_id, "to": to }),
                )),
                ContractCall::NftApprove {
                    spender,
                    token_id,
                    expires,
                } => out.push(finding(
                    "nft_approval",
                    Level::Amber,
                    format!(
                        "{} could take NFT {} of this collection{}.",
                        short(spender),
                        nft_name(token_id),
                        cw_until(expires.as_deref())
                    ),
                    json!({ "collection": contract, "spender": spender, "token_id": token_id, "expires": expires }),
                )),
                ContractCall::NftApproveAll { operator, expires } => out.push(finding(
                    "nft_approval_all",
                    Level::Red,
                    format!(
                        "{} could take ALL your NFTs in collection {}{}.",
                        short(operator),
                        short(contract),
                        cw_until(expires.as_deref())
                    ),
                    json!({ "collection": contract, "operator": operator, "expires": expires }),
                )),
                ContractCall::NftRevoke { spender, token_id } => out.push(finding(
                    "nft_approval_revoke",
                    Level::Info,
                    match token_id {
                        Some(id) => format!("Takes back {}'s approval for NFT {}.", short(spender), nft_name(id)),
                        None => format!("Takes back {}'s approval for this whole collection.", short(spender)),
                    },
                    json!({ "collection": contract, "spender": spender, "token_id": token_id }),
                )),
                ContractCall::AdapterRedeem { recipient: to, hook } => {
                    // Redeem-shaped is a shape any contract can take: only the adapter the
                    // host knows is the wallet's conversion.
                    if !known_contract(ctx, contract) {
                        unread_call(contract, out);
                    }
                    // The CW20 goes to `to`: a send, when that isn't the signer, and always
                    // with a hook, which hands it to a contract's code.
                    if let Some(to) = to.as_deref().filter(|to| hook.is_some() || !same(to, signer)) {
                        recipient(ctx, to, Some(memo), out);
                        out.push(finding(
                            "redeem_to_other",
                            Level::Amber,
                            if hook.is_some() {
                                format!(
                                    "The CW20 goes to contract {}, which runs its own code with it.",
                                    short(to)
                                )
                            } else {
                                format!("The CW20 goes to {}, not to this account.", short(to))
                            },
                            json!({ "contract": contract, "recipient": to }),
                        ));
                    }
                }
                ContractCall::Cw20Mint { recipient: to, amount } => out.push(finding(
                    "token_mint",
                    Level::Amber,
                    format!("Mints new tokens of {} for {}.", short(contract), short(to)),
                    json!({ "token": contract, "recipient": to, "amount": amount }),
                )),
                ContractCall::NftMint { token_id, owner } => out.push(finding(
                    "token_mint",
                    Level::Amber,
                    format!(
                        "Mints NFT {} of collection {} for {}.",
                        nft_name(token_id),
                        short(contract),
                        short(owner)
                    ),
                    json!({ "collection": contract, "token_id": token_id, "owner": owner }),
                )),
                ContractCall::WithdrawAddress { address } => out.push(if same(address, signer) {
                    finding(
                        "withdraw_address",
                        Level::Info,
                        format!(
                            "Sends collection {}'s funds to this account from now on.",
                            short(contract)
                        ),
                        json!({ "collection": contract, "address": address }),
                    )
                } else {
                    finding(
                        "withdraw_address",
                        Level::Red,
                        format!(
                            "Sends collection {}'s funds to {} from now on.",
                            short(contract),
                            short(address)
                        ),
                        json!({ "collection": contract, "address": address }),
                    )
                }),
                ContractCall::RoleTransfer {
                    role,
                    new_owner,
                    expiry,
                } => out.push(finding(
                    "contract_owner",
                    Level::Red,
                    format!(
                        "Hands the {role} role of contract {} to {}.",
                        short(contract),
                        short(new_owner)
                    ),
                    json!({ "contract": contract, "role": role, "new_owner": new_owner, "expiry": expiry }),
                )),
                ContractCall::RoleRenounce { role } => out.push(finding(
                    "contract_owner",
                    Level::Red,
                    format!("Gives up the {role} role of contract {} for good.", short(contract)),
                    json!({ "contract": contract, "role": role }),
                )),
                ContractCall::Other => {
                    if known_contract(ctx, contract) {
                        // A contract the wallet itself calls (the CW20 adapter, a collection it
                        // sends from), in a call it doesn't read: never silent.
                        out.push(finding(
                            "known_contract_unread",
                            Level::Amber,
                            format!("Calls contract {} in a way the wallet can't read.", short(contract)),
                            json!({ "contract": contract }),
                        ));
                    } else {
                        unread_call(contract, out);
                    }
                }
            }
        }
        Msg::AuthzGrant {
            grantee,
            authorization,
            expiration,
            ..
        } => {
            let g = short(grantee);
            let u = until(*expiration);
            let (message, detail) = match authorization {
                Authorization::Generic { msg_type_url } if msg_type_url == MSG_SEND => (
                    format!("{g} could send ALL your tokens{u}."),
                    json!({ "msg_type_url": msg_type_url }),
                ),
                Authorization::Generic { msg_type_url } if msg_type_url == MSG_EXEC => (
                    format!("{g} could use every permission other accounts gave you{u}."),
                    json!({ "msg_type_url": msg_type_url }),
                ),
                Authorization::Generic { msg_type_url } => (
                    format!("{g} could run {} messages as you{u}.", msg_name(msg_type_url)),
                    json!({ "msg_type_url": msg_type_url }),
                ),
                Authorization::Send {
                    spend_limit,
                    allow_list,
                } => (
                    format!(
                        "{g} could send your tokens up to a limit{}{u}.",
                        if allow_list.is_empty() {
                            ""
                        } else {
                            ", only to listed addresses"
                        }
                    ),
                    json!({ "spend_limit": spend_limit, "allow_list": allow_list }),
                ),
                Authorization::Unknown { type_url, .. } => (
                    format!(
                        "{g} gets a permission the wallet can't read ({}){u}.",
                        msg_name(type_url)
                    ),
                    json!({ "type_url": type_url }),
                ),
            };
            out.push(grant_finding(
                "authz_grant",
                message,
                json!({ "grantee": grantee, "expiration": expiration, "authorization": detail }),
            ));
        }
        Msg::AuthzExec { msgs, .. } => {
            // A message signed by this account runs with no grant (x/authz implicitly
            // accepts the grantee's own messages) and moves this account's funds. The
            // decoders refuse one; the rules count it anyway.
            let own = |m: &Msg| m.signer().is_some_and(|s| same(s, signer));
            if msgs.iter().any(own) {
                out.push(finding(
                    "authz_exec_own",
                    Level::Amber,
                    "Runs some of its messages as this account, spending its funds.".into(),
                    json!({ "messages": msgs.len() }),
                ));
            } else {
                out.push(finding(
                    "authz_exec",
                    Level::Info,
                    "Uses permissions other accounts gave you.".into(),
                    json!({ "messages": msgs.len() }),
                ));
            }
            for inner in msgs {
                // A nested MsgExec is passed the count too: its own messages decide.
                let counted = own(inner) || matches!(inner, Msg::AuthzExec { .. });
                message(
                    inner,
                    signer,
                    memo,
                    ctx,
                    if counted { outflows.as_deref_mut() } else { None },
                    out,
                );
            }
        }
        Msg::AuthzRevoke {
            grantee, msg_type_url, ..
        } => out.push(finding(
            "authz_revoke",
            Level::Info,
            format!(
                "Removes {}'s permission for {} messages.",
                short(grantee),
                msg_name(msg_type_url)
            ),
            json!({ "grantee": grantee, "msg_type_url": msg_type_url }),
        )),
        Msg::FeeGrant { grantee, allowance, .. } => {
            let (limit, expiration) = describe_allowance(allowance);
            if let Some(own) = own_name(ctx, grantee) {
                // Gas for the user's own account (a rescue setup): it spends this account's
                // INJ, so it's said, but it's not someone else's hand in it.
                out.push(finding(
                    "fee_grant_own",
                    Level::Amber,
                    format!("Lets {own} pay its fees from this account{limit}{}.", until(expiration)),
                    json!({ "grantee": grantee }),
                ));
                return;
            }
            out.push(grant_finding(
                "fee_grant",
                format!(
                    "{} could spend your tokens on fees{limit}{}.",
                    short(grantee),
                    until(expiration)
                ),
                json!({ "grantee": grantee }),
            ));
        }
        Msg::FeeRevoke { grantee, .. } => out.push(finding(
            "fee_revoke",
            Level::Info,
            format!("Removes {}'s fee allowance.", short(grantee)),
            json!({ "grantee": grantee }),
        )),
        Msg::SetWithdrawAddress {
            delegator,
            withdraw_address,
        } => {
            if same(delegator, withdraw_address) {
                // Rewards to the account itself: nothing to say.
            } else if let Some(own) = own_name(ctx, withdraw_address) {
                out.push(finding(
                    "withdraw_address_own",
                    Level::Info,
                    format!("Your staking rewards go to {own} from now on."),
                    json!({ "withdraw_address": withdraw_address }),
                ));
            } else {
                out.push(finding(
                    "withdraw_address",
                    Level::Red,
                    format!(
                        "Your staking rewards would go to {} from now on.",
                        short(withdraw_address)
                    ),
                    json!({ "withdraw_address": withdraw_address }),
                ));
            }
        }
        // Staking keeps the coins the signer's: not outflows, so no "most of your balance".
        Msg::WithdrawRewards { .. } | Msg::Redelegate { .. } | Msg::CancelUnbonding { .. } => {}
        // A vote moves nothing; it can be changed while voting is open.
        Msg::Vote {
            proposal_id, option, ..
        } => out.push(finding(
            "vote",
            Level::Info,
            "You can change your vote until voting ends.".into(),
            json!({ "proposal_id": proposal_id, "option": option }),
        )),
        Msg::Delegate { validator, amount, .. } => out.push(finding(
            "stake",
            Level::Info,
            "Unstaking it later takes the unbonding period.".into(),
            json!({ "validator": validator, "amount": amount }),
        )),
        Msg::Undelegate { validator, amount, .. } => out.push(finding(
            "unstake",
            Level::Info,
            "Starts unstaking; it returns after the unbonding period.".into(),
            json!({ "validator": validator, "amount": amount }),
        )),
        Msg::TransferDelegation {
            delegator,
            validator,
            receiver,
            amount,
        } => {
            if let Some(own) = own_name(ctx, receiver) {
                out.push(finding(
                    "transfer_stake_own",
                    Level::Info,
                    format!(
                        "Moves {} of your stake to {own}, at once.",
                        ctx.token_name(amount.denom())
                    ),
                    json!({ "validator": validator, "receiver": receiver, "amount": amount }),
                ));
            } else if !same(delegator, receiver) {
                out.push(finding(
                    "transfer_stake",
                    Level::Red,
                    format!(
                        "Gives {} of your stake to {}.",
                        ctx.token_name(amount.denom()),
                        short(receiver)
                    ),
                    json!({ "validator": validator, "receiver": receiver, "amount": amount }),
                ));
            }
        }
        Msg::TokenfactoryChangeAdmin {
            sender,
            denom,
            new_admin,
            ..
        } => {
            if new_admin.is_empty() {
                out.push(finding(
                    "denom_admin",
                    Level::Red,
                    format!("Gives up control of {} for good.", ctx.token_name(denom)),
                    json!({ "denom": denom, "new_admin": new_admin }),
                ));
            } else if sender != new_admin {
                // The module keeps the new admin as written and checks each later sender
                // against that text, so the signer's own address in another form (in
                // capitals, say) is control handed to no one (run-6).
                out.push(finding(
                    "denom_admin",
                    Level::Red,
                    if same(sender, new_admin) {
                        format!(
                            "Gives up control of {} for good: the chain keeps this form of your address, which can't use it.",
                            ctx.token_name(denom)
                        )
                    } else {
                        format!("Hands control of {} to {}.", ctx.token_name(denom), short(new_admin))
                    },
                    json!({ "denom": denom, "new_admin": new_admin }),
                ));
            }
        }
        Msg::WasmUpdateAdmin {
            sender,
            contract,
            new_admin,
        } => {
            if !same(sender, new_admin) {
                out.push(finding(
                    "contract_admin",
                    Level::Red,
                    format!("Hands control of contract {} to {}.", short(contract), short(new_admin)),
                    json!({ "contract": contract, "new_admin": new_admin }),
                ));
            }
        }
        Msg::ExchangeWithdraw {
            sender,
            subaccount_id,
            amount,
        } => {
            // `0x` + the owner's address + a 12-byte nonce.
            let owner = format!("0x{}", subaccount_id.get(2..42).unwrap_or(""));
            let nonce = u128::from_str_radix(subaccount_id.get(42..).unwrap_or(""), 16).unwrap_or(0);
            // The review shows the amount in the token's units; the sentence names the token.
            let what = ctx.token_name(amount.denom());
            out.push(if same(sender, &owner) {
                finding(
                    "exchange_withdraw",
                    Level::Info,
                    format!("Moves {what} from trading account {nonce} to this account's balance."),
                    json!({ "subaccount_id": subaccount_id, "amount": amount }),
                )
            } else {
                finding(
                    "exchange_withdraw_other",
                    Level::Amber,
                    format!(
                        "Moves {what} out of another account's trading account {}.",
                        short(&owner)
                    ),
                    json!({ "subaccount_id": subaccount_id, "amount": amount }),
                )
            });
        }
        Msg::DerivativeMarketOrder {
            sender,
            market_id,
            subaccount_id,
            side,
            atomic,
            price,
            quantity,
            margin,
            ..
        } => derivative_order(
            ctx,
            sender,
            market_id,
            subaccount_id,
            side == "buy",
            *atomic,
            price,
            quantity,
            margin,
            outflows,
            out,
        ),
        Msg::WasmClearAdmin { contract, .. } => out.push(finding(
            "contract_admin",
            Level::Red,
            format!("Removes the admin of contract {} for good.", short(contract)),
            json!({ "contract": contract }),
        )),
        Msg::Unknown { type_url, .. } | Msg::UnknownJson { type_url, .. } => out.push(finding(
            "unknown_message",
            Level::Red,
            format!(
                "The wallet can't read this {} message. Only sign if you trust the site.",
                msg_name(type_url)
            ),
            json!({ "type_url": type_url }),
        )),
    }
}

/// A worst price this far past the mark price, against the trader, is amber; this far, red.
const ORDER_FAR_AMBER: f64 = 0.05;
const ORDER_FAR_RED: f64 = 0.20;
/// Leverage from here is amber: a move of a few percent starts liquidation.
const ORDER_LEVERAGE_AMBER: f64 = 20.0;
/// The thresholds above are reached when within this of them: in floats, 6.3 against a mark
/// of 6 is 0.04999999999999997 past it, which is 5%.
const ORDER_EPSILON: f64 = 1e-9;

/// A derivative market order: what it opens or closes, weighed against the market's mark price
/// when the host read it. Margin "0" only reduces a position (the chain's reduce-only order).
#[allow(clippy::too_many_arguments)]
fn derivative_order(
    ctx: &Context,
    sender: &str,
    market_id: &str,
    subaccount_id: &str,
    buy: bool,
    atomic: bool,
    price: &str,
    quantity: &str,
    margin: &str,
    outflows: Option<&mut Outflows>,
    out: &mut Vec<Finding>,
) {
    let facts = ctx.perp_markets.get(market_id);
    let name = facts.map_or_else(|| format!("market {}", short(market_id)), |f| f.ticker.clone());
    let params = json!({
        "market_id": market_id,
        "subaccount_id": subaccount_id,
        "side": if buy { "buy" } else { "sell" },
        "price": price,
        "quantity": quantity,
        "margin": margin,
        "atomic": atomic,
    });
    let owner = format!("0x{}", subaccount_id.get(2..42).unwrap_or(""));
    if !same(sender, &owner) {
        out.push(finding(
            "exchange_order_other",
            Level::Amber,
            format!("Trades from another account's trading account {}.", short(&owner)),
            params.clone(),
        ));
    }
    let num = |s: &str| s.parse::<f64>().ok().filter(|v| v.is_finite());
    let (p, q, m) = (
        num(price).unwrap_or(0.0),
        num(quantity).unwrap_or(0.0),
        num(margin).unwrap_or(0.0),
    );
    let reduce = margin == "0";
    // "at up to 6.06", "for at least 5.9".
    let bound = if buy { "at up to" } else { "for at least" };
    let fee = if atomic { ", filled at once at a higher fee" } else { "" };
    // A site's order is never weighed, whatever the context carries: only the wallet's own
    // trade screen passes the market it read, and the rules here trust that read (DESIGN.md,
    // Perps trading). Keyed on the site, so a host that someday adds a mark to site reviews
    // doesn't lower a site's order from red without a change here.
    let mark = facts
        .and_then(|f| num(&f.mark))
        .filter(|v| *v > 0.0 && ctx.origin.is_none());
    let Some(mark) = mark else {
        out.push(finding(
            "order_unweighed",
            Level::Red,
            format!(
                "{} {quantity} on {name} {bound} {price}{fee}, a price the wallet can't check against the market.",
                if buy { "Buys" } else { "Sells" }
            ),
            params,
        ));
        return;
    };
    let quote = facts
        .map(|f| f.quote.as_str())
        .filter(|q| !q.is_empty())
        .unwrap_or("of the quote token");
    // What the position is worth: at the worst price or the mark, whichever is more, so
    // leverage is never read low (a sell's worst price is under the mark).
    let exposure = p.max(mark) * q;
    let what = if reduce {
        format!(
            "Reduces a {} on {name}: {} up to {quantity} {bound} {price}{fee}. It can't open a new position.",
            if buy { "short" } else { "long" },
            if buy { "buys" } else { "sells" },
        )
    } else {
        let lev = if m > 0.0 {
            format!(" ({:.1}×)", exposure / m)
        } else {
            String::new()
        };
        format!(
            "Opens a {} of {quantity} on {name} {bound} {price}{fee}, putting up {margin} {quote} of margin{lev}.",
            if buy { "long" } else { "short" },
        )
    };
    out.push(finding("derivative_order", Level::Info, what, params.clone()));
    // From the default trading account (nonce 0), a new position's margin and fee come out of
    // the balance, so they're weighed against it like a send (amounts.rs). The fee is at the
    // worst price, the most it can be.
    let default_account =
        subaccount_id.len() == 66 && subaccount_id.get(42..).is_some_and(|n| n.bytes().all(|b| b == b'0'));
    if let (Some(o), Some(f)) = (outflows, facts)
        && !reduce
        && default_account
        && same(sender, &owner)
        && !f.quote_denom.is_empty()
        && let Some(units) = decimal_units(margin, f.quote_decimals)
    {
        // Exact from the decimals; in floats only if one isn't plain (a host's "1e-7").
        let fee = product_units(&[price, quantity, &f.taker_fee], f.quote_decimals).unwrap_or_else(|| {
            let rate = num(&f.taker_fee).unwrap_or(0.0).max(0.0);
            let fee = (p * q * rate * 10f64.powi(f.quote_decimals.min(38) as i32)).ceil();
            if fee.is_finite() && fee > 0.0 { fee as u128 } else { 0 }
        });
        o.add_margin(
            &f.quote_denom,
            units.checked_add(&U256::from_u128(fee)).unwrap_or(U256::MAX),
        );
    }
    let worse = if buy { (p - mark) / mark } else { (mark - p) / mark };
    if worse + ORDER_EPSILON >= ORDER_FAR_AMBER {
        out.push(finding(
            "order_price_far",
            if worse + ORDER_EPSILON >= ORDER_FAR_RED {
                Level::Red
            } else {
                Level::Amber
            },
            format!(
                "Its worst price is {:.1}% {} the mark price, {mark}: in a thin book it can fill that far off.",
                worse * 100.0,
                if buy { "above" } else { "below" }
            ),
            params.clone(),
        ));
    }
    if !reduce && m > 0.0 {
        let lev = exposure / m;
        if lev + ORDER_EPSILON >= ORDER_LEVERAGE_AMBER {
            let mmr = facts.and_then(|f| num(&f.maintenance_margin_ratio)).unwrap_or(0.0);
            let room = ((1.0 / lev - mmr) * 100.0).max(0.0);
            out.push(finding(
                "order_leverage_high",
                Level::Amber,
                format!("At {lev:.0}× leverage, a move of about {room:.1}% against it starts liquidation."),
                params,
            ));
        }
    }
}

/// Spend limit wording and expiry of a fee allowance.
fn describe_allowance(a: &Allowance) -> (&'static str, Option<i64>) {
    match a {
        Allowance::Basic {
            spend_limit,
            expiration,
        } => (
            if spend_limit.is_empty() {
                " with no limit"
            } else {
                " up to a limit"
            },
            *expiration,
        ),
        Allowance::Periodic { basic, .. } => (" up to a limit per period", describe_allowance(basic).1),
        Allowance::AllowedMsgs { inner, .. } => {
            let (_, e) = describe_allowance(inner);
            (" for some message types", e)
        }
        Allowance::Unknown { .. } => (" under terms the wallet can't read", None),
    }
}

/// CW20 `increase_allowance`.
/// An NFT's ID as a sentence names it: `#7`, or a long one cut short.
fn nft_name(id: &str) -> String {
    let short: String = id.chars().take(24).collect();
    if short.len() < id.len() {
        format!("#{short}…")
    } else {
        format!("#{short}")
    }
}

/// The end of a CosmWasm approval (`{"at_time":"<ns>"}`, `{"at_height":n}`, `{"never":{}}`),
/// as a sentence ends with it.
fn cw_until(expires: Option<&str>) -> String {
    let v = expires.and_then(|e| serde_json::from_str::<serde_json::Value>(e).ok());
    if let Some(ns) = v
        .as_ref()
        .and_then(|v| v["at_time"].as_str())
        .and_then(|t| t.parse::<u128>().ok())
    {
        return i64::try_from(ns / 1_000_000_000)
            .map_or_else(|_| ", with no end date".into(), |t| format!(", until {}", date(t)));
    }
    if let Some(h) = v.as_ref().and_then(|v| v["at_height"].as_u64()) {
        return format!(", until block {h}");
    }
    ", with no end date".into()
}

fn allowance(ctx: &Context, token: &str, spender: &str, amount: &str, expires: Option<&str>) -> Finding {
    let amount_u = U256::from_dec_str(amount).unwrap_or(U256::MAX);
    let params = json!({ "token": token, "spender": spender, "amount": amount, "expires": expires });
    let s = short(spender);
    if amount_u >= UNLIMITED {
        finding(
            "unlimited_allowance",
            Level::Red,
            format!("{s} could take ALL of this token, now and later."),
            params,
        )
    } else if balance(ctx, token).is_some_and(|b| amount_u > b) {
        finding(
            "allowance_over_balance",
            Level::Red,
            format!("{s} could take more of this token than you hold now."),
            params,
        )
    } else {
        finding(
            "allowance",
            Level::Amber,
            format!("{s} could spend this token up to the amount shown."),
            params,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
    const OTHER: &str = "inj1d7ky6xxfzg6rh7r05uzfxexafepy4wwqp4z8h8";
    /// The mainnet CW20 adapter (a published contract).
    const ADAPTER: &str = "inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk";

    fn grade(msgs: &[Msg]) -> Assessment {
        cosmos(msgs, ME, "", CosmosFee::default(), &Context::default())
    }

    fn exec(contract: &str, call: ContractCall) -> Msg {
        Msg::ExecuteContract {
            sender: ME.into(),
            contract: contract.into(),
            funds: vec![],
            compat: false,
            json: String::new(),
            call,
        }
    }

    /// F3, F6: a redeem is graded by its effects. Paying someone else is a send to them; a
    /// redeem-shaped call at a contract the host doesn't know is an unread call (amber).
    #[test]
    fn adapter_redeems_are_graded_by_their_effects() {
        let redeem = |contract: &str, to: Option<&str>| {
            let m = exec(
                contract,
                ContractCall::AdapterRedeem {
                    recipient: to.map(Into::into),
                    hook: None,
                },
            );
            let ctx = Context {
                known_contracts: vec![ADAPTER.into()],
                ..Default::default()
            };
            let a = cosmos(&[m], ME, "", CosmosFee::default(), &ctx);
            (a.level, a.findings.iter().map(|f| f.rule).collect::<Vec<_>>())
        };
        // redeem_and_send hands the CW20 to a contract's code: said, whoever it names.
        let ctx = Context {
            known_contracts: vec![ADAPTER.into()],
            ..Default::default()
        };
        let hooked = cosmos(
            &[exec(
                ADAPTER,
                ContractCall::AdapterRedeem {
                    recipient: Some(OTHER.into()),
                    hook: Some("e30=".into()),
                },
            )],
            ME,
            "",
            CosmosFee::default(),
            &ctx,
        );
        assert_eq!(hooked.level, Level::Amber);
        assert!(rules(&hooked).contains(&"redeem_to_other"));
        // A call to the adapter the wallet can't read is never silent.
        let other = cosmos(
            &[exec(ADAPTER, ContractCall::Other)],
            ME,
            "",
            CosmosFee::default(),
            &ctx,
        );
        assert_eq!(rules(&other), ["known_contract_unread"]);
        // At a contract the host doesn't know, as on EVM: amber, never info.
        let unknown = cosmos(&[exec(OTHER, ContractCall::Other)], ME, "", CosmosFee::default(), &ctx);
        assert_eq!(
            (unknown.level, rules(&unknown)),
            (Level::Amber, vec!["contract_call_unread", "new_contract"])
        );
        // The wallet's own conversion: nothing to say.
        assert_eq!(redeem(ADAPTER, None), (Level::Info, vec![]));
        assert_eq!(redeem(ADAPTER, Some(ME)), (Level::Info, vec![]));
        // To someone else, through the real adapter.
        assert_eq!(redeem(ADAPTER, Some(OTHER)), (Level::Amber, vec!["redeem_to_other"]));
        // The same shape at another contract.
        assert_eq!(
            redeem(OTHER, None),
            (Level::Amber, vec!["contract_call_unread", "new_contract"])
        );
    }

    #[test]
    fn nfts() {
        let give = grade(&[exec(
            ADAPTER,
            ContractCall::NftTransfer {
                recipient: OTHER.into(),
                token_id: "7".into(),
            },
        )]);
        assert_eq!((give.level, give.findings[0].rule), (Level::Info, "nft_send"));
        assert_eq!(
            give.findings[0].message,
            "Gives NFT #7 of collection inj14e…neuk to inj1d7…z8h8."
        );
        let all = grade(&[exec(
            ADAPTER,
            ContractCall::NftApproveAll {
                operator: OTHER.into(),
                expires: None,
            },
        )]);
        assert_eq!((all.level, all.findings[0].rule), (Level::Red, "nft_approval_all"));
        assert!(
            all.findings[0].message.ends_with("with no end date."),
            "{}",
            all.findings[0].message
        );
        let one = grade(&[exec(
            ADAPTER,
            ContractCall::NftApprove {
                spender: OTHER.into(),
                token_id: "7".into(),
                expires: Some(r#"{"at_height":100}"#.into()),
            },
        )]);
        assert_eq!((one.level, one.findings[0].rule), (Level::Amber, "nft_approval"));
        assert!(one.findings[0].message.ends_with("until block 100."));
        let back = grade(&[exec(
            ADAPTER,
            ContractCall::NftRevoke {
                spender: OTHER.into(),
                token_id: None,
            },
        )]);
        assert_eq!(
            (back.level, back.findings[0].rule),
            (Level::Info, "nft_approval_revoke")
        );
    }

    /// Review of PR #7: the token calls the decoder used to pass on as any call are read
    /// and graded, and one named like a token call but shaped otherwise is said.
    #[test]
    fn burns_minters_owners_and_unread_token_calls() {
        let one = |call: ContractCall| {
            let a = grade(&[exec(OTHER, call)]);
            (a.level, a.findings.iter().map(|f| f.rule).collect::<Vec<_>>())
        };
        assert_eq!(
            one(ContractCall::Cw20Burn { amount: "5".into() }),
            (Level::Amber, vec!["token_burn"])
        );
        assert_eq!(
            one(ContractCall::Cw20UpdateMinter {
                new_minter: Some(ME.into())
            })
            .0,
            Level::Red
        );
        assert_eq!(one(ContractCall::Cw20UpdateMinter { new_minter: None }).0, Level::Red);
        assert_eq!(one(ContractCall::NftBurn { token_id: "7".into() }).0, Level::Amber);
        assert_eq!(
            one(ContractCall::OwnershipTransfer {
                new_owner: OTHER.into(),
                expiry: None
            })
            .0,
            Level::Red
        );
        assert_eq!(one(ContractCall::OwnershipRenounce).0, Level::Red);
        // An unread call is as severe as what it could be.
        assert_eq!(
            one(ContractCall::Unread {
                action: "increase_allowance".into()
            }),
            (Level::Red, vec!["contract_call_unread", "new_contract"])
        );
        assert_eq!(
            one(ContractCall::Unread {
                action: "transfer".into()
            }),
            (Level::Amber, vec!["contract_call_unread", "new_contract"])
        );
        assert_eq!(
            one(ContractCall::RoleTransfer {
                role: "minter".into(),
                new_owner: OTHER.into(),
                expiry: None
            })
            .0,
            Level::Red
        );
        assert_eq!(one(ContractCall::RoleRenounce { role: "creator".into() }).0, Level::Red);
        assert_eq!(
            one(ContractCall::WithdrawAddress { address: OTHER.into() }).0,
            Level::Red
        );
        assert_eq!(one(ContractCall::WithdrawAddress { address: ME.into() }).0, Level::Info);
        assert_eq!(
            one(ContractCall::Cw20Mint {
                recipient: OTHER.into(),
                amount: "5".into()
            })
            .0,
            Level::Amber
        );
        // A plain decrease is quiet; one that also sets when the rest ends is amber.
        let decrease = |expires: Option<&str>| {
            one(ContractCall::Cw20DecreaseAllowance {
                spender: OTHER.into(),
                amount: "1".into(),
                expires: expires.map(Into::into),
            })
        };
        assert_eq!(decrease(None), (Level::Info, vec!["allowance_decrease"]));
        let never = grade(&[exec(
            OTHER,
            ContractCall::Cw20DecreaseAllowance {
                spender: OTHER.into(),
                amount: "1".into(),
                expires: Some(r#"{"never":{}}"#.into()),
            },
        )]);
        assert_eq!(never.level, Level::Amber);
        assert!(
            never.findings[0]
                .message
                .ends_with("it can still spend it, with no end date."),
            "{}",
            never.findings[0].message
        );
    }

    /// A burn is money out: it counts toward what the request spends.
    #[test]
    fn a_burn_counts_as_spent() {
        let ctx = Context {
            balances: vec![(OTHER.into(), "4".into())].into_iter().collect(),
            ..Default::default()
        };
        let a = cosmos(
            &[exec(OTHER, ContractCall::Cw20Burn { amount: "5".into() })],
            ME,
            "",
            CosmosFee::default(),
            &ctx,
        );
        assert!(rules(&a).contains(&"more_than_balance"), "{:?}", rules(&a));
    }

    fn rules(a: &Assessment) -> Vec<&'static str> {
        a.findings.iter().map(|f| f.rule).collect()
    }

    #[test]
    fn plain_send_is_quiet() {
        let a = grade(&[Msg::BankSend {
            from: ME.into(),
            to: OTHER.into(),
            amount: vec![Coin::new("inj", "1").unwrap()],
        }]);
        assert_eq!((a.level, a.findings.len()), (Level::Info, 0));
    }

    #[test]
    fn grants_are_red_and_need_typing() {
        let a = grade(&[Msg::AuthzGrant {
            granter: ME.into(),
            grantee: OTHER.into(),
            authorization: Authorization::Generic {
                msg_type_url: MSG_SEND.into(),
            },
            expiration: None,
        }]);
        assert_eq!((a.level, a.confirm), (Level::Red, Some("GRANT")));
        assert_eq!(
            a.findings[0].message,
            "inj1d7…z8h8 could send ALL your tokens, with no end date."
        );

        let a = grade(&[Msg::FeeGrant {
            granter: ME.into(),
            grantee: OTHER.into(),
            allowance: Allowance::Basic {
                spend_limit: vec![],
                expiration: Some(1_794_096_000),
            },
        }]);
        assert_eq!(a.confirm, Some("GRANT"));
        assert_eq!(
            a.findings[0].message,
            "inj1d7…z8h8 could spend your tokens on fees with no limit, until 2026-11-08."
        );
    }

    #[test]
    fn a_rescue_to_your_own_addresses_is_named_not_red() {
        let ctx = |rescue: bool| Context {
            address_book: vec![crate::Contact {
                address: OTHER.into(),
                name: if rescue { String::new() } else { "Vault".into() },
                mine: !rescue,
                rescue,
                ..Default::default()
            }],
            ..Default::default()
        };
        let msgs = [
            Msg::SetWithdrawAddress {
                delegator: ME.into(),
                withdraw_address: OTHER.into(),
            },
            Msg::TransferDelegation {
                delegator: ME.into(),
                validator: "injvaloper1qyqszqgpqyqszqgpqyqszqgpqyqszqgp0url7q".into(),
                receiver: OTHER.into(),
                amount: Coin::new("inj", "5").unwrap(),
            },
        ];
        let a = cosmos(&msgs, ME, "", CosmosFee::default(), &ctx(true));
        assert_eq!(a.level, Level::Info);
        let rules: Vec<_> = a.findings.iter().map(|f| f.rule).collect();
        assert_eq!(rules, ["withdraw_address_own", "transfer_stake_own"]);
        assert_eq!(
            a.findings[0].message,
            "Your staking rewards go to your rescue address from now on."
        );
        // Gas for your own account: said, amber, no word to type.
        let g = cosmos(
            &[Msg::FeeGrant {
                granter: ME.into(),
                grantee: OTHER.into(),
                allowance: Allowance::Basic {
                    spend_limit: vec![Coin::new("inj", "500000000000000000").unwrap()],
                    expiration: None,
                },
            }],
            ME,
            "",
            CosmosFee::default(),
            &ctx(false),
        );
        assert_eq!(
            (g.level, g.confirm, g.findings[0].rule),
            (Level::Amber, None, "fee_grant_own")
        );
        assert!(
            g.findings[0]
                .message
                .starts_with("Lets your account Vault pay its fees from this account"),
            "{}",
            g.findings[0].message
        );
        // Anyone else: still red.
        assert_eq!(grade(&msgs[..1]).level, Level::Red);
    }

    #[test]
    fn handing_over_control_is_red() {
        for m in [
            Msg::SetWithdrawAddress {
                delegator: ME.into(),
                withdraw_address: OTHER.into(),
            },
            Msg::TokenfactoryChangeAdmin {
                type_url: "/injective.tokenfactory.v1beta1.MsgChangeAdmin".into(),
                sender: ME.into(),
                denom: format!("factory/{ME}/x"),
                new_admin: String::new(),
            },
            Msg::WasmUpdateAdmin {
                sender: ME.into(),
                contract: OTHER.into(),
                new_admin: OTHER.into(),
            },
            Msg::WasmClearAdmin {
                sender: ME.into(),
                contract: OTHER.into(),
            },
        ] {
            assert_eq!(grade(std::slice::from_ref(&m)).level, Level::Red, "{m:?}");
        }
        // Run-6: the denom's admin kept as the signer's own address, exactly as the sender
        // writes it, is no change; the same address in capitals the module can't match, so
        // it gives control up.
        let admin = |new_admin: String| Msg::TokenfactoryChangeAdmin {
            type_url: "/injective.tokenfactory.v1beta1.MsgChangeAdmin".into(),
            sender: ME.into(),
            denom: format!("factory/{ME}/x"),
            new_admin,
        };
        assert_ne!(grade(&[admin(ME.into())]).level, Level::Red);
        let upper = grade(&[admin(ME.to_uppercase())]);
        assert_eq!(upper.level, Level::Red);
        assert!(
            upper
                .findings
                .iter()
                .any(|f| f.rule == "denom_admin" && f.message.contains("for good"))
        );
        // Pointing rewards back at yourself is fine.
        let a = grade(&[Msg::SetWithdrawAddress {
            delegator: ME.into(),
            withdraw_address: ME.into(),
        }]);
        assert_eq!(a.level, Level::Info);
    }

    #[test]
    fn staking_keeps_the_coins_yours() {
        const VAL: &str = "injvaloper1qqqsyqcyq5rqwzqfpg9scrgwpugpzysn4kx8jx";
        let inj = |a: &str| Coin::new("inj", a).unwrap();
        // Staking all you hold is normal: no "most of your balance".
        let ctx = Context {
            balances: [("inj".to_owned(), "10".to_owned())].into(),
            ..Context::default()
        };
        let all = cosmos(
            &[Msg::Delegate {
                delegator: ME.into(),
                validator: VAL.into(),
                amount: inj("10"),
            }],
            ME,
            "",
            CosmosFee::default(),
            &ctx,
        );
        assert_eq!((all.level, rules(&all)), (Level::Info, vec!["stake"]));
        let a = grade(&[
            Msg::Undelegate {
                delegator: ME.into(),
                validator: VAL.into(),
                amount: inj("5"),
            },
            Msg::Redelegate {
                delegator: ME.into(),
                from_validator: VAL.into(),
                to_validator: VAL.into(),
                amount: inj("5"),
            },
            Msg::WithdrawRewards {
                delegator: ME.into(),
                validator: VAL.into(),
            },
        ]);
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["unstake"]));
        // Giving your stake to someone else is red; to yourself, nothing to say.
        let give = |receiver: &str| {
            grade(&[Msg::TransferDelegation {
                delegator: ME.into(),
                validator: VAL.into(),
                receiver: receiver.into(),
                amount: inj("5"),
            }])
        };
        assert_eq!(
            (give(OTHER).level, rules(&give(OTHER))),
            (Level::Red, vec!["transfer_stake"])
        );
        assert!(rules(&give(ME)).is_empty());
    }

    #[test]
    fn a_vote_is_info() {
        let vote = |voter: &str| {
            grade(&[Msg::Vote {
                voter: voter.into(),
                proposal_id: 713,
                option: choice_wallet_cosmos::gov::VoteOption::NoWithVeto,
                metadata: String::new(),
                v1: false,
            }])
        };
        let a = vote(ME);
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["vote"]));
        assert_eq!(a.findings[0].params["option"], "no_with_veto");
    }

    #[test]
    fn unknown_messages_are_red_even_inside_exec() {
        let unknown = Msg::Unknown {
            type_url: "/cosmos.gov.v1beta1.MsgDeposit".into(),
            value: vec![],
        };
        let a = grade(&[Msg::AuthzExec {
            grantee: ME.into(),
            msgs: vec![unknown],
        }]);
        assert_eq!(a.level, Level::Red);
        assert_eq!(rules(&a), ["unknown_message", "authz_exec"]);
    }

    #[test]
    fn cw20_send_notes_unknown_contracts_only() {
        let send = Msg::ExecuteContract {
            sender: ME.into(),
            contract: OTHER.into(),
            funds: vec![],
            compat: false,
            json: String::new(),
            call: ContractCall::Cw20Send {
                contract: ADAPTER.into(),
                amount: "5".into(),
                msg: String::new(),
            },
        };
        assert_eq!(rules(&grade(std::slice::from_ref(&send))), ["cw20_send"]);
        let ctx = Context {
            known_contracts: vec![ADAPTER.into()],
            balances: [(OTHER.to_owned(), "5".to_owned())].into(),
            ..Default::default()
        };
        let a = cosmos(&[send], ME, "", CosmosFee::default(), &ctx);
        // No note about the contract; spending the whole balance is still said.
        assert!(!rules(&a).contains(&"cw20_send"), "{:?}", rules(&a));
    }

    #[test]
    fn cw20_allowances() {
        let call = |amount: &str| Msg::ExecuteContract {
            sender: ME.into(),
            contract: OTHER.into(),
            funds: vec![],
            compat: false,
            json: String::new(),
            call: ContractCall::Cw20IncreaseAllowance {
                spender: ME.into(),
                amount: amount.into(),
                expires: None,
            },
        };
        assert_eq!(
            rules(&grade(&[call("340282366920938463463374607431768211455")])),
            ["unlimited_allowance"]
        );
        assert_eq!(grade(&[call("5")]).level, Level::Amber);
        let ctx = Context {
            balances: [(OTHER.to_owned(), "4".to_owned())].into(),
            ..Default::default()
        };
        let a = cosmos(&[call("5")], ME, "", CosmosFee::default(), &ctx);
        assert_eq!(rules(&a), ["allowance_over_balance"]);
    }

    /// cw_serde 2 ignores fields a message doesn't define: an extra field keeps the call's
    /// own grade, and is named.
    #[test]
    fn extra_fields_keep_the_grade_and_are_named() {
        let signed = |json: &str| Msg::ExecuteContract {
            sender: ME.into(),
            contract: OTHER.into(),
            funds: vec![],
            compat: false,
            json: json.into(),
            call: choice_wallet_cosmos::cosmwasm::parse(json.as_bytes()).unwrap(),
        };
        let a = grade(&[signed(&format!(
            r#"{{"increase_allowance":{{"spender":"{ME}","amount":"340282366920938463463374607431768211455","memo":"x"}}}}"#
        ))]);
        assert_eq!(a.level, Level::Red);
        assert_eq!(rules(&a), ["unlimited_allowance", "contract_call_extra_fields"]);
        let extra = a
            .findings
            .iter()
            .find(|f| f.rule == "contract_call_extra_fields")
            .unwrap();
        assert_eq!(
            extra.message,
            "Carries fields standard tokens ignore (increase_allowance.memo); this contract might not."
        );
        let many = grade(&[signed(
            r#"{"update_ownership":{"transfer_ownership":{"new_owner":"inj1o","a":1,"b":1,"c":1,"d":1}}}"#,
        )]);
        assert_eq!(many.level, Level::Red);
        let extra = many
            .findings
            .iter()
            .find(|f| f.rule == "contract_call_extra_fields")
            .unwrap();
        assert!(extra.message.contains(", 1 more)"), "{}", extra.message);
        // Redeeming to someone else is said whatever else the message carries.
        let other = grade(&[signed(&format!(
            r#"{{"redeem_and_transfer":{{"recipient":"{OTHER}","x":1}}}}"#
        ))]);
        assert!(rules(&other).contains(&"redeem_to_other"), "{:?}", rules(&other));
        // What the wallet itself writes carries nothing extra.
        let plain = grade(&[signed(
            &String::from_utf8(choice_wallet_cosmos::cosmwasm::transfer(OTHER, "5")).unwrap(),
        )]);
        assert!(!rules(&plain).contains(&"contract_call_extra_fields"));
    }

    #[test]
    fn balance_and_site_rules_use_the_context() {
        let ctx = Context {
            origin: Some("https://example.org".into()),
            balances: [("inj".to_owned(), "100".to_owned())].into(),
            symbols: [("inj".to_owned(), "INJ".to_owned())].into(),
            ..Default::default()
        };
        let fee = [Coin::new("inj", "10").unwrap()];
        let send = Msg::BankSend {
            from: ME.into(),
            to: OTHER.into(),
            amount: vec![Coin::new("inj", "45").unwrap()],
        };
        // 45 sent plus a 10 fee is more than half.
        let a = cosmos(
            std::slice::from_ref(&send),
            ME,
            "",
            CosmosFee {
                amount: &fee,
                ..Default::default()
            },
            &ctx,
        );
        assert_eq!(rules(&a), ["site_new", "most_of_balance"]);
        // Messages name tokens by the host's symbols.
        assert_eq!(a.findings[1].message, "Sends more than half of this account's INJ.");
        // A fee grant pays the fee, so only the send counts.
        let a = cosmos(
            &[send],
            ME,
            "",
            CosmosFee {
                amount: &fee,
                granter: Some(OTHER),
                payer: None,
            },
            &Context {
                origin_known: true,
                ..ctx
            },
        );
        assert_eq!(rules(&a), ["fee_grant_used"]);
        let blocked = Context {
            origin: Some("https://bad.example".into()),
            origin_blocked: true,
            ..Default::default()
        };
        assert_eq!(
            cosmos(&[], ME, "", CosmosFee::default(), &blocked).level,
            Level::Blocked
        );
    }
}
