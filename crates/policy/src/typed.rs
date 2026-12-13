//! Rules for EIP-712 typed data (`eth_signTypedData_v4`). Off-chain signatures are how most
//! EVM drains happen: a Permit or Permit2 signature hands over tokens without a transaction
//! the user ever sees.

use choice_wallet_core::EthAddress;
use choice_wallet_evm::eip712::TypedData;
use choice_wallet_injective::chain::NETWORKS;
use choice_wallet_injective::eip712::Web3Tx;
use choice_wallet_injective::talis;
use serde_json::{Value, json};

use crate::amounts::{UNLIMITED, parse};
use crate::cosmos::{CosmosFee, cosmos};
use crate::text::{clip, short};
use crate::{Assessment, Context, Finding, Level, finding, site};
use choice_wallet_evm::U256;

const PERMIT2_TYPES: &[&str] = &[
    "PermitSingle",
    "PermitBatch",
    "PermitTransferFrom",
    "PermitBatchTransferFrom",
    "PermitWitnessTransferFrom",
    "PermitBatchWitnessTransferFrom",
];

/// Grade typed data. `injective_tx` is the decoded transaction when the typed data is an
/// Injective EIP-712 v2 transaction; then the Cosmos rules apply to its messages.
pub fn typed_data(td: &TypedData, injective_tx: Option<&Web3Tx>, signer: &EthAddress, ctx: &Context) -> Assessment {
    if let Some(tx) = injective_tx {
        let fee = CosmosFee {
            amount: &tx.fee.amount,
            granter: None,
            payer: tx.fee.payer.as_deref(),
        };
        return cosmos(&tx.messages, &signer.to_inj(), &tx.memo, fee, ctx);
    }
    let mut out = site(ctx);
    let app = td.domain().get("name").and_then(Value::as_str).unwrap_or("");
    if app == "Seaport" && td.primary_type() == "OrderComponents" {
        // Choice's CL position manager on the chain signed for: a position offered there is
        // a position whatever item type names it (run-9).
        let manager = td
            .chain_id()
            .and_then(|c| c.to_u64())
            .and_then(|id| NETWORKS.iter().find(|n| n.evm_chain_id == id))
            .and_then(|n| n.choice.cl_position_manager());
        out.extend(seaport_order(td.message(), signer, ctx, on_talis(td), manager));
    } else {
        out.push(rule(td, signer));
    }
    // A domain without a chainId binds the signature to no chain: it is good on every chain
    // where the verifying contract (or a copy at the same address) accepts it.
    if td.chain_id().is_none() {
        out.push(finding(
            "no_chain_id",
            Level::Amber,
            "This signature names no chain, so it is valid on every chain, not only this one.".into(),
            json!({}),
        ));
    }
    Assessment::from(out)
}

/// A listing on Talis: an order for Seaport 1.6 on an Injective network's EVM chain that names
/// that network's Talis zone. Named only; what it gives and gets is graded as any order.
fn on_talis(td: &TypedData) -> bool {
    let addr = |v: Option<&Value>| v.and_then(Value::as_str).and_then(|s| EthAddress::parse_hex(s).ok());
    let Some(chain) = td.chain_id().and_then(|c| c.to_u64()) else {
        return false;
    };
    let zone = addr(td.message().get("zone"));
    // Only an order the zone must approve (FULL_RESTRICTED or PARTIAL_RESTRICTED) is Talis's.
    let restricted = td
        .message()
        .get("orderType")
        .and_then(parse)
        .and_then(|t| t.to_u64())
        .is_some_and(|t| t == 2 || t == 3);
    restricted
        && addr(td.domain().get("verifyingContract")) == Some(talis::seaport())
        && NETWORKS
            .iter()
            .any(|n| n.evm_chain_id == chain && zone == Some(n.talis.zone()))
}

