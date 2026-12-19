// What a failed transaction means, in plain words, and what to do next.
//
// A program's custom error is a number. The same number means different
// things in different programs (1 is "unknown instruction" here and
// "insufficient funds" in the token program), so the program is read from
// the logs ("Program <id> failed: custom program error: 0x…", the innermost
// first) or from the instruction the error names. Every code the v3
// programs return has an entry below; test/errors_v3.mjs checks that
// against the programs' sources.

export const IDS = {
  launchpad: "GBARroSGbupfg37Yki5Y2YXDJ8K56M5hXSgi38UtdEdz",
  pool: "9e4pUNHTJHri4kkawoZugvLTTTpkuwT8x5Hn4CL61NUg",
  cpmm: "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ata: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  system: "11111111111111111111111111111111",
  metadata: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
};

const RELOAD = "Reload the page and try again; if it keeps failing, please report it with the transaction.";
const PAGE_BUG = "This is a problem in the page, not something you did. Reload and try again; if it keeps failing, please report it.";

/** The launchpad's and the pool's codes (shared, 1–30), the pool's own (31–32) and the launchpad's (33). */
export const RATTLE_ERRORS = {
  1: ["The program didn't recognise the instruction.", PAGE_BUG],
  2: ["The transaction had the wrong number of accounts.", PAGE_BUG],
  3: ["The same account was passed twice where two different ones were needed.", PAGE_BUG],
  4: ["An account isn't owned by the program that should own it.", "Check you're on devnet and the launch is a v3 launch, then reload."],
  5: ["A required signature was missing.", "Approve the transaction with the wallet that's connected, or reconnect and try again."],
  6: ["An account the program writes to was passed read-only.", PAGE_BUG],
  7: ["The instruction's data was malformed.", PAGE_BUG],
  8: ["That account already exists.", "It may have been created a moment ago (perhaps by you): reload to see it."],
  9: ["An account is not of the kind the program expected.", "Reload the page: the launch or config may have changed."],
  11: ["You're not the owner of this account.", "Connect the wallet that owns it (the creator, the platform's fee wallet, or the position's owner)."],
  12: ["The amount is too small to move anything (it rounds to zero).", "Enter a larger amount."],
  13: ["The price moved past your slippage limit before the trade landed.", "Look at the new quote and try again, or allow more slippage."],
  14: ["This launch has sold out: trading continues in its pool.", "Reopen the launch to trade in the pool once it has graduated."],
  16: ["The program's books didn't balance, so it refused the transaction.", RELOAD],
  17: ["An account is smaller than the program needs.", RELOAD],
  18: ["A setting is out of bounds, or an amount is more than is available.", "Check the numbers (fees, shares, amounts, dates) and try again."],
  19: ["The launch and the config don't match.", "Reload the page and pick the launch again."],
  20: ["A program account passed in isn't the one expected.", PAGE_BUG],
  21: ["An account address isn't the one the program derives.", "Reload the page: the launch's accounts may have changed (it may have graduated)."],
  22: ["A token account holds a different token than expected.", "Reload the page and try again."],
  23: ["A call to another program failed.", RELOAD],
  24: ["The launch hasn't sold out yet, so it can't graduate.", "Wait until the bar reaches 100%, or buy the rest yourself."],
  25: ["This launch has already graduated.", "Reload the page: it now trades in its pool."],
  26: ["A vault still holds tokens, so it can't be closed yet.", RELOAD],
  27: ["This launch hasn't graduated yet.", "Wait for it to sell out and graduate, then try again."],
  28: ["There's nothing to claim yet.", "Fees and vested tokens build up over time; come back later."],
  29: ["That is locked and can't be moved yet.", "Locked liquidity stays locked for good; a holder stake unlocks at the slot shown beside it."],
  30: ["A token account can't be used (it's frozen, delegated, or closing).", "Use a plain token account of this token in your wallet."],
  31: ["This pool already uses LP tokens.", "Reload the page: add and remove liquidity as LP from now on."],
  32: ["This pool doesn't use LP tokens yet.", "Enable LP tokens for the pool first, or use positions."],
  33: ["This referrer isn't allowed by the launch's config.", "Open the launch without the ?ref= link, or ask the platform to allow the referrer."],
};

