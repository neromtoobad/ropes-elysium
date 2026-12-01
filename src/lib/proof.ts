/**
 * The book's public record, for /proof: every fill, listing, settlement price
 * and vault deposit since deployment, read from Elysium logs, plus each
 * settlement checked against Hyperliquid's own 1-minute candle. Nothing here
 * comes from our database; every row carries the transaction that proves it.
 *
 * One scan from the deploy block on first use (about 20 log reads), then an
 * incremental read at most every 20 s. Settled checks are cached for good:
 * a posted price and a past candle never change.
 */
import { parseAbiItem, decodeFunctionData, hexToString, type Address, type Log } from "viem";
import { bookClient, limitedCall, seriesInfos, vaultView } from "./bookRead";
import {
  BOOK, ORACLE, KEEPER_ORACLE, BOOK_V2, TIMELOCK, ASSETS, assetFromB32, QTY_ONE, USDC, bookAdminAbi, type Asset,
  bookV2Abi, keeperV2Abi, precompileOracleAbi, timelockAbi,
} from "./book";
import { candles, toE8 } from "./hyperliquid";
import { COLLATERAL, IS_MAINNET } from "./elysium";

/**
 * Block the book and oracle were deployed in (found by binary search on
 * eth_getCode), and its date. A new deployment sets both in env.
 */
export const BOOK_DEPLOY_BLOCK = BigInt((process.env.NEXT_PUBLIC_BOOK_DEPLOY_BLOCK ?? "").trim() || (IS_MAINNET ? "0" : "32101712"));
const SINCE_DATE = (process.env.NEXT_PUBLIC_BOOK_SINCE ?? "").trim() || "26 Nov 2026";
const CHUNK = 50_000n;

/**
 * Wallets ROPES runs: the backstop vaults, the keeper and the owner. Kept
 * apart in every count. A new deployment lists its own in
 * NEXT_PUBLIC_HOUSE_WALLETS="0xaddr:tag,0xaddr:tag".
 */
export const HOUSE: Record<string, string> = IS_MAINNET
  ? {}
  : {
      "0xd6b5adf4ee823f5b77917022742f2ca0e239cf01": "owner",
      "0x1fabaeb15bcdf03f87a2821e46f182a401c9dd60": "keeper",
    };
for (const part of (process.env.NEXT_PUBLIC_HOUSE_WALLETS ?? "").split(",")) {
  const [a, tag] = part.trim().split(":");
  if (/^0x[0-9a-fA-F]{40}$/.test(a ?? "") && tag) HOUSE[a.toLowerCase()] = tag;
}
for (const a of ASSETS) if (a.vault) HOUSE[a.vault.toLowerCase()] = `${a.sym} vault`;
const isHouse = (a: string) => a.toLowerCase() in HOUSE;

const EV = {
  created: parseAbiItem("event SeriesCreated(uint256 indexed seriesId, bytes32 indexed underlying, uint64 expiry, uint64 strike, bool isCall, uint256 longId, uint256 shortId)"),
  filled: parseAbiItem(
    "event OrderFilled(uint256 indexed seriesId, uint256 indexed makerOrderId, address indexed maker, address taker, bool takerIsBuy, uint256 price, uint256 qty, uint256 makerFee, uint256 takerFee)",
  ),
  settled: parseAbiItem("event SeriesSettled(uint256 indexed seriesId, uint128 settlementPrice, uint256 payoffPerOption)"),
  posted: parseAbiItem("event PricePosted(bytes32 indexed underlying, uint64 indexed expiry, uint128 price, uint64 finalAt)"),
  corrected: parseAbiItem("event PriceCorrected(bytes32 indexed underlying, uint64 indexed expiry, uint128 oldPrice, uint128 newPrice)"),
  // book v2
  disputed: parseAbiItem("event PriceDisputed(bytes32 indexed underlying, uint64 indexed expiry, uint128 price, address guardian)"),
  resolved: parseAbiItem("event PriceResolved(bytes32 indexed underlying, uint64 indexed expiry, uint128 oldPrice, uint128 newPrice)"),
  captured: parseAbiItem("event PriceCaptured(bytes32 indexed underlying, uint64 indexed expiry, uint128 price, uint64 coreTimeMs, address by)"),
  caps: parseAbiItem("event CapsSet(uint256 capTotal, uint256 capSeries, uint256 capWallet)"),
  paused: parseAbiItem("event PausedSet(bool paused)"),
  maxMove: parseAbiItem("event MaxMoveSet(uint16 bps)"),
  srcProposed: parseAbiItem("event SourceProposed(address source, uint64 activeFrom)"),
  srcSet: parseAbiItem("event SourceSet(address source)"),
  fees: parseAbiItem("event FeesSet(uint16 makerFeeBps, uint16 takerFeeBps)"),
  owner: parseAbiItem("event OwnerSet(address owner)"),
  deposit: parseAbiItem("event Deposit(address indexed who, uint256 assets, uint256 shares)"),
  withdraw: parseAbiItem("event Withdraw(address indexed who, uint256 assets, uint256 shares)"),
  underlying: parseAbiItem("event UnderlyingSet(bytes32 indexed underlying, bool allowed)"),
  // the timelock: every owner action is queued here in public first
  queued: parseAbiItem("event Queued(bytes32 indexed id, address indexed target, uint256 value, bytes data, uint256 eta)"),
  executed: parseAbiItem("event Executed(bytes32 indexed id, address indexed target, uint256 value, bytes data, uint256 eta)"),
  cancelled: parseAbiItem("event Cancelled(bytes32 indexed id)"),
};

