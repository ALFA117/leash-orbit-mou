#!/usr/bin/env bash
# Deploys Leash Orbit Mou to Stellar testnet and writes deployments/testnet.json
# (public IDs) and one local secrets file per role (.env.testnet, .vouchers, .owner, .provider; gitignored).
#
# Needs: stellar CLI >= 30, node >= 22.12, curl, and the npm packages (`pnpm install`; ./scripts/run.sh checks
# all of this and installs the packages first). By default it deploys the contract code already installed on
# testnet, by wasm hash: no Rust and no build. LEASH_BUILD=1 builds the 5 contracts from source first
# (`stellar contract build --locked`, needs Rust with wasm32v1-none) and deploys what it built.
# Identities are reused if they exist; any whose testnet account does not exist yet is funded by
# friendbot. Contracts and signer keys are new every run. Each transaction is printed with its link.
# Identities are named lom-deployer, lom-provider and so on; LEASH_ID_PREFIX=audit names them audit-deployer, ...
# The Stellar CLI keeps them in its config folder ($XDG_CONFIG_HOME/stellar when XDG_CONFIG_HOME is set).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

NET=testnet
HORIZON=https://horizon-testnet.stellar.org
EXPLORER=https://stellar.expert/explorer/testnet
# pnpm 11 or newer, or the version package.json pins, through npx (an older pnpm fails in this repository, and
# Node 25+ no longer ships corepack). run.sh passes its choice.
if [ -z "${PNPM:-}" ]; then
  if [ "$(pnpm --version 2>/dev/null | cut -d. -f1)" -ge 11 ] 2>/dev/null; then PNPM=pnpm; else PNPM="npx -y $(sed -n 's/.*"packageManager": *"\(pnpm@[^"]*\)".*/\1/p' package.json)"; fi
fi
# The last step runs TypeScript: fail now rather than after every contract is deployed.
[ -x node_modules/.bin/tsx ] || { echo "npm packages missing: run  $PNPM install --frozen-lockfile  first (./scripts/run.sh does it)"; exit 1; }
RPC_OK=$(stellar network ls | grep -c "^testnet$" || true)
[ "$RPC_OK" = "1" ] || { echo "stellar CLI has no 'testnet' network"; exit 1; }

# The 5 contracts as installed on testnet. They are the bytes `stellar contract build --locked` gives at this
# commit. README.md "Same bytes as the source" lists all 5; contracts/testdata/README.md also has channel and
# channel_factory, and channel is channelWasmHash in deployments/testnet.json.
# `stellar contract fetch --wasm-hash <hash> --network testnet` returns each one. scripts/check-wasm.sh (CI, on
# every push) reads these lines and compares each hash with the wasm built from this commit.
WASM_NAMES="channel channel_factory ed25519_verifier channel_guard pepe_account"
pinned_hash() {
  case $1 in
    channel) echo 0fe19fcaa38ceeab17be98e61a676dfe62b71edfdec09fb2aa628b4fc8124f45 ;;
    channel_factory) echo 2d2e7c4a662f3fb561c9c4e0a5a95b52ca6b659355aa985155ec793baad0007c ;;
    ed25519_verifier) echo e52f9ec4ab5ba4960a6a22f9e3506e1f0e08dc8e289fba54ce43c5812e1b5d29 ;;
    channel_guard) echo 34140a6b7b5c9a6eb9dfb4c707e05a309b476776497ab9fc26a3a82ea963fc5f ;;
    pepe_account) echo bab30437422313381f710233d6f901a24f8c54a82a8e3552613164ba450098ef ;;
  esac
}
# code_ledgers_left <hash>: ledgers until that installed code expires (its TTL), or "none" if testnet does not
# have it live (never uploaded, or archived). Fails if Soroban RPC does not answer.
code_ledgers_left() {
  stellar ledger entry fetch contract-code --wasm-hash "$1" --network $NET 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const r = JSON.parse(s);
        const e = r.entries?.[0];
        const left = e ? e.liveUntilLedgerSeq - r.latestLedger : -1;
        console.log(left > 0 ? String(left) : "none");
      } catch { process.exit(1); }
    });'
}

