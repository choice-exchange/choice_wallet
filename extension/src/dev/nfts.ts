// Dev builds only (`npm run dev`; never in dist/): made-up NFT collections listed ahead of the
// account's own, to see the NFT screens without holding any. The contracts don't exist, so a
// send of one goes no further than its review's simulation. Set here, before the service
// worker starts (../dev/background.ts imports this first); the service reads it from
// `globalThis`, which a release build never sets.

import type { NftCollection } from "@choice-wallet/ui/protocol";

const inj = (c: string) => `inj1${c.repeat(38)}`;
const evm = (c: string) => `0x${c.repeat(40)}`;

const samples: NftCollection[] = [
  // Collections of one: shown as the NFT itself.
  { address: inj("s"), standard: "cw721", name: "Solo Sunrise", symbol: "SUN", more: false, items: [{ tokenId: "1", name: "Sunrise over Injective", uri: null }] },
  { address: evm("d"), standard: "erc1155", name: "Drop Passes", symbol: "PASS", more: false, items: [{ tokenId: "4", name: "", uri: null, amount: "3" }] },
  {
    address: inj("n"),
    standard: "cw721",
    name: "Ninja Garden",
    symbol: "NINJA",
    more: false,
    items: [
      { tokenId: "12", name: "Ninja #12 · Cherry Blossom", uri: "ipfs://bafybeih/12.json" },
      { tokenId: "40", name: "Ninja #40", uri: "ipfs://bafybeih/40.json" },
      { tokenId: "88", name: "Golden Ninja", uri: "ipfs://bafybeih/88.json" },
      { tokenId: "101", name: "", uri: null },
    ],
  },
  {
    address: evm("c"),
    standard: "erc721",
    name: "Choice Test Cats",
    symbol: "CAT",
    more: false,
    items: ["1", "2", "7"].map((id) => ({ tokenId: id, name: "", uri: `https://cats.example/meta/${id}` })),
  },
  {
    address: evm("b"),
    standard: "erc1155",
    name: "Injective Summit Badges",
    symbol: "BADGE",
    more: false,
    items: [
      { tokenId: "3", name: "", uri: "ipfs://bafybadge/3", amount: "1" },
      { tokenId: "9", name: "", uri: "ipfs://bafybadge/9", amount: "25" },
    ],
  },
  {
    address: inj("l"),
    standard: "cw721",
    name: "A Collection With A Really Quite Long Name Indeed",
    symbol: "LONGSYMBOL",
    more: true,
    items: Array.from({ length: 6 }, (_, i) => ({ tokenId: String(1000 + i), name: i % 2 ? `Rare item number ${1000 + i} with a long title too` : "", uri: null })),
  },
];

(globalThis as { __choiceSampleNfts?: NftCollection[] }).__choiceSampleNfts = samples;
