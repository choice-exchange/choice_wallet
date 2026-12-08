//! Liquidity positions in Choice's EVM pools (a PancakeSwap Infinity deployment), read from
//! and built as the calldata a wallet signs.
//!
//! The `CLPositionManager` takes `modifyLiquidities(bytes payload, uint256 deadline)`, whose
//! payload is `abi.encode(bytes actions, bytes[] params)`: one action code per byte, each with
//! its parameters. The wallet makes, and reads closely, one plan only:
//!
//! - `CL_DECREASE_LIQUIDITY(tokenId, liquidity, amount0Min, amount1Min, hookData)`: takes
//!   `liquidity` out of the position (none: only its fees), with a floor on each token and no
//!   hook data. The manager checks the caller owns the position or is approved for it.
//! - `TAKE_PAIR(currency0, currency1, to)`: pays both of the pool's tokens, everything the
//!   decrease freed and the fees owed, to `to`. Any other pair leaves the deltas unpaid and
//!   the whole call reverts.
//!
//! So what leaves the pool goes to `to`, and nowhere else.
//!
//! And to add, one more:
//!
//! - `CL_INCREASE_LIQUIDITY(tokenId, liquidity, amount0Max, amount1Max, hookData)`: adds
//!   `liquidity` to the position, reverting if it would cost more than either cap; settling
//!   also collects the fees owed.
//! - `CLOSE_CURRENCY(currency)` for each of the pool's tokens: pays what is owed from the
//!   caller (through Permit2, the manager the spender) or, when the fees collected cover more
//!   than that, pays the rest to the caller. `SETTLE_PAIR` would revert there (checked:
//!   `DeltaNotNegative` for #77, whose fees exceed a small increase's cost).
//!
//! So at most the caps leave, and only to the pool. Codes from PancakeSwap's
//! infinity-periphery `Actions.sol`; checked 2026-12-07 against the mainnet manager with
//! `eth_call` from position #77's owner: a fee collect and a half removal pass, while the
//! decrease alone (`CurrencyNotSettled`), more liquidity than held, and another caller
//! (`NotApproved`) revert.
//! The increase plan likewise: covered by fees it passes, past them it asks Permit2
//! (`AllowanceExpired` without an allowance), caps of zero revert, and another caller is
//! refused.
//!
//! Any other plan or encoding reads as `None` here and is graded as any call the wallet
//! can't read.

use choice_wallet_core::EthAddress;
use choice_wallet_evm::U256;
use choice_wallet_evm::abi::{self, Ty, Val};

use crate::choice::Choice;

/// `modifyLiquidities(bytes,uint256)`.
pub const MODIFY_LIQUIDITIES: [u8; 4] = [0xdd, 0x46, 0x50, 0x8f];
/// `CL_DECREASE_LIQUIDITY`.
const DECREASE: u8 = 0x01;
/// `TAKE_PAIR`.
const TAKE_PAIR: u8 = 0x11;
/// `CL_INCREASE_LIQUIDITY`.
const INCREASE: u8 = 0x00;
/// `CLOSE_CURRENCY`.
const CLOSE_CURRENCY: u8 = 0x12;

/// Liquidity (or only fees) taken out of one position and paid out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decrease {
    /// The position's NFT.
    pub token_id: U256,
    /// Liquidity taken out; zero takes only the fees owed.
    pub liquidity: U256,
    /// The least of token 0 the decrease may free (uint128), fees aside.
    pub amount0_min: U256,
    /// The least of token 1.
    pub amount1_min: U256,
    /// The pool's token 0, paid out; the zero address is INJ.
    pub currency0: EthAddress,
    /// The pool's token 1.
    pub currency1: EthAddress,
    /// Who receives both.
    pub recipient: EthAddress,
    /// Unix seconds.
    pub deadline: U256,
}

impl Decrease {
    /// Only the fees owed: no liquidity comes out.
    pub fn collects_only(&self) -> bool {
        self.liquidity.is_zero()
    }
}

