import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import * as lp from "../launchpad_v3.js";
import { configPlan } from "../operations.js";
import { gitSources, rebuildRelease } from "../release.js";
import { rawSourcesAt, sourceSha256 } from "../verify_v3.js";
import { LOADER_V3 } from "../vendor/verify.js";
import { verifyLaunch } from "../verify_launch.js";

const commit = "1dcb9386119586301f88c080652bb8a990398d6a";
const { bytes } = await rebuildRelease(commit);
const source = await sourceSha256(await rawSourcesAt(commit, gitSources(commit)));
const example = JSON.parse(readFileSync(new URL("../examples/sol-devnet.json", import.meta.url)));
const pubkey = (n) => new PublicKey(Buffer.alloc(32, n));
const key = (b, at, k) => k.toBuffer().copy(b, at);
const word = (b, at, n) => b.writeBigUInt64LE(BigInt(n), at);
const pda = (program, ...seeds) => PublicKey.findProgramAddressSync(seeds, program);
const pd = (program) => pda(LOADER_V3, program.toBuffer())[0];
const address = pubkey(25), partner = pubkey(7), creator = pubkey(8);
const keys = lp.launchKeys(address);
const bump = (name) => pda(lp.PROGRAM_ID, Buffer.from(name), address.toBuffer())[1];
const tag = (name) => createHash("sha256").update("account:" + name).digest().subarray(0, 8);

