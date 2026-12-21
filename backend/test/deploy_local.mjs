// An independent first deployment with fresh program addresses. Only the
// local validator is allowed. There is no dependence on target/deploy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { RELEASES } from "../deployment.js";
import { rebuildRelease } from "../release.js";
import { BUFFER_HEADER } from "../loader.js";
import { fetchProgramBytes, LOADER_V3 } from "../vendor/verify.js";
import { conn, wallet, work } from "./local_operator.mjs";

function run(name, args, expected, signer, program, failure = false, dry = false) {
  const result = spawnSync(process.execPath, ["scripts/" + name + ".mjs", ...args], {
    env: { ...process.env, KEYPAIR: signer.path, PROGRAM_KEYPAIR: program?.path ?? "", DRY_RUN: dry ? "1" : "" },
    encoding: "utf8", timeout: 480_000,
  });
  if (result.error) throw result.error;
  const log = (result.stdout + result.stderr).replace(/wrote \d+ \/ \d+\r?/g, "");
  if (failure) assert(result.status > 0, "Expected rejection\n" + log);
  else assert.equal(result.status, 0, log);
  assert.match(log, expected);
}

function newProgram(name) {
  const kp = Keypair.generate();
  const path = join(work, name + ".json");
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return { key: kp.publicKey.toBase58(), path };
}

async function buffer(payer) {
  const kp = Keypair.generate();
  const space = BUFFER_HEADER + 64;
  const tx = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey, newAccountPubkey: kp.publicKey, space, programId: LOADER_V3,
      lamports: await conn.getMinimumBalanceForRentExemption(space),
    }),
    new TransactionInstruction({
      programId: LOADER_V3,
      keys: [{ pubkey: kp.publicKey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: false, isWritable: false }],
      data: Buffer.alloc(4),
    }),
  );
  await sendAndConfirmTransaction(conn, tx, [payer, kp], { commitment: "confirmed" });
  return kp.publicKey;
}

try {
  const payer = await wallet("deploy", 8_000_000_000);
  const other = await wallet("authority");
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(payer.path))));
  const close = await buffer(signer), keep = await buffer(signer);
  const args = ["--close-buffer", close.toBase58()];
  run("upgrade", args, /DRY_RUN: nothing sent/, payer);
  run("upgrade", [...args, "--execute"], /belonging to this signer/, other, null, true);
  assert(await conn.getAccountInfo(close));
  run("upgrade", [...args, "--execute"], /closed buffer/, payer);
  assert.equal(await conn.getAccountInfo(close), null);
  assert(await conn.getAccountInfo(keep));
  run("upgrade", ["--close-buffer", keep.toBase58(), "--execute"], /closed buffer/, payer);
  console.log("✓ Only the selected local buffer is recovered, with authority verification");

  const first = newProgram("launchpad"), second = newProgram("pool");
  const current = await rebuildRelease(RELEASES.find(r => r.cpmm).commit);
  const previous = await rebuildRelease(RELEASES.find(r => !r.cpmm).commit);
  const lp = join(work, "launchpad.so"), prev = join(work, "previous.so"), pool = join(work, "pool.so");
  writeFileSync(lp, current.bytes.launchpad);
  writeFileSync(prev, previous.bytes.pool);
  writeFileSync(pool, current.bytes.pool);
  const authority = ["--authority", other.key];
  const before = await conn.getBalance(new PublicKey(payer.key));
  run("deploy", [lp, ...authority], /DRY_RUN: nothing sent/, payer, first);
  run("deploy", [lp, "--execute"], /DRY_RUN: nothing sent/, payer, first, false, true);
  run("deploy", [lp, "--max-len", "100", "--execute"], /must be at least/, payer, first, true);
  assert.equal(await conn.getAccountInfo(new PublicKey(first.key)), null);
  assert.equal(await conn.getBalance(new PublicKey(payer.key)), before);
  console.log("✓ First-deploy preview and invalid capacity leave the payer and program unchanged");

  run("deploy", [lp, ...authority, "--execute"], new RegExp("upgrade authority " + other.key), payer, first);
  run("deploy", [lp, "--execute"], /already exists/, payer, first, true);
  run("upgrade", [first.key, lp, "--execute"], /not this program's upgrade authority/, payer, null, true);
  console.log("✓ Deployed bytes read back, authority handed on, duplicate deploy and old authority refused");

  run("deploy", [prev, "--execute"], new RegExp("upgrade authority " + payer.key), payer, second);
  run("upgrade", [second.key, pool], /DRY_RUN: nothing sent/, payer);
  const bytes = async () => Buffer.from(await fetchProgramBytes(conn, new PublicKey(second.key)));
  assert.ok((await bytes()).subarray(0, previous.bytes.pool.length).equals(previous.bytes.pool));
  run("upgrade", [second.key, pool, "--execute"], /deployed bytes match/, payer);
  assert.ok((await bytes()).subarray(0, current.bytes.pool.length).equals(current.bytes.pool));
  console.log("✓ First-deployed pool upgraded in place to the current release");
} finally {
  rmSync(work, { recursive: true, force: true });
}
