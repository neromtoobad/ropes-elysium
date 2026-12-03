#!/usr/bin/env bash
# Deploy Duels on Elysium mainnet, without the owner's private key.
#
#   ./scripts/deploy-duels-mainnet.sh
#
# Reuses the throwaway wallet from deploy-mainnet.sh (~/.ropes-mainnet-deployer;
# it holds no role anywhere). You send it ~$0.10 of HYPE from your own wallet;
# it deploys Duels settled on the book's PrecompileOracle, opens HYPE, makes
# ADMIN the guardian (can pause new duels at once) and the book's 48-hour
# timelock the owner, then sends the HYPE it has left back to ADMIN.
set -euo pipefail

ADMIN="${ADMIN:-0xe7aa82bd4659b5af2b16d0af5dcab42fe8089b40}"
TIMELOCK="0x355a6060ca56432479b45c57722ddc6c26b0a311"
ORACLE="0x31b15cbd51c574a25b084702cb8ab01d22ccf49c"   # the book's oracle(): duels settle on the same price
USDC="0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"
MAX_STAKE="${MAX_STAKE:-100000000}"                  # $100 a side in the beta
FEE_BPS="${FEE_BPS:-100}"                            # 1% of the pot, to ADMIN
UNDERLYINGS="${UNDERLYINGS:-HYPE}"
RPC="${RPC:-https://rpc.elysium.kinetiq.xyz}"
GAS_PRICE="${GAS_PRICE:-600000000}"
NEED="0.002"
KEYFILE="${KEYFILE:-$HOME/.ropes-mainnet-deployer}"

export PATH="$HOME/.foundry/bin:$PATH"
cd "$(dirname "$0")/.."
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

[ "$(cast chain-id --rpc-url "$RPC")" = "99901" ] || { echo "RPC is not Elysium mainnet"; exit 1; }
if [ -f broadcast/DeployDuels.s.sol/99901/run-latest.json ] && [ "${FORCE:-}" != "1" ]; then
  echo "Duels were already deployed on mainnet (broadcast/DeployDuels.s.sol/99901/run-latest.json). Stopping."
  exit 1
fi

if [ ! -s "$KEYFILE" ]; then
  (umask 077; cast wallet new --json | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"][0]; print(d["private_key"]); print(d["address"])' > "$KEYFILE")
fi
PK=$(sed -n 1p "$KEYFILE")
DEPLOYER=$(sed -n 2p "$KEYFILE")

have() { cast balance "$DEPLOYER" --ether --rpc-url "$RPC"; }
enough() { python3 -c "import sys; sys.exit(0 if float('$1') >= $NEED else 1)"; }
if ! enough "$(have)"; then
  say "Send $NEED HYPE (about \$0.10) on Elysium mainnet to:"
  printf '\n    %s\n\n' "$DEPLOYER"
  echo "From your own wallet, as a normal send. Waiting for it (Ctrl-C to stop; run again to resume)..."
  until enough "$(have)"; do sleep 5; done
fi
say "Received. Deploying Duels (4 transactions)..."

COLLATERAL="$USDC" ORACLE="$ORACLE" FEE_RECIPIENT="$ADMIN" FEE_BPS="$FEE_BPS" MAX_STAKE="$MAX_STAKE" \
UNDERLYINGS="$UNDERLYINGS" GUARDIAN="$ADMIN" OWNER="$TIMELOCK" \
  forge script contracts/script/DeployDuels.s.sol \
  --rpc-url "$RPC" --private-key "$PK" --broadcast --slow --with-gas-price "$GAS_PRICE" 2>&1 \
  | grep -E "Duels:|underlying:|fee bps|ONCHAIN EXECUTION|Error|error:|revert" || true

[ -f broadcast/DeployDuels.s.sol/99901/run-latest.json ] || { echo "The deploy did not finish. Tell Claude before running anything again."; exit 1; }

ADMIN="$ADMIN" RPC="$RPC" KEYFILE="$KEYFILE" ./scripts/sweep-deployer.sh \
  || echo "The leftover HYPE did not go back. Run ./scripts/sweep-deployer.sh again."

say "Done. Tell Claude: duels deployed."
