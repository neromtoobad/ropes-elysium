import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import type { Duel } from "@/lib/duelRead";
import { assetName, strikeText, whenText, shortAddr, usd } from "@/lib/duelRead";
import { IS_MAINNET } from "@/lib/elysium";

/**
 * The duel card: what X shows for /d/<id>. A call ("HYPE ends above $66.00 at
 * 14:45 UTC"), the two stakes, and where it stands: open to take, live,
 * or who won and at what price.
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

const C = { bg: "#04181c", bg2: "#0a2328", ink: "#f8f7f4", mute: "rgba(248,247,244,0.62)", faint: "rgba(248,247,244,0.42)", line: "rgba(147,217,238,0.18)", cyan2: "#93d9ee", gold: "#c9a24a", up: "#3fd3a0", down: "#ff6b7a" };

export function duelCardImage(d: Duel | null, now = Math.floor(Date.now() / 1000)) {
  const above = d?.makerAbove ?? true;
  const side = above ? "ABOVE" : "BELOW";
  const accent = above ? C.up : C.down;
  const name = assetName(d?.asset ?? null);

  let status = "";
  let statusColor = C.cyan2;
  if (d) {
    if (d.state === "open") status = now > d.takeBy ? "Nobody took it" : d.only ? `Open to ${shortAddr(d.only)} only` : "Open · anyone can take the other side";
    else if (d.state === "taken") status = now >= d.expiry ? "Ended · settling on Hyperliquid's price" : `Live · ${shortAddr(d.maker)} vs ${shortAddr(d.taker!)}`;
    else if (d.state === "settled") {
      const p = strikeText(d.asset, d.settlePrice!);
      if (d.winner === "tie") status = `${name} ended at exactly ${p}: both refunded`;
      else {
        const who = d.winner === "maker" ? d.maker : d.taker!;
        status = `${name} ended at ${p} · ${shortAddr(who)} won`;
        statusColor = C.gold;
      }
    } else status = d.state === "cancelled" ? "Cancelled · stake refunded" : "Voided · both refunded";
  }

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", position: "relative", background: `linear-gradient(160deg, ${C.bg2} 0%, ${C.bg} 55%)`, color: C.ink, fontFamily: "Sans", padding: "52px 64px" }}>
        <svg width="1200" height="630" viewBox="0 0 1200 630" style={{ position: "absolute", left: 0, top: 0 }}>
          <path d="M-20 600 C 260 530, 420 640, 700 580 S 1060 500, 1240 520" stroke={C.gold} strokeOpacity="0.38" strokeWidth="5" fill="none" />
          <path d="M-20 612 C 260 542, 420 652, 700 592 S 1060 512, 1240 532" stroke={C.gold} strokeOpacity="0.16" strokeWidth="3" fill="none" />
        </svg>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={KNOT} width={64} height={34} alt="" />
            <span style={{ fontSize: 34, fontWeight: 700, letterSpacing: 1 }}>ROPES</span>
          </div>
          <span style={{ fontFamily: "Mono", fontSize: 18, color: C.faint, letterSpacing: 2 }}>
            {d ? `DUEL #${d.id}` : "DUELS"} · ELYSIUM {IS_MAINNET ? "MAINNET BETA" : "TESTNET"}
          </span>
        </div>

        {d ? (
          <div style={{ display: "flex", flexDirection: "column", flex: 1, marginTop: 40 }}>
            <span style={{ fontFamily: "Mono", fontSize: 24, color: C.cyan2, letterSpacing: 1 }}>{`${shortAddr(d.maker)} SAYS`}</span>
            <div style={{ display: "flex", alignItems: "baseline", gap: 26, marginTop: 14 }}>
              <span style={{ fontSize: 92, fontWeight: 700, letterSpacing: -3 }}>{name}</span>
              <span style={{ fontSize: 92, fontWeight: 700, letterSpacing: -3, color: accent }}>{side}</span>
              <span style={{ fontSize: 92, fontWeight: 700, letterSpacing: -3 }}>{strikeText(d.asset, d.strike)}</span>
            </div>
            <span style={{ fontFamily: "Mono", fontSize: 28, color: C.mute, marginTop: 10 }}>{`at ${whenText(d.expiry)}`}</span>
            <div style={{ display: "flex", gap: 18, marginTop: 34 }}>
              {[
                [shortAddr(d.maker), usd(d.makerStake)],
                [d.taker ? shortAddr(d.taker) : "you?", usd(d.takerStake)],
              ].map(([who, amt], i) => (
                <div key={i} style={{ display: "flex", flexDirection: "column", padding: "14px 22px", border: `1px solid ${C.line}`, borderRadius: 14, minWidth: 250 }}>
                  <span style={{ fontFamily: "Mono", fontSize: 16, color: C.faint, letterSpacing: 1 }}>{i === 0 ? side : above ? "BELOW" : "ABOVE"} · {who}</span>
                  <span style={{ fontFamily: "Mono", fontSize: 38, fontWeight: 700, marginTop: 4 }}>{amt}</span>
                </div>
              ))}
            </div>
            <span style={{ fontFamily: "Mono", fontSize: 24, color: statusColor, marginTop: 26 }}>{status}</span>
          </div>
        ) : (
          <div style={{ display: "flex", flex: 1, alignItems: "center" }}>
            <span style={{ fontSize: 96, fontWeight: 700, letterSpacing: -3 }}>Call it. Back it.</span>
          </div>
        )}

        <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between" }}>
          <span style={{ fontFamily: "Mono", fontSize: 26, color: C.ink }}>{d ? `playropes.xyz/d/${d.id}` : "playropes.xyz/duel"}</span>
          <span style={{ fontFamily: "Mono", fontSize: 17, color: C.faint }}>One against one · settles on Hyperliquid&apos;s price</span>
        </div>
      </div>
    ),
    { width: 1200, height: 630, fonts: FONTS, headers: { "cache-control": "public, max-age=30, s-maxage=30" } },
  );
}
