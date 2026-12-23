# What the v3 checks establish

The release candidate is [1dcb938](https://github.com/RattleSolana/Rattle-Launchpad/commit/1dcb9386119586301f88c080652bb8a990398d6a).
The launchpad and pool use the original SPL Token program. This document
separates source proofs, execution tests and checks on a deployed launch.
A successful run is evidence for the properties below. An independent
audit and mainnet release review are still outstanding.

## Reproduce the source proofs

Use a full clone with Node 20 or later, Git, Rust and Z3 5.1.0 on `PATH`.
The [CI workflow](../.github/workflows/ci.yml) pins the solver package
and the [proof compiler](https://github.com/RattleSolana/rattlec/commit/eee9c6df9c64ac21383cff5d95dbcc9b195991e5).
Build that compiler in a separate checkout. From `backend/` run the
following with `RATTLEC` set to its absolute binary path.

```sh
npm ci --ignore-scripts
npm run verify:proofs
```

To save evidence, give the command a new directory whose parent exists.

```sh
npm run verify:proofs -- --out "$EVIDENCE"
```

The [runner](../backend/scripts/check-proofs.mjs) uses a temporary directory.
It checks the six local program files against the frozen Git revision and
rebuilds both binaries with the digest-checked release compiler. It then
adds contracts to three unchanged function bodies in a temporary copy of
`curve.rt`. Both the release compiler and the newer proof compiler must
emit identical launchpad bytes before and after the annotations **within
each compiler**. The two compiler versions can produce different binaries.

Each proof run checks every annotated function with `rattlec prove`,
replays each emitted SMT-LIB query with a separate Z3 process and requires
`rattlec build --require-proofs` to pass with the same proof script digest.
The runner rejects missing functions, empty coverage, solver timeouts,
unknown answers and unexpected query results. Two separate negative
controls change one constant each in temporary copies. Reducing the
ceiling adjustment from 9,999 to 9,998 would charge zero on one unit at
one basis point. Raising the segment stride from 32 to 33 would put the
last record past the end of the config. The guarded builds must each
report the expected counterexample and emit no binary.

The output contains `report.json`, `curve.annotated.rt`, `curve.smt2`
and `amounts.smt2`. To inspect the scripts manually, run
`z3 -smt2 "$EVIDENCE/curve.smt2"` or `z3 -smt2 "$EVIDENCE/amounts.smt2"`.
Each domain must have a witness (`sat`). Each negated safety condition or
postcondition must be impossible (`unsat`). Replay uses the same solver
and the same encoding. It does not independently validate that encoding.

## Proof scope

| Input | Functions | Domain witnesses | Arithmetic and call checks | Postconditions |
|---|---:|---:|---:|---:|
| Annotated frozen launchpad | 3 | 3 | 3 | 9 |
| [Scalar model](../proofs/amounts.rt) | 46 | 46 | 46 | 98 |

The 15 direct checks of `bps_up`, `bps_down` and `seg_at` also appear in the
model's 190 checks. They are counted once when describing the scope.
For every unsigned 64-bit amount and rate from 0 to 10,000 basis points,
the two fee helpers return the exact ceiling and floor respectively, remain
within the amount and avoid arithmetic failure under Rattle's source
semantics. For an index from 0 to 15 and an address with room for 856
bytes, `seg_at` computes the offset `344 + 32 × index` without overflow.
Each 32-byte record fits entirely inside the config. Callers must still
provide valid rates, a real config and an index within its active count.

The remaining functions model program fields as scalar inputs. The
runner matches selected arithmetic expressions to the source after
removing field prefixes. This catches some drift. The correspondence
between a live account and the scalar inputs remains an assumption.

| Area | Checked in the model | Important conditions |
|---|---|---|
| Curve pricing | Rounding, monotonicity within a segment, clamped inverse and affordable quote | Positive virtual quote, offset below virtual base and segment bounds from the spec |
| Trading | Exact-input budget, exact-output gross-up, monotone fees and the cost of reversing a trade at the same two curve positions | Trade rate at most 7,000 bps, valid amount and reserve bounds, both round-trip fees in quote |
| Schedules | Linear decay, one exponential step and the dynamic fee cap | Valid periods and bounded inputs, already-decayed volatility |
| Volatility | Price divisions keep at least 67 bits, the move's rounding and cap, the bound on stored volatility, and a clock that never runs backwards or past now | Normalized fractions, a shift given as a power of two. Normalization itself is tested, not proved |
| Settlement | Conservation of holder, creator, referral and platform fees, migration split, pool allocation and leftover supply | Ineligible shares passed as zero, accepted config, sufficient supply and space in the fee accounts |
| Rewards | Minimum stake, a Q64.64 increment, two disjoint stakes sharing that increment, whole units earned | Eligible total stake, live accumulator product below 2^128, shifts represented arithmetically |
| Vesting and vaults | Cliff, linear vesting, zero-duration unlock, monotonicity, claims, retained base and quote liabilities and surplus | Previously claimed amounts are backed and vaults cover recorded liabilities |
| Pool v3 | Constant-product output rounding and product preservation for one step | Positive reserves and the net amount after fees. Raydium is an external program |

The model does not prove iteration over segments, account layout,
initialization, signatures, transaction ordering, CPI behavior, economic
viability, compiler correctness or equivalence of the emitted sBPF. A
successful report cannot establish full-program formal verification.

## Release bytes and execution tests

The reviewed compiler is `f8f0eee584b57490a6821973b0a8f91bdc2fa01c`.
The source digest is `7319db264ddbdd9edb4a06dd997b4c1ac3b0caa04dac791687f9faf4e0174d24`.

| Devnet image | Bytes | SHA-256 |
|---|---:|---|
| Launchpad | 187,120 | `1c62119f815018a6f3227e5db009670e4ae894c72f1d4076aec8b1b50c8836d1` |
| Pool | 108,840 | `c4b568769fff6d505dd09571af5284848cbfa0b39c98f1e8ec075fd1b2c79157` |

The v3 VM harness embeds the frozen commit and checks the native build
against these lengths and hashes. The mainnet-fixture tests change the
Raydium program and fee receiver constants and run entirely inside the VM.
The mainnet fixtures do not establish a mainnet deployment.

From the repository root, the following exercises the Rust model and
Solana VM with longer seeded sequences. Keep the case counts lower for
a quick run. The counts apply per parameterized test.

```sh
tests/fetch-fixtures.sh
(cd tests && V3_CASES=1000000 V3_VM_CASES=10000 cargo test --release --locked)
(cd backend && npm ci --ignore-scripts && npm test)
(cd backend && QUOTE_CASES=100000 npm run verify:quotes)
(cd backend && npm run e2e:release)
```

The [quote comparison](../backend/test/quote_parity.mjs) streams
[seeded vectors](../tests/examples/quote_vectors.rs) from the independent
Rust model used in the VM tests. The default is 2,500 configurations with
16 quotes each. Each one checks exact input and exact output in both
directions, including minimum amounts, slippage limits and the largest
unsigned 64-bit input. The client must agree on amounts, fee shares,
new sold totals and rejection codes. The run also checks segment offsets,
prices, rates, the minimum stake, vesting and graduation allocations.
These are synthetic pricing snapshots. They do not simulate wallet
balances or execute those individual quotes in the VM.

The VM and client suites separately exercise a buy at the reserve limit.
With zero fees the largest accepted budget is `u64::MAX − reserve`.
One unit more must be refused before the budget is clamped to the
remaining raise. The accepted fill spends only the remaining raise.

The local validator rehearsal uses temporary signers. It starts on the
previous program pair, checks the funding refusal, upgrades both images,
compares the deployed bytes against the independent rebuild and tests
SOL and SPL transfers through graduation and settlement. It also exercises
first deployment and authority transfer at fresh addresses. Use
`npm run e2e:legacy` for the older loader with a separate extension.

The [upgrade test](../backend/test/upgrade_state_local.mjs) also opens
three launches on `76564a4` before changing either program. One is
trading with an active stake and unpaid rewards, one has sold out,
and one has already graduated to Pool v3. It checks that the owner,
lamports and data digest of every tracked account remain unchanged.
After the upgrade it claims the accrued reward, withdraws the stake,
trades the curve, claims both fee shares, graduates the sold-out launch
to its original pool type and swaps against the existing pool. It checks
the amounts received and confirms the older launches keep their recorded
revision. These are local launches, independent of public accounts.

For a deployed launch, see [Verify a launch](VERIFY-LAUNCH.md).
The optional graduation signature ties the current snapshot to historical
pool transfers, LP issuance and the configured custody or burn instruction.
These observations rely on the selected RPC and the supplied history.
