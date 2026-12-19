// Seeds devnet with demo launches for the v3 page: named tokens with images
// (app/demo/*.json, served from the repo), each with a first buy and a few
// trades so the cards show some life. Desert Bloom and Night Owl are priced
// in test USDC (Night Owl on the config with fees in both tokens, when
// devnet_v3_base.json has it), Copper Kite in SOL (small amounts).
//
//   KEYPAIR=devnet-payer.json node test/seed_demo_v3.mjs
//
// Writes the launches to devnet_v3_demo.json.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => (existsSync(join(here, "..", f)) ? JSON.parse(readFileSync(join(here, "..", f), "utf8")) : null);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8"))));
const me = payer.publicKey;
async function retryingFetch(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 429 || i >= 6) return res;
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
}
const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", { commitment: "confirmed", fetch: retryingFetch });
const start = await conn.getBalance(me);
if (start < 300_000_000) throw new Error(`only ${start / 1e9} SOL: not seeding`);

const usdcConfig = new PublicKey(read("devnet_v3.json").config);
const solConfig = new PublicKey(read("devnet_v3_sol.json").config);
const baseConfig = read("devnet_v3_base.json")?.config ? new PublicKey(read("devnet_v3_base.json").config) : usdcConfig;
const BASE = "https://raw.githubusercontent.com/RattleSolana/Rattle-Launchpad/main/app/demo/";
// [name, symbol, file, config, first buy, then buys exact in]
const DEMOS = [
  ["Desert Bloom", "BLOOM", "bloom", usdcConfig, 150_000_000n, [400_000_000n, 250_000_000n]],
  ["Copper Kite", "KITE", "kite", solConfig, 2_000_000n, [3_000_000n]],
  ["Night Owl", "OWL", "owl", baseConfig, 80_000_000n, [300_000_000n, 120_000_000n]],
];

const out = [];
for (const [name, symbol, file, configKey, first, buys] of DEMOS) {
  const config = v3.decodeConfig((await conn.getAccountInfo(configKey)).data, configKey);
  const built = await v3.launchTx(conn, me, config, { name, symbol, uri: `${BASE}${file}.json` }, { maxIn: first, minOut: 0n });
  const sig = await sendAndConfirmTransaction(conn, built.tx, [payer, built.curve], { commitment: "confirmed" });
  console.log(`✓ launch ${name}: https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  const l = { ...built.keys, config: configKey };
  for (const a of buys) {
    const s = await sendAndConfirmTransaction(conn, v3.tradeTx(l, config.quoteMint, me, v3.KIND.buyExactIn, a, 0n, null), [payer], { commitment: "confirmed" });
    console.log(`  buy: https://explorer.solana.com/tx/${s}?cluster=devnet`);
  }
  out.push({ name, symbol, curve: built.curve.publicKey.toBase58(), mint: built.keys.mint.toBase58(), launch: sig });
}
writeFileSync(join(here, "..", "devnet_v3_demo.json"), JSON.stringify(out, null, 2) + "\n");
const end = await conn.getBalance(me);
console.log(`\nok: ${out.length} demo launches. Spent ${(start - end) / 1e9} SOL; ${end / 1e9} SOL left.`);
