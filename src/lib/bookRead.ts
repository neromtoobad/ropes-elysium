/**
 * Server-side reads of the options book, cached.
 *
 * Elysium has no multicall, and its public RPC rate-limits every call (even
 * inside a JSON-RPC batch), so the book is read through BookLens: one eth_call
 * returns every series' terms, one returns every series' depth, one returns a
 * wallet's orders. Calls are spaced by a small limiter and cached: a series'
 * terms never change; the book is re-read at most every 2.5 s however many
 * people are looking, and concurrent page loads share one read.
 */
import { createPublicClient, http, parseAbi, parseAbiItem, type Address } from "viem";
import { elysium, RPC_URL } from "./elysium";
import {
  BOOK, VAULT, LENS, QTY_ONE, USDC, bookAbi, vaultAbi,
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

interface Terms { id: number; expiry: number; strikeE8: bigint; isCall: boolean }
interface Live { state: number; longSupply: bigint; settlementPrice: bigint; posted: bigint; ready: boolean; at: number }
interface Row { id: bigint; s: { expiry: bigint; strike: bigint; isCall: boolean; state: number; settlementPrice: bigint; longSupply: bigint }; posted: bigint; ready: boolean }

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
      terms.set(id, { id, expiry: Number(r.s.expiry), strikeE8: BigInt(r.s.strike), isCall: r.s.isCall });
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
  book: Address;
  vault: Address | null;
  now: number;
  fees: { maker: number; taker: number; minQty: number };
  expiries: { expiry: number; kind: Kind; series: number }[];
  expiry: number | null;
  series: SeriesQuote[];
}

/** Every live expiry, and the full chain (with depth) for one of them. */
export async function chainView(expiry?: number): Promise<ChainView> {
  const f = await fees();
  const ids = await liveSeriesIds();
  await once(`load:${ids.join(",")}`, () => loadSeries(ids));
  const now = Math.floor(Date.now() / 1000);
  const byExpiry = new Map<number, number[]>();
  for (const id of ids) {
    const t = terms.get(id);
    if (!t || t.expiry <= now) continue;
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
  return { book: BOOK, vault: VAULT, now, fees: { maker: f.maker, taker: f.taker, minQty: f.minQty }, expiries, expiry: pick, series };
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
