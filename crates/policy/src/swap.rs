//! Rules for swaps through Choice's aggregator or router (`choice_wallet_injective::choice`),
//! whoever built them: the wallet's own swap screen or a site.
//!
//! What a swap can't hide from its calldata, and is held to here:
//! - who receives the output (the aggregator names a recipient; the router pays the caller);
//! - the minimum, the one guard on what arrives;
//! - the fee, and who gets it;
//! - adapters, contracts handed the input mid-route, which the aggregator doesn't allowlist;
//! - a Permit2 allowance signed into the transaction.

use choice_wallet_core::EthAddress;
use choice_wallet_evm::U256;
use choice_wallet_injective::choice::{Choice, Executor, Swap, SwapError, Venue};
use serde_json::json;

use crate::amounts::UNLIMITED;
use crate::text::{date, short};
use crate::{Context, Finding, Level, finding};

fn executor_name(e: Executor) -> &'static str {
    match e {
        Executor::Aggregator => "Choice's aggregator",
        Executor::UniversalRouter => "Choice's router",
    }
}

/// How the rules name an address Choice pins on this network, if they do.
pub(crate) fn known_name(choice: &Choice, a: &EthAddress) -> Option<&'static str> {
    if *a == choice.permit2() {
        Some("Permit2")
    } else if choice.cl_position_manager() == Some(*a) {
        Some("Choice's position manager")
    } else {
        choice.executor(a).map(executor_name)
    }
}

/// Whether a swap pays its output to `from` (and so moves value without giving it away).
pub(crate) fn to_self(s: &Swap, from: &EthAddress) -> bool {
    s.recipient.is_none_or(|r| r == *from)
}

/// The swap screen's thresholds (ui/src/valueLost.tsx): a minimum that could lose this much
/// of the input's value is a warning, and this much is red.
pub(crate) const LOST_WARN_BPS: i64 = 500;
pub(crate) const LOST_RED_BPS: i64 = 2_000;

/// Findings about one Choice swap, sent from `from` with `value` attached.
pub(crate) fn swap(
    choice: &Choice,
    from: &EthAddress,
    value: U256,
    read: &Result<Swap, SwapError>,
    ctx: &Context,
    out: &mut Vec<Finding>,
) {
    let s = match read {
        Ok(s) => s,
        Err(e) => {
            out.push(finding(
                "swap_unreadable",
                Level::Red,
                "A call to Choice's swap contract that the wallet can't read.".into(),
                json!({ "reason": e.0 }),
            ));
            return;
        }
    };
    let who = executor_name(s.executor);
    let token = |a: &EthAddress| a.to_checksum_hex();
    out.push(finding(
        "swap",
        Level::Info,
        format!("A swap through {who}: at least the minimum shown arrives, or nothing happens."),
        json!({
            "executor": who,
            "token_in": token(&s.token_in),
            "token_out": token(&s.token_out),
            "amount_in": s.amount_in.to_string(),
            "minimum_out": s.minimum_out.to_string(),
        }),
    ));
    if let Some(r) = s.recipient
        && r != *from
    {
        let r = r.to_checksum_hex();
        out.push(finding(
            "swap_recipient",
            Level::Red,
            format!("This swap pays {}, not this account.", short(&r)),
            json!({ "recipient": r }),
        ));
    }
    if s.minimum_out.is_zero() {
        out.push(finding(
            "swap_no_minimum",
            Level::Red,
            "This swap has no minimum: it could return nothing.".into(),
            json!({}),
        ));
    }
    // A minimum guards the swap only as far as it is worth what goes in: a route through a
    // pool or pair the site chose can return exactly the minimum.
    if let Some(site) = &ctx.site_swap
        && !s.minimum_out.is_zero()
    {
        match site.lost_bps {
            Some(l) if l >= LOST_RED_BPS => out.push(finding(
                "swap_value_lost",
                Level::Red,
                format!("At the minimum shown, you could lose {}% of what you swap.", l / 100),
                json!({ "lost_bps": l }),
            )),
            Some(l) if l >= LOST_WARN_BPS => out.push(finding(
                "swap_value_lost",
                Level::Amber,
                format!("At the minimum shown, you could lose {}% of what you swap.", l / 100),
                json!({ "lost_bps": l }),
            )),
            Some(_) => {}
            None => out.push(finding(
                "swap_unweighed",
                Level::Amber,
                "The wallet can't price these tokens, so it can't check the minimum.".into(),
                json!({}),
            )),
        }
    }
    if s.fee_bps > 0 {
        let pct = format!("{}.{:02}%", s.fee_bps / 100, s.fee_bps % 100);
        let to = s.fee_recipient.map(|r| r.to_checksum_hex()).unwrap_or_default();
        let params = json!({ "fee_bps": s.fee_bps, "recipient": to });
        out.push(if s.fee_recipient == Some(choice.treasury()) {
            finding(
                "swap_fee",
                Level::Info,
                format!("Choice keeps {pct} of what this swap returns."),
                params,
            )
        } else {
            finding(
                "swap_fee_elsewhere",
                Level::Red,
                format!("{pct} of what this swap returns goes to {}.", short(&to)),
                params,
            )
        });
    }
    for v in &s.venues {
        if let Venue::Adapter { adapter } = v
            && !choice.trusts_adapter(adapter)
        {
            let a = adapter.to_checksum_hex();
            out.push(finding(
                "swap_adapter",
                Level::Red,
                format!(
                    "Hands your tokens to contract {} mid-swap, which the wallet doesn't know.",
                    short(&a)
                ),
                json!({ "adapter": a }),
            ));
        }
    }
    if s.executor == Executor::UniversalRouter && !value.is_zero() {
        out.push(finding(
            "swap_value",
            Level::Red,
            "Sends INJ that this swap doesn't use.".into(),
            json!({ "value": value.to_string() }),
        ));
    }
    if let Some(p) = &s.permit {
        let spender = p.spender.to_checksum_hex();
        let params = json!({
            "token": p.token.to_checksum_hex(),
            "spender": spender,
            "amount": p.amount.to_string(),
            "expiration": p.expiration,
        });
        let name = known_name(choice, &p.spender).map_or_else(|| short(&spender), str::to_owned);
        let until = until(p.expiration);
        out.push(if choice.executor(&p.spender) != Some(s.executor) {
            finding(
                "permit2_signature",
                Level::Red,
                format!("Also lets {name} spend your tokens through Permit2."),
                params,
            )
        } else if p.amount >= UNLIMITED {
            finding(
                "unlimited_permit",
                Level::Red,
                format!("Also lets {name} take ALL of this token through Permit2, {until}."),
                params,
            )
        } else {
            finding(
                "permit2_allowance",
                Level::Amber,
                format!("Also lets {name} spend this token up to the amount shown, {until}."),
                params,
            )
        });
    }
}

