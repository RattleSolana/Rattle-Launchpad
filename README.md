# Rattle Launchpad

A token launchpad for Solana whose on-chain program is written in
[Rattle](https://github.com/anthropics/rattle) and compiled straight to sBPF
by [rattle-svm](https://github.com/RattleSolana/Rattle-Svm): no Rust
compiler, no LLVM.

Tokens launch on a bonding curve: the price follows x · y = k over virtual
reserves, and every trade pays a fee that is split between the token's
creator and the platform. Every launch is a real SPL token, held in
ordinary token accounts, that wallets and other programs can use as they
would any other.

## Design

**Platform config.** One account, set by the platform's admin: the fee
recipient, the platform's fee (default 0.3%), and the most a creator may
charge. Changes apply to new launches only; each launch keeps the terms it
started with.

**Launches.** Each token picks its own curve within safe bounds: virtual SOL
and token reserves, the tokens for sale, and its creator fee (default 0.7%).

**Real SPL tokens.** A launch creates its own SPL Token mint (6 decimals) at
the program address for ("mint", curve). Its mint authority is the program
address for ("authority", curve), which only this program can sign for, and
it has no freeze authority. A buy takes the buyer's SOL with a system-program
transfer and mints the tokens into the buyer's associated token account; a
sell burns the tokens from the seller's token account, signed by the seller,
and pays out SOL. So the mint's supply is always exactly the tokens sold.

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
arithmetic is checked. The token program, system program, mint and mint
authority are checked against their expected ids and program addresses, and
token accounts must belong to SPL Token and hold this launch's mint. The
curve's SOL always covers its rent, reserves and both fee balances, and no
instruction changes what lies beyond that, so SOL sent to a curve unasked
can neither be claimed nor block trading. As with any SPL token, a delegate
an owner approves may sell the delegated tokens.

## Live on devnet

* Program: [`H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH`](https://explorer.solana.com/address/H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH?cluster=devnet)
  (76,672 bytes, from [`programs/launchpad.rt`](programs/launchpad.rt);
  deployed in [`3nDzG8wT…`](https://explorer.solana.com/tx/3nDzG8wTi9N1442NTq9eFttkXK2haxJ4DWEm2rN7DXNUzdbrZzX3eeHtTa9qntnnbxGVQSogRp4qsHhrfUAC3bkd?cluster=devnet))
* Config: [`4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg`](https://explorer.solana.com/address/4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg?cluster=devnet):
  a 0.3% platform fee, creators may charge up to 2%.
* A launched token's mint: [`9TX5vr6R9XztySUAvickcyh2bhMZv4eph8qmQ79dWF3K`](https://explorer.solana.com/address/9TX5vr6R9XztySUAvickcyh2bhMZv4eph8qmQ79dWF3K?cluster=devnet)

Every instruction, run by [`app/test/devnet.mjs`](app/test/devnet.mjs) and
checked against the app's quotes and the SPL token accounts:

| Step | Transaction |
|---|---|
| Create the config | [`5jV35v9a…`](https://explorer.solana.com/tx/5jV35v9a1nPtVB1LDZmKEtEz3tPKueJ3E5NwSY7wXgKAfCniW6aYKhSSm2EbUgTmSx3oduWDa5N5vvzm3ZgEg4Us?cluster=devnet) |
| Launch "Rattle": the curve, and its SPL mint with the program address as mint authority | [`4bstwAPD…`](https://explorer.solana.com/tx/4bstwAPDZ9HGsmENKrzuULP1Rw7kaotvfW1C6Y4FNroZjWygQzdPvRs41egcoJt7w21PTE5iViTG2Hb8K6pdxuKq?cluster=devnet) |
| Buy for 0.5 SOL: 17,417,117.56 tokens minted to the buyer's token account; 0.0035 SOL to the creator, 0.0015 SOL to the platform | [`2gGLpdvF…`](https://explorer.solana.com/tx/2gGLpdvFLpmsS5mWCAJ9fbp8NW6AvreDaNetY4GawaUo8S9whVVWMVKby3mL3Eg3ZNabNQYzeHh7CwxtsxfB5wpE?cluster=devnet) |
| Send a quarter to a new wallet with SPL Token itself | [`2MAHnKD9…`](https://explorer.solana.com/tx/2MAHnKD9FamanDpq5VV9fucYj23ZakLTy3GSS3gKmK9mKid2cWMDKeg1BLeBEqkxpmaRAz7ZiXSYCUbhdbUdvfyR?cluster=devnet) |
| The new wallet sells them back: burned, paid the quoted SOL | [`39fhQVPX…`](https://explorer.solana.com/tx/39fhQVPX3ahpjtDRewxy7GFZm7gwfKsuwevePY8H5QPPoHQjutUVLECYvaEWw7BjfpJJnFENPURoVfTqFgce4ikR?cluster=devnet) |
| Sell half of the rest | [`24wrSfDG…`](https://explorer.solana.com/tx/24wrSfDGUjZhzoxZTFvGCaoLbDxM8kZVxn2WgjPMSNqoJPhYRCFAGNtuRT4kcapQXSa6VzdNTmutJHqkJdNummAC?cluster=devnet) |
| Creator claims | [`2yKZxv9x…`](https://explorer.solana.com/tx/2yKZxv9xxiZ95gh9wTatfBepVsxKKRJ1GMZHk915VdWb7J5RhQUL7W969dLBfji2mKUzFgD44gMWnCEfn94gPjNZ?cluster=devnet) |
| Platform claims | [`4iHk3bhC…`](https://explorer.solana.com/tx/4iHk3bhCut9TxGn2vgYNF9EzPvSohvzGWcMoxZJNQcwxMP32G7CqFNHw4C14Fg9WCQuQksAjkZ9xgZ6jaMkGbQdC?cluster=devnet) |
| Launch with a 20% anti-sniper fee over 150 slots | [`437d6xQ2…`](https://explorer.solana.com/tx/437d6xQ28suc7zJQxQMEMfWygYij9HojTSCWegNM5TYFTyymPDpSJEuEksASiK6vJn46vNcrb24C9iDKjss21bLi?cluster=devnet) |
| An early buy pays 20.6%; the creator still gets only 0.7% | [`3WtWWnEi…`](https://explorer.solana.com/tx/3WtWWnEioHcQ7gagfnJtPu5e5N3U7ZMdMFqpbZgBUuE815XidvcJB22SkSXZHS9RKMbbPfxjjcqtmfDyCRkcKbNd?cluster=devnet) |

After each step the script checks that the curve's books balance and that
the mint's supply equals the tokens sold.

### The first version, without SPL tokens

Still deployed, from [`programs/launchpad_v1.rt`](programs/launchpad_v1.rt):
token balances were records kept by the program, and buys paid by a SOL
deposit checked in the same transaction.

* Program: [`GXtVJ9CzVojhKpSB62B769VNFcbyxSyEp6gXbKrPoQc7`](https://explorer.solana.com/address/GXtVJ9CzVojhKpSB62B769VNFcbyxSyEp6gXbKrPoQc7?cluster=devnet)
* Config: [`CnSA1dHQToL4vCEwwc8n8RYVfJCP6SuY8geMBxZDiNhW`](https://explorer.solana.com/address/CnSA1dHQToL4vCEwwc8n8RYVfJCP6SuY8geMBxZDiNhW?cluster=devnet):
  a 0.3% platform fee, creators may charge up to 2%.

Every instruction, run by [`app/test/devnet_v1.mjs`](app/test/devnet_v1.mjs) and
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
* [`programs/launchpad_v1.rt`](programs/launchpad_v1.rt): the first
  version, still deployed, kept so its program can be checked against its
  source.
* [`tests/`](tests): compiles the program with rattle-svm and runs it in
  Solana's VM ([litesvm](https://github.com/LiteSVM/litesvm), mainnet
  features) with the real SPL Token and associated token account programs,
  against a reference model. Eleven tests: random trading through the
  anti-sniper window matches the model to the lamport and the token, with
  the books balanced, k never falling, and the mint's supply equal to the
  tokens sold after every step; the mint's terms (program-address authority,
  no freeze authority, 6 decimals); bought tokens moved with SPL Token and
  sold back by their new holder; the fee split and both claims; the
  anti-sniper fee's decay, slot by slot; round trips never profit;
  graduation, charging only what the last tokens cost, with buys closed and
  sells open; config updates by the admin alone, with launches keeping their
  terms; every bad launch parameter refused, and the extreme allowed ones
  still exact; stray SOL neither blocking trades nor claimable; and attacks
  refused without changing anything: burning someone else's tokens, missing
  signatures, another launch's mint or token account, a fake token account,
  fake token and system programs, a mint authority that isn't the program
  address, launching with the attacker's own mint or as mint authority, a
  buyer without the SOL, fake curves and configs, one account type posing as
  another, duplicate accounts, initializing twice, launching into someone
  else's account, a second config, a fake fee recipient, either side claiming
  the other's fees, selling what isn't held, slippage, and bad instruction
  data. [`tests/tests/launchpad_v1.rs`](tests/tests/launchpad_v1.rs) keeps
  the first version's nine tests running.
* [`app/`](app): a static web page to launch tokens, trade them and claim
  fees with a browser wallet, showing balances from your SPL token account,
  and the devnet scripts above.

```console
cd tests && cargo test --release        # the program in Solana's VM
cd app && python3 -m http.server 8080   # the page, with a wallet on devnet
```

## Status

In development, on devnet. Not audited. The contracts in the source have
not yet been checked by Rattle's prover. Next: token metadata (name, symbol
and image through the metadata program, so wallets show more than the mint
address), and moving a graduated curve's liquidity into an AMM pool.

## License

Apache-2.0. See [LICENSE](LICENSE).
