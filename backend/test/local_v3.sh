#!/usr/bin/env bash
# Builds the pinned v3 programs and exercises them and the actual CPMM
# and Token Metadata binaries on a throwaway Agave 4.x validator.
# Run from backend/ with npm run e2e:local. No devnet key or SOL is used.
# SOLANA_TEST_VALIDATOR may select a binary outside PATH. PORT sets the RPC port.
set -euo pipefail

backend="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$backend/.." && pwd)"
validator="${SOLANA_TEST_VALIDATOR:-$(command -v solana-test-validator || true)}"
[ -x "$validator" ] || { echo "no solana-test-validator: install Agave 4.x or set SOLANA_TEST_VALIDATOR" >&2; exit 1; }
bin="$(dirname "$validator")"
version="$("$validator" --version | awk '{print $2}')"
case "$version" in
  [0-3].*) echo "solana-test-validator $version can't load sBPF v3 programs: it needs Agave 4.x (tested with 4.5.0-rc.1)" >&2; exit 1 ;;
esac
# The Token-2022 program revision is separate from the frozen main release.
commit="$(cd "$backend" && node --input-type=module -e 'import { RELEASES } from "./deployment.js"; console.log(RELEASES.find((r) => r.token2022 && r.localOnly).commit)')"
port="${PORT:-18899}"
rpc="http://127.0.0.1:$port"
umask 077
fixtures="$repo/tests/fixtures"

work="$(mktemp -d "${TMPDIR:-/tmp}/rattle-local-v3.XXXXXX")"
pid=""
cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  if [ -e "$work/src/.git" ] && ! git -C "$repo" worktree remove "$work/src"; then
    echo "Preserved unexpected worktree changes in $work/src" >&2
    rm -f "$work/wallet.json"
    return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT

echo "— programs at $commit"
git -C "$repo" rev-parse --verify "$commit^{commit}" >/dev/null
if curl -fsS --max-time 1 "$rpc" >/dev/null 2>&1; then echo "Port $port is in use" >&2; exit 1; fi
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
"$bin/solana-keygen" new -s --no-bip39-passphrase -o "$work/mint.json" >/dev/null
mint="$("$bin/solana-keygen" pubkey "$work/mint.json")"

start() { # start [extra validator flags...]
  "$validator" --bind-address 127.0.0.1 --mint "$mint" --ledger "$work/ledger" --rpc-port "$port" --faucet-port $((port + 1001)) \
    --gossip-port $((port + 101)) --dynamic-port-range $((port + 102))-$((port + 140)) --quiet "$@" >>"$work/validator.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 120); do
    kill -0 "$pid" 2>/dev/null || { tail -20 "$work/validator.log" >&2; return 1; }
    if curl -sf -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$rpc" | grep -q '"ok"'; then return 0; fi
    sleep 1
  done
  echo "the validator didn't come up" >&2; tail -20 "$work/validator.log" >&2; return 1
}

echo "— validator $version at $rpc"
start --reset \
  --upgradeable-program GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz "$so_launchpad" "$wallet" \
  --upgradeable-program 9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg "$so_pool" "$wallet" \
  --bpf-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s "$fixtures/mpl_token_metadata.so" \
  --bpf-program DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb "$fixtures/raydium_cpmm.so" \
  --account 5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy "$fixtures/cpmm_amm_config_0.json" \
  --account 3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy "$fixtures/cpmm_create_pool_fee.json"
# A dedicated operator, funded by the local faucet. Do not use
# the CLI's default identity or expose a key outside the temporary tree.
cd "$backend"
export RPC="$rpc" KEYPAIR="$work/wallet.json" STATE="$work/state.json"
node --input-type=module <<'JS'
import { Connection, Keypair } from "@solana/web3.js";
import { checkNetwork } from "./network.js";
import { readFileSync } from "node:fs";
const conn = new Connection(process.env.RPC, "confirmed");
if (await checkNetwork(conn) !== "local") throw new Error("Expected a local validator");
const wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR))));
await conn.confirmTransaction(await conn.requestAirdrop(wallet.publicKey, 500_000_000_000), "confirmed");
JS
node test/priority_v3.mjs
for t22 in 1 0; do
  export T22="$t22" STATE="$work/state-$t22.json"
  echo "— exercising launch programs with T22=$T22"
  node test/devnet_v3.mjs
  node test/raydium_v3.mjs
  node test/cli_local.mjs
done
echo "ok: launchpad backend on local validator $version at $commit"
