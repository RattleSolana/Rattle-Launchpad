// Launchpad v3 and Pool v3: accounts, maths and instructions, shared by the
// backend and its tests. Mirrors docs/SPEC-v3.md and the reference model in
// tests/src/model.rs exactly (BigInt, the same rounding), so every quote
// the client returns is what the program will do.

import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import { Buffer } from "buffer";

export const PROGRAM_ID = new PublicKey("GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz");
export const POOL_PROGRAM_ID = new PublicKey("9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg");
export const METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
/** fee_mode bit 8: the config launches Token-2022 mints, with their metadata in the mint (SPEC-v3, Token-2022 launch tokens). */
export const TOKEN_2022 = 256n;
export const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");
/** Raydium CPMM on devnet, and its create-pool fee receiver (SPEC-v3, Graduation to Raydium CPMM). */
export const CPMM_PROGRAM_ID = new PublicKey("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
export const CPMM_FEE_RECEIVER = new PublicKey("3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy");
export const GRADUATE_CPMM = 64n;
export const BURN_LP = 128n;
export const CPMM_INDEX_SHIFT = 32n;
/** What graduate_cpmm lends the curve's authority beyond the create-pool fee; the change comes back. */
export const CPMM_RENT_ALLOWANCE = 50_000_000n;
/**
 * A CPMM launch sold out this many slots ago (about a day) may graduate
 * into pool v3 instead (state.rt, CPMM_FALLBACK_SLOTS); curves sold out
 * before `soldOutSlot` existed read 0, so they may at once.
 */
export const CPMM_FALLBACK_SLOTS = 216_000n;
export const cpmmFallbackOpen = (curve, slot) => curve.state === 1 && BigInt(slot) >= curve.soldOutSlot + CPMM_FALLBACK_SLOTS;
/** The fallback pool's fee (state.rt, FALLBACK_POOL_FEE_BPS). */
export const FALLBACK_POOL_FEE_BPS = 25n;
/**
 * Whether a graduated launch went into Raydium CPMM: its curve records
 * the pool it went into, which on a CPMM config is pool v3's after the
 * fallback.
 */
export const inCpmm = (config, curve) => config.graduateCpmm && curve.state === 2 && !curve.pool.equals(poolKeys(curve.mint).pool);
export const SOURCE_REPO = "https://github.com/RattleSolana/Rattle-Launchpad";

export const CONFIG_SIZE = 856;
export const CURVE_SIZE = 384;
export const REFERRER_ENTRY_SIZE = 80;
/** Holder rewards (SPEC-v3): fee_mode bits 16–31, the minimum active stake for a share, the activation wait, the unstake lock. */
export const HOLDER_SHARE_SHIFT = 16n;
export const MAX_HOLDER_SHARE_BPS = 5_000n;
export const MIN_STAKED = 1n << 20n;
export const MIN_STAKE_BPS = 10n;
export const HOLDER_ACTIVATION_SLOTS = 2n;
export const HOLDER_LOCK_SLOTS = 150n;
export const HOLDER_SIZE = 136;
/** No holder share is taken while less than this is staked and active: max(2^20, 0.1% of the sale). */
export const minStaked = (c) => { const m = bpsDown(c.saleAmount, MIN_STAKE_BPS); return m > MIN_STAKED ? m : MIN_STAKED; };
const HOLDER_MAGIC = 0x0033_5644_4c48_5452n;
const REFERRER_MAGIC = 0x0033_5646_4552_5452n;
export const POOL_SIZE = 256;
export const POSITION_SIZE = 128;
export const MINT_SIZE = 82;
export const TOKEN_ACCOUNT_SIZE = 165;
const CONFIG_MAGIC = 0x0033_5647_4643_5452n;
const CURVE_MAGIC = 0x0033_5656_5243_5452n;
const POOL_MAGIC = 0x0033_564c_4f4f_5052n;
const POSITION_MAGIC = 0x0033_5653_4f50_5052n;
const BPS = 10_000n;

/** fee_mode's bit: buys pay their fee in the tokens bought. */
export const BASE_FEES = 16n;
/** fee_mode bit 5: only referrers on the partner's allow-list are paid. */
export const REFERRER_ALLOWLIST = 32n;
export const KIND = { buyExactIn: 2, buyExactOut: 3, sellExactIn: 4, sellExactOut: 5 };
export const FEE_MODES = ["fixed", "linear", "exponential"];
export const POLICIES = ["immutable", "creator can update", "platform can update"];
export const STATES = ["trading", "sold out", "graduated"];
export const META_LIMITS = { name: 32, symbol: 10, uri: 200 };
export const MAX_U64 = (1n << 64n) - 1n;

export const ERRORS = {
  1: "unknown instruction", 2: "wrong number of accounts", 3: "duplicate account",
  4: "account not owned by the right program", 5: "missing signature", 6: "account not writable",
  7: "bad instruction data", 8: "already initialized", 9: "wrong account type",
  11: "not your account", 12: "amount too small to move anything",
  13: "price moved past your slippage limit", 14: "sold out: trading moves to the pool",
  16: "accounting mismatch", 17: "account too small", 18: "settings out of bounds",
  19: "wrong config", 20: "wrong program", 21: "wrong program address",
  22: "token account of another mint", 23: "a call to another program failed",
  24: "not sold out yet", 25: "already graduated", 26: "vault not empty",
  27: "not graduated yet", 28: "nothing to claim yet", 29: "locked liquidity can't be withdrawn",
  30: "not a usable token account",
  // Raydium CPMM's own errors, through graduate_cpmm and claim_cpmm_fees.
  6000: "the Raydium pool isn't open yet", 6014: "nothing to collect yet: the pool has had no swaps since the last collect",
};

// ------------------------------------------------------------- encoding

const u64 = (b, at) => new DataView(b.buffer, b.byteOffset + at, 8).getBigUint64(0, true);
const key = (b, at) => new PublicKey(b.slice(at, at + 32));

function bytes(...parts) {
  const chunks = parts.map((p) => {
    if (p instanceof PublicKey) return p.toBytes();
    if (p instanceof Uint8Array) return p;
    const out = new Uint8Array(8);
    if (typeof p === "number" && !Number.isSafeInteger(p)) throw new RangeError("Use bigint for large integers.");
    const n = BigInt(p);
    if (n < 0n || n > MAX_U64) throw new RangeError("Amount outside the unsigned 64-bit range.");
    new DataView(out.buffer).setBigUint64(0, n, true);
    return out;
  });
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return Buffer.from(out);
}

const ix = (programId, keys, data) => new TransactionInstruction({ programId, keys, data });
const w = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
const ws = (pubkey) => ({ pubkey, isSigner: true, isWritable: true });
const rs = (pubkey) => ({ pubkey, isSigner: true, isWritable: false });

// ------------------------------------------------------------ addresses

const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, program)[0];
const enc = (s) => Buffer.from(s);

export const configAddress = (partner, id) => pda([enc("config"), partner.toBytes(), bytes(id)], PROGRAM_ID);

/**
 * A launch's addresses. `token2022` (its config's TOKEN_2022) picks the
 * base token's program, which the base accounts are derived under and
 * the instructions name.
 */
export function launchKeys(curve, token2022 = false) {
  const c = curve.toBytes();
  const mint = pda([enc("mint"), c], PROGRAM_ID);
  return {
    curve,
    mint,
    token2022,
    baseProgram: token2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
    authority: pda([enc("authority"), c], PROGRAM_ID),
    baseVault: pda([enc("base"), c], PROGRAM_ID),
    quoteVault: pda([enc("quote"), c], PROGRAM_ID),
    metadata: pda([enc("metadata"), METADATA_PROGRAM_ID.toBytes(), mint.toBytes()], METADATA_PROGRAM_ID),
  };
}

export function poolKeys(mint) {
  const pool = pda([enc("pool"), mint.toBytes()], POOL_PROGRAM_ID);
  const p = pool.toBytes();
  return {
    pool,
    authority: pda([enc("authority"), p], POOL_PROGRAM_ID),
    baseVault: pda([enc("base"), p], POOL_PROGRAM_ID),
    quoteVault: pda([enc("quote"), p], POOL_PROGRAM_ID),
    creatorPosition: pda([enc("locked-creator"), p], POOL_PROGRAM_ID),
    platformPosition: pda([enc("locked-platform"), p], POOL_PROGRAM_ID),
    lpState: pda([enc("lp-state"), p], POOL_PROGRAM_ID),
    lpMint: pda([enc("lp"), p], POOL_PROGRAM_ID),
    stakeVault: pda([enc("staked"), p], POOL_PROGRAM_ID),
  };
}