/** CPMM's own errors (6000+), through graduation, its pools and collecting its fees. */
export const CPMM_ERRORS = {
  6000: ["The CPMM pool isn't open for trading yet.", "It opens about a second after graduation: wait a moment and try again."],
  6001: ["An account isn't owned by the CPMM program.", RELOAD],
  6002: ["A token account is empty.", "Check your balance and try again."],
  6003: ["The CPMM program rejected an input.", "Check the amounts and try again."],
  6004: ["The pool's LP mint isn't the one given.", RELOAD],
  6005: ["The price moved past your slippage limit in the CPMM pool.", "Look at the new quote and try again, or allow more slippage."],
  6006: ["The amount gives zero tokens at the pool's price.", "Enter a larger amount."],
  6007: ["The CPMM pool doesn't support this token's extensions.", "This token can't graduate into that pool; report it with the launch."],
  6008: ["A CPMM vault isn't the pool's.", RELOAD],
  6009: ["Too little liquidity to open the CPMM pool.", "The launch must raise more before it can graduate there."],
  6010: ["A transfer fee didn't add up in the CPMM pool.", RELOAD],
  6011: ["A number overflowed in the CPMM pool.", "Try a smaller amount."],
  6012: ["The CPMM pool's vault holds too little for that.", "Try a smaller amount."],
  6013: ["The CPMM pool's fee setting is invalid.", RELOAD],
  6014: ["There are no pool fees to collect yet: nobody has traded since the last collect.", "Come back after some trading."],
  6015: ["A rent calculation failed in the CPMM pool.", RELOAD],
};

/** The framework CPMM is written in reports checks that fail with these (common ones). */
export const FRAMEWORK_ERRORS = {
  2000: ["An account the pool writes to was passed read-only.", PAGE_BUG],
  2003: ["A check on an account failed in the CPMM pool.", RELOAD],
  2006: ["An account address isn't the one the CPMM program derives.", RELOAD],
  2012: ["An account address isn't the one the CPMM program expects.", RELOAD],
  2014: ["A token account is for the wrong token in the CPMM pool.", RELOAD],
  2015: ["A token account has the wrong owner in the CPMM pool.", RELOAD],
  3001: ["A CPMM account hasn't been set up.", RELOAD],
  3002: ["A CPMM account isn't of the expected kind.", RELOAD],
  3005: ["The CPMM call had too few accounts.", PAGE_BUG],
  3007: ["An account is owned by a different program than CPMM expects.", RELOAD],
  3012: ["A CPMM account doesn't exist yet.", "If the launch graduated a moment ago, wait a few seconds and try again."],
};

/** The token program's errors (Token-2022 shares 0–19). */
export const TOKEN_ERRORS = {
  0: ["A new token account wouldn't hold enough SOL for its rent.", "Add a little SOL to your wallet and try again."],
  1: ["You don't have enough tokens for that.", "Check your balance and enter a smaller amount."],
  2: ["A token account or mint isn't valid.", RELOAD],
  3: ["A token account holds a different token.", RELOAD],
  4: ["A token account belongs to someone else.", "Connect the wallet that owns those tokens."],
  5: ["This token's supply is fixed: no more can be minted.", PAGE_BUG],
  6: ["A token account already exists there.", "Reload the page and try again."],
  7: ["The number of signers is wrong for a token account.", PAGE_BUG],
  8: ["The number of required signers is wrong for a token account.", PAGE_BUG],
  9: ["A token account hasn't been set up yet.", "Reload and try again; the page opens the token accounts it needs."],
  10: ["That doesn't work with wrapped SOL.", PAGE_BUG],
  11: ["A token account still holds tokens, so it can't be closed.", "Move or sell the tokens first."],
  12: ["The token program didn't recognise the instruction.", PAGE_BUG],
  13: ["A token account is in a state that doesn't allow this.", RELOAD],
  14: ["A token amount overflowed.", "Try a smaller amount."],
  15: ["The token's authority can't be changed that way.", PAGE_BUG],
  16: ["This token can't be frozen.", PAGE_BUG],
  17: ["Your token account is frozen.", "A frozen account can't move tokens; contact whoever froze it."],
  18: ["The token's decimals don't match.", RELOAD],
  19: ["That only works with wrapped SOL.", PAGE_BUG],
};

