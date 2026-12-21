// Drive the CLI as independent partner, creator and trader accounts.
// Every signer and state file stays inside the local validator's temporary tree.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { checkNetwork } from "../network.js";

const conn = new Connection(process.env.RPC, "confirmed");
assert.equal(await checkNetwork(conn), "local");
const work = mkdtempSync(join(dirname(process.env.STATE), "cli-"));

async function wallet(role) {
  const kp = Keypair.generate();
  const path = join(work, role + ".json");
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  const signature = await conn.requestAirdrop(kp.publicKey, 2_000_000_000);
  await conn.confirmTransaction(signature, "confirmed");
  return { key: kp.publicKey.toBase58(), path };
}

function cli(command, flags = {}, signer, failure) {
  const args = ["scripts/launchpad.mjs", command];
  for (const [name, value] of Object.entries(flags)) {
    args.push("--" + name);
    if (value !== true) args.push(value);
  }
  const run = spawnSync(process.execPath, args, {
    env: { ...process.env, KEYPAIR: signer?.path ?? "" }, encoding: "utf8", timeout: 60_000,
  });
  if (run.error) throw run.error;
  if (failure) {
    assert.equal(run.status, 1, command);
    assert.match(run.stderr, failure);
    return;
  }
  assert.equal(run.status, 0, command + " " + run.stderr);
  const result = JSON.parse(run.stdout);
  if (result.submitted) {
    assert.equal(result.network, "local");
    assert(result.signature && result.slot > 0);
  }
  return result;
}

const send = (signer, command, flags) => {
  const receipt = cli(command, { ...flags, payer: signer.key, execute: true }, signer);
  assert.equal(receipt.submitted, true);
  return receipt;
};
try {
  const partner = await wallet("partner");
  const creator = await wallet("creator");
  const trader = await wallet("trader");
  const terms = join(work, "terms.json");
  const example = JSON.parse(readFileSync("examples/sol-devnet.json"));
  const token2022 = process.env.T22 === "1";
  writeFileSync(terms, JSON.stringify({ ...example, burnLp: true, token2022 }));
  const args = { terms, id: "0", payer: partner.key };
  const { config } = cli("preview", args);
  const status = cli("status");
  assert.equal(status.network, "local");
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
  assert.equal(actual.token2022, token2022);
  console.log("✓ CLI preview, unsigned simulation, signer checks and immutable config");

  const launch = { config, name: "CLI test", symbol: "CLITST", "first-buy": "1000000" };
  const simulated = cli("launch", { ...launch, payer: creator.key });
  assert.equal(simulated.submitted, false);
  assert.equal(await conn.getAccountInfo(new PublicKey(simulated.mint)), null);
  const { curve, mint } = send(creator, "launch", launch);
  const show = () => cli("show", { curve });
  assert.equal(show().creator, creator.key);
  assert.equal(show().state, "trading");
  assert.deepEqual(cli("ready", { config }), []);
  assert.equal(cli("graduate-ready", { config, payer: trader.key }).ready, 0);
  const fill = { curve, side: "buy", amount: "40000000" };
  const quote = cli("quote", fill);
  assert(quote.soldOut && quote.route === "curve");
  cli("trade", { ...fill, payer: trader.key, "min-out": "0" }, null, /positive/);
  cli("trade", { ...fill, payer: trader.key, "min-out": (BigInt(quote.out) + 1n).toString() }, null, /Minimum output/);
  send(trader, "trade", { ...fill, "min-out": quote.out });
  assert.equal(show().state, "sold out");
  assert.equal(show().reserve, actual.threshold);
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
  assert.equal((await conn.getTokenSupply(new PublicKey(result.lpMint))).value.amount, "0");
  assert.deepEqual(cli("ready", { config }), []);
  assert.equal(cli("graduate-ready", { ...ready, "max-funding": estimate.funding }, trader).submitted, false);
  console.log("✓ CLI graduation limits, permissionless migration, LP burn and empty queue");

  const buy = { curve, side: "buy", amount: "1000001" };
  const dex = cli("quote", buy);
  assert.equal(dex.route, "raydium");
  assert.equal(dex.pool, estimate.pool);
  const clock = new PublicKey("SysvarC1ock11111111111111111111111111111111");
  for (let i = 0; i < 45; i++) {
    if ((await conn.getAccountInfo(clock)).data.readBigInt64LE(32) >= BigInt(dex.openTime)) break;
    if (i === 44) throw new Error("Raydium pool did not open.");
    await pause(500);
  }
  send(trader, "trade", { ...buy, "min-out": dex.out });
  const sell = { curve, side: "sell", amount: "1000000000001" };
  const sellQuote = cli("quote", sell);
  assert.equal(sellQuote.feeMint, mint);
  send(trader, "trade", { ...sell, "min-out": sellQuote.out });
  const collected = send(trader, "collect", { curve });
  assert(BigInt(collected.quoteFees) > 0n && BigInt(collected.baseFees) > 0n);
  for (const [role, owner, other] of [["creator", creator, partner], ["platform", partner, creator]]) {
    cli("claim", { curve, role, payer: other.key }, null, /recipient/);
    const receipt = send(owner, "claim", { curve, role });
    assert(BigInt(receipt.quote) > 0n && BigInt(receipt.base) > 0n);
    cli("claim", { curve, role, payer: owner.key }, null, /No claimable fees/);
  }
  const state = show();
  for (const field of ["creatorFees", "creatorBaseFees", "platformFees", "platformBaseFees"]) assert.equal(state[field], "0");
  console.log("✓ CLI Raydium swaps and both fee claims by separate signers");
} finally {
  rmSync(work, { recursive: true, force: true });
}
