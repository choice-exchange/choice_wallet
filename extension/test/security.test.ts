// Security: the recovery phrase or a key, shown only after the password; a new password;
// taking the wallet off the device; how long it stays unlocked. Against the real vault.

import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { createService } from "../src/host/service";
import { passwordWait } from "../src/host/wallets";
import { callVault, chain, code, handle, INJ, indexed, ME, memory, ok, PASSWORD, PHRASE, serviceOn, THEM, THEM_KEY, USDT, wallet } from "./fake";

type Status = { hasWallet: boolean; unlocked: boolean; accounts: { addresses: Record<string, string> }[] };
const NEW_PASSWORD = "a different long password";

test("the recovery phrase, or an account's key, only with the password", async () => {
  const { service } = await wallet();
  assert.equal(code(await service.handle({ type: "reveal_secret", password: "not it" })), "wrong_password");
  assert.equal(code(await service.handle({ type: "reveal_secret", password: "" })), "bad_request");
  assert.equal(ok<{ phrase: string }>(await service.handle({ type: "reveal_secret", password: PASSWORD })).phrase, PHRASE);

  // The second account's key opens, on its own, the same account.
  const s = ok<Status>(await service.handle({ type: "add_account" }));
  const shown = ok<{ private_key: string }>(await service.handle({ type: "reveal_secret", password: PASSWORD, index: 1 }));
  // Only what the screen shows: the account's Solana key never reaches the page unasked.
  assert.deepEqual(Object.keys(shown), ["private_key"]);
  const { private_key } = shown;
  const other = serviceOn(chain(), memory(), memory());
  const imported = ok<Status>(await other.handle({ type: "create", secret: { private_key }, password: PASSWORD }));
  assert.equal(imported.accounts[0]!.addresses["cosmos:injective-1"], s.accounts[1]!.addresses["cosmos:injective-1"]);

  ok(await service.handle({ type: "add_watch", address: THEM }));
  assert.equal(code(await service.handle({ type: "reveal_secret", password: PASSWORD, index: 2 })), "watch_only");
  assert.equal(code(await service.handle({ type: "reveal_secret", password: PASSWORD, index: 9 })), "bad_request");
  ok(await service.handle({ type: "lock" }));
  assert.equal(code(await service.handle({ type: "reveal_secret", password: PASSWORD })), "locked");

  // A wallet that is one imported key shows that key.
  const single = serviceOn(chain(), memory(), memory());
  ok(await single.handle({ type: "create", secret: { private_key: THEM_KEY }, password: PASSWORD }));
  assert.equal(ok<{ private_key: string }>(await single.handle({ type: "reveal_secret", password: PASSWORD })).private_key, THEM_KEY);
});

test("a new password: the old one stops working, the wallet stays unlocked and can still send", async () => {
  const { service, local, session, net } = await wallet();
  const before = { vault: local.data.get("vault"), wallets: local.data.get("wallets"), key: session.data.get("unlock_key") };
  assert.equal(code(await service.handle({ type: "change_password", password: "not it", new_password: NEW_PASSWORD })), "wrong_password");
  assert.equal(code(await service.handle({ type: "change_password", password: PASSWORD, new_password: "short" })), "weak_password");
  assert.equal(code(await service.handle({ type: "change_password", password: PASSWORD, new_password: PASSWORD })), "same_password");
  assert.equal(local.data.get("vault"), before.vault);

  assert.equal(ok<Status>(await service.handle({ type: "change_password", password: PASSWORD, new_password: NEW_PASSWORD })).unlocked, true);
  // F12: a new vault key. The vault, every sealed secret and the session's key are new, so an
  // old vault copy with the old password, or the old key, opens nothing sealed from now on.
  assert.notEqual(local.data.get("vault"), before.vault);
  assert.notDeepEqual(local.data.get("wallets"), before.wallets);
  assert.notEqual(session.data.get("unlock_key"), before.key);
  const [w] = local.data.get("wallets") as { id: string; secret: string }[];
  assert.equal(callVault(handle, "reveal", { vault: before.vault, password: PASSWORD, secret: w!.secret, wallet: w!.id }).ok, false);
  assert.equal(callVault(handle, "accounts", { secret: w!.secret, wallet: w!.id, unlock_key: before.key, accounts: [{ derivation: "default", index: 0 }] }).ok, false);
  // Still unlocked, with the new key: a send goes through.
  const review = ok<{ digest: string }>(await service.handle({ type: "prepare_send", denom: "inj", to: THEM, amount: INJ.toString() }));
  ok(await service.handle({ type: "confirm_send", digest: review.digest }));
  assert.equal(net.state.broadcasts.length, 1);

  ok(await service.handle({ type: "lock" }));
  assert.equal(code(await service.handle({ type: "unlock", password: PASSWORD })), "wrong_password");
  ok(await service.handle({ type: "unlock", password: NEW_PASSWORD }));
});

