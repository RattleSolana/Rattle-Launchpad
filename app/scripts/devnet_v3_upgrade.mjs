// Upgrades launchpad v3 and pool v3 on devnet to a commit of main, then
// checks them: the deployed bytes against the build, the page's own
// "Verify this program", and the browser end-to-end runs (Raydium CPMM
// graduation, then the classic flows).
//
//   DRY_RUN=1 KEYPAIR=payer.json node scripts/devnet_v3_upgrade.mjs [commit]
//   KEYPAIR=payer.json node scripts/devnet_v3_upgrade.mjs [commit]
//
// The commit defaults to the freeze candidate below. Before anything is
// sent it:
//   1. refuses any cluster but devnet (by genesis hash);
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
// the page's verify (verify_v3.js) on both; then
//   ONLY=cpmm  npm run e2e:v3   (Raydium CPMM: config, launch, buy-out,
//                                graduation into CPMM, fee collect)
//   npm run e2e:v3              (the classic flows: wizard, trades,
//                                graduation into pool v3, LP, dashboard,
//                                platform console)
// each only if the balance still covers it above the floor; every stage
// prints what it spent. A run that stops halfway leaves a buffer holding
// SOL: `node scripts/upgrade.mjs --close-buffers` returns it.
//
// Env: KEYPAIR (the upgrade authority, which pays), RPC (default the
// public devnet endpoint), CHROME (for the e2e runs), FLOOR_SOL (default
// 0.4), E2E_CPMM_SOL (default 0.25), E2E_CLASSIC_SOL (default 0.15),
// SKIP_E2E=1.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const FREEZE_CANDIDATE = "2136b11cad4d3ff0cde154f1d192ac9608285dd9";
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const BUFFER_HEADER = 37;
const PROGRAMDATA_HEADER = 45;
const CHUNK = 900; // as scripts/upgrade.mjs writes
const MIN_EXTEND = 10240; // as scripts/upgrade.mjs extends
const SIG_FEE = 5000;

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(appDir, "..");
const dry = process.env.DRY_RUN === "1";
const sol = (l) => `${(Number(l) / LAMPORTS_PER_SOL).toFixed(6)} SOL`;
const toLamports = (s, d) => BigInt(Math.round(Number(process.env[s] ?? d) * LAMPORTS_PER_SOL));
const FLOOR = toLamports("FLOOR_SOL", 0.4);
const E2E = process.env.SKIP_E2E === "1" ? [] : [
  { name: "Raydium CPMM e2e (ONLY=cpmm)", env: { ONLY: "cpmm" }, allow: toLamports("E2E_CPMM_SOL", 0.25) },
  { name: "classic e2e", env: {}, allow: toLamports("E2E_CLASSIC_SOL", 0.15) },
];
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
const step = (s) => console.log(`\n== ${s}`);

if (!process.env.KEYPAIR) {
  console.error("usage: [DRY_RUN=1] KEYPAIR=payer.json node scripts/devnet_v3_upgrade.mjs [commit]");
  process.exit(2);
}
const rpc = process.env.RPC ?? "https://api.devnet.solana.com";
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
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8"))));

step("1. cluster");
const genesis = await conn.getGenesisHash();
if (genesis !== DEVNET_GENESIS) throw new Error(`refusing: ${rpc} is not devnet (genesis ${genesis})`);
console.log(`devnet (${genesis}); payer ${payer.publicKey.toBase58()}`);

step("2. commit");
const commit = git("rev-parse", process.argv[2] ?? FREEZE_CANDIDATE);
git("fetch", "-q", "origin", "main");
try {
  git("merge-base", "--is-ancestor", commit, "origin/main");
} catch {
  throw new Error(`refusing: ${commit} is not on origin/main`);
}
console.log(`${commit} (${git("log", "-1", "--format=%s", commit).slice(0, 80)}) is on origin/main`);

