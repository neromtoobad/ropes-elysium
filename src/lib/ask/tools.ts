/**
 * The tools "Ask the book" can call. Each reads the live onchain book or
 * Hyperliquid, or runs the strategy math in code: the model chooses the trade,
 * it never computes a price, a payoff or a probability itself.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { Address } from "viem";
import { chainView, portfolio, history } from "@/lib/bookRead";
import { assetCtx, sigmaWad } from "@/lib/hyperliquid";
import { KINDS, kindOf, isAsset, ASSET_SYMS, strikeGrid, targetExpiries, toTick, USDC, type Asset, type Kind, type SeriesQuote } from "@/lib/book";
import { quote } from "@/lib/options";
import { analyse, type Leg, type StrategyMath } from "@/lib/strategy";
import { db } from "@/lib/db";

/* ------------------------------------------------------------ market data */

const marks = new Map<Asset, { at: number; spot: number; prevDay: number }>();
const sigmas = new Map<Asset, { at: number; sigma: number }>();

/** Hyperliquid mark (2 s cache) and the vault's annualised σ (10 min cache), the same numbers /trade shows. */
export async function market(asset: Asset) {
  let m = marks.get(asset);
  if (!m || Date.now() - m.at > 2_000) {
    const c = await assetCtx(asset);
    marks.set(asset, (m = { at: Date.now(), spot: c.mark, prevDay: c.prevDay }));
  }
  let s = sigmas.get(asset);
  if (!s || Date.now() - s.at > 600_000) {
    const perRootSecond = Number(await sigmaWad(asset)) / 1e18;
    sigmas.set(asset, (s = { at: Date.now(), sigma: perRootSecond * Math.sqrt(365 * 86_400) }));
  }
  return { spot: m.spot, change24h: m.prevDay ? (m.spot - m.prevDay) / m.prevDay : 0, sigma: s.sigma };
}

const beatAt = new Map<string, number>();
/** Ask the keeper to list (and the vault to quote) this asset and expiry, the same way an open /trade tab does. */
function beat(asset: Asset, kind: Kind) {
  for (const id of ["trade-viewer", `trade-viewer:${asset}`, `trade-viewer:${asset}:${kind}`]) {
    if (Date.now() - (beatAt.get(id) ?? 0) < 20_000) continue;
    beatAt.set(id, Date.now());
    const at = new Date();
    db.heartbeat.upsert({ where: { id }, create: { id, at }, update: { at } }).catch(() => {});
  }
}

const aligned = (kind: Kind, e: number) => (e - (kind === "1d" ? 8 * 3600 : 0)) % kindOf(kind).periodSec === 0;

/** Model value of the book's capped call (min(max(S−K,0),K)) and of the put. */
function model(spot: number, strike: number, minutes: number, sigma: number) {
  const q = quote(spot, strike, minutes, sigma);
  const cap = quote(spot, 2 * strike, minutes, sigma).call;
  return { call: Math.max(0, q.call - cap), put: Math.max(0, q.put), above: q.above };
}

export interface ChainRead {
  asset: Asset;
  kind: Kind;
  expiry: number; // unix s
  minutes: number;
  listed: boolean;
  spot: number;
  sigma: number;
  takerBps: number;
  minQty: number;
  rows: { strike: number; above: number; call: Side; put: Side }[];
}
interface Side { seriesId: number | null; bid: number | null; bidQty: number | null; ask: number | null; askQty: number | null; model: number }

/** The nearest expiry of `kind` with over a minute left, with every strike: live bids and asks where listed, the model everywhere. */
export async function readChain(asset: Asset, kind: Kind, want?: number): Promise<ChainRead> {
  beat(asset, kind);
  const [mk, first] = await Promise.all([market(asset), chainView(asset)]);
  const now = Math.floor(Date.now() / 1000);
  // `want` pins the expiry an earlier read in the same answer used, so the card is priced on the expiry the model read.
  const pinned = want && want - now > 60 && aligned(kind, want) ? want : null;
  const listedExp = pinned
    ? (first.expiries.some((e) => e.expiry === pinned) ? pinned : null)
    : (first.expiries.find((e) => aligned(kind, e.expiry) && e.expiry - now > 60)?.expiry ?? null);
  const v = listedExp && listedExp !== first.expiry ? await chainView(asset, listedExp) : first;
  const expiry = pinned ?? listedExp ?? targetExpiries(kind, now).find((e) => e - now > 60) ?? targetExpiries(kind, now)[0];
  const minutes = Math.max(expiry - now, 1) / 60;
  const series: SeriesQuote[] = listedExp ? v.series : [];
  const strikes = series.length ? [...new Set(series.map((s) => s.strike))] : strikeGrid(kind, mk.spot, asset);
  const side = (s: SeriesQuote | undefined, m: number): Side => ({
    seriesId: s?.id ?? null,
    bid: s?.bid?.px ?? null,
    bidQty: s?.bid?.qty ?? null,
    ask: s?.ask?.px ?? null,
    askQty: s?.ask?.qty ?? null,
    model: m,
  });
  const rows = strikes
    .sort((a, b) => a - b)
    .map((k) => {
      const m = model(mk.spot, k, minutes, mk.sigma);
      return {
        strike: k,
        above: m.above,
        call: side(series.find((s) => s.strike === k && s.isCall), m.call),
        put: side(series.find((s) => s.strike === k && !s.isCall), m.put),
      };
    });
  return { asset, kind, expiry, minutes, listed: series.length > 0, spot: mk.spot, sigma: mk.sigma, takerBps: v.fees.taker, minQty: v.fees.minQty || 0.1, rows };
}

