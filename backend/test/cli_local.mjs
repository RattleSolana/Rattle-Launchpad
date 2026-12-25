// Drive the CLI as independent partner, creator and trader accounts.
// Every signer and state file stays inside the local validator's temporary tree.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import * as lp from "../launchpad_v3.js";
import { cli, conn, send, waitForPool, waitForSlot, wallet, work } from "./local_operator.mjs";

try {
  const partner = await wallet("partner");
  const creator = await wallet("creator");
  const trader = await wallet("trader");
  const terms = join(work, "terms.json");
  const example = JSON.parse(readFileSync("examples/sol-devnet.json"));
  writeFileSync(terms, JSON.stringify({
    ...example, burnLp: true, holderShareBps: "2500", referralShareBps: "2000", referrerAllowlist: true,
    feeMode: "0", feeEndBps: example.feeStartBps,
  }));
  const args = { terms, id: "0", payer: partner.key };
  const { config } = cli("preview", args);
  const status = cli("status");
  assert.equal(status.network, "local");
  const frozen = status.release?.commit === "ccd7b02677f80a9223f99686abb0cf4844f0d2b0";
  const variant = status.release?.commit === "c8e73122faea9227c0fe4f396824511de3b3b128" &&
    status.release.token2022 && status.release.localOnly;
  assert(frozen || variant, "Unexpected local program release");
  assert(status.cpmm);
  const preview = cli("config", args);
  assert.equal(preview.config, config);
  assert(preview.simulated && !preview.submitted);
  cli("config", { ...args, execute: true }, null, /Set KEYPAIR/);
  cli("config", { ...args, execute: true }, creator, /does not match/);
  assert.equal(await conn.getAccountInfo(new PublicKey(config)), null);
  assert.equal(send(partner, "config", args).config, config);
  cli("config", args, null, /in use/);
  const actual = cli("terms", { config });
  assert.equal(actual.feeRecipient, partner.key);
  assert.equal(actual.threshold, preview.target);
  assert.equal(actual.poolTokens, preview.poolTokens);
  assert.equal(actual.burnLp, true);
  console.log("✓ CLI preview, unsigned simulation, signer checks and immutable config");

  const launch = { config, name: "CLI test", symbol: "CLITST", "first-buy": "1000000" };
  const simulated = cli("launch", { ...launch, payer: creator.key });
  assert.equal(simulated.submitted, false);
  assert.equal(await conn.getAccountInfo(new PublicKey(simulated.mint)), null);
  const { curve, mint, signature: launchSignature, firstBuy } = send(creator, "launch", launch);
  const launchReceipt = cli("receipt", { signature: launchSignature });
  assert(launchReceipt.ok && launchReceipt.payer === creator.key);
  assert.equal(launchReceipt.calls.length, 2);
  const credit = launchReceipt.tokenChanges.find(row => row.mint === mint && row.owner === creator.key);
  assert.equal(credit.delta, firstBuy.receives);
  const show = () => cli("show", { curve });
  const verify = (state) => {
    const report = cli("verify", { curve });
    assert.equal(report.status, "verified");
    assert.equal(report.ok, true);
    assert.equal(report.state, state);
    assert.equal(report.mint.address, mint);
    assert.equal(report.config, config);
    return report;
  };
  if (frozen) assert.equal(verify("trading").vaults.base.surplus, "0");
  assert.equal(show().creator, creator.key);
  assert.equal(show().state, "trading");
  assert.deepEqual(cli("ready", { config }), []);
  assert.equal(cli("graduate-ready", { config, payer: trader.key }).ready, 0);
  const owner = creator.key;
  const position = () => cli("holder", { curve, owner });
  const baseBalance = () => lp.fetchBalance(conn, new PublicKey(owner), new PublicKey(mint));
  const stake = { curve, amount: (1n << 40n).toString() };
  const initialBase = await baseBalance();
  assert.equal(position().active, "0");
  const staked = send(creator, "stake", stake);
  assert.equal(staked.lockSlots, String(lp.HOLDER_LOCK_SLOTS));
  const waiting = position();
  assert.equal(waiting.inactive, stake.amount);
  assert.equal(initialBase - await baseBalance(), BigInt(stake.amount));
  if (frozen) assert.equal(verify("trading").stake.inactive, stake.amount);
  cli("unstake", { ...stake, payer: owner }, null, /locked until/);
  await waitForSlot(waiting.activateSlot);
  assert.equal(position().activation, "due");
  assert.equal(send(creator, "rewards", { curve }).activate, true);
  assert.equal(position().active, stake.amount);
  assert.equal(position().sharingFees, true);
  if (frozen) assert.equal(verify("trading").stake.active, stake.amount);
  cli("rewards", { curve, payer: owner }, null, /No holder rewards/);
  console.log("✓ Active holder position, lock and two-slot activation before fees accrue");

  const fill = { curve, side: "buy", amount: "40000000", referrer: partner.key };
  const entry = { config, owner: partner.key };
  cli("quote", fill, null, /absent/);
  cli("allow-referrer", { ...entry, payer: owner }, null, /partner/);
  send(partner, "allow-referrer", entry);
  cli("allow-referrer", { ...entry, payer: partner.key }, null, /already allowed/);
  send(partner, "revoke-referrer", entry);
  cli("quote", fill, null, /absent/);
  send(partner, "allow-referrer", entry);
  const quote = cli("quote", fill);
  assert(quote.soldOut && quote.route === "curve");
  assert(BigInt(quote.fees.referral) > 0n && BigInt(quote.fees.holder) > 0n);
  assert.equal(Object.values(quote.fees).reduce((n, v) => n + BigInt(v), 0n), BigInt(quote.fee));
  cli("trade", { ...fill, payer: trader.key, "min-out": "0" }, null, /positive/);
  cli("trade", { ...fill, payer: trader.key, "min-out": (BigInt(quote.out) + 1n).toString() }, null, /Minimum output/);
  send(trader, "trade", { ...fill, "min-out": quote.out });
  const referralBalance = () => lp.fetchBalance(conn, new PublicKey(partner.key), lp.NATIVE_MINT);
  assert.equal(await referralBalance(), BigInt(quote.fees.referral));
  assert.equal(position().claimable, quote.fees.holder);
  cli("stake", { ...stake, payer: owner }, null, /trading curve/);
  assert.equal(show().state, "sold out");
  assert.equal(show().reserve, actual.threshold);
  if (frozen) assert.equal(verify("sold out").reserve, actual.threshold);
  cli("quote", fill, null, /sold out/);
  assert.deepEqual(cli("ready", { config }).map((entry) => entry.curve), [curve]);
  console.log("✓ CLI first buy, quote, output limits, sell-out and ready list");

  const ready = { config, payer: trader.key, execute: true };
  cli("graduate-ready", ready, trader, /max-funding/);
  cli("graduate-ready", { ...ready, "max-funding": "1" }, trader, /exceeds/);
  const estimate = cli("graduate", { curve, payer: trader.key });
  assert.equal(estimate.submitted, false);
  assert.equal(show().state, "sold out");
  const result = send(trader, "graduate-ready", { config, "max-funding": estimate.funding, priority: "off" });
  assert.equal(result.curve, curve);
  assert.equal(result.pool, estimate.pool);
  assert.equal(show().pool, estimate.pool);
  assert.equal(show().route, "raydium");
  const graduated = () => verify("graduated");
  if (frozen) {
    const initial = graduated();
    assert.equal(initial.pool.address, result.pool);
    assert.equal(initial.pool.lp.policy, "burn");
    assert.equal(initial.pool.lp.supply, "0");
    assert.equal(initial.reserve, "0");
    const { graduationReceipt } = cli("verify", { curve, "graduation-signature": result.signature });
    assert.equal(graduationReceipt.mintedLp, graduationReceipt.burnedLp);
    assert(BigInt(graduationReceipt.burnedLp) > 0n);
    assert.equal(graduationReceipt.lockedLp, "0");
    assert.equal(String(graduationReceipt.slot), initial.graduationSlot);
    cli("verify", { curve, "graduation-signature": launchSignature }, null, /graduation slot|one Raydium graduation/);
    console.log("✓ Confirmed receipt matches the launch, both deposits and the full LP burn");
  }
  assert.equal((await conn.getTokenSupply(new PublicKey(result.lpMint))).value.amount, "0");
  assert.deepEqual(cli("ready", { config }), []);
  assert.equal(cli("graduate-ready", { ...ready, "max-funding": estimate.funding }, trader).submitted, false);
  console.log("✓ CLI graduation limits, permissionless migration, LP burn and empty queue");

  const buy = { curve, side: "buy", amount: "1000001" };
  const dex = cli("quote", buy);
  cli("quote", { ...buy, referrer: partner.key }, null, /only to curve trades/);
  assert.equal(dex.route, "raydium");
  assert.equal(dex.pool, estimate.pool);
  await waitForPool(dex.openTime);
  send(trader, "trade", { ...buy, "min-out": dex.out });
  const sell = { curve, side: "sell", amount: "1000000000001" };
  const sellQuote = cli("quote", sell);
  assert.equal(sellQuote.feeMint, mint);
  send(trader, "trade", { ...sell, "min-out": sellQuote.out });
  const beforeCollection = frozen && graduated();
  const collected = send(trader, "collect", { curve });
  if (frozen) {
    const afterCollection = graduated();
    for (const side of ["base", "quote"]) {
      const accrued = beforeCollection.pool[side].creatorFees;
      assert.equal(accrued, collected[side + "Fees"]);
      assert.equal(afterCollection.pool[side].creatorFees, "0");
      assert.equal(BigInt(afterCollection.vaults[side].owed) - BigInt(beforeCollection.vaults[side].owed), BigInt(accrued));
    }
  }
  assert(BigInt(collected.quoteFees) > 0n && BigInt(collected.baseFees) > 0n);
  // The new creator takes over the fees already owed. The Token-2022
  // variant has no creator transfer.
  const heir = frozen ? await wallet("heir") : creator;
  if (frozen) {
    const handover = { curve, "new-creator": heir.key };
    cli("transfer-creator", { ...handover, payer: partner.key }, null, /Only the launch's creator/);
    assert.equal(cli("transfer-creator", { ...handover, payer: creator.key }).submitted, false);
    cli("transfer-creator", { ...handover, payer: creator.key, execute: true }, creator, /Set NEW_CREATOR_KEYPAIR/);
    process.env.NEW_CREATOR_KEYPAIR = partner.path;
    cli("transfer-creator", { ...handover, payer: creator.key, execute: true }, creator, /does not match --new-creator/);
    process.env.NEW_CREATOR_KEYPAIR = heir.path;
    const moved = send(creator, "transfer-creator", handover);
    delete process.env.NEW_CREATOR_KEYPAIR;
    assert(BigInt(moved.unclaimed.quote) > 0n && BigInt(moved.unclaimed.base) > 0n);
    assert.equal(show().creator, heir.key);
    assert.equal(graduated().creator, heir.key);
    cli("claim", { curve, role: "creator", payer: creator.key }, null, /recipient/);
    console.log("✓ Creator transfer signed by both keys, with the old creator refused");
  }
  for (const [role, owner, other] of [["creator", heir, partner], ["platform", partner, creator]]) {
    cli("claim", { curve, role, payer: other.key }, null, /recipient/);
    const receipt = send(owner, "claim", { curve, role });
    assert(BigInt(receipt.quote) > 0n && BigInt(receipt.base) > 0n);
    if (role === "platform") {
      assert(receipt.keptWrappedSOL);
      assert.equal(await referralBalance(), BigInt(quote.fees.referral) + BigInt(receipt.quote));
    }
    cli("claim", { curve, role, payer: owner.key }, null, /No claimable fees/);
  }
  const state = show();
  for (const field of ["creatorFees", "creatorBaseFees", "platformFees", "platformBaseFees"]) assert.equal(state[field], "0");
  console.log("✓ CLI Raydium swaps and both fee claims by separate signers");
  const solBalance = async () => BigInt(await conn.getBalance(new PublicKey(creator.key)));
  const beforeRewards = await solBalance();
  const paid = send(creator, "rewards", { curve });
  assert.equal(await solBalance() - beforeRewards + BigInt(paid.networkFee), BigInt(quote.fees.holder));
  assert.equal(position().claimable, "0");
  await waitForSlot(waiting.unlockSlot);
  const beforeUnlock = await baseBalance();
  send(creator, "unstake", stake);
  assert.equal(await baseBalance() - beforeUnlock, BigInt(stake.amount));
  assert.equal(position().active, "0");
  console.log("✓ Allowlisted referral, existing wrapped SOL, holder payout and full stake return after graduation");
  if (frozen) {
    const afterClaims = graduated();
    assert.equal(afterClaims.vaults.base.owed, "0");
    assert.equal(afterClaims.vaults.quote.owed, "0");
    assert.equal(afterClaims.vaults.holder.amount, "0");
    console.log("✓ Verified accounting snapshots from the first purchase to final claims");
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
