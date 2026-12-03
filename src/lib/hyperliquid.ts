/**
 * The Hyperliquid side: the live mark the rope is tied to, and the volatility
 * the market prices with.
 *
 * Until Elysium's HyperCore read precompile ships (Kinetiq: ~4 weeks after
 * mainnet), the only way to get a Hyperliquid price into an Elysium contract
 * is to carry it there. This module reads Hyperliquid's public info API.
 *
 * Two prices, two jobs:
 *   - the live MID (allMids) prices every trade between bells — it is what the
 *     book says right now;
 *   - the minute CANDLE OPEN (first trade of the minute) is what every round
 *     is struck at and settled on — a published Hyperliquid number that
 *     scripts/audit.ts checks every strike and close against, for equality.
 */
const INFO = process.env.HL_INFO_URL ?? "https://api.hyperliquid.xyz/info";

/** HIP-3 markets live on their own dex: "xyz:SP500" is the "xyz" dex. */
function dexOf(asset: string): string | undefined {
  const i = asset.indexOf(":");
  return i > 0 ? asset.slice(0, i) : undefined;
}

async function info<T>(body: unknown, timeoutMs = 2500): Promise<T> {
  const res = await fetch(INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`hyperliquid ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Where each listed underlying is read on Hyperliquid. Most are a perp of the
 * same name. 100KNTQ is a basket of 100 Kinetiq tokens, read from the
 * KNTQ/USDC spot pair (`@334`) and multiplied by 100: one KNTQ (~$0.28) is
 * below the book's $0.001 price step for short options, 100 of them is not.
 * The scaling is exact (decimal strings, bigints), so a posted price still
 * equals 100 × Hyperliquid's published candle open to the last digit.
 */
const FEEDS: Record<string, { coin: string; mult: bigint; spot?: true }> = {
  "100KNTQ": { coin: "@334", mult: 100n, spot: true },
};
export const feedOf = (asset: string) => FEEDS[asset] ?? { coin: asset, mult: 1n };

/** A Hyperliquid decimal string times an integer, back as a decimal string. */
function scaleStr(s: string, mult: bigint): string {
  if (mult === 1n) return s;
  const v = toE8(s) * mult;
  const whole = v / 10n ** 8n;
  const frac = (v % 10n ** 8n).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export interface Mark {
  /** Mid price as Hyperliquid quotes it, e.g. 95.1425 */
  price: number;
  /** Scaled 1e8 for the contract */
  raw: bigint;
  /** When we read it, ms since epoch. The contract's notion of "when". */
  sourceMs: bigint;
}

/** 1e8 fixed point, from Hyperliquid's decimal string — no float rounding. */
export function toE8(s: string): bigint {
  const [whole, frac = ""] = s.trim().split(".");
  return BigInt(whole) * 10n ** 8n + BigInt((frac + "00000000").slice(0, 8));
}

/** The live mid for `asset`. Throws if Hyperliquid does not list it. */
export async function readMark(asset: string): Promise<Mark> {
  const { coin, mult } = feedOf(asset);
  const { mids, at } = await allMids(dexOf(coin));
  const raw = mids[coin];
  if (!raw) throw new Error(`hyperliquid lists no mid for ${asset}`);
  const s = scaleStr(raw, mult);
  return { price: Number(s), raw: toE8(s), sourceMs: BigInt(at) };
}

/**
 * allMids, shared. One response carries every market on a dex, so every
 * readMark in the same couple of seconds reuses it (HYPE and 100KNTQ used to
 * fetch it twice a tick). Hyperliquid rate-limits by IP, and Railway's egress
 * IP is shared, so 429s came in bursts at the top of most hours. On a failed
 * read a copy up to MIDS_GRACE_MS old is still served, stamped with the time
 * it was actually read, so the vault's own staleness check still applies.
 */
const MIDS_TTL_MS = 2_000;
const MIDS_GRACE_MS = 5_000; // under the vault's 10 s maxStaleSecs, with room for a block
const midsCache = new Map<string, { mids: Record<string, string>; at: number }>();
const midsInFlight = new Map<string, Promise<{ mids: Record<string, string>; at: number }>>();

async function allMids(dex?: string): Promise<{ mids: Record<string, string>; at: number }> {
  const k = dex ?? "";
  const hit = midsCache.get(k);
  if (hit && Date.now() - hit.at < MIDS_TTL_MS) return hit;
  let p = midsInFlight.get(k);
  if (!p) {
    p = info<Record<string, string>>(dex ? { type: "allMids", dex } : { type: "allMids" })
      .then((mids) => {
        const v = { mids, at: Date.now() };
        midsCache.set(k, v);
        return v;
      })
      .finally(() => midsInFlight.delete(k));
    midsInFlight.set(k, p);
  }
  try {
    return await p;
  } catch (err) {
    if (hit && Date.now() - hit.at < MIDS_GRACE_MS) return hit;
    throw err;
  }
}

type Candle = { t: number; T: number; o: string; c: string; h: string; l: string };

/** One-minute candles over [startMs, endMs]. */
export async function candles(asset: string, startMs: number, endMs: number): Promise<Candle[]> {
  const { coin, mult } = feedOf(asset);
  const cs = await info<Candle[]>({
    type: "candleSnapshot",
    req: { coin, interval: "1m", startTime: startMs, endTime: endMs },
  }, 5000);
  if (mult === 1n) return cs;
  return cs.map((c) => ({ ...c, o: scaleStr(c.o, mult), c: scaleStr(c.c, mult), h: scaleStr(c.h, mult), l: scaleStr(c.l, mult) }));
}

/**
 * Volatility of ln(price) per √second, as a wad (1e18), from the last hour of
 * one-minute closes. This is σ in fair(UP) = Φ(ln(S/K) / (σ·√τ)).
 *
 * Floored, because a dead-quiet hour would otherwise price the next minute as
 * a certainty and hand the first mover a free option.
 */
export async function sigmaWad(asset: string): Promise<bigint> {
  const now = Date.now();
  const cs = await candles(asset, now - 65 * 60_000, now);
  const closes = cs.map((c) => Number(c.c)).filter((x) => x > 0);
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  if (rets.length < 20) throw new Error(`only ${rets.length} candles for ${asset}`);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varMin = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  const perMinute = Math.max(Math.sqrt(varMin), 0.0004); // floor: 0.04% a minute
  const perRootSecond = perMinute / Math.sqrt(60);
  return BigInt(Math.round(perRootSecond * 1e18));
}

/**
 * The OPEN of Hyperliquid's own one-minute candle for the minute starting at
 * `minuteStartMs`: the first trade of that minute. This is what a round is
 * struck at and settled on. Unlike a book mid, it is a published, permanent
 * Hyperliquid number, so anyone can check a strike or a close for exact
 * equality against `candleSnapshot` (scripts/audit.ts does).
 *
 * The candle appears with the minute's first trade, normally within a second
 * or two. Polls until it does, up to `waitMs`; null if it never does (the
 * round then voids rather than settling on something else).
 */
export async function candleOpen(asset: string, minuteStartMs: number, waitMs = 5000): Promise<Mark | null> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const cs = await candles(asset, minuteStartMs, Date.now() + 1000);
      const c = cs.find((x) => x.t === minuteStartMs);
      if (c) return { price: Number(c.o), raw: toE8(c.o), sourceMs: BigInt(Date.now()) };
    } catch {
      /* retry */
    }
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Live mark, oracle and yesterday's price, for display (24h change). */
export async function assetCtx(asset: string): Promise<{ mark: number; oracle: number; prevDay: number }> {
  const feed = feedOf(asset);
  if (feed.spot) {
    // spot pairs have no oracle price: the mark stands in for it
    const [, ctxs] = await info<[unknown, { coin: string; markPx: string; prevDayPx: string }[]]>({ type: "spotMetaAndAssetCtxs" });
    const c = ctxs.find((x) => x.coin === feed.coin);
    if (!c) throw new Error(`hyperliquid lists no spot ${feed.coin}`);
    const m = Number(scaleStr(c.markPx, feed.mult));
    return { mark: m, oracle: m, prevDay: Number(scaleStr(c.prevDayPx, feed.mult)) };
  }
  const [meta, ctxs] = await info<[{ universe: { name: string }[] }, { markPx: string; oraclePx: string; prevDayPx: string }[]]>({ type: "metaAndAssetCtxs" });
  const i = meta.universe.findIndex((u) => u.name === asset);
  if (i < 0) throw new Error(`hyperliquid lists no perp ${asset}`);
  const c = ctxs[i];
  return { mark: Number(c.markPx), oracle: Number(c.oraclePx), prevDay: Number(c.prevDayPx) };
}
