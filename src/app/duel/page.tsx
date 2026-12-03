import type { Metadata } from "next";
import Duels from "../rb/Duels";

export const metadata: Metadata = {
  title: "Duels · ROPES",
  description: "Call where HYPE ends, put money on it, and send the link. One person takes the other side. Settled on Hyperliquid's price on Elysium, winner paid by the contract.",
  openGraph: { images: [{ url: "/api/og/duel/x", width: 1200, height: 630 }] },
  twitter: { card: "summary_large_image", images: ["/api/og/duel/x"] },
};

export default function Page() {
  return <Duels />;
}
