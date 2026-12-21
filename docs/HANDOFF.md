# Launchpad maintainer handoff

The [operator guide](../README.md) covers the backend and its commands.
The [specification](SPEC-v3.md) describes the wire format, curve maths
and all program instructions. The [review log](AUDIT.md) preserves the
historical review rounds and their limitations.

## Release boundary

| Reference | Scope |
|---|---|
| `main` | SPL Token launches, backend client, operator, tests and documentation |
| `2136b11` | Frozen v3 program sources, rattlec v0.4.0 at `f8f0eee` |
| `76564a4` | Last recorded devnet upgrade, before Raydium CPMM graduation |
| `token-2022` | Separate launch-token program and client variant outside the freeze |
| `wip/page-for-users` | Historical branch retaining the backend distribution |

Keep the repository backend-only. Merge `main` into other branches to
update them. Preserve public history, use the repository's project author
and committer, and keep the commit and push hooks enabled. Keep personal
details, credentials, private paths and local deployment state out of Git.

The program scope stays frozen pending independent review. Confirm with
`git diff --exit-code 2136b11 main -- programs/`. Record newly reviewed
program changes with their tests in [AUDIT.md](AUDIT.md). Reviews so far
were internal or AI-assisted. No third party has audited these programs.
The Rattle contracts have yet to be machine-checked.

## Build and test

Use a full clone, stable Rust, Node 20 or later and a Solana CLI. Running
the local validator also requires Agave 4.x for sBPF v3. Run the following
from the repository root.

```sh
tests/fetch-fixtures.sh
(cd tests && cargo test --release --locked)
(cd tests && cargo run --release --locked --example build)
(cd backend && npm ci --ignore-scripts && npm test)
(cd backend && npm run e2e:local)
```

The fixture script reads Token Metadata, Raydium CPMM and its tier 0
settings from devnet and the matching Raydium accounts from mainnet.
It sends no transactions. The local test reuses the fixtures in
`tests/fixtures/`. On this branch the temporary worktree builds the Token-2022 revision
at `c8e7312` and exercises both mint standards. Main builds the frozen release.
Keep its Cargo target directory separate from the working copy's build.
Use `PORT` for a different local RPC port. All test signers and the ledger
are temporary.

The build writes to `target/deploy/`. The v3 binaries embed both the source
commit and the source digest. Identical program files at a later commit can
therefore produce different bytes. See [deployment.js](../backend/deployment.js)
for the accepted byte lengths and hashes. The [independent verifier](../backend/verify_v3.js)
loads the compiler pinned by a revision and compares rebuilt bytes with the
upgradeable loader's deployed program data.

For longer model and VM checks, run these from `tests/`.

```sh
V3_CASES=100000 cargo test --release --locked --test v3_model
V3_VM_CASES=400 cargo test --release --locked --test v3_vm
```

CI checks the Rust and Node suites on main and pull requests. The
[validator workflow](../.github/workflows/e2e-local.yml) runs on main
and on manual dispatch. It exercises the backend and CLI with local wallets.

## Devnet status and upgrade

In `backend/`, run these read-only checks without a signer.

```sh
node scripts/launchpad.mjs status
npm run devnet:check
```

The first command identifies the two deployed binaries and checks whether
tier 0 pool creation is enabled. The second fetches the main branch, builds
the frozen release in a disposable worktree and estimates devnet funding.
It reads both upgrade authorities from chain, includes the peak buffer
cost, allows 0.30 SOL for the Raydium test and 0.10 SOL for the original
pool test, and reserves 0.40 SOL. A shortfall exits nonzero. Use current
RPC values for the decision.

An upgrade requires separate owner approval, sufficient devnet funding
and the dedicated upgrade authority. The [upgrade tool](../backend/scripts/devnet_v3_upgrade.mjs)
without `DRY_RUN=1` uses `KEYPAIR` and sends transactions. It checks
the devnet genesis hash and main-branch ancestry, upgrades the launchpad
and pool, checks both deployed builds independently and exercises the two
routes. If interrupted, inspect the current deployed bytes and any
funded buffers before retrying. Record successful upgrades and test
receipts alongside the [historical deployments](LEGACY.md).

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
- If submission returns an ambiguous result, check the reported
  signature and curve state before retrying. A new launch request
  generates a new mint and curve.

Use local validators and devnet only. The [mainnet runbook](MAINNET-RUNBOOK.md)
records the outstanding audit, program IDs, authority, platform keys,
RPC, funding and operational decisions. Mainnet transactions require
the owner's separate authorization.
