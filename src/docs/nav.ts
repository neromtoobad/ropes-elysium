/**
 * The docs' table of contents. Each page is src/docs/<slug>.md; the first line
 * of each file is its # title, the second its one-line description.
 */
export interface DocPage {
  slug: string;
  title: string;
}
export interface DocSection {
  title: string;
  pages: DocPage[];
}

import { IS_MAINNET } from "../lib/elysium";

const ALL_NAV: DocSection[] = [
  {
    title: "Start here",
    pages: [
      { slug: "overview", title: "Overview" },
      { slug: "options-101", title: "What an option is" },
      { slug: "quickstart", title: "Quickstart" },
    ],
  },
  {
    title: "The book",
    pages: [
      { slug: "series", title: "Series & expiries" },
      { slug: "the-book", title: "The order book" },
      { slug: "collateral", title: "Collateral & payouts" },
      { slug: "settlement", title: "Settlement" },
      { slug: "backstop-vault", title: "The backstop vault" },
    ],
  },
  {
    title: "Climb",
    pages: [
      { slug: "how-a-round-works", title: "How a round works" },
      { slug: "pricing", title: "Pricing" },
      { slug: "bail", title: "BAIL" },
      { slug: "the-bell", title: "The bell & settlement" },
      { slug: "voids", title: "Voids & refunds" },
      { slug: "vault", title: "The house vault" },
      { slug: "risk-limits", title: "Risk limits" },
      { slug: "game-rules", title: "Seats, tables & stacks" },
      { slug: "wallet", title: "Wallet & bankroll" },
      { slug: "points", title: "Points, handles & invites" },
    ],
  },
  {
    title: "Trust",
    pages: [
      { slug: "price-source", title: "Price source & audit" },
      { slug: "trust-model", title: "Trust model & admin keys" },
      { slug: "threat-model", title: "Threat model" },
      { slug: "contracts", title: "Contracts & addresses" },
    ],
  },
  {
    title: "Elysium",
    pages: [
      { slug: "why-elysium", title: "Why Elysium" },
      { slug: "hypercore-precompile", title: "The HyperCore precompile" },
    ],
  },
  {
    title: "Token & roadmap",
    pages: [
      { slug: "token", title: "$ROPES" },
      { slug: "roadmap", title: "Roadmap" },
    ],
  },
  {
    title: "More",
    pages: [
      { slug: "faq", title: "FAQ" },
      { slug: "brand", title: "Brand kit" },
    ],
  },
];

/** The mainnet beta retired Climb, so its section is left out there. */
export const NAV: DocSection[] = IS_MAINNET ? ALL_NAV.filter((s) => s.title !== "Climb") : ALL_NAV;

export const PAGES = NAV.flatMap((s) => s.pages);