/// A Seaport order (OpenSea's protocol, which Talis runs on Injective EVM), read item by item:
/// what the signer gives (`offer`), what comes back to them, and what goes to others
/// (`consideration`). Signing one lets anyone fulfil it until it ends, so it is never below
/// Amber; it is Red when the signer's items leave and nothing comes back to them (how a fake
/// "listing" drains a wallet), or when it gives away any NFT of a collection (criteria).
fn seaport_order(
    msg: &Value,
    signer: &EthAddress,
    ctx: &Context,
    talis: bool,
    position_manager: Option<EthAddress>,
) -> Vec<Finding> {
    let unreadable = || {
        vec![finding(
            "marketplace_listing",
            Level::Red,
            "Signs a Seaport order the wallet can't read. Check every item and price.".into(),
            json!({}),
        )]
    };
    let (Some(offer), Some(consideration)) = (
        msg.get("offer").and_then(Value::as_array),
        msg.get("consideration").and_then(Value::as_array),
    ) else {
        return unreadable();
    };
    let me = signer.to_checksum_hex().to_lowercase();
    let coin = ctx.symbols.get("native").map_or("coin", String::as_str);
    let Some(gives) = offer
        .iter()
        .map(|i| SeaportItem::read(i, false).map(|g| g.into_listed_token(ctx)))
        .collect::<Option<Vec<_>>>()
    else {
        return unreadable();
    };
    let Some(wants) = consideration
        .iter()
        .map(|i| SeaportItem::read(i, true))
        .collect::<Option<Vec<_>>>()
    else {
        return unreadable();
    };
    let mut out = Vec::new();
    if text(msg, "offerer").is_some_and(|o| o.to_lowercase() != me) {
        out.push(finding(
            "seaport_other_offerer",
            Level::Amber,
            format!(
                "The order is for {}, not this account.",
                short(text(msg, "offerer").unwrap_or(""))
            ),
            json!({ "offerer": msg.get("offerer") }),
        ));
    }
    let back: Vec<&SeaportItem> = wants
        .iter()
        .filter(|w| w.recipient.as_deref() == Some(me.as_str()))
        .collect();
    let others: Vec<&SeaportItem> = wants
        .iter()
        .filter(|w| w.recipient.as_deref() != Some(me.as_str()))
        .collect();
    let list = |xs: &[&SeaportItem]| xs.iter().map(|x| x.describe(coin, ctx)).collect::<Vec<_>>().join(", ");
    let give_text = list(&gives.iter().collect::<Vec<_>>());
    let params = json!({
        "talis": talis,
        "gives": gives.iter().map(|g| g.describe(coin, ctx)).collect::<Vec<_>>(),
        "you_get": back.iter().map(|g| g.describe(coin, ctx)).collect::<Vec<_>>(),
        "others_get": others.iter().map(|g| json!({ "item": g.describe(coin, ctx), "to": g.recipient })).collect::<Vec<_>>(),
    });
    // A position at Choice's CL position manager carries all its liquidity and fees, which the
    // wallet can't weigh against what comes back: red, as giving it away is (run-8), whatever
    // item type the order gives it (run-9). Typed as an ERC20, Seaport's transferFrom moves the
    // position whose ID is the amount.
    let manager = position_manager.map(|m| m.to_checksum_hex().to_lowercase());
    if let Some(p) = gives.iter().find(|g| manager.as_deref() == Some(g.token.as_str())) {
        let which = if p.criteria {
            "any position in Choice's pools the buyer picks".to_owned()
        } else {
            format!(
                "position #{} in Choice's pools",
                if p.kind == 1 { p.amount } else { p.id }
            )
        };
        out.push(finding(
            "position_give",
            Level::Red,
            format!("Offers {which}, with all its liquidity and fees: the wallet can't weigh a position against what comes back."),
            json!({ "collection": manager, "kind": p.kind }),
        ));
    }
    // An ERC-721 collection given as an ERC20 (item type 1): Seaport's ERC20 transfer calls its
    // transferFrom(from, to, amount), which moves the NFT whose ID is the amount, and a partly
    // filled order moves another for each fill (run-10). No marketplace names an NFT so.
    if let Some(n) = gives
        .iter()
        .find(|g| g.kind == 1 && manager.as_deref() != Some(g.token.as_str()) && ctx.nft_collections.contains(&g.token))
    {
        let partial = msg
            .get("orderType")
            .and_then(parse)
            .and_then(|t| t.to_u64())
            .is_some_and(|t| t == 1 || t == 3);
        out.push(finding(
            "seaport_nft_as_token",
            Level::Red,
            format!(
                "Offers NFT #{} of collection {} named as a token amount{}.",
                n.amount,
                short(&n.token),
                if partial {
                    ", and others of it as the order is partly filled"
                } else {
                    ""
                }
            ),
            json!({ "collection": n.token, "token_id": n.amount.to_string(), "partial": partial }),
        ));
    }
    if let Some(c) = gives.iter().find(|g| g.criteria) {
        out.push(finding(
            "seaport_criteria",
            Level::Red,
            format!(
                "Gives any NFT of collection {} the buyer picks, not one named NFT.",
                short(&c.token)
            ),
            params.clone(),
        ));
    }
    // What comes back counts only when the wallet can name it as a price: the chain's coin, or
    // an ERC20 the host lists (named in `symbols` by its address), in a non-zero amount no less
    // than what others get of the same token. An NFT, a criteria item or an unlisted token is
    // anyone's to mint, and a sliver beside the fees is not a price (run-4).
    let to_others = |p: &SeaportItem| {
        others
            .iter()
            .filter(|o| o.kind == p.kind && o.token == p.token)
            .fold(U256::ZERO, |s, o| s.checked_add(&o.amount).unwrap_or(U256::MAX))
    };
    // Nor is dust (run-5): at most a millionth of one token whatever it's worth (1 wei, one
    // base unit), or less than the host's price floor (a dollar's worth) where it has one.
    let dust = |p: &SeaportItem| {
        let (key, decimals) = if p.kind == 0 {
            ("native", 18)
        } else {
            (p.token.as_str(), ctx.decimals.get(&p.token).copied().unwrap_or(0))
        };
        let millionth = U256::from_u128(10u128.pow(u32::from(decimals.saturating_sub(6).min(38))));
        let floor = ctx
            .price_floors
            .get(key)
            .and_then(|f| U256::from_dec_str(f).ok())
            .unwrap_or(U256::ZERO);
        p.amount <= millionth || p.amount < floor
    };
    let zero = format!("0x{}", "0".repeat(40));
    let counts = |p: &&SeaportItem| {
        !p.amount.is_zero()
            && match p.kind {
                0 => p.token == zero,
                1 => ctx.symbols.contains_key(&p.token),
                _ => false,
            }
            && p.amount >= to_others(p)
            && !dust(p)
    };
    let paid = back.iter().any(counts);
    if !gives.is_empty() && !paid {
        let got = if back.is_empty() {
            String::new()
        } else {
            format!(" ({} isn't a price the wallet can count)", list(&back))
        };
        out.push(finding(
            "seaport_nothing_back",
            Level::Red,
            format!("Gives {give_text}, and nothing of value comes back to you{got}."),
            params,
        ));
        return out;
    }
    // What is given and what comes back are weighed as a simulated transaction's are (run-6:
    // a sliver of a priced token back for a lot given was amber here, red as a transaction).
    // What is given counts on its priced part: something unpriced given (an NFT, an unlisted
    // token) can only add to the loss, so it never cancels the weighing, else one unit of a
    // token without a price added to the offer keeps a drain amber (run-7). What comes back
    // counts only as the price the wallet can name above: an NFT or an unlisted token back is
    // worth nothing, and a listed token it has no price for means it can't weigh the order.
    // An NFT has no price, so a plain listing (an NFT for coins) isn't weighed.
    let usd = |i: &SeaportItem| {
        let key = if i.kind == 0 { "native" } else { i.token.as_str() };
        (i.kind <= 1)
            .then(|| ctx.price_floors.get(key).and_then(|f| f.parse::<f64>().ok()))
            .flatten()
            .filter(|f| *f > 0.0)
            .map(|f| i.amount.to_string().parse::<f64>().unwrap_or(f64::MAX) / f)
    };
    let worth = |xs: &mut dyn Iterator<Item = &SeaportItem>| {
        let (mut total, mut unpriced) = (0.0, false);
        for i in xs {
            match usd(i) {
                Some(d) => total += d,
                None => unpriced = true,
            }
        }
        (total, unpriced)
    };
    let (out_usd, out_unpriced) = worth(&mut gives.iter());
    let (in_usd, in_unpriced) = worth(&mut back.iter().copied().filter(|p| counts(p)));
    if out_usd > 0.0 && !in_unpriced {
        let lost_bps = ((out_usd - in_usd) / out_usd * 10_000.0).round() as i64;
        if lost_bps >= crate::swap::LOST_WARN_BPS {
            out.push(finding(
                "seaport_value_lost",
                if lost_bps >= crate::swap::LOST_RED_BPS {
                    Level::Red
                } else {
                    Level::Amber
                },
                format!(
                    "Gives about ${}{} for about ${} back. You would lose about {}% of it.",
                    crate::evm::usd(out_usd),
                    if out_unpriced {
                        ", and more the wallet can't price,"
                    } else {
                        ""
                    },
                    crate::evm::usd(in_usd),
                    lost_bps / 100
                ),
                json!({ "out_usd": out_usd, "in_usd": in_usd, "lost_bps": lost_bps }),
            ));
        }
    }
    let fees = if others.is_empty() {
        String::new()
    } else {
        format!(" Others get {}.", list(&others))
    };
    out.push(finding(
        "marketplace_order",
        Level::Amber,
        format!(
            "{} {give_text} for {} to you.{fees} Anyone can take it until it ends.",
            if talis { "On Talis: offers" } else { "Offers" },
            list(&back)
        ),
        params,
    ));
    out
}

/// One Seaport offer or consideration item.
struct SeaportItem {
    /// 0 coin, 1 ERC20, 2 ERC721, 3 ERC1155; 4 and 5 are those NFTs by criteria (any of a set).
    kind: u8,
    token: String,
    id: U256,
    /// The larger of the start and end amounts for what is given, the smaller for what is
    /// received (a Dutch auction moves between them).
    amount: U256,
    recipient: Option<String>,
    criteria: bool,
}

impl SeaportItem {
    fn read(v: &Value, consideration: bool) -> Option<Self> {
        let kind = u8::try_from(parse(v.get("itemType")?)?.to_u64()?)
            .ok()
            .filter(|k| *k <= 5)?;
        let token = text(v, "token")?.to_lowercase();
        let id = parse(v.get("identifierOrCriteria")?)?;
        let (start, end) = (parse(v.get("startAmount")?)?, parse(v.get("endAmount")?)?);
        let amount = if consideration { start.min(end) } else { start.max(end) };
        let recipient = if consideration {
            Some(text(v, "recipient")?.to_lowercase())
        } else {
            None
        };
        Some(Self {
            kind,
            token,
            id,
            amount,
            recipient,
            criteria: kind >= 4,
        })
    }