// Small, deterministic RPC fixture. Supply and reserves use the public SOL
// example with an extra 10,000 raw units for creator vesting.
function fixture({ state = 0, burn = false, quote = lp.NATIVE_MINT, holders = false } = {}) {
  const records = new Map();
  const get = (key) => records.get(key.toBase58()) ?? null;
  function add(address, owner, size, executable = false) {
    const data = Buffer.alloc(size);
    records.set(address.toBase58(), { owner, data, executable, lamports: 10_000_000 });
    return data;
  }
  function token(address, mint, authority, amount) {
    const d = add(address, lp.TOKEN_PROGRAM_ID, 165);
    key(d, 0, mint);
    key(d, 32, authority);
    word(d, 64, amount);
    d[108] = 1;
    if (mint.equals(lp.NATIVE_MINT)) {
      d.writeUInt32LE(1, 109);
      word(d, 113, 1000);
      get(address).lamports = Number(amount) + 1000;
    }
    return d;
  }
  function mint(address, supply, decimals, authority) {
    const d = add(address, lp.TOKEN_PROGRAM_ID, 82);
    if (authority) {
      d.writeUInt32LE(1);
      key(d, 4, authority);
    }
    word(d, 36, supply);
    d[44] = decimals;
    d[45] = 1;
    return d;
  }

  for (const [id, so] of [[lp.PROGRAM_ID, bytes.launchpad], [lp.POOL_PROGRAM_ID, bytes.pool]]) {
    const program = add(id, LOADER_V3, 36, true);
    program.writeUInt32LE(2);
    key(program, 4, pd(id));
    const d = add(pd(id), LOADER_V3, 45 + so.length + 200);
    d.writeUInt32LE(3);
    so.copy(d, 45);
  }
  const { tx, summary } = configPlan({
    ...example, quoteMint: quote.toBase58(), burnLp: burn, totalSupply: "1000000000010000",
    vestAmount: "10000", vestDuration: "100", holderShareBps: holders ? "2000" : "0",
  }, partner, 1n);
  const wire = tx.instructions[0].data;
  const config = add(summary.config, lp.PROGRAM_ID, 856);
  word(config, 0, 0x0033_5647_4643_5452n);
  key(config, 8, partner);
  key(config, 40, partner);
  key(config, 72, quote);
  key(config, 104, partner);
  word(config, 136, 1);
  word(config, 144, pda(lp.PROGRAM_ID, Buffer.from("config"), partner.toBuffer(), config.subarray(136, 144))[1]);
  wire.copy(config, 152, 80, 96);
  word(config, 168, summary.saleAmount);
  word(config, 176, summary.poolTokens);
  wire.copy(config, 184, 96, 120);
  word(config, 208, summary.target);
  wire.copy(config, 216, 120);
  const sold = state === 0 ? summary.saleAmount / 2n : summary.saleAmount;
  const reserve = state === 2 ? 0n : lp.q(lp.decodeConfig(config), sold);
  const curve = add(address, lp.PROGRAM_ID, 384);
  word(curve, 0, 0x0033_5656_5243_5452n);
  key(curve, 8, summary.config);
  key(curve, 40, creator);
  key(curve, 72, keys.mint);
  Buffer.from(commit, "hex").copy(curve, 104);
  Buffer.from(source, "hex").copy(curve, 296);
  for (const [offset, amount] of [
    [136, sold], [144, reserve], [152, 10], [160, 25], [168, state], [176, 10], [192, 15],
    [216, bump("authority")], [224, bump("mint")], [232, bump("base")], [240, bump("quote")],
  ]) word(curve, offset, amount);
  if (state > 0) word(curve, 376, 20);
  const supply = summary.totalSupply - 3n;
  const baseMint = mint(keys.mint, supply, 6);
  if (quote.equals(lp.NATIVE_MINT)) mint(quote, 0n, 9);
  else mint(quote, 900_000_000n, 6, partner);
  const metadata = add(keys.metadata, lp.METADATA_PROGRAM_ID, 500);
  metadata[0] = 4;
  key(metadata, 1, keys.authority);
  key(metadata, 33, keys.mint);
  metadata.writeUInt32LE(32, 65);
  metadata.write("Example", 69);
  metadata.writeUInt32LE(10, 101);
  metadata.write("EX", 105);
  metadata.writeUInt32LE(200, 115);
  const baseVault = token(keys.baseVault, keys.mint, keys.authority, state === 2 ? 6040n : summary.totalSupply - sold + 5n);
  const quoteVault = token(keys.quoteVault, quote, keys.authority, reserve + (holders ? 47n : 40n));
  if (holders) {
    word(curve, 344, 100);
    word(curve, 352, 7);
    word(curve, 360, bump("holder-vault"));
    word(curve, 368, 40);
    token(lp.holderVault(address), keys.mint, keys.authority, 142n);
  }
  const k = lp.cpmmKeys(keys, quote, 0n);
  add(lp.CPMM_PROGRAM_ID, LOADER_V3, 36, true);
  tag("AmmConfig").copy(add(k.ammConfig, lp.CPMM_PROGRAM_ID, 236));
  if (state === 2) {
    word(curve, 200, 50);
    word(curve, 208, 4000);
    word(curve, 280, 10);
    word(curve, 288, 30);
    key(curve, 248, k.pool);
    const d = add(k.pool, lp.CPMM_PROGRAM_ID, 637);
    tag("PoolState").copy(d);
    [k.ammConfig, keys.authority, k.vault0, k.vault1, k.lpMint, k.mint0, k.mint1, lp.TOKEN_PROGRAM_ID,
      lp.TOKEN_PROGRAM_ID, k.observation].forEach((item, i) => key(d, 8 + 32 * i, item));
    d[328] = pda(lp.CPMM_PROGRAM_ID, Buffer.from("vault_and_lp_mint_auth_seed"))[1];
    d[330] = 9;
    d[331] = get(k.mint0).data[44];
    d[332] = get(k.mint1).data[44];
    d[390] = 1;
    word(d, 333, 86_602_540_378n);
    for (const [i, mintKey] of [k.mint0, k.mint1].entries()) {
      const depth = mintKey.equals(quote) ? summary.poolQuote : summary.poolTokens;
      token(i ? k.vault1 : k.vault0, mintKey, k.authority, depth + 20n);
      word(d, 341 + 8 * i, 2);
      word(d, 357 + 8 * i, 3);
      word(d, 397 + 8 * i, 15);
    }
    const oracle = add(k.observation, lp.CPMM_PROGRAM_ID, 4075);
    tag("ObservationState").copy(oracle);
    key(oracle, 11, k.pool);
    const issued = burn ? 0n : 86_602_540_278n;
    mint(k.lpMint, issued, 9, k.authority);
    token(k.lpAccount, k.lpMint, keys.authority, issued);
  }
  const conn = {
    rpcEndpoint: "http://localhost:8899",
    getGenesisHash: () => "local",
    getAccountInfoAndContext: (key) => ({ context: { slot: key.equals(address) ? 85 : 90 }, value: get(key) }),
    getMultipleAccountsInfoAndContext: (addresses, options) => {
      assert.deepEqual(options, { commitment: "confirmed", minContextSlot: 90 });
      return { context: { slot: 100 }, value: addresses.map(get) };
    },
  };
  return { conn, get, add, token, k, baseVault, quoteVault, baseMint, curve, config, check: () => verifyLaunch(conn, address) };
}

