//! Messages decoded from a transaction body.

use choice_wallet_core::hexutil;
use prost::Name;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use serde_json::value::RawValue;

use crate::Error;
use crate::canonical::decode_exact;
use crate::chain::Chain;
use crate::cosmwasm::{self, ContractCall};
use crate::gov::{self, VoteOption};
use crate::proto::cosmos::bank::v1beta1::{self as bank, MsgSend};
use crate::proto::cosmos::base::v1beta1::Coin as ProtoCoin;
use crate::proto::cosmos::{
    authz::v1beta1 as authz, distribution::v1beta1 as distribution, feegrant::v1beta1 as feegrant,
};
use crate::proto::cosmwasm::wasm::v1::{self as wasm, MsgExecuteContract};
use crate::staking;
use crate::wkt::Any;

/// A bank coin with a valid denom and a canonical positive amount. In JSON it reads
/// `{"denom": …, "amount": …}`, with the same checks.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "JsonCoin")]
pub struct Coin {
    denom: String,
    amount: String,
}

impl Coin {
    /// A coin of `amount` base units of `denom`.
    pub fn new(denom: &str, amount: &str) -> Result<Self, Error> {
        if !is_valid_denom(denom) {
            return Err(Error::Denom(denom.into()));
        }
        if !is_canonical_amount(amount) || amount == "0" {
            return Err(Error::Amount(amount.into()));
        }
        Ok(Self {
            denom: denom.into(),
            amount: amount.into(),
        })
    }

    /// The denom, e.g. `inj`, `peggy0x…`, `ibc/…`, `factory/…`, `erc20:0x…`.
    pub fn denom(&self) -> &str {
        &self.denom
    }

    /// The amount in base units, as a decimal string.
    pub fn amount(&self) -> &str {
        &self.amount
    }

    pub(crate) fn to_proto(&self) -> ProtoCoin {
        ProtoCoin {
            denom: self.denom.clone(),
            amount: self.amount.clone(),
        }
    }

    fn from_proto(c: ProtoCoin) -> Result<Self, Error> {
        Self::new(&c.denom, &c.amount)
    }
}

/// A coin as it appears in JSON sign paths (`{"denom": …, "amount": …}`, either order),
/// before its checks.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct JsonCoin {
    denom: String,
    amount: String,
}

/// Check coins read from JSON.
pub(crate) fn coins_from_json(coins: Vec<JsonCoin>) -> Result<Vec<Coin>, Error> {
    coins.into_iter().map(Coin::try_from).collect()
}

impl TryFrom<JsonCoin> for Coin {
    type Error = Error;

    fn try_from(c: JsonCoin) -> Result<Self, Error> {
        Coin::new(&c.denom, &c.amount)
    }
}

/// The tokenfactory module's `MsgChangeAdmin`, written here from the wire format (Injective's
/// module is BUSL-licensed, so its `.proto` isn't vendored). Each chain's module has its own
/// package name, given by [`Chain::tokenfactory`].
#[derive(Clone, PartialEq, prost::Message)]
struct TokenfactoryMsgChangeAdmin {
    #[prost(string, tag = "1")]
    sender: String,
    #[prost(string, tag = "2")]
    denom: String,
    #[prost(string, tag = "3")]
    new_admin: String,
}

/// Injective's exchange `MsgWithdraw` (v2): move coins from a trading subaccount back to the
/// bank balance. Written from the wire format, like the tokenfactory message.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgWithdraw {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) subaccount_id: String,
    #[prost(message, optional, tag = "3")]
    pub(crate) amount: Option<ProtoCoin>,
}

/// `/injective.exchange.v2.MsgWithdraw`.
pub const EXCHANGE_WITHDRAW: &str = "/injective.exchange.v2.MsgWithdraw";

/// Injective's exchange `MsgDeposit` (v2): move coins from the bank balance into a trading
/// subaccount, the sender's own or (named in full) anyone's. Not the default subaccount: that
/// one trades from the bank balance itself.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgDeposit {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) subaccount_id: String,
    #[prost(message, optional, tag = "3")]
    pub(crate) amount: Option<ProtoCoin>,
}

/// `/injective.exchange.v2.MsgDeposit`.
pub const EXCHANGE_DEPOSIT: &str = "/injective.exchange.v2.MsgDeposit";

/// Injective's exchange `MsgSubaccountTransfer` (v2): coins from one of the sender's trading
/// subaccounts to another of its own (the chain refuses another owner's, and the default).
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgSubaccountTransfer {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) source_subaccount_id: String,
    #[prost(string, tag = "3")]
    pub(crate) destination_subaccount_id: String,
    #[prost(message, optional, tag = "4")]
    pub(crate) amount: Option<ProtoCoin>,
}

/// `/injective.exchange.v2.MsgSubaccountTransfer`.
pub const EXCHANGE_SUBACCOUNT_TRANSFER: &str = "/injective.exchange.v2.MsgSubaccountTransfer";

/// Injective's wasmx `MsgExecuteContractCompat`: a contract call with the contract message and
/// the funds as strings, so EIP-712 can carry it. The chain runs it as wasmd's
/// `MsgExecuteContract` with the same sender, contract and message, and the funds parsed
/// (`keeper/msg_server.go` `ExecuteContractCompat`). Written from the wire format in
/// `proto/injective/wasmx/v1/tx.proto`, like the exchange messages.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct WasmxMsgExecuteContractCompat {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) contract: String,
    #[prost(string, tag = "3")]
    pub(crate) msg: String,
    #[prost(string, tag = "4")]
    pub(crate) funds: String,
}

/// `/injective.wasmx.v1.MsgExecuteContractCompat`.
pub const EXECUTE_CONTRACT_COMPAT: &str = "/injective.wasmx.v1.MsgExecuteContractCompat";

/// `MsgExecuteContractCompat.funds` as the coins the call carries: `"0"` (what dapps send)
/// or empty for none, else `<amount><denom>` joined by commas (`"5inj,7peggy0x…"`).
///
/// The chain is looser (`sdk.ParseCoinsNormalized`): it trims spaces, truncates decimal
/// amounts, drops zero coins and sorts. Only the one spelling with none of that is read:
/// whole canonical amounts above zero, no spaces, each denom once, at most
/// [`MAX_COMPAT_COINS`] of them. `None` for any other string, which the wallet then shows
/// unread rather than guess what the chain makes of it.
pub(crate) fn compat_funds(s: &str) -> Option<Vec<Coin>> {
    if s.is_empty() || s == "0" {
        return Some(Vec::new());
    }
    let mut coins: Vec<Coin> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for part in s.split(',') {
        if coins.len() == MAX_COMPAT_COINS {
            return None;
        }
        // Every byte before the first non-digit is ASCII, so this is a character boundary.
        let at = part.bytes().position(|b| !b.is_ascii_digit())?;
        let (amount, denom) = part.split_at(at);
        let coin = Coin::new(denom, amount).ok()?;
        if !seen.insert(coin.denom.clone()) {
            return None;
        }
        coins.push(coin);
    }
    Some(coins)
}

/// The most coins a Compat `funds` string is read with. A site's string is decoded in the
/// shared worker on every review, so its cost must stay small whatever the site writes; no
/// real call carries anywhere near this many denoms, and more reads as unread (red).
const MAX_COMPAT_COINS: usize = 64;

/// Injective's exchange `OrderInfo` (v2). `price` and `quantity` are `LegacyDec`s, which go on
/// the wire as the value times 10^18 in decimal digits ("1.5" is "1500000000000000000"),
/// in human-readable units (v2: a price in the quote token, not its base units).
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeOrderInfo {
    #[prost(string, tag = "1")]
    pub(crate) subaccount_id: String,
    #[prost(string, tag = "2")]
    pub(crate) fee_recipient: String,
    #[prost(string, tag = "3")]
    pub(crate) price: String,
    #[prost(string, tag = "4")]
    pub(crate) quantity: String,
    #[prost(string, tag = "5")]
    pub(crate) cid: String,
}

/// Injective's exchange `DerivativeOrder` (v2). `trigger_price` is a nullable `LegacyDec`:
/// absent, or "0" as Injective's front end sends a plain order, unless a stop or take;
/// `expiration_block` is zero unless set.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeDerivativeOrder {
    #[prost(string, tag = "1")]
    pub(crate) market_id: String,
    #[prost(message, optional, tag = "2")]
    pub(crate) order_info: Option<ExchangeOrderInfo>,
    #[prost(int32, tag = "3")]
    pub(crate) order_type: i32,
    #[prost(string, tag = "4")]
    pub(crate) margin: String,
    #[prost(string, optional, tag = "5")]
    pub(crate) trigger_price: Option<String>,
    #[prost(int64, tag = "6")]
    pub(crate) expiration_block: i64,
}

/// Injective's exchange `MsgCreateDerivativeMarketOrder` (v2), from the wire format in
/// InjectiveLabs/sdk-go `proto/injective/exchange/v2/{tx,order}.proto`.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgCreateDerivativeMarketOrder {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(message, optional, tag = "2")]
    pub(crate) order: Option<ExchangeDerivativeOrder>,
}

/// `/injective.exchange.v2.MsgCreateDerivativeMarketOrder`.
pub const DERIVATIVE_MARKET_ORDER: &str = "/injective.exchange.v2.MsgCreateDerivativeMarketOrder";
/// `/injective.exchange.v2.MsgCreateDerivativeLimitOrder`: the same wire format as the market
/// order's.
pub const DERIVATIVE_LIMIT_ORDER: &str = "/injective.exchange.v2.MsgCreateDerivativeLimitOrder";

/// Injective's exchange `SpotOrder` (v2). Like a derivative order without margin; a spot
/// order is never conditional, so its trigger is absent or "0".
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeSpotOrder {
    #[prost(string, tag = "1")]
    pub(crate) market_id: String,
    #[prost(message, optional, tag = "2")]
    pub(crate) order_info: Option<ExchangeOrderInfo>,
    #[prost(int32, tag = "3")]
    pub(crate) order_type: i32,
    #[prost(string, optional, tag = "4")]
    pub(crate) trigger_price: Option<String>,
    #[prost(int64, tag = "5")]
    pub(crate) expiration_block: i64,
}

/// Injective's exchange `MsgCreateSpotLimitOrder` and `MsgCreateSpotMarketOrder` (v2): one
/// wire format.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgCreateSpotOrder {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(message, optional, tag = "2")]
    pub(crate) order: Option<ExchangeSpotOrder>,
}

/// `/injective.exchange.v2.MsgCreateSpotLimitOrder`.
pub const SPOT_LIMIT_ORDER: &str = "/injective.exchange.v2.MsgCreateSpotLimitOrder";
/// `/injective.exchange.v2.MsgCreateSpotMarketOrder`.
pub const SPOT_MARKET_ORDER: &str = "/injective.exchange.v2.MsgCreateSpotMarketOrder";

