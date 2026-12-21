#!/bin/sh
# Tests scripts/deploy.mjs (and scripts/upgrade.mjs after it) against a
# LOCAL solana-test-validator, with throwaway keys and its free airdrops:
#
#   solana-test-validator --reset            # Agave 4.x: v3 programs are sBPF v3
#   cd backend && RPC=http://127.0.0.1:8899 sh test/deploy_local.sh
#
# It refuses devnet and mainnet (by genesis hash). Steps: a dry run; the
# launchpad deployed and its upgrade authority handed on; the same deploy
# again (refused); the pool deployed with the payer as authority, then
# upgraded with upgrade.mjs to the mainnet build's bytes; an upgrade by a
# key that isn't the authority (refused); a --max-len below the program's
# size (refused). Builds first: cd tests && cargo run --release --example
# build && V3_CLUSTER=mainnet cargo run --release --example build.
set -eu
RPC=${RPC:-http://127.0.0.1:8899}
export RPC
genesis=$(curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash"}' "$RPC" | sed 's/.*"result":"\([^"]*\)".*/\1/')
case "$genesis" in
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG|5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d|"")
    echo "refusing: $RPC is not a local validator (genesis '$genesis')"; exit 1 ;;
esac
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
for k in payer prog prog2 prog3 auth; do solana-keygen new --no-bip39-passphrase --silent --force -o "$T/$k.json" >/dev/null; done
solana airdrop -u "$RPC" 100 "$(solana-keygen pubkey "$T/payer.json")" >/dev/null
export KEYPAIR="$T/payer.json"
AUTH=$(solana-keygen pubkey "$T/auth.json")
LP=../target/deploy/launchpad-v3.so
POOL=../target/deploy/pool-v3.so
POOL_MAINNET=../target/deploy/pool-v3-mainnet.so
run() { node "$@" 2>&1 | tr '\r' '\n' | grep -v '^wrote\|punycode\|deprecation' || true; }
expect() { if ! printf '%s\n' "$2" | grep -q "$1"; then printf '%s\n' "$2"; echo "FAILED: expected '$1'"; exit 1; fi; echo "  ✓ $3"; }

out=$(DRY_RUN=1 PROGRAM_KEYPAIR="$T/prog.json" run scripts/deploy.mjs "$LP" --authority "$AUTH")
expect "DRY_RUN: nothing sent" "$out" "dry run: every step priced, nothing sent"
out=$(PROGRAM_KEYPAIR="$T/prog.json" run scripts/deploy.mjs "$LP" --authority "$AUTH")
expect "upgrade authority $AUTH" "$out" "launchpad deployed, bytes read back, authority handed on and read back"
out=$(PROGRAM_KEYPAIR="$T/prog.json" run scripts/deploy.mjs "$LP")
expect "already exists" "$out" "a second deploy at the same address refused"
out=$(PROGRAM_KEYPAIR="$T/prog2.json" run scripts/deploy.mjs "$POOL")
expect "upgrade authority $(solana-keygen pubkey "$T/payer.json")" "$out" "pool deployed, the payer the authority"
out=$(run scripts/upgrade.mjs "$(solana-keygen pubkey "$T/prog2.json")" "$POOL_MAINNET")
expect "deployed bytes match" "$out" "the pool upgraded with upgrade.mjs, bytes read back"
out=$(run scripts/upgrade.mjs "$(solana-keygen pubkey "$T/prog.json")" "$LP")
expect "not this program's upgrade authority" "$out" "an upgrade by a key that isn't the authority refused"
out=$(PROGRAM_KEYPAIR="$T/prog3.json" run scripts/deploy.mjs "$POOL" --max-len 100)
expect "must be at least" "$out" "a --max-len below the program's size refused"
echo "ok: deploy.mjs and upgrade.mjs on $RPC"
