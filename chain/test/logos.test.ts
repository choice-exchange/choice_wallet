// Token logos from Choice's lists: only Choice's own image proxy, never a barred token's, and
// never a lookalike's (named like a token on the wallet's list or a verified one).

import assert from "node:assert/strict";
import { test } from "node:test";

import { isTokenLogo } from "../src/image.ts";
import { choiceImage, choiceLogos, choiceNames, confusableKey, listedTokens, listTrust, logoKey, MAX_TRUST, onChoiceRule, registryLogos, routeLogos, tokenLogos } from "../src/logos.ts";

const API = "https://evm-api.choice.exchange";
const img = (id: string) => `${API}/img?url=https%3A%2F%2Fimagedelivery.net%2F${id}&w=64&sig=abc`;
const USDT = "peggy0xdAC17F958D2ee523a2206206994597C13D831ec7";
const SAI = "factory/inj10aa0h5s0xwzv95a8pjhwluxcm5feeqygdk3lkm/SAI";

test("only Choice's own image proxy, signed, over https", () => {
  assert.equal(choiceImage(img("a"), API), img("a"));
  assert.equal(choiceImage("https://imagedelivery.net/a/public", API), null);
  assert.equal(choiceImage(`${API}/img?url=x&w=64`, API), null);
  assert.equal(choiceImage(`http://evm-api.choice.exchange/img?url=x&sig=a`, API), null);
  assert.equal(choiceImage(`${API}/other?url=x&sig=a`, API), null);
  assert.equal(choiceImage(`https://user:pw@evm-api.choice.exchange/img?sig=a`, API), null);
  assert.equal(choiceImage(42, API), null);
});

test("an ERC20's logo is kept by its address, whichever form the wallet names it in", () => {
  assert.equal(logoKey("erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a"), "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a");
  assert.equal(logoKey("evm:0xa00c59ff5a080d2b954d0c75e46e22a0c371235a"), "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a");
  assert.equal(logoKey(SAI), SAI);
});

test("the lists are read; a barred token has no logo from any list", () => {
  const registry = registryLogos(
    {
      entries: [
        { denom: SAI, address: "0x8DC3ecb97e6e5f08cd490ba3089da0bb9d59ccb4", symbol: "SAI", logo: img("sai"), logoIsGeneric: false, verification: "unverified", hidden: false, impersonates: null },
        { denom: "factory/inj1x/HID", address: null, symbol: "HID", logo: img("hid"), hidden: true },
        { denom: "factory/inj1x/GEN", address: null, symbol: "GEN", logo: img("gen"), logoIsGeneric: true },
        { denom: "factory/inj1x/IMP", address: "0x1111111111111111111111111111111111111111", symbol: "IMP", logo: img("imp"), impersonates: "0x2222222222222222222222222222222222222222" },
        { denom: "factory/inj1x/RAW", symbol: "RAW", logo: "https://ipfs.io/ipfs/x" },
      ],
    },
    API,
  );
  // The token at 0x1111 is barred in the registry: the launch curve's logo for it isn't taken.
  const route = routeLogos({ tokens: [{ address: "0x1111111111111111111111111111111111111111", symbol: "IMP", logo: img("imp2"), verification: "internal" }, { address: "0x3333333333333333333333333333333333333333", symbol: "KIWI", logo: img("kiwi"), verification: "internal" }, { address: "0x4444444444444444444444444444444444444444", symbol: "BAD", logo: img("bad"), verification: "flagged" }] }, API);
  const logos = choiceLogos("mainnet", [registry, route]);
  assert.deepEqual(Object.fromEntries(logos), {
    [SAI]: img("sai"),
    "0x8dc3ecb97e6e5f08cd490ba3089da0bb9d59ccb4": img("sai"),
    "0x3333333333333333333333333333333333333333": img("kiwi"),
  });
});

