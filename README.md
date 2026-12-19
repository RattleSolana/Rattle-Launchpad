# Rattle Launchpad

A token launchpad for Solana whose on-chain program is written in
[Rattle](https://github.com/anthropics/rattle) and compiled straight to sBPF
by [rattle-svm](https://github.com/RattleSolana/Rattle-Svm): no Rust
compiler, no LLVM.

Tokens launch on a bonding curve: the price follows x · y = k over virtual
reserves, and every trade pays a fee that is split between the token's
creator and the platform. Every launch is a real SPL token with metadata,
held in ordinary token accounts, that wallets and other programs can use as
they would any other. When a curve sells out, it graduates into a
constant-product pool, also written in Rattle, whose liquidity is locked
for good.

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

**Token metadata.** A launch creates its token's metadata (name, symbol and
URI) through the Token Metadata program, so wallets show more than a mint
address. The metadata is immutable, and its update authority is the curve's
program address, so nobody can change it.

**Graduation.** When every token for sale is sold, the curve sells out: it
records the SOL raised and closes. Anyone may then call `graduate`, which
moves the SOL raised (fees stay behind for their owners) and the pool's
token allotment into a new pool of [`programs/pool.rt`](programs/pool.rt),
then removes the mint's authority, so the supply is fixed for good at the
tokens for sale plus the pool allotment. The page sends it right after the
buy that sells a launch out.

**Price continuity.** The pool's allotment is fixed at launch. With V0
virtual tokens and S for sale, the curve sells out at V1 = V0 − S virtual
tokens, and the pool gets ⌊V1 · S / V0⌋ tokens, which makes its opening
price the curve's closing price, to within rounding. The derivation is at
the top of [`programs/launchpad.rt`](programs/launchpad.rt).

**The pool.** SOL is held as the pool account's own lamports, tokens in an
SPL token vault owned by the pool's program address. Swaps go both ways
with a 0.25% fee that stays in the pool, so x · y never falls. There are no
LP tokens and no withdraw instruction: the liquidity can't be pulled. Only a
mint's own mint authority can create a pool for it, so nobody can open a
pool for a launch's token early and set its price.

**Safety.** Every account is checked for its owner, its type, its signer and
writable flags, and duplicates; accounts can't be initialized twice; all
arithmetic is checked. The token program, system program, mint and mint
authority are checked against their expected ids and program addresses, and
token accounts must belong to SPL Token and hold this launch's mint. The
curve's SOL always covers its rent, reserves and both fee balances, and no
instruction changes what lies beyond that, so SOL sent to a curve unasked
can neither be claimed nor block trading. As with any SPL token, a delegate
an owner approves may sell the delegated tokens.
[`docs/AUDIT.md`](docs/AUDIT.md) lists every invariant with the tests that
check it, the trust model, and the known limitations.

## Live on devnet

* Launchpad program: [`Aaae9YegJgeWkEDgeTiZinYLqcp1TX1e4RQKSt1ZYoiu`](https://explorer.solana.com/address/Aaae9YegJgeWkEDgeTiZinYLqcp1TX1e4RQKSt1ZYoiu?cluster=devnet)
  (98,408 bytes, from [`programs/launchpad.rt`](programs/launchpad.rt);
  deployed in [`21sNpvcS…`](https://explorer.solana.com/tx/21sNpvcSKqqJCGompBwuukyb6kET4coeWaMM4HmwCGRq33ah6VaZpHaWNo2UqhUvRvhbNEo25rPTLqKt5Biuo3hc?cluster=devnet))
* Pool program: [`CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8`](https://explorer.solana.com/address/CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8?cluster=devnet)
  (48,056 bytes, from [`programs/pool.rt`](programs/pool.rt);
  deployed in [`2w7hoNYz…`](https://explorer.solana.com/tx/2w7hoNYzNgdFQudQsii68T7sdjPzidnaHQEBUtak21tBt2avaY1jv6DwjqDuozqVYcnvXcWG6xjqQ1V6CAfX94qa?cluster=devnet))
* Config: [`CC8bRfHxuPmB2xy3r1TLb9GgYqo23hL7FyDAzRDKSMp9`](https://explorer.solana.com/address/CC8bRfHxuPmB2xy3r1TLb9GgYqo23hL7FyDAzRDKSMp9?cluster=devnet): a 0.3% platform fee, creators may charge up to 2%.
* A launched token's mint: [`Hu51XrArtBZwL9Y23WEfAZ3FxyGjjRefh76wkPQC2Q11`](https://explorer.solana.com/address/Hu51XrArtBZwL9Y23WEfAZ3FxyGjjRefh76wkPQC2Q11?cluster=devnet),
  with its metadata at [`CtCKKyNm343s8PrfeE4b4v7zbeRLCXL54tS143p7dMUY`](https://explorer.solana.com/address/CtCKKyNm343s8PrfeE4b4v7zbeRLCXL54tS143p7dMUY?cluster=devnet)
* A graduated token's mint: [`8DsFWfgMsSMaaJL6sU6dvY8ytoFNUyPvKqgCBXc5R9ak`](https://explorer.solana.com/address/8DsFWfgMsSMaaJL6sU6dvY8ytoFNUyPvKqgCBXc5R9ak?cluster=devnet),
  and its pool: [`AxXcCCMnJrTq91BuBAM6UZRCZhfnowoMS4a4GxjwswKm`](https://explorer.solana.com/address/AxXcCCMnJrTq91BuBAM6UZRCZhfnowoMS4a4GxjwswKm?cluster=devnet)

Every instruction, run by [`app/test/devnet.mjs`](app/test/devnet.mjs) and
checked against the app's quotes, the SPL token accounts and the metadata:

| Step | Transaction |
|---|---|
| Create the config | [`1h8ezZ9N…`](https://explorer.solana.com/tx/1h8ezZ9N68taxwsLccPLHFnUQvfedsbCdHXsuZHV7K89NzTuvhjMbZaot7AaKbqU6X8d93arE8QoDPZHceJwt31?cluster=devnet) |
| Launch "Rattle" (RTL): the curve, its SPL mint with the program address as mint authority, and its immutable metadata | [`52QFeg3x…`](https://explorer.solana.com/tx/52QFeg3x6ET9Tjc6cZzvcpuVp7kjHyyQsGkZejpovBtmgvax2UNsFGwgrWMoe9h8QXHkSZgCE6omSoK6soZabE6j?cluster=devnet) |
| Buy for 0.1 SOL: 3,529,253.46 tokens minted to the buyer's token account; 0.0007 SOL to the creator, 0.0003 SOL to the platform | [`4e9D8MQR…`](https://explorer.solana.com/tx/4e9D8MQRvYAderczosA8zEkVi9H8CBQaMWofHQYQWoMcnR4G6myoieogkujRyEXoarhhdSkLLVfRauc4goqbGaqF?cluster=devnet) |
| Send a quarter to a new wallet with SPL Token itself | [`WsREUHS4…`](https://explorer.solana.com/tx/WsREUHS4HFZRxknnjwycUUy3vFTLBhmjHy2NtiZYRtmEND4FV1Z9bj2KYiwEfADUQAC8Lc7yVVoSRr9DXkyGPpL?cluster=devnet) |
| The new wallet sells them back: burned, paid the quoted SOL | [`4R4whUg3…`](https://explorer.solana.com/tx/4R4whUg3ajWhuVktabqenXeZDb9ndUn5amBaQf7hVFScf6Ft6n5biLpaEfVJmonvD3NWwYKDG8Z9CF2fbbYV6tZu?cluster=devnet) |
| Sell half of the rest | [`5F4bTGoG…`](https://explorer.solana.com/tx/5F4bTGoGZyeFJq6fRcwZ6sQH2mFynrepaFRBnWmAAQmmUFPLMsdiVsyzdwLf45rhmcpyN1nRBnLw5EVj5jtMzGe3?cluster=devnet) |
| Creator claims | [`4nfVYrgB…`](https://explorer.solana.com/tx/4nfVYrgBGUN4bJe3dEsTJPeakajnYkji8Q9afSznz3LhbL3zcgzd6adpCEAZRoeesb93veoQTVuSW1zYwzZpkjrT?cluster=devnet) |
| Platform claims | [`5BwtLzHZ…`](https://explorer.solana.com/tx/5BwtLzHZ1V1FhiDfL7H8ePukNLm9YBGWv9F52Ca6rhELLUi2dmuML4EswP5WR1qgQuDKHstyYMQhHoRdB5cBMvqJ?cluster=devnet) |
| Launch with a 20% anti-sniper fee over 150 slots | [`33LxTsVB…`](https://explorer.solana.com/tx/33LxTsVB43BCnRxwX4utkreotugE19BXhMF4APCA6PYiFpfAqvYsg6F2hVEiEeeSKrZKCNtq5XwG7RFyc7g12r3c?cluster=devnet) |
| An early buy pays 20.47%; the creator still gets only 0.7% | [`42UNCe38…`](https://explorer.solana.com/tx/42UNCe38ekKo4uFVusdbgsy5tA9boEktN15srdjbbjpnpDteWsuo4Ldu2VKDoteJBEaCvyaXHkajuEJ1hQmLJZBi?cluster=devnet) |
| Launch a small sale (1% of a billion tokens), so it sells out cheaply | [`58hSfJQW…`](https://explorer.solana.com/tx/58hSfJQWxFHiQa9VWPxoNK4fGXtGPYk9m7Tuyw88uyQaYiYigGgQKAqNNUQduUWWbgHwfJvn5n6Zyjz9uSsCKupQ?cluster=devnet) |
| Buy the rest: sold out, 0.0101 SOL raised | [`57DgnLNt…`](https://explorer.solana.com/tx/57DgnLNt4vZYNbaj9KHJCe7AHqPL6fPnvTh38p1XacucuKvo19dna9334xHXULSRWDBwfpgPpcmRW5rE6B2fyHv6?cluster=devnet) |
| Graduate: 0.010101011 SOL and 9,900,000 tokens into a new pool, the mint authority removed; the pool opens within 9 × 10⁻⁸ of the curve's closing price | [`2KzUytee…`](https://explorer.solana.com/tx/2KzUyteegedTYTjh541g7DM8eHzPZGepYPuRzxF2yaDCQfyyH8sxnAno7fdddP47wjaapqERQ7t8ntfQQXmCYycn?cluster=devnet) |
| Buy from the pool for 0.002 SOL | [`4vtAFAjM…`](https://explorer.solana.com/tx/4vtAFAjMdAfvmyFKfG68ZBdRi9aNcJVVnEkKJQucmwUiFZpTJWwHNoejNMECXgGAoZJi8mWAZL793GJYazdA3wUz?cluster=devnet) |
| Sell half the tokens held into the pool | [`5q3mZJ1p…`](https://explorer.solana.com/tx/5q3mZJ1pt8SHfVEgPDDWyUinxsE7Lsor7cXm83SLNBNwSqhiwsfXve6RKMVE4E6FSNsZJZuet9QoTduWYEAX8yHm?cluster=devnet) |

After each step the script checks that the curve's and the pool's books
balance, that the mint's supply equals the tokens sold (and, once
graduated, the tokens for sale plus the pool allotment), that the vault
holds the pool's token reserve, and that k never fell.

### Earlier versions

The second version (SPL tokens, no metadata or pool; graduation only closed
buys) is still deployed at
[`H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH`](https://explorer.solana.com/address/H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH?cluster=devnet), with config
[`4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg`](https://explorer.solana.com/address/4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg?cluster=devnet). Its source is
[`programs/launchpad.rt` at 4f492e0](https://github.com/RattleSolana/Rattle-Launchpad/blob/4f492e0/programs/launchpad.rt),
with the devnet transactions its README lists there.

#### The first version, without SPL tokens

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

* [`programs/launchpad.rt`](programs/launchpad.rt): the launchpad, in
  Rattle, with its account layouts and instructions documented at the top.
* [`programs/pool.rt`](programs/pool.rt): the pool launches graduate into.
* [`docs/AUDIT.md`](docs/AUDIT.md): every invariant mapped to the tests
  that check it, the trust model and the known limitations.
* [`programs/launchpad_v1.rt`](programs/launchpad_v1.rt): the first
  version, still deployed, kept so its program can be checked against its
  source.
* [`tests/`](tests): compiles both programs with rattle-svm and runs them
  in Solana's VM ([litesvm](https://github.com/LiteSVM/litesvm), mainnet
  features) with the real SPL Token, associated token account and Token
  Metadata programs (the last fetched from devnet by
  [`tests/fetch-fixtures.sh`](tests/fetch-fixtures.sh)), against reference
  models. Eighteen tests: random trading through the anti-sniper window
  matches the model to the lamport and the token, with the books balanced,
  k never falling, and the mint's supply equal to the tokens sold after
  every step; the mint's terms; the metadata's exact name, symbol and URI,
  immutable, and its bounds; bought tokens moved with SPL Token and sold
  back by their new holder; the fee split and both claims; the anti-sniper
  fee's decay; round trips never profit; selling out, charging only what
  the last tokens cost and closing the curve; graduation moving exactly the
  SOL raised and the allotment fixed at launch, at the curve's closing
  price, with the mint authority removed and fees still claimable; no
  graduation before selling out or twice; random pool swaps matching the
  model with k never falling; config updates by the admin alone; every bad
  launch parameter refused, and the extreme allowed ones still exact
  through graduation; stray SOL neither blocking trading nor claimable; and
  attacks refused without changing anything, on the curve, the metadata,
  graduation and the pool (fake programs, accounts and vaults, another
  launch's mint, missing signatures, duplicates, initializing twice,
  opening a pool for someone else's mint, withdrawing liquidity, slippage,
  and more; the full list is in [`docs/AUDIT.md`](docs/AUDIT.md)).
  [`tests/tests/launchpad_v1.rs`](tests/tests/launchpad_v1.rs) keeps the
  first version's nine tests running.
* [`app/`](app): a static web page to launch tokens with metadata, trade
  them on the curve and then in their pool, graduate them and claim fees
  with a browser wallet, and the devnet scripts above.

```console
cd tests && ./fetch-fixtures.sh && cargo test --release   # both programs in Solana's VM
cd app && python3 -m http.server 8080   # the page, with a wallet on devnet
```

## Status

In development, on devnet only; never deployed to mainnet. Not audited:
[`docs/AUDIT.md`](docs/AUDIT.md) is a map for reviewers, not an audit. The
contracts in the source have not yet been checked by Rattle's prover. Both
programs' upgrade authority is a single devnet key; it must become a
multisig (or the programs immutable) before any mainnet use.

### End-to-end test in a browser

[`app/test/e2e.mjs`](app/test/e2e.mjs) drives the page in headless Chrome
against devnet as a person would: connect a wallet, launch a token, buy, sell
and claim the creator's fees, waiting for the page's own confirmations and
failing on any error it shows. The wallet is a stand-in with the same
interface as browser wallets, signing with a local keypair:

```console
cd app && npm install && KEYPAIR=devnet.json npm run e2e
```

## License

Apache-2.0. See [LICENSE](LICENSE).
