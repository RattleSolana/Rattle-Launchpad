# Verify a launch

The read-only operator checks the frozen v3 SPL Token release at
`1dcb938` on a local validator or devnet. It covers Raydium CPMM tier 0
launches while trading, at sell-out and after graduation.

From `backend/`, set `CURVE` to the curve account returned by the launch.
Set `RPC` to the test cluster's HTTP endpoint. It defaults to devnet.
No keypair, signing, simulation or transaction submission is involved.

```sh
node scripts/launchpad.mjs verify --curve "$CURVE"
node scripts/launchpad.mjs verify --curve "$CURVE" --graduation-signature "$GRADUATION_TX"
node scripts/launchpad.mjs receipt --signature "$SIGNATURE"
```

For `verify`, read the JSON from stdout and check **both** the exit code and `ok`.
Raw token amounts and lamports appear as decimal strings. A failed report
can contain partial observations from the checks that ran before failure.

| Exit | Status | Meaning |
|---|---|---|
| 0 | `verified` | All supported checks passed at the reported confirmed slot. |
| 1 | `unsupported` | The recorded source revision, config or pool route falls outside this verifier's scope. This includes the older devnet build and delayed Pool v3 fallback. |
| 1 | `invalid` | A required account, identity or accounting check failed. Inspect `reason`. |
| 1 | `unavailable` | The RPC, network or response did not permit a coherent check. Retry on the intended test cluster. |

## What the report measures

The verifier first discovers the config address and quote mint. It then
reads the curve, config, mint accounts, vaults, metadata, program bytes and
Raydium accounts together in **one confirmed response**. Its minimum slot
is the latest discovery slot. The verifier checks the immutable config
again and uses only the final batch to evaluate balances and vesting.
Concurrent trades can change the result of a later invocation.

- **Source and identity.** The recorded commit and source digest must match
  the frozen release. The loader accounts for both Rattle programs must
  point to that pair of compiled binaries, allowing zero padding.
  `upgradeAuthorities` names who can still replace each program after this
  check, or `null` if nobody can. The
  verifier derives the config, mint, authority and vault addresses,
  checks the account owners and recomputes the curve's segment offsets,
  sale amount, target and pool inventory. It checks the metadata PDA,
  mint and immutable policy. For mutable policies the report shows the
  current update authority, which may have changed after launch.
- **Supply.** The launch mint must have the configured decimals and no
  mint or freeze authority. `mint.burned` is initial supply minus current
  supply. Holders may burn their own tokens. `mint.tracked` counts the
  tokens in the launch, holder, collection and pool accounts. The current
  supply must cover those balances. Wrapped SOL uses the backing lamports
  in each token account.
- **Curve balances.** The reserve follows the [curve formula](SPEC-v3.md#the-curve)
  until graduation and becomes zero when the funds move to the pool.
  The quote vault covers that reserve plus creator, platform and holder
  fees. The base vault covers supply minus tokens sold through sell-out,
  then unclaimed vesting after graduation. Outstanding base fees count in
  both phases. The holder vault covers active and inactive stake.
  `surplus` reports extra tokens without allocating them to a claimant.
- **Fees and claims.** `fees` contains what the curve owes now.
  `pool.base.creatorFees` and `pool.quote.creatorFees` are awaiting
  collection. `pendingSweep` shows tokens already in the authority's
  collection accounts. A collection moves these amounts into the
  launch's books. A claim reduces the appropriate liability.
- **Raydium.** After graduation the verifier checks the pool recorded on
  the curve, mint order, vaults, observation account, tier, authorities
  and LP mint. It separates protocol, fund and creator fees from swap
  reserves and checks that net reserves cover the recorded liquidity.
  See the [Raydium pool layout](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/states/pool.rs).

## Verify the graduation transaction

Use `--graduation-signature` with the signature returned by `graduate`
or `graduate-ready`. The operator first runs the current accounting checks.
It then requests the [confirmed transaction](https://solana.com/docs/rpc/http/gettransaction)
and its inner instruction history from the same RPC. It requires a
successful transaction at the recorded graduation slot and checks the
curve, signing payer, mint, vaults, pool, config and all other accounts
against the expected top-level graduation instruction.

The `graduationReceipt` section reports both pool deposits, any leftover
transfer, LP issuance, burned amount and LP remaining with the curve.
The verifier checks the Raydium initialization amounts and fee policy,
the SPL transfers for both mints, the LP mint instruction and the LP
account balance at transaction end. For the burn policy it also requires
the corresponding SPL burn of the full LP issuance. For a lock, the LP
must remain in the curve authority's account.

Missing history is inconclusive. Use an RPC that retains transaction
metadata. The receipt check covers the backend's direct tier 0 route.
It does not establish who controlled a wallet or prove that a historical
program image matched the one currently deployed.

## Reconcile a submission

Use `receipt` if confirmation was interrupted. This read-only command
reports the signature, execution slot, transaction fee in lamports,
fee payer, top-level program calls and token account changes in raw units.
It accepts direct calls to this launchpad, Pool v3 or Raydium CPMM. Check
the listed addresses against the intended operation. For a particular
graduation use `verify` with both the curve and signature.

The payer's lamport delta includes fees, rent, transfers and refunds.
It is `null` if the RPC's numeric balances would lose precision. Wrapped
SOL accounts opened and closed inside one transaction can be absent
from both ends. The execution result has `ok: false` and a nonzero exit
code when the transaction failed. Missing or unavailable history also
returns a nonzero exit code. **Do not automatically submit again.**
Reconcile the reported signature and current account state first.

## LP evidence and limits

Raydium [initializes liquidity](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/instructions/initialize.rs)
from the integer square root of the product of the two vault deposits
and withholds 100 raw LP units. The configured graduation amounts yield
a lower bound because a vault can receive extra tokens. For a lock, the
curve authority's LP account must hold at least that initial lower bound
less 100. For a burn, the gap between recorded liquidity and outstanding
LP supply must cover the initial lower bound. A later liquidity deposit
can create new outstanding LP tokens. A donation can increase the
authority's balance under either policy.

Without the graduation signature the snapshot can establish consistency
with the recorded policy only. It cannot attribute a particular historical
burn. Neither check reconstructs all earlier trades or proves individual
stakers' entitlements. Both trust the RPC's confirmed view. The report
does not certify third-party program code, future upgrade behavior,
current swap availability or the economic terms of a launch. The [review record](AUDIT.md) describes the
remaining assumptions.
