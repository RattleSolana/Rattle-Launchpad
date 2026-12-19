# Rattle Launchpad

Token launches on bonding curves, as a Solana program written in
[Rattle](https://github.com/anthropics/rattle) and compiled straight to sBPF v3
by [rattle-svm](https://github.com/RattleSolana/Rattle-Svm): no Rust compiler,
no LLVM.

## Design

* **Bonding curves.** Price follows a constant product over virtual
  reserves, x · y = k. Each launch chooses its virtual SOL, virtual tokens and
  supply for sale, within bounds the program enforces.
* **Creator rewards.** Each launch sets a creator fee (up to the platform's
  cap) on every buy and sell; the creator claims it at any time.
* **Platform fee.** A global config sets the platform's fee and its
  recipient. A launch keeps the fee it started with.
* **Anti-sniper fee.** A launch can add a fee that starts high and falls
  linearly to zero over its first slots, so the opening buys aren't cheap for
  bots. It goes to the platform, so a creator gains nothing by sniping their
  own launch.
* **Graduation.** When the last token for sale is bought, the curve
  graduates: buys stop, the SOL raised is recorded, and sells stay open so no
  one is locked in. Migrating the liquidity to an AMM pool needs
  cross-program calls, which rattle-svm doesn't support yet.

## Status

Under construction, on devnet only. Not audited. Tokens are balances held by
the program, not SPL tokens yet. The contracts in the source are written for
Rattle's prover but haven't been machine-checked.

## License

Apache-2.0. See [LICENSE](LICENSE).
