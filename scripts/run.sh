#!/usr/bin/env bash
# One command: install, deploy your own copy to testnet if needed, start the demo.
#   ./scripts/run.sh            -> http://localhost:8787
# It checks every prerequisite first and lists everything missing at once, each with the
# command that installs it. Node 22.12+ and pnpm 11+ are always needed (with no pnpm, or an
# older one, the version package.json pins runs through npx). Only the first run deploys contracts, so
# only it needs the Stellar CLI 30+ and curl. It deploys the contract code already on testnet
# (by wasm hash), so it needs no Rust. LEASH_BUILD=1 builds the contracts from source first,
# which also needs Rust with the wasm32v1-none target.
# The first deploy approves a new merchant (lom-merchant, 0.1 USDC per payment at most), so all 11
# attacks and the control payment run; MERCHANTS=none ./scripts/run.sh deploys without one.
# It does not start a model: for real answers, run `pnpm llm` in another terminal first;
# without one the provider uses a mock LLM and labels it in every answer, and switches to a
# local model that starts later on the next question. VERBOSE=1 shows the full contract build output.
# PORT=9000 ./scripts/run.sh serves on another port; give pnpm agent and pnpm attacks the same PORT (or PROVIDER_URL).
# LEASH_ID_PREFIX=audit names the new identities audit-* instead of lom-* (first run only: one checkout holds one
# deployment). Linux works as is; on Windows, use WSL2.
set -euo pipefail
cd "$(dirname "$0")/.."

# rustup installs into ~/.cargo/bin, which non-login shells often leave off PATH.
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

trap 'echo "run.sh stopped at line $LINENO: $BASH_COMMAND" >&2' ERR
# Git Bash, MSYS2 and Cygwin are not tested: the scripts and the Stellar CLI expect Linux or macOS.
case "$(uname -s)" in
  MINGW* | MSYS* | CYGWIN*) echo "This looks like Windows ($(uname -s)), which is not tested. Use WSL2 (Ubuntu) instead: https://learn.microsoft.com/windows/wsl/install" >&2 ;;
esac
has() { command -v "$1" >/dev/null 2>&1; }
# at_least <found> <wanted>: true if version found >= wanted (dotted numbers)
at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }
MISSING=""
missing() { MISSING="$MISSING  - $1"$'\n'; }

# Node
if ! has node; then
  missing "node 22.12 or newer: https://nodejs.org (or: brew install node)"
else
  NODE_V=$(node -p 'process.versions.node')
  at_least "$NODE_V" 22.12.0 || missing "node 22.12 or newer (found $NODE_V): https://nodejs.org (or: brew upgrade node)"
fi

# pnpm: the one on PATH if it is 11 or newer, else the version package.json pins, through npx. pnpm 9 cannot read
# this lockfile, and several pnpm 10 versions fail to switch to the pinned one: there `pnpm --version` itself fails.
# Node 25+ no longer ships corepack, so corepack is not used.
PNPM_PIN=$(sed -n 's/.*"packageManager": *"\(pnpm@[^"]*\)".*/\1/p' package.json)
if has pnpm && at_least "$(pnpm --version 2>/dev/null || echo 0)" 11.0.0; then
  PNPM=pnpm
elif has npx; then
  PNPM="npx -y $PNPM_PIN"
  echo "No pnpm 11 or newer here: using  $PNPM  instead. Type it in place of pnpm for the other commands too, for example:  $PNPM attacks"
else
  missing "pnpm: npm install -g $PNPM_PIN (or see https://pnpm.io/installation)"
fi

# LEASH_BUILD=1 builds from source; any other value is a typo, not a quiet switch back to the testnet code.
case "${LEASH_BUILD:-}" in
  "" | 1) ;;
  *) missing "LEASH_BUILD must be 1 (build the contracts from source) or unset, not '$LEASH_BUILD'" ;;
esac