/// Injective's exchange `MsgCancelSpotOrder` (v2).
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgCancelSpotOrder {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) market_id: String,
    #[prost(string, tag = "3")]
    pub(crate) subaccount_id: String,
    #[prost(string, tag = "4")]
    pub(crate) order_hash: String,
    #[prost(string, tag = "5")]
    pub(crate) cid: String,
}

/// Injective's exchange `MsgCancelDerivativeOrder` (v2): a spot cancel and which kinds of
/// order the hash may name (`OrderMask`).
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgCancelDerivativeOrder {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) market_id: String,
    #[prost(string, tag = "3")]
    pub(crate) subaccount_id: String,
    #[prost(string, tag = "4")]
    pub(crate) order_hash: String,
    #[prost(int32, tag = "5")]
    pub(crate) order_mask: i32,
    #[prost(string, tag = "6")]
    pub(crate) cid: String,
}

/// `/injective.exchange.v2.MsgCancelSpotOrder`.
pub const CANCEL_SPOT_ORDER: &str = "/injective.exchange.v2.MsgCancelSpotOrder";
/// `/injective.exchange.v2.MsgCancelDerivativeOrder`.
pub const CANCEL_DERIVATIVE_ORDER: &str = "/injective.exchange.v2.MsgCancelDerivativeOrder";

/// Injective's exchange `MsgBatchUpdateOrders` (v2). The wallet reads one shape: cancel every
/// order on some spot and derivative markets, and nothing else. The other fields are lists of
/// messages (orders and cancels by hash), kept as their bytes here so that a batch carrying
/// them still decodes byte for byte, and is shown unread.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgBatchUpdateOrders {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) subaccount_id: String,
    #[prost(string, repeated, tag = "3")]
    pub(crate) spot_market_ids_to_cancel_all: Vec<String>,
    #[prost(string, repeated, tag = "4")]
    pub(crate) derivative_market_ids_to_cancel_all: Vec<String>,
    #[prost(bytes = "vec", repeated, tag = "5")]
    pub(crate) spot_orders_to_cancel: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "6")]
    pub(crate) derivative_orders_to_cancel: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "7")]
    pub(crate) spot_orders_to_create: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "8")]
    pub(crate) derivative_orders_to_create: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "9")]
    pub(crate) binary_options_orders_to_cancel: Vec<Vec<u8>>,
    #[prost(string, repeated, tag = "10")]
    pub(crate) binary_options_market_ids_to_cancel_all: Vec<String>,
    #[prost(bytes = "vec", repeated, tag = "11")]
    pub(crate) binary_options_orders_to_create: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "12")]
    pub(crate) spot_market_orders_to_create: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "13")]
    pub(crate) derivative_market_orders_to_create: Vec<Vec<u8>>,
    #[prost(bytes = "vec", repeated, tag = "14")]
    pub(crate) binary_options_market_orders_to_create: Vec<Vec<u8>>,
}

/// `/injective.exchange.v2.MsgBatchUpdateOrders`.
pub const BATCH_UPDATE_ORDERS: &str = "/injective.exchange.v2.MsgBatchUpdateOrders";

/// Injective's exchange `MsgIncreasePositionMargin` and `MsgDecreasePositionMargin` (v2): one
/// wire format. `amount` is a `LegacyDec` in the quote token.
#[derive(Clone, PartialEq, prost::Message)]
pub(crate) struct ExchangeMsgPositionMargin {
    #[prost(string, tag = "1")]
    pub(crate) sender: String,
    #[prost(string, tag = "2")]
    pub(crate) source_subaccount_id: String,
    #[prost(string, tag = "3")]
    pub(crate) destination_subaccount_id: String,
    #[prost(string, tag = "4")]
    pub(crate) market_id: String,
    #[prost(string, tag = "5")]
    pub(crate) amount: String,
}

/// `/injective.exchange.v2.MsgIncreasePositionMargin`.
pub const INCREASE_POSITION_MARGIN: &str = "/injective.exchange.v2.MsgIncreasePositionMargin";
/// `/injective.exchange.v2.MsgDecreasePositionMargin`.
pub const DECREASE_POSITION_MARGIN: &str = "/injective.exchange.v2.MsgDecreasePositionMargin";

/// `OrderType`'s numbers (`proto/injective/exchange/v2/order.proto`).
pub(crate) const ORDER_BUY: i32 = 1;
pub(crate) const ORDER_SELL: i32 = 2;
pub(crate) const ORDER_STOP_BUY: i32 = 3;
pub(crate) const ORDER_STOP_SELL: i32 = 4;
pub(crate) const ORDER_TAKE_BUY: i32 = 5;
pub(crate) const ORDER_TAKE_SELL: i32 = 6;
pub(crate) const ORDER_BUY_PO: i32 = 7;
pub(crate) const ORDER_SELL_PO: i32 = 8;
pub(crate) const ORDER_BUY_ATOMIC: i32 = 9;
pub(crate) const ORDER_SELL_ATOMIC: i32 = 10;

/// An order type as the wallet reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OrderType {
    buy: bool,
    post_only: bool,
    atomic: bool,
    /// A stop or take: `Some((kind, rising))`, where `rising` is whether it fires when the
    /// mark price rises to its trigger (STOP_BUY, TAKE_SELL) rather than falls to it
    /// (STOP_SELL, TAKE_BUY), as the chain checks it (`CheckValidConditionalPrice`).
    conditional: Option<(&'static str, bool)>,
}

impl OrderType {
    fn of(n: i32) -> Option<Self> {
        let plain = |buy| Self {
            buy,
            post_only: false,
            atomic: false,
            conditional: None,
        };
        Some(match n {
            ORDER_BUY => plain(true),
            ORDER_SELL => plain(false),
            ORDER_STOP_BUY => Self {
                conditional: Some(("stop", true)),
                ..plain(true)
            },
            ORDER_STOP_SELL => Self {
                conditional: Some(("stop", false)),
                ..plain(false)
            },
            ORDER_TAKE_BUY => Self {
                conditional: Some(("take", false)),
                ..plain(true)
            },
            ORDER_TAKE_SELL => Self {
                conditional: Some(("take", true)),
                ..plain(false)
            },
            ORDER_BUY_PO => Self {
                post_only: true,
                ..plain(true)
            },
            ORDER_SELL_PO => Self {
                post_only: true,
                ..plain(false)
            },
            ORDER_BUY_ATOMIC => Self {
                atomic: true,
                ..plain(true)
            },
            ORDER_SELL_ATOMIC => Self {
                atomic: true,
                ..plain(false)
            },
            _ => return None,
        })
    }
}

/// Which order book an exchange message is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Book {
    /// Spot: tokens for tokens.
    Spot,
    /// Derivatives: perpetual (or expiry) futures.
    Derivative,
}

/// What fires a conditional (stop or take) derivative order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Trigger {
    /// `stop` or `take`.
    pub kind: String,
    /// The mark price it fires at, a plain decimal.
    pub price: String,
    /// It fires when the mark price rises to `price`; else when it falls to it.
    pub rising: bool,
}

/// A market ID: `0x` and 32 bytes, lowercase hex.
pub fn is_market_id(id: &str) -> bool {
    is_subaccount_id(id)
}

/// A `LegacyDec` from the wire (10^18 times the value, decimal digits, nothing else, no
/// leading zero) as a plain decimal: "1500000000000000000" → "1.5", "0" → "0". `None` for
/// anything else, so a value has one spelling.
pub fn dec_from_wire(w: &str) -> Option<String> {
    if w.is_empty() || w.len() > 60 || !w.bytes().all(|b| b.is_ascii_digit()) || (w.len() > 1 && w.starts_with('0')) {
        return None;
    }
    let padded = format!("{w:0>19}");
    let (int, frac) = padded.split_at(padded.len() - 18);
    let frac = frac.trim_end_matches('0');
    Some(if frac.is_empty() {
        int.to_owned()
    } else {
        format!("{int}.{frac}")
    })
}

/// A plain decimal ("1.5", "0", at most 18 places, no sign, no leading zero, no trailing
/// zero after the point) as a `LegacyDec` on the wire. `None` for anything else.
pub fn dec_to_wire(d: &str) -> Option<String> {
    let (int, frac) = d.split_once('.').unwrap_or((d, ""));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if int.is_empty() || int.len() > 40 || !digits(int) || (int.len() > 1 && int.starts_with('0')) {
        return None;
    }
    if d.contains('.') && (frac.is_empty() || frac.len() > 18 || !digits(frac) || frac.ends_with('0')) {
        return None;
    }
    let w = format!("{int}{frac:0<18}");
    let w = w.trim_start_matches('0');
    Some(if w.is_empty() { "0".into() } else { w.into() })
}

/// A subaccount ID as Injective writes it: `0x`, the owner's 20-byte address, a 12-byte
/// nonce, lowercase hex.
pub fn is_subaccount_id(id: &str) -> bool {
    id.len() == 66
        && id.starts_with("0x")
        && id[2..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Decode a list of coins, refusing invalid ones.
pub(crate) fn coins_from_proto(coins: Vec<ProtoCoin>) -> Result<Vec<Coin>, Error> {
    coins.into_iter().map(Coin::from_proto).collect()
}

/// The one coin a staking message carries; it must be there and valid.
fn one_coin(c: Option<ProtoCoin>, field: &'static str) -> Result<Coin, Error> {
    Coin::from_proto(c.ok_or(Error::Decode(field))?)
}

/// What an authz grant lets the grantee do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Authorization {
    /// `GenericAuthorization`: run any message of this type as the granter, without limit.
    Generic {
        /// The message type URL, e.g. `/cosmos.bank.v1beta1.MsgSend`.
        msg_type_url: String,
    },
    /// Bank `SendAuthorization`: send up to `spend_limit` of the granter's coins.
    Send {
        /// Coins that may be sent in total.
        spend_limit: Vec<Coin>,
        /// Only to these addresses, when not empty.
        allow_list: Vec<String>,
    },
    /// Any other authorization type. Shown raw.
    Unknown {
        /// Its type URL.
        type_url: String,
        /// Its protobuf bytes.
        #[serde(serialize_with = "hex_bytes")]
        value: Vec<u8>,
    },
}

/// What a fee grant lets the grantee spend on fees.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Allowance {
    /// `BasicAllowance`. An empty `spend_limit` means no limit.
    Basic {
        /// Total fee coins the grantee may spend; empty for unlimited.
        spend_limit: Vec<Coin>,
        /// When the grant ends, in Unix seconds; `None` for never.
        expiration: Option<i64>,
    },
    /// `PeriodicAllowance`: a basic allowance plus a limit per period.
    Periodic {
        /// The overall limit.
        basic: Box<Allowance>,
        /// Period length in seconds.
        period_seconds: i64,
        /// Spend limit per period.
        period_spend_limit: Vec<Coin>,
    },
    /// `AllowedMsgAllowance`: the inner allowance, only for these message types.
    AllowedMsgs {
        /// Message type URLs the fees may be spent on.
        allowed_messages: Vec<String>,
        /// The allowance being restricted.
        inner: Box<Allowance>,
    },
    /// Any other allowance type. Shown raw.
    Unknown {
        /// Its type URL.
        type_url: String,
        /// Its protobuf bytes.
        #[serde(serialize_with = "hex_bytes")]
        value: Vec<u8>,
    },
}

