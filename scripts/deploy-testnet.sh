#!/usr/bin/env bash
# Deploys Leash Orbit Mou to Stellar testnet and writes deployments/testnet.json
# (public IDs) and one local secrets file per role (.env.testnet, .owner, .provider; gitignored).
#
# Needs: stellar CLI >= 30, Rust with wasm32v1-none, node >= 22, curl.
# Identities are reused if they exist; contracts and signer keys are new every run.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

NET=testnet
RPC_OK=$(stellar network ls | grep -c "^testnet$" || true)
[ "$RPC_OK" = "1" ] || { echo "stellar CLI has no 'testnet' network"; exit 1; }

# Circle's testnet USDC
USDC_ASSET="USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
USDC=$(stellar contract id asset --asset "$USDC_ASSET" --network $NET)
DAILY_LIMIT=${DAILY_LIMIT:-50000000}     # 5 USDC (7 decimals)
MAX_WAIT=${MAX_WAIT:-120}                # ledgers (~10 min)
FUND_USDC=${FUND_USDC:-100000000}        # 10 USDC into Pepe's smart account

# A failed step says which one, and shows the CLI's own error instead of hiding it.
trap 'echo "deploy stopped at line $LINENO: $BASH_COMMAND" >&2; echo "Fix the error above and run it again: nothing was written to .env.testnet yet." >&2' ERR
# quiet <cmd...>: keeps the CLI's progress messages out of the way, but prints them if the command fails.
quiet() { local log; log=$(mktemp); if "$@" 2>"$log"; then rm -f "$log"; else local rc=$?; cat "$log" >&2; rm -f "$log"; return $rc; fi; }
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
key() { stellar keys address "$1" 2>/dev/null || { stellar keys generate "$1" --network $NET --fund >/dev/null; stellar keys address "$1"; }; }

say "Identities (testnet, funded by friendbot)"
# The submitter pays Pepe's fees and lives on Pepe's machine, so it is not the factory's admin.
DEPLOYER=$(key lom-deployer); SUBMITTER=$(key lom-submitter); PROVIDER=$(key lom-provider); FUNDER=$(key lom-funder)
echo "deployer $DEPLOYER"; echo "submitter $SUBMITTER"; echo "provider $PROVIDER"; echo "funder   $FUNDER"

say "USDC: trustlines and testnet DEX swap XLM -> USDC for the funder"
for k in lom-provider lom-funder; do
  stellar tx new change-trust --line "$USDC_ASSET" --source $k --network $NET >/dev/null 2>&1 || true
done
stellar tx new path-payment-strict-send --source lom-funder --send-asset native \
  --send-amount 3000000000 --destination "$FUNDER" --dest-asset "$USDC_ASSET" --dest-min 1 \
  --network $NET >/dev/null

say "Build"
stellar contract build --locked >/dev/null
W=target/wasm32v1-none/release

say "Upload channel wasm, deploy factory, verifier, channel-guard"
CHANNEL_HASH=$(quiet stellar contract upload --wasm $W/channel.wasm --source lom-deployer --network $NET)
FACTORY=$(quiet stellar contract deploy --wasm $W/channel_factory.wasm --source lom-deployer --network $NET -- \
  --admin "$DEPLOYER" --wasm_hash "$CHANNEL_HASH")
VERIFIER=$(quiet stellar contract deploy --wasm $W/ed25519_verifier.wasm --source lom-deployer --network $NET)
GUARD=$(quiet stellar contract deploy --wasm $W/channel_guard.wasm --source lom-deployer --network $NET)
echo "channel wasm $CHANNEL_HASH"; echo "factory $FACTORY"; echo "verifier $VERIFIER"; echo "guard $GUARD"

say "Owner and agent ed25519 keys (External signers)"
read -r OWNER_SK OWNER_PK AGENT_SK AGENT_PK < <(node scripts/gen-keys.mjs)
# The voucher key channel-guard pins: kept in its own file, apart from the agent's signing key.
read -r VOUCHER_SK VOUCHER_PK _ _ < <(node scripts/gen-keys.mjs)

say "Deploy Pepe's smart account, born with the owner rule and the leashed agent rule"
ACCOUNT=$(quiet stellar contract deploy --wasm $W/pepe_account.wasm --source lom-deployer --network $NET -- \
  --owners "[{\"External\":[\"$VERIFIER\",\"$OWNER_PK\"]}]" \
  --agent "{\"External\":[\"$VERIFIER\",\"$AGENT_PK\"]}" \
  --guard "$GUARD" \
  --guard_params "{\"factory\":\"$FACTORY\",\"token\":\"$USDC\",\"providers\":[\"$PROVIDER\"],\"commitment_key\":\"$VOUCHER_PK\",\"daily_limit\":\"$DAILY_LIMIT\",\"max_refund_wait\":$MAX_WAIT}")
echo "account $ACCOUNT"

say "Fund the smart account with USDC"
stellar contract invoke --id "$USDC" --source lom-funder --network $NET -- transfer \
  --from "$FUNDER" --to "$ACCOUNT" --amount "$FUND_USDC" >/dev/null
echo -n "account USDC balance: "
stellar contract invoke --id "$USDC" --source lom-funder --network $NET --send=no -- balance --id "$ACCOUNT"

mkdir -p deployments
cat > deployments/testnet.json <<EOF
{
  "network": "testnet",
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "usdc": "$USDC",
  "channelWasmHash": "$CHANNEL_HASH",
  "factory": "$FACTORY",
  "ed25519Verifier": "$VERIFIER",
  "channelGuard": "$GUARD",
  "pepeAccount": "$ACCOUNT",
  "agentRuleId": 1,
  "ownerRuleId": 0,
  "provider": "$PROVIDER",
  "ownerPublicKey": "$OWNER_PK",
  "agentPublicKey": "$AGENT_PK",
  "commitmentPublicKey": "$VOUCHER_PK",
  "dailyLimit": "$DAILY_LIMIT",
  "maxRefundWait": $MAX_WAIT
}
EOF
umask 077
cat > .env.testnet <<EOF
# Pepe's machine: its leashed key, and an account that pays its fees. Never commit.
AGENT_SECRET_HEX=$AGENT_SK
SUBMITTER_SECRET=$(stellar keys show lom-submitter)
EOF
cat > .env.testnet.vouchers <<EOF
# The key that signs Pepe's vouchers. channel-guard only accepts channels for it. Never commit.
COMMITMENT_SECRET_HEX=$VOUCHER_SK
EOF
cat > .env.testnet.owner <<EOF
# The human owner. Pepe never reads this file. Never commit.
OWNER_SECRET_HEX=$OWNER_SK
EOF
cat > .env.testnet.provider <<EOF
# The provider. Never commit.
PROVIDER_SECRET=$(stellar keys show lom-provider)
EOF
# Channels and vouchers saved for an earlier deployment belong to other accounts now.
if [ -d data ]; then mv data "data.prev-$(date +%Y%m%d-%H%M%S)"; fi

trap 'echo "deploy stopped at line $LINENO: $BASH_COMMAND" >&2; echo "The contracts are deployed. To finish, run: pnpm approve-provider" >&2' ERR
say "The owner approves a second provider (same daily budget for both)"
pnpm -s approve-provider

say "Done: deployments/testnet.json and .env.testnet{,.owner,.provider,.vouchers}"