step("3. build at that commit");
const work = mkdtempSync(join(tmpdir(), "v3-build-"));
const built = {};
try {
  git("worktree", "add", "-q", "--detach", work, commit);
  const r = spawnSync("cargo", ["run", "--release", "--locked", "--example", "build"], { cwd: join(work, "tests"), stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  if (r.status !== 0) throw new Error("the build failed");
  process.stdout.write(r.stdout.split("\n").filter((l) => /v3|sha256/.test(l)).map((l) => `  ${l}\n`).join(""));
  for (const name of ["launchpad-v3", "pool-v3"]) built[name] = readFileSync(join(work, "target", "deploy", `${name}.so`));
} finally {
  try { git("worktree", "remove", "--force", work); } catch {}
  rmSync(work, { recursive: true, force: true });
}
const programs = [
  { name: "launchpad", id: v3.PROGRAM_ID, so: built["launchpad-v3"], root: "launchpad.rt" },
  { name: "pool", id: v3.POOL_PROGRAM_ID, so: built["pool-v3"], root: "pool.rt" },
];
for (const p of programs) {
  if (!p.so.includes(Buffer.from(commit.slice(0, 40), "hex"))) throw new Error(`${p.name}: the build doesn't carry the commit`);
}

step("4. the programs on chain");
const rent = async (n) => BigInt(await conn.getMinimumBalanceForRentExemption(n));
for (const p of programs) {
  const [pdKey] = PublicKey.findProgramAddressSync([p.id.toBytes()], LOADER);
  const pd = await conn.getAccountInfo(pdKey);
  if (!pd) throw new Error(`${p.name}: no program data account`);
  if (pd.data[12] !== 1 || !new PublicKey(pd.data.subarray(13, 45)).equals(payer.publicKey)) {
    throw new Error(`${p.name}: the payer is not the upgrade authority`);
  }
  const room = pd.data.length - PROGRAMDATA_HEADER;
  const current = pd.data.subarray(PROGRAMDATA_HEADER);
  const deployedLen = current.length - [...current].reverse().findIndex((b) => b !== 0);
  p.same = current.subarray(0, p.so.length).equals(p.so) && current.subarray(p.so.length).every((b) => b === 0);
  p.extend = p.so.length > room ? Math.max(p.so.length - room, MIN_EXTEND) : 0;
  p.extendCost = p.extend ? (await rent(pd.data.length + p.extend)) - BigInt(pd.lamports) : 0n;
  if (p.extendCost < 0n) p.extendCost = 0n;
  p.buffer = await rent(BUFFER_HEADER + p.so.length);
  p.writes = Math.ceil(p.so.length / CHUNK);
  p.fees = BigInt(2 * SIG_FEE + p.writes * SIG_FEE + (p.extend ? SIG_FEE : 0) + SIG_FEE);
  console.log(`${p.name} ${p.id.toBase58()}: ${room} bytes of room, about ${deployedLen} in use; the build is ${p.so.length} bytes${p.same ? " (already deployed)" : ""}`);
}

step("5. cost");
let held = 0n; // spent for good so far
let peak = 0n;
for (const p of programs.filter((p) => !p.same)) {
  console.log(`${p.name}:`);
  console.log(`  buffer ${BUFFER_HEADER + p.so.length} bytes, rent ${sol(p.buffer)} (refunded at the upgrade)`);
  console.log(`  ${p.writes} writes of ${CHUNK} bytes, ${p.writes + 2 + (p.extend ? 1 : 0)} transactions, fees ${sol(p.fees)}`);
  console.log(p.extend ? `  extend the program data by ${p.extend} bytes: rent ${sol(p.extendCost)} (kept)` : "  no extension needed");
  peak = [peak, held + p.buffer + p.extendCost + p.fees].reduce((a, b) => (a > b ? a : b));
  held += p.extendCost + p.fees;
}
const e2eAllow = E2E.reduce((a, e) => a + e.allow, 0n);
for (const e of E2E) console.log(`${e.name}: allowance ${sol(e.allow)} (an estimate; the run's actual spend is printed)`);
const need = [peak, held + e2eAllow].reduce((a, b) => (a > b ? a : b)) + FLOOR;
const balance = BigInt(await conn.getBalance(payer.publicKey));
console.log(`upgrades: ${sol(held)} spent for good, ${sol(peak)} needed at the peak`);
console.log(`needed with the e2e allowance and the ${sol(FLOOR)} floor: ${sol(need)}; balance ${sol(balance)}`);
if (balance < need) {
  console.log(`refusing: ${sol(need - balance)} short`);
  process.exit(1);
}
if (dry) {
  console.log("\nDRY_RUN: nothing sent. Without DRY_RUN the steps above run in this order.");
  process.exit(0);
}

const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: appDir, stdio: "inherit", env: { ...process.env, RPC: rpc, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})`);
};
const tmp = mkdtempSync(join(tmpdir(), "v3-so-"));
try {
  for (const p of programs.filter((p) => !p.same)) {
    step(`6. upgrade ${p.name}`);
    const path = join(tmp, `${p.name}.so`);
    execFileSync("cp", ["/dev/stdin", path], { input: p.so });
    const before = BigInt(await conn.getBalance(payer.publicKey));
    run("node", ["scripts/upgrade.mjs", p.id.toBase58(), path]);
    console.log(`spent ${sol(before - BigInt(await conn.getBalance(payer.publicKey)))}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

step("7. the deployed bytes and the page's verify");
const { compilerAt, onMain, sourcesAt, verify } = await import("../verify_v3.js");
for (const p of programs) {
  const [pdKey] = PublicKey.findProgramAddressSync([p.id.toBytes()], LOADER);
  const d = (await conn.getAccountInfo(pdKey, "confirmed")).data.subarray(PROGRAMDATA_HEADER);
  if (!d.subarray(0, p.so.length).equals(p.so) || d.subarray(p.so.length).some((b) => b !== 0)) throw new Error(`${p.name}: the deployed bytes aren't the build`);
  console.log(`${p.name}: all ${p.so.length} deployed bytes are the build's`);
}
if (!(await onMain(commit))) throw new Error("GitHub doesn't show the commit on main");
const files = await sourcesAt(commit);
const wasm = await compilerAt(commit);
for (const p of programs) {
  const r = await verify(conn, p.id, p.root, files, wasm);
  if (!r.same) throw new Error(`${p.name}: the page's verify says ${r.why}`);
  console.log(`${p.name}: the page's verify (${wasm}): ${r.why}`);
}

for (const [i, e] of E2E.entries()) {
  step(`8.${i + 1} ${e.name}`);
  const before = BigInt(await conn.getBalance(payer.publicKey));
  if (before - e.allow < FLOOR) throw new Error(`stopping: ${sol(before)} doesn't cover ${e.name} above the floor`);
  run("node", ["test/e2e_v3.mjs"], e.env);
  console.log(`${e.name} spent ${sol(before - BigInt(await conn.getBalance(payer.publicKey)))}`);
}
console.log(`\ndone: ${commit} on devnet, checked; balance ${sol(await conn.getBalance(payer.publicKey))}`);
console.log("Record the upgrade transactions and the new sizes in README.md.");
