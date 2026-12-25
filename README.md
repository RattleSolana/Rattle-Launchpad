# Rattle Launchpad

Solana programs, a Node.js client and a command-line operator for launching
fixed-supply SPL tokens on a dynamic bonding curve. Create a token and
make its first purchase in one transaction. At sell-out, anyone can
fund graduation to **Raydium CPMM tier 0**. The same operator then
quotes and trades against the recorded pool. Verify balances at a
confirmed slot and reconcile the graduation deposits and LP burn or lock
against the transaction signature. This repository is backend-only.

**Deployment status** — The full flow runs on a local validator. Public
devnet still runs `76564a4`, which predates Raydium graduation. The CLI
checks both deployed programs and refuses the Raydium flow there until an
upgrade. The reviewed program sources on `main` remain frozen at
`ccd7b02`. There has been no third-party audit or mainnet deployment.

## Try a complete launch locally

Use Node 20 or later, stable Rust, Git and Agave 4.x. The test loads the
Solana programs, Token Metadata and Raydium fixtures, funds temporary
wallets from a local faucet and removes the ledger, keys and worktree on
exit. It needs no wallet or devnet SOL. The first fixture download reads
public chain data. Run from a clone with the full Git history.

```sh
cd backend
npm ci --ignore-scripts
npm test
npm run e2e:local
```

Set `SOLANA_TEST_VALIDATOR` to the Agave 4.x validator binary if needed.
Keep `solana` on PATH for fixture downloads. The local test covers
a test SPL quote mint, SOL, first purchases, trades, sell-out, graduation,
locked and burned LP, both swap directions, referral payments, staking,
vesting and separate fee recipients. Run `npm run e2e:release` for the
full rehearsal including the upgrade from `76564a4`. The test carries
live positions across the upgrade, checks that they still work and
rehearses first deployment at fresh local addresses.
See [what is verified](docs/VERIFICATION.md)
for the Rattle source proofs and their limits.

## Plan a launch

The operator prints JSON. Amounts are unsigned decimal strings in raw mint
units. SOL uses lamports. All times in curve terms use slots. Set
`PARTNER`, `CREATOR` and `TRADER` to the signers' **public addresses**.
The partner chooses a unique integer ID and immutable terms. After config
creation, anyone can launch under that config.

```sh
# Run from backend/. Preview is offline. Status reads the selected RPC.
node scripts/launchpad.mjs preview --payer "$PARTNER" --id 1 --terms examples/sol-devnet.json
node scripts/launchpad.mjs status
```

[The example](backend/examples/sol-devnet.json) uses six decimals. It
sells 750 million of one billion tokens and reserves the other 250 million
for a pool backed by 0.03 SOL. Its curve trading fee falls linearly from
5% to 1% over 1,500 slots. The creator receives 30% of these fees. The
platform receives the rest. The Raydium creator fee splits equally. LP
tokens stay locked by default. The example is intended for tests.

Each of up to 16 segments supplies `[cumulativeTokensSold, virtualQuote,
virtualTokens]`. Within a segment, selling `x` base units adds
`ceil(virtualQuote × x / (virtualTokens − x))` to the reserve relative to
the segment start. The final reserve sets the raise target. The program
derives pool inventory from the closing price, after any migration fee.
The preview reports the sale, vesting terms, pool inventory and leftover.
Optional `feeRecipient` and `leftoverReceiver` default to the partner.
Read the [specification](docs/SPEC-v3.md) before changing terms.

## Operate the launch

The examples below simulate individual actions on a **compatible, funded
test cluster**. Set `RPC` to its HTTP endpoint. The default is public
Solana devnet. The operator accepts devnet and local validators. Read-only
commands need no key. Each write simulates first and stops unless you add
`--execute` and provide `KEYPAIR` as the path to a matching test signer
outside the repository. These controls apply to `scripts/launchpad.mjs`.
Deployment tools and older integration scripts have separate interfaces.

```sh
node scripts/launchpad.mjs config --payer "$PARTNER" --id 1 --terms examples/sol-devnet.json
# Read back the submitted config address as CONFIG and inspect its terms.
node scripts/launchpad.mjs terms --config "$CONFIG"
node scripts/launchpad.mjs launch --payer "$CREATOR" --config "$CONFIG" \
  --name "Example" --symbol "EX" --first-buy 1000000
# Use CURVE from the submitted launch. Simulation uses a fresh temporary mint.
node scripts/launchpad.mjs show --curve "$CURVE"
node scripts/launchpad.mjs quote --curve "$CURVE" --side buy --amount 1000000
node scripts/launchpad.mjs trade --payer "$TRADER" --curve "$CURVE" \
  --side buy --amount 1000000 --min-out "$MIN_OUT"
```

