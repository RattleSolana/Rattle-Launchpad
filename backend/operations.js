// High-level builders for the Raydium route. All integer arguments and
// quotes use base units. Building a transaction never signs or submits it.
import { PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import * as lp from "./launchpad_v3.js";
import { ammTerms } from "./deployment.js";
import { referralEntry } from "./rewards.js";
import * as cpmm from "./raydium.js";

export function integer(text, name, { positive = false } = {}) {
  if (typeof text !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(text) || BigInt(text) > lp.MAX_U64 ||
      (positive && text === "0")) throw new Error(`Invalid ${name}. Use a ${positive ? "positive" : "non-negative"} integer in base units.`);
  return BigInt(text);
}

const numbers = [
  "tokenDecimals", "totalSupply", "vestAmount", "vestCliff", "vestDuration", "migrationFeeBps",
  "migrationCreatorBps", "lpCreatorBps", "metadataPolicy", "feeMode", "feeStartBps", "feeEndBps",
  "feePeriod", "feeReductionBps", "dynMaxBps", "dynFactor", "dynHalfLife", "creatorShareBps",
  "referralShareBps", "holderShareBps",
];
const flags = ["baseFees", "referrerAllowlist", "burnLp"];

// With a dynamic fee, tiny trades across a price jump between segments can
// hold the fee up (SPEC-v3, Fees). The program accepts such a config.
function priceJumps({ segments, dynMaxBps }) {
  if (dynMaxBps === 0n) return [];
  const warnings = [];
  let start = 0n;
  for (let i = 0; i + 1 < segments.length; i++) {
    const [end, vq, vt] = segments[i], [, nextQ, nextT] = segments[i + 1];
    const left = vt - (end - start);
    // Prices either side: vq * vt / left^2 and nextQ / nextT.
    const a = vq * vt * nextT, b = nextQ * left * left;
    const move = ((a > b ? a - b : b - a) * 10_000n) / a;
    if (move >= 10n) warnings.push(`The price jumps ${move} bps between segments ${i + 1} and ${i + 2}. Tiny trades there can raise the dynamic fee to its cap.`);
    start = end;
  }
  return warnings;
}

export function configPlan(raw, partner, id) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected config terms as a JSON object.");
  const fields = new Set([...numbers, ...flags, "segments", "quoteMint", "feeRecipient", "leftoverReceiver"]);
  for (const name of Object.keys(raw)) if (!fields.has(name)) throw new Error(`Unknown config field ${name}.`);
  for (const name of flags) if (typeof raw[name] !== "boolean") throw new Error(`Expected boolean ${name}.`);
  if (!Array.isArray(raw.segments)) throw new Error("Expected curve segments.");
  for (const name of ["quoteMint", "feeRecipient", "leftoverReceiver"]) {
    if ((name === "quoteMint" || name in raw) && typeof raw[name] !== "string") {
      throw new Error(`Expected ${name} as a public key.`);
    }
  }
  const quoteMint = new PublicKey(raw.quoteMint);
  const feeRecipient = raw.feeRecipient === undefined ? partner : new PublicKey(raw.feeRecipient);
  const leftoverReceiver = raw.leftoverReceiver === undefined ? partner : new PublicKey(raw.leftoverReceiver);
  const params = {
    ...Object.fromEntries(numbers.map((name) => [name, integer(raw[name], name)])),
    baseFees: raw.baseFees, referrerAllowlist: raw.referrerAllowlist, poolFeeBps: 0n,
    cpmm: { index: 0n, burnLp: raw.burnLp },
    segments: raw.segments.map((row) => {
      if (!Array.isArray(row) || row.length !== 3) throw new Error("Each segment requires three amounts.");
      return row.map((n) => integer(n, "segment", { positive: true }));
    }),
  };
  const checked = lp.checkConfig(params);
  if (checked.error) throw new Error(checked.error);
  const summary = {
    config: lp.configAddress(partner, id), partner, quoteMint, feeRecipient, leftoverReceiver,
    target: checked.threshold, totalSupply: params.totalSupply, saleAmount: checked.saleAmount,
    ...lp.graduation({ ...params, ...checked }), terms: params, warnings: priceJumps(params),
  };
  const tx = new Transaction().add(lp.createConfigIx(partner, id, quoteMint, feeRecipient, leftoverReceiver, params));
  return { tx, summary };
}

