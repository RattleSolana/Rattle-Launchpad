// Upgrades launchpad v3 and pool v3 on devnet to a commit of main, then
// checks them: the deployed bytes against the build, independent WebAssembly
// verification, a SOL launch graduating on Raydium and a legacy pool run.
//
//   DRY_RUN=1 node scripts/devnet_v3_upgrade.mjs [commit]
//   KEYPAIR=payer.keypair.json node scripts/devnet_v3_upgrade.mjs --execute [commit]
//   npm run e2e:upgrade  (isolated local rehearsal, no public transactions)
//
// The commit defaults to the freeze candidate below. Before anything is
// sent it (a dry run uses only the public upgrade authority):
//   1. requires devnet by genesis hash, or a local validator with --local;
//   2. refuses a commit that isn't on origin/main;
//   3. builds both programs at that commit in a throwaway git worktree (the
//      build records the commit, so it must be the commit checked out);
//   4. reads both programs' data accounts: the payer must be the upgrade
//      authority; their size and lamports give the exact cost;
//   5. prices each step from on-chain rent (the buffer's, refunded at the
//      upgrade; the extension's, kept) and the transaction fees, adds the
//      end-to-end runs' allowance and the floor the payer keeps, and refuses
//      if the balance is short.
// DRY_RUN=1 stops there, having printed every step and its cost.
//
// Then: launchpad, then pool (scripts/upgrade.mjs, which checks the
// deployed bytes itself); both re-read and compared with the build again;
// compares the independent verifier's builds (verify_v3.js), then runs
// the backend Raydium and legacy pool tests. Each test starts only if
// its allowance is still available above the reserve.
// Interrupted writes may leave a funded buffer. Inspect before closing it.
//
// Env: KEYPAIR (the upgrade authority, which pays), RPC (default the
// public devnet endpoint), FLOOR_SOL (default
// 0.4), E2E_CPMM_SOL (default 0.30), E2E_CLASSIC_SOL (default 0.10),
// SKIP_E2E=1.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";
import { checkNetwork, DEVNET_RPC } from "../network.js";
import { loadKeypair } from "../keypair.js";
import { checkBinary, gitSources, rebuildRelease, releaseByCommit } from "../release.js";
import { deployment, matches, RELEASES } from "../deployment.js";
import { verifyDependencies } from "../fixtures.js";
import { onMain, verify } from "../verify_v3.js";
import { BUFFER_HEADER, PROGRAMDATA_HEADER, loaderFeatures, planUpgrade, funding } from "../loader.js";

const FREEZE_CANDIDATE = "ccd7b02677f80a9223f99686abb0cf4844f0d2b0";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const backendDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(backendDir, "..");
const { values: args, positionals } = parseArgs({
  options: { execute: { type: "boolean" }, local: { type: "boolean" } }, allowPositionals: true,
});
if (positionals.length > 1 || (positionals[0] && !/^[0-9a-f]{7,40}$/.test(positionals[0]))) {
  throw new Error("Expected a single release commit.");
}
const dry = !args.execute || process.env.DRY_RUN === "1";
const sol = (l) => `${(Number(l) / LAMPORTS_PER_SOL).toFixed(9)} SOL`;
function toLamports(name, fallback) {
  const value = process.env[name] ?? String(fallback);
  if (!/^(0|[1-9]\d*)(\.\d{1,9})?$/.test(value)) throw new Error(`Expected ${name} in non-negative SOL with at most nine decimal places.`);
  const [whole, part = ""] = value.split(".");
  return BigInt(whole) * BigInt(LAMPORTS_PER_SOL) + BigInt(part.padEnd(9, "0"));
}
const FLOOR = toLamports("FLOOR_SOL", 0.4);
const E2E = process.env.SKIP_E2E === "1" ? [] : [
  { name: "SOL to Raydium CPMM", script: "test/raydium_v3.mjs", allow: toLamports("E2E_CPMM_SOL", 0.30) },
  { name: "legacy quote and pool", script: "test/devnet_v3.mjs", allow: toLamports("E2E_CLASSIC_SOL", 0.10) },
];
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
const step = (s) => console.log(`\n== ${s}`);

if (!dry && !process.env.KEYPAIR) {
  console.error("usage: KEYPAIR=payer.keypair.json node scripts/devnet_v3_upgrade.mjs --execute [commit]");
  process.exit(2);
}
const rpc = process.env.RPC ?? DEVNET_RPC;
// Every RPC call retried with backoff while the endpoint rate-limits or drops the connection.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const conn = new Proxy(new Connection(rpc, "confirmed"), {
  get(target, prop) {
    const v = target[prop];
    if (typeof v !== "function") return v;
    return async (...args) => {
      for (let i = 0; ; i++) {
        try {
          return await v.apply(target, args);
        } catch (e) {
          if (i >= 8 || !/429|Too many|rate|fetch failed|ECONNRESET|socket/i.test(String(e?.message ?? e))) throw e;
          await sleep(1500 * 2 ** Math.min(i, 4));
        }
      }
    };
  },
});
step("1. cluster");
const network = await checkNetwork(conn);
const expected = args.local ? "local" : "devnet";
if (network !== expected) throw new Error(`Expected ${expected}, received ${network}.`);
console.log(network);
let payer = dry ? null : loadKeypair(process.env.KEYPAIR).publicKey;

