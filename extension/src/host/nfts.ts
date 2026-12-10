// NFTs for the account in use: CW721 collections on the Cosmos side and ERC721s on Injective
// EVM (`@choice-wallet/chain`'s nfts.ts finds them and checks each with its contract), the
// collections and token IDs the user added by hand, and a send of one NFT, prepared like any
// other send so the vault decodes and grades it before anything is signed.

import {
  cw721Collections,
  cw721Holding,
  cw721Info,
  erc1155Collections,
  erc721Collections,
  erc721Lists,
  evmNftStandard,
  isObject,
  isTokenId,
  NETWORKS,
  notHeld,
  talisCollection,
  talisCw721,
  type AddedIds,
  type NetworkId,
  type NftCollection,
  type NftStandard,
} from "@choice-wallet/chain";
import type { AccountInfo, NftList, Result, SendReview } from "@choice-wallet/ui/protocol";

import type { createSender } from "./send";
import type { Store } from "./service";
import { fail, ownTurn, type Turn } from "./util";

type Sender = ReturnType<typeof createSender>;

/** Collections added by hand, per network (by contract, and by token ID, each). */
const MAX_ADDED = 50;
/** Token IDs added by hand, per collection. */
const MAX_IDS = 100;
const CONTRACT = /^inj1[02-9ac-hj-np-z]{38,58}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;
/** How long a scan of Talis's CW721s stands for an account. */
const TALIS_SCAN_MS = 60 * 60 * 1000;

/** A scan of Talis's CW721s for one account: when, which hold one of its NFTs, and which
 *  didn't answer. */
type TalisScan = { at: number; held: string[]; failed: string[] };

/** Token IDs added by hand: per network, by lowercase collection address. */
type AddedTokens = Record<string, { standard: "erc721" | "erc1155"; ids: string[] }>;

/** Token IDs as the user typed them (whole numbers, separated by commas or spaces), each in
 *  its plain form; null when one isn't a uint256. */
function tokenIdsOf(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (typeof v !== "string") return null;
  const parts = v.split(/[\s,]+/).filter((p) => p !== "");
  if (parts.length > MAX_IDS || !parts.every((p) => /^[0-9]{1,78}$/.test(p) && BigInt(p) < 1n << 256n)) return null;
  return [...new Set(parts.map((p) => BigInt(p).toString()))];
}

/** `turn` and `owned`: a Talis scan is an account record, written in the records' turn and only
 *  while an account still holds its owner, so one in flight across a Reset or the account's
 *  removal doesn't write it back (run-8). */