/// A message from a transaction body. In JSON (for the approval screen) it is tagged by
/// `type`, e.g. `{"type": "bank_send", "from": …}`; raw bytes are hex.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Msg {
    /// `cosmos.bank.v1beta1.MsgSend`.
    BankSend {
        /// Sender.
        from: String,
        /// Recipient.
        to: String,
        /// Coins sent.
        amount: Vec<Coin>,
    },
    /// `cosmwasm.wasm.v1.MsgExecuteContract`, or Injective's `MsgExecuteContractCompat`,
    /// which the chain runs as that same call.
    ExecuteContract {
        /// Sender.
        sender: String,
        /// Contract called.
        contract: String,
        /// Coins attached to the call.
        funds: Vec<Coin>,
        /// The JSON message exactly as signed.
        json: String,
        /// What the call is, when we recognise it.
        call: ContractCall,
        /// Sent as Injective's `MsgExecuteContractCompat` (else wasmd's message).
        #[serde(skip)]
        compat: bool,
    },
    /// `cosmos.authz.v1beta1.MsgGrant`: let `grantee` act as `granter`. High risk.
    AuthzGrant {
        /// Who gives the permission (the signer).
        granter: String,
        /// Who receives it.
        grantee: String,
        /// What it allows.
        authorization: Authorization,
        /// When it ends, in Unix seconds; `None` for never.
        expiration: Option<i64>,
    },
    /// `cosmos.authz.v1beta1.MsgExec`: run messages on behalf of the accounts that granted
    /// the signer permission. The inner messages are decoded too.
    AuthzExec {
        /// The account using its grants (the signer).
        grantee: String,
        /// The messages run, each as its granter.
        msgs: Vec<Msg>,
    },
    /// `cosmos.authz.v1beta1.MsgRevoke`.
    AuthzRevoke {
        /// The signer.
        granter: String,
        /// Who loses the permission.
        grantee: String,
        /// The message type it covered.
        msg_type_url: String,
    },
    /// `cosmos.feegrant.v1beta1.MsgGrantAllowance`: let `grantee` pay fees from the signer's
    /// balance.
    FeeGrant {
        /// The signer, who pays.
        granter: String,
        /// Who may spend.
        grantee: String,
        /// How much, for what, until when.
        allowance: Allowance,
    },
    /// `cosmos.feegrant.v1beta1.MsgRevokeAllowance`.
    FeeRevoke {
        /// The signer.
        granter: String,
        /// Who loses the allowance.
        grantee: String,
    },
    /// `cosmos.distribution.v1beta1.MsgSetWithdrawAddress`: where staking rewards go. High risk
    /// when it isn't the signer's own address.
    SetWithdrawAddress {
        /// The signer.
        delegator: String,
        /// The new rewards address.
        withdraw_address: String,
    },
    /// `cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward`.
    WithdrawRewards {
        /// The signer.
        delegator: String,
        /// Validator the rewards come from.
        validator: String,
    },
    /// `cosmos.staking.v1beta1.MsgDelegate`: stake with a validator.
    Delegate {
        /// The signer.
        delegator: String,
        /// The validator (`…valoper1…`).
        validator: String,
        /// The coin staked.
        amount: Coin,
    },
    /// `cosmos.staking.v1beta1.MsgUndelegate`: start unstaking; it returns after the
    /// unbonding period.
    Undelegate {
        /// The signer.
        delegator: String,
        /// The validator.
        validator: String,
        /// The coin unstaked.
        amount: Coin,
    },
    /// `cosmos.staking.v1beta1.MsgBeginRedelegate`: move a stake to another validator.
    Redelegate {
        /// The signer.
        delegator: String,
        /// The validator the stake leaves.
        from_validator: String,
        /// The validator it moves to.
        to_validator: String,
        /// The coin moved.
        amount: Coin,
    },
    /// `cosmos.staking.v1beta1.MsgCancelUnbondingDelegation`: stake again what is unbonding.
    CancelUnbonding {
        /// The signer.
        delegator: String,
        /// The validator.
        validator: String,
        /// The coin staked again.
        amount: Coin,
        /// The height the unbonding entry started at.
        creation_height: i64,
    },
    /// Injective's `cosmos.staking.v1beta1.MsgTransferDelegation`: give part of a stake to
    /// another account. High risk when the receiver isn't the signer.
    TransferDelegation {
        /// The signer.
        delegator: String,
        /// The validator.
        validator: String,
        /// Who receives the stake.
        receiver: String,
        /// The coin given.
        amount: Coin,
    },
    /// `cosmos.gov.v1beta1.MsgVote` or `cosmos.gov.v1.MsgVote`: the signer's vote on a
    /// governance proposal.
    Vote {
        /// The signer.
        voter: String,
        /// The proposal.
        proposal_id: u64,
        /// The vote.
        option: VoteOption,
        /// The voter's note (gov v1 only).
        metadata: String,
        /// Sent as gov v1's message (else v1beta1's).
        #[serde(skip)]
        v1: bool,
    },
    /// Injective's exchange `MsgWithdraw`: coins from a trading subaccount to the bank balance.
    ExchangeWithdraw {
        /// The signer.
        sender: String,
        /// The subaccount (`0x` + address + nonce).
        subaccount_id: String,
        /// The coin moved.
        amount: Coin,
    },
    /// Injective's exchange `MsgDeposit`: coins from the bank balance into a trading
    /// subaccount (whose owner may be anyone).
    ExchangeDeposit {
        /// The signer.
        sender: String,
        /// The subaccount (`0x` + address + nonce).
        subaccount_id: String,
        /// The coin moved.
        amount: Coin,
    },
    /// Injective's exchange `MsgSubaccountTransfer`: coins between two of the signer's
    /// trading subaccounts.
    SubaccountTransfer {
        /// The signer.
        sender: String,
        /// The subaccount the coin leaves (`0x` + address + nonce).
        source_subaccount_id: String,
        /// The subaccount it arrives in.
        destination_subaccount_id: String,
        /// The coin moved.
        amount: Coin,
    },
    /// Injective's exchange `MsgCreateDerivativeMarketOrder`: buy or sell a perpetual (or
    /// expiry) future at once, at no worse than `price`. Prices, quantities and margin are
    /// plain decimals in human-readable units (the quote token, the market's base).
    DerivativeMarketOrder {
        /// The signer.
        sender: String,
        /// The market (`0x` + 32 bytes).
        market_id: String,
        /// The subaccount it trades from (`0x` + address + nonce).
        subaccount_id: String,
        /// Who receives the fee's rebate share.
        fee_recipient: String,
        /// `buy` (long) or `sell` (short).
        side: String,
        /// An atomic order: filled at once at a higher fee (sent by contracts).
        atomic: bool,
        /// The worst price it fills at.
        price: String,
        /// How much of the base.
        quantity: String,
        /// Margin put up; "0" only reduces an open position.
        margin: String,
        /// The client's order ID.
        cid: String,
    },
    /// Injective's exchange orders (v2) other than a plain derivative market order: spot
    /// limit and market orders, derivative limit orders, and stop and take derivative orders.
    /// Prices, quantities and margin are plain decimals in human-readable units.
    ExchangeOrder {
        /// The signer.
        sender: String,
        /// Spot or derivative.
        book: Book,
        /// A limit order (else a market order).
        limit: bool,
        /// The market (`0x` + 32 bytes).
        market_id: String,
        /// The subaccount it trades from (`0x` + address + nonce).
        subaccount_id: String,
        /// Who receives the fee's rebate share.
        fee_recipient: String,
        /// `buy` or `sell`.
        side: String,
        /// Post-only: it only rests on the book, never fills on arrival.
        post_only: bool,
        /// An atomic market order: filled at once at a higher fee.
        atomic: bool,
        /// A limit order's price, or a market order's worst price.
        price: String,
        /// How much of the base.
        quantity: String,
        /// A derivative order's margin; "0" only reduces a position. `None` on spot.
        margin: Option<String>,
        /// A stop or take: what fires it. Derivative orders only.
        trigger: Option<Trigger>,
        /// The client's order ID.
        cid: String,
    },
    /// Injective's exchange `MsgCancelSpotOrder` or `MsgCancelDerivativeOrder` (v2).
    CancelOrder {
        /// The signer.
        sender: String,
        /// Spot or derivative.
        book: Book,
        /// The market.
        market_id: String,
        /// The subaccount the order is in.
        subaccount_id: String,
        /// The order's hash (`0x` + 32 bytes), or empty when it is named by `cid`.
        order_hash: String,
        /// The client's order ID, or empty.
        cid: String,
    },
    /// Injective's exchange `MsgBatchUpdateOrders` (v2) that only cancels every order a
    /// subaccount has on some markets.
    CancelAllOrders {
        /// The signer.
        sender: String,
        /// The subaccount whose orders go.
        subaccount_id: String,
        /// Spot markets.
        spot_market_ids: Vec<String>,
        /// Derivative markets.
        derivative_market_ids: Vec<String>,
    },
    /// Injective's exchange `MsgIncreasePositionMargin` or `MsgDecreasePositionMargin` (v2):
    /// margin into a derivative position, or out of it.
    PositionMargin {
        /// The signer.
        sender: String,
        /// Into the position (else out of it).
        add: bool,
        /// The market.
        market_id: String,
        /// Where the margin comes from: a trading account, or the position's (removing).
        source_subaccount_id: String,
        /// Where it goes: the position's trading account, or one it is returned to.
        destination_subaccount_id: String,
        /// How much of the quote token, a plain decimal.
        amount: String,
    },
    /// The tokenfactory module's `MsgChangeAdmin`: give away a denom's admin rights.
    TokenfactoryChangeAdmin {
        /// Its type URL, e.g. `/injective.tokenfactory.v1beta1.MsgChangeAdmin`.
        type_url: String,
        /// The signer, the current admin.
        sender: String,
        /// The denom.
        denom: String,
        /// The new admin; empty renounces.
        new_admin: String,
    },
    /// `cosmwasm.wasm.v1.MsgUpdateAdmin`: give away a contract's admin (migration) rights.
    WasmUpdateAdmin {
        /// The signer, the current admin.
        sender: String,
        /// The contract.
        contract: String,
        /// The new admin.
        new_admin: String,
    },
    /// `cosmwasm.wasm.v1.MsgClearAdmin`: remove a contract's admin for good.
    WasmClearAdmin {
        /// The signer, the current admin.
        sender: String,
        /// The contract.
        contract: String,
    },
    /// Any other message type. The wallet shows it raw, with extra friction.
    Unknown {
        /// Its type URL.
        type_url: String,
        /// Its protobuf bytes.
        #[serde(serialize_with = "hex_bytes")]
        value: Vec<u8>,
    },
    /// Any other message, from a JSON sign path (EIP-712). Shown raw, with extra friction.
    UnknownJson {
        /// Its type URL (`@type`).
        type_url: String,
        /// The message's JSON exactly as signed.
        json: String,
    },
}

