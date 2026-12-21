// Launchpad v3 on devnet with fees in both tokens: a config with BASE_FEES
// (buys pay their fee in the tokens bought, sells in the quote), quoted in
// the test USDC of devnet_v3.json. Launches, buys and sells with
// referrers (a token account for buys, a USDC one for sells), claims the
// creator's and platform's fees in both tokens, sells out with an exact-in
// buy, graduates, and claims the base fees again after graduation. Every
// step is checked against launchpad_v3.js (the model) at the slot it
// landed in.
//
//   KEYPAIR=devnet-payer.json node test/devnet_v3_base.mjs --execute   (after test/devnet_v3.mjs)
//
// Writes the config and the run's transactions to devnet_v3_base.json.

import { checkTestNetwork } from "../network.js";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const here = dirname(fileURLToPath(import.meta.url));
const statePath = join(here, "..", "devnet_v3_base.json");
const usdcState = JSON.parse(readFileSync(join(here, "..", "devnet_v3.json"), "utf8"));
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8"))));
const me = payer.publicKey;
const usdc = new PublicKey(usdcState.quoteMint);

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

// Test USDC to trade with (the payer is its mint authority).
const mintTo = new TransactionInstruction({ programId: v3.TOKEN_PROGRAM_ID, keys: [
  { pubkey: usdc, isSigner: false, isWritable: true },
  { pubkey: v3.ata(me, usdc), isSigner: false, isWritable: true },
  { pubkey: me, isSigner: true, isWritable: false },
], data: Buffer.concat([Buffer.from([7]), Buffer.from(new BigUint64Array([10_000_000_000n]).buffer)]) });
await send("mint 10,000 test USDC", new Transaction().add(mintTo));

/** A 2,333 USDC raise, linear anti-sniper fee, fees in both tokens. */
export const BASE_DEMO = {
  tokenDecimals: 6n, totalSupply: 1_300_000_000_000_000n, vestAmount: 50_000_000_000_000n, vestCliff: 20n, vestDuration: 200n,
  migrationFeeBps: 200n, migrationCreatorBps: 5_000n, lpCreatorBps: 5_000n, poolFeeBps: 30n, metadataPolicy: 1n,
  feeMode: 1n, baseFees: true, feeStartBps: 1_000n, feeEndBps: 100n, feePeriod: 150n, feeReductionBps: 0n,
  dynMaxBps: 200n, dynFactor: 5_000n, dynHalfLife: 50n, creatorShareBps: 3_000n, referralShareBps: 2_000n,
  segments: [[500_000_000_000_000n, 1_000_000_000n, 1_000_000_000_000_000n], [800_000_000_000_000n, 4_000_000_000n, 1_200_000_000_000_000n]],
};
const id = BigInt(state.configId ?? Date.now());
const configKey = v3.configAddress(me, id);
if (!(await conn.getAccountInfo(configKey))) {
  await send("create the config with fees in both tokens", new Transaction().add(v3.createConfigIx(me, id, usdc, me, me, BASE_DEMO)));
}
state.configId = Number(id);
state.config = configKey.toBase58();
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
const config = v3.decodeConfig((await conn.getAccountInfo(configKey)).data, configKey);
if (!config.baseFees || config.feeMode !== 1n) throw new Error("the config's fee mode didn't round-trip");
console.log(`  config ${configKey.toBase58()}: raises ${Number(config.threshold) / 1e6} USDC, fees in both tokens`);

const readCurve = async (l) => v3.decodeCurve((await conn.getAccountInfo(l.curve)).data, l.curve);
const bal = async (owner, mint) => v3.fetchBalance(conn, owner, mint);
const amount = async (k) => v3.tokenAmount((await conn.getAccountInfo(k))?.data);
const slotOf = async (sig) => BigInt((await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })).slot);

/** A trade checked against the model: the wallet's USDC and tokens, the referrer, and the curve's fee pots. */
async function trade(what, l, kind, a, b, referrer) {
  const before = await readCurve(l);
  const q0 = await bal(me, usdc), t0 = await bal(me, l.mint), r0 = referrer ? await amount(referrer) : 0n;
  const sig = await send(what, v3.tradeTx(l, usdc, me, kind, a, b, referrer));
  const t = v3.quoteTrade(config, before, kind, a, b, await slotOf(sig), !!referrer);
  const after = await readCurve(l);
  const buy = kind <= v3.KIND.buyExactOut;
  const quoteMoved = buy ? q0 - (await bal(me, usdc)) : (await bal(me, usdc)) - q0;
  const tokensMoved = buy ? (await bal(me, l.mint)) - t0 : t0 - (await bal(me, l.mint));
  const refMoved = referrer ? (await amount(referrer)) - r0 : 0n;
  // The trader is also the creator and the platform here: their fee shares stay in the curve, owed.
  const pots = t.feeInBase
    ? [after.creatorBaseFees - before.creatorBaseFees, after.platformBaseFees - before.platformBaseFees]
    : [after.creatorFees - before.creatorFees, after.platformFees - before.platformFees];
  const ok = !t.error && quoteMoved === (buy ? t.pays : t.gets) && tokensMoved === (buy ? t.receives : t.tokens)
    && refMoved === t.referral && pots[0] === t.creator && pots[1] === t.platform && t.feeInBase === buy;
  if (!ok) throw new Error(`${what}: model ${JSON.stringify(t, (_, v) => (typeof v === "bigint" ? String(v) : v))}; chain: quote ${quoteMoved}, tokens ${tokensMoved}, referral ${refMoved}, pots ${pots}`);
  console.log(`  ${tokensMoved} tokens, ${quoteMoved} quote, fee ${t.fee} ${t.feeInBase ? "tokens" : "quote"} at ${t.rate} bps (referral ${t.referral}): matches the model`);
  return t;
}

