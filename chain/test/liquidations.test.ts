// Liquidations from Injective's indexer (see ../src/liquidations.ts). The trades are mainnet's
// as the indexer gave them (2026-12-08), trimmed to what is read.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Lcd } from "../src/lcd.ts";
import { BATCH_LIQUIDATE, fetchLiquidations, fillActivity, fillKey, fillSummary, foldLiquidations, LIQUIDATE, LIQUIDATION_PAGE, liquidationActivity, liquidationLoss, liquidationOnce, liquidationTx, PAGE_OVERLAP, parseFills, parseLiquidations, parseTrades, PERP_INDEXER } from "../src/liquidations.ts";
import { NETWORKS } from "../src/networks.ts";
import { plainPrice } from "../src/perps.ts";
import { TooLarge } from "../src/pool.ts";

const SUB = "0x6c9bd2cf268f1d2dc55ef79a2bbd8f83c2163500000000000000000000000000";
const MARKET = "0x850d20ea50d8cc80416e668e01768d4344f21a95fbff1454e3e40b9d8720c8d2";
const NOW = Date.parse("2026-12-09T00:00:00Z");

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

const answering = (body: unknown, asked?: URL[]) =>
  (async (input: string) => {
    asked?.push(new URL(input));
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  }) as unknown as typeof globalThis.fetch;

test("the liquidated side of a liquidation: its position's side, size, price and all its margin", () => {
  const [l, ...rest] = parseLiquidations({ trades: [FILL, LIQUIDATED] }, [SUB], NOW);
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
    shortfall: null,
  });
  // Decimal payout and pnl, as the indexer gives them for larger positions: whole base units.
  const big = parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "4394642.613131773716", pnl: "-846808767.57818665906", positionDelta: { ...LIQUIDATED.positionDelta, tradeDirection: "sell" } }] }, [SUB], NOW);
  assert.equal(big[0]!.margin, 851203410n);
  assert.equal(big[0]!.long, true);
});

test("a loss past the margin: the chain takes up to -payout more, so at most -pnl is lost", () => {
  // 20 of margin, a loss of 25: payout -5.
  const [l] = parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "-5000000", pnl: "-25000000" }] }, [SUB], NOW);
  assert.deepEqual([l!.margin, l!.shortfall], [20000000n, 5000000n]);
  const m = { ticker: "XRP/USDT PERP", base: "XRP", quoteDenom: "usdt", quoteDecimals: 6 };
  const row = liquidationActivity(l!, m, 1, null);
  assert.deepEqual(row.liquidation!.shortfall, { denom: "usdt", amount: "5000000" });
  assert.deepEqual(liquidationLoss(row), { lost: { denom: "usdt", amount: "25000000" }, atMost: true });
  // The default trading account's balance moves are on its row (see the fold below): what
  // was taken from it is known exactly.
  const own = { ...liquidationActivity(l!, m, 0, "AB"), changes: [{ denom: "usdt", amount: "-3000000" }] };
  assert.deepEqual(liquidationLoss(own), { lost: { denom: "usdt", amount: "23000000" }, atMost: false });
  // A loss within the margin: the margin, exactly.
  const [w] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB], NOW);
  assert.deepEqual(liquidationLoss(liquidationActivity(w!, m, 1, null)), { lost: { denom: "usdt", amount: "284146" }, atMost: false });
  assert.equal(liquidationLoss(liquidationActivity({ ...w!, margin: null }, m, 1, null)), null);
});

