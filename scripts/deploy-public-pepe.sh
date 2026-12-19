#!/usr/bin/env bash
# Deploys "public Pepe": a second smart account on the same channel-guard, whose
# agent key is published on purpose (deployments/public-pepe.json), so anyone can
# try to make it overspend. The owner key stays private (.env.testnet.public-owner).
# It holds little testnet USDC and a small daily budget. Reuses deployments/testnet.json.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"
trap 'echo "deploy-public-pepe stopped at line $LINENO: $BASH_COMMAND" >&2' ERR
[ -f deployments/public-pepe.json ] && { echo "deployments/public-pepe.json exists: public Pepe is already deployed"; exit 1; }

NET=testnet
D=deployments/testnet.json
get() { node -p "require('./$D').$1"; }
USDC=$(get usdc); FACTORY=$(get factory); VERIFIER=$(get ed25519Verifier); GUARD=$(get channelGuard)
P1=$(get provider); P2=$(get provider2)
DAILY_LIMIT=${DAILY_LIMIT:-5000000}    # 0.5 USDC
MAX_WAIT=${MAX_WAIT:-120}
FUND_USDC=${FUND_USDC:-10000000000}    # 1,000 USDC, so large amounts reach channel-guard instead of a balance error

read -r OWNER_SK OWNER_PK AGENT_SK AGENT_PK < <(node scripts/gen-keys.mjs)
read -r VOUCHER_SK VOUCHER_PK _ _ < <(node scripts/gen-keys.mjs)
W=target/wasm32v1-none/release
[ -f $W/pepe_account.wasm ] || stellar contract build --locked

ACCOUNT=$(stellar contract deploy --wasm $W/pepe_account.wasm --source lom-deployer --network $NET -- \
  --owners "[{\"External\":[\"$VERIFIER\",\"$OWNER_PK\"]}]" \
  --agent "{\"External\":[\"$VERIFIER\",\"$AGENT_PK\"]}" \
  --guard "$GUARD" \
  --guard_params "{\"factory\":\"$FACTORY\",\"token\":\"$USDC\",\"providers\":[\"$P1\",\"$P2\"],\"commitment_key\":\"$VOUCHER_PK\",\"daily_limit\":\"$DAILY_LIMIT\",\"max_refund_wait\":$MAX_WAIT}")
echo "public Pepe account $ACCOUNT"

stellar contract invoke --id "$USDC" --source lom-funder --network $NET -- transfer \
  --from "$(stellar keys address lom-funder)" --to "$ACCOUNT" --amount "$FUND_USDC" >/dev/null

umask 077
printf '# Owner and voucher keys of public Pepe. Never commit.\nOWNER_SECRET_HEX=%s\nCOMMITMENT_SECRET_HEX=%s\n' "$OWNER_SK" "$VOUCHER_SK" > .env.testnet.public-owner
umask 022
cat > deployments/public-pepe.json <<JSON
{
  "note": "Public on purpose: this agent key is leashed by channel-guard. Try to make it pay someone the owner did not approve, or more than the daily budget.",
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
  "funded": "$FUND_USDC"
}
JSON
echo "wrote deployments/public-pepe.json"
