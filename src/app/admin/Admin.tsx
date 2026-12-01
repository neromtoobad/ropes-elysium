"use client";

/**
 * /admin: the owner's buttons for the timelock. Every owner action on the book
 * is queued here first, waits the public delay (48 h on mainnet), then runs.
 * Anyone can open the page; only the timelock admin's wallet can sign.
 *
 * Each action is a fixed call, so the owner never types calldata.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { encodeFunctionData, parseAbiItem, type Address } from "viem";
import { Nav, Footer } from "../rb/Chrome";
import { useAccount, connect, elysiumWallet, publicClient } from "@/app/wallet";
import { explain } from "../rb/bookTx";
import { BOOK, TIMELOCK, bookAbi, bookAdminAbi, timelockAbi, assetOf, isAsset, type Asset } from "@/lib/book";
import { EXPLORER } from "@/lib/elysium";

const QUEUED = parseAbiItem("event Queued(bytes32 indexed id, address indexed target, uint256 value, bytes data, uint256 eta)");
const CHUNK = 50_000n;
const BOOK_DEPLOY_BLOCK = BigInt((process.env.NEXT_PUBLIC_BOOK_DEPLOY_BLOCK ?? "").trim() || "0");

interface Action {
  key: string;
  title: string;
  what: string;
  data: `0x${string}`;
  /** Already in effect on the book? */
  done: () => Promise<boolean>;
}

const listing = (sym: Asset): Action => ({
  key: `list:${sym}`,
  title: `List ${assetOf(sym).name} (${sym})`,
  what: `Lets the book take ${sym} series. One option is 100 KNTQ, priced from Hyperliquid's KNTQ/USDC spot pair.`,
  data: encodeFunctionData({ abi: bookAdminAbi, functionName: "setUnderlying", args: [assetOf(sym).b32, true] }),
  done: () => publicClient().readContract({ address: BOOK, abi: bookAbi, functionName: "underlyingAllowed", args: [assetOf(sym).b32] }),
});

/** Only markets this network's site knows (100KNTQ is mainnet only). */
const ACTIONS: Action[] = (["100KNTQ"] as Asset[]).filter((s) => isAsset(s)).map(listing);

type State =
  | { kind: "loading" }
  | { kind: "done" }
  | { kind: "idle" }
  | { kind: "queued"; eta: number; tx: string };

const fmt = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
function left(s: number) {
  if (s <= 0) return "now";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `in ${h} h ${m} min` : `in ${m} min`;
}

/** The latest Queued event for (book, data) that is still queued, if any. */
async function findQueued(data: `0x${string}`): Promise<{ eta: number; tx: string } | null> {
  const pc = publicClient();
  const head = await pc.getBlockNumber();
  let best: { eta: number; tx: string; id: `0x${string}` } | null = null;
  for (let from = BOOK_DEPLOY_BLOCK; from <= head; from += CHUNK) {
    const to = from + CHUNK - 1n < head ? from + CHUNK - 1n : head;
    const logs = await pc.getLogs({ address: TIMELOCK, event: QUEUED, args: { target: BOOK }, fromBlock: from, toBlock: to });
    for (const l of logs) if (l.args.data?.toLowerCase() === data.toLowerCase()) best = { eta: Number(l.args.eta), tx: l.transactionHash, id: l.args.id! };
  }
  if (!best) return null;
  const still = await pc.readContract({ address: TIMELOCK, abi: timelockAbi, functionName: "queued", args: [best.id] });
  return still ? { eta: best.eta, tx: best.tx } : null;
}

