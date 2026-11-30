/**
 * Server-side reads of the options book, cached.
 *
 * Elysium has no multicall contract, so reads go out as JSON-RPC batches (one
 * HTTP request for many eth_calls) and are cached: a series' terms never
 * change, so they are read once; the order book is read at most every 2.5 s
 * per series, however many people are looking.
 */
import { createPublicClient, http, parseAbiItem, type Address } from "viem";
import { elysium, RPC_URL } from "./elysium";
import {
  BOOK, ORACLE, VAULT, UNDERLYING_B32, QTY_ONE, USDC, bookAbi, oracleAbi, vaultAbi,
  kindOfExpiry, e8ToNum, usdcToNum, type SeriesInfo, type SeriesQuote, type Level, type Kind,
} from "./book";

const client = createPublicClient({
  chain: elysium,
  transport: http(RPC_URL, { batch: { batchSize: 60, wait: 8 }, timeout: 15_000, retryCount: 2 }),
});

/* ------------------------------------------------------------ series terms */

interface Terms { id: number; expiry: number; strikeE8: bigint; isCall: boolean }
interface Live { state: number; longSupply: bigint; settlementPrice: bigint; at: number }

const terms = new Map<number, Terms>();
const live = new Map<number, Live>();
let count = 0;
let countAt = 0;

async function seriesCount(): Promise<number> {
  if (Date.now() - countAt > 3000) {
    count = Number(await client.readContract({ address: BOOK, abi: bookAbi, functionName: "seriesCount" }));
    countAt = Date.now();
  }
  return count;
}

/** Terms (and current state) for ids, reading only what we do not know or what may have changed. */
async function loadSeries(ids: number[], fresh = false) {
  const now = Math.floor(Date.now() / 1000);
  const need = ids.filter((id) => {
    if (!terms.has(id)) return true;
    const l = live.get(id);
    if (!l) return true;
    if (l.state === 2) return false; // settled: final
    // open series: supply changes with trading; re-read when stale
    return fresh ? Date.now() - l.at > 2500 : Date.now() - l.at > 15_000 || (terms.get(id)!.expiry <= now && l.state === 1);
  });
  const rows = await Promise.all(
    need.map((id) => client.readContract({ address: BOOK, abi: bookAbi, functionName: "getSeries", args: [BigInt(id)] }).then((s) => [id, s] as const)),
  );
  for (const [id, s] of rows) {
    terms.set(id, { id, expiry: Number(s.expiry), strikeE8: BigInt(s.strike), isCall: s.isCall });
    live.set(id, { state: s.state, longSupply: s.longSupply, settlementPrice: s.settlementPrice, at: Date.now() });
  }
}

/** Settlement prices posted but not yet pulled into the series (the series settles on first redeem). */
const posted = new Map<number, { price: bigint; ready: boolean; at: number }>();
async function postedPrice(expiry: number) {
  const c = posted.get(expiry);
  if (c && (c.ready || Date.now() - c.at < 15_000)) return c;
  const [price, ready] = await client.readContract({ address: ORACLE, abi: oracleAbi, functionName: "settlementPrice", args: [UNDERLYING_B32, BigInt(expiry)] });
  const v = { price, ready, at: Date.now() };
  posted.set(expiry, v);
  return v;
}

function payoffAt(t: Terms, settle: number): number {
  const k = e8ToNum(t.strikeE8);
  return Math.max(0, t.isCall ? Math.min(settle - k, k) : k - settle);
}

