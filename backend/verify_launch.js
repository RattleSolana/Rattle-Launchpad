// Read-only verification for the frozen SPL Token launchpad's Raydium route.
// Discovery reads choose addresses. Every assertion about current state uses
// a single getMultipleAccounts response, including the deployed programs.
import { createHash } from "node:crypto";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import * as lp from "./launchpad_v3.js";
import { ammTerms, matches, RELEASES, deployedBytes, dataAddress as programData } from "./deployment.js";
import { checkNetwork } from "./network.js";
import { readPool } from "./raydium.js";
import { graduationReceipt, ReceiptError } from "./receipts.js";

const FROZEN = RELEASES.find((r) => r.commit === "1dcb9386119586301f88c080652bb8a990398d6a");
const SOURCE_SHA256 = "7319db264ddbdd9edb4a06dd997b4c1ac3b0caa04dac791687f9faf4e0174d24";
const COMMITMENT = "confirmed";
const addressAt = (data, offset) => new PublicKey(data.subarray(offset, offset + 32));
const programs = [["launchpad", lp.PROGRAM_ID], ["pool", lp.POOL_PROGRAM_ID]];
const observationTag = createHash("sha256").update("account:ObservationState").digest().subarray(0, 8);

class VerificationError extends Error {
  constructor(reason, status) {
    super(reason);
    this.status = status;
  }
}

function check(ok, reason, status = "invalid") {
  if (!ok) throw new VerificationError(reason, status);
}

function dataOf(account, owner, label, size) {
  check(account?.owner.equals(owner) && !account.executable, `${label} missing or wrong owner.`);
  if (size) check(account.data.length === size, `${label} size mismatch.`);
  return account.data;
}

function slotOf(response, minimum = 0) {
  const slot = response?.context?.slot;
  check(Number.isSafeInteger(slot) && slot >= minimum, "RPC returned an inconsistent context slot.", "unavailable");
  return slot;
}

function decodeCurve(account, address) {
  const data = dataOf(account, lp.PROGRAM_ID, "Curve", lp.CURVE_SIZE);
  const curve = lp.decodeCurve(data, address);
  check(curve, "Invalid v3 curve.");
  return curve;
}

function decodeConfig(account, address) {
  const data = dataOf(account, lp.PROGRAM_ID, "Config", lp.CONFIG_SIZE);
  const count = data.readBigUInt64LE(336);
  check(count > 0n && count <= 16n, "Invalid curve segment count.");
  const config = lp.decodeConfig(data, address);
  check(config && lp.configAddress(config.partner, config.id).equals(address), "Invalid config identity.");
  return config;
}

async function snapshot(conn, address, report) {
  const discovery = await conn.getAccountInfoAndContext(address, COMMITMENT);
  const first = decodeCurve(discovery.value, address);
  const terms = await conn.getAccountInfoAndContext(first.config, { commitment: COMMITMENT, minContextSlot: slotOf(discovery) });
  const config = decodeConfig(terms.value, first.config);
  const keys = lp.launchKeys(address);
  const k = lp.cpmmKeys(keys, config.quoteMint, 0n);
  const addresses = [
    address, first.config, keys.mint, config.quoteMint, keys.metadata, keys.baseVault, keys.quoteVault, lp.holderVault(address),
    lp.ata(keys.authority, keys.mint), lp.ata(keys.authority, config.quoteMint),
    lp.CPMM_PROGRAM_ID, k.ammConfig, k.pool, k.vault0, k.vault1, k.lpMint, k.lpAccount, k.observation,
    ...programs.flatMap(([, program]) => [program, programData(program)]),
  ];
  const minContextSlot = slotOf(terms, slotOf(discovery));
  const batch = await conn.getMultipleAccountsInfoAndContext(addresses, { commitment: COMMITMENT, minContextSlot });
  report.slot = slotOf(batch, minContextSlot);
  check(batch.value?.length === addresses.length, "Incomplete RPC snapshot.", "unavailable");
  const accounts = new Map(addresses.map((key, i) => [key.toBase58(), batch.value[i]]));
  const get = (key) => {
    check(accounts.has(key.toBase58()), "Address outside the snapshot.", "unavailable");
    return accounts.get(key.toBase58());
  };
  const curve = decodeCurve(get(address), address);
  check(curve.config.equals(first.config), "Config changed during discovery.", "unavailable");
  const current = decodeConfig(get(first.config), first.config);
  check(get(first.config).data.equals(terms.value.data), "Config changed during discovery.", "unavailable");
  return { get, keys, k, curve, config: current, slot: BigInt(report.slot) };
}

