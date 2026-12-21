// All launch and upgrade commands operate on devnet or a loopback validator.
// Never infer a network from a name in the RPC URL.
export const DEVNET_RPC = "https://api.devnet.solana.com";
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TESTNET_GENESIS = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

export async function checkNetwork(conn) {
  const endpoint = new URL(conn.rpcEndpoint);
  const genesis = await conn.getGenesisHash();
  if (genesis === DEVNET_GENESIS) return "devnet";
  if (genesis && ![MAINNET_GENESIS, TESTNET_GENESIS].includes(genesis) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) return "local";
  throw new Error("This command requires Solana devnet or a local validator.");
}
