"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { fmtK, type Asset, type Kind } from "@/lib/book";
import { IS_MAINNET } from "@/lib/elysium";
import type { Proposal } from "@/lib/ask/tools";

/**
 * "Ask the book": describe a view in plain words, get a trade priced on the
 * live book. The trace shows every read; the card's numbers come from code
 * (src/lib/strategy.ts), and nothing trades until you load a leg into the
 * ticket and sign it.
 */

interface Step { id: string; label: string; ok: boolean | null; summary?: string }
interface Answer { q: string; steps: Step[]; proposals: Proposal[]; text: string; notes: string[]; error: string | null; done: { ms: number; tokens: number; model: string } | null }

export type LoadLeg = (p: Proposal, leg: number) => void;

const EXAMPLES = (a: Asset) => [`${a} breaks out up this hour`, `${a} stays flat for 15 minutes`, `cheapest way to catch a big ${a} move either way`, "explain my last trade"];

export default function Ask({ asset, kind, account, onLoad, loaded }: { asset: Asset; kind: Kind; account: Address | null; onLoad: LoadLeg; loaded: { id: string; leg: number } | null }) {
  const [q, setQ] = useState("");
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    fetch("/api/ask", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => setReady(!!j?.ready))
      .catch(() => setReady(false));
  }, []);

  // ?ask=… pre-fills a question (shared links); it never runs on its own.
  useEffect(() => {
    const a = new URLSearchParams(window.location.search).get("ask");
    if (a) (setQ(a.slice(0, 300)), setOpen(true));
  }, []);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [answers]);

  const ask = useCallback(
    async (question: string) => {
      const text = question.trim();
      if (!text || busy) return;
      setOpen(true);
      setBusy(true);
      setQ("");
      const turns = answers.flatMap((a) => [
        { role: "user" as const, text: a.q },
        { role: "assistant" as const, text: [...a.proposals.map((p) => `[Proposed: ${p.name}, ${p.legs.map((l) => `${l.dir} ${l.qty} ${l.strike} ${l.isCall ? "call" : "put"}`).join(" + ")}]`), a.text].join("\n") },
      ]);
      const idx = answers.length;
      const patch = (f: (a: Answer) => Answer) => setAnswers((all) => all.map((a, i) => (i === idx ? f(a) : a)));
      setAnswers((all) => [...all, { q: text, steps: [], proposals: [], text: "", notes: [], error: null, done: null }]);
      abort.current = new AbortController();
      try {
        const r = await fetch("/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ q: text, asset, kind, wallet: account, turns }),
          signal: abort.current.signal,
        });
        if (!r.ok || !r.body) {
          const j = await r.json().catch(() => null);
          patch((a) => ({ ...a, error: j?.error ?? "Couldn't reach the copilot." }));
          return;
        }
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            const ev = JSON.parse(line);
            if (ev.t === "step") patch((a) => ({ ...a, steps: [...a.steps, { id: ev.id, label: ev.label, ok: null }] }));
            else if (ev.t === "step_done") patch((a) => ({ ...a, steps: a.steps.map((s) => (s.id === ev.id ? { ...s, ok: ev.ok, summary: ev.summary } : s)) }));
            else if (ev.t === "proposal") patch((a) => ({ ...a, proposals: [...a.proposals, ev.p] }));
            else if (ev.t === "note") patch((a) => ({ ...a, notes: [...a.notes, ev.text] }));
            else if (ev.t === "text") patch((a) => ({ ...a, text: ev.text }));
            else if (ev.t === "error") patch((a) => ({ ...a, error: ev.text }));
            else if (ev.t === "done") patch((a) => ({ ...a, done: { ms: ev.ms, tokens: ev.tokens, model: ev.model } }));
          }
        }
      } catch (e) {
        if ((e as Error).name !== "AbortError") patch((a) => ({ ...a, error: "Lost the connection. Try again." }));
      } finally {
        setBusy(false);
        abort.current = null;
        input.current?.focus();
      }
    },
    [answers, asset, kind, account, busy],
  );

  if (!ready) return null;

  return (
    <div className={`rb-ask${open && answers.length ? " open" : ""}`}>
      <form
        className="bar"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(q);
        }}
      >
        <span className="tag rb-mono">ask the book</span>
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => setOpen(true)}
          placeholder={`Describe your view: "${EXAMPLES(asset)[0]}"`}
          maxLength={600}
          aria-label="Describe your view and the copilot builds the trade"
        />
        {busy ? (
          <button type="button" className="go" onClick={() => abort.current?.abort()}>
            Stop
          </button>
        ) : (
          <button type="submit" className="go" disabled={!q.trim()}>
            Build it
          </button>
        )}
        {answers.length > 0 && (
          <button type="button" className="fold rb-mono" onClick={() => setOpen((o) => !o)} aria-label={open ? "Hide answers" : "Show answers"}>
            {open ? "hide" : `show ${answers.length}`}
          </button>
        )}
      </form>

      {open && !answers.length && (
        <div className="ex">
          {EXAMPLES(asset).map((e) => (
            <button key={e} className="rb-mono" onClick={() => void ask(e)} disabled={busy}>
              {e}
            </button>
          ))}
        </div>
      )}

      {open && answers.length > 0 && (
        <div className="log" ref={scroller}>
          {answers.map((a, i) => (
            <div className="turn" key={i}>
              <p className="you">{a.q}</p>
              {a.steps.length > 0 && (
                <ol className="trace rb-mono">
                  {a.steps.map((s) => (
                    <li key={s.id} className={s.ok === null ? "run" : s.ok ? "ok" : "bad"}>
                      <i aria-hidden />
                      <span>{s.label}</span>
                      {s.summary && <small>{s.summary}</small>}
                    </li>
                  ))}
                </ol>
              )}
              {!a.steps.length && !a.done && !a.error && <p className="rb-mono rb-faint think">Reading the book…</p>}
              {a.proposals.map((p) => (
                <Card key={p.id} p={p} onLoad={onLoad} loaded={loaded} />
              ))}
              {a.text && <p className="say">{a.text}</p>}
              {a.error && <p className="say rb-down">{a.error}</p>}
              {a.done && (
                <p className="meta rb-mono rb-faint">
                  {a.steps.length} {a.steps.length === 1 ? "read" : "reads"} · {(a.done.ms / 1000).toFixed(1)} s · {a.done.model} · numbers computed from the live book, not by the model
                </p>
              )}
            </div>
          ))}
          <p className="fine rb-mono rb-faint">{IS_MAINNET ? "Not advice." : "Testnet only."} It builds your view into a trade; it has no view of its own. You sign every leg.</p>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ the card */

function Card({ p, onLoad, loaded }: { p: Proposal; onLoad: LoadLeg; loaded: { id: string; leg: number } | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, p.expiry - now / 1000);
  const expired = left < 60;
  const stale = now - p.at > 90_000; // quotes move: say so after 90 s
  const m = p.math;
  const k$ = (v: number) => fmtK(p.asset, v);
  const usd = (v: number) => `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <div className="card">
      <div className="head">
        <div>
          <b>{p.name}</b>
          <small className="rb-mono rb-faint">
            {p.asset} · {p.kind} expiry, settles {new Date(p.expiry * 1000).toISOString().slice(11, 16)} UTC · {expired ? "expired" : `${Math.floor(left / 60)}m ${String(Math.floor(left % 60)).padStart(2, "0")}s left`}
          </small>
        </div>
        <span className="chance rb-mono" title="The model's odds (Black-Scholes on the vault's volatility) that this ends in profit. Not a forecast.">
          {(m.chanceOfProfit * 100).toFixed(m.chanceOfProfit < 0.1 || m.chanceOfProfit > 0.9 ? 1 : 0)}%<small>model chance</small>
        </span>
      </div>
      {p.view && <p className="view rb-mute">“{p.view}”</p>}

      <div className="legs">
        {p.legs.map((l, i) => {
          const on = loaded?.id === p.id && loaded.leg === i;
          return (
            <div className="leg" key={i}>
              <span className={`d rb-mono ${l.dir === "buy" ? "rb-up" : "rb-down"}`}>{l.dir === "buy" ? "buy" : "write"}</span>
              <span className="what">
                {l.qty} × {k$(l.strike)} {l.isCall ? "call" : "put"}
              </span>
              <span className="px rb-mono">
                {usd(l.px)}
                <small>{l.source === "model" ? "limit at model" : l.source}</small>
              </span>
              <button className={`ld rb-mono${on ? " on" : ""}`} disabled={expired} onClick={() => onLoad(p, i)}>
                {on ? "in ticket" : p.legs.length > 1 ? `load leg ${i + 1}` : "load into ticket"}
              </button>
            </div>
          );
        })}
      </div>

      <div className="nums">
        <Num k={m.premium >= 0 ? "premium paid" : "premium received"} v={usd(Math.abs(m.premium))} />
        {m.collateral > 0 && <Num k="collateral locked" v={usd(m.collateral)} sub="returned at expiry, less any payout" />}
        <Num k="max profit" v={usd(m.maxProfit)} cls="rb-up" sub={`at ${k$(m.maxProfitAt)}`} />
        <Num k="max loss" v={usd(m.maxLoss)} cls="rb-down" sub={`at ${k$(m.maxLossAt)}`} />
        <Num k={m.breakevens.length > 1 ? "breakevens" : "breakeven"} v={m.breakevens.length ? m.breakevens.map((b) => k$(b)).join(" · ") : "none"} />
        <Num k="cash needed" v={usd(m.cashNeeded)} sub={`incl. ${usd(m.fees)} fees`} />
      </div>

      <Curve p={p} />

      {(stale || !p.listed || p.legs.some((l) => l.source === "model") || p.legs.some((l) => l.depth !== null && l.depth < l.qty)) && (
        <p className="warn rb-mono">
          {stale ? "Priced over a minute ago; the ticket shows the live price. " : ""}
          {!p.listed ? "Some strikes are still being listed; loading switches the screen to this expiry so the keeper lists them. " : ""}
          {p.legs.some((l) => l.source === "model") ? "Nobody quotes one side yet: that leg rests as a limit order at the model price until someone takes it. " : ""}
          {p.legs.some((l) => l.depth !== null && l.depth < l.qty) ? "One leg is bigger than what rests at that price: the rest fills deeper or waits." : ""}
        </p>
      )}
    </div>
  );
}

function Num({ k, v, sub, cls }: { k: string; v: string; sub?: string; cls?: string }) {
  return (
    <div>
      <small>{k}</small>
      <b className={cls}>{v}</b>
      {sub && <em>{sub}</em>}
    </div>
  );
}

/** P&L at expiry across settlement prices, from the same function that made the numbers above. */
function Curve({ p }: { p: Proposal }) {
  const W = 560, H = 120, pad = 6;
  const c = p.math.curve;
  const xs = c.map((d) => d.s), ys = c.map((d) => d.pnl);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys);
  const X = (v: number) => pad + ((v - x0) / (x1 - x0 || 1)) * (W - 2 * pad);
  const Y = (v: number) => pad + (1 - (v - y0) / (y1 - y0 || 1)) * (H - 2 * pad);
  const line = c.map((d, i) => `${i ? "L" : "M"}${X(d.s).toFixed(1)},${Y(d.pnl).toFixed(1)}`).join("");
  const zero = Y(0);
  return (
    <svg className="curve" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Profit or loss at expiry across settlement prices">
      <defs>
        <clipPath id={`up-${p.id}`}>
          <rect x="0" y="0" width={W} height={zero} />
        </clipPath>
        <clipPath id={`dn-${p.id}`}>
          <rect x="0" y={zero} width={W} height={H - zero} />
        </clipPath>
      </defs>
      <path d={`${line}L${X(x1)},${zero}L${X(x0)},${zero}Z`} fill="rgba(63,211,160,0.16)" clipPath={`url(#up-${p.id})`} />
      <path d={`${line}L${X(x1)},${zero}L${X(x0)},${zero}Z`} fill="rgba(255,107,122,0.14)" clipPath={`url(#dn-${p.id})`} />
      <line x1="0" x2={W} y1={zero} y2={zero} stroke="rgba(147,217,238,0.28)" />
      <line x1={X(p.spot)} x2={X(p.spot)} y1="0" y2={H} stroke="rgba(147,217,238,0.5)" strokeDasharray="3 3" />
      <path d={line} fill="none" stroke="#93d9ee" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
      <text x={Math.min(X(p.spot) + 5, W - 60)} y="14" fill="rgba(248,247,244,0.55)" fontSize="10" fontFamily="var(--font-mono)">
        now {fmtK(p.asset, p.spot)}
      </text>
    </svg>
  );
}
