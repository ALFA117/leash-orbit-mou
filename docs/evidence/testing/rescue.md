# Agent key stolen: `pnpm rescue` on testnet

On v6, a thief with only the agent's key can call `close_start` on an open channel again and again. Each call starts the refund wait again, also while Pepe is frozen (row 11 of [contracts.md](contracts.md)). `pnpm rescue` is the owner's way out: freeze, remove the agent's rule, close, wait, refund.

On 2026-12-25 (UTC) we ran it on a new deployment made for this test, with its own keys, Stellar config and data folder. None of the project's live accounts was used. We also played the thief, with only the agent's key. This is the first of two runs. The deployment is channel-guard `CCFYYM67ZMTDFKHYCUZNYOYHQOFDSJTROSKEMC5CDGHI74U37MYIQRUV` and Pepe's account `CCOSEM6YF4KWY7SWQHYZVGCFG7CEENLVH4OD2HKAQCPHGZ6FHIIRPM5P`, deployed in [`676e8988…`](https://stellar.expert/explorer/testnet/tx/676e898851efae87712bef1a3cd788d61f89cb91af7ee7af6de5e0ca42e61c9f).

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

## Second run, after a review

A review of this command changed how it works, so we ran it again the same day on another new deployment with its own keys: channel-guard `CDSCCQMIVI7FA63POKQJP4Z2DISWSPOI5Z2VFPOPZT7FUAUJERQIBGGS`, Pepe's account `CDYZHU33KL2GKKROHEWF6Q6HOH3TDEHZIWDC2MG3OOLGA6WH72AWXVHC`. What changed:

- It now finds the thief's channels by itself, in channel-guard's `channel_approved` events.
- A failed request no longer ends the run before the agent's rule is gone: it tries up to 5 times.
- It signs only the exact call it asked for, with the same arguments.
- It says which other rules the account has. If one holds the stolen key too, that is a problem it reports, and it gives up on a channel whose wait keeps starting again. Before, it waited for ever.

This time the provider stayed online, and nobody told the command about the thief's channel.

| UTC | Ledger | Who | What | Transaction |
|---|---|---|---|---|
| 12:43:54 | 6435795 | Pepe | opens `CDV52MJZPLDQKFVQPOSVYORL5F7GYHKKIQZU3SP43KYCZE5CADKF7BQH`, 0.5 USDC, and pays 0.0105 USDC in vouchers | [`8de8d964…`](https://stellar.expert/explorer/testnet/tx/8de8d9646d700ab3f6962fcf4bcbafdf1b0d7abd7d92314d756c8b8d81e5290f) |
| 12:44:04 | 6435797 | thief | opens `CDPWHU3TWNA6IRWQI22J5T7TKYOMYG5DCBEHDAAWFVQ7W53IE4NJJBEC`, 0.3 USDC | [`ebaf84f8…`](https://stellar.expert/explorer/testnet/tx/ebaf84f84f777178091fb7500a7ad02c0be2b397ffc2b0c1ec969621b93da2de) |
|  |  | owner | `pnpm rescue`, with no channel ids: the dry run lists both, 0.8 USDC | nothing sent |
| 12:44:19 | 6435800 | owner | `pnpm rescue --yes` freezes Pepe | [`5d12cf61…`](https://stellar.expert/explorer/testnet/tx/5d12cf61d040e911d57dacfa8039aaa8f8087b16c4eec022cad26ed0b329c9af) |
| 12:44:24 | 6435801 | owner | removes the agent's rule | [`d639e35b…`](https://stellar.expert/explorer/testnet/tx/d639e35b6aaa98fa2b5c6ad9866783286e52217667911467242580c62efaac54) |
| 12:44:29 | 6435802 | owner | starts the close of Pepe's channel | [`de9f5597…`](https://stellar.expert/explorer/testnet/tx/de9f559704cd88422c64a3b8c42e322745f5757e7039e748b23a79b7afdad1d5) |
| 12:44:34 | 6435803 | owner | starts the close of the thief's channel | [`5c0d3fac…`](https://stellar.expert/explorer/testnet/tx/5c0d3fac2df9dd3c8ed2b2528fecceef565bea823bbdc2545427b59a8f122d91) |
| 12:44:39 | 6435804 | provider | cashes 0.0105 USDC, and the same call sends Pepe 0.4895 USDC | [`fc1182fc…`](https://stellar.expert/explorer/testnet/tx/fc1182fca63947e63652240e84b9ca763e8d4c1651766b971d6074c68e1442b3) |
| 12:46:04 | 6435821 | owner | refund of the thief's channel, 0.3 USDC | [`3d20efb0…`](https://stellar.expert/explorer/testnet/tx/3d20efb00c8a8229540a11d872539c2e795180b655bd5e92d6044ec5a265b2c1) |
|  | 6435822 | thief | tries to open a channel | refused: Pepe's account #3000 (no such rule) |

**Result.** Pepe's account held 10 USDC before and 9.9895 after: all of it but the 0.0105 USDC Pepe had paid. During the wait the RPC refused one request ("preflight queue full"), and the command went on. These transactions were read back from Horizon too.

## What this does not show

- The RPC keeps events for some days only (here since ledger 6314852, about 7 days). A channel a thief opened before that must be named by the owner.
- A stolen key on a second rule was tested offline only.
- No command installs a new agent rule after a rescue.

## Repeat it

In a new clone, deploy and start the demo with `./scripts/run.sh`, and in another terminal open a channel with `pnpm agent`. Stop the demo, then run `pnpm rescue`, and `pnpm rescue --yes`. The offline tests are in [`test/rescue.test.ts`](../../../test/rescue.test.ts). One of them cuts the run after every step and checks that the next run finishes it.
