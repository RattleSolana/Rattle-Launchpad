// Launchpad v3 end to end on devnet with native SOL as the quote: creates a
// platform config quoted in wrapped SOL (once), launches with the creator's
// first buy, trades all four ways with a referrer, claims fees, buys out the
// sale, graduates into the pool, swaps, adds and removes liquidity, and
// claims the locked liquidity's fees. The wallet only ever holds SOL: every
// transaction wraps what it spends and unwraps what it gets.
//
// After every trade the curve's reserve, the base tokens and the quote
// vault must move exactly as launchpad_v3.js (the model) says. (The wallet's
// own SOL also pays network fees and rent, so the vault is what's checked.)
// The raise is tiny, under 0.02 SOL, to spend little devnet SOL.
//
//   KEYPAIR=devnet-payer.json node test/devnet_v3_sol.mjs --execute
//
// Writes the config and the run's transactions to devnet_v3_sol.json.

import { checkTestNetwork } from "../network.js";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Connection, Keypair, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const here = dirname(fileURLToPath(import.meta.url));
const statePath = join(here, "..", "devnet_v3_sol.json");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8"))));
const me = payer.publicKey;
const SOL = v3.NATIVE_MINT;

async function retryingFetch(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 429 || i >= 6) return res;
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
}
const conn = new Connection(process.env.RPC ?? "https://api.devnet.solana.com", { commitment: "confirmed", fetch: retryingFetch });
await checkTestNetwork(conn);
const link = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const links = [];

async function send(what, tx, ...extra) {
  const sig = await sendAndConfirmTransaction(conn, tx, [payer, ...extra], { commitment: "confirmed" });
  links.push([what, sig]);
  console.log(`✓ ${what}: ${link(sig)}`);
  return sig;
}

const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const start = await conn.getBalance(me);
if (start < 300_000_000) throw new Error(`only ${start / 1e9} SOL: not running`);

// ------------------------------------------------------------- the config

/** A SOL config: an 0.0187 SOL raise over two segments, fees falling exponentially. */
export const SOL_DEMO = {
  tokenDecimals: 6n, totalSupply: 1_300_000_000_000_000n, vestAmount: 50_000_000_000_000n, vestCliff: 20n, vestDuration: 200n,
  migrationFeeBps: 200n, migrationCreatorBps: 5_000n, lpCreatorBps: 5_000n, poolFeeBps: 30n, metadataPolicy: 1n,
  feeMode: 2n, feeStartBps: 1_000n, feeEndBps: 100n, feePeriod: 10n, feeReductionBps: 2_000n,
  dynMaxBps: 200n, dynFactor: 5_000n, dynHalfLife: 50n, creatorShareBps: 3_000n, referralShareBps: 2_000n,
  segments: [[500_000_000_000_000n, 8_000_000n, 1_000_000_000_000_000n], [800_000_000_000_000n, 32_000_000n, 1_200_000_000_000_000n]],
};
const id = BigInt(state.configId ?? Date.now());
const configKey = v3.configAddress(me, id);
if (!(await conn.getAccountInfo(configKey))) {
  await send("create the SOL config", new Transaction().add(v3.createConfigIx(me, id, SOL, me, me, SOL_DEMO)));
}
state.configId = Number(id);
state.config = configKey.toBase58();
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
const config = v3.decodeConfig((await conn.getAccountInfo(configKey)).data, configKey);
const preview = v3.previewConfig(SOL_DEMO);
if (!config.quoteMint.equals(SOL)) throw new Error("the config isn't quoted in SOL");
if (config.threshold !== preview.threshold || config.poolTokens !== preview.poolTokens) throw new Error("the config differs from the preview");
console.log(`  config ${configKey.toBase58()}: raises ${Number(config.threshold) / 1e9} SOL`);

// --------------------------------------------------------- launch + trade

