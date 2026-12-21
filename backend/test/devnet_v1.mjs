// Runs the launchpad's transactions on devnet with local keypairs: creates
// the config if it's missing, launches two tokens, buys, sells, and claims
// both fee balances, checking each step against the client's quotes.
//
//   KEYPAIR=payer.json CONFIG_KEYPAIR=config.json npm run devnet:v1 -- --execute

import { checkTestNetwork } from "../network.js";
import { readFileSync } from "node:fs";
import { Connection, Keypair, sendAndConfirmTransaction } from "@solana/web3.js";
import * as lp from "../launchpad_v1.js";

const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
await checkTestNetwork(conn);
const load = (path) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const payer = load(process.env.KEYPAIR);
const send = async ({ tx, signers }) => sendAndConfirmTransaction(conn, tx, [payer, ...signers]);
const assert = (ok, what) => { if (!ok) { console.error("FAILED:", what); process.exit(1); } };
const link = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const books = (c) => BigInt(c.lamports) === c.baseLamports + c.realSol + c.creatorFees + c.platformFees;

let config = await lp.fetchConfig(conn);
if (!config) {
  const configKp = load(process.env.CONFIG_KEYPAIR);
  assert(configKp.publicKey.equals(lp.CONFIG), "the config keypair matches launchpad.js");
  console.log("config", link(await send(await lp.initConfigTx(conn, payer.publicKey, 30n, 200n, payer.publicKey, configKp))));
  config = await lp.fetchConfig(conn);
}
assert(config.recipient.equals(payer.publicKey), "this keypair is the fee recipient");
console.log(`config: platform ${config.platformBps} bps, creator cap ${config.maxCreatorBps} bps`);

// A launch with no anti-sniper fee, for exact checks.
const name = process.argv[2] ?? "Rattle";
const launch = await lp.launchTx(conn, payer.publicKey, name, { sniperBps: 0n, sniperSlots: 0n });
console.log("launch", name, link(await send(launch)));
let c = await lp.fetchCurve(conn, launch.curve);
assert(c && c.name === name && c.creatorBps === 70n && c.platformBps === 30n, "the curve records its terms");
console.log("curve", launch.curve.toBase58());

const solIn = 500_000_000n;
const q = lp.quoteBuy(c, solIn, 0n);
console.log("buy 0.5 SOL", link(await send(await lp.buyTx(conn, payer.publicKey, launch.curve, solIn, q.tokensOut))));
let p = await lp.findPosition(conn, launch.curve, payer.publicKey);
assert(p && p.balance === q.tokensOut, `bought ${q.tokensOut} tokens (got ${p?.balance})`);
c = await lp.fetchCurve(conn, launch.curve);
assert(c.creatorFees === lp.bpsDown(solIn, 70n) && c.platformFees === lp.bpsUp(solIn, 100n) - lp.bpsDown(solIn, 70n), "the fee splits 0.7% / 0.3%");
console.log(`  ${Number(q.tokensOut) / 1e6} tokens; fees: creator ${Number(c.creatorFees) / 1e9} SOL, platform ${Number(c.platformFees) / 1e9} SOL`);

const half = p.balance / 2n;
const s = lp.quoteSell(c, half, 0n);
const before = await conn.getBalance(payer.publicKey);
console.log("sell half", link(await send(lp.sellTx(payer.publicKey, launch.curve, p.key, half, s.solOut))));
const after = await conn.getBalance(payer.publicKey);
assert(BigInt(after - before) === s.solOut - 5000n, `sold for ${s.solOut} lamports (got ${after - before + 5000})`);
c = await lp.fetchCurve(conn, launch.curve);
assert(books(c), "the books balance");

console.log("claim creator fees", link(await send(lp.claimCreatorFeesTx(payer.publicKey, launch.curve))));
console.log("claim platform fees", link(await send(lp.claimPlatformFeesTx(payer.publicKey, launch.curve))));
c = await lp.fetchCurve(conn, launch.curve);
assert(c.creatorFees === 0n && c.platformFees === 0n && books(c), "both fee balances claimed");

// A launch with the anti-sniper fee: an early buy pays more than 1%.
const guarded = await lp.launchTx(conn, payer.publicKey, `${name} guarded`.slice(0, 32), { sniperBps: 2000n, sniperSlots: 150n });
console.log("launch with anti-sniper fee", link(await send(guarded)));
c = await lp.fetchCurve(conn, guarded.curve);
console.log("early buy 0.1 SOL", link(await send(await lp.buyTx(conn, payer.publicKey, guarded.curve, 100_000_000n, 1n))));
const g = await lp.fetchCurve(conn, guarded.curve);
const paid = g.creatorFees + g.platformFees;
console.log(`  fees paid: ${Number(paid) / 1e9} SOL (${Number(paid * 10_000n / 100_000_000n) / 100}%), of which creator ${Number(g.creatorFees) / 1e9}`);
assert(paid > lp.bpsUp(100_000_000n, 100n) && g.creatorFees === lp.bpsDown(100_000_000n, 70n) && books(g), "the anti-sniper fee goes to the platform");
console.log("ok");
