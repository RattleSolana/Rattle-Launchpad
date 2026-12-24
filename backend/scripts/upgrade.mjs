// Upgrades a deployed program in place with the upgradeable BPF loader
// (loader-v3): writes the new bytes to a buffer, extends the program's data
// account if the new program is bigger, then upgrades. The program keeps its
// address; the buffer's rent comes back to the payer.
//
//   KEYPAIR=payer.keypair.json node scripts/upgrade.mjs <program-id> <program.so> [--sha256 <hex>] [--execute]
//   KEYPAIR=payer.keypair.json node scripts/upgrade.mjs --close-buffer <address> [--execute]
//
// The payer must be the program's upgrade authority. Upgrades run on devnet
// and local validators only. --close-buffer also runs on mainnet, to recover
// a first deploy that stopped, with --i-know-this-is-mainnet and
// CONFIRM=<the buffer's address>. If a run stops halfway, inspect its buffer address
// before closing that specific buffer. Both commands are dry by default.

import { checkNetwork, MAINNET_GENESIS } from "../network.js";
import { loadKeypair } from "../keypair.js";
import { BUFFER_HEADER, CHUNK, loaderFeatures, openBuffer, planUpgrade, PROGRAMDATA_HEADER, sendOnce } from "../loader.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, sendAndConfirmTransaction,
} from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const { values, positionals, tokens } = parseArgs({
  options: { "close-buffer": { type: "string" }, execute: { type: "boolean" },
    sha256: { type: "string" }, "i-know-this-is-mainnet": { type: "boolean" } },
  allowPositionals: true, tokens: true,
});
const [programArg, soPath] = positionals;
const close = values["close-buffer"];
const dry = !values.execute || process.env.DRY_RUN === "1";
if (tokens.length !== positionals.length + Object.keys(values).length ||
    positionals.length !== (close === undefined ? 2 : 0) || !process.env.KEYPAIR) {
  console.error("usage: KEYPAIR=payer.keypair.json node scripts/upgrade.mjs (<program-id> <program.so> [--sha256 <hex>] | --close-buffer <address>) [--execute]");
  process.exit(2);
}
const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
const mainnet = values["i-know-this-is-mainnet"] === true;
if (mainnet) {
  if (close === undefined) throw new Error("Only --close-buffer runs on mainnet. Upgrades there go through the multisig.");
  if (await conn.getGenesisHash() !== MAINNET_GENESIS) throw new Error("Expected mainnet, check the selected RPC.");
  if (process.env.CONFIRM !== close) throw new Error("Refusing mainnet. Set CONFIRM to the buffer's address.");
}
const network = mainnet ? "mainnet" : await checkNetwork(conn);
const payer = loadKeypair(process.env.KEYPAIR);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Runs `f`, retrying with backoff while the RPC rate-limits, and when the
 * connection drops if `again` says that repeating `f` does no harm. */
async function retry(f, again = false) {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 20 || !(again ? /429|Too many|rate|fetch failed|ECONN|socket|expired|block height exceeded/i : /429|Too many|rate/i).test(String(e?.message ?? e))) throw e;
      await sleep(2000 * 2 ** Math.min(i, 4));
    }
  }
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

const send = (ixs, signers = [], again = false) =>
  retry(() => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer, ...signers]), again);

if (close !== undefined) {
  const pubkey = new PublicKey(close);
  const account = await retry(() => conn.getAccountInfo(pubkey, "confirmed"));
  if (!openBuffer(account, payer.publicKey)) {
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
const sha256 = createHash("sha256").update(so).digest("hex");
console.log(`sha256 ${sha256}`);
if (values.sha256 !== undefined && values.sha256 !== sha256) throw new Error("The program doesn't match --sha256.");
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
// Named before anything is sent: a lost reply must not hide a funded buffer.
console.log(`buffer ${buffer.publicKey.toBase58()} (if this run stops, recover its SOL with --close-buffer and this address)`);
await sendOnce(() => send([
  SystemProgram.createAccount({
    fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey,
    lamports: Number(plan.buffer), space: size, programId: LOADER,
  }),
  new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: false, isWritable: false }],
    data: u32(0), // InitializeBuffer
  }),
], [buffer]), async () => openBuffer(await conn.getAccountInfo(buffer.publicKey, "confirmed"), payer.publicKey, size));

// 2. Its bytes, a chunk per transaction.
for (let at = 0; at < so.length; at += CHUNK) {
  const bytes = so.subarray(at, at + CHUNK);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(bytes.length));
  await send([new TransactionInstruction({
    programId: LOADER,
    keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: true, isWritable: false }],
    data: Buffer.concat([u32(1), u32(at), len, bytes]), // Write { offset, bytes }
  })], [], true);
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
const sig = await sendOnce(() => send([new TransactionInstruction({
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
})]), async () => {
  // The upgrade empties its buffer. Step 5 still checks the bytes.
  const [data, left] = await conn.getMultipleAccountsInfo([programData, buffer.publicKey], "confirmed");
  return !left?.lamports && data.data.subarray(PROGRAMDATA_HEADER, PROGRAMDATA_HEADER + so.length).equals(so);
});
if (sig === null) console.log("upgraded: the reply was lost, and the chain shows the new bytes");
else console.log(network === "local" ? `upgraded locally: ${sig}` : `upgraded: https://explorer.solana.com/tx/${sig}?cluster=devnet`);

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
