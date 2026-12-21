// Execution fixtures for the reviewed v3 release. Token amounts in the
// fee receivers change with each pool creation. Check the remaining bytes,
// including mint, owner, state, native reserve and authorities.
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { dataAddress, deployedBytes, digest } from "./deployment.js";
import { MAINNET_GENESIS, DEVNET_GENESIS } from "./network.js";
import * as lp from "./launchpad_v3.js";

const mainnet = new PublicKey("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const files = {
  devnet: [
    ["mpl_token_metadata.so", lp.METADATA_PROGRAM_ID, null, "bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4"],
    ["raydium_cpmm.so", lp.CPMM_PROGRAM_ID, null, "30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1"],
    ["cpmm_amm_config_0.json", lp.cpmmConfigAddress(0n), lp.CPMM_PROGRAM_ID, "3b5ca2f3187261cc048e2353789242067c3aff19cab67168f86dbbd29d99f21c"],
    ["cpmm_create_pool_fee.json", lp.CPMM_FEE_RECEIVER, lp.TOKEN_PROGRAM_ID, "62900606186b485b1626b249c4f35bd543a4084267051f0a55d68abefa56078f"],
  ],
  mainnet: [
    ["raydium_cpmm_mainnet.so", mainnet, null, "c383e1c5b1f578f3d1bf42f12360fca67225b9adda0f3b6c293ad0d6b966818d"],
    ["cpmm_amm_config_0_mainnet.json", new PublicKey("D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2"),
      mainnet, "be8d13d1a6def925af32187937fde9ef21d2d7ca5efb1c6e1fd6611b3f12cfe1"],
    ["cpmm_create_pool_fee_mainnet.json", new PublicKey("DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8"),
      lp.TOKEN_PROGRAM_ID, "8d0a2142473fdbe08a13de259b0ea8b09bd3b3dbc1f3eec5e74f7cd0c1636149"],
  ],
};

function state(file, expected, account) {
  if (!account?.owner.equals(expected) || account.executable) throw new Error("Unexpected owner or state for " + file);
  const bytes = Buffer.from(account.data);
  if (expected.equals(lp.TOKEN_PROGRAM_ID)) {
    if (bytes.length !== lp.TOKEN_ACCOUNT_SIZE) throw new Error("Invalid token account in " + file);
    bytes.fill(0, 64, 72);
  }
  return bytes;
}

async function check(file, bytes, hash) {
  const actual = await digest(bytes);
  if (actual !== hash) {
    throw new Error(file + " differs from the tested release. Review the new bytes and rerun the integration tests. SHA-256 " + actual);
  }
  return { file, bytes: bytes.length, sha256: actual };
}

export async function verifyFixtures() {
  const report = [];
  for (const [file, address, owner, hash] of Object.values(files).flat()) {
    let bytes = readFileSync(new URL("../tests/fixtures/" + file, import.meta.url));
    if (owner) {
      const { pubkey, account } = JSON.parse(bytes);
      if (pubkey !== address.toBase58() || account.data[1] !== "base64") throw new Error("Unexpected fixture " + file);
      bytes = state(file, owner, {
        owner: new PublicKey(account.owner), executable: account.executable, data: Buffer.from(account.data[0], "base64"),
      });
    }
    report.push(await check(file, bytes, hash));
  }
  return report;
}

export async function verifyDependencies(conn, cluster) {
  const genesis = { devnet: DEVNET_GENESIS, mainnet: MAINNET_GENESIS };
  if (!Object.hasOwn(genesis, cluster) || await conn.getGenesisHash() !== genesis[cluster]) {
    throw new Error("Unexpected cluster for the dependency check.");
  }
  const requests = files[cluster].flatMap(([, id, owner]) => owner ? [id] : [id, dataAddress(id)]);
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(requests, "confirmed");
  if (value.length !== requests.length || !Number.isSafeInteger(context?.slot)) throw new Error("Incomplete fixture snapshot.");
  const checked = [];
  let i = 0;
  for (const [file, id, owner, hash] of files[cluster]) {
    const account = value[i++];
    const bytes = owner ? state(file, owner, account) : deployedBytes(id, account, value[i++]);
    checked.push(await check(file, bytes, hash));
  }
  return { cluster, slot: context.slot, checked };
}