test("only the trading accounts asked about, and only well-formed trades", () => {
  assert.deepEqual(parseLiquidations({ trades: [LIQUIDATED] }, [`0x${"ab".repeat(32)}`], NOW), []);
  // Upper case in the answer or the ask still matches.
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, subaccountId: SUB.toUpperCase().replace("0X", "0x") }] }, [SUB.toUpperCase().replace("0X", "0x")], NOW).length, 1);
  for (const bad of [
    { ...LIQUIDATED, isLiquidation: "true" },
    { ...LIQUIDATED, tradeId: "x_1" },
    { ...LIQUIDATED, tradeId: "0195151484_1" },
    { ...LIQUIDATED, marketId: "0x12" },
    { ...LIQUIDATED, executedAt: "soon" },
    { ...LIQUIDATED, executedAt: true },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, tradeDirection: "up" } },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionQuantity: "-1" } },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionPrice: "1e5" } },
    // Leading zeros, and digits past any real amount.
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionQuantity: "012" } },
    { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionPrice: "1".repeat(41) } },
  ]) {
    assert.deepEqual(parseLiquidations({ trades: [bad] }, [SUB], NOW), [], JSON.stringify(bad).slice(0, 80));
  }
  // Figures that don't add up to a margin: still a liquidation, with no margin said.
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "oops" }] }, [SUB], NOW)[0]!.margin, null);
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "0", pnl: "10" }] }, [SUB], NOW)[0]!.margin, null);
  assert.equal(parseLiquidations({ trades: [{ ...LIQUIDATED, payout: "0".padEnd(43, "0") }] }, [SUB], NOW)[0]!.margin, null);
  assert.deepEqual(parseLiquidations(null, [SUB], NOW), []);
  // A trade ID given twice counts once.
  assert.equal(parseLiquidations({ trades: [LIQUIDATED, LIQUIDATED, { ...LIQUIDATED, positionDelta: { ...LIQUIDATED.positionDelta, executionQuantity: "99" } }] }, [SUB], NOW).length, 1);
});

test("a time past what a date can hold, or more than a day ahead, is skipped, not the page", () => {
  const later = { ...LIQUIDATED, tradeId: "195151485_1", executedAt: NOW + 3_600_000 };
  for (const at of [8.64e15 + 1, 2 ** 53 - 1, NOW + 2 * 86_400_000]) {
    const { liquidations, heights } = parseTrades([{ ...LIQUIDATED, executedAt: at }, later], [SUB], NOW);
    assert.deepEqual(
      liquidations.map((l) => l.tradeId),
      ["195151485_1"],
      String(at),
    );
    assert.deepEqual(heights, [195151485n]);
  }
});

test("one indexer read for all the trading accounts, market fills only, paged with an overlap", async () => {
  const asked: URL[] = [];
  const other = `0x${"6c9bd2cf268f1d2dc55ef79a2bbd8f83c2163500"}${"1".padStart(24, "0")}`;
  const r = await fetchLiquidations(answering({ trades: [LIQUIDATED, FILL], paging: { total: 102 } }, asked), PERP_INDEXER.mainnet, [SUB, other], { page: 2, now: NOW });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.origin + asked[0]!.pathname, "https://sentry.exchange.grpc-web.injective.network/api/exchange/derivative/v2/trades");
  assert.deepEqual(asked[0]!.searchParams.getAll("subaccountIds"), [SUB, other]);
  assert.equal(asked[0]!.searchParams.get("executionTypes"), "market");
  // Page 2 starts where page 1's own fills ended, and reads some of page 3's.
  assert.deepEqual([asked[0]!.searchParams.get("skip"), asked[0]!.searchParams.get("limit")], [String(LIQUIDATION_PAGE), String(LIQUIDATION_PAGE + PAGE_OVERLAP)]);
  assert.equal(asked[0]!.searchParams.get("startTime"), null);
  assert.deepEqual([r.liquidations.map((l) => l.tradeId), r.heights, r.done], [["195151484_1"], [195151484n, 195182736n], true]);
  // A full page: not done.
  const full = answering({ trades: Array.from({ length: 15 }, (_, i) => ({ ...FILL, tradeId: `${100 + i}_1` })), paging: { total: 99 } });
  assert.equal((await fetchLiquidations(full, PERP_INDEXER.mainnet, [SUB], { size: 5, now: NOW })).done, false);
  // From a time on: that time, and no overlap.
  asked.length = 0;
  await fetchLiquidations(answering({ paging: { total: 0 } }, asked), PERP_INDEXER.mainnet, [SUB], { size: 20, since: NOW - 60_000, now: NOW });
  assert.deepEqual([asked[0]!.searchParams.get("startTime"), asked[0]!.searchParams.get("limit"), asked[0]!.searchParams.get("skip")], [String(NOW - 60_000), "20", "0"]);
  // Nothing asked when there is nothing to ask about; never anyone else's.
  assert.deepEqual(await fetchLiquidations(answering({}), PERP_INDEXER.mainnet, []), { liquidations: [], fills: [], heights: [], done: true });
  await assert.rejects(fetchLiquidations(answering({}), PERP_INDEXER.mainnet, ["inj1abc"]), RangeError);
  const down = (async () => new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch;
  await assert.rejects(fetchLiquidations(down, PERP_INDEXER.mainnet, [SUB]), /HTTP 503/);
});

