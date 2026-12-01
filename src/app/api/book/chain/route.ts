import { NextResponse } from "next/server";
import { chainView } from "@/lib/bookRead";
import { db } from "@/lib/db";
import { isAsset, type Asset } from "@/lib/book";

/**
 * The live options chain. GET ?asset=HYPE|BTC|ETH (default HYPE);
 * ?expiry=<unix s> picks one expiry (default: the nearest); ?kind=5m|15m|1h|1d says which expiry the viewer is on. Also
 * tells the keeper someone is looking, so it keeps listing fresh series of
 * that asset and kind (series cost gas, so it only lists what people look at).
 */
export const dynamic = "force-dynamic";

const KINDS = new Set(["5m", "15m", "1h", "1d"]);
const beatAt = new Map<string, number>();
function beat(id: string) {
  if (Date.now() - (beatAt.get(id) ?? 0) < 20_000) return;
  beatAt.set(id, Date.now());
  const at = new Date();
  db.heartbeat.upsert({ where: { id }, create: { id, at }, update: { at } }).catch(() => {});
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const a = q.get("asset") ?? "HYPE";
  const asset: Asset = isAsset(a) ? a : "HYPE";
  beat("trade-viewer");
  beat(`trade-viewer:${asset}`);
  const kind = q.get("kind") ?? "";
  if (KINDS.has(kind)) beat(`trade-viewer:${asset}:${kind}`);
  const e = Number(q.get("expiry") ?? "");
  try {
    return NextResponse.json(await chainView(asset, Number.isFinite(e) && e > 0 ? e : undefined), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