function Row({ a, account, admin, delay }: { a: Action; account: Address | null; admin: string | null; delay: number }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const load = useCallback(async () => {
    try {
      if (await a.done()) return setState({ kind: "done" });
      const q = await findQueued(a.data);
      setState(q ? { kind: "queued", ...q } : { kind: "idle" });
    } catch (e) {
      setMsg(explain(e));
      setState({ kind: "idle" });
    }
  }, [a]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 15_000);
    return () => clearInterval(t);
  }, []);

  const isAdmin = !!account && !!admin && account.toLowerCase() === admin.toLowerCase();

  async function send(fn: "queue" | "execute", eta: number) {
    if (!account) return;
    setBusy(true);
    setMsg(null);
    try {
      const pc = publicClient();
      const args = [BOOK, 0n, a.data, BigInt(eta)] as const;
      const { request } = await pc.simulateContract({ account, address: TIMELOCK, abi: timelockAbi, functionName: fn, args });
      const w = await elysiumWallet(account);
      const hash = await w.writeContract(request);
      setMsg("Sent. Waiting for the block…");
      const r = await pc.waitForTransactionReceipt({ hash, timeout: 90_000 });
      if (r.status !== "success") throw new Error("The transaction reverted.");
      setMsg(fn === "queue" ? `Queued. It can run from ${fmt(eta)}.` : "Done: it is in effect on the book.");
      await load();
    } catch (e) {
      setMsg(explain(e));
    } finally {
      setBusy(false);
    }
  }

  let status: React.ReactNode = "Reading the chain…";
  let button: React.ReactNode = null;
  if (state.kind === "done") status = "In effect on the book.";
  if (state.kind === "idle") {
    status = `Not queued. Once queued, it can run ${Math.round(delay / 3600)} hours later.`;
    button = (
      <button className="rb-btn" disabled={!isAdmin || busy} onClick={() => send("queue", Math.floor(Date.now() / 1000) + delay + 600)}>
        {busy ? "Signing…" : "Queue it"}
      </button>
    );
  }
  if (state.kind === "queued") {
    const ready = now >= state.eta;
    status = (
      <>
        Queued (
        <a className="rb-cy" href={`${EXPLORER}/tx/${state.tx}`} target="_blank" rel="noreferrer">
          tx
        </a>
        ). Can run from {fmt(state.eta)}, {left(state.eta - now)}.
      </>
    );
    button = (
      <button className="rb-btn" disabled={!isAdmin || busy || !ready} onClick={() => send("execute", state.eta)}>
        {busy ? "Signing…" : ready ? "Run it" : "Waiting for the timelock"}
      </button>
    );
  }

  return (
    <section className="rb-panel box">
      <h2>{a.title}</h2>
      <p>{a.what}</p>
      <p className="rb-mono rb-faint">{status}</p>
      {button}
      {msg && <p className="rb-mono">{msg}</p>}
    </section>
  );
}

export default function Admin() {
  const [account, setAccount] = useAccount();
  const [admin, setAdmin] = useState<string | null>(null);
  const [delay, setDelay] = useState(48 * 3600);

  useEffect(() => {
    const pc = publicClient();
    void Promise.all([
      pc.readContract({ address: TIMELOCK, abi: timelockAbi, functionName: "admin" }),
      pc.readContract({ address: TIMELOCK, abi: timelockAbi, functionName: "delay" }),
    ]).then(([a, d]) => {
      setAdmin(a);
      setDelay(Number(d));
    }).catch(() => {});
  }, []);

  const isAdmin = !!account && !!admin && account.toLowerCase() === admin.toLowerCase();

  return (
    <div className="rb rb-vault rb-proof">
      <Nav />
      <main className="vwrap">
        <section className="lede">
          <div className="rb-kicker">owner actions · timelock</div>
          <h1>Owner actions.</h1>
          <p>
            Every change to the book is queued here in public and can only run {Math.round(delay / 3600)} hours later. Only the timelock admin
            {admin ? ` (${admin.slice(0, 6)}…${admin.slice(-4)})` : ""} can sign. Every step shows in the admin log on <Link className="rb-cy" href="/proof">/proof</Link>.
          </p>
          {!account ? (
            <button className="rb-btn" onClick={() => connect().then(setAccount).catch(() => {})}>
              Connect wallet
            </button>
          ) : (
            <p className="rb-mono rb-faint">
              Connected {account.slice(0, 6)}…{account.slice(-4)}
              {isAdmin ? ": the timelock admin." : ": not the timelock admin, so the buttons stay off."}
            </p>
          )}
        </section>
        {ACTIONS.map((a) => (
          <Row key={a.key} a={a} account={account} admin={admin} delay={delay} />
        ))}
      </main>
      <Footer />
    </div>
  );
}
