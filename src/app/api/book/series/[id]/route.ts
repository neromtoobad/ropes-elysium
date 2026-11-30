import { NextResponse } from "next/server";
import { seriesView } from "@/lib/bookRead";

/** One series: 10-level book, the vault's model price, the last fills. */
export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const id = Number((await ctx.params).id);
  if (!Number.isInteger(id) || id < 1) return NextResponse.json({ error: "bad series id" }, { status: 400 });
  try {
    const v = await seriesView(id);
    if (!v) return NextResponse.json({ error: "no such series" }, { status: 404 });
    return NextResponse.json(v, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: String((err as Error).message ?? err).slice(0, 200) }, { status: 502 });
  }
}
