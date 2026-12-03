"use client";

/**
 * Every transaction a trader signs on the options book, from their own wallet.
 * Each call is simulated first, so a revert comes back as a plain sentence
 * ("this series has expired") instead of a wallet's opaque gas error.
 */
import { BaseError, ContractFunctionRevertedError, erc20Abi, maxUint256, type Address, type Abi } from "viem";
import { elysiumWallet, publicClient } from "@/app/wallet";
import { COLLATERAL, IS_MAINNET, CASH } from "@/lib/elysium";
import { BOOK, DUELS, assetOf, bookAbi, vaultAbi, duelsAbi, toTick, toQty, USDC, type Asset } from "@/lib/book";

const REASONS: Record<string, string> = {
  BadPrice: "Prices go in steps of $0.001.",
  BadQty: "That size is below the minimum (0.1 option).",
  Expired: "This series has expired.",
  NotExpired: "This series has not expired yet.",
  PriceNotReady: "The settlement price is not final yet. It is final 10 minutes after expiry.",
  OrderNotOpen: "That order is already filled or cancelled.",
  NotOrderOwner: "That order is not yours.",
  PostOnlyWouldCross: "That price would trade immediately.",
  InsufficientLong: "You do not hold that many of this option.",
  Paused: "The book is paused.",
  UnknownSeries: "Unknown series.",
  TransferFailed: `The ${CASH} transfer failed. Check your balance.`,
  StaleMark: "The vault's price is refreshing. Try again in a few seconds.",
  Insufficient: `The vault can't do that right now: too small, or more than its idle ${CASH}. Try a smaller amount.`,
  // book v2 beta limits
  CapTotalReached: "The book is at its beta limit. Closing trades still work; new money waits until room frees up.",
  CapSeriesReached: "This series is at its beta limit. Try another strike or expiry.",
  CapWalletReached: "That would take your wallet past its beta limit. See the limits on /proof.",
  DepositCapReached: "The vault is at its beta deposit limit.",
  // duels
  NotAllowed: "Duels aren't open on that market yet.",
  BadParam: "Check the duel: end time at least 2 minutes away and within 7 days, both stakes above $0 and within the limit.",
  BadState: "This duel has already been taken, settled or cancelled.",
  TooLate: "Too late: this duel can no longer be taken.",
  NotYours: "You can't take this duel: it's your own, or it's for someone else.",
  NotReady: "The settlement price is not final yet. It is final 10 minutes after the end time.",
  TooEarly: "Too early for that.",
};

/** Where to get the collateral, said once for every "not enough" message. */
const GET_CASH = IS_MAINNET ? "Bridge USDC to Elysium first." : "Mint test tUSDC first.";

export function explain(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? "";
      if (REASONS[name]) return REASONS[name];
      if (/ERC20InsufficientBalance|transfer amount exceeds balance|insufficient balance/i.test(revert.message)) return `Not enough ${CASH}. ${GET_CASH}`;
      if (name) return `The book refused: ${name}.`;
    }
    if (/User rejected|denied/i.test(err.message)) return "You cancelled in your wallet.";
    if (/insufficient funds/i.test(err.message)) return "No HYPE for gas. Use the gas button below.";
    return err.shortMessage || err.message.split("\n")[0];
  }
  return String((err as Error)?.message ?? err).split("\n")[0];
}

/** Simulate, sign, wait for the receipt. Returns the tx hash. */
async function run(account: Address, address: Address, abi: Abi, functionName: string, args: readonly unknown[]) {
  const pc = publicClient();
  const { request } = await pc.simulateContract({ account, address, abi, functionName, args } as never);
  const wallet = await elysiumWallet(account);
  const hash = await wallet.writeContract(request as never);
  const receipt = await pc.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== "success") throw new Error("The transaction reverted.");
  return hash;
}

/**
 * Make sure the book may pull `need` (6 dp units). Testnet: one unlimited
 * approval covers every trade. Mainnet: approve exactly what this trade
 * needs, so a wallet never leaves an open-ended allowance on a beta contract.
 */
