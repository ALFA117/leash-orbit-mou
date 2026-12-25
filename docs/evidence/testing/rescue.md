# Agent key stolen: `pnpm rescue` on testnet

On v6, a thief with only the agent's key can call `close_start` on an open channel again and again. Each call starts the refund wait again, also while Pepe is frozen (row 11 of [contracts.md](contracts.md)). `pnpm rescue` is the owner's way out: freeze, remove the agent's rule, close, wait, refund.

On 2026-12-25 (UTC) we ran it on a new deployment made for this test, with its own keys, Stellar config and data folder. None of the project's live accounts was used. We also played the thief, with only the agent's key. The deployment is channel-guard `CCFYYM67ZMTDFKHYCUZNYOYHQOFDSJTROSKEMC5CDGHI74U37MYIQRUV` and Pepe's account `CCOSEM6YF4KWY7SWQHYZVGCFG7CEENLVH4OD2HKAQCPHGZ6FHIIRPM5P`, deployed in [`676e8988…`](https://stellar.expert/explorer/testnet/tx/676e898851efae87712bef1a3cd788d61f89cb91af7ee7af6de5e0ca42e61c9f).

- Channel A, in Pepe's book: `CD3QY2KXP7BMYSLHCCWYSJLGQWTYB2W73VI26PUTZXPMWWCOPMXNQQK6`
- Channel B, opened by the thief: `CA6XAHKE4SSWKBQNKIITG4XHGBKS5ERR6WBJOBMLBCTNIFV34YLA3V2A`

Both wait 12 ledgers before a refund.

| UTC | Ledger | Who | What | Transaction |
|---|---|---|---|---|
| 12:28:39 | 6435612 | Pepe | opens channel A, 0.5 USDC, and pays a provider 0.0105 USDC in vouchers. The provider then goes away | [`1f5bbfa6…`](https://stellar.expert/explorer/testnet/tx/1f5bbfa6473a83fa5f9bf79998b6b7a259f1299a43aa0990d2bc99964964d994) |
| 12:28:49 | 6435614 | thief | opens channel B, 0.3 USDC. Pepe's book does not know it | [`9cf39910…`](https://stellar.expert/explorer/testnet/tx/9cf399109138451296f6c0bd7a7e1c3094224cf1f14491d827badf25dddef9ef) |
|  |  | owner | `pnpm rescue <B>`: the dry run lists both channels, 0.8 USDC. The fee payer's sequence number is the same before and after | nothing sent |
| 12:29:09 | 6435618 | owner | `pnpm rescue <B> --yes` freezes Pepe. We kill it (`kill -9`) right after | [`36116af0…`](https://stellar.expert/explorer/testnet/tx/36116af099a1eb41d8bf939486c70b88daf4c20d76224845484e739a3f753afb) |
|  | 6435618 | thief | tries to open one more channel | refused: channel-guard #4114 Frozen |
| 12:29:19 | 6435620 | thief | `close_start` on A **works while frozen**. Refund possible from ledger 6435632 | [`4066b63c…`](https://stellar.expert/explorer/testnet/tx/4066b63c14b9773b664af1928a662e147d32e4271d1418dcb1c7871ffbf9ba78) |
| 12:29:49 | 6435626 | thief | `close_start` on A again **works too**. The refund moves to ledger 6435638 | [`5f2ed804…`](https://stellar.expert/explorer/testnet/tx/5f2ed804340cb7b286f76c0e70440fcb86ff687db86505e77ba61475de6cc0ef) |
| 12:29:54 | 6435627 | owner | the same command again: already frozen, so it removes the agent's rule | [`a592d49b…`](https://stellar.expert/explorer/testnet/tx/a592d49b5e56f7a6bc4697994e2dd5f87e409012f2d6f9e320b9ea53f7197b31) |
| 12:29:59 | 6435628 | owner | the same run starts the close of B. A is already closing. We kill it again at its first waiting line | [`a948b051…`](https://stellar.expert/explorer/testnet/tx/a948b0514df4a397f85482999aaf535a0713c955e41ee02f56e3be4039135e76) |
|  | 6435628 | thief | `close_start` on B | refused: Pepe's account #3000 (no such rule) |
|  | 6435629 | thief | `close_start` on A | refused: Pepe's account #3000 (no such rule) |
| 12:30:59 | 6435640 | owner | third run: the rule is gone and both channels are closing, so it only waits. Then it refunds A, 0.5 USDC | [`7ebc7d98…`](https://stellar.expert/explorer/testnet/tx/7ebc7d98b01edf7dd5db570b91998654f094cc77411726f30104730bcf70af90) |
| 12:31:04 | 6435641 | owner | the same run refunds B, 0.3 USDC | [`acd465f5…`](https://stellar.expert/explorer/testnet/tx/acd465f5b20854022bb05a8bf9fe1413f37edfbc5583cc125c89fdaedebe2373) |
|  |  | owner | fourth run: both channels hold nothing, exit 0 | nothing sent |
|  | 6435646 | thief | tries to open a channel | refused: Pepe's account #3000 (no such rule) |

**Result.** Pepe's account held 10 USDC before, 9.2 with both channels open, and 10 again after.

Every transaction linked here was read back from Horizon as successful, with the ledger and time shown. For the opens and refunds, Horizon shows the same USDC amounts. A refusal has no transaction: the network refuses the call in simulation, so there is nothing to send. Its ledger is the latest one when we asked.

## What this does not show

- The provider was gone, so nobody cashed Pepe's vouchers. A provider that is online may cash its last voucher during the wait, and then less comes back. An offline test covers it.
- The command cannot find channels the thief opened. We gave it channel B's id.
- After this run we changed only what the command prints: the refund hash now has its own line, and a dry run with nothing left says so.

## Repeat it

In a new clone, deploy with `./scripts/run.sh`, stop the demo, and open a channel with `pnpm agent`. Then run `pnpm rescue`, and `pnpm rescue --yes`. The offline tests are in [`test/rescue.test.ts`](../../../test/rescue.test.ts). One of them cuts the run after every step and checks that the next run finishes it.
