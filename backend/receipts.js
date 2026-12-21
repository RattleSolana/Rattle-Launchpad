// Read-only reconciliation. A confirmation context can be later than the
// execution slot. Obtain the slot and actual token changes from getTransaction.
import bs58 from "bs58";
import * as lp from "./launchpad_v3.js";
import { checkNetwork } from "./network.js";

const COMMITMENT = "confirmed";
const INITIALIZE_V2 = 0x2026_10da_27af_9943n;

export class ReceiptError extends Error {
  constructor(message, status = "invalid") {
    super(message);
    this.status = status;
  }
}
function requireEvidence(ok, reason) {
  if (!ok) throw new ReceiptError(reason);
}

async function transaction(conn, signature) {
  requireEvidence(typeof signature === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) &&
    bs58.decode(signature).length === 64, "Expected a base58 transaction signature.");
  let result;
  try {
    result = await conn.getTransaction(signature, { commitment: COMMITMENT, maxSupportedTransactionVersion: 0 });
  } catch {
    throw new ReceiptError("Could not read the transaction from the selected RPC.", "unavailable");
  }
  if (!result?.meta) {
    throw new ReceiptError("No confirmed transaction metadata available. Check the signature and chain state before retrying.", "unavailable");
  }
  const { meta, slot, transaction: tx } = result;
  requireEvidence(tx.signatures[0] === signature && Number.isSafeInteger(slot) && slot >= 0,
    "Unexpected transaction signature or slot.");
  const message = tx.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
  const key = i => {
    requireEvidence(Number.isInteger(i) && i >= 0 && i < keys.length, "Invalid transaction account index.");
    return keys.get(i);
  };
  const instructions = message.compiledInstructions.map(({ programIdIndex, accountKeyIndexes, data }, index) => ({
    index, program: key(programIdIndex), accounts: Array.from(accountKeyIndexes, key),
    indexes: accountKeyIndexes, data: Buffer.from(data),
  }));
  return { meta, slot, message, key, instructions };
}

// The pre and post sides can have different entries, including accounts
// that are created or closed by the transaction. Use raw token amounts.
function tokenDeltas(meta, key) {
  const changes = new Map();
  for (const [field, balances] of [["before", meta.preTokenBalances], ["after", meta.postTokenBalances]]) {
    if (!balances) return null;
    for (const b of balances) {
      const id = [b.accountIndex, b.mint, b.owner].join("/");
      const row = changes.get(id) ?? { account: key(b.accountIndex), mint: b.mint, owner: b.owner, before: 0n, after: 0n };
      row[field] = BigInt(b.uiTokenAmount.amount);
      changes.set(id, row);
    }
  }
  return [...changes.values()].filter(b => b.before !== b.after).map(b => ({ ...b, delta: b.after - b.before }));
}

export async function receipt(conn, signature) {
  const network = await checkNetwork(conn);
  const { meta, slot, key, instructions } = await transaction(conn, signature);
  const programs = [lp.PROGRAM_ID, lp.POOL_PROGRAM_ID, lp.CPMM_PROGRAM_ID];
  const calls = instructions.filter(ix => programs.some(id => id.equals(ix.program)));
  requireEvidence(calls.length > 0, "No top-level launchpad, pool or Raydium CPMM instruction.");
  const [before, after] = [meta.preBalances[0], meta.postBalances[0]];
  return {
    network, signature, commitment: COMMITMENT, slot, ok: meta.err === null, error: meta.err,
    payer: key(0), fee: meta.fee, units: meta.computeUnitsConsumed,
    payerLamportDelta: [before, after].every(Number.isSafeInteger) ? BigInt(after) - BigInt(before) : null,
    calls: calls.map(({ program, data, accounts }) => ({ program, discriminator: data.subarray(0, 8).toString("hex"), accounts })),
    tokenChanges: tokenDeltas(meta, key),
  };
}

const sameAccounts = (a, b) => a.length === b.length && a.every((key, i) => key.equals(b[i]));

