import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { execFileSync } from "node:child_process";
import { checkNetwork, DEVNET_GENESIS, DEVNET_RPC } from "../network.js";
import { ammTerms, digest, matches, RELEASES } from "../deployment.js";
import { configPlan, integer, launchPlan, requireRaydium, tradeQuote } from "../operations.js";
import { keepWrappedSol, execute } from "../transactions.js";
import { quoteSwap, swapTx } from "../raydium.js";
import * as lp from "../launchpad_v3.js";

const terms = () => JSON.parse(readFileSync(new URL("../examples/sol-devnet.json", import.meta.url)));
const payer = Keypair.generate().publicKey;
const newKey = () => Keypair.generate().publicKey;
const meta = { name: "Test", symbol: "TEST", uri: "" };

test("only devnet and a local validator are allowed", async () => {
  const network = (rpcEndpoint, hash) => checkNetwork({ rpcEndpoint, getGenesisHash: () => hash });
  assert.equal(await network(DEVNET_RPC, DEVNET_GENESIS), "devnet");
  assert.equal(await network("http://localhost:8899", "local genesis"), "local");
  await assert.rejects(network(DEVNET_RPC, "wrong cluster"), /devnet/);
  await assert.rejects(network("http://localhost:8899", "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"), /devnet/);
});

test("program build identity covers both binaries and permits only loader padding", async () => {
  const bytes = Buffer.from([1, 2, 3]);
  const expected = [3, await digest(bytes)];
  assert(await matches(bytes, expected));
  assert(await matches(Buffer.concat([bytes, Buffer.alloc(19)]), expected));
  assert(!await matches(bytes.subarray(0, 2), expected));
  assert(!await matches(Buffer.from([1, 2, 3, 1]), expected));
  assert(!await matches(Buffer.from([1, 2, 4]), expected));
  assert(RELEASES.find((r) => r.commit.startsWith("2136b11")).cpmm);
  assert(!RELEASES.find((r) => r.commit.startsWith("76564a4")).cpmm);
});

test("base units survive u64 encoding without accepting rounded or truncated amounts", () => {
  assert.equal(integer("18446744073709551615"), lp.MAX_U64);
  for (const bad of ["18446744073709551616", "-1", "01", "0.1", "", "0x20", " 1", "1e9", 5, undefined]) {
    assert.throws(() => integer(bad, "amount"), /base units/);
  }
  assert.throws(() => integer("0", "minimum", { positive: true }));
  assert.throws(() => lp.configAddress(payer, lp.MAX_U64 + 1n), /range/);
  assert.throws(() => lp.configAddress(payer, Number.MAX_SAFE_INTEGER + 1), /bigint/);
});

test("config preview and wire data agree on locked Raydium LP and the entire supply", () => {
  const raw = terms();
  for (const burnLp of [false, true]) {
    const { tx, summary } = configPlan({ ...raw, burnLp }, payer, 5n);
    assert.equal(summary.target, 30_000_000n);
    assert.equal(summary.poolTokens, 250_000_000_000_000n);
    assert.equal(summary.leftover, 0n);
    assert.equal(summary.totalSupply, summary.saleAmount + summary.poolTokens);
    assert(summary.config.equals(tx.instructions[0].keys[0].pubkey));
    const mode = tx.instructions[0].data.readBigUInt64LE(80 + 10 * 8);
    assert.equal(mode & lp.GRADUATE_CPMM, lp.GRADUATE_CPMM);
    assert.equal(!!(mode & lp.BURN_LP), burnLp);
    assert.equal(tx.instructions[0].data.readBigUInt64LE(80 + 8 * 8), 0n);
  }
  for (const changes of [{ useLegacy: true }, { totalSupply: 123 }, { segments: [[]] }, { burnLp: "false" }, { creatorShareBps: "10001" }]) {
    assert.throws(() => configPlan({ ...raw, ...changes }, payer, 1n));
  }
  assert.throws(() => requireRaydium({ graduateCpmm: false }), /Raydium/);
});

test("launch validates UTF-8 and sets an exact output floor on the atomic first buy", async () => {
  lp.validateMetadata({ ...meta, name: "é".repeat(16), symbol: "é".repeat(5) });
  for (const invalid of [{ name: "é".repeat(17) }, { symbol: "é".repeat(6) }, { name: " " }, { uri: "u".repeat(201) }]) {
    assert.throws(() => lp.validateMetadata({ ...meta, ...invalid }));
  }
  const { summary } = configPlan(terms(), payer, 1n);
  const config = { ...summary.terms, ...lp.checkConfig(summary.terms), quoteMint: lp.NATIVE_MINT, partner: payer,
    graduateCpmm: true, cpmmIndex: 0n, address: summary.config };
  const conn = { getMinimumBalanceForRentExemption: async () => 1 };
  const plan = await launchPlan(conn, payer, config, meta, 1_000_000n);
  const buy = plan.tx.instructions.find((ix) => ix.programId.equals(lp.PROGRAM_ID) && ix.data[0] === lp.KIND.buyExactIn);
  assert.equal(buy.data.readBigUInt64LE(16), plan.summary.firstBuy.receives);
  assert(plan.summary.firstBuy.receives > 0n);
  assert.equal((await launchPlan(conn, payer, config, meta)).summary.firstBuy, null);
  await assert.rejects(tradeQuote(conn, { config, curve: { state: 1 } }, "buy", 5n), /sold out/);
});

