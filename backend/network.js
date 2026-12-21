// All launch and upgrade commands operate on devnet or a loopback validator.
// Never infer a network from a name in the RPC URL.
export const DEVNET_RPC = "https://api.devnet.solana.com";
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TESTNET_GENESIS = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

export async function checkNetwork(conn) {
  const endpoint = new URL(conn.rpcEndpoint);
  const genesis = await conn.getGenesisHash();
  if (genesis === DEVNET_GENESIS) return "devnet";
  if (genesis && ![MAINNET_GENESIS, TESTNET_GENESIS].includes(genesis) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) return "local";
  throw new Error("This command requires Solana devnet or a local validator.");
}

// Integration runs make several writes and cannot be previewed as one
// transaction. Public runs must opt in even if a signer is in scope.
export async function checkTestNetwork(conn, args = process.argv.slice(2)) {
  const network = await checkNetwork(conn);
  if (network === "devnet" && (!args.includes("--execute") || process.env.DRY_RUN === "1")) {
    throw new Error("This test sends devnet transactions. Add --execute or use npm run e2e:local.");
  }
  return network;
}
