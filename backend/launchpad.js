// The launchpad and pool programs' accounts, maths and transactions, shared
// by the backend and its tests. Mirrors programs/launchpad.rt and
// programs/pool.rt: every launch is a real SPL token with metadata, minted
// to the buyer's associated token account on a buy and burned on a sell;
// once sold out, it graduates into a pool where trading goes on.

import {
  Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import { Buffer } from "buffer";

export const PROGRAM_ID = new PublicKey("Aaae9YegJgeWkEDgeTiZinYLqcp1TX1e4RQKSt1ZYoiu");
/** The platform's config: the one config there is, at the program address for ("config"). */
export const CONFIG = PublicKey.findProgramAddressSync([Buffer.from("config")], PROGRAM_ID)[0];
/** The config launches used before the config was pinned; their fees are still claimed through it. */
export const OLD_CONFIG = new PublicKey("CC8bRfHxuPmB2xy3r1TLb9GgYqo23hL7FyDAzRDKSMp9");
export const POOL_PROGRAM_ID = new PublicKey("CTwqqteERsMoPD4v4UDi1ZQyaRcve4wvrJpCUD99aPk8");
export const METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const CONFIG_SIZE = 96;
export const CURVE_SIZE = 328;
export const POOL_SIZE = 112;
export const POOL_FEE_BPS = 25n;
export const MINT_SIZE = 82;
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const DECIMALS = 6;
const CONFIG_MAGIC = 0x4749_464e_4f43_5452n;
const CURVE_MAGIC = 0x3356_5255_4345_5452n;
const POOL_MAGIC = 0x3130_4c4f_4f50_5452n;

/** What the client offers by default when launching. */
export const DEFAULTS = {
  virtualSol: 30_000_000_000n,
  virtualTokens: 1_073_000_000_000_000n,
  forSale: 793_100_000_000_000n,
  creatorBps: 70n,
  sniperBps: 2000n,
  sniperSlots: 150n,
};
/** The metadata program's limits, in bytes. */
export const META_LIMITS = { name: 32, symbol: 10, uri: 200 };
export const LIMITS = { maxSniperBps: 5000n, maxSniperSlots: 1500n };

export const ERRORS = {
  1: "unknown instruction", 2: "wrong number of accounts", 3: "duplicate account",
  4: "account not owned by the program", 5: "missing signature", 6: "account not writable",
  7: "bad instruction data", 8: "already initialized", 9: "wrong account type",
  11: "not your account", 12: "amount is zero",
  13: "price moved past your slippage limit", 14: "sold out: trading moves to the pool",
  15: "not enough tokens", 16: "SOL accounting mismatch", 17: "account too small",
  18: "launch settings out of bounds", 19: "wrong config", 20: "wrong system or token program",
  21: "wrong program address", 22: "token account or mint of another launch",
  23: "a call to another program failed",
  24: "not sold out yet (or not the mint's authority)", 25: "already graduated",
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
    soldOut: u64(data, 200) !== 0n,
    forSale: u64(data, 208),
    raisedSol: u64(data, 216),
    startVirtualSol: u64(data, 224),
    startVirtualTokens: u64(data, 232),
    mint: new PublicKey(data.slice(240, 272)),
    poolTokens: u64(data, 280),
    pool: new PublicKey(data.slice(288, 320)),
    graduated: u64(data, 320) !== 0n,
  };
}

export function decodePool(data) {
  if (data.length < POOL_SIZE || u64(data, 0) !== POOL_MAGIC) return null;
  return {
    mint: new PublicKey(data.slice(8, 40)),
    vault: new PublicKey(data.slice(40, 72)),
    sol: u64(data, 72),
    tokens: u64(data, 80),
    baseLamports: u64(data, 88),
  };
}

// ------------------------------------------------------------- addresses

/** The launch's SPL mint: the program address for ("mint", curve). */
export const mintOf = (curve) => PublicKey.findProgramAddressSync([Buffer.from("mint"), curve.toBuffer()], PROGRAM_ID)[0];
/** The mint's authority: the program address for ("authority", curve). */
export const authorityOf = (curve) => PublicKey.findProgramAddressSync([Buffer.from("authority"), curve.toBuffer()], PROGRAM_ID)[0];
/** The mint's metadata account, under the Token Metadata program. */
export const metadataOf = (mint) =>
  PublicKey.findProgramAddressSync([Buffer.from("metadata"), METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], METADATA_PROGRAM_ID)[0];
