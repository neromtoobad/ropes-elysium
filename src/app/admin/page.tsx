import type { Metadata } from "next";
import Admin from "./Admin";

export const metadata: Metadata = {
  title: "Owner actions · ROPES",
  description: "Queue and run the book's owner actions through the 48-hour timelock.",
  robots: { index: false, follow: false },
};

export default function Page() {
  return <Admin />;
}
