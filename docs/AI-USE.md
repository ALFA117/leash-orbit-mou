# How AI was used to build Leash Orbit Mou

Leash Orbit Mou was built by one person with heavy help from an AI coding assistant. We say it plainly because anyone can see it in the history: every non-merge commit carries the line `Co-Authored-By: Claude`, the assistant from Anthropic, used through Claude Code. Up to commit `ba0e8e7` (24 December 2026) there are 316 commits: all 296 non-merge commits carry that line, and 2 of the 20 merge commits carry it too (`06396c9`, `8c844b1`). Check it with `git log --no-merges --format=%B | grep -c 'Co-Authored-By: Claude'`. New commits keep that line. Every commit is authored by ALFA's GitHub account (ALFA117).

Two different things use AI here, and they are not the same:

- **Building the project** used Claude (Anthropic) as a coding assistant.
- **The product itself** runs an open model on your own machine: Qwen2.5-1.5B-Instruct (the Q4_K_M GGUF build, started with `pnpm llm`) through llama.cpp. Pepe pays a provider for the tokens of that model. No hosted AI service is called at run time, and Claude is not part of the product.

## In short

- **The AI (Claude) did:** drafted most of the Rust and TypeScript code and their tests, ran adversarial reviews, drafted the docs, built the chosen design, ran the testnet scripts and recorded their results, and scripted and edited the two demo videos and their synthetic narration.
- **ALFA did:** set the scope and the rules channel-guard enforces, chose what to reuse, had every flow run on testnet from his own machine and accounts, decided each security fix, picked the design, approved or threw away each video take, and decides what is published.

## What the AI did, by area

| Area | What the AI produced | What ALFA (the author, from Mongli DAO) did |
|---|---|---|
| Soroban contracts (`contracts/channel-guard`, the account constructor) | Most of the Rust code and its tests | Defined the rules, chose to reuse the OpenZeppelin smart account and the one-way channel, reviewed each rule against the attacks |
| TypeScript client, provider, Pepe, gateway, demo (`src/`) | Most of the code and the 609 TypeScript tests | Set the scope, had every flow run on testnet from his own machine and accounts, decided what ships |
| Security review | Adversarial reviews of the policy and the client; the holes in [the README](../README.md#the-hole-we-found-in-our-own-policy) were found during the build | Decided each fix and had the attacks run again on testnet after each change (8 at first, 11 now) |
| Docs (README, SUBMISSION, CHANGELOG, this file) | First drafts | Decides what is published. Payment and fee figures are recorded on testnet, simulated against it, or calculated from those; prices and incident figures come from outside sources |
| Design (landing, demo page, logo, icons) | Three directions drawn side by side, then the chosen one built | Picked the direction (black and yellow, planet and orbit) and rejected earlier versions that were hard to read |
| Demo videos | Uncut video (v5): a Playwright script that drives the live demo on testnet and adds captions. 2-minute video (v6): Playwright screen recordings and one replay of a saved log, edited in Remotion with animated 3D scenes, stock music and sound effects. The animated scenes are illustrations, not recordings | Approved each take. Takes where the small model said something false on screen were thrown away and recorded again |
| Narration of the 2-minute video (v6) | The script and the edit. The voice is the author's own, cloned on this Mac with the open model Qwen3-TTS from his recording (no cloud service). Each line was checked with Whisper against the script | Gave his voice and asked for Spanish with English subtitles |
| Narration of the uncut video (v5) | The script, and the voice: synthetic, generated on this Mac with Qwen3-TTS (no cloud service, no real person's voice). Each line was checked with Whisper against the script | Asked for the voiceover; the narration only describes what is on screen |

## How the claims are checked

| Claim | How to check it |
|---|---|
| Every transaction and contract linked in the docs exists on testnet | `pnpm verify-live`, also run by `.github/workflows/watch.yml` on every push to `main` and on an hourly schedule (GitHub runs it every few hours) |
| The tests pass | `pnpm test` and `cargo test --workspace`, run by CI on every push |
| The 11 attacks are blocked, each with the refusal it expects, and the control payment is allowed | `pnpm attacks` against testnet; the last recorded run is in `web/proof.json` |
| What was attacked, what broke and what is still open | [TESTING.md](TESTING.md). The attackers and the simulated visitors were AI agents, not people |
| Anything simulated or recorded says so | The landing labels recorded runs with their date; everything is testnet only |

## Limits we know about

- **AI review is not an audit.** No one outside the project has audited the contracts. Do not put real money in them.
- **AI can be wrong.** Facts that come from outside the code (SDK versions, protocol behavior) are stated with the version they were checked against.
- **The small model can be wrong too.** It answers the example questions in the demo; it is there to be paid for, not to be trusted.
