import type { Metadata } from "next";
import Vault from "../rb/Vault";

export const metadata: Metadata = {
  title: "Backstop vault · ROPES",
  description: "Deposit test tUSDC into the vault that quotes the ROPES options book. It earns the spread and takes the other side of trades. Every option it writes is fully backed.",
};

export default function Page() {
  return <Vault />;
}
