/**
 * The options book's keeper jobs, run from the same loop (and the same
 * wallet, so the same nonce) as Climb — always AFTER Climb's work in a tick,
 * and never in the last seconds of a minute, so a Climb strike is never late.
 *
 * The book lists HYPE, BTC and ETH (lib/book.ts ASSETS). Each asset has its
 * own backstop vault (a vault holds one mark) and its own settlement prices.
 *
 *   1. roll series   list the next expiries' calls and puts around the money,
 *                    per asset and expiry kind, only while someone has that
 *                    market open on /trade (series cost gas)
 *   2. settle        post each (asset, expiry) price: the Hyperliquid 1-minute
 *                    candle OPEN of the expiry minute, the same number Climb
 *                    settles on and scripts/audit.ts checks. Final 10 min later.
 *                    v2: posted to the KeeperOracle behind the PrecompileOracle;
 *                    a post more than maxMoveBps from the last one is not sent
 *                    (the contract would refuse it) and is flagged for the
 *                    owner, who posts without the limit.
 *   2b. capture      v2, once a HyperCore price source is accepted: call
 *                    PrecompileOracle.capture in the first seconds after each
 *                    expiry, so the price is read onchain and no post is needed.
 *   2c. duels        settle taken duels once their price is final, refund
 *                    untaken ones after takeBy (Duels.sol; off without NEXT_PUBLIC_DUELS)
 *   3. vaults        requote the series traders are looking at (on demand —
 *                    a timer over every series would burn ~3 HYPE a day),
 *                    pull quotes from series nobody is watching, harvest
 *                    expired ones.
 *   4. top-ups       keep the owner and faucet wallets in gas.
 *
 * On mainnet (NEXT_PUBLIC_NETWORK=mainnet) the keeper never mints: vaults are
 * funded by depositors, not seeded from a faucet.
 */
