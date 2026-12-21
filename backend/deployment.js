// New instructions are available only when the matching programs are
// actually deployed. Hash the compiled lengths and require zero padding.
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { PROGRAM_ID, POOL_PROGRAM_ID, CPMM_PROGRAM_ID, CPMM_FEE_RECEIVER, cpmmConfigAddress } from "./launchpad_v3.js";
import { LOADER_V3 } from "./vendor/verify.js";
import { checkNetwork } from "./network.js";

export const RELEASES = [
  {
    commit: "c8e73122faea9227c0fe4f396824511de3b3b128", cpmm: true, token2022: true, localOnly: true,
    launchpad: [196000, "844f0030b2a4bf3525eb1397e4643b2cb7d1ebf8789646ef9ad512b81a8674d2"],
    pool: [112368, "52ee32085c7d511ee9bad86c30a0b88c5e7563b7f875a583d85677794069ff0c"],
  },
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

const dataAddress = (program) => PublicKey.findProgramAddressSync([program.toBytes()], LOADER_V3)[0];
const programData = [PROGRAM_ID, POOL_PROGRAM_ID].map(dataAddress);

function deployedBytes(account) {
  if (!account?.owner.equals(LOADER_V3) || account.data.length <= 45 || account.data.readUInt32LE(0) !== 3) {
    throw new Error("The launchpad program data is unavailable.");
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
  return {
    enabled: d[9] === 0, tradeRate: d.readBigUInt64LE(12),
    fee: d.readBigUInt64LE(36), creatorRate: d.readBigUInt64LE(108),
  };
}

export async function deployment(conn) {
  const network = await checkNetwork(conn);
  const [a, b, program, config, receiver] = await conn.getMultipleAccountsInfo([
    ...programData, CPMM_PROGRAM_ID, cpmmConfigAddress(0n), CPMM_FEE_RECEIVER,
  ], "confirmed");
  const launchpad = deployedBytes(a), pool = deployedBytes(b);
  let release;
  for (const candidate of RELEASES) {
    if (candidate.localOnly && network !== "local") continue;
    if (await matches(launchpad, candidate.launchpad) && await matches(pool, candidate.pool)) {
      release = candidate;
      break;
    }
  }
  const result = { network, release, cpmm: false, reason: "", amm: null };
  if (!release) result.reason = "Unrecognised launchpad or pool build. Check the deployment before signing.";
  else if (!release.cpmm) result.reason = "The devnet programs need an upgrade before launches can graduate to Raydium.";
  else if (!program?.executable || !receiver) result.reason = "Raydium pool creation is unavailable on this network.";
  else {
    try {
      result.amm = ammTerms(config);
      result.cpmm = result.amm.enabled;
      if (!result.cpmm) result.reason = "Raydium has disabled pool creation for this fee tier.";
    } catch (error) { result.reason = error.message; }
  }
  return result;
}
