# Mainnet beta launch: playropes.xyz

playropes.xyz becomes the mainnet beta book. Climb (the testnet game) retires:
its pages redirect home. Budget: about $10 of HYPE in total, no vault seed.

## Cost (Elysium mainnet, 1 Dec 2026: base fee ~0.5 gwei, HYPE ~$70)

| what | gas | HYPE | ≈ USD |
|---|---|---|---|
| Deploy everything (DeployBookV2, HYPE + ETH, timelock, lens) | 20.3M | 0.010 | $0.72 |
| Forge's balance check up front (it reserves 1 gwei) | | 0.021 | $1.45 |
| Keeper: a settlement post | ~60k | 0.00003 | $0.002 |
| Keeper: listing a series (only while someone views /trade) | ~200k | 0.0001 | $0.007 |
| Keeper daily cap on everything but settlement (`GAS_CAP_HYPE_PER_DAY`) | | 0.005 | $0.35 |

Suggested split of $10: ~$2 in the admin wallet for the deploy (the rest of it
stays there for owner actions), ~$8 to the keeper (weeks at the cap, longer
in practice). The vaults start empty: anyone may deposit later, up to $5,000
each. Until then the book is traders' own orders.

## Roles (one wallet, no Safe)

| role | who |
|---|---|
| ADMIN: owns the book + vaults through a 48 h Timelock; owns both oracles | your wallet |
| GUARDIANS: pause at once, dispute a price | your wallet |
| FEE_RECIPIENT | your wallet |
| OPERATOR: lists series, posts prices | keeper `0x1fABaEb15bcdf03f87A2821e46f182A401C9dD60` (key already on Railway) |

## Steps

1. **HYPE on Elysium mainnet.** HYPE to HyperEVM, then Kinetiq's official
   bridge to Elysium (arrives as gas). ~$2 in your wallet, ~$8 to the keeper.
2. **Your key into forge, encrypted** (you type it; it never leaves your Mac):
   `cast wallet import ropes-admin --interactive`
3. **Deploy** (from `ascend-elysium/ropes`), with `YOU` = your wallet address:
   ```
   COLLATERAL=0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65 \
   OPERATOR=0x1fABaEb15bcdf03f87A2821e46f182A401C9dD60 \
   FEE_RECIPIENT=YOU ADMIN=YOU GUARDIANS=YOU \
   forge script contracts/script/DeployBookV2.s.sol \
     --rpc-url https://rpc.elysium.kinetiq.xyz \
     --account ropes-admin --sender YOU --broadcast --with-gas-price 600000000
   ```
   `--with-gas-price` (0.6 gwei, just above the ~0.5 gwei base fee) makes forge
   want ~0.0122 HYPE up front instead of ~0.021; it is charged ~0.010.
   It prints 8 addresses and saves them to
   `broadcast/DeployBookV2.s.sol/99901/run-latest.json`.
4. **Switch Railway** (web + executor), from the printed addresses:
   `NEXT_PUBLIC_NETWORK=mainnet`, `NEXT_PUBLIC_BOOK`, `NEXT_PUBLIC_BOOK_ORACLE`
   (PrecompileOracle), `NEXT_PUBLIC_BOOK_KEEPER_ORACLE`, `NEXT_PUBLIC_BOOK_TIMELOCK`,
   `NEXT_PUBLIC_BOOK_LENS`, `NEXT_PUBLIC_VAULT` (HYPE), `NEXT_PUBLIC_VAULT_ETH`,
   `NEXT_PUBLIC_VAULT_BTC=off`, `NEXT_PUBLIC_BOOK_DEPLOY_BLOCK`, `NEXT_PUBLIC_BOOK_SINCE`,
   `NEXT_PUBLIC_HOUSE_WALLETS=0x1fAB…:keeper,YOU:owner`, `CLIMB=0`,
   `GAS_CAP_HYPE_PER_DAY=0.005`. Keep the old testnet values in a note to roll back.
5. **Verify** the sources on the explorer, write the mainnet contracts /
   trust-model / FAQ docs with the real addresses, check every page, then post.
