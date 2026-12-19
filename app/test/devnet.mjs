// Runs the token launchpad's transactions on devnet with local keypairs:
// creates the config if it's missing, launches two tokens, buys, sells, moves
// tokens between wallets with SPL Token, and claims both fee balances,
// checking each step against the page's quotes and the token accounts.
//
//   KEYPAIR=payer.json CONFIG_KEYPAIR=config.json npm run devnet

import { readFileSync } from "node:fs";
import { Connection, Keypair, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { Buffer } from "buffer";
import * as lp from "../launchpad.js";

const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", "confirmed");
const load = (path) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const payer = load(process.env.KEYPAIR);
const send = async ({ tx, signers }, extra = []) => sendAndConfirmTransaction(conn, tx, [payer, ...extra, ...signers]);
const assert = (ok, what) => { if (!ok) { console.error("FAILED:", what); process.exit(1); } };
const link = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const books = (c) => BigInt(c.lamports) === c.baseLamports + c.realSol + c.creatorFees + c.platformFees;

let config = await lp.fetchConfig(conn);
if (!config) {
  const configKp = load(process.env.CONFIG_KEYPAIR);
  assert(configKp.publicKey.equals(lp.CONFIG), "the config keypair matches launchpad.js");
  console.log("config", link(await send(await lp.initConfigTx(conn, payer.publicKey, 30n, 200n, payer.publicKey, configKp))));
  config = await lp.fetchConfig(conn);
}
assert(config.recipient.equals(payer.publicKey), "this keypair is the fee recipient");
console.log(`config: platform ${config.platformBps} bps, creator cap ${config.maxCreatorBps} bps`);

// A launch with no anti-sniper fee, for exact checks.
const name = process.argv[2] ?? "Rattle";
const launch = await lp.launchTx(conn, payer.publicKey, name, { sniperBps: 0n, sniperSlots: 0n });
console.log("launch", name, link(await send(launch)));
let c = await lp.fetchCurve(conn, launch.curve);
assert(c && c.name === name && c.creatorBps === 70n && c.platformBps === 30n, "the curve records its terms");
assert(c.mint.equals(launch.mint), "the curve records its mint");
const mintInfo = await conn.getAccountInfo(launch.mint);
assert(mintInfo.owner.equals(lp.TOKEN_PROGRAM_ID) && mintInfo.data[44] === 6, "the mint is an SPL mint with 6 decimals");
assert(Buffer.from(mintInfo.data.slice(4, 36)).equals(lp.authorityOf(launch.curve).toBuffer()), "the mint authority is the curve's program address");
console.log("curve", launch.curve.toBase58());
console.log("mint ", launch.mint.toBase58(), `https://explorer.solana.com/address/${launch.mint.toBase58()}?cluster=devnet`);

const solIn = 500_000_000n;
const q = lp.quoteBuy(c, solIn, 0n);
console.log("buy 0.5 SOL", link(await send(lp.buyTx(payer.publicKey, launch.curve, solIn, q.tokensOut))));
let held = await lp.tokenBalance(conn, launch.curve, payer.publicKey);
assert(held === q.tokensOut, `bought ${q.tokensOut} tokens (token account holds ${held})`);
assert(await lp.tokenSupply(conn, launch.curve) === q.tokensOut, "the mint's supply is what was bought");
c = await lp.fetchCurve(conn, launch.curve);
assert(c.creatorFees === lp.bpsDown(solIn, 70n) && c.platformFees === lp.bpsUp(solIn, 100n) - lp.bpsDown(solIn, 70n), "the fee splits 0.7% / 0.3%");
assert(books(c), "the books balance");
console.log(`  ${Number(q.tokensOut) / 1e6} tokens; fees: creator ${Number(c.creatorFees) / 1e9} SOL, platform ${Number(c.platformFees) / 1e9} SOL`);

// The tokens are ordinary SPL tokens: send a quarter to a fresh wallet with
// SPL Token itself, and have that wallet sell them back.
const friend = Keypair.generate();
const quarter = held / 4n;
const data = Buffer.alloc(9);
data[0] = 3; // Transfer
data.writeBigUInt64LE(quarter, 1);
const move = new Transaction().add(
  SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: friend.publicKey, lamports: 20_000_000 }),
  lp.createTokenAccountIx(payer.publicKey, friend.publicKey, launch.mint),
  new TransactionInstruction({
    programId: lp.TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: lp.tokenAccountOf(payer.publicKey, launch.mint), isSigner: false, isWritable: true },
      { pubkey: lp.tokenAccountOf(friend.publicKey, launch.mint), isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
    data,
  }),
);
console.log("SPL transfer of a quarter to a new wallet", link(await sendAndConfirmTransaction(conn, move, [payer])));
assert(await lp.tokenBalance(conn, launch.curve, friend.publicKey) === quarter, "the friend holds a quarter");
c = await lp.fetchCurve(conn, launch.curve);
const fq = lp.quoteSell(c, quarter, 0n);
const friendSell = lp.sellTx(friend.publicKey, launch.curve, quarter, fq.solOut);
friendSell.tx.feePayer = friend.publicKey;
const fbefore = await conn.getBalance(friend.publicKey);
console.log("the new wallet sells its quarter", link(await sendAndConfirmTransaction(conn, friendSell.tx, [friend])));
assert(BigInt(await conn.getBalance(friend.publicKey) - fbefore) === fq.solOut - 5000n, "the new wallet got the quoted SOL");
assert(await lp.tokenBalance(conn, launch.curve, friend.publicKey) === 0n, "its tokens were burned");

