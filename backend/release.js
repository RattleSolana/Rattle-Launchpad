// Check each binary against its recorded length, digest and independent
// rebuild before running an upgrade. No signers or RPC calls are needed.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { digest, RELEASES } from "./deployment.js";
import { compilerAt, compileProgram, sourcesAt } from "./verify_v3.js";

const repo = fileURLToPath(new URL("../", import.meta.url));

export function releaseByCommit(commit) {
  const release = RELEASES.find((item) => item.commit === commit);
  if (!release) throw new Error("Unknown release. Record the reviewed program digests before using this build.");
  return release;
}

export function gitSources(commit) {
  releaseByCommit(commit);
  return async (url) => {
    const prefix = "/RattleSolana/Rattle-Launchpad/" + commit + "/";
    const path = new URL(url).pathname;
    if (!path.startsWith(prefix)) throw new Error("Unexpected source revision.");
    return execFileSync("git", ["show", commit + ":" + path.slice(prefix.length)], { cwd: repo, encoding: "utf8" });
  };
}

export async function checkBinary(release, name, bytes) {
  const [length, expected] = release[name];
  if (bytes.length !== length || await digest(bytes) !== expected) {
    throw new Error(name + " does not match the pinned release " + release.commit + ".");
  }
}

export async function rebuildRelease(commit, fetchText = gitSources(commit)) {
  const release = releaseByCommit(commit);
  const files = await sourcesAt(commit, fetchText);
  const wasm = await compilerAt(commit, fetchText);
  const bytes = {};
  for (const name of ["launchpad", "pool"]) {
    const result = await compileProgram(name + ".rt", files, wasm);
    if (!result.ok) throw new Error("Could not rebuild " + name + ": " + result.error);
    await checkBinary(release, name, result.so);
    bytes[name] = Buffer.from(result.so);
  }
  return { bytes, wasm, files, release };
}
