import Anthropic from "@anthropic-ai/sdk";
import { isAddress, type Address } from "viem";
import { isAsset, ASSETS, ASSET_SYMS } from "@/lib/book";
import { IS_MAINNET } from "@/lib/elysium";
import { TOOLS, runTool, stepLabel, type Proposal } from "@/lib/ask/tools";

/**
 * "Ask the book": the user describes a view in plain words, Claude reads the
 * live book with tools and builds the trade, and every number on the card
 * comes from code (src/lib/strategy.ts), never from the model's text. It
 * proposes only; the user loads it into the ticket and signs every leg.
 *
 * POST { q, asset, kind, wallet?, turns? } → NDJSON stream of
 *   {t:"step", id, label} · {t:"step_done", id, ok, summary} · {t:"proposal", p}
 *   {t:"text", text} · {t:"error", text} · {t:"done", ms, tokens, model}
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MODEL = process.env.ASK_MODEL || "claude-opus-5-5";
const MAX_ROUNDS = 6;

const NET_LINE = IS_MAINNET
  ? "on Kinetiq's Elysium mainnet, in beta: real USDC, not yet audited, with caps ($10,000 in the whole book, $2,000 in one series, $500 net per wallet)"
  : "on Kinetiq's Elysium testnet (test money: tUSDC from the faucet)";
const CASH_WORD = IS_MAINNET ? "USDC" : "tUSDC";

const SYSTEM = `You are "Ask the book", the trade builder inside ROPES /trade: an onchain options order book ${NET_LINE}.

The book:
- Underlyings ${ASSET_SYMS.join(", ")}. Expiries roll: the nearest 5-minute, 15-minute, 1-hour and daily (08:00 UTC) expiry. Settlement is Hyperliquid's 1-minute candle open at expiry, posted by the keeper.
- One option is one coin, except 100KNTQ (Kinetiq's token): one option is 100 KNTQ, and its spot, strikes, prices and payouts are all per 100 KNTQ. Calls pay min(max(S − K, 0), K): capped at the strike so they can be fully backed. Puts pay max(K − S, 0).
- Writing (selling without holding) locks K ${CASH_WORD} per option until expiry and keeps the premium. No margin, no liquidations. Collateral is NOT netted across legs: the short leg of a spread locks its full strike too, so a call spread locks about one coin's price in ${CASH_WORD} per option.
- Every bid and ask is a real resting order, from traders or the backstop vault (one per asset), which quotes around a Black-Scholes model on the live Hyperliquid price. Taker fees apply.
- Minimum size 0.1 option, steps of 0.01. Legs are separate orders the user signs one at a time.

Your job: turn the user's view into a concrete trade on the live book, or explain their positions and results.
1. Read what you need: read_chain for the expiry that fits their time frame (it includes the spot price), read_market only to compare expiries or see the 24h move, read_wallet for questions about their own trades.
2. To propose a trade, ALWAYS call price_strategy; the user sees its result as a card with a "load into ticket" button. Pick the structure that fits the view: a call or put for a direction; a straddle or strangle for "big move either way"; a written put or call for "it won't go past X"; a vertical spread only when the user asks for one or wants to cap the outcome, since its short leg locks full collateral here. "Cheap" means little cash needed: a single bought option, out of the money. Prefer strikes with live quotes. Avoid strikes the chain shows as near-certain or near-hopeless (chance_above under 5% or over 95%): a 0.001 option that almost never pays is not a real trade. If the expiry has only a few minutes left and the user's time frame is longer, say so and suggest the next expiry (they can pick it in the left column). Default to the ticket size (${ASSETS.map((a) => `${a.size} for ${a.sym}`).join(", ")}) unless the user names one.
3. If price_strategy errors, fix the input and call it again. At most two proposals per answer.

Rules:
- Every number you write must come from a tool result in this conversation. Never estimate, round loosely or invent a price, probability or payoff.
- You build the user's view; you do not have a view. Never say whether the price will go up or down, whether a trade is good, or that they should trade. "Chance" is the model's number, say so.
- Be brief: at most 60 words after the card, plain sentences, no markdown, no lists. The card already shows every number, so do not repeat them (one at most). Say how you read the view, why this structure fits it, and the one risk that matters (for writes: what happens if the price goes through the strike). If the prices come from the model because nobody quotes yet, say the order will rest until someone takes it.
- If the view is vague, choose the most natural reading, state it in one clause, and build it. Ask a question only if you truly cannot build anything.
${IS_MAINNET ? "- This is real money in an unaudited beta. Never encourage a trade or a size; if the user asks about safety, point them to the Risks page. A trade that would pass a cap is refused by the contract: keep proposals under $500 of cash needed. Do not mention tokens, airdrops or rewards." : "- Testnet only: no real money is involved. Do not mention tokens, airdrops or rewards."}
- If asked about anything other than this book, options on it, or the user's trades here, say briefly that you only build trades on the ROPES book.`;

/* ------------------------------------------------------------ rate limits */

const WINDOW_MS = 10 * 60_000;
const PER_IP = Number(process.env.ASK_PER_IP ?? 12);
const PER_DAY = Number(process.env.ASK_PER_DAY ?? 500);
const hits = new Map<string, number[]>();
let day = { key: "", n: 0 };

