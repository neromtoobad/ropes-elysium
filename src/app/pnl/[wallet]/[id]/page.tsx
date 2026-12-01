import type { Metadata } from "next";
import Link from "next/link";
import { getAddress, isAddress } from "viem";
import { tradeOf, type Trade } from "@/lib/bookRead";
import { EXPLORER } from "@/lib/elysium";
import { headline } from "@/lib/pnlText";
import { Nav, Footer } from "../../../rb/Chrome";

/**
 * One trade on the options book, shared. X unfurls the link into the PnL card
 * (api/og/pnl); anyone who taps through lands one click from /trade. Every
 * number comes from the wallet's onchain fills, with a link to the last one.
 */
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ wallet: string; id: string }> };
const BASE = process.env.NEXT_PUBLIC_BASE_URL ?? "https://playropes.xyz";

async function load(p: Props["params"]) {
  const { wallet, id } = await p;
  const n = Number(id);
  if (!isAddress(wallet) || !Number.isInteger(n) || n < 1) return { wallet, id: n, trade: null as Trade | null };
  return { wallet: getAddress(wallet), id: n, trade: await tradeOf(getAddress(wallet), n).catch(() => null) };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { wallet, id, trade } = await load(params);
  if (!trade) return { title: "ROPES" };
  const title = `${headline(trade)} · ROPES`;
  const description = "An onchain options order book on Elysium. Set your own price, buy or write, every option fully backed. Settles on Hyperliquid's price.";
  const image = { url: `/api/og/pnl/${wallet}/${id}`, width: 1200, height: 630 };
  return { title, description, openGraph: { title, description, images: [image] }, twitter: { card: "summary_large_image", title, description, images: [image.url] } };
}

export default async function PnlPage({ params }: Props) {
  const { wallet, id, trade } = await load(params);
  const url = `${BASE}/pnl/${wallet}/${id}`;
  const text = trade ? `${headline(trade)} on @PlayRopes, the onchain options book on Elysium.` : "";
  const intent = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
  return (
    <div className="rb rb-pnl">
      <Nav />
      <main className="pnl-wrap">
        <div className="rb-kicker">a trade on the ROPES book</div>
        {trade ? (
          <>
            <h1>{headline(trade)}</h1>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="card" src={`/api/og/pnl/${wallet}/${id}`} alt={headline(trade)} width={1200} height={630} />
            <div className="acts">
              <a className="rb-btn big" href={intent} target="_blank" rel="noreferrer">
                Share on X
              </a>
              <Link className="rb-btn big ghost" href={trade.series.underlying && trade.series.underlying !== "HYPE" ? `/trade?asset=${trade.series.underlying}` : "/trade"}>
                Trade {trade.series.underlying ?? "HYPE"} options
              </Link>
            </div>
            <p className="rb-mono rb-faint small">
              From this wallet&apos;s onchain fills on series #{id}, fees included.{" "}
              <a className="rb-cy" href={`${EXPLORER}/tx/${trade.lastTx}`} target="_blank" rel="noreferrer">
                Last fill on the explorer
              </a>
              .
            </p>
          </>
        ) : (
          <>
            <h1>No trade found</h1>
            <p className="rb-mono rb-faint small">This wallet has no fills on that series in the last day.</p>
            <Link className="rb-btn big" href="/trade">
              Trade options
            </Link>
          </>
        )}
      </main>
      <Footer />
    </div>
  );
}