import { parseEther, formatEther, erc20Abi, parseAbi } from "viem";
import { publicClient, wallet, HOUSE, COLLATERAL } from "../lib/chain";
import { db } from "../lib/db";
import { IS_MAINNET } from "../lib/elysium";
import { readMark, candleOpen, sigmaWad, type Mark } from "../lib/hyperliquid";
import {
  BOOK, ORACLE, KEEPER_ORACLE, BOOK_V2, ASSETS, KINDS, bookAbi, oracleAbi, keeperV2Abi, precompileOracleAbi,
  vaultAbi, assetOf, assetFromB32, targetExpiries, strikeGrid, strikeE8, type Asset,
  DUELS, DUELS_ON, duelsAbi,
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
const VAULT_LIVE_FRESH_MS = 25_000;
const MARK_PUSH_MS = 5_000;

/** First-deposit seed per vault, in tUSDC (minted by the keeper: testnet money). */
const SEED: Record<Asset, number> = {
  HYPE: Number(process.env.VAULT_SEED_USDC ?? "20000"),
  BTC: Number(process.env.VAULT_SEED_USDC_BTC ?? "200000"),
  ETH: Number(process.env.VAULT_SEED_USDC_ETH ?? "60000"),
  "100KNTQ": 0, // mainnet only: no vault
};

/* ------------------------------------------------------------ memory */

interface Meta { id: number; asset: Asset; expiry: number; strike: bigint; isCall: boolean }
const series = new Map<number, Meta>();
const byKey = new Map<string, number>();
let scanned = 0;
const posted = new Set<string>(); // `${asset}:${expiry}` whose price is on chain
const harvested = new Set<number>();
/** v2: posts the move limit would refuse, waiting for the owner. Re-checked every 10 min, alerted once. */
const blocked = new Map<string, number>();
const BLOCKED_RECHECK_MS = 10 * 60_000;
/** v2: (asset:expiry) already captured onchain, or past its capture window. */
const captureDone = new Set<string>();
/** Duels still in play (open or taken), by id. Settled, cancelled and voided ones drop out. */
interface DuelMem { id: number; asset: Asset; expiry: number; takeBy: number; state: number; checkedAt: number }
const duels = new Map<number, DuelMem>();
let duelsScanned = 0;
const DUEL_RECHECK_MS = 30_000;
let srcCache: { since: number; on: boolean; window: number; at: number } | null = null;
let lastTopupAt = 0;
let lastRun = 0;

/**
 * Mainnet gas guard. Settlement and capture always run (traders' money waits
 * on them); everything else (listing series, vault quotes) stops for the rest
 * of the UTC day once the keeper has spent GAS_CAP_HYPE_PER_DAY.
 * At ~0.5 gwei a settlement post costs ~$0.003 and a listing ~$0.01.
 */
const GAS_CAP_WEI = IS_MAINNET ? parseEther(process.env.GAS_CAP_HYPE_PER_DAY ?? "0.005") : null;
const LOW_BALANCE_WEI = parseEther(process.env.KEEPER_LOW_HYPE ?? "0.01");
const spent = { day: "", wei: 0n, alerted: false };
let lastBalanceCheck = 0;
const today = () => new Date().toISOString().slice(0, 10);
function addSpend(wei: bigint) {
  if (spent.day !== today()) Object.assign(spent, { day: today(), wei: 0n, alerted: false });
  spent.wei += wei;
}
function overGasCap(): boolean {
  if (!GAS_CAP_WEI) return false;
  if (spent.day !== today()) return false;
  if (spent.wei < GAS_CAP_WEI) return false;
  if (!spent.alerted) {
    spent.alerted = true;
    log(`ALERT daily gas cap reached (${formatEther(spent.wei)} HYPE): only settlement runs until 00:00 UTC`);
  }
  return true;
}
let enabled: boolean | null = null;

/** Per-vault state. */
interface VaultMem {
  lastQuote: Map<number, { mark: number; at: number }>;
  lastMarkPushAt: number;
  lastSigmaAt: number;
  seeded: boolean;
  minted: bigint; // seed tUSDC minted so far (resumes across ticks)
}
const vmem = new Map<Asset, VaultMem>();
const memOf = (a: Asset) => {
  let m = vmem.get(a);
  if (!m) vmem.set(a, (m = { lastQuote: new Map(), lastMarkPushAt: 0, lastSigmaAt: 0, seeded: false, minted: 0n }));
  return m;
};

const key = (asset: Asset, expiry: number, strike: bigint, isCall: boolean) => `${asset}:${expiry}:${strike}:${isCall ? "c" : "p"}`;

/** Learn every series created since the last scan (cheap: one read per new series). */
async function scan() {
  const count = Number(await publicClient.readContract({ address: BOOK, abi: bookAbi, functionName: "seriesCount" }));
  // On a fresh boot only the recent past matters: older series have expired and settled.
  if (scanned === 0) scanned = Math.max(0, count - 400);
  for (let id = scanned + 1; id <= count; id++) {
    const s = await publicClient.readContract({ address: BOOK, abi: bookAbi, functionName: "getSeries", args: [BigInt(id)] });
    const asset = assetFromB32(s.underlying);
    if (!asset) continue;
    const m: Meta = { id, asset, expiry: Number(s.expiry), strike: s.strike, isCall: s.isCall };
    series.set(id, m);
    byKey.set(key(asset, m.expiry, m.strike, m.isCall), id);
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
    addSpend(r.gasUsed * r.effectiveGasPrice);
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

/** Fresh heartbeats with a prefix, as ids. */
async function freshBeats(prefix: string, maxAgeMs: number): Promise<string[]> {
  const rows = await db.heartbeat.findMany({ where: { id: { startsWith: prefix }, at: { gt: new Date(Date.now() - maxAgeMs) } }, select: { id: true } });
  return rows.map((r) => r.id);
}

/* ------------------------------------------------------------ jobs */

/** 1. List the next expiries' strikes around the money, for the asset and kinds someone is viewing. */
/** Whether the book takes this underlying yet (a new market waits out the timelock). Cached a minute. */
const allowedAt = new Map<Asset, { ok: boolean; at: number }>();
async function listed(asset: Asset): Promise<boolean> {
  const c = allowedAt.get(asset);
  if (c && Date.now() - c.at < 60_000) return c.ok;
  const ok = await publicClient.readContract({ address: BOOK, abi: bookAbi, functionName: "underlyingAllowed", args: [assetOf(asset).b32] });
  allowedAt.set(asset, { ok, at: Date.now() });
  return ok;
}

async function roll(asset: Asset, spot: number, viewing: Set<string>, budget: { tx: number }) {
  if (!(await listed(asset))) return;
  const now = Math.floor(Date.now() / 1000);
  const b32 = assetOf(asset).b32;
  // On mainnet the daily gas cap decides what gets listed: the 1-day expiry first (it stays
  // tradable all day), then the shorter ones while the cap allows.
  for (const k of IS_MAINNET ? [...KINDS].reverse() : KINDS) {
    // The page says which asset and expiry it is on; 1d is listed whenever anyone has that asset open.
    // (HYPE also honours the pre-1-Dec beat `trade-viewer:<kind>` while old tabs are open.)
    const on = viewing.has(`${VIEWER_ID}:${asset}:${k.id}`) || (asset === "HYPE" && viewing.has(`${VIEWER_ID}:${k.id}`));
    if (k.id !== "1d" && !on) continue;
    for (const expiry of targetExpiries(k.id, now)) {
      for (const dollars of strikeGrid(k.id, spot, asset)) {
        const strike = strikeE8(dollars);
        for (const isCall of [true, false]) {
          if (byKey.has(key(asset, expiry, strike, isCall))) continue;
          if (budget.tx <= 0) return;
          budget.tx--;
          const ok = await send(
            () => wallet().writeContract({ address: BOOK, abi: bookAbi, functionName: "createSeries", args: [b32, BigInt(expiry), strike, isCall] }),
            `create ${asset} ${k.id} ${dollars} ${isCall ? "C" : "P"} @${new Date(expiry * 1000).toISOString().slice(11, 16)}`,
          );
          if (ok) await scan();
          else byKey.set(key(asset, expiry, strike, isCall), -1); // don't retry a bad one every tick
        }
      }
    }
  }
}

/** 2. Post each passed (asset, expiry) settlement price (once). */
async function settle(budget: { tx: number }) {
  const now = Math.floor(Date.now() / 1000);
  const due = new Map<string, { asset: Asset; expiry: number }>();
  for (const s of priced()) {
    const k = `${s.asset}:${s.expiry}`;
    if (s.expiry <= now - 2 && !posted.has(k)) due.set(k, { asset: s.asset, expiry: s.expiry });
  }
  const src = BOOK_V2 ? await priceSource() : null;
  for (const [k, { asset, expiry }] of [...due.entries()].sort((a, b) => a[1].expiry - b[1].expiry)) {
    if (budget.tx <= 0) return;
    const b32 = assetOf(asset).b32;
    const [price] = await publicClient.readContract({ address: KEEPER_ORACLE, abi: oracleAbi, functionName: "pending", args: [b32, BigInt(expiry)] });
    if (price > 0n) {
      posted.add(k);
      continue;
    }
    // v2 with a live source: the precompile oracle prices this expiry. A post is only
    // the fallback if nobody captured in the window, so wait until the capture had its chance.
    if (src?.on && expiry >= src.since) {
      const [cp] = await publicClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "captured", args: [b32, BigInt(expiry)] });
      if (cp > 0n) {
        posted.add(k);
        continue;
      }
      if (now < expiry + src.window + 30) continue;
      log(`ALERT ${asset} ${iso(expiry)}: no capture in the window, posting the candle as the fallback`);
    }
    const b = blocked.get(k);
    if (b && Date.now() - b < BLOCKED_RECHECK_MS) continue;
    // Expired more than a day ago and never posted (the keeper was down): post anyway — the candle is permanent.
    const open = await candleOpen(asset, expiry * 1000, 3000);
    if (!open) continue; // not published yet; next tick
    if (BOOK_V2 && !(await withinMoveLimit(asset, open.raw, k, expiry, open.price))) continue;
    budget.tx--;
    const ok = await send(
      () => wallet().writeContract({ address: KEEPER_ORACLE, abi: oracleAbi, functionName: "post", args: [b32, BigInt(expiry), open.raw] }),
      `post ${asset} ${iso(expiry).slice(11)} = ${open.price}`,
    );
    if (ok) {
      posted.add(k);
      blocked.delete(k);
      log(`settlement ${iso(expiry)}Z ${asset} ${open.price} (final in 10 min)`);
    }
  }
}

/** Every (asset, expiry) that needs a settlement price: each listed series and each taken duel. */
function* priced(): Generator<{ asset: Asset; expiry: number }> {
  yield* series.values();
  for (const d of duels.values()) if (d.state === 2) yield d;
}

/* ------------------------------------------------------------ duels */

/** Learn new duels (one read each) and keep the ones still in play. */
async function scanDuels() {
  const count = Number(await publicClient.readContract({ address: DUELS, abi: duelsAbi, functionName: "duelCount" }));
  if (duelsScanned === 0) duelsScanned = Math.max(0, count - 500);
  for (let id = duelsScanned; id < count; id++) {
    const d = await publicClient.readContract({ address: DUELS, abi: duelsAbi, functionName: "getDuel", args: [BigInt(id)] });
    const asset = assetFromB32(d.underlying);
    if (!asset || d.state > 2) continue;
    duels.set(id, { id, asset, expiry: Number(d.expiry), takeBy: Number(d.takeBy), state: d.state, checkedAt: 0 });
  }
  duelsScanned = count;
}

/**
 * 2c. Pay out duels. Anyone may call these; the keeper makes sure someone does.
 *   taken, price final  → settle: the winner is paid (or both refunded on a tie)
 *   open, past takeBy   → cancel: the maker's stake goes back
 *   taken, no price 3 days after expiry → void: both refunded
 * Runs before the daily gas cap is checked: these move users' money home.
 */
async function payDuels(budget: { tx: number }) {
  const now = Math.floor(Date.now() / 1000);
  for (const d of [...duels.values()].sort((a, b) => a.expiry - b.expiry)) {
    if (budget.tx <= 0) return;
    const takenDue = now >= d.expiry + 600; // the earliest a posted price is final
    const openDue = now > d.takeBy;
    if (!takenDue && !openDue) continue;
    if (Date.now() - d.checkedAt < DUEL_RECHECK_MS) continue;
    d.checkedAt = Date.now();
    const cur = await publicClient.readContract({ address: DUELS, abi: duelsAbi, functionName: "getDuel", args: [BigInt(d.id)] });
    d.state = cur.state;
    if (cur.state > 2) {
      duels.delete(d.id);
      continue;
    }
    if (cur.state === 1) {
      if (!openDue) continue;
      budget.tx--;
      if (await send(() => wallet().writeContract({ address: DUELS, abi: duelsAbi, functionName: "cancel", args: [BigInt(d.id)] }), `duel ${d.id} refund`)) {
        duels.delete(d.id);
        log(`duel ${d.id}: nobody took it, stake refunded to the maker`);
      }
      continue;
    }
    if (!takenDue) continue;
    const [, ready] = await publicClient.readContract({ address: ORACLE, abi: oracleAbi, functionName: "settlementPrice", args: [assetOf(d.asset).b32, BigInt(d.expiry)] });
    const fn = ready ? "settle" : now >= d.expiry + 3 * 86_400 ? "voidDuel" : null;
    if (!fn) continue;
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: DUELS, abi: duelsAbi, functionName: fn, args: [BigInt(d.id)] }), `duel ${d.id} ${fn}`)) {
      duels.delete(d.id);
      log(`duel ${d.id} ${d.asset} ${iso(d.expiry)}Z: ${fn === "settle" ? "settled, winner paid" : "no price in 3 days, both refunded"}`);
    }
  }
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16);

