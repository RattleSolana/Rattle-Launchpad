# Rattle Launchpad

A token launchpad for Solana whose on-chain program is written in
[Rattle](https://github.com/anthropics/rattle) and compiled straight to sBPF
by [rattle-svm](https://github.com/RattleSolana/Rattle-Svm): no Rust
compiler, no LLVM.

Tokens launch on a bonding curve: the price follows x · y = k over virtual
reserves, and every trade pays a fee that is split between the token's
creator and the platform.

## Design

**Platform config.** One account, set by the platform's admin: the fee
recipient, the platform's fee (default 0.3%), and the most a creator may
charge. Changes apply to new launches only; each launch keeps the terms it
started with.

**Launches.** Each token picks its own curve within safe bounds: virtual SOL
and token reserves, the tokens for sale, and its creator fee (default 0.7%).

**Creator rewards.** Every trade's fee is split: the creator's share and the
platform's share accrue separately in the curve, and each side claims its own.

**Anti-sniper fee.** A launch can add a fee that starts high and falls to
zero over its first slots, so bots buying in the opening block pay for it.
It goes to the platform, so a creator gains nothing by sniping their own
token.

**Graduation.** When every token for sale is sold, the curve closes to buys
and records the SOL raised. Holders can still sell, so nothing is ever
stuck. Moving the liquidity into an AMM pool comes next.

**Safety.** Every account is checked for its owner, its type, its signer and
writable flags, and duplicates; accounts can't be initialized twice; all
arithmetic is checked; and after every trade the curve's SOL must equal its
rent plus its reserves plus both fee balances.

## Status

In development, on devnet. Not audited. Tokens are balances held by the
program, not SPL tokens yet; that, and migration, need cross-program calls in
rattle-svm. The contracts in the source have not yet been checked by Rattle's
prover.

## License

Apache-2.0. See [LICENSE](LICENSE).