// Review: a password change (a new vault key) landing between another change's read of the
// wallets and its write left secrets sealed under a key the vault no longer held, so no
// password opened them.
test("a password change racing an import and a rename leaves every wallet openable", async () => {
  const { service, local, session } = await wallet();
  const g = callVault<{ phrase: string }>(handle, "generate_mnemonic", { words: 12 });
  assert.ok(g.ok);
  const first = (local.data.get("wallets") as { id: string }[])[0]!.id;
  const results = await Promise.all([
    service.handle({ type: "add_wallet", secret: { mnemonic: g.result.phrase } }),
    service.handle({ type: "change_password", password: PASSWORD, new_password: NEW_PASSWORD }),
    service.handle({ type: "rename_wallet", wallet: first, name: "Renamed" }),
  ]);
  for (const r of results) assert.ok(r.ok, JSON.stringify(r));
  const vault = local.data.get("vault") as string;
  const wallets = local.data.get("wallets") as { id: string; secret: string; name: string }[];
  assert.deepEqual([wallets.length, wallets[0]!.name], [2, "Renamed"]);
  const u = callVault<{ unlock_key: string }>(handle, "unlock", { vault, password: NEW_PASSWORD });
  assert.ok(u.ok);
  // The new password's key opens every wallet, and it is the key the session holds.
  assert.equal(session.data.get("unlock_key"), u.result.unlock_key);
  for (const w of wallets) {
    assert.ok(callVault(handle, "accounts", { secret: w.secret, wallet: w.id, unlock_key: u.result.unlock_key, accounts: [{ derivation: "default", index: 0 }] }).ok, w.id);
  }
});

test("removing the wallet takes the password; settings stay, the wallet and its sites go", async () => {
  const { service, local, session } = await wallet();
  ok(await service.handle({ type: "save_settings", network: "testnet", lcd: ["https://lcd.example"] }));
  local.data.set("connections", { "https://app.example": { since: 1 } });
  assert.equal(code(await service.handle({ type: "reset", password: "not it" })), "wrong_password");
  assert.ok(local.data.has("vault"));

  const s = ok<Status>(await service.handle({ type: "reset", password: PASSWORD }));
  assert.deepEqual([s.hasWallet, s.unlocked], [false, false]);
  for (const k of ["vault", "wallets", "accounts", "active_account", "connections"]) assert.ok(!local.data.has(k), k);
  assert.ok(!session.data.has("unlock_key"));
  assert.deepEqual(local.data.get("endpoints"), { testnet: ["https://lcd.example"] });
  // A new wallet can be made at once.
  ok(await service.handle({ type: "create", secret: { mnemonic: PHRASE }, password: PASSWORD }));
});

