#!/usr/bin/env node
// Transaction builder and operator for the frozen v3 launchpad.
// Changing state requires both --execute and a matching explicit keypair.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Connection, PublicKey } from "@solana/web3.js";
import { loadKeypair } from "../keypair.js";
import * as lp from "../launchpad_v3.js";
import { DEVNET_RPC } from "../network.js";
import { deployment } from "../deployment.js";
import { verifyLaunch } from "../verify_launch.js";
import { receipt } from "../receipts.js";
import * as op from "../operations.js";
import { holderPlan, holderState, referrerPlan, vestingAt, vestingPlan } from "../rewards.js";
import { execute, prepare } from "../transactions.js";

const help = `Rattle Launchpad · Solana devnet and local validators
Usage: node scripts/launchpad.mjs <command> [options]
  status
  preview     --terms <file> --id <integer> --payer <pubkey>  (offline)
  config      --terms <file> --id <integer>
  terms       --config <pubkey>
  launch      --config <pubkey> --name <name> --symbol <ticker> [--uri <link>] [--first-buy <amount>]
  show        --curve <pubkey>
  verify      --curve <pubkey> [--graduation-signature <signature>]  (read-only)
  receipt     --signature <signature>  (execution slot, fees and token changes)
  quote       --curve <pubkey> --side buy|sell --amount <amount> [--referrer <owner>]
  trade       --curve <pubkey> --side buy|sell --amount <amount> --min-out <amount> [--referrer <owner>]
  finish      --curve <pubkey> --max-in <amount>  (donate the last base units to fees, zero output)
  ready       --config <pubkey>
  graduate    --curve <pubkey> [--max-funding <lamports>]
  graduate-ready --config <pubkey> [--max-funding <lamports>]  (oldest only)
  collect     --curve <pubkey>
  claim       --curve <pubkey> --role creator|platform
  vest        --curve <pubkey>  (claim unlocked creator tokens)
  transfer-creator --curve <pubkey> --new-creator <pubkey>  (fees and vesting go to the new creator, who also signs)
  holder      --curve <pubkey> --owner <pubkey>  (read-only position)
  stake       --curve <pubkey> --amount <amount>  (resets the entire position lock)
  rewards     --curve <pubkey>  (activate stake and claim holder fees)
  unstake     --curve <pubkey> --amount <amount>
  allow-referrer  --config <pubkey> --owner <pubkey>
  revoke-referrer --config <pubkey> --owner <pubkey>

All amounts are unsigned base units. SOL amounts are lamports.
Transaction commands require --payer <pubkey> and simulate by default.
Set KEYPAIR to the dedicated signer file and add --execute to submit.
Graduation also requires --max-funding when submitting.
transfer-creator also needs NEW_CREATOR_KEYPAIR, the new creator's signer file.
Optional --priority off|normal|fast. RPC defaults to Solana devnet.`;

const specs = {
  status: [], preview: ["terms", "id", "payer"], config: ["terms", "id"],
  terms: ["config"], launch: ["config", "name", "symbol", "uri", "first-buy"],
  verify: ["curve", "graduation-signature"], receipt: ["signature"],
  show: ["curve"], quote: ["curve", "side", "amount", "referrer"],
  trade: ["curve", "side", "amount", "min-out", "referrer"], finish: ["curve", "max-in"],
  ready: ["config"], "graduate-ready": ["config", "max-funding"],
  graduate: ["curve", "max-funding"], collect: ["curve"], claim: ["curve", "role"],
  vest: ["curve"], "transfer-creator": ["curve", "new-creator"], holder: ["curve", "owner"], stake: ["curve", "amount"], rewards: ["curve"],
  unstake: ["curve", "amount"], "allow-referrer": ["config", "owner"], "revoke-referrer": ["config", "owner"],
};
const graduations = new Set(["graduate", "graduate-ready"]);
const transactions = new Set(["config", "launch", "trade", "finish", ...graduations, "collect", "claim",
  "vest", "transfer-creator", "stake", "rewards", "unstake", "allow-referrer", "revoke-referrer"]);