/* ------------------------------------------------------------ proposals */

export interface Proposal {
  id: string;
  name: string;
  view: string;
  asset: Asset;
  kind: Kind;
  expiry: number;
  spot: number;
  sigma: number;
  minutes: number;
  takerBps: number;
  listed: boolean;
  legs: Leg[];
  math: StrategyMath;
  at: number;
}

interface LegIn { strike: number; type: "call" | "put"; side: "buy" | "sell"; qty: number }

/** Price a strategy on the live book: each leg at the ask (buy) or bid (sell), or a limit at the model price where nobody quotes. */
export async function priceStrategy(input: { asset: Asset; kind: Kind; name: string; view: string; legs: LegIn[] }, want?: number): Promise<Proposal> {
  const c = await readChain(input.asset, input.kind, want);
  if (!input.legs.length || input.legs.length > 4) throw new Error("Use 1 to 4 legs.");
  const legs: Leg[] = input.legs.map((l) => {
    const row = c.rows.find((r) => Math.abs(r.strike - l.strike) < 1e-6);
    if (!row) throw new Error(`No ${l.strike} strike on the ${input.asset} ${input.kind} expiry. Strikes: ${c.rows.map((r) => r.strike).join(", ")}.`);
    if (!(l.qty >= c.minQty)) throw new Error(`Each leg needs at least ${c.minQty} options.`);
    if (Math.abs(l.qty * 100 - Math.round(l.qty * 100)) > 1e-6) throw new Error("Sizes go in steps of 0.01 options.");
    if (l.qty > 1000) throw new Error("Keep each leg at 1000 options or fewer.");
    const s = l.type === "call" ? row.call : row.put;
    const live = l.side === "buy" ? s.ask : s.bid;
    const liveQty = l.side === "buy" ? s.askQty : s.bidQty;
    // No resting order on that side: a limit at the model price, on the tick, rounded against us.
    const modelPx = Number(toTick(Math.max(s.model, 0.001), l.side === "buy" ? "up" : "down")) / USDC;
    return {
      seriesId: s.seriesId,
      strike: row.strike,
      isCall: l.type === "call",
      dir: l.side,
      qty: Math.round(l.qty * 100) / 100,
      px: live ?? modelPx,
      source: live !== null ? (l.side === "buy" ? "ask" : "bid") : "model",
      depth: live !== null ? liveQty : null,
    };
  });
  const math = analyse(legs, c.takerBps, c.spot, c.minutes, c.sigma);
  return {
    id: Math.random().toString(36).slice(2, 10),
    name: input.name.slice(0, 80),
    view: input.view.slice(0, 200),
    asset: c.asset,
    kind: c.kind,
    expiry: c.expiry,
    spot: c.spot,
    sigma: c.sigma,
    minutes: c.minutes,
    takerBps: c.takerBps,
    listed: c.listed && legs.every((l) => l.seriesId !== null),
    legs,
    math,
    at: Date.now(),
  };
}

/* ------------------------------------------------------------ tool table */

const r = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const utc = (s: number) => new Date(s * 1000).toISOString().slice(11, 16) + " UTC";