async function allow(account: Address, need: bigint, spender: Address = BOOK) {
  const pc = publicClient();
  const have = await pc.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "allowance", args: [account, spender] });
  if (have >= need) return;
  const bal = await pc.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (bal < need) throw new Error(`You need ${(Number(need) / USDC).toFixed(2)} ${CASH} and hold ${(Number(bal) / USDC).toFixed(2)}. ${GET_CASH}`);
  await run(account, COLLATERAL, erc20Abi as Abi, "approve", [spender, IS_MAINNET ? need : maxUint256]);
}

const fee = (amount: bigint, bps: number) => (amount * BigInt(bps)) / 10_000n + 1n;

export interface Ticket {
  seriesId: number;
  strikeE8: bigint;
  qty: number; // options
  price: number; // dollars per option (limit price, or the worst price for market)
  takerBps: number;
}

/** Buy LONG: a market order fills up to `price`; a limit order rests the rest. */
export async function buy(account: Address, t: Ticket, market: boolean) {
  const qty = toQty(t.qty);
  const px = toTick(t.price, "up");
  const most = (px * qty) / 100n;
  await allow(account, most + fee(most, t.takerBps));
  if (market) return run(account, BOOK, bookAbi as Abi, "placeMarket", [BigInt(t.seriesId), true, qty, px]);
  return run(account, BOOK, bookAbi as Abi, "placeLimit", [BigInt(t.seriesId), true, px, qty, false]);
}

/** Sell LONG you hold. A market sell is a limit at the bid that does not rest. */
export async function sell(account: Address, t: Ticket, market: boolean) {
  const qty = toQty(t.qty);
  const px = toTick(t.price, "down");
  if (market) return run(account, BOOK, bookAbi as Abi, "placeMarket", [BigInt(t.seriesId), false, qty, px]);
  return run(account, BOOK, bookAbi as Abi, "placeLimit", [BigInt(t.seriesId), false, px, qty, false]);
}

/** Write: lock the collateral, mint the option and sell it at `price` (what doesn't fill rests). */
export async function write(account: Address, t: Ticket) {
  const qty = toQty(t.qty);
  const px = toTick(t.price, "down");
  const lock = (t.strikeE8 / 10_000n) * qty;
  await allow(account, lock);
  return run(account, BOOK, bookAbi as Abi, "mintAndSell", [BigInt(t.seriesId), qty, px, false]);
}

/** Close a written (short) position: buy the option back and burn the pair for the collateral. */
export async function buyBack(account: Address, t: Ticket) {
  const qty = toQty(t.qty);
  const px = toTick(t.price, "up");
  const most = (px * qty) / 100n;
  await allow(account, most + fee(most, t.takerBps));
  return run(account, BOOK, bookAbi as Abi, "buyAndBurn", [BigInt(t.seriesId), qty, px]);
}

export const cancel = (account: Address, orderId: string) => run(account, BOOK, bookAbi as Abi, "cancel", [BigInt(orderId)]);
export const redeem = (account: Address, seriesId: number) => run(account, BOOK, bookAbi as Abi, "redeem", [BigInt(seriesId)]);
export const claim = (account: Address) => run(account, BOOK, bookAbi as Abi, "claim", []);

/* ------------------------------------------------------------ backstop vault */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Shares are priced at NAV, and NAV marks the vault's options to Hyperliquid's
 * price, so the vault refuses a mark older than 10 s. The keeper pushes one
 * every few seconds while the ticket is open: retry the simulation until it
 * lands (about 25 s at most) before the wallet pops up.
 */
async function runFresh(VAULT: Address, account: Address, functionName: string, args: readonly unknown[], onWait?: () => void) {
  const pc = publicClient();
  for (let i = 0; ; i++) {
    try {
      await pc.simulateContract({ account, address: VAULT, abi: vaultAbi, functionName, args } as never);
      break;
    } catch (err) {
      const stale = err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError && e.data?.errorName === "StaleMark");
      if (!stale || i >= 12) throw err;
      onWait?.();
      await sleep(2000);
    }
  }
  return run(account, VAULT, vaultAbi as Abi, functionName, args);
}