async function checkPrograms(get, report) {
  report.upgradeAuthorities = {};
  for (const [name, program] of programs) {
    let bytes;
    try { bytes = deployedBytes(program, get(program), get(programData(program))); }
    catch { throw new VerificationError(`Invalid ${name} program linkage.`, "invalid"); }
    check(await matches(bytes, FROZEN[name]), `Deployed ${name} differs from the frozen release.`);
    // Whoever this is can replace the program after this snapshot.
    const { data } = get(programData(program));
    report.upgradeAuthorities[name] = data[12] === 1 ? new PublicKey(data.subarray(13, 45)) : null;
  }
}

function checkIdentity({ get, keys, k, curve: c, config: cfg }, report) {
  const raw = get(c.address).data;
  const terms = get(cfg.address).data;
  report.source = { commit: lp.sourceCommit(c), sha256: lp.sourceSha256(c) };
  check(report.source.commit === FROZEN.commit, "Earlier or unsupported launch revision.", "unsupported");
  check(report.source.sha256 === SOURCE_SHA256, "Recorded source digest differs from the frozen release.");
  check(cfg.graduateCpmm && cfg.cpmmIndex === 0n, "Only Raydium CPMM tier 0 configs are supported.", "unsupported");
  check((terms.readBigUInt64LE(256) & ~0x0000_ffff_ffff_00ffn) === 0n, "Unsupported config flags.", "unsupported");
  check(c.mint.equals(keys.mint) && !c.mint.equals(cfg.quoteMint), "Launch mint mismatch.");
  if (c.state === 2) {
    check(!c.pool.equals(lp.poolKeys(c.mint).pool), "Launch graduated via the Pool v3 fallback.", "unsupported");
    check(c.pool.equals(k.pool), "Unexpected Raydium pool address.");
  }
  const [, bump] = PublicKey.findProgramAddressSync([Buffer.from("config"), cfg.partner.toBuffer(), terms.subarray(136, 144)], lp.PROGRAM_ID);
  check(terms.readBigUInt64LE(144) === BigInt(bump), "Invalid config bump.");
  for (const [seed, offset] of [["authority", 216], ["mint", 224], ["base", 232], ["quote", 240]]) {
    const [, expected] = PublicKey.findProgramAddressSync([Buffer.from(seed), c.address.toBuffer()], lp.PROGRAM_ID);
    check(raw.readBigUInt64LE(offset) === BigInt(expected), `Invalid ${seed} bump.`);
  }
  const preview = lp.checkConfig({ ...cfg, cpmm: { index: cfg.cpmmIndex, burnLp: cfg.burnLp },
    segments: cfg.segments.map(({ end, vq, vt }) => [end, vq, vt]) });
  check(!preview.error && preview.threshold === cfg.threshold && preview.poolTokens === cfg.poolTokens &&
    preview.saleAmount === cfg.saleAmount && preview.segments.every((s, i) => s.q0 === cfg.segments[i].q0),
    "Config terms do not reproduce the recorded curve and graduation amounts.");
}