const print = (data) => console.log(JSON.stringify(data, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

async function main([command, ...args]) {
  if (!command || ["help", "--help", "-h"].includes(command)) return console.log(help);
  if (!Object.hasOwn(specs, command)) throw new Error(`Unknown command.\n${help}`);
  const write = transactions.has(command);
  const fields = [...specs[command], ...(write ? ["payer", "priority", "execute"] : [])];
  const options = Object.fromEntries(fields.map((key) => [key, { type: key === "execute" ? "boolean" : "string" }]));
  const parsed = parseArgs({ args, options, tokens: true });
  const a = parsed.values;
  if (parsed.tokens.length !== Object.keys(a).length) throw new Error("Specify each flag only once.");
  for (const key of fields) {
    if (!["priority", "execute", "uri", "first-buy", "max-funding", "referrer", "graduation-signature"].includes(key) && !a[key]) {
      throw new Error(`Missing --${key}.`);
    }
  }
  const amount = (field) => op.integer(a[field], field, { positive: true });
  const payer = a.payer && new PublicKey(a.payer);
  const owner = a.owner && new PublicKey(a.owner);
  const referrer = a.referrer === undefined ? null : new PublicKey(a.referrer);
  const maxFunding = a["max-funding"] === undefined ? null : amount("max-funding");
  if (graduations.has(command) && a.execute && !maxFunding) throw new Error("Set --max-funding in lamports for graduation.");
  const configPlan = () => op.configPlan(read(a.terms), payer, op.integer(a.id, "id"));
  if (command === "preview") return print(configPlan().summary);
  const conn = new Connection(process.env.RPC ?? DEVNET_RPC, "confirmed");
  if (command === "receipt") {
    const report = await receipt(conn, a.signature);
    if (!report.ok) process.exitCode = 1;
    return print(report);
  }
  if (command === "verify") {
    const report = await verifyLaunch(conn, a.curve, { graduationSignature: a["graduation-signature"] });
    if (!report.ok) process.exitCode = 1;
    return print(report);
  }
  const status = await deployment(conn);
  if (command === "status") return print(status);
  if (command === "launch" && !status.metadata) throw new Error("Token Metadata is unavailable.");
  if (!status.release?.cpmm || ((graduations.has(command) || ["config", "launch"].includes(command)) && !status.cpmm)) {
    throw new Error(status.reason);
  }
  const config = a.config && await op.readConfig(conn, new PublicKey(a.config));
  if (config) op.requireRaydium(config);
  if (command === "terms") return print({ ...config, ...lp.graduation(config) });
  let address = a.curve && new PublicKey(a.curve);
  if (command === "ready" || command === "graduate-ready") {
    const curves = await op.readyCurves(conn, config);
    if (command === "ready") return print(curves);
    if (!curves.length) return print({ config: config.address, ready: 0, submitted: false });
    address = curves[0].curve;
  }
  const launch = address && await op.readLaunch(conn, address);
  if (launch) op.requireRaydium(launch.config);
  if (launch && config && !launch.curve.config.equals(config.address)) throw new Error("Unexpected launch config.");
  if (command === "show") {
    const { curve, config } = launch;
    return print({
      curve: curve.address, mint: curve.mint, config: curve.config, state: lp.STATES[curve.state], creator: curve.creator,
      sold: curve.sold, saleAmount: config.saleAmount, reserve: curve.reserve, target: config.threshold,
      quoteMint: config.quoteMint, pool: curve.state === 2 ? curve.pool : null,
      route: curve.state !== 2 ? "curve" : lp.inCpmm(config, curve) ? "raydium" : "legacy fallback",
      soldOutSlot: curve.soldOutSlot, graduationSlot: curve.graduationSlot,
      creatorFees: curve.creatorFees, creatorBaseFees: curve.creatorBaseFees,
      platformFees: curve.platformFees, platformBaseFees: curve.platformBaseFees,
      vesting: vestingAt(launch, BigInt(await conn.getSlot("confirmed"))),
      holderFees: curve.holderFees, activeStake: curve.holderStaked, inactiveStake: curve.holderInactive,
      lp: config.burnLp ? "burn" : "lock", source: lp.sourceCommit(curve), sourceHash: lp.sourceSha256(curve),
    });
  }
  if (command === "quote") return print((await op.tradeQuote(conn, launch, a.side, amount("amount"), referrer)).summary);
  if (command === "holder") return print(await holderState(conn, owner, launch));

  let plan;
  switch (command) {
    case "config":
      plan = configPlan();
      if (await conn.getAccountInfo(plan.summary.config)) throw new Error("This config ID is in use. Choose a different ID.");
      break;
    case "launch":
      plan = await op.launchPlan(conn, payer, config, { name: a.name, symbol: a.symbol, uri: a.uri ?? "" },
        op.integer(a["first-buy"] ?? "0", "first-buy"));
      break;
    case "trade":
      plan = await op.tradePlan(conn, payer, launch, a.side, amount("amount"), amount("min-out"), referrer);
      break;
    case "finish":
      plan = await op.finishPlan(conn, payer, launch, op.integer(a["max-in"], "max-in"));
      break;
    case "vest":
      plan = await vestingPlan(conn, payer, launch);
      break;
    case "transfer-creator":
      plan = op.transferCreatorPlan(payer, launch, new PublicKey(a["new-creator"]));
      break;
    case "stake":
    case "unstake":
    case "rewards":
      plan = await holderPlan(conn, payer, launch, command, command === "rewards" ? undefined : amount("amount"));
      break;
    case "allow-referrer":
    case "revoke-referrer":
      plan = await referrerPlan(conn, payer, config, owner, command === "allow-referrer");
      break;
    case "graduate-ready":
    case "graduate":
      plan = await op.graduationPlan(conn, payer, launch);
      break;
    case "collect":
      plan = await op.collectPlan(conn, payer, launch);
      break;
    case "claim": {
      if (!["creator", "platform"].includes(a.role)) throw new Error("Expected --role creator or platform.");
      const { keys, config, curve } = launch;
      const platform = a.role === "platform";
      const recipient = platform ? config.feeRecipient : curve.creator;
      if (!recipient.equals(payer)) throw new Error("The fee recipient must sign this claim.");
      const quote = platform ? curve.platformFees : curve.creatorFees;
      const base = platform ? curve.platformBaseFees : curve.creatorBaseFees;
      if (!quote && !base) throw new Error("No claimable fees.");
      const baseTx = base && lp.claimBaseTx(keys, payer, platform);
      const tx = quote ? lp.claimTx(keys, config.quoteMint, payer, platform) : baseTx;
      if (base && quote) tx.add(...baseTx.instructions);
      plan = { tx, summary: { role: a.role, curve: curve.address, quote, base } };
      break;
    }
  }
  const prepared = await prepare(conn, plan, payer, a.priority);
  const summary = { ...plan.summary, payer, network: prepared.network, networkFee: prepared.fee,
    computeBudget: prepared.budget, keptWrappedSOL: prepared.keepWrapped };
  if (graduations.has(command)) {
    summary.funding = summary.fundingBeforeNetworkFee + prepared.fee;
    if (maxFunding && summary.funding > maxFunding) {
      throw new Error(`Estimated upfront funding of ${summary.funding} lamports exceeds --max-funding.`);
    }
  }
  if (!a.execute || process.env.DRY_RUN === "1") return print({ ...summary, simulated: true, submitted: false });
  if (!process.env.KEYPAIR) throw new Error("Set KEYPAIR to a dedicated project keypair file.");
  const signer = loadKeypair(process.env.KEYPAIR);
  if (command === "transfer-creator") {
    if (!process.env.NEW_CREATOR_KEYPAIR) throw new Error("Set NEW_CREATOR_KEYPAIR to the new creator's keypair file.");
    const next = loadKeypair(process.env.NEW_CREATOR_KEYPAIR);
    if (!next.publicKey.equals(plan.summary.newCreator)) throw new Error("NEW_CREATOR_KEYPAIR does not match --new-creator.");
    plan.signers = [next];
  }
  const result = await execute(conn, prepared, signer);
  print({ ...summary, ...result, submitted: true });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  if (error.logs) console.error(error.logs.slice(-8).join("\n"));
  process.exitCode = 1;
});