fn hex_bytes<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&hexutil::encode(bytes))
}

/// How deep `MsgExec` may nest. Real dapps use one level; more is refused.
const MAX_EXEC_DEPTH: usize = 2;

impl Msg {
    /// Decode a packed message from a transaction on `chain`. Known types, and every `Any`
    /// inside them, must round-trip byte for byte.
    pub fn decode(any: &Any, chain: &Chain) -> Result<Self, Error> {
        Self::decode_at(any, chain, 0)
    }

    fn decode_at(any: &Any, chain: &Chain, depth: usize) -> Result<Self, Error> {
        let t = any.type_url.as_str();
        let v = any.value.as_slice();
        let msg = if t == MsgSend::type_url() {
            let m: MsgSend = decode_exact(v, "MsgSend")?;
            Self::BankSend {
                from: m.from_address,
                to: m.to_address,
                amount: coins_from_proto(m.amount)?,
            }
        } else if t == MsgExecuteContract::type_url() {
            let m: MsgExecuteContract = decode_exact(v, "MsgExecuteContract")?;
            let call = cosmwasm::parse(&m.msg)?;
            let json = String::from_utf8(m.msg).map_err(|_| Error::ContractJson)?;
            Self::ExecuteContract {
                sender: m.sender,
                contract: m.contract,
                funds: coins_from_proto(m.funds)?,
                json,
                call,
                compat: false,
            }
        } else if t == EXECUTE_CONTRACT_COMPAT {
            let m: WasmxMsgExecuteContractCompat = decode_exact(v, "MsgExecuteContractCompat")?;
            match compat_funds(&m.funds) {
                Some(funds) => Self::ExecuteContract {
                    call: cosmwasm::parse(m.msg.as_bytes())?,
                    sender: m.sender,
                    contract: m.contract,
                    funds,
                    json: m.msg,
                    compat: true,
                },
                // Funds written some other way: unread, red.
                None => Self::Unknown {
                    type_url: any.type_url.clone(),
                    value: any.value.clone(),
                },
            }
        } else if t == authz::MsgGrant::type_url() {
            let m: authz::MsgGrant = decode_exact(v, "MsgGrant")?;
            let grant = m.grant.ok_or(Error::Decode("MsgGrant.grant"))?;
            let auth = grant.authorization.ok_or(Error::Decode("Grant.authorization"))?;
            Self::AuthzGrant {
                granter: m.granter,
                grantee: m.grantee,
                authorization: decode_authorization(&auth)?,
                expiration: grant.expiration.map(|e| e.seconds),
            }
        } else if t == authz::MsgExec::type_url() {
            let m: authz::MsgExec = decode_exact(v, "MsgExec")?;
            if depth >= MAX_EXEC_DEPTH {
                return Err(Error::Decode("MsgExec nested too deep"));
            }
            if m.msgs.is_empty() {
                return Err(Error::NoMessages);
            }
            let msgs = m
                .msgs
                .iter()
                .map(|a| Self::decode_at(a, chain, depth + 1))
                .collect::<Result<Vec<_>, _>>()?;
            check_exec(&m.grantee, &msgs)?;
            Self::AuthzExec {
                grantee: m.grantee,
                msgs,
            }
        } else if t == authz::MsgRevoke::type_url() {
            let m: authz::MsgRevoke = decode_exact(v, "MsgRevoke")?;
            Self::AuthzRevoke {
                granter: m.granter,
                grantee: m.grantee,
                msg_type_url: m.msg_type_url,
            }
        } else if t == feegrant::MsgGrantAllowance::type_url() {
            let m: feegrant::MsgGrantAllowance = decode_exact(v, "MsgGrantAllowance")?;
            let a = m.allowance.ok_or(Error::Decode("MsgGrantAllowance.allowance"))?;
            Self::FeeGrant {
                granter: m.granter,
                grantee: m.grantee,
                allowance: decode_allowance(&a, 0)?,
            }
        } else if t == feegrant::MsgRevokeAllowance::type_url() {
            let m: feegrant::MsgRevokeAllowance = decode_exact(v, "MsgRevokeAllowance")?;
            Self::FeeRevoke {
                granter: m.granter,
                grantee: m.grantee,
            }
        } else if t == distribution::MsgSetWithdrawAddress::type_url() {
            let m: distribution::MsgSetWithdrawAddress = decode_exact(v, "MsgSetWithdrawAddress")?;
            Self::SetWithdrawAddress {
                delegator: m.delegator_address,
                withdraw_address: m.withdraw_address,
            }
        } else if t == distribution::MsgWithdrawDelegatorReward::type_url() {
            let m: distribution::MsgWithdrawDelegatorReward = decode_exact(v, "MsgWithdrawDelegatorReward")?;
            Self::WithdrawRewards {
                delegator: m.delegator_address,
                validator: m.validator_address,
            }
        } else if t == gov::MsgVoteV1beta1::type_url() {
            let m: gov::MsgVoteV1beta1 = decode_exact(v, "MsgVote")?;
            Self::Vote {
                voter: m.voter,
                proposal_id: m.proposal_id,
                option: VoteOption::from_number(m.option).ok_or(Error::Decode("MsgVote.option"))?,
                metadata: String::new(),
                v1: false,
            }
        } else if t == gov::MsgVoteV1::type_url() {
            let m: gov::MsgVoteV1 = decode_exact(v, "MsgVote")?;
            Self::Vote {
                voter: m.voter,
                proposal_id: m.proposal_id,
                option: VoteOption::from_number(m.option).ok_or(Error::Decode("MsgVote.option"))?,
                metadata: m.metadata,
                v1: true,
            }
        } else if t == staking::MsgDelegate::type_url() {
            let m: staking::MsgDelegate = decode_exact(v, "MsgDelegate")?;
            Self::Delegate {
                delegator: m.delegator_address,
                validator: m.validator_address,
                amount: one_coin(m.amount, "MsgDelegate.amount")?,
            }
        } else if t == staking::MsgUndelegate::type_url() {
            let m: staking::MsgUndelegate = decode_exact(v, "MsgUndelegate")?;
            Self::Undelegate {
                delegator: m.delegator_address,
                validator: m.validator_address,
                amount: one_coin(m.amount, "MsgUndelegate.amount")?,
            }
        } else if t == staking::MsgBeginRedelegate::type_url() {
            let m: staking::MsgBeginRedelegate = decode_exact(v, "MsgBeginRedelegate")?;
            Self::Redelegate {
                delegator: m.delegator_address,
                from_validator: m.validator_src_address,
                to_validator: m.validator_dst_address,
                amount: one_coin(m.amount, "MsgBeginRedelegate.amount")?,
            }
        } else if t == staking::MsgCancelUnbondingDelegation::type_url() {
            let m: staking::MsgCancelUnbondingDelegation = decode_exact(v, "MsgCancelUnbondingDelegation")?;
            Self::CancelUnbonding {
                delegator: m.delegator_address,
                validator: m.validator_address,
                amount: one_coin(m.amount, "MsgCancelUnbondingDelegation.amount")?,
                creation_height: m.creation_height,
            }
        } else if t == staking::MsgTransferDelegation::type_url() {
            let m: staking::MsgTransferDelegation = decode_exact(v, "MsgTransferDelegation")?;
            Self::TransferDelegation {
                delegator: m.delegator_address,
                validator: m.validator_address,
                receiver: m.receiver_address,
                amount: one_coin(m.amount, "MsgTransferDelegation.amount")?,
            }
        } else if t == EXCHANGE_WITHDRAW {
            let m: ExchangeMsgWithdraw = decode_exact(v, "MsgWithdraw")?;
            if !is_subaccount_id(&m.subaccount_id) {
                return Err(Error::Decode("MsgWithdraw.subaccount_id"));
            }
            Self::ExchangeWithdraw {
                sender: m.sender,
                subaccount_id: m.subaccount_id,
                amount: one_coin(m.amount, "MsgWithdraw.amount")?,
            }
        } else if t == EXCHANGE_DEPOSIT {
            let m: ExchangeMsgDeposit = decode_exact(v, "MsgDeposit")?;
            if !is_subaccount_id(&m.subaccount_id) {
                return Err(Error::Decode("MsgDeposit.subaccount_id"));
            }
            Self::ExchangeDeposit {
                sender: m.sender,
                subaccount_id: m.subaccount_id,
                amount: one_coin(m.amount, "MsgDeposit.amount")?,
            }
        } else if t == EXCHANGE_SUBACCOUNT_TRANSFER {
            let m: ExchangeMsgSubaccountTransfer = decode_exact(v, "MsgSubaccountTransfer")?;
            if !is_subaccount_id(&m.source_subaccount_id) {
                return Err(Error::Decode("MsgSubaccountTransfer.source_subaccount_id"));
            }
            if !is_subaccount_id(&m.destination_subaccount_id) {
                return Err(Error::Decode("MsgSubaccountTransfer.destination_subaccount_id"));
            }
            Self::SubaccountTransfer {
                sender: m.sender,
                source_subaccount_id: m.source_subaccount_id,
                destination_subaccount_id: m.destination_subaccount_id,
                amount: one_coin(m.amount, "MsgSubaccountTransfer.amount")?,
            }
        } else if let Some(read) = exchange(t, v)? {
            // A shape the wallet doesn't read (an expiry, a batch that creates orders, …):
            // unread, red.
            read.unwrap_or_else(|| Self::Unknown {
                type_url: any.type_url.clone(),
                value: any.value.clone(),
            })
        } else if chain
            .tokenfactory
            .is_some_and(|pkg| t.strip_prefix('/').and_then(|r| r.strip_prefix(pkg)) == Some(".MsgChangeAdmin"))
        {
            let m: TokenfactoryMsgChangeAdmin = decode_exact(v, "MsgChangeAdmin")?;
            Self::TokenfactoryChangeAdmin {
                type_url: t.into(),
                sender: m.sender,
                denom: m.denom,
                new_admin: m.new_admin,
            }
        } else if t == wasm::MsgUpdateAdmin::type_url() {
            let m: wasm::MsgUpdateAdmin = decode_exact(v, "MsgUpdateAdmin")?;
            Self::WasmUpdateAdmin {
                sender: m.sender,
                contract: m.contract,
                new_admin: m.new_admin,
            }
        } else if t == wasm::MsgClearAdmin::type_url() {
            let m: wasm::MsgClearAdmin = decode_exact(v, "MsgClearAdmin")?;
            Self::WasmClearAdmin {
                sender: m.sender,
                contract: m.contract,
            }
        } else {
            Self::Unknown {
                type_url: any.type_url.clone(),
                value: any.value.clone(),
            }
        };
        Ok(msg)
    }