/** A queued timelock call in words: "list 100KNTQ on the book". */
function describeCall(target: string, data: `0x${string}`): string {
  const t = target.toLowerCase();
  const where = t === BOOK.toLowerCase() ? "the book" : ASSETS.some((a) => a.vault?.toLowerCase() === t) ? "a vault" : `${target.slice(0, 10)}…`;
  try {
    const { functionName, args } = decodeFunctionData({ abi: bookAdminAbi, data });
    if (functionName === "setUnderlying") return `${args[1] ? "list" : "delist"} ${hexToString(args[0] as `0x${string}`, { size: 32 })} on ${where}`;
    return `${functionName}(${(args ?? []).map(String).join(", ")}) on ${where}`;
  } catch {
    return `call ${data.slice(0, 10)} on ${where}`;
  }
}

export interface FillRow { block: number; tx: string; seriesId: number; maker: string; taker: string; takerIsBuy: boolean; px: number; qty: number; fees: number }
interface SeriesRow { asset: Asset; expiry: number; strike: number; isCall: boolean; tx: string }
/**
 * One settlement price. `source`: "keeper" = posted from Hyperliquid's candle
 * open; "hypercore" = captured onchain from the precompile (v2). `disputed`:
 * a guardian stopped it; `resolved`: the owner set the final price.
 */
export interface PostRow {
  asset: Asset; expiry: number; price: number; raw: bigint; tx: string; block: number; corrected: boolean;
  source: "keeper" | "hypercore"; disputed: boolean; resolved: boolean;
}
/** An owner or guardian action on the book, for the admin log on /proof. */
export interface AdminRow { block: number; tx: string; what: string }

const idx = {
  to: BOOK_DEPLOY_BLOCK - 1n,
  fills: [] as FillRow[],
  series: new Map<number, SeriesRow>(),
  settled: new Map<number, { tx: string; price: number }>(),
  posts: new Map<string, PostRow>(), // asset:expiry
  vaultFlows: new Map<string, { deposited: number; withdrawn: number; first: { block: number; tx: string } | null }>(),
  admin: [] as AdminRow[],
  at: 0,
};
let scanning: Promise<void> | null = null;

/** Read every new log from the book, the oracle and the vaults since the last scan. */
async function scan() {
  const head = await limitedCall(() => bookClient.getBlockNumber());
  const vaults = ASSETS.map((a) => a.vault).filter((v): v is Address => !!v);
  while (idx.to < head) {
    const from = idx.to + 1n;
    const to = from + CHUNK - 1n < head ? from + CHUNK - 1n : head;
    const logs = await limitedCall(() =>
      bookClient.getLogs({ address: [...new Set([BOOK, ORACLE, KEEPER_ORACLE, ...vaults, ...(ZERO.test(TIMELOCK) ? [] : [TIMELOCK])])], events: Object.values(EV), fromBlock: from, toBlock: to }),
    );
    for (const l of logs as (Log & { eventName: string; args: Record<string, unknown> })[]) apply(l, vaults);
    idx.to = to;
  }
  idx.at = Date.now();
}

