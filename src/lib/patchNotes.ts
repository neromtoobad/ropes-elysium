/**
 * What shipped, newest first. Written for players, not for git: one line per
 * thing they would notice. Add an entry with every release that changes
 * what a player sees or can do; fixes nobody could see can stay in git.
 */
export type PatchNote = { date: string; title: string; items: string[] };

export const PATCH_NOTES: PatchNote[] = [
  {
    date: "2026-12-01",
    title: "Mainnet beta",
    items: [
      "playropes.xyz now runs on Elysium mainnet with real USDC: HYPE options, 5-minute, 15-minute, 1-hour and 1-day expiries.",
      "Kinetiq's token comes next as 100KNTQ (one option is 100 KNTQ, priced from Hyperliquid's KNTQ/USDC pair). Adding it goes through the 48-hour timelock, in public on /proof.",
      "It is a beta before an outside audit, so the contracts cap it: $500 a wallet, $2,000 a series, $10,000 in the whole book.",
      "Every owner change waits 48 hours in public, a guardian can pause new business at once, and exits keep working while paused. Nobody can move funds out of the book.",
      "The backstop vaults start empty, so the book is traders' own orders until people deposit.",
      "All seven contracts are verified on the Elysium explorer. Addresses and roles are in the docs under Contracts & addresses.",
      "Climb, the one-minute testnet game, is retired.",
    ],
  },
  {
    date: "2026-12-01",
    title: "Risks page, and the beta book rehearsed",
    items: [
      "New /risk page: every way to lose money on the book in plain words (the premium, a writer's collateral, the vaults, the settlement price, contract bugs, what the team can still do).",
      "The capped beta book was deployed on testnet as a rehearsal and its contracts verified. On it, /proof shows the caps, who can pause or change what and with how much warning, and a log of every admin action.",
    ],
  },
  {
    date: "2026-12-01",
    title: "Proof page for the options book",
    items: [
      "New /proof page: premium traded, fills, open interest, wallets that traded, and each vault's value, deposits and profit or loss, all read from Elysium logs and contract state.",
      "Every settlement price is checked against the open of Hyperliquid's 1-minute candle at expiry and marked exact or not. Every row links to its transaction.",
      "It shows whether the book is fully backed: the tUSDC it holds against the most it could owe. Wallets ROPES runs (vaults, keeper, owner) are counted apart, so outside volume is shown on its own.",
      "Every options contract (book, oracle, the three vaults, lens) is now verified on the Elysium explorer, so anyone can read the code that holds the money.",
      "Test report published: 90 tests, including an invariant run of 7,680 random calls that checks the book holds exactly what it owes after every call.",
      "Settlement that reads Hyperliquid's price inside the contract, with no keeper in the price path, is written and tested. It deploys when Elysium's read precompile goes live.",
    ],
  },
  {
    date: "2026-12-01",
    title: "Ask the book",
    items: [
      "Describe a view on /trade in plain words (\"ETH makes a big move either way this hour\") and Claude builds the trade on the live book: a call, a put, a straddle, a written option, or a spread.",
      "It reads the chain with tools and you see each read as it happens. Every number on the card (cost, collateral, max profit and loss, breakevens, the model's chance of profit) is computed in code from the live bids and asks, not written by the model.",
      "Load any leg into the ticket and sign it yourself. It never trades, holds keys or tells you which way the price will go.",
      "Ask it to explain your positions or your last trade: it reads your fills and the settlement price.",
    ],
  },
  {
    date: "2026-12-01",
    title: "BTC and ETH options",
    items: [
      "BTC and ETH join HYPE on /trade: the same 5-minute, 15-minute, 1-hour and 1-day expiries, settled on Hyperliquid's 1-minute candle open.",
      "Pick the market in the left column. Strikes are spaced for each one: $50 to $1,000 apart on BTC, $2 to $50 on ETH.",
      "One option is one coin, so the smallest BTC size is 0.1. Writing a BTC option locks its strike in tUSDC: about $6,000 for 0.1.",
      "Each market has its own backstop vault on /vault, with its own price, spread and caps.",
    ],
  },
  {
    date: "2026-12-01",
    title: "Share your trades, and back the book",
    items: [
      "Every finished trade gets a card: what you paid, what you got, the result after fees. Tap Share under your positions on /trade and the link unfurls on X.",
      "The numbers on a card come from your onchain fills, with a link to the last one.",
      "New /vault page: deposit test tUSDC into the backstop vault that quotes the book. It earns the spread and takes the other side of trades, so it can lose when traders are right.",
      "The vault page shows what it holds, what it is worth, how much is locked behind open options, and every deposit and withdrawal.",
    ],
  },
  {
    date: "2026-11-30",
    title: "The options book is live on testnet",
    items: [
      "Trade HYPE calls and puts on /trade: 5-minute, 15-minute, 1-hour and 1-day expiries, a few strikes either side of the price.",
      "Every price in the chain is a real order resting onchain. Set your own price with a limit order, or take the best one with a market order.",
      "Buy an option, or write one: you lock the strike in tUSDC and keep the premium. Close any time before expiry.",
      "Each expiry settles on Hyperliquid's own 1-minute candle open. The price is final 10 minutes later, then Redeem pays you.",
      "Free test tUSDC and gas are on the trade screen.",
    ],
  },
  {
    date: "2026-11-07",
    title: "Climbers climb again on phones",
    items: [
      "On a phone the climber goes up and down with the price again. The last update held it in one place for the whole round.",
      "It still doesn't shake: it moves in clear steps and glides there, with no sway or per-tick bob.",
    ],
  },
  {
    date: "2026-11-05",
    title: "Picks that actually go in, and a still climber on phones",
    items: [
      "Entries fill at odds from 0.35 to 0.65, so a win pays 1.5x to 2.9x. The old 0.45-0.55 band refused most picks a few seconds into the minute.",
      "A pick the odds refuse keeps trying until entries close instead of giving up on the first try, then gets one more go at the next open.",
      "If a pick can't go in at all, the play screen tells you, instead of it quietly disappearing.",
      "On a phone the climber and rope hold still during the round. The numbers still move live.",
    ],
  },
  {
    date: "2026-11-03",
    title: "Even odds, no surprise bets, free gas",
    items: [
      "A round now pays about 2x. Entries fill in the first 10 seconds, only near even odds. Late entries were buying long shots at 5-7x, which isn't the game.",
      "A pick is for one round. If it can't fill, it's dropped instead of waiting and entering later on its own.",
      "No testnet HYPE? Tap GET TEST tUSDC on the wallet page and we send you gas first.",
      "Change your name: type a new one in the box before your next seat, or on the points page. 2-12 letters, numbers or underscores, and it has to be yours alone.",
    ],
  },
  {
    date: "2026-11-02",
    title: "Season 0 starts",
    items: [
      "Every board starts clean. Points, the Summit, the Longest Climb, trophies and the records on the wall count only climbs from 2 Nov, 15:00 UTC.",
      "Your own history and bankroll are untouched.",
    ],
  },
  {
    date: "2026-10-30",
    title: "Points, invites, feedback and lessons",
    items: [
      "ROPES Points, Season 0. Every ranked seat scores: rounds survived, banked profits, the last one holding, your first seat of the day and weekly board finishes.",
      "Leagues from Base Camp to Summit, a last-24h table, and arrows showing how far you moved since yesterday.",
      "Daily streaks: check in every day for rising points, milestone bonuses at 7, 30 and 100 days, and freezes that cover a missed day.",
      "The trophy cabinet: 13 trophies in bronze, silver and gold, each worth points, with your progress and how rare each one is.",
      "A podium for the top three, and a crest for every league.",
      "Put your X handle on the boards from the points page.",
      "Invite links. You earn 10% of the points the wallets you bring in earn.",
      "This feedback board, with points for bugs we confirm and ideas we ship.",
      "The learn hub: 13 two-minute lessons, from setting up a wallet to checking a round yourself, each with a quick check at the end.",
    ],
  },
  {
    date: "2026-10-29",
    title: "Ranked play and a new home",
    items: [
      "Ranked and practice seats. Ranked seats come from your own bankroll and count on the boards, up to 20 a wallet a day. Practice is free and never counts.",
      "Weekly boards: the Summit for net winnings and the Longest Climb for rounds survived, reset every Monday 00:00 UTC.",
      "ROPES moved to playropes.xyz. Old links still work.",
      "A new home page: the week's top climbers hang on the wall at the height of their best climb.",
      "The horizontal knot logo everywhere.",
      "Moved to the new market contract with the vault fix. Rounds carry on from 5,151.",
    ],
  },
  {
    date: "2026-10-28",
    title: "Fairer vault pricing",
    items: ["House vault deposits are priced at the best case for the vault and withdrawals at the worst, so nobody can time an entry or exit against the other depositors."],
  },
  {
    date: "2026-10-25",
    title: "A smoother bell",
    items: [
      "The countdown no longer jumps when a slow update arrives late.",
      "The settling label stops flickering through the last second.",
      "Your wallet switches to Elysium before every transaction, so a wrong-network popup can't eat a deposit.",
    ],
  },
  {
    date: "2026-10-21",
    title: "Docs, proof and $ROPES",
    items: [
      "Full docs, and a live transparency page where anyone can check settled rounds against the price source.",
      "Mainnet countdown and the $ROPES token page.",
      "Link previews for every page.",
      "Seats nobody is playing get retired, so an empty wall can go quiet instead of burning gas.",
    ],
  },
  {
    date: "2026-10-18",
    title: "ROPES on Elysium",
    items: [
      "The game launches on Elysium testnet: one minute of HYPE, up or down, priced from the live Hyperliquid mark.",
      "Every round starts and settles on Hyperliquid's own 1-minute candle open, and the audit checks it to the exact tick.",
      "BAIL works right up to the bell. Voided rounds refund.",
      "Idle mode: no new rounds when nobody is seated or watching.",
    ],
  },
];