test("a CW20's logo is kept under its adapter denom and its cw20: key, and barred under both", () => {
  const cw20 = "inj1300xcg9naqy00fujsr9r8alwk7dh65uqu87xm8";
  const adapter = `factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/${cw20}`;
  const junk = `inj1${"q".repeat(58)}`;
  const logos = choiceLogos("mainnet", [
    tokenLogos({ tokens: [{ address: "0x4e03d02ac621c7c18a906a482efe9c492d06cd8d", bankDenom: adapter, symbol: "SHROOM", logo: img("shroom"), verification: "verified", hidden: false, impersonates: null }] }, API),
    registryLogos({ entries: [{ denom: `factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/${junk}`, symbol: "JUNK", logo: img("junk"), hidden: true }] }, API),
  ]);
  assert.equal(logos.get(adapter), img("shroom"));
  assert.equal(logos.get(`cw20:${cw20}`), img("shroom"));
  assert.equal(logos.get(`cw20:${junk}`), undefined);
  // Another adapter's denom is not the CW20.
  assert.equal(choiceLogos("mainnet", [registryLogos({ entries: [{ denom: `factory/inj1other/${cw20}`, symbol: "SHROOM", logo: img("x"), verification: "verified" }] }, API)]).get(`cw20:${cw20}`), undefined);
});

test("a lookalike keeps its letters: named like a token on the wallet's list, or like a verified one", () => {
  const tokens = tokenLogos(
    {
      tokens: [
        // The real USDT (on the wallet's list) and a verified WINJ.
        { address: "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13", bankDenom: USDT, symbol: "USDT", logo: img("usdt"), verification: "verified", hidden: false, impersonates: null, logoSource: "https://imagedelivery.net/usdt" },
        { address: "0x0000000088827d2d103ee2d9a6b781773ae03ffb", bankDenom: "erc20:0x0000000088827d2d103ee2d9A6b781773AE03FfB", symbol: "WINJ", logo: img("winj"), verification: "verified", logoSource: "x" },
        // Someone else's "usdt" and "WINJ ", and the placeholder.
        { address: "0x5555555555555555555555555555555555555555", bankDenom: "erc20:0x5555555555555555555555555555555555555555", symbol: "usdt", logo: img("fake"), verification: "unverified", logoSource: "x" },
        { address: "0x6666666666666666666666666666666666666666", symbol: "WINJ ", logo: img("fake2"), verification: "unverified", logoSource: "x" },
        { address: "0x7777777777777777777777777777777777777777", symbol: "NEW", logo: img("ph"), verification: "unverified", logoSource: "https://imagedelivery.net/lPzngbR8EltRfBOi_WYaXw/63a231c0-d1c3-4901-1e28-7c4410dfaa00/public" },
      ],
    },
    API,
  );
  const logos = choiceLogos("mainnet", [tokens]);
  assert.equal(logos.get(USDT), img("usdt"));
  // Run-7: named as the wallet shows it. Invisible and control characters the display strips,
  // and a Cyrillic letter among Latin ones, are lookalikes too; an emoji is not.
  const disguised = ["US\u200bDT", "USD\u00adT", "USDT\u2060", "USDT\u0000", "\u202eUSDT", "USD\u0422", "ＵＳＤＴ"];
  const mixed = choiceLogos("mainnet", [
    tokenLogos({ tokens: [...disguised, "🍄SHROOM"].map((symbol, i) => ({ address: `0x${(i + 16).toString(16).repeat(20).slice(0, 40)}`, symbol, logo: img(`d${i}`), verification: "unverified", logoSource: "x" })) }, API),
  ]);
  disguised.forEach((sym, i) => assert.equal(mixed.get(`0x${(i + 16).toString(16).repeat(20).slice(0, 40)}`), undefined, JSON.stringify(sym)));
  assert.equal(mixed.get(`0x${(disguised.length + 16).toString(16).repeat(20).slice(0, 40)}`), img(`d${disguised.length}`));
  assert.equal(logos.get("0x0000000088827d2d103ee2d9a6b781773ae03ffb"), img("winj"));
  for (const k of ["0x5555555555555555555555555555555555555555", "0x6666666666666666666666666666666666666666", "0x7777777777777777777777777777777777777777"]) assert.equal(logos.get(k), undefined, k);
  // A token one list verifies and another doesn't is the same token, not a lookalike of itself.
  const MORE = "factory/inj13j2rpnlwl30c02d4pzukykwfeyyhelvry9cqte/shroom_138_6ca83fb780d3f27e";
  const verifiedHere = tokenLogos({ tokens: [{ address: "0xc790291d4d956d310186701ad344f1083c8db2ce", bankDenom: MORE, symbol: "1MORE", logo: img("more"), verification: "verified", logoSource: "x" }, { address: "0xc00eb645e4249a713b4ce9f01ba87f589492ea7f", symbol: "1MORE", logo: img("more-fake"), verification: "unverified", logoSource: "x" }] }, API);
  const unverifiedThere = registryLogos({ entries: [{ denom: MORE, address: "0xc790291d4d956d310186701ad344f1083c8db2ce", symbol: "1MORE", logo: img("more"), verification: "unverified" }] }, API);
  for (const order of [
    [verifiedHere, unverifiedThere],
    [unverifiedThere, verifiedHere],
  ]) {
    const got = choiceLogos("mainnet", order);
    assert.equal(got.get(MORE), img("more"));
    assert.equal(got.get("0xc790291d4d956d310186701ad344f1083c8db2ce"), img("more"));
    assert.equal(got.get("0xc00eb645e4249a713b4ce9f01ba87f589492ea7f"), undefined);
  }
  // The first list to name a token wins.
  const other = registryLogos({ entries: [{ denom: USDT, address: "0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13", symbol: "USDT", logo: img("usdt-2"), verification: "verified" }] }, API);
  assert.equal(choiceLogos("mainnet", [tokens, other]).get(USDT), img("usdt"));
});

