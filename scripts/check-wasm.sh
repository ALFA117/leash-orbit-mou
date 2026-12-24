#!/usr/bin/env bash
# Read-only (no keys, nothing sent). Compares the 5 wasm this commit builds with:
#   - the contracts deployed on testnet, as named in deployments/testnet.json (stellar contract fetch),
#   - the SHA-256 the docs give: README.md for channel_guard, pepe_account and ed25519_verifier,
#     contracts/testdata/README.md for channel and channel_factory,
#   - the hash scripts/deploy-testnet.sh pins for each one: the code a default deploy uses from testnet, with no
#     build. If a contract changes and the pin does not, the default ./scripts/run.sh would deploy the old code,
#   - for channel and channel_factory, also the test fixtures in contracts/testdata/ against that table.
#
# A missing docs hash is a problem too (for example, the README sentence was reworded and the pattern below
# no longer finds it), so the docs check cannot turn itself off without a message.
#
# Run it after `stellar contract build --locked`. It prints every hash. A difference fails the run only for the
# contracts in WASM_STRICT (default: channel_guard); for the others it prints a warning. channel_guard is strict
# because CI on Linux has rebuilt it to the same bytes as the macOS build (34140a6b…). Add a name to WASM_STRICT
# once a CI log shows that contract equal on Linux too. WASM_STRICT=all makes every contract strict.
# The fixture check does not depend on the build machine (it hashes committed files), so it always fails.
#
# Needs: stellar-cli 30 and jq. The fetches go to Soroban RPC testnet.
set -euo pipefail
cd "$(dirname "$0")/.."

WASM_DIR=${WASM_DIR:-target/wasm32v1-none/release}
STRICT=${WASM_STRICT:-channel_guard}
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
strict() { [ "$STRICT" = all ] || [[ " $STRICT " == *" $1 "* ]]; }
# The 64-hex hash that follows a pattern in a file, or empty.
doc_hash() { grep -oE "$2[^0-9a-f]*[0-9a-f]{64}" "$1" | head -1 | grep -oE '[0-9a-f]{64}$' || true; }
# The hash in the table row of contracts/testdata/README.md for a file, or empty.
fixture_hash() { grep -F "| \`$1\` |" contracts/testdata/README.md | grep -oE '[0-9a-f]{64}' | head -1 || true; }
# The hash scripts/deploy-testnet.sh pins for a contract (its pinned_hash line), or empty.
pinned_hash() { grep -E "^ +$1\) echo [0-9a-f]{64} ;;" scripts/deploy-testnet.sh | grep -oE '[0-9a-f]{64}' | head -1 || true; }

fetch() { # fetch <out-file> <stellar fetch args...>
  local out=$1
  shift
  for try in 1 2 3; do
    stellar contract fetch "$@" --network testnet --out-file "$out" >/dev/null 2>&1 && return 0
    [ "$try" = 3 ] && return 1
    sleep $((try * 5))
  done
}

dep=deployments/testnet.json
# name | how to fetch the deployed code | hash in the docs
rows=(
  "channel_guard|--id $(jq -r .channelGuard "$dep")|$(doc_hash README.md '`channel_guard.wasm` with SHA-256')"
  "pepe_account|--id $(jq -r .pepeAccount "$dep")|$(doc_hash README.md '`pepe_account.wasm` with')"
  "channel|--wasm-hash $(jq -r .channelWasmHash "$dep")|$(fixture_hash channel.wasm)"
  "channel_factory|--id $(jq -r .factory "$dep")|$(fixture_hash channel_factory.wasm)"
  "ed25519_verifier|--id $(jq -r .ed25519Verifier "$dep")|$(doc_hash README.md '`ed25519_verifier.wasm` with')"
)

status=0
for row in "${rows[@]}"; do
  IFS='|' read -r name source docs <<<"$row"
  file="$WASM_DIR/$name.wasm"
  [ -f "$file" ] || { echo "::error::$file not found; run stellar contract build --locked first"; exit 1; }
  built=$(sha256 "$file")
  # shellcheck disable=SC2086 # $source is two words on purpose: the flag and its value.
  if fetch "$OUT/$name.wasm" $source; then deployed=$(sha256 "$OUT/$name.wasm"); else deployed="(fetch failed)"; fi
  echo "$name"
  echo "  built    $built  $file (this commit)"
  echo "  deployed $deployed  ${source#--* } (testnet)"
  echo "  docs     ${docs:-(none)}"
  pinned=$(pinned_hash "$name")
  echo "  pinned   ${pinned:-(none)}  scripts/deploy-testnet.sh"
  problems=()
  if [ "$deployed" = "(fetch failed)" ]; then problems+=("could not be compared: ${source#--* } was not fetched from testnet")
  elif [ "$built" != "$deployed" ]; then problems+=("differs from the deployed code (${source#--* })"); fi
  if [ -z "$docs" ]; then problems+=("has no SHA-256 found in the docs (was the sentence or table reworded?)")
  elif [ "$built" != "$docs" ]; then problems+=("differs from the hash in the docs"); fi
  if [ -z "$pinned" ]; then problems+=("has no hash pinned in scripts/deploy-testnet.sh (was pinned_hash reworded?)")
  elif [ "$built" != "$pinned" ]; then problems+=("differs from the hash scripts/deploy-testnet.sh deploys by default"); fi
  fixture=contracts/testdata/$name.wasm
  if [ "$name" = channel ] || [ "$name" = channel_factory ]; then
    fixed=$(sha256 "$fixture")
    echo "  fixture  $fixed  $fixture"
    if [ "$fixed" != "$docs" ]; then
      echo "::error::$fixture does not match the SHA-256 in contracts/testdata/README.md"
      status=1
    fi
  fi
  if [ ${#problems[@]} = 0 ]; then echo "  same bytes"; continue; fi
  msg="$name built from this commit"
  for i in "${!problems[@]}"; do
    if [ "$i" = 0 ]; then msg+=" ${problems[$i]}"; else msg+=", and ${problems[$i]}"; fi
  done
  # A pull request may change a contract before its redeploy lands: warn there, fail on main.
  if strict "$name" && [ "${GITHUB_EVENT_NAME:-}" != pull_request ]; then
    echo "::error::$msg"
    status=1
  else
    echo "::warning::$msg"
  fi
done
exit $status
