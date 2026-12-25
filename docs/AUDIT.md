# Rattle Launchpad: invariants, trust model, limitations

This is an internal review record. An independent audit is outstanding.
Where it calls a review independent, the reviewer hadn't written the code
or seen the earlier review. None was by an outside auditor.
The first sections cover the older programs. The [v3 verification
record](VERIFICATION.md) describes current Rattle source proofs and
execution tests separately.

Programs:

* [`programs/launchpad.rt`](../programs/launchpad.rt): configs, launches,
  bonding-curve trading, fees, graduation.
* [`programs/pool.rt`](../programs/pool.rt): the constant-product pool a
  launch graduates into.

Tests are in [`tests/tests/launchpad.rs`](../tests/tests/launchpad.rs);
each is named below by its function name. Run them with
`cd tests && ./fetch-fixtures.sh && cargo test --release`.

## Invariants

### Books

| # | Invariant | Where it's enforced | Tests |
|---|---|---|---|
| B1 | A curve's lamports ≥ base (rent) + real SOL + creator fees + platform fees, and equal it when nobody sent SOL unasked | `surplus()` is read before and compared after every instruction that moves SOL; a shortfall aborts on underflow | `random_trading_matches_the_model_and_keeps_the_books`, `assert_books` in every trading test, `graduation_moves_exact_amounts_into_a_locked_pool` |
| B2 | SOL sent to a curve unasked (the surplus) is never changed by any instruction: it can't be claimed and doesn't block trading | the same `surplus()` check, ACCOUNTING (16) | `stray_sol_neither_blocks_trading_nor_can_be_claimed` |
| B3 | A pool's lamports = base (rent) + SOL reserve, plus any SOL sent unasked, which no instruction changes | `surplus()` in `pool.rt` around each swap | `pool_swaps_match_the_model_and_k_never_falls` (`assert_pool_books`), `pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused` (stray SOL) |
| B4 | A pool's vault holds exactly its token reserve (unless someone gives it tokens) | reserves change only alongside the matching SPL transfer | `assert_pool_books` after every swap |
| B5 | Trading matches the reference model to the lamport and the token | — | `random_trading_matches_the_model_and_keeps_the_books`, `pool_swaps_match_the_model_and_k_never_falls` |
| B6 | A buy-then-sell round trip never profits | fees round up, outputs round down | `a_round_trip_never_profits` |

### Supply

| # | Invariant | Where | Tests |
|---|---|---|---|
| S1 | Before graduation, the mint's supply = tokens sold (for sale − real tokens) | buys mint exactly what they sell; sells burn what they buy back | `assert_books` (every trading test) |
| S2 | Virtual tokens − real tokens never changes | buy and sell move both by the same amount | `assert_books` |
| S3 | After graduation, supply = tokens for sale + pool allotment, and the mint has no mint authority, so it can never grow | `graduate` mints the allotment fixed at launch, then `SetAuthority(MintTokens, None)` | `graduation_moves_exact_amounts_into_a_locked_pool`, `nobody_graduates_early_or_twice` |
| S4 | The mint has no freeze authority, 6 decimals, and its mint authority is the program address ("authority", curve) | `launch` | `launch_creates_a_mint_the_curve_controls` |

### Constant product

| # | Invariant | Where | Tests |
|---|---|---|---|
| K1 | A curve's virtual SOL × virtual tokens never falls below its value at launch | outputs round down, the last buy pays its exact cost + 1 lamport | `assert_books` |
| K2 | A pool's SOL reserve × token reserve never falls | the fee (0.25%, rounded up) stays in the pool; outputs round down | `pool_swaps_match_the_model_and_k_never_falls` |
| K3 | Prices stay inside 64 bits | launch bounds: virtual SOL 1..1000 SOL, virtual tokens ≤ 10¹⁸, tokens for sale ≤ 90% of virtual tokens; 128-bit `mul_div` | `bad_launch_parameters_are_refused` (extreme allowed values trade, graduate, and sell everything into the pool) |

### Fees

| # | Invariant | Where | Tests |
|---|---|---|---|
| F1 | Fee on a trade = ⌈amount × total bps / 10000⌉; the creator gets ⌊amount × creator bps / 10000⌋ and the platform the rest, so the parts sum to the whole | `split_fee` | `the_fee_splits_between_creator_and_platform` |
| F2 | The anti-sniper fee starts at the launch's rate and falls linearly to 0 over its window; it goes to the platform, never the creator. There is one config, at the program address for ("config"), created only by the platform admin compiled into the program, and every launch must name it, so a creator can't route the platform's or the anti-sniper fee to themselves (fixed after review finding R1; before the fix this claim was false) | `sniper_bps_now`, `init_config`, `is_platform_config` | `the_anti_sniper_fee_decays_to_zero`, `a_creator_cannot_launch_under_their_own_config` |
| F3 | Only the creator claims creator fees; only the config's recipient claims platform fees, through the curve's own config | `claim_creator_fees`, `claim_platform_fees` | `the_fee_splits_between_creator_and_platform`, `attacks_are_refused` |
| F4 | Fees stay claimable after graduation; graduation moves only the SOL reserve | `graduate` | `graduation_moves_exact_amounts_into_a_locked_pool` |
| F5 | A launch keeps the platform fee it started with; config changes apply to new launches only | the fee is copied into the curve at launch | `the_admin_alone_updates_the_config_and_launches_keep_their_terms` |
| F6 | Fee bounds: platform ≤ 5%, creator ≤ the config's maximum (≤ 5%), anti-sniper ≤ 50% over ≤ 1500 slots | `set_config`, `launch` | `bad_launch_parameters_are_refused`, `the_admin_alone_updates_the_config_and_launches_keep_their_terms` |

### Graduation

