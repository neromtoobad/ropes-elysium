import type { Metadata } from "next";
import { readDuel, callText, usd, shortAddr } from "@/lib/duelRead";
import DuelPage from "../../rb/DuelPage";

/** One duel, shared. X unfurls the link into the duel card (api/og/duel). */
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const d = await readDuel(Number(id));
  if (!d) return { title: "Duels · ROPES" };
  const title = `${shortAddr(d.maker)}: ${callText(d)} · ROPES`;
  const description = `${usd(d.makerStake)} against ${usd(d.takerStake)}, one against one, settled on Hyperliquid's price on Elysium. Take the other side.`;
  const image = { url: `/api/og/duel/${d.id}`, width: 1200, height: 630 };
  return { title, description, openGraph: { title, description, images: [image] }, twitter: { card: "summary_large_image", title, description, images: [image.url] } };
}

export default async function Page({ params }: Props) {
  const { id } = await params;
  return <DuelPage id={Number(id)} />;
}