function apply(l: Log & { eventName: string; args: Record<string, unknown> }, vaults: Address[]) {
  const a = l.args;
  const tx = l.transactionHash ?? "";
  const block = Number(l.blockNumber ?? 0n);
  const addr = (l.address ?? "").toLowerCase();
  switch (l.eventName) {
    case "SeriesCreated": {
      const asset = assetFromB32(a.underlying as string);
      if (asset) idx.series.set(Number(a.seriesId), { asset, expiry: Number(a.expiry), strike: Number(a.strike) / 1e8, isCall: a.isCall as boolean, tx });
      break;
    }
    case "OrderFilled":
      idx.fills.push({
        block,
        tx,
        seriesId: Number(a.seriesId),
        maker: (a.maker as string).toLowerCase(),
        taker: (a.taker as string).toLowerCase(),
        takerIsBuy: a.takerIsBuy as boolean,
        px: Number(a.price as bigint) / USDC,
        qty: Number(a.qty as bigint) / QTY_ONE,
        fees: Number((a.makerFee as bigint) + (a.takerFee as bigint)) / USDC,
      });
      break;
    case "SeriesSettled":
      idx.settled.set(Number(a.seriesId), { tx, price: Number(a.settlementPrice as bigint) / 1e8 });
      break;
    case "PricePosted": {
      const asset = assetFromB32(a.underlying as string);
      if (asset && !idx.posts.has(`${asset}:${a.expiry}`)) {
        idx.posts.set(`${asset}:${a.expiry}`, { asset, expiry: Number(a.expiry), price: Number(a.price as bigint) / 1e8, raw: a.price as bigint, tx, block, corrected: false, source: "keeper", disputed: false, resolved: false });
      }
      break;
    }
    case "PriceCaptured": {
      // A capture is the settlement price; it replaces any fallback post shown for the same expiry.
      const asset = assetFromB32(a.underlying as string);
      if (asset) idx.posts.set(`${asset}:${a.expiry}`, { asset, expiry: Number(a.expiry), price: Number(a.price as bigint) / 1e8, raw: a.price as bigint, tx, block, corrected: false, source: "hypercore", disputed: false, resolved: false });
      break;
    }
    case "PriceDisputed": {
      const asset = assetFromB32(a.underlying as string);
      const p = asset && idx.posts.get(`${asset}:${a.expiry}`);
      if (p) p.disputed = true;
      idx.admin.push({ block, tx, what: `guardian disputed ${asset ?? "?"} ${hhmmZ(Number(a.expiry))}` });
      break;
    }
    case "PriceResolved": {
      const asset = assetFromB32(a.underlying as string);
      const p = asset && idx.posts.get(`${asset}:${a.expiry}`);
      if (p) Object.assign(p, { price: Number(a.newPrice as bigint) / 1e8, raw: a.newPrice as bigint, corrected: p.corrected || a.newPrice !== a.oldPrice, disputed: false, resolved: true, tx });
      idx.admin.push({ block, tx, what: `owner resolved ${asset ?? "?"} ${hhmmZ(Number(a.expiry))} at ${Number(a.newPrice as bigint) / 1e8}` });
      break;
    }
    case "CapsSet": {
      if (addr !== BOOK.toLowerCase()) break;
      const m = (v: unknown) => (v as bigint) === 2n ** 256n - 1n ? "off" : `$${(Number(v as bigint) / USDC).toLocaleString("en-US")}`;
      idx.admin.push({ block, tx, what: `caps set: total ${m(a.capTotal)} · series ${m(a.capSeries)} · wallet ${m(a.capWallet)}` });
      break;
    }
    case "PausedSet": {
      if (addr !== BOOK.toLowerCase()) break;
      idx.admin.push({ block, tx, what: a.paused ? "book paused" : "book unpaused" });
      break;
    }
    case "MaxMoveSet":
      if (BOOK_V2) idx.admin.push({ block, tx, what: `keeper move limit set to ${Number(a.bps) / 100}%` });
      break;
    case "SourceProposed":
      idx.admin.push({ block, tx, what: `HyperCore price source ${String(a.source).slice(0, 10)}… proposed, allowed from ${new Date(Number(a.activeFrom) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` });
      break;
    case "SourceSet":
      idx.admin.push({ block, tx, what: ZERO.test(String(a.source)) ? "price oracle deployed with no HyperCore source: reads the keeper oracle" : `price source switched to HyperCore adapter ${String(a.source).slice(0, 10)}…` });
      break;
    case "FeesSet":
      if (BOOK_V2 && addr === BOOK.toLowerCase()) idx.admin.push({ block, tx, what: `fees set: maker ${a.makerFeeBps} bps · taker ${a.takerFeeBps} bps` });
      break;
    case "OwnerSet":
      if (BOOK_V2) idx.admin.push({ block, tx, what: `owner of ${addr === BOOK.toLowerCase() ? "the book" : addr === ORACLE.toLowerCase() ? "the price oracle" : addr === KEEPER_ORACLE.toLowerCase() ? "the keeper oracle" : "a vault"} set to ${String(a.owner).slice(0, 10)}…` });
      break;
    case "UnderlyingSet":
      if (addr === BOOK.toLowerCase()) idx.admin.push({ block, tx, what: `${a.allowed ? "listed" : "delisted"} ${hexToString(a.underlying as `0x${string}`, { size: 32 })} on the book` });
      break;
    case "Queued":
      if (addr === TIMELOCK.toLowerCase())
        idx.admin.push({ block, tx, what: `queued: ${describeCall(String(a.target), a.data as `0x${string}`)}, can run from ${new Date(Number(a.eta) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` });
      break;
    case "Executed":
      if (addr === TIMELOCK.toLowerCase()) idx.admin.push({ block, tx, what: `executed: ${describeCall(String(a.target), a.data as `0x${string}`)}` });
      break;
    case "Cancelled":
      if (addr === TIMELOCK.toLowerCase()) idx.admin.push({ block, tx, what: "a queued action was cancelled" });
      break;
    case "PriceCorrected": {
      const asset = assetFromB32(a.underlying as string);
      const p = asset && idx.posts.get(`${asset}:${a.expiry}`);
      if (p) Object.assign(p, { price: Number(a.newPrice as bigint) / 1e8, raw: a.newPrice as bigint, corrected: true, tx });
      break;
    }
    case "Deposit":
    case "Withdraw": {
      if (!vaults.some((v) => v.toLowerCase() === addr)) break;
      const f = idx.vaultFlows.get(addr) ?? { deposited: 0, withdrawn: 0, first: null };
      const amt = Number(a.assets as bigint) / USDC;
      if (l.eventName === "Deposit") (f.deposited += amt), (f.first ??= { block, tx });
      else f.withdrawn += amt;
      idx.vaultFlows.set(addr, f);
      break;
    }
  }
}