/**
 * v2: would the operator's post pass the KeeperOracle's move limit? The
 * contract refuses a price more than maxMoveBps from the last post made in
 * the past day. Checked here first so a real crash costs no gas and does not
 * retry every tick: the expiry is parked and flagged, and the owner (the
 * Safe) posts it without the limit.
 */
async function withinMoveLimit(asset: Asset, raw: bigint, k: string, expiry: number, price: number): Promise<boolean> {
  const b32 = assetOf(asset).b32;
  const [[last, at], bps] = await Promise.all([
    publicClient.readContract({ address: KEEPER_ORACLE, abi: keeperV2Abi, functionName: "lastPost", args: [b32] }),
    publicClient.readContract({ address: KEEPER_ORACLE, abi: keeperV2Abi, functionName: "maxMoveBps" }),
  ]);
  if (at === 0n || Date.now() / 1000 > Number(at) + 86_400) return true;
  const diff = raw > last ? raw - last : last - raw;
  if (diff * 10_000n <= last * BigInt(bps)) return true;
  if (!blocked.has(k)) {
    log(`ALERT ${asset} ${iso(expiry)}: candle ${price} is ${(Number(diff) / Number(last) * 100).toFixed(1)}% from the last post (limit ${bps / 100}%). Not posted — the owner must post it (KeeperOracle.post from the Safe).`);
  }
  blocked.set(k, Date.now());
  return false;
}

