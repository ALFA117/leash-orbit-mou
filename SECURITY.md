# Security policy

Leash Orbit Mou runs on **Stellar testnet only**. It holds no real money and has not been audited. We still want to hear about every problem, because the point of the project is that the leash holds even when the agent's key is stolen.

## Reporting a problem

Please do not describe a vulnerability in a public issue.

1. Use **"Report a vulnerability"** in this repository's *Security* tab, when it is enabled.
2. If it is not, open an issue titled "Security contact" with no details, and we will reply with a private channel.

Please include the contract or file, the commit you tested, the steps, and what you could make Pepe or the provider do. On testnet, a working proof is welcome: a transaction hash says more than a description.

## What counts

The most valuable reports break one of the rules channel-guard enforces:

- Pepe pays a provider the owner did not approve.
- Pepe spends more than the daily budget, in total or for one provider.
- Pepe moves money outside a payment channel, other than a direct payment to an approved merchant up to `max_payment`.
- Pepe locks money for longer than the refund window.
- Pepe opens or funds a channel, or pays anyone, while frozen; or opens or funds a channel with a voucher key the owner did not pin.
- The owner loses control (freeze, limits, providers, merchants).

Also in scope: a provider cashing more than Pepe signed, Pepe losing money when a provider vanishes, and the gateway or demo server accepting requests from other sites.

## Known limits, not vulnerabilities on their own

These are documented in the README under *Honest notes*: the demo loads every key on one machine, the channel factory has an admin, and blocked attacks leave no transaction hash because they fail in simulation.

## Rules

Test only with your own testnet accounts. Never send mainnet funds or mainnet secret keys to any part of this project.