test("verification uses the final batch for all balances, including holder rewards and unsolicited tokens", async () => {
  const f = fixture({ holders: true });
  const batch = f.conn.getMultipleAccountsInfoAndContext;
  let reads = 0;
  f.conn.getMultipleAccountsInfoAndContext = (...args) => {
    reads++;
    word(f.curve, 152, 12);
    return batch(...args);
  };
  const v = await f.check();
  assert(v.ok, v.reason);
  assert.equal(reads, 1);
  assert.equal(v.slot, 100);
  assert.equal(v.fees.creator.quote, 12n);
  assert.equal(v.fees.holders, 7n);
  assert.equal(v.vaults.base.surplus, 5n);
  assert.equal(v.vaults.quote.surplus, 3n);
  assert.equal(v.vaults.holder.surplus, 2n);
  assert.equal(v.mint.burned, 3n);
  assert.equal(v.pool, null);
  assert.equal(v.metadata.mutable, false);
  assert.equal(v.vesting.locked, 10_000n);
});

test("sold-out accounting permits a funded future pool address", async () => {
  const f = fixture({ state: 1 });
  f.add(f.k.pool, SystemProgram.programId, 0);
  const v = await f.check();
  assert(v.ok, v.reason);
  assert.equal(v.reserve, v.target);
  assert.equal(v.state, "sold out");
});

test("post-graduation checks separate vesting, accrued fees, pending sweeps and LP custody", async () => {
  for (const quote of [lp.NATIVE_MINT, pubkey(255)]) {
    const f = fixture({ state: 2, quote });
    f.token(lp.ata(keys.authority, keys.mint), keys.mint, keys.authority, 900n);
    const v = await f.check();
    assert(v.ok, v.reason);
    assert.equal(v.vesting.claimable, 1000n);
    assert.equal(v.vaults.base.owed, 6040n);
    assert.equal(v.pendingSweep.base, 900n);
    assert.equal(v.pool.quote.creatorFees, 15n);
    assert.equal(v.pool.base.protocolAndFundFees, 5n);
    assert.equal(v.pool.lp.held, 86_602_540_278n);
    assert.equal(v.pool.lp.policy, "lock");
  }
});

test("burn evidence permits later LP deposits and donations without requiring a zero supply forever", async () => {
  const f = fixture({ state: 2, burn: true });
  assert((await f.check()).ok);
  word(f.get(f.k.pool).data, 333, 86_602_540_388n);
  word(f.get(f.k.lpMint).data, 36, 10);
  word(f.get(f.k.lpAccount).data, 64, 1);
  for (const key of [f.k.vault0, f.k.vault1]) {
    const vault = f.get(key);
    word(vault.data, 64, lp.tokenAmount(vault.data) * 2n);
    vault.lamports *= 2;
  }
  const v = await f.check();
  assert(v.ok, v.reason);
  assert.equal(v.pool.lp.supply, 10n);
  assert.equal(v.pool.lp.held, 1n);
});