function checkState({ curve: c, config: cfg, slot }) {
  const graduated = c.state === 2;
  check([0, 1, 2].includes(c.state) && (c.state === 0 ? c.sold < cfg.saleAmount : c.sold === cfg.saleAmount),
    "Sale state and tokens sold disagree.");
  check(c.reserve === (graduated ? 0n : lp.q(cfg, c.sold)), "Recorded reserve disagrees with curve pricing.");
  check(c.launchSlot <= c.volSlot && c.volSlot <= slot, "Invalid launch or volatility slot.");
  check(c.state === 0 ? c.soldOutSlot === 0n : c.soldOutSlot >= c.launchSlot && c.soldOutSlot <= slot, "Invalid sell-out slot.");
  check(graduated ? c.graduationSlot >= c.soldOutSlot && c.graduationSlot <= slot
    : c.graduationSlot === 0n && c.pool.equals(PublicKey.default), "Invalid graduation state.");
  check(graduated || cfg.baseFees || c.creatorBaseFees + c.platformBaseFees === 0n, "Unexpected base fees.");
  check(cfg.holderShareBps || !(c.holderFees || c.holderAcc || c.holderInactive || c.holderStaked), "Unexpected holder rewards.");
  const unlocked = lp.vested(cfg, { ...c, vestClaimed: 0n }, slot);
  check(c.vestClaimed <= unlocked, "Claimed vesting exceeds the amount unlocked at this slot.");
  return { allocation: cfg.vestAmount, claimed: c.vestClaimed, claimable: unlocked - c.vestClaimed, locked: cfg.vestAmount - unlocked };
}

function mint(get, address, label) {
  const d = dataOf(get(address), lp.TOKEN_PROGRAM_ID, label, lp.MINT_SIZE);
  const authority = (at) => {
    const tag = d.readUInt32LE(at);
    check(tag <= 1, `Invalid ${label} authority option.`);
    return tag ? addressAt(d, at + 4) : null;
  };
  check(d[45] === 1, `${label} is uninitialized.`);
  return { address, supply: d.readBigUInt64LE(36), decimals: d[44], mintAuthority: authority(0), freezeAuthority: authority(46) };
}

function vault(get, address, expectedMint, authority, label, owed = 0n) {
  const account = get(address);
  const d = dataOf(account, lp.TOKEN_PROGRAM_ID, label, lp.TOKEN_ACCOUNT_SIZE);
  check(addressAt(d, 0).equals(expectedMint) && addressAt(d, 32).equals(authority), `${label} mint or authority mismatch.`);
  check(d[108] === 1 && !d.readUInt32LE(72) && !d.readBigUInt64LE(121) && !d.readUInt32LE(129),
    `${label} is frozen, uninitialized or has an unexpected authority.`);
  const amount = lp.tokenAmount(d);
  const native = expectedMint.equals(lp.NATIVE_MINT);
  check(d.readUInt32LE(109) === Number(native), `${label} native flag mismatch.`);
  if (native) {
    check(Number.isSafeInteger(account.lamports), "RPC lost lamport precision.", "unavailable");
    check(BigInt(account.lamports) >= amount + d.readBigUInt64LE(113), `${label} lacks native backing.`);
  }
  check(amount >= owed, `${label} holds ${amount} but owes ${owed}.`);
  return { address, amount, owed, surplus: amount - owed };
}

// A predictable address can have a lamport balance before its token account
// is created. It contributes no tokens to the launch in that state.
const empty = (a) => !a || (a.owner.equals(SystemProgram.programId) && !a.executable && a.data.length === 0);

function metadataOf(get, keys, policy) {
  const d = dataOf(get(keys.metadata), lp.METADATA_PROGRAM_ID, "Token Metadata");
  check(d.length >= 65 && d[0] === 4 && addressAt(d, 33).equals(keys.mint), "Invalid launch metadata.");
  const updateAuthority = addressAt(d, 1);
  // MetadataV1 stores three Borsh strings followed by seller fees, an
  // optional creator list, the primary sale bit and the mutability bit.
  let at = 65;
  for (const limit of [32, 10, 200]) {
    check(at + 4 <= d.length && d.readUInt32LE(at) <= limit, "Invalid metadata field length.");
    at += 4 + d.readUInt32LE(at);
  }
  at += 2;
  check(d[at] === 0 || d[at] === 1, "Invalid metadata creators.");
  if (d[at++] === 1) {
    check(at + 4 <= d.length, "Truncated metadata creators.");
    at += 4 + 34 * d.readUInt32LE(at);
  }
  check(d[at] <= 1 && d[at + 1] <= 1, "Invalid metadata flags.");
  const mutable = d[at + 1] === 1;
  check(policy !== 0n || (!mutable && updateAuthority.equals(keys.authority)), "Immutable metadata authority or policy mismatch.");
  return { address: keys.metadata, policy, updateAuthority, mutable };
}

