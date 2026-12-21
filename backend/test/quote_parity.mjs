// Feed the same integer inputs to the Rust reference model from the VM
// suite and the public JS client. Stream the rows to keep long runs compact.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import * as lp from "../launchpad_v3.js";

const count = Number(process.env.QUOTE_CASES ?? "2500");
assert(Number.isSafeInteger(count) && count > 0, "Expected a positive QUOTE_CASES count");
const producer = spawn("cargo", ["run", "--quiet", "--release", "--locked", "--example", "quote_vectors", "--", String(count)], {
  cwd: new URL("../../tests/", import.meta.url), stdio: ["ignore", "pipe", "inherit"],
});
const done = once(producer, "close");
const results = { configs: 0, snapshots: 0, quotes: 0, accepted: 0, rejected: 0 };
const kinds = new Set();
let config, curve, slot, seed;

function readConfig([id, min, migrationFee, poolQuote, leftover, now, unlocked, ...words]) {
  seed = id.toString(16);
  const bytes = Buffer.alloc(lp.CONFIG_SIZE);
  bytes.write("RTCFGV3");
  words.forEach((word, i) => bytes.writeBigUInt64LE(word, 152 + i * 8));
  const c = lp.decodeConfig(bytes);
  assert(c?.graduateCpmm && c.cpmmIndex === 0n);
  assert.equal(words.length, 24 + 4 * c.segments.length);
  const computed = lp.checkConfig({
    ...c, segments: c.segments.map(s => [s.end, s.vq, s.vt]), cpmm: { index: c.cpmmIndex, burnLp: c.burnLp },
  });
  assert.equal(computed.error, undefined);
  for (const field of ["saleAmount", "poolTokens", "threshold", "segments"]) assert.deepEqual(computed[field], c[field]);
  assert.equal(lp.minStaked(c), min);
  assert.deepEqual(lp.graduation(c), { poolQuote, poolTokens: c.poolTokens, leftover, migrationFee });
  assert.equal(lp.vested(c, { state: 2, graduationSlot: 100n, vestClaimed: 0n }, now), unlocked);
  return c;
}

function readSnapshot([sold, reserve, vol, volSlot, holderStaked, now, price, inverse, rate]) {
  curve = { state: 0, launchSlot: 0n, sold, reserve, vol, volSlot, holderStaked };
  slot = now;
  assert.equal(lp.q(config, sold), reserve);
  assert.equal(lp.price(config, sold), price);
  assert.equal(lp.maxSold(config, reserve), inverse);
  assert.equal(lp.rate(config, curve, slot), rate);
}

function compareTrade([tag, a, b, referral, ...expected]) {
  const kind = Number(tag);
  const q = lp.quoteTrade(config, curve, kind, a, b, slot, referral === 1n);
  if (expected.length === 1) {
    assert.deepEqual(q, { error: Number(expected[0]) });
    results.rejected++;
    return;
  }
  assert.equal(q.error, undefined);
  assert.deepEqual([q.tokens, q.quote, q.fee, q.holder, q.creator, q.platform, q.referral,
    q.rate, BigInt(q.feeInBase), q.newSold, q.pays ?? q.tokens, q.receives ?? q.gets], expected);
  kinds.add(kind);
  results.accepted++;
}

try {
  for await (const line of createInterface({ input: producer.stdout })) {
    const [tag, ...values] = line.split(" ");
    try {
      const words = values.map(BigInt);
      if (tag === "config") {
        assert.equal(results.quotes, 16 * results.configs);
        config = readConfig(words);
        results.configs++;
      } else if (tag === "snapshot") {
        assert.equal(results.configs, results.snapshots + 1);
        readSnapshot(words);
        results.snapshots++;
      } else {
        assert.equal(tag, "trade");
        assert.equal(results.snapshots, results.configs);
        compareTrade(words);
        results.quotes++;
      }
    } catch (cause) {
      throw new Error(`Quote parity failed at config ${results.configs}, seed ${seed}, row ${line}`, { cause });
    }
  }
  const [code] = await done;
  assert.equal(code, 0, "Reference model failed");
  assert.equal(results.configs, count);
  assert.equal(results.snapshots, count);
  assert.equal(results.quotes, count * 16);
  if (count >= 100) assert.deepEqual(kinds, new Set(Object.values(lp.KIND)));
  console.log(JSON.stringify(results));
} finally {
  if (producer.exitCode === null && producer.signalCode === null) producer.kill();
  await done;
}
