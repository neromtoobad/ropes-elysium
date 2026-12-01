"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatEther, type Address } from "viem";
import { EXPIRIES as ALL_EXPIRIES, BOOK_EXPIRIES, chain, quote, countdown, secondsToExpiry, px, type Expiry } from "@/lib/options";
import { KINDS, ASSETS, assetOf, isAsset, fmtK, kindOfExpiry, unitOf, type Asset, type SeriesQuote, type Level, type Kind } from "@/lib/book";
import type { ChainView, Position, OpenOrder, Trade as PastTrade } from "@/lib/bookRead";
import { COLLATERAL, EXPLORER, IS_MAINNET, CASH } from "@/lib/elysium";
import { useAccount, connect, mintTestUsdc, gasBalance, collateralBalance, useHasWallet } from "@/app/wallet";
import { buy, sell, write, buyBack, cancel, redeem, claim, explain } from "./bookTx";
import { Nav, Footer, usePrice, useNow, type Price } from "./Chrome";
import Ask, { type LoadLeg } from "./Ask";

type Side = "call" | "put";
type Dir = "buy" | "sell";
interface Pick {
  strike: number;
  side: Side;
}
type Book = Exclude<Expiry, "1m">;
const EXPIRIES = IS_MAINNET ? BOOK_EXPIRIES : ALL_EXPIRIES;

/** One strike of the live chain: the call and put series, if listed, and the model's view. */
interface Line {
  strike: number;
  call: SeriesQuote | null;
  put: SeriesQuote | null;
  delta: number;
  above: number;
  modelCall: number;
  modelPut: number;
}

/**
 * The trading screen, on the live onchain book (Elysium testnet). Every bid
 * and ask is a real resting order: traders', or the backstop vault's, which
 * quotes the series someone has open. Settles on Hyperliquid's price.
 */
/** A market the book does not take yet: adding one is an owner action, so it waits the public timelock. */
const NOT_LISTED = (a: Asset) =>
  `${assetOf(a).name} options open once the book lists ${a}. Adding a market is an owner action, so it waits a public 48-hour timelock; it shows on /proof.`;