fn address_word(a: &EthAddress) -> Val {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a.as_bytes());
    Val::Word(w)
}

/// The calldata of `d`, to the position manager.
pub fn decrease_calldata(d: &Decrease) -> Option<Vec<u8>> {
    let fits128 = |v: &U256| v.to_be_bytes()[..16].iter().all(|&b| b == 0);
    if !fits128(&d.amount0_min) || !fits128(&d.amount1_min) {
        return None;
    }
    let decrease = abi::encode(&[
        Val::Word(d.token_id.to_be_bytes()),
        Val::Word(d.liquidity.to_be_bytes()),
        Val::Word(d.amount0_min.to_be_bytes()),
        Val::Word(d.amount1_min.to_be_bytes()),
        Val::Bytes(Vec::new()),
    ]);
    let take = abi::encode(&[
        address_word(&d.currency0),
        address_word(&d.currency1),
        address_word(&d.recipient),
    ]);
    let payload = abi::encode(&[
        Val::Bytes(vec![DECREASE, TAKE_PAIR]),
        Val::Array(vec![Val::Bytes(decrease), Val::Bytes(take)]),
    ]);
    let mut out = MODIFY_LIQUIDITIES.to_vec();
    out.extend(abi::encode(&[Val::Bytes(payload), Val::Word(d.deadline.to_be_bytes())]));
    Some(out)
}

/// Read calldata sent to `to` with `value` as a decrease of one position paid out: `None` if
/// `to` isn't Choice's position manager on this network, or the call isn't exactly that plan,
/// canonically encoded, with no INJ attached.
pub fn decrease(choice: &Choice, to: &EthAddress, value: U256, data: &[u8]) -> Option<Decrease> {
    if choice.cl_position_manager()? != *to || !value.is_zero() {
        return None;
    }
    let (sel, args) = data.split_first_chunk::<4>()?;
    if *sel != MODIFY_LIQUIDITIES {
        return None;
    }
    let v = abi::decode(&[Ty::Bytes, Ty::Word], args).ok()?;
    let deadline = v[1].uint().ok()?;
    let plan = abi::decode(&[Ty::Bytes, Ty::Array(&Ty::Bytes)], v[0].bytes().ok()?).ok()?;
    let params = plan[1].array().ok()?;
    if plan[0].bytes().ok()? != [DECREASE, TAKE_PAIR] || params.len() != 2 {
        return None;
    }
    let dec = abi::decode(
        &[Ty::Word, Ty::Word, Ty::Word, Ty::Word, Ty::Bytes],
        params[0].bytes().ok()?,
    )
    .ok()?;
    if !dec[4].bytes().ok()?.is_empty() {
        return None;
    }
    let take = abi::decode(&[Ty::Word, Ty::Word, Ty::Word], params[1].bytes().ok()?).ok()?;
    Some(Decrease {
        token_id: dec[0].uint().ok()?,
        liquidity: dec[1].uint().ok()?,
        amount0_min: dec[2].uint_bits(128).ok()?,
        amount1_min: dec[3].uint_bits(128).ok()?,
        currency0: take[0].address().ok()?,
        currency1: take[1].address().ok()?,
        recipient: take[2].address().ok()?,
        deadline,
    })
}

/// Liquidity added to one position, paid for by the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Increase {
    /// The position's NFT.
    pub token_id: U256,
    /// Liquidity added.
    pub liquidity: U256,
    /// The most of token 0 it may cost (uint128).
    pub amount0_max: U256,
    /// The most of token 1.
    pub amount1_max: U256,
    /// The pool's token 0, settled; the zero address is INJ.
    pub currency0: EthAddress,
    /// The pool's token 1.
    pub currency1: EthAddress,
    /// Unix seconds.
    pub deadline: U256,
}