const readCurve = async (l) => v3.decodeCurve((await conn.getAccountInfo(l.curve)).data, l.curve);
const vault = async (k) => v3.tokenAmount((await conn.getAccountInfo(k))?.data);
const slotOf = async (sig) => BigInt((await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })).slot);

async function noWrappedSol(what) {
  const left = await conn.getAccountInfo(v3.ata(me, SOL));
  if (left) throw new Error(`${what}: a wrapped-SOL account was left open`);
}

/** Sends a trade and checks the curve, the vault and the tokens against the model at its slot. */
async function trade(what, l, kind, a, b, referrer) {
  const before = await readCurve(l);
  const vq = await vault(l.quoteVault);
  const base = await v3.fetchBalance(conn, me, l.mint);
  const ref = referrer ? await vault(referrer) : 0n;
  const sig = await send(what, v3.tradeTx(l, SOL, me, kind, a, b, referrer));
  const t = v3.quoteTrade(config, before, kind, a, b, await slotOf(sig), !!referrer);
  const after = await readCurve(l);
  const buy = kind <= v3.KIND.buyExactOut;
  const vaultMoved = (await vault(l.quoteVault)) - vq;
  const baseMoved = (await v3.fetchBalance(conn, me, l.mint)) - base;
  const refMoved = referrer ? (await vault(referrer)) - ref : 0n;
  const want = {
    reserve: buy ? t.quote : -t.quote,
    vault: buy ? t.pays - t.referral : -(t.gets + t.referral),
    base: buy ? t.tokens : -t.tokens,
  };
  if (t.error || after.reserve - before.reserve !== want.reserve || vaultMoved !== want.vault || baseMoved !== want.base || refMoved !== t.referral) {
    throw new Error(`${what}: model ${JSON.stringify(t, (_, v) => (typeof v === "bigint" ? String(v) : v))}, chain: reserve ${after.reserve - before.reserve}, vault ${vaultMoved}, tokens ${baseMoved}, referral ${refMoved}`);
  }
  await noWrappedSol(what);
  console.log(`  ${t.tokens} tokens for ${t.quote} lamports, fee ${t.fee} at ${t.rate} bps (referral ${t.referral}): matches the model`);
  return t;
}

const meta = { name: `Rattle SOL ${Date.now() % 100000}`, symbol: "RSOL", uri: "https://raw.githubusercontent.com/RattleSolana/Rattle-Launchpad/main/backend/test/token.json" };
const built = await v3.launchTx(conn, me, config, meta, { maxIn: 1_000_000n, minOut: 0n });
await send(`launch ${meta.name} with the creator's first buy of 0.001 SOL`, built.tx, built.curve);
await noWrappedSol("launch");
const l = { ...built.keys, config: configKey };
state.lastCurve = l.curve.toBase58();
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
let curve = await readCurve(l);
if (curve.reserve === 0n) throw new Error("the first buy didn't land");
console.log(`  curve ${l.curve.toBase58()}, mint ${l.mint.toBase58()}, source commit ${v3.sourceCommit(curve)}`);

// The referrer gets wrapped SOL: they need a wrapped-SOL account.
const referrerOwner = Keypair.generate().publicKey;
const referrer = v3.ata(referrerOwner, SOL);
await send("create the referrer's wrapped-SOL account", new Transaction().add(v3.createAtaIx(me, referrerOwner, SOL)));
await trade("buy exact in: 0.003 SOL, with a referrer", l, v3.KIND.buyExactIn, 3_000_000n, 0n, referrer);
await trade("buy exact out: 20,000,000 tokens", l, v3.KIND.buyExactOut, 20_000_000_000_000n, 10_000_000n, referrer);
const held = await v3.fetchBalance(conn, me, l.mint);
await trade("sell exact in: a third of the tokens", l, v3.KIND.sellExactIn, held / 3n, 0n, referrer);
await trade("sell exact out: 0.0005 SOL", l, v3.KIND.sellExactOut, 500_000n, held, null);

