// Upgrades a deployed program in place with the upgradeable BPF loader
// (loader-v3): writes the new bytes to a buffer, extends the program's data
// account if the new program is bigger, then upgrades. The program keeps its
// address; the buffer's rent comes back to the payer.
//
//   KEYPAIR=payer.json node scripts/upgrade.mjs <program-id> <program.so> [--execute]
//   KEYPAIR=payer.json node scripts/upgrade.mjs --close-buffer <address> [--execute]
//
// The payer must be the program's upgrade authority. Devnet and local
// validators only. If a run stops halfway, inspect its buffer address
// before closing that specific buffer. Both commands are dry by default.

import { checkNetwork } from "../network.js";
import { BUFFER_HEADER, CHUNK, loaderFeatures, planUpgrade, PROGRAMDATA_HEADER } from "../loader.js";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, sendAndConfirmTransaction,
} from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const { values, positionals, tokens } = parseArgs({
  options: { "close-buffer": { type: "string" }, execute: { type: "boolean" } },
  allowPositionals: true, tokens: true,
});
const [programArg, soPath] = positionals;
const close = values["close-buffer"];
const dry = !values.execute || process.env.DRY_RUN === "1";
if (tokens.length !== positionals.length + Object.keys(values).length ||
    positionals.length !== (close === undefined ? 2 : 0) || !process.env.KEYPAIR) {
  console.error("usage: KEYPAIR=payer.json node scripts/upgrade.mjs (<program-id> <program.so> | --close-buffer <address>) [--execute]");
  process.exit(2);
}
const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
const network = await checkNetwork(conn);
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

if (close !== undefined) {
  const pubkey = new PublicKey(close);
  const account = await retry(() => conn.getAccountInfo(pubkey, "confirmed"));
  if (!account?.owner.equals(LOADER) || account.executable || account.data.length < BUFFER_HEADER ||
      account.data.readUInt32LE(0) !== 1 || account.data[4] !== 1 ||
      !payer.publicKey.toBuffer().equals(account.data.subarray(5, BUFFER_HEADER))) {
    throw new Error("Expected an open loader buffer belonging to this signer.");
  }
  console.log(`buffer ${pubkey.toBase58()}, ${account.lamports} lamports`);
  if (!dry) {
    const signature = await send([new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ],
      data: u32(5), // Close
    })]);
    if (await retry(() => conn.getAccountInfo(pubkey, "confirmed"))) throw new Error("Buffer still open after close.");
    console.log("closed buffer", pubkey.toBase58(), signature);
  } else console.log("DRY_RUN: nothing sent");
  process.exit(0);
}

const program = new PublicKey(programArg);
const so = readFileSync(soPath);
if (so.length < 64 || so.readUInt32LE() !== 0x464c457f) throw new Error("Expected an ELF program.");
const [programData] = PublicKey.findProgramAddressSync([program.toBytes()], LOADER);

// Check the upgrade authority before spending anything.
const pd = await retry(() => conn.getAccountInfo(programData));
if (!pd?.owner.equals(LOADER) || pd.data.length <= PROGRAMDATA_HEADER || pd.data.readUInt32LE(0) !== 3) {
  throw new Error(`no valid program data account for ${program.toBase58()}`);
}
if (pd.data[12] !== 1 || !new PublicKey(pd.data.subarray(13, 45)).equals(payer.publicKey)) {
  throw new Error("the payer is not this program's upgrade authority");
}
const room = pd.data.length - PROGRAMDATA_HEADER;
const plan = await planUpgrade({
  features: await retry(() => loaderFeatures(conn)), size: so.length, room, currentRent: BigInt(pd.lamports),
  rent: async (n) => BigInt(await retry(() => conn.getMinimumBalanceForRentExemption(n))),
});
if (BigInt(await retry(() => conn.getBalance(payer.publicKey))) < plan.upfront) {
  throw new Error("Insufficient funds for the buffer, rent and transaction fees.");
}
console.log(`program ${program.toBase58()}: ${room} bytes of room, new program ${so.length} bytes`);

console.log(`required up front ${plan.upfront} lamports, net cost ${plan.net} lamports`);
if (dry) {
  console.log("DRY_RUN: nothing sent");
  process.exit(0);
}

// 1. The buffer.
const buffer = Keypair.generate();
const size = BUFFER_HEADER + so.length;
await send([
  SystemProgram.createAccount({
    fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey,
    lamports: Number(plan.buffer), space: size, programId: LOADER,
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
  if (network === "devnet") await sleep(600);
}
console.log();

// 3. Room for a bigger program.
if (plan.extend) {
  const { extend } = plan;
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
console.log(network === "local" ? `upgraded locally: ${sig}` : `upgraded: https://explorer.solana.com/tx/${sig}?cluster=devnet`);

// 5. The deployed bytes are the file's.
const after = await retry(() => conn.getAccountInfo(programData, "confirmed"));
if (after?.data.length !== PROGRAMDATA_HEADER + plan.capacity || after.data[12] !== 1 ||
    !new PublicKey(after.data.subarray(13, 45)).equals(payer.publicKey)) {
  throw new Error("Unexpected program data capacity or authority following upgrade.");
}
const deployed = after.data.subarray(PROGRAMDATA_HEADER, PROGRAMDATA_HEADER + so.length);
const rest = after.data.subarray(PROGRAMDATA_HEADER + so.length);
if (!deployed.equals(so) || rest.some((b) => b !== 0)) throw new Error("the deployed bytes don't match the file");
console.log(`deployed bytes match the input (${so.length} bytes)`);
