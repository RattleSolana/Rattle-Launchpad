# Rattle Launchpad v3: specification

The **launchpad** (`programs/v3/launchpad.rt`) and **pool**
(`programs/v3/pool.rt`) are written in Rattle and compiled by rattlec.
The operator uses Raydium CPMM for graduation. Pool v3 supports older
configs and the delayed fallback. This document is the contract the programs,
the reference model (`tests/src/model.rs`) and the tests are checked
against. v2 (`programs/launchpad.rt`, `programs/pool.rt`) stays deployed
and documented as it is.

The frozen candidate is tested locally. Public devnet still runs the
earlier pair. The [verification record](VERIFICATION.md) covers two
fee helpers and a scalar arithmetic model. An independent audit and
mainnet release are outstanding.

## Design in one page

* **Platforms.** Anyone can be a platform: a platform creates its own
  config (a program address for its key and a number it picks) and launches
  made under that config pay it platform fees. Configs never change once
  created: a launch's terms are fixed for its lifetime.
* **Quote token.** Every config names an SPL Token mint that trading is
  priced in, such as USDC or wrapped SOL. The operator handles SOL wrapping
  in the transaction and keeps existing wrapped SOL accounts open.
* **Fixed supply from the first second.** A launch mints its config's whole
  total supply into the launch's own vault and removes the mint authority
  in the same instruction. Nothing can ever mint again. The supply is split
  into: tokens for sale, the pool's allotment, the creator's vesting, and a
  leftover that goes to the config's leftover receiver at graduation.
* **Curve.** Up to 16 segments. Segment i sells the tokens between
  `end[i-1]` and `end[i]` (cumulative sold) on its own constant product over
  virtual reserves `(vq[i], vt[i])`.
* **Path-independent pricing.** The quote the curve holds for trading is a
  function of the tokens sold, rounded up: `R = Q(s)`. A buy from `s` to
  `s'` costs exactly `Q(s') − Q(s)`, a sell from `s` to `s'` returns exactly
  `Q(s) − Q(s')`. Splitting or reordering trades can't change what anyone
  pays in total, so rounding can't be farmed, and a curve can always buy
  back every token it sold.
* **Fees** are taken in the quote token on top of a buy and out of a sell,
  rounded up. The rate is a base fee (fixed, or decaying linearly or
  exponentially from the launch: the anti-sniper fee) plus an optional
  dynamic fee that rises with recent price movement. The fee is split
  between the creator (creator rewards, claimable any time), an optional
  referrer (the app or bot that sent the trade, paid at once) and the
  platform.
* **Graduation.** Buys stop when every token for sale is sold; the buyer of
  the last tokens pays only what they cost, so there is never a surplus to
  share. Anyone may then graduate the launch: an optional migration fee
  goes to platform and creator, the rest of the quote and the pool's
  allotment open a pool at the curve's closing price up to rounding.
  Raydium LP is locked or burned according to the config. Pool v3 uses
  two locked positions for the creator and platform.
* **Vesting.** An optional creator allocation unlocks linearly after
  graduation, after an optional cliff.
* **Source verification.** Each launch records the source revision compiled into
  the program: the git commit the build was made from (20 bytes, then 12
  zero bytes), which the build writes into `source_hash()` in
  `programs/v3/ids.rt` (zero in the repository). The backend verifier can
  rebuild the program from that commit's sources with the rattlec
  WebAssembly compiler, the same commit written in, and compare the bytes
  with the deployed program.

## Units and rounding

* Amounts are raw token units (u64). Times are slots. Rates are basis
  points (bps, 1/10,000).
* `⌈x⌉` and `⌊x⌋` are ceiling and floor of exact rational values; all
  intermediate maths is in u128 and every bound below keeps it there.
* Rounding always favours the curve or pool over the trader: what a trader
  pays rounds up, what a trader receives rounds down.

## Launchpad accounts

All little-endian. `[32]` is a public key.

### Config: program address `("config", partner, id as 8 bytes)`, 856 bytes

| Offset | Field | Notes |
|---:|---|---|
| 0 | magic | `"RTCFGV3\0"` |
| 8 | partner [32] | the platform that created it |
| 40 | fee_recipient [32] | receives platform fees; owns the platform's LP position; not all zero |
| 72 | quote_mint [32] | an SPL Token mint (not Token-2022) |
| 104 | leftover_receiver [32] | owner of the account the leftover goes to; not all zero |
| 136 | id | |
| 144 | bump | |
| 152 | token_decimals | 6..=9 |
| 160 | total_supply | |
| 168 | sale_amount `S` | `end[n-1]` |
| 176 | pool_tokens | computed, see Graduation |
| 184 | vest_amount | 0 = no vesting |
| 192 | vest_cliff | slots after graduation; ≤ 788,400,000 (about ten years) |
| 200 | vest_duration | slots after the cliff; 0 = all at the cliff; ≤ 788,400,000 |
| 208 | threshold | `Q(S)`: quote raised when sold out |
| 216 | migration_fee_bps | ≤ 1,000 |
| 224 | migration_creator_bps | creator's share of the migration fee, ≤ 10,000 |
| 232 | lp_creator_bps | creator's share of the locked liquidity, ≤ 10,000 |
| 240 | pool_fee_bps | 1..=1,000 for pool v3; 0 with GRADUATE_CPMM, whose AmmConfig sets the fee |
| 248 | metadata_policy | 0 immutable, 1 creator may update, 2 partner may update |
| 256 | fee_mode | bits 0–3: the schedule, 0 fixed, 1 linear decay, 2 exponential decay; bit 4 (16): BASE_FEES, buys pay their fee in the tokens bought (see Fees); bit 5 (32): REFERRER_ALLOWLIST, only referrers the partner allowed are paid (see Referrer allow-list); bit 6 (64): GRADUATE_CPMM and bit 7 (128): BURN_LP (see Graduation to Raydium CPMM); bits 16–31: the holder share (see Holder rewards); bits 32–47: the AmmConfig index, with GRADUATE_CPMM only; any other bit is BAD_PARAMS |
| 264 | fee_start_bps | ≤ 5,000; the rate at launch |
| 272 | fee_end_bps | ≤ fee_start_bps; the rate after the schedule |
| 280 | fee_period | linear: slots to go from start to end; exponential: slots per step; > 0 unless fixed, ≤ 788,400,000 |
| 288 | fee_reduction_bps | exponential: each step multiplies the rate by `(10,000 − r)/10,000`; 1..=9,999, and enough for the rate to reach `fee_end_bps` within 64 steps (so an end of 0 needs the linear schedule, unless the start is 0 too) |
| 296 | dyn_max_bps | 0 = no dynamic fee; ≤ 2,000 |
| 304 | dyn_factor | dynamic bps = `min(dyn_max, ⌊vol · dyn_factor / 10,000⌋)`; ≤ 100,000 |
| 312 | dyn_half_life | slots for the volatility to halve; > 0 when dynamic, ≤ 216,000 (about a day) |
| 320 | creator_share_bps | creator's share of each trading fee, ≤ 10,000 |
| 328 | referral_share_bps | referrer's share of the platform's part, ≤ 5,000 |
| 336 | segment_count `n` | 1..=16 |
| 344 + 32·i | segment i: `end[i]`, `vq[i]`, `vt[i]`, `q0[i]` | cumulative sold at its end; virtual quote; virtual tokens; the curve's quote at its start (computed by the program) |

The config is 344 + 16 × 32 = 856 bytes.

### Curve: created by the creator (a fresh keypair account the program owns), 384 bytes