/** A pool's vault owner: the program address for ("authority", pool) under the pool program. */
export const poolAuthorityOf = (pool) => PublicKey.findProgramAddressSync([Buffer.from("authority"), pool.toBuffer()], POOL_PROGRAM_ID)[0];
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
  if (c.soldOut || c.realTokens === 0n || solIn <= 0n) return null;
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
  if (c.soldOut || tokens <= 0n) return null;
  const gross = (c.virtualSol * tokens) / (c.virtualTokens + tokens);
  if (gross > c.realSol) return null;
  const fee = bpsUp(gross, feeBps(c, slot));
  return fee >= gross ? null : { solOut: gross - fee, gross, fee };
}

/** The pool allotment a launch fixes: ⌊(V0 − S) · S / V0⌋. */
export const poolAllotment = (virtualTokens, forSale) => ((virtualTokens - forSale) * forSale) / virtualTokens;

/** A pool swap: the fee comes off the input, the output rounds down. */
export function swapOut(amountIn, reserveIn, reserveOut) {
  const net = amountIn - bpsUp(amountIn, POOL_FEE_BPS);
  return (reserveOut * net) / (reserveIn + net);
}
/** Tokens `solIn` buys from pool `p`, or null. */
export const quotePoolBuy = (p, solIn) => { const t = solIn > 0n ? swapOut(solIn, p.sol, p.tokens) : 0n; return t > 0n ? t : null; };
/** SOL `tokens` sell for in pool `p`, or null. */
export const quotePoolSell = (p, tokens) => { const s = tokens > 0n ? swapOut(tokens, p.tokens, p.sol) : 0n; return s > 0n ? s : null; };
/** SOL per whole token in pool `p`. */
export const poolPriceSol = (p) => (Number(p.sol) / 1e9) / (Number(p.tokens) / 1e6);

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

export async function fetchPool(conn, key) {
  const info = await conn.getAccountInfo(key);
  const p = info && info.owner.equals(POOL_PROGRAM_ID) ? decodePool(info.data) : null;
  return p && { key, lamports: info.lamports, ...p };
}

