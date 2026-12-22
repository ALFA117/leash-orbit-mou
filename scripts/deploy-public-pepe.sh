#!/usr/bin/env bash
# Deploys "public Pepe": a second smart account on the same channel-guard, whose
# agent key is published on purpose (deployments/public-pepe.json), so anyone can
# try to make it overspend. The owner key stays private (.env.testnet.public-owner).
# It holds little testnet USDC and a small daily budget. Reuses deployments/testnet.json and
# copies its network and contract fields, so public-pepe.json stands alone (the try box reads only it).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"
trap 'echo "deploy-public-pepe stopped at line $LINENO: $BASH_COMMAND" >&2' ERR
[ -f deployments/public-pepe.json ] && { echo "deployments/public-pepe.json exists: public Pepe is already deployed"; exit 1; }

NET=testnet
D=deployments/testnet.json
# get <field>: one field of the main deployment, or a clear stop if it is missing.
get() {
  local v
  v=$(node -p "require('./$D').$1 ?? ''") || return 1
  [ -n "$v" ] || { echo "$D has no $1: run ./scripts/deploy-testnet.sh first (pnpm approve-provider adds provider2)" >&2; return 1; }
  echo "$v"
}
USDC=$(get usdc); FACTORY=$(get factory); VERIFIER=$(get ed25519Verifier); GUARD=$(get channelGuard)
P1=$(get provider); P2=$(get provider2)
NETWORK=$(get network); RPC_URL=$(get rpcUrl); PASSPHRASE=$(get networkPassphrase); CHANNEL_WASM=$(get channelWasmHash)
# The try box simulates public Pepe's calls from a funded G account (it never signs with it): the first provider.
SIM_SOURCE=$P1
curl -fsS "https://horizon-testnet.stellar.org/accounts/$SIM_SOURCE" >/dev/null ||
  { echo "simulation source $SIM_SOURCE (the provider in $D) is not a funded testnet account" >&2; exit 1; }
DAILY_LIMIT=${DAILY_LIMIT:-5000000}    # 0.5 USDC
MAX_WAIT=${MAX_WAIT:-120}
# Direct payments (channel-guard v6): addresses the agent may pay with a plain token transfer, comma-separated,
# and the largest single payment. MAX_PAYMENT=0 keeps direct payments off; it must not exceed DAILY_LIMIT.
MERCHANTS=${MERCHANTS:-}
MAX_PAYMENT=${MAX_PAYMENT:-0}
MERCHANTS_JSON=$(node -e 'const l=(process.argv[1]||"").split(",").map(s=>s.trim()).filter(Boolean);console.log(JSON.stringify(l))' "$MERCHANTS")
FUND_USDC=${FUND_USDC:-10000000000}    # 1,000 USDC, so large amounts reach channel-guard instead of a balance error
TTL_LEDGERS=1036800                    # 60 days at 5 s a ledger; testnet gives a new contract about 7

# The funder must hold FUND_USDC before anything is deployed (one testnet DEX swap of 300 XLM gives a few hundred).
FUNDER=$(stellar keys address lom-funder)
HAVE=$(stellar contract invoke --id "$USDC" --source lom-funder --network $NET --send=no -- balance --id "$FUNDER" | tr -d '"')
case $HAVE in ''|*[!0-9]*) echo "could not read the USDC balance of lom-funder ($FUNDER)" >&2; exit 1 ;; esac
if [ "$HAVE" -lt "$FUND_USDC" ]; then
  echo "lom-funder holds $HAVE USDC base units, less than FUND_USDC=$FUND_USDC. Set a smaller FUND_USDC, or swap more testnet XLM:" >&2
  echo "  stellar tx new path-payment-strict-send --source lom-funder --send-asset native --send-amount 3000000000 --destination $FUNDER --dest-asset USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 --dest-min 1 --network testnet" >&2
  exit 1
fi

read -r OWNER_SK OWNER_PK AGENT_SK AGENT_PK < <(node scripts/gen-keys.mjs)
read -r VOUCHER_SK VOUCHER_PK _ _ < <(node scripts/gen-keys.mjs)
W=target/wasm32v1-none/release
[ -f $W/pepe_account.wasm ] || stellar contract build --locked

ACCOUNT=$(stellar contract deploy --wasm $W/pepe_account.wasm --source lom-deployer --network $NET -- \
  --owners "[{\"External\":[\"$VERIFIER\",\"$OWNER_PK\"]}]" \
  --agent "{\"External\":[\"$VERIFIER\",\"$AGENT_PK\"]}" \
  --guard "$GUARD" \
  --guard_params "{\"factory\":\"$FACTORY\",\"token\":\"$USDC\",\"providers\":[\"$P1\",\"$P2\"],\"commitment_key\":\"$VOUCHER_PK\",\"daily_limit\":\"$DAILY_LIMIT\",\"max_refund_wait\":$MAX_WAIT,\"merchants\":$MERCHANTS_JSON,\"max_payment\":\"$MAX_PAYMENT\"}")
echo "public Pepe account $ACCOUNT"

stellar contract invoke --id "$USDC" --source lom-funder --network $NET -- transfer \
  --from "$FUNDER" --to "$ACCOUNT" --amount "$FUND_USDC" >/dev/null

# pnpm verify-live fails when public Pepe's account or its code has under 10 days left.
stellar contract extend --id "$ACCOUNT" --ledgers-to-extend $TTL_LEDGERS --source lom-deployer --network $NET >/dev/null ||
  echo "not extended; later run  stellar contract extend --id $ACCOUNT --ledgers-to-extend $TTL_LEDGERS --source lom-deployer --network testnet" >&2
stellar contract extend --wasm $W/pepe_account.wasm --ledgers-to-extend $TTL_LEDGERS --source lom-deployer --network $NET >/dev/null ||
  echo "not extended; later run  stellar contract extend --wasm $W/pepe_account.wasm --ledgers-to-extend $TTL_LEDGERS --source lom-deployer --network testnet" >&2

umask 077
printf '# Owner and voucher keys of public Pepe. Never commit.\nOWNER_SECRET_HEX=%s\nCOMMITMENT_SECRET_HEX=%s\n' "$OWNER_SK" "$VOUCHER_SK" > .env.testnet.public-owner
umask 022
cat > deployments/public-pepe.json <<JSON
{
  "note": "Public on purpose: this agent key is leashed by channel-guard. Try to make it pay someone the owner did not approve, or more than the daily budget.",
  "network": "$NETWORK",
  "rpcUrl": "$RPC_URL",
  "networkPassphrase": "$PASSPHRASE",
  "channelGuard": "$GUARD",
  "factory": "$FACTORY",
  "ed25519Verifier": "$VERIFIER",
  "usdc": "$USDC",
  "channelWasmHash": "$CHANNEL_WASM",
  "simulationSource": "$SIM_SOURCE",
  "pepeAccount": "$ACCOUNT",
  "agentRuleId": 1,
  "ownerRuleId": 0,
  "agentPublicKey": "$AGENT_PK",
  "agentSecretHex": "$AGENT_SK",
  "commitmentPublicKey": "$VOUCHER_PK",
  "ownerPublicKey": "$OWNER_PK",
  "providers": ["$P1", "$P2"],
  "dailyLimit": "$DAILY_LIMIT",
  "maxRefundWait": $MAX_WAIT,
  "merchants": $MERCHANTS_JSON,
  "maxPayment": "$MAX_PAYMENT",
  "funded": "$FUND_USDC"
}
JSON
echo "wrote deployments/public-pepe.json"
