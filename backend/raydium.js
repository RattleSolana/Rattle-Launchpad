// Raydium CPMM pools created by graduate_cpmm. All amounts are integers
// in the mint's smallest unit. These pools charge creator fees on input
// in both directions (CreatorFeeOn::BothToken).
import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as lp from "./launchpad_v3.js";
import { ammTerms } from "./deployment.js";

const POOL_STATE = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]);
const SWAP_BASE_INPUT = Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]);
const DENOMINATOR = 1_000_000n;

function requireAddress(data, offset, key, label) {
  if (!new PublicKey(data.subarray(offset, offset + 32)).equals(key)) {
    throw new Error(`Unexpected CPMM ${label}.`);
  }
}

// PoolState is packed. Protocol, fund and uncollected creator fees are
// held in the vaults but unavailable to swaps. LP fees stay in reserves.
// https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/states/pool.rs
function reserve(vault, mint, program, authority, pool, side) {
  if (!vault?.owner.equals(program) || vault.data.length !== lp.TOKEN_ACCOUNT_SIZE) {
    throw new Error("CPMM token vault missing.");
  }
  requireAddress(vault.data, 0, mint, "vault mint");
  requireAddress(vault.data, 32, authority, "vault authority");
  const fees = [341, 357, 397].reduce((total, offset) => total + pool.readBigUInt64LE(offset + 8 * side), 0n);
  const net = lp.tokenAmount(vault.data) - fees;
  if (net <= 0n) throw new Error("CPMM reserve unavailable.");
  return net;
}

export async function readPool(conn, config, curve) {
  const launch = lp.launchKeys(curve.address, config.token2022);
  const keys = lp.cpmmKeys(launch, config.quoteMint, config.cpmmIndex);
  if (!curve.config.equals(config.address) || !curve.mint.equals(launch.mint) ||
      !lp.inCpmm(config, curve) || !curve.pool.equals(keys.pool)) {
    throw new Error("This launch has no graduated Raydium pool.");
  }
  const [account, amm, vault0, vault1] = await conn.getMultipleAccountsInfo([
    keys.pool, keys.ammConfig, keys.vault0, keys.vault1,
  ], "confirmed");
  const data = account?.data;
  if (!account?.owner.equals(lp.CPMM_PROGRAM_ID) || data.length !== 637 || !data.subarray(0, 8).equals(POOL_STATE)) {
    throw new Error("Raydium pool state missing or unsupported.");
  }
  for (const [i, key] of [
    keys.ammConfig, launch.authority, keys.vault0, keys.vault1, keys.lpMint,
    keys.mint0, keys.mint1, keys.program0, keys.program1, keys.observation,
  ].entries()) requireAddress(data, 8 + 32 * i, key, "account");
  if (data[389] !== 0 || data[390] !== 1) throw new Error("Unsupported CPMM creator fee policy.");
  const { tradeRate, creatorRate } = ammTerms(amm, config.cpmmIndex);
  const amounts = [
    reserve(vault0, keys.mint0, keys.program0, keys.authority, data, 0),
    reserve(vault1, keys.mint1, keys.program1, keys.authority, data, 1),
  ];
  const quoteIndex = keys.mint0.equals(config.quoteMint) ? 0 : 1;
  return {
    keys, quoteIndex, tradeRate, creatorRate, openTime: data.readBigUInt64LE(373), swapDisabled: !!(data[329] & 4),
    quote: amounts[quoteIndex], base: amounts[1 - quoteIndex],
    quoteFees: data.readBigUInt64LE(397 + 8 * quoteIndex), baseFees: data.readBigUInt64LE(405 - 8 * quoteIndex),
  };
}

/** Exact input swaps for these pools round the combined fee up once. */
export function quoteSwap(pool, side, amount) {
  if (pool.swapDisabled) throw new Error("Raydium has disabled swaps on this pool.");
  if (side !== "buy" && side !== "sell") throw new Error("Expected buy or sell.");
  if (amount <= 0n || amount > lp.MAX_U64) throw new Error("Invalid swap amount.");
  const [input, output] = side === "buy" ? [pool.quote, pool.base] : [pool.base, pool.quote];
  const fee = (amount * (pool.tradeRate + pool.creatorRate) + DENOMINATOR - 1n) / DENOMINATOR;
  if (fee >= amount) throw new Error("The swap is too small to pay the fee.");
  const out = output * (amount - fee) / (input + amount - fee);
  if (!out) throw new Error("The swap rounds to zero.");
  return { out, fee };
}

/** Swap only on the address recorded by this launch, even if another pool for the pair exists. */
export function swapTx(pool, owner, side, amount, minOut) {
  const quote = quoteSwap(pool, side, amount);
  if (minOut <= 0n || minOut > quote.out) throw new Error("Minimum output is outside the current quote.");
  const k = pool.keys;
  const zeroIn = (side === "buy") === (pool.quoteIndex === 0);
  const [input, output, from, to] = zeroIn
    ? [k.mint0, k.mint1, k.vault0, k.vault1]
    : [k.mint1, k.mint0, k.vault1, k.vault0];
  const [inputProgram, outputProgram] = zeroIn ? [k.program0, k.program1] : [k.program1, k.program0];
  const tx = new Transaction().add(lp.createAtaIx(owner, owner, output, outputProgram));
  for (const ix of lp.wrapIfNative(owner, input, amount)) tx.add(ix);
  const data = Buffer.alloc(24);
  SWAP_BASE_INPUT.copy(data);
  data.writeBigUInt64LE(amount, 8);
  data.writeBigUInt64LE(minOut, 16);
  const ro = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
  tx.add(new TransactionInstruction({
    programId: lp.CPMM_PROGRAM_ID, data,
    keys: [
      { ...ro(owner), isSigner: true }, ro(k.authority), ro(k.ammConfig), rw(k.pool),
      rw(lp.ata(owner, input, inputProgram)), rw(lp.ata(owner, output, outputProgram)), rw(from), rw(to),
      ro(inputProgram), ro(outputProgram), ro(input), ro(output), rw(k.observation),
    ],
  }));
  if (input.equals(lp.NATIVE_MINT) || output.equals(lp.NATIVE_MINT)) {
    tx.add(lp.closeAccountIx(lp.ata(owner, lp.NATIVE_MINT), owner));
  }
  return tx;
}
