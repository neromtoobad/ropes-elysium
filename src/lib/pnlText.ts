import type { Trade } from "./bookRead";

/** One line for a trade: "+$1.24 (+38.2%) on a HYPE 66.00 call". Browser-safe. */
export function headline(t: Pick<Trade, "pnl" | "pct" | "side" | "series">): string {
  const opt = `HYPE ${t.series.strike.toFixed(2)} ${t.series.isCall ? "call" : "put"}`;
  if (t.pnl === null) return `${t.side === "long" ? "Long" : "Wrote"} a ${opt}`;
  const sign = t.pnl >= 0 ? "+" : "−";
  const pct = t.pct !== null ? ` (${sign}${Math.abs(t.pct * 100).toFixed(1)}%)` : "";
  return `${sign}$${Math.abs(t.pnl).toFixed(2)}${pct} on a ${opt}`;
}
