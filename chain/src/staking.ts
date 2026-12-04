// Staking as the LCD reports it: the bonded validators, an account's stakes, what it is
// unstaking and its unclaimed rewards. Each answer is checked; amounts are bigints in base
// units of the bond denom (INJ on Injective).
//
// Validator names, websites and details are whatever each validator wrote: shown as plain
// text, never proof of who runs it.

import { Down, isObject } from "./pool.ts";
import { cleanText } from "./tokens.ts";

export interface Validator {
  /** Operator address, `injvaloper1…`. */
  address: string;
  moniker: string;
  website: string;
  /** 0 to 1. */
  commission: number;
  /** Bonded tokens: its voting power. */
  tokens: bigint;
  jailed: boolean;
  /** The ed25519 key it signs blocks with (base64), which its uptime is recorded under. */
  consensusKey?: string;
}

export interface Delegation {
  validator: string;
  amount: bigint;
}

export interface Unbonding {
  validator: string;
  amount: bigint;
  /** The height it started at, which cancelling it names. */
  height: bigint;
  /** ISO 8601. */
  completes: string;
}

/** Longest validator name kept, in characters. */
const MONIKER_MAX = 40;
const VALOPER = /^[a-z]{1,16}valoper1[02-9ac-hj-np-z]{6,90}$/;
const DIGITS = /^[0-9]{1,78}$/;
/** 32 bytes of base64. */
const ED25519 = /^[A-Za-z0-9+/]{43}=$/;
/** A consensus address, its 20 bytes captured (the rest is the checksum). */
const VALCONS = /^[a-z]{1,16}valcons1([02-9ac-hj-np-z]{32})[02-9ac-hj-np-z]{6}$/;
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
/** A chain decimal (`"0.050000000000000000"`). */
const DEC = /^([0-9]{1,78})(?:\.([0-9]{1,18}))?$/;

/** Validator-written text, cleaned like token names; whitespace runs collapse to one space. */
function text(s: unknown, max: number): string {
  return typeof s === "string" ? cleanText(s.replace(/\s+/g, " "), max) : "";
}

/** A chain decimal → bigint, rounded down (rewards owed are paid in whole base units). */
export function floorDecimal(s: string): bigint {
  const m = DEC.exec(s);
  if (!m || m[1] === undefined) throw new Down(`not a decimal: ${JSON.stringify(s)}`);
  return BigInt(m[1]);
}

/** A chain decimal fraction (commission rates) → number in 0..1. */
function rate(s: unknown): number {
  if (typeof s !== "string" || !DEC.test(s)) throw new Down("malformed rate");
  const n = Number(s);
  if (!(n >= 0 && n <= 1)) throw new Down("rate out of range");
  return n;
}

function amount(s: unknown): bigint {
  if (typeof s !== "string" || !DIGITS.test(s)) throw new Down("malformed amount");
  return BigInt(s);
}

function valoper(s: unknown): string {
  if (typeof s !== "string" || !VALOPER.test(s)) throw new Down("malformed validator address");
  return s;
}

/** One page of `/cosmos/staking/v1beta1/validators`. */
export function parseValidators(body: unknown): Validator[] {
  if (!isObject(body) || !Array.isArray(body["validators"])) throw new Down("no validators");
  return body["validators"].map((v) => {
    if (!isObject(v)) throw new Down("malformed validator");
    const d = isObject(v["description"]) ? v["description"] : {};
    const c = isObject(v["commission"]) && isObject(v["commission"]["commission_rates"]) ? v["commission"]["commission_rates"] : {};
    const pk = isObject(v["consensus_pubkey"]) ? v["consensus_pubkey"] : {};
    const key = pk["@type"] === "/cosmos.crypto.ed25519.PubKey" && typeof pk["key"] === "string" && ED25519.test(pk["key"]) ? pk["key"] : null;
    return {
      address: valoper(v["operator_address"]),
      moniker: text(d["moniker"], MONIKER_MAX),
      website: text(d["website"], 100),
      commission: rate(c["rate"]),
      tokens: amount(v["tokens"]),
      jailed: v["jailed"] === true,
      ...(key ? { consensusKey: key } : {}),
    };
  });
}

/** `/cosmos/staking/v1beta1/delegations/{address}`, keeping stakes in `bondDenom`. */
export function parseDelegations(body: unknown, delegator: string, bondDenom: string): Delegation[] {
  if (!isObject(body) || !Array.isArray(body["delegation_responses"])) throw new Down("no delegations");
  const out: Delegation[] = [];
  for (const r of body["delegation_responses"]) {
    const d = isObject(r) && isObject(r["delegation"]) ? r["delegation"] : null;
    const b = isObject(r) && isObject(r["balance"]) ? r["balance"] : null;
    if (!d || !b) throw new Down("malformed delegation");
    if (d["delegator_address"] !== delegator) throw new Down("the node returned another account's stake");
    if (b["denom"] !== bondDenom) continue;
    const a = amount(b["amount"]);
    if (a > 0n) out.push({ validator: valoper(d["validator_address"]), amount: a });
  }
  return out;
}