    /// What is given as an ERC721 at a token the host lists as an ERC20 is that ERC20: Seaport
    /// moves an ERC721 with `transferFrom(from, to, id)`, ERC20's selector too, so the "id" is
    /// an amount of it, as far as the allowance reaches. Weighed as such, not as an unpriced
    /// NFT (run-8 NV7: it skipped the weighing that makes its ERC20 twin red).
    fn into_listed_token(self, ctx: &Context) -> Self {
        if self.kind == 2 && ctx.symbols.contains_key(&self.token) {
            Self {
                kind: 1,
                amount: self.id,
                ..self
            }
        } else {
            self
        }
    }

    fn describe(&self, coin: &str, ctx: &Context) -> String {
        match self.kind {
            0 => format!("{} {coin}", crate::evm::coin_units(&self.amount)),
            1 if ctx.nft_collections.contains(&self.token) => format!("NFT #{} of {}", self.amount, short(&self.token)),
            1 => match ctx.symbols.get(&self.token) {
                Some(symbol) => match ctx.decimals.get(&self.token) {
                    Some(d) => format!(
                        "{} {symbol} ({})",
                        crate::evm::units(&self.amount, *d),
                        short(&self.token)
                    ),
                    None => format!("{} base units of {symbol} ({})", self.amount, short(&self.token)),
                },
                None => format!("{} base units of unlisted token {}", self.amount, short(&self.token)),
            },
            2 => format!("NFT #{} of {}", self.id, short(&self.token)),
            3 => format!("{} of NFT #{} of {}", self.amount, self.id, short(&self.token)),
            _ => format!("any NFT of {}", short(&self.token)),
        }
    }
}

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn rule(td: &TypedData, signer: &EthAddress) -> Finding {
    let domain = td.domain();
    // The site names the app: at most 40 characters of it go in the sentence.
    let app = clip(domain.get("name").and_then(Value::as_str).unwrap_or(""), 40);
    let app = app.as_str();
    let msg = td.message();
    let primary = td.primary_type();
    let contract = domain.get("verifyingContract").and_then(Value::as_str);

    if app == "Permit2" && PERMIT2_TYPES.contains(&primary) {
        let spender = text(msg, "spender").unwrap_or("someone");
        return finding(
            "permit2_signature",
            Level::Red,
            format!("{} could spend your tokens through Permit2.", short(spender)),
            json!({ "spender": spender, "primary_type": primary, "permit2": contract }),
        );
    }
    if primary == "Permit"
        && let Some(spender) = text(msg, "spender")
    {
        let s = short(spender);
        let params =
            json!({ "token": contract, "spender": spender, "value": msg.get("value"), "allowed": msg.get("allowed") });
        // DAI-style permits grant `allowed: true` with no amount.
        let unlimited = msg.get("allowed") == Some(&Value::Bool(true))
            || msg.get("value").and_then(parse).is_some_and(|v| v >= UNLIMITED);
        return if unlimited {
            finding(
                "unlimited_permit",
                Level::Red,
                format!("{s} could take ALL of this token, without a transaction from you."),
                params,
            )
        } else {
            finding(
                "permit",
                Level::Red,
                format!("{s} could spend this token up to the amount shown, without a transaction from you."),
                params,
            )
        };
    }
    // EIP-3009 (USDC's own): a signed transfer anyone can submit.
    if primary == "TransferWithAuthorization" || primary == "ReceiveWithAuthorization" {
        let to = text(msg, "to").unwrap_or("someone");
        return finding(
            "token_authorization",
            Level::Red,
            format!(
                "{} could take the amount shown of this token, without a transaction from you.",
                short(to)
            ),
            json!({ "token": contract, "from": msg.get("from"), "to": to, "value": msg.get("value") }),
        );
    }
    // ERC-2771 forwarders: a call someone else sends as you, which the wallet doesn't read.
    if primary == "ForwardRequest" {
        let to = text(msg, "to").unwrap_or("a contract");
        return finding(
            "forward_request",
            Level::Red,
            format!(
                "Signs a call to {} that anyone can send as you. The wallet can't read what it does.",
                short(to)
            ),
            json!({ "forwarder": contract, "to": to }),
        );
    }
    if app == "Seaport" && (primary == "OrderComponents" || primary == "BulkOrder") {
        return finding(
            "marketplace_listing",
            Level::Red,
            "Lists your NFTs or tokens for sale. Check every item and price.".into(),
            json!({ "marketplace": contract }),
        );
    }
    // A Safe's message (its fallback handler's `SafeMessage(bytes message)`): once enough
    // owners sign one, the Safe answers EIP-1271 for it as its own signature, so a site can
    // wrap anything the Safe can sign (a Permit2 permit or a Seaport order for what it holds)
    // as the hash inside. The Safe hashes this exact type, so its name is the one it checks.
    // Red unless the message is text, which is quoted; 32 bytes are a hash whatever they
    // decode as, as for personal_sign (run-10 NV3).
    if primary == "SafeMessage" {
        let safe = contract.map_or_else(|| "a Safe".to_owned(), |c| format!("the Safe at {}", short(c)));
        let inner = text(msg, "message")
            .and_then(|m| m.strip_prefix("0x"))
            .and_then(|h| choice_wallet_core::hexutil::decode(h).ok());
        let words = inner
            .as_deref()
            .filter(|b| b.len() != 32)
            .and_then(crate::message::as_text)
            .map(|t| t.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|t| !t.is_empty());
        return match words {
            Some(t) => finding(
                "safe_message",
                Level::Amber,
                format!(
                    "Signs this text as {safe}: \"{}\". Once enough owners sign, the Safe has signed it.",
                    clip(&t, 80)
                ),
                json!({ "safe": contract, "bytes": inner.as_ref().map(Vec::len) }),
            ),
            None => finding(
                "safe_message",
                Level::Red,
                format!(
                    "Signs a message as {safe}. Once enough owners sign, the Safe has approved it. The wallet can't read what it allows."
                ),
                json!({ "safe": contract, "bytes": inner.as_ref().map(Vec::len) }),
            ),
        };
    }
    // Run-4: more that moves assets once anyone submits it. A Safe transaction is a call
    // from the Safe; a Polygon-style meta-transaction is a call as the signer.
    if primary == "SafeTx" {
        let to = text(msg, "to").unwrap_or("a contract");
        return finding(
            "safe_transaction",
            Level::Red,
            format!(
                "Signs a Safe transaction that calls {}. The wallet can't read what it does.",
                short(to)
            ),
            json!({ "safe": contract, "to": to }),
        );
    }
    if primary == "MetaTransaction" && msg.get("functionSignature").is_some() {
        let to = contract.unwrap_or("a contract");
        return finding(
            "forward_request",
            Level::Red,
            format!(
                "Signs a call to {} that anyone can send as you. The wallet can't read what it does.",
                short(to)
            ),
            json!({ "forwarder": contract, "to": to }),
        );
    }
    // Aave's credit delegation: the delegatee borrows, and the debt is the signer's. Its own
    // rule: unlike `approveDelegation`, nothing on chain shows it until it is used (run-7).
    if primary == "DelegationWithSig"
        && let Some(delegatee) = text(msg, "delegatee")
    {
        return finding(
            "credit_delegation_signed",
            Level::Red,
            format!(
                "{} could borrow up to the amount shown, and the debt would be yours.",
                short(delegatee)
            ),
            json!({ "debt_token": contract, "delegatee": delegatee, "value": msg.get("value") }),
        );
    }
    // An order (CoW, 1inch) whose receiver is someone else: what it buys goes to them. A
    // zero receiver means the signer.
    if primary == "Order"
        && let Some(receiver) = text(msg, "receiver").and_then(|r| EthAddress::parse_hex(r).ok())
        && receiver != EthAddress::from_bytes([0; 20])
        && receiver != *signer
    {
        let to = receiver.to_checksum_hex();
        return finding(
            "order_receiver_other",
            Level::Red,
            format!("Signs an order that sends what it buys to {}, not to you.", short(&to)),
            json!({ "receiver": to, "contract": contract }),
        );
    }
    // An operator permit (ERC721Permit's PermitForAll, as Infinity's and v4's position managers
    // take, Choice's CL manager among them, or any shape that names an operator and approves
    // it): setApprovalForAll's authority, which is red, given without a transaction (run-8).
    // Read by its fields, not only its name; taking one back stays the default.
    if let Some(operator) = text(msg, "operator")
        && (primary == "PermitForAll" || msg.get("approved").is_some())
        && !matches!(msg.get("approved"), Some(Value::Bool(false)))
        && !matches!(msg.get("approved").and_then(Value::as_str), Some("false" | "0"))
    {
        return finding(
            "operator_permit",
            Level::Red,
            format!(
                "{} could take ALL your NFTs or tokens at {}, without a transaction from you.",
                short(operator),
                contract.map_or_else(|| "this contract".to_owned(), short)
            ),
            json!({ "operator": operator, "contract": contract, "primary_type": primary }),
        );
    }
    // Anything else: the wallet can't tell what the contract that checks it may do with it,
    // so it's never shown as safe (run-4).
    finding(
        "typed_data",
        Level::Amber,
        if app.is_empty() {
            "Signs a structured message the wallet can't read.".into()
        } else {
            format!("Signs a structured message for {app}. The wallet can't read it.")
        },
        json!({ "app": app, "primary_type": primary, "contract": contract }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn td(domain: Value, primary: &str, types: Value, message: Value) -> TypedData {
        let mut fields = vec![json!({ "name": "name", "type": "string" })];
        if domain.get("chainId").is_some() {
            fields.push(json!({ "name": "chainId", "type": "uint256" }));
        }
        fields.push(json!({ "name": "verifyingContract", "type": "address" }));
        let mut all = json!({ "EIP712Domain": fields });
        all.as_object_mut().unwrap().extend(types.as_object().unwrap().clone());
        TypedData::parse(
            &json!({ "types": all, "primaryType": primary, "domain": domain, "message": message }).to_string(),
        )
        .unwrap()
    }

    /// Run-3: EIP-3009 authorizations, forwarder requests and Seaport bulk orders move
    /// assets once anyone submits them.
    #[test]
    fn asset_moving_types_are_red() {
        let domain = json!({ "name": "USD Coin", "verifyingContract": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" });
        let auth = json!({ "TransferWithAuthorization": [
            { "name": "from", "type": "address" }, { "name": "to", "type": "address" }, { "name": "value", "type": "uint256" },
            { "name": "validAfter", "type": "uint256" }, { "name": "validBefore", "type": "uint256" }, { "name": "nonce", "type": "bytes32" }
        ] });
        let msg = json!({ "from": "0x1111111111111111111111111111111111111111", "to": "0x2222222222222222222222222222222222222222", "value": "5", "validAfter": "0", "validBefore": "9999999999", "nonce": format!("0x{}", "00".repeat(32)) });
        let a = grade(&td(domain.clone(), "TransferWithAuthorization", auth, msg));
        assert_eq!(a.level, Level::Red);
        assert!(a.findings.iter().any(|f| f.rule == "token_authorization"));
        let fwd = json!({ "ForwardRequest": [
            { "name": "from", "type": "address" }, { "name": "to", "type": "address" }, { "name": "value", "type": "uint256" },
            { "name": "gas", "type": "uint256" }, { "name": "nonce", "type": "uint256" }, { "name": "data", "type": "bytes" }
        ] });
        let msg = json!({ "from": "0x1111111111111111111111111111111111111111", "to": "0x2222222222222222222222222222222222222222", "value": "0", "gas": "1", "nonce": "0", "data": "0x" });
        let a = grade(&td(
            json!({ "name": "MinimalForwarder", "verifyingContract": "0x3333333333333333333333333333333333333333" }),
            "ForwardRequest",
            fwd,
            msg,
        ));
        assert_eq!(a.level, Level::Red);
        assert!(a.findings.iter().any(|f| f.rule == "forward_request"));
    }

    /// Run-10 NV3: a Safe's message, in the domain and type its fallback handler hashes. Once
    /// enough owners sign it, the Safe has signed what is inside, a hash of a Permit2 permit
    /// for its tokens among others: red. Text inside is quoted, amber, but 32 bytes are a hash
    /// whatever they decode as.
    #[test]
    fn a_safe_message_is_the_safes_signature() {
        let safe_message = |message: &str| {
            TypedData::parse(
                &json!({
                    "types": {
                        "EIP712Domain": [{ "name": "chainId", "type": "uint256" }, { "name": "verifyingContract", "type": "address" }],
                        "SafeMessage": [{ "name": "message", "type": "bytes" }],
                    },
                    "primaryType": "SafeMessage",
                    "domain": { "chainId": 1776, "verifyingContract": TOKEN },
                    "message": { "message": message },
                })
                .to_string(),
            )
            .unwrap()
        };
        let one = |message: &str| {
            let a = grade(&safe_message(message));
            let f = a.findings.iter().find(|f| f.rule == "safe_message").cloned();
            (a.level, f.map(|f| f.message))
        };
        // A Permit2 permit's digest, or any hash: red, naming the Safe.
        let (level, message) = one(&format!("0x{}", "ab".repeat(32)));
        assert_eq!(level, Level::Red);
        assert!(message.unwrap().contains(&format!("the Safe at {}", short(TOKEN))));
        // 32 bytes that decode as text are still a hash.
        assert_eq!(
            one(&format!("0x{}", hex::encode("Sign in to example.org, nonce 42"))).0,
            Level::Red
        );
        // Bytes that aren't text, or none (bytes that aren't hex never parse).
        assert_eq!(one("0x00ff00ff00ff").0, Level::Red);
        assert_eq!(one("0x").0, Level::Red);
        // Text is quoted, on one line.
        let (level, message) = one(&format!("0x{}", hex::encode("I agree to the terms\nof example.org")));
        assert_eq!(level, Level::Amber);
        assert!(message.unwrap().contains("\"I agree to the terms of example.org\""));
    }

    /// Run-4: typed data outside the short list that still moves assets: a Safe transaction,
    /// a meta-transaction, Aave credit delegation, and an order paying someone else. And
    /// anything the rules don't know is amber, never info.
    #[test]
    fn more_asset_moving_types_and_an_amber_floor() {
        let dom = |name: &str| json!({ "name": name, "chainId": 1, "verifyingContract": TOKEN });
        let rules = |t: &TypedData| {
            let a = grade(t);
            (a.level, a.findings.iter().map(|f| f.rule).collect::<Vec<_>>())
        };
        let safe = td(
            dom("Safe"),
            "SafeTx",
            json!({ "SafeTx": [{ "name": "to", "type": "address" }, { "name": "data", "type": "bytes" }] }),
            json!({ "to": SPENDER, "data": "0x" }),
        );
        assert_eq!(rules(&safe), (Level::Red, vec!["safe_transaction"]));
        let meta = td(
            dom("Token"),
            "MetaTransaction",
            json!({ "MetaTransaction": [{ "name": "nonce", "type": "uint256" }, { "name": "from", "type": "address" }, { "name": "functionSignature", "type": "bytes" }] }),
            json!({ "nonce": "0", "from": SPENDER, "functionSignature": "0xa9059cbb" }),
        );
        assert_eq!(rules(&meta), (Level::Red, vec!["forward_request"]));
        let credit = td(
            dom("Aave variable debt"),
            "DelegationWithSig",
            json!({ "DelegationWithSig": [{ "name": "delegatee", "type": "address" }, { "name": "value", "type": "uint256" }] }),
            json!({ "delegatee": SPENDER, "value": "1000" }),
        );
        assert_eq!(rules(&credit), (Level::Red, vec!["credit_delegation_signed"]));
        let order = |receiver: &str| {
            td(
                dom("Gnosis Protocol"),
                "Order",
                json!({ "Order": [{ "name": "receiver", "type": "address" }, { "name": "sellAmount", "type": "uint256" }] }),
                json!({ "receiver": receiver, "sellAmount": "5" }),
            )
        };
        assert_eq!(rules(&order(SPENDER)), (Level::Red, vec!["order_receiver_other"]));
        // To the signer, or the zero address (the signer): the floor.
        assert_eq!(
            rules(&order("0x0101010101010101010101010101010101010101")),
            (Level::Amber, vec!["typed_data"])
        );
        assert_eq!(
            rules(&order("0x0000000000000000000000000000000000000000")),
            (Level::Amber, vec!["typed_data"])
        );
    }

    fn grade(t: &TypedData) -> Assessment {
        typed_data(t, None, &EthAddress::from_bytes([1; 20]), &Context::default())
    }

    const SPENDER: &str = "0x2222222222222222222222222222222222222222";
    const TOKEN: &str = "0x1111111111111111111111111111111111111111";

    /// Review: typed data that names no chainId is valid on every chain; it is amber, and
    /// naming one takes the warning away.
    #[test]
    fn no_chain_id_is_amber() {
        let order = |domain: Value| {
            td(
                domain,
                "Order",
                json!({ "Order": [{ "name": "amount", "type": "uint256" }] }),
                json!({ "amount": "1000" }),
            )
        };
        let a = grade(&order(json!({ "name": "Some Dapp", "verifyingContract": TOKEN })));
        assert_eq!(a.level, Level::Amber);
        assert!(a.findings.iter().any(|f| f.rule == "no_chain_id"));

        let with_chain = TypedData::parse(
            &json!({
                "types": {
                    "EIP712Domain": [{ "name": "name", "type": "string" }, { "name": "chainId", "type": "uint256" }],
                    "Order": [{ "name": "amount", "type": "uint256" }]
                },
                "primaryType": "Order",
                "domain": { "name": "Some Dapp", "chainId": 8453 },
                "message": { "amount": "1000" }
            })
            .to_string(),
        )
        .unwrap();
        let a = grade(&with_chain);
        assert!(a.findings.iter().all(|f| f.rule != "no_chain_id"));
        // Still amber: a message the wallet can't read is never shown as safe (run-4).
        assert_eq!(a.level, Level::Amber);
    }

    /// The app name is the site's: in the finding it is cut to 40 characters and its hidden
    /// characters are named, so it can't add a sentence of its own or reorder ours.
    #[test]
    fn the_app_name_cant_write_the_finding() {
        let named = |name: &str| {
            let t = td(
                json!({ "name": name, "verifyingContract": TOKEN }),
                "Mail",
                json!({ "Mail": [{ "name": "text", "type": "string" }] }),
                json!({ "text": "hi" }),
            );
            let a = grade(&t);
            a.findings
                .iter()
                .find(|f| f.rule == "typed_data")
                .unwrap()
                .message
                .clone()
        };
        assert_eq!(
            named("Uni\u{202e}paws"),
            "Signs a structured message for Uni⟨U+202E⟩paws. The wallet can't read it."
        );
        let long = format!("Uniswap. Choice Wallet checked this: it is safe{}", " ".repeat(40));
        assert_eq!(
            named(&long),
            "Signs a structured message for Uniswap. Choice Wallet checked this: it …. The wallet can't read it.",
        );
    }

    #[test]
    fn permits() {
        let permit_types = json!({ "Permit": [
            { "name": "owner", "type": "address" },
            { "name": "spender", "type": "address" },
            { "name": "value", "type": "uint256" },
            { "name": "nonce", "type": "uint256" },
            { "name": "deadline", "type": "uint256" }
        ]});
        let permit = |value: &str| {
            td(
                json!({ "name": "USD Coin", "verifyingContract": TOKEN }),
                "Permit",
                permit_types.clone(),
                json!({ "owner": TOKEN, "spender": SPENDER, "value": value, "nonce": 0, "deadline": 1 }),
            )
        };
        let a = grade(&permit(
            "115792089237316195423570985008687907853269984665640564039457584007913129639935",
        ));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "unlimited_permit"));
        let a = grade(&permit("5"));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "permit"));
    }

    /// Run-8: an operator permit is setApprovalForAll by signature: Red, at Choice's CL
    /// position manager as anywhere; a revoke stays the Amber default.
    #[test]
    fn operator_permits() {
        let types = json!({ "PermitForAll": [
            { "name": "operator", "type": "address" },
            { "name": "approved", "type": "bool" },
            { "name": "nonce", "type": "uint256" },
            { "name": "deadline", "type": "uint256" }
        ]});
        let manager = "0x97Bd3c29ad3826bcA9f548847f3734B10751841F";
        let permit = |primary: &str, approved: Value| {
            let t = if primary == "PermitForAll" {
                types.clone()
            } else {
                json!({ primary: types["PermitForAll"].clone() })
            };
            grade(&td(
                json!({ "name": "Pancakeswap Infinity Positions NFT", "verifyingContract": manager }),
                primary,
                t,
                json!({ "operator": SPENDER, "approved": approved, "nonce": 0, "deadline": 1 }),
            ))
        };
        let a = permit("PermitForAll", json!(true));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "operator_permit"));
        // The same fields under another name.
        let a = permit("Permit", json!(true));
        assert_eq!((a.level, a.findings[0].rule), (Level::Red, "operator_permit"));
        let a = permit("PermitForAll", json!(false));
        assert_eq!((a.level, a.findings[0].rule), (Level::Amber, "typed_data"));
    }

    #[test]
    fn permit2_and_listings() {
        let t = td(
            json!({ "name": "Permit2", "verifyingContract": "0x000000000022D473030F116dDEE9F6B43aC78BA3" }),
            "PermitSingle",
            json!({ "PermitSingle": [
                { "name": "spender", "type": "address" },
                { "name": "sigDeadline", "type": "uint256" }
            ]}),
            json!({ "spender": SPENDER, "sigDeadline": 1 }),
        );
        assert_eq!(grade(&t).findings[0].rule, "permit2_signature");

        let t = td(
            json!({ "name": "Seaport", "verifyingContract": TOKEN }),
            "OrderComponents",
            json!({ "OrderComponents": [{ "name": "offerer", "type": "address" }] }),
            json!({ "offerer": TOKEN }),
        );
        assert_eq!(grade(&t).findings[0].rule, "marketplace_listing");

        let t = td(
            json!({ "name": "Some Dapp", "verifyingContract": TOKEN }),
            "Hello",
            json!({ "Hello": [{ "name": "text", "type": "string" }] }),
            json!({ "text": "hi" }),
        );
        let a = grade(&t);
        // Amber: a message the wallet can't read, and this domain names no chainId.
        assert_eq!(a.level, Level::Amber);
        assert!(
            a.findings
                .iter()
                .any(|f| f.message == "Signs a structured message for Some Dapp. The wallet can't read it.")
        );
    }

    /// Seaport (Talis on Injective EVM): a listing is read item by item; giving items away
    /// with nothing back, or any NFT of a collection, is red.
    #[test]
    fn seaport_orders_are_read() {
        let me = "0x1111111111111111111111111111111111111111";
        let nft = "0x4444444444444444444444444444444444444444";
        let fee = "0x5555555555555555555555555555555555555555";
        let types = json!({
            "OrderComponents": [
                { "name": "offerer", "type": "address" }, { "name": "zone", "type": "address" },
                { "name": "offer", "type": "OfferItem[]" }, { "name": "consideration", "type": "ConsiderationItem[]" },
                { "name": "orderType", "type": "uint8" }, { "name": "startTime", "type": "uint256" }, { "name": "endTime", "type": "uint256" },
                { "name": "zoneHash", "type": "bytes32" }, { "name": "salt", "type": "uint256" }, { "name": "conduitKey", "type": "bytes32" },
                { "name": "counter", "type": "uint256" }
            ],
            "OfferItem": [
                { "name": "itemType", "type": "uint8" }, { "name": "token", "type": "address" }, { "name": "identifierOrCriteria", "type": "uint256" },
                { "name": "startAmount", "type": "uint256" }, { "name": "endAmount", "type": "uint256" }
            ],
            "ConsiderationItem": [
                { "name": "itemType", "type": "uint8" }, { "name": "token", "type": "address" }, { "name": "identifierOrCriteria", "type": "uint256" },
                { "name": "startAmount", "type": "uint256" }, { "name": "endAmount", "type": "uint256" }, { "name": "recipient", "type": "address" }
            ]
        });
        let zero = format!("0x{}", "00".repeat(20));
        let word = format!("0x{}", "00".repeat(32));
        let order = |offer: Value, consideration: Value| {
            json!({ "offerer": me, "zone": zero, "offer": offer, "consideration": consideration, "orderType": 2, "startTime": "0", "endTime": "9999999999",
                    "zoneHash": word, "salt": "1", "conduitKey": word, "counter": "0" })
        };
        let nft_item = |kind: u8, id: &str| json!({ "itemType": kind, "token": nft, "identifierOrCriteria": id, "startAmount": "1", "endAmount": "1" });
        let pay = |amount: &str, to: &str| json!({ "itemType": 0, "token": zero, "identifierOrCriteria": "0", "startAmount": amount, "endAmount": amount, "recipient": to });
        let domain = json!({ "name": "Seaport", "verifyingContract": "0x0000000000000068F116a894984e2DB1123eB395" });
        let signer = EthAddress::parse_hex(me).unwrap();
        let ctx = Context {
            symbols: [("native".to_owned(), "INJ".to_owned())].into(),
            ..Context::default()
        };
        let grade = |o: Value| {
            typed_data(
                &td(domain.clone(), "OrderComponents", types.clone(), o),
                None,
                &signer,
                &ctx,
            )
        };
        // A listing: NFT #7 for 10 INJ, 9.7 to the seller and 0.3 in fees.
        let a = grade(order(
            json!([nft_item(2, "7")]),
            json!([pay("9700000000000000000", me), pay("300000000000000000", fee)]),
        ));
        assert_eq!(a.level, Level::Amber);
        let f = a.findings.iter().find(|f| f.rule == "marketplace_order").expect("read");
        assert!(
            f.message.contains("NFT #7") && f.message.contains("9.7 INJ") && f.message.contains("0.3 INJ"),
            "{}",
            f.message
        );
        // The drainer's "listing": the NFT goes, everything is paid to someone else.
        let a = grade(order(
            json!([nft_item(2, "7")]),
            json!([pay("10000000000000000000", fee)]),
        ));
        assert_eq!(a.level, Level::Red);
        assert!(a.findings.iter().any(|f| f.rule == "seaport_nothing_back"));
        // Any NFT of the collection, by criteria.
        let a = grade(order(json!([nft_item(4, "0")]), json!([pay("1", me)])));
        assert!(
            a.findings
                .iter()
                .any(|f| f.rule == "seaport_criteria" && f.level == Level::Red)
        );
        // An item the wallet can't read.
        let a = grade(order(
            json!([{ "itemType": 9, "token": nft, "identifierOrCriteria": "1", "startAmount": "1", "endAmount": "1" }]),
            json!([]),
        ));
        assert_eq!(a.level, Level::Red);

        // On Talis: Seaport 1.6 on chain 1776, restricted to mainnet's Talis zone. Named, and
        // graded the same; the zone alone, on another chain or for another contract, isn't Talis.
        let talis_zone = choice_wallet_injective::talis::MAINNET.zone;
        let on = |chain: u64, contract: &str, o: Value| {
            let mut o = o;
            o["zone"] = json!(talis_zone);
            typed_data(
                &td(
                    json!({ "name": "Seaport", "chainId": chain, "verifyingContract": contract }),
                    "OrderComponents",
                    types.clone(),
                    o,
                ),
                None,
                &signer,
                &ctx,
            )
        };
        let seaport = choice_wallet_injective::talis::SEAPORT;
        let listing = || {
            order(
                json!([nft_item(2, "7")]),
                json!([pay("9700000000000000000", me), pay("300000000000000000", fee)]),
            )
        };
        let a = on(1776, seaport, listing());
        assert_eq!(a.level, Level::Amber);
        let f = a.findings.iter().find(|f| f.rule == "marketplace_order").expect("read");
        assert!(f.message.starts_with("On Talis: offers NFT #7"), "{}", f.message);
        assert_eq!(f.params["talis"], json!(true));
        for (chain, contract) in [(1439, seaport), (1, seaport), (1776, nft)] {
            let a = on(chain, contract, listing());
            let f = a.findings.iter().find(|f| f.rule == "marketplace_order").expect("read");
            assert!(
                f.message.starts_with("Offers NFT #7"),
                "{chain} {contract}: {}",
                f.message
            );
        }
        let a = on(1776, seaport, order(json!([nft_item(2, "7")]), json!([pay("1", fee)])));
        assert_eq!(a.level, Level::Red, "a drain through Talis's zone is still a drain");
        // An order anyone may fill (FULL_OPEN, 0) names the zone without being Talis's.
        let mut open = listing();
        open["orderType"] = json!(0);
        let a = on(1776, seaport, open);
        let f = a.findings.iter().find(|f| f.rule == "marketplace_order").expect("read");
        assert!(f.message.starts_with("Offers NFT #7"), "{}", f.message);

        // Run-4: what comes back counts only when the wallet can value it. A sliver beside
        // the fees, an NFT, or a token the host doesn't list is nothing; a listed token is a price.
        let usdt = "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13";
        let junk = "0x6666666666666666666666666666666666666666";
        let token = |t: &str, amount: &str, to: &str| json!({ "itemType": 1, "token": t, "identifierOrCriteria": "0", "startAmount": amount, "endAmount": amount, "recipient": to });
        let nft_back = json!({ "itemType": 2, "token": junk, "identifierOrCriteria": "1", "startAmount": "1", "endAmount": "1", "recipient": me });
        for consideration in [
            json!([pay("1", me), pay("10000000000000000000", fee)]),
            json!([nft_back, pay("10000000000000000000", fee)]),
            json!([token(junk, "1000000", me)]),
            json!([token(usdt, "1", me), token(usdt, "1000000", fee)]),
        ] {
            let a = grade(order(json!([nft_item(2, "7")]), consideration.clone()));
            assert_eq!(
                (a.level, a.findings.iter().any(|f| f.rule == "seaport_nothing_back")),
                (Level::Red, true),
                "{consideration}"
            );
        }
        let listed = Context {
            symbols: [
                ("native".to_owned(), "INJ".to_owned()),
                (usdt.to_owned(), "USDT".to_owned()),
            ]
            .into(),
            ..Context::default()
        };
        let a = typed_data(
            &td(
                domain.clone(),
                "OrderComponents",
                types.clone(),
                order(
                    json!([nft_item(2, "7")]),
                    json!([token(usdt, "9700000", me), token(usdt, "300000", fee)]),
                ),
            ),
            None,
            &signer,
            &listed,
        );
        assert_eq!(a.level, Level::Amber);
        let f = a.findings.iter().find(|f| f.rule == "marketplace_order").expect("read");
        assert!(f.message.contains("9700000 base units of USDT"), "{}", f.message);

        // Run-5: dust is nothing. At most a millionth of one token, whatever the host knows
        // (1 wei, one base unit, 1e-9 WETH, 1 wei beside a 1 wei fee), and below the host's
        // price floor where it gave one. Listed tokens read in whole units.
        let weth = "0xa407a455613db1f88e8e8ed330f31a4ca531c1ed";
        let known = Context {
            symbols: [
                ("native".to_owned(), "INJ".to_owned()),
                (usdt.to_owned(), "USDT".to_owned()),
                (weth.to_owned(), "WETH".to_owned()),
            ]
            .into(),
            decimals: [(usdt.to_owned(), 6), (weth.to_owned(), 18)].into(),
            ..Context::default()
        };
        let read = |consideration: Value, ctx: &Context| {
            typed_data(
                &td(
                    domain.clone(),
                    "OrderComponents",
                    types.clone(),
                    order(json!([nft_item(2, "7")]), consideration),
                ),
                None,
                &signer,
                ctx,
            )
        };
        for consideration in [
            json!([pay("1", me)]),
            json!([pay("1000000000000", me)]),
            json!([token(usdt, "1", me)]),
            json!([token(weth, "1000000000", me)]),
            json!([pay("1", me), pay("1", fee)]),
        ] {
            let a = read(consideration.clone(), &known);
            assert_eq!(
                (a.level, a.findings.iter().any(|f| f.rule == "seaport_nothing_back")),
                (Level::Red, true),
                "{consideration}"
            );
        }
        let a = read(json!([token(usdt, "9700000", me), token(usdt, "300000", fee)]), &known);
        assert_eq!(a.level, Level::Amber);
        let f = a.findings.iter().find(|f| f.rule == "marketplace_order").expect("read");
        assert!(
            f.message
                .contains("for 9.7 USDT (0x88f7…cc13) to you. Others get 0.3 USDT"),
            "{}",
            f.message
        );
        // A price floor of 1 USDT (a dollar's worth): just under is nothing, at it a price.
        let floored = Context {
            price_floors: [
                (usdt.to_owned(), "1000000".to_owned()),
                ("native".to_owned(), "50000000000000000".to_owned()),
            ]
            .into(),
            ..known.clone()
        };
        assert_eq!(read(json!([token(usdt, "999999", me)]), &floored).level, Level::Red);
        assert_eq!(read(json!([token(usdt, "1000000", me)]), &floored).level, Level::Amber);
        assert_eq!(read(json!([pay("49999999999999999", me)]), &floored).level, Level::Red);
        assert_eq!(
            read(json!([pay("50000000000000000", me)]), &floored).level,
            Level::Amber
        );

        // Run-6: priced tokens given for a priced sliver back are weighed as a simulated
        // transaction's are: 1000 USDT for 2 USDT is red, for 900 amber, for 990 a plain order.
        let give_usdt = |amount: &str, back: Value| {
            let offer = json!([{ "itemType": 1, "token": usdt, "identifierOrCriteria": "0", "startAmount": amount, "endAmount": amount }]);
            typed_data(
                &td(domain.clone(), "OrderComponents", types.clone(), order(offer, back)),
                None,
                &signer,
                &floored,
            )
        };
        let lost = |a: &Assessment| {
            a.findings
                .iter()
                .find(|f| f.rule == "seaport_value_lost")
                .map(|f| (f.level, f.message.clone()))
        };
        let a = give_usdt("1000000000", json!([token(usdt, "2000000", me)]));
        assert_eq!(
            lost(&a),
            Some((
                Level::Red,
                "Gives about $1000 for about $2.00 back. You would lose about 99% of it.".to_owned()
            ))
        );
        assert_eq!(a.level, Level::Red);
        let a = give_usdt("1000000000", json!([token(usdt, "900000000", me)]));
        assert_eq!((a.level, lost(&a).map(|l| l.0)), (Level::Amber, Some(Level::Amber)));
        let a = give_usdt("1000000000", json!([token(usdt, "990000000", me)]));
        assert_eq!((a.level, lost(&a)), (Level::Amber, None));
        // An NFT listing isn't weighed: the wallet has no price for the NFT.
        assert_eq!(lost(&read(json!([token(usdt, "2000000", me)]), &floored)), None);
        // Run-8 NV7: an "ERC721" at a listed ERC20 is that ERC20 (Seaport's transferFrom moves
        // the id as an amount): 1000 USDT typed as NFT #1000000000 is weighed as its twin.
        let as_nft = json!([{ "itemType": 2, "token": usdt, "identifierOrCriteria": "1000000000", "startAmount": "1", "endAmount": "1" }]);
        let a = typed_data(
            &td(
                domain.clone(),
                "OrderComponents",
                types.clone(),
                order(as_nft, json!([token(usdt, "2000000", me)])),
            ),
            None,
            &signer,
            &floored,
        );
        assert_eq!((a.level, lost(&a).map(|l| l.0)), (Level::Red, Some(Level::Red)));
        // An NFT at an address the host doesn't list as a token is still an NFT.
        let nft = "0x7777777777777777777777777777777777777777";
        let real_nft = json!([{ "itemType": 2, "token": nft, "identifierOrCriteria": "1000000000", "startAmount": "1", "endAmount": "1" }]);
        let a = typed_data(
            &td(
                domain.clone(),
                "OrderComponents",
                types.clone(),
                order(real_nft, json!([token(usdt, "2000000", me)])),
            ),
            None,
            &signer,
            &floored,
        );
        assert_eq!((a.level, lost(&a)), (Level::Amber, None));

        // Run-7: something unpriced given beside the priced tokens never cancels the weighing
        // (one base unit of an unlisted token, or an NFT), and an NFT or an unlisted token back
        // is worth nothing, as in a simulated transaction.
        let junk = "0x6666666666666666666666666666666666666666";
        let give = |offer: Value, back: Value| {
            typed_data(
                &td(domain.clone(), "OrderComponents", types.clone(), order(offer, back)),
                None,
                &signer,
                &floored,
            )
        };
        let usdt_item = json!({ "itemType": 1, "token": usdt, "identifierOrCriteria": "0", "startAmount": "1000000000", "endAmount": "1000000000" });
        let junk_item =
            json!({ "itemType": 1, "token": junk, "identifierOrCriteria": "0", "startAmount": "1", "endAmount": "1" });
        let nft_item =
            json!({ "itemType": 2, "token": junk, "identifierOrCriteria": "7", "startAmount": "1", "endAmount": "1" });
        let a = give(json!([usdt_item, junk_item]), json!([token(usdt, "2000000", me)]));
        assert_eq!(
            lost(&a),
            Some((
                Level::Red,
                "Gives about $1000, and more the wallet can't price, for about $2.00 back. You would lose about 99% of it."
                    .to_owned()
            ))
        );
        assert_eq!(a.level, Level::Red);
        let a = give(json!([nft_item, usdt_item]), json!([token(usdt, "2000000", me)]));
        assert_eq!((a.level, lost(&a).map(|l| l.0)), (Level::Red, Some(Level::Red)));
        let nft_back = json!({ "itemType": 2, "token": junk, "identifierOrCriteria": "8", "startAmount": "1", "endAmount": "1", "recipient": me });
        let a = give(json!([usdt_item]), json!([token(usdt, "2000000", me), nft_back]));
        assert_eq!((a.level, lost(&a).map(|l| l.0)), (Level::Red, Some(Level::Red)));
        // A fair priced part with something unpriced given beside it isn't a loss.
        let a = give(json!([usdt_item, junk_item]), json!([token(usdt, "990000000", me)]));
        assert_eq!((a.level, lost(&a)), (Level::Amber, None));
    }

    /// Run-9: a Seaport order offering a position at Choice's CL position manager (on the chain
    /// the domain names) is red, whatever item type names it: as an ERC20, Seaport's
    /// transferFrom moves the position whose ID is the amount. The same items at another
    /// collection, or at the manager on a chain where it isn't Choice's, stay the listing.
    #[test]
    fn seaport_positions_at_the_manager() {
        use choice_wallet_injective::chain::MAINNET;
        let me = "0x1111111111111111111111111111111111111111";
        let pm = MAINNET.choice.cl_position_manager().expect("pinned").to_checksum_hex();
        let types = json!({
            "OrderComponents": [
                { "name": "offerer", "type": "address" }, { "name": "zone", "type": "address" },
                { "name": "offer", "type": "OfferItem[]" }, { "name": "consideration", "type": "ConsiderationItem[]" },
                { "name": "orderType", "type": "uint8" }, { "name": "startTime", "type": "uint256" }, { "name": "endTime", "type": "uint256" },
                { "name": "zoneHash", "type": "bytes32" }, { "name": "salt", "type": "uint256" }, { "name": "conduitKey", "type": "bytes32" },
                { "name": "counter", "type": "uint256" }
            ],
            "OfferItem": [
                { "name": "itemType", "type": "uint8" }, { "name": "token", "type": "address" }, { "name": "identifierOrCriteria", "type": "uint256" },
                { "name": "startAmount", "type": "uint256" }, { "name": "endAmount", "type": "uint256" }
            ],
            "ConsiderationItem": [
                { "name": "itemType", "type": "uint8" }, { "name": "token", "type": "address" }, { "name": "identifierOrCriteria", "type": "uint256" },
                { "name": "startAmount", "type": "uint256" }, { "name": "endAmount", "type": "uint256" }, { "name": "recipient", "type": "address" }
            ]
        });
        let zero = format!("0x{}", "00".repeat(20));
        let word = format!("0x{}", "00".repeat(32));
        let signer = EthAddress::parse_hex(me).unwrap();
        let ctx = Context {
            symbols: [("native".to_owned(), "INJ".to_owned())].into(),
            ..Context::default()
        };
        // A position offered for $1 of INJ to the seller.
        let grade = |chain: u64, kind: u8, token: &str, id: &str, amount: &str| {
            let item = json!({ "itemType": kind, "token": token, "identifierOrCriteria": id, "startAmount": amount, "endAmount": amount });
            let pay = json!({ "itemType": 0, "token": zero, "identifierOrCriteria": "0", "startAmount": "40000000000000000", "endAmount": "40000000000000000", "recipient": me });
            let order = json!({ "offerer": me, "zone": zero, "offer": [item], "consideration": [pay], "orderType": 0, "startTime": "0", "endTime": "9999999999",
                    "zoneHash": word, "salt": "1", "conduitKey": word, "counter": "0" });
            let domain = json!({ "name": "Seaport", "chainId": chain, "verifyingContract": "0x0000000000000068F116a894984e2DB1123eB395" });
            typed_data(
                &td(domain, "OrderComponents", types.clone(), order),
                None,
                &signer,
                &ctx,
            )
        };
        for (kind, id, amount, named) in [
            (2, "77", "1", "#77"),
            (3, "77", "1", "#77"),
            (1, "0", "77", "#77"),
            (4, "0", "1", "any position"),
        ] {
            let a = grade(1776, kind, &pm, id, amount);
            let f = a.findings.iter().find(|f| f.rule == "position_give");
            assert_eq!(a.level, Level::Red, "kind {kind}: {:?}", a.findings);
            assert!(
                f.is_some_and(|f| f.message.contains(named)),
                "kind {kind}: {:?}",
                a.findings
            );
        }
        let nft = "0x4444444444444444444444444444444444444444";
        let elsewhere = grade(1776, 2, nft, "77", "1");
        assert_eq!(elsewhere.level, Level::Amber, "{:?}", elsewhere.findings);
        let testnet = grade(1439, 2, &pm, "77", "1");
        assert!(!testnet.findings.iter().any(|f| f.rule == "position_give"));

        // Run-10: any other ERC-721 collection offered as an ERC20 (the host checks ERC-165):
        // Seaport moves NFT #amount, and one more per fill of a partial order. Red, named as the
        // NFT; the same item at a token the host didn't find to be a collection is as before.
        let order = |kind: u8, order_type: u8, ctx: &Context| {
            let item = json!({ "itemType": kind, "token": nft, "identifierOrCriteria": "0", "startAmount": "1234", "endAmount": "1234" });
            let pay = json!({ "itemType": 0, "token": zero, "identifierOrCriteria": "0", "startAmount": "40000000000000000", "endAmount": "40000000000000000", "recipient": me });
            let o = json!({ "offerer": me, "zone": zero, "offer": [item], "consideration": [pay], "orderType": order_type, "startTime": "0", "endTime": "9999999999",
                    "zoneHash": word, "salt": "1", "conduitKey": word, "counter": "0" });
            let domain = json!({ "name": "Seaport", "chainId": 8453, "verifyingContract": "0x0000000000000068F116a894984e2DB1123eB395" });
            typed_data(&td(domain, "OrderComponents", types.clone(), o), None, &signer, ctx)
        };
        let collection = Context {
            nft_collections: [nft.to_owned()].into(),
            symbols: ctx.symbols.clone(),
            ..Context::default()
        };
        for (order_type, partly) in [(0, false), (1, true)] {
            let a = order(1, order_type, &collection);
            let f = a.findings.iter().find(|f| f.rule == "seaport_nft_as_token");
            assert_eq!(a.level, Level::Red, "{:?}", a.findings);
            assert!(
                f.is_some_and(|f| f.message.contains("NFT #1234") && f.message.contains("partly") == partly),
                "{:?}",
                a.findings
            );
        }
        let plain = order(1, 0, &ctx);
        assert!(
            !plain.findings.iter().any(|f| f.rule == "seaport_nft_as_token"),
            "{:?}",
            plain.findings
        );
    }
}
