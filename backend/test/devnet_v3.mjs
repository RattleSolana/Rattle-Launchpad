// Launchpad v3 end to end on devnet, with a test USDC-like token as the
// quote: creates the token and a platform config (once), launches a token
// with the creator's first buy in the same transaction, trades all four
// ways with a referrer, claims fees, buys out the sale, graduates into the
// pool, swaps, adds and removes liquidity, claims the locked liquidity's
// fees and the creator's vesting. After every trade the balances must move
// exactly as launchpad_v3.js (the model) says they will at that slot.
//
//   KEYPAIR=devnet-payer.json node test/devnet_v3.mjs
//
// Writes the token and config it made to devnet_v3.json.
// T22=1 makes the config launch Token-2022 tokens (the token-2022 branch's
// programs; test/local_v3.sh runs it both ways).

import { checkNetwork } from "../network.js";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const here = dirname(fileURLToPath(import.meta.url));
// STATE=<file>.json (in backend/) keeps another cluster's state apart (test/local_v3.sh).
const statePath = resolve(here, "..", process.env.STATE ?? "devnet_v3.json");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8"))));
const me = payer.publicKey;

async function retryingFetch(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 429 || i >= 6) return res;
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
}
const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", { commitment: "confirmed", fetch: retryingFetch });
await checkNetwork(conn);
const link = (sig) => (process.env.RPC ? sig : `https://explorer.solana.com/tx/${sig}?cluster=devnet`);
const links = [];

async function send(what, tx, ...extra) {
  const sig = await sendAndConfirmTransaction(conn, tx, [payer, ...extra], { commitment: "confirmed" });
  links.push([what, sig]);
  console.log(`✓ ${what}: ${link(sig)}`);
  return sig;
}

const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const start = await conn.getBalance(me);

// ----------------------------------------------------- the test quote token

if (!state.quoteMint) {
  const mint = Keypair.generate();
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: mint.publicKey, space: 82, programId: v3.TOKEN_PROGRAM_ID,
      lamports: await conn.getMinimumBalanceForRentExemption(82) }),
    new TransactionInstruction({ programId: v3.TOKEN_PROGRAM_ID, keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }],
      data: Buffer.concat([Buffer.from([20, 6]), me.toBuffer(), Buffer.from([0])]) }),
    v3.createAtaIx(me, me, mint.publicKey),
  );
  await send("create the test USDC token", tx, mint);
  state.quoteMint = mint.publicKey.toBase58();
}
const usdc = new PublicKey(state.quoteMint);
const mintTo = (amount) => new TransactionInstruction({ programId: v3.TOKEN_PROGRAM_ID, keys: [
  { pubkey: usdc, isSigner: false, isWritable: true },
  { pubkey: v3.ata(me, usdc), isSigner: false, isWritable: true },
  { pubkey: me, isSigner: true, isWritable: false },
], data: Buffer.concat([Buffer.from([7]), Buffer.from(new BigUint64Array([amount]).buffer)]) });
await send("mint 100,000 test USDC", new Transaction().add(mintTo(100_000_000_000n)));

// ------------------------------------------------------------- the config

/** A demo config: a 2,333 USDC raise over two segments, falling fees. */
export const DEMO = {
  tokenDecimals: 6n, totalSupply: 1_300_000_000_000_000n, vestAmount: 50_000_000_000_000n, vestCliff: 20n, vestDuration: 200n,
  migrationFeeBps: 200n, migrationCreatorBps: 5_000n, lpCreatorBps: 5_000n, poolFeeBps: 30n, metadataPolicy: 1n,
  feeMode: 1n, feeStartBps: 1_000n, feeEndBps: 100n, feePeriod: 150n, feeReductionBps: 0n,
  dynMaxBps: 200n, dynFactor: 5_000n, dynHalfLife: 50n, creatorShareBps: 3_000n, referralShareBps: 2_000n,
  segments: [[500_000_000_000_000n, 1_000_000_000n, 1_000_000_000_000_000n], [800_000_000_000_000n, 4_000_000_000n, 1_200_000_000_000_000n]],
  token2022: process.env.T22 === "1",
};
// The state's config, or the wallet's first unused id (another run may have used some).
let id = state.configId === undefined ? 1n : BigInt(state.configId);
if (state.configId === undefined) while (await conn.getAccountInfo(v3.configAddress(me, id))) id++;
const configKey = v3.configAddress(me, id);
if (!(await conn.getAccountInfo(configKey))) {
  await send("create the USDC config", new Transaction().add(v3.createConfigIx(me, id, usdc, me, me, DEMO)));
}
state.configId = Number(id);
state.config = configKey.toBase58();
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
const config = v3.decodeConfig((await conn.getAccountInfo(configKey)).data, configKey);
const preview = v3.previewConfig(DEMO);
if (config.threshold !== preview.threshold || config.poolTokens !== preview.poolTokens) throw new Error("the config differs from the preview");
if (config.token2022 !== DEMO.token2022) throw new Error(`the config's Token-2022 option is ${config.token2022}, not ${DEMO.token2022}`);
console.log(`  config ${configKey.toBase58()}: raises ${Number(config.threshold) / 1e6} USDC`);

