#!/bin/sh
# Fetches programs and accounts the tests load from devnet into
# tests/fixtures. They aren't kept in this repository: they have their own
# licenses (and owners).
#   - the Token Metadata program;
#   - Raydium's CPMM program, its AmmConfig index 0 and its create-pool fee
#     receiver, for graduation to CPMM (SPEC-v3).
set -e
cd "$(dirname "$0")"
mkdir -p fixtures
solana program dump -u devnet metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s fixtures/mpl_token_metadata.so
solana program dump -u devnet DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb fixtures/raydium_cpmm.so
solana account -u devnet 5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy --output json-compact --output-file fixtures/cpmm_amm_config_0.json >/dev/null
solana account -u devnet 3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy --output json-compact --output-file fixtures/cpmm_create_pool_fee.json >/dev/null