export async function readConfig(conn, address) {
  const account = await conn.getAccountInfo(address, "confirmed");
  const c = account?.owner.equals(lp.PROGRAM_ID) && lp.decodeConfig(account.data, address);
  if (!c || !lp.configAddress(c.partner, c.id).equals(address)) throw new Error("Launchpad config missing or invalid.");
  return c;
}

export async function readLaunch(conn, address) {
  const account = await conn.getAccountInfo(address, "confirmed");
  const curve = account?.owner.equals(lp.PROGRAM_ID) && lp.decodeCurve(account.data, address);
  if (!curve) throw new Error("Launchpad curve missing or invalid.");
  const config = await readConfig(conn, curve.config);
  const keys = { ...lp.launchKeys(address), config: config.address };
  if (!keys.mint.equals(curve.mint)) throw new Error("Curve mint mismatch.");
  return { curve, config, keys };
}

export function requireRaydium(config) {
  if (!config.graduateCpmm || config.cpmmIndex !== 0n) throw new Error("Expected a Raydium CPMM tier 0 config.");
}

// The new creator signs too, so the rights can't go to a mistyped address.
// Pass their keypair in the plan's `signers`, or let each side sign the same
// message with their own wallet; neither ever needs the other's key.
export function transferCreatorPlan(creator, { curve, config, keys }, newCreator) {
  if (!creator.equals(curve.creator)) throw new Error("Only the launch's creator can transfer it.");
  if (newCreator.equals(creator)) throw new Error("The new creator is already the creator.");
  const legacy = curve.state === 2 && curve.pool.equals(lp.poolKeys(curve.mint).pool);
  const warnings = [];
  if (config.metadataPolicy === 1n) warnings.push("This doesn't move the token metadata's update authority, which started with the wallet that launched.");
  if (legacy) warnings.push("The locked position in Pool v3 and its fees stay with whoever was the creator when the pool opened.");
  if (curve.state === 1) warnings.push("If a Pool v3 graduation lands before this transfer, the current creator keeps that pool's locked position.");
  return {
    tx: lp.transferCreatorTx(keys, creator, newCreator),
    summary: {
      curve: curve.address, mint: curve.mint, creator, newCreator,
      unclaimed: { quote: curve.creatorFees, base: curve.creatorBaseFees, vesting: config.vestAmount - curve.vestClaimed },
      warnings,
    },
  };
}

// Limit the account scan to this config and SOLD curves. Older launches
// come first, with a stable address tie-breaker for launches in one slot.
export async function readyCurves(conn, config) {
  requireRaydium(config);
  const sold = Buffer.alloc(8);
  sold.writeBigUInt64LE(1n);
  const rows = await conn.getProgramAccounts(lp.PROGRAM_ID, {
    commitment: "confirmed",
    filters: [
      { dataSize: lp.CURVE_SIZE },
      { memcmp: { offset: 8, bytes: config.address.toBase58() } },
      { memcmp: { offset: 168, bytes: bs58.encode(sold) } },
    ],
  });
  return rows.map(({ pubkey, account }) => lp.decodeCurve(account.data, pubkey))
    .filter((c) => c?.state === 1 && c.config.equals(config.address))
    .sort((a, b) => a.soldOutSlot === b.soldOutSlot ? a.address.toBuffer().compare(b.address.toBuffer())
      : a.soldOutSlot < b.soldOutSlot ? -1 : 1)
    .map((c) => ({ curve: c.address, mint: c.mint, soldOutSlot: c.soldOutSlot, reserve: c.reserve }));
}

