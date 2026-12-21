// The sha256 of the v3 sources, as the build computes it (tests/src/lib.rs,
// `source_sha256`) and every launch records it. No dependencies, so the Rust
// tests can run it with a bare Node (tests/tests/v3_vm.rs).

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
  const digest = new Uint8Array(await (globalThis.crypto ?? (await import("node:crypto")).webcrypto).subtle.digest("SHA-256", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

