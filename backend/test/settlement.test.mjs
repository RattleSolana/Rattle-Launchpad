import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import bs58 from "bs58";
import * as lp from "../launchpad_v3.js";
import { checkTestNetwork, DEVNET_GENESIS, DEVNET_RPC } from "../network.js";
import { deployedBytes, dataAddress, poolAvailability } from "../deployment.js";
import { LOADER_V3 } from "../vendor/verify.js";
import { holderPlan, holderState, referrerPlan, vestingAt, vestingPlan } from "../rewards.js";
import { finishPlan, tradeQuote, transferCreatorPlan } from "../operations.js";
import { receipt, graduationReceipt } from "../receipts.js";

const key = n => new PublicKey(Buffer.alloc(32, n));
const owner = key(1), address = key(2), partner = key(3);
const keys = { ...lp.launchKeys(key(4)), config: address };
const config = { address, holderShareBps: 2500n, saleAmount: 1000000n, quoteMint: lp.NATIVE_MINT, partner,
  graduateCpmm: true, cpmmIndex: 0n, vestAmount: 100n, vestCliff: 5n, vestDuration: 20n };
const curve = { address: keys.curve, mint: keys.mint, creator: owner, state: 2, graduationSlot: 100n, vestClaimed: 0n };
const devnet = { rpcEndpoint: DEVNET_RPC, getGenesisHash: () => DEVNET_GENESIS };
const account = (owner, n, executable = false) => ({ owner, data: Buffer.alloc(n), executable });
const put = (buf, at, value) => value.toBuffer().copy(buf, at);

test("vesting uses graduation, cliff, duration and previously claimed amount in raw units", async () => {
  const launch = { keys, config, curve };
  const clock = { getSlot: async () => 115 };
  assert.equal(vestingAt(launch, 104n).claimable, 0n);
  assert.equal(vestingAt(launch, 105n).claimable, 0n);
  assert.equal(vestingAt(launch, 115n).claimable, 50n);
  assert.equal(vestingAt(launch, 125n).claimable, 100n);
  assert.equal(vestingAt({ ...launch, config: { ...config, vestDuration: 0n } }, 105n).claimable, 100n);
  assert.throws(() => vestingAt({ ...launch, curve: { ...curve, vestClaimed: 51n } }, 115n), /Inconsistent/);
  await assert.rejects(vestingPlan(clock, partner, launch), /creator/);
  const claimed = { ...launch, curve: { ...curve, vestClaimed: 50n } };
  await assert.rejects(vestingPlan(clock, owner, claimed), /No vested/);
  const plan = await vestingPlan({ getSlot: () => 125 }, owner, claimed);
  assert.equal(plan.summary.vesting.claimable, 50n);
  assert.equal(plan.tx.instructions.at(-1).data[0], 9);
});

