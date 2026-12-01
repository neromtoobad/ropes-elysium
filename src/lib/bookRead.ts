/**
 * Server-side reads of the options book, cached.
 *
 * Elysium's public RPC rate-limits every call (even
 * inside a JSON-RPC batch), so the book is read through BookLens: one eth_call
 * returns every series' terms, one returns every series' depth, one returns a
 * wallet's orders. Calls are spaced by a small limiter and cached: a series'
 * terms never change; the book is re-read at most every 2.5 s however many
 * people are looking, and concurrent page loads share one read.
 */
import { createPublicClient, http, parseAbi, parseAbiItem, type Address } from "viem";
import { elysium, RPC_URL, COLLATERAL } from "./elysium";
import {
  BOOK, LENS, QTY_ONE, USDC, bookAbi, vaultAbi, assetOf, assetFromB32, type Asset,
  kindOfExpiry, e8ToNum, usdcToNum, type SeriesInfo, type SeriesQuote, type Level, type Kind,
} from "./book";

const client = createPublicClient({ chain: elysium, transport: http(RPC_URL, { timeout: 15_000, retryCount: 3, retryDelay: 400 }) });

const lensAbi = parseAbi([
  "struct Series { bytes32 underlying; uint64 expiry; uint64 strike; bool isCall; uint8 state; uint64 payoffUnit; uint128 settlementPrice; uint128 longSupply; uint128 shortSupply; }",
  "struct Row { uint256 id; Series s; uint128 posted; bool ready; }",
  "struct OrderView { uint256 id; address owner; uint256 seriesId; bool isBuy; uint256 price; uint256 qty; uint256 origQty; uint256 filledQty; uint256 makerFeeBps; uint8 status; uint256 escrow; }",
  "function series(address book, uint256[] ids) view returns (Row[])",
  "function depths(address book, uint256[] ids, uint256 n) view returns (uint256[] bidPx, uint256[] bidQty, uint256[] askPx, uint256[] askQty)",
  "function orders(address book, uint256[] oids) view returns (OrderView[])",
]);

/* ------------------------------------------------------------ rate limit */

/** At most 2 RPC calls in flight, ~150 ms apart: well under the public RPC's limit. */
let inFlight = 0;
let lastAt = 0;
const queue: (() => void)[] = [];
function pump() {
  while (inFlight < 2 && queue.length) {
    const wait = Math.max(0, lastAt + 150 - Date.now());
    if (wait > 0) {
      setTimeout(pump, wait);
      return;
    }
    lastAt = Date.now();
    inFlight++;
    queue.shift()!();
  }
}
function limited<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push(() =>
      fn()
        .then(resolve, reject)
        .finally(() => {
          inFlight--;
          pump();
        }),
    );
    pump();
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const read = <T>(args: any): Promise<T> => limited(() => client.readContract(args) as Promise<T>);

/** Share one in-flight promise per key, so ten page loads cause one read. */
const pending = new Map<string, Promise<unknown>>();
function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const p = pending.get(key) as Promise<T> | undefined;
  if (p) return p;
  const q = fn().finally(() => pending.delete(key));
  pending.set(key, q);
  return q;
}

/* ------------------------------------------------------------ series terms */

interface Terms { id: number; underlying: Asset; expiry: number; strikeE8: bigint; isCall: boolean }
interface Live { state: number; longSupply: bigint; settlementPrice: bigint; posted: bigint; ready: boolean; at: number }
interface Row { id: bigint; s: { underlying: `0x${string}`; expiry: bigint; strike: bigint; isCall: boolean; state: number; settlementPrice: bigint; longSupply: bigint }; posted: bigint; ready: boolean }

const terms = new Map<number, Terms>();
const live = new Map<number, Live>();
let count = 0;
let countAt = 0;

async function seriesCount(): Promise<number> {
  if (Date.now() - countAt > 3000) {
    count = Number(await once("count", () => read<number>({ address: BOOK, abi: bookAbi, functionName: "seriesCount" })));
    countAt = Date.now();
  }
  return count;
}