test("CPMM tier must match the requested index and allow pool creation", () => {
  const data = Buffer.alloc(236);
  Buffer.from([218, 244, 33, 104, 203, 203, 43, 111]).copy(data);
  data.writeBigUInt64LE(123n, 36);
  const account = { owner: lp.CPMM_PROGRAM_ID, data };
  assert.equal(ammTerms(account).fee, 123n);
  assert(ammTerms(account).enabled);
  data[9] = 1;
  assert(!ammTerms(account).enabled);
  assert.throws(() => ammTerms(account, 1n));
  assert.throws(() => ammTerms({ owner: lp.PROGRAM_ID, data }));
});

test("CPMM exact input rounds the combined fee up once in both mint orders", () => {
  const keys = lp.cpmmKeys(lp.launchKeys(newKey()), lp.NATIVE_MINT, 0n);
  for (const quoteIndex of [0, 1]) {
    const pool = { base: 5_000_000n, quote: 3_000_000n, quoteIndex, keys, tradeRate: 2500n, creatorRate: 2500n };
    for (const side of ["buy", "sell"]) {
      const q = quoteSwap(pool, side, 1001n);
      assert.equal(q.fee, 6n);
      const tx = swapTx(pool, payer, side, 1001n, q.out);
      const ix = tx.instructions.find((i) => i.programId.equals(lp.CPMM_PROGRAM_ID));
      assert(ix.keys[3].pubkey.equals(keys.pool));
      assert(ix.keys[6].pubkey.equals((quoteIndex === 0) === (side === "buy") ? keys.vault0 : keys.vault1));
      assert.equal(ix.data.readBigUInt64LE(16), q.out);
      assert.throws(() => swapTx(pool, payer, side, 1001n, 0n));
      assert.throws(() => swapTx(pool, payer, side, 1001n, q.out + 1n));
    }
    assert.throws(() => quoteSwap({ ...pool, swapDisabled: true }, "sell", 9n));
  }
});

test("an existing wrapped SOL account stays open", async () => {
  const close = lp.closeAccountIx(lp.ata(payer, lp.NATIVE_MINT), payer);
  const other = lp.closeAccountIx(newKey(), payer);
  const tx = new Transaction().add(close, other);
  assert.equal(await keepWrappedSol({ getAccountInfo: () => null }, tx, payer), false);
  assert.equal(await keepWrappedSol({ getAccountInfo: () => ({}) }, tx, payer), true);
  assert.deepEqual(tx.instructions, [other]);
});

test("a mismatched keypair cannot submit a prepared plan", async () => {
  await assert.rejects(execute({}, { payer }, Keypair.generate()), /does not match/);
});

test("the operator rejects unknown flags and can preview offline", () => {
  const cli = (...args) => execFileSync(process.execPath, ["scripts/launchpad.mjs", ...args], {
    env: { ...process.env, RPC: "not an endpoint", KEYPAIR: "not a key" }, encoding: "utf8", stdio: "pipe",
  });
  assert.throws(() => cli("quote", "--execute"), /execute/);
  assert.throws(() => cli("launch", "--config", "a", "--config", "b"), /only once/);
  assert.equal(JSON.parse(cli("preview", "--terms", "examples/sol-devnet.json", "--id", "1", "--payer", payer.toBase58())).target, "30000000");
});

test("Token-2022 uses its own program only on the launch side of each swap", () => {
  assert.throws(() => configPlan({ ...terms(), token2022: "true" }, payer, 1n), /boolean/);
  const setup = configPlan({ ...terms(), token2022: true }, payer, 2n);
  assert.equal(setup.tx.instructions[0].data.readBigUInt64LE(80 + 10 * 8) & lp.TOKEN_2022, lp.TOKEN_2022);
  assert(RELEASES.some((r) => r.token2022 && r.localOnly));
  const launch = lp.launchKeys(newKey(), true);
  for (const index of [0, 1]) {
    const quoteMint = new PublicKey(Buffer.alloc(32, index === 0 ? 0 : 255));
    const keys = lp.cpmmKeys(launch, quoteMint, 0n);
    const pool = { base: 10000n, quote: 20000n, quoteIndex: index, keys, tradeRate: 2500n, creatorRate: 2500n };
    for (const side of ["buy", "sell"]) {
      const ix = swapTx(pool, payer, side, 500n, 1n).instructions.find((i) => i.programId.equals(lp.CPMM_PROGRAM_ID));
      const buy = side === "buy";
      assert(ix.keys[buy ? 8 : 9].pubkey.equals(lp.TOKEN_PROGRAM_ID));
      assert(ix.keys[buy ? 9 : 8].pubkey.equals(lp.TOKEN_2022_PROGRAM_ID));
      assert(ix.keys[buy ? 5 : 4].pubkey.equals(lp.ata(payer, launch.mint, lp.TOKEN_2022_PROGRAM_ID)));
      assert(ix.keys[buy ? 4 : 5].pubkey.equals(lp.ata(payer, quoteMint, lp.TOKEN_PROGRAM_ID)));
    }
  }
});
