/**
 * Strategy math for "Ask the book". Pure functions, no I/O: the copilot's
 * proposals get every number they show from here, never from the model.
 *
 * Payoffs follow the book exactly (OptionsBook.sol): per option, a call pays
 * min(max(S − K, 0), K) (capped so it can be fully collateralised) and a put
 * pays max(K − S, 0). Writing either locks K of tUSDC per option.
 */

import { N } from "./options";

export interface Leg {
  seriesId: number | null; // null if that strike is not listed yet
  strike: number;
  isCall: boolean;
  dir: "buy" | "sell"; // sell with nothing held = write
  qty: number; // options
  px: number; // dollars per option this leg pays or receives
  source: "ask" | "bid" | "model"; // model = no resting order on that side: a limit order at the model price
  depth: number | null; // options resting at that price, when source is ask or bid
}

export interface StrategyMath {
  premium: number; // net dollars paid (+) or received (−) for every leg, before fees
  fees: number; // taker fees, dollars
  collateral: number; // tUSDC locked by written legs until expiry
  cashNeeded: number; // what the wallet must have: premium paid + fees + collateral − premium received
  maxProfit: number; // dollars at expiry, fees included
  maxLoss: number; // dollars at expiry, as a negative number (or 0)
  maxProfitAt: number; // a settlement price where max profit happens
  maxLossAt: number;
  breakevens: number[]; // settlement prices where P&L crosses 0
  chanceOfProfit: number; // model odds (lognormal, the vault's σ) that P&L > 0 at expiry
  curve: { s: number; pnl: number }[]; // P&L at expiry across a range around spot, for the chart
}

/** What one option of this leg pays its holder at settlement price s. */
export function intrinsic(isCall: boolean, strike: number, s: number): number {
  return isCall ? Math.min(Math.max(s - strike, 0), strike) : Math.max(strike - s, 0);
}

/** P&L of the whole strategy at expiry if it settles at s, fees included. */
export function pnlAt(legs: Leg[], s: number, takerBps: number): number {
  let v = 0;
  for (const l of legs) {
    const sign = l.dir === "buy" ? 1 : -1;
    v += sign * l.qty * (intrinsic(l.isCall, l.strike, s) - l.px);
    v -= (l.px * l.qty * takerBps) / 10_000;
  }
  return v;
}

/** Model odds that the price settles below x, for annualised sigma over `minutes`. */
export function probBelow(spot: number, x: number, minutes: number, sigma: number): number {
  if (x <= 0) return 0;
  const v = sigma * Math.sqrt(Math.max(minutes, 1e-6) / (365 * 24 * 60));
  const d2 = (Math.log(spot / x) - (v * v) / 2) / v;
  return 1 - N(d2);
}

/**
 * Exact max profit, max loss and breakevens. P&L is piecewise linear in s
 * with kinks at every K (and 2K for calls, where the cap starts), and flat
 * beyond the largest kink (every call is capped, every put is worth 0), so
 * checking the kinks and 0 is enough.
 */
export function analyse(legs: Leg[], takerBps: number, spot: number, minutes: number, sigma: number): StrategyMath {
  let premium = 0;
  let fees = 0;
  let collateral = 0;
  for (const l of legs) {
    premium += (l.dir === "buy" ? 1 : -1) * l.px * l.qty;
    fees += (l.px * l.qty * takerBps) / 10_000;
    if (l.dir === "sell") collateral += l.strike * l.qty;
  }
  const kinks = [...new Set(legs.flatMap((l) => (l.isCall ? [l.strike, 2 * l.strike] : [l.strike])))].sort((a, b) => a - b);
  // Max profit, max loss and breakevens are read up to the price where the first call hits its cap (2K, the price
  // doubling): past it, calls with different strikes cap at different levels and a spread shows a loss that needs
  // the coin to double inside the expiry. The chance of profit below still covers every price.
  const capStart = Math.min(...legs.filter((l) => l.isCall).map((l) => 2 * l.strike));
  const pts = Number.isFinite(capStart) ? [0, ...kinks.filter((k) => k <= capStart)] : [0, ...kinks, kinks[kinks.length - 1] * 1.5];
  const vals = pts.map((s) => pnlAt(legs, s, takerBps));

  let maxProfit = -Infinity, maxLoss = Infinity, maxProfitAt = spot, maxLossAt = spot;
  pts.forEach((s, i) => {
    // Prefer the point nearest spot among ties, so "max profit at" reads sensibly.
    if (vals[i] > maxProfit + 1e-9 || (Math.abs(vals[i] - maxProfit) <= 1e-9 && Math.abs(s - spot) < Math.abs(maxProfitAt - spot))) (maxProfit = vals[i]), (maxProfitAt = s);
    if (vals[i] < maxLoss - 1e-9 || (Math.abs(vals[i] - maxLoss) <= 1e-9 && Math.abs(s - spot) < Math.abs(maxLossAt - spot))) (maxLoss = vals[i]), (maxLossAt = s);
  });

  // Breakevens: sign changes between neighbouring points (linear in between).
  const crossings = (xs: number[]) => {
    const ys = xs.map((s) => pnlAt(legs, s, takerBps));
    const out: number[] = [];
    for (let i = 0; i < xs.length - 1; i++) {
      const a = ys[i], b = ys[i + 1];
      if (a === 0 && i > 0) out.push(xs[i]);
      else if ((a < 0 && b > 0) || (a > 0 && b < 0)) out.push(xs[i] + ((xs[i + 1] - xs[i]) * -a) / (b - a));
    }
    return out;
  };
  const breakevens = crossings(pts);

  // Chance of profit, over every price: walk the intervals between all crossings, add the model odds of the profitable ones.
  const allPts = [0, ...kinks, kinks[kinks.length - 1] * 1.5];
  const edges = [0, ...crossings(allPts), Infinity];
  let chance = 0;
  for (let i = 0; i < edges.length - 1; i++) {
    const lo = edges[i], hi = edges[i + 1];
    const mid = hi === Infinity ? lo + 1 + kinks[kinks.length - 1] : (lo + hi) / 2;
    if (pnlAt(legs, mid, takerBps) > 1e-9) chance += (hi === Infinity ? 1 : probBelow(spot, hi, minutes, sigma)) - probBelow(spot, lo, minutes, sigma);
  }

  // A curve for the card: ±4 standard deviations of the move, at least ±3%, always showing every strike.
  const sd = spot * sigma * Math.sqrt(Math.max(minutes, 1) / (365 * 24 * 60));
  const half = Math.max(4 * sd, spot * 0.03);
  const lo = Math.max(0, Math.min(spot - half, ...legs.map((l) => l.strike * 0.995)));
  const hi = Math.max(spot + half, ...legs.map((l) => l.strike * 1.005));
  const curve = Array.from({ length: 81 }, (_, i) => {
    const s = lo + ((hi - lo) * i) / 80;
    return { s, pnl: pnlAt(legs, s, takerBps) };
  });

  const premiumOut = legs.filter((l) => l.dir === "buy").reduce((a, l) => a + l.px * l.qty, 0);
  return {
    premium,
    fees,
    collateral,
    // Conservative: legs are signed one at a time, so premium a write receives can't be counted on to pay for another leg.
    cashNeeded: premiumOut + fees + collateral,
    maxProfit,
    maxLoss: Math.min(0, maxLoss),
    maxProfitAt,
    maxLossAt,
    breakevens,
    chanceOfProfit: Math.max(0, Math.min(1, chance)),
    curve,
  };
}
