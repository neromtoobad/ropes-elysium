#!/usr/bin/env bash
# One-command mainnet beta deploy, without the owner's private key.
#
# A fresh throwaway wallet does the deploy. You send it ~$1 of HYPE from your
# own wallet (an ordinary send in your wallet app); it deploys DeployBookV2,
# hands every role to ADMIN (your wallet, behind the 48 h timelock), and sends
# the HYPE it has left back to you. It ends with no role in any contract.
#
#   ./scripts/deploy-mainnet.sh
#
# Its key is kept in ~/.ropes-mainnet-deployer (only so a stopped run can
# resume with the HYPE already sent). After the deploy it owns nothing.
set -euo pipefail

ADMIN="${ADMIN:-0xe7aa82bd4659b5af2b16d0af5dcab42fe8089b40}"
KEEPER="0x1fABaEb15bcdf03f87A2821e46f182A401C9dD60"
USDC="0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"
RPC="${RPC:-https://rpc.elysium.kinetiq.xyz}"
GAS_PRICE="${GAS_PRICE:-600000000}"   # 0.6 gwei; base fee is ~0.5
NEED="0.0125"                          # HYPE: 20.3M gas at 0.6 gwei, plus the send back
KEYFILE="${KEYFILE:-$HOME/.ropes-mainnet-deployer}"

export PATH="$HOME/.foundry/bin:$PATH"
cd "$(dirname "$0")/.."

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

chain=$(cast chain-id --rpc-url "$RPC")
[ "$chain" = "99901" ] || { echo "RPC is not Elysium mainnet (chain $chain)"; exit 1; }
if [ -f broadcast/DeployBookV2.s.sol/99901/run-latest.json ] && [ "${FORCE:-}" != "1" ]; then
  echo "A mainnet deploy already ran (broadcast/DeployBookV2.s.sol/99901/run-latest.json)."
  echo "Running again would deploy a second set of contracts. Stopping."
  exit 1
fi

# 1. the throwaway wallet
if [ ! -s "$KEYFILE" ]; then
  (umask 077; cast wallet new --json | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"][0]; print(d["private_key"]); print(d["address"])' > "$KEYFILE")
fi
PK=$(sed -n 1p "$KEYFILE")
DEPLOYER=$(sed -n 2p "$KEYFILE")

# 2. wait for the HYPE
have() { cast balance "$DEPLOYER" --ether --rpc-url "$RPC"; }
enough() { python3 -c "import sys; sys.exit(0 if float('$1') >= $NEED else 1)"; }
bal=$(have)
if ! enough "$bal"; then
  say "Send $NEED HYPE (about \$1) on Elysium mainnet to:"
  printf '\n    %s\n\n' "$DEPLOYER"
  echo "From your own wallet, as a normal send. Waiting for it to arrive (Ctrl-C to stop; run again to resume)..."
  until enough "$(have)"; do sleep 5; done
  bal=$(have)
fi
say "Received: $bal HYPE. Deploying (about 30 transactions, 1-2 minutes)..."

# 3. deploy: every role goes to ADMIN / the keeper
COLLATERAL="$USDC" OPERATOR="$KEEPER" FEE_RECIPIENT="$ADMIN" ADMIN="$ADMIN" GUARDIANS="$ADMIN" \
  forge script contracts/script/DeployBookV2.s.sol \
  --rpc-url "$RPC" --private-key "$PK" --broadcast --slow --with-gas-price "$GAS_PRICE" 2>&1 \
  | grep -E "KeeperOracle:|PrecompileOracle:|OptionsBook:|BackstopVault|Timelock:|BookLens:|ONCHAIN EXECUTION|Error|error:|revert" || true

[ -f broadcast/DeployBookV2.s.sol/99901/run-latest.json ] || { echo "The deploy did not finish. Tell Claude before running anything again."; exit 1; }

# 4. send what is left back to ADMIN
left=$(cast balance "$DEPLOYER" --rpc-url "$RPC")
fee=$((21000 * GAS_PRICE))
if [ "$left" -gt "$fee" ]; then
  cast send "$ADMIN" --value $((left - fee)) --private-key "$PK" --rpc-url "$RPC" --gas-price "$GAS_PRICE" > /dev/null \
    && echo "Sent the leftover $(cast from-wei $((left - fee))) HYPE back to $ADMIN"
fi

say "Done. Tell Claude: deployed."
