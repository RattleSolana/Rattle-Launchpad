// Upgradeable loader v3. These feature accounts, not the RPC software
// version, determine whether Upgrade itself resizes the program.
import { PublicKey, SystemProgram } from "@solana/web3.js";

const featureOwner = new PublicKey("Feature111111111111111111111111111111111111");
const resizeOnUpgrade = new PublicKey("EhisBfVtGvEA8bVCVN5VMaYEaX6iTfoUrmcDi8LY7Kxy"); // SIMD-0433
const removeExtend = new PublicKey("646WmqJeuJ8HTPyt7dZ6nVsYPGm2ZtF7gC6K9WWdFtMY"); // SIMD-0685
const removeExtendRC = new PublicKey("5Ach9H8V5NCNDQg7Md6HnJmVttF3tzHwiWWucnnFd4jz"); // 4.5.0-rc.1
export const PROGRAMDATA_HEADER = 45;
export const BUFFER_HEADER = 37;
export const CHUNK = 900;
export const MAX_PROGRAM_BYTES = 10 * 1024 * 1024 - PROGRAMDATA_HEADER;
const MIN_EXTEND = 10240;
const SIGNATURE_FEE = 5000n;
const max = (a, b) => a > b ? a : b;

export async function loaderFeatures(conn) {
  const keys = [resizeOnUpgrade, removeExtend, removeExtendRC];
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(keys, "confirmed");
  if (!Number.isSafeInteger(context?.slot) || context.slot < 0 || value?.length !== keys.length) {
    throw new Error("Incomplete loader feature snapshot.");
  }
  function active(account) {
    if (account === null || (account?.owner.equals(SystemProgram.programId) && account.data.length === 0)) return false;
    if (!account?.owner.equals(featureOwner) || account.data.length !== 9 || account.data[0] > 1) {
      throw new Error("Unexpected loader feature account.");
    }
    if (account.data[0] === 0) return false;
    if (account.data.readBigUInt64LE(1) > BigInt(context.slot)) throw new Error("Invalid loader feature activation slot.");
    return true;
  }
  const [resize, removed, removedRC] = value.map(active);
  return { resize, extendDisabled: removed || removedRC };
}

/** Rent, signatures and peak payer balance for one *changed* program. */
export async function planUpgrade({ features, room, size, currentRent, rent }) {
  if (![room, size].every(n => Number.isSafeInteger(n) && n > 0 && n <= MAX_PROGRAM_BYTES)) {
    throw new Error("Invalid loader program size.");
  }
  let extend = 0;
  if (!features.resize && size > room) {
    if (features.extendDisabled) throw new Error("The active loader cannot grow this program.");
    extend = Math.min(MAX_PROGRAM_BYTES - room, Math.max(size - room, MIN_EXTEND));
  }
  const capacity = features.resize ? size : room + extend;
  const rentDelta = (await rent(PROGRAMDATA_HEADER + capacity)) - currentRent;
  // Manual extension deposits its rent separately. On exact-size loaders
  // the buffer funds growth at upgrade and the remainder returns to payer.
  const deposit = extend ? max(0n, rentDelta) : 0n;
  const buffer = max(await rent(BUFFER_HEADER + size), rentDelta - deposit);
  const writes = Math.ceil(size / CHUNK);
  // The buffer transaction has two signers. Each write, optional extension
  // and final upgrade uses one signature, with no priority fee.
  const fees = BigInt(writes + 3 + (extend ? 1 : 0)) * SIGNATURE_FEE;
  return { capacity, extend, writes, fees, buffer, rentDelta, upfront: buffer + deposit + fees, net: rentDelta + fees };
}

/** Sequential upgrades refund each buffer before the next program starts. */
export function funding(changes, allowance, floor) {
  let peak = 0n, held = 0n;
  for (const p of changes) {
    peak = max(peak, held + p.upfront);
    held += p.net;
  }
  return { peak, held, need: max(peak, held + allowance) + floor };
}

const LOST = /fetch failed|ECONN|socket|network|time(d )?out|expired|block height exceeded|already in use/i;

/**
 * Sends a transaction that must not be sent twice. When the reply is lost,
 * the transaction may still have landed: `landed` reads the chain for its
 * effect. Returns the signature, or null if only the effect was seen.
 */
export async function sendOnce(send, landed, { tries = 45, wait = 2000 } = {}) {
  try {
    return await send();
  } catch (error) {
    for (let i = 0; i < tries && LOST.test(String(error?.message ?? error)); i++) {
      if (await landed().catch(() => false)) return null;
      await new Promise((r) => setTimeout(r, wait));
    }
    throw error;
  }
}

/** Is this an open buffer of `size` bytes that `authority` can write and close? */
export function openBuffer(account, authority, size) {
  return !!account && account.owner.toBase58() === "BPFLoaderUpgradeab1e11111111111111111111111" && !account.executable &&
    account.data.length >= BUFFER_HEADER && (size === undefined || account.data.length === size) &&
    account.data.readUInt32LE(0) === 1 && account.data[4] === 1 &&
    authority.toBuffer().equals(account.data.subarray(5, BUFFER_HEADER));
}
