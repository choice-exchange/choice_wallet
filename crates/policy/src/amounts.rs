//! Amounts leaving the account, against its balances.

use std::collections::{BTreeMap, BTreeSet};

use choice_wallet_core::address::parse_injective;
use choice_wallet_evm::U256;
use serde_json::{Value, json};

use crate::{Context, Finding, Level, finding};

/// 2^100: amounts at or above this are treated as unlimited. It's above any real balance
/// of an 18-decimal token (10^12 tokens), and below the sentinels dapps use (2^128 - 1,
/// 2^160 - 1, 2^256 - 1).
pub(crate) const UNLIMITED: U256 = {
    let mut b = [0u8; 32];
    b[19] = 1 << 4;
    U256::from_be_bytes(b)
};

/// Decimal string, `0x` hex, or a JSON number.
pub(crate) fn parse(v: &Value) -> Option<U256> {
    match v {
        Value::String(s) => match s.strip_prefix("0x") {
            Some(h) if !h.is_empty() && h.len() <= 64 => {
                let trimmed = h.trim_start_matches('0');
                U256::from_quantity(&format!("0x{}", if trimmed.is_empty() { "0" } else { trimmed })).ok()
            }
            Some(_) => None,
            None => U256::from_dec_str(s).ok(),
        },
        Value::Number(n) => n.as_u64().map(|n| U256::from_u128(n.into())),
        _ => None,
    }
}

/// A plain decimal ("12.5") in base units of a token with `decimals` places, rounded up;
/// `None` when it isn't one.
pub(crate) fn decimal_units(s: &str, decimals: u32) -> Option<U256> {
    let (int, frac) = plain(s)?;
    let places = decimals as usize;
    let (kept, rest) = frac.split_at(frac.len().min(places));
    // The amount parser takes canonical decimals only: no leading zero.
    let joined = format!("{int}{kept:0<places$}");
    let trimmed = joined.trim_start_matches('0');
    let units = U256::from_dec_str(if trimmed.is_empty() { "0" } else { trimmed }).ok()?;
    if rest.bytes().any(|b| b != b'0') {
        units.checked_add(&U256::from_u128(1))
    } else {
        Some(units)
    }
}

/// "12.5" as ("12", "5"); `None` unless it is digits with at most one point inside.
fn plain(s: &str) -> Option<(&str, &str)> {
    let (int, frac) = s.split_once('.').unwrap_or((s, ""));
    let digits = |d: &str| d.bytes().all(|b| b.is_ascii_digit());
    (!int.is_empty() && digits(int) && digits(frac) && !(s.contains('.') && frac.is_empty())).then_some((int, frac))
}

/// The product of plain decimals (price × quantity × fee rate) in base units of a token with
/// `decimals` places, rounded up; `None` when one isn't a plain decimal or it doesn't fit.
pub(crate) fn product_units(factors: &[&str], decimals: u32) -> Option<u128> {
    let mut mantissa: u128 = 1;
    let mut scale: u32 = 0;
    for f in factors {
        let (int, frac) = plain(f)?;
        mantissa = mantissa.checked_mul(format!("{int}{frac}").parse().ok()?)?;
        scale = scale.checked_add(u32::try_from(frac.len()).ok()?)?;
    }
    if decimals >= scale {
        mantissa.checked_mul(10u128.checked_pow(decimals - scale)?)
    } else {
        Some(mantissa.div_ceil(10u128.checked_pow(scale - decimals)?))
    }
}

fn key(token: &str) -> String {
    match parse_injective(token) {
        Ok(a) => a.to_checksum_hex().to_lowercase(),
        Err(_) => token.to_owned(),
    }
}

/// `ctx.balances` by normalized key, and `ctx.balances_unread` as normalized keys, each worked
/// out once per context: the first balance for a key wins, as a scan in order would find it
/// (run-8: each lookup normalized every key, so a site's long coin list times its own CW20
/// spends stalled the worker for seconds; run-9: the unread list did the same).
#[derive(Default)]
pub struct BalanceKeys(
    std::cell::OnceCell<BTreeMap<String, Option<U256>>>,
    std::cell::OnceCell<BTreeSet<String>>,
);

// Derived data, as `AddressForms` is: a copy works it out again, and it never makes two
// contexts differ.
impl Clone for BalanceKeys {
    fn clone(&self) -> Self {
        Self::default()
    }
}
impl PartialEq for BalanceKeys {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}
impl Eq for BalanceKeys {}
impl std::fmt::Debug for BalanceKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BalanceKeys")
    }
}