| Offset | Field |
|---:|---|
| 0 | magic `"RTCRVV3\0"` |
| 8 | config [32] |
| 40 | creator [32]; `transfer_creator` changes it |
| 72 | mint [32] (program address `("mint", curve)`) |
| 104 | source_hash [32] |
| 136 | sold `s` |
| 144 | reserve `R` (always `Q(s)`) |
| 152 | creator_fees (quote, unclaimed) |
| 160 | platform_fees (quote, unclaimed) |
| 168 | state: 0 trading, 1 sold out, 2 graduated |
| 176 | launch_slot |
| 184 | vol (dynamic fee volatility, bps) |
| 192 | vol_slot: the slot `vol` is counted from (see Fees) |
| 200 | graduation_slot |
| 208 | vest_claimed |
| 216 | authority_bump (`("authority", curve)`) |
| 224 | mint_bump |
| 232 | base_vault_bump (`("base", curve)`) |
| 240 | quote_vault_bump (`("quote", curve)`) |
| 248 | pool [32], once graduated |
| 280 | creator_base_fees (tokens, unclaimed; BASE_FEES configs) |
| 288 | platform_base_fees (tokens, unclaimed) |
| 296 | source_sha256 [32]: the sha256 of the program's sources (below) |
| 328 | holder_acc [u128: low word, then high at 336]: holder rewards' accumulator (below) |
| 344 | holder_staked |
| 352 | holder_fees: quote owed to stakers |
| 360 | holder_vault_bump |
| 368 | holder_inactive: tokens staked, not yet active |
| 376 | sold_out_slot: the slot the sale sold out in (0 before; set by the trade that sells out) |

**Source hash.** The build writes two constants into `programs/v3/ids.rt`
in place of their 32 zero bytes, and every launch records both:
`source_hash()`, the git commit the programs were built from (20 bytes,
then zeros), and `source_sha256()`, the sha256 of the sources as they
are in the repository: for each of `cpi.rt`, `curve.rt`, `ids.rt` (with
both constants zero), `launchpad.rt`, `pool.rt`, `state.rt`, in that
order, the file's name, a newline, its length in bytes in decimal, a
newline, then its bytes. The verifier fetches those files at the recorded
commit, hashes them the same way and rebuilds the programs to compare
their bytes with what is deployed. Launches before
this field existed have it zero.

The base vault and quote vault are SPL token accounts at the program
addresses `("base", curve)` and `("quote", curve)`, owned by the authority
`("authority", curve)`, created at launch.

## The curve

For segment i with `len[i] = end[i] − end[i−1]` (`end[−1] = 0`), at
`o` tokens sold into the segment (`0 ≤ o ≤ len[i]`):

    q_i(o) = ⌈ vq[i] · o / (vt[i] − o) ⌉

and for `s` total sold, in segment i (the first with `s ≤ end[i]`; `s = 0`
is in segment 0):

    Q(s) = q0[i] + q_i(s − end[i−1]),   q0[0] = 0,   q0[i+1] = q0[i] + q_i(len[i])

`Q` is non-decreasing, `Q(0) = 0`, and `threshold = Q(S)`.

Config bounds, checked on chain: `1 ≤ n ≤ 16`; `len[i] ≥ 1`;
`vt[i] > len[i]`; `1 ≤ vq[i] ≤ 2^48`; `vt[i] ≤ 2^60`; `threshold < 2^63`;
`S + pool_tokens + vest_amount ≤ total_supply`; `total_supply < 2^63`;
both roundings in the pool-token formula below work on numbers of at least
2^20 (`⌊pool quote · (vt − len) / vt⌋ ≥ 2^20` and `pool_tokens ≥ 2^20`), so
the pool opens within about 2e-6 of the curve's closing price.
These keep every product below 2^128.

The inverse, used by exact-in buys and exact-out sells:

    maxSold(q) = the largest s ≤ S with Q(s) ≤ q

found by taking the last segment whose `q0[i] ≤ q`, then, with
`r = q − q0[i]`, `o = min(len[i], ⌊r · vt[i] / (vq[i] + r)⌋)`. No step
down is needed: a segment's quote for `o` tokens is `⌈vq·o / (vt − o)⌉`,
and `o ≤ r·vt/(vq + r)` gives `vq·o ≤ r·(vt − o)`, so its quote is at most
`r`.

## Fees

The rate on a trade at slot `t`, launched at `t0`, `e = t − t0`:

* base, fixed: `fee_start_bps`.
* base, linear: `end + ⌈(start − end) · (period − e) / period⌉` while
  `e < period`, then `end`.
* base, exponential: `max(end, ⌈start · ((10,000 − r)/10,000)^k⌉)`,
  `k = min(⌊e / period⌋, 64)`, computed one step at a time, rounding up
  at each step.
* dynamic: `vol' = vol >> min(⌊(t − vol_slot) / half_life⌋, 63)`; the
  dynamic part is `min(dyn_max, ⌊vol' · dyn_factor / 10,000⌋)`.
* rate = base + dynamic (≤ 7,000).

After a trade, `vol = min(vol' + move, 10^6)`. If `move ≥ vol'`,
`vol_slot = t`: the new move gets a whole half-life. Otherwise `vol_slot`
moves forward only by the whole half-lives already lost, so small trades,
however frequent, can't stop the volatility from falling; a move smaller
than the volatility left may then have its first halving early.

`move` is the change in marginal price in bps, `|p(s') − p(s)| · 10,000 /
p(s)` rounded down and at most 10^6, with `p(s) = vq[i] · vt[i] / (vt[i] −
o)^2` in the segment of `s`.
The program holds `p` as a 64-bit fraction with an exponent, never as a
rounded integer, so `move` is within 1 bps of the exact value at every
price a config allows. A trade that moves the price by less than 1 bps
records nothing.

Segments need not join up in price. Where they don't, a tiny trade across
the boundary records the whole jump, so while `s` is next to one anyone
can cheaply raise the dynamic fee, up to `dyn_max`. A config with a
dynamic fee should price each segment to start where the last one ends.

Sources before `1dcb938`, including those on devnet, set `vol_slot = t`
after every trade and took `p` as an integer scaled by 2^16.

A trade's fee is `fee = ⌈amount · rate / 10,000⌉` on the quote amount the
curve takes or gives. It splits as:

    creator  = ⌊fee · creator_share_bps / 10,000⌋
    referral = ⌊(fee − creator) · referral_share_bps / 10,000⌋   (only with a referrer)
    platform = fee − creator − referral

Creator and platform shares accrue in the curve and stay in the quote
vault until claimed; the referral share is paid out at once.

**Base fees.** With BASE_FEES in `fee_mode`, a buy's fee is taken in
tokens instead, out of the tokens the curve sells, `fee = ⌈tokens · rate
/ 10,000⌉` (exact in) or `tokens − amount` (exact out, below), and splits
the same way. The creator's and platform's shares accrue as
`creator_base_fees` and `platform_base_fees` and stay in the base vault
until claimed (instructions 10 and 11, any time, before or after
graduation); the referral share is paid at once in tokens, so a buy's
referrer account is one of the launch's mint (a sell's, of the quote).
Sells pay in the quote as always. So fees accrue in both tokens.

## Trading

All four take slippage limits and fail with SLIPPAGE when they're not met.
Buys need state 0; sells need state 0 (sells close at sell-out, as in v2,
so graduation moves exact amounts).

* **buy_exact_in(max_in, min_out)**: budget `b = ⌊max_in · 10,000 /
  (10,000 + rate)⌋`; `s' = maxSold(R + b)`; tokens `s' − s ≥ 1`; cost
  `c = Q(s') − R`; the buyer pays `c + ⌈c · rate / 10,000⌉ ≤ max_in`.