# Build or not. Without LEASH_BUILD=1, every code entry must be live on testnet for at least another hour
# (720 ledgers), or the deploy builds from source instead. The deploy extends each one to 60 days at the end
# if it has less than 30 days left. Not tested: a code entry that has already expired. Then the build path
# uploads the same bytes again; there is no `stellar contract restore` step.
case "${LEASH_BUILD:-}" in
  "" | 1) ;;
  *) echo "LEASH_BUILD must be 1 (build from source) or unset (use the code on testnet), not '$LEASH_BUILD'. Nothing was deployed." >&2; exit 1 ;;
esac
if [ "${LEASH_BUILD:-}" = 1 ]; then
  BUILD=yes
else
  BUILD=no
  echo "contract code already on testnet (ledgers left before it expires; about 17280 a day):"
  for w in $WASM_NAMES; do
    h=$(pinned_hash "$w")
    left=""
    for try in 1 2 3; do left=$(code_ledgers_left "$h") && break; left=""; sleep $((try * 2)); done
    [ -n "$left" ] || { echo "Soroban RPC testnet did not answer for $w ($h). Try again in a minute. Nothing was deployed." >&2; exit 1; }
    echo "  $w ${h:0:8}… $left"
    if [ "$left" = none ] || [ "$left" -lt 720 ]; then
      echo "  $w ${h:0:8}… is not live on testnet (or expires within an hour): building from source instead" >&2
      BUILD=yes
    fi
  done
fi
if [ "$BUILD" = yes ]; then
  # Check the toolchain now, before any transaction is sent.
  command -v cargo >/dev/null || { echo "Building the contracts needs Rust: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh (then open a new terminal). Nothing was deployed." >&2; exit 1; }
  if command -v rustup >/dev/null && ! rustup target list --installed 2>/dev/null | grep -qx wasm32v1-none; then
    echo "Building the contracts needs the wasm32v1-none target: rustup target add wasm32v1-none. Nothing was deployed." >&2
    exit 1
  fi
fi

# Circle's testnet USDC
USDC_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
USDC_ASSET="USDC:$USDC_ISSUER"
USDC=$(stellar contract id asset --asset "$USDC_ASSET" --network $NET)
DAILY_LIMIT=${DAILY_LIMIT:-50000000}     # 5 USDC (7 decimals)
MAX_WAIT=${MAX_WAIT:-120}                # ledgers (~10 min)
# Direct payments (channel-guard v6): addresses the agent may pay with a plain token transfer, comma-separated,
# and the largest single payment. Unset or empty: a new lom-merchant identity (friendbot, USDC trustline; the prefix follows LEASH_ID_PREFIX) is the
# one approved merchant, with MAX_PAYMENT 1000000 (0.1 USDC), so a fresh deploy runs all 11 attacks and the control
# payment. MERCHANTS=none (any case), or MAX_PAYMENT=0 with MERCHANTS unset, turns direct payments off. An explicit
# list wins: each G account must exist on testnet with a USDC trustline, or the script stops before deploying.
# MAX_PAYMENT defaults to 1000000 (or DAILY_LIMIT, if smaller) with merchants and 0 without; at most DAILY_LIMIT.
# scripts/merchant-plan.ts checks all of this before the first transaction.
read -r NEW_MERCHANT MAX_PAYMENT MERCHANTS < <(MERCHANTS="${MERCHANTS:-}" MAX_PAYMENT="${MAX_PAYMENT:-}" DAILY_LIMIT="$DAILY_LIMIT" node --import tsx scripts/merchant-plan.ts || echo FAIL)
[ "$NEW_MERCHANT" != FAIL ] || { echo "Fix MERCHANTS / MAX_PAYMENT / DAILY_LIMIT and run it again: nothing was deployed." >&2; exit 1; }
[ "$MERCHANTS" != - ] || MERCHANTS=""
FUND_USDC=${FUND_USDC:-100000000}        # 10 USDC into Pepe's smart account
# Local Stellar identity names: $ID-deployer, $ID-provider and so on. LEASH_ID_PREFIX (default lom) lets two
# deployments share one Stellar config without reusing each other's keys. approve-provider.ts reads it too.
ID=${LEASH_ID_PREFIX:-lom}
[[ "$ID" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]] || { echo "LEASH_ID_PREFIX must be lowercase letters, digits, - or _ (at most 32), not '$ID'. Nothing was deployed." >&2; exit 1; }
export LEASH_ID_PREFIX=$ID

