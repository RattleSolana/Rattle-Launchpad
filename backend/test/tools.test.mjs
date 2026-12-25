// The operator tools: a malformed key is never shown, a lost reply never
// hides a buffer, and trade history can't be forged by other programs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import * as lp from "../launchpad_v3.js";
import { loadKeypair } from "../keypair.js";
import { openBuffer, sendOnce } from "../loader.js";
import { configPlan } from "../operations.js";

const dir = mkdtempSync(join(tmpdir(), "rattle-tools-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const file = (name, data) => {
  const path = join(dir, name);
  writeFileSync(path, data, { mode: 0o600 });
  return path;
};
const run = (script, args, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [new URL(`../scripts/${script}.mjs`, import.meta.url).pathname, ...args], { env: { ...process.env, DRY_RUN: "", ...env } });
  let log = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (log += d));
  child.on("close", (status) => resolve({ status, log }));
});

/** A local RPC answering from `methods`; `null` drops the connection. */
async function rpc(methods, use) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { id, method, params } = JSON.parse(body);
    const result = methods[method]?.(params);
    if (result === undefined) return res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `unexpected ${method}` } }));
    if (result === null) return req.socket.destroy();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await use(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("a malformed key file is refused without showing any of it", async () => {
  const kp = Keypair.generate();
  const base58 = bs58.encode(kp.secretKey), array = JSON.stringify([...kp.secretKey]);
  const good = file("good.keypair.json", array);
  assert.ok(loadKeypair(good).publicKey.equals(kp.publicKey));
  const bad = { base58, quoted: JSON.stringify(base58), cut: array.slice(0, 120), short: JSON.stringify([...kp.secretKey].slice(0, 32)) };
  await rpc({ getGenesisHash: () => "11111111111111111111111111111111" }, async (RPC) => {
    for (const [name, text] of Object.entries(bad)) {
      const KEYPAIR = file(name, text);
      for (const [script, args] of [["upgrade", [kp.publicKey.toBase58(), good]], ["deploy", [good]], ["devnet_v3_upgrade", ["--execute", "--local"]]]) {
        const { status, log } = await run(script, args, { RPC, KEYPAIR, PROGRAM_KEYPAIR: good });
        assert.ok(status > 0 && /JSON array of 64 bytes/.test(log), `${script} ${name}: ${log}`);
        for (const piece of [base58.slice(0, 12), array.slice(1, 24)]) assert.ok(!log.includes(piece), `${script} shows a ${name} key`);
      }
    }
  });
  await assert.rejects(async () => loadKeypair(join(dir, "missing")), /Could not read/);
});

test("the buffer is named before it is funded, and a wrong digest stops the run", async () => {
  const payer = Keypair.generate(), program = Keypair.generate();
  const so = Buffer.alloc(200);
  so.writeUInt32LE(0x464c457f);
  const KEYPAIR = file("payer", JSON.stringify([...payer.secretKey])), PROGRAM_KEYPAIR = file("program", JSON.stringify([...program.secretKey]));
  const path = file("a.so", so);
  const context = { slot: 5 };
  let sent = 0;
  await rpc({
    getGenesisHash: () => "11111111111111111111111111111111",
    getMultipleAccounts: () => ({ context, value: [null, null, null] }),
    getAccountInfo: () => ({ context, value: null }),
    getMinimumBalanceForRentExemption: () => 1_000_000,
    getBalance: () => ({ context, value: 1_000_000_000 }),
    getLatestBlockhash: () => ({ context, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 } }),
    // The transaction can't be simulated: stands for any failure on sending.
    sendTransaction: () => { sent++; return undefined; },
  }, async (RPC) => {
    const env = { RPC, KEYPAIR, PROGRAM_KEYPAIR };
    const wrong = await run("deploy", [path, "--sha256", "00", "--execute"], env);
    assert.ok(wrong.status > 0 && /doesn't match --sha256/.test(wrong.log) && sent === 0, wrong.log);
    const { status, log } = await run("deploy", [path, "--execute"], env);
    assert.ok(status > 0 && sent === 1, log);
    assert.match(log, /^buffer [1-9A-HJ-NP-Za-km-z]{32,44} \(if this run stops/m);
  });
});

test("mainnet needs its flag, the address and, for a deploy, the audited digest", async () => {
  const kp = Keypair.generate(), program = Keypair.generate();
  const so = Buffer.alloc(200);
  so.writeUInt32LE(0x464c457f);
  const path = file("m.so", so), id = program.publicKey.toBase58();
  const keys = { KEYPAIR: file("mp", JSON.stringify([...kp.secretKey])), PROGRAM_KEYPAIR: file("mk", JSON.stringify([...program.secretKey])) };
  await rpc({
    getGenesisHash: () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    getAccountInfo: () => ({ context: { slot: 5 }, value: null }),
  }, async (RPC) => {
    const flag = "--i-know-this-is-mainnet";
    for (const [script, args, CONFIRM, want] of [
      ["deploy", [path], "", /Refusing mainnet/],
      ["deploy", [path, flag], "", /Refusing mainnet/],
      ["deploy", [path, flag], id, /without --sha256/],
      ["upgrade", [id, path], "", /requires Solana devnet or a local validator/],
      ["upgrade", [id, path, flag], id, /Only --close-buffer runs on mainnet/],
      ["upgrade", ["--close-buffer", id], id, /requires Solana devnet or a local validator/],
      ["upgrade", ["--close-buffer", id, flag], "", /Set CONFIRM to the buffer/],
      ["upgrade", ["--close-buffer", id, flag], id, /Expected an open loader buffer/],
    ]) {
      const { status, log } = await run(script, [...args, "--execute"], { RPC, ...keys, CONFIRM });
      assert.ok(status > 0 && want.test(log), `${script} ${args.slice(1)}: ${log}`);
    }
  });
});

test("a transaction whose reply is lost is found on chain, not sent again", async () => {
  const quick = { tries: 3, wait: 1 };
  let reads = 0;
  const lost = async () => { throw new Error("fetch failed"); };
  assert.equal(await sendOnce(async () => "sig", lost, quick), "sig");
  assert.equal(await sendOnce(lost, async () => ++reads === 2, quick), null);
  await assert.rejects(sendOnce(lost, async () => false, quick), /fetch failed/);
  await assert.rejects(sendOnce(lost, lost, quick), /fetch failed/);
  // A plain refusal isn't a lost reply: the chain isn't asked.
  await assert.rejects(sendOnce(async () => { throw new Error("insufficient lamports"); }, async () => assert.fail("read"), quick), /insufficient/);

  const me = Keypair.generate().publicKey;
  const data = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), me.toBuffer(), Buffer.alloc(10)]);
  const account = { owner: new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"), executable: false, data };
  assert.ok(openBuffer(account, me, 47));
  assert.ok(!openBuffer(account, me, 48) && !openBuffer(null, me) && !openBuffer(account, SystemProgram.programId) &&
    !openBuffer({ ...account, owner: me }, me));
});