/// The calldata of `i`, to the position manager: `None` if a cap doesn't fit 128 bits.
pub fn increase_calldata(i: &Increase) -> Option<Vec<u8>> {
    let fits128 = |v: &U256| v.to_be_bytes()[..16].iter().all(|&b| b == 0);
    if !fits128(&i.amount0_max) || !fits128(&i.amount1_max) {
        return None;
    }
    let inc = abi::encode(&[
        Val::Word(i.token_id.to_be_bytes()),
        Val::Word(i.liquidity.to_be_bytes()),
        Val::Word(i.amount0_max.to_be_bytes()),
        Val::Word(i.amount1_max.to_be_bytes()),
        Val::Bytes(Vec::new()),
    ]);
    let payload = abi::encode(&[
        Val::Bytes(vec![INCREASE, CLOSE_CURRENCY, CLOSE_CURRENCY]),
        Val::Array(vec![
            Val::Bytes(inc),
            Val::Bytes(abi::encode(&[address_word(&i.currency0)])),
            Val::Bytes(abi::encode(&[address_word(&i.currency1)])),
        ]),
    ]);
    let mut out = MODIFY_LIQUIDITIES.to_vec();
    out.extend(abi::encode(&[Val::Bytes(payload), Val::Word(i.deadline.to_be_bytes())]));
    Some(out)
}

