// The launchpad program's accounts, maths and transactions, shared by the
// page and its tests. Mirrors programs/launchpad.rt: every launch is a real
// SPL token, minted to the buyer's associated token account on a buy and
// burned on a sell.

import {
  Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import { Buffer } from "buffer";

export const PROGRAM_ID = new PublicKey("H2kFhnUoupgexVgoF2qNBJjovqxwGzdAWLA1QU8FeGCH");
export const CONFIG = new PublicKey("4yourJMcPGT12Xym2TS4iwFBdrkxmQByjvYveyMcrNSg");
export const CONFIG_SIZE = 96;
export const CURVE_SIZE = 280;
export const MINT_SIZE = 82;
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const DECIMALS = 6;
const CONFIG_MAGIC = 0x4749_464e_4f43_5452n;
const CURVE_MAGIC = 0x3256_5255_4345_5452n;

/** What the page offers by default when launching. */
export const DEFAULTS = {
  virtualSol: 30_000_000_000n,
  virtualTokens: 1_073_000_000_000_000n,
  forSale: 793_100_000_000_000n,
  creatorBps: 70n,
  sniperBps: 2000n,
  sniperSlots: 150n,
};
export const LIMITS = { maxSniperBps: 5000n, maxSniperSlots: 1500n };

export const ERRORS = {
  1: "unknown instruction", 2: "wrong number of accounts", 3: "duplicate account",
  4: "account not owned by the program", 5: "missing signature", 6: "account not writable",
  7: "bad instruction data", 8: "already initialized", 9: "wrong account type",
  11: "not your account", 12: "amount is zero",
  13: "price moved past your slippage limit", 14: "sold out: this launch graduated",
  15: "not enough tokens", 16: "SOL accounting mismatch", 17: "account too small",
  18: "launch settings out of bounds", 19: "wrong config", 20: "wrong system or token program",
  21: "wrong program address", 22: "token account or mint of another launch",
  23: "a call to another program failed",
};

// ------------------------------------------------------------- encoding

const u64 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset + at, 8).getBigUint64(0, true);

function words(tag, ...rest) {
  const out = new Uint8Array(8 * (1 + rest.length));
  const view = new DataView(out.buffer);
  [tag, ...rest].forEach((w, i) => view.setBigUint64(8 * i, BigInt(w), true));
  return out;
}

export function decodeConfig(data) {
  if (data.length < CONFIG_SIZE || u64(data, 0) !== CONFIG_MAGIC) return null;
  return {
    admin: new PublicKey(data.slice(8, 40)),
    recipient: new PublicKey(data.slice(40, 72)),
    platformBps: u64(data, 72),
    maxCreatorBps: u64(data, 80),
  };
}

export function decodeCurve(data) {
  if (data.length < CURVE_SIZE || u64(data, 0) !== CURVE_MAGIC) return null;
  const nameBytes = data.slice(128, 160);
  const end = nameBytes.indexOf(0);
  return {
    virtualSol: u64(data, 8),
    virtualTokens: u64(data, 16),
    realSol: u64(data, 24),
    realTokens: u64(data, 32),
    creatorFees: u64(data, 40),
    platformFees: u64(data, 48),
    baseLamports: u64(data, 56),
    creator: new PublicKey(data.slice(64, 96)),
    config: new PublicKey(data.slice(96, 128)),
    name: new TextDecoder().decode(end < 0 ? nameBytes : nameBytes.slice(0, end)),
    creatorBps: u64(data, 160),
    platformBps: u64(data, 168),
    launchSlot: u64(data, 176),
    sniperBps: u64(data, 184),
    sniperSlots: u64(data, 192),
    graduated: u64(data, 200) !== 0n,
    forSale: u64(data, 208),
    raisedSol: u64(data, 216),
    startVirtualSol: u64(data, 224),
    startVirtualTokens: u64(data, 232),
    mint: new PublicKey(data.slice(240, 272)),
  };
}

// ------------------------------------------------------------- addresses

/** The launch's SPL mint: the program address for ("mint", curve). */
export const mintOf = (curve) => PublicKey.findProgramAddressSync([Buffer.from("mint"), curve.toBuffer()], PROGRAM_ID)[0];
/** The mint's authority: the program address for ("authority", curve). */
export const authorityOf = (curve) => PublicKey.findProgramAddressSync([Buffer.from("authority"), curve.toBuffer()], PROGRAM_ID)[0];
/** `owner`'s associated token account for `mint`. */
export const tokenAccountOf = (owner, mint) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID)[0];

// --------------------------------------------------------------- maths