test("a kept logo is a small WebP or PNG data URL the wallet drew, nothing else", () => {
  // A PNG header for 64 × 64, and one for 65 × 65.
  const png = (side: number) => {
    const b = new Uint8Array(33);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(b.buffer).setUint32(16, side);
    new DataView(b.buffer).setUint32(20, side);
    return `data:image/png;base64,${Buffer.from(b).toString("base64")}`;
  };
  assert.ok(isTokenLogo(png(64)));
  assert.ok(!isTokenLogo(png(65)));
  assert.ok(!isTokenLogo(png(64).replace("image/png", "image/webp")));
  assert.ok(!isTokenLogo("data:image/svg+xml;base64,PHN2Zz4="));
  assert.ok(!isTokenLogo("https://evm-api.choice.exchange/img?sig=a"));
});

test("a launchpad token's symbol and name come with its logo, under the same rules", () => {
  const berb = "factory/inj13j2rpnlwl30c02d4pzukykwfeyyhelvry9cqte/shroom_11_273ee1ea53abbcad";
  const launch = { core: "0xebf62508f322137ee0986935ee3b4a60a3f0d227", onchainId: 11, launchpad: "sprout" };
  const names = choiceNames(
    "mainnet",
    [
      registryLogos(
        {
          entries: [
            { denom: berb, symbol: "BERB", name: "canary in a coal mine", logo: img("berb"), verification: "unverified", source: "launchpad", launch },
            // Not a launch: the chain's name stands.
            { denom: "factory/inj1x/PLAIN", symbol: "PLAIN", name: "plain", logo: img("plain"), source: "injective-lists" },
            // A launch named like a token on the wallet's list: no name, as no logo.
            { denom: "factory/inj1x/fake", symbol: "USDT", name: "Tether", logo: img("fake"), source: "launchpad", launch },
            { denom: "factory/inj1x/hid", symbol: "HID", name: "hidden", logo: img("hid"), source: "launchpad", launch, hidden: true },
          ],
        },
        API,
      ),
    ],
  );
  assert.deepEqual(Object.fromEntries(names), { [berb]: { symbol: "BERB", name: "canary in a coal mine" } });
});