export async function launchPlan(conn, creator, config, metadata, firstBuy = 0n) {
  requireRaydium(config);
  lp.validateMetadata(metadata);
  let quote = null;
  if (firstBuy !== 0n) {
    if (firstBuy < 0n || firstBuy > lp.MAX_U64) throw new Error("Invalid first buy.");
    const initial = { state: 0, sold: 0n, reserve: 0n, vol: 0n, volSlot: 0n, launchSlot: 0n };
    quote = lp.quoteTrade(config, initial, lp.KIND.buyExactIn, firstBuy, 0n, 0n, false);
    if (quote.error || !quote.receives) throw new Error("First buy is too small after fees.");
  }
  // Creation and the first purchase share one transaction. Require the
  // exact previewed output and only wrap what will actually be spent.
  const { tx, keys, curve } = await lp.launchTx(conn, creator, config, metadata,
    quote && { maxIn: quote.pays, minOut: quote.receives });
  return { tx, signers: [curve], summary: {
    creator, config: config.address, quoteMint: config.quoteMint, feeRecipient: config.feeRecipient,
    leftoverReceiver: config.leftoverReceiver, metadata, mint: keys.mint, curve: keys.curve,
    firstBuy: quote, target: config.threshold, burnLp: config.burnLp,
  } };
}

export async function tradeQuote(conn, launch, side, amount, referrer = null) {
  const { curve, config } = launch;
  requireRaydium(config);
  if (side !== "buy" && side !== "sell") throw new Error("Expected buy or sell.");
  if (amount <= 0n || amount > lp.MAX_U64) throw new Error("Invalid trade amount.");
  if (curve.state === 1) throw new Error("The curve is sold out. Graduate it before trading resumes.");
  if (curve.state === 2) {
    if (referrer) throw new Error("Referrals apply only to curve trades.");
    const pool = await cpmm.readPool(conn, config, curve);
    return { pool, summary: { route: "raydium", pool: curve.pool, side, amount, spend: amount,
      feeMint: side === "buy" ? config.quoteMint : curve.mint, openTime: pool.openTime, ...cpmm.quoteSwap(pool, side, amount) } };
  }
  if (referrer && !config.referralShareBps) throw new Error("Referral fees are disabled for this config.");
  let entry = null;
  if (referrer && config.referrerAllowlist) {
    entry = await referralEntry(conn, config, referrer);
    if (!entry) throw new Error("The referrer is absent from the list.");
  }
  const slot = BigInt(await conn.getSlot("confirmed"));
  const kind = side === "buy" ? lp.KIND.buyExactIn : lp.KIND.sellExactIn;
  const q = lp.quoteTrade(config, curve, kind, amount, 0n, slot, !!referrer);
  if (q.error) throw new Error(lp.ERRORS[q.error] ?? "No quote available.");
  const out = side === "buy" ? q.receives : q.gets;
  if (out === 0n) {
    if (q.feeInBase && q.newSold === config.saleAmount) {
      throw new Error("The last base units all go to fees. Use finish with an explicit --max-in to complete the sale.");
    }
    throw new Error("This trade gives no output after fees.");
  }
  const feeMint = q.feeInBase ? curve.mint : config.quoteMint;
  return { kind, entry, summary: {
    route: "curve", side, amount, spend: q.pays ?? amount, out, fee: q.fee,
    feeMint, slot, soldOut: q.newSold === config.saleAmount,
    fees: { creator: q.creator, platform: q.platform, holder: q.holder, referral: q.referral },
    ...(referrer && { referrer, referralAccount: lp.ata(referrer, feeMint) }),
  } };
}