/** v2: the PrecompileOracle's price source, re-read once a minute (it changes only through a 2-day delay). */
async function priceSource() {
  if (srcCache && Date.now() - srcCache.at < 60_000) return srcCache;
  const [source, since, window] = await Promise.all([
    publicClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "source" }),
    publicClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "sourceSince" }),
    publicClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "captureWindow" }),
  ]);
  srcCache = { on: !/^0x0{40}$/i.test(source), since: Number(since), window: Number(window), at: Date.now() };
  return srcCache;
}

/**
 * 2b. v2: capture each expiry from HyperCore in the first seconds after it.
 * Runs on every executor tick (not the 4-second book cadence): the window is
 * only `captureWindow` seconds long. Anyone may call capture; the keeper just
 * makes sure someone does. A capture that misses falls back to the post.
 */
async function captureDue() {
  const src = await priceSource();
  if (!src.on) return;
  const now = Math.floor(Date.now() / 1000);
  for (const s of priced()) {
    const k = `${s.asset}:${s.expiry}`;
    if (captureDone.has(k) || s.expiry < src.since || s.expiry > now) continue;
    if (now >= s.expiry + src.window) {
      captureDone.add(k); // missed or done; the settle job handles the fallback
      continue;
    }
    captureDone.add(k);
    const ok = await send(
      () => wallet().writeContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "capture", args: [assetOf(s.asset).b32, BigInt(s.expiry)] }),
      `capture ${s.asset} ${iso(s.expiry).slice(11)}`,
    );
    if (ok) log(`captured ${s.asset} ${iso(s.expiry)}Z from HyperCore`);
  }
}

