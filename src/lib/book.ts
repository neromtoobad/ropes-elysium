/**
 * The options book: addresses, ABIs, the expiry schedule and the strike grid.
 *
 * Shared by the executor (which rolls series, posts settlement prices and
 * drives the backstop vault) and the web app (which reads the book and builds
 * the transactions a trader signs). Browser-safe: no keys, no Node APIs.
 *
 * Units, from contracts/BOOK.md:
 *   strike, settlement price   1e8 (uint64 / uint128)
 *   price (premium per option) tUSDC 6 dp, a multiple of TICK ($0.001)
 *   qty                        hundredths of an option (QTY_ONE = 100)
 */
import { parseAbi, stringToHex } from "viem";

const addr = (v: string | undefined, fallback: string) => ((v ?? "").trim() || fallback) as `0x${string}`;

/** Elysium testnet deployment of 26 Nov 2026 (contracts/deployments/elysium-testnet-book.json). */
export const BOOK = addr(process.env.NEXT_PUBLIC_BOOK, "0xCB6d85D69c2011D9A0c76496f3fdDCa89bab8616");
export const ORACLE = addr(process.env.NEXT_PUBLIC_BOOK_ORACLE, "0xFdEA1f8729F4b6f365F5D141A96183881eD8405c");
/** Read-only batcher (contracts/src/book/BookLens.sol), 30 Nov 2026. */
export const LENS = addr(process.env.NEXT_PUBLIC_BOOK_LENS, "0x5666069b38dAA9393503Dd4473150bAC632A0444");
/* ------------------------------------------------------------ underlyings */

/**
 * What the book lists. The book and the settlement oracle take any allowed
 * underlying; each backstop vault holds the mark for one, so every asset has
 * its own vault (BTC and ETH added 1 Dec 2026).
 *
 * steps: strike spacing per expiry kind, in dollars, sized to roughly one
 * standard move over that horizon. dp: decimals for strikes and prices.
 * size: the ticket's default size (BTC's minimum, 0.1, is a $6k option).
 */
export type Asset = "HYPE" | "BTC" | "ETH";
export interface AssetSpec {
  sym: Asset;
  name: string;
  b32: `0x${string}`;
  vault: `0x${string}` | null;
  steps: Record<Kind, number>;
  dp: number;
  size: string;
}

const vaultAddr = (env: string | undefined, fallback: string) => {
  const v = (env ?? "").trim();
  return (v === "off" ? null : v || fallback) as `0x${string}` | null;
};

export const ASSETS: AssetSpec[] = [
  {
    sym: "HYPE",
    name: "Hyperliquid",
    b32: stringToHex("HYPE", { size: 32 }),
    vault: vaultAddr(process.env.NEXT_PUBLIC_VAULT, "0xA8450c95A5FF20DF40e64d3A1458A624B050D55F"),
    steps: { "5m": 0.1, "15m": 0.25, "1h": 0.5, "1d": 2 },
    dp: 2,
    size: "1",
  },
  {
    sym: "BTC",
    name: "Bitcoin",
    b32: stringToHex("BTC", { size: 32 }),
    vault: vaultAddr(process.env.NEXT_PUBLIC_VAULT_BTC, "0x8E3Ff91a22a16Ddb03D7ffA58ec02D675f03C89f"),
    steps: { "5m": 50, "15m": 100, "1h": 250, "1d": 1000 },
    dp: 0,
    size: "0.1",
  },
  {
    sym: "ETH",
    name: "Ether",
    b32: stringToHex("ETH", { size: 32 }),
    vault: vaultAddr(process.env.NEXT_PUBLIC_VAULT_ETH, "0xaD44Ebe6d67e90ff8f6af9409049eff9B4730Ac6"),
    steps: { "5m": 2, "15m": 5, "1h": 10, "1d": 50 },
    dp: 0,
    size: "1",
  },
];
export const ASSET_SYMS = ASSETS.map((a) => a.sym);
export const isAsset = (v: unknown): v is Asset => typeof v === "string" && (ASSET_SYMS as string[]).includes(v);
export const assetOf = (sym: Asset) => ASSETS.find((a) => a.sym === sym)!;
/** "HYPE", "BTC", … from the book's bytes32; null for anything not listed here. */
export function assetFromB32(b32: string): Asset | null {
  const a = ASSETS.find((x) => x.b32.toLowerCase() === b32.toLowerCase());
  return a ? a.sym : null;
}
/** A strike or price in the asset's own precision: 66.25, 60,500, 1,705. */
export function fmtK(sym: Asset, v: number): string {
  const dp = assetOf(sym).dp;
  return dp ? v.toFixed(dp) : Math.round(v).toLocaleString("en-US");
}

/** The HYPE vault (the original one). Kept for older callers. */
export const VAULT = assetOf("HYPE").vault;
export const UNDERLYING = "HYPE";
export const UNDERLYING_B32 = assetOf("HYPE").b32;

export const QTY_ONE = 100;
export const TICK = 1_000n; // $0.001 in tUSDC units
export const STRIKE_UNIT = 10_000n; // 1e8 strike per tUSDC unit per qty unit
export const USDC = 1_000_000;

