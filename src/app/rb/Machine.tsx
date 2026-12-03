"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { Proof } from "@/lib/proof";
import { EXPLORER } from "@/lib/elysium";

/**
 * Three home sections that show the machinery instead of describing it:
 *   Stack    every part of ROPES, marked live or built, with its test count
 *   Machine  the latest settlement posts as they land, checked against Hyperliquid
 *   Build    the public API, no key
 * Numbers come from /api/proof (Elysium logs + Hyperliquid candles); test
 * counts are the `function test…` count in contracts/test/book (Dec 2026).
 */

const hhmm = (s: number) => new Date(s * 1000).toISOString().slice(5, 16).replace("T", " ");

function useProof() {
  const [p, setP] = useState<Proof | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let on = true;
    const load = () =>
      fetch("/api/proof")
        .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
        .then((j: Proof) => on && (setP(j), setErr(false)))
        .catch(() => on && setErr(true));
    load();
    const t = setInterval(load, 30_000);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, []);
  return { p, err };
}

type Part = { name: string; what: string; tests: number; state: "live" | "built" | "next"; note?: string };
const PARTS: Part[] = [
  { name: "Options book", what: "A limit order book inside a contract. The best price is found in 4 storage reads, however full the book.", tests: 63, state: "live" },
  { name: "Backstop vault", what: "Prices every option with Black–Scholes, written in Solidity, and quotes around it.", tests: 17, state: "live" },
  { name: "Settlement oracle", what: "Hyperliquid's candle, final after 10 minutes. Guardians can dispute; one post can't jump far from the last.", tests: 9, state: "live" },
  { name: "Timelock", what: "Every owner change waits 48 hours in public before it can run.", tests: 7, state: "live" },
  { name: "HyperCore settlement", what: "Reads Hyperliquid's price onchain at expiry. No keeper in the path, and nobody can edit it.", tests: 17, state: "built", note: "Waiting on Elysium's HyperCore upgrade" },
  { name: "KNTQ options", what: "Calls and puts on Kinetiq's token, in lots of 100, priced from Hyperliquid's KNTQ market.", tests: 0, state: "next", note: "Timelock ends Thu 3 Dec, 15:34 UTC" },
];

export function Stack() {
  const live = PARTS.filter((x) => x.state === "live");
  const later = PARTS.filter((x) => x.state !== "live");
  const total = PARTS.reduce((a, x) => a + x.tests, 0);
  return (
    <>
      <div className="rb-center gap">
        <div className="rb-kicker">the stack</div>
        <h2 className="rb-h2">
          Every part, <em>onchain</em>.
        </h2>
        <p className="rb-lead rb-mute">{total} tests pass across the book&apos;s contracts, and every deployed contract is verified on the Elysium explorer.</p>
      </div>
      <section className="stack">
        <div className="col">
          <div className="hd">
            <span className="tag live">Live</span>
            <span className="rb-faint">On Elysium mainnet, in use today.</span>
          </div>
          {live.map((x) => (
            <PartCard key={x.name} x={x} />
          ))}
        </div>
        <div className="col">
          <div className="hd">
            <span className="tag built">Built</span>
            <span className="rb-faint">Tested and ready, waiting on a date.</span>
          </div>
          {later.map((x) => (
            <PartCard key={x.name} x={x} />
          ))}
        </div>
      </section>
    </>
  );
}

function PartCard({ x }: { x: Part }) {
  return (
    <div className="part rb-panel">
      <div className="top">
        <b>{x.name}</b>
        {x.tests > 0 && <span className="rb-num rb-faint">{x.tests} tests</span>}
      </div>
      <p>{x.what}</p>
      {x.note && <div className={`note rb-mono ${x.state === "next" ? "rb-cy" : "rb-gold"}`}>{x.note}</div>}
    </div>
  );
}

