//! Rules for Injective's exchange messages: orders on the INJ orderbook's spot and derivative
//! markets, cancels, and a position's margin.
//!
//! An order is weighed against the market as the host read it from the user's endpoint
//! (`perp_markets`, `spot_markets`), never as the request says: a derivative order's price
//! against the mark price (or a stop or take's against its trigger), a spot order's against
//! the middle of the book. A market the host didn't read leaves the order unweighed: red.

use choice_wallet_cosmos::msg::{Book, Trigger};
use choice_wallet_evm::U256;
use serde_json::json;

use crate::addresses::same;
use crate::amounts::{Outflows, decimal_units, product_units};
use crate::text::short;
use crate::{Context, Finding, Level, finding};

/// A worst price this far past the market, against the trader, is amber; this far, red.
const ORDER_FAR_AMBER: f64 = 0.05;
const ORDER_FAR_RED: f64 = 0.20;
/// Leverage from here is amber: a move of a few percent starts liquidation.
const ORDER_LEVERAGE_AMBER: f64 = 20.0;
/// The thresholds above are reached when within this of them: in floats, 6.3 against a mark
/// of 6 is 0.04999999999999997 past it, which is 5%.
const ORDER_EPSILON: f64 = 1e-9;
/// How many markets a cancel-all names before "and N more".
const NAMED_MARKETS: usize = 4;

/// A derivative order as the rules weigh it.
pub(crate) struct PerpOrder<'a> {
    pub(crate) sender: &'a str,
    pub(crate) market_id: &'a str,
    pub(crate) subaccount_id: &'a str,
    pub(crate) buy: bool,
    pub(crate) limit: bool,
    pub(crate) post_only: bool,
    pub(crate) atomic: bool,
    pub(crate) trigger: Option<&'a Trigger>,
    pub(crate) price: &'a str,
    pub(crate) quantity: &'a str,
    pub(crate) margin: &'a str,
}

/// A spot order as the rules weigh it.
pub(crate) struct SpotOrder<'a> {
    pub(crate) sender: &'a str,
    pub(crate) market_id: &'a str,
    pub(crate) subaccount_id: &'a str,
    pub(crate) buy: bool,
    pub(crate) limit: bool,
    pub(crate) post_only: bool,
    pub(crate) atomic: bool,
    pub(crate) price: &'a str,
    pub(crate) quantity: &'a str,
}

/// Margin into a position, or out of it.
pub(crate) struct MarginMove<'a> {
    pub(crate) sender: &'a str,
    pub(crate) add: bool,
    pub(crate) market_id: &'a str,
    pub(crate) source: &'a str,
    pub(crate) destination: &'a str,
    pub(crate) amount: &'a str,
}

