// Leave one gross token unit by buying an exact output on an odd-sized
// sale with a 50% base fee. The final unit goes entirely to the fee pots.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as lp from "../launchpad_v3.js";
import { readLaunch } from "../operations.js";
import { prepare, execute } from "../transactions.js";
import { cli, conn, send, wallet, work } from "./local_operator.mjs";

try {
  const operator = await wallet("operator");
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(operator.path))));
  const terms = join(work, "final.json");
  for (const scale of [1n, 100_000_000n]) {
    const sale = 7_500_000n * scale + 1n;
    const vt = 11_250_000n * scale + 2n;
    writeFileSync(terms, JSON.stringify({
      ...JSON.parse(readFileSync("examples/sol-devnet.json")), feeMode: "0", baseFees: true,
      feeStartBps: "5000", feeEndBps: "5000", totalSupply: String(11_000_000n * scale),
      segments: [[String(sale), "15000000", String(vt)]],
    }));
    const { config } = send(operator, "config", { terms, id: String(scale) });
    const { curve } = send(operator, "launch", { config, name: "Final unit", symbol: "FINAL" });
    const load = () => readLaunch(conn, new PublicKey(curve));
    const start = await load();
    const cap = start.config.threshold;
    cli("finish", { curve, payer: operator.key, "max-in": String(cap) }, null, /regular trade/);
    const tx = lp.tradeTx(start.keys, lp.NATIVE_MINT, payer.publicKey, lp.KIND.buyExactOut, sale / 2n, cap);
    await execute(conn, await prepare(conn, { tx }, payer.publicKey), payer);
    const before = await load();
    assert.equal(before.curve.sold, sale - 1n);
    const cost = cap - before.curve.reserve;
    assert.equal(cost === 0n, scale > 1n);
    cli("quote", { curve, side: "buy", amount: "1000" }, null, /zero output|last base units/);
    if (cost) cli("finish", { curve, payer: operator.key, "max-in": "0" }, null, /exceeds/);
    const funding = async () => BigInt(await conn.getBalance(payer.publicKey));
    const balance = await funding();
    const receipt = send(operator, "finish", { curve, "max-in": String(cost) });
    assert.equal(receipt.out, "0");
    assert.equal(receipt.feeInBase, "1");
    assert.equal(balance - await funding() - BigInt(receipt.networkFee), cost);
    const sold = cli("verify", { curve });
    assert.equal(sold.state, "sold out");
    assert.equal(sold.reserve, String(cap));
    cli("finish", { curve, payer: operator.key, "max-in": "0" }, null, /unfinished/);
    const estimate = cli("graduate", { curve, payer: operator.key, priority: "off" });
    const graduated = send(operator, "graduate", { curve, "max-funding": estimate.funding, priority: "off" });
    const final = cli("verify", { curve, "graduation-signature": graduated.signature });
    assert.equal(final.state, "graduated");
    assert.equal(final.pool.address, estimate.pool);
    console.log("✓ Single-unit sale completion for " + cost + " lamports followed by verified Raydium graduation");
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
