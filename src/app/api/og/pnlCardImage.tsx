import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import type { Trade } from "@/lib/bookRead";
import { fmtK } from "@/lib/book";
import { IS_MAINNET } from "@/lib/elysium";

/**
 * The PnL card: what X shows for /pnl/<wallet>/<series>. One trade on the
 * options book, drawn from its onchain fills: side, size, entry, exit or
 * settlement, and what it made, fees included.
 */
const dir = join(process.cwd(), "src/app/api/og");
const file = (p: string) => readFileSync(join(dir, p));
const FONTS = [
  { name: "Sans", data: file("fonts/InstrumentSans-Bold.ttf"), weight: 700 as const, style: "normal" as const },
  { name: "Sans", data: file("fonts/InstrumentSans-Regular.ttf"), weight: 400 as const, style: "normal" as const },
  { name: "Mono", data: file("fonts/GeistMono-Regular.ttf"), weight: 400 as const, style: "normal" as const },
  { name: "Mono", data: file("fonts/GeistMono-Bold.ttf"), weight: 700 as const, style: "normal" as const },
];
const KNOT = `data:image/png;base64,${file("knot.png").toString("base64")}`;
const ELYSIUM = `data:image/svg+xml;base64,${readFileSync(join(process.cwd(), "public/rb/elysium-lockup-light.svg")).toString("base64")}`;

const C = { bg: "#04181c", bg2: "#0a2328", ink: "#f8f7f4", mute: "rgba(248,247,244,0.62)", faint: "rgba(248,247,244,0.42)", line: "rgba(147,217,238,0.18)", cyan: "#34b7dd", cyan2: "#93d9ee", gold: "#c9a24a", up: "#3fd3a0", down: "#ff6b7a" };

const money = (v: number) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
const pct = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)}%`;
const px = (v: number | null) => (v === null ? "–" : v.toFixed(3));
const when = (s: number) => {
  const d = new Date(s * 1000);
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `${day} · ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};
const short = (w: string) => `${w.slice(0, 6)}…${w.slice(-4)}`;

export function pnlCardImage(t: Trade | null, wallet: string) {
  const s = t?.series;
  const u = s?.underlying ?? "HYPE";
  const spot = (v: number) => (v >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2));
  const accent = !t || t.pnl === null ? C.cyan2 : t.pnl >= 0 ? C.up : C.down;
  const kind = s ? `${s.isCall ? "CALL" : "PUT"}` : "";
  const label = t && s ? `${t.side === "long" ? "LONG" : "WROTE"} ${fmtQty(t.size)} × ${u} ${fmtK(u, s.strike)} ${kind}` : "OPTIONS";
  const statusText = !t
    ? "No trade found"
    : t.status === "closed"
      ? "Closed"
      : t.status === "settled"
        ? `${u} settled at $${spot(s!.settlementPrice!)}`
        : t.status === "settling"
          ? "Expired · settling"
          : "Held · settles at expiry";
  const exitLabel = t?.status === "settled" || t?.status === "settling" ? "settled" : t?.side === "long" ? "exit" : "bought back";
  const entry = t ? (t.side === "long" ? t.avgBuy : t.avgSell) : null;
  const exit = t ? (t.status === "settled" || t.status === "settling" ? (s!.payoff ?? null) : t.side === "long" ? t.avgSell : t.avgBuy) : null;

  const rows: [string, string][] = t
    ? [
        [t.side === "long" ? "entry" : "premium", `$${px(entry)}`],
        [exitLabel, exit === null ? "–" : `$${px(exit)}`],
        ["expiry", when(s!.expiry)],
        ["fees", `$${t.fees < 0.01 ? t.fees.toFixed(4) : t.fees.toFixed(2)}`],
      ]
    : [];

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", position: "relative", background: `linear-gradient(160deg, ${C.bg2} 0%, ${C.bg} 55%)`, color: C.ink, fontFamily: "Sans", padding: "52px 64px" }}>
        {/* the rope */}
        <svg width="1200" height="630" viewBox="0 0 1200 630" style={{ position: "absolute", left: 0, top: 0 }}>
          <path d="M-20 600 C 260 530, 420 640, 700 580 S 1060 500, 1240 520" stroke={C.gold} strokeOpacity="0.38" strokeWidth="5" fill="none" />
          <path d="M-20 612 C 260 542, 420 652, 700 592 S 1060 512, 1240 532" stroke={C.gold} strokeOpacity="0.16" strokeWidth="3" fill="none" />
        </svg>

        {/* header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={KNOT} width={64} height={34} alt="" />
            <span style={{ fontSize: 34, fontWeight: 700, letterSpacing: 1 }}>ROPES</span>
          </div>
          <span style={{ fontFamily: "Mono", fontSize: 18, color: C.faint, letterSpacing: 2 }}>{u} OPTIONS · ELYSIUM {IS_MAINNET ? "MAINNET BETA" : "TESTNET"}</span>
        </div>

        {/* body */}
        <div style={{ display: "flex", flex: 1, marginTop: 44, gap: 56 }}>
          <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
            <span style={{ fontFamily: "Mono", fontSize: 24, color: C.cyan2, letterSpacing: 1 }}>{label}</span>
            <span style={{ fontSize: t?.pnl === null || !t ? 110 : 150, fontWeight: 700, color: accent, lineHeight: 1, marginTop: 18, letterSpacing: -4 }}>
              {!t ? "ROPES" : t.pnl === null ? "Open" : money(t.pnl)}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 18, marginTop: 18 }}>
              {t?.pct !== null && t?.pct !== undefined && <span style={{ fontFamily: "Mono", fontSize: 40, fontWeight: 700, color: accent }}>{pct(t.pct)}</span>}
              <span style={{ fontFamily: "Mono", fontSize: 22, color: C.mute }}>{statusText}</span>
            </div>
          </div>
          {rows.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", width: 360, marginTop: 8, borderLeft: `1px solid ${C.line}`, paddingLeft: 32 }}>
              {rows.map(([k, v]) => (
                <div key={k} style={{ display: "flex", flexDirection: "column", marginBottom: 20 }}>
                  <span style={{ fontFamily: "Mono", fontSize: 17, color: C.faint, letterSpacing: 1 }}>{k.toUpperCase()}</span>
                  <span style={{ fontFamily: "Mono", fontSize: 30, color: C.ink, marginTop: 4 }}>{v}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* footer */}
        <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between" }}>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <span style={{ fontFamily: "Mono", fontSize: 26, color: C.ink }}>playropes.xyz/trade</span>
            <span style={{ fontFamily: "Mono", fontSize: 17, color: C.faint, marginTop: 6 }}>
              {`Onchain order book · fully backed · settles on Hyperliquid's price · ${short(wallet)}`}
            </span>
          </div>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={ELYSIUM} width={170} height={44} alt="" style={{ opacity: 0.8 }} />
        </div>
      </div>
    ),
    { width: 1200, height: 630, fonts: FONTS, headers: { "cache-control": "public, max-age=60, s-maxage=60" } },
  );
}

const fmtQty = (q: number) => (q % 1 ? q.toFixed(2) : String(q));
