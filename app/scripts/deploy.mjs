// Deploys a program for the first time with the upgradeable BPF loader
// (loader-v3): writes the bytes to a buffer, creates the program account
// and deploys with a maximum data length in one transaction, reads the
// deployed bytes back, and, if asked, hands the upgrade authority on.
//
//   KEYPAIR=payer.json PROGRAM_KEYPAIR=program.json \
//     node scripts/deploy.mjs <program.so> [--max-len <bytes>] [--authority <address>]
//
// --max-len   room for later upgrades (default: the program's size + 25%);
//             a later upgrade can still extend it, at the cost of rent.
// --authority the upgrade authority to hand on to once the bytes are
//             checked (a multisig's vault address); without it the payer
//             stays the authority. The new authority doesn't sign, so
//             check the address in the multisig's own app first.
//
// DRY_RUN=1 prints every step and its cost, and sends nothing. RPC sets the
// endpoint (default http://127.0.0.1:8899, a local solana-test-validator).
// On mainnet (by genesis hash) it refuses unless given
// --i-know-this-is-mainnet and CONFIRM=<the program's address>.
// If a run stops after the buffer is made, `scripts/upgrade.mjs
// --close-buffers` returns the SOL the buffer holds.

import { readFileSync } from "node:fs";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, sendAndConfirmTransaction,
} from "@solana/web3.js";

export const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const BUFFER_HEADER = 37; // tag, Option<authority>
const PROGRAMDATA_HEADER = 45; // tag, slot, Option<authority>
const PROGRAM_SIZE = 36; // tag, programdata address
const CHUNK = 900;
const SIG_FEE = 5000;

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const soPath = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1].startsWith("--max-len") && !args[i - 1].startsWith("--authority")));
if (!soPath || !process.env.KEYPAIR || !process.env.PROGRAM_KEYPAIR) {
  console.error("usage: KEYPAIR=payer.json PROGRAM_KEYPAIR=program.json node scripts/deploy.mjs <program.so> [--max-len <bytes>] [--authority <address>]");
  process.exit(2);
}
const dry = process.env.DRY_RUN === "1";
const rpc = process.env.RPC ?? "http://127.0.0.1:8899";
const conn = new Connection(rpc, "confirmed");
const load = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const payer = load(process.env.KEYPAIR);
const program = load(process.env.PROGRAM_KEYPAIR);
const so = readFileSync(soPath);
const maxLen = Number(opt("--max-len") ?? Math.ceil(so.length * 1.25));
const newAuthority = opt("--authority") ? new PublicKey(opt("--authority")) : null;
const [programData] = PublicKey.findProgramAddressSync([program.publicKey.toBytes()], LOADER);
const sol = (l) => `${(Number(l) / 1e9).toFixed(6)} SOL`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
async function retry(f) {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 20 || !/429|Too many|rate|fetch failed/i.test(String(e?.message ?? e))) throw e;
      await sleep(2000 * 2 ** Math.min(i, 4));
    }
  }
}
const send = (ixs, signers = []) => retry(() => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer, ...signers]));

if (!Number.isInteger(maxLen) || maxLen < so.length) throw new Error(`--max-len must be at least the program's ${so.length} bytes`);
if (newAuthority && [program.publicKey, programData, LOADER, SystemProgram.programId].some((k) => k.equals(newAuthority))) {
  throw new Error(`${newAuthority.toBase58()} can never sign: refusing to hand the authority to it`);
}

// 1. Where, and whether it's free.
const genesis = await retry(() => conn.getGenesisHash());
if (genesis === MAINNET_GENESIS) {
  if (!args.includes("--i-know-this-is-mainnet") || process.env.CONFIRM !== program.publicKey.toBase58()) {
    throw new Error(`refusing: ${rpc} is mainnet. Add --i-know-this-is-mainnet and CONFIRM=${program.publicKey.toBase58()}`);
  }
}
console.log(`cluster ${rpc} (genesis ${genesis})`);
console.log(`payer ${payer.publicKey.toBase58()}, program ${program.publicKey.toBase58()}, program data ${programData.toBase58()}`);
if (await retry(() => conn.getAccountInfo(program.publicKey))) throw new Error(`${program.publicKey.toBase58()} already exists: use scripts/upgrade.mjs`);

