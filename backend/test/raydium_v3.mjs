// One full path using the same builders and submission code as the CLI.
// The validator loads the real devnet CPMM and Token Metadata fixtures.
// On devnet this spends test SOL and requires explicit execution.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { DEVNET_RPC, checkTestNetwork } from "../network.js";
import { deployment } from "../deployment.js";
import * as lp from "../launchpad_v3.js";
import * as op from "../operations.js";
import * as ray from "../raydium.js";
import { execute, prepare } from "../transactions.js";
import { verifyLaunch } from "../verify_launch.js";

const conn = new Connection(process.env.RPC ?? DEVNET_RPC, "confirmed");
const chain = await deployment(conn);
assert(chain.cpmm, chain.reason);
assert.equal(await checkTestNetwork(conn), chain.network);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR))));
const me = payer.publicKey;
const initial = await conn.getBalance(me, "confirmed");
assert(initial >= 300_000_000, "This run needs 0.3 SOL on the test network.");
const native = lp.ata(me, lp.NATIVE_MINT);
const wrapped = await conn.getAccountInfo(native);
async function send(label, plan) {
  const prepared = await prepare(conn, plan, me);
  const result = await execute(conn, prepared, payer);
  console.log(`✓ ${label} at slot ${result.slot} (${result.signature})`);
  return result;
}

const terms = JSON.parse(readFileSync(new URL("../examples/sol-devnet.json", import.meta.url)));
const id = BigInt(Date.now());
const setup = op.configPlan(terms, me, id);
await send("create SOL config", setup);
const config = await op.readConfig(conn, setup.summary.config);
assert.equal(config.threshold, 30_000_000n);
assert.equal(config.poolTokens, 250_000_000_000_000n);
assert.equal(config.saleAmount + config.poolTokens, config.totalSupply);
assert(config.graduateCpmm && !config.burnLp && config.poolFeeBps === 0n);
const meta = { name: "Rattle test", symbol: "RTST", uri: "" };
const launch = await op.launchPlan(conn, me, config, meta, 1_000_000n);
const { curve, mint, firstBuy } = launch.summary;
await send("launch and atomic first buy", launch);
const load = () => op.readLaunch(conn, curve);
const balance = () => lp.fetchBalance(conn, me, mint);
let state = await load();
assert.equal(lp.sourceCommit(state.curve), chain.release.commit);
assert.equal(state.curve.sold, firstBuy.tokens);
assert.equal(state.curve.reserve, firstBuy.quote);
assert.equal(await balance(), firstBuy.receives);
const [mintAccount, metadata] = await conn.getMultipleAccountsInfo([mint, state.keys.metadata]);
assert(mintAccount.owner.equals(lp.TOKEN_PROGRAM_ID));
assert.equal(mintAccount.data.readUInt32LE(0), 0, "mint authority removed");
assert.equal(mintAccount.data.readBigUInt64LE(36), config.totalSupply);
assert.equal(mintAccount.data.readUInt32LE(46), 0, "no freeze authority");
assert(metadata.owner.equals(lp.METADATA_PROGRAM_ID));
assert.equal(lp.decodeMetadata(metadata.data).name, meta.name);
console.log(`✓ minted ${config.totalSupply} base units with metadata, no mint or freeze authority`);
await assert.rejects(op.graduationPlan(conn, me, state), /sold-out/);

const sell = await op.tradePlan(conn, me, state, "sell", firstBuy.receives / 4n, 1n);
await send("sell on the bonding curve", sell);
state = await load();
assert.equal(state.curve.sold, firstBuy.tokens - sell.summary.amount);
const fill = await op.tradePlan(conn, me, state, "buy", 40_000_000n, config.saleAmount - state.curve.sold);
assert(fill.summary.soldOut);
await send("fill the rest of the sale", fill);
state = await load();
assert.equal(state.curve.state, 1);
assert.equal(state.curve.reserve, config.threshold);
assert.equal(await balance(), config.saleAmount);
await assert.rejects(op.tradeQuote(conn, state, "buy", 1n), /sold out/);

