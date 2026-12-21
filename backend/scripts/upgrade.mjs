// Upgrades a deployed program in place with the upgradeable BPF loader
// (loader-v3): writes the new bytes to a buffer, extends the program's data
// account if the new program is bigger, then upgrades. The program keeps its
// address; the buffer's rent comes back to the payer.
//
//   KEYPAIR=payer.json node scripts/upgrade.mjs <program-id> <program.so>
//   KEYPAIR=payer.json node scripts/upgrade.mjs --close-buffers
//
// The payer must be the program's upgrade authority. Devnet only. Calls are
// retried when the public RPC rate-limits; if a run still stops halfway, its
// buffer holds SOL until `--close-buffers` closes it.

import { checkNetwork } from "../network.js";
import { readFileSync } from "node:fs";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, sendAndConfirmTransaction,
} from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const BUFFER_HEADER = 37; // tag, Option<authority>
const PROGRAMDATA_HEADER = 45; // tag, slot, Option<authority>
const CHUNK = 900;

const [programArg, soPath] = process.argv.slice(2);
if (!programArg || (!soPath && programArg !== "--close-buffers") || !process.env.KEYPAIR) {
  console.error("usage: KEYPAIR=payer.json node scripts/upgrade.mjs <program-id> <program.so>");
  process.exit(2);
}
const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
await checkNetwork(conn);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8"))));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Runs `f`, retrying with backoff while the RPC rate-limits. */
async function retry(f) {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 20 || !/429|Too many|rate/i.test(String(e?.message ?? e))) throw e;
      await sleep(2000 * 2 ** Math.min(i, 4));
    }
  }
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

const send = (ixs, signers = []) => retry(() => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer, ...signers]));

if (programArg === "--close-buffers") {
  // Buffers (tag 1) whose authority (bytes 5..37) is the payer.
  const buffers = await retry(() => conn.getProgramAccounts(LOADER, {
    filters: [{ memcmp: { offset: 0, bytes: "2UzHM" } }, { memcmp: { offset: 5, bytes: payer.publicKey.toBase58() } }],
    dataSlice: { offset: 0, length: 0 },
  }));
  for (const { pubkey, account } of buffers) {
    await send([new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ],
      data: u32(5), // Close
    })]);
    console.log(`closed buffer ${pubkey.toBase58()}, ${account.lamports / 1e9} SOL back`);
  }
  console.log(`${buffers.length} buffer(s) closed`);
  process.exit(0);
}

const program = new PublicKey(programArg);
const so = readFileSync(soPath);
const [programData] = PublicKey.findProgramAddressSync([program.toBytes()], LOADER);

// Check the upgrade authority before spending anything.
const pd = await retry(() => conn.getAccountInfo(programData));
if (!pd) throw new Error(`no program data account for ${program.toBase58()}`);
if (pd.data[12] !== 1 || !new PublicKey(pd.data.subarray(13, 45)).equals(payer.publicKey)) {
  throw new Error("the payer is not this program's upgrade authority");
}
const room = pd.data.length - PROGRAMDATA_HEADER;
console.log(`program ${program.toBase58()}: ${room} bytes of room, new program ${so.length} bytes`);

// 1. The buffer.
const buffer = Keypair.generate();
const size = BUFFER_HEADER + so.length;
await send([
  SystemProgram.createAccount({
    fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey,
    lamports: await retry(() => conn.getMinimumBalanceForRentExemption(size)), space: size, programId: LOADER,
  }),
  new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: false, isWritable: false }],
    data: u32(0), // InitializeBuffer
  }),
], [buffer]);
console.log("buffer", buffer.publicKey.toBase58());

// 2. Its bytes, a chunk per transaction.
for (let at = 0; at < so.length; at += CHUNK) {
  const bytes = so.subarray(at, at + CHUNK);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(bytes.length));
  await send([new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: true, isWritable: false }],
    data: Buffer.concat([u32(1), u32(at), len, bytes]), // Write { offset, bytes }
  })]);
  process.stdout.write(`\rwrote ${Math.min(at + CHUNK, so.length)} / ${so.length}`);
  await sleep(600);
}
console.log();

// 3. Room for a bigger program.
if (so.length > room) {
  // The loader extends by at least 10 KiB at a time.
  const extend = Math.max(so.length - room, 10240);
  await send([new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    ],
    data: Buffer.concat([u32(6), u32(extend)]), // ExtendProgram
  })]);
  console.log(`extended by ${extend} bytes`);
  await sleep(2000); // an upgrade can't land in the slot of the extension
}

// 4. The upgrade; the buffer's lamports go back to the payer.
const sig = await send([new TransactionInstruction({
  programId: LOADER,
  keys: [
    { pubkey: programData, isSigner: false, isWritable: true },
    { pubkey: program, isSigner: false, isWritable: true },
    { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
    { pubkey: payer.publicKey, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: payer.publicKey, isSigner: true, isWritable: false },
  ],
  data: u32(3), // Upgrade
})]);
console.log(`upgraded: https://explorer.solana.com/tx/${sig}?cluster=devnet`);

// 5. The deployed bytes are the file's.
const after = await retry(() => conn.getAccountInfo(programData, "confirmed"));
const deployed = after.data.subarray(PROGRAMDATA_HEADER, PROGRAMDATA_HEADER + so.length);
const rest = after.data.subarray(PROGRAMDATA_HEADER + so.length);
if (!deployed.equals(so) || rest.some((b) => b !== 0)) throw new Error("the deployed bytes don't match the file");
console.log(`deployed bytes match ${soPath} (${so.length} bytes)`);