* **buy_exact_out(amount, max_in)**: `s' = s + amount ≤ S`;
  `c = Q(s') − R`; pays `c + fee ≤ max_in`.
* **sell_exact_in(amount, min_out)**: `s' = s − amount`;
  gross `g = R − Q(s')`; the seller gets `g − ⌈g · rate / 10,000⌉ ≥ min_out`.
* **sell_exact_out(want, max_tokens)**: gross target
  `g* = ⌈want · 10,000 / (10,000 − rate)⌉`, `s' = maxSold(R − g*)`,
  tokens `s − s' ≤ max_tokens`; gets `g − fee ≥ want`.
* When `s'` reaches `S`, state becomes 1 (sold out).

With base fees, buys change as follows (`c = Q(s') − R` is all the buyer
pays, there's no quote fee):

* **buy_exact_in(max_in, min_out)**: `s' = maxSold(min(R + max_in, T))`,
  tokens `t = s' − s`, fee `f = ⌈t · rate / 10,000⌉`; the buyer gets
  `t − f ≥ min_out` and pays `c ≤ max_in`.
* **buy_exact_out(amount, max_in)**: `t = ⌈amount · 10,000 / (10,000 −
  rate)⌉ ≤ S − s` (else SOLD_OUT), `f = t − amount ≥ ⌈t · rate /
  10,000⌉`; the buyer gets exactly `amount` and pays `c ≤ max_in`. (So an
  exact-out buy can't always name the very last tokens; an exact-in buy
  with enough budget always completes the sale, as `maxSold(T) = S`.)

A trade that moves no tokens or no quote fails with ZERO_AMOUNT, with one
exception: the buy that completes the sale may cost nothing. Q rounds up,
so the curve can reach the threshold a few tokens before S; refusing those
free tokens would leave the launch unable to sell out and graduate. Free
tokens can't be sold for anything (Q is a function of s), so nothing leaks.
Likewise, with base fees, the buy that completes the sale may leave the
buyer nothing after the fee (one last token, its fee rounded up to it).

## Graduation

Anyone may call `graduate` in state 1 for a Pool v3 config. Raydium
configs use `graduate_cpmm` or the delayed fallback described below.
For a raise target `T = threshold`, the program computes

    migration_fee = ⌊T · migration_fee_bps / 10,000⌋
      creator part = ⌊migration_fee · migration_creator_bps / 10,000⌋, the rest to the platform
    pool quote    = T − migration_fee
    pool tokens   = ⌊ ⌊pool quote · (vt − len) / vt⌋ · (vt − len) / vq ⌋   (last segment)

(the pool opens at the curve's closing price `vq·vt/(vt − len)^2`, up to
rounding). The launchpad then: transfers pool quote and pool tokens into
the new pool's vaults, transfers the leftover
`total_supply − S − pool_tokens − vest_amount` to the leftover receiver's
token account, and asks the pool program to open the pool with two locked
positions: the creator's `⌊L · lp_creator_bps / 10,000⌋` and the
platform's (the fee recipient's) `L −` that, where `L` is the pool's
initial liquidity. State becomes 2.

## Graduation to Raydium CPMM (built, reviewed and fixed, tested in LiteSVM; not deployed)

A config may send its launches to Raydium's CPMM (constant-product AMM)
instead of the pool v3 program. This section is the contract for that
path; the own-pool path above is unchanged, and each path's instruction
refuses the other's launches (WRONG_CONFIG).

**Program and accounts (devnet, from Raydium's program-addresses page,
checked on chain 2026-12-19).**
- CPMM program `DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb` (mainnet
  `CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C`). The launchpad compares
  the program account with a constant in `ids.rt`, as it does the
  create-pool fee receiver and the Associated Token program; a mainnet
  build would change those constants.
- AmmConfig PDA `("amm_config", index as 2 bytes big-endian)`. Index 0 on
  devnet is `5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy`: trade fee
  2,500 (0.25%, per million), creator fee 2,500 (0.25%), create-pool fee
  150,000,000 lamports (0.15 SOL), 236 bytes.
- Create-pool fee receiver (devnet) `3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy`.
- PDAs under CPMM: authority `("vault_and_lp_mint_auth_seed")`, LP mint
  `("pool_lp_mint", pool)`, vaults `("pool_vault", pool, mint)`,
  observation `("observation", pool)`, creator fee share
  `("creator_fee_share", creator, amm_config)`. CPMM's canonical pool
  address is `("pool", amm_config, token0, token1)`, but it also accepts
  any pool-state address that signs the call; the launchpad uses its own
  (below).
