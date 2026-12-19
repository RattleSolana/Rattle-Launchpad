#!/usr/bin/env bash
# The whole v3 end-to-end run against a local validator, with no devnet
# SOL: run it from app/ (npm run e2e:local).
#
#   1. builds both programs at COMMIT (default: the freeze candidate in
#      scripts/devnet_v3_upgrade.mjs) in a throwaway git worktree, so the
#      bytes are that commit's and the page's Verify can pass;
#   2. starts solana-test-validator with them at their devnet ids, and
#      Token Metadata plus devnet's Raydium CPMM program, its AmmConfig 0
#      and its create-pool fee receiver from tests/fixtures (fetched with
#      tests/fetch-fixtures.sh if missing), all at genesis;
#   3. funds a throwaway wallet from the validator's faucet, and runs
#      test/devnet_v3.mjs (the test quote token, a config, a launch through
#      graduation and the pool, checked against the model) and then the
#      browser run, test/e2e_v3.mjs, with every part on: layout, wizard,
#      token page, Verify, pool page, LP tokens, dashboard, platform console
#      and referrers, holder rewards, Raydium CPMM graduation, the creator
#      fee collected and swept, and a priority fee paid;
#   4. stops the validator, restarts it a day of slots later (--warp-slot)
#      and runs the one-day CPMM fallback through the page;
#   5. stops the validator and deletes its ledger, the wallet, the state
#      file and the worktree, however the run ends.
#
# It needs a validator that loads sBPF v3 programs (Agave 4.x: tested with
# 4.5.0-rc.1), the solana CLI beside it, cargo, node and Chrome:
#   SOLANA_TEST_VALIDATOR=<path>  the validator (default: on PATH)
#   COMMIT=<sha>                  the programs' commit (must be on main for Verify)
#   PORT=18899                    the RPC port (it also uses the next 40 or so)
#   CHROME=<path>                 Chrome, as for test/e2e_v3.mjs
#   KEEP=1                        leave the validator running at the end
set -euo pipefail

app="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$app/.." && pwd)"
validator="${SOLANA_TEST_VALIDATOR:-$(command -v solana-test-validator || true)}"
[ -x "$validator" ] || { echo "no solana-test-validator: install Agave 4.x or set SOLANA_TEST_VALIDATOR" >&2; exit 1; }
bin="$(dirname "$validator")"
version="$("$validator" --version | awk '{print $2}')"
case "$version" in
  [0-3].*) echo "solana-test-validator $version can't load sBPF v3 programs: it needs Agave 4.x (tested with 4.5.0-rc.1)" >&2; exit 1 ;;
esac
commit="${COMMIT:-$(sed -n 's/^const FREEZE_CANDIDATE = "\([0-9a-f]\{40\}\)";$/\1/p' "$app/scripts/devnet_v3_upgrade.mjs")}"
port="${PORT:-18899}"
rpc="http://127.0.0.1:$port"
state="local_v3.json"
fixtures="$repo/tests/fixtures"

work="$(mktemp -d "${TMPDIR:-/tmp}/rattle-local-v3.XXXXXX")"
pid=""
cleanup() {
  if [ -n "$pid" ] && [ -z "${KEEP:-}" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  git -C "$repo" worktree remove --force "$work/src" 2>/dev/null || true
  if [ -z "${KEEP:-}" ]; then rm -rf "$work"; rm -f "$app/$state"; else echo "kept: validator $rpc (pid $pid), ledger $work/ledger, wallet $work/wallet.json"; fi
}
trap cleanup EXIT

echo "— programs at $commit"
git -C "$repo" fetch -q origin main 2>/dev/null || true
git -C "$repo" worktree add -q --detach "$work/src" "$commit"
(cd "$work/src/tests" && cargo run -q --release --locked --example build >/dev/null)
so_launchpad="$work/src/target/deploy/launchpad-v3.so"
so_pool="$work/src/target/deploy/pool-v3.so"
ls -l "$so_launchpad" "$so_pool" | awk '{print "  " $5 " bytes  " $NF}'

for f in mpl_token_metadata.so raydium_cpmm.so cpmm_amm_config_0.json cpmm_create_pool_fee.json; do
  [ -f "$fixtures/$f" ] || { echo "— fetching fixtures"; sh "$repo/tests/fetch-fixtures.sh"; break; }
done

"$bin/solana-keygen" new -s --no-bip39-passphrase -o "$work/wallet.json" >/dev/null
wallet="$("$bin/solana-keygen" pubkey "$work/wallet.json")"

start() { # start [extra validator flags...]
  "$validator" --ledger "$work/ledger" --rpc-port "$port" --faucet-port $((port + 1001)) \
    --gossip-port $((port + 101)) --dynamic-port-range $((port + 102))-$((port + 140)) --quiet "$@" >>"$work/validator.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 120); do
    if curl -sf -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$rpc" | grep -q '"ok"'; then return 0; fi
    kill -0 "$pid" 2>/dev/null || { tail -20 "$work/validator.log" >&2; return 1; }
    sleep 1
  done
  echo "the validator didn't come up" >&2; tail -20 "$work/validator.log" >&2; return 1
}
stop() { kill "$pid"; wait "$pid" 2>/dev/null || true; pid=""; }
slot() { "$bin/solana" -u "$rpc" slot; }

echo "— validator $version at $rpc"
start --reset \
  --upgradeable-program GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz "$so_launchpad" "$wallet" \
  --upgradeable-program 9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg "$so_pool" "$wallet" \
  --bpf-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s "$fixtures/mpl_token_metadata.so" \
  --bpf-program DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb "$fixtures/raydium_cpmm.so" \
  --account 5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy "$fixtures/cpmm_amm_config_0.json" \
  --account 3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy "$fixtures/cpmm_create_pool_fee.json"
"$bin/solana" -u "$rpc" airdrop 500 "$wallet" >/dev/null
echo "  wallet $wallet: $("$bin/solana" -u "$rpc" balance "$wallet")"

export RPC="$rpc" STATE="$state" KEYPAIR="$work/wallet.json"
cd "$app"
rm -f "$state"
echo; echo "— test/devnet_v3.mjs: the quote token, a config, a launch through the pool"
node test/devnet_v3.mjs
echo; echo "— test/e2e_v3.mjs: the page, every part"
HOLDERS=1 CPMM=1 FALLBACK=1 PRIORITY=1 node test/e2e_v3.mjs

echo; echo "— a day later: the CPMM fallback"
at="$(slot)"
# A restart boots from the ledger's latest snapshot: wait for one at or past
# this slot, or the run's last transactions are lost.
snapshot() { curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHighestSnapshotSlot"}' "$rpc" \
  | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const r=JSON.parse(s).result;console.log(r?Math.max(r.full,r.incremental??0):0)})'; }
for _ in $(seq 1 300); do [ "$(snapshot)" -ge "$at" ] && break; sleep 1; done
[ "$(snapshot)" -ge "$at" ] || { echo "no snapshot past slot $at after 5 minutes" >&2; exit 1; }
echo "  snapshot at slot $(snapshot)"
stop
start --warp-slot $((at + 216000 + 100))
echo "  warped from slot $at to $(slot)"
ONLY=fallback node test/e2e_v3.mjs

echo; echo "ok: the whole v3 run on a local validator ($version), programs at $commit"
