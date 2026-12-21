import bs58 from "bs58";
import { checkNetwork } from "./network.js";
import * as lp from "./launchpad_v3.js";

// Remove only the close of the payer's wrapped-SOL account when it was
// already open before this operation. Other token accounts are untouched.
export async function keepWrappedSol(conn, tx, payer) {
  const wsol = lp.ata(payer, lp.NATIVE_MINT);
  const closes = (ix) => ix.programId.equals(lp.TOKEN_PROGRAM_ID) &&
    ix.data.length === 1 && ix.data[0] === 9 && ix.keys[0].pubkey.equals(wsol);
  if (!tx.instructions.some(closes) || !await conn.getAccountInfo(wsol, "confirmed")) return false;
  tx.instructions = tx.instructions.filter((ix) => !closes(ix));
  return true;
}

/** Simulate, then set fees and the blockhash. No private key is needed. */
export async function prepare(conn, plan, payer, priority = "normal") {
  if (!["off", "normal", "fast"].includes(priority)) throw new Error("Unknown priority level.");
  const network = await checkNetwork(conn);
  const { tx } = plan;
  const keepWrapped = await keepWrappedSol(conn, tx, payer);
  tx.feePayer = payer;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  const budget = await lp.setPriority(conn, tx, priority, lp.PRIORITY_CAP_LAMPORTS, { requireSimulation: true });
  if (!budget.simulated) throw new Error("Simulation returned no compute estimate.");
  const expiry = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = expiry.blockhash;
  const { value: fee } = await conn.getFeeForMessage(tx.compileMessage(), "confirmed");
  if (fee === null) throw new Error("The blockhash expired before the fee was available.");
  // Serialize before signing to catch a packet that exceeds Solana's limit.
  tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return { network, plan, payer, expiry, keepWrapped, budget, fee: BigInt(fee), message: tx.serializeMessage() };
}

/** Submit a prepared instruction set once. If confirmation is ambiguous,
 * report the original signature so callers can reconcile before retrying.
 */
export async function execute(conn, prepared, signer) {
  const { network, plan, payer, expiry, message } = prepared;
  if (!payer.equals(signer.publicKey)) throw new Error("The supplied keypair does not match the payer.");
  if (network !== await checkNetwork(conn)) throw new Error("The RPC network changed.");
  if (!message.equals(plan.tx.serializeMessage())) throw new Error("The prepared transaction changed.");
  plan.tx.sign(signer, ...(plan.signers ?? []));
  const raw = plan.tx.serialize();
  const signature = bs58.encode(plan.tx.signature);
  let confirmation;
  try {
    const sent = await conn.sendRawTransaction(raw, { preflightCommitment: "confirmed", maxRetries: 3 });
    if (sent !== signature) throw new Error("The RPC returned a different signature.");
    confirmation = await conn.confirmTransaction({ signature, ...expiry }, "confirmed");
  } catch (error) {
    throw new Error(`Check signature ${signature} before retrying. ${error.message}`, { cause: error });
  }
  if (confirmation.value.err) {
    throw new Error(`Transaction ${signature} failed. ${JSON.stringify(confirmation.value.err)}`);
  }
  return { signature, slot: confirmation.context.slot };
}