test("no trades: the indexer leaves the key out, which is an empty page, not an indexer down", async () => {
  // As mainnet and testnet answer for an account that never traded perps, and for a page past
  // the last trade.
  for (const body of ['{"paging":{"total":0}}', '{"paging":{"total":3,"from":0,"to":0}}', '{"trades":null,"paging":{"total":0}}']) {
    assert.deepEqual(await fetchLiquidations(answering(body), PERP_INDEXER.mainnet, [SUB], { now: NOW }), { liquidations: [], fills: [], heights: [], done: true }, body);
  }
  // An error (testnet's answer to a filter it can't read), or anything that isn't a page.
  for (const body of ['{"name":"internal","message":"bad filter"}', "[]", "null", '"ok"', "{", '{"trades":{},"paging":{}}']) {
    await assert.rejects(fetchLiquidations(answering(body), PERP_INDEXER.mainnet, [SUB], { now: NOW }), /indexer/, body);
  }
});

test("an answer holding more than was asked for is read only as far as was asked, and never past 1 MiB", async () => {
  // 1,000 rows for a page of 50 (+10): only the first 60 count.
  const many = Array.from({ length: 1000 }, (_, i) => ({ ...LIQUIDATED, tradeId: `${200_000_000 - i}_1` }));
  const some = await fetchLiquidations(answering({ trades: many, paging: { total: 5000 } }), PERP_INDEXER.mainnet, [SUB], { now: NOW });
  assert.equal(some.liquidations.length, LIQUIDATION_PAGE + PAGE_OVERLAP);
  assert.equal(some.heights.length, LIQUIDATION_PAGE + PAGE_OVERLAP);
  assert.equal(some.done, false);
  // Past 1 MiB: cut off, not read.
  const more = Array.from({ length: 5000 }, (_, i) => ({ ...LIQUIDATED, tradeId: `${200_000_000 - i}_1` }));
  await assert.rejects(fetchLiquidations(answering({ trades: more, paging: { total: 5000 } }), PERP_INDEXER.mainnet, [SUB], { now: NOW }), TooLarge);
  // Under 1 MiB, but far more JSON values than trades can make: not parsed.
  const bomb = `{"paging":{},"trades":[${"[],".repeat(200_000)}[]]}`;
  await assert.rejects(fetchLiquidations(answering(bomb), PERP_INDEXER.mainnet, [SUB], { now: NOW }), /too large/);
});

test("the liquidator's transaction: one that ran, at that height, liquidating that account's position in that market", async () => {
  const queries: [string, string][] = [];
  const tx = (hash: string, code: number, msg: Record<string, unknown>) => ({ txhash: hash, height: "195151484", timestamp: "2026-12-08T08:43:31Z", code, tx: { body: { messages: [msg] }, auth_info: { fee: { amount: [] } } }, events: [] });
  const liquidate = (sub: string) => ({ "@type": LIQUIDATE, subaccount_id: sub, market_id: MARKET });
  let responses: unknown[] = [];
  const fetch = (async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/node_info")) return new Response(JSON.stringify({ default_node_info: { network: "injective-1" } }));
    queries.push([url.searchParams.get("query") ?? "", url.searchParams.get("limit") ?? ""]);
    return new Response(JSON.stringify({ tx_responses: responses, total: String(responses.length) }));
  }) as unknown as typeof globalThis.fetch;
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch);
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB], NOW);
  // Liquidators race for a position: the losers' transactions, failed, sit in the same block,
  // newest first. Only the one that ran counts.
  responses = [
    tx("AA".repeat(32), 0, liquidate(`0x${"12".repeat(32)}`)),
    tx("CC".repeat(32), 5, liquidate(SUB)),
    tx("6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21", 0, liquidate(SUB)),
  ];
  assert.deepEqual(await liquidationTx(lcd, l!), { hash: "6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21", time: Date.parse("2026-12-08T08:43:31Z") });
  // Only transactions with that message are asked for, a few.
  assert.deepEqual(queries, [[`tx.height=195151484 AND message.action='/injective.exchange.v2.MsgLiquidatePosition'`, "20"]]);
  assert.equal(await liquidationTx(lcd, { ...l!, marketId: `0x${"34".repeat(32)}` }), null);
  // Only failed ones, or another message of that name: none.
  responses = [tx("CC".repeat(32), 5, liquidate(SUB)), tx("DD".repeat(32), 0, { ...liquidate(SUB), "@type": "/injective.exchange.v1beta1.MsgLiquidatePosition" })];
  assert.equal(await liquidationTx(lcd, l!), null);
});