/** Deposit `dollars` into `asset`'s vault for shares at NAV. */
export async function vaultDeposit(asset: Asset, account: Address, dollars: number, onWait?: () => void) {
  const VAULT = assetOf(asset).vault;
  if (!VAULT) throw new Error("The vault is not live yet.");
  const assets = BigInt(Math.floor(dollars * USDC));
  const pc = publicClient();
  const bal = await pc.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (bal < assets) throw new Error(`You hold ${(Number(bal) / USDC).toFixed(2)} ${CASH}. ${IS_MAINNET ? GET_CASH : "Mint test tUSDC on /trade first."}`);
  const have = await pc.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "allowance", args: [account, VAULT] });
  if (have < assets) await run(account, COLLATERAL, erc20Abi as Abi, "approve", [VAULT, IS_MAINNET ? assets : maxUint256]);
  return runFresh(VAULT, account, "deposit", [assets], onWait);
}

/** Withdraw a fraction (0–1] of your shares in `asset`'s vault, paid at NAV. */
export async function vaultWithdraw(asset: Asset, account: Address, fraction: number, onWait?: () => void) {
  const VAULT = assetOf(asset).vault;
  if (!VAULT) throw new Error("The vault is not live yet.");
  const pc = publicClient();
  const mine = await pc.readContract({ address: VAULT, abi: vaultAbi, functionName: "shares", args: [account] });
  const burned = fraction >= 1 ? mine : (mine * BigInt(Math.round(fraction * 10_000))) / 10_000n;
  if (burned === 0n) throw new Error("You have no vault shares.");
  return runFresh(VAULT, account, "withdraw", [burned], onWait);
}

/* ------------------------------------------------------------ duels */

const dollars = (v: number) => BigInt(Math.round(v * USDC));

/** Open a duel: approve your stake, then create. Returns the new duel's id. */
export async function duelCreate(
  account: Address,
  o: { asset: Asset; strike: number; above: boolean; expiry: number; takeBy: number; stake: number; theirStake: number; only?: Address | null },
): Promise<{ id: number; tx: `0x${string}` }> {
  const mine = dollars(o.stake);
  await allow(account, mine, DUELS);
  const strike = BigInt(Math.round(o.strike * 1e8));
  const args = [assetOf(o.asset).b32, BigInt(o.expiry), strike, o.above, mine, dollars(o.theirStake), BigInt(o.takeBy), o.only ?? "0x0000000000000000000000000000000000000000"] as const;
  const pc = publicClient();
  const { request, result } = await pc.simulateContract({ account, address: DUELS, abi: duelsAbi, functionName: "create", args });
  const wallet = await elysiumWallet(account);
  const tx = await wallet.writeContract(request as never);
  const receipt = await pc.waitForTransactionReceipt({ hash: tx, timeout: 90_000 });
  if (receipt.status !== "success") throw new Error("The transaction reverted.");
  // The simulated id can be stale if someone else created first: read it from the receipt
  // (DuelCreated is the only Duels event with three indexed topics).
  const log = receipt.logs.find((l) => l.address.toLowerCase() === DUELS.toLowerCase() && l.topics.length === 4);
  return { id: log?.topics[1] ? Number(BigInt(log.topics[1])) : Number(result), tx };
}

export async function duelTake(account: Address, id: number, stake: number) {
  await allow(account, dollars(stake), DUELS);
  return run(account, DUELS, duelsAbi as Abi, "take", [BigInt(id)]);
}
export const duelCancel = (account: Address, id: number) => run(account, DUELS, duelsAbi as Abi, "cancel", [BigInt(id)]);
export const duelSettle = (account: Address, id: number) => run(account, DUELS, duelsAbi as Abi, "settle", [BigInt(id)]);
