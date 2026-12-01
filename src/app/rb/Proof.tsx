"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { Proof as ProofData, Limits } from "@/lib/proof";
import { BOOK, ORACLE, KEEPER_ORACLE, BOOK_V2, TIMELOCK, LENS, ASSETS } from "@/lib/book";
import { COLLATERAL, EXPLORER, IS_MAINNET, CASH } from "@/lib/elysium";
import { Nav, Footer } from "./Chrome";

/**
 * /proof: the options book's public record. Every number is read from Elysium
 * logs or contract state and links to the transaction or contract behind it;
 * every settlement price is checked against Hyperliquid's own candle.
 */

const usd = (n: number, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const tx = (h: string) => `${EXPLORER}/tx/${h}`;
const addr = (a: string) => `${EXPLORER}/address/${a}`;
const hhmm = (s: number) => new Date(s * 1000).toISOString().slice(5, 16).replace("T", " ");

const GH = "https://github.com/neromtoobad/ropes-elysium";

const HAS_TIMELOCK = !/^0x0{40}$/i.test(TIMELOCK);
const HAS_LENS = !/^0x0{40}$/i.test(LENS);

const CONTRACTS = [
  { name: "OptionsBook", a: BOOK, role: BOOK_V2 ? "The order book: series, orders, collateral, settlement, redemption. Capped for the beta." : "The order book: series, orders, collateral, settlement, redemption." },
  ...(BOOK_V2
    ? [
        { name: "PrecompileOracle", a: ORACLE, role: "What the book settles from. Reads Hyperliquid through Elysium's precompile once that is live; until then, the KeeperOracle below." },
        { name: "KeeperOracle", a: KEEPER_ORACLE, role: "Keeper-posted prices: one per expiry, within a move limit, final after 10 minutes unless a guardian disputes." },
      ]
    : [{ name: "KeeperOracle", a: ORACLE, role: "Settlement prices: one post per expiry, final after a 10-minute correction window." }]),
  ...(HAS_TIMELOCK ? [{ name: "Timelock", a: TIMELOCK, role: "Owns the book and vaults. Every owner action waits here in public before it can run." }] : []),
  ...(HAS_LENS ? [{ name: "BookLens", a: LENS, role: "Read-only batch reader the site uses. Holds nothing." }] : []),
  ...ASSETS.filter((x) => x.vault).map((x) => ({ name: `BackstopVault · ${x.sym}`, a: x.vault!, role: `Quotes ${x.sym} series around the model price; depositors own it pro rata.` })),
  IS_MAINNET
    ? { name: "USDC", a: COLLATERAL, role: "The collateral and the currency of every price. Not issued by ROPES." }
    : { name: "tUSDC", a: COLLATERAL, role: "Test collateral. Anyone can mint up to 10,000 at a time from the faucet." },
];

export default function Proof() {
  const [p, setP] = useState<ProofData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const r = await fetch("/api/proof", { cache: "no-store" }).catch(() => null);
      const j = r ? await r.json().catch(() => null) : null;
      if (!live) return;
      if (!r?.ok || !j || j.error) return setErr(j?.error ?? "network");
      setErr(null);
      setP(j);
    };
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  const posts = p?.posts;
  const backed = p ? p.bookBalance + 1e-6 >= p.openInterest.collateral : null;

  return (
    <div className="rb rb-vault rb-proof">
      <Nav />
      <main className="vwrap">
        <section className="lede">
          <div className="rb-kicker">proof · read from Elysium {IS_MAINNET ? "mainnet" : "testnet"}{p ? ` · block ${p.block.toLocaleString("en-US")}` : ""}</div>
          <h1>Check every number.</h1>
          <p className="rb-mute">
            Everything on this page is read from the chain: the book&apos;s logs since it went live on {p?.since.date ?? (IS_MAINNET ? "1 Dec 2026" : "26 Nov 2026")}, and its contracts&apos; state right now. Each
            settlement price is checked against the open of Hyperliquid&apos;s own 1-minute candle. Every row links to the transaction behind it. Wallets ROPES runs (the vaults,
            the keeper, the owner) are counted apart.
          </p>
        </section>

        {!p && <p className="rb-mono rb-faint">{err ? "Couldn't read the chain just now. Retrying…" : "Reading every log since the book went live…"}</p>}

        {p && posts && (
          <>
            <section className="stats">
              <div className="st">
                <span className="k rb-mono">settlements = Hyperliquid</span>
                <b className={posts.checked && posts.matched === posts.checked ? "rb-up" : undefined}>
                  {posts.total && !posts.checked ? "checking…" : `${posts.matched} / ${posts.checked}`}
                </b>
                <small className="rb-faint">posted price equals the candle open, to the last digit{posts.corrected ? ` · ${posts.corrected} corrected` : ""}</small>
              </div>
              <div className="st">
                <span className="k rb-mono">fully backed</span>
                <b className={backed ? "rb-up" : "rb-down"}>{backed ? "yes" : "no"}</b>
                <small className="rb-faint">
                  book holds ${usd(p.bookBalance)} · owes at most ${usd(p.openInterest.collateral)}
                </small>
              </div>
              <div className="st">
                <span className="k rb-mono">open interest</span>
                <b>{usd(p.openInterest.options, 2)}</b>
                <small className="rb-faint">options across {p.openInterest.series} series</small>
              </div>
              <div className="st">
                <span className="k rb-mono">series listed · settled</span>
                <b>
                  {p.listed} · {p.settledSeries}
                </b>
                <small className="rb-faint">settled = had positions at expiry</small>
              </div>
            </section>

            <section className="stats">
              <div className="st">
                <span className="k rb-mono">premium traded</span>
                <b>${usd(p.volume)}</b>
                <small className="rb-faint">{p.fills} {p.fills === 1 ? "fill" : "fills"} · ${usd(p.fees, p.fees < 1 ? 4 : 2)} in fees</small>
              </div>
              <div className="st">
                <span className="k rb-mono">wallets that traded</span>
                <b>{p.wallets}</b>
                <small className="rb-faint">not counting wallets ROPES runs</small>
              </div>
              <div className="st">
                <span className="k rb-mono">volume with a vault on one side</span>
                <b>{Math.round(p.houseShare * 100)}%</b>
                <small className="rb-faint">the backstop quotes what nobody else does</small>
              </div>
              <div className="st">
                <span className="k rb-mono">volume between outside wallets</span>
                <b>${usd(p.outsideVolume)}</b>
                <small className="rb-faint">neither side run by ROPES</small>
              </div>
            </section>

            {p.limits && <LimitsPanel l={p.limits} admin={p.admin} />}

            <section className="rb-panel box">
              <div className="hd">
                <span className="rb-kicker">vaults</span>
                <Link href="/vault" className="rb-mono rb-cy">
                  deposit →
                </Link>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>market</th>
                    <th>value now</th>
                    <th>deposited</th>
                    <th>withdrawn</th>
                    <th>profit or loss</th>
                    <th>share price</th>
                    <th>contract</th>
                  </tr>
                </thead>
                <tbody className="rb-mono rb-num">
                  {p.vaults.map((v) => (
                    <tr key={v.asset}>
                      <td>{v.asset}</td>
                      <td>${usd(v.nav)}</td>
                      <td>
                        {v.seededTx ? (
                          <a className="rb-cy" href={tx(v.seededTx)} target="_blank" rel="noreferrer">
                            ${usd(v.deposited)}
                          </a>
                        ) : (
                          `$${usd(v.deposited)}`
                        )}
                      </td>
                      <td>${usd(v.withdrawn)}</td>
                      <td className={v.pnl > 0.005 ? "rb-up" : v.pnl < -0.005 ? "rb-down" : undefined}>
                        {v.pnl < 0 ? "−" : ""}${usd(Math.abs(v.pnl))}
                      </td>
                      <td>{v.sharePrice.toFixed(5)}</td>
                      <td>
                        <a className="rb-cy" href={addr(v.address)} target="_blank" rel="noreferrer">
                          {short(v.address)}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="pad rb-mono rb-faint">Profit or loss = value now (cash plus positions at the model price) minus net deposits. Share price started at 1.00000.</p>
            </section>

            <section className="rb-panel box">
              <div className="hd">
                <span className="rb-kicker">settlement prices, checked against Hyperliquid</span>
                <span className="rb-mono rb-faint">latest {posts.rows.length} of {posts.total}</span>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>expiry (UTC)</th>
                    <th>market</th>
                    <th>{BOOK_V2 ? "settlement price" : "posted onchain"}</th>
                    <th>Hyperliquid 1m open</th>
                    <th>match</th>
                    <th>tx</th>
                  </tr>
                </thead>
                <tbody className="rb-mono rb-num">
                  {posts.rows.map((r) => (
                    <tr key={`${r.asset}:${r.expiry}`}>
                      <td>{hhmm(r.expiry)}</td>
                      <td>{r.asset}</td>
                      <td>
                        {fmtPx(r.price)}
                        {r.source === "hypercore" ? <small className="rb-faint"> · read onchain</small> : r.resolved ? <small className="rb-faint"> · resolved</small> : null}
                      </td>
                      <td>{r.source === "hypercore" ? "—" : r.hl === null ? "…" : fmtPx(r.hl)}</td>
                      <td className={r.disputed ? "rb-down" : r.match ? "rb-up" : r.match === false ? "rb-down" : "rb-faint"}>
                        {r.disputed ? "disputed" : r.source === "hypercore" ? "HyperCore" : r.match === null ? "pending" : r.match ? "✓ exact" : "✗ differs"}
                      </td>
                      <td>
                        <a className="rb-cy" href={tx(r.tx)} target="_blank" rel="noreferrer">
                          {short(r.tx)}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="pad rb-mono rb-faint">
                The keeper posts the open of Hyperliquid&apos;s 1-minute candle that starts at expiry. Check any row yourself: Hyperliquid&apos;s candleSnapshot API, interval 1m, start
                time = the expiry.
              </p>
            </section>

            <section className="rb-panel box">
              <div className="hd">
                <span className="rb-kicker">latest fills</span>
                <span className="rb-mono rb-faint">{p.fills} in total</span>
              </div>
              {p.recent.length ? (
                <table>
                  <thead>
                    <tr>
                      <th>series</th>
                      <th>taker</th>
                      <th>price</th>
                      <th>options</th>
                      <th>maker</th>
                      <th>taker wallet</th>
                      <th>tx</th>
                    </tr>
                  </thead>
                  <tbody className="rb-mono rb-num">
                    {p.recent.map((f) => (
                      <tr key={`${f.tx}:${f.seriesId}:${f.maker}`}>
                        <td>{f.series}</td>
                        <td className={f.takerIsBuy ? "rb-up" : "rb-down"}>{f.takerIsBuy ? "bought" : "sold"}</td>
                        <td>${f.px.toFixed(3)}</td>
                        <td>{f.qty}</td>
                        <td>{f.makerTag ?? short(f.maker)}</td>
                        <td>{f.takerTag ?? short(f.taker)}</td>
                        <td>
                          <a className="rb-cy" href={tx(f.tx)} target="_blank" rel="noreferrer">
                            {short(f.tx)}
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="pad rb-mono rb-faint">No fills yet.</p>
              )}
            </section>
          </>
        )}

        <section className="rb-panel box">
          <div className="hd">
            <span className="rb-kicker">contracts · all verified</span>
            <a className="rb-mono rb-cy" href={`${GH}/blob/main/contracts/BOOK.md`} target="_blank" rel="noreferrer">
              how the book works →
            </a>
          </div>
          <table className="contracts">
            <thead>
              <tr>
                <th>contract</th>
                <th>address</th>
                <th className="role">what it does</th>
              </tr>
            </thead>
            <tbody>
              {CONTRACTS.map((c) => (
                <tr key={c.a}>
                  <td>
                    {c.name}
                    <small className="role-m rb-mute">{c.role}</small>
                  </td>
                  <td className="rb-mono">
                    <a className="rb-cy" href={addr(c.a)} target="_blank" rel="noreferrer">
                      {short(c.a)}
                    </a>
                  </td>
                  <td className="rb-mute role">{c.role}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="pad rb-mono rb-faint">
            Every contract above is verified on the Elysium explorer from{" "}
            <a className="rb-cy" href={`${GH}/tree/main/contracts/src/book`} target="_blank" rel="noreferrer">
              contracts/src/book
            </a>
            . {BOOK_V2 ? "156 tests pass, including a full run on a fork of Elysium mainnet with real USDC and" : "90 tests pass, including"} an invariant run of 7,680 random calls that checks the book holds exactly what it owes after every one:{" "}
            <a className="rb-cy" href={`${GH}/blob/main/contracts/TEST-REPORT.md`} target="_blank" rel="noreferrer">
              test report
            </a>
            . Settlement that reads Hyperliquid inside the contract is written and tested, ready for Elysium&apos;s precompile:{" "}
            <a className="rb-cy" href={`${GH}/blob/main/contracts/PRECOMPILE.md`} target="_blank" rel="noreferrer">
              the plan
            </a>
            .
            {!IS_MAINNET && (
              <>
                {" "}The one-minute Climb game has its own record on{" "}
                <Link className="rb-cy" href="/transparency">
                  /transparency
                </Link>
                .
              </>
            )}
          </p>
        </section>
      </main>
      <Footer />
    </div>
  );
}

const money = (n: number | null) => (n === null ? "off" : `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
const A = ({ a, tag }: { a: string; tag?: string }) => (
  <a className="rb-cy rb-mono" href={addr(a)} target="_blank" rel="noreferrer">
    {tag ?? short(a)}
  </a>
);

/**
 * Book v2: the beta's limits and every power the team still holds, read live
 * from the contracts — so a user can see what can change, who can change it,
 * and how much warning they get.
 */
function LimitsPanel({ l, admin }: { l: Limits; admin: ProofData["admin"] }) {
  const tl = l.timelock;
  const ownerIsTl = !!tl && l.owner.toLowerCase() === tl.address.toLowerCase();
  const wait = ownerIsTl ? `after a public ${tl!.delayH}-hour wait` : "at once (no timelock yet)";
  const pct = l.caps.total ? Math.min(100, (l.used / l.caps.total) * 100) : null;
  const rows: [string, React.ReactNode, string][] = [
    ["Pause new trades", <>guardian <A a={l.guardian} /> or owner</>, "At once. Exits (cancel, burn, settle, redeem, claim) keep working while paused."],
    ["Unpause", <>owner</>, wait],
    ["Change caps, fees, listings, vault limits", <>owner</>, wait],
    ["Move funds out of the book", <>nobody</>, "No function exists for it. Collected fees go to the fee recipient; every other dollar leaves only to the holder of the option or order it backs."],
    ["Post a settlement price", <>keeper <A a={l.keeper.operator} /></>, `One per expiry, at most ${l.keeper.maxMovePct}% from the last; final after ${l.keeper.windowMin} min.`],
    ["Stop a price from becoming final", <>guardians</>, `Inside the ${l.keeper.windowMin}-minute window. The keeper oracle's owner then sets the final price.`],
    ["Correct or resolve a price", <>oracle owner <A a={l.keeper.owner} /></>, "Correct only inside the window; resolve only a disputed price. Every change is an onchain event, listed below."],
    ["Switch the price source to HyperCore", <>source owner <A a={l.source.owner} /></>, "After a 2-day public delay. Only expiries after the switch are affected; a captured price never changes."],
  ];
  return (
    <section className="rb-panel box">
      <div className="hd">
        <span className="rb-kicker">beta limits and admin powers</span>
        <span className={`rb-mono ${l.paused ? "rb-down" : "rb-up"}`}>{l.paused ? "paused" : "open"}</span>
      </div>
      <section className="stats">
        <div className="st">
          <span className="k rb-mono">whole book</span>
          <b>{money(l.caps.total)}</b>
          <small className="rb-faint">
            ${usd(l.used, 0)} in use{pct !== null ? ` · ${pct.toFixed(0)}%` : ""}
          </small>
        </div>
        <div className="st">
          <span className="k rb-mono">one series</span>
          <b>{money(l.caps.series)}</b>
          <small className="rb-faint">collateral in a single call or put</small>
        </div>
        <div className="st">
          <span className="k rb-mono">one wallet</span>
          <b>{money(l.caps.wallet)}</b>
          <small className="rb-faint">net {CASH} a wallet has put in</small>
        </div>
        <div className="st">
          <span className="k rb-mono">price source</span>
          <b>{l.source.live ? "HyperCore" : "keeper"}</b>
          <small className="rb-faint">
            {l.source.live
              ? `onchain since ${new Date(l.source.since * 1000).toISOString().slice(0, 10)}`
              : l.source.pending
                ? `switch to HyperCore allowed from ${new Date(l.source.pendingAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`
                : "until Elysium's precompile is live"}
          </small>
        </div>
      </section>
      <table className="powers">
        <thead>
          <tr>
            <th>power</th>
            <th>who</th>
            <th>how</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([what, who, how]) => (
            <tr key={what}>
              <td>{what}</td>
              <td>{who}</td>
              <td className="rb-mute">{how}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="pad rb-mono rb-faint">
        owner of the book and vaults: <A a={l.owner} tag={ownerIsTl ? `timelock ${short(l.owner)}` : short(l.owner)} />
        {tl ? (
          <>
            {" "}· timelock admin: <A a={tl.admin} /> · delay {tl.delayH} h
          </>
        ) : null}
      </p>
      {admin.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>admin log</th>
              <th>tx</th>
            </tr>
          </thead>
          <tbody className="rb-mono">
            {admin.map((a) => (
              <tr key={`${a.tx}:${a.what}`}>
                <td>{a.what}</td>
                <td>
                  <a className="rb-cy" href={tx(a.tx)} target="_blank" rel="noreferrer">
                    {short(a.tx)}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Hyperliquid prices carry five significant figures. */
function fmtPx(n: number) {
  return n.toFixed(Math.max(0, 4 - Math.floor(Math.log10(Math.abs(n) || 1))));
}
