// Local comparison by default. --live adds read-only checks on public RPCs.
import { parseArgs } from "node:util";
import { Connection } from "@solana/web3.js";
import { DEVNET_RPC } from "../network.js";
import { verifyDependencies, verifyFixtures } from "../fixtures.js";

const { values } = parseArgs({ options: { live: { type: "boolean" } } });
const report = { fixtures: await verifyFixtures() };
if (values.live) {
  report.devnet = await verifyDependencies(new Connection(DEVNET_RPC, "confirmed"), "devnet");
  report.mainnet = await verifyDependencies(new Connection("https://api.mainnet-beta.solana.com", "confirmed"), "mainnet");
}
console.log(JSON.stringify(report, null, 2));
