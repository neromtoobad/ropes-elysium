/**
 * The options book's keeper jobs, run from the same loop (and the same
 * wallet, so the same nonce) as Climb — always AFTER Climb's work in a tick,
 * and never in the last seconds of a minute, so a Climb strike is never late.
 *
 *   1. roll series   list the next expiries' calls and puts around the money
 *                    (only while someone has /trade open: series cost gas)
 *   2. settle        post each expiry's price: the Hyperliquid 1-minute candle
 *                    OPEN of the expiry minute, the same number Climb settles
 *                    on and scripts/audit.ts checks. Final 10 minutes later.
 *   3. vault         requote the series traders are looking at (on demand —
 *                    a timer over every series would burn ~3 HYPE a day),
 *                    pull quotes from series nobody is watching, harvest
 *                    expired ones.
 *   4. top-ups       keep the owner and faucet wallets in gas.
 */
import { parseEther, formatEther, erc20Abi, parseAbi } from "viem";
import { publicClient, wallet, HOUSE, COLLATERAL } from "../lib/chain";
import { db } from "../lib/db";
import { readMark, candleOpen, sigmaWad } from "../lib/hyperliquid";
import {
  BOOK, ORACLE, VAULT, UNDERLYING, UNDERLYING_B32, KINDS, bookAbi, oracleAbi, vaultAbi,
  targetExpiries, strikeGrid, strikeE8,
} from "../lib/book";

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), "[book]", ...a);

const VIEWER_ID = "trade-viewer";
const HOT_PREFIX = "bq:";
const VIEWER_FRESH_MS = 10 * 60_000;
const HOT_FRESH_MS = 90_000;
const REQUOTE_MOVE = 0.001; // requote a hot series when the mark moves 0.1%
const REQUOTE_AGE_MS = 120_000; // …or every 2 min while it is hot (gas: ~0.7M a requote)
const MAX_REQUOTE_PER_TX = 6;
const MAX_TX_PER_TICK = 6;

/* ------------------------------------------------------------ memory */

interface Meta { id: number; expiry: number; strike: bigint; isCall: boolean }
const series = new Map<number, Meta>();
const byKey = new Map<string, number>();
let scanned = 0;
const posted = new Set<number>(); // expiries whose price is on chain
const harvested = new Set<number>();
const lastQuote = new Map<number, { mark: number; at: number }>();
let lastSigmaAt = 0;
let lastTopupAt = 0;
let lastRun = 0;
let lastMarkPushAt = 0;
let enabled: boolean | null = null;
const VAULT_LIVE_ID = "vault-live";
const VAULT_LIVE_FRESH_MS = 25_000;
const MARK_PUSH_MS = 5_000;
let seededChecked = false;

const key = (expiry: number, strike: bigint, isCall: boolean) => `${expiry}:${strike}:${isCall ? "c" : "p"}`;

/** Learn every series created since the last scan (cheap: one read per new series). */
async function scan() {
  const count = Number(await publicClient.readContract({ address: BOOK, abi: bookAbi, functionName: "seriesCount" }));
  // On a fresh boot only the recent past matters: older series have expired and settled.
  if (scanned === 0) scanned = Math.max(0, count - 400);
  for (let id = scanned + 1; id <= count; id++) {
    const s = await publicClient.readContract({ address: BOOK, abi: bookAbi, functionName: "getSeries", args: [BigInt(id)] });
    const m: Meta = { id, expiry: Number(s.expiry), strike: s.strike, isCall: s.isCall };
    series.set(id, m);
    byKey.set(key(m.expiry, m.strike, m.isCall), id);
  }
  scanned = count;
}

/* ------------------------------------------------------------ helpers */

/**
 * Send and wait, inside the minute's book window: nothing new goes out after
 * :50, and no receipt is waited on past :57, so Climb's strike at :00 is never
 * queued behind book work. (A receipt we stop waiting for still mines.)
 */