test("the liquidator's transaction: else a batch that ran and lists it, never ahead of a single one that ran", async () => {
  const queries: string[] = [];
  const tx = (hash: string, code: number, msg: Record<string, unknown>) => ({ txhash: hash, height: "195151484", timestamp: "2026-12-08T22:01:05Z", code, tx: { body: { messages: [msg] }, auth_info: { fee: { amount: [] } } }, events: [] });
  const batch = (subs: string[]) => ({ "@type": BATCH_LIQUIDATE, sender: "inj1gtdg7svek9w5zppu4u4j5qm5wge0jl87936h7e", liquidations: subs.map((s) => ({ subaccount_id: s, market_id: MARKET, order: null })) });
  let singles: unknown[] = [];
  let batches: unknown[] = [];
  const fetch = (async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/node_info")) return new Response(JSON.stringify({ default_node_info: { network: "injective-1" } }));
    const q = url.searchParams.get("query") ?? "";
    queries.push(q);
    const list = q.endsWith(`'${BATCH_LIQUIDATE}'`) ? batches : singles;
    return new Response(JSON.stringify({ tx_responses: list, total: String(list.length) }));
  }) as unknown as typeof globalThis.fetch;
  const lcd = new Lcd(NETWORKS.mainnet, ["https://a.example"], fetch);
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB], NOW);
  // Mainnet's batch shape (2E4BC08F…), listing this position beside another.
  batches = [tx("2E4BC08F273BB1D7D41086826D2B5281FC27C0850BD6F55B281000640A93D4F4", 0, batch([`0x${"93".repeat(32)}`, SUB]))];
  assert.equal((await liquidationTx(lcd, l!))?.hash, "2E4BC08F273BB1D7D41086826D2B5281FC27C0850BD6F55B281000640A93D4F4");
  assert.deepEqual(queries, [`tx.height=195151484 AND message.action='${LIQUIDATE}'`, `tx.height=195151484 AND message.action='${BATCH_LIQUIDATE}'`]);
  assert.equal(await liquidationTx(lcd, { ...l!, subaccountId: `0x${"77".repeat(32)}` }), null);
  // A failed batch is none.
  batches = [tx("EE".repeat(32), 5, batch([SUB]))];
  assert.equal(await liquidationTx(lcd, l!), null);
  // A single one that ran wins over a batch at the same height (the batch may have done
  // nothing), and the batch isn't asked for.
  batches = [tx("2E4BC08F273BB1D7D41086826D2B5281FC27C0850BD6F55B281000640A93D4F4", 0, batch([SUB]))];
  singles = [tx("9CEFE3B15217".padEnd(64, "0"), 0, { "@type": LIQUIDATE, subaccount_id: SUB, market_id: MARKET })];
  queries.length = 0;
  assert.equal((await liquidationTx(lcd, l!))?.hash, "9CEFE3B15217".padEnd(64, "0"));
  assert.equal(queries.length, 1);
});