test("lock after: one of the choices, applied from the next use", async () => {
  const locks: number[] = [];
  const service = createService({
    vault: async (method, params) => callVault(handle, method, params),
    local: memory(),
    session: memory(),
    fetch: chain().fetch,
    scheduleLock: (m) => void locks.push(m),
    cancelLock: () => {},
    openWindow: async () => undefined,
    notify: () => {},
  });
  ok(await service.handle({ type: "create", secret: { mnemonic: PHRASE }, password: PASSWORD }));
  assert.equal(locks.at(-1), 15);
  const s = ok<{ autoLock: number }>(await service.handle({ type: "save_settings", network: "mainnet", lcd: null, autoLock: 60 }));
  assert.equal(s.autoLock, 60);
  assert.equal(locks.at(-1), 60);
  ok(await service.handle({ type: "status" }));
  assert.equal(locks.at(-1), 60);
  assert.equal(code(await service.handle({ type: "save_settings", network: "mainnet", lcd: null, autoLock: 7 })), "bad_request");
});

// Run-4: the page that copies a key is the popup, gone as soon as the user goes to paste, so
// its own 30 s timer never ran. The worker is asked to clear it instead.
test("a copied key is cleared from the clipboard by the worker", async () => {
  let clears = 0;
  const service = createService({
    vault: async (method, params) => callVault(handle, method, params),
    local: memory(),
    session: memory(),
    fetch: chain().fetch,
    scheduleLock: () => {},
    cancelLock: () => {},
    openWindow: async () => undefined,
    notify: () => {},
    clearClipboardLater: () => void clears++,
  });
  ok(await service.handle({ type: "clear_clipboard_later" }));
  assert.equal(clears, 1);
});

// F17: Reset left records naming the user's Solana addresses and connected sites.
test("reset leaves no record of the accounts' Solana tokens, bridge rent or sites' chains", async () => {
  const { service, local } = await wallet();
  const owner = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
  await local.set({ [`solana_mints:mainnet:${owner}`]: ["Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb"], solana_rent: [{ event: "x" }], site_chains: { "https://site.example": { mainnet: "base" } } });
  ok(await service.handle({ type: "reset", password: PASSWORD }));
  for (const k of [`solana_mints:mainnet:${owner}`, "solana_rent", "site_chains"]) assert.ok(!local.data.has(k), k);
});

// Run-2 C11: removing an account leaves no record naming it, in any per-account store; the
// accounts still here keep theirs.
test("removing an account leaves no record naming it", async () => {
  const { service, local } = await wallet();
  const two = ok<Status>(await service.handle({ type: "add_account" })).accounts;
  const [a, b] = [two[0]!.addresses, two[1]!.addresses];
  const inj = (x: Record<string, string>) => x["cosmos:injective-1"]!;
  const evm = (x: Record<string, string>) => x["eip155:1776"]!;
  const sol = (x: Record<string, string>) => Object.entries(x).find(([k]) => k.startsWith("solana:"))![1];
  for (const x of [a, b]) {
    const v = (await local.get(["votes_cast", "chain_sent", "bridge_transfers", "solana_rent", "rescue", "watch", "watch_own"])) as Record<string, Record<string, unknown> | unknown[] | undefined>;
    await local.set({
      votes_cast: { mainnet: { ...((v["votes_cast"] as Record<string, unknown>)?.["mainnet"] as object), [inj(x)]: { "1": "yes" } } },
      chain_sent: { ...(v["chain_sent"] as object), [`mainnet base ${evm(x).toLowerCase()}`]: ["0x01"] },
      bridge_transfers: [...((v["bridge_transfers"] as unknown[]) ?? []), { hash: `0x${inj(x)}`, account: evm(x) }],
      solana_rent: [...((v["solana_rent"] as unknown[]) ?? []), { event: inj(x), owner: sol(x) }],
      rescue: { ...(v["rescue"] as object), [inj(x)]: "inj1rescue" },
      watch: { accounts: { ...((v["watch"] as { accounts?: object })?.accounts ?? {}), [`mainnet ${inj(x)}`]: { coins: {}, at: 1, from: 1 } }, seen: [...((v["watch"] as { seen?: string[] })?.seen ?? []), `${inj(x)} AB`], badge: 0 },
      watch_own: [...((v["watch_own"] as unknown[]) ?? []), { network: "mainnet", hash: "AB", address: inj(x), at: 1 }],
    });
  }
  ok(await service.handle({ type: "remove_account", index: 1 }));
  await service.settled();
  const stored = JSON.stringify([...local.data.entries()]).toLowerCase();
  for (const gone of Object.values(b)) assert.ok(!stored.includes(gone.toLowerCase()), gone);
  // The first account's records stay, all seven of them.
  for (const k of ["votes_cast", "chain_sent", "bridge_transfers", "solana_rent", "rescue", "watch", "watch_own"]) {
    assert.ok(JSON.stringify(local.data.get(k)).toLowerCase().includes(k === "chain_sent" || k === "bridge_transfers" ? evm(a).toLowerCase() : k === "solana_rent" ? sol(a).toLowerCase() : inj(a)), k);
  }
});