# Only a first run deploys contracts, so only it needs the Stellar CLI and curl (and Rust with LEASH_BUILD=1).
DEPLOY=no
[ -f .env.testnet ] || DEPLOY=yes
# One checkout holds one deployment: with keys here, no deploy runs, so a new prefix would change nothing.
if [ "$DEPLOY" = no ] && [ -n "${LEASH_ID_PREFIX:-}" ]; then
  echo "LEASH_ID_PREFIX=$LEASH_ID_PREFIX has no effect: .env.testnet exists, so this starts the deployment already in this checkout. For a second deployment, use another clone (it can share XDG_CONFIG_HOME)." >&2
fi
if [ "$DEPLOY" = yes ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) ARCH=aarch64-apple-darwin ;;
    Darwin-*) ARCH=x86_64-apple-darwin ;;
    Linux-aarch64 | Linux-arm64) ARCH=aarch64-unknown-linux-gnu ;;
    *) ARCH=x86_64-unknown-linux-gnu ;;
  esac
  GET_STELLAR="brew install stellar-cli (or brew upgrade stellar-cli), or the release CI uses: download stellar-cli-30.0.1-$ARCH.tar.gz from https://github.com/stellar/stellar-cli/releases/tag/v30.0.1, check that its SHA-256 equals the one that page lists (as CI does), then sudo tar xzf stellar-cli-30.0.1-$ARCH.tar.gz -C /usr/local/bin stellar"
  if ! has stellar; then
    missing "Stellar CLI 30 or newer: $GET_STELLAR"
  else
    STELLAR_V=$(stellar --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)
    at_least "${STELLAR_V:-0}" 30.0.0 || missing "Stellar CLI 30 or newer (found ${STELLAR_V:-an unknown version}): $GET_STELLAR"
  fi
  if [ "${LEASH_BUILD:-}" != 1 ]; then
    : # the contract code is already on testnet: no Rust needed
  elif ! has cargo; then
    missing "Rust: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh   (then open a new terminal)"
  elif ! has rustup; then
    missing "rustup, to add the wasm32v1-none target to your Rust: https://rustup.rs"
  else
    # rust-toolchain.toml pins the Rust version; rustup installs it, with wasm32v1-none, the first time
    # it is asked for here. That can take a minute and prints its own progress.
    TARGETS=$(rustup target list --installed || true)
    grep -qx wasm32v1-none <<<"$TARGETS" || missing "the wasm32v1-none Rust target: rustup target add wasm32v1-none"
  fi
  has curl || missing "curl: brew install curl, or your system's package manager"
fi

if [ -n "$MISSING" ]; then
  printf 'Missing, so nothing was installed or deployed:\n%s' "$MISSING" >&2
  [ "$DEPLOY" = yes ] && echo "(The Stellar CLI and curl are needed once, for the first run, which deploys your own contracts to testnet. Rust only with LEASH_BUILD=1.)" >&2
  exit 1
fi
export PNPM

$PNPM install --frozen-lockfile

if [ -f .env.testnet ] && [ ! -f .env.testnet.vouchers ]; then
  # Deployed before channel-guard v5, which pins Pepe's payment key: deploy again.
  echo "this checkout was deployed with channel-guard v4 or older; v5 needs a new deployment"
  echo "move .env.testnet* and deployments/testnet.json aside, then run ./scripts/run.sh again"
  exit 1
fi

if [ "$DEPLOY" = yes ]; then
  echo "No local keys yet: deploying your own contracts to testnet."
  if [ "${LEASH_BUILD:-}" = 1 ]; then
    echo "LEASH_BUILD=1: builds the contracts from source first; the first Rust build takes a few minutes."
  else
    echo "Uses the contract code already on testnet (LEASH_BUILD=1 builds it from source instead). Takes a few minutes."
  fi
  echo "This replaces deployments/testnet.json with your deployment; git restore it to see ours."
  ./scripts/deploy-testnet.sh
fi

if [ -n "${PORT:-}" ] && [ "$PORT" != 8787 ]; then
  echo "Port $PORT: in other terminals, run pnpm agent, pnpm attacks and pnpm gateway with PORT=$PORT (or PROVIDER_URL=ws://localhost:$PORT)."
fi
exec $PNPM demo
