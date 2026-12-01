"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import type { VaultView, VaultWallet } from "@/lib/bookRead";
import { EXPLORER, IS_MAINNET, CASH } from "@/lib/elysium";
import { ASSETS, isAsset, fmtK, type Asset } from "@/lib/book";
import { useAccount, connect, useHasWallet } from "@/app/wallet";
import { vaultDeposit, vaultWithdraw, explain } from "./bookTx";
import { Nav, Footer, useNow } from "./Chrome";

/**
 * The backstop vaults, for liquidity providers. One per market (HYPE, BTC,
 * ETH): each quotes a bid and an ask around the model price on any series a
 * trader opens, so the book always has a price; depositors own it pro rata
 * and take both its spread and its risk.
 */
export default function Vault() {
  const [account, setAccount] = useAccount();
  const [asset, setAssetState] = useState<Asset>("HYPE");
  const { v, mine, refresh, err } = useVault(asset, account);
  const now = useNow();
  const [tab, setTab] = useState<"in" | "out">("in");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);

  // ?asset=BTC opens that vault; switching keeps the URL shareable.
  const setAsset = useCallback((a: Asset) => {
    setAssetState(a);
    setAmount("");
    setMsg(null);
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

  const n = Number(amount) || 0;
  // While an amount is typed, ask the keeper to keep the vault's price fresh (deposits need it under 10 s old).
  useEffect(() => {
    if (!account || n <= 0) return;
    const beat = () => void fetch(`/api/vault/live?asset=${asset}`, { method: "POST" }).catch(() => {});
    beat();
    const t = setInterval(beat, 10_000);
    return () => clearInterval(t);
  }, [account, n > 0, asset]); // eslint-disable-line react-hooks/exhaustive-deps

  const price = v?.sharePrice ?? 1;
  const max = tab === "in" ? (mine?.usdc ?? 0) : (mine?.value ?? 0);
  const over = n > max + 1e-9;
  const outOfIdle = tab === "out" && v && n > v.idle;
  const label = !account
    ? "Connect wallet"
    : busy
      ? wait
        ? "Refreshing the vault's price…"
        : "Confirm in your wallet…"
      : n <= 0
        ? "Enter an amount"
        : over
          ? tab === "in"
            ? `More than your ${CASH}`
            : "More than your stake"
          : outOfIdle
            ? `More than the vault's idle ${CASH}`
            : tab === "in"
              ? `Deposit ${fmt(n)} ${CASH}`
              : `Withdraw ${fmt(n)} ${CASH}`;

  const go = useCallback(async () => {
    if (!account || n <= 0) return;
    setBusy(true);
    setWait(false);
    setMsg(null);
    try {
      const onWait = () => setWait(true);
      const tx =
        tab === "in"
          ? await vaultDeposit(asset, account, n, onWait)
          : await vaultWithdraw(asset, account, mine && mine.value > 0 ? Math.min(1, n / mine.value) : 0, onWait);
      setMsg({ ok: true, text: tab === "in" ? "Deposited. Your shares are in the vault." : `Withdrawn. ${CASH} is in your wallet.`, tx });
      setAmount("");
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error && !("walk" in e) ? e.message : explain(e) });
    } finally {
      setBusy(false);
      setWait(false);
    }
  }, [account, n, tab, mine, refresh, asset]);

  const used = v ? Math.min(1, v.committed / Math.max(1, v.maxCommitted)) : 0;
  const nowS = (now ?? Date.now()) / 1000;

  return (
    <div className="rb rb-vault">
      <Nav />
      <main className="vwrap">
        <section className="top">
          <div className="lede">
            <div className="rb-kicker">backstop vaults · Elysium {IS_MAINNET ? "mainnet beta" : "testnet"}</div>
            <h1>Be the other side of the book.</h1>
            <p className="rb-mute">
              Each market has its own vault. It quotes a bid and an ask around the model price on any series a trader opens, so there is always a price to hit. Deposit {CASH}{" "}
              and you own a slice of it: the spread it earns and the options it holds. When traders are right, the vault pays.
              {IS_MAINNET ? " In the beta the vaults start empty: they quote only once people deposit." : ""}
            </p>
            <div className="rb-tabs assets" role="tablist" aria-label="Which vault">
              {ASSETS.map((a) => (
                <button key={a.sym} role="tab" aria-selected={asset === a.sym} className={asset === a.sym ? "on" : undefined} onClick={() => asset !== a.sym && setAsset(a.sym)}>
                  {a.sym} vault
                </button>
              ))}
            </div>
            <div className="stats rb-mono rb-num">
              <Stat k="vault value" v={v ? `$${fmt(v.nav)}` : "…"} sub={`${CASH}, options at model price`} />
              <Stat k="share price" v={v ? v.sharePrice.toFixed(6) : "…"} sub={v ? `${pct(v.sharePrice - 1)} since launch` : ""} subClass={v && v.sharePrice >= 1 ? "rb-up" : "rb-down"} />
              <Stat k="spread" v={v ? `±${v.halfSpreadPct}%` : "…"} sub={v ? `${v.quoteQty} ${asset} a side, ≤${v.maxPosition} a series` : ""} />
              <Stat k={`${asset} mark`} v={v?.mark ? `$${v.mark >= 1000 ? fmt(v.mark) : v.mark.toFixed(3)}` : "…"} sub={v?.markAgeSecs !== null && v?.markAgeSecs !== undefined ? `updated ${ago(v.markAgeSecs)} ago · σ ${(v.sigma * 100).toFixed(0)}%` : ""} />
            </div>
            <div className="use">
              <div className="rb-mono rb-faint row">
                <span>locked behind quotes and written options</span>
                <span className="rb-num">
                  ${fmt(v?.committed ?? 0)} of ${fmt(v?.maxCommitted ?? 0)} cap
                </span>
              </div>
              <div className="bar">
                <i style={{ width: `${Math.max(used * 100, used > 0 ? 1 : 0)}%` }} />
              </div>
              <div className="rb-mono rb-faint row">
                <span>idle, withdrawable now</span>
                <span className="rb-num">${fmt(v?.idle ?? 0)}</span>
              </div>
            </div>
            {err && <p className="rb-mono rb-down">Could not read the vault: {err}</p>}
          </div>

          <div className="ticket rb-panel">
            <div className="rb-seg">
              <button className={tab === "in" ? "on" : undefined} onClick={() => (setTab("in"), setAmount(""), setMsg(null))}>
                Deposit
              </button>
              <button className={tab === "out" ? "on" : undefined} onClick={() => (setTab("out"), setAmount(""), setMsg(null))}>
                Withdraw
              </button>
            </div>
            <div>
              <label className="rb-label" htmlFor="amt">
                {tab === "in" ? "deposit" : "withdraw"}
              </label>
              <div className="rb-field">
                <input id="amt" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
                <button className="max rb-mono" disabled={!account || max <= 0} onClick={() => setAmount(String(Math.floor(max * 100) / 100))}>
                  max
                </button>
                <small>{CASH}</small>
              </div>
            </div>
            <dl className="rb-mono rb-num sum">
              <div>
                <dt>{tab === "in" ? `your ${CASH}` : "your stake"}</dt>
                <dd>{account ? `$${fmt(max)}` : "–"}</dd>
              </div>
              <div>
                <dt>{tab === "in" ? "shares you get" : "shares burned"}</dt>
                <dd>{n > 0 ? fmt(n / price) : "–"}</dd>
              </div>
              <div>
                <dt>priced at</dt>
                <dd>{price.toFixed(6)} a share</dd>
              </div>
            </dl>
            {account ? (
              <button className="rb-btn big" disabled={busy || n <= 0 || over || !!outOfIdle} onClick={go}>
                {label}
              </button>
            ) : (
              <ConnectButton onConnected={setAccount} />
            )}
            {msg ? (
              <p className={`rb-mono why ${msg.ok ? "rb-up" : "rb-down"}`}>
                {msg.text}{" "}
                {msg.tx && (
                  <a className="rb-cy" href={`${EXPLORER}/tx/${msg.tx}`} target="_blank" rel="noreferrer">
                    view tx
                  </a>
                )}
              </p>
            ) : (
              <p className="rb-mono rb-faint why">
                {tab === "in"
                  ? `Shares are priced at the vault's value, with its options marked to Hyperliquid's price. First deposit asks for one ${CASH} approval.`
                  : `Paid from idle ${CASH} at the vault's value. What is locked behind open options frees up as they expire.`}
              </p>
            )}
            {account && mine && mine.shares > 0 && (
              <p className="rb-mono stake">
                You own {fmt(mine.shares)} shares · <b className="rb-num">${fmt(mine.value)}</b> · {v && v.totalShares > 0 ? ((mine.shares / v.totalShares) * 100).toFixed(2) : "0"}% of the vault
              </p>
            )}
            {account && mine && mine.usdc < 1 && tab === "in" && (
              <p className="rb-mono rb-faint why">
                {IS_MAINNET ? (
                  <>No USDC on Elysium yet. Bridge some first; the vault takes only the USDC listed on <Link href="/proof" className="rb-cy">/proof</Link>.</>
                ) : (
                  <>No tUSDC yet? <Link href="/trade" className="rb-cy">Mint 10k on /trade</Link>.</>
                )}
              </p>
            )}
          </div>
        </section>

        <section className="grid2">
          <div className="rb-panel box">
            <div className="hd">
              <div className="rb-kicker">what it holds</div>
              <small className="rb-mono rb-faint">{v ? `${v.series.length} series` : ""}</small>
            </div>
            {!v ? (
              <p className="rb-mono rb-faint pad">Reading the vault…</p>
            ) : v.series.length === 0 ? (
              <p className="rb-mono rb-faint pad">Nothing open. The vault quotes a series as soon as a trader opens it on /trade.</p>
            ) : (
              <table className="rb-mono rb-num">
                <thead>
                  <tr>
                    <th>option</th>
                    <th>expires</th>
                    <th>vault holds</th>
                    <th>model</th>
                    <th>its quote</th>
                  </tr>
                </thead>
                <tbody>
                  {v.series.map((s) => {
                    const net = s.long - s.short;
                    const left = s.expiry - nowS;
                    return (
                      <tr key={s.id}>
                        <td>
                          {fmtK(asset, s.strike)} {s.isCall ? "call" : "put"} <small className="rb-faint">#{s.id}</small>
                        </td>
                        <td className="rb-faint">{left > 0 ? `in ${dur(left)}` : s.settlementPrice !== null ? `settled ${fmtK(asset, s.settlementPrice)}` : "settling"}</td>
                        <td className={net > 0 ? "rb-up" : net < 0 ? "rb-down" : "rb-faint"}>{net === 0 ? "flat" : net > 0 ? `long ${net}` : `wrote ${-net}`}</td>
                        <td>{left > 0 && s.fair !== null ? `$${s.fair.toFixed(3)}` : s.payoff !== null ? `paid $${s.payoff.toFixed(3)}` : "–"}</td>
                        <td className="rb-faint">{left > 60 && s.bid !== null && s.ask !== null ? `${s.bid.toFixed(3)} / ${s.ask.toFixed(3)}` : "pulled"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="rb-panel box">
            <div className="hd">
              <div className="rb-kicker">flows</div>
              <small className="rb-mono rb-faint">last few days</small>
            </div>
            {!v ? (
              <p className="rb-mono rb-faint pad">…</p>
            ) : v.events.length === 0 ? (
              <p className="rb-mono rb-faint pad">No deposits or withdrawals yet.</p>
            ) : (
              <ul className="flows rb-mono rb-num">
                {v.events.map((e) => (
                  <li key={`${e.tx}${e.kind}${e.seriesId ?? ""}`}>
                    <span className={e.kind === "withdraw" ? "rb-down" : e.kind === "deposit" ? "rb-up" : "rb-cy"}>{e.kind === "harvest" ? "settled" : e.kind}</span>
                    <span>${fmt(e.amount)}</span>
                    <span className="rb-faint">{e.kind === "harvest" ? `series #${e.seriesId}` : short(e.who ?? "")}</span>
                    <a className="rb-faint" href={`${EXPLORER}/tx/${e.tx}`} target="_blank" rel="noreferrer">
                      tx
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="rb-panel box how">
          <div className="rb-kicker">how it makes and loses money</div>
          <ul className="rb-mute">
            <li>
              <b>It earns the spread.</b> It buys {v ? `${v.halfSpreadPct}%` : "1%"} under the model price and sells {v ? `${v.halfSpreadPct}%` : "1%"} over it. Traders who post inside its quotes trade with each other instead.
            </li>
            <li>
              <b>It takes the other side.</b> When it sells a call and {asset} runs past the strike, it pays the difference at expiry. That loss comes out of the vault's value, and so out of every share.
            </li>
            <li>
              <b>Every option it writes is fully backed.</b> The most it can owe is locked when it writes, capped at {v ? `${v.maxPosition}` : "20"} options a series and ${v ? fmt(v.maxCommitted) : "50,000"} in total.
            </li>
            <li>
              <b>It never quotes a stale price.</b> Quotes use Hyperliquid's mark, pushed onchain by the keeper; the vault refuses one more than {v?.maxStaleSecs ?? 10} seconds old, pulls quotes a minute before expiry and when nobody is trading a series.
            </li>
            <li>
              <b>Withdrawals come from idle {CASH}.</b> Money behind open options returns as they settle. {IS_MAINNET ? "" : "This is testnet tUSDC: it has no value."}
            </li>
          </ul>
          <p className="rb-mono rb-faint small">
            Contract{" "}
            <a className="rb-cy" href={`${EXPLORER}/address/${v?.address ?? ""}`} target="_blank" rel="noreferrer">
              {short(v?.address ?? "")}
            </a>{" "}
            on the Elysium explorer. Quotes, fills and settlements are all onchain events.
          </p>
        </section>
      </main>
      <Footer />
    </div>
  );
}

function useVault(asset: Asset, account: Address | null) {
  const [v, setV] = useState<VaultView | null>(null);
  const [mine, setMine] = useState<VaultWallet | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const current = useRef(asset);
  current.current = asset;
  const load = useCallback(async () => {
    const r = await fetch(`/api/vault?asset=${asset}${account ? `&wallet=${account}` : ""}`, { cache: "no-store" }).catch(() => null);
    const j = r ? await r.json().catch(() => null) : null;
    if (asset !== current.current) return; // the viewer switched vaults while this was in flight
    if (!r?.ok || !j?.vault) return setErr(j?.error ?? "network");
    setErr(null);
    setV(j.vault);
    setMine(j.mine);
  }, [account, asset]);
  useEffect(() => {
    setV((old) => (old && old.asset !== asset ? null : old));
    setMine(null);
    void load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [load]);
  return { v, mine, err, refresh: () => void load() };
}

function ConnectButton({ onConnected }: { onConnected: (a: Address) => void }) {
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

function Stat({ k, v, sub, subClass }: { k: string; v: string; sub?: string; subClass?: string }) {
  return (
    <div className="st">
      <span className="k">{k}</span>
      <b>{v}</b>
      {sub && <small className={subClass ?? "rb-faint"}>{sub}</small>}
    </div>
  );
}

const fmt = (x: number) => x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(4)}%`;
const short = (a: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const ago = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`);
const dur = (s: number) => (s < 3600 ? `${Math.ceil(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86_400)}d`);
