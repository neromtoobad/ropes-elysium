import { NextResponse } from "next/server";
import { db } from "@/lib/db";

/**
 * POST: someone has the deposit/withdraw ticket open. Deposits and withdrawals
 * price shares at NAV, so the vault refuses them on a mark older than 10 s;
 * while this heartbeat is fresh the keeper pushes Hyperliquid's mark every
 * few seconds. Nobody on the page, no pushes, no gas.
 */
export const dynamic = "force-dynamic";

let last = 0;

export async function POST() {
  if (Date.now() - last < 10_000) return NextResponse.json({ ok: true });
  last = Date.now();
  const at = new Date();
  await db.heartbeat.upsert({ where: { id: "vault-live" }, create: { id: "vault-live", at }, update: { at } }).catch(() => {});
  return NextResponse.json({ ok: true });
}
