# Mainnet runbook: launchpad v3 and pool v3

What going to mainnet would take, in order. **Nothing here has been done
on mainnet.** The programs run on devnet only. They have had internal
reviews, no third-party audit, and their contracts are not machine-checked.
This runbook is the plan for when that changes. It is not a statement
that they are ready.

The freeze candidate is `main` at `2136b11` (the program sources there are
the ones reviewed). Token-2022 launch tokens are on the `token-2022`
branch and outside its scope.

## 0. Before anything: gaps that must close first

These aren't done, and each one blocks a mainnet deploy:

1. **An external audit** of the exact commit to be deployed, by people who
   didn't write it and audit Solana programs for a living. Give them
   [`SPEC-v3.md`](SPEC-v3.md), [`AUDIT.md`](AUDIT.md), the compiler version
   (rattlec v0.4.0, `f8f0eee`, pinned in `tests/Cargo.toml`) and the tests.
   Fix what they find, have the fixes reviewed, and deploy the commit they
   signed off.
2. **The launchpad's and the pool's own mainnet ids** (new program
   keypairs, generated offline: the user's decision) go into
   [`programs/v3/ids.rt`](../programs/v3/ids.rt) in a commit of their own.
   *Done:* Raydium CPMM's mainnet values. `V3_CLUSTER=mainnet cargo run
   --release --example build` names `CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C`
   and its fee receiver `DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8` in
   place of devnet's (`compile_v3_for`), and nothing else changes:
   `tests/tests/v3_mainnet.rs` checks that every differing byte lies
   inside those two constants and that putting devnet's back gives the
   devnet build. Every CPMM VM test also runs on the mainnet build against
   mainnet's CPMM program and AmmConfig 0, dumped read-only by
   `fetch-fixtures.sh`. Raydium's program refuses to run at another id
   (Anchor's DeclaredProgramIdMismatch, 4100, tried), so the devnet binary
   can't stand in. Mainnet's AmmConfig 0 has a creator fee of 500 per
   million (devnet's has 2,500). SPL Token, Token Metadata, Associated
   Token and the system program have the same ids on both clusters.
3. *Done:* **a first-deploy tool.** [`app/scripts/deploy.mjs`](../app/scripts/deploy.mjs)
   writes a buffer, creates the program account and deploys it with a
   maximum length (`DeployWithMaxDataLen`) in one transaction, reads the
   bytes back, and can hand the upgrade authority to a multisig's vault
   (`--authority`), reading that back too. It prices every step from the
   cluster's rent first (`DRY_RUN=1` stops there). On mainnet it refuses
   without `--i-know-this-is-mainnet` and `CONFIRM=<program address>`.
   [`app/test/deploy_local.sh`](../app/test/deploy_local.sh) tests it,
   with `upgrade.mjs`, against a local `solana-test-validator` only. That
   validator must be Agave 4.x: these programs are sBPF v3, which 3.1's
   validator can't load ("sbpf_version ... not enabled"), even with
   devnet's features cloned. Devnet and mainnet both have SIMD-0500
   active (no new deploys of sBPF v0 to v2; mainnet since epoch 1111, read
   on 2026-12-19), so v3 is what they deploy; devnet runs these programs.
   The tool has not been run against devnet or mainnet.
4. *Done:* **compute limits and priority fees in the page.** Before a
   wallet signs, each transaction is simulated for the compute it uses
   (the limit is that plus 15% and 10,000, at most 1,400,000; a failed
   simulation keeps the limit the transaction had), and priced from
   `getRecentPrioritizationFees` for the accounts it writes. The header's
   Priority control picks Off, Normal (the median recent non-zero fee) or
   Fast (the 75th percentile), and the page remembers it. The fee is
   capped at 0.001 SOL a transaction, and the confirmation shows what it
   cost. [`app/test/priority_v3.mjs`](../app/test/priority_v3.mjs) tests
   the rules offline (in CI) and, given a local validator, a real
   simulation and fee query. Before mainnet, decide whether the cap and
   the levels suit the RPC provider's own fee estimates.
5. **The platform's own keys** (see 3 below): created, held as described,
   and tried on devnet.

## 1. Build and check the bytes

```console
git checkout <audited mainnet commit>
cd tests && ./fetch-fixtures.sh && cargo test --release --locked
cargo run --release --locked --example build   # target/deploy/{launchpad,pool}-v3.so
```

The build records the commit in each program (`source_hash()`) and the
sources' sha256, and refuses uncommitted program sources. Build twice, on
two machines; the bytes must match. Record both programs' sha256 and size
in the release notes.

## 2. Deploy order

1. **Pool v3, then the launchpad**, each from a fresh deployer key that
   holds only what the deploy costs. Read on mainnet on 2026-12-19, rent
   was about 2.58 SOL per 1,000,000 bytes: 0.471 SOL for the launchpad's
   data account at its current size (182,824 bytes) and 0.281 SOL for the
   pool's (108,840). The deploy buffer costs as much again for a moment
   and is refunded. Reserve some room for upgrades, and price it all from
   `getMinimumBalanceForRentExemption` just before sending; the devnet
   upgrade script prints the same calculation.
2. **Check the deployed bytes** of each against the build:
   `rattle verify <program-id> --cluster <mainnet RPC> --so target/deploy/<name>-v3.so`,
   and the page's "Verify this program" once a launch exists.
3. **Hand both upgrade authorities to the multisig** (section 3) before
   any config exists, and check them with `rattle authority show`.
4. **Create the configs** (section 4).
5. **Open the page** with a mainnet RPC (`v3.html?rpc=<url>`) and check
   that it lists only the platform's configs before announcing anything.

Make one small real launch on your own config first and take it all the
way through graduation, with amounts you can afford to lose. Run devnet
on the same commit, with the same scripts, the day before.

## 3. The upgrade authority: a multisig with a timelock

Whoever holds the upgrade authority can replace either program and take
everything it holds. On devnet that is one hot key. On mainnet it must
be either:

- **A multisig with a timelock** (recommended while the programs may need
  fixes): an established, audited multisig program (Squads v4 has both a
  threshold and a time lock). Use several signers on separate devices and
  a time lock long enough for users to see an upgrade coming and leave
  (days, not hours). Hand both programs to the multisig's vault address
  with Rattler's tooling:

  ```console
  rattle authority show <program-id> --cluster <mainnet RPC>
  rattle authority transfer <program-id> --to <vault-address> \
      --cluster <mainnet RPC> --keypair deployer.json --i-know-this-is-mainnet
  rattle authority show <program-id> --cluster <mainnet RPC>
  ```

  Read the vault address from the multisig's own app: the new authority
  doesn't sign the transfer, so nothing else proves the address is right.
  Before the mainnet transfer, do the whole path on devnet: transfer, then
  one upgrade through the multisig with its time lock.
- **Immutable** (`rattle authority make-immutable`): nobody can ever fix a
  bug in place. Only once the programs are done. Then a fix means new
  programs and users moving to them.

After the transfer, the deployer key can't change anything; retire it.

The page's audit-trail links and this runbook should name the authority
(the vault address and its threshold and time lock) where users can see
it.

## 4. Configs

Anyone can create a config, and the creator is its partner
(`create_config`, the config at `("config", partner, id)`). A config is
**fixed once created**: fees, shares, curve, supply, vesting, recipients
and the graduation target can't change. The partner's only later power is
the referrer allow-list (`allow_referrer`, `revoke_referrer`). Getting a
config right means:

- **Partner**: the key that creates it and manages the allow-list. Use a
  dedicated key, or the multisig if the allow-list is used.
- **Fee recipient**: receives platform fees and owns the platform's LP
  position. Use a multisig vault, not a hot key.
- **Leftover receiver**: the owner of the account that gets unsold
  tokens at graduation.
- **Quote mint**: wrapped SOL (`So11111111111111111111111111111111111111112`,
  no freeze authority) or a stablecoin. USDC has a freeze authority: its
  issuer can freeze a curve's vault and stop that launch (AUDIT, trust
  model).
- **Fees**: the schedule (fixed, linear or exponential decay), the
  dynamic fee, the creator's and the referrer's shares, the holder share,
  and the migration fee, within the bounds in SPEC-v3 (Config). The page's
  platform console previews them before sending.
- **Graduation**: pool v3 (the pool fee is 1..=1,000 bps), or Raydium CPMM
  (the pool fee 0; CPMM's AmmConfig sets it), with the LP locked or
  burned. A CPMM launch that hasn't graduated 216,000 slots (about a day)
  after selling out may graduate into pool v3 instead, at 25 bps.

### Raydium CPMM on mainnet (checked on chain, read-only, 2026-12-19)

From Raydium's developer addresses page and the `raydium-cp-swap` source
(`programs/cp-swap/src/lib.rs`), then read from mainnet (genesis
`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`):

- Program `CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C`: executable, owned
  by the upgradeable loader.
- Create-pool fee receiver `DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8`:
  an SPL Token account of wrapped SOL (owner
  `GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ`, CPMM's admin).
- AmmConfig PDA `("amm_config", index as 2 bytes big-endian)`. Indexes
  0–25 exist (26 accounts, each 236 bytes, none disabled; the docs list
  21, so read the chain, not the docs). Each has a create-pool fee of
  0.15 SOL, a protocol fee of 12% of the trade fee and a fund fee of 4%.
  Rates are per 1,000,000:

| Index | Address | Trade fee | Creator fee |
|---:|---|---:|---:|
| 0 | `D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2` | 2,500 (0.25%) | 500 |
| 1 | `G95xxie3XbkCqtE39GgQ9Ggc7xBC8Uceve7HFDEFApkc` | 10,000 (1%) | 500 |
| 2 | `2fGXL8uhqxJ4tpgtosHZXT4zcQap6j62z3bMDxdkMvy5` | 20,000 (2%) | 500 |
| 3 | `C7Cx2pMLtjybS3mDKSfsBj4zQ3PRZGkKt7RCYTTbCSx2` | 40,000 (4%) | 500 |
| 4 | `BhH6HphjBKXu2PkUc2aw3xEMdUvK14NXxE5LbNWZNZAA` | 5,000 (0.5%) | 500 |
| 5 | `BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP` | 3,000 (0.3%) | 500 |
| 6 | `B5u5x9S5pyaJdonf7bXUiEnBfEXsJWhNxXfLGAbRFtg2` | 15,000 (1.5%) | 500 |
| 7 | `ESLj2Rzmvn3RhDo4Z18hY1wYmGyC9xM4ZtRXhvoFkDAi` | 25,000 (2.5%) | 500 |
| 8 | `EUZHCdd8H7nueb2wLpxUqyuemdbe8TUxfCWcxVfARvgw` | 2,500 | 5,500 |
| 9 | `LNmHRmMvk9kmtepfTSr98kqGLThd61kH1DPWf2cVRaC` | 2,500 | 7,500 |
| 10 | `Bq9YmSkZ6f13L4rPsx9MxSXuyPfKCBbvrbvarKti1LdG` | 5,000 | 4,000 |
| 11 | `CRRS5ieQmBrZjWhcj99JuGrT5tyuWDaGAXLXLFjbAtjQ` | 2,500 | 10,000 |
| 12 | `61GwTFRpjM3emvpnNoMT54oKnmjrQF6m1UQxmZRZQFRZ` | 3,000 | 12,000 |
| 13 | `9UQpPzgjju8DhHGcdnGDuXck4VGnHzGhRxT2NmEr6aS8` | 300 | 9,700 |
| 14 | `52MZUkNsRYzP4gn2mCaLTVtJQy2tpoF79hp5K1HhAxxX` | 7,500 | 5,000 |
| 15 | `GtdipqAcw8eAYxGcANs3vpN7UaN7UH7u89Kd8wPqLThd` | 5,000 | 7,500 |
| 16 | `FMmwToGqT9iwDgsqvzLg65vcKSzKme4szbWqX1kyCBCJ` | 50 | 14,950 |
| 17 | `2vYYfNHJqfWMFNJThADkXPWTsLBcLjihAp9maaXpfMpa` | 4,000 | 8,500 |
| 18 | `EwJc3KbDCfJyvCtTpLd58PMPkNBUMHnPioRLKHL3sQh1` | 7,000 | 8,000 |
| 19 | `GwHmAEmoVeF1UAhNcMsbGsEURUTvS4S1b2ZCr1CbAvP7` | 3,500 | 6,500 |
| 20 | `627Jx6eN61TrdgMFSQt1QxvAmYWHXmzVA8M9FsKFtdkX` | 2,500 | 12,500 |
| 21 | `DDjMX8BNVQjprycffhhPFgWaL1SVx6nB8wBVrkcPaskt` | 2,000 | 19,000 |
| 22 | `9bVov41zAY4L81MkFzqPYirqyh2jDktxys2RdDd6Y4vq` | 2,000 | 11,100 |
| 23 | `2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB` | 2,000 | 21,053 |
| 24 | `J8i7womMuz77H2TayV9bQ1FoxnD7nSDkaBNf5vjoBHjU` | 2,500 | 17,500 |
| 25 | `vzuWpAaK5JxW5nuL5n6AsKJwcNb6KBKD7GGgXJEZNoB` | 2,000 | 20,500 |

These are Raydium's accounts and Raydium's admin can change them. Read
the chosen index again just before creating a config. A config names its
index for good, and if that AmmConfig is disabled later, its launches
fall back to pool v3 after the waiting period. Index 0 (0.25%) matches the
fallback pool's fee and is the plain choice.

## 5. RPC

- Not the public `api.mainnet-beta.solana.com`: it is rate-limited and
  not for production. Use a paid provider, ideally two, for the page and
  for the scripts.
- The page needs `getProgramAccounts` with `dataSize` filters on the
  launchpad (configs and curves), `getSignaturesForAddress` (a launch's
  trades), and ordinary account reads. Some providers restrict
  `getProgramAccounts`; check before choosing one, and plan an indexer
  once launches number in the thousands.
- Confirm every transaction, and retry with a fresh blockhash, not the
  same signed transaction forever. Keep API keys out of the repository and
  out of the page where possible (a proxy in front).

## 6. Monitoring

What to watch, and how often:

- **Sold-out curves that don't graduate.** List the curves (`dataSize`
  384) with state 1 (SOLD, offset 168) and the slot they sold out in
  (offset 376). Anyone can call `graduate` or `graduate_cpmm` and pay the
  rent, so a curve that stays SOLD means nobody did. Alert after an hour.
  Run a crank that graduates them, and budget about 0.2 SOL per CPMM
  graduation (CPMM's 0.15 SOL fee and rents). For a CPMM launch, also
  watch for its AmmConfig being disabled: those launches can only
  graduate into pool v3 after 216,000 slots.
- **Fee vaults and the books.** For each curve, the quote vault must hold
  at least its reserve plus the fees it owes, and the base vault at least
  the unsold tokens, vesting and base fees (SPEC-v3, Invariants; the VM
  tests check the same equations). Do the same for pool v3's vaults
  against `quote + fees_owed` and `base`. Alert on any shortfall: it would
  mean a bug.
- **Failed transactions.** The share of failed transactions per
  instruction, grouped by the program's error code (`AUDIT.md` lists
  them). A jump in one code is the first sign of a broken client, an RPC
  problem or someone probing.
- **The authorities and the bytes.** A scheduled `rattle authority show`
  for both programs and a scheduled `rattle verify` against the release's
  build. Alert on any change.
- **The quote mint.** A frozen curve vault (a USDC freeze) stops that
  launch; watch the vaults' state.
- **The payer of any crank**: alert on low SOL.

## 7. Incident response: what can and can't be stopped

Be clear about this, to users and internally:

- **There is no pause.** Neither program has a pause switch, an admin
  that can halt trading, or a way to move users' funds. A config can't be
  edited or disabled once created, and a curve can't be stopped.
- **The partner can only** allow or revoke referrers on its own configs.
  The page can stop *showing* a config or a launch, but anyone can still
  trade it directly on chain.
- **The only real lever is an upgrade**, through the multisig and its
  time lock. With a time lock of days, a fix lands days later; a time
  lock is a trade between users' safety from the authority and the speed
  of a fix. A multisig can be set up with a shorter emergency path, which
  users must then trust as well; say so if it exists.
- **An emergency pause is a choice the user could make; it isn't built.**
  A trading halt held by a multisig (trades and graduations refused while
  it is set; claims and withdrawals still open, or not) would let a bug
  be contained in minutes instead of waiting out the time lock. The
  trade-off:
  - *Safety:* a live exploit can be stopped before the upgrade that fixes
    it lands, and the time lock on upgrades can stay long.
  - *Trust:* whoever holds the pause can freeze every launch at will, for
    example in the middle of a sale, or selectively. Users must trust the
    holders not to; "nothing can be paused" stops being true, and the
    claims below change with it. A pause that also blocks claims or
    withdrawals is a stronger power still.
  - *Design questions if chosen:* who holds it (a separate, smaller
    multisig than the upgrade authority, or the same); whether it can
    only halt and never move funds; whether claims and withdrawals stay
    open while halted; whether it expires on its own after a fixed time;
    and stating all of it where users see it. It would be a program
    change, with its own spec, model, tests and review.
- **If the programs are immutable**, nothing can be fixed in place. The
  response is to warn users, take the configs off the page, and deploy new
  programs.
- **When something is wrong**: confirm it on devnet or in the VM tests
  first. Take the affected configs off the page. Tell users plainly what
  is affected and what isn't. Prepare the fix with a failing test first,
  have it reviewed, upgrade through the multisig, and publish the commit
  and `rattle verify` output.
- Publish a security contact (a `SECURITY.md`) and how to report privately
  before launch, and decide in advance who is woken up and who holds the
  multisig keys.

## 8. Honest claims

What may be said, and what may not, wherever the launchpad is described:

**Say:**
- "Built in Rattle, compiled with rattlec v0.4.0. The source is public and
  every launch records the commit its programs were built from; the page
  rebuilds that commit and compares the bytes with the deployed program."
- "Reviewed internally (see AUDIT.md for the findings and fixes)." Once
  it is audited: "Audited by <firm> at commit <sha> (report link)", only
  for that commit.
- "The upgrade authority is a <n>-of-<m> multisig with a <d>-day time
  lock at <address>" (or "The programs are immutable"), once it is.
- The limits in AUDIT.md's trust model: the quote mint's issuer can freeze
  vaults, partners set the terms, nothing can be paused, and so on.

**Don't say:**
- "Audited", "secure" or "safe" without an audit of the deployed commit.
- "Formally verified" or "proven": the contracts aren't machine-checked.
- "Decentralized" or "trustless" while an upgrade authority exists.
- "Can be paused" or "funds are protected": there is no pause, and no
  one can return lost funds.
- Anything that suggests it has run on mainnet before it has.
