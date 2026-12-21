#!/usr/bin/env node
// Transaction builder and operator for the frozen v3 launchpad.
// Changing state requires both --execute and a matching explicit keypair.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as lp from "../launchpad_v3.js";
import { DEVNET_RPC } from "../network.js";
import { deployment } from "../deployment.js";
import * as op from "../operations.js";
import { execute, prepare } from "../transactions.js";

const help = `Rattle Launchpad · Solana devnet and local validators
Usage: node scripts/launchpad.mjs <command> [options]
  status
  preview     --terms <file> --id <integer> --payer <pubkey>  (offline)
  config      --terms <file> --id <integer>
  terms       --config <pubkey>
  launch      --config <pubkey> --name <name> --symbol <ticker> [--uri <link>] [--first-buy <amount>]
  show        --curve <pubkey>
  quote       --curve <pubkey> --side buy|sell --amount <amount>
  trade       --curve <pubkey> --side buy|sell --amount <amount> --min-out <amount>
  ready       --config <pubkey>
  graduate    --curve <pubkey> [--max-funding <lamports>]
  graduate-ready --config <pubkey> [--max-funding <lamports>]  (oldest only)
  collect     --curve <pubkey>
  claim       --curve <pubkey> --role creator|platform

All amounts are unsigned base units. SOL amounts are lamports.
Transaction commands require --payer <pubkey> and simulate by default.
Set KEYPAIR to the dedicated signer file and add --execute to submit.
Graduation also requires --max-funding when submitting.
Optional --priority off|normal|fast. RPC defaults to Solana devnet.`;

const specs = {
  status: [], preview: ["terms", "id", "payer"], config: ["terms", "id"],
  terms: ["config"], launch: ["config", "name", "symbol", "uri", "first-buy"],
  show: ["curve"], quote: ["curve", "side", "amount"], trade: ["curve", "side", "amount", "min-out"],
  ready: ["config"], "graduate-ready": ["config", "max-funding"],
  graduate: ["curve", "max-funding"], collect: ["curve"], claim: ["curve", "role"],
};
const graduations = new Set(["graduate", "graduate-ready"]);
const transactions = new Set(["config", "launch", "trade", ...graduations, "collect", "claim"]);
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
    if (!["priority", "execute", "uri", "first-buy", "max-funding"].includes(key) && !a[key]) {
      throw new Error(`Missing --${key}.`);
    }
  }
  const amount = (field) => op.integer(a[field], field, { positive: true });
  const payer = a.payer && new PublicKey(a.payer);
  const maxFunding = a["max-funding"] === undefined ? null : amount("max-funding");
  if (graduations.has(command) && a.execute && !maxFunding) throw new Error("Set --max-funding in lamports for graduation.");
  const configPlan = () => op.configPlan(read(a.terms), payer, op.integer(a.id, "id"));
  if (command === "preview") return print(configPlan().summary);
  const conn = new Connection(process.env.RPC ?? DEVNET_RPC, "confirmed");
  const status = await deployment(conn);
  if (command === "status") return print(status);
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
      baseProgram: launch.keys.baseProgram,
      curve: curve.address, mint: curve.mint, config: curve.config, state: lp.STATES[curve.state], creator: curve.creator,
      sold: curve.sold, saleAmount: config.saleAmount, reserve: curve.reserve, target: config.threshold,
      quoteMint: config.quoteMint, pool: curve.state === 2 ? curve.pool : null,
      route: curve.state !== 2 ? "curve" : lp.inCpmm(config, curve) ? "raydium" : "legacy fallback",
      soldOutSlot: curve.soldOutSlot, graduationSlot: curve.graduationSlot,
      creatorFees: curve.creatorFees, creatorBaseFees: curve.creatorBaseFees,
      platformFees: curve.platformFees, platformBaseFees: curve.platformBaseFees,
      lp: config.burnLp ? "burn" : "lock", source: lp.sourceCommit(curve), sourceHash: lp.sourceSha256(curve),
    });
  }
  if (command === "quote") return print((await op.tradeQuote(conn, launch, a.side, amount("amount"))).summary);

  let plan;
  switch (command) {
    case "config":
      plan = configPlan();
      if (plan.summary.terms.token2022 && !status.release.token2022) {
        throw new Error("Token-2022 launches require this branch's local validator build.");
      }
      if (await conn.getAccountInfo(plan.summary.config)) throw new Error("This config ID is in use. Choose a different ID.");
      break;
    case "launch":
      plan = await op.launchPlan(conn, payer, config, { name: a.name, symbol: a.symbol, uri: a.uri ?? "" },
        op.integer(a["first-buy"] ?? "0", "first-buy"));
      break;
    case "trade":
      plan = await op.tradePlan(conn, payer, launch, a.side, amount("amount"), amount("min-out"));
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
  if (!a.execute) return print({ ...summary, simulated: true, submitted: false });
  if (!process.env.KEYPAIR) throw new Error("Set KEYPAIR to a dedicated project keypair file.");
  let signer;
  try {
    signer = Keypair.fromSecretKey(Uint8Array.from(read(process.env.KEYPAIR)));
  } catch {
    throw new Error("Unable to load the dedicated signer from KEYPAIR.");
  }
  const result = await execute(conn, prepared, signer);
  print({ ...summary, ...result, submitted: true });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  if (error.logs) console.error(error.logs.slice(-8).join("\n"));
  process.exitCode = 1;
});
