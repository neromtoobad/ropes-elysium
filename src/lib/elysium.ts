/**
 * Elysium — Kinetiq's Hyperliquid L2 — and where ROPES lives on it.
 *
 * Safe to import from the browser: no keys here, only public facts. Verified
 * against the live RPC on 18 Oct 2026 (eth_chainId 0x185d9 = 99801).
 *
 * viem has no built-in definition for this chain, and must not be given one by
 * name lookup: "Elysium" is also an unrelated chain (Vulcan Forged's) in some
 * chain lists, which is the classic way to sign for the wrong network.
 */
import { defineChain } from "viem";

/**
 * Which Elysium this build talks to. One build, one chain: the testnet site
 * (Climb + the book on tUSDC) and the mainnet beta (the book on real USDC,
 * capped) are two deployments of this repo with different env.
 *
 *   NEXT_PUBLIC_NETWORK=mainnet   chain 99901, real USDC, no faucet
 *   (unset / "testnet")           chain 99801, tUSDC, faucet
 */
export type Network = "testnet" | "mainnet";
export const NETWORK: Network = (process.env.NEXT_PUBLIC_NETWORK ?? "").trim() === "mainnet" ? "mainnet" : "testnet";
export const IS_MAINNET = NETWORK === "mainnet";

const NET = {
  testnet: { id: 99801, name: "Elysium Testnet", rpc: "https://testnet-rpc.elysium.kinetiq.xyz", explorer: "https://elysium.kinetiq.xyz/testnet-explorer" },
  // Verified 1 Dec 2026: eth_chainId 0x1863d = 99901.
  mainnet: { id: 99901, name: "Elysium", rpc: "https://rpc.elysium.kinetiq.xyz", explorer: "https://elysium.kinetiq.xyz/explorer" },
}[NETWORK];

export const CHAIN_ID = NET.id;
export const RPC_URL = (process.env.NEXT_PUBLIC_RPC_URL ?? "").trim() || NET.rpc;
export const EXPLORER = NET.explorer;
/** "USDC" on mainnet, "tUSDC" (free test dollars) on testnet. */
export const CASH = IS_MAINNET ? "USDC" : "tUSDC";

export const elysium = defineChain({
  id: NET.id,
  name: NET.name,
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: EXPLORER } },
  testnet: !IS_MAINNET,
});

const addr = (v: string | undefined) => (v ?? "").trim() as `0x${string}`;

/**
 * USDC on Elysium mainnet (6 decimals), checked on the explorer 1 Dec 2026.
 * Look-alike tokens named USDC exist there, so on mainnet this address is
 * fixed in code and no env var can swap it.
 */
export const MAINNET_USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as const;

/** The market contract, the dollars it settles in, and the scoreboard. */
export const MARKET = addr(process.env.NEXT_PUBLIC_MARKET);
export const COLLATERAL: `0x${string}` = IS_MAINNET ? MAINNET_USDC : addr(process.env.NEXT_PUBLIC_COLLATERAL);
export const REGISTRY = addr(process.env.NEXT_PUBLIC_REGISTRY);

/** The Hyperliquid market the rope is tied to. */
export const ASSET = (process.env.NEXT_PUBLIC_ASSET ?? "HYPE").trim();

export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const addressUrl = (a: string) => `${EXPLORER}/address/${a}`;
