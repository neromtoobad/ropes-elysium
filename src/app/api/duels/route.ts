import { NextResponse } from "next/server";
import { ASSETS, DUELS_ON } from "@/lib/book";
import { readDuel, recentDuels, duelSettings } from "@/lib/duelRead";

/**
 * Duels for the pages, read from Elysium and shared by every viewer for a few
 * seconds, so a busy duel page doesn't hammer the public RPC.
 *   GET /api/duels          settings + the newest 40 duels
 *   GET /api/duels?id=12    one duel
 */
export const dynamic = "force-dynamic";

const cache = new Map<string, { at: number; body: unknown }>();
const TTL = 4000;

async function cached(key: string, ttl: number, fn: () => Promise<unknown>) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.body;
  try {
    const body = await fn();
    cache.set(key, { at: Date.now(), body });
    return body;
  } catch (err) {
    if (hit) return hit.body; // serve the last good read while the RPC is busy
    throw err;
  }
}

export async function GET(req: Request) {
  if (!DUELS_ON) return NextResponse.json({ on: false });
  const id = new URL(req.url).searchParams.get("id");
  try {
    if (id !== null) {
      const n = Number(id);
      return NextResponse.json({ on: true, duel: await cached(`d${n}`, TTL, () => readDuel(n)) });
    }
    const [settings, recent] = await Promise.all([
      cached("settings", 60_000, () => duelSettings(ASSETS)),
      cached("recent", TTL * 2, () => recentDuels(40)),
    ]);
    return NextResponse.json({ on: true, settings, recent });
  } catch (err) {
    return NextResponse.json({ error: String(err).slice(0, 200) }, { status: 502 });
  }
}