/** 3. One asset's vault: harvest what expired, quote what is hot, pull what went cold. */
async function vault(asset: Asset, mark: Mark, hotAll: number[], live: boolean, budget: { tx: number }) {
  const V = assetOf(asset).vault;
  if (!V) return;
  const mem = memOf(asset);
  const b32 = assetOf(asset).b32;
  const now = Math.floor(Date.now() / 1000);
  const tracked = (await publicClient.readContract({ address: V, abi: vaultAbi, functionName: "trackedSeries" })).map(Number);

  // harvest: settled series only (posted + 10 min), so redeem pays out
  for (const id of tracked) {
    const m = series.get(id);
    if (!m || m.expiry > now || harvested.has(id) || budget.tx <= 0) continue;
    const [, ready] = await publicClient.readContract({ address: ORACLE, abi: oracleAbi, functionName: "settlementPrice", args: [b32, BigInt(m.expiry)] });
    if (!ready) continue;
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "harvest", args: [BigInt(id)] }), `harvest ${asset} ${id}`)) harvested.add(id);
  }

  // An empty vault has nothing to quote with: skip quotes and σ (a requote costs ~0.9M gas).
  const shares = await publicClient.readContract({ address: V, abi: vaultAbi, functionName: "totalShares" });
  if (shares === 0n) return;

  // hot: this asset's series a trader opened in the last 90 s
  const hot = hotAll.filter((id) => {
    const m = series.get(id);
    return m && m.asset === asset && m.expiry - now > 75; // the vault stops a minute before expiry anyway
  });
  const due = hot.filter((id) => {
    const q = mem.lastQuote.get(id);
    return !q || Date.now() - q.at > REQUOTE_AGE_MS || Math.abs(mark.price / q.mark - 1) > REQUOTE_MOVE;
  });
  const room = 31 - tracked.length; // MAX_SERIES is 32; harvest frees slots
  const batch = due.filter((id) => tracked.includes(id) || room > 0).slice(0, MAX_REQUOTE_PER_TX);
  if (batch.length && budget.tx > 0) {
    budget.tx--;
    const ok = await send(
      () => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "pushAndRequote", args: [mark.raw, mark.sourceMs, batch.map(BigInt)], gas: 900_000n * BigInt(batch.length) + 300_000n }),
      `requote ${asset} ${batch.join(",")}`,
    );
    if (ok) {
      for (const id of batch) mem.lastQuote.set(id, { mark: mark.price, at: Date.now() });
      mem.lastMarkPushAt = Date.now();
    }
  }

  // deposits/withdrawals price shares at NAV and need a mark under 10 s old:
  // push one every few seconds while someone has an amount in this vault's ticket
  if (live && tracked.length && Date.now() - mem.lastMarkPushAt > MARK_PUSH_MS && budget.tx > 0) {
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "pushMark", args: [mark.raw, mark.sourceMs] }), `mark ${asset} ${mark.price}`)) {
      mem.lastMarkPushAt = Date.now();
    }
  }

  // cold: quoted before, nobody looking for 3 minutes — pull the quotes so a stale price can't be picked off
  const cold = [...mem.lastQuote.keys()].filter((id) => !hot.includes(id) && Date.now() - mem.lastQuote.get(id)!.at > 180_000 && (series.get(id)?.expiry ?? 0) > now);
  if (cold.length && budget.tx > 0) {
    budget.tx--;
    if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "cancelQuotes", args: [cold.map(BigInt)] }), `pull ${asset} ${cold.join(",")}`)) {
      for (const id of cold) mem.lastQuote.delete(id);
    }
  }
  for (const id of [...mem.lastQuote.keys()]) if ((series.get(id)?.expiry ?? 0) <= now) mem.lastQuote.delete(id);

  // σ: hourly while the vault is in use, same measure Climb uses
  if ((hot.length || tracked.length) && Date.now() - mem.lastSigmaAt > 3600_000 && budget.tx > 0) {
    mem.lastSigmaAt = Date.now();
    try {
      const s = await sigmaWad(asset);
      budget.tx--;
      await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "setSigma", args: [s] }), `sigma ${asset} ${s}`);
    } catch (err) {
      log(`sigma ${asset}: ${String(err).slice(0, 120)}`);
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

/**
 * Fund a vault with tUSDC from the keeper (open mint) if it has no LPs yet.
 * At most 6 transactions a tick; picks up where it stopped on the next one.
 */
async function seedVault(asset: Asset) {
  const V = assetOf(asset).vault;
  const mem = memOf(asset);
  if (!V || mem.seeded) return;
  if (IS_MAINNET) {
    mem.seeded = true; // real USDC: vaults are funded by depositors, never minted
    return;
  }
  const shares = await publicClient.readContract({ address: V, abi: vaultAbi, functionName: "totalShares" });
  if (shares > 0n) {
    mem.seeded = true;
    return;
  }
  const amount = BigInt(Math.round(SEED[asset])) * 1_000_000n;
  const mintAbi = parseAbi(["function mint(address to, uint256 amount)"]);
  // Climb's bankroll lives in this wallet too: mint the seed on top, never spend the game's money.
  for (let n = 0; mem.minted < amount; n++) {
    if (n >= 6) return;
    const left = amount - mem.minted;
    const chunk = left > 10_000_000_000n ? 10_000_000_000n : left; // MockUSDC mints up to 10k a call
    if (!(await send(() => wallet().writeContract({ address: COLLATERAL, abi: mintAbi, functionName: "mint", args: [HOUSE, chunk] }), `mint ${Number(chunk) / 1e6} tUSDC for ${asset} vault`))) return;
    mem.minted += chunk;
  }
  if (!(await send(() => wallet().writeContract({ address: COLLATERAL, abi: erc20Abi, functionName: "approve", args: [V, amount] }), `approve ${asset} vault`))) return;
  if (await send(() => wallet().writeContract({ address: V, abi: vaultAbi, functionName: "deposit", args: [amount] }), `${asset} vault deposit ${Number(amount) / 1e6} tUSDC`)) {
    mem.seeded = true;
    log(`${asset} vault seeded with ${Number(amount) / 1e6} tUSDC`);
  }
}

/** Hyperliquid mids for the assets that need work this tick. */
async function marks(assets: Asset[]): Promise<Map<Asset, Mark>> {
  const out = new Map<Asset, Mark>();
  for (const a of assets) {
    try {
      out.set(a, await readMark(a));
    } catch (err) {
      log(`mark ${a}: ${String((err as Error).message ?? err).slice(0, 120)}`);
    }
  }
  return out;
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
    if (enabled) {
      log(`book ${BOOK} · oracle ${ORACLE}${BOOK_V2 ? ` (keeper ${KEEPER_ORACLE})` : ""} · vaults ${ASSETS.map((a) => `${a.sym} ${a.vault ?? "none"}`).join(", ")}${DUELS_ON ? ` · duels ${DUELS}` : ""}`);
      if (IS_MAINNET && !BOOK_V2) log("ALERT mainnet without a v2 book: set NEXT_PUBLIC_BOOK_KEEPER_ORACLE");
    }
  }
  if (!enabled) return;
  // v2 capture first and on every tick: its window is seconds long.
  if (BOOK_V2) {
    try {
      await captureDue();
    } catch (err) {
      log(`capture: ${String((err as Error).message ?? err).split("\n")[0].slice(0, 160)}`);
    }
  }
  const sec = new Date().getUTCSeconds();
  if (sec >= 52 || Date.now() - lastRun < 4000) return;
  lastRun = Date.now();

  // While a Climb round is live its bails need the loop back fast: do less per tick.
  const budget = { tx: climbBusy ? 2 : MAX_TX_PER_TICK };
  try {
    await topups();
    await scan();
    // seeding is one-off and mint-heavy: one vault at a time, a few transactions a tick
    const unseeded = ASSETS.find((a) => a.vault && !memOf(a.sym).seeded);
    if (unseeded) await seedVault(unseeded.sym);
    if (DUELS_ON) await scanDuels();
    await settle(budget);
    if (DUELS_ON) await payDuels(budget);
    if (IS_MAINNET && Date.now() - lastBalanceCheck > 3600_000) {
      lastBalanceCheck = Date.now();
      const bal = await publicClient.getBalance({ address: HOUSE });
      if (bal < LOW_BALANCE_WEI) log(`ALERT keeper gas low: ${formatEther(bal)} HYPE left in ${HOUSE}`);
    }
    if (overGasCap()) return;

    const viewing = new Set(await freshBeats(VIEWER_ID, VIEWER_FRESH_MS));
    const hot = (await freshBeats(HOT_PREFIX, HOT_FRESH_MS)).map((id) => Number(id.slice(HOT_PREFIX.length)));
    const live = new Set(await freshBeats("vault-live", VAULT_LIVE_FRESH_MS));
    const hotAssets = new Set(hot.map((id) => series.get(id)?.asset).filter(Boolean) as Asset[]);

    // An asset needs work if someone is on its chain, has one of its series open, or has its vault ticket open.
    const active = ASSETS.map((a) => a.sym).filter(
      (a) =>
        viewing.has(`${VIEWER_ID}:${a}`) ||
        (a === "HYPE" && [...viewing].some((v) => /^trade-viewer:(5m|15m|1h|1d)$/.test(v))) ||
        hotAssets.has(a) ||
        live.has(`vault-live:${a}`) ||
        (a === "HYPE" && live.has("vault-live")),
    );
    if (!active.length) return;
    const ms = await marks(active);
    for (const a of active) {
      const mark = ms.get(a);
      if (!mark) continue;
      const watching = viewing.has(`${VIEWER_ID}:${a}`) || (a === "HYPE" && [...viewing].some((v) => /^trade-viewer:(5m|15m|1h|1d)$/.test(v)));
      if (watching) await roll(a, mark.price, viewing, budget);
      await vault(a, mark, hot, live.has(`vault-live:${a}`) || (a === "HYPE" && live.has("vault-live")), budget);
      if (budget.tx <= 0) break;
    }
  } catch (err) {
    log(`tick: ${String((err as Error).message ?? err).split("\n")[0].slice(0, 200)}`);
  }
}

export const BOOK_VIEWER_ID = VIEWER_ID;
export const BOOK_HOT_PREFIX = HOT_PREFIX;