/// Read calldata sent to `to` with `value` as liquidity added to one position: `None` unless
/// it is exactly that plan at Choice's position manager, canonically encoded, closing two
/// different currencies, with no INJ attached.
pub fn increase(choice: &Choice, to: &EthAddress, value: U256, data: &[u8]) -> Option<Increase> {
    if choice.cl_position_manager()? != *to || !value.is_zero() {
        return None;
    }
    let (sel, args) = data.split_first_chunk::<4>()?;
    if *sel != MODIFY_LIQUIDITIES {
        return None;
    }
    let v = abi::decode(&[Ty::Bytes, Ty::Word], args).ok()?;
    let deadline = v[1].uint().ok()?;
    let plan = abi::decode(&[Ty::Bytes, Ty::Array(&Ty::Bytes)], v[0].bytes().ok()?).ok()?;
    let params = plan[1].array().ok()?;
    if plan[0].bytes().ok()? != [INCREASE, CLOSE_CURRENCY, CLOSE_CURRENCY] || params.len() != 3 {
        return None;
    }
    let inc = abi::decode(
        &[Ty::Word, Ty::Word, Ty::Word, Ty::Word, Ty::Bytes],
        params[0].bytes().ok()?,
    )
    .ok()?;
    if !inc[4].bytes().ok()?.is_empty() {
        return None;
    }
    let currency = |p: &Val| abi::decode(&[Ty::Word], p.bytes().ok()?).ok()?[0].address().ok();
    let (c0, c1) = (currency(&params[1])?, currency(&params[2])?);
    if c0 == c1 {
        return None;
    }
    Some(Increase {
        token_id: inc[0].uint().ok()?,
        liquidity: inc[1].uint().ok()?,
        amount0_max: inc[2].uint_bits(128).ok()?,
        amount1_max: inc[3].uint_bits(128).ok()?,
        currency0: c0,
        currency1: c1,
        deadline,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::choice::{MAINNET, TESTNET};

    fn addr(s: &str) -> EthAddress {
        EthAddress::parse_hex(s).unwrap()
    }

    fn pm() -> EthAddress {
        MAINNET.cl_position_manager().unwrap()
    }

    fn collect() -> Decrease {
        Decrease {
            token_id: U256::from_u128(77),
            liquidity: U256::ZERO,
            amount0_min: U256::ZERO,
            amount1_min: U256::ZERO,
            currency0: addr("0x0000000088827d2d103ee2d9A6b781773AE03FfB"),
            currency1: addr("0xa00C59fF5a080D2b954d0c75e46E22a0c371235a"),
            recipient: addr("0x585a878654400cc35c9fe533599194a43dcb4a89"),
            deadline: U256::from_u128(1_893_456_000),
        }
    }

    #[test]
    fn selector_is_the_signature() {
        assert_eq!(abi::selector("modifyLiquidities(bytes,uint256)"), MODIFY_LIQUIDITIES);
    }

    /// Byte for byte what `eth_call` accepted on mainnet from #77's owner (2026-12-07).
    #[test]
    fn builds_what_the_manager_took() {
        let data = decrease_calldata(&collect()).unwrap();
        let hex = choice_wallet_core::hexutil::encode(&data);
        let expected = concat!(
            "dd46508f",
            "0000000000000000000000000000000000000000000000000000000000000040",
            "0000000000000000000000000000000000000000000000000000000070dbd880",
            "0000000000000000000000000000000000000000000000000000000000000240",
            "0000000000000000000000000000000000000000000000000000000000000040",
            "0000000000000000000000000000000000000000000000000000000000000080",
            "0000000000000000000000000000000000000000000000000000000000000002",
            "0111000000000000000000000000000000000000000000000000000000000000",
            "0000000000000000000000000000000000000000000000000000000000000002",
            "0000000000000000000000000000000000000000000000000000000000000040",
            "0000000000000000000000000000000000000000000000000000000000000120",
            "00000000000000000000000000000000000000000000000000000000000000c0",
            "000000000000000000000000000000000000000000000000000000000000004d",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "00000000000000000000000000000000000000000000000000000000000000a0",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "0000000000000000000000000000000000000000000000000000000000000060",
            "0000000000000000000000000000000088827d2d103ee2d9a6b781773ae03ffb",
            "000000000000000000000000a00c59ff5a080d2b954d0c75e46e22a0c371235a",
            "000000000000000000000000585a878654400cc35c9fe533599194a43dcb4a89",
        );
        assert_eq!(hex, expected);
    }

    #[test]
    fn reads_what_it_builds() {
        let mut d = collect();
        d.liquidity = U256::from_u128(287_319_693_021);
        d.amount0_min = U256::from_u128(120_000_000_000_000_000);
        d.amount1_min = U256::from_u128(650_000);
        let data = decrease_calldata(&d).unwrap();
        assert_eq!(decrease(&MAINNET, &pm(), U256::ZERO, &data), Some(d.clone()));
        assert!(!d.collects_only());
        assert!(collect().collects_only());
    }

    #[test]
    fn reads_nothing_else() {
        let data = decrease_calldata(&collect()).unwrap();
        // Another contract, testnet (no manager pinned), or INJ attached.
        assert_eq!(
            decrease(
                &MAINNET,
                &addr("0x0000000088827d2d103ee2d9A6b781773AE03FfB"),
                U256::ZERO,
                &data
            ),
            None
        );
        assert_eq!(decrease(&TESTNET, &pm(), U256::ZERO, &data), None);
        assert_eq!(decrease(&MAINNET, &pm(), U256::from_u128(1), &data), None);
        // A trailing byte: not canonical.
        let mut longer = data.clone();
        longer.push(0);
        assert_eq!(decrease(&MAINNET, &pm(), U256::ZERO, &longer), None);
        // Another plan: the decrease alone, or a burn after it.
        let plan = |actions: Vec<u8>, params: Vec<Val>| {
            let payload = abi::encode(&[Val::Bytes(actions), Val::Array(params)]);
            let mut out = MODIFY_LIQUIDITIES.to_vec();
            out.extend(abi::encode(&[Val::Bytes(payload), Val::Word([0; 32])]));
            out
        };
        let dec = abi::encode(&[
            Val::Word([0; 32]),
            Val::Word([0; 32]),
            Val::Word([0; 32]),
            Val::Word([0; 32]),
            Val::Bytes(vec![]),
        ]);
        let take = abi::encode(&[Val::Word([0; 32]), Val::Word([0; 32]), Val::Word([0; 32])]);
        assert_eq!(
            decrease(
                &MAINNET,
                &pm(),
                U256::ZERO,
                &plan(vec![DECREASE], vec![Val::Bytes(dec.clone())])
            ),
            None
        );
        assert_eq!(
            decrease(
                &MAINNET,
                &pm(),
                U256::ZERO,
                &plan(
                    vec![DECREASE, TAKE_PAIR, 0x03],
                    vec![Val::Bytes(dec.clone()), Val::Bytes(take.clone()), Val::Bytes(vec![])]
                )
            ),
            None
        );
        assert!(
            decrease(
                &MAINNET,
                &pm(),
                U256::ZERO,
                &plan(
                    vec![DECREASE, TAKE_PAIR],
                    vec![Val::Bytes(dec), Val::Bytes(take.clone())]
                )
            )
            .is_some()
        );
        // Hook data, which a hook could act on.
        let hooked = abi::encode(&[
            Val::Word([0; 32]),
            Val::Word([0; 32]),
            Val::Word([0; 32]),
            Val::Word([0; 32]),
            Val::Bytes(vec![1]),
        ]);
        assert_eq!(
            decrease(
                &MAINNET,
                &pm(),
                U256::ZERO,
                &plan(vec![DECREASE, TAKE_PAIR], vec![Val::Bytes(hooked), Val::Bytes(take)])
            ),
            None
        );
    }

    fn add() -> Increase {
        Increase {
            token_id: U256::from_u128(77),
            liquidity: U256::from_u128(100_000_000_000),
            amount0_max: U256::from_u128(1_000_000_000_000_000_000),
            amount1_max: U256::from_u128(1_000_000_000),
            currency0: addr("0x0000000088827d2d103ee2d9A6b781773AE03FfB"),
            currency1: addr("0xa00C59fF5a080D2b954d0c75e46E22a0c371235a"),
            deadline: U256::from_u128(1_893_456_000),
        }
    }

    /// The plan `eth_call` took from #77's owner on mainnet (2026-12-07), as far as Permit2,
    /// which then asked for an allowance.
    #[test]
    fn builds_the_increase_the_manager_took() {
        let hex = choice_wallet_core::hexutil::encode(&increase_calldata(&add()).unwrap());
        assert_eq!(
            hex,
            "dd46508f00000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000070dbd88000000000000000000000000000000000000000000000000000000000000002600000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000030012120000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000004d000000000000000000000000000000000000000000000000000000174876e8000000000000000000000000000000000000000000000000000de0b6b3a7640000000000000000000000000000000000000000000000000000000000003b9aca0000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000088827d2d103ee2d9a6b781773ae03ffb0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000a00c59ff5a080d2b954d0c75e46e22a0c371235a"
        );
    }

    #[test]
    fn reads_the_increase_it_builds_and_nothing_else() {
        let data = increase_calldata(&add()).unwrap();
        assert_eq!(increase(&MAINNET, &pm(), U256::ZERO, &data), Some(add()));
        // An increase is no decrease, nor the reverse.
        assert_eq!(decrease(&MAINNET, &pm(), U256::ZERO, &data), None);
        assert_eq!(
            increase(&MAINNET, &pm(), U256::ZERO, &decrease_calldata(&collect()).unwrap()),
            None
        );
        assert_eq!(increase(&MAINNET, &pm(), U256::from_u128(1), &data), None);
        assert_eq!(increase(&TESTNET, &pm(), U256::ZERO, &data), None);
        // The same currency closed twice leaves the other owed: not this plan.
        let twice = Increase {
            currency1: add().currency0,
            ..add()
        };
        assert_eq!(
            increase(&MAINNET, &pm(), U256::ZERO, &increase_calldata(&twice).unwrap()),
            None
        );
        let mut big = add();
        big.amount1_max = U256::from_dec_str("340282366920938463463374607431768211456").unwrap();
        assert_eq!(increase_calldata(&big), None);
    }

    #[test]
    fn minimums_fit_uint128() {
        let mut d = collect();
        d.amount0_min = U256::from_dec_str("340282366920938463463374607431768211456").unwrap(); // 2^128
        assert_eq!(decrease_calldata(&d), None);
    }
}
