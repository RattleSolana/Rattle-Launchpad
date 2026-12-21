# Fees, staking and vesting

Run the examples from `backend/` on a local validator or a compatible
devnet deployment. The [operator guide](../README.md) covers the
network, launch and graduation steps. Addresses are public keys.
Amounts use raw token units. Durations use Solana slots. The elapsed
wall-clock time can vary.

Read commands use no signer. A write simulates unless you add `--execute`
and set `KEYPAIR` to the matching dedicated test signer outside the
repository. `DRY_RUN=1` keeps the operator in simulation mode. Estimates
reflect the read slot and may change before execution. Check the actual
transaction with `receipt --signature` and the launch with `verify --curve`.

## Follow the fees

Each curve quote includes the fee mint and the allocation across creator,
platform, holder and referral. A base-fee buy charges in the launch token.
Sells and other buys charge in the quote mint. Eligible holders get their
share first. The creator gets a share of the remainder, then the referral
comes out of the platform portion.

At graduation the program splits the migration fee and transfers the pool
inventory and net raise to Raydium. The configured leftover receiver gets
any unallocated launch tokens. Vested tokens stay in the launch vault.
Raydium's creator fees accumulate separately until someone calls `collect`.
The program then splits the collected base and quote by `lpCreatorBps`.

```sh
node scripts/launchpad.mjs show --curve "$CURVE"
node scripts/launchpad.mjs collect --curve "$CURVE" --payer "$PAYER"
node scripts/launchpad.mjs claim --curve "$CURVE" --role creator --payer "$CREATOR"
node scripts/launchpad.mjs claim --curve "$CURVE" --role platform --payer "$FEE_RECIPIENT"
```

Any payer can collect. Only the creator or configured fee recipient can
claim their respective balance. A claim can pay both mints in one
transaction. For SOL quotes the operator keeps a pre-existing wrapped
SOL account open. Check `keptWrappedSOL` before comparing wallet balances.

## Claim vested creator tokens

```sh
node scripts/launchpad.mjs show --curve "$CURVE"
node scripts/launchpad.mjs vest --curve "$CURVE" --payer "$CREATOR"
```

`show.vesting` reports the allocation, claimed amount, amount available
at the read slot, remaining locked amount, cliff slot and final unlock
slot. The clock starts at graduation. A zero duration unlocks the whole
allocation at the cliff. Otherwise the program rounds the accrued amount
down and subtracts all earlier claims. Only the creator can sign. The
command refuses a claim if nothing is available.

## Stake and withdraw

These commands require a positive `holderShareBps` and quote-denominated
fees. Only a trading curve accepts a new stake. The holder owns the
position and signs its writes.

```sh
node scripts/launchpad.mjs holder --curve "$CURVE" --owner "$HOLDER"
node scripts/launchpad.mjs stake --curve "$CURVE" --amount "$AMOUNT" --payer "$HOLDER"
node scripts/launchpad.mjs rewards --curve "$CURVE" --payer "$HOLDER"
node scripts/launchpad.mjs unstake --curve "$CURVE" --amount "$AMOUNT" --payer "$HOLDER"
```

A new stake waits two slots. Once `holder.activation` is `due`, submit
`rewards` to activate it, even if no fees have accrued. Fees earned
before activation are excluded. Only the active amount counts toward the
minimum of 1,048,576 raw units or 0.1% of the sale rounded down, whichever
is larger.

**Adding stake resets the 150-slot lock for the whole position.** It
also resets the wait for any amount still inactive. Check `unlockSlot`
before withdrawing. Stakers can collect previously earned fees and
withdraw unlocked tokens after graduation. The holder share applies to
curve trades only. Accumulator rounding can leave small amounts in the
holder fee pot.

## Refer a trade

Set `referralShareBps` above zero. If `referrerAllowlist` is true, the
config partner must first allow the receiving wallet address.

```sh
node scripts/launchpad.mjs allow-referrer --config "$CONFIG" --owner "$REFERRER" --payer "$PARTNER"
node scripts/launchpad.mjs quote --curve "$CURVE" --side buy --amount "$AMOUNT" --referrer "$REFERRER"
node scripts/launchpad.mjs trade --curve "$CURVE" --side buy --amount "$AMOUNT" \
  --min-out "$MIN_OUT" --referrer "$REFERRER" --payer "$TRADER"
node scripts/launchpad.mjs revoke-referrer --config "$CONFIG" --owner "$REFERRER" --payer "$PARTNER"
```

The operator derives the associated token account for the fee mint.
The trader pays rent to create it if missing. A SOL referral arrives as
wrapped SOL. The referrer must be distinct from the trader. Only curve
trades support this flag. A Raydium swap uses the pool's fee policy.

## Finish a sale with no net output

A rounded base fee can consume the entire final fill. Ordinary trades
always require a positive minimum output. If `quote` reports this specific
condition, a willing payer can complete the sale for no tokens in return.

```sh
node scripts/launchpad.mjs finish --curve "$CURVE" --payer "$PAYER" --max-in 0
```

Start at zero. The command accepts only the final fill when the preview
shows zero output. `--max-in` caps the quote spent and excludes network
fees and account rent. The instruction carries the smaller exact remaining
quote cost even when the caller offers a higher cap. If the price moves,
check the resulting curve state. Run `graduate` separately once sold out.
