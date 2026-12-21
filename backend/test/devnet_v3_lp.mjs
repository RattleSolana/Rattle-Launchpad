// Pool v3 LP tokens on devnet, on the pool the fees-in-both-tokens run
// graduated into (devnet_v3_base.json; quoted in test USDC). Enables LP
// tokens (every locked share becomes staked LP), adds liquidity for LP,
// stakes part of it, earns and claims fees on the stake, unstakes, burns
// the LP for its share of the reserves, and claims the locked positions'
// fees again. Every step is checked against launchpad_v3.js.
//
//   KEYPAIR=devnet-payer.json node test/devnet_v3_lp.mjs --execute   (after test/devnet_v3_base.mjs)
//
// Writes the run's transactions to devnet_v3_lp.json.

import { checkTestNetwork } from "../network.js";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

const here = dirname(fileURLToPath(import.meta.url));
const base = JSON.parse(readFileSync(join(here, "..", "devnet_v3_base.json"), "utf8"));
const usdc = new PublicKey(JSON.parse(readFileSync(join(here, "..", "devnet_v3.json"), "utf8")).quoteMint);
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
await checkTestNetwork(conn);
const links = [];
async function send(what, tx) {
  const sig = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
  links.push({ what, tx: sig });
  console.log(`✓ ${what}: https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  return sig;
}
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

const start = await conn.getBalance(me);
if (start < 300_000_000) throw new Error(`only ${start / 1e9} SOL: not running`);
const l = v3.launchKeys(new PublicKey(base.lastCurve));
const pk = v3.poolKeys(l.mint);
const amount = async (a) => {
  const info = await conn.getAccountInfo(a);
  return info ? info.data.readBigUInt64LE(64) : 0n;
};
const supply = async () => (await conn.getAccountInfo(pk.lpMint)).data.readBigUInt64LE(36);
const pool = async () => v3.decodePool((await conn.getAccountInfo(pk.pool)).data, pk.pool);
const lpState = async () => v3.decodeLpState((await conn.getAccountInfo(pk.lpState)).data);
const myLp = v3.ata(me, pk.lpMint);
const myPos = v3.positionAddress(pk.pool, me);

let p = await pool();
check(p, "no pool: run devnet_v3_base.mjs first");
if (!p.lpEnabled) {
  await send("enable LP tokens on the pool", v3.enableLpTx(l.mint, me));
  p = await pool();
  const st = await lpState();
  check(p.lpEnabled && st.staked === p.shares && (await supply()) === p.shares && (await amount(pk.stakeVault)) === p.shares,
    "enable_lp: every share minted and staked");
  console.log(`  ${p.shares} LP minted into the stake vault ${pk.stakeVault.toBase58()}: the locked positions' shares`);
}

// Fees for everyone: a buy on the pool.
await send("pool: buy with 20 USDC", v3.swapTx(l.mint, usdc, me, 0, 20_000_000n, 0n, true));

// Add for LP: minted LP = min(q·S/Q, b·S/B), after the sweep (which moves no shares).
p = await pool();
const st0 = p.lpEnabled ? await lpState() : null;
// The sweep first moves unstaked LP's fees into the quote reserve.
const reserveQ = p.quote + (st0 ? ((p.acc - st0.mark) * (p.shares - st0.staked)) >> 64n : 0n);
const heldBefore = await amount(myLp);
const myBase = await amount(v3.ata(me, l.mint));
const maxQuote = 50_000_000n;
const want = [maxQuote * p.shares / reserveQ, myBase * p.shares / p.base].reduce((a, b) => (a < b ? a : b));
await send("pool: add liquidity for LP tokens, up to 50 USDC", v3.addLiquidityLpTx(l.mint, usdc, me, maxQuote, myBase, 1n));
const minted = (await amount(myLp)) - heldBefore;
p = await pool();
check(minted === want && (await supply()) === p.shares, `add: minted ${minted}, the model ${want}`);
console.log(`  ${minted} LP minted: matches the model; LP supply = the pool's ${p.shares} shares`);

// Stake half, earn fees, claim them.
const half = minted / 2n;
await send("pool: stake half the LP", v3.stakeTx(l.mint, me, half));
let st = await lpState();
const pos = v3.decodePosition((await conn.getAccountInfo(myPos)).data);
check(pos.shares >= half && (await amount(pk.stakeVault)) === st.staked, "stake: the position and the stake vault");
await send("pool: sell 2,000,000 tokens", v3.swapTx(l.mint, usdc, me, 1, 2_000_000_000_000n, 0n, true));
await send("pool: claim the staked LP's fees", v3.poolClaimTx(l.mint, usdc, myPos, me));
await send("pool: unstake it", v3.unstakeTx(l.mint, me, half));
st = await lpState();
check((await amount(pk.stakeVault)) === st.staked, "unstake: the stake vault");

// Burn all LP held for its share, predicted from the pool and LP state.
p = await pool();
const burn = await amount(myLp);
const expect = v3.quoteRemoveLp(p, st, burn);
const q0 = await amount(v3.ata(me, usdc));
const b0 = await amount(v3.ata(me, l.mint));
await send("pool: burn the LP for its share of the reserves", v3.removeLiquidityLpTx(l.mint, usdc, me, burn, 1n, 1n));
const gotQ = (await amount(v3.ata(me, usdc))) - q0;
const gotB = (await amount(v3.ata(me, l.mint))) - b0;
p = await pool();
check(gotQ === expect.quote && gotB === expect.base && (await supply()) === p.shares, `remove: got ${gotQ}/${gotB}, the model ${expect.quote}/${expect.base}`);
console.log(`  ${burn} LP burned for ${gotQ} quote and ${gotB} tokens: matches the model`);

// Locked liquidity: still staked, still paid.
st = await lpState();
const locked = v3.decodePosition((await conn.getAccountInfo(pk.creatorPosition)).data).shares
  + v3.decodePosition((await conn.getAccountInfo(pk.platformPosition)).data).shares;
check(st.staked >= locked, "the locked shares stay staked");
await send("pool: the creator's locked LP claims its fees", v3.poolClaimTx(l.mint, usdc, pk.creatorPosition, me));
await send("pool: the platform's locked LP claims its fees", v3.poolClaimTx(l.mint, usdc, pk.platformPosition, me));

writeFileSync(join(here, "..", "devnet_v3_lp.json"), JSON.stringify({ pool: pk.pool.toBase58(), lpMint: pk.lpMint.toBase58(), lastRun: links }, null, 2) + "\n");
const end = await conn.getBalance(me);
console.log(`\nok: LP tokens on devnet, every step matched the model. Spent ${(start - end) / 1e9} SOL; ${end / 1e9} SOL left.`);