const ASSET = { type: "string", enum: ASSET_SYMS, description: "Underlying." } as const;
const KIND = { type: "string", enum: ["5m", "15m", "1h", "1d"], description: "Expiry: the nearest 5-minute, 15-minute, 1-hour or daily (08:00 UTC) expiry with over a minute left." } as const;

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "read_market",
    description:
      "Live Hyperliquid price, 24h change and the vault's annualised volatility for one asset, plus when each expiry (5m, 15m, 1h, 1d) settles and how many minutes are left. Read this first when the user's view is about price levels or moves.",
    input_schema: { type: "object", properties: { asset: ASSET }, required: ["asset"], additionalProperties: false },
    strict: true,
  },
  {
    name: "read_chain",
    description:
      "The options chain for one asset and expiry: every strike with the live best bid and ask (dollars per option, and how many options rest there) for its call and put, the model value, and the model's chance the price settles above the strike. null bid/ask = nobody is quoting that side.",
    input_schema: { type: "object", properties: { asset: ASSET, kind: KIND }, required: ["asset", "kind"], additionalProperties: false },
    strict: true,
  },
  {
    name: "price_strategy",
    description:
      "Price a 1-4 leg strategy on the live book and show it to the user as a trade card they can load into the ticket. Returns the exact cost, collateral, max profit, max loss, breakevens and the model's chance of profit, all computed in code. Always call this before proposing a trade; propose only what it returns. Strikes must come from read_chain.",
    input_schema: {
      type: "object",
      properties: {
        asset: ASSET,
        kind: KIND,
        name: { type: "string", description: "Short name, e.g. 'BTC 96,000/97,000 call spread'." },
        view: { type: "string", description: "The user's view in one plain sentence, e.g. 'BTC ends this hour above 96,000 but under 97,000'." },
        legs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              strike: { type: "number", description: "A strike from read_chain, in dollars." },
              type: { type: "string", enum: ["call", "put"] },
              side: { type: "string", enum: ["buy", "sell"], description: "sell = write (locks the strike in tUSDC per option until expiry)." },
              qty: { type: "number", description: "Options. One option is one coin (100 KNTQ for 100KNTQ). At least 0.1, in steps of 0.01." },
            },
            required: ["strike", "type", "side", "qty"],
            additionalProperties: false,
          },
        },
      },
      required: ["asset", "kind", "name", "view", "legs"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "read_wallet",
    description:
      "The connected wallet's open positions (with live value), resting orders, and its trades from about the last day (entry prices, settlement price, profit or loss). Use it to explain a position or a result. Fails if no wallet is connected.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
];

/** Plain-language trace lines for the UI. */
export function stepLabel(name: string, input: Record<string, unknown>): string {
  if (name === "read_market") return `Read the ${input.asset} price and expiries`;
  if (name === "read_chain") return `Read the ${input.asset} ${input.kind} chain`;
  if (name === "price_strategy") return `Priced ${String(input.name ?? "a strategy")} on the book`;
  if (name === "read_wallet") return "Read your positions and trades";
  return name;
}

export interface ToolCtx {
  wallet: Address | null;
  /** Expiry each read_chain used, by "asset:kind", so pricing in the same answer stays on it. */
  expiries: Map<string, number>;
  onProposal: (p: Proposal) => void;
}