/** Terms and state for ids, reading only what we do not know or what may have changed. */
async function loadSeries(ids: number[], maxAgeMs = 15_000) {
  const now = Math.floor(Date.now() / 1000);
  const need = ids.filter((id) => {
    const l = live.get(id);
    if (!terms.has(id) || !l) return true;
    if (l.state === 2 || l.ready) return Date.now() - l.at > 60_000 && l.state !== 2; // final price known
    if (terms.get(id)!.expiry <= now) return Date.now() - l.at > 10_000; // waiting on the price
    return Date.now() - l.at > maxAgeMs;
  });
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const rows = await read<Row[]>({ address: LENS, abi: lensAbi, functionName: "series", args: [BOOK, chunk.map(BigInt)] });
    for (const r of rows) {
      const id = Number(r.id);
      terms.set(id, { id, underlying: assetFromB32(r.s.underlying) ?? "HYPE", expiry: Number(r.s.expiry), strikeE8: BigInt(r.s.strike), isCall: r.s.isCall });
      live.set(id, { state: r.s.state, longSupply: r.s.longSupply, settlementPrice: r.s.settlementPrice, posted: r.posted, ready: r.ready, at: Date.now() });
    }
  }
}

function payoffAt(t: Terms, settle: number): number {
  const k = e8ToNum(t.strikeE8);
  return Math.max(0, t.isCall ? Math.min(settle - k, k) : k - settle);
}

function info(id: number): SeriesInfo {
  const t = terms.get(id)!;
  const l = live.get(id)!;
  let settlementPrice: number | null = null;
  let final = false;
  if (l.state === 2) {
    settlementPrice = e8ToNum(l.settlementPrice);
    final = true;
  } else if (l.posted > 0n) {
    settlementPrice = e8ToNum(l.posted);
    final = l.ready;
  }
  return {
    id,
    underlying: t.underlying,
    expiry: t.expiry,
    strike: e8ToNum(t.strikeE8),
    strikeE8: t.strikeE8.toString(),
    isCall: t.isCall,
    state: l.state,
    kind: kindOfExpiry(t.expiry),
    longSupply: Number(l.longSupply) / QTY_ONE,
    settlementPrice,
    final,
    payoff: settlementPrice === null ? null : payoffAt(t, settlementPrice),
  };
}

/* ------------------------------------------------------------ the book */

const depthCache = new Map<number, { bids: Level[]; asks: Level[]; n: number; at: number }>();
const level = (px: bigint, qty: bigint): Level => ({ px: usdcToNum(px), qty: Number(qty) / QTY_ONE });

/** Depth for many series in one lens call, cached 2.5 s per series. */
async function loadDepths(ids: number[], n: number) {
  const need = ids.filter((id) => {
    const c = depthCache.get(id);
    return !c || c.n < n || Date.now() - c.at > 2500;
  });
  if (!need.length) return;
  const [bp, bq, ap, aq] = await once(`d:${n}:${need.join(",")}`, () =>
    read<[bigint[], bigint[], bigint[], bigint[]]>({ address: LENS, abi: lensAbi, functionName: "depths", args: [BOOK, need.map(BigInt), BigInt(n)] }),
  );
  need.forEach((id, i) => {
    const bids: Level[] = [];
    const asks: Level[] = [];
    for (let j = i * n; j < i * n + n; j++) {
      if (bq[j] > 0n) bids.push(level(bp[j], bq[j]));
      if (aq[j] > 0n) asks.push(level(ap[j], aq[j]));
    }
    depthCache.set(id, { bids, asks, n, at: Date.now() });
  });
}

function quote(id: number, n = 5): SeriesQuote {
  const d = depthCache.get(id) ?? { bids: [], asks: [] };
  const bids = d.bids.slice(0, n);
  const asks = d.asks.slice(0, n);
  return { ...info(id), bids, asks, bid: bids[0] ?? null, ask: asks[0] ?? null, fair: null };
}

/* ------------------------------------------------------------ public reads */

let liveIds: { ids: number[]; at: number } = { ids: [], at: 0 };
async function liveSeriesIds(): Promise<number[]> {
  if (Date.now() - liveIds.at > 3000) {
    const ids = (await once("live", () => read<bigint[]>({ address: BOOK, abi: bookAbi, functionName: "liveSeries" }))).map(Number);
    liveIds = { ids, at: Date.now() };
  }
  return liveIds.ids;
}

let feesCache: { maker: number; taker: number; minQty: number; at: number } | null = null;
async function fees() {
  if (!feesCache || Date.now() - feesCache.at > 300_000) {
    const maker = await read<number>({ address: BOOK, abi: bookAbi, functionName: "makerFeeBps" });
    const taker = await read<number>({ address: BOOK, abi: bookAbi, functionName: "takerFeeBps" });
    const minQty = await read<bigint>({ address: BOOK, abi: bookAbi, functionName: "minQty" });
    feesCache = { maker: Number(maker), taker: Number(taker), minQty: Number(minQty) / QTY_ONE, at: Date.now() };
  }
  return feesCache;
}

