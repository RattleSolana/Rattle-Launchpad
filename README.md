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

## Live on devnet

* Program: [`GXtVJ9CzVojhKpSB62B769VNFcbyxSyEp6gXbKrPoQc7`](https://explorer.solana.com/address/GXtVJ9CzVojhKpSB62B769VNFcbyxSyEp6gXbKrPoQc7?cluster=devnet)
* Config: [`CnSA1dHQToL4vCEwwc8n8RYVfJCP6SuY8geMBxZDiNhW`](https://explorer.solana.com/address/CnSA1dHQToL4vCEwwc8n8RYVfJCP6SuY8geMBxZDiNhW?cluster=devnet):
  a 0.3% platform fee, creators may charge up to 2%.

Every instruction, run by [`app/test/devnet.mjs`](app/test/devnet.mjs) and
checked against the app's quotes:

| Step | Transaction |
|---|---|
| Create the config | [`2WCoFk94…`](https://explorer.solana.com/tx/2WCoFk94WqCB2iuNrzMkcufTC4TWpfVQcqm4sj8q1nyZV33fBk8yrQ4eEnJtDK9XQyTzc8TJPVPYZR6zYDRVjnSt?cluster=devnet) |
| Launch "Rattle", 0.7% creator fee | [`4Rw3Lp3B…`](https://explorer.solana.com/tx/4Rw3Lp3B2GLfnmZW1CoKRiq7iqhoLP7SBH812x8P2kipa8W3X1ZoEJD9jxSXZTy7tnZJJVApuzDt7syWAfUSoHhU?cluster=devnet) |
| Buy for 0.5 SOL: 0.0035 SOL to the creator, 0.0015 SOL to the platform | [`4weduvJq…`](https://explorer.solana.com/tx/4weduvJqvjDANiVrDGi84NYifabJDqCYzjup6YJBtuCik3xvee9fnG2Bn1BEBw5KJsaE8rUZA843o55efFVfEp9n?cluster=devnet) |
| Sell half | [`2PyLFAw4…`](https://explorer.solana.com/tx/2PyLFAw46myoY39h2bRMmkJ7CsRKw3917zDZefvzDmzTSWpJoCysn7dQgiusxmUQCkFWEj2g71HUs9ubst4e9UTe?cluster=devnet) |
| Creator claims | [`5qac6eFT…`](https://explorer.solana.com/tx/5qac6eFTTPPLPdKDWjFQPcKuPH1QfhwW3KGpPqzPqAZHjh8jKCTzxRzPf3qTpRPrWfzMQorZC4G5x7khk7weacDo?cluster=devnet) |
| Platform claims | [`2C4yvz5s…`](https://explorer.solana.com/tx/2C4yvz5s4a8EPrYmbgMSXFbmYGUDA7SE8DTeBZkiwucWHpVBhEabzWrkd3Nu6SrYqpMrKZvowsXxk1K3BBqXv5pf?cluster=devnet) |
| Launch with a 20% anti-sniper fee over 150 slots | [`4oCdLNew…`](https://explorer.solana.com/tx/4oCdLNewNK5EFgtKCo8s2YZgRzYZbqprWNuwyHG7kQrKVFRxuu1bodUCU5Xv7byBwtrmduYLaLL1yoe713wSCwgC?cluster=devnet) |
| An early buy pays 20.47%; the creator still gets only 0.7% | [`46EDagfk…`](https://explorer.solana.com/tx/46EDagfkJpuiYzDhCZ22RK1Cocux7kGficnuoQ1nyobTYWFXEe5ZZoBoFyKb4kFKvdcYUxr1pXwa2jzSywLXjth3?cluster=devnet) |

## In the repository

* [`programs/launchpad.rt`](programs/launchpad.rt): the program, in Rattle,
  with its account layouts and instructions documented at the top.
* [`tests/`](tests): compiles the program with rattle-svm and runs it in
  Solana's VM ([litesvm](https://github.com/LiteSVM/litesvm), mainnet
  features) against a reference model. Nine tests: random trading through the
  anti-sniper window matches the model to the lamport, with the books
  balanced and k never falling after every step; the fee split and both
  claims; the anti-sniper fee's decay, slot by slot; round trips never
  profit; graduation, with its refund, closed buys and open sells; config
  updates by the admin alone, with launches keeping their terms; every bad
  launch parameter refused, and the extreme allowed ones still exact; and
  attacks refused without changing anything: selling someone else's tokens,
  missing signatures, positions from another curve, fake curves and configs,
  one account type posing as another, duplicate accounts, initializing
  twice, launching into someone else's account, a second config, a fake fee
  recipient, either side claiming the other's fees, buying without paying,
  selling what isn't held, selling or claiming with SOL pending, slippage,
  and bad instruction data.
* [`app/`](app): a static web page to launch tokens, trade them and claim
  fees with a browser wallet, and the devnet script above.

```console
cd tests && cargo test --release        # the program in Solana's VM
cd app && python3 -m http.server 8080   # the page, with a wallet on devnet
```

## Status

In development, on devnet. Not audited. Tokens are balances held by the
program, not SPL tokens yet; that, and migration, need cross-program calls in
rattle-svm. The contracts in the source have not yet been checked by Rattle's
prover.

## License

Apache-2.0. See [LICENSE](LICENSE).
