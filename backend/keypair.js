import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";

/** Reads a Solana CLI keypair file (a JSON array of 64 bytes). A parse error
 * quotes the text it failed on, which here is the key: never let it out. */
export function loadKeypair(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error("Could not read the keypair file.");
  }
  try {
    const bytes = JSON.parse(text);
    if (!Array.isArray(bytes) || bytes.length !== 64 || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) throw 0;
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  } catch {
    throw new Error("Expected a Solana CLI keypair file: a JSON array of 64 bytes.");
  }
}
