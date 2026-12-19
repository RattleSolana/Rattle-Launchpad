// "Verify this program": rebuilds launchpad v3 or pool v3 from the commit
// its launch recorded, with the rattle-svm v0.1.0 compiler built as
// WebAssembly (vendor/, from the rattle-svm v0.1.0 release), and compares
// the bytes with the program deployed on chain. The build is the same one
// tests/src/lib.rs (`compile_v3`) runs: the commit goes into
// `source_hash()` in programs/v3/ids.rt, in place of its 32 zero bytes.

import { loadCompiler } from "./vendor/rattle_svm.js";
import { fetchProgramBytes, sameProgram } from "./vendor/verify.js";

export const FILES = ["launchpad.rt", "pool.rt", "cpi.rt", "ids.rt", "state.rt", "curve.rt"];
const RAW = "https://raw.githubusercontent.com/RattleSolana/Rattle-Launchpad";

const literal = (b) => [...b].map((x) => "\\x" + x.toString(16).padStart(2, "0")).join("");

/** The 32 bytes a build writes for `commit` (40 hex digits). */
export function revisionBytes(commit) {
  const out = new Uint8Array(32);
  for (let i = 0; i < 20; i++) out[i] = parseInt(commit.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** The v3 sources at `commit`, with the commit written in. */
export async function sourcesAt(commit, fetchText = (url) => fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${url}: ${r.status}`))))) {
  const files = {};
  for (const f of FILES) files[f] = await fetchText(`${RAW}/${commit}/programs/v3/${f}`);
  const zero = `pub fn source_hash() -> u64 {\n    b"${literal(new Uint8Array(32))}"`;
  if (!files["ids.rt"].includes(zero)) throw new Error("ids.rt at that commit has no zero source hash to fill in");
  files["ids.rt"] = files["ids.rt"].replace(zero, `pub fn source_hash() -> u64 {\n    b"${literal(revisionBytes(commit))}"`);
  return files;
}

let compiler = null;

/**
 * Compiles `root` ("launchpad.rt" or "pool.rt") from `files` and compares
 * it with the program at `programId`: { same, why, size }.
 */
export async function verify(conn, programId, root, files, wasmBytes) {
  compiler ??= await loadCompiler(wasmBytes ?? (await fetch(new URL("./vendor/rattle_svm-0.1.0.wasm", import.meta.url)).then((r) => r.arrayBuffer())));
  const r = compiler.compileFiles(root, files);
  if (!r.ok) return { same: false, why: `the source doesn't compile: ${r.error}` };
  const deployed = await fetchProgramBytes(conn, programId);
  return { ...sameProgram(deployed, r.so), size: r.so.length };
}