# A failed step says which one, and shows the CLI's own error instead of hiding it.
trap 'echo "deploy stopped at line $LINENO: $BASH_COMMAND" >&2; echo "Fix the error above and run it again: nothing was written to .env.testnet yet." >&2' ERR
# quiet <cmd...>: keeps the CLI's progress messages out of the way, but prints them if the command fails.
quiet() { local log rc=0; log=$(mktemp); "$@" 2>"$log" || rc=$?; [ "$rc" = 0 ] || cat "$log" >&2; rm -f "$log"; return "$rc"; }
# send <label> <cmd...>: like quiet, for a command that sends transactions: prints a link to each one.
send() {
  local label=$1 log rc=0 h
  shift
  log=$(mktemp)
  "$@" 2>"$log" || rc=$?
  if [ "$rc" != 0 ]; then cat "$log" >&2; rm -f "$log"; return "$rc"; fi
  for h in $(grep -E 'Transaction hash is|Signing transaction' "$log" | grep -oE '[0-9a-f]{64}' | awk '!seen[$0]++'); do
    echo "  $label: $EXPLORER/tx/$h" >&2
  done
  rm -f "$log"
}
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

# horizon_status <G...>: 200 if the account exists on testnet, 404 if not, anything else if Horizon did not answer.
horizon_status() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$HORIZON/accounts/$1" || true; }
# appears <G...>: Horizon can trail friendbot and a new trustline by a ledger or two, so ask a few times.
appears() { local i; for i in 1 2 3 4 5; do [ "$(horizon_status "$1")" = 200 ] && return 0; sleep 2; done; return 1; }
# identity <name>: generates the identity if this machine has none by that name, funds its testnet account with
# friendbot if the account does not exist yet (friendbot and Horizon are sometimes down for a minute: 5 retries over
# about 2 minutes, then it stops and names the command to run by hand), and prints its address.
identity() {
  local id=$1 addr try=0 wait funded=no
  stellar keys address "$id" >/dev/null 2>&1 || quiet stellar keys generate "$id" >/dev/null || return 1
  addr=$(stellar keys address "$id") || return 1
  [ "$(horizon_status "$addr")" = 200 ] && funded=yes
  for wait in 0 5 10 20 35 50; do
    [ "$funded" = yes ] && break
    if [ "$wait" != 0 ]; then
      try=$((try + 1))
      echo "  friendbot has not funded $id yet: retry $try of 5 in $wait s" >&2
      sleep "$wait"
    fi
    if quiet stellar keys fund "$id" --network $NET; then
      appears "$addr" && funded=yes && echo "  $id funded by friendbot" >&2
    elif [ "$(horizon_status "$addr")" = 200 ]; then
      funded=yes # funded meanwhile (Horizon was a ledger behind)
    fi
  done
  if [ "$funded" != yes ]; then
    echo "Could not fund the identity $id ($addr) on testnet: friendbot failed 6 times (Horizon answers $(horizon_status "$addr") for the account). A 5xx means the public testnet service is down, not this script: https://status.stellar.org" >&2
    echo "Wait a minute, run  stellar keys fund $id --network testnet  and then run this script again." >&2
    return 1
  fi
  echo "$addr"
}
# usdc_line <G...>: the account trusts Circle's testnet USDC
usdc_line() {
  curl -sf --max-time 20 "$HORIZON/accounts/$1" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { process.exit(JSON.parse(s).balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === process.argv[1]) ? 0 : 1); }
      catch { process.exit(1); }
    });' "$USDC_ISSUER"
}
# trustline <name>: adds the USDC trustline if the account has none, then checks that Horizon shows it.
trustline() {
  local id=$1 addr i
  addr=$(stellar keys address "$id") || return 1
  usdc_line "$addr" && return 0
  send "USDC trustline for $id" stellar tx new change-trust --line "$USDC_ASSET" --source "$id" --network $NET || return 1
  for i in 1 2 3 4 5; do usdc_line "$addr" && return 0; sleep 2; done
  echo "$id ($addr) still has no USDC trustline on testnet. Run  stellar tx new change-trust --line $USDC_ASSET --source $id --network testnet  and then this script again." >&2
  return 1
}
# usdc_stroops <G...>: the account's USDC balance in base units (7 decimals), 0 if it has none
usdc_stroops() {
  curl -sf --max-time 20 "$HORIZON/accounts/$1" | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const b = JSON.parse(s).balances.find((x) => x.asset_code === "USDC" && x.asset_issuer === process.argv[1]);
        const [whole, frac = ""] = (b?.balance ?? "0").split(".");
        console.log((BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7))).toString());
      } catch {
        console.error("Horizon testnet did not return the account");
        process.exit(1);
      }
    });' "$USDC_ISSUER"
}