/** `/cosmos/staking/v1beta1/delegators/{address}/unbonding_delegations`: one row per entry. */
export function parseUnbonding(body: unknown, delegator: string): Unbonding[] {
  if (!isObject(body) || !Array.isArray(body["unbonding_responses"])) throw new Down("no unbonding");
  const out: Unbonding[] = [];
  for (const r of body["unbonding_responses"]) {
    if (!isObject(r) || !Array.isArray(r["entries"])) throw new Down("malformed unbonding");
    if (r["delegator_address"] !== delegator) throw new Down("the node returned another account's unbonding");
    const validator = valoper(r["validator_address"]);
    for (const e of r["entries"]) {
      if (!isObject(e) || typeof e["completion_time"] !== "string" || Number.isNaN(Date.parse(e["completion_time"]))) throw new Down("malformed unbonding entry");
      const a = amount(e["balance"]);
      if (a > 0n) out.push({ validator, amount: a, height: amount(e["creation_height"]), completes: e["completion_time"] });
    }
  }
  return out.sort((x, y) => Date.parse(x.completes) - Date.parse(y.completes));
}

/** `/cosmos/distribution/v1beta1/delegators/{address}/rewards`: unclaimed `bondDenom` per
 *  validator, rounded down. Validators owing less than one base unit are left out. */
export function parseRewards(body: unknown, bondDenom: string): Map<string, bigint> {
  if (!isObject(body) || !Array.isArray(body["rewards"])) throw new Down("no rewards");
  const out = new Map<string, bigint>();
  for (const r of body["rewards"]) {
    if (!isObject(r) || !Array.isArray(r["reward"])) throw new Down("malformed reward");
    const validator = valoper(r["validator_address"]);
    for (const c of r["reward"]) {
      if (!isObject(c) || c["denom"] !== bondDenom) continue;
      const a = floorDecimal(String(c["amount"]));
      if (a > 0n) out.set(validator, (out.get(validator) ?? 0n) + a);
    }
  }
  return out;
}

/** `unbonding_time` from `/cosmos/staking/v1beta1/params` (`"1814400s"`) in seconds. */
export function parseUnbondingTime(body: unknown): number {
  const p = isObject(body) && isObject(body["params"]) ? body["params"] : {};
  const m = /^([0-9]{1,10})(?:\.[0-9]+)?s$/.exec(String(p["unbonding_time"] ?? ""));
  if (!m) throw new Down("malformed staking params");
  return Number(m[1]);
}

/** `signed_blocks_window` from `/cosmos/slashing/v1beta1/params`. */
export function parseSignedWindow(body: unknown): bigint {
  const p = isObject(body) && isObject(body["params"]) ? body["params"] : {};
  const window = amount(p["signed_blocks_window"]);
  if (window <= 0n) throw new Down("malformed slashing params");
  return window;
}

/** `/cosmos/slashing/v1beta1/signing_infos`: the share of the last `window` blocks each
 *  validator signed, 0 to 1, by `consensusId`. One with no blocks counted yet, or a malformed
 *  record, is left out. */
export function parseUptimes(body: unknown, window: bigint): Map<string, number> {
  if (!isObject(body) || !Array.isArray(body["info"])) throw new Down("no signing infos");
  const out = new Map<string, number>();
  for (const i of body["info"]) {
    if (!isObject(i)) continue;
    const id = VALCONS.exec(String(i["address"]))?.[1];
    const { index_offset: offset, missed_blocks_counter: missed } = i;
    if (!id || typeof offset !== "string" || !DIGITS.test(offset) || typeof missed !== "string" || !DIGITS.test(missed)) continue;
    // A validator new to the set has had fewer blocks to sign than the window holds.
    const counted = BigInt(offset) < window ? BigInt(offset) : window;
    if (counted === 0n || BigInt(missed) > counted) continue;
    out.set(id, Number(((counted - BigInt(missed)) * 1_000_000n) / counted) / 1_000_000);
  }
  return out;
}

/** A consensus key's address (the first 20 bytes of its SHA-256) as bech32 spells it, without
 *  prefix or checksum: 160 bits, 32 characters. */
export async function consensusId(key: string): Promise<string> {
  const bytes = Uint8Array.from(atob(key), (c) => c.charCodeAt(0));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 20);
  let bits = hash.reduce((n, b) => (n << 8n) | BigInt(b), 0n);
  let out = "";
  for (let i = 0; i < 32; i++, bits >>= 5n) out = BECH32[Number(bits & 31n)] + out;
  return out;
}