// --------------------------------------------------------- launch + trade

const balances = async (l, referrer) => ({
  quote: await v3.fetchBalance(conn, me, usdc),
  base: await v3.fetchBalance(conn, me, l.mint, l.baseProgram),
  ref: referrer ? v3.tokenAmount((await conn.getAccountInfo(referrer))?.data) : 0n,
});
const readCurve = async (l) => v3.decodeCurve((await conn.getAccountInfo(l.curve)).data, l.curve);
const slotOf = async (sig) => BigInt((await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })).slot);

/** Sends a trade and checks it against the model at the slot it landed in. */
async function trade(what, l, kind, a, b, referrer) {
  const before = await readCurve(l);
  const bal = await balances(l, referrer);
  const sig = await send(what, v3.tradeTx(l, usdc, me, kind, a, b, referrer));
  const t = v3.quoteTrade(config, before, kind, a, b, await slotOf(sig), !!referrer);
  const after = await balances(l, referrer);
  const buy = kind <= v3.KIND.buyExactOut;
  const quoteMoved = buy ? bal.quote - after.quote : after.quote - bal.quote;
  const baseMoved = buy ? after.base - bal.base : bal.base - after.base;
  // Fees the trader pays themself as creator and platform stay in the vault; the referrer is someone else.
  if (t.error || quoteMoved !== (buy ? t.pays : t.gets) || baseMoved !== t.tokens || after.ref - bal.ref !== t.referral) {
    throw new Error(`${what}: model ${JSON.stringify(t, (_, v) => (typeof v === "bigint" ? String(v) : v))}, chain moved ${quoteMoved} quote, ${baseMoved} tokens`);
  }
  console.log(`  ${t.tokens} tokens for ${t.quote} quote, fee ${t.fee} at ${t.rate} bps (referral ${t.referral}): matches the model`);
  return t;
}

const meta = { name: `Rattle v3 ${Date.now() % 100000}`, symbol: "RV3", uri: "https://raw.githubusercontent.com/RattleSolana/Rattle-Launchpad/main/backend/test/token.json" };
const built = await v3.launchTx(conn, me, config, meta, { maxIn: 10_000_000n, minOut: 0n });
await send(`launch ${meta.name} with the creator's first buy`, built.tx, built.curve);
const l = { ...built.keys, config: configKey };
state.lastCurve = l.curve.toBase58();
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
let curve = await readCurve(l);
console.log(`  curve ${l.curve.toBase58()}, mint ${l.mint.toBase58()}, source commit ${v3.sourceCommit(curve)}`);
if (config.token2022) {
  // The mint is Token-2022's, its size the spec's, with the launch's metadata in it.
  const m = await conn.getAccountInfo(l.mint);
  const md = v3.decodeMintMetadata(m.data);
  const size = v3.token2022MintSize(meta.name, meta.symbol, meta.uri);
  if (!m.owner.equals(v3.TOKEN_2022_PROGRAM_ID) || m.data.length !== size || md?.name !== meta.name || md?.symbol !== meta.symbol || md?.uri !== meta.uri
    || !md.updateAuthority?.equals(me)) {
    throw new Error(`the Token-2022 mint isn't as specified: owner ${m.owner.toBase58()}, ${m.data.length} bytes (want ${size}), metadata ${JSON.stringify(md)}`);
  }
  console.log(`  a Token-2022 mint of ${size} bytes, its metadata in it: ${md.name} / ${md.symbol}, update authority the creator (policy 1)`);
}