step("2. commit");
const commit = git("rev-parse", "--verify", (positionals[0] ?? FREEZE_CANDIDATE) + "^{commit}");
const release = releaseByCommit(commit);
if (!release.cpmm || release.localOnly) throw new Error("Expected a reviewed SPL release with Raydium graduation.");
if (!args.local) git("fetch", "-q", "origin", "main");
const lineage = args.local ? "HEAD" : "origin/main";
try {
  git("merge-base", "--is-ancestor", commit, lineage);
} catch {
  throw new Error(`refusing: ${commit} is not on ${lineage}`);
}
console.log(`${commit} is on ${lineage}`);

step("3. build at that commit");
function nativeBuild() {
  const readPair = (dir) => Object.fromEntries(["launchpad-v3", "pool-v3"].map(name =>
    [name, readFileSync(join(dir, name + ".so"))]));
  // The local integration test compiles once in its own disposable
  // worktree. Each run still verifies both hashes and independent builds.
  if (args.local && process.env.LOCAL_RELEASE_BUILD) return readPair(process.env.LOCAL_RELEASE_BUILD);
  const work = mkdtempSync(join(tmpdir(), "v3-build-"));
  try {
    git("worktree", "add", "-q", "--detach", work, commit);
    // The example embeds its manifest directory. Keep it isolated even
    // when the caller normally shares Cargo outputs across worktrees.
    const r = spawnSync("cargo", ["run", "--release", "--locked", "--target-dir", join(work, "target"), "--example", "build"], {
      cwd: join(work, "tests"), stdio: ["ignore", "pipe", "inherit"], encoding: "utf8",
      env: { ...process.env, V3_CLUSTER: "devnet" },
    });
    if (r.status !== 0) throw new Error("the build failed");
    process.stdout.write(r.stdout.split("\n").filter((l) => /v3|sha256/.test(l)).map((l) => "  " + l + "\n").join(""));
    return readPair(join(work, "target", "deploy"));
  } finally {
    // Leave unexpected changes in place for inspection.
    git("worktree", "remove", work);
  }
}
const built = nativeBuild();
const programs = [
  { name: "launchpad", id: v3.PROGRAM_ID, so: built["launchpad-v3"], root: "launchpad.rt" },
  { name: "pool", id: v3.POOL_PROGRAM_ID, so: built["pool-v3"], root: "pool.rt" },
];
// Cross-check both independent builds before funding either upgrade.
const publicExecution = !args.local && !dry;
if (publicExecution && !(await onMain(commit))) throw new Error("GitHub doesn't show the release on main");
if (!args.local && dry && !(await onMain(commit).catch(() => false))) {
  console.log("WARNING: GitHub doesn't show this commit on the public main. --execute will refuse until it is pushed there unchanged (no squash, no rebase).");
}
const independent = await rebuildRelease(commit, publicExecution ? (async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error("Public release source unavailable: " + r.status);
  return r.text();
}) : gitSources(commit));
for (const p of programs) {
  await checkBinary(release, p.name, p.so);
  if (!independent.bytes[p.name].equals(p.so)) throw new Error(p.name + ": the native and WebAssembly builds disagree");
  if (!p.so.includes(Buffer.from(commit.slice(0, 40), "hex"))) throw new Error(`${p.name}: the build doesn't carry the commit`);
  console.log(`${p.name}: native and WebAssembly builds match the release digest`);
}

step("4. the programs on chain");
if (!args.local) {
  const external = await verifyDependencies(conn, "devnet");
  console.log(`Token Metadata, CPMM and tier 0 accounts match the tested fixtures at slot ${external.slot}.`);
}
const status = await deployment(conn);
if (status.network !== expected) throw new Error("The RPC changed network during the build.");
if (!status.metadata || !status.amm?.enabled) {
  throw new Error("Check Token Metadata, the Raydium program, tier 0 and its creation fee account before upgrading.");
}
console.log(`Raydium tier 0 enabled, creation fee ${sol(status.amm.fee)}. Token Metadata available.`);
if (E2E.length && E2E[0].allow < status.amm.fee + v3.CPMM_RENT_ALLOWANCE) {
  throw new Error("The Raydium allowance cannot cover the current creation fee and rent allowance.");
}
const features = await loaderFeatures(conn);
console.log(features.resize ? "Loader resizes during Upgrade (SIMD-0433)" : "Loader keeps pre-allocated capacity");
const rent = async (n) => BigInt(await conn.getMinimumBalanceForRentExemption(n));
for (const p of programs) {
  const [pdKey] = PublicKey.findProgramAddressSync([p.id.toBytes()], LOADER);
  const pd = await conn.getAccountInfo(pdKey);
  if (!pd) throw new Error(`${p.name}: no program data account`);
  if (!pd.owner.equals(LOADER) || pd.data.readUInt32LE(0) !== 3 || pd.data[12] !== 1) {
    throw new Error(`${p.name}: expected an upgradeable program with an authority`);
  }
  const authority = new PublicKey(pd.data.subarray(13, 45));
  if (!payer) payer = authority;
  if (!authority.equals(payer)) {
    throw new Error(`${p.name}: the payer is not the upgrade authority`);
  }
  const room = pd.data.length - PROGRAMDATA_HEADER;
  const current = pd.data.subarray(PROGRAMDATA_HEADER);
  p.same = current.subarray(0, p.so.length).equals(p.so) && current.subarray(p.so.length).every((b) => b === 0);
  if (!p.same) {
    const known = RELEASES.filter((r) => !r.localOnly);
    const checks = await Promise.all(known.map((r) => matches(current, r[p.name])));
    if (!checks.some(Boolean)) throw new Error(`${p.name}: unexpected installed bytes, inspect the current deployment first`);
  }
  if (!p.same) Object.assign(p, await planUpgrade({ features, size: p.so.length, room, currentRent: BigInt(pd.lamports), rent }));
  console.log(`${p.name} ${p.id.toBase58()}: ${room} bytes of room, the build is ${p.so.length} bytes${p.same ? " (already deployed)" : ""}`);
}