/** The system program's errors (the commonest is running out of SOL). */
export const SYSTEM_ERRORS = {
  0: ["That account already exists.", "Reload the page: it may have been created a moment ago."],
  1: ["Not enough SOL in your wallet for this.", "Add devnet SOL (from a devnet faucet) and try again."],
  2: ["An account can't be given to that program.", PAGE_BUG],
  3: ["An account was given the wrong size.", PAGE_BUG],
  4: ["An account was given too much space.", PAGE_BUG],
  5: ["The account addresses didn't match their seeds.", PAGE_BUG],
  6: ["A nonce account is in use.", RELOAD],
  7: ["A nonce isn't ready yet.", "Wait a moment and try again."],
  8: ["A nonce account is in the wrong state.", RELOAD],
};

/** The associated-token-account program's one error. */
export const ATA_ERRORS = {
  0: ["A token account's owner isn't the one expected.", PAGE_BUG],
};

const BY_PROGRAM = {
  [IDS.launchpad]: RATTLE_ERRORS,
  [IDS.pool]: RATTLE_ERRORS,
  [IDS.cpmm]: { ...FRAMEWORK_ERRORS, ...CPMM_ERRORS },
  [IDS.token]: TOKEN_ERRORS,
  [IDS.token2022]: TOKEN_ERRORS,
  [IDS.system]: SYSTEM_ERRORS,
  [IDS.ata]: ATA_ERRORS,
};

/** Failures that aren't a program's custom code: matched on the error's text. */
export const GENERAL = [
  { key: "rejected", test: /user rejected|rejected the request|user denied|declined|cancell?ed by (the )?user|\b4001\b/i,
    text: ["You cancelled it in your wallet.", "Nothing was sent. Try again when you're ready."] },
  { key: "no-sol", test: /no record of a prior credit|AccountNotFound|InsufficientFundsForFee|insufficient lamports|insufficient funds for fee/i,
    text: ["Your wallet doesn't have enough SOL to pay for this.", "Add devnet SOL (from a devnet faucet) and try again."] },
  { key: "rent", test: /InsufficientFundsForRent|insufficient funds for rent/i,
    text: ["Your wallet doesn't have enough SOL for the new accounts' rent.", "Add a little devnet SOL and try again."] },
  { key: "expired", test: /block ?height exceeded|BlockhashNotFound|Blockhash not found|TransactionExpired|has expired/i,
    text: ["The transaction expired before it landed (it waited too long, perhaps for your approval).", "Try again; a Fast priority fee can help when devnet is busy."] },
  { key: "duplicate", test: /AlreadyProcessed|already been processed/i,
    text: ["That transaction was already sent.", "Reload the page to see the result before trying again."] },
  { key: "compute", test: /ComputationalBudgetExceeded|exceeded CUs meter|compute units/i,
    text: ["The transaction ran out of compute.", "Try again; if it keeps failing, try a smaller amount."] },
  { key: "too-large", test: /too large|Transaction too large|encoding overruns/i,
    text: ["The transaction is too large to send.", PAGE_BUG] },
  { key: "rate", test: /\b429\b|rate limit|Too many requests/i,
    text: ["The devnet RPC is busy (it's limiting requests).", "Wait a minute and try again."] },
  { key: "network", test: /Failed to fetch|NetworkError|network request failed|ECONNREFUSED|fetch failed/i,
    text: ["The page couldn't reach the Solana RPC.", "Check your connection and try again."] },
  { key: "wallet-network", test: /cluster|wrong network|not on devnet/i,
    text: ["Your wallet seems to be on another network.", "Switch your wallet to devnet and try again."] },
  { key: "not-connected", test: /wallet not connected|WalletNotConnected|not connected/i,
    text: ["Your wallet isn't connected.", "Connect your wallet and try again."] },
  { key: "program-failed", test: /ProgramFailedToComplete|Program failed to complete|panicked|abort/i,
    text: ["A program stopped part-way through.", RELOAD] },
  // A runtime-defined instruction error (not a custom code).
  { key: "insufficient", test: /"InsufficientFunds"|insufficient funds/i,
    text: ["There isn't enough balance for that.", "Check your balance and enter a smaller amount."] },
  { key: "signature", test: /MissingRequiredSignature|missing required signature|Signature verification failed/i,
    text: ["A required signature was missing.", "Approve the transaction with the connected wallet and try again."] },
];