// Verify the actual CPI instructions for this particular graduation. A
// later LP deposit, burn or token donation cannot substitute for the
// required mint and optional burn in this transaction's execution trace.
export async function graduationReceipt(conn, signature, { keys, curve, config, k }) {
  requireEvidence(curve.state === 2, "A graduation receipt requires a graduated launch.");
  const { meta, slot, key, instructions, message } = await transaction(conn, signature);
  requireEvidence(meta.err === null, "The supplied graduation transaction failed.");
  requireEvidence(BigInt(slot) === curve.graduationSlot, "Receipt slot differs from the recorded graduation slot.");
  const graduates = instructions.filter(ix => ix.program.equals(lp.PROGRAM_ID) && ix.accounts[0]?.equals(keys.curve) &&
    ix.data.length === 8 && ix.data.readBigUInt64LE() === 17n);
  requireEvidence(graduates.length === 1, "Expected one Raydium graduation for this curve.");
  const graduate = graduates[0];
  const payer = graduate.accounts[2];
  requireEvidence(payer && message.isAccountSigner(graduate.indexes[2]), "Missing graduation payer signature.");
  const expected = lp.graduateCpmmTx({ ...keys, config: config.address }, config, payer)
    .instructions.find(ix => ix.programId.equals(lp.PROGRAM_ID));
  requireEvidence(sameAccounts(graduate.accounts, expected.keys.map(k => k.pubkey)), "Graduation account mismatch.");
  const inner = meta.innerInstructions?.find(x => x.index === graduate.index)?.instructions;
  if (!inner) throw new ReceiptError("The RPC has no inner instruction history for this graduation.", "unavailable");
  const calls = inner.map(ix => ({
    program: key(ix.programIdIndex), accounts: Array.from(ix.accounts, key), data: Buffer.from(bs58.decode(ix.data)),
  }));
  const { poolTokens, poolQuote, leftover } = lp.graduation(config);
  const baseFirst = k.mint0.equals(keys.mint);
  const sources = baseFirst ? [keys.baseVault, keys.quoteVault] : [keys.quoteVault, keys.baseVault];
  const amounts = baseFirst ? [poolTokens, poolQuote] : [poolQuote, poolTokens];
  const accounts = [
    keys.authority, k.ammConfig, k.authority, k.pool, k.mint0, k.mint1, k.lpMint, ...sources, k.lpAccount,
    k.vault0, k.vault1, lp.CPMM_FEE_RECEIVER, k.observation, lp.TOKEN_PROGRAM_ID, lp.TOKEN_PROGRAM_ID,
    lp.TOKEN_PROGRAM_ID, lp.ATA_PROGRAM_ID, graduate.accounts[10],
  ];
  const cpmm = calls.filter(ix => ix.program.equals(lp.CPMM_PROGRAM_ID));
  requireEvidence(cpmm.length === 1 && sameAccounts(cpmm[0].accounts, accounts), "Raydium pool initialization mismatch.");
  const data = cpmm[0].data;
  requireEvidence(data.length === 34 && data.readBigUInt64LE() === INITIALIZE_V2 &&
    data.readBigUInt64LE(8) === amounts[0] && data.readBigUInt64LE(16) === amounts[1] &&
    data.readBigUInt64LE(24) === 0n && data.readUInt16LE(32) === 1, "Unexpected Raydium deposit or fee policy.");

  const token = calls.filter(ix => ix.program.equals(lp.TOKEN_PROGRAM_ID));
  const amountsFor = (tag, addresses) => token.filter(ix => ix.data[0] === tag && sameAccounts(ix.accounts, addresses))
    .map(ix => {
      requireEvidence(ix.data.length === (tag === 12 ? 10 : 9), "Unexpected token instruction size.");
      return ix.data.readBigUInt64LE(1);
    });
  for (const i of [0, 1]) {
    const moved = amountsFor(12, [sources[i], i ? k.mint1 : k.mint0, i ? k.vault1 : k.vault0, keys.authority]);
    requireEvidence(moved.length === 1 && moved[0] === amounts[i], "Token transfer into the pool differs from the allocation.");
  }
  const sent = amountsFor(3, [keys.baseVault, lp.ata(config.leftoverReceiver, keys.mint), keys.authority]);
  requireEvidence(leftover ? sent.length === 1 && sent[0] === leftover : !sent.length, "Unexpected leftover transfer.");
  const minted = amountsFor(7, [k.lpMint, k.lpAccount, k.authority]);
  const burned = amountsFor(8, [k.lpAccount, k.lpMint, keys.authority]);
  requireEvidence(minted.length === 1 && minted[0] > 0n && (minted[0] + 101n) ** 2n > poolTokens * poolQuote,
    "Missing or insufficient LP issuance.");
  requireEvidence(config.burnLp ? burned.length === 1 && burned[0] === minted[0] : !burned.length,
    "LP burn differs from the selected policy.");
  const post = meta.postTokenBalances?.find(b => key(b.accountIndex).equals(k.lpAccount));
  requireEvidence(post && post.mint === k.lpMint.toBase58() && post.owner === keys.authority.toBase58() &&
    BigInt(post.uiTokenAmount.amount) === (config.burnLp ? 0n : minted[0]), "Unexpected LP custody at graduation.");
  return { signature, slot, payer, fee: meta.fee, pool: k.pool, poolTokens, poolQuote, leftover,
    mintedLp: minted[0], burnedLp: burned[0] ?? 0n, lockedLp: BigInt(post.uiTokenAmount.amount) };
}
