import { NextResponse } from "next/server";
import { getAddress, isAddress } from "viem";
import { vaultView, vaultWallet } from "@/lib/bookRead";
import { isAsset } from "@/lib/book";

/** GET /api/vault?asset=HYPE|BTC|ETH[&wallet=0x…]: that asset's backstop vault's NAV, risk, quotes and recent flows; with a wallet, its stake. */
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const w = q.get("wallet");
  const a = q.get("asset") ?? "HYPE";
  const asset = isAsset(a) ? a : "HYPE";
  try {
    const [vault, mine] = await Promise.all([vaultView(asset), w && isAddress(w) ? vaultWallet(asset, getAddress(w)) : Promise.resolve(null)]);
    return NextResponse.json({ vault, mine }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
