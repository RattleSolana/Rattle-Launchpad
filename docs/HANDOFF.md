# Launchpad maintainer handoff

The [operator guide](../README.md) covers the backend and its commands.
The [specification](SPEC-v3.md) describes the wire format, curve maths
and all program instructions. The [review log](AUDIT.md) preserves the
historical review rounds and their limitations.

## Release boundary

| Reference | Scope |
|---|---|
| `main` | SPL Token launches, backend client, operator, tests and documentation |
| `ccd7b02` | Frozen v3 program sources, rattlec v0.4.0 at `f8f0eee` |
| `76564a4` | Last recorded devnet upgrade, before Raydium CPMM graduation |
| `token-2022` | Separate launch-token program and client variant outside the freeze |
| `wip/page-for-users` | Historical branch retaining the backend distribution |

Keep the repository backend-only. Merge `main` into other branches to
update them. Preserve public history, use the repository's project author
and committer, and keep the commit and push hooks enabled. Keep personal
details, credentials, private paths and local deployment state out of Git.

The program scope stays frozen pending independent review. Confirm with
`git diff --exit-code ccd7b02 main -- programs/`. Record newly reviewed
program changes with their tests in [AUDIT.md](AUDIT.md). Reviews so far
were internal or AI-assisted. No third party has audited these programs.
Rattle checks two fee helpers and the segment address calculation
directly. It also checks a separate arithmetic model.
See [verification scope](VERIFICATION.md) before making any release claim.

## Build and test

Use a full clone, stable Rust, Node 20 or later and a Solana CLI. Running
the local validator also requires Agave 4.x for sBPF v3. Run the following
from the repository root.

```sh
tests/fetch-fixtures.sh
(cd tests && cargo test --release --locked)
(cd tests && cargo run --release --locked --example build)
(cd backend && npm ci --ignore-scripts && npm test)
(cd backend && npm run verify:quotes)
(cd backend && npm run verify:fixtures -- --live)
(cd backend && npm run e2e:release)
```

The fixture script reads Token Metadata, Raydium CPMM and its tier 0
settings from devnet and the matching Raydium accounts from mainnet.
It sends no transactions. The local test reuses the fixtures in
`tests/fixtures/`. Its temporary worktree builds the exact frozen revision.
Keep its Cargo target directory separate from the working copy's build.
Use `PORT` for a different local RPC port. All test signers and the ledger
are temporary. `verify:fixtures` checks program digests, account
addresses and owners, tier 0 data and the fee receiver layouts. It
ignores changing token amounts in the two fee receivers. `--live` reads
the public clusters and checks them against the same recorded digests.
Review third-party changes before replacing a digest.

