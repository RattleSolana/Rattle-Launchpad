// Local wallets and operator commands for tests running on a disposable validator.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { checkNetwork } from "../network.js";

export const conn = new Connection(process.env.RPC, "confirmed");
assert.equal(await checkNetwork(conn), "local");
export const work = mkdtempSync(join(process.env.STATE ? dirname(process.env.STATE) : tmpdir(), "cli-"));

export async function wallet(role, funding = 2_000_000_000) {
  const kp = Keypair.generate();
  const path = join(work, role + ".json");
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  const signature = await conn.requestAirdrop(kp.publicKey, funding);
  assert.equal((await conn.confirmTransaction(signature, "confirmed")).value.err, null);
  return { key: kp.publicKey.toBase58(), path };
}

export function cli(command, flags = {}, signer, failure) {
  const args = ["scripts/launchpad.mjs", command];
  for (const [name, value] of Object.entries(flags)) {
    args.push("--" + name);
    if (value !== true) args.push(value);
  }
  const run = spawnSync(process.execPath, args, {
    env: { ...process.env, KEYPAIR: signer?.path ?? "", DRY_RUN: "" }, encoding: "utf8", timeout: 60_000,
  });
  if (run.error) throw run.error;
  if (failure) {
    assert.equal(run.status, 1, command);
    assert.match(run.stderr + run.stdout, failure);
    return;
  }
  assert.equal(run.status, 0, command + " " + run.stderr + (command === "verify" ? run.stdout : ""));
  const result = JSON.parse(run.stdout);
  if (result.submitted) {
    assert.equal(result.network, "local");
    assert(result.signature && result.slot > 0);
  }
  return result;
}

export const send = (signer, command, flags) => {
  const receipt = cli(command, { ...flags, payer: signer.key, execute: true }, signer);
  assert.equal(receipt.submitted, true);
  return receipt;
};

export async function waitForSlot(target) {
  const deadline = Date.now() + 120_000;
  while (BigInt(await conn.getSlot("confirmed")) < BigInt(target)) {
    if (Date.now() >= deadline) throw new Error("Validator failed to reach slot " + target);
    await pause(350);
  }
}

export async function waitForPool(openTime) {
  const clock = new PublicKey("SysvarC1ock11111111111111111111111111111111");
  for (let i = 0; i < 45; i++) {
    if ((await conn.getAccountInfo(clock)).data.readBigInt64LE(32) >= BigInt(openTime)) break;
    if (i === 44) throw new Error("Raydium pool did not open.");
    await pause(500);
  }
}
