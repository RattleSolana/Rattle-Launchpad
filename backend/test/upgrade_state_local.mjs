// Keep live positions across the actual loader upgrade. The public program
// already has v3 launches whose original venue remains Pool v3.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { deployment } from "../deployment.js";
import { checkNetwork } from "../network.js";
import { configPlan, readConfig, readLaunch } from "../operations.js";
import { prepare, execute } from "../transactions.js";
import * as lp from "../launchpad_v3.js";

const [phase, path] = process.argv.slice(2);
assert(["before", "after"].includes(phase) && path);
const conn = new Connection(process.env.RPC, "confirmed");
assert.equal(await checkNetwork(conn), "local");
const previous = "76564a4b7c416c5fc0ca966a8fb1081d323aac74";
const status = await deployment(conn);
if (phase === "before") assert.equal(status.release?.commit, previous);
else assert(status.release?.cpmm);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR))));
const me = payer.publicKey;
const id = 775n;
const configAddress = lp.configAddress(me, id);
const native = lp.NATIVE_MINT;
const stake = 1_000_000_000_000n;
const send = async (tx, ...signers) =>
  execute(conn, await prepare(conn, { tx, signers }, me, "off"), payer);
const read = async key => (await conn.getAccountInfo(key, "confirmed")).data;
const holder = async l => lp.decodeHolder(await read(lp.holderPosition(l.curve, me)));
const pool = async l => lp.decodePool(await read(lp.poolKeys(l.mint).pool));
const keyset = address => ({ ...lp.launchKeys(new PublicKey(address)), config: configAddress });

async function waitFor(slot) {
  for (let i = 0; i < 300; i++) {
    if (BigInt(await conn.getSlot("confirmed")) >= slot) return;
    await pause(400);
  }
  throw new Error("Timed out waiting for the holder slot");
}

async function snapshot(trading, sold, graduated) {
  const market = lp.poolKeys(graduated.mint);
  const keys = [configAddress, ...[trading, sold, graduated].flatMap(l => [
    l.curve, l.mint, l.metadata, l.baseVault, l.quoteVault, lp.ata(me, l.mint),
  ]), lp.holderVault(trading.curve), lp.holderPosition(trading.curve, me),
  market.pool, market.baseVault, market.quoteVault, market.creatorPosition, market.platformPosition];
  const accounts = await conn.getMultipleAccountsInfo(keys, "confirmed");
  return accounts.map((a, i) => {
    assert(a, "Missing account " + keys[i]);
    return [keys[i].toBase58(), a.owner.toBase58(), a.lamports, createHash("sha256").update(a.data).digest("hex")];
  });
}

if (phase === "before") {
  const example = JSON.parse(readFileSync(new URL("../examples/sol-devnet.json", import.meta.url)));
  const { summary } = configPlan(example, me, id);
  const terms = { ...summary.terms, cpmm: null, poolFeeBps: 30n, holderShareBps: 2000n,
    feeMode: 0n, feeStartBps: 100n, feeEndBps: 100n };
  assert.equal(lp.checkConfig(terms).error, undefined);
  await send(new Transaction().add(lp.createConfigIx(me, id, native, me, me, terms)));
  const config = await readConfig(conn, configAddress);
  assert(!config.graduateCpmm);
  async function launch(name, maxIn) {
    const built = await lp.launchTx(conn, me, config, { name, symbol: "OLD", uri: "" }, { maxIn, minOut: 1n });
    await send(built.tx, built.curve);
    return keyset(built.keys.curve);
  }
  const trading = await launch("Trading", 1_000_000n);
  await send(lp.holderStakeTx(trading, me, stake));
  await waitFor((await holder(trading)).activateSlot);
  await send(lp.holderClaimTx(trading, native, me));
  // Accrue a real liability before the upgrade.
  await send(lp.tradeTx(trading, native, me, lp.KIND.buyExactIn, 2_000_000n, 1n));
  const state = (await readLaunch(conn, trading.curve)).curve;
  assert.equal(state.holderStaked, stake);
  assert(lp.holderClaimable(state, await holder(trading)) > 0n);
  const sold = await launch("Sold", 31_000_000n);
  const graduated = await launch("Graduated", 31_000_000n);
  await send(lp.graduateTx(graduated, config, me));
  const launches = [trading, sold, graduated];
  const accounts = await snapshot(...launches);
  writeFileSync(path, JSON.stringify({ curves: launches.map(l => l.curve), accounts }), { flag: "wx", mode: 0o600 });
  console.log(`✓ Previous release has a trading curve, staked rewards, a sold-out curve and a pool in ${accounts.length} accounts`);
} else {
  const { curves, accounts } = JSON.parse(readFileSync(path));
  const [trading, sold, graduated] = curves.map(keyset);
  assert.deepEqual(await snapshot(trading, sold, graduated), accounts);
  const launches = await Promise.all(curves.map(id => readLaunch(conn, new PublicKey(id))));
  assert.deepEqual(launches.map(l => l.curve.state), [0, 1, 2]);
  for (const { curve, config } of launches) {
    assert.equal(lp.sourceCommit(curve), previous);
    assert(!config.graduateCpmm);
  }
  const { curve, config } = launches[0];
  const claimable = lp.holderClaimable(curve, await holder(trading));
  assert(claimable > 0n);
  const before = BigInt(await conn.getBalance(me));
  const paid = await send(lp.holderClaimTx(trading, native, me));
  const history = await conn.getTransaction(paid.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  assert.equal(BigInt(await conn.getBalance(me)) - before + BigInt(history.meta.fee), claimable);
  await waitFor((await holder(trading)).unlockSlot);
  const bal = l => lp.fetchBalance(conn, me, l.mint);
  const held = await bal(trading);
  await send(lp.holderUnstakeTx(trading, me, stake));
  assert.equal(await bal(trading), held + stake);
  const current = async () => (await readLaunch(conn, trading.curve)).curve;
  const q = lp.quoteTrade(config, await current(), lp.KIND.buyExactIn, 1_000_000n, 1n, BigInt(await conn.getSlot()), false);
  assert(q.receives > 0n);
  await send(lp.tradeTx(trading, native, me, lp.KIND.buyExactIn, 1_000_000n, q.receives));
  assert.equal(await bal(trading), held + stake + q.receives);
  for (const platform of [false, true]) await send(lp.claimTx(trading, native, me, platform));
  const settled = await current();
  assert.equal(settled.creatorFees + settled.platformFees + settled.holderStaked, 0n);
  // An older sold-out curve has no recorded sale slot. It still uses the
  // original route without the delay that applies to Raydium fallbacks.
  assert.equal(launches[1].curve.soldOutSlot, 0n);
  await send(lp.graduateTx(sold, config, me));
  const allocation = lp.graduation(config);
  const created = await pool(sold);
  assert.equal(created.base, allocation.poolTokens);
  assert.equal(created.quote, allocation.poolQuote);
  const swap = lp.quoteSwap(await pool(graduated), 0, 1_000_000n);
  assert(swap.out > 0n);
  const tokens = await bal(graduated);
  await send(lp.swapTx(graduated.mint, native, me, 0, 1_000_000n, swap.out));
  assert.equal(await bal(graduated), tokens + swap.out);
  console.log(`✓ All ${accounts.length} old accounts preserved, rewards paid, stake returned, fees claimed, sale graduated and old pool traded`);
}
