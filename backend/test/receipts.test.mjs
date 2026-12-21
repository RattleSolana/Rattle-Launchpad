import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import bs58 from "bs58";
import * as lp from "../launchpad_v3.js";
import { graduationReceipt } from "../receipts.js";

const key = n => new PublicKey(Buffer.alloc(32, n));
const signature = bs58.encode(Buffer.alloc(64, 38));

// Compile the operator's actual graduation instruction. Reconstruct the
// expected inner calls separately, including both mint orders and policies.
function trace(burnLp) {
  const keys = lp.launchKeys(key(19));
  const payer = key(41);
  const config = {
    address: key(42), quoteMint: key(burnLp ? 255 : 1), cpmmIndex: 0n, leftoverReceiver: key(51),
    burnLp, totalSupply: 1000000n, saleAmount: 650000n, vestAmount: 50000n, poolTokens: 250000n,
    threshold: 1000000n, migrationFeeBps: 0n,
  };
  const k = lp.cpmmKeys(keys, config.quoteMint, config.cpmmIndex);
  const tx = lp.graduateCpmmTx(keys, config, payer);
  tx.feePayer = payer;
  tx.recentBlockhash = key(64).toBase58();
  const message = tx.compileMessage();
  const index = address => {
    const i = message.accountKeys.findIndex(k => k.equals(address));
    assert.notEqual(i, -1);
    return i;
  };
  const call = (program, accounts, data) => ({
    programIdIndex: index(program), accounts: accounts.map(index), data: bs58.encode(data),
  });
  const token = (tag, accounts, amount) => {
    const data = Buffer.alloc(tag === 12 ? 10 : 9);
    data[0] = tag;
    data.writeBigUInt64LE(amount, 1);
    if (tag === 12) data[9] = 6;
    return call(lp.TOKEN_PROGRAM_ID, accounts, data);
  };
  const baseFirst = k.mint0.equals(keys.mint);
  assert.equal(baseFirst, burnLp);
  const sources = baseFirst ? [keys.baseVault, keys.quoteVault] : [keys.quoteVault, keys.baseVault];
  const amounts = baseFirst ? [250000n, 1000000n] : [1000000n, 250000n];
  const init = Buffer.alloc(34);
  init.writeBigUInt64LE(0x202610da27af9943n);
  init.writeBigUInt64LE(amounts[0], 8);
  init.writeBigUInt64LE(amounts[1], 16);
  init[32] = 1;
  const raydium = call(lp.CPMM_PROGRAM_ID, [
    keys.authority, k.ammConfig, k.authority, k.pool, k.mint0, k.mint1, k.lpMint, ...sources,
    k.lpAccount, k.vault0, k.vault1, lp.CPMM_FEE_RECEIVER, k.observation, lp.TOKEN_PROGRAM_ID,
    lp.TOKEN_PROGRAM_ID, lp.TOKEN_PROGRAM_ID, lp.ATA_PROGRAM_ID, SystemProgram.programId,
  ], init);
  const instructions = [
    raydium,
    token(12, [sources[0], k.mint0, k.vault0, keys.authority], amounts[0]),
    token(12, [sources[1], k.mint1, k.vault1, keys.authority], amounts[1]),
    token(7, [k.lpMint, k.lpAccount, k.authority], 499900n),
    token(3, [keys.baseVault, lp.ata(config.leftoverReceiver, keys.mint), keys.authority], 50000n),
  ];
  if (burnLp) instructions.push(token(8, [k.lpAccount, k.lpMint, keys.authority], 499900n));
  const post = { accountIndex: index(k.lpAccount), mint: k.lpMint.toBase58(),
    owner: keys.authority.toBase58(), uiTokenAmount: { amount: burnLp ? "0" : "499900" } };
  const ix = tx.instructions.findIndex(i => i.programId.equals(lp.PROGRAM_ID));
  const meta = { err: null, fee: 5000, innerInstructions: [{ index: ix, instructions }], postTokenBalances: [post] };
  const conn = { getTransaction: () => ({ slot: 401, transaction: { signatures: [signature], message }, meta }) };
  const state = { keys, config, k, curve: { state: 2, graduationSlot: 401n } };
  return { read: () => graduationReceipt(conn, signature, state), instructions, meta, post, state };
}

test("historical verification follows both Raydium mint orders and LP policies", async () => {
  for (const burn of [false, true]) {
    const r = await trace(burn).read();
    assert.deepEqual([r.poolTokens, r.poolQuote, r.leftover], [250000n, 1000000n, 50000n]);
    assert.equal(r.mintedLp, 499900n);
    assert.equal(r.burnedLp, burn ? 499900n : 0n);
    assert.equal(r.lockedLp, burn ? 0n : 499900n);
  }
});

test("a current LP balance cannot replace missing historical evidence", async () => {
  const history = trace(true);
  history.meta.innerInstructions = null;
  await assert.rejects(history.read(), { status: "unavailable" });
  const burn = trace(true);
  burn.instructions.pop();
  await assert.rejects(burn.read(), /burn/);
  const lock = trace(false);
  lock.post.uiTokenAmount.amount = "499899";
  await assert.rejects(lock.read(), /custody/);
  const omitted = trace(false);
  omitted.instructions.pop();
  await assert.rejects(omitted.read(), /leftover/);
});

test("a receipt must match the curve, pool policy, actual transfers and LP issuance", async () => {
  const launch = trace(true);
  launch.state.keys = lp.launchKeys(key(121));
  await assert.rejects(launch.read(), /this curve/);
  for (const [i, byte, reason] of [[0, 32, /fee policy/], [1, 1, /transfer into/],
    [2, 1, /transfer into/], [3, 1, /issuance/], [4, 1, /leftover/], [5, 1, /burn/]]) {
    const { read, instructions } = trace(true);
    const data = bs58.decode(instructions[i].data);
    data[byte]--;
    instructions[i].data = bs58.encode(data);
    await assert.rejects(read(), reason);
  }
});