fn num(s: &str) -> Option<f64> {
    s.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// A subaccount's owner (`0x` + 20 bytes) and nonce: `0x`, the owner's address, a 12-byte
/// nonce.
fn owner_and_nonce(subaccount_id: &str) -> (String, u128) {
    let owner = format!("0x{}", subaccount_id.get(2..42).unwrap_or(""));
    let nonce = u128::from_str_radix(subaccount_id.get(42..).unwrap_or(""), 16).unwrap_or(0);
    (owner, nonce)
}

/// The default trading account (nonce 0), which trades from the bank balance.
fn is_default(subaccount_id: &str) -> bool {
    subaccount_id.len() == 66 && subaccount_id.get(42..).is_some_and(|n| n.bytes().all(|b| b == b'0'))
}

/// " in trading account N", or nothing for the default one.
fn in_account(nonce: u128) -> String {
    if nonce == 0 {
        String::new()
    } else {
        format!(" in trading account {nonce}")
    }
}

fn market_name(ctx: &Context, book: Book, market_id: &str) -> String {
    let ticker = match book {
        Book::Spot => ctx.spot_markets.get(market_id).map(|f| f.ticker.as_str()),
        Book::Derivative => ctx.perp_markets.get(market_id).map(|f| f.ticker.as_str()),
    };
    ticker
        .filter(|t| !t.is_empty())
        .map_or_else(|| format!("market {}", short(market_id)), str::to_owned)
}

/// The sentence with its first letter in capitals.
fn capitalized(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
}

/// A price shown in a sentence: at most six decimals, no trailing zeros.
fn shown_price(v: f64) -> String {
    let s = format!("{v:.6}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() { "0".into() } else { s.into() }
}

/// An order from a trading account that isn't the signer's own: amber. The chain refuses it
/// unless the signer may act for that account.
fn other_account(sender: &str, subaccount_id: &str, what: &str, params: &serde_json::Value, out: &mut Vec<Finding>) {
    let (owner, _) = owner_and_nonce(subaccount_id);
    if !same(sender, &owner) {
        out.push(finding(
            "exchange_order_other",
            Level::Amber,
            format!("{what} another account's trading account {}.", short(&owner)),
            params.clone(),
        ));
    }
}

/// The signer's own trading account past the ones the wallet reads (run-8: the run-7 rule
/// covered deposits and transfers only). What is moved or traded there the wallet never
/// shows again: amber, naming it. An unreadable number counts as past them.
fn unshown(sender: &str, subaccount_id: &str) -> Option<String> {
    let (owner, _) = owner_and_nonce(subaccount_id);
    let nonce = (subaccount_id.len() == 66)
        .then(|| u128::from_str_radix(subaccount_id.get(42..)?, 16).ok())
        .flatten();
    (same(sender, &owner) && !nonce.is_some_and(|n| n < crate::cosmos::SHOWN_TRADING_ACCOUNTS))
        .then(|| nonce.map_or_else(|| "with that ID".to_owned(), |n| n.to_string()))
}

fn unshown_order(sender: &str, subaccount_id: &str, params: &serde_json::Value, out: &mut Vec<Finding>) {
    if let Some(n) = unshown(sender, subaccount_id) {
        out.push(finding(
            "exchange_order_unshown",
            Level::Amber,
            format!("Trades from your trading account {n}, which this wallet doesn't show."),
            params.clone(),
        ));
    }
}

/// How far `price` is past `reference` against the trader, as a share: above it for a buy,
/// below it for a sell.
fn worse(buy: bool, price: f64, reference: f64) -> f64 {
    if buy {
        (price - reference) / reference
    } else {
        (reference - price) / reference
    }
}

/// Amber, or red, when `price` is far past `reference` against the trader.
fn price_far(
    buy: bool,
    price: f64,
    reference: f64,
    sentence: impl FnOnce(f64) -> String,
    params: serde_json::Value,
    out: &mut Vec<Finding>,
) {
    let w = worse(buy, price, reference);
    if w + ORDER_EPSILON >= ORDER_FAR_AMBER {
        out.push(finding(
            "order_price_far",
            if w + ORDER_EPSILON >= ORDER_FAR_RED {
                Level::Red
            } else {
                Level::Amber
            },
            sentence(w),
            params,
        ));
    }
}

/// A derivative order: what it opens or closes, weighed against the market's mark price when
/// the host read it (a stop or take against its trigger). Margin "0" only reduces a position
/// (the chain's reduce-only order).
/// An order from a trading account in cross margin: the wallet weighs margin and leverage as
/// isolated, while there the order holds nothing of its own and every position and deposit in
/// its quote currency backs it, so the margin shown doesn't bound what it risks (run-8 NV5).
fn cross_margin(ctx: &Context, subaccount: &str, params: &serde_json::Value, out: &mut Vec<Finding>) {
    let s = subaccount.to_ascii_lowercase();
    if ctx.cross_margin_subaccounts.contains(&s) {
        out.push(finding(
            "cross_margin",
            Level::Amber,
            "Trades from an account in cross margin: everything held there in this currency backs it, not only the margin shown.".into(),
            params.clone(),
        ));
    } else if ctx.risk_modes_unread.contains(&s) {
        out.push(finding(
            "cross_margin_unread",
            Level::Amber,
            "The wallet couldn't read whether this trading account is in cross margin, where more than the margin shown backs it.".into(),
            params.clone(),
        ));
    }
}

pub(crate) fn derivative_order(ctx: &Context, o: &PerpOrder, outflows: Option<&mut Outflows>, out: &mut Vec<Finding>) {
    let facts = ctx.perp_markets.get(o.market_id);
    let name = market_name(ctx, Book::Derivative, o.market_id);
    let mut params = json!({
        "market_id": o.market_id,
        "subaccount_id": o.subaccount_id,
        "side": if o.buy { "buy" } else { "sell" },
        "price": o.price,
        "quantity": o.quantity,
        "margin": o.margin,
        "atomic": o.atomic,
    });
    if o.limit {
        params["limit"] = json!(true);
        params["post_only"] = json!(o.post_only);
    }
    if let Some(t) = o.trigger {
        params["trigger"] = json!({ "kind": t.kind, "price": t.price, "rising": t.rising });
    }
    let (owner, _) = owner_and_nonce(o.subaccount_id);
    other_account(o.sender, o.subaccount_id, "Trades from", &params, out);
    unshown_order(o.sender, o.subaccount_id, &params, out);
    cross_margin(ctx, o.subaccount_id, &params, out);
    let (p, q, m) = (
        num(o.price).unwrap_or(0.0),
        num(o.quantity).unwrap_or(0.0),
        num(o.margin).unwrap_or(0.0),
    );
    let (price, quantity, margin) = (o.price, o.quantity, o.margin);
    let reduce = margin == "0";
    // "at up to 6.06", "for at least 5.9".
    let bound = if o.buy { "at up to" } else { "for at least" };
    let fee = if o.atomic {
        ", filled at once at a higher fee"
    } else {
        ""
    };
    // "When the mark price rises to 7, ".
    let when = o.trigger.map_or_else(String::new, |t| {
        format!(
            "When the mark price {} to {}, ",
            if t.rising { "rises" } else { "falls" },
            t.price
        )
    });
    let sentence = |core: String| {
        if when.is_empty() {
            capitalized(&core)
        } else {
            format!("{when}{core}")
        }
    };
    let order_kind = if o.post_only {
        "a post-only limit order (it only rests on the book)"
    } else {
        "a limit order"
    };
    // The mark price as the host read it from the user's endpoint for this review: the
    // wallet's own trade screen, or a site's order (never from the site).
    let mark = facts.and_then(|f| num(&f.mark)).filter(|v| *v > 0.0);
    let Some(mark) = mark else {
        out.push(finding(
            "order_unweighed",
            Level::Red,
            sentence(format!(
                "{} {quantity} on {name} {bound} {price}{fee}{}, a price the wallet can't check against the market.",
                if o.buy { "buys" } else { "sells" },
                if o.limit { " in a limit order" } else { "" },
            )),
            params,
        ));
        return;
    };
    let quote = facts
        .map(|f| f.quote.as_str())
        .filter(|q| !q.is_empty())
        .unwrap_or("of the quote token");
    // What it is weighed against: the mark now, or for a stop or take, the mark when it fires.
    let (reference, against) = match o.trigger.and_then(|t| num(&t.price)).filter(|v| *v > 0.0) {
        Some(t) => (t, "its trigger price"),
        None => (mark, "the mark price"),
    };
    // What the position is worth: at the worst price or the reference, whichever is more, so
    // leverage is never read low (a sell's worst price is under the mark). A limit buy at its
    // own price: it never fills above it, so resting far under the mark (a stink bid) it is
    // the position it opens, not one worth the mark.
    let exposure = if o.limit && o.buy { p * q } else { p.max(reference) * q };
    let what = if reduce {
        let (held, act) = if o.buy { ("short", "buys") } else { ("long", "sells") };
        if o.limit {
            format!(
                "places {order_kind} that reduces a {held} on {name}: {act} up to {quantity} {bound} {price}. It can't open a new position."
            )
        } else {
            format!(
                "reduces a {held} on {name}: {act} up to {quantity} {bound} {price}{fee}. It can't open a new position."
            )
        }
    } else {
        let lev = if m > 0.0 {
            format!(" ({:.1}×)", exposure / m)
        } else {
            String::new()
        };
        let dir = if o.buy { "long" } else { "short" };
        if o.limit {
            format!(
                "places {order_kind} to open a {dir} of {quantity} on {name} {bound} {price}, putting up {margin} {quote} of margin{lev}."
            )
        } else {
            format!(
                "opens a {dir} of {quantity} on {name} {bound} {price}{fee}, putting up {margin} {quote} of margin{lev}."
            )
        }
    };
    out.push(finding("derivative_order", Level::Info, sentence(what), params.clone()));
    // From the default trading account (nonce 0), a new position's margin and fee come out of
    // the balance, so they're weighed against it like a send (amounts.rs). The fee is at the
    // worst price, the most it can be.
    if let (Some(o_), Some(f)) = (outflows, facts)
        && !reduce
        && is_default(o.subaccount_id)
        && same(o.sender, &owner)
        && !f.quote_denom.is_empty()
        && let Some(units) = decimal_units(margin, f.quote_decimals)
    {
        // Exact from the decimals; in floats only if one isn't plain (a host's "1e-7").
        let fee = product_units(&[price, quantity, &f.taker_fee], f.quote_decimals).unwrap_or_else(|| {
            let rate = num(&f.taker_fee).unwrap_or(0.0).max(0.0);
            let fee = (p * q * rate * 10f64.powi(f.quote_decimals.min(38) as i32)).ceil();
            if fee.is_finite() && fee > 0.0 { fee as u128 } else { 0 }
        });
        o_.add_margin(
            &f.quote_denom,
            units.checked_add(&U256::from_u128(fee)).unwrap_or(U256::MAX),
        );
    }
    let lead = if o.limit { "Its price" } else { "Its worst price" };
    let tail = if o.trigger.is_some() {
        "when it fires it can fill that far off"
    } else if o.limit {
        "it can fill that far off"
    } else {
        "in a thin book it can fill that far off"
    };
    price_far(
        o.buy,
        p,
        reference,
        |w| {
            format!(
                "{lead} is {:.1}% {} {against}, {reference}: {tail}.",
                w * 100.0,
                if o.buy { "above" } else { "below" }
            )
        },
        params.clone(),
        out,
    );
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

/// A spot order: what it buys or sells, weighed against the middle of the book as the host
/// read it. From the default trading account, what it holds comes out of the balance: a
/// buy's quote and the most its fee can be, a sell's base.
pub(crate) fn spot_order(ctx: &Context, o: &SpotOrder, outflows: Option<&mut Outflows>, out: &mut Vec<Finding>) {
    let facts = ctx.spot_markets.get(o.market_id);
    let name = market_name(ctx, Book::Spot, o.market_id);
    let mut params = json!({
        "market_id": o.market_id,
        "subaccount_id": o.subaccount_id,
        "side": if o.buy { "buy" } else { "sell" },
        "price": o.price,
        "quantity": o.quantity,
        "limit": o.limit,
        "post_only": o.post_only,
        "atomic": o.atomic,
    });
    let (owner, _) = owner_and_nonce(o.subaccount_id);
    other_account(o.sender, o.subaccount_id, "Trades from", &params, out);
    unshown_order(o.sender, o.subaccount_id, &params, out);
    let unit = |s: Option<&str>| {
        s.filter(|s| !s.is_empty())
            .map_or_else(String::new, |s| format!(" {s}"))
    };
    let base = unit(facts.map(|f| f.base.as_str()));
    let quote = unit(facts.map(|f| f.quote.as_str()));
    let (price, quantity) = (o.price, o.quantity);
    let (act, bound) = if o.buy {
        ("buy", "at up to")
    } else {
        ("sell", "for at least")
    };
    let fee = if o.atomic {
        ", filled at once at a higher fee"
    } else {
        ""
    };
    let what = if o.limit {
        format!(
            "Places {} to {act} {quantity}{base} on {name} {bound} {price}{quote}.",
            if o.post_only {
                "a post-only limit order (it only rests on the book)"
            } else {
                "a limit order"
            }
        )
    } else {
        format!(
            "{} {quantity}{base} on {name} {bound} {price}{quote}{fee}.",
            if o.buy { "Buys" } else { "Sells" }
        )
    };
    let p = num(price).unwrap_or(0.0);
    // What it holds from the default trading account's balance: the quote at its price, and
    // the fee at the taker rate, for a buy; the base for a sell.
    if let (Some(o_), Some(f)) = (outflows, facts)
        && is_default(o.subaccount_id)
        && same(o.sender, &owner)
    {
        if o.buy && !f.quote_denom.is_empty() {
            let notional = product_units(&[price, quantity], f.quote_decimals);
            let fee = product_units(&[price, quantity, &f.taker_fee], f.quote_decimals).unwrap_or(0);
            if let Some(n) = notional {
                o_.add_order(&f.quote_denom, U256::from_u128(n.saturating_add(fee)));
            }
        } else if !o.buy
            && !f.base_denom.is_empty()
            && let Some(units) = decimal_units(quantity, f.base_decimals)
        {
            o_.add_order(&f.base_denom, units);
        }
    }
    // The middle of the book, and Choice's price: the worse of the two for the trader. One
    // side of the book alone may be the requester's own order, so it is no market price; nor
    // is a two-sided top alone when Choice prices the pair, since a dust order in the spread
    // moves it (run-7).
    let side = |s: Option<&str>| s.and_then(num).filter(|v| *v > 0.0);
    let (bid, ask) = (
        side(facts.map(|f| f.best_bid.as_str())),
        side(facts.map(|f| f.best_ask.as_str())),
    );
    let book = match (bid, ask) {
        (Some(b), Some(a)) => Some((b + a) / 2.0),
        _ => None,
    };
    let independent = side(facts.map(|f| f.reference_price.as_str()));
    let reference = match (book, independent) {
        (Some(b), Some(i)) => Some(if o.buy { b.min(i) } else { b.max(i) }),
        (one, other) => one.or(other),
    };
    let Some(reference) = reference else {
        out.push(finding(
            "order_unweighed",
            Level::Red,
            format!(
                "{} a price the wallet can't check against the market.",
                what.trim_end_matches('.').to_owned() + ","
            ),
            params,
        ));
        return;
    };
    params["market_price"] = json!(shown_price(reference));
    out.push(finding("spot_order", Level::Info, what, params.clone()));
    let lead = if o.limit { "Its price" } else { "Its worst price" };
    let tail = if o.limit {
        "it can fill that far off"
    } else {
        "in a thin book it can fill that far off"
    };
    price_far(
        o.buy,
        p,
        reference,
        |w| {
            format!(
                "{lead} is {:.1}% {} the market price, {}{quote}: {tail}.",
                w * 100.0,
                if o.buy { "above" } else { "below" },
                shown_price(reference)
            )
        },
        params,
        out,
    );
}

/// Cancelling one order: it only takes an order off the book.
pub(crate) fn cancel_order(
    ctx: &Context,
    sender: &str,
    book: Book,
    market_id: &str,
    subaccount_id: &str,
    out: &mut Vec<Finding>,
) {
    let params = json!({ "market_id": market_id, "subaccount_id": subaccount_id });
    let (owner, nonce) = owner_and_nonce(subaccount_id);
    if !same(sender, &owner) {
        other_account(sender, subaccount_id, "Cancels an order in", &params, out);
        return;
    }
    out.push(finding(
        "cancel_order",
        Level::Info,
        format!(
            "Cancels an order on {}{}.",
            market_name(ctx, book, market_id),
            in_account(nonce)
        ),
        params,
    ));
}

/// Cancelling every order a trading account has on some markets.
pub(crate) fn cancel_all(
    ctx: &Context,
    sender: &str,
    subaccount_id: &str,
    spot: &[String],
    derivative: &[String],
    out: &mut Vec<Finding>,
) {
    let params =
        json!({ "subaccount_id": subaccount_id, "spot_market_ids": spot, "derivative_market_ids": derivative });
    let (owner, nonce) = owner_and_nonce(subaccount_id);
    if !same(sender, &owner) {
        other_account(sender, subaccount_id, "Cancels the orders of", &params, out);
        return;
    }
    let names: Vec<String> = spot
        .iter()
        .map(|id| market_name(ctx, Book::Spot, id))
        .chain(derivative.iter().map(|id| market_name(ctx, Book::Derivative, id)))
        .collect();
    let listed = if names.len() > NAMED_MARKETS {
        format!(
            "{} and {} more markets",
            names[..NAMED_MARKETS].join(", "),
            names.len() - NAMED_MARKETS
        )
    } else {
        names.join(", ")
    };
    out.push(finding(
        "cancel_all_orders",
        Level::Info,
        format!("Cancels every order{} on {listed}.", in_account(nonce)),
        params,
    ));
}

/// Margin into a position or out of it. Both trading accounts must be the signer's (the chain
/// checks it too). Adding from the default trading account takes it from the balance.
pub(crate) fn position_margin(ctx: &Context, mv: &MarginMove, outflows: Option<&mut Outflows>, out: &mut Vec<Finding>) {
    let params = json!({
        "market_id": mv.market_id,
        "source_subaccount_id": mv.source,
        "destination_subaccount_id": mv.destination,
        "amount": mv.amount,
        "add": mv.add,
    });
    for sub in [mv.source, mv.destination] {
        let (owner, _) = owner_and_nonce(sub);
        if !same(mv.sender, &owner) {
            other_account(mv.sender, sub, "Moves margin to or from", &params, out);
            return;
        }
    }
    let facts = ctx.perp_markets.get(mv.market_id);
    let name = market_name(ctx, Book::Derivative, mv.market_id);
    let quote = facts
        .map(|f| f.quote.as_str())
        .filter(|q| !q.is_empty())
        .unwrap_or("of the quote token");
    let amount = mv.amount;
    let (_, position_nonce) = owner_and_nonce(if mv.add { mv.destination } else { mv.source });
    let at = in_account(position_nonce);
    // Where a decrease's margin goes, when not back to the position's own account (run-8).
    let (_, dest_nonce) = owner_and_nonce(mv.destination);
    let into = if mv.add || dest_nonce == position_nonce {
        String::new()
    } else if dest_nonce == 0 {
        " into the default trading account".to_owned()
    } else {
        format!(" into trading account {dest_nonce}")
    };
    // Margin moved into an own trading account the wallet doesn't read (run-8).
    if let Some(n) = unshown(mv.sender, mv.destination) {
        out.push(finding(
            "position_margin_unshown",
            Level::Amber,
            format!("Moves margin into your trading account {n}, which this wallet doesn't show."),
            params.clone(),
        ));
    }
    out.push(finding(
        "position_margin",
        Level::Info,
        if mv.add {
            format!("Adds {amount} {quote} of margin to the {name} position{at}.")
        } else {
            format!(
                "Takes {amount} {quote} of margin out of the {name} position{at}{into}: it moves closer to liquidation."
            )
        },
        params,
    ));
    if let (Some(o), Some(f)) = (outflows, facts)
        && mv.add
        && is_default(mv.source)
        && !f.quote_denom.is_empty()
        && let Some(units) = decimal_units(amount, f.quote_decimals)
    {
        o.add_margin(&f.quote_denom, units);
    }
}

#[cfg(test)]
mod tests {
    use choice_wallet_cosmos::msg::Msg;

    use super::*;
    use crate::{Assessment, CosmosFee, PerpMarketFacts, SpotMarketFacts, cosmos};

    const ME: &str = "inj1npvwllfr9dqr8erajqqr6s0vxnk2ak55re90dz";
    const MY_HEX: &str = "9858effd232b4033e47d90003d41ec34ecaeda94";
    const PERP: &str = "0x9b9980167ecc3645ff1a5517886652d94a0825e54a77d2057cbbe3ebee015963";
    const SPOT: &str = "0x0611780ba69656949525013d947713300f56c37b6175e02f26bffa495c3208fe";
    const USDT: &str = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";

    fn sub(owner: &str, nonce: u32) -> String {
        format!("0x{owner}{nonce:024x}")
    }

    fn ctx() -> Context {
        Context {
            perp_markets: [(
                PERP.to_owned(),
                PerpMarketFacts {
                    ticker: "INJ/USDT PERP".into(),
                    mark: "6".into(),
                    quote: "USDT".into(),
                    maintenance_margin_ratio: "0.025".into(),
                    quote_denom: USDT.into(),
                    quote_decimals: 6,
                    taker_fee: "0.0005".into(),
                },
            )]
            .into(),
            spot_markets: [(
                SPOT.to_owned(),
                SpotMarketFacts {
                    ticker: "INJ/USDT".into(),
                    base: "INJ".into(),
                    quote: "USDT".into(),
                    base_denom: "inj".into(),
                    base_decimals: 18,
                    quote_denom: USDT.into(),
                    quote_decimals: 6,
                    best_bid: "5.9".into(),
                    best_ask: "6.1".into(),
                    reference_price: String::new(),
                    taker_fee: "0.001".into(),
                },
            )]
            .into(),
            symbols: [
                (USDT.to_owned(), "USDT".to_owned()),
                ("inj".to_owned(), "INJ".to_owned()),
            ]
            .into(),
            ..Default::default()
        }
    }

    fn grade(m: Msg, ctx: &Context) -> Assessment {
        cosmos(&[m], ME, "", CosmosFee::default(), ctx)
    }

    fn rules(a: &Assessment) -> Vec<&'static str> {
        let mut r: Vec<_> = a.findings.iter().map(|f| f.rule).collect();
        r.sort_unstable();
        r
    }

    fn said(a: &Assessment, rule: &str) -> String {
        a.findings
            .iter()
            .find(|f| f.rule == rule)
            .map(|f| f.message.clone())
            .unwrap_or_default()
    }

    #[derive(Clone)]
    struct O {
        book: Book,
        limit: bool,
        buy: bool,
        post_only: bool,
        price: &'static str,
        quantity: &'static str,
        margin: Option<&'static str>,
        trigger: Option<Trigger>,
        nonce: u32,
    }

    impl O {
        fn spot(limit: bool, buy: bool, price: &'static str, quantity: &'static str) -> Self {
            Self {
                book: Book::Spot,
                limit,
                buy,
                post_only: false,
                price,
                quantity,
                margin: None,
                trigger: None,
                nonce: 0,
            }
        }

        fn perp(limit: bool, buy: bool, price: &'static str, quantity: &'static str, margin: &'static str) -> Self {
            Self {
                book: Book::Derivative,
                margin: Some(margin),
                ..Self::spot(limit, buy, price, quantity)
            }
        }

        fn msg(self) -> Msg {
            Msg::ExchangeOrder {
                sender: ME.into(),
                book: self.book,
                limit: self.limit,
                market_id: if self.book == Book::Spot { SPOT } else { PERP }.into(),
                subaccount_id: sub(MY_HEX, self.nonce),
                fee_recipient: ME.into(),
                side: if self.buy { "buy" } else { "sell" }.into(),
                post_only: self.post_only,
                atomic: false,
                price: self.price.into(),
                quantity: self.quantity.into(),
                margin: self.margin.map(Into::into),
                trigger: self.trigger,
                cid: String::new(),
            }
        }
    }

    /// Run-8: an order from an own trading account the wallet doesn't read is amber, naming
    /// it; from one it reads, the grade it had.
    #[test]
    fn orders_from_an_unshown_trading_account() {
        for o in [O::spot(true, false, "50", "0.01"), O::perp(true, true, "1", "1", "1")] {
            for nonce in [10, 0x1000, u32::MAX] {
                let a = grade(O { nonce, ..o.clone() }.msg(), &ctx());
                assert_eq!(a.level, Level::Amber, "{nonce}");
                assert_eq!(
                    said(&a, "exchange_order_unshown"),
                    format!("Trades from your trading account {nonce}, which this wallet doesn't show.")
                );
            }
            let a = grade(O { nonce: 9, ..o.clone() }.msg(), &ctx());
            assert!(!rules(&a).contains(&"exchange_order_unshown"));
        }
    }

    /// Run-8 NV5: an order from a trading account in cross margin, or whose mode couldn't be
    /// read, is amber: the margin shown doesn't bound what backs it there.
    #[test]
    fn orders_from_a_cross_margin_account() {
        let o = O::perp(true, true, "1", "1", "1");
        let id = sub(MY_HEX, 3).to_ascii_lowercase();
        let base = grade(O { nonce: 3, ..o.clone() }.msg(), &ctx());
        assert!(!rules(&base).contains(&"cross_margin"));
        let cross = Context {
            cross_margin_subaccounts: vec![id.clone()],
            ..ctx()
        };
        let a = grade(O { nonce: 3, ..o.clone() }.msg(), &cross);
        assert!(rules(&a).contains(&"cross_margin"), "{:?}", rules(&a));
        assert!(a.level >= Level::Amber);
        // Another account of the same owner is as it was.
        let a = grade(O { nonce: 4, ..o.clone() }.msg(), &cross);
        assert!(!rules(&a).contains(&"cross_margin"));
        let unread = Context {
            risk_modes_unread: vec![id],
            ..ctx()
        };
        let a = grade(O { nonce: 3, ..o }.msg(), &unread);
        assert!(rules(&a).contains(&"cross_margin_unread"), "{:?}", rules(&a));
        assert!(a.level >= Level::Amber);
    }

    #[test]
    fn spot_orders_are_weighed_against_the_middle_of_the_book() {
        // A post-only sell far above the market: it only rests, nothing to warn of.
        let a = grade(
            O {
                post_only: true,
                ..O::spot(true, false, "50", "0.01")
            }
            .msg(),
            &ctx(),
        );
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["spot_order"]));
        assert_eq!(
            said(&a, "spot_order"),
            "Places a post-only limit order (it only rests on the book) to sell 0.01 INJ on INJ/USDT for at least 50 USDT."
        );
        // A market buy 1% over the middle (6): Info.
        let a = grade(O::spot(false, true, "6.06", "10").msg(), &ctx());
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["spot_order"]));
        assert_eq!(said(&a, "spot_order"), "Buys 10 INJ on INJ/USDT at up to 6.06 USDT.");
        // Exactly 5% past it is amber; 25%, red.
        let a = grade(O::spot(false, true, "6.3", "1").msg(), &ctx());
        assert_eq!(
            (a.level, rules(&a)),
            (Level::Amber, vec!["order_price_far", "spot_order"])
        );
        assert_eq!(
            said(&a, "order_price_far"),
            "Its worst price is 5.0% above the market price, 6 USDT: in a thin book it can fill that far off."
        );
        let a = grade(O::spot(true, false, "4.5", "1").msg(), &ctx());
        assert_eq!(a.level, Level::Red);
        assert!(said(&a, "order_price_far").starts_with("Its price is 25.0% below the market price, 6 USDT"));
        // Run-7: with one side of the book empty, the other may be the requester's own order:
        // unweighed, unless Choice prices the pair.
        let mut one = ctx();
        one.spot_markets.get_mut(SPOT).unwrap().best_bid = String::new();
        let a = grade(O::spot(false, true, "6.2", "1").msg(), &one);
        assert_eq!((a.level, rules(&a)), (Level::Red, vec!["order_unweighed"]));
        one.spot_markets.get_mut(SPOT).unwrap().reference_price = "4".into();
        let a = grade(O::spot(false, true, "6.2", "1").msg(), &one);
        assert_eq!(
            (a.level, rules(&a)),
            (Level::Red, vec!["order_price_far", "spot_order"])
        );
        assert_eq!(a.findings[1].params["market_price"], "4");
        // A two-sided top a dust order moved: Choice's price is the worse for a buy, and for a
        // sale the higher of the two.
        let mut dust = ctx();
        dust.spot_markets.get_mut(SPOT).unwrap().reference_price = "4".into();
        let a = grade(O::spot(false, true, "6.06", "1").msg(), &dust);
        assert_eq!(
            (a.level, rules(&a)),
            (Level::Red, vec!["order_price_far", "spot_order"])
        );
        dust.spot_markets.get_mut(SPOT).unwrap().reference_price = "8".into();
        let a = grade(O::spot(true, false, "6", "1").msg(), &dust);
        assert_eq!(
            (a.level, rules(&a)),
            (Level::Red, vec!["order_price_far", "spot_order"])
        );
        // Fair by both: still info.
        dust.spot_markets.get_mut(SPOT).unwrap().reference_price = "6.01".into();
        let a = grade(O::spot(false, true, "6.06", "1").msg(), &dust);
        assert_eq!(rules(&a), ["spot_order"]);
        // An empty book, or a market the host didn't read: red.
        one.spot_markets.get_mut(SPOT).unwrap().reference_price = String::new();
        one.spot_markets.get_mut(SPOT).unwrap().best_ask = String::new();
        let a = grade(O::spot(false, true, "6.2", "1").msg(), &one);
        assert_eq!((a.level, rules(&a)), (Level::Red, vec!["order_unweighed"]));
        let a = grade(O::spot(true, false, "6", "10").msg(), &Context::default());
        assert_eq!(
            said(&a, "order_unweighed"),
            "Places a limit order to sell 10 on market 0x0611…08fe for at least 6, a price the wallet can't check against the market."
        );
    }

    #[test]
    fn spot_orders_from_the_balance_are_weighed_against_it() {
        let held = |token: &str, amount: &str| {
            let mut c = ctx();
            c.balances = [(token.to_owned(), amount.to_owned())].into();
            c
        };
        // A buy holds 10 × 6 = 60 USDT and 0.06 of fee: more than half of 120.
        let a = grade(O::spot(true, true, "6", "10").msg(), &held(USDT, "120000000"));
        assert_eq!(rules(&a), ["most_of_balance", "spot_order"]);
        assert_eq!(
            said(&a, "most_of_balance"),
            "Puts more than half of this account's USDT into orders."
        );
        assert_eq!(
            a.findings.iter().find(|f| f.rule == "most_of_balance").unwrap().params["amount"],
            "60060000"
        );
        let a = grade(O::spot(true, true, "6", "10").msg(), &held(USDT, "120120000"));
        assert_eq!(rules(&a), ["spot_order"]);
        // A sell holds the base.
        let a = grade(
            O::spot(true, false, "6", "10").msg(),
            &held("inj", "9000000000000000000"),
        );
        assert!(said(&a, "more_than_balance").starts_with("Needs more INJ than this account holds for its orders"));
        // From another trading account, nothing comes from the balance.
        let a = grade(
            O {
                nonce: 1,
                ..O::spot(true, true, "6", "10")
            }
            .msg(),
            &held(USDT, "1"),
        );
        assert_eq!(rules(&a), ["spot_order"]);
    }

    #[test]
    fn perp_limit_orders_and_stops_say_what_they_do() {
        let a = grade(O::perp(true, true, "6.06", "10", "12.12").msg(), &ctx());
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["derivative_order"]));
        assert_eq!(
            said(&a, "derivative_order"),
            "Places a limit order to open a long of 10 on INJ/USDT PERP at up to 6.06, putting up 12.12 USDT of margin (5.0×)."
        );
        let a = grade(
            O {
                post_only: true,
                ..O::perp(true, false, "6.5", "10", "0")
            }
            .msg(),
            &ctx(),
        );
        assert_eq!(
            said(&a, "derivative_order"),
            "Places a post-only limit order (it only rests on the book) that reduces a long on INJ/USDT PERP: sells up to 10 for at least 6.5. It can't open a new position."
        );
        // A stop loss on a long, as the front end sends it: fires when the mark falls to 5.5,
        // then fills no worse than 1% past it. Weighed against its trigger, not the mark.
        let stop = |price: &'static str| {
            O {
                trigger: Some(Trigger {
                    kind: "stop".into(),
                    price: "5.5".into(),
                    rising: false,
                }),
                ..O::perp(false, false, price, "10", "0")
            }
            .msg()
        };
        let a = grade(stop("5.445"), &ctx());
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["derivative_order"]));
        assert_eq!(
            said(&a, "derivative_order"),
            "When the mark price falls to 5.5, reduces a long on INJ/USDT PERP: sells up to 10 for at least 5.445. It can't open a new position."
        );
        let a = grade(stop("4"), &ctx());
        assert_eq!(a.level, Level::Red);
        assert_eq!(
            said(&a, "order_price_far"),
            "Its worst price is 27.3% below its trigger price, 5.5: when it fires it can fill that far off."
        );
        // Without the market, still red, and the trigger is said.
        let a = grade(stop("5.445"), &Context::default());
        assert_eq!(
            said(&a, "order_unweighed"),
            "When the mark price falls to 5.5, sells 10 on market 0x9b99…5963 for at least 5.445, a price the wallet can't check against the market."
        );
    }

    #[test]
    fn a_sites_order_is_weighed_like_the_wallets_own() {
        let mut c = ctx();
        c.origin = Some("https://site.example".into());
        c.origin_known = true;
        let a = grade(O::perp(false, true, "6.06", "10", "12.12").msg(), &c);
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["derivative_order"]));
        let a = grade(O::spot(false, true, "6.06", "10").msg(), &c);
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["spot_order"]));
    }

    #[test]
    fn cancels_and_margin_moves() {
        let cancel = |owner: &str, nonce: u32| Msg::CancelOrder {
            sender: ME.into(),
            book: Book::Spot,
            market_id: SPOT.into(),
            subaccount_id: sub(owner, nonce),
            order_hash: String::new(),
            cid: "c1".into(),
        };
        let a = grade(cancel(MY_HEX, 0), &ctx());
        assert_eq!(
            (a.level, said(&a, "cancel_order").as_str()),
            (Level::Info, "Cancels an order on INJ/USDT.")
        );
        let a = grade(cancel(MY_HEX, 2), &Context::default());
        assert_eq!(
            said(&a, "cancel_order"),
            "Cancels an order on market 0x0611…08fe in trading account 2."
        );
        let other = "1111111111111111111111111111111111111111";
        let a = grade(cancel(other, 0), &ctx());
        assert_eq!((a.level, rules(&a)), (Level::Amber, vec!["exchange_order_other"]));

        let all = |spot: usize| Msg::CancelAllOrders {
            sender: ME.into(),
            subaccount_id: sub(MY_HEX, 0),
            spot_market_ids: vec![SPOT.into(); spot],
            derivative_market_ids: vec![PERP.into()],
        };
        assert_eq!(
            said(&grade(all(1), &ctx()), "cancel_all_orders"),
            "Cancels every order on INJ/USDT, INJ/USDT PERP."
        );
        assert_eq!(
            said(&grade(all(5), &ctx()), "cancel_all_orders"),
            "Cancels every order on INJ/USDT, INJ/USDT, INJ/USDT, INJ/USDT and 2 more markets."
        );

        let margin = |add: bool, source: u32| Msg::PositionMargin {
            sender: ME.into(),
            add,
            market_id: PERP.into(),
            source_subaccount_id: sub(MY_HEX, source),
            destination_subaccount_id: sub(MY_HEX, 0),
            amount: "70".into(),
        };
        let mut c = ctx();
        c.balances = [(USDT.to_owned(), "100000000".to_owned())].into();
        let a = grade(margin(true, 0), &c);
        assert_eq!(rules(&a), ["most_of_balance", "position_margin"]);
        assert_eq!(
            said(&a, "position_margin"),
            "Adds 70 USDT of margin to the INJ/USDT PERP position."
        );
        assert_eq!(
            said(&a, "most_of_balance"),
            "Puts more than half of this account's USDT into margin and fees."
        );
        // From another of the signer's trading accounts, nothing comes from the balance.
        assert_eq!(rules(&grade(margin(true, 1), &c)), ["position_margin"]);
        let a = grade(margin(false, 0), &c);
        assert_eq!(
            said(&a, "position_margin"),
            "Takes 70 USDT of margin out of the INJ/USDT PERP position: it moves closer to liquidation."
        );
        // Either side someone else's: amber.
        let mut theirs = margin(true, 0);
        if let Msg::PositionMargin {
            destination_subaccount_id,
            ..
        } = &mut theirs
        {
            *destination_subaccount_id = sub(other, 0);
        }
        let a = grade(theirs, &c);
        assert_eq!((a.level, rules(&a)), (Level::Amber, vec!["exchange_order_other"]));
        // Run-8: into an own trading account the wallet doesn't read, either way: amber, and a
        // decrease says where the margin goes.
        let moved = |add: bool, source: u32, destination: u32| Msg::PositionMargin {
            sender: ME.into(),
            add,
            market_id: PERP.into(),
            source_subaccount_id: sub(MY_HEX, source),
            destination_subaccount_id: sub(MY_HEX, destination),
            amount: "70".into(),
        };
        for (add, source, destination) in [(true, 1, 10), (false, 1, 10), (false, 1, 0x1000), (true, 0, u32::MAX)] {
            let a = grade(moved(add, source, destination), &c);
            assert_eq!(
                (a.level, rules(&a).contains(&"position_margin_unshown")),
                (Level::Amber, true),
                "{add} {source} {destination}"
            );
        }
        let a = grade(moved(false, 1, 10), &c);
        assert_eq!(
            said(&a, "position_margin"),
            "Takes 70 USDT of margin out of the INJ/USDT PERP position in trading account 1 into trading account 10: it moves closer to liquidation."
        );
        let a = grade(moved(false, 1, 9), &c);
        assert_eq!((a.level, rules(&a)), (Level::Info, vec!["position_margin"]));
        assert!(said(&a, "position_margin").contains(" into trading account 9:"));
    }
}