export const bookAbi = parseAbi([
  "struct Series { bytes32 underlying; uint64 expiry; uint64 strike; bool isCall; uint8 state; uint64 payoffUnit; uint128 settlementPrice; uint128 longSupply; uint128 shortSupply; }",
  "struct OrderView { uint256 id; address owner; uint256 seriesId; bool isBuy; uint256 price; uint256 qty; uint256 origQty; uint256 filledQty; uint256 makerFeeBps; uint8 status; uint256 escrow; }",
  "function seriesCount() view returns (uint32)",
  "function getSeries(uint256 id) view returns (Series)",
  "function seriesId(bytes32 underlying, uint64 expiry, uint64 strike, bool isCall) view returns (uint256)",
  "function liveSeries() view returns (uint256[])",
  "function depth(uint256 id, uint256 n) view returns (uint256[] bidPx, uint256[] bidQty, uint256[] askPx, uint256[] askQty)",
  "function bestBid(uint256 id) view returns (uint256 price, uint256 qty)",
  "function bestAsk(uint256 id) view returns (uint256 price, uint256 qty)",
  "function getOrder(uint256 orderId) view returns (OrderView)",
  "function openOrders(address user, uint256 id) view returns (uint256[])",
  "function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])",
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function makerFeeBps() view returns (uint16)",
  "function takerFeeBps() view returns (uint16)",
  "function minQty() view returns (uint256)",
  "function unclaimed(address) view returns (uint256)",
  "function collateralFor(uint256 id, uint256 qty) view returns (uint256)",
  "function mint(uint256 seriesId, uint256 qty)",
  "function createSeries(bytes32 underlying, uint64 expiry, uint64 strike, bool isCall) returns (uint256)",
  "function placeLimit(uint256 seriesId, bool isBuy, uint256 price, uint256 qty, bool postOnly) returns (uint256 orderId, uint256 filled)",
  "function placeMarket(uint256 seriesId, bool isBuy, uint256 qty, uint256 limitPrice) returns (uint256 filled, uint256 notional, uint256 fee)",
  "function mintAndSell(uint256 seriesId, uint256 qty, uint256 price, bool postOnly) returns (uint256 orderId, uint256 filled)",
  "function buyAndBurn(uint256 seriesId, uint256 qty, uint256 maxPrice) returns (uint256 filled, uint256 netPaid)",
  "function burnPair(uint256 seriesId, uint256 qty) returns (uint256)",
  "function cancel(uint256 orderId)",
  "function settle(uint256 seriesId)",
  "function redeem(uint256 seriesId) returns (uint256)",
  "function claim() returns (uint256)",
  "event SeriesCreated(uint256 indexed seriesId, bytes32 indexed underlying, uint64 expiry, uint64 strike, bool isCall, uint256 longId, uint256 shortId)",
  "event OrderFilled(uint256 indexed seriesId, uint256 indexed makerOrderId, address indexed maker, address taker, bool takerIsBuy, uint256 price, uint256 qty, uint256 makerFee, uint256 takerFee)",
  "event TakerTrade(uint256 indexed seriesId, address indexed taker, bool isBuy, uint256 limitPrice, uint256 qty, uint256 filledQty, uint256 notional, uint256 takerFee, uint256 restingOrderId)",
  "event OrderPlaced(uint256 indexed orderId, uint256 indexed seriesId, address indexed owner, bool isBuy, uint256 price, uint256 qty, uint16 makerFeeBps)",
  "event Redeemed(uint256 indexed seriesId, address indexed holder, uint256 longQty, uint256 shortQty, uint256 amount)",
  "error NotOwner()", "error NotOperator()", "error NotOrderOwner()", "error Paused()", "error Reentrancy()",
  "error BadParam()", "error BadPrice()", "error BadQty()", "error UnknownSeries()", "error SeriesExists()",
  "error UnderlyingNotAllowed()", "error Expired()", "error NotExpired()", "error AlreadySettled()",
  "error PriceNotReady()", "error OrderNotOpen()", "error PostOnlyWouldCross()", "error InsufficientLong()",
  "error TransferFailed()", "error NoTransferToBook()",
]);

export const oracleAbi = parseAbi([
  "function post(bytes32 underlying, uint64 expiry, uint128 price)",
  "function settlementPrice(bytes32 underlying, uint64 expiry) view returns (uint128 price, bool ready)",
  "function pending(bytes32 underlying, uint64 expiry) view returns (uint128 price, uint64 postedAt, uint64 finalAt, bool corrected)",
  "error TooEarly()", "error AlreadyPosted()", "error NotOperator()", "error BadPrice()",
]);

