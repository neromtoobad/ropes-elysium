import { getAddress, isAddress } from "viem";
import { tradeOf, type Trade } from "@/lib/bookRead";
import { pnlCardImage } from "../../../pnlCardImage";

/** The PnL card image for one wallet's trade on one series (what X unfurls for /pnl/<wallet>/<id>). */
export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ wallet: string; id: string }> }) {
  const { wallet, id } = await params;
  const n = Number(id);
  const ok = isAddress(wallet) && Number.isInteger(n) && n > 0;
  let trade = ok ? await tradeOf(getAddress(wallet), n).catch(() => null) : null;
  // Local design check only: ?demo=win|loss|settled dresses the real trade up as a finished one.
  const demo = process.env.NODE_ENV !== "production" ? new URL(req.url).searchParams.get("demo") : null;
  if (trade && demo) trade = dress(trade, demo);
  return pnlCardImage(trade, ok ? wallet : "0x0000000000000000000000000000000000000000");
}

function dress(t: Trade, demo: string): Trade {
  const buy = t.avgBuy ?? 0.475;
  if (demo === "settled") return { ...t, status: "settled", netQty: 1, series: { ...t.series, settlementPrice: 66.84, payoff: 0.84, final: true }, pnl: 0.84 - buy - t.fees, pct: (0.84 - buy - t.fees) / buy };
  const sell = demo === "win" ? 0.655 : 0.31;
  const pnl = sell - buy - t.fees * 2;
  return { ...t, status: "closed", netQty: 0, sold: 1, avgSell: sell, fees: t.fees * 2, pnl, pct: pnl / buy };
}