// Review of #50: the swap picker's "On Choice" follows the rules a logo is taken by, with or
// without a logo on the list, and nothing passes without the lists.
test("lists' flags: On Choice never for a flagged, look-alike or mixed-script token, nor without the lists", () => {
  const PIP = "0x3856ab1462ef49a6cd2a861179a2f7f9f201c01a";
  const PIP_TWIN = "0x1111111111111111111111111111111111111111";
  const NINJA_FAKE = "0x2222222222222222222222222222222222222222";
  const KIWI = "0x3333333333333333333333333333333333333333";
  const trust = listTrust("mainnet", [
    listedTokens({ tokens: [{ address: PIP, symbol: "PIP", verification: "verified" }, { address: PIP_TWIN, symbol: "PIP", verification: "unverified" }] }, "tokens", 1)!,
    // No logo: still read for its flags. A hidden registry entry is flagged too.
    listedTokens({ entries: [{ denom: "factory/inj1x/hid", symbol: "HID", hidden: true }] }, "entries", 1)!,
    listedTokens({ tokens: [{ address: NINJA_FAKE, symbol: "NINJA", verification: "flagged", impersonates: "factory/inj1xtel/ninja" }, { address: KIWI, symbol: "KIWI", verification: "internal", impersonates: null }] }, "tokens", 1)!,
  ]);
  const rule = onChoiceRule("mainnet", trust);
  assert.deepEqual(rule([`evm:${PIP}`, PIP], "PIP"), { ok: true, verified: true, alike: false });
  // Named like a verified token it isn't.
  assert.equal(rule([`evm:${PIP_TWIN}`, PIP_TWIN], "PIP").ok, false);
  assert.equal(rule([NINJA_FAKE], "NINJA").ok, false);
  assert.equal(rule(["factory/inj1x/hid"], "HID").ok, false);
  // Flags alone (before a read): the impersonator is turned away unread.
  assert.equal(rule([NINJA_FAKE], null).ok, false);
  assert.equal(rule([KIWI], null).ok, true);
  assert.deepEqual(rule([KIWI], "KIWI"), { ok: true, verified: false, alike: false });
  // Named like a token on the wallet's list, invisible tricks folded away; or mixing scripts.
  assert.equal(rule([KIWI], "usd\u200bt").ok, false);
  assert.equal(rule([KIWI], "K\u0406WI").ok, false);
  assert.equal(rule([KIWI], "").ok, false);
  // The wallet's own token in another form keeps its name (USDT's ERC20 for its bank denom).
  assert.equal(rule(["0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13"], "USDT").ok, true);
  // Without the lists, nothing.
  assert.equal(onChoiceRule("mainnet", null)([KIWI], "KIWI").ok, false);
  // Verified by one list and flagged by another: flagged.
  const both = listTrust("mainnet", [listedTokens({ tokens: [{ address: KIWI, symbol: "KIWI", verification: "verified" }] }, "tokens", 1)!, listedTokens({ tokens: [{ address: KIWI, symbol: "KIWI", verification: "flagged" }] }, "tokens", 1)!])!;
  assert.equal(onChoiceRule("mainnet", both)([KIWI], "KIWI").ok, false);
  assert.deepEqual(both.verifiedSymbols, []);
});

test("lists' traded tokens: on /tokens, in a pool, flagged by no list (Choice routes these, CosmWasm-priced ones too)", () => {
  const QUNT = "0x4a40d6a95f5f7a2990a36b7534df0e215f25d457";
  const NOPOOL = "0x5555555555555555555555555555555555555555";
  const FLAGGED_ELSEWHERE = "0x6666666666666666666666666666666666666666";
  const ON_REGISTRY = "0x7777777777777777777777777777777777777777";
  const trust = listTrust("mainnet", [
    listedTokens(
      {
        tokens: [
          { address: QUNT.toUpperCase().replace("0X", "0x"), symbol: "QUNT", verification: "verified", stats: { pools: 2 } },
          { address: NOPOOL, symbol: "NOPE", verification: "verified", stats: { pools: 0 } },
          { address: FLAGGED_ELSEWHERE, symbol: "FAKE", verification: "unverified", stats: { pools: 3 } },
          { address: `0x${"88".repeat(20)}`, symbol: "ODD", stats: { pools: "2" } },
        ],
      },
      "tokens",
      1,
    )!,
    listedTokens({ entries: [{ address: ON_REGISTRY, symbol: "REG", stats: { pools: 4 } }] }, "entries", 1)!,
    listedTokens({ tokens: [{ address: FLAGGED_ELSEWHERE, symbol: "FAKE", verification: "flagged" }] }, "tokens", 1)!,
  ])!;
  // Only from the first list (/tokens), with a pool counted as a number, and never flagged.
  assert.deepEqual(trust.traded, [QUNT]);
});

