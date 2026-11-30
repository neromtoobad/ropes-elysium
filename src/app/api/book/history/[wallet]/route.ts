import { NextResponse } from "next/server";
import { getAddress, isAddress } from "viem";
import { history } from "@/lib/bookRead";

/** A wallet's trades on the book in roughly the last day, with PnL from its fills. */
export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ wallet: string }> }) {
  const w = (await ctx.params).wallet;
  if (!isAddress(w)) return NextResponse.json({ error: "bad address" }, { status: 400 });
  try {
    return NextResponse.json({ trades: await history(getAddress(w)) }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