export function createNfts(d: { sender: Sender; local: Store; vault<T>(method: string, params?: unknown): Promise<Result<T>>; turn?: Turn; owned?: (address: string) => Promise<boolean> }) {
  async function added(network: NetworkId): Promise<string[]> {
    const { custom_nfts } = (await d.local.get(["custom_nfts"])) as { custom_nfts?: Partial<Record<NetworkId, unknown>> };
    const list = custom_nfts?.[network];
    return Array.isArray(list) ? list.filter((a): a is string => typeof a === "string") : [];
  }

  async function addedTokens(network: NetworkId): Promise<AddedTokens> {
    const { custom_nft_ids } = (await d.local.get(["custom_nft_ids"])) as { custom_nft_ids?: Partial<Record<NetworkId, unknown>> };
    const all = custom_nft_ids?.[network];
    const out: AddedTokens = {};
    if (!isObject(all)) return out;
    for (const [a, e] of Object.entries(all)) {
      if (!EVM.test(a) || !isObject(e) || (e["standard"] !== "erc721" && e["standard"] !== "erc1155") || !Array.isArray(e["ids"])) continue;
      out[a.toLowerCase()] = { standard: e["standard"], ids: e["ids"].filter((id): id is string => typeof id === "string" && /^[0-9]{1,78}$/.test(id)).slice(0, MAX_IDS) };
    }
    return out;
  }

  /** Which of Talis's CW721s hold one of `owner`'s. All of them are asked at most once an
   *  hour per account (about 200 queries, some 5 s), the answer kept in storage so a worker
   *  that restarts doesn't ask again; in between, only the index and the collections found
   *  then. One that didn't answer is asked again next time, and until it does the list says
   *  NFTs may be missing (`seen`). */
  const talisScans = new Map<string, Promise<{ held: string[]; failed: number }>>();
  async function talisHeld(lcd: Awaited<ReturnType<Sender["lcd"]>>, network: NetworkId, owner: string, seen: { incomplete?: boolean }): Promise<string[]> {
    if (!owner || talisCw721(network).length === 0) return [];
    const key = `${network} ${owner}`;
    // Two lists at once share one scan.
    let scan = talisScans.get(key);
    if (!scan) {
      scan = talisScan(lcd, network, owner, key).finally(() => talisScans.delete(key));
      talisScans.set(key, scan);
    }
    const { held, failed } = await scan;
    if (failed > 0) seen.incomplete = true;
    return held;
  }

  async function talisScan(lcd: Awaited<ReturnType<Sender["lcd"]>>, network: NetworkId, owner: string, key: string): Promise<{ held: string[]; failed: number }> {
    const now = Date.now();
    const fresh = (s: TalisScan) => s.at <= now && now - s.at < TALIS_SCAN_MS;
    const kept = (await talisScansKept())[key];
    if (kept && fresh(kept) && kept.failed.length === 0) return { held: kept.held, failed: 0 };
    // Within the hour, only those that failed; else every one.
    const again = kept && fresh(kept);
    const all = talisCw721(network);
    const asked = await cw721Holding(lcd, again ? kept.failed : all, owner);
    const heldNow = new Set([...(again ? kept.held : []), ...asked.held]);
    const scan: TalisScan = { at: again ? kept.at : now, held: all.filter((c) => heldNow.has(c)), failed: asked.failed };
    // Read again just before writing, in the records' turn: another account's scan may have
    // finished meanwhile, and the account may have gone.
    await (d.turn ?? ownTurn)(async () => {
      if (d.owned && !(await d.owned(owner))) return;
      const stored = Object.fromEntries(Object.entries(await talisScansKept()).filter(([, s]) => fresh(s)));
      await d.local.set({ talis_scans: { ...stored, [key]: scan } });
    });
    return { held: scan.held, failed: scan.failed.length };
  }

  /** The Talis scans in storage, each well formed. */
  async function talisScansKept(): Promise<Record<string, TalisScan>> {
    const { talis_scans } = (await d.local.get(["talis_scans"])) as { talis_scans?: unknown };
    const out: Record<string, TalisScan> = {};
    if (!isObject(talis_scans)) return out;
    const contracts = (v: unknown) => Array.isArray(v) && v.length <= 1000 && v.every((c) => typeof c === "string" && CONTRACT.test(c));
    for (const [k, s] of Object.entries(talis_scans)) {
      if (isObject(s) && typeof s["at"] === "number" && Number.isFinite(s["at"]) && contracts(s["held"]) && contracts(s["failed"])) {
        out[k] = { at: s["at"], held: s["held"] as string[], failed: s["failed"] as string[] };
      }
    }
    return out;
  }

  /** A collection marked as Talis lists it, named by Talis when its contract gives no name. */
  function onTalis(network: NetworkId, c: NftCollection): NftCollection {
    const t = talisCollection(network, c.address);
    return t ? { ...c, name: c.name || t.name, talis: t.verified ? "verified" : "listed" } : c;
  }

  /** Every collection the account holds an NFT in. Either side failing leaves the other to
   *  show, with a note; only both failing fails the list. */
  async function list(network: NetworkId, account: AccountInfo): Promise<Result<NftList>> {
    const net = NETWORKS[network];
    const mine = await added(network);
    const tokens = Object.entries(await addedTokens(network));
    const idsOf = (standard: "erc721" | "erc1155"): AddedIds => Object.fromEntries(tokens.filter(([, e]) => e.standard === standard).map(([a, e]) => [a, e.ids]));
    // Set by any reader that may have left a held collection out (run-6).
    const seen: { incomplete?: boolean } = {};
    // The three readers at once: each waits on its own index and endpoints, and one after
    // another they took 20 s for a wallet of 100 NFTs. The EVM side never rejects.
    const evmSide = (async (): Promise<{ evm: NftCollection[]; evmDown: boolean }> => {
      try {
        const [rpc, index, owner] = [await d.sender.evm(network), await d.sender.evmIndex(network), account.addresses[net.evm] ?? ""];
        const [erc721, erc1155] = await Promise.all([erc721Collections(rpc, index, owner, mine, seen, idsOf("erc721")), erc1155Collections(rpc, index, owner, seen, idsOf("erc1155"))]);
        // Choice's liquidity positions are ERC721s: they show, valued, under Positions.
        const positions = net.choice.clPositionManager?.toLowerCase();
        return { evm: [...erc721.filter((c) => c.address.toLowerCase() !== positions), ...erc1155], evmDown: false };
      } catch {
        return { evm: [], evmDown: true };
      }
    })();
    let cw: NftCollection[] = [];
    let cwFailure: unknown;
    try {
      const lcd = await d.sender.lcd(network);
      const owner = account.addresses[net.cosmos] ?? "";
      cw = await cw721Collections(lcd, owner, mine, seen, await talisHeld(lcd, network, owner, seen));
    } catch (e) {
      // One side's failure doesn't take the other's collections with it (run-5).
      cwFailure = e;
    }
    const { evm, evmDown } = await evmSide;
    if (cwFailure !== undefined && evmDown) return d.sender.chainFailure(cwFailure);
    return {
      ok: true,
      result: { collections: [...cw, ...evm].map((c) => onTalis(network, c)), ...(seen.incomplete ? { incomplete: true as const } : {}), ...(evmDown ? { evmDown: true as const } : {}), ...(cwFailure !== undefined ? { cwDown: true as const } : {}) },
    };
  }

  /** Add a collection by its contract: a CW721 (`inj1…`) that answers `contract_info`, or an
   *  EVM collection that says what it is through ERC-165. An ERC721 that lists what the
   *  account holds is kept by contract; one that doesn't, and any ERC1155, by the token IDs
   *  named, each checked as held now (run-6: adding such a collection brought nothing back). */
  async function add(network: NetworkId, account: AccountInfo, address: unknown, tokenIds?: unknown): Promise<Result<NftList>> {
    if (typeof address !== "string") return fail("bad_request", "Enter a collection's contract address.");
    const a = address.trim();
    const ids = tokenIdsOf(tokenIds);
    if (ids === null) return fail("bad_request", `Token IDs are whole numbers, at most ${MAX_IDS}, separated by commas.`);
    if (CONTRACT.test(a)) {
      // A CW721 lists what the account holds: no token IDs needed.
      try {
        if (!(await cw721Info(await d.sender.lcd(network), a))) return fail("not_a_collection", "That contract isn't a CW721 collection.");
      } catch (e) {
        return d.sender.chainFailure(e);
      }
      return keep(network, account, a);
    }
    if (!EVM.test(a)) return fail("bad_request", "Enter an inj1… or 0x… contract address.");
    const key = a.toLowerCase();
    const me = account.addresses[NETWORKS[network].evm] ?? "";
    let standard: "erc721" | "erc1155" | null;
    try {
      const rpc = await d.sender.evm(network);
      standard = await evmNftStandard(rpc, a);
      if (!standard) return fail("not_a_collection", "That contract isn't an ERC721 or ERC1155 collection.");
      if (ids.length === 0) {
        const lists = standard === "erc721" ? await erc721Lists(rpc, a, me) : "unlisted";
        if (lists === "none") return fail("none_held", "This account holds none of this collection.");
        if (lists === "unlisted") return fail("needs_token_id", "Enter a token ID: this collection can't list what you hold.");
        return keep(network, account, key);
      }
      const missing = await notHeld(rpc, standard, a, me, ids);
      if (missing.length > 0) {
        const named = missing.slice(0, 3).map((id) => `#${id.length > 20 ? `${id.slice(0, 8)}…${id.slice(-8)}` : id}`).join(", ");
        return fail("not_yours", `This account doesn't hold ${named}${missing.length > 3 ? " and more" : ""}.`);
      }
    } catch (e) {
      return d.sender.chainFailure(e);
    }
    // In the records' turn, and only while a wallet exists: one whose reads were under way
    // across a Reset doesn't show in the next wallet (run-8).
    const refused = await (d.turn ?? ownTurn)(async () => {
      if (!(await walletHere())) return fail("locked", "Unlock the wallet first.");
      const { custom_nft_ids } = (await d.local.get(["custom_nft_ids"])) as { custom_nft_ids?: Partial<Record<NetworkId, AddedTokens>> };
      const now = await addedTokens(network);
      const was = now[key];
      if (!was && Object.keys(now).length >= MAX_ADDED) return fail("too_many", `At most ${MAX_ADDED} collections added by token ID.`);
      const merged = [...new Set([...(was?.standard === standard ? was.ids : []), ...ids])];
      if (merged.length > MAX_IDS) return fail("too_many", `At most ${MAX_IDS} token IDs per collection.`);
      await d.local.set({ custom_nft_ids: { ...(custom_nft_ids ?? {}), [network]: { ...now, [key]: { standard, ids: merged } } } });
      return null;
    });
    return refused ?? list(network, account);
  }

  /** Whether a wallet exists (none after a Reset). */
  async function walletHere(): Promise<boolean> {
    return Boolean((await d.local.get(["vault"]))["vault"]);
  }

  /** Keep a collection by its contract, then list. */
  async function keep(network: NetworkId, account: AccountInfo, key: string): Promise<Result<NftList>> {
    // In the records' turn, and only while a wallet exists (run-8).
    const refused = await (d.turn ?? ownTurn)(async () => {
      if (!(await walletHere())) return fail("locked", "Unlock the wallet first.");
      const { custom_nfts } = (await d.local.get(["custom_nfts"])) as { custom_nfts?: Partial<Record<NetworkId, string[]>> };
      const now = await added(network);
      if (!now.includes(key)) {
        if (now.length >= MAX_ADDED) return fail("too_many", `At most ${MAX_ADDED} added collections.`);
        await d.local.set({ custom_nfts: { ...(custom_nfts ?? {}), [network]: [...now, key] } });
      }
      return null;
    });
    return refused ?? list(network, account);
  }

  /** One NFT to `to`, checked as still this account's first. */
  async function prepare(network: NetworkId, account: AccountInfo, req: { standard?: unknown; collection?: unknown; tokenId?: unknown; to?: unknown; amount?: unknown }): Promise<Result<SendReview>> {
    const net = NETWORKS[network];
    const { standard, collection, tokenId, to } = req;
    if (typeof collection !== "string" || !isTokenId(tokenId) || typeof to !== "string" || !to.trim()) return fail("bad_request", "Pick an NFT and a recipient.");
    const r = await d.vault<{ addresses: Record<string, string> }>("addresses", { address: to.trim() });
    if (!r.ok) return fail("invalid_address", "Check the recipient address.");
    const recipient = r.result.addresses;
    const kind: NftStandard = standard === "erc721" || standard === "erc1155" ? standard : "cw721";
    const nft = { collection, tokenId, standard: kind };
    try {
      if (standard === "cw721" && CONTRACT.test(collection)) {
        const owner = await (await d.sender.lcd(network)).smart(collection, { owner_of: { token_id: tokenId } });
        if (!isObject(owner) || owner["owner"] !== account.addresses[net.cosmos]) return fail("not_yours", "This account doesn't hold that NFT now.");
        const review = await d.sender.prepareCosmos(network, account, {
          denom: net.feeDenom,
          amount: "0",
          noAmount: true,
          messages: () => [{ type: "nft_transfer", contract: collection, to: recipient[net.cosmos], token_id: tokenId }],
          knownContracts: [collection],
          recipient: recipient[net.cosmos]!,
        });
        return review.ok ? { ok: true, result: { ...review.result, nft } } : review;
      }
      if (standard === "erc721" && EVM.test(collection) && /^[0-9]{1,78}$/.test(tokenId)) {
        const rpc = await d.sender.evm(network);
        const owner = await rpc.call("eth_call", [{ to: collection, data: `0x6352211e${BigInt(tokenId).toString(16).padStart(64, "0")}` }, "latest"]);
        const me = (account.addresses[net.evm] ?? "").toLowerCase();
        if (typeof owner !== "string" || `0x${owner.slice(-40)}`.toLowerCase() !== me) return fail("not_yours", "This account doesn't hold that NFT now.");
        const review = await d.sender.prepareEvmCall(network, account, {
          to: recipient[net.evm]!,
          amount: 0n,
          call: { type: "nft_transfer", collection, token_id: tokenId },
          tokens: [],
          expect: (display) =>
            display.call["type"] === "nft_transfer" && display.to.toLowerCase() === collection.toLowerCase() && display.call["token_id"] === tokenId ? null : "The vault didn't read this as that NFT's transfer.",
        });
        return review.ok ? { ok: true, result: { ...review.result, nft } } : review;
      }
      if (standard === "erc1155" && EVM.test(collection) && /^[0-9]{1,78}$/.test(tokenId)) {
        const amount = typeof req.amount === "string" && /^[1-9][0-9]{0,77}$/.test(req.amount) ? req.amount : "1";
        const me = account.addresses[net.evm] ?? "";
        const rpc = await d.sender.evm(network);
        const held = await rpc.call("eth_call", [{ to: collection, data: `0x00fdd58e${me.slice(2).toLowerCase().padStart(64, "0")}${BigInt(tokenId).toString(16).padStart(64, "0")}` }, "latest"]);
        if (typeof held !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(held) || BigInt(held) < BigInt(amount)) return fail("not_yours", "This account doesn't hold that many now.");
        const review = await d.sender.prepareEvmCall(network, account, {
          to: recipient[net.evm]!,
          amount: 0n,
          call: { type: "nft_transfer_1155", collection, token_id: tokenId, amount },
          tokens: [],
          expect: (display) =>
            display.call["type"] === "nft_transfer" && display.to.toLowerCase() === collection.toLowerCase() && display.call["token_id"] === tokenId && display.call["amount"] === amount
              ? null
              : "The vault didn't read this as that NFT's transfer.",
        });
        return review.ok ? { ok: true, result: { ...review.result, nft } } : review;
      }
    } catch (e) {
      return d.sender.chainFailure(e);
    }
    return fail("bad_request", "Not an NFT the wallet lists.");
  }

  /** The Talis collections the NFT list finds `owner` holding one in (the hourly scan), for
   *  Approvals to ask too: the tx index may not name them (run-8 NV8). */
  async function talis(network: NetworkId, owner: string): Promise<{ held: string[]; incomplete: boolean }> {
    const seen: { incomplete?: boolean } = {};
    const held = await talisHeld(await d.sender.lcd(network), network, owner, seen);
    return { held, incomplete: seen.incomplete === true };
  }

  return { list, add, prepare, talis };
}