// Review of 00f442a: a look-alike all of Latin letters (or digits drawn like letters) isn't
// mixed-script, and folding to A-Z alone never mapped it to the letter it imitates.
test("look-alikes are named like the token they imitate: never On Choice, and no logo", () => {
  for (const s of ["\u01c0NJ", "\u00ccNJ", "IN\u1d0a", "lNJ", "1NJ", "|NJ", "\u0406NJ"]) assert.equal(confusableKey(s), "INJ", s);
  for (const s of ["USD\u0164", "US\u0110T", "U$DT", "USD\u20ae", "\uff35\uff33\uff24\uff34"]) assert.equal(confusableKey(s), "USDT", s);
  assert.equal(confusableKey("AT0M"), "ATOM");
  assert.equal(confusableKey("rnoss"), confusableKey("MOSS"));
  const KIWI = "0x3333333333333333333333333333333333333333";
  const rule = onChoiceRule("mainnet", listTrust("mainnet", [])!);
  for (const s of ["\u01c0NJ", "\u00ccNJ", "IN\u1d0a", "USD\u0164", "US\u0110T", "lNJ", "AT0M", "U$DT"]) assert.deepEqual(rule([KIWI], s), { ok: false, verified: false, alike: false }, s);
  // A name with a letter beyond basic Latin's is never vouched for, even one like nothing.
  assert.equal(rule([KIWI], "\u041a\u0418\u0412\u0418").ok, false);
  assert.equal(rule([KIWI], "KIWI").ok, true);
  // Verified by Choice under its own name: still not past the wallet's list or basic Latin.
  const verified = onChoiceRule("mainnet", listTrust("mainnet", [listedTokens({ tokens: [{ address: KIWI, symbol: "AT0M", verification: "verified" }] }, "tokens", 1)!])!);
  assert.equal(verified([KIWI], "AT0M").ok, false);
  // Logos: an unverified look-alike of a listed or verified token keeps its letters; a token in
  // another script named like nothing keeps its logo.
  const sym = (address: string, symbol: string, verification = "unverified") => ({ address, symbol, logo: img(address.slice(2, 8)), verification });
  const logos = choiceLogos("mainnet", [
    tokenLogos(
      {
        tokens: [
          sym("0x1000000000000000000000000000000000000001", "lNJ"),
          sym("0x1000000000000000000000000000000000000002", "AT0M"),
          sym("0x1000000000000000000000000000000000000003", "\u00ccNJ"),
          sym("0x1000000000000000000000000000000000000004", "PIP", "verified"),
          sym("0x1000000000000000000000000000000000000005", "P1P"),
          sym("0x1000000000000000000000000000000000000006", "\u041a\u0418\u0412\u0418"),
        ],
      },
      API,
    ),
  ]);
  assert.deepEqual([...logos.keys()].sort(), ["0x1000000000000000000000000000000000000004", "0x1000000000000000000000000000000000000006"]);
  // Run-8: wholly in a script the fold didn't map (Lisu, Coptic), a look-alike folded to
  // nothing and kept its logo. Those letters fold now; and an unverified name the fold can't
  // read at all keeps its letters. An emoji alone isn't a name of letters.
  assert.equal(confusableKey("\ua4f4\ua4e2\ua4d3\ua4d4"), "USDT");
  assert.equal(confusableKey("\u2c80\u2ca6\u2c9e\u2c98"), "ATOM");
  const scripts = choiceLogos("mainnet", [
    tokenLogos(
      {
        tokens: [
          sym("0x2000000000000000000000000000000000000001", "\ua4f4\ua4e2\ua4d3\ua4d4"),
          sym("0x2000000000000000000000000000000000000002", "\u2c80\u2ca6\u2c9e\u2c98"),
          sym("0x2000000000000000000000000000000000000003", "\u9f99"),
          sym("0x2000000000000000000000000000000000000004", "\u9f99", "verified"),
          sym("0x2000000000000000000000000000000000000005", "\ud83c\udf44"),
        ],
      },
      API,
    ),
  ]);
  assert.deepEqual([...scripts.keys()].sort(), ["0x2000000000000000000000000000000000000004", "0x2000000000000000000000000000000000000005"]);
});

