// Reproduce the source obligations from a clean checkout. Nothing is
// written to programs/ or target/deploy, and this never needs a signer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gitSources, rebuildRelease } from "../release.js";
import { compileProgram, rawSourcesAt, sourceSha256 } from "../verify_v3.js";

const { values: { out } } = parseArgs({ options: { out: { type: "string" } } });
const commit = "1dcb9386119586301f88c080652bb8a990398d6a";
const expectedSource = "7319db264ddbdd9edb4a06dd997b4c1ac3b0caa04dac791687f9faf4e0174d24";
const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const model = read("proofs/amounts.rt");
const rattle = process.env.RATTLEC ? resolve(process.env.RATTLEC) : "rattlec";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const helpers = ["bps_up", "bps_down", "seg_at"];

// Match the whole function including its signature and checked body.
// Put the contract on the signature line to preserve source positions.
function annotate(curve, state) {
  const constant = "const BPS: u64 = 10_000;";
  assert.ok(model.includes(constant) && curve.includes("pub " + constant));
  const offset = "const SEGMENTS: u64 = 344;";
  assert.ok(model.includes(offset) && state.includes("pub " + offset));
  assert.ok(state.includes("pub const MAX_SEGMENTS: u64 = 16;"));
  assert.ok(state.includes("pub const CONFIG_SIZE: u64 = 856;"));
  for (const name of helpers) {
    const args = name === "seg_at" ? "(c: u64, i: u64)" : "(amount: u64, bps: u64)";
    const signature = "fn " + name + args + " -> u64";
    const parts = model.split(signature + "\n");
    assert.equal(parts.length, 2, name + " needs exactly one contract");
    const [contract, body] = parts[1].split("\n{\n", 2);
    const header = "pub " + signature;
    const original = header + " {\n" + body.split("\n}")[0] + "\n}";
    assert.equal(curve.split(original).length, 2, name + " differs from the release");
    curve = curve.replace(original, original.replace(header, header + " " + contract.trim().replace(/\s+/g, " ")));
  }
  return curve;
}

// Correspondence checks for selected scalar expressions after replacing
// field accesses by parameters. These are textual checks, not proofs of the
// projection from on-chain accounts, branches, loops or instructions.
function checkExpressions(files) {
  const anchors = [
    ["curve", "(vq as u128 * o as u128 + den - 1) / den"],
    ["curve", "r * vt as u128 / (vq as u128 + r)"],
    ["curve", "vq as u128 * vt as u128;"],
    ["curve", "let from = m * 10_000;"],
    ["curve", "let diff = if to > from { to - from } else { from - to };"],
    ["curve", "diff / m"],
    ["curve", "now - (now - vol_slot) % half_life"],
    ["curve", "end + ((span * (period - e) as u128 + period as u128 - 1) / period as u128) as u64"],
    ["curve", "((rate as u128 * keep + 9_999) / 10_000) as u64"],
    ["launchpad", "pool_quote * rest / vt as u128"],
    ["launchpad", "a * rest / vq as u128"],
    ["launchpad", "a as u128 * 10_000 / (10_000 + rate) as u128"],
    ["launchpad", "(a as u128 * 10_000 + (10_000 - rate) as u128 - 1) / (10_000 - rate) as u128"],
    ["launchpad", "rest - creator_part - referral"],
    ["launchpad", "bps_down(threshold, migration_fee_bps)"],
    ["launchpad", "bps_down(migration_fee, migration_creator_bps)"],
    ["launchpad", "total_supply - sale_amount - pool_tokens - vest_amount"],
    ["launchpad", "(vest_amount as u128 * t as u128 / vest_duration as u128) as u64"],
    ["launchpad", "reserve as u128 + creator_fees as u128 + platform_fees as u128 + holder_fees as u128"],
    ["launchpad", "(total_supply - sold) as u128"],
    ["launchpad", "(vest_amount - vest_claimed) as u128"],
    ["pool", "(base as u128 * net as u128 / (quote as u128 + net as u128)) as u64"],
  ];
  for (const [name, formula] of anchors) {
    const source = files[name + ".rt"].replace(/\b(cfg|cur|s|g|last|p)\./g, "");
    assert.ok(source.includes(formula) && model.includes(formula), "Formula drift in " + name + ": " + formula);
  }
  return anchors.length;
}