test("incomplete or stale reads never verify, and RPC details stay out of error reports", async () => {
  const f = fixture();
  const batch = f.conn.getMultipleAccountsInfoAndContext;
  f.conn.getMultipleAccountsInfoAndContext = (...args) => ({ ...batch(...args), context: { slot: 89 } });
  assert.equal((await f.check()).status, "unavailable");
  f.conn.getMultipleAccountsInfoAndContext = () => ({ context: { slot: 100 }, value: [] });
  assert.equal((await f.check()).status, "unavailable");
  f.conn.getMultipleAccountsInfoAndContext = () => { throw new Error("private RPC address"); };
  const v = await f.check();
  assert.equal(v.ok, false);
  assert.doesNotMatch(v.reason, /private RPC/);
  f.conn.getMultipleAccountsInfoAndContext = (...args) => {
    const result = batch(...args);
    const configData = Buffer.from(result.value[1].data);
    configData[40]++;
    result.value[1] = { ...result.value[1], data: configData };
    return result;
  };
  assert.match((await f.check()).reason, /changed during discovery/);
});

test("older launches, alternate configs and the delayed fallback are explicitly unsupported", async () => {
  const f = fixture({ state: 2 });
  key(f.curve, 248, lp.poolKeys(keys.mint).pool);
  assert.match((await f.check()).reason, /fallback/);
  word(f.config, 256, 1);
  assert.equal((await f.check()).status, "unsupported");
  Buffer.from("76564a4b7c416c5fc0ca966a8fb1081d323aac74", "hex").copy(f.curve, 104);
  const v = await f.check();
  assert.equal(v.status, "unsupported");
  assert.match(v.reason, /revision/);
});

test("release identity, config maths, account ownership and each solvency check fail closed", async () => {
  for (const [change, reason] of [
    [(f) => f.curve[296]++, /digest/],
    [(f) => f.get(keys.metadata).data[323]++, /metadata authority/],
    [(f) => f.get(f.k.ammConfig).data[0]++, /tier 0/],
    [(f) => f.get(pd(lp.POOL_PROGRAM_ID)).data[50]++, /frozen release/],
    [(f) => f.config[344 + 24]++, /terms/],
    [(f) => f.config[8]++, /config identity/],
    [(f) => f.curve[216]++, /authority bump/],
    [(f) => word(f.curve, 144, 1), /pricing/],
    [(f) => word(f.curve, 208, 5001), /vesting/],
    [(f) => f.baseMint[44]++, /decimals/],
    [(f) => f.baseMint[46]++, /authority/],
    [(f) => word(f.baseMint, 36, 6040), /supply/],
    [(f) => f.baseVault[32]++, /authority/],
    [(f) => word(f.baseVault, 64, 6039), /Base vault holds/],
    [(f) => word(f.quoteVault, 64, 41), /Quote vault holds/],
    [(f) => f.get(keys.quoteVault).lamports--, /native backing/],
    [(f) => word(f.get(lp.holderVault(address)).data, 64, 139), /Holder vault holds/],
    [(f) => f.get(f.k.observation).data[11]++, /observation/],
    [(f) => word(f.get(f.k.lpAccount).data, 64, 0), /LP evidence/],
  ]) {
    const f = fixture({ state: 2, holders: true });
    change(f);
    const v = await f.check();
    assert.equal(v.status, "invalid", v.reason);
    assert.match(v.reason, reason);
  }
});

test("the verify command is read-only and emits machine-readable failures", () => {
  for (const extra of [[], ["--execute"], ["--payer", partner.toBase58()]]) {
    const result = spawnSync(process.execPath, ["scripts/launchpad.mjs", "verify", "--curve", "invalid", ...extra],
      { encoding: "utf8", env: { ...process.env, RPC: "http://localhost:8899", KEYPAIR: "unused" } });
    assert.equal(result.status, 1);
    if (!extra.length) assert.equal(JSON.parse(result.stdout).status, "invalid");
    else assert.match(result.stderr, /Unknown option/);
  }
});