/** Run one tool. Returns compact JSON for the model, plus a short summary for the trace. */
export async function runTool(name: string, raw: unknown, ctx: ToolCtx): Promise<{ content: string; summary: string }> {
  const input = (raw ?? {}) as Record<string, unknown>;
  const asset = input.asset as Asset;
  const kind = input.kind as Kind;
  if ("asset" in input && !isAsset(asset)) throw new Error(`asset must be ${ASSET_SYMS.join(", ")}`);
  if ("kind" in input && !KINDS.some((k) => k.id === kind)) throw new Error("kind must be 5m, 15m, 1h or 1d");

  if (name === "read_market") {
    const m = await market(asset);
    const now = Math.floor(Date.now() / 1000);
    const expiries = KINDS.map((k) => {
      const e = targetExpiries(k.id, now).find((x) => x - now > 60) ?? targetExpiries(k.id, now)[0];
      return { kind: k.id, settles: utc(e), minutes_left: r((e - now) / 60, 1) };
    });
    const out = { asset, spot: r(m.spot, 4), change_24h_pct: r(m.change24h * 100, 2), sigma_annual_pct: r(m.sigma * 100, 1), now: utc(now), expiries };
    return { content: JSON.stringify(out), summary: `${asset} $${out.spot.toLocaleString("en-US")}, σ ${out.sigma_annual_pct}%` };
  }

  if (name === "read_chain") {
    const c = await readChain(asset, kind, ctx.expiries.get(`${asset}:${kind}`));
    ctx.expiries.set(`${asset}:${kind}`, c.expiry);
    const side = (s: Side) => ({ bid: s.bid, bid_qty: s.bidQty, ask: s.ask, ask_qty: s.askQty, model: r(s.model, 4) });
    const out = {
      asset,
      kind,
      settles: utc(c.expiry),
      minutes_left: r(c.minutes, 1),
      listed: c.listed,
      spot: r(c.spot, 4),
      taker_fee_bps: c.takerBps,
      min_qty: c.minQty,
      strikes: c.rows.map((row) => ({ strike: row.strike, chance_above: r(row.above, 3), call: side(row.call), put: side(row.put) })),
      note: c.listed ? undefined : "Not listed onchain yet: the keeper is listing it now (a few seconds). Prices shown are the model only.",
    };
    return { content: JSON.stringify(out), summary: `${c.rows.length} strikes, settles ${utc(c.expiry)}${c.listed ? "" : " (listing)"}` };
  }

  if (name === "price_strategy") {
    const p = await priceStrategy({ asset, kind, name: String(input.name ?? ""), view: String(input.view ?? ""), legs: (input.legs ?? []) as LegIn[] }, ctx.expiries.get(`${asset}:${kind}`));
    ctx.expiries.set(`${asset}:${kind}`, p.expiry);
    ctx.onProposal(p);
    const m = p.math;
    const out = {
      shown_to_user_as_card: true,
      name: p.name,
      settles: utc(p.expiry),
      minutes_left: r(p.minutes, 1),
      legs: p.legs.map((l) => ({ strike: l.strike, type: l.isCall ? "call" : "put", side: l.dir, qty: l.qty, price: l.px, priced_from: l.source, resting_qty: l.depth })),
      net_premium: r(m.premium, 2),
      fees: r(m.fees, 2),
      collateral_locked: r(m.collateral, 2),
      cash_needed: r(m.cashNeeded, 2),
      max_profit: r(m.maxProfit, 2),
      max_loss: r(m.maxLoss, 2),
      breakevens: m.breakevens.map((b) => r(b, 2)),
      chance_of_profit_pct: r(m.chanceOfProfit * 100, 1),
      all_listed: p.listed,
    };
    return { content: JSON.stringify(out), summary: `max profit $${out.max_profit}, max loss $${out.max_loss}, ${out.chance_of_profit_pct}% model chance` };
  }

  if (name === "read_wallet") {
    if (!ctx.wallet) throw new Error("No wallet connected. Ask the user to connect one on /trade.");
    const [p, h] = await Promise.all([portfolio(ctx.wallet), history(ctx.wallet)]);
    const desc = (s: { underlying: string; strike: number; isCall: boolean; expiry: number }) => `${s.underlying} ${s.strike} ${s.isCall ? "call" : "put"} settling ${new Date(s.expiry * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const now = Date.now() / 1000;
    const positions = await Promise.all(
      p.positions.slice(0, 12).map(async (x) => {
        // Unsettled and still running: value it at the model, on the live price.
        let modelValue: number | null = null;
        if (x.payoff === null && x.expiry > now) {
          const m = await market(x.underlying).catch(() => null);
          if (m) {
            const v = model(m.spot, x.strike, (x.expiry - now) / 60, m.sigma);
            modelValue = r((x.long - x.short) * (x.isCall ? v.call : v.put), 2);
          }
        }
        return { series: desc(x), long: x.long, short: x.short, settled_value: x.value === null ? null : r(x.value, 2), model_value_now: modelValue, settlement_price: x.settlementPrice };
      }),
    );
    const out = {
      positions,
      open_orders: p.orders.slice(0, 12).map((o) => ({ series: desc(o.series), side: o.isBuy ? "buy" : "sell", price: o.px, qty: o.qty, filled: o.filled })),
      unclaimed_tusdc: r(p.unclaimed, 2),
      recent_trades: h.slice(0, 10).map((t) => ({
        series: desc(t.series),
        side: t.side,
        bought: t.bought,
        avg_buy: t.avgBuy === null ? null : r(t.avgBuy, 4),
        sold: t.sold,
        avg_sell: t.avgSell === null ? null : r(t.avgSell, 4),
        fees: r(t.fees, 2),
        still_held: t.netQty,
        status: t.status,
        settlement_price: t.series.settlementPrice,
        payoff_per_option: t.series.payoff,
        pnl: t.pnl === null ? null : r(t.pnl, 2),
      })),
    };
    return { content: JSON.stringify(out), summary: `${out.positions.length} positions, ${out.recent_trades.length} recent trades` };
  }

  throw new Error(`Unknown tool ${name}`);
}