test("a creator transfer needs the creator, a new key and both signatures", () => {
  const next = key(9);
  const fees = { creatorFees: 7n, creatorBaseFees: 3n };
  const raydium = { ...curve, ...fees, vestClaimed: 40n, pool: lp.cpmmKeys(keys, config.quoteMint, 0n).pool };
  const launch = { keys, config: { ...config, metadataPolicy: 0n }, curve: raydium };
  assert.throws(() => transferCreatorPlan(partner, launch, next), /Only the launch's creator/);
  assert.throws(() => transferCreatorPlan(owner, launch, owner), /already/);
  const { tx, summary } = transferCreatorPlan(owner, launch, next);
  assert.deepEqual(summary.unclaimed, { quote: 7n, base: 3n, vesting: 60n });
  assert.deepEqual(summary.warnings, []);
  const [ix] = tx.instructions;
  assert(ix.programId.equals(lp.PROGRAM_ID));
  assert.equal(ix.data.toString("hex"), "1300000000000000");
  assert.deepEqual(ix.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
    [[keys.curve, false, true], [owner, true, false], [next, true, false]].map(([k, ...flags]) => [k.toBase58(), ...flags]));
  const legacy = { keys, config: { ...config, metadataPolicy: 1n }, curve: { ...raydium, pool: lp.poolKeys(keys.mint).pool } };
  assert.equal(transferCreatorPlan(owner, legacy, next).summary.warnings.length, 2);
  const sold = { ...launch, curve: { ...raydium, state: 1 } };
  assert.match(transferCreatorPlan(owner, sold, next).summary.warnings.join(), /graduation lands before/);
});

test("holder rewards use one slot, include pending units and preserve the lock through graduation", async () => {
  const current = account(lp.PROGRAM_ID, lp.CURVE_SIZE);
  const p = account(lp.PROGRAM_ID, lp.HOLDER_SIZE);
  const n = 1n << 20n;
  current.data.writeBigUInt64LE(0x0033_5656_5243_5452n);
  put(current.data, 8, address);
  put(current.data, 72, keys.mint);
  current.data.writeBigUInt64LE(1n, 336); // 1.0 in Q64.64
  current.data.writeBigUInt64LE(n, 344);
  current.data.writeBigUInt64LE(n + 7n, 352);
  current.data.writeBigUInt64LE(3n, 368);
  p.data.writeBigUInt64LE(0x0033_5644_4c48_5452n);
  put(p.data, 8, keys.curve);
  put(p.data, 40, owner);
  for (const [at, value] of [[72, n], [96, 7n], [104, 50n], [120, 3n], [128, 15n]]) p.data.writeBigUInt64LE(value, at);
  const launch = { config, keys };
  let slot = 14;
  const conn = { getMultipleAccountsInfoAndContext: async (ids, commitment) => {
    assert.equal(commitment, "confirmed");
    assert.deepEqual(ids, [keys.curve, lp.holderPosition(keys.curve, owner)]);
    return { context: { slot }, value: [current, p] };
  } };
  const pos = await holderState(conn, owner, launch);
  assert(pos.sharingFees);
  assert.equal(pos.activation, "waiting");
  assert.equal(pos.claimable, n + 7n);
  assert((await holderPlan(conn, owner, launch, "stake", 1n)).summary.relocksEntirePosition);
  await assert.rejects(holderPlan(conn, owner, launch, "unstake", n), /locked/);
  slot = 15;
  assert((await holderPlan(conn, owner, launch, "rewards")).summary.activate);
  current.data.writeBigUInt64LE(2n, 168);
  slot = 50;
  await assert.rejects(holderPlan(conn, owner, launch, "stake", 1n), /trading/);
  await assert.rejects(holderPlan(conn, owner, launch, "unstake", n + 4n), /exceeds/);
  const unstake = await holderPlan(conn, owner, launch, "unstake", n + 3n);
  assert.equal(unstake.tx.instructions.at(-1).data[0], 15);
  p.data.writeBigUInt64LE(2n, 88);
  await assert.rejects(holderState(conn, owner, launch), /position/);
});

test("partner referral registration accepts a blank funded PDA, rejects different partners and malformed entries", async () => {
  const allowed = { ...config, referrerAllowlist: true };
  const conn = { getAccountInfo: () => account(SystemProgram.programId, 0) };
  const plan = await referrerPlan(conn, partner, allowed, owner, true);
  assert.equal(plan.tx.instructions[0].data[0], 12);
  await assert.rejects(referrerPlan(conn, owner, allowed, owner, true), /partner/);
  await assert.rejects(referrerPlan(conn, partner, allowed, owner, false), /absent/);
  await assert.rejects(referrerPlan({ getAccountInfo: () => account(lp.PROGRAM_ID, 80) }, partner, allowed, owner, true), /entry/);
});

test("ordinary trades keep positive minimums, completion is restricted to zero-output base fees", async () => {
  const clock = { getSlot: async () => 100 };
  const terms = {
    ...config, baseFees: true, feeMode: 0n, feeStartBps: 5000n, dynMaxBps: 0n, dynFactor: 0n,
    creatorShareBps: 3000n, holderShareBps: 0n,
    saleAmount: 10n, threshold: 20n, segments: [{ end: 10n, vt: 20n, vq: 20n, q0: 0n }],
  };
  const launch = { config: terms, keys, curve: { ...curve, state: 0, launchSlot: 90n, sold: 9n, reserve: 17n } };
  await assert.rejects(tradeQuote(clock, launch, "buy", 3n), /finish/);
  await assert.rejects(finishPlan(clock, owner, launch, 2n), /exceeds/);
  const plan = await finishPlan(clock, owner, launch, 3n);
  assert.equal(plan.summary.spend, 3n);
  assert.equal(plan.summary.out, 0n);
  const buy = plan.tx.instructions.find(ix => ix.programId.equals(lp.PROGRAM_ID));
  assert.equal(buy.data.readBigUInt64LE(8), 3n);
  assert.equal(buy.data.readBigUInt64LE(16), 0n);
  launch.curve.sold = launch.curve.reserve = 0n;
  await assert.rejects(finishPlan(clock, owner, launch, 20n), /regular trade/);
});

test("deployment verifies loader linkage and the tier's wrapped SOL fee account", () => {
  const program = account(LOADER_V3, 36, true), data = account(LOADER_V3, 50);
  program.data.writeUInt32LE(2);
  put(program.data, 4, dataAddress(lp.PROGRAM_ID));
  data.data.writeUInt32LE(3);
  assert.equal(deployedBytes(lp.PROGRAM_ID, program, data).length, 5);
  assert.throws(() => deployedBytes(lp.POOL_PROGRAM_ID, program, data), /linkage/);
  const tier = account(lp.CPMM_PROGRAM_ID, 236), fee = account(lp.TOKEN_PROGRAM_ID, 165);
  Buffer.from([218, 244, 33, 104, 203, 203, 43, 111]).copy(tier.data);
  put(fee.data, 0, lp.NATIVE_MINT);
  fee.data[108] = 1;
  fee.data.writeUInt32LE(1, 109);
  assert(poolAvailability(program, tier, fee).enabled);
  fee.data[108] = 2;
  assert.throws(() => poolAvailability(program, tier, fee), /creation fee/);
  fee.data[108] = 1;
  tier.data.writeBigUInt64LE(1_000_000n, 12);
  assert.throws(() => poolAvailability(program, tier, fee), /rates/);
});

test("test clients require explicit execution on devnet", async () => {
  await assert.rejects(checkTestNetwork(devnet, []), /--execute/);
  const local = { rpcEndpoint: "http://127.0.0.1", getGenesisHash: () => "local" };
  assert.equal(await checkTestNetwork(local, []), "local");
});

test("a confirmed receipt distinguishes created and closed token accounts and preserves exact amounts", async () => {
  const signature = bs58.encode(Buffer.alloc(64, 8));
  const addresses = [owner, lp.PROGRAM_ID, key(20), key(21)];
  const amount = "1111111111111111111";
  const record = accountIndex => ({
    accountIndex, owner: owner.toBase58(), mint: keys.mint.toBase58(), uiTokenAmount: { amount },
  });
  const tx = {
    slot: 102, transaction: { signatures: [signature], message: {
      getAccountKeys: () => ({ length: addresses.length, get: i => addresses[i] }),
      compiledInstructions: [{ programIdIndex: 1, accountKeyIndexes: [2, 3], data: Buffer.alloc(8) }],
    } },
    meta: { err: null, fee: 5000, preBalances: [9500], postBalances: [4500],
      preTokenBalances: [record(2)], postTokenBalances: [record(3)] },
  };
  const conn = { ...devnet, getTransaction: async () => tx };
  const report = await receipt(conn, signature);
  assert.equal(report.slot, 102);
  assert.equal(report.payerLamportDelta, -5000n);
  assert.deepEqual(report.tokenChanges.map(c => c.delta), [-BigInt(amount), BigInt(amount)]);
  await assert.rejects(graduationReceipt(conn, signature, { curve }), /slot/);
  tx.meta.err = { InstructionError: [0, "InvalidArgument"] };
  assert.equal((await receipt(conn, signature)).ok, false);
  await assert.rejects(graduationReceipt(conn, signature, { curve }), /failed/);
  await assert.rejects(receipt(conn, "invalid"), /signature/);
  await assert.rejects(receipt({ ...devnet, getTransaction: () => null }, signature), /before retrying/);
});
