import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { loaderFeatures, planUpgrade, funding } from "../loader.js";

const active = {
  owner: new PublicKey("Feature111111111111111111111111111111111111"),
  data: Buffer.from([1, 50, 0, 0, 0, 0, 0, 0, 0]),
};
const inactive = { owner: SystemProgram.programId, data: Buffer.alloc(0) };
const features = (...value) => loaderFeatures({
  getMultipleAccountsInfoAndContext: async (keys, commitment) => {
    assert.equal(commitment, "confirmed");
    assert.deepEqual(keys.map(k => k.toBase58()), [
      "EhisBfVtGvEA8bVCVN5VMaYEaX6iTfoUrmcDi8LY7Kxy",
      "646WmqJeuJ8HTPyt7dZ6nVsYPGm2ZtF7gC6K9WWdFtMY",
      "5Ach9H8V5NCNDQg7Md6HnJmVttF3tzHwiWWucnnFd4jz",
    ]);
    return { context: { slot: 50 }, value };
  },
});
const rent = async (n) => 1000n * BigInt(n + 128);
const plan = async (features, oldSize, size) => planUpgrade({
  features, size, room: oldSize, currentRent: await rent(oldSize + 45), rent,
});

test("exact-size loader funds growth out of the buffer even after ExtendProgram is retired", async () => {
  for (const off of [inactive, active]) {
    const f = await features(active, off, null);
    const launch = await plan(f, 140528, 182824);
    assert.equal(launch.extend, 0);
    assert.equal(launch.writes, 204);
    assert.equal(launch.rentDelta, 42296000n);
    assert.equal(launch.fees, 207n * 5000n);
    assert.equal(launch.upfront, launch.buffer + launch.fees);
    assert.equal(launch.net, launch.rentDelta + launch.fees);
    const pool = await plan(f, 109888, 108840);
    assert.equal(pool.extend, 0);
    assert.equal(pool.rentDelta, -1048000n);
    assert.equal(pool.net, -1048000n + 124n * 5000n);
    const { peak, held, need } = funding([launch, pool], 400000000n, 400000000n);
    assert.equal(peak, launch.upfront);
    assert.equal(held, launch.net + pool.net);
    assert.equal(need, held + 800000000n);
  }
});

test("legacy loader prices a separate extension and keeps existing capacity", async () => {
  const legacy = await features(null, inactive, null);
  const grow = await plan(legacy, 100, 101);
  assert.equal(grow.extend, 10240);
  assert.equal(grow.upfront, grow.buffer + grow.fees + grow.rentDelta);
  assert.equal(grow.fees, 5n * 5000n);
  const shrink = await plan(legacy, 109888, 108840);
  assert.equal(shrink.rentDelta, 0n);
  assert.equal(shrink.extend, 0);
  assert.equal(funding([grow, shrink], 0n, 1n).need, grow.net + shrink.upfront + 1n);
  assert.deepEqual(funding([], 2n, 3n), { peak: 0n, held: 0n, need: 5n });
});

test("unknown loader state and unsupported growth stop before writing", async () => {
  await assert.rejects(features({ ...active, data: Buffer.from([1]) }, inactive, null), /feature/);
  await assert.rejects(features({ ...active, data: Buffer.from([1,51,0,0,0,0,0,0,0]) }, inactive, null), /feature/);
  await assert.rejects(features(active), /feature/);
  await assert.rejects(plan(await features(null, active, null), 100, 101), /cannot grow/);
  await assert.rejects(plan(await features(null, null, active), 100, 101), /cannot grow/);
});