function checkBalances({ get, keys, curve: c, config: cfg }, report) {
  const base = mint(get, c.mint, "Launch mint");
  const quote = mint(get, cfg.quoteMint, "Quote mint");
  check(!base.mintAuthority && !base.freezeAuthority && BigInt(base.decimals) === cfg.tokenDecimals &&
    base.supply <= cfg.totalSupply, "Unexpected launch mint authority, decimals or supply.");
  if (cfg.quoteMint.equals(lp.NATIVE_MINT)) {
    check(quote.decimals === 9 && !quote.mintAuthority && !quote.freezeAuthority, "Invalid wrapped SOL mint.");
  }
  report.metadata = metadataOf(get, keys, cfg.metadataPolicy);
  report.mint = { ...base, initialSupply: cfg.totalSupply, burned: cfg.totalSupply - base.supply };
  report.quoteMint = quote;
  const baseFees = c.creatorBaseFees + c.platformBaseFees;
  const quoteFees = c.creatorFees + c.platformFees + c.holderFees;
  const inventory = c.state === 2 ? cfg.vestAmount - c.vestClaimed : cfg.totalSupply - c.sold;
  const holder = lp.holderVault(c.address);
  const staked = c.holderStaked + c.holderInactive;
  const holderBump = get(c.address).data.readBigUInt64LE(360);
  const hasHolderVault = !empty(get(holder));
  if (hasHolderVault) {
    const [, expected] = PublicKey.findProgramAddressSync([Buffer.from("holder-vault"), c.address.toBuffer()], lp.PROGRAM_ID);
    check(cfg.holderShareBps && holderBump === BigInt(expected), "Holder vault config or bump mismatch.");
  } else check(!(staked || holderBump || c.holderFees || c.holderAcc), "Missing holder vault.");
  report.vaults = {
    base: vault(get, keys.baseVault, c.mint, keys.authority, "Base vault", inventory + baseFees),
    quote: vault(get, keys.quoteVault, cfg.quoteMint, keys.authority, "Quote vault", c.reserve + quoteFees),
    holder: hasHolderVault ? vault(get, holder, c.mint, keys.authority, "Holder vault", staked) : null,
  };
  report.fees = {
    creator: { base: c.creatorBaseFees, quote: c.creatorFees },
    platform: { base: c.platformBaseFees, quote: c.platformFees }, holders: c.holderFees,
  };
  report.stake = { active: c.holderStaked, inactive: c.holderInactive };
  const pending = (token) => {
    const address = lp.ata(keys.authority, token);
    return empty(get(address)) ? 0n : vault(get, address, token, keys.authority, "Collection account").amount;
  };
  report.pendingSweep = { base: pending(c.mint), quote: pending(cfg.quoteMint) };
}