const referrerOwner = Keypair.generate().publicKey;
const referrer = v3.ata(referrerOwner, usdc);
await send("create the referrer's USDC account", new Transaction().add(v3.createAtaIx(me, referrerOwner, usdc)));
await trade("buy exact in: 100 USDC, with a referrer", l, v3.KIND.buyExactIn, 100_000_000n, 0n, referrer);
await trade("buy exact out: 10,000,000 tokens", l, v3.KIND.buyExactOut, 10_000_000_000_000n, 10_000_000_000n, referrer);
const held = await v3.fetchBalance(conn, me, l.mint, l.baseProgram);
await trade("sell exact in: a third of the tokens", l, v3.KIND.sellExactIn, held / 3n, 0n, referrer);
await trade("sell exact out: 5 USDC", l, v3.KIND.sellExactOut, 5_000_000n, held, null);

curve = await readCurve(l);
await send("claim creator fees", v3.claimTx(l, usdc, me, false));
await send("claim platform fees", v3.claimTx(l, usdc, me, true));

// ---------------------------------------------------- sell-out, graduation

curve = await readCurve(l);
await trade("buy out the rest of the sale", l, v3.KIND.buyExactOut, config.saleAmount - curve.sold, 10_000_000_000n, null);
curve = await readCurve(l);
if (curve.state !== 1) throw new Error("not sold out");
await send("graduate into the pool", v3.graduateTx(l, config, me));
curve = await readCurve(l);
const pk = v3.poolKeys(l.mint);
let pool = v3.decodePool((await conn.getAccountInfo(pk.pool)).data, pk.pool);
const g = v3.graduation(config);
if (curve.state !== 2 || pool.quote !== g.poolQuote || pool.base !== g.poolTokens) throw new Error("graduation amounts");
console.log(`  pool ${pk.pool.toBase58()}: ${pool.quote} quote, ${pool.base} tokens, ${pool.shares} locked shares`);

// ------------------------------------------------------------------- pool

async function swap(what, side, amount) {
  pool = v3.decodePool((await conn.getAccountInfo(pk.pool)).data, pk.pool);
  const want = v3.quoteSwap(pool, side, amount);
  const [outMint, outProgram] = side === 0 ? [l.mint, l.baseProgram] : [usdc, v3.TOKEN_PROGRAM_ID];
  const before = await v3.fetchBalance(conn, me, outMint, outProgram);
  await send(what, v3.swapTx(l.mint, usdc, me, side, amount, want.out, false, l.baseProgram));
  const got = (await v3.fetchBalance(conn, me, outMint, outProgram)) - before;
  if (got !== want.out) throw new Error(`${what}: got ${got}, model ${want.out}`);
  console.log(`  got ${got}: matches the model`);
}
await swap("pool: buy with 50 USDC", 0, 50_000_000n);
await swap("pool: sell 1,000,000 tokens", 1, 1_000_000_000_000n);
await send("pool: add liquidity", v3.addLiquidityTx(l.mint, usdc, me, 20_000_000n, 1n << 60n, 1n, l.baseProgram));
const mine = v3.decodePosition((await conn.getAccountInfo(v3.positionAddress(pk.pool, me))).data);
await send("pool: remove half of it", v3.removeLiquidityTx(l.mint, usdc, me, mine.shares / 2n, 0n, 0n, l.baseProgram));
await send("pool: the creator's locked liquidity claims its fees", v3.poolClaimTx(l.mint, usdc, pk.creatorPosition, me));
await send("pool: the platform's locked liquidity claims its fees", v3.poolClaimTx(l.mint, usdc, pk.platformPosition, me));

// ---------------------------------------------------------------- vesting

for (;;) {
  const now = BigInt(await conn.getSlot("confirmed"));
  curve = await readCurve(l);
  if (v3.vested(config, curve, now) > 0n) break;
  await new Promise((r) => setTimeout(r, 2_000));
}
const vestBefore = await v3.fetchBalance(conn, me, l.mint, l.baseProgram);
await send("claim vested tokens", v3.vestTx(l, me));
console.log(`  vested ${(await v3.fetchBalance(conn, me, l.mint, l.baseProgram)) - vestBefore} tokens so far of ${config.vestAmount}`);

const end = await conn.getBalance(me);
console.log(`\nok: every step matched the model. Spent ${(start - end) / 1e9} SOL; ${end / 1e9} SOL left.`);
state.lastRun = links.map(([what, sig]) => ({ what, tx: sig }));
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