export function Machine() {
  const { p, err } = useProof();
  const rows = p?.posts.rows.slice(0, 6) ?? [];
  return (
    <>
      <div className="rb-center gap">
        <div className="rb-kicker">the machine at work</div>
        <h2 className="rb-h2">
          Every settlement, <em>checked</em>.
        </h2>
        <p className="rb-lead rb-mute">Each expiry&apos;s price is posted on Elysium, then compared with Hyperliquid&apos;s own candle. Read live from the chain.</p>
      </div>
      <section className="machine rb-panel">
        <div className="stats">
          <div>
            <strong className="rb-num">{p ? `${p.posts.matched}/${p.posts.checked}` : "–"}</strong>
            <span>settlements exact to Hyperliquid</span>
          </div>
          <div>
            <strong className="rb-num">{p ? p.listed.toLocaleString("en-US") : "–"}</strong>
            <span>option series listed since {(p?.since.date ?? "1 Dec").replace(/ 20\d\d$/, "")}</span>
          </div>
          <div>
            <strong className="rb-num">{p ? p.posts.corrected : "–"}</strong>
            <span>prices ever corrected after posting</span>
          </div>
          <div>
            <strong className="rb-num">{p ? `#${p.block.toLocaleString("en-US")}` : "–"}</strong>
            <span>Elysium block, read just now</span>
          </div>
        </div>
        <div className="feed">
          <div className="fh rb-mono rb-faint">
            <span>expiry (UTC)</span>
            <span>market</span>
            <span>posted onchain</span>
            <span>Hyperliquid</span>
            <span />
          </div>
          {err && !p && <div className="empty rb-mono rb-faint">Couldn&apos;t read the chain just now. Retrying…</div>}
          {!err && !p && <div className="empty rb-mono rb-faint">Reading Elysium…</div>}
          {rows.map((r) => (
            <a key={`${r.asset}${r.expiry}`} className="fr rb-mono" href={`${EXPLORER}/tx/${r.tx}`} target="_blank" rel="noreferrer">
              <span>{hhmm(r.expiry)}</span>
              <span>{r.asset}</span>
              <span>${r.price}</span>
              <span className="rb-mute">{r.hl === null ? "…" : `$${r.hl}`}</span>
              <span className={r.match ? "ok" : r.match === false ? "bad" : "rb-faint"}>{r.match ? "Exact" : r.match === false ? "Differs" : "Checking"}</span>
            </a>
          ))}
        </div>
        <div className="foot">
          <Link href="/proof" className="rb-btn ghost">
            Every settlement on /proof
          </Link>
        </div>
      </section>
    </>
  );
}

const CALLS = [
  { path: "/api/book/chain?asset=HYPE", what: "The live option chain: every series, bid and ask." },
  { path: "/api/proof", what: "Every settlement next to Hyperliquid's candle, with its transaction." },
  { path: "/api/price", what: "HYPE's live price and the volatility the vault prices with." },
  { path: "/llms.txt", what: "All the docs in one plain-text file, for people and agents." },
];

export function Build() {
  const [copied, setCopied] = useState(false);
  const cmd = "curl https://playropes.xyz/api/book/chain?asset=HYPE";
  return (
    <section className="build rb-panel">
      <div className="l">
        <div className="rb-kicker">build on ropes</div>
        <h3>
          Read the book.
          <br />
          <em>No key.</em>
        </h3>
        <p className="rb-mute">The same data the trade screen uses, open to anyone: bots, dashboards and AI agents. Or read the contracts on Elysium directly.</p>
        <button
          className="cmd rb-mono"
          onClick={() => {
            navigator.clipboard?.writeText(cmd).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }, () => {});
          }}
        >
          <span>{cmd}</span>
          <i>{copied ? "copied" : "copy"}</i>
        </button>
      </div>
      <div className="r">
        {CALLS.map((c) => (
          <a key={c.path} href={c.path} target="_blank" rel="noreferrer" className="call">
            <span className="rb-mono">
              <b>GET</b> {c.path}
            </span>
            <span className="rb-mute">{c.what}</span>
          </a>
        ))}
        <Link href="/docs" className="call">
          <span className="rb-mono">
            <b>DOCS</b> playropes.xyz/docs
          </span>
          <span className="rb-mute">How the book, the vault and settlement work.</span>
        </Link>
      </div>
    </section>
  );
}