test("trade history takes only the launchpad's own logs, for the curve asked for", async () => {
  const [curve, other, trader, evil] = Array.from({ length: 4 }, () => Keypair.generate().publicKey);
  const keys = [curve, other, trader, lp.PROGRAM_ID, evil];
  const id = lp.PROGRAM_ID.toBase58();
  const line = (...n) => "Program log: " + n.map((v) => "0x" + v.toString(16)).join(", ");
  const trade = (at) => ({ programIdIndex: 3, data: Uint8Array.from([2]), accountKeyIndexes: [at, 4, 2] });
  const tx = {
    blockTime: 9, transaction: { message: { staticAccountKeys: keys, compiledInstructions: [
      { programIdIndex: 4, data: Uint8Array.from([0]), accountKeyIndexes: [] },
      { programIdIndex: 3, data: Uint8Array.from([6]), accountKeyIndexes: [0] },
      trade(1), trade(0)] } },
    meta: { err: null, logMessages: [
      `Program ${evil} invoke [1]`, line(666, 666, 666, 666, 666), `Program ${evil} success`,
      `Program ${id} invoke [1]`, `Program ${id} success`,
      `Program ${id} invoke [1]`, `Program ${evil} invoke [2]`, line(7, 7, 7, 7, 7), `Program ${evil} success`, line(20, 21, 22, 0, 0), `Program ${id} success`,
      `Program ${id} invoke [1]`, line(10, 11, 12, 0, 0), `Program ${id} success`] },
  };
  assert.deepEqual(lp.tradesIn("s", tx).map((t) => [t.curve, t.tokens, t.quote, t.fee]), [[other, 20n, 21n, 22n], [curve, 10n, 11n, 12n]]);
  const conn = { getSignaturesForAddress: async () => [{ signature: "s", err: null }], getTransaction: async () => tx };
  assert.deepEqual((await lp.fetchTrades(conn, curve)).map((t) => t.tokens), [10n]);
});