function checkSuite(cwd, root, name, functions, count) {
  const script = name + ".smt2";
  const log = run(cwd, rattle, ["prove", root, "--emit-smt2", script]);
  const smt = readFileSync(join(cwd, script), "utf8");
  const digest = sha(smt);
  assert.ok(log.includes("SMT-LIB SHA-256 " + digest), "Proof script digest mismatch");
  assert.ok(log.includes(count + " source obligations checked with Z3 "));
  assert.equal(log.match(/^proved /gm)?.length, count);
  assert.deepEqual([...smt.matchAll(/^; Function (\S+) /gm)].map(m => m[1]), functions);
  const expected = [...smt.matchAll(/^; Expected (sat|unsat)$/gm)].map(m => m[1]);
  assert.equal(expected.length, count);
  assert.equal(expected.filter(x => x === "sat").length, functions.length, "Every domain needs a witness");
  const replay = run(cwd, "z3", ["-smt2", "-T:90", "-t:10000", "-memory:768", script]);
  assert.doesNotMatch(replay, /\(error|unknown|timeout/i);
  assert.deepEqual(replay.split(/\r?\n/).filter(line => /^(sat|unsat)$/.test(line)), expected);
  const binary = name + ".so";
  const build = run(cwd, rattle, ["build", root, "--require-proofs", "-o", binary]);
  assert.ok(build.includes("SMT-LIB SHA-256 " + digest), "Build and proof scopes differ");
  console.log(name + ": " + functions.length + " functions, " + count + " checks including domain witnesses, Z3 replay passed");
  return { functions, checks: count, witnesses: functions.length, smtSha256: digest };
}

function run(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 150_000 });
  if (result.error) throw result.error;
  const log = result.stdout + result.stderr;
  if (result.status !== 0) throw new Error(args.join(" ") + " failed\n" + log.slice(-2400));
  return log.trim();
}

async function verify(cwd) {
  const raw = await rawSourcesAt(commit, gitSources(commit));
  for (const [name, source] of Object.entries(raw)) {
    assert.equal(read("programs/v3/" + name) === source, true, name + " differs from frozen source");
  }
  assert.equal(await sourceSha256(raw), expectedSource);
  const { bytes, files, wasm } = await rebuildRelease(commit);
  const anchors = checkExpressions(files);
  const put = (name, data) => writeFileSync(join(cwd, name), data);
  for (const [name, source] of Object.entries(files)) put(name, source);
  run(cwd, rattle, ["build", "launchpad.rt", "-o", "original.so"]);
  const annotated = annotate(files["curve.rt"], files["state.rt"]);
  const guarded = await compileProgram("launchpad.rt", { ...files, "curve.rt": annotated }, wasm);
  assert.ok(guarded.ok, guarded.error);
  assert.ok(bytes.launchpad.equals(guarded.so), "Contracts changed the release compiler's bytes");
  put("curve.rt", annotated);
  const direct = checkSuite(cwd, "launchpad.rt", "curve", helpers.map(h => "curve::" + h), 15);
  const plain = readFileSync(join(cwd, "original.so"));
  assert.ok(plain.equals(readFileSync(join(cwd, "curve.so"))), "Contracts changed the proof compiler's bytes");
  console.log("Frozen source, both release binaries and within-compiler byte comparisons passed");

  put("amounts.rt", model);
  const names = [...model.matchAll(/^fn (\w+)\(/gm)].map(m => m[1]).filter(n => n !== "entrypoint");
  assert.equal(names.length, 46);
  const amounts = checkSuite(cwd, "amounts.rt", "amounts", names, 190);

  // Each deliberate error must fail for the expected reason and leave no binary.
  for (const [from, to, failure] of [
    ["bps as u128 + 9_999)", "bps as u128 + 9_998)", /unproved curve::bps_up — ensures covers.*source counterexample:/s],
    ["c + SEGMENTS + i * 32", "c + SEGMENTS + i * 33", /unproved curve::seg_at — ensures end.*source counterexample:/s],
  ]) {
    assert.equal(annotated.split(from).length, 2);
    put("curve.rt", annotated.replace(from, to));
    const result = spawnSync(rattle, ["build", "launchpad.rt", "--require-proofs", "-o", "changed.so"],
      { cwd, encoding: "utf8", timeout: 60_000 });
    assert.ok(!result.error && result.status > 0 && !existsSync(join(cwd, "changed.so")));
    assert.match(result.stderr + result.stdout, failure);
  }
  console.log("Negative controls passed, incorrect rounding and segment stride rejected before emitting binaries");
  console.log("Source arithmetic only. No proof of account handling, CPIs or compiled sBPF.");
  if (out) {
    const report = {
      commit, sourceSha256: expectedSource, releaseCompiler: wasm,
      launchpadSha256: sha(bytes.launchpad), poolSha256: sha(bytes.pool), checkedExpressions: anchors,
      proofCompiler: run(cwd, rattle, ["--version"]), z3: run(cwd, "z3", ["-version"]),
      modelSha256: sha(model), annotatedCurveSha256: sha(annotated), direct, amounts,
      roundingMutationRejected: true, strideMutationRejected: true, contractsPreserveBytesWithinEachCompiler: true,
      scope: "Direct curve helpers repeated in the scalar model. No proof of the projection, callers, CPIs or sBPF.",
    };
    mkdirSync(out, { mode: 0o700 });
    for (const file of ["curve.smt2", "amounts.smt2"]) writeFileSync(join(out, file), readFileSync(join(cwd, file)));
    writeFileSync(join(out, "curve.annotated.rt"), annotated);
    writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  }
}

const work = mkdtempSync(join(tmpdir(), "rattle-proofs-"));
try {
  await verify(work);
} finally {
  rmSync(work, { recursive: true, force: true });
}