- A launch creates metadata, mints the whole supply and removes mint
  authority in one transaction. `--uri` supplies an optional metadata URI.
  An optional `--first-buy` uses the quoted output as its minimum.
- A buy spends quote units. A sell spends launch-token units. Use the
  quote's `out` and your slippage tolerance to choose a positive
  `MIN_OUT` in output units. A final curve buy charges only the amount
  needed to sell out. Pre-existing wrapped SOL accounts remain open.
  On a base-fee launch, the last unit can go entirely to fees. The
  optional [finish command](docs/SETTLEMENT.md#finish-a-sale-with-no-net-output)
  handles that case with a separate spending limit.
- While sold out, trading stops. **Graduation needs a separate transaction.**
  Anyone may pay. Use `ready` to list sold-out curves for one config, then
  choose either a specific curve or its oldest ready launch.

```sh
node scripts/launchpad.mjs ready --config "$CONFIG"
node scripts/launchpad.mjs graduate --payer "$PARTNER" --curve "$CURVE"
node scripts/launchpad.mjs graduate-ready --payer "$PARTNER" --config "$CONFIG"
```

Both graduation commands need `--max-funding <lamports>` when submitting.
The operator checks the estimated upfront total against this limit before
signing. It includes Raydium's creation fee, a 0.05 SOL rent allowance,
any missing leftover account and network fees. Unused allowance returns
to the payer. This is a client-side estimate. The program reads the live
Raydium fee at execution. `graduate-ready` handles at most one curve per
invocation and exits without spending when none are ready.

Raydium sets a short opening delay. After it opens, use the same `quote`
and `trade` commands in either direction. `collect` credits the Raydium
creator fees to the curve. Each recipient claims its own share.

```sh
node scripts/launchpad.mjs collect --payer "$PARTNER" --curve "$CURVE"
node scripts/launchpad.mjs claim --payer "$CREATOR" --curve "$CURVE" --role creator
node scripts/launchpad.mjs claim --payer "$FEE_RECIPIENT" --curve "$CURVE" --role platform
node scripts/launchpad.mjs vest --payer "$CREATOR" --curve "$CURVE"
```

`transfer-creator` hands a launch's creator rights to another key, with the
fees and vesting not yet claimed. Both keys sign. The command is for keys
you hold yourself: set `NEW_CREATOR_KEYPAIR` to the new creator's keypair
file. To hand over to someone else, never share a key file. Build the
transaction with `transferCreatorPlan` and have each wallet sign it.

```sh
node scripts/launchpad.mjs transfer-creator --payer "$CREATOR" --curve "$CURVE" --new-creator "$NEW_CREATOR"
```

The [settlement guide](docs/SETTLEMENT.md) covers vesting, holder
rewards, referral accounts and the final unit of a sale.

The frozen program also permits a separate instruction to graduate to the
original Pool v3 after 216,000 sold-out slots. The operator never initiates
that fallback. If another caller uses it, `show` reports the fallback and
Raydium swaps and fee collection are unavailable for that launch.

## Integrate and verify

```sh
node scripts/launchpad.mjs verify --curve "$CURVE"
node scripts/launchpad.mjs verify --curve "$CURVE" --graduation-signature "$GRADUATION_TX"
node scripts/launchpad.mjs receipt --signature "$SIGNATURE"
```

- [Verify a launch](docs/VERIFY-LAUNCH.md) explains the JSON report.
  Check both the exit code and `ok`. With a graduation signature the
  verifier checks the historical transfers as well as current custody.
  `receipt` reports actual balance changes and the execution slot.
- [Verification scope](docs/VERIFICATION.md) distinguishes machine-checked
  fee rounding, segment offsets and arithmetic models from VM and
  validator tests.
- [Operations](backend/operations.js) builds unsigned plans.
  [Transactions](backend/transactions.js) prepares and submits them.
  [Raydium](backend/raydium.js) reads reserves and computes exact-input swaps.
- [The v3 client](backend/launchpad_v3.js) also exposes exact-output trades
  and older Pool v3 operations.
- [Maintainer handoff](docs/HANDOFF.md) covers builds, checks, branch
  scope and the devnet upgrade. [Deployment records](docs/LEGACY.md)
  preserve earlier program addresses and transaction links.
- [Internal reviews](docs/AUDIT.md) and the [mainnet runbook](docs/MAINNET-RUNBOOK.md)
  cover known limitations and release prerequisites.

Licensed under [Apache-2.0](LICENSE).