async function send(fn: () => Promise<`0x${string}`>, what: string): Promise<boolean> {
  const sec = new Date().getUTCSeconds();
  if (sec >= 50) return false;
  try {
    const hash = await fn();
    const r = await publicClient.waitForTransactionReceipt({ hash, timeout: Math.max(2, 57 - sec) * 1000 });
    if (r.status !== "success") {
      log(`${what}: reverted ${hash}`);
      return false;
    }
    return true;
  } catch (err) {
    log(`${what}: ${String((err as Error).message ?? err).split("\n")[0].slice(0, 160)}`);
    return false;
  }
}

async function heartbeatAge(id: string): Promise<number> {
  const hb = await db.heartbeat.findUnique({ where: { id } });
  return hb ? Date.now() - hb.at.getTime() : Infinity;
}

/* ------------------------------------------------------------ jobs */

/** 1. List the next expiries' strikes around the money. */
async function roll(spot: number, budget: { tx: number }) {
  const now = Math.floor(Date.now() / 1000);
  for (const k of KINDS) {
    // Only the expiries someone is viewing (the page says which); 1d is listed whenever anyone is on /trade.
    if (k.id !== "1d" && (await heartbeatAge(`${VIEWER_ID}:${k.id}`)) > VIEWER_FRESH_MS) continue;
    for (const expiry of targetExpiries(k.id, now)) {
      for (const dollars of strikeGrid(k.id, spot)) {
        const strike = strikeE8(dollars);
        for (const isCall of [true, false]) {
          if (byKey.has(key(expiry, strike, isCall))) continue;
          if (budget.tx <= 0) return;
          budget.tx--;
          const ok = await send(
            () => wallet().writeContract({ address: BOOK, abi: bookAbi, functionName: "createSeries", args: [UNDERLYING_B32, BigInt(expiry), strike, isCall] }),
            `create ${k.id} ${dollars} ${isCall ? "C" : "P"} @${new Date(expiry * 1000).toISOString().slice(11, 16)}`,
          );
          if (ok) await scan();
          else byKey.set(key(expiry, strike, isCall), -1); // don't retry a bad one every tick
        }
      }
    }
  }
}

/** 2. Post each passed expiry's settlement price (once). */
async function settle(budget: { tx: number }) {
  const now = Math.floor(Date.now() / 1000);
  const expiries = [...new Set([...series.values()].map((s) => s.expiry))].filter((e) => e <= now - 2 && !posted.has(e)).sort();
  for (const expiry of expiries) {
    if (budget.tx <= 0) return;
    const [price] = await publicClient.readContract({ address: ORACLE, abi: oracleAbi, functionName: "pending", args: [UNDERLYING_B32, BigInt(expiry)] });
    if (price > 0n) {
      posted.add(expiry);
      continue;
    }
    // Expired more than a day ago and never posted (the keeper was down): post anyway — the candle is permanent.
    const open = await candleOpen(UNDERLYING, expiry * 1000, 3000);
    if (!open) continue; // not published yet; next tick
    budget.tx--;
    const ok = await send(
      () => wallet().writeContract({ address: ORACLE, abi: oracleAbi, functionName: "post", args: [UNDERLYING_B32, BigInt(expiry), open.raw] }),
      `post ${new Date(expiry * 1000).toISOString().slice(11, 16)} = ${open.price}`,
    );
    if (ok) {
      posted.add(expiry);
      log(`settlement ${new Date(expiry * 1000).toISOString().slice(0, 16)}Z HYPE ${open.price} (final in 10 min)`);
    }
  }
}

