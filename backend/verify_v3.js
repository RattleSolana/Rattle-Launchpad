// "Verify this program": rebuilds launchpad v3 or pool v3 from the commit
// its launch recorded (which must be on main), with the compiler that
// commit pins for them (tests/Cargo.toml, a tag through tests/Cargo.lock:
// rattle-svm v0.1.0, then 3805811, then rattlec v0.4.0 f8f0eee), built as
// WebAssembly (vendor/, each sha256-checked), and compares the bytes with
// the program deployed on chain. The build is the same one
// tests/src/lib.rs (`compile_v3`) runs: the commit goes into
// `source_hash()` in programs/v3/ids.rt, in place of its 32 zero bytes,
// and the sources' sha256 into `source_sha256()`.

import { readFile } from "node:fs/promises";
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

/**
 * The compilers the verifier carries, by the compiler commit a launchpad commit
 * resolves to (tests/Cargo.toml's `rev`, or for a `tag` the commit
 * tests/Cargo.lock resolved it to), each with its file's sha256, checked
 * before it is loaded. ce7a846 (tag v0.1.0) is mapped because its file
 * gives the Rust ce7a846 build's bytes for 0a7f8f7's and 23f3e47's
 * programs (checked when it was added).
 */
export const COMPILERS = {
  "ce7a846900be39582605a644287c6009efa28140": { file: "rattle_svm-0.1.0.wasm", sha256: "db8fd64265070c741aee82e745df470701d543096dbc1bbeb2396c4007244573" },
  "380581199daf0183171718ee26489de43bab185a": { file: "rattle_svm-3805811.wasm", sha256: "f830e5fbd0873de1ad3fb9d3bc2314cb3b74c8ed0e91319a3b7b3be991a2ccb6" },
  "f8f0eee584b57490a6821973b0a8f91bdc2fa01c": { file: "rattlec-f8f0eee.wasm", sha256: "10c52a088c92397ee727472194f8014d2e6ffe5112c1b3266d38084fa87cf886" },
};

/** The compiler commit `commit` builds its v3 programs with (40 hex digits). */
export async function compilerCommitAt(commit, fetchText = fetchOk) {
  const toml = await fetchText(`${RAW}/${commit}/tests/Cargo.toml`);
  const line = toml.split("\n").find((l) => /^(rattle-svm-v3|rattlec)\s*=/.test(l));
  if (!line) throw new Error("that commit's tests/Cargo.toml names no compiler for the v3 programs");
  const rev = line.match(/rev = "([0-9a-f]{40})"/)?.[1];
  if (rev) return rev;
  const tag = line.match(/tag = "([^"]+)"/)?.[1];
  if (!tag) throw new Error("that commit pins its v3 compiler by neither a rev nor a tag");
  const lock = await fetchText(`${RAW}/${commit}/tests/Cargo.lock`);
  const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sha = lock.match(new RegExp(`\\?tag=${esc}#([0-9a-f]{40})"`))?.[1];
  if (!sha) throw new Error(`that commit's tests/Cargo.lock doesn't resolve its compiler tag ${tag}`);
  return sha;
}

/** The vendor file of the compiler `commit` builds its v3 programs with. */
export async function compilerAt(commit, fetchText = fetchOk) {
  const rev = await compilerCommitAt(commit, fetchText);
  if (!COMPILERS[rev]) throw new Error(`it was built with a compiler the verifier doesn't carry (${rev.slice(0, 7)})`);
  return COMPILERS[rev].file;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));

/** Whether `commit` is on the repository's main branch (GitHub serves a fork's commits under the parent's path too). */
export async function onMain(commit, fetchJson = (u) => fetch(u, { headers: { Accept: "application/vnd.github+json" } })) {
  const r = await fetchJson(`https://api.github.com/repos/RattleSolana/Rattle-Launchpad/compare/main...${commit}`);
  if (r.status === 404) return false;
  if (!r.ok) throw new Error(`couldn't check whether that commit is on main (GitHub: ${r.status})`);
  const { status } = await r.json();
  return status === "behind" || status === "identical";
}

const compilers = {};

/**
 * Compiles `root` ("launchpad.rt" or "pool.rt") from `files` with
 * `wasm` (a vendor file name from COMPILERS, whose sha256 is checked
 * first, or the compiler's bytes) and compares it with the program at
 * `programId`: { same, why, size }.
 */
export async function verify(conn, programId, root, files, wasm) {
  const result = await compileProgram(root, files, wasm);
  if (!result.ok) return { same: false, why: `the source doesn't compile: ${result.error}` };
  const deployed = await fetchProgramBytes(conn, programId);
  return { ...sameProgram(deployed, result.so), size: result.so.length };
}

/** Rebuild the program from source without needing a network connection. */
export async function compileProgram(root, files, wasm) {
  let bytes = wasm;
  if (typeof wasm === "string") {
    const known = Object.values(COMPILERS).find((c) => c.file === wasm);
    if (!known) throw new Error(`no compiler ${wasm} in the verifier`);
    bytes = await readFile(new URL(`./vendor/${wasm}`, import.meta.url));
    if ((await sha256(bytes)) !== known.sha256) throw new Error(`the verifier's copy of ${wasm} isn't the recorded one (sha256 differs)`);
  }
  const key = await sha256(bytes);
  compilers[key] ??= await loadCompiler(bytes);
  return compilers[key].compileFiles(root, files);
}