# An explicit merchant Pepe cannot pay would make the control payment fail: check them before anything is sent.
if [ "$NEW_MERCHANT" = no ] && [ -n "$MERCHANTS" ]; then
  say "Merchants from MERCHANTS (each needs a testnet account with a USDC trustline)"
  for m in ${MERCHANTS//,/ }; do
    case "$m" in
      C*) echo "  $m is a contract: no trustline to check" ;;
      *)
        st=$(horizon_status "$m")
        [ "$st" = 200 ] || { echo "Merchant $m has no testnet account (Horizon answers $st). Fund it (friendbot), add a USDC trustline ($USDC_ASSET), or use MERCHANTS=none. Nothing was deployed." >&2; exit 1; }
        usdc_line "$m" || { echo "Merchant $m has no USDC trustline, so Pepe could not pay it. Add one: stellar tx new change-trust --line $USDC_ASSET --source <its identity> --network testnet. Nothing was deployed." >&2; exit 1; }
        echo "  $m: account and USDC trustline found"
        ;;
    esac
  done
fi

say "Identities (testnet, funded by friendbot)"
# The submitter pays Pepe's fees and lives on Pepe's machine, so it is not the factory's admin.
DEPLOYER=$(identity $ID-deployer); SUBMITTER=$(identity $ID-submitter); PROVIDER=$(identity $ID-provider); FUNDER=$(identity $ID-funder)
# The owner's own fee payer: owner commands (pnpm run owner, freeze, approve-provider) never read Pepe's files.
OWNER_FEES=$(identity $ID-owner-fees)
echo "deployer $DEPLOYER"; echo "submitter $SUBMITTER"; echo "provider $PROVIDER"; echo "funder   $FUNDER"; echo "owner fees $OWNER_FEES"
# The merchant Pepe may pay directly (attack 7, attack 8 and the control payment need one).
TRUSTERS="$ID-provider $ID-funder"
if [ "$NEW_MERCHANT" = yes ]; then
  MERCHANTS=$(identity $ID-merchant)
  TRUSTERS="$TRUSTERS $ID-merchant"
fi
MERCHANTS_JSON=$(node -e 'const l=(process.argv[1]||"").split(",").map(s=>s.trim()).filter(Boolean);console.log(JSON.stringify(l))' "$MERCHANTS")
echo "merchants $MERCHANTS_JSON (max_payment $MAX_PAYMENT base units)"

say "USDC: trustlines and testnet DEX swap XLM -> USDC for the funder"
for k in $TRUSTERS; do trustline "$k"; done
send "swap 300 testnet XLM for USDC on the testnet DEX" stellar tx new path-payment-strict-send --source $ID-funder --send-asset native \
  --send-amount 3000000000 --destination "$FUNDER" --dest-asset "$USDC_ASSET" --dest-min 1 \
  --network $NET >/dev/null
# Horizon can trail the ledger by a few seconds after the swap: read again before deciding it is short.
for i in 1 2 3 4 5; do
  FUNDER_USDC=$(usdc_stroops "$FUNDER") || FUNDER_USDC=0
  [ "$FUNDER_USDC" -ge "$FUND_USDC" ] && break
  [ "$i" = 5 ] || sleep 2
done
echo "funder USDC balance: $FUNDER_USDC (base units, 7 decimals)"
[ "$FUNDER_USDC" -ge "$FUND_USDC" ] || {
  echo "The testnet DEX left $ID-funder with less USDC than Pepe's account needs ($FUND_USDC). Run this script again later, or set a smaller FUND_USDC." >&2
  exit 1
}