// Review of 00f442a: a list that answers with nothing is no reading, never one flagging nothing.
test("a list counts only as a list of plausibly many tokens, and a reading too big to keep is none", () => {
  const one = { address: "0x3333333333333333333333333333333333333333", symbol: "KIWI" };
  assert.equal(listedTokens({}, "tokens", 1), null);
  assert.equal(listedTokens({ tokens: null }, "tokens", 1), null);
  assert.equal(listedTokens([one], "tokens", 1), null);
  assert.equal(listedTokens({ tokens: [] }, "tokens", 1), null);
  assert.equal(listedTokens({ tokens: [one, one] }, "tokens", 3), null);
  assert.equal(listedTokens({ entries: [one] }, "tokens", 1), null);
  assert.equal(listedTokens({ tokens: [one] }, "tokens", 1)?.length, 1);
  const flagged = Array.from({ length: MAX_TRUST + 1 }, (_, i) => ({ denom: `factory/inj1x/f${i}`, address: null, symbol: "F", verified: false, suspect: true }));
  assert.equal(listTrust("mainnet", [flagged]), null);
  assert.equal(listTrust("mainnet", [flagged.slice(1)])?.flagged.length, MAX_TRUST);
});

// Review of 00f442a: whether two tokens share a name is the lists' to say, not the picker's
// (which sees only what it offers).
test("names: shared by two unverified tokens on the lists, or held by one alone", () => {
  const [A, B, R, C, D] = ["0xa", "0xb", "0xc", "0xd", "0xe"].map((p) => p.padEnd(42, "1"));
  const DENOM = "factory/inj1x/moss";
  const trust = listTrust("mainnet", [
    listedTokens({ tokens: [{ address: A, symbol: "KIWI" }, { address: D, bankDenom: DENOM, symbol: "MOSS" }] }, "tokens", 1)!,
    // The same token on two lists (by its denom and address) is one token, not two named alike.
    listedTokens({ entries: [{ denom: DENOM, address: D, symbol: "MOSS" }, { denom: "factory/inj1x/pip", address: R, symbol: "PIP", verification: "verified" }] }, "entries", 1)!,
    listedTokens({ tokens: [{ address: B, symbol: "K1WI" }] }, "tokens", 1)!,
  ])!;
  assert.deepEqual(trust.ambiguous, ["KIWI"]);
  assert.deepEqual(new Set(trust.named["MOSS"]), new Set([DENOM, D]));
  assert.equal(trust.named["PIP"], undefined);
  const rule = onChoiceRule("mainnet", trust);
  // Neither KIWI is named On Choice, nor a third copy; each is still offered (alike).
  assert.deepEqual(rule([A], "KIWI"), { ok: false, verified: false, alike: true });
  assert.deepEqual(rule([B], "K1WI"), { ok: false, verified: false, alike: true });
  assert.deepEqual(rule([C], "KIWI"), { ok: false, verified: false, alike: true });
  // MOSS by any of its keys is; a copy off the lists named like it is a look-alike.
  assert.equal(rule([DENOM, D], "MOSS").ok, true);
  assert.equal(rule([`evm:${D}`], "M0SS").ok, true);
  assert.deepEqual(rule([C], "MOSS"), { ok: false, verified: false, alike: false });
  // The verified PIP passes; a copy is named like a verified token.
  assert.equal(rule([R], "PIP").ok, true);
  assert.deepEqual(rule([C], "PIP"), { ok: false, verified: false, alike: false });
});