export interface ChainView {
  asset: Asset;
  book: Address;
  vault: Address | null;
  now: number;
  fees: { maker: number; taker: number; minQty: number };
  expiries: { expiry: number; kind: Kind; series: number }[];
  expiry: number | null;
  series: SeriesQuote[];
  /** False while a new market waits out the timelock before the book takes it. */
  listed: boolean;
}

const allowedAt = new Map<Asset, { ok: boolean; at: number }>();
async function underlyingListed(asset: Asset): Promise<boolean> {
  const c = allowedAt.get(asset);
  if (c && Date.now() - c.at < 60_000) return c.ok;
  const ok = await read<boolean>({ address: BOOK, abi: bookAbi, functionName: "underlyingAllowed", args: [assetOf(asset).b32] });
  allowedAt.set(asset, { ok, at: Date.now() });
  return ok;
}

/** Every live expiry of one asset, and the full chain (with depth) for one of them. */
export async function chainView(asset: Asset, expiry?: number): Promise<ChainView> {
  const f = await fees();
  const ids = await liveSeriesIds();
  await once(`load:${ids.join(",")}`, () => loadSeries(ids));
  const now = Math.floor(Date.now() / 1000);
  const byExpiry = new Map<number, number[]>();
  for (const id of ids) {
    const t = terms.get(id);
    if (!t || t.expiry <= now || t.underlying !== asset) continue;
    byExpiry.set(t.expiry, [...(byExpiry.get(t.expiry) ?? []), id]);
  }
  const expiries = [...byExpiry.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([e, list]) => ({ expiry: e, kind: kindOfExpiry(e), series: list.length }));
  const pick = expiry && byExpiry.has(expiry) ? expiry : (expiries[0]?.expiry ?? null);
  const chosen = pick ? byExpiry.get(pick)! : [];
  await loadDepths(chosen, 5);
  const series = chosen.map((id) => quote(id));
  series.sort((a, b) => a.strike - b.strike || Number(b.isCall) - Number(a.isCall));
  const listed = series.length > 0 || (await underlyingListed(asset).catch(() => true));
  return { asset, book: BOOK, vault: assetOf(asset).vault, now, fees: { maker: f.maker, taker: f.taker, minQty: f.minQty }, expiries, expiry: pick, series, listed };
}

const fillEvent = parseAbiItem(
  "event OrderFilled(uint256 indexed seriesId, uint256 indexed makerOrderId, address indexed maker, address taker, bool takerIsBuy, uint256 price, uint256 qty, uint256 makerFee, uint256 takerFee)",
);
/** ~0.36 s blocks: 40k blocks ≈ 4 hours. */
const LOOKBACK = 40_000n;

export interface Fill { px: number; qty: number; takerIsBuy: boolean; block: string; tx: string }

/** One series in full: deep book, the vault's model price, recent fills. */
export async function seriesView(id: number) {
  if (id < 1 || id > (await seriesCount())) return null;
  await loadSeries([id], 2500);
  await loadDepths([id], 10);
  const q = quote(id, 10);
  let fair: number | null = null;
  const VAULT = assetOf(q.underlying).vault;
  if (VAULT && q.state === 1 && q.expiry > Date.now() / 1000) {
    try {
      const [, , f] = await read<[bigint, bigint, bigint]>({ address: VAULT, abi: vaultAbi, functionName: "quoteFor", args: [BigInt(id)] });
      fair = usdcToNum(f);
    } catch {
      /* stale mark: no model price */
    }
  }
  let fills: Fill[] = [];
  try {
    const head = await limited(() => client.getBlockNumber());
    const logs = await limited(() => client.getLogs({ address: BOOK, event: fillEvent, args: { seriesId: BigInt(id) }, fromBlock: head > LOOKBACK ? head - LOOKBACK : 0n, toBlock: head }));
    fills = logs.slice(-30).reverse().map((l) => ({
      px: usdcToNum(l.args.price!),
      qty: Number(l.args.qty!) / QTY_ONE,
      takerIsBuy: l.args.takerIsBuy!,
      block: l.blockNumber.toString(),
      tx: l.transactionHash,
    }));
  } catch {
    /* logs are a nicety */
  }
  return { ...q, fair, fills };
}