async function checkPool({ get, k, keys, curve, config }, report) {
  if (curve.state !== 2) {
    check(empty(get(k.pool)), "Pool exists before graduation.");
    return null;
  }
  // Reuse the operator's packed-state decoder on this snapshot only.
  let pool;
  try {
    pool = await readPool({ getMultipleAccountsInfo: (addresses) => addresses.map(get) }, config, curve);
  } catch (error) {
    throw new VerificationError(error.message, "invalid");
  }
  const state = get(k.pool).data;
  const oracle = dataOf(get(k.observation), lp.CPMM_PROGRAM_ID, "Raydium observation", 4075);
  check(oracle.subarray(0, 8).equals(observationTag) && addressAt(oracle, 11).equals(k.pool), "Raydium observation pool mismatch.");
  const [, bump] = PublicKey.findProgramAddressSync([Buffer.from("vault_and_lp_mint_auth_seed")], lp.CPMM_PROGRAM_ID);
  check(state[328] === bump && state[330] === 9 && state[331 + pool.quoteIndex] === report.quoteMint.decimals &&
    state[332 - pool.quoteIndex] === report.mint.decimals, "Raydium bump or mint decimals mismatch.");
  const [baseAddress, quoteAddress] = pool.quoteIndex ? [k.vault0, k.vault1] : [k.vault1, k.vault0];
  const base = vault(get, baseAddress, curve.mint, k.authority, "Raydium base vault", pool.base + pool.baseFees);
  const quote = vault(get, quoteAddress, config.quoteMint, k.authority, "Raydium quote vault", pool.quote + pool.quoteFees);
  const lpMint = mint(get, k.lpMint, "LP mint");
  check(lpMint.mintAuthority?.equals(k.authority) && !lpMint.freezeAuthority && lpMint.decimals === 9, "Unexpected LP mint terms.");
  const held = vault(get, k.lpAccount, k.lpMint, keys.authority, "LP account").amount;
  const liquidity = state.readBigUInt64LE(333);
  check(held <= lpMint.supply && lpMint.supply + 100n <= liquidity, "LP balances exceed Raydium liquidity.");
  // Raydium issues floor(sqrt(x*y)) minus 100 LP units. Later liquidity
  // changes and unsolicited transfers make this a lower bound only.
  const initialProduct = report.graduation.poolQuote * report.graduation.poolTokens;
  const evidence = config.burnLp ? liquidity - lpMint.supply : held + 100n;
  check((evidence + 1n) ** 2n > initialProduct, "Insufficient LP evidence for the configured graduation policy.");
  check(pool.base * pool.quote >= liquidity ** 2n, "Raydium reserves fall below accounted liquidity.");
  return {
    address: k.pool, authority: k.authority, openTime: pool.openTime, swapDisabled: pool.swapDisabled,
    base: { address: baseAddress, amount: base.amount, reserve: pool.base, creatorFees: pool.baseFees, protocolAndFundFees: base.surplus },
    quote: { address: quoteAddress, amount: quote.amount, reserve: pool.quote, creatorFees: pool.quoteFees, protocolAndFundFees: quote.surplus },
    lp: { policy: config.burnLp ? "burn" : "lock", mint: k.lpMint, account: k.lpAccount, held, supply: lpMint.supply, liquidity },
  };
}

export async function verifyLaunch(conn, address, { graduationSignature } = {}) {
  const report = { ok: false, commitment: COMMITMENT };
  try {
    try { report.curve = new PublicKey(address); }
    catch { throw new VerificationError("Invalid curve address.", "invalid"); }
    report.network = await checkNetwork(conn);
    const snapshotData = await snapshot(conn, report.curve, report);
    const { get, curve, config, keys, k } = snapshotData;
    Object.assign(report, {
      config: config.address, partner: config.partner, creator: curve.creator, feeRecipient: config.feeRecipient,
      leftoverReceiver: config.leftoverReceiver, authority: keys.authority, state: lp.STATES[curve.state],
      launchSlot: curve.launchSlot, soldOutSlot: curve.soldOutSlot, graduationSlot: curve.graduationSlot,
      sold: curve.sold, saleAmount: config.saleAmount, reserve: curve.reserve, target: config.threshold,
    });
    checkIdentity(snapshotData, report);
    await checkPrograms(get, report);
    check(get(lp.CPMM_PROGRAM_ID)?.executable, "Raydium program unavailable.");
    try {
      report.tier = { address: k.ammConfig, ...ammTerms(get(k.ammConfig)) };
    } catch {
      throw new VerificationError("Invalid Raydium CPMM tier 0 settings.", "invalid");
    }
    report.vesting = checkState(snapshotData);
    report.graduation = { ...lp.graduation(config), burnLp: config.burnLp };
    checkBalances(snapshotData, report);
    report.pool = await checkPool(snapshotData, report);
    for (const side of ["base", "quote"]) {
      const token = side === "base" ? report.mint : report.quoteMint;
      const tracked = report.vaults[side].amount + report.pendingSweep[side] + (report.pool?.[side].amount ?? 0n) +
        (side === "base" ? report.vaults.holder?.amount ?? 0n : 0n);
      if (!token.address.equals(lp.NATIVE_MINT)) check(tracked <= token.supply, `Tracked ${side} balances exceed mint supply.`);
      token.tracked = tracked;
    }
    if (graduationSignature !== undefined) {
      report.graduationReceipt = await graduationReceipt(conn, graduationSignature, snapshotData);
    }
    return { ...report, ok: true, status: "verified" };
  } catch (error) {
    const known = error instanceof VerificationError || error instanceof ReceiptError;
    return { ...report, status: known ? error.status : "unavailable",
      reason: known ? error.message : "Could not read or decode the test-network snapshot." };
  }
}