export const positionAddress = (pool, owner) => pda([enc("position"), pool.toBytes(), owner.toBytes()], POOL_PROGRAM_ID);
/** `owner`'s associated account for `mint` under `program` (SPL Token unless said: a Token-2022 launch's base mint is Token-2022's). */
export const ata = (owner, mint, program = TOKEN_PROGRAM_ID) => pda([owner.toBytes(), program.toBytes(), mint.toBytes()], ATA_PROGRAM_ID);
/** The base token's program for a config (or launch keys): Token-2022 for TOKEN_2022 ones. */
export const baseProgramOf = (c) => (c?.token2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID);
/** A Token-2022 launch's instructions that move both tokens name its base program last (SPEC-v3). */
const t22Tail = (program) => (program.equals(TOKEN_2022_PROGRAM_ID) ? [r(TOKEN_2022_PROGRAM_ID)] : []);

// ------------------------------------------------------------- decoding

const PARAM_NAMES = [
  "tokenDecimals", "totalSupply", "vestAmount", "vestCliff", "vestDuration",
  "migrationFeeBps", "migrationCreatorBps", "lpCreatorBps", "poolFeeBps", "metadataPolicy",
  "feeMode", "feeStartBps", "feeEndBps", "feePeriod", "feeReductionBps",
  "dynMaxBps", "dynFactor", "dynHalfLife", "creatorShareBps", "referralShareBps",
];
// Offsets of the 20 numbers in a config.
const PARAM_OFFSETS = [152, 160, 184, 192, 200, 216, 224, 232, 240, 248, 256, 264, 272, 280, 288, 296, 304, 312, 320, 328];

export function decodeConfig(data, address) {
  if (!data || data.length < CONFIG_SIZE || u64(data, 0) !== CONFIG_MAGIC) return null;
  const c = {
    address,
    partner: key(data, 8), feeRecipient: key(data, 40), quoteMint: key(data, 72), leftoverReceiver: key(data, 104),
    id: u64(data, 136), saleAmount: u64(data, 168), poolTokens: u64(data, 176), threshold: u64(data, 208),
    segments: [],
  };
  PARAM_NAMES.forEach((n, i) => (c[n] = u64(data, PARAM_OFFSETS[i])));
  // fee_mode: the schedule in the low four bits, BASE_FEES above them.
  c.baseFees = (c.feeMode & BASE_FEES) !== 0n;
  c.referrerAllowlist = (c.feeMode & REFERRER_ALLOWLIST) !== 0n;
  // Bits 16–31: the share of each fee for holders who stake (holder rewards).
  c.holderShareBps = (c.feeMode >> HOLDER_SHARE_SHIFT) & 0xffffn;
  // Bit 6: graduation into Raydium's CPMM, on the AmmConfig in bits 32–47; bit 7 burns the LP.
  c.graduateCpmm = (c.feeMode & 64n) !== 0n;
  c.burnLp = (c.feeMode & 128n) !== 0n;
  c.cpmmIndex = (c.feeMode >> 32n) & 0xffffn;
  // Bit 8: Token-2022 launch tokens.
  c.token2022 = (c.feeMode & TOKEN_2022) !== 0n;
  c.feeMode &= 15n;
  const n = Number(u64(data, 336));
  for (let i = 0; i < n; i++) {
    const at = 344 + 32 * i;
    c.segments.push({ end: u64(data, at), vq: u64(data, at + 8), vt: u64(data, at + 16), q0: u64(data, at + 24) });
  }
  return c;
}

export function decodeCurve(data, address) {
  if (!data || data.length < CURVE_SIZE || u64(data, 0) !== CURVE_MAGIC) return null;
  return {
    address,
    config: key(data, 8), creator: key(data, 40), mint: key(data, 72),
    sourceHash: data.slice(104, 136),
    sold: u64(data, 136), reserve: u64(data, 144), creatorFees: u64(data, 152), platformFees: u64(data, 160),
    state: Number(u64(data, 168)), launchSlot: u64(data, 176), vol: u64(data, 184), volSlot: u64(data, 192),
    graduationSlot: u64(data, 200), vestClaimed: u64(data, 208), pool: key(data, 248),
    creatorBaseFees: u64(data, 280), platformBaseFees: u64(data, 288),
    sourceSha256: data.slice(296, 328),
    holderAcc: (u64(data, 336) << 64n) | u64(data, 328), holderStaked: u64(data, 344), holderFees: u64(data, 352), holderInactive: u64(data, 368), soldOutSlot: u64(data, 376),
  };
}