pub(crate) fn balance(ctx: &Context, token: &str) -> Option<U256> {
    let keyed = ctx.balance_keys.0.get_or_init(|| {
        let mut m = BTreeMap::new();
        for (t, a) in &ctx.balances {
            m.entry(key(t)).or_insert_with(|| U256::from_dec_str(a).ok());
        }
        m
    });
    keyed.get(&key(token)).copied().flatten()
}

/// Whether the host asked for `token`'s balance and couldn't read it: weighed as unknown,
/// never as nothing to weigh (run-7, run-8 NV12). A bank denom is unread with the bank's read;
/// a CW20 or ERC20 contract (`inj1…`, `0x…`: no bank denom starts so) only by name, since each
/// is read on its own.
pub(crate) fn balance_unread(ctx: &Context, token: &str) -> bool {
    let unread = ctx.balance_keys.1.get_or_init(|| {
        ctx.balances_unread
            .iter()
            .map(|c| key(c).to_ascii_lowercase())
            .collect()
    });
    unread.contains(&key(token).to_ascii_lowercase())
        || (ctx.bank_unread && !token.starts_with("0x") && !token.starts_with("inj1"))
}

/// What a token's total is for, as the warnings name it: sent, or held by the orderbook
/// (a position's margin, or what a spot order trades), which backs a trade rather than
/// going to anyone. Ordered: a total with an order's hold in it is named for the orders.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Use {
    /// Into the signer's own trading account: still its own, so only "more than it holds"
    /// applies, not "most of the balance".
    Move,
    Send,
    Margin,
    Order,
}

/// Totals per token, and what each is for.
#[derive(Default)]
pub(crate) struct Outflows(BTreeMap<String, (String, U256, Use)>);

impl Outflows {
    pub(crate) fn add(&mut self, token: &str, amount: U256) {
        self.add_as(token, amount, Use::Send);
    }

    fn add_as(&mut self, token: &str, amount: U256, used: Use) {
        let entry = self
            .0
            .entry(key(token))
            .or_insert_with(|| (token.to_owned(), U256::ZERO, used));
        entry.1 = entry.1.checked_add(&amount).unwrap_or(U256::MAX);
        entry.2 = entry.2.max(used);
    }

    /// A derivative order's margin and the most its fee can be, or margin added to a
    /// position, taken from the balance.
    pub(crate) fn add_margin(&mut self, token: &str, amount: U256) {
        self.add_as(token, amount, Use::Margin);
    }

    /// Coins the signer moves from its balance into one of its own trading accounts.
    pub(crate) fn add_move(&mut self, token: &str, amount: &str) {
        if let Ok(a) = U256::from_dec_str(amount) {
            self.add_as(token, a, Use::Move);
        }
    }

    /// What a spot order holds from the balance: a buy's quote and the most its fee can be,
    /// a sell's base.
    pub(crate) fn add_order(&mut self, token: &str, amount: U256) {
        self.add_as(token, amount, Use::Order);
    }

    pub(crate) fn add_str(&mut self, token: &str, amount: &str) {
        if let Ok(a) = U256::from_dec_str(amount) {
            self.add(token, a);
        }
    }

