"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isAddress, type Address } from "viem";
import { EXPLORER, IS_MAINNET, CASH } from "@/lib/elysium";
import { DUELS, DUELS_ON, assetOf, type Asset } from "@/lib/book";
import { assetName, strikeText, whenText, shortAddr, usd, payoutOf, type Duel } from "@/lib/duelRead";
import { useAccount, connect, useHasWallet } from "@/app/wallet";
import { duelCreate, explain } from "./bookTx";
import { Nav, Footer, useNow, usePrice } from "./Chrome";

/**
 * /duel: call where a price ends, back it, send the link. One person takes
 * the other side; the contract holds both stakes and pays the winner from
 * Hyperliquid's price at the end time. No vault, no market maker: every duel
 * is funded by its two sides.
 */

const ENDS = [
  { label: "15 min", s: 15 * 60, round: 60 },
  { label: "1 hour", s: 3600, round: 300 },
  { label: "4 hours", s: 4 * 3600, round: 900 },
  { label: "1 day", s: 86_400, round: 900 },
] as const;

type Settings = { feeBps: number; maxStake: number; paused: boolean; assets: Asset[] };

/** Settings + the newest duels, from /api/duels (one cached read for every viewer). */
export function useDuelBoard(everyMs = 15_000) {
  const [s, setS] = useState<{ settings: Settings; recent: Duel[] } | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    if (!DUELS_ON) return;
    let on = true;
    const load = () =>
      fetch("/api/duels")
        .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
        .then((j) => on && j.settings && (setS({ settings: j.settings, recent: j.recent }), setErr(false)))
        .catch(() => on && setErr(true));
    load();
    const t = setInterval(load, everyMs);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [everyMs]);
  return { board: s, err };
}
export const useDuelSettings = () => useDuelBoard(60_000).board?.settings ?? null;

