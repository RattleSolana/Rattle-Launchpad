# Launchpad handoff

Where the launchpad stands, what is finished, what is not, and what to do next.
Read this first, then `README.md`, `docs/SPEC-v3.md`, `docs/AUDIT.md` and
`docs/MAINNET-RUNBOOK.md`.

Nothing here has had a third-party audit. Every review mentioned below was an
internal or AI-run independent review.

## 1. State in one paragraph

Launchpad v3 (`programs/v3/`) is feature-complete for v1 and frozen at commit
**2136b11**. Since then, no file under `programs/` has changed on `main`
(`git diff 2136b11 main -- programs/` is empty); later commits are page, tests,
CI and docs. v1 covers:

- bonding-curve launches in SOL or USDC;
- fees in either token, with a creator / partner / platform split;
- graduation into either this launchpad's own pool or a Raydium CPMM pool, with a one-day fallback into the own pool;
- LP tokens, LP locking or burning, and vesting;
- holder rewards, referrers with an allow-list, and the platform console;
- a "Verify" badge that rebuilds the program in the browser and compares bytes.

All of it is tested in the Solana VM (litesvm), against a model, and end to end
through the page on a local validator, both locally and in CI. Devnet still runs
an older build (76564a4, without CPMM graduation), because upgrading needs more
devnet SOL than the payer holds.

## 2. Repositories and branches

| Branch / commit | What it is |
|---|---|
| `main` @ 2136b11 (programs) | v1 freeze candidate, the code to give the auditor |
| `main` HEAD | the same programs, plus page, CI and docs work |
| `token-2022` | Token-2022 launch tokens: programs, page and tests, reviewed. Kept out of v1 to keep the audit smaller. Merge after v1, or before the audit if the owner wants it in v1. Bring it up to date by merging `main` into it, never by rebasing. |
| `wip/page-for-users` (00b093e) | an unfinished draft of plain-language error messages (see §7) |

Related repositories, all under the RattleSolana organisation:

- `rattlec`: the compiler. The launchpad pins v0.4.0, `f8f0eee`.
- `Rattler`: the framework.

## 3. Build and test

You need Rust (stable), Node 20+, and, for the browser end-to-end test, Chrome
and an Agave **4.x** validator. Agave 3.x cannot load these programs, because
they are sBPF v3.

```sh
# programs: build both (writes target/deploy/*.so); V3_CLUSTER=mainnet for the mainnet ids
cd tests && cargo run --release --example build

# unit, model, VM, attack, CPMM, mainnet-variant tests
tests/fetch-fixtures.sh          # dumps the devnet and mainnet CPMM / metadata fixtures (read-only)
cd tests && cargo test --release --locked
V3_CASES=100000 cargo test --release --test v3_model      # long model run
V3_VM_CASES=400 cargo test --release --test v3_vm         # long random-launch run

# the whole page, end to end, on a local validator (no SOL needed)
cd app && npm ci && npm run e2e:local                      # 152 checks; COMMIT=<sha>, KEEP=1 available
npm run layout:v3                                          # layout at mobile and desktop widths
```

CI (`.github/workflows/`) runs the Rust suite and the app checks on every push.
`e2e-local.yml` runs the full browser e2e on pushes to `main`. A passing run
posts its summary as a notice; a failing run uploads its logs and screenshots.

The program build fails on any compiler warning, and there should be none.

## 4. Where things are

| Path | Contents |
|---|---|
| `programs/v3/launchpad.rt`, `pool.rt` | the two programs; `curve.rt`, `state.rt`, `cpi.rt` and `ids.rt` are shared modules |
| `programs/v3/ids.rt` | external program ids. The mainnet build swaps only the CPMM id and fee receiver; see `tests/tests/v3_mainnet.rs` |
| `tests/src/lib.rs` | the build helper (`compile_v3_for`) and the test harness |
| `tests/tests/v3_model.rs` | the model, and model-against-program property tests |
| `tests/tests/v3_vm.rs` | VM tests: every instruction, attacks, the account-substitution matrix, compute budgets |
| `tests/tests/v3_cpmm.rs` | facts about the real CPMM program and the graduation tests |
| `app/v3.html`, `v3.js`, `v3.css`, `launchpad_v3.js` | the page and its client library |
| `app/verify_v3.js`, `app/vendor/` | the Verify badge. It picks the compiler wasm by each launch commit's pin, checks the wasm's sha256, and refuses commits not on `main` |
| `app/test/local_v3.sh`, `e2e_v3.mjs` | the local-validator end-to-end test |
| `app/scripts/devnet_v3_upgrade.mjs` | the one-command devnet upgrade (see §6) |
| `app/scripts/deploy.mjs`, `upgrade.mjs` | first deploy and upgrade, with dry run; mainnet needs explicit flags |
| `docs/SPEC-v3.md` | the specification, including the CPMM and Token-2022 sections |
| `docs/AUDIT.md` | every review round, its findings and the fix commits |
| `docs/MAINNET-RUNBOOK.md` | the mainnet steps, open gaps, monitoring and incident response |

