// Deploys a program for the first time with the upgradeable BPF loader
// (loader-v3): writes the bytes to a buffer, creates the program account
// and deploys with a maximum data length in one transaction, reads the
// deployed bytes back, and, if asked, hands the upgrade authority on.
//
//   KEYPAIR=payer.keypair.json PROGRAM_KEYPAIR=program.keypair.json \
//     node scripts/deploy.mjs <program.so> [--sha256 <hex>] [--max-len <bytes>] [--authority <address>] [--execute]
//
// --sha256    the audited build's digest; the file must match. Required on
//             mainnet, where nothing else ties the file to the release.
// --max-len   room for later upgrades (default: program size for loaders
//             that resize during Upgrade, otherwise program size + 25%).
// --authority the upgrade authority to hand on to once the bytes are
//             checked (a multisig's vault address); without it the payer
//             stays the authority. The new authority doesn't sign, so
//             check the address in the multisig's own app first.
//
// Dry by default. DRY_RUN=1 prevents execution even with --execute. RPC sets the
// endpoint (default http://127.0.0.1:8899, a local solana-test-validator).
// On mainnet (by genesis hash) it refuses unless given
// --i-know-this-is-mainnet and CONFIRM=<the program's address>.
// If a run stops after the buffer is made, `scripts/upgrade.mjs
// --close-buffer <address> --execute` returns the SOL the buffer holds.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loaderFeatures, BUFFER_HEADER, PROGRAMDATA_HEADER, CHUNK, MAX_PROGRAM_BYTES, openBuffer, sendOnce } from "../loader.js";
import { checkNetwork, MAINNET_GENESIS } from "../network.js";
import { loadKeypair } from "../keypair.js";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, sendAndConfirmTransaction,
} from "@solana/web3.js";

export const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const PROGRAM_SIZE = 36; // tag, programdata address
const SIG_FEE = 5000;

const { values: args, positionals, tokens } = parseArgs({
  options: { "max-len": { type: "string" }, authority: { type: "string" }, execute: { type: "boolean" },
    sha256: { type: "string" },
    "i-know-this-is-mainnet": { type: "boolean" } }, allowPositionals: true, tokens: true,
});
const [soPath] = positionals;
if (positionals.length !== 1 || tokens.length !== 1 + Object.keys(args).length || !process.env.KEYPAIR || !process.env.PROGRAM_KEYPAIR) {
  console.error("usage: KEYPAIR=payer.keypair.json PROGRAM_KEYPAIR=program.keypair.json node scripts/deploy.mjs <program.so> [--sha256 <hex>] [--max-len <bytes>] [--authority <address>] [--execute]");
  process.exit(2);
}
const dry = !args.execute || process.env.DRY_RUN === "1";
const rpc = process.env.RPC ?? "http://127.0.0.1:8899";
const conn = new Connection(rpc, "confirmed");
const payer = loadKeypair(process.env.KEYPAIR);
const program = loadKeypair(process.env.PROGRAM_KEYPAIR);
const so = readFileSync(soPath);
const newAuthority = args.authority === undefined ? null : new PublicKey(args.authority);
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

if (payer.publicKey.equals(program.publicKey)) throw new Error("Use a new program address distinct from the payer.");
if (so.length < 64 || so.length > MAX_PROGRAM_BYTES || so.readUInt32LE() !== 0x464c457f) throw new Error("Expected an ELF program.");
const sha256 = createHash("sha256").update(so).digest("hex");
console.log(`sha256 ${sha256}`);
if (args.sha256 !== undefined && args.sha256 !== sha256) throw new Error("The program doesn't match --sha256.");
if (newAuthority && [program.publicKey, programData, LOADER, SystemProgram.programId].some((k) => k.equals(newAuthority))) {
  throw new Error(`${newAuthority.toBase58()} can never sign: refusing to hand the authority to it`);
}

// 1. Where, and whether it's free.
const genesis = await retry(() => conn.getGenesisHash());
if (genesis === MAINNET_GENESIS) {
  if (!args["i-know-this-is-mainnet"] || process.env.CONFIRM !== program.publicKey.toBase58()) {
    throw new Error(`Refusing mainnet. Add --i-know-this-is-mainnet and CONFIRM=${program.publicKey.toBase58()}`);
  }
  if (args.sha256 === undefined) throw new Error("Refusing mainnet without --sha256, the audited build's digest.");
} else {
  await checkNetwork(conn);
  if (args["i-know-this-is-mainnet"]) throw new Error("Expected mainnet, check the selected RPC.");
}
const features = await loaderFeatures(conn);
const defaultLen = features.resize ? so.length : Math.min(MAX_PROGRAM_BYTES, Math.ceil(so.length * 1.25));
const maxLen = args["max-len"] === undefined ? defaultLen : Number(args["max-len"]);
if (!Number.isInteger(maxLen) || maxLen < so.length || maxLen > MAX_PROGRAM_BYTES) {
  throw new Error(`--max-len must be at least the program's ${so.length} bytes and at most ${MAX_PROGRAM_BYTES}`);
}
console.log(`cluster genesis ${genesis}`);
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
// The loader refunds the buffer before paying for program data. Allow
// the payer to keep the minimum balance of a system account as well.
const peak = programRent + (dataRent > bufferRent ? dataRent : bufferRent) + fees + await rent(0);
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
// Named before anything is sent: a lost reply must not hide a funded buffer.
console.log(`buffer ${buffer.publicKey.toBase58()} (if this run stops, recover its SOL with scripts/upgrade.mjs --close-buffer and this address)`);
await sendOnce(() => send([
  SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey, lamports: Number(bufferRent), space: BUFFER_HEADER + so.length, programId: LOADER }),
  new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: false, isWritable: false }],
    data: u32(0), // InitializeBuffer
  }),
], [buffer]), async () => openBuffer(await conn.getAccountInfo(buffer.publicKey, "confirmed"), payer.publicKey, BUFFER_HEADER + so.length));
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
const sig = await sendOnce(() => send([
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
], [program]), async () => !!(await conn.getAccountInfo(program.publicKey, "confirmed"))?.executable);
console.log("deployed:", sig ?? "the reply was lost, and the chain shows the program");

// 5. The deployed bytes are the file's, and the payer is the authority.
async function check(authority) {
  const pd = await retry(() => conn.getAccountInfo(programData, "confirmed"));
  const prog = await retry(() => conn.getAccountInfo(program.publicKey, "confirmed"));
  if (!prog?.executable || !prog.owner.equals(LOADER) || prog.data.length !== PROGRAM_SIZE ||
      prog.data.readUInt32LE() !== 2 || !prog.data.subarray(4).equals(programData.toBuffer()) ||
      !pd?.owner.equals(LOADER) || pd.executable || pd.data.length < PROGRAMDATA_HEADER || pd.data.readUInt32LE() !== 3) {
    throw new Error("Unexpected program or loader data account.");
  }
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
  await sendOnce(() => send([new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      { pubkey: newAuthority, isSigner: false, isWritable: false },
    ],
    data: u32(4), // SetAuthority
  })]), async () => {
    const pd = await conn.getAccountInfo(programData, "confirmed");
    return pd.data[12] === 1 && newAuthority.toBuffer().equals(pd.data.subarray(13, 45));
  });
  await check(newAuthority);
}
console.log(`left: ${sol(await retry(() => conn.getBalance(payer.publicKey)))}`);