export default function Trade() {
  const [asset, setAssetState] = useState<Asset>("HYPE");
  const price = usePrice(3000, asset);
  const prices = useAllPrices();
  const now = useNow();
  const bars = useCandles(asset);
  const [exp, setExp] = useState<Book>("15m");
  const book = useBook(exp, asset);
  const [pick, setPick] = useState<Pick | null>(null);
  const [dir, setDir] = useState<Dir>("buy");
  const [kind, setKind] = useState<"limit" | "market">("limit");
  const [limit, setLimit] = useState<string | null>(null);
  const [size, setSize] = useState("1");
  const [view, setView] = useState<"chart" | "chain" | "both">("both");
  const [account, setAccount] = useAccount();
  const folio = usePortfolio(account);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const k$ = (v: number) => fmtK(asset, v);
  // A leg from "Ask the book" waiting to land in the ticket once its asset, expiry and strike are on screen.
  const [pending, setPending] = useState<{ id: string; leg: number; asset: Asset; kind: Book; expiry: number; strike: number; side: Side; dir: Dir; qty: number; px: number; at: number } | null>(null);
  const [loaded, setLoaded] = useState<{ id: string; leg: number } | null>(null);

  // ?asset=BTC opens that market; switching keeps the URL shareable.
  const setAsset = useCallback((a: Asset) => {
    setAssetState(a);
    setPick(null);
    setMsg(null);
    setLimit(null);
    setSize(assetOf(a).size);
    try {
      const u = new URL(window.location.href);
      if (a === "HYPE") u.searchParams.delete("asset");
      else u.searchParams.set("asset", a);
      window.history.replaceState(null, "", u.toString());
    } catch {
      /* not in a browser */
    }
  }, []);
  useEffect(() => {
    const a = new URLSearchParams(window.location.search).get("asset")?.toUpperCase();
    if (isAsset(a) && a !== "HYPE") setAsset(a);
  }, [setAsset]);

  const spot = price?.price ?? null;
  const sigma = price?.sigma ?? null;
  const expiry = book.data?.expiry ?? null;
  const secsLeft = expiry && now ? Math.max(0, expiry - Math.floor(now / 1000)) : exp ? (now ? secondsToExpiry(exp, now) : 0) : 0;
  const live = !!book.data && book.data.series.length > 0;

  const lines: Line[] = useMemo(() => {
    if (!spot || !sigma) return [];
    const minutes = Math.max(secsLeft, 1) / 60;
    if (live) {
      const by = new Map<number, Line>();
      for (const s of book.data!.series) {
        const q = quote(spot, s.strike, minutes, sigma);
        const l = by.get(s.strike) ?? { strike: s.strike, call: null, put: null, delta: q.delta, above: q.above, modelCall: q.call, modelPut: q.put };
        if (s.isCall) l.call = s;
        else l.put = s;
        by.set(s.strike, l);
      }
      return [...by.values()].sort((a, b) => b.strike - a.strike);
    }
    return chain(spot, exp, sigma, 9, 0.01, assetOf(asset).steps[exp]).map((r) => ({ strike: r.strike, call: null, put: null, delta: r.delta, above: r.above, modelCall: r.call, modelPut: r.put }));
  }, [spot, sigma, secsLeft, live, book.data, exp, asset]);

  // Default to the call just above the price; re-anchor when the strike grid changes.
  useEffect(() => {
    if (!spot || !lines.length || pending) return;
    if (pick && lines.some((r) => r.strike === pick.strike)) return;
    const above = [...lines].reverse().find((r) => r.strike >= spot) ?? lines[0];
    setPick({ strike: above.strike, side: "call" });
  }, [lines, spot, pick, pending]);

  const loadLeg: LoadLeg = useCallback(
    (p, i) => {
      const l = p.legs[i];
      if (p.asset !== asset) setAsset(p.asset);
      setExp(p.kind as Book);
      setLoaded(null);
      setPending({ id: p.id, leg: i, asset: p.asset, kind: p.kind as Book, expiry: p.expiry, strike: l.strike, side: l.isCall ? "call" : "put", dir: l.dir, qty: l.qty, px: l.px, at: Date.now() });
    },
    [asset, setAsset],
  );

  // Land the pending leg: same asset and expiry on screen, and the strike in the chain.
  useEffect(() => {
    if (!pending) return;
    if (asset !== pending.asset || exp !== pending.kind || !book.data || book.data.asset !== pending.asset) return;
    if (!lines.some((r) => Math.abs(r.strike - pending.strike) < 1e-6)) {
      if (Date.now() - pending.at > 15_000) {
        setPending(null);
        setMsg({ ok: false, text: "That strike isn't on this expiry any more. Ask again for a fresh price." });
      }
      return;
    }
    setPick({ strike: pending.strike, side: pending.side });
    setDir(pending.dir);
    setKind("limit");
    setSize(String(pending.qty));
    setLimit(String(pending.px));
    setLoaded({ id: pending.id, leg: pending.leg });
    setMsg(
      book.data.expiry && book.data.expiry !== pending.expiry
        ? { ok: false, text: `That expiry has passed; loaded on the next one (${hhmm(book.data.expiry * 1000)} UTC). Check the price.` }
        : null,
    );
    setPending(null);
    document.querySelector(".rb-trade .ticket")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [pending, asset, exp, book.data, lines]);

  const line = pick ? lines.find((l) => l.strike === pick.strike) ?? null : null;
  const series = line && pick ? (pick.side === "call" ? line.call : line.put) : null;
  const fair = line && pick ? (pick.side === "call" ? line.modelCall : line.modelPut) : null;
  const ask = series?.ask?.px ?? null;
  const bid = series?.bid?.px ?? null;
  useHot(series?.id ?? null);

  const held = series ? folio.data?.positions.find((p) => p.id === series.id) : undefined;
  const long = held?.long ?? 0;
  const short = held?.short ?? 0;
  const qty = Math.max(0, Number(size) || 0);
  const livePx = dir === "buy" ? ask : bid;
  const typedPx = limit === null ? null : Number(limit);
  const usePx = kind === "market" ? livePx : (typedPx ?? livePx ?? (fair !== null ? Math.max(0.001, +fair.toFixed(3)) : null));

  // What the button does, given the side and what the wallet already holds.
  const action: { label: string; run: (() => Promise<string>) | null; why?: string } = (() => {
    if (!account) return { label: "Connect wallet", run: null };
    if (book.data && !book.data.listed) return { label: "Not listed yet", run: null, why: NOT_LISTED(asset) };
    if (!series) return { label: live ? "Pick a listed strike" : "Listing this expiry…", run: null, why: live ? undefined : "The keeper lists series while someone has this page open. Give it a few seconds." };
    if (secsLeft <= 0) return { label: "Expired", run: null };
    if (!qty || qty < (book.data?.fees.minQty ?? 0.1)) return { label: "Enter a size", run: null };
    if (usePx === null || !(usePx > 0)) return { label: kind === "market" ? (dir === "buy" ? "No sellers yet" : "No buyers yet") : "Enter a price", run: null, why: kind === "market" ? "Nothing rests on that side. Place a limit order instead: it waits in the book." : undefined };
    const t = { seriesId: series.id, strikeE8: BigInt(series.strikeE8), qty, price: usePx, takerBps: book.data?.fees.taker ?? 30 };
    const market = kind === "market";
    if (dir === "buy") {
      if (short > 0) {
        if (qty > short) return { label: `You wrote ${short}: close up to ${short}`, run: null };
        return { label: `Buy back ${qty} (close)`, run: () => buyBack(account, t) };
      }
      return { label: `${market ? "Buy" : "Bid"} ${qty} ${pick!.side}${qty === 1 ? "" : "s"}`, run: () => buy(account, t, market) };
    }
    if (long > 0) {
      if (qty > long) return { label: `You hold ${long}: sell up to ${long}`, run: null };
      return { label: `${market ? "Sell" : "Offer"} ${qty} (close)`, run: () => sell(account, t, market) };
    }
    return { label: `Write ${qty} ${pick!.side}${qty === 1 ? "" : "s"}`, run: () => write(account, t), why: `Locks $${(series.strike * qty).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${CASH} until expiry; you keep the premium.` };
  })();

  const act = useCallback(
    async (name: string, fn: () => Promise<string>, done: string) => {
      setBusy(name);
      setMsg(null);
      try {
        const tx = await fn();
        setMsg({ ok: true, text: done, tx });
        book.refresh();
        folio.refresh();
      } catch (e) {
        setMsg({ ok: false, text: explain(e) });
      } finally {
        setBusy(null);
      }
    },
    [book, folio],
  );

  const choose = (l: Line, side: Side, d: Dir) => {
    setLoaded(null);
    setPick({ strike: l.strike, side });
    setDir(d);
    setLimit(null);
    setMsg(null);
  };

  const spotIdx = lines.findIndex((r) => spot !== null && r.strike < spot);
  const label = pick ? `${asset} ${k$(pick.strike)} ${pick.side} · ${exp}` : "…";
  const expLabel = expiry ? hhmm(expiry * 1000) : now ? hhmm(now + secondsToExpiry(exp, now) * 1000) : "--:--";

  return (
    <div className="rb rb-trade">
      <Nav on="/trade" tight price={price} />
      <div className="main">
        {/* markets + expiries */}
        <aside className="mk">
          <div className="rb-kicker hd">markets</div>
          {ASSETS.map((a) => {
            const p = a.sym === asset ? price : prices[a.sym];
            return (
              <button key={a.sym} className={`m${a.sym === asset ? " on" : ""}`} onClick={() => a.sym !== asset && setAsset(a.sym)}>
                <span>{a.sym}</span>
                <small className={p && p.change24h < 0 ? "rb-down" : "rb-up"}>{p ? spotFmt(p.price) : "…"}</small>
              </button>
            );
          })}
          <div className="rb-kicker hd">expiries</div>
          {EXPIRIES.map((e) =>
            e.id === "1m" ? (
              <Link key={e.id} href="/play" className="m">
                <span>1m · Climb</span>
                <small>{now ? countdown(secondsToExpiry(e.id, now)) : "--:--"}</small>
              </Link>
            ) : (
              <button key={e.id} className={`m${exp === e.id ? " on" : ""}`} onClick={() => (setExp(e.id as Book), setPick(null), setMsg(null))}>
                <span>{e.label}</span>
                <small className={exp === e.id ? "rb-cy" : undefined}>{now ? countdown(exp === e.id && expiry ? secsLeft : secondsToExpiry(e.id, now)) : "--:--"}</small>
              </button>
            ),
          )}
          <p className="aside-note rb-mono rb-faint">
            {IS_MAINNET ? (
              <>
                Beta on Elysium mainnet, with real USDC and caps. Every option is fully backed: no margin, no liquidations. <Link className="rb-cy" href="/risk">Read the risks</Link>.
              </>
            ) : (
              <>Live on Elysium testnet. Every option is fully backed by tUSDC: no margin, no liquidations. One-minute up or down lives in Climb.</>
            )}
          </p>
        </aside>

        {/* header, chart, chain */}
        <section className="mid">
          <div className="hdr">
            <b className="title">{asset} options</b>
            <Stat k="index · hyperliquid" v={spot ? `$${spotFmt(spot)}` : "…"} sub={price ? pct(price.change24h) : ""} subClass={price && price.change24h < 0 ? "rb-down" : "rb-up"} />
            <Stat k="volatility" v={sigma ? `${Math.round(sigma * 100)}%` : "…"} />
            <Stat k="this series expires" v={`${expLabel} UTC`} sub={now ? `in ${countdown(secsLeft)}` : ""} subClass="rb-cy" />
            <div className="rb-tabs views" role="tablist">
              {(["chart", "chain", "both"] as const).map((v) => (
                <button key={v} className={view === v ? "on" : undefined} onClick={() => setView(v)}>
                  {v}
                </button>
              ))}
            </div>
          </div>

          <Ask asset={asset} kind={exp} account={account} onLoad={loadLeg} loaded={loaded} />

          {view !== "chain" && (
            <Chart asset={asset} bars={bars} spot={spot} strikes={lines.map((r) => r.strike)} picked={pick?.strike ?? null} left={secsLeft} now={now} tall={view === "chart"} />
          )}

          {view !== "chart" && (
            <div className="chainwrap">
              <table className="rb-chain">
                <thead>
                  <tr>
                    <th className="opt">Δ</th>
                    <th className="opt">chance</th>
                    <th>call bid</th>
                    <th>call ask</th>
                    <th className="k">strike</th>
                    <th>put bid</th>
                    <th>put ask</th>
                    <th className="opt">chance</th>
                    <th className="opt">Δ</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((r, i) => (
                    <ChainLine key={r.strike} asset={asset} r={r} live={live} spotRow={i === spotIdx} pick={pick} dir={dir} onPick={choose} />
                  ))}
                  {spotIdx === -1 && lines.length > 0 && (
                    <tr className="spotrow">
                      <td colSpan={9} />
                    </tr>
                  )}
                </tbody>
              </table>
              {!lines.length && <div className="loading rb-mono rb-faint">Reading Hyperliquid…</div>}
              <p className="note rb-mono rb-faint">
                {live ? (
                  <>
                    Live onchain book. Prices are real resting orders, from traders and from the backstop vault. A dash means nobody is quoting that side yet: set your own price with a limit order. Chance is the model&apos;s odds of finishing in the money. Settles on Hyperliquid&apos;s 1-minute candle open at expiry.
                  </>
                ) : (
                  <>
                    {book.error ? "Can't reach the book right now. " : book.data && !book.data.listed ? `${NOT_LISTED(asset)} ` : "Listing this expiry onchain… "}Faded prices are the model (Black-Scholes on the live Hyperliquid price) until the series are listed.
                  </>
                )}
              </p>
            </div>
          )}
        </section>

        {/* book, ticket, positions */}
        <aside className="rt">
          <div className="book">
            <div className="rb-kicker">order book · {label}</div>
            <Ladder s={series} fair={fair} />
          </div>

          <div className="ticket">
            <div className="rb-seg">
              <button className={dir === "buy" ? "buy" : undefined} onClick={() => (setDir("buy"), setLimit(null))}>
                Buy
              </button>
              <button className={dir === "sell" ? "sell" : undefined} onClick={() => (setDir("sell"), setLimit(null))}>
                Sell
              </button>
            </div>
            <div className="rb-seg">
              <button className={kind === "limit" ? "on" : undefined} onClick={() => setKind("limit")}>
                Limit
              </button>
              <button className={kind === "market" ? "on" : undefined} onClick={() => setKind("market")}>
                Market
              </button>
            </div>
            <div>
              <label className="rb-label" htmlFor="px">
                price per option
              </label>
              <div className="rb-field">
                <input
                  id="px"
                  inputMode="decimal"
                  disabled={kind === "market"}
                  value={kind === "market" ? (livePx !== null ? px(livePx) : "") : (limit ?? (usePx !== null ? px(usePx) : ""))}
                  onChange={(e) => setLimit(e.target.value.replace(/[^0-9.]/g, ""))}
                />
                <small>{CASH}</small>
              </div>
            </div>
            <div>
              <label className="rb-label" htmlFor="sz">
                options ({unitOf(asset)} each)
              </label>
              <div className="rb-field">
                <input id="sz" inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ""))} />
                <small>options</small>
              </div>
            </div>
            {(long > 0 || short > 0) && (
              <p className="rb-mono rb-faint held">
                You {long > 0 ? `hold ${long}` : `wrote ${short}`} of this {pick?.side}.
              </p>
            )}
            <Summary asset={asset} pick={pick} dir={dir} pxEach={usePx} qty={qty} writing={dir === "sell" && long === 0} />
            {pick && usePx !== null && spot && <Payoff asset={asset} pick={pick} dir={dir} pxEach={usePx} qty={qty} spot={spot} />}
            {account ? (
              <button className="rb-btn big" disabled={!action.run || !!busy} onClick={() => action.run && act("trade", action.run, "Done. It's on chain.")}>
                {busy === "trade" ? "Confirm in your wallet…" : action.label}
              </button>
            ) : (
              <ConnectButton onConnected={setAccount} />
            )}
            {action.why && !msg && <p className="rb-mono rb-faint why">{action.why}</p>}
            {msg && (
              <p className={`rb-mono why ${msg.ok ? "rb-up" : "rb-down"}`}>
                {msg.text}{" "}
                {msg.tx && (
                  <a className="rb-cy" href={`${EXPLORER}/tx/${msg.tx}`} target="_blank" rel="noreferrer">
                    view tx
                  </a>
                )}
              </p>
            )}
          </div>

          <Positions
            account={account}
            folio={folio}
            now={now}
            busy={busy}
            onClose={(p) => {
              if (p.underlying !== asset) {
                setAssetState(p.underlying);
                setSize(assetOf(p.underlying).size);
              }
              setExp((kindOfExpiry(p.expiry) as Book) ?? exp);
              setPick({ strike: p.strike, side: p.isCall ? "call" : "put" });
              setDir(p.long > 0 ? "sell" : "buy");
              setSize(String(p.long > 0 ? p.long : p.short));
              setKind("market");
              setLimit(null);
            }}
            act={act}
          />
        </aside>
      </div>
      <Footer />
    </div>
  );
}