/** The sha256 of its program's sources a launch recorded (hex), or null (launches before it was recorded). */
export function sourceSha256(curve) {
  const h = curve.sourceSha256;
  if (!h || h.every((b) => b === 0)) return null;
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function decodePool(data, address) {
  if (!data || data.length < POOL_SIZE || u64(data, 0) !== POOL_MAGIC) return null;
  return {
    address,
    curve: key(data, 8), baseMint: key(data, 40), quoteMint: key(data, 72), creator: key(data, 104), feeRecipient: key(data, 136),
    quote: u64(data, 168), base: u64(data, 176), shares: u64(data, 184), feeBps: u64(data, 192),
    acc: (u64(data, 208) << 64n) | u64(data, 200), feesOwed: u64(data, 216),
    lpEnabled: data[249] !== 0,
  };
}

/** A pool's LP state (once LP tokens are enabled): shares staked, and the fee index last swept. */
export function decodeLpState(data) {
  if (!data || data.length < 96 || u64(data, 0) !== 0x0000_3356_5350_4c52n) return null;
  return { pool: key(data, 8), staked: u64(data, 40), mark: (u64(data, 56) << 64n) | u64(data, 48) };
}

/** What `lp` LP tokens redeem for now, after the sweep the burn would do. */
export function quoteRemoveLp(pool, lpState, lp) {
  const unstaked = pool.shares - lpState.staked;
  const swept = ((pool.acc - lpState.mark) * unstaked) >> 64n;
  const quote = pool.quote + swept;
  return { quote: (lp * quote) / pool.shares, base: (lp * pool.base) / pool.shares };
}

export function decodePosition(data, address) {
  if (!data || data.length < POSITION_SIZE || u64(data, 0) !== POSITION_MAGIC) return null;
  return {
    address,
    pool: key(data, 8), owner: key(data, 40), shares: u64(data, 72),
    snapshot: (u64(data, 88) << 64n) | u64(data, 80), pending: u64(data, 96), locked: u64(data, 104) !== 0n,
  };
}

/** The commit a launch's program was built from (hex), or null if none was recorded. */
export function sourceCommit(curve) {
  const h = curve.sourceHash;
  if (h.slice(20).some((b) => b !== 0) || h.every((b) => b === 0)) return null;
  return [...h.slice(0, 20)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- maths

const ceilDiv = (a, b) => (a + b - 1n) / b;
export const bpsUp = (a, bps) => ceilDiv(a * bps, BPS);
export const bpsDown = (a, bps) => (a * bps) / BPS;
const segStart = (c, i) => (i === 0 ? 0n : c.segments[i - 1].end);
const segQ = (s, o) => ceilDiv(s.vq * o, s.vt - o);

function segmentOf(c, s) {
  let i = 0;
  while (i + 1 < c.segments.length && s > c.segments[i].end) i++;
  return i;
}

/** Q(s): the curve's quote reserve with `s` tokens sold. */
export function q(c, s) {
  const i = segmentOf(c, s);
  return c.segments[i].q0 + segQ(c.segments[i], s - segStart(c, i));
}

/** The most tokens sold whose quote is at most `quote`. */
export function maxSold(c, quote) {
  let i = c.segments.length - 1;
  while (c.segments[i].q0 > quote) i--;
  const g = c.segments[i];
  const start = segStart(c, i);
  const rest = quote - g.q0;
  const o = (rest * g.vt) / (g.vq + rest);
  return o >= g.end - start ? g.end : start + o;
}

/**
 * The marginal price at `s` as a float, in quote units per token unit: for
 * display only (the fixed-point `price` rounds tiny prices to zero).
 */
export function priceFloat(c, s) {
  const i = segmentOf(c, s);
  const g = c.segments[i];
  const left = Number(g.vt - (s - segStart(c, i)));
  return (Number(g.vq) / left) * (Number(g.vt) / left);
}

/** The marginal price at `s`, in quote units per token unit, scaled by 2^16. */
export function price(c, s) {
  const i = segmentOf(c, s);
  const g = c.segments[i];
  const left = g.vt - (s - segStart(c, i));
  const p = (g.vq * g.vt * 65536n) / (left * left);
  return p > 0xffff_ffff_ffff_ffffn ? 0xffff_ffff_ffff_ffffn : p;
}

/** The base fee rate `e` slots after launch. */
export function baseRate(c, e) {
  if (c.feeMode === 1n) {
    if (e >= c.feePeriod) return c.feeEndBps;
    return c.feeEndBps + ceilDiv((c.feeStartBps - c.feeEndBps) * (c.feePeriod - e), c.feePeriod);
  }
  if (c.feeMode === 2n) {
    let steps = e / c.feePeriod;
    if (steps > 64n) steps = 64n;
    let rate = c.feeStartBps;
    for (let k = 0n; k < steps && rate > c.feeEndBps; k++) rate = ceilDiv(rate * (BPS - c.feeReductionBps), BPS);
    return rate < c.feeEndBps ? c.feeEndBps : rate;
  }
  return c.feeStartBps;
}

function decayedVol(c, curve, now) {
  if (c.dynMaxBps === 0n) return 0n;
  let h = (now - curve.volSlot) / c.dynHalfLife;
  if (h > 63n) h = 63n;
  return curve.vol >> h;
}

/** The fee rate on a trade at slot `now`: base plus dynamic. */
export function rate(c, curve, now) {
  let dynamic = (decayedVol(c, curve, now) * c.dynFactor) / BPS;
  if (dynamic > c.dynMaxBps) dynamic = c.dynMaxBps;
  return baseRate(c, now - curve.launchSlot) + dynamic;
}

/**
 * What a trade would do at slot `now`, exactly as the program computes it:
 * { tokens, quote, fee, creator, referral, platform, rate, pays | gets } or { error }.
 * `a` and `b` are the instruction's numbers (see KIND).
 */
export function quoteTrade(c, curve, kind, a, b, now, withReferral) {
  if (curve.state !== 0) return { error: 14 };
  const rt = rate(c, curve, now);
  const { sold, reserve } = curve;
  const buy = kind === KIND.buyExactIn || kind === KIND.buyExactOut;
  // Base-fee configs: a buy's fee comes out of the tokens the curve sells.
  const feeInBase = buy && c.baseFees;
  let s2, tokens, quote;
  if (feeInBase && kind === KIND.buyExactIn) {
    let target = reserve + a;
    if (target > c.threshold) target = c.threshold;
    s2 = maxSold(c, target);
    tokens = s2 - sold;
    quote = q(c, s2) - reserve;
  } else if (feeInBase) {
    const gross = ceilDiv(a * BPS, BPS - rt);
    if (gross > c.saleAmount - sold) return { error: 14 };
    s2 = sold + gross; tokens = gross; quote = q(c, s2) - reserve;
  } else if (kind === KIND.buyExactIn) {
    const budget = (a * BPS) / (BPS + rt);
    let target = reserve + budget;
    if (target > c.threshold) target = c.threshold;
    s2 = maxSold(c, target);
    tokens = s2 - sold;
    quote = q(c, s2) - reserve;
  } else if (kind === KIND.buyExactOut) {
    if (a > c.saleAmount - sold) return { error: 14 };
    s2 = sold + a; tokens = a; quote = q(c, s2) - reserve;
  } else if (kind === KIND.sellExactIn) {
    if (a > sold) return { error: 18 };
    s2 = sold - a; tokens = a; quote = reserve - q(c, s2);
  } else {
    const gross = ceilDiv(a * BPS, BPS - rt);
    if (gross > reserve) return { error: 13 };
    s2 = maxSold(c, reserve - gross); tokens = sold - s2; quote = reserve - q(c, s2);
  }
  if (tokens === 0n || (quote === 0n && !(buy && s2 === c.saleAmount))) return { error: 12 };
  const fee = !feeInBase ? bpsUp(quote, rt) : kind === KIND.buyExactIn ? bpsUp(tokens, rt) : tokens - a;
  if (feeInBase && tokens === fee && s2 !== c.saleAmount) return { error: 12 };
  if (feeInBase && kind === KIND.buyExactIn && (quote > a || tokens - fee < b)) return { error: 13 };
  if (feeInBase && kind === KIND.buyExactOut && quote > b) return { error: 13 };
  if (!feeInBase && kind === KIND.buyExactIn && (quote + fee > a || tokens < b)) return { error: 13 };
  if (!feeInBase && kind === KIND.buyExactOut && quote + fee > b) return { error: 13 };
  if (kind === KIND.sellExactIn && quote - fee < b) return { error: 13 };
  if (kind === KIND.sellExactOut && (quote - fee < a || tokens > b)) return { error: 13 };
  // Holders who stake take their share first (quote fees, with enough staked).
  const holder = !feeInBase && (curve.holderStaked ?? 0n) >= minStaked(c) ? bpsDown(fee, c.holderShareBps ?? 0n) : 0n;
  const rest = fee - holder;
  const creator = bpsDown(rest, c.creatorShareBps);
  const referral = withReferral ? bpsDown(rest - creator, c.referralShareBps) : 0n;
  // `fee` and its shares are in tokens when feeInBase; `receives` is what a buyer gets.
  return {
    tokens, quote, fee, holder, creator, referral, platform: rest - creator - referral, rate: rt, newSold: s2, feeInBase,
    pays: buy ? (feeInBase ? quote : quote + fee) : undefined, gets: buy ? undefined : quote - fee,
    receives: buy ? (feeInBase ? tokens - fee : tokens) : undefined,
  };
}

/** What graduating the sold-out curve moves. */
export function graduation(c) {
  const migrationFee = bpsDown(c.threshold, c.migrationFeeBps);
  return {
    migrationFee,
    poolQuote: c.threshold - migrationFee,
    poolTokens: c.poolTokens,
    leftover: c.totalSupply - c.saleAmount - c.poolTokens - c.vestAmount,
  };
}

/** What the creator may claim from vesting at `now`. */
export function vested(c, curve, now) {
  if (curve.state !== 2) return 0n;
  const e = now - curve.graduationSlot;
  if (e < c.vestCliff) return 0n;
  let t = e - c.vestCliff;
  if (t > c.vestDuration) t = c.vestDuration;
  const unlocked = c.vestDuration === 0n ? c.vestAmount : (c.vestAmount * t) / c.vestDuration;
  return unlocked - curve.vestClaimed;
}

/** A pool swap: side 0 buys base with `amount` quote, side 1 sells `amount` base. */
export function quoteSwap(p, side, amount) {
  if (side === 0) {
    const fee = bpsUp(amount, p.feeBps);
    const net = amount - fee;
    const out = (p.base * net) / (p.quote + net);
    return out === 0n || net === 0n ? { error: 12 } : { out, fee };
  }
  const gross = (p.quote * amount) / (p.base + amount);
  const fee = bpsUp(gross, p.feeBps);
  const out = gross - fee;
  return out === 0n ? { error: 12 } : { out, fee };
}

function shareOf(delta, shares) {
  const hi = delta >> 64n;
  const lo = delta & 0xffff_ffff_ffff_ffffn;
  return hi * shares + ((lo * shares) >> 64n);
}

/** Fees a position can claim now. */
export const claimable = (pool, pos) => pos.pending + shareOf(pool.acc - pos.snapshot, pos.shares);

/**
 * Checks every rule the program's validate_config checks, in words, then
 * the segments (previewConfig). Returns previewConfig's fields or { error }.
 */
export function checkConfig(p) {
  const values = [...PARAM_NAMES.map((key) => p[key]), p.holderShareBps ?? 0n, ...(p.segments ?? []).flat()];
  if (values.some((n) => typeof n !== "bigint" || n < 0n || n > MAX_U64)) {
    return { error: "config values must be unsigned 64-bit integers" };
  }
  if (!Array.isArray(p.segments) || p.segments.some((row) => !Array.isArray(row) || row.length !== 3)) {
    return { error: "each segment needs an end and two virtual reserves" };
  }
  const fm = p.feeMode;
  const bad = (cond, why) => (cond ? why : null);
  const why =
    bad(p.tokenDecimals < 6n || p.tokenDecimals > 9n, "token decimals must be 6 to 9") ??
    bad(p.totalSupply <= 0n || p.totalSupply >= 1n << 63n, "the total supply is out of range") ??
    bad(p.migrationFeeBps > 1_000n, "the migration fee is at most 10%") ??
    bad(p.migrationCreatorBps > BPS || p.lpCreatorBps > BPS, "a share is at most 100%") ??
    bad(!p.cpmm && (p.poolFeeBps === 0n || p.poolFeeBps > 1_000n), "the pool fee is above 0 and at most 10%") ??
    bad(!!p.cpmm && p.poolFeeBps !== 0n, "a Raydium CPMM pool takes its fee from its AmmConfig: set the pool fee to 0") ??
    bad(!!p.cpmm && (p.cpmm.index < 0n || p.cpmm.index > 0xffffn), "the AmmConfig index is 0 to 65,535") ??
    bad(p.metadataPolicy > 2n, "unknown metadata policy") ??
    bad(fm > 2n, "unknown fee schedule") ??
    bad(p.feeStartBps > 5_000n, "the starting fee is at most 50%") ??
    bad(p.feeEndBps > p.feeStartBps, "the ending fee can't be above the starting fee") ??
    bad(fm === 0n && p.feeEndBps !== p.feeStartBps, "a fixed fee starts and ends the same") ??
    bad(fm !== 0n && p.feePeriod === 0n, "a falling fee needs a period") ??
    bad(fm === 2n && (p.feeReductionBps === 0n || p.feeReductionBps >= BPS), "each step must cut the fee by more than 0% and less than 100%") ??
    bad(p.dynMaxBps > 2_000n, "the volatility fee is at most 20%") ??
    bad(p.dynFactor > 100_000n, "the volatility factor is at most 100,000") ??
    bad(p.dynMaxBps > 0n && p.dynHalfLife === 0n, "a volatility fee needs a half-life") ??
    bad(p.creatorShareBps > BPS, "the creator's share is at most 100%") ??
    bad(p.referralShareBps > 5_000n, "the referral share is at most 50%") ??
    bad((p.holderShareBps ?? 0n) > MAX_HOLDER_SHARE_BPS, "the holders' share is at most 50%") ??
    bad((p.holderShareBps ?? 0n) > 0n && p.baseFees, "a holders' share can't be combined with fees in tokens") ??
    bad(p.vestAmount === 0n && (p.vestCliff !== 0n || p.vestDuration !== 0n), "a cliff or duration needs a vesting amount") ??
    bad(!p.segments.length || p.segments.length > 16, "one to sixteen segments") ??
    null;
  if (why) return { error: why };
  const out = previewConfig(p);
  if (out.error) return out;
  if (out.poolTokens >= 1n << 63n) return { error: "the pool would be too large" };
  if (out.needed > p.totalSupply) {
    const whole = (Number(out.needed) / 10 ** Number(p.tokenDecimals)).toLocaleString("en-US", { maximumFractionDigits: 2 });
    return { error: `the supply is too small: the sale, the pool and vesting need ${whole} tokens` };
  }
  return out;
}

/**
 * One segment from simple terms: `sale` token units sold from `startPrice`
 * (quote units per token unit) until they have raised `raise` quote units.
 * The segment is the constant product vq·vt with vq/vt the start price:
 * selling `sale` raises vq·sale/(vt − sale), so vt = raise·sale/(raise − startPrice·sale).
 * Returns [end, vq, vt], or null when the raise is no more than the sale at the start price.
 */
export function segmentFor(sale, startPrice, raise) {
  const r = Number(raise), n = Number(sale);
  if (!(n > 0) || !(startPrice > 0) || !(r > startPrice * n)) return null;
  const vt = (r * n) / (r - startPrice * n);
  const vq = startPrice * vt;
  if (!Number.isFinite(vt) || vq < 1 || vt > 2 ** 60) return null;
  return [sale, BigInt(Math.round(vq)), BigInt(Math.ceil(vt))];
}

/** Validates a config the way the program does; returns its computed fields or { error }. */
export function previewConfig(p) {
  const segments = [];
  let prevEnd = 0n, q0 = 0n;
  for (const [end, vq, vt] of p.segments) {
    const len = end - prevEnd;
    if (end <= prevEnd || vq === 0n || vq > 1n << 48n || vt > 1n << 60n || vt <= len) return { error: "segment out of bounds" };
    const s = { end, vq, vt, q0 };
    const next = q0 + segQ(s, len);
    if (next >= 1n << 63n) return { error: "the curve raises too much" };
    segments.push(s);
    q0 = next; prevEnd = end;
  }
  const last = segments[segments.length - 1];
  const rest = last.vt - (last.end - segStart({ segments }, segments.length - 1));
  const poolQuote = q0 - bpsDown(q0, p.migrationFeeBps);
  const a = (poolQuote * rest) / last.vt;
  const poolTokens = (a * rest) / last.vq;
  if (a < 1n << 20n || poolTokens < 1n << 20n) return { error: "the pool would be too small" };
  const needed = prevEnd + poolTokens + p.vestAmount;
  return { segments, saleAmount: prevEnd, threshold: q0, poolTokens, needed };
}

// --------------------------------------------------------- instructions

/** create_config: `p` has the 20 numbers by name, `segments` as [end, vq, vt]. */
export function createConfigIx(partner, id, quoteMint, feeRecipient, leftoverReceiver, p) {
  const nums = PARAM_NAMES.map((n) => (n === "feeMode"
    ? p.feeMode | (p.baseFees ? BASE_FEES : 0n) | (p.referrerAllowlist ? REFERRER_ALLOWLIST : 0n) | ((p.holderShareBps ?? 0n) << HOLDER_SHARE_SHIFT)
      | (p.cpmm ? GRADUATE_CPMM | (p.cpmm.burnLp ? BURN_LP : 0n) | (p.cpmm.index << CPMM_INDEX_SHIFT) : 0n)
      | (p.token2022 ? TOKEN_2022 : 0n)
    : p[n]));
  const segs = p.segments.flatMap(([e, vq, vt]) => [e, vq, vt]);
  return ix(PROGRAM_ID, [w(configAddress(partner, id)), ws(partner), r(quoteMint), r(SystemProgram.programId)],
    bytes(0, id, feeRecipient, leftoverReceiver, ...nums, p.segments.length, ...segs));
}

function field(text, n) {
  const out = new Uint8Array(n);
  out.set(new TextEncoder().encode(text));
  return out;
}

/** Token Metadata limits UTF-8 bytes. Never silently truncate a field. */
export function validateMetadata(meta) {
  for (const [field, limit] of Object.entries(META_LIMITS)) {
    const value = meta[field];
    if (typeof value !== "string" || (field !== "uri" && !value.trim())) {
      throw new Error(`Missing token ${field}.`);
    }
    if (Buffer.byteLength(value) > limit) throw new Error(`Token ${field} exceeds ${limit} UTF-8 bytes.`);
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid token ${field}.`);
  }
}

/**
 * A launch: creates the curve account, launches, and optionally makes the
 * creator's first buy in the same transaction (their token account for the
 * new mint is created in between). Returns { tx, curve (Keypair), keys }.
 */
export async function launchTx(conn, creator, config, meta, firstBuy) {
  validateMetadata(meta);
  const curve = Keypair.generate();
  const k = launchKeys(curve.publicKey, config.token2022);
  const len = (s) => new TextEncoder().encode(s).length;
  const tx = new Transaction();
  tx.add(SystemProgram.createAccount({
    fromPubkey: creator, newAccountPubkey: curve.publicKey, programId: PROGRAM_ID, space: CURVE_SIZE,
    lamports: await conn.getMinimumBalanceForRentExemption(CURVE_SIZE),
  }));
  const keys = config.token2022
    // Token-2022: the metadata goes in the mint, and the base program takes the metadata account's slot.
    ? [ws(curve.publicKey), r(config.address), ws(creator), w(k.mint), r(k.authority), w(k.baseVault), w(k.quoteVault),
      r(config.quoteMint), r(TOKEN_2022_PROGRAM_ID), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID)]
    : [ws(curve.publicKey), r(config.address), ws(creator), w(k.mint), r(k.authority), w(k.baseVault), w(k.quoteVault),
      r(config.quoteMint), w(k.metadata), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID), r(METADATA_PROGRAM_ID)];
  // Policy 2 names the partner, unless the partner is the creator (already listed).
  if (config.metadataPolicy === 2n && !config.partner.equals(creator)) keys.push(r(config.partner));
  tx.add(ix(PROGRAM_ID, keys, bytes(1, len(meta.name), len(meta.symbol), len(meta.uri),
    field(meta.name, 32), field(meta.symbol, 16), field(meta.uri, 200))));
  if (firstBuy && firstBuy.maxIn > 0n) {
    tx.add(createAtaIx(creator, creator, k.mint, k.baseProgram));
    addAll(tx, wrapIfNative(creator, config.quoteMint, firstBuy.maxIn));
    tx.add(tradeIx({ ...k, config: config.address }, creator, KIND.buyExactIn, firstBuy.maxIn, firstBuy.minOut,
      ata(creator, config.quoteMint), ata(creator, k.mint, k.baseProgram), null));
    if (config.quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(creator, NATIVE_MINT), creator));
  }
  return { tx, curve, keys: k };
}

export function decodeReferrerEntry(data, address) {
  if (!data || data.length < REFERRER_ENTRY_SIZE || u64(data, 0) !== REFERRER_MAGIC) return null;
  return { address, config: key(data, 8), owner: key(data, 40) };
}

/** The allow-list entries of a config (one read, filtered on the chain). */
export async function fetchReferrerEntries(conn, config) {
  const list = await rateLimited(() => conn.getProgramAccounts(PROGRAM_ID, {
    filters: [{ dataSize: REFERRER_ENTRY_SIZE }, { memcmp: { offset: 8, bytes: config.toBase58() } }],
  }));
  return list.map(({ pubkey, account }) => decodeReferrerEntry(account.data, pubkey)).filter(Boolean);
}

// ---------------------------------------------------------- holder rewards

export const holderPosition = (curve, owner) => pda([enc("holder"), curve.toBytes(), owner.toBytes()], PROGRAM_ID);
export const holderVault = (curve) => pda([enc("holder-vault"), curve.toBytes()], PROGRAM_ID);

export function decodeHolder(data, address) {
  if (!data || data.length < HOLDER_SIZE || u64(data, 0) !== HOLDER_MAGIC) return null;
  return {
    address, curve: key(data, 8), owner: key(data, 40), staked: u64(data, 72),
    snapshot: (u64(data, 88) << 64n) | u64(data, 80), pending: u64(data, 96), unlockSlot: u64(data, 104),
    inactive: u64(data, 120), activateSlot: u64(data, 128),
  };
}

/** What a position can claim now: its pending, plus its active stake's share since its snapshot. */
export const holderClaimable = (curve, pos) => pos.pending + shareOf(curve.holderAcc - pos.snapshot, pos.staked);

/** A stake waiting to start earning: "waiting" before its slot, "due" once a claim (or stake, or unstake) would activate it, else null. */
export const holderActivation = (pos, slot) => !pos || pos.inactive === 0n ? null : BigInt(slot) >= pos.activateSlot ? "due" : "waiting";

/** holder_stake (14): from the owner's account for the mint into the holder vault. */
export function holderStakeTx(l, owner, amount) {
  return new Transaction().add(ix(PROGRAM_ID, [
    w(l.curve), r(l.config), ws(owner), w(holderPosition(l.curve, owner)), w(ata(owner, l.mint, l.baseProgram)), w(holderVault(l.curve)),
    r(l.authority), r(l.mint), r(l.baseProgram), r(SystemProgram.programId),
  ], bytes(14, amount)));
}

/** holder_unstake (15): back to the owner's account for the mint, once the lock has passed. */
export function holderUnstakeTx(l, owner, amount) {
  return new Transaction().add(createAtaIx(owner, owner, l.mint, l.baseProgram), ix(PROGRAM_ID, [
    w(l.curve), rs(owner), w(holderPosition(l.curve, owner)), w(ata(owner, l.mint, l.baseProgram)), w(holderVault(l.curve)), r(l.authority), r(l.baseProgram),
  ], bytes(15, amount)));
}

/** holder_claim (16): the position's rewards, in the quote, to the owner (unwrapped when SOL). */
export function holderClaimTx(l, quoteMint, owner) {
  const to = ata(owner, quoteMint);
  const tx = new Transaction().add(createAtaIx(owner, owner, quoteMint), ix(PROGRAM_ID, [
    w(l.curve), r(l.config), rs(owner), w(holderPosition(l.curve, owner)), w(to), w(l.quoteVault), r(l.authority), r(TOKEN_PROGRAM_ID),
  ], bytes(16)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(to, owner));
  return tx;
}

/**
 * An ESTIMATE of stakers' yearly return from recent trades, not a promise:
 * the holder share of the fees `trades` paid (those over the minimum stake),
 * spread over the time they span and scaled to a year, divided by what the
 * staked tokens are worth at `price` (quote units per token unit). Returns
 * { rate (a fraction a year), perYear (quote units), spanSeconds, trades } or
 * null when there is too little to go on.
 */
export function holderEstimate(c, curve, trades, price) {
  if (!(c.holderShareBps > 0n) || curve.holderStaked < minStaked(c) || trades.length < 2) return null;
  const span = trades[trades.length - 1].time - trades[0].time;
  if (!(span > 0)) return null;
  const fees = trades.reduce((a, t) => a + (t.feeInBase ? 0n : t.fee), 0n);
  const perSecond = Number(bpsDown(fees, c.holderShareBps)) / span;
  const perYear = perSecond * 365 * 24 * 3600;
  const staked = Number(curve.holderStaked) * price;
  return staked > 0 ? { rate: perYear / staked, perYear, spanSeconds: span, trades: trades.length } : null;
}

/** A config's allow-list entry for referrer accounts owned by `owner`. */
export const referrerEntry = (config, owner) => pda([enc("referrer"), config.toBytes(), owner.toBytes()], PROGRAM_ID);

/** The partner allows token accounts owned by `owner` as referrers (configs with REFERRER_ALLOWLIST). */
export const allowReferrerTx = (config, partner, owner) => new Transaction().add(new TransactionInstruction({ programId: PROGRAM_ID,
  keys: [r(config), ws(partner), w(referrerEntry(config, owner)), r(SystemProgram.programId)],
  data: Buffer.concat([Buffer.from(bytes(12)), owner.toBuffer()]) }));

/** The partner removes an allowed referrer; the entry's rent comes back. */
export const revokeReferrerTx = (config, partner, owner) => new Transaction().add(ix(PROGRAM_ID,
  [r(config), ws(partner), w(referrerEntry(config, owner))], bytes(13)));

export function tradeIx(l, trader, kind, a, b, traderQuote, traderBase, referrer, entry) {
  const keys = [w(l.curve), r(l.config), rs(trader), w(traderQuote), w(traderBase), w(l.baseVault), w(l.quoteVault),
    r(l.authority), r(TOKEN_PROGRAM_ID)];
  if (referrer) keys.push(w(referrer));
  if (referrer && entry) keys.push(r(entry));
  keys.push(...t22Tail(l.baseProgram ?? TOKEN_PROGRAM_ID));
  return ix(PROGRAM_ID, keys, bytes(kind, a, b));
}

/**
 * A trade from the wallet's associated token accounts, creating them when
 * missing and wrapping SOL first (unwrapping after) when the quote is SOL.
 */
export function tradeTx(l, quoteMint, trader, kind, a, b, referrer, entry) {
  const tx = new Transaction();
  const buy = kind === KIND.buyExactIn || kind === KIND.buyExactOut;
  tx.add(createAtaIx(trader, trader, quoteMint), createAtaIx(trader, trader, l.mint, l.baseProgram));
  if (buy) addAll(tx, wrapIfNative(trader, quoteMint, kind === KIND.buyExactIn ? a : b));
  tx.add(tradeIx(l, trader, kind, a, b, ata(trader, quoteMint), ata(trader, l.mint, l.baseProgram), referrer, entry));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(trader, quoteMint), trader));
  return tx;
}

export const claimCreatorIx = (l, who, to) => ix(PROGRAM_ID,
  [w(l.curve), r(l.config), rs(who), w(to), w(l.quoteVault), r(l.authority), r(TOKEN_PROGRAM_ID)], bytes(6));
export const claimPlatformIx = (l, who, to) => ix(PROGRAM_ID,
  [w(l.curve), r(l.config), rs(who), w(to), w(l.quoteVault), r(l.authority), r(TOKEN_PROGRAM_ID)], bytes(7));
export const claimVestingIx = (l, who, to) => ix(PROGRAM_ID,
  [w(l.curve), r(l.config), rs(who), w(to), w(l.baseVault), r(l.authority), r(l.baseProgram ?? TOKEN_PROGRAM_ID)], bytes(9));

/** Claims quote fees into the claimer's associated account (unwrapped when SOL). */
export function claimTx(l, quoteMint, who, platform) {
  const to = ata(who, quoteMint);
  const tx = new Transaction().add(createAtaIx(who, who, quoteMint), (platform ? claimPlatformIx : claimCreatorIx)(l, who, to));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(to, who));
  return tx;
}

export const claimCreatorBaseIx = (l, who, to) => ix(PROGRAM_ID,
  [w(l.curve), r(l.config), rs(who), w(to), w(l.baseVault), r(l.authority), r(l.baseProgram ?? TOKEN_PROGRAM_ID)], bytes(10));
export const claimPlatformBaseIx = (l, who, to) => ix(PROGRAM_ID,
  [w(l.curve), r(l.config), rs(who), w(to), w(l.baseVault), r(l.authority), r(l.baseProgram ?? TOKEN_PROGRAM_ID)], bytes(11));

/** Claims base fees (base-fee configs) into the claimer's account for the mint. */
export function claimBaseTx(l, who, platform) {
  const to = ata(who, l.mint, l.baseProgram);
  return new Transaction().add(createAtaIx(who, who, l.mint, l.baseProgram), (platform ? claimPlatformBaseIx : claimCreatorBaseIx)(l, who, to));
}

export function graduateTx(l, config, payer) {
  const p = poolKeys(l.mint);
  const leftover = ata(config.leftoverReceiver, l.mint, l.baseProgram);
  return new Transaction().add(
    createAtaIx(payer, config.leftoverReceiver, l.mint, l.baseProgram),
    ix(PROGRAM_ID, [
      w(l.curve), r(config.address), ws(payer), r(l.mint), r(l.authority), w(l.baseVault), w(l.quoteVault),
      r(config.quoteMint), w(leftover), r(TOKEN_PROGRAM_ID), r(SystemProgram.programId), r(POOL_PROGRAM_ID),
      w(p.pool), r(p.authority), w(p.baseVault), w(p.quoteVault), w(p.creatorPosition), w(p.platformPosition),
      ...t22Tail(l.baseProgram),
    ], bytes(8)));
}

// ------------------------------------------------------- Raydium CPMM

const u16be = (n) => Uint8Array.of(Number(n) >> 8, Number(n) & 0xff);
const lt = (a, b) => { const x = a.toBytes(), y = b.toBytes(); for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };

export function cpmmConfigAddress(index) {
  if (index < 0n || index > 65535n) throw new RangeError("Invalid CPMM fee tier.");
  return pda([enc("amm_config"), u16be(index)], CPMM_PROGRAM_ID);
}

/** CPMM's accounts for a launch's pool on AmmConfig `index` (mints in CPMM's byte order). */
export function cpmmKeys(l, quoteMint, index) {
  const ammConfig = cpmmConfigAddress(index);
  const [mint0, mint1] = lt(l.mint, quoteMint) ? [l.mint, quoteMint] : [quoteMint, l.mint];
  // The launch's own pool-state address, which only the launchpad can sign for (review C-1).
  const pool = pda([enc("cpmm_pool"), l.curve.toBytes()], PROGRAM_ID);
  const lpMint = pda([enc("pool_lp_mint"), pool.toBytes()], CPMM_PROGRAM_ID);
  return {
    ammConfig, pool, lpMint, mint0, mint1,
    program0: mint0.equals(quoteMint) ? TOKEN_PROGRAM_ID : baseProgramOf(l),
    program1: mint1.equals(quoteMint) ? TOKEN_PROGRAM_ID : baseProgramOf(l),
    authority: pda([enc("vault_and_lp_mint_auth_seed")], CPMM_PROGRAM_ID),
    lpAccount: ata(l.authority, lpMint),
    vault0: pda([enc("pool_vault"), pool.toBytes(), mint0.toBytes()], CPMM_PROGRAM_ID),
    vault1: pda([enc("pool_vault"), pool.toBytes(), mint1.toBytes()], CPMM_PROGRAM_ID),
    observation: pda([enc("observation"), pool.toBytes()], CPMM_PROGRAM_ID),
    feeShare: pda([enc("creator_fee_share"), l.authority.toBytes(), ammConfig.toBytes()], CPMM_PROGRAM_ID),
  };
}

/** The AmmConfig's create-pool fee (lamports), from its account data. */
export const cpmmCreatePoolFee = (data) => u64(data, 36);

/** graduate_cpmm: the payer lends the create-pool fee and CPMM's rents, and gets the change back. */
export function graduateCpmmTx(l, config, payer) {
  const k = cpmmKeys(l, config.quoteMint, config.cpmmIndex);
  const leftover = ata(config.leftoverReceiver, l.mint, l.baseProgram);
  return new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    createAtaIx(payer, config.leftoverReceiver, l.mint, l.baseProgram),
    ix(PROGRAM_ID, [
      w(l.curve), r(config.address), ws(payer), r(l.mint), w(l.authority), w(l.baseVault), w(l.quoteVault),
      r(config.quoteMint), w(leftover), r(TOKEN_PROGRAM_ID), r(SystemProgram.programId), r(CPMM_PROGRAM_ID),
      r(k.ammConfig), r(k.authority), w(k.pool), w(k.lpMint), w(k.lpAccount), w(k.vault0), w(k.vault1),
      w(CPMM_FEE_RECEIVER), w(k.observation), r(ATA_PROGRAM_ID), ...t22Tail(l.baseProgram),
    ], bytes(17)));
}

/** claim_cpmm_fees (anyone): creates the curve authority's two associated accounts if needed (the caller pays), then collects. */
export function claimCpmmFeesTx(l, config, payer, sweepOnly = false) {
  const k = cpmmKeys(l, config.quoteMint, config.cpmmIndex);
  return new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    createAtaIx(payer, l.authority, l.mint, l.baseProgram),
    createAtaIx(payer, l.authority, config.quoteMint),
    ix(PROGRAM_ID, [
      w(l.curve), r(config.address), w(l.authority), w(l.baseVault), w(l.quoteVault), r(l.mint), r(config.quoteMint),
      r(TOKEN_PROGRAM_ID), r(SystemProgram.programId), r(CPMM_PROGRAM_ID), r(k.authority), w(k.pool), r(k.ammConfig),
      w(k.vault0), w(k.vault1), w(ata(l.authority, l.mint, l.baseProgram)), w(ata(l.authority, config.quoteMint)), r(ATA_PROGRAM_ID), r(k.feeShare),
      ...t22Tail(l.baseProgram),
    ], sweepOnly ? bytes(18, 1) : bytes(18)));
}

export function vestTx(l, creator) {
  return new Transaction().add(createAtaIx(creator, creator, l.mint, l.baseProgram), claimVestingIx(l, creator, ata(creator, l.mint, l.baseProgram)));
}

/**
 * A pool swap; `lpEnabled` (decodePool's) adds the LP state the swap then
 * needs. The pool v3 builders take the base mint's program last
 * (Token-2022 for a Token-2022 launch's pool).
 */
export function swapTx(mint, quoteMint, trader, side, amount, minOut, lpEnabled = false, baseProgram = TOKEN_PROGRAM_ID) {
  const p = poolKeys(mint);
  const tx = new Transaction().add(createAtaIx(trader, trader, quoteMint), createAtaIx(trader, trader, mint, baseProgram));
  if (side === 0) addAll(tx, wrapIfNative(trader, quoteMint, amount));
  const keys = [w(p.pool), r(p.authority), w(p.baseVault), w(p.quoteVault), rs(trader),
    w(ata(trader, quoteMint)), w(ata(trader, mint, baseProgram)), r(TOKEN_PROGRAM_ID)];
  if (lpEnabled) keys.push(w(p.lpState));
  keys.push(...t22Tail(baseProgram));
  tx.add(ix(POOL_PROGRAM_ID, keys, bytes(1, side, amount, minOut)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(trader, quoteMint), trader));
  return tx;
}

export function addLiquidityTx(mint, quoteMint, owner, maxQuote, maxBase, minShares, baseProgram = TOKEN_PROGRAM_ID) {
  const p = poolKeys(mint);
  const tx = new Transaction().add(createAtaIx(owner, owner, quoteMint));
  addAll(tx, wrapIfNative(owner, quoteMint, maxQuote));
  tx.add(ix(POOL_PROGRAM_ID, [w(p.pool), w(positionAddress(p.pool, owner)), ws(owner), w(ata(owner, quoteMint)),
    w(ata(owner, mint, baseProgram)), w(p.baseVault), w(p.quoteVault), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID), ...t22Tail(baseProgram)],
  bytes(2, maxQuote, maxBase, minShares)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(owner, quoteMint), owner));
  return tx;
}

export function removeLiquidityTx(mint, quoteMint, owner, shares, minQuote, minBase, baseProgram = TOKEN_PROGRAM_ID) {
  const p = poolKeys(mint);
  const tx = new Transaction().add(createAtaIx(owner, owner, quoteMint), createAtaIx(owner, owner, mint, baseProgram));
  tx.add(ix(POOL_PROGRAM_ID, [w(p.pool), w(positionAddress(p.pool, owner)), rs(owner), w(ata(owner, quoteMint)),
    w(ata(owner, mint, baseProgram)), w(p.baseVault), w(p.quoteVault), r(p.authority), r(TOKEN_PROGRAM_ID), ...t22Tail(baseProgram)],
  bytes(3, shares, minQuote, minBase)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(owner, quoteMint), owner));
  return tx;
}

/** Claims a position's pool fees (a locked one, or the owner's own). */
export function poolClaimTx(mint, quoteMint, position, owner) {
  const p = poolKeys(mint);
  const to = ata(owner, quoteMint);
  const tx = new Transaction().add(createAtaIx(owner, owner, quoteMint),
    ix(POOL_PROGRAM_ID, [w(p.pool), w(position), rs(owner), w(to), w(p.quoteVault), r(p.authority), r(TOKEN_PROGRAM_ID)], bytes(4)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(to, owner));
  return tx;
}

// ------------------------------------------------------------- LP tokens

/** Turns a pool's liquidity into SPL LP tokens (once per pool; anyone may). */
export function enableLpTx(mint, payer) {
  const p = poolKeys(mint);
  return new Transaction().add(ix(POOL_PROGRAM_ID, [w(p.pool), w(p.lpState), w(p.lpMint), w(p.stakeVault), r(p.authority),
    ws(payer), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID)], bytes(5)));
}

/** Adds liquidity for LP tokens, into the owner's associated LP account. */
export function addLiquidityLpTx(mint, quoteMint, owner, maxQuote, maxBase, minLp, baseProgram = TOKEN_PROGRAM_ID) {
  const p = poolKeys(mint);
  const tx = new Transaction().add(createAtaIx(owner, owner, quoteMint), createAtaIx(owner, owner, p.lpMint));
  addAll(tx, wrapIfNative(owner, quoteMint, maxQuote));
  tx.add(ix(POOL_PROGRAM_ID, [w(p.pool), w(p.lpState), w(p.lpMint), rs(owner), w(ata(owner, quoteMint)), w(ata(owner, mint, baseProgram)),
    w(ata(owner, p.lpMint)), w(p.baseVault), w(p.quoteVault), r(p.authority), r(TOKEN_PROGRAM_ID), ...t22Tail(baseProgram)], bytes(6, maxQuote, maxBase, minLp)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(owner, quoteMint), owner));
  return tx;
}

/** Burns LP tokens for their share of the reserves. */
export function removeLiquidityLpTx(mint, quoteMint, owner, lp, minQuote, minBase, baseProgram = TOKEN_PROGRAM_ID) {
  const p = poolKeys(mint);
  const tx = new Transaction().add(createAtaIx(owner, owner, quoteMint), createAtaIx(owner, owner, mint, baseProgram));
  tx.add(ix(POOL_PROGRAM_ID, [w(p.pool), w(p.lpState), w(p.lpMint), rs(owner), w(ata(owner, p.lpMint)), w(ata(owner, quoteMint)),
    w(ata(owner, mint, baseProgram)), w(p.baseVault), w(p.quoteVault), r(p.authority), r(TOKEN_PROGRAM_ID), ...t22Tail(baseProgram)], bytes(7, lp, minQuote, minBase)));
  if (quoteMint.equals(NATIVE_MINT)) tx.add(closeAccountIx(ata(owner, quoteMint), owner));
  return tx;
}

/** Stakes LP tokens into the owner's position, to earn their whole share of fees. */
export function stakeTx(mint, owner, lp) {
  const p = poolKeys(mint);
  return new Transaction().add(ix(POOL_PROGRAM_ID, [w(p.pool), w(p.lpState), w(positionAddress(p.pool, owner)), ws(owner),
    w(ata(owner, p.lpMint)), w(p.stakeVault), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID)], bytes(8, lp)));
}

/** Unstakes LP tokens from the owner's position. */
export function unstakeTx(mint, owner, lp) {
  const p = poolKeys(mint);
  return new Transaction().add(createAtaIx(owner, owner, p.lpMint), ix(POOL_PROGRAM_ID, [w(p.pool), w(p.lpState),
    w(positionAddress(p.pool, owner)), rs(owner), w(ata(owner, p.lpMint)), w(p.stakeVault), r(p.authority), r(TOKEN_PROGRAM_ID)], bytes(9, lp)));
}

// --------------------------------------------------------- SPL helpers

/** CreateIdempotent: `owner`'s associated token account for `mint`, if missing. */
export function createAtaIx(payer, owner, mint, program = TOKEN_PROGRAM_ID) {
  return ix(ATA_PROGRAM_ID, [ws(payer), w(ata(owner, mint, program)), r(owner), r(mint), r(SystemProgram.programId), r(program)],
    Buffer.from([1]));
}

/** When the quote is SOL: moves `lamports` into the wallet's wrapped-SOL account and syncs it. */
export function wrapIfNative(owner, quoteMint, lamports) {
  if (!quoteMint.equals(NATIVE_MINT)) return [];
  const acc = ata(owner, NATIVE_MINT);
  return [
    createAtaIx(owner, owner, NATIVE_MINT),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: acc, lamports }),
    ix(TOKEN_PROGRAM_ID, [w(acc)], Buffer.from([17])),
  ];
}

/** Adds `list` to `tx` (Transaction.add refuses an empty list). */
function addAll(tx, list) {
  if (list.length) tx.add(...list);
  return tx;
}

export const closeAccountIx = (acc, owner) => ix(TOKEN_PROGRAM_ID, [w(acc), w(owner), rs(owner)], Buffer.from([9]));

export const tokenAmount = (data) => (data && data.length >= 72 ? u64(data, 64) : 0n);

// ---------------------------------------------------------------- reads

export async function fetchConfigs(conn) {
  const list = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: CONFIG_SIZE }] });
  return list.map(({ pubkey, account }) => decodeConfig(account.data, pubkey)).filter(Boolean);
}

export async function fetchCurves(conn) {
  const list = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: CURVE_SIZE }] });
  return list.map(({ pubkey, account }) => decodeCurve(account.data, pubkey)).filter(Boolean);
}

export async function fetchBalance(conn, owner, mint, program = TOKEN_PROGRAM_ID) {
  const a = await conn.getAccountInfo(ata(owner, mint, program));
  return tokenAmount(a?.data);
}

/** The metadata account's name and symbol (Borsh strings after key, update authority and mint). */
export function decodeMetadata(data) {
  if (!data || data.length < 70) return null;
  const view = new DataView(data.buffer, data.byteOffset);
  let at = 65;
  const str = () => {
    const n = view.getUint32(at, true);
    const s = new TextDecoder().decode(data.slice(at + 4, at + 4 + n)).replace(/\0+$/, "");
    at += 4 + n;
    return s;
  };
  return { updateAuthority: key(data, 1), name: str(), symbol: str(), uri: str() };
}

/**
 * A Token-2022 mint's TokenMetadata extension (the launchpad's Token-2022
 * launches keep their metadata in the mint): { updateAuthority (null when
 * none), name, symbol, uri }, or null. The extensions follow the mint
 * padded to 165 bytes and its account-type byte (1): type u16, length u16,
 * value; TokenMetadata is type 19.
 */
export function decodeMintMetadata(data) {
  if (!data || data.length < 170 || data[165] !== 1) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  for (let at = 166; at + 4 <= data.length;) {
    const type = view.getUint16(at, true), len = view.getUint16(at + 2, true);
    if (type === 19 && at + 4 + len <= data.length) {
      let p = at + 4 + 64; // the update authority, then the mint
      const str = () => {
        const n = view.getUint32(p, true);
        const out = new TextDecoder().decode(data.slice(p + 4, p + 4 + n));
        p += 4 + n;
        return out;
      };
      const auth = key(data, at + 4);
      return { updateAuthority: auth.equals(PublicKey.default) ? null : auth, name: str(), symbol: str(), uri: str() };
    }
    if (type === 0) break; // uninitialized: the end
    at += 4 + len;
  }
  return null;
}

/** Where a launch's metadata is: the mint for a Token-2022 launch, else Metaplex's account. */
export const metadataAccount = (l) => (l.token2022 ? l.mint : l.metadata);
/** Its name, symbol and URI from that account's data. */
export const decodeLaunchMetadata = (l, data) => (l.token2022 ? decodeMintMetadata(data) : decodeMetadata(data));

/** A Token-2022 launch's mint size, with the metadata in it (SPEC-v3): its rent is part of the launch's. */
export const token2022MintSize = (name, symbol, uri) => {
  const len = (x) => new TextEncoder().encode(x).length;
  return 318 + len(name) + len(symbol) + len(uri);
};

/**
 * The curve trades in a transaction, read from the program's own log: each
 * trade instruction (kinds 2–5) logs `tokens, quote, fee, rate, referral`,
 * where `quote` is what the curve's reserve moved, before fees. Returns
 * [{ signature, time, kind, buy, tokens, quote, fee, trader }] in instruction order.
 */
export function tradesIn(signature, tx) {
  if (!tx?.meta || tx.meta.err) return [];
  const msg = tx.transaction.message;
  const keys = msg.staticAccountKeys ?? msg.accountKeys;
  const ixs = msg.compiledInstructions
    .filter((i) => keys[i.programIdIndex].equals(PROGRAM_ID) && i.data[0] >= 2 && i.data[0] <= 5);
  const logs = (tx.meta.logMessages ?? [])
    .map((l) => l.match(/^Program log: 0x([0-9a-f]+), 0x([0-9a-f]+), 0x([0-9a-f]+), 0x([0-9a-f]+), 0x([0-9a-f]+)$/))
    .filter(Boolean);
  return ixs.slice(0, logs.length).map((ins, i) => {
    const [tokens, quote, fee] = logs[i].slice(1, 4).map((h) => BigInt(`0x${h}`));
    const kind = ins.data[0];
    return { signature, time: tx.blockTime ?? 0, kind, buy: kind <= 3, tokens, quote, fee, trader: keys[ins.accountKeyIndexes[2]] };
  });
}

/** A launch's recent curve trades (newest `limit` transactions), oldest first. */
/** Retries `call` while the RPC says it is rate-limited, waiting longer each time. */
export async function rateLimited(call, tries = 6, wait = 1_000) {
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (e) {
      if (i + 1 >= tries || !/429|Too many requests/i.test(String(e?.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, wait * 2 ** i));
    }
  }
}

/**
 * A curve's trades, newest `limit` signatures. Transactions are read one at a
 * time (the public RPC rate-limits batches of getTransaction), each retried
 * while rate-limited, and only once when given the same `cache`.
 */
export async function fetchTrades(conn, curve, limit = 50, cache = new Map()) {
  const sigs = (await rateLimited(() => conn.getSignaturesForAddress(curve, { limit }))).filter((s) => !s.err).map((s) => s.signature);
  const out = [];
  for (const sig of sigs) {
    // A transaction never changes once confirmed: read each one once (`cache`: signature → its trades).
    if (!cache.has(sig)) {
      const tx = await rateLimited(() => conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }));
      if (!tx) continue; // not indexed yet: read it next time
      cache.set(sig, tradesIn(sig, tx));
    }
    out.push(...cache.get(sig));
  }
  return out.sort((a, b) => a.time - b.time);
}

// ------------------------------------------------- priority fees and limits

/** The most priority fee the client adds to one transaction: 0.001 SOL. */
export const PRIORITY_CAP_LAMPORTS = 1_000_000n;
/** The most compute a transaction may ask for. */
export const MAX_COMPUTE_UNITS = 1_400_000;

/**
 * The compute-unit price (micro-lamports) for a priority `level` from
 * recent fees (getRecentPrioritizationFees' `prioritizationFee`s): "off"
 * pays none; "normal" the median of the recent non-zero fees; "fast" their
 * 75th percentile. No recent non-zero fee: none.
 */
export function priorityPrice(samples, level) {
  if (level === "off") return 0n;
  const fees = samples.map((s) => BigInt(s.prioritizationFee)).filter((f) => f > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!fees.length) return 0n;
  const at = level === "fast" ? Math.ceil(fees.length * 0.75) - 1 : Math.ceil(fees.length * 0.5) - 1;
  return fees[Math.max(0, at)];
}

/** The compute-unit limit for `used` units (simulated): a 15% margin and 10,000 more, at most MAX_COMPUTE_UNITS. */
export const unitsFor = (used) => Math.min(MAX_COMPUTE_UNITS, Math.ceil(Number(used) * 1.15) + 10_000);

/**
 * The price, lowered so `units` at that price cost at most `cap` lamports,
 * and what it costs: { microLamports, lamports } (lamports rounded up, as
 * the runtime charges them).
 */
export function cappedPrice(units, microLamports, cap = PRIORITY_CAP_LAMPORTS) {
  const u = BigInt(units);
  let p = BigInt(microLamports);
  const cost = (p) => (u * p + 999_999n) / 1_000_000n;
  if (u > 0n && cost(p) > cap) p = (cap * 1_000_000n) / u;
  return { microLamports: p, lamports: cost(p) };
}

const isComputeBudget = (i) => i.programId.equals(ComputeBudgetProgram.programId);

/**
 * `tx`'s instructions with its compute-budget instructions replaced by a
 * unit limit and, if the price isn't 0, a unit price, first.
 */
export function withComputeBudget(tx, units, microLamports) {
  const rest = tx.instructions.filter((i) => !isComputeBudget(i));
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units })];
  if (microLamports > 0n) budget.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
  tx.instructions = [...budget, ...rest];
  return tx;
}

/**
 * Sets `tx`'s compute limit and priority fee before it's signed (its fee
 * payer and blockhash set): simulates it for the units it uses (keeping a
 * limit it already has if the simulation fails), prices them from the
 * recent fees paid to write the accounts it writes, and caps the fee.
 * Returns { units, microLamports, lamports, simulated }.
 */
export async function setPriority(conn, tx, level, cap = PRIORITY_CAP_LAMPORTS, { requireSimulation = false } = {}) {
  const given = tx.instructions.find((i) => isComputeBudget(i) && i.data[0] === 2);
  let units = given ? given.data.readUInt32LE(1) : 200_000 * tx.instructions.filter((i) => !isComputeBudget(i)).length;
  let simulated = false;
  try {
    withComputeBudget(tx, MAX_COMPUTE_UNITS, 0n);
    const { VersionedTransaction } = await import("@solana/web3.js");
    const sim = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true });
    if (requireSimulation && sim.value.err) {
      throw Object.assign(new Error(`Simulation failed: ${JSON.stringify(sim.value.err)}`), { logs: sim.value.logs });
    }
    if (!sim.value.err && sim.value.unitsConsumed) {
      units = unitsFor(sim.value.unitsConsumed);
      simulated = true;
    }
  } catch (error) {
    if (requireSimulation) throw error;
    // keep the limit it had
  }
  units = Math.min(units, MAX_COMPUTE_UNITS);
  let price = 0n;
  if (level !== "off") {
    const writable = [...new Set(tx.instructions.flatMap((i) => i.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58())))].slice(0, 128);
    const samples = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: writable.map((k) => new PublicKey(k)) });
    price = priorityPrice(samples, level);
  }
  const { microLamports, lamports } = cappedPrice(units, price, cap);
  withComputeBudget(tx, units, microLamports);
  return { units, microLamports, lamports, simulated };
}
