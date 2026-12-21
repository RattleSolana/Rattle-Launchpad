// The legacy integration run created a test quote mint on this validator.
// Take it all the way through a different, two-segment curve into CPMM.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as lp from "../launchpad_v3.js";
import { readLaunch } from "../operations.js";
import { cli, conn, send, waitForPool, waitForSlot, wallet, work } from "./local_operator.mjs";

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR))));
const trader = { key: payer.publicKey.toBase58(), path: process.env.KEYPAIR };
const quote = new PublicKey(JSON.parse(readFileSync(process.env.STATE)).quoteMint);
const balance = (user, mint) => lp.fetchBalance(conn, new PublicKey(user.key), mint);
const atSlot = async (signature) => {
  const { value: [status] } = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
  assert.ok(status && !status.err);
  return BigInt(status.slot);
};

async function fundQuote(creator) {
  const owner = new PublicKey(creator.key);
  const data = Buffer.alloc(9);
  data[0] = 3; // SPL Transfer
  data.writeBigUInt64LE(200_000_000n, 1);
  const tx = new Transaction().add(lp.createAtaIx(payer.publicKey, owner, quote), new TransactionInstruction({
    programId: lp.TOKEN_PROGRAM_ID, data, keys: [
      { pubkey: lp.ata(payer.publicKey, quote), isSigner: false, isWritable: true },
      { pubkey: lp.ata(owner, quote), isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
  }));
  await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
}

try {
  const partner = await wallet("partner");
  const creator = await wallet("creator");
  const recipient = await wallet("recipient");
  await fundQuote(creator);
  const terms = join(work, "terms.json");
  const input = {
    ...JSON.parse(readFileSync("examples/sol-devnet.json")), quoteMint: quote.toBase58(),
    totalSupply: "1300000000000000", vestAmount: "50000000000000", vestCliff: "4", vestDuration: "40",
    migrationFeeBps: "200", migrationCreatorBps: "5000", lpCreatorBps: "3500", metadataPolicy: "1",
    baseFees: true, feeMode: "2", feeStartBps: "1000", feePeriod: "15", feeReductionBps: "2000",
    dynMaxBps: "200", dynFactor: "5000", dynHalfLife: "50", referralShareBps: "2000",
    feeRecipient: recipient.key, leftoverReceiver: partner.key,
    segments: [["500000000000000", "1000000000", "1000000000000000"],
      ["800000000000000", "4000000000", "1200000000000000"]],
  };
  writeFileSync(terms, JSON.stringify(input));
  const setup = send(partner, "config", { terms, id: "0" });
  const { config } = setup;
  const start = await balance(creator, quote);
  const created = send(creator, "launch", { config, name: "Test SPL", symbol: "SPLT", "first-buy": "100000000" });
  const curve = created.curve, mint = new PublicKey(created.mint);
  const verify = () => cli("verify", { curve });
  const load = () => readLaunch(conn, new PublicKey(curve));
  assert.equal(start - await balance(creator, quote), BigInt(created.firstBuy.pays));
  assert.equal(await balance(creator, mint), BigInt(created.firstBuy.receives));
  assert.equal(verify().fees.creator.base, created.firstBuy.creator);
  cli("vest", { curve, payer: creator.key }, null, /graduation/);
  cli("holder", { curve, owner: creator.key }, null, /disabled/);
  console.log("✓ SPL quote, atomic first buy and token-denominated trading fee");

  // A dynamic fee may change after preview. Check the exact deltas at the
  // transaction's execution slot, including referral payments in either mint.
  for (const [side, amount] of [["buy", "1200000000"], ["sell", "10000000000000"], ["buy", "3000000000"]]) {
    const prev = await load();
    const args = { curve, side, amount, referrer: partner.key };
    const preview = cli("quote", args);
    const buy = side === "buy", feeMint = buy ? mint : quote;
    assert.equal(preview.feeMint, feeMint.toBase58());
    const [base, cash, referral] = await Promise.all([balance(trader, mint), balance(trader, quote), balance(partner, feeMint)]);
    const result = send(trader, "trade", { ...args, "min-out": String(BigInt(preview.out) * 99n / 100n) });
    const kind = buy ? lp.KIND.buyExactIn : lp.KIND.sellExactIn;
    const q = lp.quoteTrade(prev.config, prev.curve, kind, BigInt(result.spend), 0n, await atSlot(result.signature), true);
    assert(!q.error && q.referral > 0n);
    assert.equal(await balance(trader, mint) - base, buy ? q.receives : -q.tokens);
    assert.equal(await balance(trader, quote) - cash, buy ? -q.pays : q.gets);
    assert.equal(await balance(partner, feeMint) - referral, q.referral);
    assert.equal(verify().sold, String(q.newSold));
  }
  console.log("✓ Both curve segments, dynamic fees, buys and sells with referrals paid in each mint");

  const sold = verify();
  assert.equal(sold.state, "sold out");
  const beforeLeftover = await balance(partner, mint);
  const estimate = cli("graduate", { curve, payer: partner.key });
  assert(BigInt(estimate.leftover) > 0n && BigInt(estimate.migrationFee) > 0n);
  const graduation = send(partner, "graduate", { curve, "max-funding": estimate.funding, priority: "off" });
  const opened = cli("verify", { curve, "graduation-signature": graduation.signature });
  assert.equal(opened.pool.lp.policy, "lock");
  assert(BigInt(opened.pool.lp.held) > 0n);
  assert.equal(opened.graduationReceipt.burnedLp, "0");
  assert.equal(opened.graduationReceipt.mintedLp, opened.pool.lp.held);
  assert.equal(opened.graduationReceipt.lockedLp, opened.pool.lp.held);
  assert.equal(opened.graduationReceipt.payer, partner.key);
  assert.equal(opened.pool.quote.reserve, estimate.poolQuote);
  assert.equal(opened.pool.base.reserve, estimate.poolTokens);
  assert.equal(await balance(partner, mint) - beforeLeftover, BigInt(estimate.leftover));
  const migrationFee = BigInt(estimate.migrationFee);
  const creatorFee = migrationFee * BigInt(input.migrationCreatorBps) / 10_000n;
  assert.equal(BigInt(opened.fees.creator.quote) - BigInt(sold.fees.creator.quote), creatorFee);
  assert.equal(BigInt(opened.fees.platform.quote) - BigInt(sold.fees.platform.quote), migrationFee - creatorFee);
  assert.equal(opened.vesting.allocation, input.vestAmount);
  console.log("✓ SPL to Raydium CPMM, migration fees, leftover recipient, vested inventory and LP custody");

  await waitForPool(opened.pool.openTime);
  for (const [side, amount] of [["buy", "75000001"], ["sell", "3000000000001"]]) {
    const args = { curve, side, amount };
    const q = cli("quote", args);
    const before = [await balance(trader, mint), await balance(trader, quote)];
    assert.equal(q.route, "raydium");
    const signature = send(trader, "trade", { ...args, "min-out": q.out }).signature;
    const trade = cli("receipt", { signature });
    assert.equal(BigInt(trade.slot), await atSlot(signature));
    const input = trade.tokenChanges.find(c => c.owner === trader.key && c.mint === (side === "buy" ? quote : mint).toBase58());
    assert.equal(input.delta, "-" + amount);
    assert.equal(await balance(trader, mint) - before[0], side === "buy" ? BigInt(q.out) : -BigInt(amount));
    assert.equal(await balance(trader, quote) - before[1], side === "sell" ? BigInt(q.out) : -BigInt(amount));
  }
  const collection = send(partner, "collect", { curve });
  for (const coin of ["quote", "base"]) {
    const earned = BigInt(collection[coin + "Fees"]);
    assert(earned > 0n);
    const creatorAmount = earned * BigInt(input.lpCreatorBps) / 10_000n;
    const after = verify();
    assert.equal(BigInt(after.fees.creator[coin]) - BigInt(opened.fees.creator[coin]), creatorAmount);
    assert.equal(BigInt(after.fees.platform[coin]) - BigInt(opened.fees.platform[coin]), earned - creatorAmount);
  }
  cli("claim", { curve, role: "platform", payer: partner.key }, null, /recipient/);
  for (const [role, user] of [["platform", recipient], ["creator", creator]]) {
    const before = [await balance(user, mint), await balance(user, quote)];
    const paid = send(user, "claim", { curve, role });
    assert.equal(await balance(user, mint) - before[0], BigInt(paid.base));
    assert.equal(await balance(user, quote) - before[1], BigInt(paid.quote));
  }
  console.log("✓ Exact SPL wallet deltas, Raydium fee splits and claims by the two recipients");
  cli("vest", { curve, payer: trader.key }, null, /creator/);
  const vesting = cli("show", { curve }).vesting;
  await waitForSlot(vesting.fullyVestedSlot);
  const beforeVest = await balance(creator, mint);
  const release = send(creator, "vest", { curve });
  assert.equal(release.vesting.claimable, input.vestAmount);
  assert.equal(await balance(creator, mint) - beforeVest, BigInt(input.vestAmount));
  cli("vest", { curve, payer: creator.key }, null, /No vested/);
  const final = verify();
  assert.equal(final.vesting.claimed, input.vestAmount);
  assert.equal(final.vaults.base.amount, "0");
  assert.equal(final.vaults.quote.amount, "0");
  console.log("✓ All vested tokens delivered once, no remaining launch vault liabilities");
} finally {
  rmSync(work, { recursive: true, force: true });
}