// 2. The cost, from the cluster's rent.
const rent = async (n) => BigInt(await retry(() => conn.getMinimumBalanceForRentExemption(n)));
const bufferRent = await rent(BUFFER_HEADER + so.length);
const programRent = await rent(PROGRAM_SIZE);
const dataRent = await rent(PROGRAMDATA_HEADER + maxLen);
const writes = Math.ceil(so.length / CHUNK);
const fees = BigInt((2 + writes + 2 + (newAuthority ? 1 : 0)) * SIG_FEE);
const balance = BigInt(await retry(() => conn.getBalance(payer.publicKey)));
const peak = bufferRent + programRent + dataRent + fees; // the buffer's rent moves into the program data at the deploy
console.log(`program ${so.length} bytes, room for ${maxLen}`);
console.log(`  1. buffer of ${BUFFER_HEADER + so.length} bytes: ${sol(bufferRent)} (refunded at the deploy, less what the program data needs)`);
console.log(`  2. ${writes} writes of ${CHUNK} bytes`);
console.log(`  3. program account (${PROGRAM_SIZE} bytes, ${sol(programRent)}) and DeployWithMaxDataLen: program data of ${PROGRAMDATA_HEADER + maxLen} bytes, ${sol(dataRent)}`);
console.log(`  4. the deployed bytes read back${newAuthority ? `; 5. upgrade authority to ${newAuthority.toBase58()}` : "; the payer stays the upgrade authority"}`);
console.log(`fees ${sol(fees)}; kept for good ${sol(programRent + dataRent + fees)}; needed at the peak ${sol(peak)}; balance ${sol(balance)}`);
if (balance < peak) {
  console.log(`refusing: ${sol(peak - balance)} short`);
  process.exit(1);
}
if (dry) {
  console.log("DRY_RUN: nothing sent");
  process.exit(0);
}

// 3. The buffer, and its bytes.
const buffer = Keypair.generate();
await send([
  SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey, lamports: Number(bufferRent), space: BUFFER_HEADER + so.length, programId: LOADER }),
  new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: false, isWritable: false }],
    data: u32(0), // InitializeBuffer
  }),
], [buffer]);
console.log("buffer", buffer.publicKey.toBase58());
for (let at = 0; at < so.length; at += CHUNK) {
  const bytes = so.subarray(at, at + CHUNK);
  await send([new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: true, isWritable: false }],
    data: Buffer.concat([u32(1), u32(at), u64(bytes.length), bytes]), // Write
  })]);
  process.stdout.write(`\rwrote ${Math.min(at + CHUNK, so.length)} / ${so.length}`);
}
console.log();

// 4. The program account and the deploy, in one transaction.
const sig = await send([
  SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: program.publicKey, lamports: Number(programRent), space: PROGRAM_SIZE, programId: LOADER }),
  new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program.publicKey, isSigner: false, isWritable: true },
      { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32(2), u64(maxLen)]), // DeployWithMaxDataLen
  }),
], [program]);
console.log("deployed:", sig);

// 5. The deployed bytes are the file's, and the payer is the authority.
async function check(authority) {
  const pd = await retry(() => conn.getAccountInfo(programData, "confirmed"));
  const prog = await retry(() => conn.getAccountInfo(program.publicKey, "confirmed"));
  if (!prog?.executable || !prog.owner.equals(LOADER)) throw new Error("the program account isn't an executable of the loader");
  const d = pd.data.subarray(PROGRAMDATA_HEADER);
  if (d.length !== maxLen || !d.subarray(0, so.length).equals(so) || d.subarray(so.length).some((b) => b !== 0)) {
    throw new Error("the deployed bytes don't match the file");
  }
  const got = pd.data[12] === 1 ? new PublicKey(pd.data.subarray(13, 45)) : null;
  if (!(got && authority ? got.equals(authority) : got === authority)) throw new Error(`the upgrade authority is ${got?.toBase58() ?? "none"}`);
  console.log(`checked: ${so.length} bytes deployed (room ${maxLen}); upgrade authority ${got?.toBase58() ?? "none"}`);
}
await check(payer.publicKey);

// 6. The authority handed on.
if (newAuthority) {
  await send([new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      { pubkey: newAuthority, isSigner: false, isWritable: false },
    ],
    data: u32(4), // SetAuthority
  })]);
  await check(newAuthority);
}
console.log(`left: ${sol(await retry(() => conn.getBalance(payer.publicKey)))}`);