test("as an Activity row: keyed by its trade, the liquidator's transaction apart, its market, side, size, price and margin", () => {
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB], NOW);
  const m = { ticker: "XRP/USDT PERP", base: "XRP", quoteDenom: "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7", quoteDecimals: 6 };
  const a = liquidationActivity(l!, m, 0, "6EA9");
  assert.deepEqual(a, {
    hash: "liquidation:195151484_1",
    height: "195151484",
    time: "2026-12-08T16:03:31.798Z",
    ok: true,
    kind: "liquidation",
    signed: false,
    changes: [],
    fee: [],
    liquidation: { marketId: MARKET, market: "XRP/USDT PERP", base: "XRP", long: false, quantity: "12", price: "0.140019", margin: { denom: m.quoteDenom, amount: "284146" }, account: 0, tx: "6EA9" },
  });
  // Without the liquidator's transaction: the same key, and no transaction.
  const b = liquidationActivity({ ...l!, margin: null }, m, 3, null);
  assert.equal(b.hash, a.hash);
  assert.deepEqual([b.liquidation!.tx, b.liquidation!.account, b.liquidation!.margin], [undefined, 3, undefined]);
});

test("one liquidator transaction, two of the account's positions: two rows; its own row folded into the default account's", () => {
  const m = { ticker: "XRP/USDT PERP", base: "XRP", quoteDenom: "usdt", quoteDecimals: 6 };
  const [one, two] = parseLiquidations({ trades: [LIQUIDATED, { ...LIQUIDATED, tradeId: "195151484_2", subaccountId: `${SUB.slice(0, -1)}1`, marketId: `0x${"34".repeat(32)}` }] }, [SUB, `${SUB.slice(0, -1)}1`], NOW);
  const tx = "6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21";
  const rows = [liquidationActivity(two!, m, 1, tx), liquidationActivity(one!, m, 0, tx)];
  assert.notEqual(rows[0]!.hash, rows[1]!.hash);
  // The default account settles through the bank balance, inside the liquidator's transaction:
  // the account's own lists hold that transaction too.
  const own = { hash: tx, height: "195151484", time: "", ok: true, kind: "receive" as const, signed: false, changes: [{ denom: "usdt", amount: "-1000" }], fee: [] };
  const folded = foldLiquidations([own, ...rows]);
  assert.deepEqual(
    folded.map((a) => [a.hash, a.changes]),
    [
      ["liquidation:195151484_2", []],
      ["liquidation:195151484_1", [{ denom: "usdt", amount: "-1000" }]],
    ],
  );
  // Nothing to fold: as it was.
  assert.deepEqual(foldLiquidations(rows), rows);
  assert.deepEqual(foldLiquidations([own]), [own]);
});

// Run-8: the indexer can list one liquidation under any number of trade IDs. The node confirms
// the transaction, so a row (and a notice) is one per transaction, trading account and market.
test("one liquidator transaction listed under several trade IDs: one row", () => {
  const m = { ticker: "XRP/USDT PERP", base: "XRP", quoteDenom: "usdt", quoteDecimals: 6 };
  const tx = "6EA996409AD31757FF2BFA2C427FFBFC3ECD28ED8AAE6208FAF5D94DEDC6BE21";
  const [l] = parseLiquidations({ trades: [LIQUIDATED] }, [SUB], NOW);
  const rows = ["195151484_1", "195151484_7", "195151484_9"].map((tradeId) => liquidationActivity({ ...l!, tradeId }, m, 0, tx));
  assert.equal(new Set(rows.map((r) => r.hash)).size, 3);
  assert.deepEqual(foldLiquidations(rows).map((r) => r.hash), ["liquidation:195151484_1"]);
  // Not confirmed: each stays (nothing ties them together).
  const loose = rows.map((r) => ({ ...r, liquidation: { ...r.liquidation!, tx: undefined } }));
  assert.equal(foldLiquidations(loose).length, 3);
  assert.equal(liquidationOnce(tx.toLowerCase(), l!), liquidationOnce(tx, { ...l!, subaccountId: l!.subaccountId.toUpperCase() }));
});