const placedEvent = parseAbiItem(
  "event OrderPlaced(uint256 indexed orderId, uint256 indexed seriesId, address indexed owner, bool isBuy, uint256 price, uint256 qty, uint16 makerFeeBps)",
);

export interface Position extends SeriesInfo { long: number; short: number; value: number | null }
export interface OpenOrder { orderId: string; seriesId: number; isBuy: boolean; px: number; qty: number; filled: number; series: SeriesInfo }

interface OrderRow { id: bigint; seriesId: bigint; isBuy: boolean; price: bigint; qty: bigint; filledQty: bigint; status: number }

/**
 * A wallet's positions (every series listed recently, one batched balance
 * read) and its resting orders (from OrderPlaced logs, checked live).
 */
export async function portfolio(wallet: Address) {
  const n = await seriesCount();
  const from = Math.max(1, n - 600);
  const ids = n > 0 ? Array.from({ length: n - from + 1 }, (_, i) => from + i) : [];
  let positions: Position[] = [];
  if (ids.length) {
    const tokenIds = ids.flatMap((id) => [BigInt(id) << 1n, (BigInt(id) << 1n) | 1n]);
    const bal = await read<bigint[]>({ address: BOOK, abi: bookAbi, functionName: "balanceOfBatch", args: [tokenIds.map(() => wallet), tokenIds] });
    const held = ids.filter((_, i) => bal[2 * i] > 0n || bal[2 * i + 1] > 0n);
    await loadSeries(held, 5000);
    positions = held.map((id) => {
      const i = ids.indexOf(id);
      const s = info(id);
      const long = Number(bal[2 * i]) / QTY_ONE;
      const short = Number(bal[2 * i + 1]) / QTY_ONE;
      const value = s.payoff === null ? null : (long - short) * s.payoff;
      return { ...s, long, short, value };
    });
  }

  const orders: OpenOrder[] = [];
  try {
    const head = await limited(() => client.getBlockNumber());
    const logs = await limited(() =>
      client.getLogs({ address: BOOK, event: placedEvent, args: { owner: wallet }, fromBlock: head > LOOKBACK * 6n ? head - LOOKBACK * 6n : 0n, toBlock: head }),
    );
    if (logs.length) {
      const views = await read<OrderRow[]>({ address: LENS, abi: lensAbi, functionName: "orders", args: [BOOK, logs.map((l) => l.args.orderId!)] });
      const open = views.filter((v) => v.status === 1);
      await loadSeries([...new Set(open.map((v) => Number(v.seriesId)))]);
      for (const v of open) {
        orders.push({
          orderId: v.id.toString(),
          seriesId: Number(v.seriesId),
          isBuy: v.isBuy,
          px: usdcToNum(v.price),
          qty: Number(v.qty) / QTY_ONE,
          filled: Number(v.filledQty) / QTY_ONE,
          series: info(Number(v.seriesId)),
        });
      }
    }
  } catch {
    /* fall back to positions only */
  }

  const unclaimed = await read<bigint>({ address: BOOK, abi: bookAbi, functionName: "unclaimed", args: [wallet] }).catch(() => 0n);
  positions.sort((a, b) => b.expiry - a.expiry || a.strike - b.strike);
  return { positions, orders, unclaimed: Number(unclaimed) / USDC };
}

export async function isLiveSeries(id: number) {
  return (await liveSeriesIds()).includes(id);
}

/** A read-only parse helper for the lens ABI, exported for scripts. */
export const LENS_ABI = lensAbi;

/* ------------------------------------------------------------ history + PnL */

const takerEvent = parseAbiItem(
  "event TakerTrade(uint256 indexed seriesId, address indexed taker, bool isBuy, uint256 limitPrice, uint256 qty, uint256 filledQty, uint256 notional, uint256 takerFee, uint256 restingOrderId)",
);

/** One wallet's trading on one series, from its fills, and what it made. */
export interface Trade {
  id: number;
  series: SeriesInfo;
  side: "long" | "short"; // what the first fill opened
  size: number; // largest net position held, options
  bought: number; // options
  sold: number;
  avgBuy: number | null; // dollars per option
  avgSell: number | null;
  fees: number;
  netQty: number; // still held (+ long, − short)
  status: "open" | "closed" | "settled" | "settling";
  pnl: number | null; // dollars, fees included; null while open
  pct: number | null; // pnl over premium paid (long) or received (short)
  lastTx: string;
  lastBlock: number;
}