export default function Duels() {
  const router = useRouter();
  const [account, setAccount] = useAccount();
  const { board } = useDuelBoard();
  const settings = board?.settings ?? null;
  const open = settings?.assets ?? [];
  const [asset, setAsset] = useState<Asset>("HYPE");
  const price = usePrice(3000, asset);
  const nowMs = useNow();
  const [above, setAbove] = useState(true);
  const [strike, setStrike] = useState("");
  const [touched, setTouched] = useState(false);
  const [end, setEnd] = useState(1);
  const [stake, setStake] = useState("10");
  const [theirs, setTheirs] = useState("");
  const [only, setOnly] = useState("");
  const [showOnly, setShowOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (open.length && !open.includes(asset)) setAsset(open[0]);
  }, [open, asset]);

  // The line starts at the live price, rounded to the asset's steps, until you move it.
  const dp = assetOf(asset).dp;
  useEffect(() => {
    if (!touched && price) setStrike(price.price.toFixed(dp));
  }, [price, touched, dp]);

  const now = Math.floor((nowMs ?? Date.now()) / 1000);
  const e = ENDS[end];
  const expiry = Math.ceil((now + e.s) / e.round) * e.round;
  const takeBy = Math.min(expiry - 60, now + Math.floor((expiry - now) / 2));

  const k = Number(strike) || 0;
  const mine = Number(stake) || 0;
  const other = theirs === "" ? mine : Number(theirs) || 0;
  const cap = settings?.maxStake ?? 0;
  const fee = settings?.feeBps ?? 100;
  const onlyOk = !only || isAddress(only);
  const problem =
    !DUELS_ON || !settings
      ? "Loading…"
      : settings.paused
        ? "Duels are paused"
        : k <= 0
          ? "Set the price"
          : mine <= 0 || other <= 0
            ? "Set both stakes"
            : mine > cap || other > cap
              ? `Max ${usd(cap)} a side in the beta`
              : !onlyOk
                ? "That wallet address isn't valid"
                : null;

  const nudge = (pct: number) => {
    setTouched(true);
    const base = k || price?.price || 0;
    setStrike((base * (1 + pct)).toFixed(dp));
  };

  const go = useCallback(async () => {
    if (!account || problem) return;
    setBusy(true);
    setErr(null);
    try {
      // Re-time at the moment of signing, so a form left open still makes a valid duel.
      const t = Math.floor(Date.now() / 1000);
      const ex = Math.ceil((t + e.s) / e.round) * e.round;
      const tb = Math.min(ex - 60, t + Math.floor((ex - t) / 2));
      const { id } = await duelCreate(account, { asset, strike: k, above, expiry: ex, takeBy: tb, stake: mine, theirStake: other, only: only ? (only as Address) : null });
      router.push(`/d/${id}?new=1`);
    } catch (e2) {
      setErr(e2 instanceof Error && !("walk" in e2) ? e2.message : explain(e2));
      setBusy(false);
    }
  }, [account, problem, e, asset, k, above, mine, other, only, router]);

  return (
    <div className="rb rb-duel">
      <Nav />
      <main className="dwrap">
        <section className="top">
          <div className="lede">
            <div className="rb-kicker">duels · Elysium {IS_MAINNET ? "mainnet beta" : "testnet"}</div>
            <h1>
              Call it. Back it.
              <br />
              <em>Send the link.</em>
            </h1>
            <p className="rb-mute">
              Say where {assetName(asset)} ends, put {CASH} on it and post the link. One person takes the other side. At the end time the contract reads
              Hyperliquid&apos;s price and pays the winner. Nobody else is involved: no house, no vault, no market maker.
            </p>
            <ol className="how">
              <li>
                <span>
                <b>Make the call.</b> Above or below a price, at a time you pick, for a stake you pick. Even money or your own odds.
              </span></li>
              <li>
                <span>
                <b>Share it.</b> Your duel gets its own page and an X card. Anyone can take it, or only the wallet you name.
              </span></li>
              <li>
                <span>
                <b>Get paid.</b> Settled on the same Hyperliquid candle as the options book. Winner takes both stakes, less a {(fee / 100).toFixed(0)}% fee.
              </span></li>
            </ol>
          </div>

          <div className="ticket rb-panel">
            {!DUELS_ON ? (
              <p className="rb-mono rb-faint why">Duels open soon.</p>
            ) : (
              <>
                {open.length > 1 && (
                  <div className="rb-tabs" role="tablist" aria-label="Market">
                    {open.map((a) => (
                      <button key={a} role="tab" aria-selected={asset === a} className={asset === a ? "on" : undefined} onClick={() => (setAsset(a), setTouched(false))}>
                        {assetName(a)}
                      </button>
                    ))}
                  </div>
                )}
                <div className="live rb-mono">
                  <span className="rb-faint">{assetName(asset)} now</span>
                  <b className="rb-num">{price ? strikeText(asset, price.price) : "–"}</b>
                </div>

                <div>
                  <span className="rb-label">I say {assetName(asset)} ends</span>
                  <div className="rb-seg">
                    <button className={above ? "buy" : undefined} onClick={() => setAbove(true)}>
                      Above
                    </button>
                    <button className={!above ? "sell" : undefined} onClick={() => setAbove(false)}>
                      Below
                    </button>
                  </div>
                </div>

                <div>
                  <label className="rb-label" htmlFor="k">
                    this price
                  </label>
                  <div className="rb-field">
                    <input id="k" inputMode="decimal" value={strike} onChange={(ev) => (setTouched(true), setStrike(ev.target.value.replace(/[^0-9.]/g, "")))} />
                    <span className="nudge">
                      <button className="rb-mono" onClick={() => nudge(-0.01)}>
                        −1%
                      </button>
                      <button className="rb-mono" onClick={() => (setTouched(false), price && setStrike(price.price.toFixed(dp)))}>
                        now
                      </button>
                      <button className="rb-mono" onClick={() => nudge(0.01)}>
                        +1%
                      </button>
                    </span>
                  </div>
                </div>

                <div>
                  <span className="rb-label">in</span>
                  <div className="rb-seg four">
                    {ENDS.map((x, i) => (
                      <button key={x.label} className={end === i ? "on" : undefined} onClick={() => setEnd(i)}>
                        {x.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="two">
                  <div>
                    <label className="rb-label" htmlFor="me">
                      I put up
                    </label>
                    <div className="rb-field">
                      <input id="me" inputMode="decimal" value={stake} onChange={(ev) => setStake(ev.target.value.replace(/[^0-9.]/g, ""))} />
                      <small>{CASH}</small>
                    </div>
                  </div>
                  <div>
                    <label className="rb-label" htmlFor="them">
                      they put up
                    </label>
                    <div className="rb-field">
                      <input id="them" inputMode="decimal" placeholder={stake || "0"} value={theirs} onChange={(ev) => setTheirs(ev.target.value.replace(/[^0-9.]/g, ""))} />
                      <small>{theirs === "" ? "even" : CASH}</small>
                    </div>
                  </div>
                </div>

                {showOnly ? (
                  <div>
                    <label className="rb-label" htmlFor="only">
                      only this wallet can take it
                    </label>
                    <div className="rb-field">
                      <input id="only" placeholder="0x…" value={only} onChange={(ev) => setOnly(ev.target.value.trim())} />
                    </div>
                  </div>
                ) : (
                  <button className="linkish rb-mono" onClick={() => setShowOnly(true)}>
                    + Challenge one wallet
                  </button>
                )}

                <dl className="rb-mono rb-num sum">
                  <div>
                    <dt>ends at</dt>
                    <dd>{nowMs ? whenText(expiry) : "–"}</dd>
                  </div>
                  <div>
                    <dt>open to take until</dt>
                    <dd>{nowMs ? whenText(takeBy).replace(/, .*/, "") : "–"}</dd>
                  </div>
                  <div>
                    <dt>winner gets</dt>
                    <dd>{mine > 0 && other > 0 ? `$${payoutOf({ makerStake: mine, takerStake: other }, fee).toFixed(2)}` : "–"}</dd>
                  </div>
                </dl>

                {account ? (
                  <button className="rb-btn big" disabled={busy || !!problem} onClick={go}>
                    {busy ? "Confirm in your wallet…" : (problem ?? `Open the duel · ${usd(mine)}`)}
                  </button>
                ) : (
                  <ConnectButton onConnected={setAccount} />
                )}
                {err ? (
                  <p className="rb-mono rb-down why">{err}</p>
                ) : (
                  <p className="rb-mono rb-faint why">
                    Your stake sits in the duel contract until someone takes it or you cancel. If nobody takes it, it comes back to you. Exact tie: both refunded.
                    Not available to US persons or where this is restricted.
                  </p>
                )}
              </>
            )}
          </div>
        </section>

        {DUELS_ON && <Board list={board?.recent ?? null} />}
      </main>
      <Footer />
    </div>
  );
}

/** Open duels anyone can take, then the latest results. */
function Board({ list }: { list: Duel[] | null }) {
  const nowMs = useNow();
  const now = Math.floor((nowMs ?? Date.now()) / 1000);
  const { takeable, done } = useMemo(() => {
    const l = list ?? [];
    return {
      takeable: l.filter((d) => d.state === "open" && now <= d.takeBy && !d.only),
      done: l.filter((d) => d.state === "settled").slice(0, 8),
    };
  }, [list, now]);

  return (
    <section className="board">
      <div className="col">
        <div className="hd">
          <div className="rb-kicker">open duels</div>
          <span className="rb-faint rb-mono">take the other side</span>
        </div>
        {list === null && <div className="empty rb-mono rb-faint">Reading Elysium…</div>}
        {list && takeable.length === 0 && <div className="empty rb-mono rb-faint">No open duels right now. Make the first call.</div>}
        {takeable.map((d) => (
          <Link key={d.id} href={`/d/${d.id}`} className="row rb-panel">
            <span className="who rb-mono rb-faint">{shortAddr(d.maker)} says</span>
            <span className="call">
              {assetName(d.asset)} <b className={d.makerAbove ? "rb-up" : "rb-down"}>{d.makerAbove ? "above" : "below"}</b> {strikeText(d.asset, d.strike)}
            </span>
            <span className="rb-mono rb-mute">{whenText(d.expiry)}</span>
            <span className="rb-mono rb-num">
              {usd(d.makerStake)} vs <b>{usd(d.takerStake)}</b>
            </span>
            <span className="go rb-mono">Take {d.makerAbove ? "below" : "above"} →</span>
          </Link>
        ))}
      </div>
      <div className="col">
        <div className="hd">
          <div className="rb-kicker">settled</div>
          <span className="rb-faint rb-mono">paid by the contract</span>
        </div>
        {list && done.length === 0 && <div className="empty rb-mono rb-faint">No settled duels yet.</div>}
        {done.map((d) => (
          <Link key={d.id} href={`/d/${d.id}`} className="row rb-panel">
            <span className="call">
              {assetName(d.asset)} {d.makerAbove ? "above" : "below"} {strikeText(d.asset, d.strike)}
            </span>
            <span className="rb-mono rb-mute">ended {d.settlePrice !== null ? strikeText(d.asset, d.settlePrice) : "–"}</span>
            <span className="rb-mono rb-gold">{d.winner === "tie" ? "tie, refunded" : `${shortAddr(d.winner === "maker" ? d.maker : d.taker!)} won`}</span>
          </Link>
        ))}
        <p className="rb-mono rb-faint small">
          Every duel is a record in the{" "}
          <a className="rb-cy" href={`${EXPLORER}/address/${DUELS}`} target="_blank" rel="noreferrer">
            duel contract
          </a>{" "}
          on Elysium.
        </p>
      </div>
    </section>
  );
}

export function ConnectButton({ onConnected }: { onConnected: (a: Address) => void }) {
  const has = useHasWallet();
  const [err, setErr] = useState<string | null>(null);
  if (!has)
    return (
      <Link className="rb-btn big" href={IS_MAINNET ? "/docs/quickstart" : "/wallet"}>
        Get a wallet
      </Link>
    );
  return (
    <>
      <button className="rb-btn big" onClick={() => connect().then(onConnected).catch((e) => setErr(explain(e)))}>
        Connect wallet
      </button>
      {err && <p className="rb-mono rb-down why">{err}</p>}
    </>
  );
}