/** The logs of an error, wherever web3.js or the page put them. */
function logsOf(e) {
  if (Array.isArray(e?.logs)) return e.logs;
  if (Array.isArray(e?.transactionLogs)) return e.transactionLogs;
  const m = String(e?.message ?? "").match(/Logs:\s*(\[[\s\S]*\])/);
  if (m) { try { return JSON.parse(m[1]); } catch { /* not JSON */ } }
  return [];
}

/**
 * The program and custom code of a failure: { program, code } (program may
 * be null when nothing names it), or null if it isn't a custom error.
 * `programs` are the transaction's top-level programs, by instruction index.
 */
export function customError(e, programs = []) {
  const logs = logsOf(e);
  // The innermost failure is logged first.
  for (const l of logs) {
    const m = String(l).match(/^Program (\w+) failed: custom program error: 0x([0-9a-f]+)/i);
    if (m) return { program: m[1], code: parseInt(m[2], 16) };
  }
  const text = typeof e === "string" ? e : `${e?.message ?? ""} ${safeJson(e?.err ?? e?.transactionError ?? "")}`;
  let m = text.match(/"InstructionError":\[(\d+),\{"Custom":(\d+)\}\]/);
  if (m) return { program: programs[Number(m[1])] ?? null, code: Number(m[2]) };
  m = text.match(/Error processing Instruction (\d+): custom program error: 0x([0-9a-f]+)/i);
  if (m) return { program: programs[Number(m[1])] ?? null, code: parseInt(m[2], 16) };
  m = text.match(/"Custom":(\d+)/) ?? text.match(/custom program error: 0x([0-9a-f]+)/i);
  if (m) return { program: null, code: m[0].includes("0x") ? parseInt(m[1], 16) : Number(m[1]) };
  return null;
}

function safeJson(v) {
  try { return typeof v === "string" ? v : JSON.stringify(v); } catch { return ""; }
}

/** The plain-words message for a program's code, or null. Without a program, the launchpad's (the page's own programs) first, then CPMM's. */
export function codeMessage(program, code) {
  const table = program ? BY_PROGRAM[program] : null;
  const hit = table ? table[code] : RATTLE_ERRORS[code] ?? CPMM_ERRORS[code] ?? FRAMEWORK_ERRORS[code];
  return hit ? `${hit[0]} ${hit[1]}` : null;
}

/**
 * Plain words for any failure the page can meet: what happened and what to
 * do next. `programs`: the transaction's top-level program ids, in order.
 */
export function explainError(e, programs = []) {
  const custom = customError(e, programs);
  if (custom) {
    const msg = codeMessage(custom.program, custom.code);
    if (msg) return msg;
    const who = custom.program ? ` from program ${custom.program.slice(0, 4)}…${custom.program.slice(-4)}` : "";
    return `The transaction failed with error ${custom.code}${who}. ${RELOAD}`;
  }
  const text = `${e?.message ?? e ?? ""} ${safeJson(e?.err ?? "")} ${logsOf(e).join(" ")} ${e?.code === 4001 ? "4001" : ""}`;
  for (const g of GENERAL) if (g.test.test(text)) return `${g.text[0]} ${g.text[1]}`;
  const short = String(e?.message ?? e).split("\n")[0].slice(0, 160);
  return `${short || "Something went wrong."} ${RELOAD}`;
}

/** The short, quote-sized message for a model's error code (the page's own programs). */
export const shortMessage = (code) => RATTLE_ERRORS[code]?.[0] ?? `error ${code}`;
