#!/usr/bin/env bash
# One command: install, deploy your own copy to testnet if needed, start the demo.
#   ./scripts/run.sh            -> http://localhost:8787
# Needs: node >= 22.12 with pnpm (corepack), stellar CLI >= 30, Rust with the
# wasm32v1-none target. Set ANTHROPIC_API_KEY (or run `ant auth login`) for
# real Claude output; without it the provider uses a labeled mock LLM.
set -euo pipefail
cd "$(dirname "$0")/.."

need() { command -v "$1" >/dev/null || { echo "missing: $1 ($2)"; exit 1; }; }
need node "https://nodejs.org"
need stellar "cargo install --locked stellar-cli, or brew install stellar-cli"
need cargo "https://rustup.rs, then: rustup target add wasm32v1-none"
command -v pnpm >/dev/null || corepack enable

pnpm install --frozen-lockfile

if [ ! -f .env.testnet ]; then
  echo "No local keys yet: deploying your own contracts to testnet (takes ~2 minutes)."
  echo "This replaces deployments/testnet.json with your deployment; git restore it to see ours."
  ./scripts/deploy-testnet.sh
fi

exec pnpm demo