async function fresh() {
  if (Date.now() - idx.at < 20_000) return;
  scanning ??= scan().finally(() => (scanning = null));
  await scanning;
}

/* ------------------------------------------------------------ settlement checks */

/** Each posted price vs the open of Hyperliquid's 1-minute candle at expiry. Immutable once checked. */
const checks = new Map<string, { hl: number | null; match: boolean | null }>();

async function check(posts: PostRow[]) {
  // Captured prices are Hyperliquid's oracle price read onchain, not a candle open: shown, not matched.
  const todo = posts.filter((p) => p.source === "keeper" && (!checks.has(`${p.asset}:${p.expiry}`) || checks.get(`${p.asset}:${p.expiry}`)!.hl === null));
  const byAsset = new Map<Asset, PostRow[]>();
  for (const p of todo) byAsset.set(p.asset, [...(byAsset.get(p.asset) ?? []), p]);
  for (const [asset, list] of byAsset) {
    const lo = Math.min(...list.map((p) => p.expiry)) * 1000;
    const hi = Math.max(...list.map((p) => p.expiry)) * 1000 + 60_000;
    // Hyperliquid returns at most 5000 candles a call: a few hours of minutes covers the recent postings.
    const cs = await candles(asset, lo, hi)
      .catch(() => new Promise<void>((r) => setTimeout(r, 1500)).then(() => candles(asset, lo, hi)))
      .catch((e) => {
        console.warn(`[proof] candles ${asset} failed:`, (e as Error).message);
        return [];
      });
    const open = new Map(cs.map((c) => [c.t, c.o]));
    for (const p of list) {
      const o = open.get(p.expiry * 1000);
      // A disputed price is not final yet: show the candle, judge it once resolved.
      checks.set(`${p.asset}:${p.expiry}`, o === undefined ? { hl: null, match: null } : { hl: Number(o), match: p.disputed ? null : toE8(o) === p.raw });
    }
  }
}

/* ------------------------------------------------------------ the page's data */