const graduation = await op.graduationPlan(conn, me, state);
const before = await conn.getBalance(me);
const graduationTx = await send("graduate to Raydium CPMM", graduation);
const paid = BigInt(before - await conn.getBalance(me));
assert(paid >= graduation.summary.creationFee && paid <= graduation.summary.fundingBeforeNetworkFee + lp.PRIORITY_CAP_LAMPORTS + 5000n);
state = await load();
assert.equal(state.curve.state, 2);
assert(state.curve.pool.equals(graduation.summary.pool));
await assert.rejects(op.graduationPlan(conn, me, state), /sold-out/);
let pool = await ray.readPool(conn, config, state.curve);
assert.equal(pool.quote, graduation.summary.poolQuote);
assert.equal(pool.base, graduation.summary.poolTokens);
assert(await lp.fetchBalance(conn, state.keys.authority, pool.keys.lpMint) > 0n);
assert.equal(await lp.fetchBalance(conn, me, pool.keys.lpMint), 0n);
console.log(`✓ pool ${pool.keys.pool} · ${pool.quote} lamports plus ${pool.base} base units · LP locked · ${paid} lamports paid`);

// Raydium sets open_time just after the migration block. Read the clock
// sysvar rather than assuming a particular slot duration or local time.
const clock = new PublicKey("SysvarC1ock11111111111111111111111111111111");
for (let i = 0; i < 45; i++) {
  const now = (await conn.getAccountInfo(clock)).data.readBigInt64LE(32);
  if (now >= pool.openTime) break;
  if (i === 44) throw new Error("Raydium pool did not open.");
  await pause(500);
}
for (const [side, amount] of [["buy", 1_000_001n], ["sell", 1_000_000_000_001n]]) {
  const { summary } = await op.tradeQuote(conn, state, side, amount);
  assert.equal(summary.route, "raydium");
  assert(summary.out > 0n);
  const tokens = await balance();
  const sol = BigInt(await conn.getBalance(me));
  const wsol = await lp.fetchBalance(conn, me, lp.NATIVE_MINT);
  const trade = await op.tradePlan(conn, me, state, side, amount, summary.out);
  const tx = await prepare(conn, trade, me);
  await execute(conn, tx, payer);
  const delta = BigInt(await conn.getBalance(me)) - sol + tx.fee + await lp.fetchBalance(conn, me, lp.NATIVE_MINT) - wsol;
  assert.equal(delta, side === "buy" ? -amount : summary.out);
  assert.equal(await balance() - tokens, side === "buy" ? summary.out : -amount);
  console.log(`✓ ${side} on Raydium · ${amount} in · ${summary.out} out · exact wallet deltas`);
}
pool = await ray.readPool(conn, config, state.curve);
assert(pool.baseFees > 0n && pool.quoteFees > 0n);
const old = state.curve;
await send("collect both Raydium creator fees into the launch", await op.collectPlan(conn, me, state));
state = await load();
const current = state.curve;
assert.equal(current.creatorFees + current.platformFees - old.creatorFees - old.platformFees, pool.quoteFees);
assert.equal(current.creatorBaseFees + current.platformBaseFees - old.creatorBaseFees - old.platformBaseFees, pool.baseFees);
await assert.rejects(op.collectPlan(conn, me, state), /No Raydium fees/);
for (const platform of [false, true]) {
  const quote = lp.claimTx(state.keys, config.quoteMint, me, platform);
  const base = lp.claimBaseTx(state.keys, me, platform);
  await send(platform ? "claim platform fees" : "claim creator fees", { tx: quote.add(...base.instructions) });
}
const final = (await load()).curve;
assert.equal(final.creatorFees + final.platformFees + final.creatorBaseFees + final.platformBaseFees, 0n);
const verified = await verifyLaunch(conn, curve, { graduationSignature: graduationTx.signature });
assert(verified.ok, verified.reason);
assert.equal(verified.graduationReceipt.lockedLp, verified.graduationReceipt.mintedLp);
assert.equal(verified.graduationReceipt.burnedLp, 0n);
assert.equal(verified.vaults.base.owed + verified.vaults.quote.owed, 0n);
console.log(`✓ Accounting at slot ${verified.slot} and graduation at ${verified.graduationReceipt.slot} verified`);
assert.equal(!!await conn.getAccountInfo(native), !!wrapped, "wrapped SOL account lifecycle");
console.log(`ok: SOL launch ${curve} · mint ${mint} · Raydium CPMM ${pool.keys.pool} · ${initial - await conn.getBalance(me)} lamports net cost`);
