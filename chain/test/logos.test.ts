// Token logos from Choice's lists: only Choice's own image proxy, never a barred token's, and
// never a lookalike's (named like a token on the wallet's list or a verified one).

import assert from "node:assert/strict";
import { test } from "node:test";

import { isTokenLogo } from "../src/image.ts";
import { choiceImage, choiceLogos, choiceNames, listedTokens, listTrust, logoKey, onChoiceRule, registryLogos, routeLogos, tokenLogos } from "../src/logos.ts";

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
    listedTokens({ tokens: [{ address: PIP, symbol: "PIP", verification: "verified" }, { address: PIP_TWIN, symbol: "PIP", verification: "unverified" }] }, "tokens"),
    // No logo: still read for its flags. A hidden registry entry is flagged too.
    listedTokens({ entries: [{ denom: "factory/inj1x/hid", symbol: "HID", hidden: true }] }, "entries"),
    listedTokens({ tokens: [{ address: NINJA_FAKE, symbol: "NINJA", verification: "flagged", impersonates: "factory/inj1xtel/ninja" }, { address: KIWI, symbol: "KIWI", verification: "internal", impersonates: null }] }, "tokens"),
  ]);
  const rule = onChoiceRule("mainnet", trust);
  assert.deepEqual(rule([`evm:${PIP}`, PIP], "PIP"), { ok: true, verified: true });
  // Named like a verified token it isn't.
  assert.equal(rule([`evm:${PIP_TWIN}`, PIP_TWIN], "PIP").ok, false);
  assert.equal(rule([NINJA_FAKE], "NINJA").ok, false);
  assert.equal(rule(["factory/inj1x/hid"], "HID").ok, false);
  // Flags alone (before a read): the impersonator is turned away unread.
  assert.equal(rule([NINJA_FAKE], null).ok, false);
  assert.equal(rule([KIWI], null).ok, true);
  assert.deepEqual(rule([KIWI], "KIWI"), { ok: true, verified: false });
  // Named like a token on the wallet's list, invisible tricks folded away; or mixing scripts.
  assert.equal(rule([KIWI], "usd\u200bt").ok, false);
  assert.equal(rule([KIWI], "K\u0406WI").ok, false);
  assert.equal(rule([KIWI], "").ok, false);
  // The wallet's own token in another form keeps its name (USDT's ERC20 for its bank denom).
  assert.equal(rule(["0x88f7f2b685f9692caf8c478f5badf09ee9b1cc13"], "USDT").ok, true);
  // Without the lists, nothing.
  assert.equal(onChoiceRule("mainnet", null)([KIWI], "KIWI").ok, false);
  // Verified by one list and flagged by another: flagged.
  const both = listTrust("mainnet", [listedTokens({ tokens: [{ address: KIWI, symbol: "KIWI", verification: "verified" }] }, "tokens"), listedTokens({ tokens: [{ address: KIWI, symbol: "KIWI", verification: "flagged" }] }, "tokens")]);
  assert.equal(onChoiceRule("mainnet", both)([KIWI], "KIWI").ok, false);
  assert.deepEqual(both.verifiedSymbols, []);
});