const ceilDiv = (a, b) => (a + b - 1n) / b;
export const bpsUp = (a, bps) => ceilDiv(a * bps, 10_000n);
export const bpsDown = (a, bps) => (a * bps) / 10_000n;

/** The anti-sniper fee at `slot`, in bps. */
export function sniperBps(c, slot) {
  const w = c.sniperSlots;
  if (w === 0n || slot >= c.launchSlot + w) return 0n;
  const elapsed = slot > c.launchSlot ? slot - c.launchSlot : 0n;
  return ceilDiv(c.sniperBps * (w - elapsed), w);
}

/** The whole fee rate at `slot`, in bps. */
export const feeBps = (c, slot) => c.creatorBps + c.platformBps + sniperBps(c, slot);

/**
 * What at most `solIn` lamports buy at `slot`: { tokensOut, net, fee, paid,
 * refund }, or null. `paid` is what leaves the wallet; `refund` is the part
 * of `solIn` not spent because the sale sells out.
 */
export function quoteBuy(c, solIn, slot) {
  if (c.graduated || c.realTokens === 0n || solIn <= 0n) return null;
  const rate = feeBps(c, slot);
  let fee = bpsUp(solIn, rate);
  let net = solIn - fee;
  let tokensOut = (c.virtualTokens * net) / (c.virtualSol + net);
  let refund = 0n;
  if (tokensOut >= c.realTokens) {
    tokensOut = c.realTokens;
    net = (c.virtualSol * tokensOut) / (c.virtualTokens - tokensOut) + 1n;
    fee = bpsUp(net, rate);
    if (net + fee > solIn) return null;
    refund = solIn - net - fee;
  }
  return tokensOut === 0n ? null : { tokensOut, net, fee, paid: net + fee, refund };
}

/** What selling `tokens` pays at `slot`: { solOut, gross, fee }, or null. */
export function quoteSell(c, tokens, slot) {
  if (tokens <= 0n) return null;
  const gross = (c.virtualSol * tokens) / (c.virtualTokens + tokens);
  if (gross > c.realSol) return null;
  const fee = bpsUp(gross, feeBps(c, slot));
  return fee >= gross ? null : { solOut: gross - fee, gross, fee };
}

/** SOL per whole token (6 decimals). */
export const priceSol = (c) => (Number(c.virtualSol) / 1e9) / (Number(c.virtualTokens) / 1e6);
/** Price × the virtual supply at launch, in SOL. */
export const marketCapSol = (c) => priceSol(c) * Number(c.startVirtualTokens) / 1e6;
/** Share of the sale sold so far, 0 to 1. */
export const progress = (c) => Number(c.forSale - c.realTokens) / Number(c.forSale);
/** A slippage floor: `amount` less `bps` basis points. */
export const withSlippage = (amount, bps = 100n) => amount - (amount * bps) / 10_000n;

// ------------------------------------------------------------- reading

export async function fetchConfig(conn, key = CONFIG) {
  const info = await conn.getAccountInfo(key);
  return info && info.owner.equals(PROGRAM_ID) ? decodeConfig(info.data) : null;
}

export async function fetchCurves(conn) {
  const accounts = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: CURVE_SIZE }] });
  return accounts
    .map(({ pubkey, account }) => {
      const c = decodeCurve(account.data);
      return c && { key: pubkey, lamports: account.lamports, ...c };
    })
    .filter(Boolean);
}

export async function fetchCurve(conn, key) {
  const info = await conn.getAccountInfo(key);
  const c = info && info.owner.equals(PROGRAM_ID) ? decodeCurve(info.data) : null;
  return c && { key, lamports: info.lamports, ...c };
}

/** `owner`'s balance of the launch's token, read from their SPL token account. */
export async function tokenBalance(conn, curve, owner) {
  const info = await conn.getAccountInfo(tokenAccountOf(owner, mintOf(curve)));
  return info && info.owner.equals(TOKEN_PROGRAM_ID) && info.data.length >= 72 ? u64(info.data, 64) : 0n;
}

/** The launch's mint supply: every token bought and not sold back. */
export async function tokenSupply(conn, curve) {
  const info = await conn.getAccountInfo(mintOf(curve));
  return info ? u64(info.data, 36) : 0n;
}

// -------------------------------------------------------- transactions

const ix = (keys, data) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.from(data) });
const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });

async function newProgramAccount(conn, payer, size) {
  const kp = Keypair.generate();
  const lamports = await conn.getMinimumBalanceForRentExemption(size);
  const create = SystemProgram.createAccount({
    fromPubkey: payer, newAccountPubkey: kp.publicKey, lamports, space: size, programId: PROGRAM_ID,
  });
  return { kp, create };
}