const CHUNK = 50_000n;
const HISTORY_CHUNKS = 5; // ≈ 25 hours of blocks
const historyCache = new Map<string, { at: number; trades: Trade[] }>();

/** Every series this wallet traded in roughly the last day, newest first. */
export async function history(wallet: Address): Promise<Trade[]> {
  const key = wallet.toLowerCase();
  const c = historyCache.get(key);
  if (c && Date.now() - c.at < 15_000) return c.trades;
  return once(`h:${key}`, async () => {
    const head = await limited(() => client.getBlockNumber());
    type Fill = { id: number; buy: boolean; qty: bigint; cash: bigint; fee: bigint; block: bigint; tx: string; log: number };
    const fills: Fill[] = [];
    for (let i = 0; i < HISTORY_CHUNKS; i++) {
      const to = head - CHUNK * BigInt(i);
      if (to <= 0n) break;
      const from = to > CHUNK ? to - CHUNK + 1n : 0n;
      const [taker, maker] = await Promise.all([
        limited(() => client.getLogs({ address: BOOK, event: takerEvent, args: { taker: wallet }, fromBlock: from, toBlock: to })),
        limited(() => client.getLogs({ address: BOOK, event: fillEvent, args: { maker: wallet }, fromBlock: from, toBlock: to })),
      ]);
      for (const l of taker) {
        if (!l.args.filledQty) continue;
        fills.push({ id: Number(l.args.seriesId), buy: l.args.isBuy!, qty: l.args.filledQty, cash: l.args.notional!, fee: l.args.takerFee!, block: l.blockNumber, tx: l.transactionHash, log: l.logIndex });
      }
      for (const l of maker) {
        const qty = l.args.qty!;
        fills.push({ id: Number(l.args.seriesId), buy: !l.args.takerIsBuy, qty, cash: (l.args.price! * qty) / BigInt(QTY_ONE), fee: l.args.makerFee!, block: l.blockNumber, tx: l.transactionHash, log: l.logIndex });
      }
    }
    fills.sort((a, b) => (a.block === b.block ? a.log - b.log : a.block < b.block ? -1 : 1));
    const ids = [...new Set(fills.map((f) => f.id))];
    await loadSeries(ids, 10_000);

    const trades: Trade[] = [];
    for (const id of ids) {
      const fs = fills.filter((f) => f.id === id);
      let net = 0n, max = 0n, bq = 0n, sq = 0n, bc = 0n, sc = 0n, fee = 0n;
      for (const f of fs) {
        if (f.buy) { net += f.qty; bq += f.qty; bc += f.cash; } else { net -= f.qty; sq += f.qty; sc += f.cash; }
        fee += f.fee;
        if ((net < 0n ? -net : net) > max) max = net < 0n ? -net : net;
      }
      const s = info(id);
      const cash = Number(sc - bc - fee) / USDC;
      const netQty = Number(net) / QTY_ONE;
      const expired = s.expiry <= Date.now() / 1000;
      let status: Trade["status"] = "open";
      let pnl: number | null = null;
      if (net === 0n) {
        status = "closed";
        pnl = cash;
      } else if (s.payoff !== null) {
        status = s.final ? "settled" : "settling";
        pnl = cash + netQty * s.payoff;
      } else if (expired) {
        status = "settling";
      }
      const side: Trade["side"] = fs[0].buy ? "long" : "short";
      const base = side === "long" ? Number(bc) / USDC : Number(sc) / USDC;
      const last = fs[fs.length - 1];
      trades.push({
        id,
        series: s,
        side,
        size: Number(max) / QTY_ONE,
        bought: Number(bq) / QTY_ONE,
        sold: Number(sq) / QTY_ONE,
        avgBuy: bq ? Number(bc) / USDC / (Number(bq) / QTY_ONE) : null,
        avgSell: sq ? Number(sc) / USDC / (Number(sq) / QTY_ONE) : null,
        fees: Number(fee) / USDC,
        netQty,
        status,
        pnl,
        pct: pnl !== null && base > 0 ? pnl / base : null,
        lastTx: last.tx,
        lastBlock: Number(last.block),
      });
    }
    trades.sort((a, b) => b.lastBlock - a.lastBlock);
    historyCache.set(key, { at: Date.now(), trades });
    return trades;
  });
}