    /// Amber when a token's total is more than half its balance.
    pub(crate) fn check(&self, ctx: &Context, out: &mut Vec<Finding>) {
        for (token, total, used) in self.0.values() {
            let Some(bal) = balance(ctx, token) else {
                // A balance the host asked for and couldn't read (past the review's cap, or
                // the read failed) is not one with nothing to weigh: run-7 said so for an
                // allowance, run-8 for what is sent, burned or held too.
                if *used != Use::Move && balance_unread(ctx, token) {
                    out.push(finding(
                        "balance_unread",
                        Level::Amber,
                        format!(
                            "Spends {}, and the wallet couldn't read how much of it this account holds.",
                            ctx.token_name(token)
                        ),
                        json!({ "token": token, "amount": total.to_string() }),
                    ));
                }
                continue;
            };
            let params = json!({ "token": token, "amount": total.to_string(), "balance": bal.to_string() });
            let name = ctx.token_name(token);
            let held = match used {
                Use::Send | Use::Move => None,
                Use::Margin => Some("margin and fees"),
                Use::Order => Some("orders"),
            };
            if *total > bal {
                out.push(finding(
                    "more_than_balance",
                    Level::Amber,
                    match held {
                        Some(what) => {
                            format!("Needs more {name} than this account holds for its {what}, so it will likely fail.")
                        }
                        None if *used == Use::Move => {
                            format!("Moves more {name} than this account holds, so it will likely fail.")
                        }
                        None => format!("Spends more {name} than this account holds, so it will likely fail."),
                    },
                    params,
                ));
            } else if *used != Use::Move && total.checked_add(total).is_none_or(|double| double > bal) {
                out.push(finding(
                    "most_of_balance",
                    Level::Amber,
                    match held {
                        Some(what) => format!("Puts more than half of this account's {name} into {what}."),
                        None => format!("Sends more than half of this account's {name}."),
                    },
                    params,
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlimited_threshold() {
        assert_eq!(UNLIMITED.to_string(), "1267650600228229401496703205376");
        assert!(parse(&json!("0xffffffffffffffffffffffffffffffffffffffff")).unwrap() > UNLIMITED);
        assert!(parse(&json!("1000000000000000000000000")).unwrap() < UNLIMITED);
        assert_eq!(parse(&json!(5)), Some(U256::from_u128(5)));
        assert_eq!(parse(&json!("0x0005")), Some(U256::from_u128(5)));
        assert_eq!(parse(&json!("05")), None);
    }

    #[test]
    fn half_and_over_balance() {
        let ctx = Context {
            balances: [("inj".to_owned(), "100".to_owned())].into(),
            ..Default::default()
        };
        let check = |amounts: &[&str]| {
            let mut o = Outflows::default();
            for a in amounts {
                o.add_str("inj", a);
            }
            let mut out = vec![];
            o.check(&ctx, &mut out);
            out.first().map(|f| f.rule)
        };
        assert_eq!(check(&["50"]), None);
        assert_eq!(check(&["30", "21"]), Some("most_of_balance"));
        assert_eq!(check(&["101"]), Some("more_than_balance"));
    }

    /// Run-8: the balances are keyed once per context. A lookup in either form of an address
    /// finds the first entry for it, as the scan did, and a site's long coin list against 64
    /// address-shaped keys no longer normalizes every key for every coin.
    #[test]
    fn balances_are_keyed_once() {
        use choice_wallet_core::EthAddress;
        let a = EthAddress::from_bytes([0x11; 20]);
        let mut balances: BTreeMap<String, String> = (0..64u8)
            .map(|i| (EthAddress::from_bytes([i; 20]).to_inj(), "7".to_owned()))
            .collect();
        // Both forms of one address: the first in order wins (the checksum hex sorts first).
        balances.insert(a.to_checksum_hex(), "100".to_owned());
        balances.insert(a.to_inj(), "5".to_owned());
        let ctx = Context {
            balances,
            ..Default::default()
        };
        for form in [a.to_inj(), a.to_checksum_hex(), a.to_checksum_hex().to_lowercase()] {
            assert_eq!(balance(&ctx, &form), Some(U256::from_u128(100)), "{form}");
        }
        assert_eq!(balance(&ctx, "inj"), None);
        // A copy keys its own (derived data never travels with a clone).
        let mut copy = ctx.clone();
        copy.balances.insert(String::from("inj"), "3".to_owned());
        assert_eq!(balance(&copy, "inj"), Some(U256::from_u128(3)));
        // 20,000 coins against those keys: one map lookup each, about 70 ms in a debug build.
        // Before, each lookup normalized all 66 keys: 72 s here.
        let mut o = Outflows::default();
        for i in 0..20_000 {
            o.add_str(&format!("factory/{}/t{i}", a.to_inj()), "1");
        }
        let started = std::time::Instant::now();
        let mut out = vec![];
        o.check(&ctx, &mut out);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    }

    /// Run-9: the unread list is keyed once per context too. A site's CW20 spends past the
    /// host's read cap make that list long, and each outflow without a read balance asks it.
    #[test]
    fn unread_balances_are_keyed_once() {
        use choice_wallet_core::EthAddress;
        let unread: Vec<String> = (0..1_000u32)
            .map(|i| {
                let mut b = [0u8; 20];
                b[..4].copy_from_slice(&i.to_be_bytes());
                EthAddress::from_bytes(b).to_inj()
            })
            .collect();
        let a = EthAddress::from_bytes([0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        let ctx = Context {
            balances_unread: unread,
            ..Default::default()
        };
        // Every form of a listed contract is unread; another isn't.
        for form in [a.to_inj(), a.to_checksum_hex(), a.to_checksum_hex().to_lowercase()] {
            assert!(balance_unread(&ctx, &form), "{form}");
        }
        assert!(!balance_unread(&ctx, &EthAddress::from_bytes([0xee; 20]).to_inj()));
        // 20,000 coins without a read balance against those 1,000 keys: one set lookup each.
        // Before, each lookup normalized all 1,000: tens of seconds here.
        let mut o = Outflows::default();
        for i in 0..20_000 {
            o.add_str(&format!("factory/{}/t{i}", a.to_inj()), "1");
        }
        let started = std::time::Instant::now();
        let mut out = vec![];
        o.check(&ctx, &mut out);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
    }

    /// Run-8: a token the host couldn't read the balance of is weighed as unknown, not as
    /// nothing to weigh, for what is sent as for an allowance (run-7).
    #[test]
    fn an_unread_balance_is_said() {
        let cw = "inj1zz7ewwq7e5hr9jrz4mxhacgmhpqh3vk7tclw4w";
        let ctx = Context {
            balances_unread: vec![cw.to_owned()],
            ..Default::default()
        };
        let check = |ctx: &Context, used: fn(&mut Outflows)| {
            let mut o = Outflows::default();
            used(&mut o);
            let mut out = vec![];
            o.check(ctx, &mut out);
            out.iter().map(|f| (f.rule, f.level)).collect::<Vec<_>>()
        };
        let sent = |o: &mut Outflows| o.add_str("inj1zz7ewwq7e5hr9jrz4mxhacgmhpqh3vk7tclw4w", "400");
        assert_eq!(check(&ctx, sent), [("balance_unread", Level::Amber)]);
        // Read, it is weighed as before; neither read nor asked for, nothing to weigh.
        let read = Context {
            balances: [(cw.to_owned(), "500".to_owned())].into(),
            ..ctx.clone()
        };
        assert_eq!(check(&read, sent), [("most_of_balance", Level::Amber)]);
        assert_eq!(check(&Context::default(), sent), []);
        // Run-8 NV12: the bank's read failed: a bank denom, and Injective's coin, are unread;
        // a CW20 is read on its own, so the bank's failure says nothing of it.
        let bank = Context {
            bank_unread: true,
            ..Default::default()
        };
        let inj = |o: &mut Outflows| o.add_str("inj", "400");
        let factory = |o: &mut Outflows| o.add_str("factory/inj1zz7ewwq7e5hr9jrz4mxhacgmhpqh3vk7tclw4w/t", "1");
        let native = |o: &mut Outflows| o.add_str("native", "1");
        for used in [inj, factory, native] {
            assert_eq!(check(&bank, used), [("balance_unread", Level::Amber)]);
        }
        assert_eq!(check(&bank, sent), []);
        // A contract named unread in another case or form is the same contract.
        let upper = Context {
            balances_unread: vec!["0xABCDEF0000000000000000000000000000000001".into()],
            ..Default::default()
        };
        let erc20 = |o: &mut Outflows| o.add_str("0xabcdef0000000000000000000000000000000001", "1");
        assert_eq!(check(&upper, erc20), [("balance_unread", Level::Amber)]);
    }

    #[test]
    fn decimals_in_base_units() {
        let u = |s: &str, d: u32| decimal_units(s, d).map(|v| v.to_string());
        assert_eq!(u("30.444799", 6).as_deref(), Some("30444799"));
        assert_eq!(u("12", 6).as_deref(), Some("12000000"));
        assert_eq!(u("0.0000001", 6).as_deref(), Some("1"));
        assert_eq!(u("1.50000000", 2).as_deref(), Some("150"));
        assert_eq!(u("7", 0).as_deref(), Some("7"));
        for bad in ["", ".5", "5.", "-1", "1e3", "1.2.3"] {
            assert_eq!(u(bad, 6), None, "{bad}");
        }
        // 6.06 × 10 × 0.0005 is 0.0303 exactly (floats make it 0.030299999999999997).
        assert_eq!(product_units(&["6.06", "10", "0.0005"], 6), Some(30300));
        assert_eq!(product_units(&["6.06", "10", "0.000511"], 6), Some(30967)); // 0.0309666, up
        assert_eq!(product_units(&["2", "3"], 0), Some(6));
        assert_eq!(product_units(&["1e-7", "1"], 6), None);
    }
}