test("a config with a dynamic fee and a price jump is flagged", () => {
  const terms = JSON.parse(readFileSync(new URL("../examples/sol-devnet.json", import.meta.url)));
  const me = Keypair.generate().publicKey;
  terms.totalSupply = "2000000000000000";
  const dynamic = { ...terms, dynMaxBps: "1000", dynFactor: "5000", dynHalfLife: "20" };
  const warnings = (t) => configPlan(t, me, 1n).summary.warnings;
  // The first segment sells two thirds of its vt, so it ends at 9 * vq / vt.
  const join = [["750000000000000", "15000000", "1125000000000000"], ["800000000000000", "45000000", "375000000000000"]];
  const jump = [join[0], ["800000000000000", "90000000", "375000000000000"]];
  assert.deepEqual(warnings(dynamic), []);
  assert.deepEqual(warnings({ ...dynamic, segments: join }), []);
  assert.deepEqual(warnings({ ...terms, segments: jump }), []);
  assert.match(warnings({ ...dynamic, segments: jump })[0], /jumps 10000 bps between segments 1 and 2/);
});

test("config terms refuse zero payees and spans the program refuses", () => {
  const terms = JSON.parse(readFileSync(new URL("../examples/sol-devnet.json", import.meta.url)));
  const me = Keypair.generate().publicKey;
  const zero = "11111111111111111111111111111111";
  const plan = (changes) => () => configPlan({ ...terms, ...changes }, me, 1n);
  const vesting = { vestAmount: "1", totalSupply: String(BigInt(terms.totalSupply) + 1n) };
  assert.throws(plan({ feeRecipient: zero }), /fee recipient can't be the zero address/);
  assert.throws(plan({ leftoverReceiver: zero }), /leftover receiver can't be the zero address/);
  const term = lp.MAX_TERM_SLOTS, half = lp.MAX_HALF_LIFE_SLOTS;
  for (const [name, most, why] of [["feePeriod", term, /ten years/], ["vestCliff", term, /ten years/],
    ["vestDuration", term, /ten years/], ["dynHalfLife", half, /half-life is at most/]]) {
    assert.doesNotThrow(plan({ ...vesting, [name]: String(most) }), name);
    assert.throws(plan({ ...vesting, [name]: String(most + 1n) }), why, name);
  }
  const falling = { feeMode: "2", feeStartBps: "2000", feeEndBps: "100", feePeriod: "10" };
  assert.doesNotThrow(plan({ ...falling, feeReductionBps: "473" }));
  assert.throws(plan({ ...falling, feeReductionBps: "472" }), /would stop at \d+ bps/);
  assert.throws(plan({ ...falling, feeReductionBps: "1" }), /would stop at 2000 bps/);
});

test("a quote read from a node behind the curve doesn't raise the rate", () => {
  const c = { feeMode: 1n, feeStartBps: 500n, feeEndBps: 100n, feePeriod: 100n, dynMaxBps: 1_000n, dynFactor: 10_000n, dynHalfLife: 10n };
  const curve = { launchSlot: 1_000n, volSlot: 1_000n, vol: 300n };
  assert.equal(lp.rate(c, curve, 900n), lp.rate(c, curve, 1_000n));
});