/** One wallet's trade on one series, for its PnL card. */
export async function tradeOf(wallet: Address, id: number): Promise<Trade | null> {
  return (await history(wallet)).find((t) => t.id === id) ?? null;
}

/* ------------------------------------------------------------ the backstop vault */

/** Multicall3 (deployed on Elysium testnet): many view calls in one eth_call. */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const vaultEvents = parseAbi([
  "event Deposit(address indexed who, uint256 assets, uint256 shares)",
  "event Withdraw(address indexed who, uint256 assets, uint256 shares)",
  "event Harvested(uint256 indexed seriesId, uint256 amount)",
]);
const vaultParams = parseAbi([
  "function markAt() view returns (uint64)",
  "function maxStaleSecs() view returns (uint64)",
  "function maxPosition() view returns (uint256)",
]);

/** One series the vault holds or quotes: how much, and what the model says it is worth. */
export interface VaultSeries extends SeriesInfo { long: number; short: number; fair: number | null; bid: number | null; ask: number | null }
export interface VaultEvent { kind: "deposit" | "withdraw" | "harvest"; who: string | null; seriesId: number | null; amount: number; shares: number | null; tx: string; block: number }
export interface VaultView {
  asset: Asset;
  address: string;
  nav: number; // tUSDC
  totalShares: number;
  sharePrice: number; // tUSDC per share (1.0 at launch)
  idle: number; // tUSDC withdrawable now
  committed: number; // tUSDC locked behind quotes and short positions
  maxCommitted: number;
  mark: number | null; // the asset's price, as last pushed by the keeper
  markAgeSecs: number | null;
  maxStaleSecs: number;
  sigma: number; // annualised
  halfSpreadPct: number;
  quoteQty: number;
  maxPosition: number;
  series: VaultSeries[];
  events: VaultEvent[];
  at: number;
}
export interface VaultWallet { shares: number; value: number; usdc: number; allowance: number }

const vaultCache = new Map<Asset, { at: number; v: VaultView }>();
const VAULT_EVENT_BLOCKS = 200_000n; // ≈ 4 days of blocks

const VAULT_SHARES = 1e6; // shares use tUSDC's 6 decimals (1:1 at the first deposit)

