// Liquidations from Injective's indexer (see ../src/liquidations.ts). The trades are mainnet's
// as the indexer gave them (2026-12-08), trimmed to what is read.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Lcd } from "../src/lcd.ts";
import { fetchLiquidations, liquidationActivity, liquidationTx, parseFills, parseLiquidations, PERP_INDEXER } from "../src/liquidations.ts";
import { NETWORKS } from "../src/networks.ts";

const SUB = "0x6c9bd2cf268f1d2dc55ef79a2bbd8f83c2163500000000000000000000000000";
const MARKET = "0x850d20ea50d8cc80416e668e01768d4344f21a95fbff1454e3e40b9d8720c8d2";

/** A short of 12, bought back by the liquidator at 0.140019 (USDT, 6 decimals). */
const LIQUIDATED = {
  orderHash: "0x59b4b39b2dddf2b5decf8fe4e01d317c88dcaf7673e2558ca71b69675aa25060",
  subaccountId: SUB,
  marketId: MARKET,
  tradeExecutionType: "market",
  isLiquidation: true,
  positionDelta: { tradeDirection: "buy", executionPrice: "140019", executionQuantity: "12", executionMargin: "0" },
  payout: "5",
  fee: "0",
  executedAt: 1796745811798,
  tradeId: "195151484_1",
  executionSide: "taker",
  pnl: "-284141",
};
/** The same account's own fill, earlier. */
const FILL = {
  ...LIQUIDATED,
  tradeExecutionType: "limitFill",
  isLiquidation: false,
  positionDelta: { tradeDirection: "sell", executionPrice: "139594", executionQuantity: "20", executionMargin: "558223" },
  tradeId: "195182736_2",
  pnl: "0",
};

test("the liquidated side of a liquidation: its position's side, size, price and all its margin", () => {
  const [l, ...rest] = parseLiquidations({ trades: [FILL, LIQUIDATED] }, [SUB]);
  assert.equal(rest.length, 0, "a plain fill is not one");
  assert.deepEqual(l, {
    tradeId: "195151484_1",
    height: 195151484n,
    time: "2026-12-08T16:03:31.798Z",
    subaccountId: SUB,
    marketId: MARKET,
    // A buy closed it: the position was short.
    long: false,
    quantity: "12",
    price: "140019",
    // payout − pnl: 5 + 284141.
    margin: 284146n,
  });
  // Decimal payout and pnl, as the indexer gives them for larger positions: whole base units.
  const big = parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "4394642.613131773716", pnl: "-846808767.57818665906", positionDelta: { ...LIQUIDATED.positionDelta, tradeDirection: "sell" } }] }, [SUB]);
  assert.equal(big[0]!.margin, 851203410n);
  assert.equal(big[0]!.long, true);
});

test("only the trading accounts asked about, and only well-formed trades", () => {
  assert.deepEqual(parseLiquidations({ trades: [LIQUIDATED] }, [`0x${"ab".repeat(32)}`]), []);
  // Upper case in the answer or the ask still matches.
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, subaccountId: SUB.toUpperCase().replace("0X", "0x") }] }, [SUB.toUpperCase().replace("0X", "0x")]).length, 1);
  for (const bad of [
    { ...LIQUIDATED, isLiquidation: "true" },
    { ...LIQUIDATED, tradeId: "x_1" },
    { ...LIQUIDATED, marketId: "0x12" },
    { ...LIQUIDATED, executedAt: "soon" },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, tradeDirection: "up" } },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionQuantity: "-1" } },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionPrice: "1e5" } },
  ]) {
    assert.deepEqual(parseLiquidations({ trades: [bad] }, [SUB]), [], JSON.stringify(bad).slice(0, 80));
  }
  // Figures that don't add up to a margin: still a liquidation, with no margin said.
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "oops" }] }, [SUB])[0]!.margin, null);
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "0", pnl: "10" }] }, [SUB])[0]!.margin, null);
  assert.deepEqual(parseLiquidations(null, [SUB]), []);
});

test("one indexer read for all the trading accounts, paged; done once the trades run out", async () => {
  const asked: URL[] = [];
  const fetch = (async (input: string) => {
    asked.push(new URL(input));
    return new Response(JSON.stringify({ trades: [LIQUIDATED, FILL], paging: { total: 102, from: 101, to: 102 } }));
  }) as unknown as typeof globalThis.fetch;
  const other = `0x${"6c9bd2cf268f1d2dc55ef79a2bbd8f83c2163500"}${"1".padStart(24, "0")}`;
  const r = await fetchLiquidations(fetch, PERP_INDEXER.mainnet, [SUB, other], 2);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.origin + asked[0]!.pathname, "https://sentry.exchange.grpc-web.injective.network/api/exchange/derivative/v2/trades");
  assert.deepEqual(asked[0]!.searchParams.getAll("subaccountIds"), [SUB, other]);
  assert.deepEqual([asked[0]!.searchParams.get("skip"), asked[0]!.searchParams.get("limit")], ["100", "100"]);
  assert.deepEqual([r.liquidations.map((l) => l.tradeId), r.fills.map((f) => f.height), r.done], [["195151484_1"], [195182736n], true]);
  // A full page with more behind it: not done.
  const full = (async () => new Response(JSON.stringify({ trades: Array(5).fill(FILL), paging: { total: 9 } }))) as unknown as typeof globalThis.fetch;
  assert.equal((await fetchLiquidations(full, PERP_INDEXER.mainnet, [SUB], 1, 5)).done, false);
  // Nothing asked when there is nothing to ask about; never anyone else's.
  assert.deepEqual(await fetchLiquidations(fetch, PERP_INDEXER.mainnet, []), { liquidations: [], fills: [], done: true });
  await assert.rejects(fetchLiquidations(fetch, PERP_INDEXER.mainnet, ["inj1abc"]), RangeError);
  const down = (async () => new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch;
  await assert.rejects(fetchLiquidations(down, PERP_INDEXER.mainnet, [SUB]), /HTTP 503/);
});

