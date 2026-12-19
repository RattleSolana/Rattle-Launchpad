# Rattle Launchpad

A token launchpad for Solana whose on-chain program is written in
[Rattle](https://github.com/anthropics/rattle) and compiled straight to sBPF
by [rattlec](https://github.com/RattleSolana/rattlec): no Rust
compiler, no LLVM.

Tokens launch on a bonding curve: the price follows x · y = k over virtual
reserves, and every trade pays a fee that is split between the token's
creator and the platform. Every launch is a real SPL token with metadata,
held in ordinary token accounts, that wallets and other programs can use as
they would any other. When a curve sells out, it graduates into a
constant-product pool, also written in Rattle, whose liquidity is locked
for good.

## v3 (in development, devnet)

A second generation, in [`programs/v3/`](programs/v3), specified in
[`docs/SPEC-v3.md`](docs/SPEC-v3.md) and built with rattlec v0.4.0
(`f8f0eee`; the programs deployed on devnet now were built with its
earlier commit `3805811`, which the page's "Verify this program" uses for
launches recorded before the move). v2 below stays deployed and
unchanged.

* **Platform configs.** Any platform creates its own configs (a program
  address per platform and id), fixed once made: the quote token (SOL, as
  wrapped SOL, or any SPL Token mint such as USDC), fee recipient, a curve
  of up to 16 segments, token decimals (6 to 9), a fixed total supply with
  the leftover returned to a receiver, the metadata policy (immutable,
  creator or platform can update), creator vesting and how graduation's
  liquidity is split.
* **Curve.** Piecewise constant product on virtual reserves, one per
  segment. The quote reserve is a function of tokens sold, computed in u128
  and rounded in the curve's favour, so no sequence of trades gains from
  rounding.
* **Fees.** A base fee that is fixed or falls linearly or exponentially from
  launch (anti-sniper), plus an optional volatility fee; split between the
  creator (claimable any time), a referrer named by the trade, and the
  platform.
* **Trading.** Buy and sell, exact in and exact out, with slippage limits.
* **Fees in both tokens.** A config option: buys pay their fee in the tokens
  bought, sells in the quote, so creator and platform fees accrue in both
  tokens, each claimable any time, before or after graduation.
  The launch mints the whole supply and removes the mint authority; the
  creator's first buy can go in the same transaction.
* **Graduation.** At the raise threshold, into Pool v3 at no less than the
  curve's closing price, with an optional migration fee; the liquidity is
  locked forever in two positions (creator and platform, split by the
  config) that keep earning the pool's fees. Creator vesting unlocks
  linearly after graduation.
* **Proof badge.** Each launch records the git commit its program was built
  from. The [v3 page](app/v3.html) rebuilds the programs from that commit in
  the browser, with rattlec compiled to WebAssembly, and compares the
  bytes with the deployed programs.
* **The page.** [`app/v3.html`](app/v3.html): a launch wizard that draws the
  config's price curve (segments, graduation, and where your first buy lands)
  as you fill it in; a token page with price, market cap, holders, the curve
  or the trades read from the program's own log, and the verified badge; the
  pool, with its price, liquidity and every locked position's share and
  claimable fees; and a creator dashboard of your launches, with rewards,
  locked liquidity fees and the vesting timeline, each claimable in a click.
* **Platform console.** The page's Platform tab, for a platform's wallet:
  its configs and their terms; each config's launches with what they
  raised, their trade volume (counted from the trades on request) and the
  platform fees owed, claimable from there; the referrer allow-list, listed,
  added to and revoked; and a form for a new config that checks every rule
  the program checks and draws the price curve and fee schedule as it is
  filled in. `?partner=<wallet>` shows any platform's console, read only.
* **Holder rewards (live on devnet, after an independent review and its
  fixes, H-1..H-5 in [`docs/AUDIT.md`](docs/AUDIT.md)).** A config can give holders a share of every curve trading fee,
  up to 50%. Holders opt in by staking the launched token. The curve keeps
  one running total, the rewards earned per staked token, so no
  instruction ever loops over holders, and each staker claims their share
  in the quote at any time.
  * A stake earns only from 2 slots after it (about a second), once its
    owner claims, stakes or unstakes again: a stake, a large buy and a
    claim in one transaction or bundle earn nothing from that buy. The
    page offers "Start earning" when the wait is over.
  * No share is taken while less than 0.1% of the sale is staked and
    earning, so no pot waits for whoever stakes first, and a trader can't
    stake a sliver to get their own fee back. A staker does earn the
    holders' share of their own trades too, in proportion to their stake;
    a platform that doesn't want that sets no holders' share.
  * A stake is locked for 150 slots (about a minute), so nobody can stake
    just around one large trade.
  * Rewards come from curve trades until graduation; after it, pool fees
    go to liquidity as before.
  * The token page shows what is staked, your stake and rewards, the lock
    counting down, and an estimate of the yearly return from recent trades,
    labelled as an estimate: past volume, not a promise.
  * Specified in [`docs/SPEC-v3.md`](docs/SPEC-v3.md) (Holder rewards), and
    tested against the model step for step and against substituted
    accounts in the VM; each review finding has a test that failed before
    its fix.

On devnet:

* Launchpad v3: [`GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz`](https://explorer.solana.com/address/GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz?cluster=devnet)
  (140,528 bytes, commit `76564a4`: holder rewards with the review's fixes, fees in both tokens, the source sha256, the referrer allow-list; upgraded in place in
  [`34tGaJ3n…`](https://explorer.solana.com/tx/34tGaJ3nWuqCV5hpKQgWMh39PLXdeuuRKVA9dQicbMKjEdsMR8XRZgeCP1WvqrFzcZUTLJhMsqQHpjnPiammok4d?cluster=devnet))
* Pool v3: [`9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg`](https://explorer.solana.com/address/9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg?cluster=devnet)
  (109,888 bytes, commit `76564a4`: LP tokens, with the third and fourth reviews' fixes (a swap takes the LP state as a ninth account on both sides of `enable_lp`); upgraded in place in
  [`KT6AWLip…`](https://explorer.solana.com/tx/KT6AWLipn4jFzy6t5LytHE4ZCTZJ8LK7QTavJBp9AWfon3ZVhvvA8SobhXjadQGegwQ2eLYswtVv9cZVqGQSdrm?cluster=devnet))
* A test USDC-like token, [`9T3FkVQtuDYoQPfc1dHTYjxV48NoAGvhQFt2sBbVRRQ5`](https://explorer.solana.com/address/9T3FkVQtuDYoQPfc1dHTYjxV48NoAGvhQFt2sBbVRRQ5?cluster=devnet), and a config priced in
  it, [`8gVVa8YytPCTnNDxHQ8zZ8Lh2A614JaspfZnhK8CN6P3`](https://explorer.solana.com/address/8gVVa8YytPCTnNDxHQ8zZ8Lh2A614JaspfZnhK8CN6P3?cluster=devnet).
* An end-to-end run, every trade checked against the model at the slot it
  landed in: [launch with first buy](https://explorer.solana.com/tx/244zWELpBW5mbdEB8TYTGbAfoCb1YteLwPAVkhL7Lfo9U6tieeCxjNzLHBxqoWgqRBK7uqp5TazqJwoGD2wTyWGj?cluster=devnet), [buy exact in with a referrer](https://explorer.solana.com/tx/5UHmpfH3QX1UvPYNvB1ogdk7FKDXtskREMCzzxy9JeXLbgE7JfwCEnRd6ppVMired7CFrUF2ZciZLiLKn3FLi8HG?cluster=devnet), [buy exact out](https://explorer.solana.com/tx/5bBweBgsH7VKGZoktEt2x4jVZFmRsheuu4LnQHqUByvD7Nfo7V7J3HaF9zjTT1Q8uiCf7N4VtUnjpdS2Tv924sUX?cluster=devnet), [sell exact in](https://explorer.solana.com/tx/3nMYUNxZspNFPbSnqxju9oth3Hhyreaq25VeZKjbqoGEfTaCYrR9oHqWSez7JwnuzLyT5RF9pRoWxccDmwtK8w9F?cluster=devnet), [sell exact out](https://explorer.solana.com/tx/3izVPe2toVVuQrhG7QsjyB1tNFcBYVFsDfzdfweaYKnTPhiSQQGL7XUPb7V3wR3kbyeNunzBKsed4xJVPErGp5L4?cluster=devnet), [creator rewards](https://explorer.solana.com/tx/vqPJTSmxBMhqWCfudTFjnCCEHZdBGHHemJEz9xMKqgPa3rGJCjNtzQ5AMF4nhNRqqcDMygzEMkUJ9j1HYcJxQj3?cluster=devnet), [graduation](https://explorer.solana.com/tx/3pzFteCzZTfHxfAGxHFdCNAUFMMsqXgnKUCwhQbtVLRjfxCCvAiTFj3Jow8B6TyzPmeBzuk3oGcMcEf6ezY88qjM?cluster=devnet), [pool swap](https://explorer.solana.com/tx/3zZy7K9P51W4cbVDduT9KfNeuiLszk41u2GbJp1yYhacNg8JUtMvhtGSxLBBQ1vALFx2pqvQ1Ujs9V3bZmcpUjTx?cluster=devnet), [locked-LP fees](https://explorer.solana.com/tx/2j6ZFdsTbbu4xyeFDJDmgcTZjpuoM7GM4wYXJRRvAcC4CxunJ7Nh6rKmsMXQGywC6CLahZj6urUnxXAaCc2TSurr?cluster=devnet), [vesting](https://explorer.solana.com/tx/46Wk8vUbt1G9424nYF3xEXfFPmgefZsjxXycGrQdGDBUFaD83J3tHEa6ZavPbqLZiGHY37UTYougNtWQCQRbt5Ek?cluster=devnet).

* A config quoted in native SOL, [`6dcFw6bEUpdmHSfXW6UPBpXazSGieAummHhbhwCJ5aoQ`](https://explorer.solana.com/address/6dcFw6bEUpdmHSfXW6UPBpXazSGieAummHhbhwCJ5aoQ?cluster=devnet)
  (a 0.0187 SOL raise, exponential fees), and a run through it where the wallet
  only ever holds SOL, each transaction wrapping what it spends and unwrapping
  what it gets, and every step checked against the model: [launch with first buy](https://explorer.solana.com/tx/5YtM8PpyunZ8HS2zrmweMiA6T4VMkQWFjRxhu5TjmUbBWZvTauKy1jspdTQA31LQdeWLPMfD7BZKkMgMGCEcPYtZ?cluster=devnet), [buy exact in with a referrer](https://explorer.solana.com/tx/31qMLXmdieSbCQ1t2jt55xeqmgbd3mjBT793fn3eMe9P2ZGQ3nQKeLmTjdeZvpi3EXkxeECbkmVjKxxh7oLgFLnh?cluster=devnet), [buy exact out](https://explorer.solana.com/tx/5wRd7i8r4AacfuGwUH16yeBRCWKytJFPfbhM8ZnuDiXPDduMT38ko8jdutrERC2Mc58SBGK5XDVqZmjmPHoa6Fif?cluster=devnet), [sell exact in](https://explorer.solana.com/tx/3atkVVG69LVkv2FfPXgNzT476c4wzyz3KqezRKGcnqQSVzrAW8xD92gR4QJEpmyx5xf6QX1PLEcwVDPRpRhXVN6u?cluster=devnet), [sell exact out](https://explorer.solana.com/tx/4rMpk5vsBqHLbvpaDyRxX4y5ozjSWfG5n2KxoZndJvMMTt4sjEcjn3n1CxSFfBdGqfCGuj77ifPBSQsPgm3e9eC9?cluster=devnet), [creator rewards](https://explorer.solana.com/tx/5JapVB9ySHhHsYDeU65NBZ4WgygQXcVr1RyFfSFfXmfu3iivFy4BNp9scZEVdvXCvkWwYxvThFnAMkAgtNRxsirk?cluster=devnet), [graduation](https://explorer.solana.com/tx/2RGFaoP6cMKCrPySDSKhitH18k2RYnUxPgEfN5CN69Y8sAU4vmAW78t1wjAEbKSdkyJPQazrerexXcJdqA7RBNe?cluster=devnet), [pool swap](https://explorer.solana.com/tx/3UgqNgMgfGs5iaBawWVA4H8fN5tG6espU422VrKv43oWs3WGmvjULDzhUsb6LrDdRgSNSFePpRBLHDyAugAGBydd?cluster=devnet), [add liquidity](https://explorer.solana.com/tx/4c4K1hxLAoK2vGTykRAzSCrEzwmRcEpN6ZJkGmubWtpMcy9C6H6ZQ1s2FngK1ctL6Qs5Hrrfa7iywAbcZ2Pp8oRW?cluster=devnet), [locked-LP fees](https://explorer.solana.com/tx/2AF6RDXDPa9v6ZWgabXZ7Dk9u9VEH6BV371JxfBfDajLsi8gojBspFj7CNhetCeZbY8MU3BoDSX7jwXmHKE3csHo?cluster=devnet).

* A config with fees in both tokens, [`DSQXdqVMkiVtCXVmp7Ne1yWQkvonypE6DUrDiFbmSBYj`](https://explorer.solana.com/address/DSQXdqVMkiVtCXVmp7Ne1yWQkvonypE6DUrDiFbmSBYj?cluster=devnet),
  and a run through it, each step checked against the model: [a buy paying its fee in tokens, with a referrer](https://explorer.solana.com/tx/24XryfY7M3rkUGJAjSCBzTHvbrFbnEUXXQco55wknK2bsp5timrUVcV1c4r3Fw6bV319GLoLkUwVYLYMeMPKP7ds?cluster=devnet), [buy exact out](https://explorer.solana.com/tx/2kFUw8ZeM1JmqXGKzJdKLav7bz7nrrvCmV8jTkqc5fpYFh241JHUdqfyvtqtvf4Qgp5YRhGqX9n75TidpnCX2BgZ?cluster=devnet), [a sell paying in USDC](https://explorer.solana.com/tx/4sTNh9ARASbWNrDWHda63Mq7b8dJtmMWdPYGkjCxj3mU8xPvSAjqnFL653FeqpGBYJTTjkETPeTwkKrhEbsqE3GH?cluster=devnet), [creator fees in USDC](https://explorer.solana.com/tx/3LCbMusrp4H14fy9qSaohcLTXAyPtoXcW8BE7H6WXuECJEkrdLuAhXzmuM61wSMETJRH9fTnRV5GRg6a4ZoAjRZ4?cluster=devnet), [creator fees in tokens](https://explorer.solana.com/tx/fES1YrDUDuYffhbcjN3Qz74L46FDc9LkS7QdSwnHfAc72Y4xEirdQyDBT6XqhpkMEBXTGT2ovQeZFZHhE1HW2AK?cluster=devnet), [graduation](https://explorer.solana.com/tx/3LFa4hEf4TYzmVaWmyCX6icB7C7wAGCf9uYURJp1Fp83goDxvD1Csb3g7KUp9eXN5j77iysPvtKj2NZSjNwKqYv5?cluster=devnet), [base fees claimed after graduation](https://explorer.solana.com/tx/5PbTsienZ4Muo6Q1rbuTqdf1r4scMh3fmpTA862faBsxEiPzS189aXPGe8pqwHhoAXgzTsdxgfZoDNwqdHnwtLki?cluster=devnet).
* LP tokens on the fees-in-both-tokens pool (LP mint [`6ePYyiG8…`](https://explorer.solana.com/address/6ePYyiG85oam3egZpozLEfL2kiW397VnXcBAkU27KdgD?cluster=devnet)), each step checked against the model: [LP enabled](https://explorer.solana.com/tx/4yvCfLSopBNkbhGk3bqFHjTXwSxNx9BnmpvPWzcm5RtabGVBkmZuVJSFx3UV1dZQmCSh19gypyFN3V7CLsNVdh54?cluster=devnet), [liquidity added for LP](https://explorer.solana.com/tx/2k3p26BWfxWzbkC2jqCDuRWFQhvdCWouxzGix6WC8BnkRudp2anTgD8tSVChwry4ekCPuEvotQwUqM3dVCcYWSeB?cluster=devnet), [staked](https://explorer.solana.com/tx/RrZtUjkjTvqE41u4iv3aiviwbU86dmvK2bnb9JSp3X2KnERBpCbgF5c3hk6or4iSTmSHfpts4FdcBxdVwq2ZfYX?cluster=devnet), [staked fees claimed](https://explorer.solana.com/tx/5frHmYv5EX8MSLtiScZFsNzpPYNMJcXG5G9QqVd7uRet6FfTSY6fEBpWXr2D8zkrLJY3k6FQP9NywEVupDCR1XDr?cluster=devnet), [unstaked](https://explorer.solana.com/tx/3U8MC8UKXrEFJcgXMR2YKXvKx24TcJiE7fNrSKYkjUWaeWAgLETFEurqCtgeUSRU6uSx2kcWExeq7adJ2Hxq8wBs?cluster=devnet), [burned for its share](https://explorer.solana.com/tx/3gY89fbikgaNqDKX9jTsuEBwMWVE1Lyv8SFZ2tz8FBSM2khWYxXfFXkZzaMJcaZVnfR9jYxNryAshznmLy9GXJVe?cluster=devnet), [locked LP's fees claimed](https://explorer.solana.com/tx/35cEtAsYc3Fxx6DmuboUcpSWAB8VUGnTqEvq7nzEKd4FLq453WuZdtAgBSZaC3vhoN268rNYZfNBE1AXTjWSXL9?cluster=devnet) (`npm run devnet:v3:lp`).
* Demo launches with images, seeded by `npm run seed:v3`: [Desert Bloom](https://explorer.solana.com/address/AM5Kk8neRMxhSHk32Ep9BMgJWLR6LTGDvKHguvQhiGsm?cluster=devnet), [Copper Kite](https://explorer.solana.com/address/GpYTg8FAQBU2hjBCdkcDvubq6jnZL1qTP77R67B4igYD?cluster=devnet), [Night Owl](https://explorer.solana.com/address/DYJhFrUXyshivTES6zCYssMLCG2NwgkoHTRP1jFykGFL?cluster=devnet). The page hides the test scripts' launches unless asked.

```console
cd tests && ./fetch-fixtures.sh && cargo test --release   # v2 and v3: model and VM tests
cd tests && cargo run --release --example build           # target/deploy/{launchpad,pool}-v3.so
cd app && KEYPAIR=devnet.json npm run devnet:v3           # the end-to-end run on devnet
cd app && KEYPAIR=devnet.json npm run devnet:v3:sol       # the same, quoted in native SOL
cd app && KEYPAIR=devnet.json npm run devnet:v3:base      # fees in both tokens
cd app && KEYPAIR=devnet.json npm run e2e:v3              # each flow of the page, in Chrome
cd app && ONLY=platform KEYPAIR=devnet.json npm run e2e:v3  # just the platform console
cd app && node test/layout_v3.mjs                           # layout: cards, console, token page; sends nothing
cd app && npm run e2e:local                                 # all of it on a local validator: no devnet SOL
```

`npm run e2e:local` ([`app/test/local_v3.sh`](app/test/local_v3.sh)) runs
everything above on a local validator, so it costs no devnet SOL and anyone
can run it. It builds both programs at a commit on main in a throwaway
worktree, then starts `solana-test-validator` with them at their devnet
ids. Token Metadata and devnet's Raydium CPMM program, AmmConfig 0 and
create-pool fee receiver are loaded from `tests/fixtures` at genesis. It
funds a throwaway wallet from the validator's faucet and runs the setup
(`devnet_v3.mjs`). Then it runs the browser test with every part on: the
wizard, the token page, Verify, the pool page, LP tokens, the dashboard,
the console and referrers, holder rewards and CPMM graduation. It also
collects and sweeps CPMM's creator fee and pays a priority fee. On the
token-2022 branch all of that runs twice, with SPL Token launch tokens and
then with Token-2022 ones (metadata in the mint), and Verify must say the
branch's commit isn't on main. Last, it
restarts the validator a day of slots later and graduates a sold-out CPMM
launch into this launchpad's pool through the page. When the run ends,
it deletes the ledger, the wallet and the worktree. It needs a validator
that loads sBPF v3 programs (Agave 4.x, tested with 4.5.0-rc.1; set
`SOLANA_TEST_VALIDATOR` if it isn't on your PATH), plus the solana CLI,
cargo, node and Chrome. `COMMIT=<sha>` picks the programs' commit; the
default is HEAD. The page itself takes `?rpc=<url>&state=<file>.json`
for a local cluster. GitHub Actions runs it on every push to main, and by
hand ([`e2e-local.yml`](.github/workflows/e2e-local.yml)), with Agave's
release tarball pinned by its sha256 and no secrets.

The holder-rewards steps of the browser test (`HOLDERS=1`, or
`ONLY=holders`) create a config with a holders' share, launch on it,
stake, start earning, buy, claim and unstake, checking each on chain. They
passed on devnet against `76564a4`: the claim paid exactly 20% of the
buy's fee (0.1427194 of 0.713597 tUSDC).

Against the programs at `76564a4` (2026-12-19), every section of the
browser test has passed on devnet: layout, wizard, token page (trades,
creator claim, buy-out, graduation, verify and the sha256 badge), pool
page, LP tokens, dashboard, platform console and holder rewards, in a run
whose every step passed. That run still exited non-zero, on one 429 the
public RPC threw at the page where nothing caught it; the page now handles
those, and the rest of the day's failures were the same public-RPC
flakiness (rate limits, a node behind), fixed in the page and the test.

v3 is **not audited**: [`docs/AUDIT.md`](docs/AUDIT.md) has its invariants,
the attack matrix every instruction is tested against, the findings fixed
so far (from the author's own review and from independent reviews; there
has been no third-party audit) and its limits. Devnet only, and its contracts are not machine-checked yet.

## Design

**Platform config.** One account, at the program address for ("config"),
which only the platform admin compiled into the program can create: the fee
recipient, the platform's fee (default 0.3%), and the most a creator may
charge. Every launch must name it, so no creator can launch under a config
of their own and keep the platform's or the anti-sniper fee. Changes apply to new launches only; each launch keeps the terms it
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
  (106,720 bytes, from [`programs/launchpad.rt`](programs/launchpad.rt) with
  the review fixes; upgraded in place in [`4jrhruXi…`](https://explorer.solana.com/tx/4jrhruXiwS37LEbLXDLQM6xyyXqHbeSjpCdKmN7DMHuJjCHvwj5sgHGcaFt1H5CJcphi2D86qCgEYcWbCHj1duL9?cluster=devnet))
* Pool program: [`CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8`](https://explorer.solana.com/address/CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8?cluster=devnet)
  (49,856 bytes, from [`programs/pool.rt`](programs/pool.rt); upgraded in
  place in [`4wnE5e2S…`](https://explorer.solana.com/tx/4wnE5e2SzKzWpe7cjhQBEJAp5uK8dKusqLm3byP26zgzeKfWzNm9AgFZojDAijaqbgPLCHGbmeDWgNaQey8knNx6?cluster=devnet))
* Config: [`ANWHpSyW7TBSpeMkKd4EM3vWMnrRVfsabAQjD3otdWT7`](https://explorer.solana.com/address/ANWHpSyW7TBSpeMkKd4EM3vWMnrRVfsabAQjD3otdWT7?cluster=devnet), the program address for
  ("config"): a 0.3% platform fee, creators may charge up to 2%. Launches
  made before the review fixes used the config `CC8bRfHx…`, through which
  their platform fees are still claimed.
* The deployed bytes of both programs are exactly what
  `cargo run --release --example build` (in `tests/`) compiles from this
  repository, with the compiler version the tests use; the upgrade script
  checks that after every upgrade.
* A launched token's mint: [`6acXcuAQRgGg7WKHWCNDLL7bkR1Mn3tpiEK2Prs7vfMn`](https://explorer.solana.com/address/6acXcuAQRgGg7WKHWCNDLL7bkR1Mn3tpiEK2Prs7vfMn?cluster=devnet),
  with its metadata at [`Fv94tGATzzdm6J5awVjM9WnXrjwCAwipeuEXJvZ3cx7E`](https://explorer.solana.com/address/Fv94tGATzzdm6J5awVjM9WnXrjwCAwipeuEXJvZ3cx7E?cluster=devnet)
* A graduated token's mint: [`6W4p86ebVajFtFQEJJWEET8wTrJBkZ8CGmTX1jV8bTge`](https://explorer.solana.com/address/6W4p86ebVajFtFQEJJWEET8wTrJBkZ8CGmTX1jV8bTge?cluster=devnet),
  and its pool: [`7njqA3Yf7dmcheP1fqu2khRghcsfrQEXWV9URQd6NwZS`](https://explorer.solana.com/address/7njqA3Yf7dmcheP1fqu2khRghcsfrQEXWV9URQd6NwZS?cluster=devnet)

Every instruction, run by [`app/test/devnet.mjs`](app/test/devnet.mjs) and
checked against the app's quotes, the SPL token accounts and the metadata:

| Step | Transaction |
|---|---|
| Create the config | [`4khSqRNz…`](https://explorer.solana.com/tx/4khSqRNzZaJBoCvytMW77nLR9aEurbYAw4RvVLNa9HUhjgey1hnhoGs1WLpaUYRvzoQG1TUqzSAaoFHcwxWdcTSW?cluster=devnet) |
| Launch "Rattle" (RTL): the curve, its SPL mint with the program address as mint authority, and its immutable metadata | [`AMik6yfE…`](https://explorer.solana.com/tx/AMik6yfEphTmT6vY4dsVPhvXN9mpF6mbKeMCKtRv64of2osLAbs1qka9ogsD2zhkKJPBFea4Z4dM8LLk1tshHER?cluster=devnet) |
| Buy for 0.1 SOL: 3,529,253.46 tokens minted to the buyer's token account; 0.0007 SOL to the creator, 0.0003 SOL to the platform | [`yENQXq5n…`](https://explorer.solana.com/tx/yENQXq5nVZrwxa31nfNWTFAXriXy5L9ThdDaPeoHQRP3VJQHWQZuF6CJk4L78gdzqFHAqNx7xBBJ3rF7UUNZbL9?cluster=devnet) |
| Send a quarter to a new wallet with SPL Token itself | [`43gusZyo…`](https://explorer.solana.com/tx/43gusZyoknRzwMqc7v6ScQ775u2jcVupyduS8XsRP2B4QNENEWByhfGZRC29rMyRb3n7jxufbp4HAira4MuvDY7a?cluster=devnet) |
| The new wallet sells them back: burned, paid the quoted SOL | [`2BKVpEUH…`](https://explorer.solana.com/tx/2BKVpEUHa4PyEXM9KRVYnu59sQPntoJdJzs2qrXuMLGPyWDVmeqN97rRMGEBwtAjzPbqN8SJF8L1Ln4jNZsKR5X5?cluster=devnet) |
| Sell half of the rest | [`6191ogCg…`](https://explorer.solana.com/tx/6191ogCgRQJud2YGCZHM4MdwjWLc6CnDdyF697GJQZ1HeZTbWF1syp7CdQrjFBTNUNbEtWa4NMrpZH9Lywi9SRvP?cluster=devnet) |
| Creator claims | [`jFR7CpMt…`](https://explorer.solana.com/tx/jFR7CpMtEn7zGpLwesz7wgc3A8R7NBjXYQp3fuZXE6DrvhL7xGFCpj1rLp1SW16YzuMZ3s4h1KbzcU6YR9wdZY8?cluster=devnet) |
| Platform claims | [`28AsZnX9…`](https://explorer.solana.com/tx/28AsZnX9ZZzMQa1fMzALRRqS1DTHre14tWzHedFw6schX4nUctmXifvhFguqvZ3hYF41rwou6eXn3mqbe73QPVut?cluster=devnet) |
| Launch with a 20% anti-sniper fee over 150 slots | [`4f19AH5f…`](https://explorer.solana.com/tx/4f19AH5frd3NNoGH9mgkNfQL1B4xCi1jGLR2tLR3AwL6LQ2M7p3DruAvPdSU3gpB7UgQGVH8naKY7V2nZ3T3Gh6J?cluster=devnet) |
| An early buy pays 20.47%; the creator still gets only 0.7% | [`5xuG8EHu…`](https://explorer.solana.com/tx/5xuG8EHu76gJnmam1NXhbHhVQnQgQYGdvYBMDaFyXmFgv3cDkFJDnYpgyKYwUsQcULPYqK4vpuLAfTMvuebqKWan?cluster=devnet) |
| Launch a small sale (1% of a billion tokens), so it sells out cheaply | [`4cqp3Snf…`](https://explorer.solana.com/tx/4cqp3SnfSJevFZLobBjURqE76i49BNUYJZrfQ9WEhZfVSjNb12u8TcQBVaF6nCGiRj3mAD92EsUZ2etGapswNFXS?cluster=devnet) |
| Buy the rest: sold out, 0.0101 SOL raised | [`Q8fafSWb…`](https://explorer.solana.com/tx/Q8fafSWbGVjyBTu5caT8ce3mceFeJMZF2Se2REQSyptohfC3S49ptYhCB1VcV75JxS3MBUhmcE9RNCiPZcDrFNB?cluster=devnet) |
| Graduate: 0.010101011 SOL and 9,900,000 tokens into a new pool, the mint authority removed; the pool opens within 9 × 10⁻⁸ of the curve's closing price | [`4PBtPqai…`](https://explorer.solana.com/tx/4PBtPqainWtZthuChmZwt2rjRkvEDYz9akv8TJYoq9w6uaJCbaCPTSGwBt2Cu5nh7JxVmd4fvKix2acNB93x9wsg?cluster=devnet) |
| Buy from the pool for 0.002 SOL | [`cHxbD2ME…`](https://explorer.solana.com/tx/cHxbD2MEd7BwwUAZ8giXrRKN62a29ySKG5bzFkj7xPDRF2yWjTafp21ifCfHLKCqyiewGCJ8vwhn8UXqxtZ3Qg7?cluster=devnet) |
| Sell half the tokens held into the pool | [`2F2QWetz…`](https://explorer.solana.com/tx/2F2QWetzGnSX8xsakRhdjiysSv3qyTrkyVTCLu79q4e561muFnWE6ecRZUaYsDv7CD53JbKTEfdd3VB6ZEeGhiWT?cluster=devnet) |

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
* [`tests/`](tests): compiles both programs with rattlec and runs them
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
* [`programs/v3/`](programs/v3), [`docs/SPEC-v3.md`](docs/SPEC-v3.md),
  [`tests/src/model.rs`](tests/src/model.rs) (the v3 reference model),
  [`tests/tests/v3_model.rs`](tests/tests/v3_model.rs) and
  [`tests/tests/v3_vm.rs`](tests/tests/v3_vm.rs): v3, above.
* [`app/`](app): a static web page to launch tokens with metadata, trade
  them on the curve and then in their pool, graduate them and claim fees
  with a browser wallet, and the devnet scripts above.

```console
cd tests && ./fetch-fixtures.sh && cargo test --release   # both programs in Solana's VM
cd app && python3 -m http.server 8080   # the page, with a wallet on devnet
```

## Status

In development, on devnet only; never deployed to mainnet. `main` (v3
built with rattlec v0.4.0, with Raydium CPMM graduation) is the candidate
to freeze for a first mainnet version (the compiler move's independent
review found no blocking problems, its findings fixed: AUDIT.md); Token-2022 launch tokens are on the `token-2022`
branch, outside that scope. Devnet still runs the programs at `76564a4`
(built with rattle-svm `3805811`), without CPMM graduation, until they are
upgraded. Not audited:
[`docs/AUDIT.md`](docs/AUDIT.md) is a map for reviewers, not an audit. The
contracts in the source have not yet been checked by Rattle's prover. Both
programs' upgrade authority is a single devnet key; it must become a
multisig (or the programs immutable) before any mainnet use.
[`docs/MAINNET-RUNBOOK.md`](docs/MAINNET-RUNBOOK.md) is the plan for that:
the gaps that must close first, the deploy order, the authority, configs
(with Raydium CPMM's mainnet accounts as read from the chain), RPC,
monitoring, what can and can't be stopped, and how to describe it
honestly.

### Building and upgrading

```console
cd tests && cargo run --release --example build    # target/deploy/{launchpad,pool}.so
cd ../app && KEYPAIR=payer.json node scripts/upgrade.mjs <program-id> ../target/deploy/launchpad.so
```

[`app/scripts/upgrade.mjs`](app/scripts/upgrade.mjs) upgrades a program in
place with the upgradeable loader (buffer, extend if needed, upgrade) and
then checks the deployed bytes against the file. If a run stops halfway,
`--close-buffers` returns the SOL held by its buffer.

[`app/scripts/devnet_v3_upgrade.mjs`](app/scripts/devnet_v3_upgrade.mjs)
takes v3 on devnet to a commit of main (by default the freeze candidate,
`2136b11`) in one run: it builds both programs at that commit in a
throwaway worktree, prices every step from on-chain rent and fees, refuses
if the payer can't cover them, the browser runs and a 0.4 SOL floor,
upgrades the launchpad then the pool, checks the deployed bytes and the
page's verify, and runs the Raydium CPMM and classic browser runs.
`DRY_RUN=1` prints every step and its cost and sends nothing.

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
