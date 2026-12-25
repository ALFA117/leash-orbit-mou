# Attacks on the infrastructure and the code, 2026-12-25

We attacked our own repository: the supply chain, secrets, tests, first run and delivery text. Everything ran on one Mac (Node 26.13.1, pnpm 12.23.0, bash 3.2) at commit `4c25756` unless a row says otherwise. Other work kept the machine busy (load average 40 to 110), so times here mean little.

**Held** means the attack failed. **Broke** means we found a problem. Broken rows were not fixed when this was written, except the missing tests, which are in [test/mutation-gaps.test.ts](../../../test/mutation-gaps.test.ts).

| What we tried | What should happen | What happened | Where to check |
|---|---|---|---|
| Known npm vulnerabilities, 4 lockfiles | none | **Held.** `pnpm audit` found 0 in each. OSV found none for the npm packages in the 4 lockfiles | `pnpm audit` in `.`, `interop/x402`, `interop/sak`, `interop/mpp` |
| Known Rust vulnerabilities | only the ones SECURITY.md names | **Held.** OSV names the same 5 of 219 crates. Of those, only heapless 0.8.0 is in the wasm tree | `cargo tree --locked --target wasm32v1-none -e normal` |
| Packages without an integrity hash, or from an unknown source | none | **Held.** Every npm package has a sha512, and every registry crate comes from crates.io with a checksum. One npm package comes from GitHub: `@stellar/mpp`, at a pinned commit with a sha512 | the 4 `pnpm-lock.yaml`, `Cargo.lock` |
| Install scripts in the root packages | only approved ones | **Held.** Only esbuild has one, and it is approved | `pnpm-workspace.yaml` `allowBuilds` |
| The stellar-cli download in the workflows | checked by hash | **Held.** The SHA-256 in both workflows equals the digest GitHub publishes for the v30.0.1 asset | `gh api repos/stellar/stellar-cli/releases/tags/v30.0.1` |
| Script injection from a pull request title or branch | not possible | **Held.** No workflow uses `pull_request_target`, `workflow_run`, `github.event`, `head_ref` or `secrets`. The only expressions are fixed matrix values | `.github/workflows/*.yml` |
| What a pull request from a fork could steal | nothing | **Held.** The repository has 0 Actions secrets and 0 variables, the token is read-only, and checkout keeps no credentials | `gh api repos/ALFA117/leash-orbit-mou/actions/secrets` |
| Actions pinned to a commit | a tag cannot be moved under us | **Broke.** All 4 actions use a moving tag. Three of them target Node.js 20, and GitHub warns on every run that it forces them onto Node.js 24 | `.github/workflows/*.yml`, warnings on run 51762342294 |
| A CI job that hangs | stops soon | **Broke.** `ci.yml` sets no `timeout-minutes`, so GitHub's 6-hour default applies. The other two workflows set one. Read in the file; we did not hang a job | `.github/workflows/ci.yml` |
| Secrets in the git history: every blob and commit of every local ref | only public Pepe's published keys | **Held.** 1,284 blobs and 381 commits. None holds any of the 18 secrets on this machine, a Stellar secret key, or a common token format. The only 64-hex secrets are the agent keys in the 3 `public-pepe*.json` files, public on purpose | own scan script, not committed |
| Secrets in the built site | only public Pepe's agent key | **Held.** It is in `api/try.js` only | `node scripts/build-site.mjs`, then a scan of `site/` |
| Private files on the hosted site | 404 | **Held.** `/.env.testnet`, `/vercel.json`, `/api/package.json` and `/.vercelignore` give 404 | `curl` on 2026-12-25 |
| Personal data in the repository | none beyond what we publish | **Held.** No home folder paths and no personal email. Commits use the GitHub no-reply address | `git grep`, `git log --format='%ae'` |
| 86 small bugs planted by hand in the money paths (provider, Pepe, try box, price, protocol) | a test fails for each | **Broke.** The 368 tests missed 37. One of them removed the provider's check of the voucher signature. With 26 new tests, 85 of 86 are caught. The last one (`acknowledge` with a debt of 0) changes nothing a caller can see | `test/mutation-gaps.test.ts` |
| Coverage of `src` and `scripts` (only files the tests load) | the money paths are covered | 93.9% of lines, 87.2% of branches. Provider 97%, Pepe 98%, try box 99%. Weakest: `agent/cli.ts` 41%, `gateway/cli.ts` 45%, `owner/approve-provider.ts` 58%, `lib/actors.ts` 67%, `owner/owner-cli.ts` 69%. High coverage did not mean the checks were tested: see the row above | `node --test --experimental-test-coverage` |
| The oldest Node the README allows | all tests pass | **Held.** Node 22.12.0: 394 of 394, with the new tests (commit `701e641`) | `pnpm test` on Node 22.12.0 |
| `./scripts/run.sh` with an older pnpm installed | it still installs | **Held.** With pnpm 9.15.9, 10.0.0, 10.30.0 and 11.0.0, run.sh installed with pnpm 12.23.0. We replaced the demo with a stub and skipped the deploy | `scripts/run.sh` |
| The other commands with an older pnpm | they work, or say what to install | **Broke.** pnpm 9.15.9 and 10.0.0 stop with `packages field missing or empty`; 10.30.0 with `Failed to switch pnpm to v12.23.0`. The README says "Node 22.12+ only". pnpm 10.34.10 and 11.0.0 work | `pnpm install`, `pnpm typecheck` |
| A clone in a folder with a space in its name | all tests pass | **Broke.** 367 of 368: `test/injection.test.ts` looks for its folder under `my%20proj…`. `scripts/build-site.mjs` stops for the same reason, and leaves an empty folder with that name | `test/injection.test.ts:322`, `scripts/build-site.mjs:10` |
| The same test many times on a busy machine | same result | **Broke.** `the waiting line has an end` failed 1 of 8 runs: it gives 19 requests a fixed 200 ms to arrive | `test/gateway.test.ts:213` |
| CI history | steady | **Held.** 41 of 42 CI runs passed (median 54 s, longest 184 s). The failure was on 14 December. Watch 43 of 43, fresh deploy 4 of 4, no reruns | `gh run list` |
| Commands and links in the docs | all exist | **Held.** Every documented `pnpm` command and script exists, and 206 relative links and anchors resolve | own link script, not committed |
| Transactions in SUBMISSION.md | exist and succeeded | **Held.** All 10 linked transactions are successful, and the two fees of the headline run add up to 375,469 stroops | Horizon testnet, 2026-12-25 |
| Dates, counts and video length in SUBMISSION.md | match git and the files | **Held.** 13 commits up to `3de1e6c`, then 11 TypeScript and 16 contract tests and 8 attacks. The video is 3:18. All 353 non-merge commits on main name the AI assistant | `git log`, `ffprobe docs/demo.mp4` |
| The prompt-injection numbers in SUBMISSION.md | match the logs | **Broke, wording only.** 22 of 46 is right for the default prompt. The text does not say that, or that the plain prompt gave 11 of 20 | `docs/evidence/injection/README.md` |
| Licences of what we publish | each notice travels with its code | **Broke.** The vendored contracts keep theirs. The site serves the `motion` library (MIT) as `/vendor/motion.js` with no notice | `scripts/build-site.mjs:27`, `node_modules/motion/LICENSE.md` |

## What these results do not show

- The 86 bugs were chosen by hand, so "85 of 86" is not a score for the whole code.
- Each planted bug ran against the test files that load the changed file, not all 368 tests. For `protocol.ts`, `verify-close.test.ts` was left out: it needs files our scratch copy did not have.
- Linux was not tested here. The fresh-deploy runs on GitHub do that.
- The secret scan looks for known formats and for the secrets on this machine. It cannot find a secret of an unknown format.
