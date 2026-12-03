import { readDuel } from "@/lib/duelRead";
import { duelCardImage } from "../../duelCardImage";

/** The duel card image (what X unfurls for /d/<id>). */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return duelCardImage(await readDuel(Number(id)));
}
