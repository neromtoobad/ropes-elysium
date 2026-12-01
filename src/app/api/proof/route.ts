import { NextResponse } from "next/server";
import { getProof } from "@/lib/proof";

/** The book's public record for /proof: read from Elysium logs, settlements checked against Hyperliquid. Cached 20 s. */
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET() {
  try {
    return NextResponse.json(await getProof(), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
