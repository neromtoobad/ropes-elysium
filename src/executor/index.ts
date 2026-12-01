/**
 * The executor. One tick loop drives the whole game.
 *
 *   npx tsx src/executor/index.ts
 *
 * The executor is also the Hyperliquid relay: it strikes each round at the
 * mark it reads at the top of the minute and settles it at the mark it reads
 * at the bell. RopeMarket only accepts either price if it was sampled inside
 * a few seconds of that moment, so the tick ORDER below matters: strike the
 * new minute first, then settle the old one. Elysium receipts land in ~0.3s,
 * so a 1s tick does both with seconds to spare.
 */
import { houseCollateral, houseGas, fmtUsd, sleep, HOUSE } from "../lib/chain";
import { openRound, enterRound, closeRound, processBails, armAutoBails, db } from "./game";
import { manageTables } from "./tables";
import { processPayouts, processWithdrawals } from "../lib/payments";
import { startHealthServer } from "./health";
import { refreshSigma } from "../lib/market";
import { bookTick } from "./book";
import { IS_MAINNET, CHAIN_ID } from "../lib/elysium";
import { publicClient } from "../lib/chain";

/**
 * Climb (the one-minute game) runs only on testnet: its stakes sit in one
 * pooled house wallet, which is not how real money should be held. On
 * mainnet, or with CLIMB=0, the executor is the book's keeper and nothing else.
 */
const CLIMB = !IS_MAINNET && process.env.CLIMB !== "0";

const TICK_MS = 1000;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

let stopping = false;
process.on("SIGINT", () => { log("shutting down…"); stopping = true; });

/**
 * The SDK owns its WebSocket and does not reconnect when the node drops it.
 * Observed live: the socket died and the loop kept ticking for six minutes with
 * every read failing, so the game silently stopped while looking healthy.
 *
 * A long-running executor cannot recover that in-process, so it exits loudly
 * and lets the supervisor (Railway, systemd, `until` in a shell) restart it with
 * a fresh client. Dying fast is the correct behaviour here: a stalled executor
 * during the recorded run is far worse than a five-second gap.
 */
const MAX_CONSECUTIVE_FAILURES = 10;
let consecutiveFailures = 0;

/**
 * A tick that HANGS is worse than one that throws.
 *
 * The failure counter above only advances when a tick REJECTS. Observed live:
 * the loop went silent mid-round — no error, no failed tick, nothing — and sat
 * there for twenty minutes while the process looked perfectly healthy and the
 * game was frozen at a round that never settled. An await that never settles
 * (a dead WebSocket read, a wedged pool checkout) produces exactly that.
 *
 * So every tick is capped. A stall is fatal on the FIRST occurrence — unlike a
 * transient error it will not heal itself, and the supervisor restarting us
 * with a fresh client is the only cure.
 *
 * The cap is deliberately far above a slow tick, not just above a healthy one.
 * At 40s it fired on a bad network where a single market read took 18s, and
 * the restarts then made things worse by forcing fresh pooler connections on
 * every cycle. Only a loop that will never finish should trip this.
 */
const TICK_TIMEOUT_MS = 120_000;
const STALLED = "tick stalled";

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${STALLED}: no progress in ${ms}ms`)), ms);
    }),
  ]);
}

async function preflight() {
  // A mainnet build pointed at a testnet RPC (or the reverse) would sign for the wrong chain.
  const chainId = await publicClient.getChainId();
  if (chainId !== CHAIN_ID) throw new Error(`RPC is chain ${chainId}, this build is for ${CHAIN_ID}`);
  const gas = await houseGas();
  log(`house ${HOUSE} on chain ${chainId}${CLIMB ? "" : " (book keeper only)"}`);
  log(`gas ${(Number(gas) / 1e18).toFixed(6)} HYPE`);
  // An underfunded executor does not stop — it sends orders that revert and
  // pays gas on every cycle, silently. Refuse to start instead.
  if (gas === 0n) throw new Error("no HYPE for gas");
  if (!CLIMB) return;
  const collateral = await houseCollateral();
  log(`collateral ${fmtUsd(collateral)} tUSDC`);
  if (collateral === 0n) throw new Error("no tUSDC collateral");
}

/**
 * Idle: nobody seated and nobody has had the page open for IDLE_AFTER_MS.
 * Then the executor stops opening rounds — an empty wall striking a round
 * every minute all night is two transactions a minute of testnet gas for no
 * one. The first visitor's page wakes it; the next minute opens as normal.
 */
const IDLE_AFTER_MS = 10 * 60_000;
let idleLogged = false;
async function isIdle(): Promise<boolean> {
  const alive = await db.run.count({ where: { status: "alive" } });
  if (alive > 0) return false;
  const hb = await db.heartbeat.findUnique({ where: { id: "viewer" } });
  return !hb || Date.now() - hb.at.getTime() > IDLE_AFTER_MS;
}

async function tick() {
  if (!CLIMB) {
    await bookTick(false);
    return;
  }
  const idle = await isIdle();
  if (idle !== idleLogged) {
    log(idle ? "idle — nobody seated, nobody watching: pausing new rounds" : "someone is here — rounds resume at the top of the minute");
    idleLogged = idle;
  }

  // 0. Strike the new minute. The strike must be the mark at the OPEN, and the
  //    contract refuses one sampled more than a few seconds late — so this
  //    comes before anything that can take time.
  const opened = idle ? null : await openRound();

  // 1. Settle anything that has expired, before entering, so survivors'
  //    stacks are free to ride the new window.
  const pending = await db.round.findMany({ where: { status: { in: ["open", "locked"] } } });
  for (const round of pending) {
    if (round.expiresAt.getTime() > Date.now()) continue;
    try {
      await closeRound(round.id);
    } catch (err) {
      log(`close round ${round.index} failed: ${String(err).slice(0, 160)}`);
    }
  }

  // 2. Crown anyone who has outlasted their table, then keep a table open for
  //    arrivals and seal it when it is ready.
  await manageTables();

  // 2.5 Settle money: ended paid runs credit their player's bankroll, and
  //     requested withdrawals leave on-chain. Awaited here — the house
  //     wallet has one nonce and this loop is its only writer.
  await processPayouts();
  await processWithdrawals();

  // 2.6 Re-measure volatility (hourly; a no-op every other tick).
  await refreshSigma();

  // 2.7 The options book: roll series, post settlement prices, drive the vault.
  //     After Climb's own work and self-limiting to :00–:50, so a strike is never late.
  await bookTick(!idle);

  // 3. Enter the live window.
  if (!opened) return;
  const { round, market } = opened;
  if (round.status !== "open") return;
  await enterRound(round.id, market);
  // Arm before processing so a crossed target sells in this same tick.
  await armAutoBails(round.id, market);
  await processBails(round.id, market, round.index);
}

let lastTickAt = Date.now();

async function main() {
  await preflight();
  startHealthServer(() => lastTickAt);
  log("executor running. ctrl-c to stop.\n");
  while (!stopping) {
    try {
      await withTimeout(tick(), TICK_TIMEOUT_MS);
      lastTickAt = Date.now();
      consecutiveFailures = 0;
    } catch (err) {
      const stalled = String(err).includes(STALLED);
      consecutiveFailures++;
      log(`tick failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${String(err).slice(0, 160)}`);
      if (stalled) {
        log("the loop is wedged, not erroring — exiting so the supervisor restarts us");
        await db.$disconnect().catch(() => {});
        process.exit(1);
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        log("connection is not recovering — exiting so the supervisor restarts us");
        await db.$disconnect();
        process.exit(1);
      }
    }
    await sleep(TICK_MS);
  }
  await db.$disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