held = await lp.tokenBalance(conn, launch.curve, payer.publicKey);
const half = held / 2n;
c = await lp.fetchCurve(conn, launch.curve);
const s = lp.quoteSell(c, half, 0n);
const before = await conn.getBalance(payer.publicKey);
console.log("sell half", link(await send(lp.sellTx(payer.publicKey, launch.curve, half, s.solOut))));
const after = await conn.getBalance(payer.publicKey);
assert(BigInt(after - before) === s.solOut - 5000n, `sold for ${s.solOut} lamports (got ${after - before + 5000})`);
assert(await lp.tokenBalance(conn, launch.curve, payer.publicKey) === held - half, "the sold tokens were burned");
c = await lp.fetchCurve(conn, launch.curve);
assert(books(c), "the books balance");
assert(await lp.tokenSupply(conn, launch.curve) === c.forSale - c.realTokens, "the mint's supply equals the tokens sold");

console.log("claim creator fees", link(await send(lp.claimCreatorFeesTx(payer.publicKey, launch.curve))));
console.log("claim platform fees", link(await send(lp.claimPlatformFeesTx(payer.publicKey, launch.curve))));
c = await lp.fetchCurve(conn, launch.curve);
assert(c.creatorFees === 0n && c.platformFees === 0n && books(c), "both fee balances claimed");

// A launch with the anti-sniper fee: an early buy pays more than 1%.
const guarded = await lp.launchTx(conn, payer.publicKey, `${name} guarded`.slice(0, 32), { sniperBps: 2000n, sniperSlots: 150n });
console.log("launch with anti-sniper fee", link(await send(guarded)));
console.log("early buy 0.1 SOL", link(await send(lp.buyTx(payer.publicKey, guarded.curve, 100_000_000n, 1n))));
const g = await lp.fetchCurve(conn, guarded.curve);
const paid = g.creatorFees + g.platformFees;
console.log(`  fees paid: ${Number(paid) / 1e9} SOL (${Number(paid * 10_000n / 100_000_000n) / 100}%), of which creator ${Number(g.creatorFees) / 1e9}`);
assert(paid > lp.bpsUp(100_000_000n, 100n) && g.creatorFees === lp.bpsDown(100_000_000n, 70n) && books(g), "the anti-sniper fee goes to the platform");
console.log("ok");