/// When a Permit2 allowance ends, in words: Permit2's largest expiry (2^48 − 1) never comes.
pub(crate) fn until(expiration: u64) -> String {
    if expiration >= (1 << 48) - 1 {
        return "until you revoke it".to_owned();
    }
    i64::try_from(expiration).map_or_else(|_| "for good".to_owned(), |t| format!("until {}", date(t)))
}

/// How a grant stands against what the account holds of its token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Held {
    /// Within the balance read, or no balance asked for.
    Within,
    /// More than the balance read.
    Over,
    /// The host asked for the balance and couldn't read it: weighed as unknown, never as
    /// within (run-8 NV12, run-9).
    Unread,
}

/// Findings about `Permit2.approve(token, spender, amount, expiration)`.
pub(crate) fn permit2_approve(
    choice: Option<&Choice>,
    token: &EthAddress,
    spender: &EthAddress,
    amount: U256,
    expiration: u64,
    own: bool,
    held: Held,
) -> Finding {
    let s = spender.to_checksum_hex();
    let name = choice
        .and_then(|c| known_name(c, spender))
        .map_or_else(|| short(&s), str::to_owned);
    let params = json!({ "token": token.to_checksum_hex(), "spender": s, "amount": amount.to_string(), "expiration": expiration });
    if amount.is_zero() {
        return finding(
            "allowance_revoke",
            Level::Info,
            format!("Removes {name}'s Permit2 allowance for this token."),
            params,
        );
    }
    let until = until(expiration);
    if amount >= UNLIMITED {
        finding(
            "permit2_allowance",
            Level::Red,
            format!("{name} could take ALL of this token through Permit2, {until}."),
            params,
        )
    } else if held == Held::Over {
        finding(
            "allowance_over_balance",
            Level::Red,
            format!("{name} could take more of this token through Permit2 than you hold now, {until}."),
            params,
        )
    } else if held == Held::Unread {
        finding(
            "allowance_over_balance",
            Level::Red,
            format!(
                "{name} could spend this token through Permit2, and the wallet couldn't read how much you hold, {until}."
            ),
            params,
        )
    } else if own && choice.and_then(|c| known_name(c, spender)).is_some() {
        // The wallet's own step for a swap or liquidity add, to Choice's contract, capped:
        // said, not warned of (a site's, or one to any other spender, stays amber).
        finding(
            "permit2_limited",
            Level::Info,
            format!("Lets {name} take up to this amount through Permit2, for a short time."),
            params,
        )
    } else {
        finding(
            "permit2_limited",
            Level::Amber,
            format!("{name} could spend this token through Permit2 up to the amount shown, {until}."),
            params,
        )
    }
}

#[cfg(test)]
mod until_tests {
    use super::until;

    #[test]
    fn permit2_expiry_in_words() {
        // Permit2's largest expiry never comes: no date 8 million years out.
        assert_eq!(until((1 << 48) - 1), "until you revoke it");
        assert_eq!(until(1_799_000_000), "until 2027-01-03");
    }
}
