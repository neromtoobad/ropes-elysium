import { NextResponse } from "next/server";
import { isAddress, getAddress } from "viem";
import { portfolio } from "@/lib/bookRead";

/** A wallet's option positions, resting orders and unclaimed tUSDC. */
export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ wallet: string }> }) {
  const w = (await ctx.params).wallet;
  if (!isAddress(w)) return NextResponse.json({ error: "bad address" }, { status: 400 });
  try {
    return NextResponse.json(await portfolio(getAddress(w)), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