| # | Invariant | Where | Tests |
|---|---|---|---|
| G1 | When the last token for sale is bought, the curve sells out: SOL raised recorded, and no more buys or sells on the curve | `buy`, `sell` (SOLD_OUT, 14) | `selling_out_charges_only_the_cost_and_closes_the_curve` |
| G2 | The last buy pays only what the remaining tokens cost | `buy` | `selling_out_charges_only_the_cost_and_closes_the_curve` |
| G3 | Nobody can graduate a curve that isn't sold out | NOT_SOLD_OUT (24) | `nobody_graduates_early_or_twice` |
| G4 | A curve graduates at most once | ALREADY_GRADUATED (25) | `nobody_graduates_early_or_twice` |
| G5 | Graduation moves exactly the SOL raised and the allotment fixed at launch into the pool; the curve records its pool | `graduate` | `graduation_moves_exact_amounts_into_a_locked_pool` |
| G6 | The pool opens at the curve's closing price, to within rounding | allotment = ⌊(V0 − S) · S / V0⌋ (derivation in `launchpad.rt`) | `graduation_moves_exact_amounts_into_a_locked_pool` (relative difference < 10⁻⁶) |
| G7 | Graduation is permissionless, and whoever calls it can't redirect anything: the pool program id is fixed, the vault must be this mint's token account owned by the pool's program address, and the pool must be a fresh pool-program account | `graduate`, pool `create` | `graduation_attacks_are_refused` |

### Pool

| # | Invariant | Where | Tests |
|---|---|---|---|
| P1 | Liquidity can't be withdrawn: no LP tokens, no withdraw instruction, and the vault's owner is a program address only the pool program signs for, and only in swaps | `pool.rt` has three instructions: create, buy, sell | `pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused` |
| P2 | Only a mint's own mint authority (signing) can create a pool for it; so nobody can open a pool for a launch's token before it graduates, and nobody can open a second one after (the mint then has no authority) | pool `create`, NOT_MINT_AUTHORITY (24) | `graduation_attacks_are_refused`, `pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused` |
| P3 | A pool account is initialized once, by whoever holds its key | pool `create` (signer, blank) | `pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused` |
| P4 | A swap pays exactly `swap_out` and respects the trader's slippage limit | `buy`, `sell` | `pool_swaps_match_the_model_and_k_never_falls`, `pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused` |

### Metadata

| # | Invariant | Where | Tests |
|---|---|---|---|
| M1 | Every launch's token has metadata with exactly the name, symbol and URI given, no seller fee, no creators | `create_metadata` | `launch_creates_immutable_metadata` |
| M2 | Nobody can change the metadata: it's immutable, and its update authority is the curve's program address | `is_mutable = false` | `launch_creates_immutable_metadata` |
| M3 | Name 1..32 bytes, symbol 1..10, URI 0..200 | `launch` (BAD_PARAMS, 18) | `metadata_bounds_and_attacks_are_refused` |
| M4 | The metadata program and metadata address are the real ones | `launch` (WRONG_PROGRAM 20, WRONG_ADDRESS 21) | `metadata_bounds_and_attacks_are_refused` |

### Authorities and program addresses

| # | Invariant | Where | Tests |
|---|---|---|---|
| A1 | Mint = program address ("mint", curve); mint authority = ("authority", curve); metadata = ("metadata", metadata program, mint) under that program; pool vault authority = ("authority", pool) under the pool program | `launch`, `check_token_accounts`, pool `create` / `buy` | `launch_creates_a_mint_the_curve_controls`, `attacks_are_refused`, `metadata_bounds_and_attacks_are_refused`, `graduation_attacks_are_refused`, `pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused` |
| A2 | Only the config's admin changes the config | `update_config` | `the_admin_alone_updates_the_config_and_launches_keep_their_terms` |
| A3 | A launch can't use the attacker's own mint or mint authority | `launch` | `attacks_are_refused` |

### Account checks

Every instruction of both programs checks the exact account count and that
no account appears twice (3); the owner (4), size (17) and type tag (9) of
each account the program reads; signer (5) and writable (6) flags; that
accounts are initialized once (8) and only with their key's signature; the
ids of the system, SPL Token, Token Metadata and pool programs (20); that
token accounts are owned by SPL Token and hold the right mint (4, 22); and
instruction data lengths (7). Tests: `attacks_are_refused`,
`graduation_attacks_are_refused`,
`pool_liquidity_cannot_be_withdrawn_and_attacks_are_refused`,
`metadata_bounds_and_attacks_are_refused`. Each attack test also checks
that nothing changed afterwards.

## Trust model

* **Platform admin.** A key compiled into the launchpad
  (`platform_admin()`, the devnet payer key today). Only it can create the
  config, which lives at the program address for ("config"); there is no
  other config a launch may name. It must become a multisig before any
  mainnet use.
* **Config admin.** Can change the config's platform fee (≤ 5%), the most a
  creator may charge (≤ 5%) and the fee recipient. Changes apply to new
  launches only. The admin can't touch a curve's SOL, tokens, fees owed to
  creators, or any pool.
* **Fee recipient.** Can claim the platform's share of fees, and nothing else.
* **Creator.** Picks a launch's terms within bounds, and claims the creator's
  share of fees. Has no power over the mint, the metadata, the curve's
  reserves or the pool.
* **Anyone.** Can trade, and can call `graduate` once a curve sells out.
  The caller pays the rent for the pool account and its vault.
* **Program upgrade authority.** Both programs are deployed with the
  upgradeable loader, and **their upgrade authority is the devnet payer key,
  a single hot key.** Whoever holds it can replace either program and so
  take everything they hold. Before any mainnet use the upgrade authority
  must become a multisig (or the programs be made immutable), and that
  must be stated where users can see it.
* **Token Metadata program.** Trusted to create the metadata as asked. Its
  id is fixed in the launchpad.

## Review findings and fixes

An adversarial review of `launchpad.rt` and `pool.rt` (account checks,
substitution, parsing, arithmetic, lamports, fees, graduation, the pool)
found no critical or high issues, and five others. For each, a test first
reproduced the attack on the old program and failed; it passes on the fix.
Both programs were then upgraded in place on devnet.

| # | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| R1 | Medium | `launch` accepted any config the program owned, and anyone could create one, so a creator could launch under their own config (no platform fee, themselves as recipient) and collect the anti-sniper fee early buyers paid. The test reproduced a creator taking 5 SOL of a 10 SOL buy. F2's claim was false until this fix. | One config, at the program address for ("config"), created only by the platform admin compiled into the program; `launch` requires it. (544e3eb) | `a_creator_cannot_launch_under_their_own_config`, `attacks_are_refused` |
| R2 | Low | SOL sent to a mint's address before its launch made CreateAccount fail, so anyone who saw a curve's key first could block that launch for good. | `create_at_address`: if the address already holds SOL, top it up, then Allocate and Assign, signed by its seeds. Used for the mint and the config. (847b3bf) | `a_prefunded_mint_address_does_not_block_a_launch` |
| R3 | Low | The pool takes whatever its vault holds, so whoever graduated a curve could put tokens in the vault first and open the pool below the curve's closing price (the test saw 1,000 extra tokens go in). | `graduate` refuses a vault that isn't empty (error 26). (c94f700) | `graduation_refuses_a_vault_with_tokens_in_it` |
| R4 | Info | The pool didn't check its vault's delegate, close authority or state. Not exploitable while reserves can't reach zero. | `create` requires no delegate, no close authority, and an initialized account that isn't frozen (error 26). (a26e058) | `a_pool_vault_must_be_a_plain_token_account` |
| R5 | Info | After a call resized an account (the mint, at launch), the helpers found the next account's header from the new length; the only value read from there was the rent epoch passed on in later calls, which the runtime ignores. | Walk the input by each account's original length, recorded in its header padding, as `lib/cpi.rt` in the compiler (rattlec) does. No test can observe it, since the runtime ignores that field. (971e88d) | the whole suite, unchanged |

## Known limitations

* **Not audited, not prover-checked.** The `requires`/`ensures` contracts in
  the source are not yet checked by Rattle's prover; tests are not proofs.
* **Devnet only.** Never deployed to mainnet; no real money involved.
* **The curve closes between selling out and graduating.** Nobody can buy or
  sell on the curve then. `graduate` is permissionless, so anyone can end
  that gap; the app calls it right after the last buy.
* **Graduation costs the caller rent** for the pool account (112 bytes) and
  its vault token account; it isn't reimbursed.
