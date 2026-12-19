// "Verify this program": rebuilds launchpad v3 or pool v3 from the commit
// its launch recorded, with the compiler the v3 programs are pinned to
// (rattle-svm 3805811) built as WebAssembly (vendor/), and compares
// the bytes with the program deployed on chain. The build is the same one
// tests/src/lib.rs (`compile_v3`) runs: the commit goes into
// `source_hash()` in programs/v3/ids.rt, in place of its 32 zero bytes,
// and the sources' sha256 into `source_sha256()`.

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

const fetchOk = (url) => fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${url}: ${r.status}`))));

/** The v3 sources at `commit`, as they are in the repository. */
export async function rawSourcesAt(commit, fetchText = fetchOk) {
  const files = {};
  for (const f of FILES) files[f] = await fetchText(`${RAW}/${commit}/programs/v3/${f}`);
  return files;
}

/** The files the source sha256 covers, in its order (docs/SPEC-v3.md, "Source hash"). */
export const HASHED = ["cpi.rt", "curve.rt", "ids.rt", "launchpad.rt", "pool.rt", "state.rt"];

/**
 * The sha256 of the sources (hex): for each file of HASHED in order, its
 * name, a newline, its length in bytes, a newline, then its bytes. As
 * tests/src/lib.rs (`source_sha256`) computes it for the build.
 */
export async function sourceSha256(files) {
  const enc = new TextEncoder();
  const parts = HASHED.flatMap((f) => {
    const body = enc.encode(files[f]);
    return [enc.encode(`${f}\n${body.length}\n`), body];
  });
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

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

let compiler = null;

/**
 * Compiles `root` ("launchpad.rt" or "pool.rt") from `files` and compares
 * it with the program at `programId`: { same, why, size }.
 */
export async function verify(conn, programId, root, files, wasmBytes) {
  compiler ??= await loadCompiler(wasmBytes ?? (await fetch(new URL("./vendor/rattle_svm-3805811.wasm", import.meta.url)).then((r) => r.arrayBuffer())));
  const r = compiler.compileFiles(root, files);
  if (!r.ok) return { same: false, why: `the source doesn't compile: ${r.error}` };
  const deployed = await fetchProgramBytes(conn, programId);
  return { ...sameProgram(deployed, r.so), size: r.so.length };
}