    /// The message's type URL.
    pub fn type_url(&self) -> &str {
        match self {
            Self::BankSend { .. } => "/cosmos.bank.v1beta1.MsgSend",
            Self::ExecuteContract { compat: false, .. } => "/cosmwasm.wasm.v1.MsgExecuteContract",
            Self::ExecuteContract { compat: true, .. } => EXECUTE_CONTRACT_COMPAT,
            Self::AuthzGrant { .. } => "/cosmos.authz.v1beta1.MsgGrant",
            Self::AuthzExec { .. } => "/cosmos.authz.v1beta1.MsgExec",
            Self::AuthzRevoke { .. } => "/cosmos.authz.v1beta1.MsgRevoke",
            Self::FeeGrant { .. } => "/cosmos.feegrant.v1beta1.MsgGrantAllowance",
            Self::FeeRevoke { .. } => "/cosmos.feegrant.v1beta1.MsgRevokeAllowance",
            Self::SetWithdrawAddress { .. } => "/cosmos.distribution.v1beta1.MsgSetWithdrawAddress",
            Self::WithdrawRewards { .. } => "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
            Self::Delegate { .. } => "/cosmos.staking.v1beta1.MsgDelegate",
            Self::Undelegate { .. } => "/cosmos.staking.v1beta1.MsgUndelegate",
            Self::Redelegate { .. } => "/cosmos.staking.v1beta1.MsgBeginRedelegate",
            Self::CancelUnbonding { .. } => "/cosmos.staking.v1beta1.MsgCancelUnbondingDelegation",
            Self::TransferDelegation { .. } => "/cosmos.staking.v1beta1.MsgTransferDelegation",
            Self::WasmUpdateAdmin { .. } => "/cosmwasm.wasm.v1.MsgUpdateAdmin",
            Self::WasmClearAdmin { .. } => "/cosmwasm.wasm.v1.MsgClearAdmin",
            Self::ExchangeWithdraw { .. } => EXCHANGE_WITHDRAW,
            Self::ExchangeDeposit { .. } => EXCHANGE_DEPOSIT,
            Self::SubaccountTransfer { .. } => EXCHANGE_SUBACCOUNT_TRANSFER,
            Self::DerivativeMarketOrder { .. } => DERIVATIVE_MARKET_ORDER,
            Self::ExchangeOrder { book, limit, .. } => match (book, limit) {
                (Book::Spot, false) => SPOT_MARKET_ORDER,
                (Book::Spot, true) => SPOT_LIMIT_ORDER,
                (Book::Derivative, false) => DERIVATIVE_MARKET_ORDER,
                (Book::Derivative, true) => DERIVATIVE_LIMIT_ORDER,
            },
            Self::CancelOrder { book: Book::Spot, .. } => CANCEL_SPOT_ORDER,
            Self::CancelOrder {
                book: Book::Derivative, ..
            } => CANCEL_DERIVATIVE_ORDER,
            Self::CancelAllOrders { .. } => BATCH_UPDATE_ORDERS,
            Self::PositionMargin { add: true, .. } => INCREASE_POSITION_MARGIN,
            Self::PositionMargin { add: false, .. } => DECREASE_POSITION_MARGIN,
            Self::Vote { v1: true, .. } => "/cosmos.gov.v1.MsgVote",
            Self::Vote { v1: false, .. } => "/cosmos.gov.v1beta1.MsgVote",
            Self::TokenfactoryChangeAdmin { type_url, .. }
            | Self::Unknown { type_url, .. }
            | Self::UnknownJson { type_url, .. } => type_url,
        }
    }

    /// The account that must sign this message, when we know the type. For `MsgExec` that
    /// is the grantee; its inner messages run as their granters.
    pub fn signer(&self) -> Option<&str> {
        match self {
            Self::BankSend { from, .. } => Some(from),
            Self::ExecuteContract { sender, .. }
            | Self::ExchangeWithdraw { sender, .. }
            | Self::ExchangeDeposit { sender, .. }
            | Self::SubaccountTransfer { sender, .. }
            | Self::DerivativeMarketOrder { sender, .. }
            | Self::ExchangeOrder { sender, .. }
            | Self::CancelOrder { sender, .. }
            | Self::CancelAllOrders { sender, .. }
            | Self::PositionMargin { sender, .. }
            | Self::TokenfactoryChangeAdmin { sender, .. }
            | Self::WasmUpdateAdmin { sender, .. }
            | Self::WasmClearAdmin { sender, .. } => Some(sender),
            Self::AuthzGrant { granter, .. }
            | Self::AuthzRevoke { granter, .. }
            | Self::FeeGrant { granter, .. }
            | Self::FeeRevoke { granter, .. } => Some(granter),
            Self::AuthzExec { grantee, .. } => Some(grantee),
            Self::Vote { voter, .. } => Some(voter),
            Self::SetWithdrawAddress { delegator, .. }
            | Self::WithdrawRewards { delegator, .. }
            | Self::Delegate { delegator, .. }
            | Self::Undelegate { delegator, .. }
            | Self::Redelegate { delegator, .. }
            | Self::CancelUnbonding { delegator, .. }
            | Self::TransferDelegation { delegator, .. } => Some(delegator),
            Self::Unknown { .. } | Self::UnknownJson { .. } => None,
        }
    }
}

/// One of Injective's exchange messages the wallet reads, from its wire bytes: `None` when
/// `t` isn't one; `Some(None)` when it is but in a shape the wallet doesn't read.
fn exchange(t: &str, v: &[u8]) -> Result<Option<Option<Msg>>, Error> {
    Ok(Some(match t {
        DERIVATIVE_MARKET_ORDER | DERIVATIVE_LIMIT_ORDER => {
            let m: ExchangeMsgCreateDerivativeMarketOrder = decode_exact(v, "MsgCreateDerivativeOrder")?;
            derivative_order(m, t == DERIVATIVE_LIMIT_ORDER)
        }
        SPOT_MARKET_ORDER | SPOT_LIMIT_ORDER => {
            let m: ExchangeMsgCreateSpotOrder = decode_exact(v, "MsgCreateSpotOrder")?;
            spot_order(m, t == SPOT_LIMIT_ORDER)
        }
        CANCEL_SPOT_ORDER => {
            let m: ExchangeMsgCancelSpotOrder = decode_exact(v, "MsgCancelSpotOrder")?;
            cancel(m.sender, Book::Spot, m.market_id, m.subaccount_id, m.order_hash, m.cid)
        }
        CANCEL_DERIVATIVE_ORDER => {
            // The mask only narrows which of the subaccount's orders the hash may name.
            let m: ExchangeMsgCancelDerivativeOrder = decode_exact(v, "MsgCancelDerivativeOrder")?;
            cancel(
                m.sender,
                Book::Derivative,
                m.market_id,
                m.subaccount_id,
                m.order_hash,
                m.cid,
            )
        }
        BATCH_UPDATE_ORDERS => {
            let m: ExchangeMsgBatchUpdateOrders = decode_exact(v, "MsgBatchUpdateOrders")?;
            cancel_all(m)
        }
        INCREASE_POSITION_MARGIN | DECREASE_POSITION_MARGIN => {
            let m: ExchangeMsgPositionMargin = decode_exact(v, "MsgPositionMargin")?;
            let ids = [&m.source_subaccount_id, &m.destination_subaccount_id];
            let amount = dec_from_wire(&m.amount).filter(|a| a != "0");
            match amount {
                Some(amount) if is_market_id(&m.market_id) && ids.iter().all(|s| is_subaccount_id(s)) => {
                    Some(Msg::PositionMargin {
                        sender: m.sender,
                        add: t == INCREASE_POSITION_MARGIN,
                        market_id: m.market_id,
                        source_subaccount_id: m.source_subaccount_id,
                        destination_subaccount_id: m.destination_subaccount_id,
                        amount,
                    })
                }
                _ => None,
            }
        }
        _ => return Ok(None),
    }))
}

/// An order's price and quantity, above zero, when its market and subaccount are valid and it
/// has no expiry; and its trigger, which must fit its type: a positive price for a stop or
/// take, else none (absent, or "0" as Injective's front end sends a plain order).
fn order_parts(
    market_id: &str,
    info: &ExchangeOrderInfo,
    kind: OrderType,
    trigger_price: Option<&str>,
    expiration_block: i64,
) -> Option<(String, String, Option<Trigger>)> {
    if expiration_block != 0 || !is_market_id(market_id) || !is_subaccount_id(&info.subaccount_id) {
        return None;
    }
    let trigger = match kind.conditional {
        Some((name, rising)) => Some(Trigger {
            kind: name.into(),
            price: trigger_price.and_then(dec_from_wire).filter(|p| p != "0")?,
            rising,
        }),
        None if trigger_price.is_none_or(|p| p == "0") => None,
        None => return None,
    };
    let price = dec_from_wire(&info.price).filter(|p| p != "0")?;
    let quantity = dec_from_wire(&info.quantity).filter(|q| q != "0")?;
    Some((price, quantity, trigger))
}

/// A derivative order the wallet reads. A plain market order (buy or sell, atomic or not) is
/// [`Msg::DerivativeMarketOrder`], as the wallet's own trade screen builds it; a limit order
/// (plain or post-only) or a stop or take of either kind is [`Msg::ExchangeOrder`]. `None` for
/// any other shape.
fn derivative_order(m: ExchangeMsgCreateDerivativeMarketOrder, limit: bool) -> Option<Msg> {
    let o = m.order?;
    let info = o.order_info?;
    let kind = OrderType::of(o.order_type)?;
    // Post-only is a limit order's; atomic, a market order's.
    if (kind.post_only && !limit) || (kind.atomic && limit) {
        return None;
    }
    let (price, quantity, trigger) = order_parts(
        &o.market_id,
        &info,
        kind,
        o.trigger_price.as_deref(),
        o.expiration_block,
    )?;
    let margin = dec_from_wire(&o.margin)?;
    let side = if kind.buy { "buy" } else { "sell" };
    if !limit && trigger.is_none() {
        return Some(Msg::DerivativeMarketOrder {
            sender: m.sender,
            market_id: o.market_id,
            subaccount_id: info.subaccount_id,
            fee_recipient: info.fee_recipient,
            side: side.into(),
            atomic: kind.atomic,
            price,
            quantity,
            margin,
            cid: info.cid,
        });
    }
    Some(Msg::ExchangeOrder {
        sender: m.sender,
        book: Book::Derivative,
        limit,
        market_id: o.market_id,
        subaccount_id: info.subaccount_id,
        fee_recipient: info.fee_recipient,
        side: side.into(),
        post_only: kind.post_only,
        atomic: kind.atomic,
        price,
        quantity,
        margin: Some(margin),
        trigger,
        cid: info.cid,
    })
}

/// A spot order the wallet reads: a limit order (plain or post-only) or a market order (plain
/// or atomic), never conditional. `None` for any other shape.
fn spot_order(m: ExchangeMsgCreateSpotOrder, limit: bool) -> Option<Msg> {
    let o = m.order?;
    let info = o.order_info?;
    let kind = OrderType::of(o.order_type)?;
    if kind.conditional.is_some() || (kind.post_only && !limit) || (kind.atomic && limit) {
        return None;
    }
    let (price, quantity, _) = order_parts(
        &o.market_id,
        &info,
        kind,
        o.trigger_price.as_deref(),
        o.expiration_block,
    )?;
    Some(Msg::ExchangeOrder {
        sender: m.sender,
        book: Book::Spot,
        limit,
        market_id: o.market_id,
        subaccount_id: info.subaccount_id,
        fee_recipient: info.fee_recipient,
        side: if kind.buy { "buy" } else { "sell" }.into(),
        post_only: kind.post_only,
        atomic: kind.atomic,
        price,
        quantity,
        margin: None,
        trigger: None,
        cid: info.cid,
    })
}

