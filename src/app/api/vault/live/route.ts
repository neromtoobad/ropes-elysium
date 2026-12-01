import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isAsset } from "@/lib/book";

/**
 * POST ?asset=HYPE|BTC|ETH: someone has the deposit/withdraw ticket open. Deposits and withdrawals
 * price shares at NAV, so the vault refuses them on a mark older than 10 s;
 * while this heartbeat is fresh the keeper pushes Hyperliquid's mark every
 * few seconds. Nobody on the page, no pushes, no gas.
 */
export const dynamic = "force-dynamic";

const last = new Map<string, number>();

export async function POST(req: Request) {
  const a = new URL(req.url).searchParams.get("asset") ?? "HYPE";
  const asset = isAsset(a) ? a : "HYPE";
  if (Date.now() - (last.get(asset) ?? 0) < 10_000) return NextResponse.json({ ok: true });
  last.set(asset, Date.now());
  const at = new Date();
  const id = `vault-live:${asset}`;
  await db.heartbeat.upsert({ where: { id }, create: { id, at }, update: { at } }).catch(() => {});
  return NextResponse.json({ ok: true });
}
