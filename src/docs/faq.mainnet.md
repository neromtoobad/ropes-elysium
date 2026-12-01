# FAQ
> Short answers to the questions people ask first.

**Is this real money?**
Yes. The mainnet beta uses real USDC on Elysium mainnet. It is a beta: the code has not had an outside audit, so the contracts cap how much can go in ($500 a wallet, $10,000 in the whole book). Only use money you can afford to lose.

**What do I need?**
A wallet on Elysium mainnet with some USDC and a little HYPE for gas. See [Quickstart](/docs/quickstart).

**Can I lose more than I put in?**
No. A buyer can lose the premium they paid. A writer locks the most the option can pay out, and can never lose more than that.

**Who sets the price of an option?**
Traders, on the order book. The trade screen shows a model price next to each series so you can tell a fair order from a bad one.

**Where does the settlement price come from?**
The open of Hyperliquid's own 1-minute candle at expiry, posted by the keeper and final 10 minutes later. Anyone can check it on [/proof](/proof). When Elysium's HyperCore precompile goes live, the contract reads it directly.

**What is 100KNTQ?**
Kinetiq's token, KNTQ, in lots of 100. One option is 100 KNTQ, so its spot, strikes and prices are per 100 KNTQ: $28 there means $0.28 a token. A single KNTQ is too cheap for the book's $0.001 price step on short expiries. It settles on Hyperliquid's KNTQ/USDC 1-minute candle open, times 100.

**Why is the book thin?**
The backstop vaults start empty: they only quote once people deposit. Until then, every order on the book is another trader's.

**Can the team take my money?**
There is no function that moves funds out of the book or the vaults. Owner changes wait 48 hours in public. See [Trust model](/docs/trust-model).

**What are the fees?**
0.05% for orders that rest on the book, 0.30% for orders that take from it, both on the premium.

**Is there a token?**
Not yet. The only real address will be on [playropes.xyz/token](/token) and in a pinned post from @PlayRopes. Anything else claiming to be ROPES is a scam.

**Where is the testnet game?**
Climb, the one-minute game, was retired with the move to mainnet.

**Who builds ROPES?**
[neromtoobad](https://nerom.site), solo.
