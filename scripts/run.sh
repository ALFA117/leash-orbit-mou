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

need() { command -v "$1" >/dev/null || { echo "missing: $1 ($2)"; exit 1; }; }
need node "https://nodejs.org"
command -v pnpm >/dev/null || corepack enable

pnpm install --frozen-lockfile

if [ ! -f .env.testnet ]; then
  # Only a first run deploys contracts, so only it needs the Stellar CLI and Rust.
  need stellar "cargo install --locked stellar-cli, or brew install stellar-cli"
  need cargo "https://rustup.rs, then: rustup target add wasm32v1-none"
  echo "No local keys yet: deploying your own contracts to testnet (takes ~2 minutes)."
  echo "This replaces deployments/testnet.json with your deployment; git restore it to see ours."
  ./scripts/deploy-testnet.sh
fi

exec pnpm demo
