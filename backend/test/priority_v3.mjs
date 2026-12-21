// The client's compute limits and priority fees (launchpad_v3.js): the
// price from recent fees per level, the cap, the limit from a simulation,
// and the budget instructions replaced, not added to. Against a stub
// connection, so it runs anywhere:
//
//   node test/priority_v3.mjs
//
// RPC=<url> (a local solana-test-validator) also runs setPriority on a real
// transfer there: a real simulation and a real fee query. Never point it at
// mainnet; it sends nothing either way.

import { checkNetwork } from "../network.js";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const fees = (...f) => f.map((prioritizationFee, slot) => ({ slot, prioritizationFee }));
const budget = (tx) => tx.instructions.filter((i) => i.programId.equals(ComputeBudgetProgram.programId));
let n = 0;
const ok = (what) => console.log(`  ✓ ${what}`, ++n);

// The price per level.
const recent = fees(0, 0, 100, 300, 200, 1_000, 50_000, 400);
assert.equal(v3.priorityPrice(recent, "off"), 0n);
assert.equal(v3.priorityPrice(recent, "normal"), 300n); // median of 100,200,300,400,1000,50000
assert.equal(v3.priorityPrice(recent, "fast"), 1_000n); // 75th percentile
assert.equal(v3.priorityPrice(fees(0, 0), "fast"), 0n);
assert.equal(v3.priorityPrice([], "normal"), 0n);
assert.equal(v3.priorityPrice(fees(7), "normal"), 7n);
ok("price: none off; the median for normal and the 75th percentile for fast, of the non-zero recent fees; none without any");

// The cap.
assert.deepEqual(v3.cappedPrice(200_000, 1_000n), { microLamports: 1_000n, lamports: 200n });
assert.deepEqual(v3.cappedPrice(1_000, 1n), { microLamports: 1n, lamports: 1n }); // rounded up
const big = v3.cappedPrice(400_000, 50_000_000_000n);
assert.ok(big.lamports <= v3.PRIORITY_CAP_LAMPORTS && big.lamports > v3.PRIORITY_CAP_LAMPORTS - 1n, `capped: ${big.lamports}`);
assert.equal(big.microLamports, 2_500_000n);
assert.deepEqual(v3.cappedPrice(400_000, 50_000_000_000n, 10_000n), { microLamports: 25_000n, lamports: 10_000n });
ok(`cap: at most ${v3.PRIORITY_CAP_LAMPORTS} lamports a transaction, the price lowered to fit`);

// The limit.
assert.equal(v3.unitsFor(100_000), 125_000);
assert.equal(v3.unitsFor(1), 10_002);
assert.equal(v3.unitsFor(1_390_000), v3.MAX_COMPUTE_UNITS);
ok("limit: 15% and 10,000 over what the simulation used, at most 1,400,000");

// Budget instructions replaced, first, in order.
const a = Keypair.generate().publicKey;
const b = Keypair.generate().publicKey;
const tx = new Transaction().add(
  ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
  SystemProgram.transfer({ fromPubkey: a, toPubkey: b, lamports: 1 }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 9 }),
);
v3.withComputeBudget(tx, 123_456, 77n);
assert.equal(tx.instructions.length, 3);
assert.equal(budget(tx).length, 2);
assert.equal(tx.instructions[0].data[0], 2); // SetComputeUnitLimit
assert.equal(tx.instructions[0].data.readUInt32LE(1), 123_456);
assert.equal(tx.instructions[1].data[0], 3); // SetComputeUnitPrice
assert.equal(tx.instructions[1].data.readBigUInt64LE(1), 77n);
v3.withComputeBudget(tx, 5_000, 0n);
assert.equal(budget(tx).length, 1, "no price instruction at 0");
ok("budget: the transaction's own limit and price replaced, first, a price only when there is one");

// setPriority with a stub: the simulation's units, the fees for the accounts written.
const stub = (unitsConsumed, err, samples) => {
  const seen = {};
  return {
    seen,
    simulateTransaction: async (vtx, cfg) => {
      seen.sim = cfg;
      seen.limitWhenSimulated = vtx.message.compiledInstructions.length;
      return { value: { err, unitsConsumed } };
    },
    getRecentPrioritizationFees: async (cfg) => {
      seen.locked = cfg.lockedWritableAccounts.map((k) => k.toBase58());
      return samples;
    },
  };
};
const fresh = () => {
  const t = new Transaction().add(SystemProgram.transfer({ fromPubkey: a, toPubkey: b, lamports: 1 }));
  t.feePayer = a;
  t.recentBlockhash = Keypair.generate().publicKey.toBase58();
  return t;
};
let c = stub(150_000, null, fees(10_000, 20_000, 30_000));
let t = fresh();
let r = await v3.setPriority(c, t, "normal");
assert.deepEqual(r, { units: 182_500, microLamports: 20_000n, lamports: 3_650n, simulated: true });
assert.deepEqual(c.seen.sim, { sigVerify: false, replaceRecentBlockhash: true });
assert.deepEqual(new Set(c.seen.locked), new Set([a.toBase58(), b.toBase58()]));
assert.equal(budget(t).length, 2);
ok("setPriority: the simulated units with margin, the median recent fee for the written accounts");

c = stub(0, { InstructionError: [0, "Custom"] }, fees(5));
t = fresh();
t.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }));
r = await v3.setPriority(c, t, "fast");
assert.equal(r.units, 300_000, "a failed simulation keeps the limit the transaction had");
assert.equal(r.simulated, false);
r = await v3.setPriority(stub(100, null, fees(1e12)), fresh(), "fast");
assert.ok(r.lamports <= v3.PRIORITY_CAP_LAMPORTS, "capped");
r = await v3.setPriority(stub(100, null, fees(1e12)), fresh(), "off");
assert.equal(r.lamports, 0n);
ok("setPriority: a failed simulation keeps the given limit; a huge fee is capped; off pays nothing");

// A real validator, if given (local only: it sends nothing, but say so).
if (process.env.RPC) {
  const conn = new Connection(process.env.RPC, "confirmed");
  if (await checkNetwork(conn) !== "local") throw new Error("Use a local validator for the fee test.");
  const payer = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(payer.publicKey, LAMPORTS_PER_SOL), "confirmed");
  const real = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: b, lamports: 5_000_000 }));
  real.feePayer = payer.publicKey;
  real.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  r = await v3.setPriority(conn, real, "normal");
  assert.equal(r.simulated, true);
  assert.ok(r.units >= 10_000 && r.units < 20_000, `a transfer's limit: ${r.units}`);
  ok(`on ${process.env.RPC}: a real simulation (limit ${r.units}) and fee query (${r.microLamports} µlamports)`);
}
console.log(`ok: ${n} checks`);
