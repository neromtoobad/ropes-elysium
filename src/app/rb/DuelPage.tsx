"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { EXPLORER, IS_MAINNET, CASH } from "@/lib/elysium";
import { DUELS } from "@/lib/book";
import { assetName, strikeText, whenText, shortAddr, usd, payoutOf, type Duel } from "@/lib/duelRead";
import { useAccount } from "@/app/wallet";
import { duelTake, duelCancel, duelSettle, explain } from "./bookTx";
import { Nav, Footer, useNow, usePrice } from "./Chrome";
import { ConnectButton, useDuelSettings } from "./Duels";

const BASE = process.env.NEXT_PUBLIC_BASE_URL ?? "https://playropes.xyz";
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function clock(s: number) {
  if (s <= 0) return "0s";
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

/** /d/<id>: one duel, live. Take it, cancel it, settle it, share it. */
export default function DuelPage({ id }: { id: number }) {
  const [account, setAccount] = useAccount();
  const [d, setD] = useState<Duel | null | undefined>(undefined);
  const settings = useDuelSettings();
  const fee = settings?.feeBps ?? 100;
  const nowMs = useNow();
  const price = usePrice(3000, d?.asset ?? "HYPE");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [fresh, setFresh] = useState(false);

  const load = useCallback(
    () =>
      fetch(`/api/duels?id=${id}`)
        .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
        .then((j) => setD(j.duel ?? null))
        .catch(() => setD((x) => x)), // keep what we have; the next poll retries
    [id],
  );
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    setFresh(new URLSearchParams(window.location.search).has("new"));
    return () => clearInterval(t);
  }, [load]);

  const act = useCallback(
    async (what: "take" | "cancel" | "settle") => {
      if (!account || !d) return;
      setBusy(true);
      setMsg(null);
      try {
        const tx = what === "take" ? await duelTake(account, d.id, d.takerStake) : what === "cancel" ? await duelCancel(account, d.id) : await duelSettle(account, d.id);
        setMsg({ ok: true, text: what === "take" ? "You're in. It settles at the end time." : what === "cancel" ? "Cancelled. The stake is back in the maker's wallet." : "Settled. The winner has been paid.", tx });
        await load();
      } catch (e) {
        setMsg({ ok: false, text: e instanceof Error && !("walk" in e) ? e.message : explain(e) });
      } finally {
        setBusy(false);
      }
    },
    [account, d, load],
  );

  if (d === undefined || d === null) {
    return (
      <div className="rb rb-duel">
        <Nav />
        <main className="one">
          <div className="rb-kicker">duel #{id}</div>
          <h1>{d === null ? "No duel here." : "Reading Elysium…"}</h1>
          {d === null && (
            <Link className="rb-btn big" href="/duel">
              Make a call
            </Link>
          )}
        </main>
        <Footer />
      </div>
    );
  }

  const now = Math.floor((nowMs ?? Date.now()) / 1000);
  const name = assetName(d.asset);
  const mSide = d.makerAbove ? "above" : "below";
  const tSide = d.makerAbove ? "below" : "above";
  const isMaker = same(account, d.maker);
  const isTaker = same(account, d.taker);
  const canTake = d.state === "open" && now <= d.takeBy && !isMaker && (!d.only || same(account, d.only));
  const pot = payoutOf(d, fee);
  const live = price?.price ?? null;
  const leading = live === null || live === d.strike ? null : (live > d.strike) === d.makerAbove ? "maker" : "taker";
  const url = `${BASE}/d/${d.id}`;

  const shareText =
    d.state === "settled" && d.winner !== "tie" && (isMaker || isTaker) && ((d.winner === "maker") === isMaker)
      ? `Called it. ${name} ended ${d.winner === "maker" ? mSide : tSide} ${strikeText(d.asset, d.strike)} and the contract paid me $${pot.toFixed(2)} on @PlayRopes.`
      : isMaker && d.state === "open"
        ? `I say ${name} ends ${mSide} ${strikeText(d.asset, d.strike)} at ${whenText(d.expiry).replace(/, .*/, "")}. ${usd(d.makerStake)} on it.\n\nWho's taking the other side? Duels on @PlayRopes, settled on Hyperliquid's price.`
        : `${shortAddr(d.maker)} says ${name} ends ${mSide} ${strikeText(d.asset, d.strike)}. ${usd(d.makerStake)} vs ${usd(d.takerStake)} on @PlayRopes.`;
  const intent = `https://x.com/intent/post?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(url)}`;

  const status =
    d.state === "open"
      ? now > d.takeBy
        ? "Nobody took it in time. The maker's stake goes back to them."
        : `Open to take for ${clock(d.takeBy - now)}${d.only ? `, by ${shortAddr(d.only)} only` : ""}.`
      : d.state === "taken"
        ? now < d.expiry
          ? `Live. Ends in ${clock(d.expiry - now)}.`
          : now < d.expiry + 600
            ? `Ended. The price is final at ${whenText(d.expiry + 600).replace(/, .*/, "")}, then the winner is paid.`
            : "Price final. Paying the winner…"
        : d.state === "settled"
          ? d.winner === "tie"
            ? `${name} ended at exactly ${strikeText(d.asset, d.settlePrice!)}. Both stakes refunded.`
            : `${name} ended at ${strikeText(d.asset, d.settlePrice!)}. ${shortAddr(d.winner === "maker" ? d.maker : d.taker!)} won $${pot.toFixed(2)}.`
          : d.state === "cancelled"
            ? "Cancelled. The stake went back to the maker."
            : "Voided: no price in 3 days. Both stakes refunded.";

  return (
    <div className="rb rb-duel">
      <Nav />
      <main className="one">
        <div className="rb-kicker">
          duel #{d.id} · Elysium {IS_MAINNET ? "mainnet beta" : "testnet"}
        </div>
        <h1>
          <span className="rb-faint">{isMaker ? "You say" : `${shortAddr(d.maker)} says`}</span> {name} ends <em className={d.makerAbove ? "rb-up" : "rb-down"}>{mSide}</em>{" "}
          {strikeText(d.asset, d.strike)}
        </h1>
        <p className="when rb-mono rb-mute">at {whenText(d.expiry)}</p>

        {fresh && isMaker && d.state === "open" && (
          <div className="fresh rb-panel">
            <b>Your duel is open.</b> Post the link so someone takes the other side.
            <a className="rb-btn" href={intent} target="_blank" rel="noreferrer">
              Post on X
            </a>
          </div>
        )}

        <section className="face">
          <Side label={mSide} who={isMaker ? "you" : shortAddr(d.maker)} stake={d.makerStake} won={d.winner === "maker"} lead={d.state === "taken" && now < d.expiry && leading === "maker"} />
          <div className="mid rb-mono">
            <span className="rb-faint">{d.state === "settled" ? "ended at" : `${name} now`}</span>
            <b className="rb-num">{d.state === "settled" ? strikeText(d.asset, d.settlePrice!) : live !== null ? strikeText(d.asset, live) : "–"}</b>
            <span className="rb-faint">line {strikeText(d.asset, d.strike)}</span>
          </div>
          <Side
            label={tSide}
            who={d.taker ? (isTaker ? "you" : shortAddr(d.taker)) : d.only ? `${shortAddr(d.only)}?` : "open"}
            stake={d.takerStake}
            won={d.winner === "taker"}
            lead={d.state === "taken" && now < d.expiry && leading === "taker"}
            empty={!d.taker}
          />
        </section>

        <p className="status rb-mono">{status}</p>

        <div className="acts">
          {d.state === "open" && now <= d.takeBy && !isMaker && (
            account ? (
              <button className="rb-btn big" disabled={busy || !canTake} onClick={() => act("take")}>
                {busy ? "Confirm in your wallet…" : canTake ? `Take ${tSide} · put up ${usd(d.takerStake)}` : "This duel is for another wallet"}
              </button>
            ) : (
              <ConnectButton onConnected={setAccount} />
            )
          )}
          {d.state === "open" && (isMaker || now > d.takeBy) && account && (
            <button className="rb-btn big ghost" disabled={busy} onClick={() => act("cancel")}>
              {busy ? "Confirm in your wallet…" : isMaker ? "Cancel and refund me" : "Refund the maker"}
            </button>
          )}
          {d.state === "taken" && now >= d.expiry + 600 && account && (
            <button className="rb-btn big" disabled={busy} onClick={() => act("settle")}>
              {busy ? "Confirm in your wallet…" : "Settle now"}
            </button>
          )}
          <a className="rb-btn big ghost" href={intent} target="_blank" rel="noreferrer">
            Share on X
          </a>
          <button
            className="rb-btn big ghost"
            onClick={() =>
              navigator.clipboard?.writeText(url).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }, () => {})
            }
          >
            {copied ? "Copied" : "Copy link"}
          </button>
        </div>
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

        <dl className="rules rb-mono">
          <div>
            <dt>winner gets</dt>
            <dd>
              ${pot.toFixed(2)} {CASH} <span className="rb-faint">(both stakes, less {(fee / 100).toFixed(0)}%)</span>
            </dd>
          </div>
          <div>
            <dt>settles on</dt>
            <dd>Hyperliquid&apos;s 1-minute candle open at {whenText(d.expiry).replace(/, .*/, "")}, posted on Elysium, final 10 minutes later. The same price the options book uses.</dd>
          </div>
          <div>
            <dt>if it&apos;s exactly the line</dt>
            <dd>Both stakes refunded, no fee.</dd>
          </div>
          <div>
            <dt>if there&apos;s no price</dt>
            <dd>After 3 days anyone can void it and both stakes go back.</dd>
          </div>
        </dl>
        <p className="rb-mono rb-faint small">
          Stakes are held by the{" "}
          <a className="rb-cy" href={`${EXPLORER}/address/${DUELS}`} target="_blank" rel="noreferrer">
            duel contract
          </a>
          , not by ROPES. Not available to US persons or where this is restricted. <Link href="/duel">Make your own call</Link>.
        </p>
      </main>
      <Footer />
    </div>
  );
}

function Side({ label, who, stake, won, lead, empty }: { label: string; who: string; stake: number; won: boolean; lead: boolean; empty?: boolean }) {
  return (
    <div className={`side rb-panel ${label === "above" ? "up" : "down"}${won ? " won" : ""}${empty ? " empty" : ""}`}>
      <span className="lab rb-mono">{label}</span>
      <b className="rb-num">{usd(stake)}</b>
      <span className="rb-mono rb-mute">{who}</span>
      {lead && <span className="tag rb-mono">winning now</span>}
      {won && <span className="tag rb-mono">won</span>}
    </div>
  );
}