/* ------------------------------------------------------------ data hooks */

/** The live chain for one expiry kind, polled every 3 s. Picks the nearest expiry with a minute or more left. */
function useBook(kind: Book, asset: Asset) {
  const [data, setData] = useState<ChainView | null>(null);
  const [error, setError] = useState(false);
  const want = useRef<number | null>(null);
  const tick = useRef(0);

  const load = useCallback(async () => {
    const my = ++tick.current;
    try {
      const r = await fetch(`/api/book/chain?asset=${asset}&kind=${kind}${want.current ? `&expiry=${want.current}` : ""}`, { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const j = (await r.json()) as ChainView;
      if (my !== tick.current) return;
      const nowS = Math.floor(Date.now() / 1000);
      // An expiry on the hour is also a 15-minute and a 5-minute expiry: match by alignment, not by label.
      const k = KINDS.find((x) => x.id === (kind as Kind))!;
      const off = kind === "1d" ? 8 * 3600 : 0;
      const mine = j.expiries.filter((e) => (e.expiry - off) % k.periodSec === 0 && e.expiry - nowS > 60);
      const best = mine[0]?.expiry ?? null;
      if (best && best !== j.expiry) {
        want.current = best;
        return load();
      }
      if (!best) j.series = [];
      want.current = best;
      setData(j);
      setError(false);
    } catch {
      if (my === tick.current) setError(true);
    }
  }, [kind, asset]);

  useEffect(() => {
    want.current = null;
    setData(null);
    void load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load]);

  return useMemo(() => ({ data, error, refresh: () => void load() }), [data, error, load]);
}

/** Tell the keeper this series is open in a ticket, so the vault quotes it. */
function useHot(id: number | null) {
  useEffect(() => {
    if (!id) return;
    const ping = () => fetch("/api/book/hot", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).catch(() => {});
    ping();
    const t = setInterval(ping, 30_000);
    return () => clearInterval(t);
  }, [id]);
}

interface Folio {
  positions: Position[];
  orders: OpenOrder[];
  unclaimed: number;
  usdc: number | null;
  gas: number | null;
}

function usePortfolio(account: Address | null) {
  const [data, setData] = useState<Folio | null>(null);
  const load = useCallback(async () => {
    if (!account) return setData(null);
    const [p, usdc, gas] = await Promise.all([
      fetch(`/api/book/portfolio/${account}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      collateralBalance(account, COLLATERAL).then((b) => Number(b) / 1e6).catch(() => null),
      gasBalance(account).then((b) => Number(formatEther(b))).catch(() => null),
    ]);
    setData((old) => ({ positions: p?.positions ?? old?.positions ?? [], orders: p?.orders ?? old?.orders ?? [], unclaimed: p?.unclaimed ?? 0, usdc, gas }));
  }, [account]);
  useEffect(() => {
    void load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [load]);
  return useMemo(() => ({ data, refresh: () => void load() }), [data, load]);
}

/* ------------------------------------------------------------ pieces */

function ConnectButton({ onConnected }: { onConnected: (a: Address) => void }) {
  const has = useHasWallet();
  const [err, setErr] = useState<string | null>(null);
  if (!has) {
    return (
      <Link className="rb-btn big" href={IS_MAINNET ? "/docs/quickstart" : "/wallet"}>
        Get a wallet to trade
      </Link>
    );
  }
  return (
    <>
      <button
        className="rb-btn big"
        onClick={() =>
          connect()
            .then(onConnected)
            .catch((e) => setErr(explain(e)))
        }
      >
        Connect wallet to trade
      </button>
      {err && <p className="rb-mono rb-down why">{err}</p>}
    </>
  );
}

/** Asks above, bids below, five levels each, from the live book. */
function Ladder({ s, fair }: { s: SeriesQuote | null; fair: number | null }) {
  const asks = (s?.asks ?? []).slice(0, 5).reverse();
  const bids = (s?.bids ?? []).slice(0, 5);
  const spread = s?.ask && s?.bid ? s.ask.px - s.bid.px : null;
  return (
    <>
      <div className="lvls rb-mono rb-num">
        <div className="l faint">
          <span>price</span>
          <span>options</span>
        </div>
        {asks.length ? asks.map((l: Level) => <Lvl key={`a${l.px}`} l={l} side="ask" />) : <div className="l"><span className="rb-faint">no asks</span><span /></div>}
        <div className="l mid">
          <span className="rb-cy">spread {spread !== null ? px(spread) : "–"}</span>
          <span className="rb-faint">model {fair !== null ? px(fair) : "…"}</span>
        </div>
        {bids.length ? bids.map((l: Level) => <Lvl key={`b${l.px}`} l={l} side="bid" />) : <div className="l"><span className="rb-faint">no bids</span><span /></div>}
      </div>
      <p className="empty rb-mono rb-faint">
        {s ? `Series #${s.id} · ${s.longSupply} open. ` : ""}The backstop vault quotes the series you have open; anyone can post inside its spread.
      </p>
    </>
  );
}

function Lvl({ l, side }: { l: Level; side: "ask" | "bid" }) {
  return (
    <div className="l">
      <span className={side === "ask" ? "rb-down" : "rb-up"}>{px(l.px)}</span>
      <span className="rb-faint">{l.qty % 1 ? l.qty.toFixed(2) : l.qty}</span>
    </div>
  );
}

function Positions({
  account,
  folio,
  now,
  busy,
  onClose,
  act,
}: {
  account: Address | null;
  folio: { data: Folio | null; refresh: () => void };
  now: number | null;
  busy: string | null;
  onClose: (p: Position) => void;
  act: (name: string, fn: () => Promise<string>, done: string) => Promise<void>;
}) {
  const [drip, setDrip] = useState<string | null>(null);
  if (!account) {
    return (
      <div className="pos">
        <div className="rb-kicker">positions</div>
        <p className="rb-mono rb-faint">Connect a wallet to see your positions.{IS_MAINNET ? "" : " Test tUSDC and gas are free here."}</p>
      </div>
    );
  }
  const d = folio.data;
  const nowS = (now ?? Date.now()) / 1000;
  const getGas = async () => {
    setDrip("…");
    const r = await fetch("/api/gas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: account }) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    setDrip(r?.ok ? "Gas sent." : (j.error ?? "Gas tap is dry. Try again later."));
    folio.refresh();
  };
  return (
    <div className="pos">
      <div className="rb-kicker">positions</div>
      <div className="bal rb-mono">
        <span>
          {d?.usdc !== null && d?.usdc !== undefined ? d.usdc.toFixed(2) : "…"} <small>{CASH}</small>
        </span>
        <span>
          {d?.gas !== null && d?.gas !== undefined ? d.gas.toFixed(5) : "…"} <small>HYPE gas</small>
        </span>
      </div>
      {!IS_MAINNET && (
        <div className="taps">
          <button className="rb-btn ghost sm" disabled={!!busy} onClick={() => act("mint", () => mintTestUsdc(account, COLLATERAL), "10,000 test tUSDC minted.")}>
            {busy === "mint" ? "Minting…" : "Mint 10k tUSDC"}
          </button>
          <button className="rb-btn ghost sm" disabled={drip === "…"} onClick={getGas}>
            {drip === "…" ? "Sending…" : "Get gas"}
          </button>
        </div>
      )}
      {drip && drip !== "…" && <p className="rb-mono rb-faint">{drip}</p>}

      {!d ? (
        <p className="rb-mono rb-faint">Reading your positions…</p>
      ) : d.positions.length + d.orders.length === 0 ? (
        <p className="rb-mono rb-faint">None yet. Pick a price in the chain to buy or write an option.</p>
      ) : (
        <ul className="plist rb-mono">
          {d.positions.map((p) => {
            const expired = p.expiry <= nowS;
            const net = p.long - p.short;
            return (
              <li key={`p${p.id}`}>
                <div>
                  <b className={net >= 0 ? "rb-up" : "rb-down"}>
                    {net >= 0 ? `+${p.long}` : `−${p.short}`} {p.underlying} {fmtK(p.underlying, p.strike)} {p.isCall ? "call" : "put"}
                  </b>
                  <small className="rb-faint">
                    {expired
                      ? p.settlementPrice !== null
                        ? `settled at ${p.underlying === "HYPE" ? p.settlementPrice.toFixed(3) : spotFmt(p.settlementPrice)} · ${p.value !== null ? `${p.value >= 0 ? "+" : "−"}$${Math.abs(p.value).toFixed(2)}` : ""}`
                        : "expired · price posting"
                      : `${hhmm(p.expiry * 1000)} UTC · in ${countdown(Math.max(0, Math.round(p.expiry - nowS)))}`}
                  </small>
                </div>
                {expired ? (
                  <button className="rb-btn ghost sm" disabled={!p.final || !!busy} title={p.final ? "Collect what this position pays" : "Final 10 minutes after expiry"} onClick={() => act(`r${p.id}`, () => redeem(account, p.id), `Redeemed. ${CASH} is in your wallet.`)}>
                    {busy === `r${p.id}` ? "…" : p.final ? "Redeem" : "Final soon"}
                  </button>
                ) : (
                  <button className="rb-btn ghost sm" onClick={() => onClose(p)}>
                    Close
                  </button>
                )}
              </li>
            );
          })}
          {d.orders.map((o) => (
            <li key={`o${o.orderId}`}>
              <div>
                <b>
                  {o.isBuy ? "bid" : "offer"} {o.qty - o.filled} @ {px(o.px)}
                </b>
                <small className="rb-faint">
                  {o.series.underlying} {fmtK(o.series.underlying, o.series.strike)} {o.series.isCall ? "call" : "put"} · {hhmm(o.series.expiry * 1000)} UTC
                </small>
              </div>
              <button className="rb-btn ghost sm" disabled={!!busy} onClick={() => act(`c${o.orderId}`, () => cancel(account, o.orderId), "Order cancelled.")}>
                {busy === `c${o.orderId}` ? "…" : "Cancel"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {d && d.unclaimed > 0 && (
        <button className="rb-btn ghost sm" disabled={!!busy} onClick={() => act("claim", () => claim(account), "Claimed.")}>
          Claim {d.unclaimed.toFixed(2)} {CASH}
        </button>
      )}
      <History account={account} />
    </div>
  );
}

/** Finished trades from the last day, each with a shareable PnL card. */
function History({ account }: { account: Address }) {
  const [trades, setTrades] = useState<PastTrade[] | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(`/api/book/history/${account}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => live && j?.trades && setTrades(j.trades))
        .catch(() => {});
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [account]);
  const done = (trades ?? []).filter((t) => t.pnl !== null);
  if (!done.length) return null;
  return (
    <>
      <div className="rb-kicker hist">last 24 hours</div>
      <ul className="plist rb-mono">
        {done.slice(0, 6).map((t) => (
          <li key={`h${t.id}`}>
            <div>
              <b className={t.pnl! >= 0 ? "rb-up" : "rb-down"}>
                {t.pnl! >= 0 ? "+" : "−"}${Math.abs(t.pnl!).toFixed(2)}
                {t.pct !== null ? ` (${t.pct >= 0 ? "+" : "−"}${Math.abs(t.pct * 100).toFixed(0)}%)` : ""}
              </b>
              <small className="rb-faint">
                {t.side === "long" ? "long" : "wrote"} {t.size} {t.series.underlying} {fmtK(t.series.underlying, t.series.strike)} {t.series.isCall ? "call" : "put"} · {t.status === "closed" ? "closed" : t.status === "settled" ? "settled" : "settling"}
              </small>
            </div>
            <Link className="rb-btn ghost sm" href={`/pnl/${account}/${t.id}`} target="_blank">
              Share
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

function ChainLine({ asset, r, live, spotRow, pick, dir, onPick }: { asset: Asset; r: Line; live: boolean; spotRow: boolean; pick: Pick | null; dir: Dir; onPick: (r: Line, s: Side, d: Dir) => void }) {
  const on = (s: Side, d: Dir) => (pick?.strike === r.strike && pick.side === s && dir === d ? " on" : "");
  const cell = (s: Side, d: Dir) => {
    const q = s === "call" ? r.call : r.put;
    const lvl = q ? (d === "buy" ? q.ask : q.bid) : null;
    const model = s === "call" ? r.modelCall : r.modelPut;
    const text = live ? (lvl ? px(lvl.px) : q ? "–" : "") : px(Math.max(0, d === "buy" ? model * 1.01 : model * 0.99));
    const tone = d === "sell" ? (s === "call" ? " rb-up" : " rb-down") : "";
    return (
      <td
        className={`px${tone}${on(s, d)}${live ? "" : " model"}`}
        onClick={() => onPick(r, s, d)}
        title={`${d === "buy" ? "Buy" : "Sell"} this ${s}${lvl ? ` at ${px(lvl.px)} (${lvl.qty} available)` : live ? ": set your own price" : " (model price)"}`}
      >
        {text}
      </td>
    );
  };
  return (
    <>
      {spotRow && (
        <tr className="spotrow">
          <td colSpan={9} />
        </tr>
      )}
      <tr className={pick?.strike === r.strike ? "sel" : undefined}>
        <td className="opt rb-faint">{r.delta.toFixed(2)}</td>
        <td className="opt rb-faint">{Math.round(r.above * 100)}%</td>
        {cell("call", "sell")}
        {cell("call", "buy")}
        <td className="k">{fmtK(asset, r.strike)}</td>
        {cell("put", "sell")}
        {cell("put", "buy")}
        <td className="opt rb-faint">{Math.round((1 - r.above) * 100)}%</td>
        <td className="opt rb-faint">{(r.delta - 1).toFixed(2)}</td>
      </tr>
    </>
  );
}

function Stat({ k, v, sub, subClass }: { k: string; v: string; sub?: string; subClass?: string }) {
  return (
    <div className="stat">
      <small>{k}</small>
      <b className="rb-num">
        {v} {sub ? <span className={subClass}>{sub}</span> : null}
      </b>
    </div>
  );
}

/**
 * Cost and risk for the ticket. Fully collateralised: a buyer's worst case is
 * the premium; a writer locks the most the option can pay (one strike's worth,
 * calls capped there too) and keeps the premium.
 */
function Summary({ asset, pick, dir, pxEach, qty, writing }: { asset: Asset; pick: Pick | null; dir: Dir; pxEach: number | null; qty: number; writing: boolean }) {
  if (!pick || pxEach === null || !isFinite(pxEach)) return null;
  const prem = pxEach * qty;
  const be = pick.side === "call" ? pick.strike + pxEach : pick.strike - pxEach;
  return (
    <div className="sum">
      {dir === "buy" ? (
        <>
          <div className="rb-row">
            <span>you pay</span>
            <b>${prem.toFixed(2)}</b>
          </div>
          <div className="rb-row">
            <span>most you can lose</span>
            <b>${prem.toFixed(2)}</b>
          </div>
        </>
      ) : (
        <>
          <div className="rb-row">
            <span>you receive</span>
            <b>${prem.toFixed(2)}</b>
          </div>
          {writing && (
            <div className="rb-row">
              <span>collateral locked</span>
              <b>${(pick.strike * qty).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b>
            </div>
          )}
        </>
      )}
      <div className="rb-row">
        <span>break-even at expiry</span>
        <b>${asset === "HYPE" ? be.toFixed(2) : be.toLocaleString("en-US", { maximumFractionDigits: 2 })}</b>
      </div>
    </div>
  );
}

/** Profit or loss at expiry across ±3% of spot. */
function Payoff({ asset, pick, dir, pxEach, qty, spot }: { asset: Asset; pick: Pick; dir: Dir; pxEach: number; qty: number; spot: number }) {
  const W = 296;
  const H = 92;
  const lo = spot * 0.97;
  const hi = spot * 1.03;
  const n = 60;
  const pnl = (s: number) => {
    const pay = pick.side === "call" ? Math.min(Math.max(0, s - pick.strike), pick.strike) : Math.max(0, pick.strike - s);
    return (dir === "buy" ? pay - pxEach : pxEach - pay) * Math.max(qty, 1);
  };
  const pts = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n).map((s) => [s, pnl(s)] as const);
  const ys = pts.map((p) => p[1]);
  const top = Math.max(...ys, 0.0001);
  const bot = Math.min(...ys, -0.0001);
  const x = (s: number) => ((s - lo) / (hi - lo)) * W;
  const y = (v: number) => 8 + ((top - v) / (top - bot)) * (H - 16);
  const line = pts.map(([s, v]) => `${x(s).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <div className="payoff">
      <div className="rb-row">
        <span>profit at expiry</span>
        <span className="rb-faint">{asset} {spotFmt(lo)} – {spotFmt(hi)}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" aria-label="Profit or loss at expiry">
        <defs>
          <clipPath id="above">
            <rect x="0" y="0" width={W} height={y(0)} />
          </clipPath>
          <clipPath id="below">
            <rect x="0" y={y(0)} width={W} height={H} />
          </clipPath>
        </defs>
        <line x1="0" x2={W} y1={y(0)} y2={y(0)} stroke="rgba(147,217,238,.25)" />
        <line x1={x(spot)} x2={x(spot)} y1="0" y2={H} stroke="rgba(52,183,221,.6)" strokeDasharray="2 3" />
        <polyline points={line} fill="none" stroke="#3FD3A0" strokeWidth="2" clipPath="url(#above)" vectorEffect="non-scaling-stroke" />
        <polyline points={line} fill="none" stroke="#FF6B7A" strokeWidth="2" clipPath="url(#below)" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

/** Real one-minute closes of `asset` from Hyperliquid, refreshed every 20 s. */
function useCandles(asset: Asset) {
  const [bars, setBars] = useState<{ t: number; c: number }[]>([]);
  useEffect(() => {
    let alive = true;
    setBars([]);
    const load = () =>
      fetch(`/api/candles?asset=${asset}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => alive && j?.asset === asset && j?.candles && setBars(j.candles))
        .catch(() => {});
    load();
    const t = setInterval(load, 20_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [asset]);
  return bars;
}

/** Every listed asset's price for the markets column, every 10 s. */
function useAllPrices() {
  const [ps, setPs] = useState<Partial<Record<Asset, Price>>>({});
  useEffect(() => {
    let alive = true;
    const load = () =>
      Promise.all(
        ASSETS.map((a) =>
          fetch(`/api/price?asset=${a.sym}`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        ),
      ).then((rows) => {
        if (!alive) return;
        const next: Partial<Record<Asset, Price>> = {};
        rows.forEach((j, i) => j?.price && (next[ASSETS[i].sym] = j));
        setPs(next);
      });
    load();
    const t = setInterval(load, 10_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return ps;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/**
 * Two hours of real price, the strike grid as dashed gold lines, and the time
 * left to this series' expiry drawn to the right of "now".
 */
function Chart({ asset, bars, spot, strikes, picked, left: leftSecs, now, tall }: { asset: Asset; bars: { t: number; c: number }[]; spot: number | null; strikes: number[]; picked: number | null; left: number; now: number | null; tall: boolean }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const H = tall ? 520 : 300;
  const pts = spot && bars.length ? [...bars.map((b) => ({ t: b.t + 60_000, c: b.c })), { t: now ?? Date.now(), c: spot }] : [];
  const tNow = now ?? Date.now();
  const left = leftSecs * 1000;
  const ahead = Math.min(left, 40 * 60_000);
  const t0 = tNow - 60 * 60_000;
  const t1 = tNow + Math.max(ahead, 15 * 60_000);
  const shown = strikes.length > 6 ? strikes.filter((_, i) => i >= 2 && i <= strikes.length - 3) : strikes;
  const vals = [...pts.map((p) => p.c), ...shown];
  const lo = vals.length ? Math.min(...vals) : 0;
  const hi = vals.length ? Math.max(...vals) : 1;
  const pad = (hi - lo) * 0.08 || 0.1;
  const R = 64;
  const x = (t: number) => ((t - t0) / (t1 - t0)) * (W - R);
  const y = (v: number) => H - 26 - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * (H - 50);
  const line = pts.filter((p) => p.t >= t0).map((p) => `${x(p.t).toFixed(1)},${y(p.c).toFixed(1)}`).join(" ");
  const expX = left <= ahead ? x(tNow + left) : null;
  const ticks = [-45, -30, -15].map((m) => Math.floor((tNow + m * 60_000) / 300_000) * 300_000);

  return (
    <div className="chart" ref={ref} style={{ height: H }}>
      {W > 0 && pts.length > 1 && (
        <svg width={W} height={H}>
          <defs>
            <linearGradient id="rbfill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="rgba(201,162,74,.2)" />
              <stop offset="1" stopColor="rgba(201,162,74,0)" />
            </linearGradient>
          </defs>
          <rect x={x(tNow)} y="0" width={W - R - x(tNow)} height={H} fill="rgba(52,183,221,.035)" />
          {shown.map((k) => (
            <g key={k}>
              <line x1="0" x2={W - R} y1={y(k)} y2={y(k)} stroke={k === picked ? "rgba(52,183,221,.8)" : "rgba(201,162,74,.28)"} strokeDasharray={k === picked ? "0" : "3 5"} />
              <text x={W - R + 8} y={y(k) + 4} fill={k === picked ? "#93D9EE" : "rgba(226,194,122,.85)"} fontFamily="var(--font-mono)" fontSize="11">
                {fmtK(asset, k)}
              </text>
            </g>
          ))}
          {ticks.filter((t) => x(t) > 24 && x(t) < x(tNow) - 70).map((t) => (
            <text key={t} x={x(t)} y={H - 8} fill="rgba(248,247,244,.35)" fontFamily="var(--font-mono)" fontSize="10" textAnchor="middle">
              {hhmm(t)}
            </text>
          ))}
          <polyline points={`${line} ${x(tNow)},${H} ${x(pts[0].t < t0 ? t0 : pts[0].t)},${H}`} fill="url(#rbfill)" stroke="none" />
          <polyline points={line} fill="none" stroke="#E2C27A" strokeWidth="2.2" strokeLinejoin="round" />
          <line x1={x(tNow)} x2={x(tNow)} y1="12" y2={H - 22} stroke="rgba(52,183,221,.7)" />
          <text x={x(tNow) - 6} y="22" fill="#93D9EE" fontFamily="var(--font-mono)" fontSize="11" textAnchor="end">
            now
          </text>
          <circle cx={x(tNow)} cy={y(spot!)} r="5" fill="#34B7DD" />
          {expX !== null ? (
            <>
              <line x1={expX} x2={expX} y1="12" y2={H - 22} stroke="rgba(147,217,238,.45)" strokeDasharray="2 4" />
              <text x={expX - 6} y={H - 8} fill="#93D9EE" fontFamily="var(--font-mono)" fontSize="11" textAnchor="end">
                expiry {hhmm(tNow + left)}
              </text>
            </>
          ) : (
            <text x={W - R - 6} y={H - 8} fill="#93D9EE" fontFamily="var(--font-mono)" fontSize="11" textAnchor="end">
              expiry {hhmm(tNow + left)} →
            </text>
          )}
        </svg>
      )}
      {!(W > 0 && pts.length > 1) && <div className="loading rb-mono rb-faint">Reading Hyperliquid…</div>}
    </div>
  );
}

const hhmm = (t: number) => {
  const d = new Date(t);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};
/** A spot price: cents under $1,000, whole dollars with separators above. */
const spotFmt = (v: number) => (v >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2));
const pct = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(1)}%`;
