// Creator vesting, holder positions and partner referral entries. Claims
// use on-chain amounts at execution. The summaries quote a confirmed slot.
import * as lp from "./launchpad_v3.js";
import { SystemProgram } from "@solana/web3.js";

// A PDA can already hold lamports before the program creates its account.
const uninitialized = account => !account ||
  (account.owner.equals(SystemProgram.programId) && !account.executable && account.data.length === 0);

export function vestingAt({ config, curve }, slot) {
  const started = curve.state === 2;
  const cliff = started ? curve.graduationSlot + config.vestCliff : null;
  const claimable = lp.vested(config, curve, slot);
  if (claimable < 0n || curve.vestClaimed + claimable > config.vestAmount) {
    throw new Error("Inconsistent vesting snapshot.");
  }
  return {
    slot, allocation: config.vestAmount, claimed: curve.vestClaimed, claimable,
    locked: config.vestAmount - curve.vestClaimed - claimable,
    cliffSlot: cliff, fullyVestedSlot: started ? cliff + config.vestDuration : null,
  };
}

export async function vestingPlan(conn, payer, launch) {
  const { keys, curve } = launch;
  if (!curve.creator.equals(payer)) throw new Error("Only the creator can claim vested tokens.");
  if (curve.state !== 2) throw new Error("Vesting starts at graduation.");
  const vesting = vestingAt(launch, BigInt(await conn.getSlot("confirmed")));
  if (!vesting.claimable) throw new Error("No vested tokens to claim at this slot.");
  return { tx: lp.vestTx(keys, payer), summary: { curve: curve.address, mint: curve.mint, vesting } };
}

export async function holderState(conn, owner, { keys, config }) {
  if (!config.holderShareBps) throw new Error("Holder rewards are disabled for this config.");
  const address = lp.holderPosition(keys.curve, owner);
  // Accumulator and position must come from the same bank.
  const { context, value: [current, account] } =
    await conn.getMultipleAccountsInfoAndContext([keys.curve, address], "confirmed");
  const curve = current?.owner.equals(lp.PROGRAM_ID) && lp.decodeCurve(current.data, keys.curve);
  if (!curve || !curve.config.equals(config.address) || !curve.mint.equals(keys.mint)) {
    throw new Error("Unexpected holder curve.");
  }
  if (!Number.isSafeInteger(context?.slot) || context.slot < 0 || account === undefined) {
    throw new Error("Incomplete holder snapshot.");
  }
  const slot = BigInt(context.slot);
  let pos = null;
  if (!uninitialized(account)) {
    pos = account.owner.equals(lp.PROGRAM_ID) && lp.decodeHolder(account.data, address);
    if (!pos || !pos.owner.equals(owner) || !pos.curve.equals(keys.curve) ||
        pos.snapshot > curve.holderAcc || pos.staked > curve.holderStaked || pos.inactive > curve.holderInactive) {
      throw new Error("Unexpected holder position.");
    }
  }
  const claimable = pos ? lp.holderClaimable(curve, pos) : 0n;
  if (claimable > curve.holderFees) throw new Error("Claim exceeds the holder fee balance.");
  const minimum = lp.minStaked(config);
  return {
    owner, curve: keys.curve, mint: keys.mint, quoteMint: config.quoteMint, position: address, slot,
    stakeOpen: curve.state === 0, totalActive: curve.holderStaked, minimumActive: minimum,
    sharingFees: curve.state === 0 && curve.holderStaked >= minimum,
    active: pos?.staked ?? 0n, inactive: pos?.inactive ?? 0n,
    activation: lp.holderActivation(pos, slot), activateSlot: pos?.activateSlot ?? null,
    unlockSlot: pos?.unlockSlot ?? null, claimable,
  };
}

export async function holderPlan(conn, owner, launch, action, amount) {
  const { keys, config } = launch;
  const position = await holderState(conn, owner, launch);
  if (action === "rewards") {
    if (!position.claimable && position.activation !== "due") {
      throw new Error("No holder rewards or stake activation due.");
    }
    return {
      tx: lp.holderClaimTx(keys, config.quoteMint, owner),
      summary: { action, position, activate: position.activation === "due" },
    };
  }
  if (!["stake", "unstake"].includes(action) || typeof amount !== "bigint" || amount <= 0n || amount > lp.MAX_U64) {
    throw new Error("Expected a positive stake or unstake amount.");
  }
  const summary = { action, position, amount };
  if (action === "stake") {
    if (!position.stakeOpen) throw new Error("New stakes require a trading curve.");
    summary.activationDelay = lp.HOLDER_ACTIVATION_SLOTS;
    summary.lockSlots = lp.HOLDER_LOCK_SLOTS;
    summary.relocksEntirePosition = position.active + position.inactive > 0n;
    return { tx: lp.holderStakeTx(keys, owner, amount), summary };
  }
  if (position.active + position.inactive < amount) throw new Error("Amount exceeds your stake.");
  if (position.slot < position.unlockSlot) throw new Error("Stake is locked until slot " + position.unlockSlot + ".");
  return { tx: lp.holderUnstakeTx(keys, owner, amount), summary };
}

export async function referralEntry(conn, config, owner) {
  const address = lp.referrerEntry(config.address, owner);
  const account = await conn.getAccountInfo(address, "confirmed");
  if (uninitialized(account)) return null;
  const entry = account.owner.equals(lp.PROGRAM_ID) && lp.decodeReferrerEntry(account.data, address);
  if (!entry || !entry.owner.equals(owner) || !entry.config.equals(config.address)) {
    throw new Error("Unexpected referrer entry.");
  }
  return address;
}

export async function referrerPlan(conn, partner, config, owner, allow) {
  if (!partner.equals(config.partner)) throw new Error("Only the config partner can change the referrer list.");
  if (!config.referrerAllowlist) throw new Error("This config has no referrer list.");
  const entry = await referralEntry(conn, config, owner);
  if (allow && entry) throw new Error("Referrer already allowed.");
  if (!allow && !entry) throw new Error("Referrer is absent from the list.");
  const build = allow ? lp.allowReferrerTx : lp.revokeReferrerTx;
  return {
    tx: build(config.address, partner, owner),
    summary: { config: config.address, referrer: owner, entry: lp.referrerEntry(config.address, owner), allow },
  };
}
