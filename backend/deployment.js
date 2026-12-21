// New instructions are available only when the matching programs are
// actually deployed. Hash the compiled lengths and require zero padding.
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import {
  PROGRAM_ID, POOL_PROGRAM_ID, CPMM_PROGRAM_ID, CPMM_FEE_RECEIVER, cpmmConfigAddress,
  METADATA_PROGRAM_ID, NATIVE_MINT, TOKEN_PROGRAM_ID,
} from "./launchpad_v3.js";
import { LOADER_V3 } from "./vendor/verify.js";
import { checkNetwork } from "./network.js";

export const RELEASES = [
  {
    commit: "2136b11cad4d3ff0cde154f1d192ac9608285dd9", cpmm: true,
    launchpad: [182824, "113ea8e265fe0d80f0823093dd032f28661f8b5b0822a5e9ad3a48b10015e62e"],
    pool: [108840, "1f5130c3601490b32499f23a021632fc4294bd43512b94835659ec4786cfd0fd"],
  },
  {
    commit: "76564a4b7c416c5fc0ca966a8fb1081d323aac74", cpmm: false,
    launchpad: [140528, "42dc73a767e47a7fc8d9aa6fafb5ac5b419b2798d6665561a9cdf7edbfcb330d"],
    pool: [109888, "b3710be4cb9d557aaec4af9efc788a13f77a4b24edfef93d10c68a3f1d99231f"],
  },
];

export async function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function matches(bytes, [size, hash]) {
  return bytes.length >= size && !bytes.subarray(size).some(Boolean) && await digest(bytes.subarray(0, size)) === hash;
}

export const dataAddress = (program) => PublicKey.findProgramAddressSync([program.toBytes()], LOADER_V3)[0];
const programData = [PROGRAM_ID, POOL_PROGRAM_ID].map(dataAddress);

export function deployedBytes(id, program, account) {
  if (!program?.executable || !program.owner.equals(LOADER_V3) || program.data.length !== 36 ||
      program.data.readUInt32LE(0) !== 2 || !program.data.subarray(4).equals(dataAddress(id).toBuffer())) {
    throw new Error("Invalid executable or program data linkage.");
  }
  if (!account?.owner.equals(LOADER_V3) || account.executable || account.data.length <= 45 ||
      account.data.readUInt32LE(0) !== 3 || account.data[12] > 1) {
    throw new Error("Invalid loader program data.");
  }
  return account.data.subarray(45);
}

export function ammTerms(account, index = 0n) {
  if (!account?.owner.equals(CPMM_PROGRAM_ID) || account.data.length !== 236 ||
      !account.data.subarray(0, 8).equals(Buffer.from([218, 244, 33, 104, 203, 203, 43, 111])) ||
      account.data.readUInt16LE(10) !== Number(index)) {
    throw new Error("Raydium pool settings could not be confirmed.");
  }
  const d = account.data;
  const terms = {
    enabled: d[9] === 0, tradeRate: d.readBigUInt64LE(12),
    fee: d.readBigUInt64LE(36), creatorRate: d.readBigUInt64LE(108),
  };
  if (terms.tradeRate + terms.creatorRate >= 1_000_000n) throw new Error("Invalid Raydium fee rates.");
  return terms;
}

export function poolAvailability(program, config, receiver) {
  if (!program?.executable) throw new Error("Raydium pool creation is unavailable on this network.");
  if (!receiver?.owner.equals(TOKEN_PROGRAM_ID) || receiver.executable || receiver.data.length !== 165 ||
      !receiver.data.subarray(0, 32).equals(NATIVE_MINT.toBuffer()) ||
      receiver.data[108] !== 1 || receiver.data.readUInt32LE(109) !== 1) {
    throw new Error("Raydium's pool creation fee account is unavailable.");
  }
  return ammTerms(config);
}

export async function deployment(conn) {
  const network = await checkNetwork(conn);
  const [lp, lpData, market, marketData, program, config, receiver, metadata] = await conn.getMultipleAccountsInfo([
    PROGRAM_ID, programData[0], POOL_PROGRAM_ID, programData[1],
    CPMM_PROGRAM_ID, cpmmConfigAddress(0n), CPMM_FEE_RECEIVER, METADATA_PROGRAM_ID,
  ], "confirmed");
  const launchpad = deployedBytes(PROGRAM_ID, lp, lpData);
  const pool = deployedBytes(POOL_PROGRAM_ID, market, marketData);
  let release;
  for (const candidate of RELEASES) {
    if (await matches(launchpad, candidate.launchpad) && await matches(pool, candidate.pool)) {
      release = candidate;
      break;
    }
  }
  const result = { network, release, cpmm: false, reason: "", metadata: !!metadata?.executable, amm: null };
  // Report current external terms even if the installed pair still needs
  // upgrading. A disabled creation tier does not disable existing pools.
  try {
    result.amm = poolAvailability(program, config, receiver);
    if (!result.amm.enabled) result.reason = "Raydium has disabled pool creation for this fee tier.";
  } catch (error) { result.reason = error.message; }
  if (!release) result.reason = "Unrecognised launchpad or pool build. Check the deployment before signing.";
  else if (!release.cpmm) result.reason = "The programs need an upgrade before launches can graduate to Raydium.";
  else result.cpmm = !!result.amm?.enabled;
  return result;
}