// Run-8: a removed account's unused Permit2 permits and open Seaport listings were dropped with
// no marker, so the same address added back read as checked with none. They stay until each ends.
test("a removed account's open permits and listings stay until they end", async () => {
  const { service, local } = await wallet();
  const two = ok<Status>(await service.handle({ type: "add_account" })).accounts;
  const b = two[1]!.addresses["eip155:1776"]!.toLowerCase();
  const later = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 3600;
  const permit = (deadline: number, nonce: string, expiration?: number) => ({ token: "0x" + "11".repeat(20), spender: "0x" + "22".repeat(20), kind: "allowance", nonce, deadline, amount: "1", ...(expiration === undefined ? {} : { expiration }) });
  const listing = (end: number, hash: string) => ({ hash, order: {}, end, counter: "0", offer: [] });
  // Run-9: a used allowance permit (its signature's deadline past, its allowance's expiration
  // ahead) stays while its allowance does (run-8 NV14); one whose expiration has passed goes.
  const used = permit(past, "4", later);
  await local.set({
    permit2_signed: { [`eip155:1776 ${b}`]: [permit(past, "1"), permit(later, "2"), used, permit(past, "5", past)], [`eip155:8453 ${b}`]: [permit(past, "3")] },
    permit2_overflow: { [`eip155:1776 ${b}`]: later, [`eip155:8453 ${b}`]: past },
    seaport_signed: { [`eip155:1776 ${b}`]: [listing(later, "0xaa"), listing(past, "0xbb")], [`eip155:8453 ${b}`]: [listing(past, "0xcc")] },
    seaport_overflow: { [`eip155:1776 ${b}`]: later, [`eip155:8453 ${b}`]: past },
  });
  ok(await service.handle({ type: "remove_account", index: 1 }));
  await service.settled();
  const got = (await local.get(["permit2_signed", "permit2_overflow", "seaport_signed", "seaport_overflow"])) as Record<string, Record<string, unknown>>;
  assert.deepEqual(got["permit2_signed"], { [`eip155:1776 ${b}`]: [permit(later, "2"), used] });
  assert.deepEqual(got["permit2_overflow"], { [`eip155:1776 ${b}`]: later });
  assert.deepEqual(got["seaport_signed"], { [`eip155:1776 ${b}`]: [listing(later, "0xaa")] });
  assert.deepEqual(got["seaport_overflow"], { [`eip155:1776 ${b}`]: later });
});

