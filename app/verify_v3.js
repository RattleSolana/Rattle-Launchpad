// "Verify this program": rebuilds launchpad v3 or pool v3 from the commit
// its launch recorded, with the compiler that commit pins for them in
// tests/Cargo.toml (rattle-svm 3805811 before the v0.4.0 move, rattlec
// v0.4.0 f8f0eee after), built as WebAssembly (vendor/), and compares
// the bytes with the program deployed on chain. The build is the same one
// tests/src/lib.rs (`compile_v3`) runs: the commit goes into
// `source_hash()` in programs/v3/ids.rt, in place of its 32 zero bytes,
// and the sources' sha256 into `source_sha256()`.

import { loadCompiler } from "./vendor/rattlec.js";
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

const fetchOk = (url) => fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${url}: ${r.status}`))));

/** The v3 sources at `commit`, as they are in the repository. */
export async function rawSourcesAt(commit, fetchText = fetchOk) {
  const files = {};
  for (const f of FILES) files[f] = await fetchText(`${RAW}/${commit}/programs/v3/${f}`);
  return files;
}

import { HASHED, sourceSha256 } from "./source_hash.js";

export { HASHED, sourceSha256 };

const hexBytes = (hex) => Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));

/** The v3 sources at `commit`, with the commit and (when the sources have its slot) their sha256 written in. */
export async function sourcesAt(commit, fetchText = fetchOk) {
  const files = await rawSourcesAt(commit, fetchText);
  const zero = `pub fn source_hash() -> u64 {\n    b"${literal(new Uint8Array(32))}"`;
  if (!files["ids.rt"].includes(zero)) throw new Error("ids.rt at that commit has no zero source hash to fill in");
  const zeroSha = `pub fn source_sha256() -> u64 {\n    b"${literal(new Uint8Array(32))}"`;
  const withSha = files["ids.rt"].includes(zeroSha);
  const sha = withSha ? await sourceSha256(files) : null;
  files["ids.rt"] = files["ids.rt"].replace(zero, `pub fn source_hash() -> u64 {\n    b"${literal(revisionBytes(commit))}"`);
  if (withSha) files["ids.rt"] = files["ids.rt"].replace(zeroSha, `pub fn source_sha256() -> u64 {\n    b"${literal(hexBytes(sha))}"`);
  return files;
}

/** The compilers the page has, by the commit a launchpad commit pins (tests/Cargo.toml). */
export const COMPILERS = {
  "380581199daf0183171718ee26489de43bab185a": "rattle_svm-3805811.wasm",
  "f8f0eee584b57490a6821973b0a8f91bdc2fa01c": "rattlec-f8f0eee.wasm",
};

/** The vendor file of the compiler `commit` pins for the v3 programs. */
export async function compilerAt(commit, fetchText = fetchOk) {
  const toml = await fetchText(`${RAW}/${commit}/tests/Cargo.toml`);
  const line = toml.split("\n").find((l) => /^(rattle-svm-v3|rattlec)\s*=/.test(l));
  const rev = line?.match(/rev = "([0-9a-f]{40})"/)?.[1];
  if (!rev || !COMPILERS[rev]) throw new Error(`that commit pins a compiler this page doesn't have (${rev ?? "none found"})`);
  return COMPILERS[rev];
}

const compilers = {};

/**
 * Compiles `root` ("launchpad.rt" or "pool.rt") from `files` with
 * `wasm` (a vendor file name from COMPILERS, or the compiler's bytes) and
 * compares it with the program at `programId`: { same, why, size }.
 */
export async function verify(conn, programId, root, files, wasm) {
  const key = typeof wasm === "string" ? wasm : "given";
  compilers[key] ??= await loadCompiler(typeof wasm === "string" ? await fetch(new URL(`./vendor/${wasm}`, import.meta.url)).then((r) => r.arrayBuffer()) : wasm);
  const r = compilers[key].compileFiles(root, files);
  if (!r.ok) return { same: false, why: `the source doesn't compile: ${r.error}` };
  const deployed = await fetchProgramBytes(conn, programId);
  return { ...sameProgram(deployed, r.so), size: r.so.length };
}
