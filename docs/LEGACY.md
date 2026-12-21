# Earlier deployments and devnet receipts

These records describe earlier releases. The v3 transactions below used the
original Pool v3 graduation path. For new Raydium launches and the current
deployment check, see the [operator guide](../README.md).

## V3 before Raydium graduation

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

## Earlier SOL launchpad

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
token allotment into a new pool of [`programs/pool.rt`](../programs/pool.rt),
then removes the mint's authority, so the supply is fixed for good at the
tokens for sale plus the pool allotment.

**Price continuity.** The pool's allotment is fixed at launch. With V0
virtual tokens and S for sale, the curve sells out at V1 = V0 − S virtual
tokens, and the pool gets ⌊V1 · S / V0⌋ tokens, which makes its opening
price the curve's closing price, to within rounding. The derivation is at
the top of [`programs/launchpad.rt`](../programs/launchpad.rt).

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
[`docs/AUDIT.md`](AUDIT.md) lists every invariant with the tests that
check it, the trust model, and the known limitations.

### Devnet records

* Launchpad program: [`Aaae9YegJgeWkEDgeTiZinYLqcp1TX1e4RQKSt1ZYoiu`](https://explorer.solana.com/address/Aaae9YegJgeWkEDgeTiZinYLqcp1TX1e4RQKSt1ZYoiu?cluster=devnet)
  (106,720 bytes, from [`programs/launchpad.rt`](../programs/launchpad.rt) with
  the review fixes; upgraded in place in [`4jrhruXi…`](https://explorer.solana.com/tx/4jrhruXiwS37LEbLXDLQM6xyyXqHbeSjpCdKmN7DMHuJjCHvwj5sgHGcaFt1H5CJcphi2D86qCgEYcWbCHj1duL9?cluster=devnet))
* Pool program: [`CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8`](https://explorer.solana.com/address/CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8?cluster=devnet)
  (49,856 bytes, from [`programs/pool.rt`](../programs/pool.rt); upgraded in
  place in [`4wnE5e2S…`](https://explorer.solana.com/tx/4wnE5e2SzKzWpe7cjhQBEJAp5uK8dKusqLm3byP26zgzeKfWzNm9AgFZojDAijaqbgPLCHGbmeDWgNaQey8knNx6?cluster=devnet))
* Config: [`ANWHpSyW7TBSpeMkKd4EM3vWMnrRVfsabAQjD3otdWT7`](https://explorer.solana.com/address/ANWHpSyW7TBSpeMkKd4EM3vWMnrRVfsabAQjD3otdWT7?cluster=devnet), the program address for
  ("config"): a 0.3% platform fee, creators may charge up to 2%. Launches
  made before the review fixes used the config `CC8bRfHx…`, through which
  their platform fees are still claimed.
* At the time of the run, the deployed bytes of both programs matched what
  `cargo run --release --example build` (in `tests/`) compiled from that revision.
* A launched token's mint: [`6acXcuAQRgGg7WKHWCNDLL7bkR1Mn3tpiEK2Prs7vfMn`](https://explorer.solana.com/address/6acXcuAQRgGg7WKHWCNDLL7bkR1Mn3tpiEK2Prs7vfMn?cluster=devnet),
  with its metadata at [`Fv94tGATzzdm6J5awVjM9WnXrjwCAwipeuEXJvZ3cx7E`](https://explorer.solana.com/address/Fv94tGATzzdm6J5awVjM9WnXrjwCAwipeuEXJvZ3cx7E?cluster=devnet)
* A graduated token's mint: [`6W4p86ebVajFtFQEJJWEET8wTrJBkZ8CGmTX1jV8bTge`](https://explorer.solana.com/address/6W4p86ebVajFtFQEJJWEET8wTrJBkZ8CGmTX1jV8bTge?cluster=devnet),
  and its pool: [`7njqA3Yf7dmcheP1fqu2khRghcsfrQEXWV9URQd6NwZS`](https://explorer.solana.com/address/7njqA3Yf7dmcheP1fqu2khRghcsfrQEXWV9URQd6NwZS?cluster=devnet)

Every instruction, run by [`backend/test/devnet.mjs`](../backend/test/devnet.mjs) and
checked against the client's quotes, the SPL token accounts and the metadata:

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
buys) was deployed at
[`H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH`](https://explorer.solana.com/address/H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH?cluster=devnet), with config
[`4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg`](https://explorer.solana.com/address/4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg?cluster=devnet). Its source is
[`programs/launchpad.rt` at 4f492e0](https://github.com/RattleSolana/Rattle-Launchpad/blob/4f492e0/programs/launchpad.rt),
with the devnet transactions its README lists there.

#### The first version, without SPL tokens

Deployed from [`programs/launchpad_v1.rt`](../programs/launchpad_v1.rt):
token balances were records kept by the program, and buys paid by a SOL
deposit checked in the same transaction.

* Program: [`GXtVJ9CzVojhKpSB62B769VNFcbyxSyEp6gXbKrPoQc7`](https://explorer.solana.com/address/GXtVJ9CzVojhKpSB62B769VNFcbyxSyEp6gXbKrPoQc7?cluster=devnet)
* Config: [`CnSA1dHQToL4vCEwwc8n8RYVfJCP6SuY8geMBxZDiNhW`](https://explorer.solana.com/address/CnSA1dHQToL4vCEwwc8n8RYVfJCP6SuY8geMBxZDiNhW?cluster=devnet):
  a 0.3% platform fee, creators may charge up to 2%.

Every instruction, run by [`backend/test/devnet_v1.mjs`](../backend/test/devnet_v1.mjs) and
checked against the client's quotes:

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