test("the liquidator's transaction: the MsgLiquidatePosition at that height for that account and market", async () => {
  const queries: string[] = [];
  const tx = (hash: string, msg: Record<string, unknown>) => ({ txhash: hash, height: "195151484", timestamp: "2026-12-08T08:43:31Z", code: 0, tx: { body: { messages: [msg] }, auth_info: { fee: { amount: [] } } }, events: [] });
  const fetch = (async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/node_info")) return new Response(JSON.stringify({ default_node_info: { network: "injective-1" } }));
    queries.push(url.searchParams.get("query") ?? "");
    return new Response(
      JSON.stringify({
        tx_responses: [
          tx("AA".repeat(32), { "@type": "/injective.exchange.v2.MsgLiquidatePosition", subaccount_id: `0x${"12".repeat(32)}`, market_id: MARKET }),
          tx("BB".repeat(32), { "@type": "/cosmos.bank.v1beta1.MsgSend" }),
          tx("6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21", { "@type": "/injective.exchange.v2.MsgLiquidatePosition", subaccount_id: SUB, market_id: MARKET }),
        ],
        total: "3",
      }),
    );
  }) as unknown as typeof globalThis.fetch;
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch);
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB]);
  assert.equal(await liquidationTx(lcd, l!), "6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21");
  assert.deepEqual(queries, ["tx.height=195151484"]);
  assert.equal(await liquidationTx(lcd, { ...l!, marketId: `0x${"34".repeat(32)}` }), null);
});

test("the liquidator's transaction: a MsgBatchLiquidatePositions that lists it (2E4BC08F… on mainnet)", async () => {
  const fetch = (async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/node_info")) return new Response(JSON.stringify({ default_node_info: { network: "injective-1" } }));
    const msg = {
      "@type": "/injective.exchange.v2.MsgBatchLiquidatePositions",
      sender: "inj1gtdg7svek9w5zppu4u4j5qm5wge0jl87936h7e",
      liquidations: [
        { subaccount_id: `0x${"93".repeat(32)}`, market_id: MARKET, order: null },
        { subaccount_id: SUB, market_id: MARKET, order: null },
      ],
    };
    const tx = { txhash: "2E4BC08F273BB1D7D41086826D2B5281FC27C0850BD6F55B281000640A93D4F4", height: "195151484", timestamp: "2026-12-08T22:01:05Z", code: 0, tx: { body: { messages: [msg] }, auth_info: { fee: { amount: [] } } }, events: [] };
    return new Response(JSON.stringify({ tx_responses: [tx], total: "1" }));
  }) as unknown as typeof globalThis.fetch;
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch);
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB]);
  assert.equal(await liquidationTx(lcd, l!), "2E4BC08F273BB1D7D41086826D2B5281FC27C0850BD6F55B281000640A93D4F4");
  assert.equal(await liquidationTx(lcd, { ...l!, subaccountId: `0x${"77".repeat(32)}` }), null);
});

test("as an Activity row: the market, side, size, price in the quote token, and the margin lost", () => {
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB]);
  const m = { ticker: "XRP/USDT PERP", base: "XRP", quoteDenom: "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7", quoteDecimals: 6 };
  const a = liquidationActivity(l!, m, 0, "6EA9");
  assert.deepEqual(a, {
    hash: "6EA9",
    height: "195151484",
    time: "2026-12-08T16:03:31.798Z",
    ok: true,
    kind: "liquidation",
    signed: false,
    changes: [],
    fee: [],
    liquidation: { marketId: MARKET, market: "XRP/USDT PERP", base: "XRP", long: false, quantity: "12", price: "0.140019", margin: { denom: m.quoteDenom, amount: "284146" }, account: 0 },
  });
  // Without the liquidator's transaction: a key of its own, said to be one.
  const b = liquidationActivity({ ...l!, margin: null }, m, 3, null);
  assert.equal(b.hash, "liquidation:195151484_1");
  assert.deepEqual([b.liquidation!.unknownTx, b.liquidation!.account, b.liquidation!.margin], [true, 3, undefined]);
});

test("the account's other fills: size, price, and a close's PnL and payout, whole base units (195182515_1 on mainnet)", () => {
  const close = {
    ...LIQUIDATED,
    tradeExecutionType: "market",
    isLiquidation: false,
    positionDelta: { tradeDirection: "sell", executionPrice: "118626", executionQuantity: "171", executionMargin: "0" },
    payout: "12248426.130080472416",
    pnl: "10236381.714954",
    tradeId: "195182515_1",
  };
  const fills = parseFills({ trades: [LIQUIDATED, close, { ...close, subaccountId: `0x${"99".repeat(32)}` }, { ...close, tradeId: "bad" }] }, [SUB]);
  assert.deepEqual(fills, [{ height: 195182515n, subaccountId: SUB, marketId: MARKET, quantity: "171", price: "118626", pnl: 10236381n, payout: 12248426n }]);
  // A loss rounds toward zero, like the chain's own coins.
  assert.equal(parseFills({ trades: [{ ...close, pnl: "-284141.9" }] }, [SUB])[0]!.pnl, -284141n);
});