function configData(tag, platformBps, maxCreatorBps, recipient) {
  const data = new Uint8Array(56);
  data.set(words(tag, platformBps, maxCreatorBps));
  data.set(recipient.toBytes(), 24);
  return data;
}

/** Creates the platform's config: { tx, signers, config }. */
export async function initConfigTx(conn, admin, platformBps, maxCreatorBps, recipient, configKp) {
  const lamports = await conn.getMinimumBalanceForRentExemption(CONFIG_SIZE);
  const create = SystemProgram.createAccount({
    fromPubkey: admin, newAccountPubkey: configKp.publicKey, lamports, space: CONFIG_SIZE, programId: PROGRAM_ID,
  });
  const tx = new Transaction().add(create, ix([w(configKp.publicKey, true), r(admin, true)], configData(0, platformBps, maxCreatorBps, recipient)));
  return { tx, signers: [configKp], config: configKp.publicKey };
}

/** Changes the config's fees or recipient; only its admin can. */
export function updateConfigTx(admin, platformBps, maxCreatorBps, recipient, config = CONFIG) {
  return { tx: new Transaction().add(ix([w(config), r(admin, true)], configData(1, platformBps, maxCreatorBps, recipient))), signers: [] };
}

/** Launches a token, creating its SPL mint: { tx, signers, curve, mint }. */
export async function launchTx(conn, creator, name, params = {}) {
  const p = { ...DEFAULTS, ...params };
  const bytes = new TextEncoder().encode(name);
  if (bytes.length === 0 || bytes.length > 32) throw new Error("a name is 1 to 32 bytes");
  const { kp, create } = await newProgramAccount(conn, creator, CURVE_SIZE);
  const mintLamports = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  const data = new Uint8Array(96);
  data.set(words(2));
  data.set(bytes, 8);
  data.set(words(p.virtualSol, p.virtualTokens, p.forSale, p.creatorBps, p.sniperBps, p.sniperSlots, mintLamports), 40);
  const curve = kp.publicKey;
  const mint = mintOf(curve);
  const tx = new Transaction().add(create, ix([
    w(curve, true), r(CONFIG), w(creator, true), w(mint), r(authorityOf(curve)),
    r(SystemProgram.programId), r(TOKEN_PROGRAM_ID),
  ], data));
  return { tx, signers: [kp], curve, mint };
}

/** Creates `owner`'s associated token account for `mint` if it doesn't exist yet. */
export function createTokenAccountIx(payer, owner, mint) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [w(payer, true), w(tokenAccountOf(owner, mint)), r(owner), r(mint), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID)],
    data: Buffer.from([1]), // CreateIdempotent
  });
}

/**
 * Buys with at most `solIn` lamports: the program takes the SOL with a
 * system transfer and mints the tokens to the buyer's token account, which
 * this creates first if needed.
 */
export function buyTx(user, curve, solIn, minTokensOut) {
  const mint = mintOf(curve);
  const tx = new Transaction().add(
    createTokenAccountIx(user, user, mint),
    ix([
      w(curve), w(user, true), w(tokenAccountOf(user, mint)), w(mint), r(authorityOf(curve)),
      r(SystemProgram.programId), r(TOKEN_PROGRAM_ID),
    ], words(3, solIn, minTokensOut)),
  );
  return { tx, signers: [] };
}

/** Sells `tokens` back to the curve; the program burns them from the seller's token account. */
export function sellTx(user, curve, tokens, minSolOut) {
  const mint = mintOf(curve);
  const keys = [w(curve), w(user, true), w(tokenAccountOf(user, mint)), w(mint), r(TOKEN_PROGRAM_ID)];
  return { tx: new Transaction().add(ix(keys, words(4, tokens, minSolOut))), signers: [] };
}

export function claimCreatorFeesTx(creator, curve) {
  return { tx: new Transaction().add(ix([w(curve), w(creator, true)], words(5))), signers: [] };
}

export function claimPlatformFeesTx(recipient, curve, config = CONFIG) {
  return { tx: new Transaction().add(ix([w(curve), r(config), w(recipient, true)], words(6))), signers: [] };
}

/** The program's error message in a failed transaction's error, if any. */
export function explain(err) {
  const text = String(err?.message ?? err);
  const m = text.match(/custom program error: 0x([0-9a-f]+)/i) ?? text.match(/"Custom":\s*(\d+)/);
  if (!m) return text;
  const code = m[0].includes("0x") ? parseInt(m[1], 16) : Number(m[1]);
  return ERRORS[code] ?? text;
}