/** 3. The vault: harvest what expired, quote what is hot, pull what went cold. */
async function vault(mark: { price: number; raw: bigint; sourceMs: bigint }, budget: { tx: number }) {
  if (!VAULT) return;
  const V = VAULT;
  const now = Math.floor(Date.now() / 1000);
  const tracked = (await publicClient.readContract({ address: V, abi: vaultAbi, functionName: "trackedSeries" })).map(Number);

  // harvest: settled series only (posted + 10 min), so redeem pays out
  for (const id of tracked) {
    const m = series.get(id);
    if (!m || m.expiry > now || harvested.has(id) || budget.tx <= 0) continue;
    const [, ready] = await publicClient.readContract({ address: ORACLE, abi: oracleAbi, functionName: "settlementPrice", args: [UNDERLYING_B32, BigInt(m.expiry)] });
    if (!ready) continue;
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "harvest", args: [BigInt(id)] }), `harvest ${id}`)) harvested.add(id);
  }

  // hot: series a trader opened in the last 90 s
  const rows = await db.heartbeat.findMany({ where: { id: { startsWith: HOT_PREFIX }, at: { gt: new Date(Date.now() - HOT_FRESH_MS) } } });
  const hot = rows
    .map((r) => Number(r.id.slice(HOT_PREFIX.length)))
    .filter((id) => {
      const m = series.get(id);
      return m && m.expiry - now > 75; // the vault stops a minute before expiry anyway
    });
  const due = hot.filter((id) => {
    const q = lastQuote.get(id);
    return !q || Date.now() - q.at > REQUOTE_AGE_MS || Math.abs(mark.price / q.mark - 1) > REQUOTE_MOVE;
  });
  const room = 31 - tracked.length; // MAX_SERIES is 32; harvest frees slots
  const batch = due.filter((id) => tracked.includes(id) || room > 0).slice(0, MAX_REQUOTE_PER_TX);
  if (batch.length && budget.tx > 0) {
    budget.tx--;
    const ok = await send(
      () => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "pushAndRequote", args: [mark.raw, mark.sourceMs, batch.map(BigInt)], gas: 900_000n * BigInt(batch.length) + 300_000n }),
      `requote ${batch.join(",")}`,
    );
    if (ok) {
      for (const id of batch) lastQuote.set(id, { mark: mark.price, at: Date.now() });
      lastMarkPushAt = Date.now();
    }
  }

  // deposits/withdrawals price shares at NAV and need a mark under 10 s old:
  // push one every few seconds while someone has an amount in the /vault ticket
  if (tracked.length && Date.now() - lastMarkPushAt > MARK_PUSH_MS && budget.tx > 0 && (await heartbeatAge(VAULT_LIVE_ID)) < VAULT_LIVE_FRESH_MS) {
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "pushMark", args: [mark.raw, mark.sourceMs] }), `mark ${mark.price}`)) {
      lastMarkPushAt = Date.now();
    }
  }

  // cold: quoted before, nobody looking for 3 minutes — pull the quotes so a stale price can't be picked off
  const cold = [...lastQuote.keys()].filter((id) => !hot.includes(id) && Date.now() - lastQuote.get(id)!.at > 180_000 && (series.get(id)?.expiry ?? 0) > now);
  if (cold.length && budget.tx > 0) {
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "cancelQuotes", args: [cold.map(BigInt)] }), `pull ${cold.join(",")}`)) {
      for (const id of cold) lastQuote.delete(id);
    }
  }
  for (const id of [...lastQuote.keys()]) if ((series.get(id)?.expiry ?? 0) <= now) lastQuote.delete(id);

  // σ: hourly, same measure Climb uses
  if (Date.now() - lastSigmaAt > 3600_000 && budget.tx > 0) {
    lastSigmaAt = Date.now();
    try {
      const s = await sigmaWad(UNDERLYING);
      budget.tx--;
      await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "setSigma", args: [s] }), `sigma ${s}`);
    } catch (err) {
      log(`sigma: ${String(err).slice(0, 120)}`);
    }
  }
}

