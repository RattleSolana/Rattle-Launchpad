#!/bin/sh
# Run the first-deploy and recovery checks on a loopback Agave 4.x validator.
# They generate local signers and independently rebuild both program versions.
set -eu
cd "$(dirname "$0")/.."
export RPC="${RPC:-http://127.0.0.1:8899}"
exec node test/deploy_local.mjs