## 5. Reviews so far

All recorded in `docs/AUDIT.md`. Every finding has a fix commit and a test that
failed before the fix.

| Review | Result |
|---|---|
| Holder rewards | JIT staking fixed; re-check clean (H-1..H-6) |
| CPMM graduation | C-1, CPMM pool pre-creation blocks graduation: fixed with a launchpad-signed pool address. H-1, vault prefund: fixed. M-1, Raydium liveness: fixed with the one-day fallback. L-1: fixed. Re-check clean. |
| Move to rattlec v0.4.0 | no blocking problems; Verify hardening L1, L2, I3 fixed |
| Token-2022 (branch) | no critical, high or medium findings; L-1 (Multisig-shaped accounts) fixed |

## 6. Devnet

- Programs: launchpad `GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz`, pool `9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg`. Both run 76564a4 today.
- The payer and upgrade authority is `6Edem9xjdFBDThzNe4kR1SbM7DQgSmYQtf3izFxXGSh`. The maintainer holds its keypair; it is not in this repository.
- **To upgrade devnet to `main`:** top up the payer to about 1 SOL (a dry run said 0.98 SOL with the test allowance and a 0.4 SOL floor), then:
  ```sh
  cd app && KEYPAIR=<payer keypair> node scripts/devnet_v3_upgrade.mjs   # DRY_RUN=1 first
  ```
  The script refuses any cluster but devnet and any commit not on `main`. It also refuses if the balance won't cover the run. It upgrades both programs, re-checks the deployed bytes and runs Verify, then runs the CPMM and classic browser e2e against devnet.
- Remember to update the README's "Live on devnet" section afterwards.

## 7. Unfinished work, in priority order

1. **External audit.** This is the biggest item on the path to mainnet. The scope is `programs/v3/` at 2136b11 on rattlec v0.4.0. The owner keeps a local audit package (scope, architecture, threat model, findings history, test steps) to give the auditor. Freeze `programs/` until the audit is done.
2. **Page work for real users** (no program changes):
   - **Readable errors.** A draft of `app/errors_v3.js` is on branch `wip/page-for-users`. It holds messages for every v3 code (1–33) and for the CPMM, token, system and ATA programs, plus wallet and RPC failures, and it picks the failing program from the logs. Still to do: switch `v3.js` from its old `ERRORS` table to it, and add a test that every program constant has a message.
   - **Wallet Standard discovery,** so Phantom, Solflare, Backpack and others appear. This is designed but not written. The design: the app-ready and register-wallet events with no new dependencies, injected providers as a fallback without duplicates, a wallet chooser, a "no wallet" state, "open in the wallet's browser" links on mobile, and a Wallet Standard mock in the e2e.
   - **`npm run build:site`:** a self-contained, devnet-only static bundle with an honest footer (devnet, not audited by a third party, links to the source and Verify) and a leak scan. Not started. Hosting is the owner's decision.
3. **Mainnet blockers that need the owner** (see the runbook):
   - the program keypairs (own ids);
   - the platform keys;
   - the upgrade authority on a time-locked multisig (rehearse on devnet first with `rattle authority`);
   - a paid RPC;
   - about 3 SOL for the deploy;
   - legal advice.
4. **Decisions for the owner:** whether Token-2022 goes into v1, and whether to add an emergency pause. The runbook lays out that trade-off; today the programs cannot be paused.

## 8. Rules for working in this repository

- Commits are made only as `RattleSolana <370890160+LensilBits@users.noreply.github.com>`, with no co-author lines. Keep the pre-commit and pre-push hooks on, and never bypass them.
- Never force-push or rewrite pushed history, on any branch, without the owner's approval. To update a branch, merge `main` into it.
- Nothing personal goes into the repository: no names, emails, home-directory paths or IPs. The hooks scan for these.
- No changes under `programs/` without an independent review before they reach `main`. For new findings, write the failing test first and record them in `docs/AUDIT.md`.
- Use devnet or a local validator only. Never send a mainnet transaction without the owner.
- Make honest claims: "internal and AI-run reviews, no third-party audit yet". Never "safe" or "audited".