/// An order hash: `0x` and 32 bytes of hex, in either case (the chain reads it either way;
/// a cancel only takes an order off the book).
pub fn is_order_hash(h: &str) -> bool {
    h.len() == 66 && h.starts_with("0x") && h[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// A cancel the wallet reads: a valid market and subaccount, and the order named by its hash
/// or, with no hash, by its client ID.
fn cancel(
    sender: String,
    book: Book,
    market_id: String,
    subaccount_id: String,
    order_hash: String,
    cid: String,
) -> Option<Msg> {
    let named = if order_hash.is_empty() {
        !cid.is_empty()
    } else {
        is_order_hash(&order_hash)
    };
    (named && is_market_id(&market_id) && is_subaccount_id(&subaccount_id)).then_some(Msg::CancelOrder {
        sender,
        book,
        market_id,
        subaccount_id,
        order_hash,
        cid,
    })
}

/// A batch the wallet reads: it cancels every order of one subaccount on some spot and
/// derivative markets, and does nothing else.
fn cancel_all(m: ExchangeMsgBatchUpdateOrders) -> Option<Msg> {
    let others_empty = m.spot_orders_to_cancel.is_empty()
        && m.derivative_orders_to_cancel.is_empty()
        && m.spot_orders_to_create.is_empty()
        && m.derivative_orders_to_create.is_empty()
        && m.binary_options_orders_to_cancel.is_empty()
        && m.binary_options_market_ids_to_cancel_all.is_empty()
        && m.binary_options_orders_to_create.is_empty()
        && m.spot_market_orders_to_create.is_empty()
        && m.derivative_market_orders_to_create.is_empty()
        && m.binary_options_market_orders_to_create.is_empty();
    let markets = || {
        m.spot_market_ids_to_cancel_all
            .iter()
            .chain(&m.derivative_market_ids_to_cancel_all)
    };
    let read = others_empty
        && is_subaccount_id(&m.subaccount_id)
        && markets().next().is_some()
        && markets().all(|id| is_market_id(id));
    read.then_some(Msg::CancelAllOrders {
        sender: m.sender,
        subaccount_id: m.subaccount_id,
        spot_market_ids: m.spot_market_ids_to_cancel_all,
        derivative_market_ids: m.derivative_market_ids_to_cancel_all,
    })
}

#[derive(Deserialize)]
struct TypeOnly {
    #[serde(rename = "@type")]
    type_url: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MsgSendJson {
    #[serde(rename = "@type")]
    _type_url: String,
    from_address: String,
    to_address: String,
    amount: Vec<JsonCoin>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MsgExecuteContractJson<'a> {
    #[serde(rename = "@type")]
    _type_url: String,
    sender: String,
    contract: String,
    #[serde(borrow)]
    msg: &'a RawValue,
    #[serde(default)]
    funds: Vec<JsonCoin>,
}

impl Msg {
    /// Decode one message in protobuf JSON (`{"@type": …, …}`), as EIP-712 typed data
    /// carries them, for `chain`. Known types with unexpected fields are kept raw, because a
    /// field we don't know could change what the message does. Bank sends and contract
    /// calls keep the contract message exactly as written; the other types (grants,
    /// `MsgExec`, admin changes, Injective's `MsgExecuteContractCompat`, whose message is
    /// already a string, …) go through the decoder shared with amino JSON.
    pub fn from_proto_json(text: &str, chain: &Chain) -> Result<Self, Error> {
        let TypeOnly { type_url } =
            serde_json::from_str(text).map_err(|_| Error::Json("message without @type".into()))?;
        let unknown = || Self::UnknownJson {
            type_url: type_url.clone(),
            json: text.to_owned(),
        };
        let msg = match type_url.as_str() {
            "/cosmos.bank.v1beta1.MsgSend" => match serde_json::from_str::<MsgSendJson>(text) {
                Ok(m) => Self::BankSend {
                    from: m.from_address,
                    to: m.to_address,
                    amount: coins_from_json(m.amount)?,
                },
                Err(_) => unknown(),
            },
            "/cosmwasm.wasm.v1.MsgExecuteContract" => match serde_json::from_str::<MsgExecuteContractJson>(text) {
                Ok(m) => {
                    let json = m.msg.get().to_owned();
                    Self::ExecuteContract {
                        call: cosmwasm::parse(json.as_bytes())?,
                        sender: m.sender,
                        contract: m.contract,
                        funds: coins_from_json(m.funds)?,
                        json,
                        compat: false,
                    }
                }
                Err(_) => unknown(),
            },
            _ => {
                let v: Value = serde_json::from_str(text).map_err(|e| Error::Json(e.to_string()))?;
                return crate::json::message(&v, crate::json::Form::Proto, chain, 0);
            }
        };
        Ok(msg)
    }
}

/// x/authz runs a message in `MsgExec` whose signer is the grantee itself with no grant
/// ("otherwise we implicitly accept", keeper `DispatchActions`): the signer's own message,
/// dressed as a use of others' permissions. No dapp needs one, so it's refused.
pub(crate) fn check_exec(grantee: &str, msgs: &[Msg]) -> Result<(), Error> {
    // x/authz compares the address bytes, and bech32 is also valid in capitals: "INJ1…" is
    // the grantee too.
    match msgs
        .iter()
        .find(|m| m.signer().is_some_and(|s| s.eq_ignore_ascii_case(grantee)))
    {
        Some(_) => Err(Error::SelfExec(grantee.into())),
        None => Ok(()),
    }
}

fn decode_authorization(any: &Any) -> Result<Authorization, Error> {
    let v = any.value.as_slice();
    Ok(if any.type_url == authz::GenericAuthorization::type_url() {
        let a: authz::GenericAuthorization = decode_exact(v, "GenericAuthorization")?;
        Authorization::Generic { msg_type_url: a.msg }
    } else if any.type_url == bank::SendAuthorization::type_url() {
        let a: bank::SendAuthorization = decode_exact(v, "SendAuthorization")?;
        Authorization::Send {
            spend_limit: coins_from_proto(a.spend_limit)?,
            allow_list: a.allow_list,
        }
    } else {
        Authorization::Unknown {
            type_url: any.type_url.clone(),
            value: any.value.clone(),
        }
    })
}

fn decode_allowance(any: &Any, depth: usize) -> Result<Allowance, Error> {
    if depth > MAX_EXEC_DEPTH {
        return Err(Error::Decode("allowance nested too deep"));
    }
    let v = any.value.as_slice();
    let basic = |b: feegrant::BasicAllowance| -> Result<Allowance, Error> {
        Ok(Allowance::Basic {
            spend_limit: coins_from_proto(b.spend_limit)?,
            expiration: b.expiration.map(|e| e.seconds),
        })
    };
    Ok(if any.type_url == feegrant::BasicAllowance::type_url() {
        basic(decode_exact(v, "BasicAllowance")?)?
    } else if any.type_url == feegrant::PeriodicAllowance::type_url() {
        let p: feegrant::PeriodicAllowance = decode_exact(v, "PeriodicAllowance")?;
        Allowance::Periodic {
            basic: Box::new(basic(p.basic.unwrap_or_default())?),
            period_seconds: p.period.map_or(0, |d| d.seconds),
            period_spend_limit: coins_from_proto(p.period_spend_limit)?,
        }
    } else if any.type_url == feegrant::AllowedMsgAllowance::type_url() {
        let a: feegrant::AllowedMsgAllowance = decode_exact(v, "AllowedMsgAllowance")?;
        let inner = a.allowance.ok_or(Error::Decode("AllowedMsgAllowance.allowance"))?;
        Allowance::AllowedMsgs {
            allowed_messages: a.allowed_messages,
            inner: Box::new(decode_allowance(&inner, depth + 1)?),
        }
    } else {
        Allowance::Unknown {
            type_url: any.type_url.clone(),
            value: any.value.clone(),
        }
    })
}

/// A canonical non-negative integer: digits only, no sign, no leading zeros, at most 78
/// digits (2^256 has 78).
pub(crate) fn is_canonical_amount(s: &str) -> bool {
    !s.is_empty() && s.len() <= 78 && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0'))
}

/// Cosmos SDK denom rule: `[a-zA-Z][a-zA-Z0-9/:._-]{2,127}`.
pub(crate) fn is_valid_denom(s: &str) -> bool {
    let b = s.as_bytes();
    (3..=128).contains(&b.len())
        && b[0].is_ascii_alphabetic()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || b"/:._-".contains(&c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn amounts() {
        for ok in ["1", "10", "1000000000000000000"] {
            assert!(Coin::new("inj", ok).is_ok(), "{ok}");
        }
        for bad in ["", "0", "01", "+1", "-1", "1.0", "1e18", " 1", &"9".repeat(79)] {
            assert_eq!(Coin::new("inj", bad).unwrap_err(), Error::Amount(bad.into()), "{bad:?}");
        }
    }

    #[test]
    fn denoms() {
        for ok in [
            "inj",
            "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7",
            "ibc/C4CFF46FD6DE35CA4CF4CE031E643C8FDC9BA4B99AE598E9B0ED98FE3A2319F9",
            "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1keckja4ra05d8xkwkpph9u30lrngqtt6vv34da",
            "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
        ] {
            assert!(is_valid_denom(ok), "{ok}");
        }
        for bad in ["", "ab", "1inj", "inj!", "in j", &"a".repeat(129)] {
            assert!(!is_valid_denom(bad), "{bad:?}");
        }
    }
}

#[cfg(test)]
mod dec_tests {
    use super::{dec_from_wire, dec_to_wire};

    #[test]
    fn legacy_decs_have_one_spelling_each_way() {
        for (wire, plain) in [
            ("0", "0"),
            ("1", "0.000000000000000001"),
            ("1000000000000000000", "1"),
            ("1500000000000000000", "1.5"),
            ("181890000000000000000", "181.89"),
            ("107000000000000000", "0.107"),
        ] {
            assert_eq!(dec_from_wire(wire).as_deref(), Some(plain), "{wire}");
            assert_eq!(dec_to_wire(plain).as_deref(), Some(wire), "{plain}");
        }
        for w in ["", "00", "01", "-1", "1.0", " 1", "1e18"] {
            assert_eq!(dec_from_wire(w), None, "{w:?}");
        }
        for d in [
            "",
            ".5",
            "5.",
            "1.50",
            "01",
            "-1",
            "+1",
            "1e3",
            "0.0000000000000000001",
            "1,5",
        ] {
            assert_eq!(dec_to_wire(d), None, "{d:?}");
        }
    }
}

#[cfg(test)]
mod derivative_order_tests {
    use super::*;
    use prost::Message as _;

    const INJ: Chain = Chain {
        chain_id: "injective-1",
        bech32_prefix: "inj",
        key: crate::chain::KeyKind::EthSecp256k1 {
            pub_key_type_url: "/test.PubKey",
        },
        tokenfactory: None,
        amino_names: &[],
    };
    const MARKET: &str = "0x9b9980167ecc3645ff1a5517886652d94a0825e54a77d2057cbbe3ebee015963";
    const SUB: &str = "0x9858effd232b4033e47d90003d41ec34ecaeda94000000000000000000000000";

    fn plain() -> ExchangeMsgCreateDerivativeMarketOrder {
        ExchangeMsgCreateDerivativeMarketOrder {
            sender: "inj1sender".into(),
            order: Some(ExchangeDerivativeOrder {
                market_id: MARKET.into(),
                order_info: Some(ExchangeOrderInfo {
                    subaccount_id: SUB.into(),
                    fee_recipient: String::new(),
                    price: "6000000000000000000".into(),
                    quantity: "10000000000000000000".into(),
                    cid: String::new(),
                }),
                order_type: ORDER_BUY,
                margin: "12000000000000000000".into(),
                trigger_price: None,
                expiration_block: 0,
            }),
        }
    }

    fn decoded(m: &ExchangeMsgCreateDerivativeMarketOrder) -> Msg {
        let any = Any {
            type_url: DERIVATIVE_MARKET_ORDER.into(),
            value: m.encode_to_vec(),
        };
        Msg::decode(&any, &INJ).expect("decodes")
    }

    #[test]
    fn a_plain_order_is_read() {
        assert!(matches!(decoded(&plain()), Msg::DerivativeMarketOrder { .. }));
        // A zero trigger is what Injective's front end sends on a plain order.
        let mut m = plain();
        m.order.as_mut().unwrap().trigger_price = Some("0".into());
        assert!(matches!(decoded(&m), Msg::DerivativeMarketOrder { .. }));
    }

    /// Every shape the wallet doesn't read stays unread (red `unknown_message`), never a plain
    /// buy or sell: a stop or take without its trigger, post-only on a market order, a
    /// trigger on a plain order, an expiry, a bad ID, a zero price or size.
    #[test]
    fn shapes_it_does_not_read_stay_unknown() {
        type Edit = fn(&mut ExchangeDerivativeOrder);
        let edits: Vec<(&str, Edit)> = vec![
            ("unspecified type", |o| o.order_type = 0),
            ("STOP_BUY without a trigger", |o| o.order_type = 3),
            ("STOP_SELL with a zero trigger", |o| {
                o.order_type = 4;
                o.trigger_price = Some("0".into());
            }),
            ("TAKE_BUY with an empty trigger", |o| {
                o.order_type = 5;
                o.trigger_price = Some(String::new());
            }),
            ("TAKE_SELL with a bad trigger", |o| {
                o.order_type = 6;
                o.trigger_price = Some("07".into());
            }),
            ("BUY_PO on a market order", |o| o.order_type = 7),
            ("SELL_PO on a market order", |o| o.order_type = 8),
            ("type 11", |o| o.order_type = 11),
            ("a trigger price", |o| {
                o.trigger_price = Some("5000000000000000000".into())
            }),
            ("an empty trigger", |o| o.trigger_price = Some(String::new())),
            ("an expiry", |o| o.expiration_block = 100),
            ("a short market ID", |o| o.market_id = "0x12".into()),
            ("an uppercase market ID", |o| {
                o.market_id = MARKET.to_uppercase().replacen("0X", "0x", 1)
            }),
            ("no market ID", |o| o.market_id = String::new()),
            ("a bad subaccount", |o| {
                o.order_info.as_mut().unwrap().subaccount_id = "0x01".into()
            }),
            ("a zero price", |o| o.order_info.as_mut().unwrap().price = "0".into()),
            ("a zero size", |o| o.order_info.as_mut().unwrap().quantity = "0".into()),
            ("an empty margin", |o| o.margin = String::new()),
            ("a signed margin", |o| o.margin = "-1".into()),
            ("a margin with a leading zero", |o| o.margin = "012".into()),
            ("no order info", |o| o.order_info = None),
        ];
        for (what, edit) in edits {
            let mut m = plain();
            edit(m.order.as_mut().unwrap());
            assert!(matches!(decoded(&m), Msg::Unknown { .. }), "{what}");
        }
        let mut m = plain();
        m.order = None;
        assert!(matches!(decoded(&m), Msg::Unknown { .. }), "no order");
    }
}

#[cfg(test)]
mod exchange_tests {
    use super::*;
    use prost::Message as _;

    const INJ: Chain = Chain {
        chain_id: "injective-1",
        bech32_prefix: "inj",
        key: crate::chain::KeyKind::EthSecp256k1 {
            pub_key_type_url: "/test.PubKey",
        },
        tokenfactory: None,
        amino_names: &[],
    };
    const MARKET: &str = "0x9b9980167ecc3645ff1a5517886652d94a0825e54a77d2057cbbe3ebee015963";
    const SPOT: &str = "0x0611780ba69656949525013d947713300f56c37b6175e02f26bffa495c3208fe";
    const SUB: &str = "0x9858effd232b4033e47d90003d41ec34ecaeda94000000000000000000000000";
    const HASH: &str = "0xfd97b392c19da66a9f1c93b404dc41a4b6ff6be8ecb3c509499103d016071824";

    fn read(type_url: &str, value: Vec<u8>) -> Msg {
        Msg::decode(
            &Any {
                type_url: type_url.into(),
                value,
            },
            &INJ,
        )
        .expect("decodes")
    }

    fn info() -> ExchangeOrderInfo {
        ExchangeOrderInfo {
            subaccount_id: SUB.into(),
            fee_recipient: "inj1fees".into(),
            price: "6000000000000000000".into(),
            quantity: "10000000000000000000".into(),
            cid: "c1".into(),
        }
    }

    fn perp(order_type: i32, trigger: Option<&str>, margin: &str) -> Vec<u8> {
        ExchangeMsgCreateDerivativeMarketOrder {
            sender: "inj1me".into(),
            order: Some(ExchangeDerivativeOrder {
                market_id: MARKET.into(),
                order_info: Some(info()),
                order_type,
                margin: margin.into(),
                trigger_price: trigger.map(Into::into),
                expiration_block: 0,
            }),
        }
        .encode_to_vec()
    }

    fn spot(order_type: i32, trigger: Option<&str>) -> Vec<u8> {
        ExchangeMsgCreateSpotOrder {
            sender: "inj1me".into(),
            order: Some(ExchangeSpotOrder {
                market_id: SPOT.into(),
                order_info: Some(info()),
                order_type,
                trigger_price: trigger.map(Into::into),
                expiration_block: 0,
            }),
        }
        .encode_to_vec()
    }

    #[test]
    fn perp_limit_orders_and_stops_are_read() {
        // A post-only limit order: read as built, with its margin.
        let m = read(
            DERIVATIVE_LIMIT_ORDER,
            perp(ORDER_BUY_PO, Some("0"), "12000000000000000000"),
        );
        assert_eq!(
            m,
            Msg::ExchangeOrder {
                sender: "inj1me".into(),
                book: Book::Derivative,
                limit: true,
                market_id: MARKET.into(),
                subaccount_id: SUB.into(),
                fee_recipient: "inj1fees".into(),
                side: "buy".into(),
                post_only: true,
                atomic: false,
                price: "6".into(),
                quantity: "10".into(),
                margin: Some("12".into()),
                trigger: None,
                cid: "c1".into(),
            }
        );
        assert_eq!(m.type_url(), DERIVATIVE_LIMIT_ORDER);
        // Each stop and take fires the way the chain checks it: a stop buy and a take sell
        // when the mark rises to the trigger, a stop sell and a take buy when it falls.
        for (n, kind, rising, buy) in [
            (ORDER_STOP_BUY, "stop", true, true),
            (ORDER_STOP_SELL, "stop", false, false),
            (ORDER_TAKE_BUY, "take", false, true),
            (ORDER_TAKE_SELL, "take", true, false),
        ] {
            for t in [DERIVATIVE_MARKET_ORDER, DERIVATIVE_LIMIT_ORDER] {
                let Msg::ExchangeOrder {
                    trigger, side, limit, ..
                } = read(t, perp(n, Some("7500000000000000000"), "0"))
                else {
                    panic!("{n} {t}");
                };
                assert_eq!(
                    trigger,
                    Some(Trigger {
                        kind: kind.into(),
                        price: "7.5".into(),
                        rising
                    }),
                    "{n}"
                );
                assert_eq!(side, if buy { "buy" } else { "sell" });
                assert_eq!(limit, t == DERIVATIVE_LIMIT_ORDER);
            }
        }
        // Atomic is a market order's only; post-only a limit order's only.
        assert!(matches!(
            read(DERIVATIVE_LIMIT_ORDER, perp(ORDER_BUY_ATOMIC, None, "1")),
            Msg::Unknown { .. }
        ));
        assert!(matches!(
            read(DERIVATIVE_MARKET_ORDER, perp(ORDER_SELL_PO, None, "1")),
            Msg::Unknown { .. }
        ));
    }

    #[test]
    fn spot_orders_are_read_and_never_conditional() {
        for (t, n, limit, post_only, atomic) in [
            (SPOT_LIMIT_ORDER, ORDER_SELL, true, false, false),
            (SPOT_LIMIT_ORDER, ORDER_SELL_PO, true, true, false),
            (SPOT_MARKET_ORDER, ORDER_BUY, false, false, false),
            (SPOT_MARKET_ORDER, ORDER_BUY_ATOMIC, false, false, true),
        ] {
            let m = read(t, spot(n, Some("0")));
            let Msg::ExchangeOrder {
                book,
                limit: l,
                post_only: p,
                atomic: a,
                margin,
                trigger,
                price,
                quantity,
                ..
            } = &m
            else {
                panic!("{t} {n}: {m:?}");
            };
            assert_eq!(
                (*book, *l, *p, *a, margin, trigger),
                (Book::Spot, limit, post_only, atomic, &None, &None),
                "{t} {n}"
            );
            assert_eq!((price.as_str(), quantity.as_str()), ("6", "10"));
            assert_eq!(m.type_url(), t);
        }
        for (what, t, bytes) in [
            (
                "a stop",
                SPOT_MARKET_ORDER,
                spot(ORDER_STOP_SELL, Some("5000000000000000000")),
            ),
            (
                "a trigger on a plain order",
                SPOT_LIMIT_ORDER,
                spot(ORDER_SELL, Some("5000000000000000000")),
            ),
            (
                "post-only on a market order",
                SPOT_MARKET_ORDER,
                spot(ORDER_BUY_PO, None),
            ),
            (
                "atomic on a limit order",
                SPOT_LIMIT_ORDER,
                spot(ORDER_SELL_ATOMIC, None),
            ),
            ("type 11", SPOT_LIMIT_ORDER, spot(11, None)),
        ] {
            assert!(matches!(read(t, bytes), Msg::Unknown { .. }), "{what}");
        }
        let mut m = ExchangeMsgCreateSpotOrder::decode(spot(ORDER_SELL, None).as_slice()).unwrap();
        m.order.as_mut().unwrap().expiration_block = 5;
        assert!(
            matches!(read(SPOT_LIMIT_ORDER, m.encode_to_vec()), Msg::Unknown { .. }),
            "an expiry"
        );
    }

    #[test]
    fn cancels_name_one_order() {
        let spot_cancel = |hash: &str, cid: &str| {
            ExchangeMsgCancelSpotOrder {
                sender: "inj1me".into(),
                market_id: SPOT.into(),
                subaccount_id: SUB.into(),
                order_hash: hash.into(),
                cid: cid.into(),
            }
            .encode_to_vec()
        };
        assert_eq!(
            read(CANCEL_SPOT_ORDER, spot_cancel(HASH, "")),
            Msg::CancelOrder {
                sender: "inj1me".into(),
                book: Book::Spot,
                market_id: SPOT.into(),
                subaccount_id: SUB.into(),
                order_hash: HASH.into(),
                cid: String::new(),
            }
        );
        // By client ID when there's no hash.
        assert!(matches!(
            read(CANCEL_SPOT_ORDER, spot_cancel("", "c1")),
            Msg::CancelOrder { .. }
        ));
        // Either case reads, as the chain reads it.
        let upper = HASH.to_uppercase().replacen("0X", "0x", 1);
        assert!(matches!(
            read(CANCEL_SPOT_ORDER, spot_cancel(&upper, "")),
            Msg::CancelOrder { .. }
        ));
        for (hash, cid) in [("", ""), ("0x12", ""), ("0xzz", "c1"), (&HASH[..64], "c1")] {
            assert!(
                matches!(read(CANCEL_SPOT_ORDER, spot_cancel(hash, cid)), Msg::Unknown { .. }),
                "{hash:?} {cid:?}"
            );
        }
        let perp_cancel = ExchangeMsgCancelDerivativeOrder {
            sender: "inj1me".into(),
            market_id: MARKET.into(),
            subaccount_id: SUB.into(),
            order_hash: HASH.into(),
            order_mask: 1,
            cid: String::new(),
        };
        let m = read(CANCEL_DERIVATIVE_ORDER, perp_cancel.encode_to_vec());
        assert!(matches!(
            m,
            Msg::CancelOrder {
                book: Book::Derivative,
                ..
            }
        ));
        assert_eq!(m.type_url(), CANCEL_DERIVATIVE_ORDER);
    }

    #[test]
    fn a_batch_is_read_only_when_it_just_cancels_whole_markets() {
        let batch = || ExchangeMsgBatchUpdateOrders {
            sender: "inj1me".into(),
            subaccount_id: SUB.into(),
            spot_market_ids_to_cancel_all: vec![SPOT.into()],
            derivative_market_ids_to_cancel_all: vec![MARKET.into()],
            ..Default::default()
        };
        assert_eq!(
            read(BATCH_UPDATE_ORDERS, batch().encode_to_vec()),
            Msg::CancelAllOrders {
                sender: "inj1me".into(),
                subaccount_id: SUB.into(),
                spot_market_ids: vec![SPOT.into()],
                derivative_market_ids: vec![MARKET.into()],
            }
        );
        type Edit = fn(&mut ExchangeMsgBatchUpdateOrders);
        let edits: Vec<(&str, Edit)> = vec![
            ("no markets", |b| {
                b.spot_market_ids_to_cancel_all.clear();
                b.derivative_market_ids_to_cancel_all.clear();
            }),
            ("a bad market", |b| b.spot_market_ids_to_cancel_all.push("0x12".into())),
            ("a bad subaccount", |b| b.subaccount_id = "0x01".into()),
            ("an order to create", |b| b.spot_orders_to_create.push(vec![10, 0])),
            ("a market order to create", |b| {
                b.derivative_market_orders_to_create.push(vec![10, 0])
            }),
            ("a cancel by hash", |b| b.derivative_orders_to_cancel.push(vec![10, 0])),
            ("binary options", |b| {
                b.binary_options_market_ids_to_cancel_all.push(MARKET.into())
            }),
        ];
        for (what, edit) in edits {
            let mut b = batch();
            edit(&mut b);
            assert!(
                matches!(read(BATCH_UPDATE_ORDERS, b.encode_to_vec()), Msg::Unknown { .. }),
                "{what}"
            );
        }
    }

    #[test]
    fn margin_moves_are_read() {
        let margin = |amount: &str| {
            ExchangeMsgPositionMargin {
                sender: "inj1me".into(),
                source_subaccount_id: SUB.into(),
                destination_subaccount_id: SUB.into(),
                market_id: MARKET.into(),
                amount: amount.into(),
            }
            .encode_to_vec()
        };
        for (t, add) in [(INCREASE_POSITION_MARGIN, true), (DECREASE_POSITION_MARGIN, false)] {
            let m = read(t, margin("2500000000000000000"));
            assert_eq!(
                m,
                Msg::PositionMargin {
                    sender: "inj1me".into(),
                    add,
                    market_id: MARKET.into(),
                    source_subaccount_id: SUB.into(),
                    destination_subaccount_id: SUB.into(),
                    amount: "2.5".into(),
                }
            );
            assert_eq!(m.type_url(), t);
            for bad in ["0", "", "-1", "025"] {
                assert!(matches!(read(t, margin(bad)), Msg::Unknown { .. }), "{bad:?}");
            }
        }
    }
}

#[cfg(test)]
mod compat_tests {
    use super::*;
    use prost::Message as _;

    const INJ: Chain = Chain {
        chain_id: "injective-1",
        bech32_prefix: "inj",
        key: crate::chain::KeyKind::EthSecp256k1 {
            pub_key_type_url: "/test.PubKey",
        },
        tokenfactory: None,
        amino_names: &[],
    };
    const CW20: &str = "inj1c6lxety9hqn9q4khwqvjcfa24c2qeqvvfsg4fm";
    const TRANSFER: &str = r#"{"transfer":{"recipient":"inj1them","amount":"5"}}"#;

    fn coin(denom: &str, amount: &str) -> Coin {
        Coin::new(denom, amount).unwrap()
    }

    fn compat(msg: &str, funds: &str) -> Any {
        Any {
            type_url: EXECUTE_CONTRACT_COMPAT.into(),
            value: WasmxMsgExecuteContractCompat {
                sender: "inj1me".into(),
                contract: CW20.into(),
                msg: msg.into(),
                funds: funds.into(),
            }
            .encode_to_vec(),
        }
    }

    #[test]
    fn funds_have_one_spelling() {
        let erc20 = "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a";
        for (s, want) in [
            ("0", vec![]),
            ("", vec![]),
            ("5inj", vec![coin("inj", "5")]),
            // From the corpus: a Choice aggregator swap paying in an ERC20-backed denom.
            (
                "77411327erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
                vec![coin(erc20, "77411327")],
            ),
            (
                "5inj,7factory/inj1x/sub",
                vec![coin("inj", "5"), coin("factory/inj1x/sub", "7")],
            ),
            // The chain sorts; the order written changes nothing it does.
            ("7peggy0xdAC1,5inj", vec![coin("peggy0xdAC1", "7"), coin("inj", "5")]),
        ] {
            assert_eq!(compat_funds(s), Some(want), "{s:?}");
        }
        let long = format!("{}inj", "9".repeat(79));
        for bad in [
            "0inj",
            "05inj",
            "00",
            "5 inj",
            " 5inj",
            "5inj ",
            " 0",
            "1.5inj",
            ".5inj",
            "5inj,5inj",
            "5inj,",
            ",5inj",
            "5inj,,7atom",
            "inj",
            "5",
            "5in",
            "5inj;7atom",
            "+5inj",
            "-5inj",
            "5\u{e9}inj",
            "\u{663}inj",
            "5ïnj",
            long.as_str(),
        ] {
            assert_eq!(compat_funds(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn compat_funds_is_capped_and_linear() {
        let names = |n: usize| (0..n).map(|i| format!("1d{i:05}")).collect::<Vec<_>>().join(",");
        assert_eq!(
            compat_funds(&names(MAX_COMPAT_COINS)).map(|c| c.len()),
            Some(MAX_COMPAT_COINS)
        );
        assert_eq!(compat_funds(&names(MAX_COMPAT_COINS + 1)), None);
        // A site's whole 1 MB request of distinct denoms is refused at the cap, not scanned.
        let at = std::time::Instant::now();
        assert_eq!(compat_funds(&names(99_000)), None);
        assert!(at.elapsed() < std::time::Duration::from_millis(200));
    }

    #[test]
    fn a_compat_call_reads_as_the_contract_call_the_chain_runs() {
        let m = Msg::decode(&compat(TRANSFER, "0"), &INJ).unwrap();
        assert_eq!(
            m,
            Msg::ExecuteContract {
                sender: "inj1me".into(),
                contract: CW20.into(),
                funds: vec![],
                json: TRANSFER.into(),
                call: ContractCall::Cw20Transfer {
                    recipient: "inj1them".into(),
                    amount: "5".into(),
                },
                compat: true,
            }
        );
        assert_eq!((m.type_url(), m.signer()), (EXECUTE_CONTRACT_COMPAT, Some("inj1me")));
        let Msg::ExecuteContract { funds, .. } = Msg::decode(&compat("{}", "5inj,7atom1"), &INJ).unwrap() else {
            panic!("a contract call");
        };
        assert_eq!(funds, vec![coin("inj", "5"), coin("atom1", "7")]);
    }

    #[test]
    fn funds_it_does_not_read_stay_unknown_and_bad_calls_are_refused() {
        for funds in ["1.5inj", "0inj", " 5inj", "5inj,5inj"] {
            let any = compat("{}", funds);
            assert_eq!(
                Msg::decode(&any, &INJ).unwrap(),
                Msg::Unknown {
                    type_url: EXECUTE_CONTRACT_COMPAT.into(),
                    value: any.value.clone(),
                },
                "{funds:?}"
            );
        }
        // The chain refuses a message that isn't JSON; so does the wallet, as for wasmd's.
        assert_eq!(
            Msg::decode(&compat("not json", "0"), &INJ).unwrap_err(),
            Error::ContractJson
        );
        // A field the message doesn't have (tag 5) doesn't round-trip.
        let mut any = compat("{}", "0");
        any.value.extend_from_slice(&[0x2a, 0x01, b'x']);
        assert_eq!(
            Msg::decode(&any, &INJ).unwrap_err(),
            Error::NonCanonical("MsgExecuteContractCompat")
        );
    }

    #[test]
    fn the_wallet_does_not_render_compat_as_amino_json() {
        let m = Msg::decode(&compat(TRANSFER, "0"), &INJ).unwrap();
        assert!(crate::amino::render_msg(&m).is_err());
    }
}