* **Pool price at graduation** matches the curve's closing price only to
  within rounding (a few lamports' worth).
* **Pool fee** is a fixed 0.25%, kept by the pool (so locked with the
  liquidity); there is no protocol share and no way to change it.
* **Tokens or SOL given to a pool or curve** unasked are locked there for good.
* **Delegates.** As with any SPL token, a delegate an owner approves can
  sell the delegated tokens, on the curve or in the pool.
* **Sandwiching.** Trades are open to front-running like any on-chain AMM;
  the slippage limits on every buy and sell are the trader's protection.
* **Compute.** A launch makes three calls (system, SPL Token, Token
  Metadata) and a graduation three (SPL Token, the pool, SPL Token);
  both fit the default 200,000 compute units in tests.
* **Fixtures.** The tests load the Token Metadata program dumped from devnet
  (`tests/fetch-fixtures.sh`); it isn't kept in this repository.

# Launchpad v3: invariants, trust model, review

v3 is two new programs, [`programs/v3/launchpad.rt`](../programs/v3/launchpad.rt)
and [`programs/v3/pool.rt`](../programs/v3/pool.rt), specified in
[`docs/SPEC-v3.md`](SPEC-v3.md), built with rattlec v0.4.0 (`f8f0eee`; before
the v0.4.0 move, and in the reviews below, `3805811`). v2 above is
unchanged and stays deployed. The review below was internal. The frozen
v3 release candidate is covered by [source checks and execution
tests](VERIFICATION.md). Full-program correctness remains unproved.

Tests: [`tests/tests/v3_model.rs`](../tests/tests/v3_model.rs) checks the
reference model ([`tests/src/model.rs`](../tests/src/model.rs)) over random
configs (`V3_CASES`, 100,000 run); [`tests/tests/v3_vm.rs`](../tests/tests/v3_vm.rs)
runs both programs in litesvm with mainnet features and the real SPL Token
and Token Metadata programs, against the model (`V3_VM_CASES`, 400 run).

## Invariants

| # | Invariant | Enforced by | Tests |
|---|---|---|---|
| V1 | A curve's reserve is always `Q(sold)`: what a trade costs or pays depends only on where it starts and ends, so splitting, reordering or round-tripping trades gains nothing | `trade_core` sets `reserve = q(c, new_sold)` | `trading_is_path_independent_and_cannot_be_farmed`, `split_trades_cost_the_same_as_one`, `a_round_trip_returns_exactly_the_cost_less_fees`, `round_trips_extract_nothing` |
| V2 | The quote vault holds reserve + creator fees + platform fees, plus whatever anyone gave it, which no instruction changes | `surplus()` before and after every instruction that moves quote; ACCOUNTING (16) | `random_launches_match_the_model` (after every step) |
| V3 | The base vault holds total supply − sold while trading, vesting + leftover just after graduation, and unvested tokens after, plus whatever anyone gave it, which no instruction changes | `base_surplus()` before and after each trade, graduation and vesting claim; ACCOUNTING (16). Until the second review this was an exact equality, which a single donated token broke for good (S-1) | `random_launches_match_the_model`, `base_tokens_donated_to_the_curve_do_not_block_trading`, `base_tokens_donated_to_the_curve_do_not_block_graduation_or_vesting` |
| V4 | Supply is fixed at launch: the whole supply is minted, then the mint authority is removed; there is no freeze authority | `launch` | `launch_mints_the_fixed_supply_and_records_the_source` |
| V5 | Fees: creator + referral + platform = fee, every fee rounds up, every share rounds down, rates stay within the config's caps | `trade_core`, `rate` | `trading_is_path_independent_and_cannot_be_farmed`, `fee_schedules_stay_between_their_ends_and_only_fall` |
| V6 | The pool opens at no less than the curve's closing price, within 3·10⁻⁶ of it. With Raydium CPMM only the lower bound holds: tokens or SOL sent to its quote vault first raise the opening price, at the sender's cost | config validation (both roundings on at least 2²⁰ units) | `graduation_and_vesting`, `random_launches_match_the_model` |
| V7 | The pool's k never falls; positions are owed no more fees than the pool took; the pool vaults hold reserves + fees owed | `swap`, `settle`, `surplus()` in `pool.rt` | `the_pool_keeps_k_and_pays_no_more_fees_than_it_took`, `random_launches_match_the_model` |
| V8 | Graduation liquidity is locked forever; only its fees can be claimed, by the creator and the fee recipient | `locked` flag, LOCKED (29) | `random_launches_match_the_model` |
| V9 | Vesting pays nothing before graduation + cliff, then linearly, and never more than the allocation | `claim_vesting` | `random_launches_match_the_model` |
| V10 | Only the launchpad, inside `graduate`, can open a pool, and only for that curve's mint | `open` requires the curve authority's signature, which only the launchpad can give | `the_pool_refuses_every_substitution` |

## Account checks

Every instruction of both programs is run through `matrix()`: each
account other than the signers and the caller's own token accounts is
replaced in turn by a fresh key, a byte-for-byte copy at another address, a
copy owned by another program, and the matching account of a second launch
on the same config; each must fail. Then every writable flag and every
signature is removed in turn, every account is duplicated into the next
slot, and finally the real instruction must succeed. Accounts the caller
may choose (their own token accounts, the referrer) are checked to be of
the right mint. Separately tested: re-initialising a config or a curve,
launching on an account the creator doesn't control, pre-funded program
addresses (config, mint, vaults, metadata, pool, pool vaults, positions;
for SPL quote mints only, until the second review showed that a wrapped-SOL
vault treats pre-funded SOL as a balance: S-2),
Token-2022 and fake quote mints, someone else claiming creator fees,
platform fees, vesting or locked pool fees, the leftover going to anyone
but the configured receiver, and unknown or short instruction data.

## Review findings and fixes

Found while building v3, each with the test that shows it:

| # | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| V-1 | High (liveness) | Q rounds up, so a curve can reach its threshold a few tokens before the sale amount. Those tokens then cost nothing, every buy of them failed with ZERO_AMOUNT, and the launch could never sell out or graduate. A buy_exact_out to that exact point would strand any launch | the buy that completes the sale may cost nothing; free tokens can't be sold for anything, since Q depends only on tokens sold | found by `random_launches_match_the_model` (400 launches); the model and spec carry the rule |
| V-2 | High (model) | The reference model narrowed a segment's quote to u64 before the overflow check, so it accepted overflowing configs | check in u128 before narrowing, in the model and the program | `quote_is_monotone_and_the_inverse_is_exact` (100,000 configs) |
| V-3 | Low | Positions were trusted by owner and contents, not by address | each position's address is checked from its seeds and stored bump | `the_pool_refuses_every_substitution` (copy at another address) |
| V-4 | Low (design) | Locked positions keyed by owner would collide when the creator is also the fee recipient, making graduation impossible (duplicate accounts) | they're keyed by role: `("locked-creator", pool)`, `("locked-platform", pool)` | `random_launches_match_the_model` |
| V-5 | Info | Failed account creation came back as CALL_FAILED, hiding ALREADY_INITIALIZED | errors pass through | `config_creation_is_guarded` |
| V-6 | High (liveness) | With wrapped SOL as the quote, no launch could ever graduate. A new wrapped-SOL account's balance is its lamports above the runtime's rent minimum. The programs fund accounts at a fixed 6,960 lamports a byte, above today's minimum, so the pool's new quote vault already held a balance, and `open` required it to hold exactly what the curve moved in. SOL sent to the vault's address beforehand did the same at any rent. Found while first exercising the wrapped-SOL path | `open` counts what the vaults hold before the liquidity arrives and requires them to grow by exactly what the curve moved; anything already there sits outside the books (V2, V7 still hold) | `wrapped_sol_donated_to_the_pool_vault_does_not_block_graduation` (fails before the fix with ACCOUNTING), `random_wrapped_sol_launches_match_the_model` |

## Second review (internal, separate reviewer)

An independent review, by an auditor that hadn't seen the review above,
read the programs from scratch and proved each finding with a test in
Solana's VM. Each fix comes with a regression test that fails on the code
before it.

| # | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| S-1 | Critical | One base token sent to a curve's base vault (a plain SPL transfer, by anyone) stopped every trade, graduation and vesting claim for good: each required the vault to hold exactly what the books said. After sell-out it stranded everything the launch raised. | The base vault is checked like the quote vault: what it holds above the books is recorded before each trade, graduation and vesting claim and may not change (`base_surplus`). Exact amounts still move; donations stay put. (290bf8f) | `base_tokens_donated_to_the_curve_do_not_block_trading`, `base_tokens_donated_to_the_curve_do_not_block_graduation_or_vesting` |
| S-2 | Critical, wrapped-SOL configs | No wrapped-SOL launch could graduate, with no attacker: the pool's new quote vault already held a balance (rent paid above today's minimum shows up as balance in a native account) and `open` required it to hold exactly the curve's amount. SOL sent to the vault's address did the same at any rent. Also found independently while first exercising the wrapped-SOL path (V-6). | `open` requires its vaults to grow by exactly what the curve moves in. (f97e5f1) The programs no longer hard-code rent (6,960 lamports a byte, above today's minimum): every account they create is funded with exactly the rent sysvar's minimum, so a wrapped-SOL vault starts at zero. (e5ea797) | `wrapped_sol_donated_to_the_pool_vault_does_not_block_graduation`, `random_wrapped_sol_launches_match_the_model`, `new_accounts_hold_exactly_the_rent_minimum` (today's rent and the older one) |
| S-3 | Low/Medium | A trader can name their own quote account as the referrer and get the referral share back. | A design choice, kept: referrals are for the apps and bots that route trades, and a platform that doesn't want them sets `referral_share_bps = 0`, which pays a named referrer nothing. | `referrals_can_be_turned_off` |
| S-4 | Low | With metadata policy 2 (the partner may update), a partner couldn't launch on its own config: it had to name itself twice and was refused as a duplicate account. | When the creator is the partner, policy 2 is policy 1 and the launch takes 12 accounts; the app leaves the partner out. (0c5c0ed) | `a_partner_can_launch_on_its_own_policy_2_config` |
| S-5 | Info | The spec described `maxSold` with a step-down the program doesn't take; dust and stuck surplus weren't documented; the quote mint's authority is a trust assumption. | SPEC-v3 gives the closed form the program uses; the limitations below cover dust and donations; the quote mint's issuer was already listed. | spec and docs |

## Changes since the second review (for a third review)

Two new money paths, both after the second review, and not yet reviewed
by anyone but their author. Each is in the spec, the model and the VM
tests, with substitution matrices; this list is where a third review
should start.

**Fees in both tokens** (config option, `fee_mode` bit 4; 416d1e6):

* Buys on such a config pay their fee in base tokens out of the gross
  tokens the curve sells; sells still pay in quote. Exact-in buys take
  `fee = ⌈tokens · rate⌉`; exact-out buys gross up `⌈a · 10⁴ / (10⁴ − rate)⌉`
  and must fit the tokens left (SOLD_OUT otherwise).
* The completing buy may leave the buyer nothing (`net = 0`), like V-1:
  otherwise the last tokens of a sale could be unsellable.
* Base fees accrue on the curve (offsets 280, 288) and are paid from the
  base vault by two new instructions, 10 (creator) and 11 (fee
  recipient), any time, before or after graduation.
* Every base-vault check now counts the base fees owed (`base_owed`), and
  graduation's after-check is vesting + leftover + base fees owed.
* A buy's referral share is paid in base tokens: the referrer account must
  be of the launch's mint for those buys, of the quote mint otherwise.
* fee_mode bits other than the schedule (0–2) and bit 4 are refused.
* Client: a SOL first buy closes the wrapped-SOL account in the same
  transaction.
* Tests: `the_fee_mode_takes_only_its_known_bits`,
  `base_fee_trades_refuse_every_substitution`,
  `base_fee_claims_refuse_every_substitution`,
  `base_fees_survive_graduation_and_donations`,
  `the_completing_base_fee_buy_may_leave_the_buyer_nothing`, the random
  launches in both modes, and the model's books in both tokens.

**LP tokens** (pool instructions 5–9):

* `enable_lp`, by anyone, once per pool: creates an LP mint (authority the
  pool's authority, no freeze authority), a stake vault and an LP state,
  all at program addresses, and mints every existing share into the stake
  vault. Old pools keep working; their positions become staked LP.
* Afterwards tags 2 and 3 refuse (LP_ENABLED); liquidity is added for LP
  (6) and removed by burning it (7). Positions are LP staked (8) and
  unstaked (9); locked positions can do neither (LOCKED), and the stake
  vault never signs a burn, so locked liquidity can't leave.
* Fees of unstaked LP are swept into the quote reserve before anything
  changes the shares or the staked amount. The rounding argument that
  positions are owed no more than the fees taken now covers the sweep
  too: worth checking.
* Checks are deltas, not equalities: LP burned outside the pool or sent to
  the stake vault must not block anything (the S-1 lesson).
* Attack surface to check: the LP mint, stake vault and LP state taken
  from seeds; `check_lp_account` (right mint, never the stake vault);
  delegates burning LP (SPL semantics: the delegate chooses where the
  proceeds go); the sweep's effect on share value; position creation in
  `stake`; anyone calling `enable_lp` on any pool.
* Tests: `lp_tokens_keep_the_books` (model), `lp_tokens_match_the_model`,
  `lp_rules_hold`, `lp_instructions_refuse_every_substitution` (VM).

**Referrer allow-list** (config option, `fee_mode` bit 5; launchpad
instructions 12, 13): answers self-referral (S-3) for partners who want
it. A trade naming a referrer on such a config must carry the partner's
entry for the referrer's owner, checked from its seeds, owner program,
magic, config and owner; the partner alone creates and closes entries.
Surface to check: the 11-account trade form, closing an entry by moving
its lamports, and an entry reused after revoke and re-allow. Tests:
`only_allowed_referrers_are_paid` (with the allow instruction's
substitution matrix), `the_fee_mode_takes_only_its_known_bits`.

**Source sha256** (launchpad: one more 32-byte copy at launch):

* Each launch records the sha256 of the v3 sources (curve offset 296),
  a build-time constant in `ids.rt`, next to the commit it already
  recorded. The page recomputes it from the repository at that commit and
  shows a badge; it is a provenance aid, not a substitute for rebuilding
  ("Verify this program" still compares the deployed bytes).
* Tests: `launch_mints_the_fixed_supply_and_records_the_source`,
  `the_page_hashes_the_sources_as_the_build_does`.

## Third review (internal, separate reviewer)

An independent review of everything from `2f5b9c9` to `5094e74` (fees in
both tokens, LP tokens, the client changes) found no critical, high or
medium issues. Its findings and what was done:

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| T-1 (L-1) | Sweep sandwich: unstaked LP's fees waited in `fees_owed` until the next LP instruction, which added them to the quote reserve at once, moving the price by F/Q; profitable to sandwich once the waiting fees passed about 4·fee_bps of the reserve | Low | Swaps sweep right after taking their fee, so nothing waits: once LP is enabled a swap takes the LP state (checked like every LP instruction) and refuses without it. Cost: 2,277 compute units a swap (13,284 against 11,007) | `swaps_sweep_so_lp_instructions_move_no_price`; the model checks after every step that no fees wait (`lp_tokens_keep_the_books`) and the VM matches it (`lp_tokens_match_the_model`) |
| T-2 (L-2) | `enable_lp` is permissionless and irreversible and migrates every existing position; tags 2 and 3 refuse afterwards; the rent of positions made by staking stays locked. None of this was said where users would see it | Low | Stated in the spec, here, and on the pool page before the button | docs |
| T-3 (I-1) | The app would send a buy that gets nothing (the completing fee-in-tokens buy may leave the buyer 0) | Info | The page refuses a buy whose tokens received is 0 | page |
| T-4 (I-2) | The app closed the wallet's wrapped-SOL account after a SOL trade even if the wallet already had one, unwrapping SOL it held there; the verified badge was cached by commit alone; a comment in `ids.rt` described `source_hash()` wrongly | Info | The page leaves a wrapped-SOL account it didn't open alone, and says so; the badge is kept per commit and per the slots both programs were last deployed in, so any upgrade asks again; the comment says it holds the commit | page, comment |
| T-5 (I-3) | The upgrade-authority risk should be restated for v3 | Info | Restated under the trust model below | docs |

## Fourth review (internal, focused)

A focused independent review of the referrer allow-list (`b2c62fa`) and
of swaps sweeping LP fees (`bf90e03`) found no critical, high or medium
issues. Its findings and what was done:

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| U-1 | `random_launches_match_the_model` overflowed u128 in the test's own assertion that the pool opens no cheaper than the curve closed (`pool_quote · rest²` can pass 2^128). CI never saw it: CI runs the tests with `--release`, where Rust wraps on overflow instead of panicking, so the assertion compared wrapped numbers. The program was not affected | Test | The comparison is exact in 256 bits (`mul256`, with its own test). The tests crate now keeps overflow checks on in release builds, so CI's run panics on any overflow. That turned up a second silent one, in the model test of trading: sells drew from every token sold, base fees included, though traders don't hold the base fees. Sells are now bounded by what traders hold | `mul256_multiplies`; `random_launches_match_the_model`; `trading_is_path_independent_and_cannot_be_farmed`; the whole suite, also at 3,000 model and 150 VM cases, with overflow checks |
| U-2 (L/I-1) | A swap's account count changes from 8 to 9 when anyone calls the permissionless `enable_lp`, breaking integrators that send a fixed 8 accounts, and swaps in flight | Low / Info | Before LP is enabled the swap accepts the LP state as an optional ninth account and ignores it, so a client that always sends nine works on both sides of `enable_lp`. With LP enabled, nine stay required (the sweep needs the LP state, T-1). The spec says to always send nine, or to read the pool's byte 249 | `swaps_sweep_so_lp_instructions_move_no_price`: nine and eight accounts before LP, the same nine after, ten refused |
| U-3 (I-3) | `check_lp` and `check_referrer_entry` derive the account's address although the owner, magic and stored fields already identify it (only `enable_lp` and `allow_referrer` write those magics, at the derived address) | Info | Not changed. Measured: dropping the LP state's derivation saves 1,617 compute units a swap with LP (13,278 to 11,661), but then a program-owned copy of an LP state at another address is accepted (the substitution matrix in `lp_instructions_refuse_every_substitution` fails). Such a copy can't be made on chain, but nothing else in the account refuses it without a layout change (the account doesn't hold its own address), so the derivation stays | `lp_instructions_refuse_every_substitution`, `only_allowed_referrers_are_paid` |
| U-4 | Partner front-running: the partner can revoke an allow-list entry just ahead of a trade naming that referrer; the trade fails with REFERRER_NOT_ALLOWED (33) and the trader loses only the transaction fee | Info | Accepted and documented (trust model below). The page names a referrer only when its entry exists | `only_allowed_referrers_are_paid` (a revoked referrer is refused) |

## Holder rewards review (internal, focused)

An independent review of holder rewards at `4da3c65` found no critical or
high issue. Its findings, each fixed with a test that failed on the code
before the fix and a model change where the money moves:

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| H-1 (M-1) | Just-in-time staking: someone holding tokens stakes, lets a large visible buy run, and claims, all in one transaction or bundle, taking most of that buy's holder share from stakers who held through it (the review's test: 76M of a 99M share). The unstake lock only holds the tokens, not the earning | Medium | A stake is inactive, earning nothing and counted apart (`holder_inactive`), until `activate_slot = stake slot + 2`; it becomes active at the position's first settle at or after that slot (a claim with nothing to pay does it), earning only from then. A transaction or bundle runs in one slot, so a stake in it earns nothing from its trades. Position grows to 136 bytes (`inactive`, `activate_slot`); the lock (150 slots) outlasts the wait | `a_stake_in_the_same_transaction_as_a_trade_earns_nothing_from_it` (before the fix the attacker took 159,673,356 units of the buy's share; now the claim in that transaction is refused, the stake earns 0 then and later, and the passive staker gets the whole share); `a_stake_earns_nothing_before_it_is_active` (model); `holder_rewards_match_the_model` |
| H-2 (L-1) | The minimum stake was an absolute 2^20 units (about one token), so with few stakers a trader could stake a sliver and get much of the holder share of their own fee back (the review proved half) | Low | The minimum active stake is `max(2^20, 0.1% of sale_amount)`; together with H-1 a rebate needs that much staked, locked and active through the trades. The rebate that remains is documented for partners (SPEC-v3, Fee split) | `a_sliver_of_stake_takes_no_share` (before the fix a share of 107,570,166 was taken under the new minimum); `the_split_is_unchanged_without_stakers` |
| H-3 (I-1) | SPEC's argument that the accumulator never wraps was wrong; the real bound is `Σ holder_i / S_i < 2^64` | Info | Restated (SPEC-v3, No overflow): with `S_i ≥ 2^20` the accumulator holds while the shares taken over a curve's life stay below 2^84 quote units, which cannot be reached in practice; past it the u128 addition aborts (the compiler checks u128 arithmetic), so the trade is refused and `holder_settle` can't underflow | `the_accumulator_aborts_rather_than_wraps` (forces the accumulator to 2^128 − 1: the next trade with a share aborts without a custom code) |
| H-4 (I-2) | Rounding dust in `holder_fees` stays owed forever | Info | Documented (SPEC-v3): at most one unit per trade plus one per settle, owed to no one; a sweep would need every position settled, which the chain can't tell | `holder_rewards_keep_the_books` bounds it |
| H-5 (I-3) | A point on the client side, already handled by the holder app work | Info | Already handled in `5efb0d8` (the staking box, the lock and its countdown, the estimate labelled as one); with H-1 the box also shows when a stake starts earning and offers the activating claim | Layout test; the e2e holder steps |
| H-6 | Found in the re-check of the fixes at `76564a4` (which verified H-1..H-3: the just-in-time attack and the top-up path get only the pro-rata amount for stake already active; a waiting stake can't be activated early, unstaked or counted; the minimum holds). A stake becomes active at the owner's first settle at or after `activate_slot`, so a dormant stake can be switched on whenever its owner chooses | Info | Documented (SPEC-v3, Holder rewards): a stake earns from whenever its owner activates it, no earlier than 2 slots after staking. Activating late gains nothing: it earns only from then, an honest staker's share | The re-check; `a_stake_earns_nothing_before_it_is_active` |

Changes since `4da3c65`, for a reviewer: the position layout (120 → 136
bytes; the bump stays at 112, so the address check is unchanged), the
curve's `holder_inactive` at 368, `holder_settle` (now activates), the
holder vault's books (`held ≥ holder_staked + holder_inactive`), the
claim that only activates, and the relative minimum in the trade's split.

## Raydium CPMM graduation review (internal, focused)

An independent review of `graduate_cpmm` and `claim_cpmm_fees` at
`004ce96` (before any devnet deployment), run with the real CPMM program
dumped from devnet. Each finding is fixed with a VM test against that
program; C-1 and H-1's tests failed on `004ce96` (C-1: CPMM's "already in
use", custom 0; H-1: ACCOUNTING, 16).

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| C-1 | Anyone holding a little of the launch's token could create CPMM's canonical pool for its two mints (`("pool", amm_config, mint0, mint1)`, 0.15 SOL) before graduation: `graduate_cpmm` then failed (the address in use) and `graduate` refused the CPMM config, so the curve stayed sold out for good with everything it raised | Critical | The pool state is the launchpad's own PDA `("cpmm_pool", curve)`, passed to CPMM as a signer and signed with its seeds (CPMM accepts any signed pool state); LP mint, vaults and observation follow from it | `a_pool_created_first_at_cpmms_canonical_address_does_not_block_graduation` |
| H-1 | With a wrapped-SOL quote, SOL sent to CPMM's future quote vault address (predictable, also after C-1's fix) is counted in the vault once CPMM makes it a token account, so the exact-equality check after the call failed every graduation | High | The vaults must hold at least their amounts; what left the curve is proved exactly by the surplus checks | `sol_sent_to_cpmms_future_quote_vault_does_not_block_graduation` |
| M-1 | Raydium can make CPMM graduation impossible (disable pool creation, raise the fee, change the program, the AmmConfig size or the fee receiver), stranding sold-out launches | Medium | The curve records `sold_out_slot`; after 216,000 slots (about a day) sold out, `graduate` takes a CPMM launch into pool v3 with the same amounts, at 0.25% (pool v3 uses that when a config's pool fee is 0). The day of dependence on CPMM is documented (SPEC-v3) | `a_cpmm_launch_falls_back_to_pool_v3_after_a_day_sold_out` (pool creation disabled: refused before the wait, pool v3 after it); `cpmm_launches_fall_back_to_pool_v3_after_the_wait` (model) |
| L-1 | `claim_cpmm_fees` fails (CPMM's 6014) when CPMM owes nothing, so tokens sent straight to the authority's accounts waited for the next CPMM fee | Low | A sweep-only mode (data word 1) books what the accounts hold without a CPMM call; the page uses it when they hold anything | `claim_cpmm_fees_can_sweep_without_collecting` |
| I-1 | The instructions use up to about 135,000 compute units | Info | The client sets limits (400,000 for graduation, 300,000 for the collect) | — |

The fallback changes pool v3 (`pool.rt`: the 0.25% for a config without a
pool fee), so deploying this needs both programs upgraded.

**Re-check at `854e698`.** C-1, H-1, M-1 and L-1 verified, nothing
exploitable: every derived address pre-funded with 3 SOL, one at a time
and all at once, in both quote kinds, and graduation succeeds; the
fallback's boundary is exact; either graduation after the other gives
ALREADY_GRADUATED. Three notes, documented in SPEC-v3 (info): the sweep
mode also works on a CPMM launch that fell back to pool v3;
`graduate_cpmm`'s caller pays CPMM's fee unrefunded, so if nobody does,
the fallback gives locked (not burned) liquidity and no CPMM creator
fee: the platform or creator is the expected payer, and the page says
so; vesting starts at the actual graduation slot.

## Changes since the CPMM re-check

* **rattlec v0.4.0** (`eb8d89f`): v3 is built with rattlec v0.4.0
  (`f8f0eee`) instead of rattle-svm `3805811`, with no change to the
  sources: they use no `__` names (now the compiler's own), no adjacent
  variable-length seeds (now refused), and the scratch memory (heap
  offsets below 4 KiB) stays out of the generated code's last 4 KiB
  (`0x3_0000_7000`), where v0.4.0 warns of constant stores. The build
  fails on any warning; there are none. Sizes: launchpad 184,784 to
  182,824 bytes, pool 110,128 to 108,840; every compute path that doesn't
  depend on a random address's bump search is slightly cheaper. The full
  suite, the model at 100,000 cases and the VM's random launches at 400
  pass. "Verify this program" now compiles a launch's commit with the
  compiler that commit pins (`tests/Cargo.toml`), so launches recorded
  before the move still verify (checked against devnet at `76564a4`);
  the vendored v0.4.0 WebAssembly build is the tag's, rebuilt byte for
  byte, and gives the Rust build's bytes. Reviewed (below).
* **Test harness** (`24a5dfc`, test-only): the VM's random launches
  expected a pool add the model accepted to succeed even when the
  provider couldn't pay for it (its base drained); the program rightly
  refused it. Such adds are now expected to fail; the seed that showed it
  runs as a regression test.
* **Token-2022 launch tokens** (`token-2022` branch, not on `main`):
  SPEC-v3, Token-2022 launch tokens; reviewed, with the findings fixed
  on the branch (its own AUDIT.md records them).

* **Dynamic fee** (`1dcb938`, `curve.rt` only): three changes to how the
  volatility is recorded. Every trade used to restart its clock, so trades
  quicker than a half-life kept the fee up; now only a move at least as
  large as the volatility left does. The price was an integer scaled by
  2^16, too coarse at ordinary prices to see most moves; it is now a
  64-bit fraction and an exponent. No account layout, instruction, error
  or config rule changes, and the rate is read as before, so open curves
  and clients need no migration. The launchpad grows from 182,824 to
  187,120 bytes. This replaces the release candidate `2136b11`, which was
  never deployed to devnet. An AI-assisted internal review of the
  first draft found nothing above low severity. Its findings: a small
  trade could make a large move's volatility halve early (fixed); a config
  whose segments don't join up in price lets tiny trades across the
  boundary raise the dynamic fee, up to its cap (documented in SPEC-v3);
  and the tests missed two faults at extreme prices (now caught). A trade
  that moves the price by under 1 bps still records nothing (accepted).

* **Full internal audit of `1dcb938`** (AI-assisted, three separate
  reviewers: trading, the pool and graduation, the backend and tools).
  No finding above informational in the programs, which are unchanged.
  Their minor points are in the limitations below, or for the next program
  change: `sell_exact_out` of 0 can fail without an error code (nothing
  moves). New VM tests cover launches at the config limits, addresses sent
  SOL ahead of time, a 10 MB curve account and the pool's share value,
  checked without the model. In the tools, a keypair file in the wrong
  format was printed in the error, and a reply lost while creating a buffer
  hid its address; both fixed, with tests. `deploy.mjs` now needs the
  audited build's digest on mainnet. 100,000 random programs compiled with
  the pinned rattlec `f8f0eee` behaved as its reference interpreter does.

* **Config limits and creator transfer** (`ea01b97`, `ccd7b02`):
  `create_config` accepted a volatility half-life, fee period, vesting
  cliff or vesting duration of any length, so a mistyped one could hold a
  launch's fee up or its creator's tokens for good. An exponential fee
  with steps too small to reach its end could stay near its opening rate.
  The zero address was accepted as fee recipient or leftover receiver,
  whose funds nobody could claim. None of this let anyone take funds. All
  are now refused: at most 216,000 slots for the half-life, 788,400,000
  for the others, and an exponential fee must reach its end within 64
  steps. Existing configs keep working. The new instruction
  `transfer_creator` (19) hands a curve's creator rights to another key,
  and both keys sign (SPEC-v3, Creator transfer). No account layout or
  error changes. The launchpad grows from 187,120 to 188,760 bytes; the
  pool's code is unchanged but embeds the new commit and source digest.
  This replaces the release candidate `1dcb938`, which was never deployed
  to devnet. The changes are tested in the VM. A separate AI-assisted
  review of the first draft found no way to take or strand funds with a
  transfer. It found the exponential fee gap (fixed), warnings that named
  the wrong holder after a second transfer (fixed) and missing tests
  (added).

Devnet is unchanged: both programs at `76564a4`.

### The rattlec v0.4.0 move review (`eb8d89f`)

An independent review of the move found no blocking problems. It checked
that the build gives 182,824 and 108,840 bytes, that the bytes on devnet
reproduce from `76564a4` with `3805811`, that the vendored v0.4.0
WebAssembly build is the tag's, and that "Verify this program" can't be
made to show a false ✓. Its findings, all in the page's verify:

| # | Finding | Fix |
|---|---|---|
| L1 | Launches recorded at the first v3 commits (`0a7f8f7`, `23f3e47`), which pin the compiler by tag, not rev, no longer verified ("none found"). | The tag resolves through that commit's `tests/Cargo.lock` (`ce7a846` for v0.1.0), compiled with `rattle_svm-0.1.0.wasm`, the file the page carried then, checked to give the Rust `ce7a846` build's bytes for both commits' programs; a compiler the page doesn't carry is said so plainly. (`38e645b`) |
| L2 | The vendored compilers weren't checked before loading. | Each one's sha256 is recorded and checked with `crypto.subtle` first; a different copy is refused. (`38e645b`) |
| I3 | GitHub serves a fork's commits under this repository's path, so a launch could record a commit only a fork has. | The page asks GitHub's compare API (anonymously) for `main...<commit>` and verifies only a commit on main; otherwise it says "not on the repository's main branch". (`2136b11`) |
| I4 | The commit message's sizes were 32 bytes off. | Text only; the sizes above are right. |
| Nit | Compilers passed as bytes were cached under one key. | Cached by their sha256. (`89ea343`) |

## Trust model and known limitations

* **The upgrade authority can change everything.** Both v3 programs are
  upgradeable, and one key (the deployer's, on devnet) can replace their
  code at any time: every invariant here holds only for the code that is
  deployed. "Verify this program" and the badges check the deployed bytes
  at the moment they run, not afterwards. A real deployment would put the
  authority behind a multisig and a timelock, or make the programs
  immutable.
* **Partners set the terms.** A config is the partner's and fixed once
  created: fee schedule, shares, curve, supply, vesting and recipients.
  Creators choose a config; traders should read it (the app shows it).
* **The quote mint's issuer.** A quote token with a freeze authority (USDC
  has one) can be frozen by its issuer, curve vaults included, which would
  stop that launch. SOL launches use wrapped SOL, which has none.
* **Self-referral.** Without the allow-list the referrer is any account the
  trader names, so a trader can refer themself and keep the referral share:
  a discount of at most `referral_share` of the non-creator fee, by the
  partner's choice. A platform that doesn't want that sets
  `referral_share_bps = 0`, or turns on the referrer allow-list.
* **The partner controls the allow-list at any time** (U-4). Revoking an
  entry just ahead of a trade that names that referrer makes the trade
  fail (REFERRER_NOT_ALLOWED); the trader loses only the transaction fee,
  and can trade again without the referrer. The page leaves out a referrer
  whose entry doesn't exist.
* **Holder rewards rebate a trader's own fee** to the extent they stake
  (H-2): a staker earns the holder share of every trade, theirs included.
  It takes at least 0.1% of the sale staked, locked for 150 slots and
  active before the trade; a partner who doesn't want it sets no holder
  share.
* **Donations and dust stay put.** Tokens or SOL sent straight to a curve's
  or a pool's vaults sit outside the books for good: no instruction pays
  them out.
  Rounding dust (always in the curve's or pool's favour) stays the same way.
* **Anyone can graduate** a sold-out launch and pays the pool's rent;
  amounts are fixed by the config, so the caller can't change them.
* **The caller pays Raydium's creation fee as it is when the transaction
  runs.** `graduate_cpmm` takes no limit on it, so if Raydium raised it
  just before, the caller pays the new fee. Graduate from a wallet that
  holds little more than one graduation costs.
* **CPMM fee claims need AmmConfig to keep its size** (236 bytes), the
  sweep-only mode included. If Raydium changed it, those claims would fail
  until the launchpad is upgraded, so change this check before ever making
  the program immutable.
* **A partner can spoil a revoked referrer entry**: sending rent back to it
  in the transaction that revokes it leaves an account that can't be
  allowed again. Trades refuse it, and only the partner can do this.
* **Fees in both tokens are a partner's choice** per config; base fees and
  base referrals are paid in the launch's own token.
* **Unstaked LP earns part of its fees.** Its fees go to the reserve,
  shared by all LP; staked LP earns its whole share. Stake to earn it.
* **LP burned outside the pool** is gone: its share of the reserves
  passes to every other LP.
* **Token-2022** mints are refused, for quote and base.
* The release still needs an independent audit. Current Rattle proofs
  cover fee rounding and an arithmetic model under stated assumptions.
