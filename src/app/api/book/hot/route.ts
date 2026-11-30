import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isLiveSeries } from "@/lib/bookRead";

/**
 * POST { id }: a trader has this series open in the ticket. The backstop vault
 * quotes on demand (a requote costs ~0.7M gas, so it does not quote every
 * series on a timer): the keeper requotes hot series when the mark moves or
 * every couple of minutes, and pulls the quotes once nobody is looking.
 */
export const dynamic = "force-dynamic";

const last = new Map<number, number>();

export async function POST(req: Request) {
  const { id } = await req.json().catch(() => ({}));
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return NextResponse.json({ error: "bad series id" }, { status: 400 });
  if (Date.now() - (last.get(n) ?? 0) < 15_000) return NextResponse.json({ ok: true });
  if (!(await isLiveSeries(n).catch(() => false))) return NextResponse.json({ error: "series not live" }, { status: 404 });
  last.set(n, Date.now());
  const at = new Date();
  await db.heartbeat.upsert({ where: { id: `bq:${n}` }, create: { id: `bq:${n}`, at }, update: { at } }).catch(() => {});
  return NextResponse.json({ ok: true });
}