/** Everything the /vault page shows for one asset's vault, in two multicalls and one log read, cached 8 s. */
export async function vaultView(asset: Asset): Promise<VaultView> {
  const V = assetOf(asset).vault;
  if (!V) throw new Error(`no ${asset} vault configured`);
  const c = vaultCache.get(asset);
  if (c && Date.now() - c.at < 8_000) return c.v;
  return once(`vault:${asset}`, async () => {
    const C = await collateralAddress();
    const call = (functionName: string, args: unknown[] = [], abi: unknown = vaultAbi, address: Address = V) => ({ address, abi, functionName, args });
    const head = await limited(() =>
      client.multicall({
        multicallAddress: MULTICALL3,
        allowFailure: true,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        contracts: [
          call("nav"),
          call("totalShares"),
          call("committed"),
          call("maxCommitted"),
          call("balanceOf", [V], erc20, C),
          call("mark"),
          call("markAt", [], vaultParams),
          call("maxStaleSecs", [], vaultParams),
          call("sigmaWad"),
          call("halfSpreadBps"),
          call("quoteQty"),
          call("maxPosition", [], vaultParams),
          call("trackedSeries"),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ] as any,
      }),
    );
    const r = <T>(i: number, d: T): T => (head[i].status === "success" ? (head[i].result as T) : d);
    const ids = r<bigint[]>(12, []).map(Number);

    await loadSeries(ids, 30_000);
    const per = ids.length
      ? await limited(() =>
          client.multicall({
            multicallAddress: MULTICALL3,
            allowFailure: true,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            contracts: ids.flatMap((id) => [
              call("balanceOf", [V, BigInt(id) << 1n], bookAbi, BOOK),
              call("balanceOf", [V, (BigInt(id) << 1n) | 1n], bookAbi, BOOK),
              call("quoteFor", [BigInt(id)]),
            ]) as any,
          }),
        )
      : [];

    const to = await limited(() => client.getBlockNumber());
    const from = to > VAULT_EVENT_BLOCKS ? to - VAULT_EVENT_BLOCKS : 0n;
    const logs = await limited(() => client.getLogs({ address: V, events: vaultEvents, fromBlock: from, toBlock: to })).catch(() => []);

    const nav = usdcToNum(r<bigint>(0, 0n));
    const totalShares = Number(r<bigint>(1, 0n)) / VAULT_SHARES;
    const markAt = Number(r<bigint>(6, 0n));
    const v: VaultView = {
      asset,
      address: V,
      nav,
      totalShares,
      sharePrice: totalShares > 0 ? nav / totalShares : 1,
      idle: usdcToNum(r<bigint>(4, 0n)),
      committed: usdcToNum(r<bigint>(2, 0n)),
      maxCommitted: usdcToNum(r<bigint>(3, 0n)),
      mark: r<bigint>(5, 0n) ? e8ToNum(r<bigint>(5, 0n)) : null,
      markAgeSecs: markAt ? Math.max(0, Math.floor(Date.now() / 1000) - markAt) : null,
      maxStaleSecs: Number(r<bigint>(7, 10n)),
      sigma: (Number(r<bigint>(8, 0n)) / 1e18) * Math.sqrt(365 * 86_400), // per √second → annualised
      halfSpreadPct: Number(r<bigint>(9, 0n)) / 100,
      quoteQty: Number(r<bigint>(10, 0n)) / QTY_ONE,
      maxPosition: Number(r<bigint>(11, 0n)) / QTY_ONE,
      series: ids
        .map((id, i) => {
          const ok = (j: number) => per[i * 3 + j]?.status === "success";
          const q = ok(2) ? (per[i * 3 + 2].result as readonly [bigint, bigint, bigint]) : null;
          return {
            ...info(id),
            long: ok(0) ? Number(per[i * 3].result as bigint) / QTY_ONE : 0,
            short: ok(1) ? Number(per[i * 3 + 1].result as bigint) / QTY_ONE : 0,
            fair: q ? usdcToNum(q[2]) : null,
            bid: q && q[0] > 0n ? usdcToNum(q[0]) : null,
            ask: q && q[1] > 0n ? usdcToNum(q[1]) : null,
          };
        })
        .sort((a, b) => a.expiry - b.expiry || a.strike - b.strike),
      events: logs
        .map((l): VaultEvent => {
          const a = l.args as { who?: string; assets?: bigint; shares?: bigint; seriesId?: bigint; amount?: bigint };
          const kind = l.eventName === "Deposit" ? "deposit" : l.eventName === "Withdraw" ? "withdraw" : "harvest";
          return {
            kind,
            who: a.who ?? null,
            seriesId: a.seriesId !== undefined ? Number(a.seriesId) : null,
            amount: usdcToNum((kind === "harvest" ? a.amount : a.assets) ?? 0n),
            shares: a.shares !== undefined ? Number(a.shares) / VAULT_SHARES : null,
            tx: l.transactionHash,
            block: Number(l.blockNumber),
          };
        })
        .reverse()
        .slice(0, 20),
      at: Date.now(),
    };
    vaultCache.set(asset, { at: Date.now(), v });
    return v;
  });
}

/** One wallet's stake in the vault, plus what it needs to deposit (balance, allowance). */
export async function vaultWallet(asset: Asset, wallet: Address): Promise<VaultWallet> {
  const V = assetOf(asset).vault;
  if (!V) throw new Error(`no ${asset} vault configured`);
  const C = await collateralAddress();
  const [shares, usdc, allowance] = await limited(() =>
    client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: false,
      contracts: [
        { address: V, abi: vaultAbi, functionName: "shares", args: [wallet] },
        { address: C, abi: erc20, functionName: "balanceOf", args: [wallet] },
        { address: C, abi: erc20, functionName: "allowance", args: [wallet, V] },
      ],
    }),
  );
  const v = await vaultView(asset);
  const s = Number(shares) / VAULT_SHARES;
  return { shares: s, value: s * v.sharePrice, usdc: usdcToNum(usdc), allowance: usdcToNum(allowance) };
}

async function collateralAddress(): Promise<Address> {
  return COLLATERAL;
}

/* ------------------------------------------------------------ for the proof page */

/** The shared RPC client and limiter, so other readers stay under the public RPC's rate limit. */
export const bookClient = client;
export const limitedCall = limited;

/** Terms and live state (supply, settlement) of these series, read through the lens. */
export async function seriesInfos(ids: number[], maxAgeMs = 15_000): Promise<SeriesInfo[]> {
  await loadSeries(ids, maxAgeMs);
  return ids.filter((id) => terms.has(id)).map((id) => info(id));
}