W=target/wasm32v1-none/release
sha256() { node -e 'const c=require("crypto");console.log(c.createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
if [ "$BUILD" = yes ]; then
  say "Build"
  # cargo prints about 200 lines (one per exported function): shown only with VERBOSE=1 or on failure.
  if [ "${VERBOSE:-}" = 1 ]; then
    stellar contract build --locked
  else
    echo "building the contracts (the first build takes a few minutes; VERBOSE=1 shows cargo's output)"
    quiet stellar contract build --locked >/dev/null
  fi
  echo "built $(ls $W/*.wasm | wc -l | tr -d ' ') contracts; each next to the code already on testnet:"
  for w in $WASM_NAMES; do
    b=$(sha256 "$W/$w.wasm")
    if [ "$b" = "$(pinned_hash "$w")" ]; then echo "  $w ${b:0:8}… same bytes"; else echo "  $w ${b:0:8}… differs from testnet's $(pinned_hash "$w" | cut -c1-8)…: this deploy uses what you built"; fi
  done
fi
# code_args <name>: the deploy arguments for a contract, the built file or the hash already on testnet, in CODE.
code_args() { if [ "$BUILD" = yes ]; then CODE=(--wasm "$W/$1.wasm"); else CODE=(--wasm-hash "$(pinned_hash "$1")"); fi; }

say "Channel wasm, then deploy factory, verifier, channel-guard"
if [ "$BUILD" = yes ]; then
  CHANNEL_HASH=$(send "upload channel wasm" stellar contract upload --wasm $W/channel.wasm --source $ID-deployer --network $NET)
else
  CHANNEL_HASH=$(pinned_hash channel)
  echo "channel wasm already on testnet: nothing to upload"
fi
code_args channel_factory
FACTORY=$(send "deploy channel factory" stellar contract deploy "${CODE[@]}" --source $ID-deployer --network $NET -- \
  --admin "$DEPLOYER" --wasm_hash "$CHANNEL_HASH")
code_args ed25519_verifier
VERIFIER=$(send "deploy ed25519 verifier" stellar contract deploy "${CODE[@]}" --source $ID-deployer --network $NET)
code_args channel_guard
GUARD=$(send "deploy channel-guard" stellar contract deploy "${CODE[@]}" --source $ID-deployer --network $NET)
echo "channel wasm $CHANNEL_HASH"; echo "factory $FACTORY"; echo "verifier $VERIFIER"; echo "guard $GUARD"

say "Owner and agent ed25519 keys (External signers)"
read -r OWNER_SK OWNER_PK AGENT_SK AGENT_PK < <(node scripts/gen-keys.mjs)
# The voucher key channel-guard pins: kept in its own file, apart from the agent's signing key.
read -r VOUCHER_SK VOUCHER_PK _ _ < <(node scripts/gen-keys.mjs)

say "Deploy Pepe's smart account, born with the owner rule and the leashed agent rule"
code_args pepe_account
ACCOUNT=$(send "deploy Pepe's smart account" stellar contract deploy "${CODE[@]}" --source $ID-deployer --network $NET -- \
  --owners "[{\"External\":[\"$VERIFIER\",\"$OWNER_PK\"]}]" \
  --agent "{\"External\":[\"$VERIFIER\",\"$AGENT_PK\"]}" \
  --guard "$GUARD" \
  --guard_params "{\"factory\":\"$FACTORY\",\"token\":\"$USDC\",\"providers\":[\"$PROVIDER\"],\"commitment_key\":\"$VOUCHER_PK\",\"daily_limit\":\"$DAILY_LIMIT\",\"max_refund_wait\":$MAX_WAIT,\"merchants\":$MERCHANTS_JSON,\"max_payment\":\"$MAX_PAYMENT\"}")
echo "account $ACCOUNT"

say "Fund the smart account with USDC"
send "fund Pepe's smart account with USDC" stellar contract invoke --id "$USDC" --source $ID-funder --network $NET -- transfer \
  --from "$FUNDER" --to "$ACCOUNT" --amount "$FUND_USDC" >/dev/null
echo -n "account USDC balance: "
stellar contract invoke --id "$USDC" --source $ID-funder --network $NET --send=no -- balance --id "$ACCOUNT"

say "Keep the contracts and their code on the ledger for 60 days (testnet gives new entries about 7)"
# An entry past its TTL is archived and every call that needs it fails; pnpm verify-live fails under 10 days.
# Not fatal: the deployment works without it for about a week, and the command to run later is printed.
TTL_LEDGERS=1036800 # 60 days at 5 s a ledger
for c in "$FACTORY" "$VERIFIER" "$GUARD" "$ACCOUNT"; do
  send "extend contract ${c:0:8}…" stellar contract extend --id "$c" --ledgers-to-extend $TTL_LEDGERS --source $ID-deployer --network $NET >/dev/null ||
    echo "  not extended; later run  stellar contract extend --id $c --ledgers-to-extend $TTL_LEDGERS --source $ID-deployer --network testnet" >&2
done
# Code entries are shared by every deployment: one with more than 30 days left is not extended again.
KEEP_LEDGERS=518400 # 30 days
for w in $WASM_NAMES; do
  code_args "$w"
  if [ "$BUILD" = yes ]; then h=$(sha256 "$W/$w.wasm"); else h=$(pinned_hash "$w"); fi
  left=$(code_ledgers_left "$h" || echo unknown)
  case "$left" in
    none | unknown | *[!0-9]*) ;;
    *)
      if [ "$left" -gt $KEEP_LEDGERS ]; then
        echo "  $w.wasm code ${h:0:8}… already live for $((left / 17280)) more days: not extended"
        continue
      fi
      ;;
  esac
  send "extend $w.wasm code" stellar contract extend "${CODE[@]}" --ledgers-to-extend $TTL_LEDGERS --source $ID-deployer --network $NET >/dev/null ||
    echo "  not extended; later run  stellar contract extend ${CODE[*]} --ledgers-to-extend $TTL_LEDGERS --source $ID-deployer --network testnet" >&2
