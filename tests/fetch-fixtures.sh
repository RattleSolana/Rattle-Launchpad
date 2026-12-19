#!/bin/sh
# Fetches the Token Metadata program from devnet into tests/fixtures, for the
# tests to load. It isn't kept in this repository: it has its own license.
set -e
cd "$(dirname "$0")"
mkdir -p fixtures
solana program dump -u devnet metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s fixtures/mpl_token_metadata.so
