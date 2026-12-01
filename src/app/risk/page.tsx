import type { Metadata } from "next";
import Link from "next/link";
import { Nav, Footer } from "../rb/Chrome";
import { IS_MAINNET, CASH } from "@/lib/elysium";
import { BOOK_V2 } from "@/lib/book";

export const metadata: Metadata = {
  title: "Risks · ROPES",
  description: "What can go wrong on the ROPES options book, in plain words: losing the premium, writer losses, the price feed, the contracts, the admin keys, the caps and the chain.",
};

const GH = "https://github.com/neromtoobad/ropes-elysium";

/**
 * /risk: every way a user of the book can lose money, said plainly and
 * before they trade. Linked from the beta pill in the site bar on mainnet.
 */
export default function Page() {
  const items: { h: string; p: React.ReactNode }[] = [
    {
      h: "Buying an option can lose all you paid",
      p: (
        <>
          A call pays only if the price settles above its strike; a put only if it settles below. Otherwise it expires worth nothing and the premium is gone. Short expiries
          (5 minutes, 15 minutes) move fast: most options bought there expire worthless.
        </>
      ),
    },
    {
      h: "Writing an option can lose the collateral",
      p: (
        <>
          A writer locks {CASH} equal to the strike for every option and keeps the premium. If the option settles in the money, the holder is paid from that collateral, up to all
          of it. Calls here are capped: a call pays at most its strike, so a call writer can never owe more than they locked.
        </>
      ),
    },
    {
      h: "The vaults can lose money",
      p: (
        <>
          A backstop vault sells and buys options around a model price so there is always a quote. It does not hedge yet. A sharp move against its positions lowers its value,
          and with it every depositor&apos;s share. Withdrawals are paid from idle cash: money behind open options comes back as they expire.
        </>
      ),
    },
    {
      h: "The settlement price",
      p: (
        <>
          Each expiry settles at the open of Hyperliquid&apos;s 1-minute candle that starts at expiry. Until Elysium&apos;s HyperCore precompile is live, our keeper posts that
          price onchain. It becomes final after 10 minutes{BOOK_V2 ? ", may move at most 20% from the keeper's previous post, and can be disputed by a guardian inside the window" : ""}.
          Every price is checked against Hyperliquid in public on <Link className="rb-cy" href="/proof">/proof</Link>. A wrong post is still possible: that is what the window
          and the checks are for. Once the precompile is live the contract reads the price itself.
        </>
      ),
    },
    {
      h: "Smart contract bugs",
      p: (
        <>
          The contracts are verified and open source, with{" "}
          <a className="rb-cy" href={`${GH}/blob/main/contracts/TEST-REPORT.md`} target="_blank" rel="noreferrer">
            156 tests and an invariant run
          </a>
          . They have not been audited by an outside firm yet. A bug could lock or lose funds. {IS_MAINNET ? "That is why the beta is capped." : ""}
        </>
      ),
    },
    {
      h: "What the team can still do",
      p: BOOK_V2 ? (
        <>
          A guardian can pause new trades at once; exits keep working. Every other owner action (caps, fees, listings, vault limits, unpausing) waits in a public timelock first, so
          you see it coming. Nobody can move funds out of the book: no such function exists. The full list, read live from the contracts, is on{" "}
          <Link className="rb-cy" href="/proof">
            /proof
          </Link>
          .
        </>
      ) : (
        <>
          On testnet the owner wallet can pause the book and change fees, listings and vault limits at once. Nobody can move funds out of the book: no such function exists.
        </>
      ),
    },
    ...(IS_MAINNET
      ? [
          {
            h: "The beta is capped",
            p: (
              <>
                The whole book, each series and each wallet have a limit (shown on <Link className="rb-cy" href="/proof">/proof</Link>). At a limit, new money waits; closing,
                cancelling, settling and redeeming always work.
              </>
            ),
          },
          {
            h: "USDC and the chain",
            p: (
              <>
                Collateral is USDC on Elysium, Kinetiq&apos;s Hyperliquid L2, which went live on 9 Nov 2026. ROPES does not issue USDC or run the chain. If either fails or
                halts, positions on the book can be stuck until it recovers. Look-alike tokens named USDC exist on Elysium: the book only takes the one listed on /proof.
              </>
            ),
          },
        ]
      : [
          {
            h: "Testnet money has no value",
            p: <>tUSDC is a free test token. Nothing you win or lose here is worth anything, and testnet balances may be reset.</>,
          },
        ]),
    {
      h: "Nobody here gives advice",
      p: (
        <>
          ROPES is software, not a broker. Nothing on this site is advice or a promise of returns. Check that trading options is allowed where you live, and only use money you
          can afford to lose.
        </>
      ),
    },
  ];

  return (
    <div className="rb rb-vault rb-proof">
      <Nav />
      <main className="vwrap">
        <section className="lede">
          <div className="rb-kicker">risks · {IS_MAINNET ? "mainnet beta, real USDC" : "testnet"}</div>
          <h1>What can go wrong.</h1>
          <p className="rb-mute">Read this before you trade. Each point is one way to lose money on the book, and what is in place about it.</p>
        </section>
        <section className="rb-panel box">
          <ol className="risks">
            {items.map((x) => (
              <li key={x.h}>
                <b>{x.h}</b>
                <p className="rb-mute">{x.p}</p>
              </li>
            ))}
          </ol>
        </section>
      </main>
      <Footer />
    </div>
  );
}