done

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
  "maxRefundWait": $MAX_WAIT,
  "merchants": $MERCHANTS_JSON,
  "maxPayment": "$MAX_PAYMENT"
}
EOF
STAMP=$(date +%Y%m%d-%H%M%S)
# Keys of an earlier deployment in this checkout live only in these files (the owner's key too): keep them.
for f in .env.testnet .env.testnet.vouchers .env.testnet.owner .env.testnet.provider; do
  if [ -f "$f" ]; then
    mv "$f" "$f.prev-$STAMP"
    echo "Kept the earlier $f as $f.prev-$STAMP (gitignored)."
  fi
done
umask 077
cat > .env.testnet <<EOF
# Pepe's machine: its leashed key, and an account that pays its fees. Never commit.
AGENT_SECRET_HEX=$AGENT_SK
SUBMITTER_SECRET=$(stellar keys show $ID-submitter)
EOF
cat > .env.testnet.vouchers <<EOF
# The key that signs Pepe's vouchers. channel-guard only accepts channels for it. Never commit.
COMMITMENT_SECRET_HEX=$VOUCHER_SK
EOF
cat > .env.testnet.owner <<EOF
# The human owner. Pepe never reads this file. Never commit.
OWNER_SECRET_HEX=$OWNER_SK
# A funded account that pays the fees of the owner's commands ($ID-owner-fees), so they need nothing from Pepe's files.
FEE_PAYER_SECRET=$(stellar keys show $ID-owner-fees)
EOF
cat > .env.testnet.provider <<EOF
# The provider. Never commit.
PROVIDER_SECRET=$(stellar keys show $ID-provider)
EOF
# Channels and vouchers saved for an earlier deployment belong to other accounts now: move them aside.
if [ -n "${LEASH_DATA_DIR:-}" ]; then
  # A folder of your choosing: move only the files this project writes there.
  for f in "$LEASH_DATA_DIR"/pepe-channels.json "$LEASH_DATA_DIR"/provider-vouchers*.json; do
    [ -f "$f" ] || continue
    mkdir -p "$LEASH_DATA_DIR/prev-$STAMP" && mv "$f" "$LEASH_DATA_DIR/prev-$STAMP/"
  done
elif [ -d data ]; then
  mv data "data.prev-$STAMP"
fi

trap 'echo "deploy stopped at line $LINENO: $BASH_COMMAND" >&2; echo "The contracts are deployed. To finish, run: $PNPM approve-provider" >&2' ERR
say "The owner approves a second provider (same daily budget for both)"
$PNPM -s approve-provider

say "Done: deployments/testnet.json and .env.testnet{,.owner,.provider,.vouchers}"