/** 4. Keep helper wallets in gas: TOPUPS="0xaddr:min:amount,…" (HYPE). */
async function topups() {
  if (Date.now() - lastTopupAt < 3600_000) return;
  lastTopupAt = Date.now();
  const spec = (process.env.TOPUPS ?? "").trim();
  if (!spec) return;
  for (const part of spec.split(",")) {
    const [to, min, amount] = part.trim().split(":");
    if (!/^0x[0-9a-fA-F]{40}$/.test(to ?? "") || !min || !amount) continue;
    const have = await publicClient.getBalance({ address: to as `0x${string}` });
    if (have >= parseEther(min)) continue;
    const mine = await publicClient.getBalance({ address: HOUSE });
    if (mine < parseEther(amount) + parseEther("0.01")) {
      log(`top-up ${to.slice(0, 8)} skipped: keeper has only ${formatEther(mine)} HYPE`);
      continue;
    }
    await send(() => wallet().sendTransaction({ to: to as `0x${string}`, value: parseEther(amount) }), `top-up ${to.slice(0, 8)} +${amount} HYPE`);
  }
}

/** One-time: fund the vault with tUSDC from the keeper (open mint) if it has no LPs yet. */
async function seedVault() {
  if (!VAULT) return;
  const V = VAULT;
  const shares = await publicClient.readContract({ address: V, abi: vaultAbi, functionName: "totalShares" });
  if (shares > 0n) return;
  const amount = BigInt(process.env.VAULT_SEED_USDC ?? "20000") * 1_000_000n;
  const mintAbi = parseAbi(["function mint(address to, uint256 amount)"]);
  let bal = await publicClient.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "balanceOf", args: [HOUSE] });
  // Climb's bankroll lives in this wallet too: mint the seed on top, never spend the game's money.
  for (let left = amount; left > 0n; ) {
    const chunk = left > 10_000_000_000n ? 10_000_000_000n : left;
    if (!(await send(() => wallet().writeContract({ address: COLLATERAL, abi: mintAbi, functionName: "mint", args: [HOUSE, chunk] }), `mint ${Number(chunk) / 1e6} tUSDC`))) return;
    left -= chunk;
  }
  bal += amount;
  if (!(await send(() => wallet().writeContract({ address: COLLATERAL, abi: erc20Abi, functionName: "approve", args: [V, amount] }), "approve vault"))) return;
  await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "deposit", args: [amount] }), `vault deposit ${Number(amount) / 1e6} tUSDC`);
  log(`vault seeded with ${Number(amount) / 1e6} tUSDC`);
}

/* ------------------------------------------------------------ entry */

/**
 * Run the book's jobs, at most every 4 s and never in the last 8 s of a
 * minute (Climb strikes at the top of the minute and must not queue behind us).
 * BOOK_JOBS=0 switches it all off.
 */
export async function bookTick(climbBusy = false) {
  if (enabled === null) {
    enabled = process.env.BOOK_JOBS !== "0";
    if (enabled) log(`book ${BOOK} · oracle ${ORACLE} · vault ${VAULT ?? "none yet"}`);
  }
  if (!enabled) return;
  const sec = new Date().getUTCSeconds();
  if (sec >= 52 || Date.now() - lastRun < 4000) return;
  lastRun = Date.now();

  // While a Climb round is live its bails need the loop back fast: do less per tick.
  const budget = { tx: climbBusy ? 2 : MAX_TX_PER_TICK };
  try {
    await topups();
    await scan();
    if (VAULT && !seededChecked) {
      seededChecked = true;
      await seedVault();
    }
    await settle(budget);
    const watching = (await heartbeatAge(VIEWER_ID)) < VIEWER_FRESH_MS;
    const hasHot = (await db.heartbeat.count({ where: { id: { startsWith: HOT_PREFIX }, at: { gt: new Date(Date.now() - HOT_FRESH_MS) } } })) > 0;
    if (!watching && !hasHot && !VAULT) return;
    const mark = await readMark(UNDERLYING);
    if (watching) await roll(mark.price, budget);
    await vault(mark, budget);
  } catch (err) {
    log(`tick: ${String((err as Error).message ?? err).split("\n")[0].slice(0, 200)}`);
  }
}

export const BOOK_VIEWER_ID = VIEWER_ID;
export const BOOK_HOT_PREFIX = HOT_PREFIX;