export async function tradePlan(conn, trader, launch, side, amount, minOut, referrer = null) {
  if (referrer?.equals(trader)) throw new Error("Use a distinct referrer.");
  const { pool, kind, summary, entry } = await tradeQuote(conn, launch, side, amount, referrer);
  if (minOut <= 0n || minOut > summary.out) throw new Error("Minimum output is outside the current quote.");
  const tx = pool ? cpmm.swapTx(pool, trader, side, amount, minOut)
    : lp.tradeTx(launch.keys, launch.config.quoteMint, trader, kind, summary.spend, minOut, summary.referralAccount, entry);
  if (referrer) tx.instructions.unshift(lp.createAtaIx(trader, referrer, summary.feeMint));
  return { tx, summary: { ...summary, minOut, curve: launch.curve.address, mint: launch.keys.mint } };
}

// The final unit can be entirely consumed by the rounded base fee. Keep
// ordinary minimum-output rules strict and require an explicit donation.
export async function finishPlan(conn, payer, { config, curve, keys }, maxIn) {
  requireRaydium(config);
  if (typeof maxIn !== "bigint" || maxIn < 0n || maxIn > lp.MAX_U64) throw new Error("Invalid --max-in.");
  if (curve.state !== 0 || !config.baseFees || curve.sold >= config.saleAmount || curve.reserve > config.threshold) {
    throw new Error("Expected an unfinished curve with fees in base.");
  }
  const slot = BigInt(await conn.getSlot("confirmed"));
  const cost = config.threshold - curve.reserve;
  const q = lp.quoteTrade(config, curve, lp.KIND.buyExactIn, cost, 0n, slot, false);
  if (q.error || q.newSold !== config.saleAmount || q.receives !== 0n || q.pays !== cost) {
    throw new Error("Use a regular trade with a positive minimum output.");
  }
  if (cost > maxIn) throw new Error("The remaining quote exceeds --max-in.");
  return {
    tx: lp.tradeTx(keys, config.quoteMint, payer, lp.KIND.buyExactIn, cost, 0n),
    summary: { curve: keys.curve, mint: keys.mint, quoteMint: config.quoteMint, slot,
      spend: cost, maxIn, feeInBase: q.fee, out: 0n, donation: true },
  };
}

export async function graduationPlan(conn, payer, { config, curve, keys }) {
  requireRaydium(config);
  if (curve.state !== 1 || curve.sold !== config.saleAmount || curve.reserve !== config.threshold) {
    throw new Error("Expected a sold-out curve at its raise target.");
  }
  const k = lp.cpmmKeys(keys, config.quoteMint, config.cpmmIndex);
  const [account, leftover] = await conn.getMultipleAccountsInfo([k.ammConfig, lp.ata(config.leftoverReceiver, keys.mint)]);
  const tier = ammTerms(account, config.cpmmIndex);
  if (!tier.enabled) throw new Error("Raydium has disabled pool creation for this tier.");
  const rent = leftover ? 0n : BigInt(await conn.getMinimumBalanceForRentExemption(lp.TOKEN_ACCOUNT_SIZE));
  return {
    tx: lp.graduateCpmmTx(keys, config, payer),
    summary: {
      curve: curve.address, mint: curve.mint, config: config.address, pool: k.pool, lpMint: k.lpMint,
      burnLp: config.burnLp, ...lp.graduation(config), creationFee: tier.fee,
      fundingBeforeNetworkFee: tier.fee + lp.CPMM_RENT_ALLOWANCE + rent,
    },
  };
}

export async function collectPlan(conn, payer, { config, curve, keys }) {
  requireRaydium(config);
  const pool = await cpmm.readPool(conn, config, curve);
  const balances = await Promise.all([curve.mint, config.quoteMint].map((mint) => lp.fetchBalance(conn, keys.authority, mint)));
  const sweep = pool.baseFees + pool.quoteFees === 0n;
  if (sweep && balances.every((amount) => !amount)) throw new Error("No Raydium fees to collect.");
  return {
    tx: lp.claimCpmmFeesTx(keys, config, payer, sweep),
    summary: { pool: curve.pool, sweep, baseFees: pool.baseFees, quoteFees: pool.quoteFees },
  };
}