export interface Proof {
  at: number;
  block: number;
  since: { block: number; date: string };
  volume: number; // premium traded, tUSDC
  fees: number;
  fills: number;
  wallets: number; // distinct wallets that traded, excluding the ones ROPES runs
  houseShare: number; // share of volume with a ROPES vault on one side
  outsideVolume: number; // volume where neither side is a ROPES wallet
  listed: number;
  settledSeries: number;
  openInterest: { options: number; collateral: number; series: number };
  bookBalance: number; // tUSDC the book contract holds: collateral, resting bids, fees
  posts: { total: number; corrected: number; checked: number; matched: number; rows: (Omit<PostRow, "raw"> & { hl: number | null; match: boolean | null })[] };
  vaults: { asset: Asset; address: string; nav: number; deposited: number; withdrawn: number; pnl: number; sharePrice: number; seededTx: string | null }[];
  recent: (FillRow & { series: string; makerTag: string | null; takerTag: string | null })[];
  house: Record<string, string>;
  /** Book v2 only: the beta's limits and who holds which power, read live. */
  limits: Limits | null;
  admin: AdminRow[];
}

export interface Limits {
  paused: boolean;
  caps: { total: number | null; series: number | null; wallet: number | null }; // null = off
  used: number; // escrow + collateral in the book now, the number capTotal limits
  owner: string;
  guardian: string;
  timelock: { address: string; admin: string; delayH: number } | null;
  keeper: { address: string; owner: string; operator: string; maxMovePct: number; windowMin: number };
  source: { address: string; owner: string; live: boolean; since: number; pending: string | null; pendingAt: number };
}

const MAX = 2n ** 256n - 1n;
const hhmmZ = (s: number) => new Date(s * 1000).toISOString().slice(5, 16).replace("T", " ");
const ZERO = /^0x0{40}$/i;

async function limits(): Promise<Limits | null> {
  if (!BOOK_V2) return null;
  const r = <T,>(fn: () => Promise<T>) => limitedCall(fn);
  const b = (functionName: "capTotal" | "capSeries" | "capWallet" | "escrowedUsdc" | "totalLocked") =>
    r(() => bookClient.readContract({ address: BOOK, abi: bookV2Abi, functionName }));
  const [capTotal, capSeries, capWallet, escrowed, locked, paused, owner, guardian] = await Promise.all([
    b("capTotal"), b("capSeries"), b("capWallet"), b("escrowedUsdc"), b("totalLocked"),
    r(() => bookClient.readContract({ address: BOOK, abi: bookV2Abi, functionName: "paused" })),
    r(() => bookClient.readContract({ address: BOOK, abi: bookV2Abi, functionName: "owner" })),
    r(() => bookClient.readContract({ address: BOOK, abi: bookV2Abi, functionName: "guardian" })),
  ]);
  const [kOwner, kOp, kMove, kWin, src, since, pend, pendAt, sOwner] = await Promise.all([
    r(() => bookClient.readContract({ address: KEEPER_ORACLE, abi: keeperV2Abi, functionName: "owner" })),
    r(() => bookClient.readContract({ address: KEEPER_ORACLE, abi: keeperV2Abi, functionName: "operator" })),
    r(() => bookClient.readContract({ address: KEEPER_ORACLE, abi: keeperV2Abi, functionName: "maxMoveBps" })),
    r(() => bookClient.readContract({ address: KEEPER_ORACLE, abi: keeperV2Abi, functionName: "CORRECTION_WINDOW" })),
    r(() => bookClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "source" })),
    r(() => bookClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "sourceSince" })),
    r(() => bookClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "pendingSource" })),
    r(() => bookClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "pendingSourceAt" })),
    r(() => bookClient.readContract({ address: ORACLE, abi: precompileOracleAbi, functionName: "owner" })),
  ]);
  let timelock: Limits["timelock"] = null;
  if (!ZERO.test(TIMELOCK)) {
    const [admin, delay] = await Promise.all([
      r(() => bookClient.readContract({ address: TIMELOCK, abi: timelockAbi, functionName: "admin" })),
      r(() => bookClient.readContract({ address: TIMELOCK, abi: timelockAbi, functionName: "delay" })),
    ]);
    timelock = { address: TIMELOCK, admin, delayH: Number(delay) / 3600 };
  }
  const cap = (v: bigint) => (v === MAX ? null : Number(v) / USDC);
  return {
    paused,
    caps: { total: cap(capTotal), series: cap(capSeries), wallet: cap(capWallet) },
    used: Number(escrowed + locked) / USDC,
    owner,
    guardian,
    timelock,
    keeper: { address: KEEPER_ORACLE, owner: kOwner, operator: kOp, maxMovePct: Number(kMove) / 100, windowMin: Number(kWin) / 60 },
    source: { address: ORACLE, owner: sOwner, live: !ZERO.test(src), since: Number(since), pending: ZERO.test(pend) ? null : pend, pendingAt: Number(pendAt) },
  };
}