const meta = { name: `Rattle both ${Date.now() % 100000}`, symbol: "RV3B", uri: "https://raw.githubusercontent.com/RattleSolana/Rattle-Launchpad/main/backend/test/token.json" };
const built = await v3.launchTx(conn, me, config, meta, { maxIn: 10_000_000n, minOut: 0n });
await send(`launch ${meta.name} with the creator's first buy`, built.tx, built.curve);
const l = { ...built.keys, config: configKey };
state.lastCurve = l.curve.toBase58();
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
let curve = await readCurve(l);
if (curve.creatorBaseFees === 0n || curve.creatorFees !== 0n) throw new Error("the first buy should pay its fee in tokens");
console.log(`  curve ${l.curve.toBase58()}, first buy's fee in tokens: ${curve.creatorBaseFees + curve.platformBaseFees}`);

// Referrers: a token account for buys (their share is in tokens), a USDC one for sells.
const refOwner = Keypair.generate().publicKey;
const refBase = v3.ata(refOwner, l.mint);
const refQuote = v3.ata(refOwner, usdc);
await send("create the referrer's accounts", new Transaction().add(v3.createAtaIx(me, refOwner, l.mint), v3.createAtaIx(me, refOwner, usdc)));
await trade("buy exact in: 100 USDC, fee in tokens, with a referrer", l, v3.KIND.buyExactIn, 100_000_000n, 0n, refBase);
await trade("buy exact out: 10,000,000 tokens after the fee", l, v3.KIND.buyExactOut, 10_000_000_000_000n, 10_000_000_000n, refBase);
const held = await bal(me, l.mint);
await trade("sell exact in: a third of the tokens, fee in USDC, with a referrer", l, v3.KIND.sellExactIn, held / 3n, 0n, refQuote);

// Claims in both tokens, before graduation.
curve = await readCurve(l);
for (const [what, tx, mint, owed] of [
  ["claim creator fees in USDC", v3.claimTx(l, usdc, me, false), usdc, curve.creatorFees],
  ["claim creator fees in tokens", v3.claimBaseTx(l, me, false), l.mint, curve.creatorBaseFees],
  ["claim platform fees in tokens", v3.claimBaseTx(l, me, true), l.mint, curve.platformBaseFees],
]) {
  const b0 = await bal(me, mint);
  await send(what, tx);
  const got = (await bal(me, mint)) - b0;
  if (got !== owed) throw new Error(`${what}: got ${got}, owed ${owed}`);
  console.log(`  ${got}: all that was owed`);
}

// Sell out with an exact-in buy (the curve caps it at the threshold), graduate.
curve = await readCurve(l);
await trade("buy out the rest, exact in", l, v3.KIND.buyExactIn, config.threshold - curve.reserve + 1_000_000n, 0n, null);
curve = await readCurve(l);
if (curve.state !== 1) throw new Error("not sold out");
await send("graduate into the pool", v3.graduateTx(l, config, me));
curve = await readCurve(l);
const vault = await amount(l.baseVault);
if (curve.state !== 2 || vault !== config.vestAmount + curve.creatorBaseFees + curve.platformBaseFees) throw new Error(`the base vault holds ${vault} after graduation`);
console.log(`  graduated; the base vault holds the vesting and ${curve.creatorBaseFees + curve.platformBaseFees} tokens of fees`);
for (const [what, tx, owed] of [
  ["claim creator fees in tokens, after graduation", v3.claimBaseTx(l, me, false), curve.creatorBaseFees],
  ["claim platform fees in tokens, after graduation", v3.claimBaseTx(l, me, true), curve.platformBaseFees],
]) {
  const b0 = await bal(me, l.mint);
  await send(what, tx);
  const got = (await bal(me, l.mint)) - b0;
  if (got !== owed) throw new Error(`${what}: got ${got}, owed ${owed}`);
}
if ((await amount(l.baseVault)) !== config.vestAmount) throw new Error("the base vault should hold just the vesting");

const end = await conn.getBalance(me);
console.log(`\nok: every step matched the model, fees in both tokens. Spent ${(start - end) / 1e9} SOL; ${end / 1e9} SOL left.`);
state.lastRun = links.map(([what, sig]) => ({ what, tx: sig }));
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