async function info(id: number): Promise<SeriesInfo> {
  const t = terms.get(id)!;
  const l = live.get(id)!;
  let settlementPrice: number | null = l.state === 2 ? e8ToNum(l.settlementPrice) : null;
  let final = l.state === 2;
  if (settlementPrice === null && t.expiry <= Date.now() / 1000) {
    const p = await postedPrice(t.expiry).catch(() => null);
    if (p && p.price > 0n) {
      settlementPrice = e8ToNum(p.price);
      final = p.ready;
    }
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

const depthCache = new Map<number, { bids: Level[]; asks: Level[]; at: number }>();
const level = (px: bigint, qty: bigint): Level => ({ px: usdcToNum(px), qty: Number(qty) / QTY_ONE });

async function depthOf(id: number, n: number) {
  const c = depthCache.get(id);
  if (c && Date.now() - c.at < 2500 && c.bids.length + c.asks.length <= n * 2) return c;
  const [bp, bq, ap, aq] = await client.readContract({ address: BOOK, abi: bookAbi, functionName: "depth", args: [BigInt(id), BigInt(n)] });
  const bids: Level[] = [];
  const asks: Level[] = [];
  for (let i = 0; i < bp.length; i++) if (bq[i] > 0n) bids.push(level(bp[i], bq[i]));
  for (let i = 0; i < ap.length; i++) if (aq[i] > 0n) asks.push(level(ap[i], aq[i]));
  const v = { bids, asks, at: Date.now() };
  depthCache.set(id, v);
  return v;
}

async function quote(id: number, n = 5): Promise<SeriesQuote> {
  const [base, d] = await Promise.all([info(id), depthOf(id, n)]);
  return { ...base, bids: d.bids, asks: d.asks, bid: d.bids[0] ?? null, ask: d.asks[0] ?? null, fair: null };
}

/* ------------------------------------------------------------ public reads */

let liveIds: { ids: number[]; at: number } = { ids: [], at: 0 };
async function liveSeriesIds(): Promise<number[]> {
  if (Date.now() - liveIds.at > 3000) {
    const ids = (await client.readContract({ address: BOOK, abi: bookAbi, functionName: "liveSeries" })).map(Number);
    liveIds = { ids, at: Date.now() };
  }
  return liveIds.ids;
}

let feesCache: { maker: number; taker: number; minQty: number; at: number } | null = null;
async function fees() {
  if (!feesCache || Date.now() - feesCache.at > 60_000) {
    const [maker, taker, minQty] = await Promise.all([
      client.readContract({ address: BOOK, abi: bookAbi, functionName: "makerFeeBps" }),
      client.readContract({ address: BOOK, abi: bookAbi, functionName: "takerFeeBps" }),
      client.readContract({ address: BOOK, abi: bookAbi, functionName: "minQty" }),
    ]);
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
  const [ids, f] = await Promise.all([liveSeriesIds(), fees()]);
  await loadSeries(ids);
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
  const series = pick ? await Promise.all(byExpiry.get(pick)!.map((id) => quote(id))) : [];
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
  await loadSeries([id], true);
  const q = await quote(id, 10);
  let fair: number | null = null;
  if (VAULT && q.state === 1 && q.expiry > Date.now() / 1000) {
    try {
      const [, , f] = await client.readContract({ address: VAULT, abi: vaultAbi, functionName: "quoteFor", args: [BigInt(id)] });
      fair = usdcToNum(f);
    } catch {
      /* stale mark: no model price */
    }
  }
  let fills: Fill[] = [];
  try {
    const head = await client.getBlockNumber();
    const logs = await client.getLogs({ address: BOOK, event: fillEvent, args: { seriesId: BigInt(id) }, fromBlock: head > LOOKBACK ? head - LOOKBACK : 0n, toBlock: head });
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

/**
 * A wallet's positions (every series listed in the last ~2 days, one batched
 * balance read) and its resting orders (from OrderPlaced logs, checked live).
 */
export async function portfolio(wallet: Address) {
  const n = await seriesCount();
  const from = Math.max(1, n - 600);
  const ids = Array.from({ length: n - from + 1 }, (_, i) => from + i).filter(() => n > 0);
  let positions: Position[] = [];
  if (ids.length) {
    const tokenIds = ids.flatMap((id) => [BigInt(id) << 1n, (BigInt(id) << 1n) | 1n]);
    const bal = await client.readContract({ address: BOOK, abi: bookAbi, functionName: "balanceOfBatch", args: [tokenIds.map(() => wallet), tokenIds] });
    const held = ids.filter((_, i) => bal[2 * i] > 0n || bal[2 * i + 1] > 0n);
    await loadSeries(held, true);
    positions = await Promise.all(
      held.map(async (id) => {
        const i = ids.indexOf(id);
        const s = await info(id);
        const long = Number(bal[2 * i]) / QTY_ONE;
        const short = Number(bal[2 * i + 1]) / QTY_ONE;
        const value = s.payoff === null ? null : (long - short) * s.payoff;
        return { ...s, long, short, value };
      }),
    );
  }

  const orders: OpenOrder[] = [];
  try {
    const head = await client.getBlockNumber();
    const logs = await client.getLogs({ address: BOOK, event: placedEvent, args: { owner: wallet }, fromBlock: head > LOOKBACK * 6n ? head - LOOKBACK * 6n : 0n, toBlock: head });
    const views = await Promise.all(logs.map((l) => client.readContract({ address: BOOK, abi: bookAbi, functionName: "getOrder", args: [l.args.orderId!] })));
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
        series: await info(Number(v.seriesId)),
      });
    }
  } catch {
    /* fall back to positions only */
  }

  const unclaimed = await client.readContract({ address: BOOK, abi: bookAbi, functionName: "unclaimed", args: [wallet] }).catch(() => 0n);
  positions.sort((a, b) => b.expiry - a.expiry || a.strike - b.strike);
  return { positions, orders, unclaimed: Number(unclaimed) / USDC };
}

export async function isLiveSeries(id: number) {
  return (await liveSeriesIds()).includes(id);
}