// Run-2 C14: a check that was waiting on the network when the wallet was reset writes
// nothing afterwards; nor does one waiting when its account was removed.
test("a background check waiting on the network writes nothing after a reset", async () => {
  const net = chain({ balances: { inj: 5n * INJ } });
  const honest = net.fetch;
  let gate: Promise<void> | null = null;
  let waiting = false;
  net.fetch = async (input: string, init?: RequestInit) => {
    if (gate && String(input).includes("/bank/v1beta1/")) {
      waiting = true;
      await gate;
    }
    return honest(input, init);
  };
  const { service, local, ui } = await wallet(net);
  await service.watch();
  assert.ok(local.data.has("watch"));
  // Something arrives, so the waiting check would have news of the account.
  net.state.balances[USDT] = 2_500_000n;
  net.state.receivedTxs.unshift({ ...indexed(130, THEM, ME, `2500000${USDT}`), timestamp: new Date().toISOString() });
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const tick = service.watch();
  for (let i = 0; i < 200 && !waiting; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(waiting, "the check is waiting on the network");
  ok(await service.handle({ type: "reset", password: PASSWORD }));
  open();
  await tick;
  await service.settled();
  for (const k of ["watch", "watch_own", "snapshots"]) assert.ok(!local.data.has(k), k);
  // Nor does it tell of the account it no longer has.
  assert.equal(ui.notices, undefined);
  assert.ok(!ui.badge, ui.badge);
});

// F17: Reset keeps only device settings and public caches; every other record goes, whatever
// its name.
test("reset keeps the device's settings and nothing else of the wallet's", async () => {
  const { service, local } = await wallet();
  await local.set({ anti_phishing: "abandon ability able", safety_words: true, some_future_record: { about: "an account" }, cache_unindexed: { x: 1 }, auto_lock: 60, endpoints: { mainnet: ["https://example.org"] }, cache_solana_tokens: {}, cache_blocklist_metamask: { at: 1, value: [] }, cache_blocklist_keplr: { at: 1, value: [] }, "solana_token:mainnet:abc": { symbol: "X" } });
  ok(await service.handle({ type: "reset", password: PASSWORD }));
  // Run-2 C12: Solana token descriptions live in one bounded cache, kept; the old
  // one-item-per-mint records go. Run-7: the phishing lists' last copy is kept too.
  assert.deepEqual([...local.data.keys()].sort(), ["anti_phishing", "auto_lock", "cache_blocklist_keplr", "cache_blocklist_metamask", "cache_solana_tokens", "endpoints", "safety_words"]);
  assert.equal(local.data.get("anti_phishing"), "abandon ability able");
});

// Run-2 C12: Solana token descriptions are one bounded item now; an older version's
// one-item-per-mint records are removed on the next start.
test("an older version's per-mint Solana token records are removed on the next start", async () => {
  const net = chain();
  const local = memory();
  await local.set({ "solana_token:mainnet:old": { symbol: "OLD" } });
  const service = serviceOn(net, local, memory(), { opened: [], notified: 0 });
  await service.handle({ type: "status" });
  assert.ok(!local.data.has("solana_token:mainnet:old"));
});

// A move from the old keystore that stopped after the vault was written left the keystore,
// sealed under the old password, beside it for good.
test("an old keystore left beside the vault is removed on the next use", async () => {
  const { service, local } = await wallet();
  await local.set({ keystore: "00", kind: "mnemonic" });
  ok(await service.handle({ type: "status" }));
  assert.ok(!local.data.has("keystore") && !local.data.has("kind"));
});

// The safety words (anti-phishing): a page drawing a look-alike unlock screen or approval
// window can't know them. Off unless turned on; one set per install, kept by reset.
test("each install has its safety words, shown only once turned on, kept across lock and reset", async () => {
  const { service, local } = await wallet();
  type Set = { safetyWords: boolean; words: string };
  const shown = async () => ok<Status>(await service.handle({ type: "status" })).phrase;
  const turn = async (safetyWords: unknown) => service.handle({ type: "save_settings", network: "mainnet", safetyWords });
  assert.equal(await shown(), "");
  const { safetyWords, words } = ok<Set>(await service.handle({ type: "settings" }));
  assert.equal(safetyWords, false);
  assert.match(words, /^[a-z]+ [a-z]+ [a-z]+$/);
  // Only true is on: anything else stored or sent isn't.
  for (const odd of ["true", 1, null]) assert.equal(code(await turn(odd)), "bad_request");
  local.data.set("safety_words", "true");
  assert.equal(await shown(), "");

  assert.deepEqual(ok<Set>(await turn(true)).safetyWords, true);
  assert.equal(await shown(), words);
  // Saving something else leaves the choice as it is.
  ok(await service.handle({ type: "save_settings", network: "mainnet", prices: false }));
  assert.equal(await shown(), words);
  ok(await service.handle({ type: "lock" }));
  assert.equal(await shown(), words);
  ok(await service.handle({ type: "reset", password: PASSWORD }));
  assert.equal(await shown(), words);
  // Off and on again: the same words.
  ok(await turn(false));
  assert.equal(await shown(), "");
  ok(await turn(true));
  assert.equal(await shown(), words);
  // Another install has its own.
  const other = await wallet();
  assert.notEqual(ok<Set>(await other.service.handle({ type: "settings" })).words, words);
});

// An install from before the setting showed its words on every unlock and approval, and its
// user was told a missing phrase means a look-alike: the update keeps them on. A new install's
// words, made for Settings to show, don't turn them on.
test("safety words stay on for an install that had them before the setting", async () => {
  const before = await wallet();
  await before.local.set({ anti_phishing: "abandon ability able" });
  assert.equal(ok<Status>(await before.service.handle({ type: "status" })).phrase, "abandon ability able");
  assert.equal(before.local.data.get("safety_words"), true);
  assert.equal(ok<{ safetyWords: boolean }>(await before.service.handle({ type: "settings" })).safetyWords, true);
  ok(await before.service.handle({ type: "save_settings", network: "mainnet", safetyWords: false }));
  assert.equal(ok<Status>(await before.service.handle({ type: "status" })).phrase, "");

  const fresh = await wallet();
  const { words, safetyWords } = ok<{ safetyWords: boolean; words: string }>(await fresh.service.handle({ type: "settings" }));
  assert.match(words, /^[a-z]+ [a-z]+ [a-z]+$/);
  assert.equal(safetyWords, false);
  assert.equal(ok<Status>(await fresh.service.handle({ type: "status" })).phrase, "");
});

// Run-3: a lock that lands while a password change runs stays a lock: the change doesn't
// write its new unlock key after it.
test("a lock during a password change isn't undone", async () => {
  const { service, session, local } = await wallet();
  const get = session.get.bind(session);
  let vaultWritten = false;
  const set = local.set.bind(local);
  local.set = async (items) => {
    if ("vault" in items) vaultWritten = true;
    return set(items);
  };
  let locked = false;
  session.get = async (keys) => {
    const r = await get(keys);
    // The change's check of the session, after its vault write: the user's Lock lands now.
    if (vaultWritten && !locked && keys.includes("unlock_key")) {
      locked = true;
      ok(await service.handle({ type: "lock" }));
    }
    return r;
  };
  ok(await service.handle({ type: "change_password", password: PASSWORD, new_password: "another long password" }));
  assert.ok(locked, "the lock landed");
  assert.equal((await get(["unlock_key"]))["unlock_key"], undefined);
  assert.equal(ok<{ unlocked: boolean }>(await service.handle({ type: "status" })).unlocked, false);
  ok(await service.handle({ type: "unlock", password: "another long password" }));
});

test("a forgotten password: erased without it, only while locked and with the typed word", async () => {
  const { service, local, session } = await wallet();
  local.data.set("network", "testnet");
  local.data.set("address_book", ["someone"]);
  const vault = local.data.get("vault");

  // Unlocked, it is refused: a reset there still takes the password.
  assert.equal(code(await service.handle({ type: "forgot_password", confirm: "ERASE" })), "unlocked");
  ok(await service.handle({ type: "lock" }));
  for (const confirm of [undefined, "", "erase", true]) {
    assert.equal(code(await service.handle({ type: "forgot_password", confirm })), "bad_request");
  }
  assert.equal(code(await service.handle({ type: "reset", password: "" })), "bad_request");
  assert.equal(local.data.get("vault"), vault);

  const s = ok<Status>(await service.handle({ type: "forgot_password", confirm: "ERASE" }));
  assert.equal(s.hasWallet, false);
  for (const k of ["vault", "wallets", "accounts", "address_book"]) assert.equal(local.data.has(k), false, k);
  assert.equal(session.data.has("unlock_key"), false);
  assert.equal(local.data.get("network"), "testnet"); // the device's settings stay
  assert.equal(code(await service.handle({ type: "forgot_password", confirm: "ERASE" })), "no_wallet");

  // The phrase brings the same account back, under a new password.
  const again = ok<Status>(await service.handle({ type: "create", secret: { mnemonic: PHRASE }, password: NEW_PASSWORD }));
  assert.equal(again.accounts[0]!.addresses["cosmos:injective-1"], ME);
  ok(await service.handle({ type: "lock" }));
  assert.equal(code(await service.handle({ type: "unlock", password: PASSWORD })), "wrong_password");
  ok(await service.handle({ type: "unlock", password: NEW_PASSWORD }));
});

test("an unlock that lands before a forgotten-password erase stops it", async () => {
  const { service, local } = await wallet();
  ok(await service.handle({ type: "lock" }));
  const [unlocked, erased] = await Promise.all([service.handle({ type: "unlock", password: PASSWORD }), service.handle({ type: "forgot_password", confirm: "ERASE" })]);
  ok(unlocked);
  assert.equal(code(erased), "unlocked");
  assert.equal(local.data.has("vault"), true);
});

// A switch tapped on a Settings page opened before the network changed elsewhere (the side
// panel and the popup at once) saves on the network in use, never switching it back.
test("a setting saved without a network keeps the network in use", async () => {
  const { service } = await wallet();
  ok(await service.handle({ type: "save_settings", network: "testnet" }));
  ok(await service.handle({ type: "save_settings", prices: false }));
  assert.equal(ok<Status>(await service.handle({ type: "status" })).network, "testnet");
  assert.equal(code(await service.handle({ type: "save_settings", network: "devnet" })), "bad_request");
});

test("wrong passwords: four free, then a wait that grows, kept across a restart", async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(passwordWait), [0, 0, 0, 30, 60, 300, 900, 900, 900]);
  const { service, local, session, net } = await wallet();
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    ok(await service.handle({ type: "lock" }));
    for (let i = 0; i < 3; i++) {
      const r = await service.handle({ type: "unlock", password: "not it" });
      assert.equal(!r.ok && r.error.code, "wrong_password");
      assert.equal(!r.ok && r.error.retry_at, undefined);
    }
    // A right password clears the count; the reveal screen's tries count with unlock's.
    ok(await service.handle({ type: "unlock", password: PASSWORD }));
    for (let i = 0; i < 3; i++) assert.equal(code(await service.handle({ type: "reveal_secret", password: "not it" })), "wrong_password");
    const fourth = await service.handle({ type: "reveal_secret", password: "not it" });
    assert.equal(!fourth.ok && fourth.error.retry_at, 1_000_000 + 30_000);
    // Nothing reaches the vault while it runs, the right password included, on any path.
    const refused = await service.handle({ type: "reveal_secret", password: PASSWORD });
    assert.equal(!refused.ok && refused.error.code, "too_many_tries");
    assert.equal(code(await service.handle({ type: "change_password", password: PASSWORD, new_password: NEW_PASSWORD })), "too_many_tries");
    // A restart (a new service on the same storage) keeps it.
    const again = serviceOn(net, local, session);
    assert.equal(code(await again.handle({ type: "reveal_secret", password: PASSWORD })), "too_many_tries");
    // Once it's over, the right one works; the next wrong one waits longer.
    mock.timers.tick(30_000);
    assert.equal(code(await again.handle({ type: "reveal_secret", password: "not it" })), "wrong_password");
    assert.equal(code(await again.handle({ type: "reveal_secret", password: PASSWORD })), "too_many_tries");
    mock.timers.tick(60_000);
    ok(await again.handle({ type: "reveal_secret", password: PASSWORD }));
    assert.equal(local.data.has("password_tries"), false);
    // A wait stored past the longest (a clock set back) is cut to the longest.
    local.data.set("password_tries", { count: 9, until: Date.now() + 1e12 });
    assert.equal(code(await again.handle({ type: "reveal_secret", password: PASSWORD })), "too_many_tries");
    mock.timers.tick(900_000);
    ok(await again.handle({ type: "reveal_secret", password: PASSWORD }));
  } finally {
    mock.timers.reset();
  }
});
