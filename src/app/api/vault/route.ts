import { NextResponse } from "next/server";
import { getAddress, isAddress } from "viem";
import { vaultView, vaultWallet } from "@/lib/bookRead";

/** GET /api/vault[?wallet=0x…]: the backstop vault's NAV, risk, quotes and recent flows; with a wallet, its stake. */
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const w = new URL(req.url).searchParams.get("wallet");
  try {
    const [vault, mine] = await Promise.all([vaultView(), w && isAddress(w) ? vaultWallet(getAddress(w)) : Promise.resolve(null)]);
    return NextResponse.json({ vault, mine }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
