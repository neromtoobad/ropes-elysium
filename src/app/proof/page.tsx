import type { Metadata } from "next";
import Proof from "../rb/Proof";

export const metadata: Metadata = {
  title: "Proof · ROPES",
  description: "The ROPES options book's public record: every fill, settlement and vault deposit read from Elysium, each settlement checked against Hyperliquid's candle, every number linked to its transaction.",
};

export default function Page() {
  return <Proof />;
}
