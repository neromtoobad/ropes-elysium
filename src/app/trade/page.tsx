import type { Metadata } from "next";
import Trade from "../rb/Trade";
import { IS_MAINNET } from "@/lib/elysium";

export const metadata: Metadata = {
  title: "Trade options · ROPES",
  description: IS_MAINNET ? "Calls and puts on HYPE and KNTQ, from five minutes to a day, on a live onchain order book on Elysium. Set your own price, buy or write, every option fully backed." : "Calls and puts on HYPE, BTC and ETH, from five minutes to a day, on a live onchain order book on Elysium. Set your own price, buy or write, every option fully backed.",
};

export default function Page() {
  return <Trade />;
}