function allow(keys: string[]): string | null {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  if (day.key !== today) day = { key: today, n: 0 };
  if (day.n >= PER_DAY) return "The copilot has hit its daily limit. It resets at 00:00 UTC.";
  for (const k of keys) {
    const list = (hits.get(k) ?? []).filter((t) => now - t < WINDOW_MS);
    if (list.length >= PER_IP) return `That's ${PER_IP} questions in 10 minutes. Try again in a few minutes.`;
    hits.set(k, list);
  }
  for (const k of keys) hits.get(k)!.push(now);
  day.n++;
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  return null;
}

/* ------------------------------------------------------------ route */

interface Turn { role: "user" | "assistant"; text: string }

/** GET: whether the copilot is switched on (the panel hides itself until it is). */
export async function GET() {
  return Response.json({ ready: !!process.env.ANTHROPIC_API_KEY, model: MODEL }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request) {
  if (!process.env.ANTHROPIC_API_KEY) return Response.json({ error: "The copilot is not configured." }, { status: 503 });
  const body = (await req.json().catch(() => null)) as { q?: string; asset?: string; kind?: string; wallet?: string; turns?: Turn[] } | null;
  const q = String(body?.q ?? "").trim().slice(0, 600);
  if (!q) return Response.json({ error: "Ask something." }, { status: 400 });
  const asset = isAsset(body?.asset) ? body!.asset : "HYPE";
  const kind = ["5m", "15m", "1h", "1d"].includes(String(body?.kind)) ? String(body!.kind) : "15m";
  const wallet = body?.wallet && isAddress(body.wallet) ? (body.wallet as Address) : null;

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "local";
  const blocked = allow([`ip:${ip}`, ...(wallet ? [`w:${wallet.toLowerCase()}`] : [])]);
  if (blocked) return Response.json({ error: blocked }, { status: 429 });

  // Earlier turns as plain text (no thinking or tool blocks): enough for follow-ups like "make it smaller".
  const turns = (Array.isArray(body?.turns) ? body!.turns : [])
    .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.text === "string" && t.text.trim())
    .slice(-6)
    .map((t) => ({ role: t.role, text: t.text.slice(0, 1500) }));
  while (turns.length && turns[0].role !== "user") turns.shift();
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  for (const t of turns) {
    const last = messages[messages.length - 1];
    if (last && last.role === t.role) last.content = `${last.content as string}\n\n${t.text}`;
    else messages.push({ role: t.role, content: t.text });
  }
  const context = `[Screen: ${asset} options, ${kind} expiry selected. Wallet ${wallet ? "connected" : "not connected"}. Time ${new Date().toISOString().slice(11, 16)} UTC.]`;
  if (messages.length && messages[messages.length - 1].role === "user") messages.pop();
  messages.push({ role: "user", content: `${context}\n\n${q}` });

  const client = new Anthropic();
  const enc = new TextEncoder();
  const started = Date.now();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (o: unknown) => controller.enqueue(enc.encode(JSON.stringify(o) + "\n"));
      let tokens = 0;
      const expiries = new Map<string, number>();
      let model = MODEL;
      try {
        for (let round = 0; round < MAX_ROUNDS; round++) {
          const res = await client.beta.messages.create({
            model: MODEL,
            max_tokens: 8000,
            system: SYSTEM,
            tools: TOOLS,
            messages,
            output_config: { effort: "low" },
            cache_control: { type: "ephemeral" },
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          });
          model = res.model;
          tokens += res.usage.input_tokens + res.usage.output_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);

          if (res.stop_reason === "refusal") {
            send({ t: "error", text: `The copilot declined that one. Try describing a price view on ${ASSET_SYMS.join(" or ")}.` });
            break;
          }
          const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("").trim();
          const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
          if (res.stop_reason !== "tool_use" || !uses.length) {
            if (res.stop_reason === "max_tokens" && !text) send({ t: "error", text: "That answer ran long. Ask a narrower question." });
            if (text) send({ t: "text", text });
            break;
          }
          if (text) send({ t: "note", text });
          messages.push({ role: "assistant", content: res.content });

          const results = await Promise.all(
            uses.map(async (u) => {
              const input = (u.input ?? {}) as Record<string, unknown>;
              send({ t: "step", id: u.id, label: stepLabel(u.name, input) });
              try {
                const out = await runTool(u.name, input, { wallet, expiries, onProposal: (p: Proposal) => send({ t: "proposal", p }) });
                send({ t: "step_done", id: u.id, ok: true, summary: out.summary });
                return { type: "tool_result" as const, tool_use_id: u.id, content: out.content };
              } catch (e) {
                const msg = String((e as Error).message ?? e).slice(0, 300);
                send({ t: "step_done", id: u.id, ok: false, summary: msg });
                return { type: "tool_result" as const, tool_use_id: u.id, content: msg, is_error: true };
              }
            }),
          );
          messages.push({ role: "user", content: results });
          if (round === MAX_ROUNDS - 1) send({ t: "error", text: "That took too many steps. Try a more specific question." });
        }
      } catch (e) {
        console.error("[ask]", e instanceof Anthropic.APIError ? `${e.status} ${e.message}` : e);
        const text =
          e instanceof Anthropic.RateLimitError
            ? "The copilot is busy. Try again in a minute."
            : e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError
              ? "The copilot is not configured right now."
              : e instanceof Anthropic.APIError
                ? "The copilot couldn't answer just now. Try again."
                : "Couldn't read the book just now. Try again.";
        send({ t: "error", text });
      }
      send({ t: "done", ms: Date.now() - started, tokens, model });
      controller.close();
    },
  });

  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