console.log(`Payer ${payer.toBase58()}`);
step("5. cost");
const changes = programs.filter(p => !p.same);
for (const p of changes) {
  console.log(`${p.name}:`);
  console.log(`  buffer ${BUFFER_HEADER + p.so.length} bytes, upfront buffer funding ${sol(p.buffer)}`);
  console.log(`  ${p.writes} writes, ${p.writes + 2 + (p.extend ? 1 : 0)} transactions, fees ${sol(p.fees)}`);
  console.log(`  separate extension ${p.extend} bytes, final capacity ${p.capacity} bytes, rent change ${sol(p.rentDelta)}`);
}
const e2eAllow = E2E.reduce((a, e) => a + e.allow, 0n);
for (const e of E2E) console.log(`${e.name}: allowance ${sol(e.allow)} (an estimate; the run's actual spend is printed)`);
const { held, peak, need } = funding(changes, e2eAllow, FLOOR);
const balance = BigInt(await conn.getBalance(payer));
console.log(`upgrades: ${sol(held)} net, ${sol(peak)} needed at the peak`);
console.log(`needed with the e2e allowance and the ${sol(FLOOR)} floor: ${sol(need)}; balance ${sol(balance)}`);
if (balance < need) {
  console.log(`refusing: ${sol(need - balance)} short`);
  process.exit(1);
}
if (dry) {
  console.log("\nDRY_RUN: nothing sent. Execution requires --execute and an explicit upgrade authority.");
  process.exit(0);
}

const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: backendDir, stdio: "inherit", env: { ...process.env, RPC: rpc, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})`);
};
const tmp = mkdtempSync(join(tmpdir(), "v3-so-"));
try {
  for (const p of programs.filter((p) => !p.same)) {
    step(`6. upgrade ${p.name}`);
    const path = join(tmp, `${p.name}.so`);
    writeFileSync(path, p.so);
    const before = BigInt(await conn.getBalance(payer));
    run("node", ["scripts/upgrade.mjs", p.id.toBase58(), path, "--sha256", release[p.name][1], "--execute"]);
    console.log(`spent ${sol(before - BigInt(await conn.getBalance(payer)))}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

step("7. the deployed bytes and the independent verifier");
for (const p of programs) {
  const [pdKey] = PublicKey.findProgramAddressSync([p.id.toBytes()], LOADER);
  const d = (await conn.getAccountInfo(pdKey, "confirmed")).data.subarray(PROGRAMDATA_HEADER);
  if (!d.subarray(0, p.so.length).equals(p.so) || d.subarray(p.so.length).some((b) => b !== 0)) throw new Error(`${p.name}: the deployed bytes aren't the build`);
  console.log(`${p.name}: all ${p.so.length} deployed bytes are the build's`);
}
const { files, wasm } = independent;
for (const p of programs) {
  const r = await verify(conn, p.id, p.root, files, wasm);
  if (!r.same) throw new Error(`${p.name}: the independent verifier says ${r.why}`);
  console.log(`${p.name}: the independent verifier (${wasm}): ${r.why}`);
}

for (const [i, e] of E2E.entries()) {
  step(`8.${i + 1} ${e.name}`);
  const before = BigInt(await conn.getBalance(payer));
  if (before - e.allow < FLOOR) throw new Error(`stopping: ${sol(before)} doesn't cover ${e.name} above the floor`);
  run("node", [e.script, "--execute"], { STATE: args.local ? process.env.STATE : "devnet_v3.json" });
  const after = BigInt(await conn.getBalance(payer));
  console.log(`${e.name} spent ${sol(before - after)}`);
  if (after < FLOOR) throw new Error("The post-test balance is below the configured reserve.");
}
console.log(`\ndone: ${commit} on ${network}, checked; balance ${sol(await conn.getBalance(payer))}`);
console.log("Record the upgrade transactions and the new sizes in README.md.");