test("the account's other fills: size, price, and a close's PnL and payout, whole base units (195182515_1 on mainnet)", async () => {
  const close = {
    ...LIQUIDATED,
    tradeExecutionType: "market",
    isLiquidation: false,
    positionDelta: { tradeDirection: "sell", executionPrice: "118626", executionQuantity: "171", executionMargin: "0" },
    payout: "12248426.130080472416",
    pnl: "10236381.714954",
    tradeId: "195182515_1",
  };
  const fills = parseFills({ trades: [LIQUIDATED, close, { ...close, subaccountId: `0x${"99".repeat(32)}` }, { ...close, tradeId: "bad" }] }, [SUB], NOW);
  assert.deepEqual(fills, [
    { tradeId: "195182515_1", height: 195182515n, time: new Date(LIQUIDATED.executedAt).toISOString(), subaccountId: SUB, marketId: MARKET, quantity: "171", price: "118626", buy: false, close: true, fee: null, type: "market", pnl: 10236381n, payout: 12248426n },
  ]);
  // A loss rounds toward zero, like the chain's own coins.
  assert.equal(parseFills({ trades: [{ ...close, pnl: "-284141.9" }] }, [SUB], NOW)[0]!.pnl, -284141n);
  // The same read as the liquidations: one page gives both.
  const r = await fetchLiquidations(answering({ trades: [LIQUIDATED, close], paging: { total: 2 } }), PERP_INDEXER.mainnet, [SUB], { now: NOW });
  assert.deepEqual([r.liquidations.map((x) => x.tradeId), r.fills.map((f) => f.height), r.heights], [["195151484_1"], [195182515n], [195151484n, 195182515n]]);
});

test("a resting order's fills: limit fills asked for too, each repeated; open or close, fee; a row of their own", async () => {
  const asked: URL[] = [];
  await fetchLiquidations(answering({ paging: { total: 0 } }, asked), PERP_INDEXER.mainnet, [SUB], { now: NOW, limits: true });
  assert.deepEqual(asked[0]!.searchParams.getAll("executionTypes"), ["market", "limitFill", "limitMatchNewOrder", "limitMatchRestingOrder"]);
  // Repeated, not a comma list: the indexer answers none to that.
  assert.ok(!asked[0]!.search.includes("%2C") && !asked[0]!.search.includes(","));
  // A resting close of a short, met in two fills; and an open (margin, no payout).
  const close = {
    ...LIQUIDATED,
    tradeExecutionType: "limitFill",
    isLiquidation: false,
    positionDelta: { tradeDirection: "buy", executionPrice: "35000", executionQuantity: "3000", executionMargin: "0" },
    payout: "200000000.4",
    pnl: "30000000.9",
    fee: "21000.5",
    tradeId: "195300000_1",
  };
  const second = { ...close, positionDelta: { ...close.positionDelta, executionPrice: "36000", executionQuantity: "1039" }, payout: "60000000", pnl: "9000000", fee: "7000", tradeId: "195300000_2" };
  const open = { ...close, positionDelta: { ...close.positionDelta, executionMargin: "50000000" }, payout: "0", pnl: "0", tradeId: "195300001_1" };
  const fills = parseFills({ trades: [close, second, open] }, [SUB], NOW);
  assert.deepEqual(
    fills.map((f) => [f.buy, f.close, f.fee, f.type]),
    [
      [true, true, 21000n, "limitFill"],
      [true, true, 7000n, "limitFill"],
      [true, false, 21000n, "limitFill"],
    ],
  );
  const m = { base: "ZETA", quoteDenom: "usdc", quoteDecimals: 6 };
  const row = fillActivity(fills.slice(0, 2), m, 0)!;
  assert.equal(row.hash, fillKey(fills[0]!));
  assert.equal(row.height, "195300000");
  assert.equal(row.signed, false);
  // A buy that closes: the short's.
  assert.deepEqual([row.perp!.long, row.perp!.close, row.perp!.resting], [true, true, { tradeId: "195300000_1", account: 0 }]);
  assert.deepEqual(row.perp!.fill, {
    quantity: "4039",
    price: plainPrice((3000 * 35000 + 1039 * 36000) / 4039 / 1e6),
    pnl: { denom: "usdc", amount: "39000000" },
    fee: { denom: "usdc", amount: "28000" },
    payout: { denom: "usdc", amount: "260000000" },
  });
  // An open made nothing yet: no PnL or payout.
  assert.deepEqual(fillSummary([fills[2]!], m), { quantity: "3000", price: "0.035", fee: { denom: "usdc", amount: "21000" } });
  assert.equal(fillActivity([], m, 0), null);
});