/** The mint's metadata: { updateAuthority, name, symbol, uri, isMutable }, or null. */
export async function fetchMetadata(conn, mint) {
  const info = await conn.getAccountInfo(metadataOf(mint));
  if (!info || !info.owner.equals(METADATA_PROGRAM_ID) || info.data[0] !== 4) return null;
  const d = info.data;
  let at = 65;
  const str = () => {
    const n = new DataView(d.buffer, d.byteOffset + at, 4).getUint32(0, true);
    const v = new TextDecoder().decode(d.slice(at + 4, at + 4 + n)).replace(/\0+$/, "");
    at += 4 + n;
    return v;
  };
  const name = str(), symbol = str(), uri = str();
  const sellerFeeBps = d[at] | (d[at + 1] << 8);
  return {
    updateAuthority: new PublicKey(d.slice(1, 33)), mint: new PublicKey(d.slice(33, 65)),
    name, symbol, uri, sellerFeeBps, isMutable: d[at + 2] === 0 && d[at + 4] !== 0,
  };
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

/**
 * Creates the platform's config at CONFIG: { tx, signers, config }. Only the
 * platform admin compiled into the program may; it pays the rent.
 */
export async function initConfigTx(conn, admin, platformBps, maxCreatorBps, recipient) {
  const lamports = BigInt(await conn.getMinimumBalanceForRentExemption(CONFIG_SIZE));
  const data = new Uint8Array(64);
  data.set(configData(0, platformBps, maxCreatorBps, recipient));
  data.set(words(lamports), 56);
  const tx = new Transaction().add(ix([w(CONFIG), w(admin, true), r(SystemProgram.programId)], data));
  return { tx, signers: [], config: CONFIG };
}

/** Changes the config's fees or recipient; only its admin can. */
export function updateConfigTx(admin, platformBps, maxCreatorBps, recipient, config = CONFIG) {
  return { tx: new Transaction().add(ix([w(config), r(admin, true)], configData(1, platformBps, maxCreatorBps, recipient))), signers: [] };
}

/**
 * Launches a token, creating its SPL mint and its metadata (name, symbol,
 * URI; immutable): { tx, signers, curve, mint }.
 */
export async function launchTx(conn, creator, name, params = {}, meta = {}) {
  const p = { ...DEFAULTS, ...params };
  const enc = (s) => new TextEncoder().encode(s ?? "");
  const bytes = enc(name);
  const symbol = enc(meta.symbol ?? "RTL");
  const uri = enc(meta.uri ?? "");
  if (bytes.length === 0 || bytes.length > META_LIMITS.name) throw new Error("a name is 1 to 32 bytes");
  if (symbol.length === 0 || symbol.length > META_LIMITS.symbol) throw new Error("a symbol is 1 to 10 bytes");
  if (uri.length > META_LIMITS.uri) throw new Error("a URI is at most 200 bytes");
  const { kp, create } = await newProgramAccount(conn, creator, CURVE_SIZE);
  const mintLamports = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  const data = new Uint8Array(336);
  data.set(words(2));
  data.set(bytes, 8);
  data.set(words(p.virtualSol, p.virtualTokens, p.forSale, p.creatorBps, p.sniperBps, p.sniperSlots, mintLamports), 40);
  data.set(words(bytes.length, symbol.length, uri.length), 96);
  data.set(symbol, 120);
  data.set(uri, 136);
  const curve = kp.publicKey;
  const mint = mintOf(curve);
  const tx = new Transaction().add(create, ix([
    w(curve, true), r(CONFIG), w(creator, true), w(mint), r(authorityOf(curve)),
    r(SystemProgram.programId), r(TOKEN_PROGRAM_ID), w(metadataOf(mint)), r(METADATA_PROGRAM_ID),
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

/**
 * Graduates a sold-out launch into a new pool, which `payer` creates (and
 * pays rent for) with its vault: { tx, signers, pool }. Anyone may send it.
 */
export async function graduateTx(conn, payer, curve) {
  const kp = Keypair.generate();
  const pool = kp.publicKey;
  const mint = mintOf(curve);
  const lamports = await conn.getMinimumBalanceForRentExemption(POOL_SIZE);
  const vault = tokenAccountOf(poolAuthorityOf(pool), mint);
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: pool, lamports, space: POOL_SIZE, programId: POOL_PROGRAM_ID }),
    createTokenAccountIx(payer, poolAuthorityOf(pool), mint),
    ix([w(curve), w(pool, true), w(vault), w(mint), r(authorityOf(curve)), r(TOKEN_PROGRAM_ID), r(POOL_PROGRAM_ID)], words(7)),
  );
  return { tx, signers: [kp], pool };
}

const poolIx = (keys, data) => new TransactionInstruction({ programId: POOL_PROGRAM_ID, keys, data: Buffer.from(data) });

/** Buys from a pool with exactly `solIn` lamports. */
export function poolBuyTx(user, pool, mint, solIn, minTokensOut) {
  const vault = tokenAccountOf(poolAuthorityOf(pool), mint);
  const tx = new Transaction().add(
    createTokenAccountIx(user, user, mint),
    poolIx([
      w(pool), w(user, true), w(tokenAccountOf(user, mint)), w(vault), r(poolAuthorityOf(pool)),
      r(SystemProgram.programId), r(TOKEN_PROGRAM_ID),
    ], words(1, solIn, minTokensOut)),
  );
  return { tx, signers: [] };
}

/** Sells `tokens` into a pool. */
export function poolSellTx(user, pool, mint, tokens, minSolOut) {
  const vault = tokenAccountOf(poolAuthorityOf(pool), mint);
  const keys = [w(pool), w(user, true), w(tokenAccountOf(user, mint)), w(vault), r(TOKEN_PROGRAM_ID)];
  return { tx: new Transaction().add(poolIx(keys, words(2, tokens, minSolOut))), signers: [] };
}

/** The program's error message in a failed transaction's error, if any. */
export function explain(err) {
  const text = String(err?.message ?? err);
  const m = text.match(/custom program error: 0x([0-9a-f]+)/i) ?? text.match(/"Custom":\s*(\d+)/);
  if (!m) return text;
  const code = m[0].includes("0x") ? parseInt(m[1], 16) : Number(m[1]);
  return ERRORS[code] ?? text;
}
