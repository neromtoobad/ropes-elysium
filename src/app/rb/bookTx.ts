"use client";

/**
 * Every transaction a trader signs on the options book, from their own wallet.
 * Each call is simulated first, so a revert comes back as a plain sentence
 * ("this series has expired") instead of a wallet's opaque gas error.
 */
import { BaseError, ContractFunctionRevertedError, erc20Abi, maxUint256, type Address, type Abi } from "viem";
import { elysiumWallet, publicClient } from "@/app/wallet";
import { COLLATERAL } from "@/lib/elysium";
import { BOOK, bookAbi, toTick, toQty, USDC } from "@/lib/book";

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
  TransferFailed: "The tUSDC transfer failed. Check your balance.",
};

export function explain(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? "";
      if (REASONS[name]) return REASONS[name];
      if (/ERC20InsufficientBalance|transfer amount exceeds balance|insufficient balance/i.test(revert.message)) return "Not enough tUSDC. Mint some test tUSDC first.";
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

/** Make sure the book may pull `need` tUSDC (6 dp units). One approval covers many trades. */
async function allow(account: Address, need: bigint) {
  const pc = publicClient();
  const have = await pc.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "allowance", args: [account, BOOK] });
  if (have >= need) return;
  const bal = await pc.readContract({ address: COLLATERAL, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (bal < need) throw new Error(`You need ${(Number(need) / USDC).toFixed(2)} tUSDC and hold ${(Number(bal) / USDC).toFixed(2)}. Mint test tUSDC first.`);
  // Test token: approve once for good rather than a popup before every trade.
  await run(account, COLLATERAL, erc20Abi as Abi, "approve", [BOOK, maxUint256]);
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
