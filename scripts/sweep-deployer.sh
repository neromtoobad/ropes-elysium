#!/usr/bin/env bash
# Send the HYPE left on the throwaway deploy wallet back to ADMIN.
#
#   ./scripts/sweep-deployer.sh
#
# Uses the key deploy-mainnet.sh kept in ~/.ropes-mainnet-deployer. The
# throwaway holds no role in any contract, so after this it can be forgotten.
set -euo pipefail

ADMIN="${ADMIN:-0xe7aa82bd4659b5af2b16d0af5dcab42fe8089b40}"
RPC="${RPC:-https://rpc.elysium.kinetiq.xyz}"
KEYFILE="${KEYFILE:-$HOME/.ropes-mainnet-deployer}"
export PATH="$HOME/.foundry/bin:$PATH"

[ "$(cast chain-id --rpc-url "$RPC")" = "99901" ] || { echo "RPC is not Elysium mainnet"; exit 1; }
[ -s "$KEYFILE" ] || { echo "No throwaway key at $KEYFILE"; exit 1; }
PK=$(sed -n 1p "$KEYFILE")
DEPLOYER=$(sed -n 2p "$KEYFILE")

gp=$(cast gas-price --rpc-url "$RPC")
gp=$((gp * 12 / 10))                  # 20% over the current gas price
fee=$((21000 * gp))
left=$(cast balance "$DEPLOYER" --rpc-url "$RPC")
if [ "$left" -le "$fee" ]; then
  echo "Nothing to send back: $DEPLOYER holds $(cast from-wei "$left") HYPE."
  exit 0
fi

echo "Sending $(cast from-wei $((left - fee))) HYPE from $DEPLOYER back to $ADMIN..."
cast send "$ADMIN" --value $((left - fee)) --gas-limit 21000 --gas-price "$gp" --priority-gas-price 0 \
  --private-key "$PK" --rpc-url "$RPC" | grep -E "^(status|transactionHash)"
echo "Left on the throwaway: $(cast balance "$DEPLOYER" --ether --rpc-url "$RPC") HYPE. Done."