export const vaultAbi = parseAbi([
  "function pushAndRequote(uint128 mark, uint64 sourceMs, uint256[] ids)",
  "function pushMark(uint128 mark, uint64 sourceMs)",
  "function markAt() view returns (uint64)",
  "function requote(uint256[] ids)",
  "function cancelQuotes(uint256[] ids)",
  "function harvest(uint256 id) returns (uint256)",
  "function trackedSeries() view returns (uint256[])",
  "function setSigma(uint256 s)",
  "function sigmaWad() view returns (uint256)",
  "function mark() view returns (uint128)",
  "function nav() view returns (uint256)",
  "function committed() view returns (uint256)",
  "function totalShares() view returns (uint256)",
  "function shares(address) view returns (uint256)",
  "function deposit(uint256 assets) returns (uint256)",
  "function withdraw(uint256 burned) returns (uint256)",
  "function quoteFor(uint256 seriesId) view returns (uint256 bid, uint256 ask, uint256 fairPx)",
  "function halfSpreadBps() view returns (uint256)",
  "function quoteQty() view returns (uint256)",
  "function maxCommitted() view returns (uint256)",
  "error StaleMark()", "error TooManySeries()", "error NotOperator()", "error Insufficient()",
]);

/* ------------------------------------------------------------ schedule */

export type Kind = "5m" | "15m" | "1h" | "1d";

/**
 * Rolling expiries, all aligned to UTC. `lead`: once the next expiry is closer
 * than this, the one after it is listed too, so there is always a series with
 * time left to trade. `strikes`: how many strikes either side of the money.
 */
export const KINDS: { id: Kind; label: string; periodSec: number; lead: number; strikes: number }[] = [
  { id: "5m", label: "5 min", periodSec: 300, lead: 150, strikes: 1 },
  { id: "15m", label: "15 min", periodSec: 900, lead: 360, strikes: 2 },
  { id: "1h", label: "1 hour", periodSec: 3600, lead: 900, strikes: 2 },
  { id: "1d", label: "1 day", periodSec: 86_400, lead: 3 * 3600, strikes: 2 },
];
export const kindOf = (id: Kind) => KINDS.find((k) => k.id === id)!;

/** 1d series expire at 08:00 UTC. */
const DAILY_OFFSET = 8 * 3600;

/** Which kind an expiry belongs to (the longest period it is aligned to). */
export function kindOfExpiry(expiry: number): Kind {
  if ((expiry - DAILY_OFFSET) % 86_400 === 0) return "1d";
  if (expiry % 3600 === 0) return "1h";
  if (expiry % 900 === 0) return "15m";
  return "5m";
}

/** The expiries (unix seconds) that should be listed for `kind` right now. */
export function targetExpiries(kind: Kind, nowSec: number): number[] {
  const k = kindOf(kind);
  const off = kind === "1d" ? DAILY_OFFSET : 0;
  let next = Math.floor((nowSec - off) / k.periodSec) * k.periodSec + k.periodSec + off;
  if (next <= nowSec) next += k.periodSec;
  return next - nowSec < k.lead ? [next, next + k.periodSec] : [next];
}

/** Strike grid around `spot` for `kind` of `asset`, in dollars, lowest first. */
export function strikeGrid(kind: Kind, spot: number, asset: Asset = "HYPE"): number[] {
  const { strikes } = kindOf(kind);
  const step = assetOf(asset).steps[kind];
  const mid = Math.round(spot / step) * step;
  const out: number[] = [];
  for (let i = -strikes; i <= strikes; i++) out.push(+(mid + i * step).toFixed(4));
  return out;
}

export const strikeE8 = (dollars: number) => BigInt(Math.round(dollars * 1e4)) * 10_000n; // multiple of 1e4
export const e8ToNum = (v: bigint) => Number(v) / 1e8;
export const usdcToNum = (v: bigint) => Number(v) / USDC;

/** Price in dollars → tUSDC units on the tick, rounded the way that favours the caller's counterparty. */
export function toTick(dollars: number, mode: "down" | "up" | "near" = "near"): bigint {
  const ticks = (dollars * USDC) / Number(TICK);
  const t = mode === "down" ? Math.floor(ticks + 1e-9) : mode === "up" ? Math.ceil(ticks - 1e-9) : Math.round(ticks);
  return BigInt(Math.max(1, t)) * TICK;
}

/** Options (decimal) → qty units. */
export const toQty = (options: number) => BigInt(Math.round(options * QTY_ONE));

/** Collateral to write `qty` units: K/1e4 tUSDC units per qty unit. */
export const collateralFor = (strikeE8v: bigint, qty: bigint) => (strikeE8v / STRIKE_UNIT) * qty;

/* --------------------------------------------------------------- types */

export interface SeriesInfo {
  id: number;
  underlying: Asset;
  expiry: number;
  strike: number; // dollars
  strikeE8: string;
  isCall: boolean;
  state: number; // 1 open, 2 settled
  kind: Kind;
  longSupply: number; // options
  settlementPrice: number | null; // posted price (final 10 min after posting)
  final: boolean; // price final: redeem pays out
  payoff: number | null; // dollars per option, once a price is posted
}

export interface Level {
  px: number; // dollars per option
  qty: number; // options
}

export interface SeriesQuote extends SeriesInfo {
  bid: Level | null;
  ask: Level | null;
  bids: Level[];
  asks: Level[];
  fair: number | null; // the vault's model, dollars per option
}