let cache: { at: number; p: Proof } | null = null;
let building: Promise<Proof> | null = null;

export async function getProof(): Promise<Proof> {
  if (cache && Date.now() - cache.at < 20_000) return cache.p;
  building ??= build().finally(() => (building = null));
  return building;
}

async function build(): Promise<Proof> {
  await fresh();
  const fills = idx.fills;
  let volume = 0, fees = 0, house = 0, outside = 0;
  const wallets = new Set<string>();
  for (const f of fills) {
    const n = f.px * f.qty;
    volume += n;
    fees += f.fees;
    const vaultSide = [f.maker, f.taker].some((a) => HOUSE[a]?.endsWith("vault"));
    if (vaultSide) house += n;
    if (!isHouse(f.maker) && !isHouse(f.taker)) outside += n;
    for (const a of [f.maker, f.taker]) if (!isHouse(a)) wallets.add(a);
  }

  // Open interest: every listed series not settled yet, read live through the lens.
  const unsettled = [...idx.series.keys()].filter((id) => !idx.settled.has(id));
  const infos = unsettled.length ? await seriesInfos(unsettled.slice(-400)) : [];
  const live = infos.filter((s) => s.longSupply > 0);
  const openInterest = { options: live.reduce((a, s) => a + s.longSupply, 0), collateral: live.reduce((a, s) => a + s.longSupply * s.strike, 0), series: live.length };

  const bookBalance = await limitedCall(() =>
    bookClient.readContract({ address: COLLATERAL, abi: [parseAbiItem("function balanceOf(address) view returns (uint256)")], functionName: "balanceOf", args: [BOOK] }),
  )
    .then((b) => Number(b) / USDC)
    .catch(() => 0);

  const posts = [...idx.posts.values()].sort((a, b) => b.expiry - a.expiry);
  const recentPosts = posts.slice(0, 40);
  await check(recentPosts).catch(() => {});
  const rows = recentPosts.map(({ raw: _raw, ...p }) => ({ ...p, ...(checks.get(`${p.asset}:${p.expiry}`) ?? { hl: null, match: null }) }));
  const checked = [...checks.values()].filter((c) => c.match !== null);

  const vaults = [];
  for (const a of ASSETS) {
    if (!a.vault) continue;
    const v = await vaultView(a.sym).catch(() => null);
    const f = idx.vaultFlows.get(a.vault.toLowerCase()) ?? { deposited: 0, withdrawn: 0, first: null };
    if (!v) continue;
    vaults.push({ asset: a.sym, address: a.vault, nav: v.nav, deposited: f.deposited, withdrawn: f.withdrawn, pnl: v.nav - (f.deposited - f.withdrawn), sharePrice: v.sharePrice, seededTx: f.first?.tx ?? null });
  }

  const desc = (id: number) => {
    const s = idx.series.get(id);
    if (!s) return `series ${id}`;
    const k = s.asset === "HYPE" ? s.strike.toFixed(2) : Math.round(s.strike).toLocaleString("en-US");
    return `${s.asset} ${k} ${s.isCall ? "call" : "put"} · ${new Date(s.expiry * 1000).toISOString().slice(5, 16).replace("T", " ")}`;
  };
  const recent = fills.slice(-25).reverse().map((f) => ({ ...f, series: desc(f.seriesId), makerTag: HOUSE[f.maker] ?? null, takerTag: HOUSE[f.taker] ?? null }));

  const p: Proof = {
    at: Date.now(),
    block: Number(idx.to),
    since: { block: Number(BOOK_DEPLOY_BLOCK), date: SINCE_DATE },
    volume,
    fees,
    fills: fills.length,
    wallets: wallets.size,
    houseShare: volume ? house / volume : 0,
    outsideVolume: outside,
    listed: idx.series.size,
    settledSeries: idx.settled.size,
    openInterest,
    bookBalance,
    posts: { total: posts.length, corrected: posts.filter((x) => x.corrected).length, checked: checked.length, matched: checked.filter((c) => c.match).length, rows },
    vaults,
    recent,
    house: HOUSE,
    limits: await limits().catch((e) => {
      console.warn("[proof] limits:", (e as Error).message);
      return null;
    }),
    admin: idx.admin.slice(-20).reverse(),
  };
  cache = { at: Date.now(), p };
  return p;
}