Use `npm run e2e:local` to start with the candidate installed,
`npm run e2e:upgrade` to rehearse the upgrade from the older pair,
and `npm run e2e:release` to include first deployment and individual
buffer recovery. Upgrade rehearsals check old positions before and after
changing the programs. Existing configs retain their original pool route.
`npm run e2e:legacy` tests a validator without automatic
loader resizing. Each run uses local funds and produces no public writes.
See [the proof instructions](VERIFICATION.md#reproduce-the-source-proofs)
for `npm run verify:proofs`.

The build writes to `target/deploy/`. The v3 binaries embed both the source
commit and the source digest. Identical program files at a later commit can
therefore produce different bytes. See [deployment.js](../backend/deployment.js)
for the accepted byte lengths and hashes. The [independent verifier](../backend/verify_v3.js)
loads the compiler pinned by a revision and compares rebuilt bytes with the
upgradeable loader's deployed program data.

For longer model and VM checks, run these from `tests/`.

```sh
V3_CASES=1000000 cargo test --release --locked --test v3_model
V3_VM_CASES=10000 cargo test --release --locked --test v3_vm
```

To find checks that no test exercises, run the sweep from the repository
root. It deletes one check at a time in a temporary copy and runs the VM
suites. Each job builds its own copy. Allow 1 GB of disk per job.

```sh
python3 tests/check_sweep.py --out sweep.tsv --jobs 4
```

`MISSED` means that only the release hash test noticed. The check is still
in the program. Solana or a later check may refuse the same input, so
read each result before adding a test. Test additions leave the frozen
programs unchanged.

[CHECK-SWEEP.md](CHECK-SWEEP.md) has the last result and the reason for
each check no test notices.

CI checks Clippy, the Rust and Node suites, client quotes against the
Rust model and Rattle proofs on main and pull requests. The
[validator workflow](../.github/workflows/e2e-local.yml) runs on main
and on manual dispatch. It exercises the backend and CLI with local wallets.

## Devnet status and upgrade

In `backend/`, run these read-only checks without a signer.

```sh
node scripts/launchpad.mjs status
npm run devnet:check
```

The first command identifies both installed binaries and checks the
availability of Token Metadata and Raydium's tier 0 creation accounts.
The second fetches the main branch, builds the frozen release in a
disposable worktree and checks the build against the independent compiler,
the live devnet dependencies against the reviewed fixtures, and the
loader features before estimating devnet funding.
It reads both upgrade authorities from chain, includes the peak buffer
cost, allows 0.30 SOL for the Raydium test and 0.10 SOL for the original
pool test, and reserves 0.40 SOL. A shortfall exits nonzero. Use current
RPC values for the decision.

An upgrade requires separate owner approval, sufficient devnet funding
and the dedicated upgrade authority. The [upgrade tool](../backend/scripts/devnet_v3_upgrade.mjs)
defaults to a dry run. `DRY_RUN=1` also prevents a submission with
`--execute` present. The release commit must be on the
public `main` with its hash unchanged: never squash or rebase it.
Only after approval and a funded dry run, set
`KEYPAIR` to the dedicated signer file outside the repository and run
the following from `backend/`.

```sh
node scripts/devnet_v3_upgrade.mjs --execute ccd7b02677f80a9223f99686abb0cf4844f0d2b0
node scripts/launchpad.mjs status
node scripts/launchpad.mjs verify --curve "$CURVE" --graduation-signature "$GRADUATION_TX"
```

Execution checks devnet genesis, local and public ancestry, binary
identity and both upgrade authorities. It upgrades one program at a
time, reads back both images and exercises the Raydium and original
pool routes. Only a matching pair enables the operator. Archive the
transaction signatures, payer balance change, release digests and
verification reports alongside [historical deployments](LEGACY.md).

If interrupted, inspect the balances, transaction signatures and installed
images before retrying. A repeated upgrade skips a matching image. A
new execution can still launch new test tokens. The low-level loader
commands also default to dry runs. For an interrupted upload, take the
buffer address the tool printed before it started and use
`node scripts/upgrade.mjs --close-buffer "$BUFFER"` to inspect only that
address. After checking the buffer is disposable, the authorized signer
can add `--execute` to reclaim its lamports. Leave unrelated buffers alone.

## Operations

- The CLI uses a verified program pair. `status` reports unsupported
  builds and unavailable pool creation. Existing pool swaps have separate
  availability checks.
- `ready` filters the on-chain accounts by config and sold-out state.
  `graduate-ready` selects one curve by slot and address, reloads its
  state and simulates the migration. It never schedules subsequent runs.
  To operate a particular launch, use `graduate --curve`.
- The graduation payer fronts the fee and rent. The CLI's `--max-funding`
  checks the current estimate before signing. The frozen instruction
  reads Raydium's fee on chain. Review the fee again before submission.
- A sold-out launch can still enter the original Pool v3 by an explicit
  fallback instruction after 216,000 slots. The Raydium operator does
  not invoke that instruction. The program has no pause switch.
- If submission returns an ambiguous result, run
  `node scripts/launchpad.mjs receipt --signature "$SIGNATURE"` and
  [verify the curve](VERIFY-LAUNCH.md) before retrying. Missing RPC
  history is inconclusive. A new launch request generates a new mint
  and curve. The older integration scripts also require `--execute`
  on public devnet.

Use local validators and devnet only. The [mainnet runbook](MAINNET-RUNBOOK.md)
records the outstanding audit, program IDs, authority, platform keys,
RPC, funding and operational decisions. Mainnet transactions require
the owner's separate authorization.