- `initialize_v2`, discriminator `[67,153,175,39,218,16,38,32]`
  (documented, and equal to Anchor's `sha256("global:initialize_v2")[..8]`),
  args `init_amount_0, init_amount_1, open_time` (u64) and
  `creator_fee_on: Option<u8>`; 19 accounts: creator (w, s), amm_config,
  authority, pool_state (w), token_0_mint, token_1_mint, lp_mint (w),
  creator_token_0 (w), creator_token_1 (w), creator_lp_token (w),
  token_0_vault (w), token_1_vault (w), create_pool_fee (w),
  observation_state (w), token_program, token_0_program,
  token_1_program, associated_token_program, system_program.
- `collect_creator_fee`, discriminator `[20,22,86,123,198,28,219,132]`;
  15 accounts: creator (w, s), authority, pool_state (w), amm_config,
  token_0_vault (w), token_1_vault (w), token_0_mint, token_1_mint,
  creator_token_0 (w), creator_token_1 (w), token_0_program,
  token_1_program, associated_token_program, system_program,
  creator_fee_share. It pays only into the creator's associated token
  accounts (3014 otherwise) and refuses when there is nothing to pay
  (NoFeeCollect, 6014). `tests/tests/v3_cpmm.rs` checks these facts
  against the program dumped from devnet.

**Config.** `fee_mode` bit 6 (64), GRADUATE_CPMM, chooses this path;
bits 32–47 hold the AmmConfig index; bit 7 (128), BURN_LP, burns the LP
tokens instead of holding them. `pool_fee_bps` must be 0 for a CPMM
config (the AmmConfig sets the fee) and 1..=1,000 otherwise. BURN_LP or
an index without GRADUATE_CPMM, and anything in bits 48–63, are
BAD_PARAMS. The holder share (bits 16–31) is read masked. Old configs have
zeros there and graduate as before.

**`graduate_cpmm` (17).** Accounts: curve w, config, payer w s, mint,
curve authority w, base vault w, quote vault w, quote mint, leftover
account w, token, system, CPMM program, AmmConfig, CPMM authority, pool
state w, LP mint w, LP account w, pool vault 0 w, pool vault 1 w,
create-pool fee receiver w, observation w, Associated Token program (22;
the entrypoint takes up to 22 accounts).

- The curve's authority PDA `("authority", curve)` is CPMM's `creator`
  and signs with its seeds; the curve's own vaults are
  `creator_token_0/1`, so the pool's amounts move straight from them.
- The pool state is the launchpad's PDA `("cpmm_pool", curve)`, signing
  the call with its own seeds (two signer seed sets in the one call). Only
  the launchpad can create a pool there, so nobody can take the address
  first. CPMM's canonical address for the two mints, which anyone holding
  a little of the token could create first for 0.15 SOL, would have
  blocked graduation for good (review C-1). Anyone may still make another
  pool for the same mints; it doesn't touch this one.
- CPMM's creator pays the create-pool fee and rents in lamports, so the
  payer first lends the authority `create_pool_fee + 0.05 SOL` (the
  rents measured are 0.0156 SOL); after the call everything the
  authority holds goes back to the payer, so the authority ends empty and
  the payer is out only what CPMM spent (0.1656 SOL with AmmConfig 0 on
  devnet). Lamports someone sent the authority before also go to the
  payer, so they can't block graduation.
- Amounts: exactly the own-pool amounts (`pool quote = T −
  migration_fee`, `pool tokens`), the migration fee split and the
  leftover transfer unchanged; `init_amount_0/1` ordered by mint,
  `open_time = 0`, `creator_fee_on = Some(0)` (the creator fee in both
  tokens). `curve.pool` records the CPMM pool state.
- Checks, all before the call: the curve, config and its path, sold out,
  the payer signing, writability, the mints, the CPMM, system and
  Associated Token programs, the fee receiver; the AmmConfig (owned by
  CPMM, 236 bytes, the address of the config's index, not disabled), and
  the pool state (the launch's own address) and every CPMM address
  (authority, LP mint, both vaults, observation)
  and the LP account (the curve authority's associated account for the
  LP mint), each derived here rather than taken on trust. After it: CPMM's
  vaults hold at least the two amounts (not exactly: a wrapped-SOL vault
  counts lamports anyone sent its predictable address before, which would
  otherwise fail every graduation, review H-1), the curve's quote and base
  books are unchanged (the same surplus checks as `graduate`, which prove
  exactly what left the curve), and the LP account holds LP.
- The LP: CPMM mints it to the curve authority's associated account. By
  default it stays there: no launchpad instruction moves it, so the
  liquidity is locked for good. With BURN_LP the launchpad burns all of
  it in the same instruction (the LP mint's supply is then 0).
- Compute: 128,732 units with an LP burn (about 84,000 of it CPMM's).

**If CPMM graduation becomes impossible (review M-1).** Raydium controls
CPMM: it can disable pool creation on an AmmConfig, raise its fee, or
upgrade the program so this launchpad's call no longer fits. A sold-out
CPMM launch would then wait with its funds in its vaults. So once a CPMM
launch has been sold out for `CPMM_FALLBACK_SLOTS` (216,000 slots, about
a day), `graduate` (8) accepts it too, into pool v3 with the same
amounts; pool v3 takes 0.25% (`FALLBACK_POOL_FEE_BPS`) on it, as the
config has no pool fee. Whichever runs first wins; the other then
refuses (ALREADY_GRADUATED). The trust assumption that remains: for a
day after sell-out the launch depends on CPMM working as tested.

The caller pays CPMM's creation fee (0.15 SOL on devnet's AmmConfig 0).
After 216,000 slots anyone may invoke the separate fallback. That
creates a Pool v3 pool with liquidity locked in
positions, even with BURN_LP, and no CPMM creator fee. The operator
only submits the Raydium route and quotes the caller's upfront funding.
Vesting starts at the slot graduation actually happens, either way. The
sweep-only mode of `claim_cpmm_fees` works for a launch that fell back
(it books what the authority's accounts hold); collecting from CPMM
then has no pool to collect from.

**Fees after graduation: `claim_cpmm_fees` (18).** Accounts: curve w,
config, curve authority w, base vault w, quote vault w, mint, quote mint,
token, system, CPMM program, CPMM authority, pool state w, AmmConfig,
pool vault 0 w, pool vault 1 w, the authority's base account w, the
authority's quote account w, Associated Token program, creator fee share.

- Anyone may call it. CPMM's LP fees accrue to the pool's reserves, so
  locked or burned LP earns nothing claimable; its creator fee (0.25% on
  AmmConfig 0) belongs to the pool's creator, the curve authority.
- The authority's associated accounts for both mints must already exist
  (the backend creates them idempotently), so CPMM creates
  nothing and the authority never pays. CPMM pays into them; the
  launchpad then moves everything they hold into the curve's vaults and
  books it as `creator_fees` / `platform_fees` and their base
  equivalents, split by `lp_creator_bps` (creator's part rounded down),
  claimed with the usual fee claims (6, 7, 10, 11). Tokens anyone sent
  those accounts are booked the same way.
- Checks: the curve, config and its path, graduated, `pool =
  curve.pool`, the CPMM accounts as above, both associated accounts
  (address and token account of the right mint), the fee share address.
  The curve's books are unchanged by the call (the surplus checks).
- With nothing to collect CPMM refuses, and the call fails with its
  error (6014). Data may add a mode word: 0 (the default) collects then
  sweeps, 1 only sweeps what the two accounts already hold, so tokens
  sent there are booked even when CPMM owes nothing (review L-1); other
  modes are BAD_DATA, and a sweep of nothing is NOTHING_TO_CLAIM.
- Compute: 72,804 units.

**Model.** `Curve::graduate_cpmm` (the same amounts as `graduate`, the
path checked) and `Curve::book_cpmm_fees`.

**Tests (LiteSVM, with CPMM's program and AmmConfig dumped from devnet by
`tests/fetch-fixtures.sh`).** `cpmm_graduation_matches_the_model` (test
USDC and wrapped SOL, both mint orders: the amounts, books, LP, the
payer's cost, an empty authority, a swap on the new pool);
`cpmm_graduation_can_burn_the_lp`; `cpmm_and_own_pool_paths_do_not_mix`;
`cpmm_graduation_refuses_every_substitution` (the generic matrix: another
launch's accounts, copies, foreign-owned copies, fresh addresses, missing
writable or signer flags, duplicates; and targeted ones with their
codes: the own pool program and another program as CPMM, another
AmmConfig at CPMM's index-1 address, another launch's pool, LP mint,
vault and observation, another fee receiver, the LP to the caller or the
creator, the vaults swapped); `lamports_sent_to_the_authority_do_not_block_cpmm_graduation`;
`cpmm_creator_fees_are_booked_and_claimed` (both quote kinds);
`cpmm_fee_claims_refuse_every_substitution`; and the model's
`cpmm_graduation_moves_the_own_pool_amounts` and `cpmm_fees_are_booked_whole`.

**For the review.** CPMM is upgradeable by Raydium: a change to its
accounts or checks (as on 2026-09-19 and 2026-10-30) could break
`graduate_cpmm` or `claim_cpmm_fees` until we follow it; launches would
then wait sold out, with their funds in the vaults. The CPI buffers in
`cpi.rt` grew to 24 metas and 24 infos (the heap layout moved; SCRATCH
is now HEAP + 2560).

## Token-2022 launch tokens (separate branch)

A config may launch its tokens as Token-2022 mints instead of SPL Token
mints. The quote mint stays an SPL Token mint (as now: a Token-2022 quote
mint is refused). This section is the contract for that option; SPL Token
launches are unchanged.

**What the mint is.** The launchpad creates the mint itself, at the
mint PDA `("mint", curve)` as now, with exactly two extensions:
MetadataPointer, pointing at the mint, and TokenMetadata, the name,
symbol and URI held in the mint. No other extension can be present,
because nobody else ever initializes this account: in particular no
transfer fee, transfer hook, permanent delegate, confidential transfers,
non-transferability, interest or default account state. There is no
freeze authority. Metaplex's metadata account isn't made for these
launches (the metadata program isn't called).

**Facts checked against Token-2022 in LiteSVM** (`tests/tests/v3_token2022.rs`,
from a plain wallet):
- Created with `165 + 1 + 4 + 64 = 234` bytes (the mint padded to an
  account's length, the account-type byte, the pointer), pre-funded for
  the final size; `InitializeMetadataPointer` (authority none, address =
  the mint), `InitializeMint2` (decimals, mint authority, no freeze),
  then the metadata interface's `Initialize` (discriminator
  `sha256("spl_token_metadata_interface:initialize_account")[..8]` =
  `[210,225,30,162,88,184,77,141]`, the three Borsh strings; accounts
  mint w, update authority, mint, mint authority s), which reallocates the
  mint to its final size: `318 + len(name) + len(symbol) + len(uri)`
  bytes (318 to 560 within the launch's limits). About 6,300 compute
  units in all.
- Removing the mint authority (`SetAuthority`, MintTokens, none) keeps
  the metadata. The metadata's update authority can be changed or set
  to none (`update_the_authority`, `[215,228,166,228,84,100,86,123]`);
  once none, nobody can change it.
- Accounts of such a mint are 165 bytes with no extension needed, and a
  plain `Transfer` (3) moves the tokens (1,456 units): no `TransferChecked`,
  as the mint has no transfer fee or hook.

**Config.** `fee_mode` bit 8 (256), TOKEN_2022. Allowed with every other
option, CPMM graduation included (CPMM takes such a mint, with
Token-2022 as that side's token program: `cpmm_takes_a_token_2022_mint_with_metadata`
in `tests/tests/v3_cpmm.rs`). Old configs have 0 there. Until the
program change, the deployed program refuses the bit (BAD_PARAMS); the
model already describes the target (`ConfigParams::token_2022`).

**Metadata policy.** As now: 0 immutable (the update authority is set to
none at launch), 1 the creator, 2 the partner (the metadata's update
authority). The update instruction for policies 1 and 2 is Token-2022's
own (`updating_field`), signed by that authority directly; the
launchpad isn't involved after launch.

**Accounts and programs.** The base vault, the holder vault and pool v3's
base vault are Token-2022 accounts (165 bytes) for these launches. Every
instruction that moves base tokens names the base token program: those
that move only base tokens (claim_vesting, the base-fee claims, holder
stake and unstake) take it in their existing token slot; those that move
both (launch, the four trades, graduate, graduate_cpmm, claim_cpmm_fees,
and pool v3's open, swap, add, remove and claims) take it as one more
account at the end. The programs check it: Token-2022 for a TOKEN_2022
config, SPL Token otherwise, and every base token account's owner and
mint against it.

**What a holder's own account can do.** Token-2022 lets a holder put
extensions on their own token account. Two can make that holder's own
transfers through the launchpad fail: CPI Guard (a sell, stake or LP
add, where they sign a transfer the launchpad makes) and Memo Transfer
(as a recipient, without a memo). That only affects that holder, who can
turn them off; the launchpad doesn't add memos.

**Model.** The money is unchanged; the model gains the config bit and
the mint's size (the launch's rent): `token_2022_mint_size(name, symbol,
uri)`.

**Test scope on the separate branch** includes
launches on a TOKEN_2022 config for both quote kinds, the mint's
extensions and size, metadata under each policy, every base-moving
instruction with the right program and with each substitution (SPL
Token for Token-2022 and back, another Token-2022 mint, a 165-byte
account of another program), a full life (trades, sell-out, both
graduation paths, vesting, base fees, holder rewards, pool v3 and CPMM),
and a holder account with CPI Guard refused only for its owner.

## Vesting

After graduation the creator may claim
`unlocked − vest_claimed`, where with `e = t − graduation_slot`:
`unlocked = 0` while `e < cliff`, then
`vest_amount · min(e − cliff, duration) / duration` (rounded down; all of
it when `duration = 0`).

## Instructions (data starts with a u64 tag; numbers are u64)

| Tag | Instruction | Accounts |
|---:|---|---|
| 0 | create_config(id, fee_recipient[32], leftover_receiver[32], 20 numbers (the config's settable fields, offsets 152..=328 except the computed ones, in order), n, 3·n numbers) | config w, partner w s, quote mint, system |
| 1 | launch(name_len, symbol_len, uri_len, name[32], symbol[16], uri[200]) | curve w s, config, creator w s, mint w, authority, base vault w, quote vault w, quote mint, metadata w, system, token, metadata program; plus the partner when the metadata policy is 2. The creator's first buy is a buy_exact_in later in the same transaction (their token account for the mint can only be made once launch has made the mint) |
| 2 | buy_exact_in(max_in, min_out) | curve w, config, trader s, trader quote w, trader base w, base vault w, quote vault w, authority, token, [referrer w: of the quote mint, or of the launch's mint for a buy with base fees] |
| 3 | buy_exact_out(amount, max_in) | same |
| 4 | sell_exact_in(amount, min_out) | same |
| 5 | sell_exact_out(want, max_tokens) | same |
| 6 | claim_creator_fees() | curve w, config, creator s, creator quote w, quote vault w, authority, token |
| 7 | claim_platform_fees() | curve w, config, fee recipient s, recipient quote w, quote vault w, authority, token |
| 8 | graduate() | see programs/v3/launchpad.rt |
| 9 | claim_vesting() | curve w, config, creator s, creator base w, base vault w, authority, token |
| 10 | claim_creator_base_fees() | curve w, config, creator s, creator base w, base vault w, authority, token |
| 11 | claim_platform_base_fees() | curve w, config, fee recipient s, recipient base w, base vault w, authority, token |
| 12 | allow_referrer(owner[32]) | config, partner w s, entry w, system |
| 13 | revoke_referrer() | config, partner w s, entry w |
| 14 | holder_stake(amount) | see Holder rewards |
| 15 | holder_unstake(amount) | see Holder rewards |
| 16 | holder_claim() | see Holder rewards |
| 17 | graduate_cpmm() | see Graduation to Raydium CPMM |
| 18 | claim_cpmm_fees() | see Graduation to Raydium CPMM |
| 19 | transfer_creator() | curve w, creator s, new creator s (see Creator transfer) |

## Creator transfer

`transfer_creator` replaces the curve's `creator` with another key, in any
state. From then on only the new creator claims the creator's fees and
vesting, amounts already accrued included. Both keys sign: a mistyped
address can't sign, and neither can one whose key is lost. Nothing else in
the curve changes. No address is derived from the creator.

A transfer moves neither the token metadata's update authority (metadata
policy 1: the creator who launched) nor the creator's locked position in a
pool v3 that is already open (the creator when it opened). Holder positions
stay with their owners. Anyone may graduate a sold-out curve, so when that
opens a pool v3, whichever lands first, the graduation or the transfer,
decides who gets the position for good. The curve doesn't keep the original
creator; the launch transaction shows it.

## Referrer allow-list

Without REFERRER_ALLOWLIST any token account of the right mint may be
named as a referrer, the trader's own included (a discount of at most the
referral share). With it, a trade that names a referrer must add, as its
11th account, the config's entry for the referrer account's owner:
`("referrer", config, owner)`, 80 bytes, magic `"RTREFV3\0"` (0), config
[32] (8), owner [32] (40), bump (72); otherwise REFERRER_NOT_ALLOWED (33).
Trades without a referrer are unaffected; an entry without a referrer, or
on a config without the allow-list, is WRONG_ACCOUNT_COUNT. Only the
config's partner creates entries (`allow_referrer`, paying their rent;
BAD_PARAMS on a config without the allow-list) and closes them
(`revoke_referrer`, the rent back to the partner). The entry names an
owner, not an account: any of the owner's accounts of the right mint
qualifies.

## Holder rewards (on devnet since `76564a4`)

A config can send a share of each curve trade's fee to the launched
token's holders who stake it. The design avoids iterating over holders,
so each instruction's cost does not depend on how many there are.

**Choice.** We use opt-in staking of the launched token with a
reward-per-staked-token accumulator, the same mechanism as the pool's LP
fees. We rejected the alternative, a claim against an off-chain snapshot
(a Merkle root of balances): someone would have to publish the root and
be trusted for it. It would also pay holders who sold right after the
snapshot, and it needs a list of all holders, which the chain can't
produce. With staking, the chain itself keeps the books: a trade adds its
holder share to one number, and each staker's share is worked out when
they act.

**Scope.** Rewards come only from curve trades (the launchpad's fee),
from launch to graduation. They do not come from pool swaps: those fees
belong to liquidity providers, and taking a holder share there would be a
second design. Staked tokens can be unstaked, and rewards claimed, at any
time, graduation included, subject to the unstake lock below.

**Config.** `holder_share_bps` lives in `fee_mode` bits 16–31, because
the config has no free bytes. The rules:
- it may be at most 5,000;
- bits 8–15 and 48–63 must be 0, and without GRADUATE_CPMM so must bits
  7 and 32–47;
- it may not be combined with BASE_FEES (buys there pay their fee in
  tokens, which would need a second accumulator in tokens).

A config with a zero share behaves exactly as today. Old configs have
zeros there.

**Fee split.** A trade's quote fee splits holder share first, then the
rest as today:

    holder   = ⌊fee · holder_share_bps / 10,000⌋   if active stake ≥ min_staked, else 0
    fee'     = fee − holder
    creator  = ⌊fee' · creator_share_bps / 10,000⌋
    referral = ⌊(fee' − creator) · referral_share_bps / 10,000⌋   (only with a referrer)
    platform = fee' − creator − referral

`min_staked = max(2^20, ⌊sale_amount · 10 / 10,000⌋)`: 0.1% of the
tokens for sale, and never less than 2^20 units (review H-2; it was a flat
2^20, about one token). Below it, no holder share is taken; that part goes
to the usual split. Fees are never saved up for future stakers: a pot
saved while nobody staked would go whole to whoever staked first.

*Rebates (for partners).* A staker earns the holder share of every trade,
their own included. While few others stake, a trader who stakes can get
much of the holder share of their own fees back: alone, all of it. The
minimum and the activation wait below limit this to someone who keeps at
least 0.1% of the sale staked, locked, through their trades; the more
others stake, the less of their own fee they get back. A partner who
doesn't want that should set no holder share.

**Accumulator.** The curve gains these fields in its reserved bytes:
- `holder_acc`: a u128, 2^64 times the rewards per staked token unit, at
  offsets 328 (low) and 336 (high);
- `holder_staked` (344): the tokens staked;
- `holder_fees` (352): quote owed to stakers, accrued and not yet paid;
- `holder_vault_bump` (360);
- `holder_inactive` (368): tokens staked but not yet active (below).

Bytes 376–384 hold `sold_out_slot` (see Graduation to Raydium CPMM).
`holder_staked` counts active stake only. A
trade that takes a holder share does

    holder_acc  += ⌊holder · 2^64 / holder_staked⌋
    holder_fees += holder

A position `("holder", curve, owner)` is 136 bytes:
- magic `"RTHLDV3\0"` (0)
- curve [32] (8)
- owner [32] (40)
- staked (72)
- snapshot lo/hi (80/88)
- pending (96)
- unlock_slot (104)
- bump (112)
- inactive (120): staked, not yet active
- activate_slot (128)

Settling a position credits `pending += ⌊(holder_acc − snapshot) · staked
/ 2^64⌋` and sets `snapshot = holder_acc`; then, if `inactive > 0` and
`now ≥ activate_slot`, it moves `inactive` into `staked` (and the curve's
`holder_inactive` into `holder_staked`). Every instruction that touches a
position settles it first.

**No overflow, and stakers are never owed more than the vault holds.**
(Restated after review H-3; the first version argued from the holder
shares' sum being below 2^63, which bounds nothing over a curve's life.)
- `holder_acc` is `Σ ⌊holder_i · 2^64 / S_i⌋` over the trades that took
  a share, with `S_i ≥ min_staked ≥ 2^20` the active stake then. It stays
  below 2^128 exactly while `Σ holder_i / S_i < 2^64`: since `S_i ≥ 2^20`,
  while the holder shares taken over the curve's life stay below 2^84
  quote units (about 1.9·10^19 whole tokens of a 6-decimal quote). That
  cannot be reached in practice. If it were, the u128 addition aborts
  (the compiler checks u128 arithmetic; `the_accumulator_aborts_rather_than_wraps`
  forces it): the trade is refused, nothing wraps, and no one is paid
  wrongly. So `holder_acc` only grows, every `snapshot ≤ holder_acc`, and
  settling can't underflow.
- A position's credit since its snapshot is at most `Σ holder_i ·
  staked / S_i` over the trades since then. Its stake was active through
  all of them (activation sets the snapshot) and is part of each `S_i`,
  so the credit is at most what those trades took for stakers and has not
  been paid, which is part of `holder_fees`, a u64. `holder_share_of`
  aborts above 2^64 all the same.
- Every rounding is a floor, so the credits of all positions add up to no
  more than the sum of the holder shares. Hence
  `Σ pending + Σ credit not yet settled ≤ holder_fees`.
- The difference is rounding dust, at most one unit per trade plus one
  per settle. It stays in `holder_fees`, owed to no one, for good (review
  H-4): no instruction pays it out, and the quote vault keeps it after
  graduation. Sweeping it would need every position settled, which the
  chain can't tell; at a few units a trade it is not worth the code.

The quote vault's books become `reserve + creator_fees + platform_fees +
holder_fees`, and `surplus()` checks all four. The staked tokens sit in a
vault of their own, `("holder-vault", curve)`, an SPL token account of
the mint owned by the curve authority. Its books are `held ≥
holder_staked + holder_inactive`, so the base vault's books are unchanged.

**Unstake lock.** Each stake sets `unlock_slot = now + HOLDER_LOCK_SLOTS`
(150, about a minute). Unstaking before then is LOCKED; claiming is not.
Without the lock, someone could sandwich a large trade: buy and stake
before it, then unstake and sell after, all in one block, to take a
holder share of its fee with no exposure. The lock makes them hold the
token for a minute. With the lock, a staker earns from a trade only by
holding through it. Such a staker is a holder, and is the one the reward
is meant for.

**Activation (review H-1).** The lock only holds the tokens: it doesn't
stop a staker from earning on a trade they saw coming. Before this
change, someone holding tokens could stake, let a large visible buy run
and claim, all in one transaction or bundle, and take most of that buy's
holder share from the stakers who had held through it (in the review's
test, 76M of a 99M share). So a stake now waits: it is `inactive`,
earning nothing, until `activate_slot = now + HOLDER_ACTIVATION_SLOTS`
(2), and becomes active at the position's first settle at or after that
slot, earning from then on. A transaction or bundle runs within one slot,
so a stake in it earns nothing from the trades in it; two slots also rule
out a stake landing at the end of one slot for a trade at the start of
the next. Adding to a stake that is still waiting restarts the wait for
the whole inactive amount. Activation happens at the owner's own settle
(a stake, unstake or claim), so a stake earns from whenever its owner
activates it, no earlier than 2 slots after staking; a dormant stake can
be switched on at will, which gains nothing beyond an honest staker's
share from then (review re-check, H-6). The lock (150 slots) outlasts the wait, so by
the time a stake can be unstaked it is active.

Activation needs the owner to act once after the wait: a claim, a further
stake or an unstake. A claim with nothing to pay activates and succeeds.
Until then the tokens sit in the
holder vault, counted in `holder_inactive`, and dilute no one.

**Instructions (launchpad).**

| Tag | Instruction | Accounts |
|---:|---|---|
| 14 | holder_stake(amount) | curve w, config, owner w s, position w, owner base w, holder vault w, authority, mint, token, system |
| 15 | holder_unstake(amount) | curve w, owner s, position w, owner base w, holder vault w, authority, token |
| 16 | holder_claim() | curve w, config, owner s, position w, owner quote w, quote vault w, authority, token |

- **Stake.** Only while the curve is trading, on a config with a holder
  share; otherwise BAD_PARAMS. The first stake on a curve creates the
  holder vault, and an owner's first stake creates their position; the
  owner pays both rents. A stake settles the position, then adds the
  amount to `inactive`, and sets `activate_slot` and the lock.
- **Unstake.** Settles (which activates the whole stake: the lock
  outlasts the wait), subtracts the amount (at most the stake, active or
  not; LOCKED before `unlock_slot`) and pays the tokens back.
- **Claim.** Settles and pays `pending` from the quote vault, reducing
  `holder_fees` by the same amount. With nothing to pay it succeeds if the
  settle activated a stake, and is NOTHING_TO_CLAIM otherwise.

Positions are never closed, so their rent stays locked, as for LP
positions. Trades keep their accounts, because everything a trade needs
is in the curve.

The position, the holder vault and the owner's accounts are each checked
like every other account: the position by owner, size, magic, curve,
owner and its address re-derived with its stored bump (so a copy at
another address is refused); the vault by its address with the stored
bump, and as a token account of the mint. Every holder instruction checks
its books before and after: the holder vault holds at least
`holder_staked` (stake and unstake), and the quote vault the four pots
(claim, and every trade).

Compute (measured): a buy on a holder config with stakers 14,406 units
(14,130 without holder rewards in the program, 14,005 before them);
holder_stake 10,173, holder_claim 9,291, holder_unstake 9,152 (a first
stake also creates two accounts).

**What is tested before any deployment.**
- *Model:* the split reduces to today's when the share is 0 or the active
  stake is below the minimum. A stake earns nothing before it is active. Fee parts add up. The books inequality holds after
  every step. Equal stakes over equal trades earn equal rewards, within
  rounding. A stake made after a trade earns nothing from it. Rewards are
  proportional to stake. Random interleavings of trades, stakes, unstakes
  and claims keep `Σ paid + Σ pending ≤ Σ holder` with bounded dust.
- *VM:* the program matches the model step for step. Every account of the
  three instructions is refused when substituted. Other refusals: double
  claims, claiming or unstaking someone else's position, unstaking before
  the lock, staking after graduation, staking on a config without the
  share, and configs with the share combined with BASE_FEES or above
  5,000. Compute is measured.
- *Review fixes:* a stake, a large buy and a claim in one transaction
  earn the stake nothing, and the passive staker gets the whole share
  (H-1); a stake under the relative minimum takes no share (H-2); the
  accumulator's addition aborts instead of wrapping (H-3). Each test
  failed on the program before its fix.
- The tests: `holder_share_configs_are_checked`,
  `the_split_is_unchanged_without_stakers`, `holder_rewards_keep_the_books`,
  `holder_rewards_are_proportional_and_start_at_the_stake` and
  `a_stake_earns_nothing_before_it_is_active` (model);
  `holder_rewards_match_the_model`, `holder_rules_hold`,
  `holder_instructions_refuse_every_substitution`, `holder_compute_budgets`,
  `a_stake_in_the_same_transaction_as_a_trade_earns_nothing_from_it`,
  `a_sliver_of_stake_takes_no_share` and
  `the_accumulator_aborts_rather_than_wraps` (VM).

## Invariants (checked by the tests; the accounting ones also on chain)

1. `R = Q(s)` after every instruction.
2. Quote vault balance ≥ `R + creator_fees + platform_fees + holder_fees` while trading,
   and no instruction changes the surplus (quote anyone sent unasked).
3. Base vault balance ≥ `total_supply − s` before graduation,
   `vest_amount − vest_claimed` after it, plus `creator_base_fees +
   platform_base_fees` in both, and no instruction changes the surplus
   (tokens anyone sent unasked).
3b. Every token sold is held by a trader or is a base fee (owed, or paid
   to a referrer): traders' tokens + base fees taken = `s`.
4. The mint's supply is `total_supply` forever and it has no mint or
   freeze authority.
5. Any sequence of trades by any traders that starts and ends at the same
   `s` leaves `R` unchanged: traders as a whole lose exactly the fees.
6. Fees add up: creator + referral + platform = fee, each ≥ 0.
7. Rates stay within the config's caps; `0 ≤ s ≤ S`.
8. Pool: `k = quote · tokens` never decreases across a swap; locked
   positions can never be withdrawn; fees claimed never exceed fees taken.

## Pool v3 (`programs/v3/pool.rt`)

A constant-product pool with fees in the quote token, owned by its
liquidity positions. One pool per base mint, at the program address
`("pool", mint)`; only a launchpad v3 curve's authority can open one, for
its own mint, and that authority signs only inside `graduate`. Its vaults
are `("base", pool)` and `("quote", pool)`, owned by `("authority", pool)`.

Pool, 256 bytes:

| Offset | Field |
|---:|---|
| 0 | magic `"RPOOLV3\0"` |
| 8 | curve [32] |
| 40 | base mint [32] |
| 72 | quote mint [32] |
| 104 | creator [32] |
| 136 | fee recipient [32] |
| 168 | quote reserve |
| 176 | base reserve |
| 184 | total shares |
| 192 | fee_bps |
| 200 | acc, low word; 208 high word: quote fee per share, scaled by 2^64 |
| 216 | fees owed (in the quote vault, not in the reserve) |
| 224, 232, 240, 248 | bumps: authority, base vault, quote vault, pool |

Position, 128 bytes: magic `"RPOSV3\0\0"` (0), pool [32] (8), owner [32]
(40), shares (72), snapshot of acc (80 low, 88 high), pending fees (96),
locked (104), bump (112). Ordinary positions are at
`("position", pool, owner)`; the two graduation creates are locked, at
`("locked-creator", pool)` and `("locked-platform", pool)` (by role, so a
creator who is also the fee recipient still gets two distinct accounts).
Every instruction that takes a position checks its address from its seeds.

The vaults hold the reserves plus the fees owed; anything more (a
donation) stays there unaccounted. Every instruction checks that this
surplus is the same after it as before it.

Instructions (tag, then u64 numbers):

| Tag | Instruction | Accounts |
|---:|---|---|
| 0 | open(quote, base) | pool w, authority, base vault w, quote vault w, creator's locked position w, platform's locked position w, base mint, quote mint, curve, config, curve authority s, curve base vault w, curve quote vault w, payer w s, system, token |
| 1 | swap(side, amount_in, min_out) | pool w, authority, base vault w, quote vault w, trader s, trader quote w, trader base w, token, LP state w (required once LP is enabled, optional and ignored before) |
| 2 | add_liquidity(max_quote, max_base, min_shares) | pool w, position w, owner w s, owner quote w, owner base w, base vault w, quote vault w, system, token |
| 3 | remove_liquidity(shares, min_quote, min_base) | pool w, position w, owner s, owner quote w, owner base w, base vault w, quote vault w, authority, token |
| 4 | claim_fees() | pool w, position w, owner s, owner quote w, quote vault w, authority, token |

* **open**: `L = ⌊√(quote · base)⌋` shares; the creator's locked position
  gets `⌊L · lp_creator_bps / 10,000⌋`, the platform's the rest. The pool
  takes `quote` and `base` from the curve's vaults.
* **swap accounts.** Anyone can enable LP on a pool at any time (and it
  can't be undone), and from then on a swap must carry the LP state as its
  ninth account. So a client should always pass the LP state's address,
  `("lp-state", pool)`, ninth: before LP is enabled the program accepts and
  ignores it, so the same instruction works on both sides of `enable_lp`.
  A client that sends eight accounts must read the pool's byte 249 (1 once
  LP is enabled) and add the LP state when it is set; a swap built with
  eight accounts and still in flight when LP is enabled fails with
  WRONG_ACCOUNT_COUNT and must be rebuilt.
* **swap**, side 0 (buy base): `fee = ⌈in · fee_bps / 10,000⌉`,
  `net = in − fee`, `out = ⌊base · net / (quote + net)⌋`. Side 1 (sell
  base): `gross = ⌊quote · in / (base + in)⌋`, `fee = ⌈gross · fee_bps /
  10,000⌉`, `out = gross − fee`. Either way the fee leaves the reserve:
  `acc += ⌊fee · 2^64 / shares⌋`, fees owed `+= fee`. ZERO_AMOUNT if
  nothing comes out, SLIPPAGE below `min_out`.
* **add_liquidity**: `shares = min(⌊max_quote · S / quote⌋, ⌊max_base · S /
  base⌋)`; takes `⌈shares · quote / S⌉` and `⌈shares · base / S⌉`. The
  position is created on first use.
* **remove_liquidity**: gives `⌊shares · quote / S⌋` and `⌊shares · base /
  S⌋`; LOCKED for locked positions.
* **claim_fees**: settles the position (`pending += (acc − snapshot) ·
  shares / 2^64`, rounded down, computed without leaving 128 bits) and pays
  `pending`; NOTHING_TO_CLAIM when that's zero.

Before any change to a position's shares, its fees are settled. Because
every share of a fee rounds down, the positions together are owed no more
than the fees taken, so fees owed never goes negative. Locked liquidity
(at least 2^20 shares) means the pool can never be emptied, so the share
price can't be manipulated from an empty pool.

### LP tokens (pool instructions 5–9)

Liquidity becomes a transferable SPL token, one LP token per share, while
everything above keeps working: swaps, the two locked positions and every
claim. Positions stay as the way to earn fees: a position is LP tokens
*staked* with the pool, held in the pool's stake vault, and the two
locked positions are LP tokens held there for good. LP tokens outside a
position are ordinary tokens: anyone may hold, transfer or trade them, and
they redeem for their share of the reserves.

**Accounts**, per pool, all made by `enable_lp`:

* LP mint `("lp", pool)`: SPL Token mint, 6 decimals, mint authority the
  pool's authority `("authority", pool)`, no freeze authority.
* Stake vault `("staked", pool)`: the LP mint's token account owned by the
  pool's authority. It holds every staked share.
* LP state `("lp-state", pool)`, 96 bytes: magic `"RLPSV3\0\0"` (0), pool
  [32] (8), staked (40), mark (48 low, 56 high: the value of `acc` when
  unstaked fees were last swept), bumps: mint (64), stake vault (72),
  state (80).
* The pool's bump word (248) keeps its bump in its low byte; byte 249 is 1
  once LP is enabled.

**Invariants**, from `enable_lp` on: `staked` = the sum of all
positions' shares, held in the stake vault; LP supply ≤ the pool's total
shares `S`, equal unless holders burned LP outside the pool (which gives
its share of the reserves to everyone else); `S − staked` shares are
unstaked. Each LP instruction checks that the supply and the stake vault
moved by exactly what it minted, burned or moved, rather than that they
equal the books, so LP burned or sent to the stake vault by anyone can't
block the pool.

**Fees.** Swaps are unchanged: they add `⌊fee · 2^64 / S⌋` to `acc`, over
all shares. Staked shares claim theirs through their positions, as now.
The share of unstaked LP has no position to claim it, so it is *swept
into the reserve*: before any instruction that changes `S` or `staked`,

    unstaked fees = ⌊(acc − mark) · (S − staked) / 2^64⌋    (as in claim_fees)
    quote reserve += unstaked fees;  fees owed −= unstaked fees;  mark = acc

Swaps sweep too, right after taking their fee, so fees never wait for
the next LP instruction (where adding them to the reserve all at once
would move the price in one step that a sandwich could take: third
review, L-1). That compounds unstaked holders' fees into the reserve, which every LP
token owns a share of: unstaked LP earns only its share of its own fees,
and the rest goes to all LP, staked or not. Stake to earn all of them.
Rounding down everywhere keeps the positions' claims plus sweeps within
the fees taken, so fees owed never goes negative. Staking or unstaking
moves no reserve, so it can't capture a sweep.

**Instructions:**

| Tag | Instruction | Accounts |
|---:|---|---|
| 5 | enable_lp() | pool w, LP state w, LP mint w, stake vault w, authority, payer w s, system, token |
| 6 | add_liquidity_lp(max_quote, max_base, min_lp) | pool w, LP state w, LP mint w, owner s, owner quote w, owner base w, owner LP w, base vault w, quote vault w, authority, token |
| 7 | remove_liquidity_lp(lp, min_quote, min_base) | pool w, LP state w, LP mint w, owner s, owner LP w, owner quote w, owner base w, base vault w, quote vault w, authority, token |
| 8 | stake(lp) | pool w, LP state w, position w, owner w s, owner LP w, stake vault w, system, token |
| 9 | unstake(lp) | pool w, LP state w, position w, owner s, owner LP w, stake vault w, authority, token |

* **enable_lp**: permissionless and irreversible: anyone, once per pool
  (ALREADY_INITIALIZED after), and there is no way back. It migrates every
  existing position, locked or not, to staked LP; from then on tags 2 and 3
  refuse and liquidity moves only as LP. The payer pays the three
  accounts' rent. Mints `S` LP into the stake vault
  (every existing share is in a position), sets `staked = S`, `mark = acc`,
  and marks the pool. Works for pools opened before LP tokens existed:
  nothing about their positions changes.
* **add_liquidity_lp**: sweep; shares as add_liquidity; takes the same
  amounts; mints `shares` LP to the owner's LP account (unstaked);
  SLIPPAGE below `min_lp`.
* **remove_liquidity_lp**: sweep; burns `lp` from the owner's LP account
  (the owner signs as its owner or delegate; never the stake vault) and pays `⌊lp · quote / S⌋` and
  `⌊lp · base / S⌋`. Never touches staked LP, so locked liquidity can't
  leave.
* **stake**: sweep; settles the position (creating an unlocked one at
  `("position", pool, owner)` on first use, paid for by the owner: that
  rent stays locked, as positions are never closed; LOCKED for a locked one), moves `lp` from the owner's LP
  account into the stake vault, `shares += lp`, `staked += lp`.
* **unstake**: sweep; LOCKED for locked positions; settles, `shares −= lp`,
  `staked −= lp`, moves `lp` from the stake vault to the owner's LP account.
* **Tags 2 and 3** (position add and remove) refuse with LP_ENABLED (31) once
  LP is enabled, so LP supply can't drift from `S`: add with tag 6 and
  stake, unstake and remove with tag 7.
* **claim_fees** (4) is unchanged, for staked positions, locked or not.

Instructions 6–9 refuse with LP_NOT_ENABLED (32) before `enable_lp`.
Each LP instruction also checks the LP mint, stake vault and LP state
addresses from their seeds, the LP accounts' mint, and that the vault and
surplus checks above still hold.
