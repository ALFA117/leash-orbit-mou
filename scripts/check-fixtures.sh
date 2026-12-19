#!/usr/bin/env bash
# The contract tests import two compiled contracts from contracts/testdata/: the payment channel and
# its factory. They are committed so that `cargo test --workspace` works in a fresh clone without
# building any wasm first. This script rebuilds both from source and fails if either differs from
# its fixture, so the fixtures can never drift from the code in contracts/channel*.
#
# After an intended change to contracts/channel or contracts/channel-factory, run it, read the new
# SHA-256, and copy the files it names into contracts/testdata/.
#
# Needs: stellar CLI 30 and Rust with the wasm32v1-none target.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

for pkg in channel channel-factory; do
  # The build log is shown only if the build fails.
  if ! stellar contract build --locked --package "$pkg" --out-dir "$OUT" >"$OUT/build.log" 2>&1; then
    cat "$OUT/build.log" >&2
    exit 1
  fi
done

status=0
for name in channel channel_factory; do
  fixture="contracts/testdata/$name.wasm"
  if cmp -s "$OUT/$name.wasm" "$fixture"; then
    echo "same     $fixture  sha256 $(sha256 "$fixture")"
  else
    echo "DIFFERS  $fixture"
    echo "  fixture  sha256 $(sha256 "$fixture")"
    echo "  rebuilt  sha256 $(sha256 "$OUT/$name.wasm")"
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "The rebuilt contracts differ from the test fixtures. If the change was intended, run" >&2
  echo "  stellar contract build --locked && cp target/wasm32v1-none/release/{channel,channel_factory}.wasm contracts/testdata/" >&2
  echo "and update the hashes in contracts/testdata/README.md." >&2
fi
exit "$status"
