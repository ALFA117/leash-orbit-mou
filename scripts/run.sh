#!/usr/bin/env bash
# One command: install, deploy your own copy to testnet if needed, start the demo.
#   ./scripts/run.sh            -> http://localhost:8787
# Needs: node >= 22.12 with pnpm (corepack), stellar CLI >= 30, Rust with the
# wasm32v1-none target. For real answers, start an open model first in
# another terminal (`pnpm llm`); without one the provider uses a labeled mock LLM.
set -euo pipefail
cd "$(dirname "$0")/.."

# rustup installs into ~/.cargo/bin, which non-login shells often leave off PATH.
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

trap 'echo "run.sh stopped at line $LINENO: $BASH_COMMAND" >&2' ERR
need() { command -v "$1" >/dev/null || { echo "missing: $1 ($2)"; exit 1; }; }
# at_least <found> <wanted>: true if version found >= wanted (dotted numbers)
at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }
need node "https://nodejs.org"
NODE_V=$(node -p 'process.versions.node')
at_least "$NODE_V" 22.12.0 || { echo "node $NODE_V is too old: install node 22.12 or newer"; exit 1; }
command -v pnpm >/dev/null || corepack enable

pnpm install --frozen-lockfile

if [ -f .env.testnet ] && [ ! -f .env.testnet.vouchers ]; then
  # Deployed before channel-guard v5, which pins Pepe's payment key: deploy again.
  echo "this checkout was deployed with channel-guard v4 or older; v5 needs a new deployment"
  echo "move .env.testnet* and deployments/testnet.json aside, then run ./scripts/run.sh again"
  exit 1
fi

if [ ! -f .env.testnet ]; then
  # Only a first run deploys contracts, so only it needs the Stellar CLI and Rust.
  need stellar "cargo install --locked stellar-cli, or brew install stellar-cli"
  need cargo "https://rustup.rs, then: rustup target add wasm32v1-none"
  STELLAR_V=$(stellar --version | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
  at_least "$STELLAR_V" 30.0.0 || { echo "stellar CLI $STELLAR_V is too old: install 30 or newer"; exit 1; }
  if command -v rustup >/dev/null && ! rustup target list --installed | grep -q '^wasm32v1-none$'; then
    echo "missing Rust target: run  rustup target add wasm32v1-none"; exit 1
  fi
  echo "No local keys yet: deploying your own contracts to testnet."
  echo "Takes a few minutes; the first Rust build of the contracts adds a few more."
  echo "This replaces deployments/testnet.json with your deployment; git restore it to see ours."
  ./scripts/deploy-testnet.sh
fi

exec pnpm demo