for (const [what, platform] of [["claim creator fees", false], ["claim platform fees", true]]) {
  const sol = await conn.getBalance(me);
  curve = await readCurve(l);
  const owed = platform ? curve.platformFees : curve.creatorFees;
  const sig = await send(what, v3.claimTx(l, SOL, me, platform));
  const fee = BigInt((await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })).meta.fee);
  // The claim lands in a fresh wrapped account that's closed again: its rent comes back, so the wallet gains exactly the fees.
  const gained = BigInt(await conn.getBalance(me)) - BigInt(sol) + fee;
  if (gained !== owed) throw new Error(`${what}: gained ${gained} lamports, owed ${owed}`);
  await noWrappedSol(what);
  console.log(`  ${owed} lamports to the wallet, unwrapped`);
}

// ---------------------------------------------------- sell-out, graduation

curve = await readCurve(l);
await trade("buy out the rest of the sale", l, v3.KIND.buyExactOut, config.saleAmount - curve.sold, 100_000_000n, null);
curve = await readCurve(l);
if (curve.state !== 1) throw new Error("not sold out");
await send("graduate into the pool", v3.graduateTx(l, config, me));
curve = await readCurve(l);
const pk = v3.poolKeys(l.mint);
let pool = v3.decodePool((await conn.getAccountInfo(pk.pool)).data, pk.pool);
const g = v3.graduation(config);
if (curve.state !== 2 || pool.quote !== g.poolQuote || pool.base !== g.poolTokens) throw new Error("graduation amounts");
if ((await vault(pk.quoteVault)) !== pool.quote) throw new Error("the pool's wrapped-SOL vault doesn't hold its reserve");
console.log(`  pool ${pk.pool.toBase58()}: ${pool.quote} lamports, ${pool.base} tokens, ${pool.shares} locked shares`);

// ------------------------------------------------------------------- pool

async function swap(what, side, amount) {
  pool = v3.decodePool((await conn.getAccountInfo(pk.pool)).data, pk.pool);
  const want = v3.quoteSwap(pool, side, amount);
  const qv = await vault(pk.quoteVault);
  const base = await v3.fetchBalance(conn, me, l.mint);
  await send(what, v3.swapTx(l.mint, SOL, me, side, amount, want.out));
  const quoteIn = (await vault(pk.quoteVault)) - qv;
  const baseOut = (await v3.fetchBalance(conn, me, l.mint)) - base;
  const ok = side === 0 ? quoteIn === amount && baseOut === want.out : quoteIn === -want.out && baseOut === -amount;
  if (!ok) throw new Error(`${what}: vault ${quoteIn}, tokens ${baseOut}, model ${want.out}`);
  await noWrappedSol(what);
  console.log(`  out ${want.out}: matches the model`);
}
await swap("pool: buy with 0.002 SOL", 0, 2_000_000n);
await swap("pool: sell 1,000,000 tokens", 1, 1_000_000_000_000n);
await send("pool: add liquidity, 0.001 SOL", v3.addLiquidityTx(l.mint, SOL, me, 1_000_000n, 1n << 60n, 1n));
await noWrappedSol("add liquidity");
const mine = v3.decodePosition((await conn.getAccountInfo(v3.positionAddress(pk.pool, me))).data);
await send("pool: remove half of it", v3.removeLiquidityTx(l.mint, SOL, me, mine.shares / 2n, 0n, 0n));
await noWrappedSol("remove liquidity");
await send("pool: the creator's locked liquidity claims its fees", v3.poolClaimTx(l.mint, SOL, pk.creatorPosition, me));
await send("pool: the platform's locked liquidity claims its fees", v3.poolClaimTx(l.mint, SOL, pk.platformPosition, me));
await noWrappedSol("pool claims");

const end = await conn.getBalance(me);
console.log(`\nok: every step matched the model, in SOL. Spent ${(start - end) / 1e9} SOL; ${end / 1e9} SOL left.`);
state.lastRun = links.map(([what, sig]) => ({ what, tx: sig }));
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
