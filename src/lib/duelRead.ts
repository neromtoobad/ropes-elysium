/**
 * Reading duels (contracts/src/book/Duels.sol) for the pages and the X card.
 * Browser- and server-safe: its own read-only client, no keys.
 */
import { createPublicClient, http, zeroAddress, type Address } from "viem";
import { elysium } from "./elysium";
import { DUELS, DUELS_ON, DUEL_STATE, duelsAbi, assetFromB32, type Asset, type DuelState } from "./book";

const client = createPublicClient({ chain: elysium, transport: http(undefined, { retryCount: 4, retryDelay: 400 }) });

export interface Duel {
  id: number;
  maker: Address;
  taker: Address | null;
  only: Address | null;
  asset: Asset | null;
  expiry: number; // unix seconds, a whole minute
  takeBy: number;
  makerAbove: boolean;
  state: DuelState;
  strike: number; // dollars
  settlePrice: number | null;
  makerStake: number; // dollars
  takerStake: number;
  /** Settled only: who won, or "tie" (both refunded). */
  winner: "maker" | "taker" | "tie" | null;
}

type Raw = {
  maker: Address; expiry: bigint; takeBy: bigint; makerAbove: boolean; state: number; taker: Address; only: Address;
  underlying: `0x${string}`; strike: bigint; settlePrice: bigint; makerStake: bigint; takerStake: bigint;
};

function view(id: number, d: Raw): Duel {
  const state = DUEL_STATE[d.state] ?? "none";
  const strike = Number(d.strike) / 1e8;
  const settle = d.settlePrice > 0n ? Number(d.settlePrice) / 1e8 : null;
  let winner: Duel["winner"] = null;
  if (state === "settled" && settle !== null) {
    winner = d.settlePrice === d.strike ? "tie" : (d.settlePrice > d.strike) === d.makerAbove ? "maker" : "taker";
  }
  return {
    id,
    maker: d.maker,
    taker: d.taker === zeroAddress ? null : d.taker,
    only: d.only === zeroAddress ? null : d.only,
    asset: assetFromB32(d.underlying),
    expiry: Number(d.expiry),
    takeBy: Number(d.takeBy),
    makerAbove: d.makerAbove,
    state,
    strike,
    settlePrice: settle,
    makerStake: Number(d.makerStake) / 1e6,
    takerStake: Number(d.takerStake) / 1e6,
    winner,
  };
}

export async function readDuel(id: number): Promise<Duel | null> {
  if (!DUELS_ON || !Number.isInteger(id) || id < 0) return null;
  const count = Number(await client.readContract({ address: DUELS, abi: duelsAbi, functionName: "duelCount" }));
  if (id >= count) return null;
  const d = (await client.readContract({ address: DUELS, abi: duelsAbi, functionName: "getDuel", args: [BigInt(id)] })) as Raw;
  return view(id, d);
}

/** The newest `n` duels, newest first. */
export async function recentDuels(n = 30): Promise<Duel[]> {
  if (!DUELS_ON) return [];
  const count = Number(await client.readContract({ address: DUELS, abi: duelsAbi, functionName: "duelCount" }));
  const ids = Array.from({ length: Math.min(n, count) }, (_, i) => count - 1 - i);
  const raws = await client.multicall({
    contracts: ids.map((id) => ({ address: DUELS, abi: duelsAbi, functionName: "getDuel", args: [BigInt(id)] }) as const),
    allowFailure: true,
  }).catch(async () => Promise.all(ids.map(async (id) => ({ status: "success" as const, result: await client.readContract({ address: DUELS, abi: duelsAbi, functionName: "getDuel", args: [BigInt(id)] }) }))));
  return raws.flatMap((r, i) => (r.status === "success" ? [view(ids[i], r.result as Raw)] : []));
}

/** The contract's live settings: fee, per-side cap, pause, and which of `assets` are open for new duels. */
export async function duelSettings(assets: { sym: Asset; b32: `0x${string}` }[]) {
  const [feeBps, maxStake, paused, ...allowed] = await Promise.all([
    client.readContract({ address: DUELS, abi: duelsAbi, functionName: "feeBps" }),
    client.readContract({ address: DUELS, abi: duelsAbi, functionName: "maxStake" }),
    client.readContract({ address: DUELS, abi: duelsAbi, functionName: "paused" }),
    ...assets.map((a) => client.readContract({ address: DUELS, abi: duelsAbi, functionName: "underlyingAllowed", args: [a.b32] })),
  ]);
  return {
    feeBps: Number(feeBps),
    maxStake: Number(maxStake) / 1e6,
    paused: paused as boolean,
    assets: assets.filter((_, i) => allowed[i]).map((a) => a.sym),
  };
}

/* ------------------------------------------------------------ words */

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const usd = (v: number) => `$${v % 1 ? v.toFixed(2) : v.toFixed(0)}`;
/** "100KNTQ" reads as "100 KNTQ"; the others are their ticker. */
export const assetName = (a: Asset | null) => (a === "100KNTQ" ? "100 KNTQ" : (a ?? "?"));
export function strikeText(a: Asset | null, v: number) {
  return v >= 1000 ? `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : `$${v.toFixed(v < 10 ? 3 : 2)}`;
}
export function whenText(sec: number) {
  const d = new Date(sec * 1000);
  const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `${hm}, ${day}`;
}
/** "HYPE ends above $66.00 at 14:45 UTC, 3 Dec" from the maker's side. */
export function callText(d: Pick<Duel, "asset" | "makerAbove" | "strike" | "expiry">, side: "maker" | "taker" = "maker") {
  const above = side === "maker" ? d.makerAbove : !d.makerAbove;
  return `${assetName(d.asset)} ends ${above ? "above" : "below"} ${strikeText(d.asset, d.strike)} at ${whenText(d.expiry)}`;
}
export const payoutOf = (d: Pick<Duel, "makerStake" | "takerStake">, feeBps: number) => {
  const pot = d.makerStake + d.takerStake;
  return pot - Math.floor(pot * 1e6 * feeBps / 10_000) / 1e6;
};
