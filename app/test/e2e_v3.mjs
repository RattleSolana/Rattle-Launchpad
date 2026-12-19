// Drives the v3 page in a real browser against devnet, the way a person
// would, one flow after another, each checked:
//   layout: no card overflows, at 1400px and 375px (test/layout_v3.mjs);
//   wizard: pick the test-USDC config, see its curve, name the token, see
//     the first buy drawn on the curve, launch;
//   token page: trade exact in and exact out both ways, see the trades
//     chart and the holder count, claim creator rewards, buy out the sale,
//     graduate, verify the program and see the badge;
//   pool page: price, liquidity and the locked positions, trade in the
//     pool, claim the locked liquidity's fees;
//   LP tokens: enable them on the pool, add liquidity for LP, stake it,
//     unstake it and burn it;
//   dashboard: the launch listed with its rewards, the vesting timeline,
//     and the vested tokens claimed from there;
//   platform console: the wallet's configs with their terms and launches,
//     volume counted from the trades, platform fees claimed, a new config
//     made from the form (its preview checked, a bad one refused, the one
//     sent read back from the chain), a referrer allowed and revoked. The
// wallet is a stand-in with Phantom's interface that signs in Node with a
// local keypair (which needs test USDC: run test/devnet_v3.mjs first).
//
//   KEYPAIR=devnet.json CHROME=/path/to/chrome node test/e2e_v3.mjs
//
// ONLY=platform runs the layout checks and the platform console only (it
// spends about 0.007 SOL, the new config's rent). The holder-rewards steps
// (a config with a holders' share, a launch, stake, rewards, claim,
// unstake) need programs with holder rewards on devnet: HOLDERS=1 adds
// them, ONLY=holders runs just them. The Raydium CPMM steps (a CPMM
// config, a launch, buy-out, graduation into CPMM, its pool box and the
// fee collect) need graduate_cpmm on devnet and about 0.2 SOL (CPMM's
// 0.15 SOL create-pool fee and rents): CPMM=1 adds them, ONLY=cpmm runs
// just them.
//
// With the CPMM steps, PRIORITY=1 adds a second CPMM launch bought out with
// a priority fee (one paid just before on the wallet's account gives the
// page a market price) and checks the fee and the simulated compute limit
// on chain; FALLBACK=1 also swaps on the CPMM pool, collects the creator
// fee and sweeps tokens sent to the launch from the pool box, and leaves
// that second launch sold out in the state file. ONLY=fallback, run a day
// of slots later, graduates it into pool v3 through the page.
// test/local_v3.sh runs all of it on a local validator, where these cost
// nothing; RPC=<url> and STATE=<file>.json point the run there.
//
// CHROME_PROFILE=<dir> gives Chrome a profile directory of its own, where
// the default temporary one won't do.
//
// Every step waits for the page's own "done" message, and the run fails on
// any error message the page shows.

import { readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import puppeteer from "puppeteer-core";
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";
import { checkLayout, checkPlatformLayout, checkTokenPageLayout, RPC, STATE, pageQuery, readState } from "./layout_v3.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const secret = Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8")));
const keypair = Keypair.fromSecretKey(secret);
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 8000 + Math.floor(Math.random() * 1000);

// Ed25519 signing with Node's crypto: a PKCS#8 wrapper around the 32-byte seed.
const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(secret.slice(0, 32))]);
const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });

const server = spawn("python3", ["-m", "http.server", String(port)], { cwd: appDir, stdio: "ignore" });
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"], timeout: 120_000, userDataDir: process.env.CHROME_PROFILE });
let failed = false;

try {
  const page = await browser.newPage();
  page.setDefaultTimeout(120_000);
  page.on("pageerror", (e) => { console.error("page error:", e.stack || e.message); failed = true; });
  await page.exposeFunction("__testSign", (message) => sign(null, Buffer.from(message, "base64"), key).toString("base64"));
  await page.evaluateOnNewDocument((pubkey) => {
    window.solana = {
      isTestWallet: true,
      publicKey: null,
      async connect() {
        const { PublicKey } = await import("@solana/web3.js");
        this.publicKey = new PublicKey(pubkey);
        return { publicKey: this.publicKey };
      },
      async signTransaction(tx) {
        const message = btoa(String.fromCharCode(...tx.serializeMessage()));
        const sig = await window.__testSign(message);
        tx.addSignature(this.publicKey, Uint8Array.from(atob(sig), (c) => c.charCodeAt(0)));
        return tx;
      },
      async signAllTransactions(txs) {
        for (const tx of txs) await this.signTransaction(tx);
        return txs;
      },
    };
  }, keypair.publicKey.toBase58());

  const state = readState();
  // The test's own reads back off longer than web3.js does when the public
  // RPC rate-limits (429), so a busy minute doesn't fail a step.
  const conn = new Proxy(new Connection(RPC, "confirmed"), {
    get(target, name) {
      const v = target[name];
      if (typeof v !== "function") return v;
      return async (...args) => {
        for (let i = 0; ; i++) {
          try {
            return await v.apply(target, args);
          } catch (e) {
            if (i >= 6 || !/429|rate limit/i.test(String(e?.message ?? e))) throw e;
            await new Promise((r) => setTimeout(r, 2_000 * 2 ** i));
          }
        }
      };
    },
  });
  const q = pageQuery();
  await page.goto(`http://localhost:${port}/v3.html${q ? `?${q}` : ""}`, { waitUntil: "networkidle0" });

  let lastToast = null; // the last "done" message, with its transaction link
  /** Waits for a toast containing `text`; fails on an error toast. */
  async function waitFor(text) {
    const result = await page.waitForFunction((t) => {
      const toasts = [...document.querySelectorAll(".toast")];
      // The page's rate-limit notice (its numbers may be a moment old) is
      // not a failed action: the step goes on to its own result.
      const err = toasts.find((el) => el.classList.contains("error") && !/The RPC is busy/.test(el.textContent));
      if (err) return { error: err.textContent };
      const hit = toasts.find((el) => el.textContent.includes(t));
      return hit ? { ok: true, text: hit.textContent, link: hit.querySelector("a")?.href ?? null } : false;
    }, { timeout: 300_000 }, text); // a rate-limited RPC can hold a transaction minutes
    const v = await result.jsonValue();
    if (v.error) throw new Error(`the page showed an error: ${v.error}`);
    lastToast = v;
    await page.evaluate(() => document.querySelectorAll(".toast").forEach((el) => el.remove()));
    console.log("✓", text);
    return v.text;
  }
  async function type(id, value) {
    await page.$eval(`#${id}`, (el) => (el.value = ""));
    await page.type(`#${id}`, value);
  }
  const text = (id) => page.$eval(`#${id}`, (el) => el.textContent);
  // The page re-reads a launch after each action; wait until it has, or it
  // may redraw the form under the next step.
  const settled = () => page.waitForFunction(() => !document.body.dataset.loading, { timeout: 120_000, polling: 200 });
  async function tradeOnce(sideName, modeName, amount, done) {
    await settled();
    await page.click(`.tab[data-side="${sideName}"]`);
    if (modeName) await page.click(`.tab[data-mode="${modeName}"]`);
    await type("amount", amount);
    await new Promise((r) => setTimeout(r, 300)); // let the page re-quote
    await settled();
    await page.waitForSelector("#trade:not([disabled])");
    console.log("  quote:", await text("quote"));
    await page.click("#trade");
    await waitFor(done);
  }

  await page.click("#connect");
  await page.waitForFunction(() => document.getElementById("connect").textContent.includes("SOL"));
  console.log("✓ connected:", await text("connect"));

  const step = (what) => console.log(`\n— ${what}`);

  step("layout: desktop and mobile, worst-case cards, no overflow");
  await checkLayout(browser, `http://localhost:${port}/v3.html?layout-test${q ? `&${q}` : ""}`);
  await checkPlatformLayout(browser, `http://localhost:${port}`);
  await checkTokenPageLayout(browser, `http://localhost:${port}`);
  const count = (sel) => page.$$eval(sel, (els) => els.length);
  async function check(cond, what) {
    if (!cond) throw new Error(`check failed: ${what}`);
    console.log("  ✓", what);
  }

  const only = process.env.ONLY;
  if (!only) {
    step("wizard");
    await page.click('.nav-tab[data-view="launch"]');
    await page.waitForSelector("#view-launch:not([hidden])");
    const index = await page.$eval("#config", (sel, cfg) => [...sel.options].findIndex((o) => o.textContent.startsWith(cfg.slice(0, 4))), state.config);
    if (index < 0) throw new Error("the test config isn't listed");
    await page.select("#config", String(index));
    console.log("  terms:", (await text("terms")).slice(0, 120), "…");
    await check((await count("#preview path")) >= 1, "the preview draws the config's curve");
    await check((await count("#preview line[stroke-dasharray]")) >= 1, "segment boundaries are marked");
    await check((await count("#preview circle")) >= 1, "graduation is marked");
    await check(/×/.test(await text("facts")), `facts: ${(await text("facts")).replace(/\s+/g, " ").slice(0, 100)}`);
    // Skipping ahead without a name is refused.
    await page.click("#wiz-next");
    await page.click("#wiz-next");
    await page.waitForFunction(() => [...document.querySelectorAll(".toast.error")].some((t) => t.textContent.includes("name and a symbol")));
    await page.evaluate(() => document.querySelectorAll(".toast").forEach((el) => el.remove()));
    await check(!(await page.$eval('.pane[data-pane="2"]', (el) => el.hidden)), "the wizard stays on the token step until it has a name");
    const name = `E2E v3 ${Date.now() % 100000}`;
    await type("name", name);
    await type("symbol", "E2E3");
    await page.click("#wiz-next");
    await type("first-buy", "5");
    await page.waitForFunction(() => !document.getElementById("legend-buy").hidden);
    await check((await count("#preview path")) >= 2, "the first buy is drawn on the curve");
    console.log("  review:", (await text("review")).replace(/\s+/g, " ").slice(0, 140));
    await check(/[\d,.]+ tokens for [\d.]+ tUSDC/.test(await text("review")), "the review quotes the first buy");
    await page.waitForSelector("#launch:not([disabled])");
    await page.click("#launch");
    await waitFor(`Launch ${name}: done`);
    await page.waitForFunction(() => document.getElementById("detail").open);
    await check(await page.$eval("#name", (el) => el.value === ""), "the wizard resets after launching");

    step("token page");
    console.log("  " + (await text("d-proof")));
    {
      // The launch's token program, and where its name lives: in a Token-2022 mint, or Metaplex's account.
      const wcurve = new PublicKey((await text("d-key")).split(" ")[1]);
      const wcfg = v3.decodeConfig((await conn.getAccountInfo(new PublicKey(state.config))).data, new PublicKey(state.config));
      const wk = v3.launchKeys(wcurve, wcfg.token2022);
      const mintInfo = await conn.getAccountInfo(wk.mint);
      const md = v3.decodeLaunchMetadata(wk, (await conn.getAccountInfo(v3.metadataAccount(wk)))?.data);
      await check(mintInfo.owner.equals(wk.baseProgram) && md?.name === name && md?.symbol === "E2E3",
        `a ${wcfg.token2022 ? "Token-2022" : "SPL Token"} mint, its metadata ${wcfg.token2022 ? "in the mint" : "in Metaplex's account"}: ${md?.name} / ${md?.symbol}`);
      await check((await text("d-name")).includes(name), "the token page shows its name from there");
      await check((await text("terms")).includes(wcfg.token2022 ? "Token-2022" : "SPL Token"), "the wizard's terms said which token program");
    }
    await check(/tUSDC/.test(await text("d-price")) && /tUSDC/.test(await text("d-mcap")), `price ${await text("d-price")}, market cap ${await text("d-mcap")}`);
    await page.waitForFunction(() => /\d/.test(document.getElementById("d-holders").textContent), { timeout: 60_000 });
    await check(Number((await text("d-holders")).replace(/[^\d]/g, "")) >= 1, `holders: ${await text("d-holders")}`);
    await check(new URL(page.url()).searchParams.get("curve") !== null, "the address bar links to this launch");

    await tradeOnce("buy", "in", "25", `Buy ${name}: done`);
    await tradeOnce("buy", "out", "1000000", `Buy ${name}: done`);
    await tradeOnce("sell", "in", "500000", `Sell ${name}: done`);
    await tradeOnce("sell", "out", "1", `Sell ${name}: done`);
    console.log("  " + (await text("holding")));

    await page.click('.tab[data-chart="trades"]');
    // The trades come from the transactions' logs; the RPC may index the latest a moment late.
    await page.waitForFunction(() => /curve trades? ·/.test(document.getElementById("chart-note").textContent), { timeout: 150_000 })
      .catch(async (e) => { throw new Error(`the trades chart: ${await text("chart-note")} (${e.message})`); });
    // Not all there yet: click Trades again (it re-reads) for up to a minute.
    let dots = await count("#chart circle");
    for (let i = 0; dots < 4 && i < 12; i++) {
      await new Promise((r) => setTimeout(r, 5_000));
      await page.click('.tab[data-chart="trades"]');
      await page.waitForFunction(() => /curve trades? ·|Couldn't read/.test(document.getElementById("chart-note").textContent), { timeout: 60_000 }).catch(() => {});
      dots = await count("#chart circle");
    }
    console.log("  chart:", await text("chart-note"));
    await check(dots >= 4, `the trades chart shows ${dots} trades (of the first buy and four trades so far; the RPC may index the newest a moment late)`);
    await check((await count("#chart rect")) === dots, "a volume bar per trade");
    await page.click('.tab[data-chart="curve"]');

    await page.waitForSelector("#claim-creator:not([hidden])");
    await page.click("#claim-creator");
    await waitFor("Claim creator rewards: done");

    // Buy out the sale: exactly the tokens left.
    const curveKey = new PublicKey((await text("d-key")).match(/curve (\S+)/)[1]);
    const curve = v3.decodeCurve((await conn.getAccountInfo(curveKey)).data, curveKey);
    const config = v3.decodeConfig((await conn.getAccountInfo(curve.config)).data, curve.config);
    const left = config.saleAmount - curve.sold;
    const whole = left / 10n ** config.tokenDecimals;
    const frac = (left % 10n ** config.tokenDecimals).toString().padStart(Number(config.tokenDecimals), "0");
    await tradeOnce("buy", "out", `${whole}.${frac}`, `Buy ${name}: done`);
    await page.waitForSelector("#graduate:not([hidden])");
    await page.click("#graduate");
    await waitFor(`Graduate ${name}: done`);

    await page.click("#verify");
    await page.waitForFunction(() => /✓|✗|Couldn't/.test(document.getElementById("verify-result").textContent), { timeout: 180_000 });
    const verdict = await text("verify-result");
    console.log("  " + verdict);
    if (process.env.VERIFY_ON_MAIN === "0") {
      // Programs built from a branch (test/local_v3.sh says so): the page must refuse to call them verified.
      await check(/not on the repository's main branch: not verified/.test(verdict), "built from a commit not on main: the page says it isn't verified");
      await check(!(await page.$("#d-badge .verified")), "and shows no verified badge");
    } else {
      if (!verdict.startsWith("✓")) throw new Error("verification failed");
      await check(!!(await page.waitForSelector("#d-badge .verified", { timeout: 30_000 }).catch(() => null)), "the verified badge shows");
      await check(!!(await page.waitForSelector("#d-badge .sha.ok", { timeout: 60_000 }).catch(() => null)),
        `the launch's recorded source sha256 matches the repository: ${await page.$eval("#d-badge", (e) => e.textContent).catch(() => "")}`);
    }

    step("pool page");
    await page.waitForSelector("#pool-box:not([hidden])");
    console.log(`  price ${await text("p-price")} · liquidity ${await text("p-liq")} · fee ${await text("p-fee")}`);
    await check(/tUSDC/.test(await text("p-price")) && /tUSDC/.test(await text("p-liq")), "the pool shows its price and liquidity");
    // The positions are read after the pool (more reads; slower when rate-limited).
    await page.waitForFunction(() => [...document.querySelectorAll(".position")].some((e) => e.textContent.startsWith("Creator's locked position")), { timeout: 120_000, polling: 1_000 }).catch(() => {});
    const positions = await page.$$eval(".position", (els) => els.map((e) => e.textContent));
    positions.forEach((p) => console.log("  ", p.replace(/\s+/g, " ")));
    await check(positions.some((p) => p.startsWith("Creator's locked position (yours)") && p.includes("locked")), "the creator's locked position is shown as yours");

    await tradeOnce("buy", null, "10", `Buy ${name}: done`);
    await tradeOnce("sell", null, "100000", `Sell ${name}: done`);
    await page.waitForSelector("#claim-lp:not([hidden])");
    console.log("  locked liquidity fees:", await text("d-lpfees"));
    await check(/claimable fees [1-9]|claimable fees 0\.\d*[1-9]/.test((await page.$$eval(".position.mine", (els) => els.map((e) => e.textContent))).join(" ")), "your locked position has fees to claim");
    await page.click("#claim-lp");
    await waitFor("Claim liquidity fees: done");

    step("LP tokens");
    await page.waitForSelector("#lp-enable-line:not([hidden])");
    await page.click("#lp-enable");
    await waitFor("Enable LP tokens: done");
    await page.waitForFunction(() => /LP tokens in all/.test(document.getElementById("p-state").textContent), { timeout: 150_000 })
      .catch(async (e) => { throw new Error(`the pool box after enable_lp: "${await text("p-state")}" (${e.message})`); });
    await check(/staked, the locked liquidity's included/.test(await text("p-state")), "the pool counts its LP, staked included");
    await page.$eval("#lp-quote", (e) => (e.value = "5"));
    await page.click("#lp-add");
    await waitFor("Add liquidity: done");
    await page.waitForSelector("#lp-stake:not([hidden])", { timeout: 150_000 });
    await check(/LP tokens/.test(await text("lp-mine")), `the LP tokens are yours: ${await text("lp-mine")}`);
    await page.click("#lp-stake");
    await waitFor("Stake LP: done");
    await page.waitForSelector("#lp-unstake:not([hidden])", { timeout: 150_000 });
    await page.click("#lp-unstake");
    await waitFor("Unstake LP: done");
    await page.waitForSelector("#lp-remove:not([hidden])", { timeout: 150_000 });
    await page.click("#lp-remove");
    await waitFor("Remove liquidity: done");
    await page.waitForFunction(() => document.getElementById("lp-remove").hidden, { timeout: 150_000 });
    await check(true, "LP added, staked, unstaked and burned through the page");

    step("dashboard");
    await page.evaluate(() => document.getElementById("close").click());
    await page.click('.nav-tab[data-view="dashboard"]');
    const row = `.dash-row[data-curve="${curveKey.toBase58()}"]`;
    await page.waitForSelector(row);
    console.log("  tiles:", (await text("dash-tiles")).replace(/\s+/g, " ").slice(0, 200));
    await check(/Launches\d+/.test((await text("dash-tiles")).replace(/\s+/g, "")), "the tiles count your launches");
    await check(await page.$eval(row, (el) => el.textContent.includes("graduated") && el.textContent.includes("Vesting")), "the launch is listed, graduated, with its vesting");
    await check((await count(`${row} .vest-track i`)) >= 3, "the vesting timeline is drawn");
    // Vesting unlocks after a 20-slot cliff: refresh until the claim appears.
    let vestButton = null;
    for (let i = 0; i < 30 && !vestButton; i++) {
      await new Promise((r) => setTimeout(r, 3_000));
      await page.click("#dash-refresh");
      await page.waitForSelector(row);
      vestButton = await page.$$eval(`${row} .dash-cell .btn`, (bs) => bs.findIndex((b) => b.textContent === "Claim vesting"));
      if (vestButton < 0) vestButton = null;
    }
    if (vestButton === null) throw new Error("vesting never became claimable");
    console.log("  vesting:", await page.$eval(`${row} .vest p`, (el) => el.textContent));
    await page.$$eval(`${row} .dash-cell .btn`, (bs) => bs.find((b) => b.textContent === "Claim vesting").click());
    await waitFor("Claim vested tokens: done");
    // The dashboard reloads after the claim; wait for the new numbers.
    await page.waitForFunction((r) => /[1-9][\d,.]* claimed/.test(document.querySelector(`${r} .vest p`)?.textContent ?? ""), { timeout: 60_000 }, row);
    await check(true, "the timeline shows the claimed tokens");
  }

  if (!only || only === "platform") {
  step("platform console");
  await page.evaluate(() => document.getElementById("close")?.click());
  await page.click('.nav-tab[data-view="platform"]');
  await page.waitForFunction(() => document.querySelectorAll(".plat-config").length >= 1 && /\(you\)/.test(document.getElementById("plat-who").textContent));
  console.log("  tiles:", (await text("plat-tiles")).replace(/\s+/g, " ").slice(0, 200));
  await check(/Configs\d+/.test((await text("plat-tiles")).replace(/\s+/g, "")), "the tiles count your configs");
  const cfgCard = (address) => `.plat-config[data-config="${address}"]`;
  const first = cfgCard(state.config);
  await page.waitForSelector(first);
  await check(await page.$eval(`${first} .plat-terms`, (d) => d.textContent.includes("Graduates at")), "a config shows its terms");
  await check((await count(`${first} .plat-launch`)) >= 1, `its launches are listed (${await count(`${first} .plat-launch`)} shown)`);

  // Volume: counted from the trades on demand; on the config with the fewest launches, to go easy on the RPC.
  const fewest = await page.$$eval(".plat-config", (cards) => cards.filter((c) => c.querySelector(".vol-count"))
    .sort((a, b) => a.querySelectorAll(".plat-launch").length - b.querySelectorAll(".plat-launch").length)[0]?.dataset.config);
  await page.click(`${cfgCard(fewest)} .vol-count`);
  await page.waitForFunction((sel) => document.querySelector(`${sel} .vol-count`).textContent === "Volume counted", { timeout: 300_000 }, cfgCard(fewest));
  await check(await page.$$eval(`${cfgCard(fewest)} .vol`, (vs) => vs.every((v) => /traded/.test(v.textContent))), `volume: ${await page.$eval(`${cfgCard(fewest)} h4`, (h) => h.textContent)}`);

  // Platform fees: claim one launch's.
  const claimable = await count(`${first} .plat-launch .btn.claim`);
  if (claimable) {
    const claimed = await page.$eval(`${first} .plat-launch .btn.claim`, (b) => b.closest(".plat-launch").dataset.curve);
    await page.click(`${first} .plat-launch .btn.claim`);
    await waitFor("Claim platform fees: done");
    const after = v3.decodeCurve((await conn.getAccountInfo(new PublicKey(claimed))).data, new PublicKey(claimed));
    await check(after.platformFees === 0n, `launch ${claimed.slice(0, 4)}…: nothing left to claim on chain`);
    await page.waitForFunction((sel) => !document.querySelector(sel), { timeout: 120_000 }, `${first} .plat-launch[data-curve="${claimed}"] .btn.claim`);
    await check(true, "and its claim button is gone");
  } else console.log("  (no platform fees waiting on the test config: claim skipped)");

  // A new config from the form, starting from the test config.
  const tpl = await page.$eval("#cf-template", (sel, cfg) => [...sel.options].find((o) => o.textContent.includes(cfg.slice(0, 4)))?.value, state.config);
  await page.select("#cf-template", tpl);
  const facts = () => text("cfg-facts");
  await type("cf-raise", "3000");
  await page.waitForFunction(() => /Raises3,000tUSDC/.test(document.getElementById("cfg-facts").textContent.replace(/\s+/g, "")));
  await check((await count("#cfg-curve path")) >= 1 && (await count("#cfg-fee path")) >= 1, "the curve and the fee schedule are drawn");
  console.log("  preview:", (await facts()).replace(/\s+/g, " ").slice(0, 160));
  await type("cf-fee-end", "60");
  await page.waitForFunction(() => !document.getElementById("cfg-error").hidden);
  await check(await page.$eval("#cfg-create", (b) => b.disabled), `a bad config can't be sent: ${await text("cfg-error")}`);
  await type("cf-fee-end", "1");
  await page.waitForFunction(() => document.getElementById("cfg-error").hidden);
  await page.$eval("#cf-allowlist", (b) => { b.checked = true; b.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.click("#cfg-create");
  // The id from the page's notice, "Create config #<id>: done" (the console's
  // cards may still be loading, so they can't tell which one is new).
  const said = await waitFor("Create config #");
  const made = v3.configAddress(keypair.publicKey, BigInt(said.match(/#(\d+)/)[1])).toBase58();
  await page.waitForFunction((k) => !!document.querySelector(`.plat-config[data-config="${k}"]`), { timeout: 60_000 }, made);
  const onChain = v3.decodeConfig((await conn.getAccountInfo(new PublicKey(made))).data, new PublicKey(made));
  await check(onChain.referrerAllowlist && onChain.partner.equals(keypair.publicKey), `the new config ${made} is on chain, with an allow-list`);
  await check(Math.abs(Number(onChain.threshold) - 3e9) < 3e9 * 1e-4, `it raises what the form said: ${Number(onChain.threshold) / 1e6} tUSDC`);
  await check(await page.$eval(cfgCard(made), (c) => c.textContent.includes("allow-list") && c.textContent.includes("Allowed referrers")), "its card shows the allow-list");

  // Allow a referrer, see it listed, revoke it.
  const referrer = Keypair.generate().publicKey.toBase58();
  await page.type(`${cfgCard(made)} .plat-add input`, referrer);
  await page.click(`${cfgCard(made)} .plat-add .btn`);
  await waitFor("Allow referrer: done");
  const entry = `${cfgCard(made)} .plat-entry[data-owner="${referrer}"]`;
  await page.waitForSelector(entry, { timeout: 120_000 });
  await check(true, "the allowed referrer is listed");
  await check(!!(await conn.getAccountInfo(v3.referrerEntry(new PublicKey(made), new PublicKey(referrer)))), "its entry is on chain");
  await page.click(`${entry} .btn`);
  await waitFor("Revoke referrer: done");
  await page.waitForFunction((sel) => !document.querySelector(sel), { timeout: 120_000 }, entry);
  await check(!(await conn.getAccountInfo(v3.referrerEntry(new PublicKey(made), new PublicKey(referrer)))), "revoked: the entry is closed and gone from the list");

  }

  // Holder rewards need programs with instructions 14–16 on devnet: off
  // unless asked for (HOLDERS=1, or ONLY=holders).
  if (process.env.HOLDERS === "1" || only === "holders") {
    step("holder rewards: a config with a holders' share, a launch on it, stake, rewards, claim, unstake");
    await page.evaluate(() => document.getElementById("close")?.click());
    await page.click('.nav-tab[data-view="platform"]');
    await page.waitForFunction(() => /\(you\)/.test(document.getElementById("plat-who").textContent));
    const tplH = await page.$eval("#cf-template", (sel, cfg) => [...sel.options].find((o) => o.textContent.includes(cfg.slice(0, 4)))?.value, state.config);
    await page.select("#cf-template", tplH);
    await type("cf-holder", "20");
    await page.waitForFunction(() => /Holders' part of a fee\s*20%/.test(document.getElementById("cfg-facts").textContent));
    await type("cf-holder", "60");
    await page.waitForFunction(() => /holders' share is at most 50%/.test(document.getElementById("cfg-error").textContent));
    await check(await page.$eval("#cfg-create", (b) => b.disabled), "a holders' share above 50% is refused");
    await type("cf-holder", "20");
    await page.waitForFunction(() => document.getElementById("cfg-error").hidden);
    await page.click("#cfg-create");
    // The new config from the page's notice, as in the console step (the cards may still be loading).
    const hc = v3.configAddress(keypair.publicKey, BigInt((await waitFor("Create config #")).match(/#(\d+)/)[1])).toBase58();
    await page.waitForFunction((k) => !!document.querySelector(`.plat-config[data-config="${k}"]`), { timeout: 60_000 }, hc);
    const hcfg = v3.decodeConfig((await conn.getAccountInfo(new PublicKey(hc))).data, new PublicKey(hc));
    await check(hcfg.holderShareBps === 2_000n, `config ${hc} gives holders 20% of each fee`);
    await check(await page.$eval(`.plat-config[data-config="${hc}"]`, (c) => c.textContent.includes("holders 20%")), "its card says so");

    // Launch on it, with a first buy.
    await page.click('.nav-tab[data-view="launch"]');
    const hi = await page.$eval("#config", (sel, cfg) => [...sel.options].findIndex((o) => o.textContent.startsWith(cfg.slice(0, 4))), hc);
    await page.select("#config", String(hi));
    await check(/Holders who stake: 20%/.test(await text("terms")), "the wizard shows the holders' share");
    const hname = `E2E v3 ${Date.now() % 100000}`;
    await page.click("#wiz-next");
    await type("name", hname);
    await type("symbol", "E2EH");
    await page.click("#wiz-next");
    await type("first-buy", "50");
    await page.waitForSelector("#launch:not([disabled])");
    await page.click("#launch");
    await waitFor(`Launch ${hname}: done`);
    await page.waitForFunction(() => document.getElementById("detail").open && !document.getElementById("stake-box").hidden);
    await check(/20%/.test(await text("s-terms")), `the token page offers staking: ${(await text("s-terms")).slice(0, 80)}…`);
    const hcurve = new PublicKey((await text("d-key")).split(" ")[1]);
    const hkeys = v3.launchKeys(hcurve, v3.decodeConfig((await conn.getAccountInfo(new PublicKey(hc))).data, new PublicKey(hc)).token2022);

    // Stake half the tokens bought.
    const held = await v3.fetchBalance(conn, keypair.publicKey, hkeys.mint, hkeys.baseProgram);
    const half = held / 2n;
    await type("s-amount", (Number(half) / 1e6).toFixed(6));
    await page.click("#s-stake");
    await waitFor("Stake: done");
    const posKey = v3.holderPosition(hcurve, keypair.publicKey);
    let pos = v3.decodeHolder((await conn.getAccountInfo(posKey)).data, posKey);
    await check(pos.inactive > 0n && pos.inactive <= half && pos.staked === 0n, `staked ${Number(pos.inactive) / 1e6} tokens, waiting until slot ${pos.activateSlot}, locked until slot ${pos.unlockSlot}`);
    await page.waitForFunction(() => /Locked for about/.test(document.getElementById("s-lock").textContent));
    await check(true, `the lock counts down: ${await text("s-lock")}`);
    await check(await page.$eval("#s-unstake", (b) => b.disabled), "unstaking waits for the lock");

    // The stake starts earning once its slot has come and it is claimed (review H-1).
    await page.waitForFunction(() => { const b = document.getElementById("s-claim"); return b.textContent === "Start earning" && !b.disabled; }, { timeout: 60_000, polling: 1_000 });
    await check(/ready to earn/.test(await text("s-lock")), "the page offers to start earning");
    await page.click("#s-claim");
    await waitFor("Start earning: done");
    pos = v3.decodeHolder((await conn.getAccountInfo(posKey)).data, posKey);
    await check(pos.inactive === 0n && pos.staked > 0n, `active: ${Number(pos.staked) / 1e6} tokens earning`);
    await check(pos.staked >= v3.minStaked(hcfg), `at least the minimum stake (${Number(v3.minStaked(hcfg)) / 1e6} tokens, 0.1% of the sale)`);

    // A buy pays fees; stakers earn the holders' share.
    await tradeOnce("buy", "in", "20", `Buy ${hname}: done`);
    await page.waitForFunction(() => /[1-9]/.test(document.getElementById("s-claimable").textContent.replace(/tUSDC/, "")), { timeout: 120_000 });
    await check(true, `rewards: ${await text("s-claimable")}`);
    await check(/Estimate/.test(await text("s-estimate")), `labelled as an estimate: ${(await text("s-estimate")).slice(0, 100)}…`);
    await page.click("#s-claim");
    await waitFor("Claim holder rewards: done");
    pos = v3.decodeHolder((await conn.getAccountInfo(posKey)).data, posKey);
    await check(pos.pending === 0n, "claimed: nothing pending on chain");

    // After the lock, unstake everything.
    await page.waitForFunction(() => !document.getElementById("s-unstake").disabled, { timeout: 180_000, polling: 2_000 });
    await type("s-amount", (Number(pos.staked) / 1e6).toFixed(6));
    await page.click("#s-unstake");
    await waitFor("Unstake: done");
    pos = v3.decodeHolder((await conn.getAccountInfo(posKey)).data, posKey);
    await check(pos.staked === 0n, "unstaked: every token back");
  }

  if (process.env.CPMM === "1" || only === "cpmm") {
    step("Raydium CPMM: a CPMM config, a launch, buy-out, graduation into CPMM, its pool box");
    await page.evaluate(() => document.getElementById("close")?.click());
    await page.click('.nav-tab[data-view="platform"]');
    await page.waitForFunction(() => /\(you\)/.test(document.getElementById("plat-who").textContent));
    const tplC = await page.$eval("#cf-template", (sel, cfg) => [...sel.options].find((o) => o.textContent.includes(cfg.slice(0, 4)))?.value, state.config);
    await page.select("#cf-template", tplC);
    await page.select("#cf-graduate", "cpmm");
    await check(await page.$eval("#cf-pool-fee", (el) => el.disabled && el.value === "0"), "choosing CPMM sets the pool fee to 0 (CPMM's AmmConfig sets it)");
    await page.waitForFunction(() => document.getElementById("cfg-error").hidden);
    await page.click("#cfg-create");
    // The new config from the page's notice, as in the console step (the cards may still be loading).
    const cc = v3.configAddress(keypair.publicKey, BigInt((await waitFor("Create config #")).match(/#(\d+)/)[1])).toBase58();
    await page.waitForFunction((k) => !!document.querySelector(`.plat-config[data-config="${k}"]`), { timeout: 60_000 }, cc);
    const ccfg = v3.decodeConfig((await conn.getAccountInfo(new PublicKey(cc))).data, new PublicKey(cc));
    await check(ccfg.graduateCpmm && !ccfg.burnLp && ccfg.cpmmIndex === 0n && ccfg.poolFeeBps === 0n, `config ${cc} graduates into CPMM on AmmConfig 0, LP locked`);
    await page.waitForFunction((cfg) => [...document.getElementById("cf-template").options].some((o) => o.textContent.includes(cfg.slice(0, 4))), { timeout: 60_000 }, cc);
    await page.select("#cf-template", await page.$eval("#cf-template", (sel, cfg) => [...sel.options].find((o) => o.textContent.includes(cfg.slice(0, 4))).value, cc));
    await check(await page.$eval("#cf-graduate", (g) => g.value === "cpmm") && await page.$eval("#cf-pool-fee", (f) => f.disabled),
      "the new config as a template keeps its CPMM graduation");

    await page.click('.nav-tab[data-view="launch"]');
    const ci = await page.$eval("#config", (sel, cfg) => [...sel.options].findIndex((o) => o.textContent.startsWith(cfg.slice(0, 4))), cc);
    await page.select("#config", String(ci));
    await check(/Raydium CPMM/.test(await text("terms")), "the wizard says where it graduates");
    const cname = `E2E v3 ${Date.now() % 100000}`;
    await page.click("#wiz-next");
    await type("name", cname);
    await type("symbol", "E2EC");
    await page.click("#wiz-next");
    await type("first-buy", "5");
    await page.waitForSelector("#launch:not([disabled])");
    await page.click("#launch");
    await waitFor(`Launch ${cname}: done`);
    await page.waitForFunction(() => document.getElementById("detail").open);
    const ccurveKey = new PublicKey((await text("d-key")).match(/curve (\S+)/)[1]);
    let ccurve = v3.decodeCurve((await conn.getAccountInfo(ccurveKey)).data, ccurveKey);
    const cleft = ccfg.saleAmount - ccurve.sold;
    const cwhole = cleft / 10n ** ccfg.tokenDecimals;
    const cfrac = (cleft % 10n ** ccfg.tokenDecimals).toString().padStart(Number(ccfg.tokenDecimals), "0");
    await tradeOnce("buy", "out", `${cwhole}.${cfrac}`, `Buy ${cname}: done`);
    await page.waitForSelector("#graduate:not([hidden])");
    await check(/Raydium CPMM/.test(await text("graduate")), "the button says Raydium CPMM");
    await page.waitForFunction(() => /create-pool fee, 0\.15 SOL/.test(document.getElementById("graduate-cost").textContent), { timeout: 60_000 });
    await check(true, `the cost is shown before signing: ${(await text("graduate-cost")).slice(0, 90)}…`);
    const solBefore = await conn.getBalance(keypair.publicKey);
    await page.click("#graduate");
    await waitFor(`Graduate ${cname}: done`);
    const spent = (solBefore - (await conn.getBalance(keypair.publicKey))) / 1e9;
    await check(spent > 0.15 && spent < 0.2, `graduation cost ${spent.toFixed(4)} SOL (CPMM's fee, rents, the leftover account and the transaction fee)`);
    ccurve = v3.decodeCurve((await conn.getAccountInfo(ccurveKey)).data, ccurveKey);
    const ck = v3.cpmmKeys(v3.launchKeys(ccurveKey, ccfg.token2022), ccfg.quoteMint, 0n);
    await check(ccurve.state === 2 && ccurve.pool.equals(ck.pool), `graduated into CPMM pool ${ck.pool.toBase58()}`);
    await check((await v3.fetchBalance(conn, v3.launchKeys(ccurveKey).authority, ck.lpMint)) > 0n, "the LP is locked with the launch's authority");
    await page.waitForSelector("#cpmm-box:not([hidden])");
    await check((await page.$eval("#cpmm-link", (a) => a.href)).includes(ck.pool.toBase58()), "the pool box links to the pool on Raydium");
    await check(/locked/.test(await text("cpmm-terms")), `the pool box: ${(await text("cpmm-terms")).slice(0, 80)}…`);
    // Collecting with no swaps yet: CPMM has nothing to pay, and the page says the call failed (nothing is spent but the fee).
    await page.click("#cpmm-collect");
    await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((t) => /Collect pool fees/.test(t.textContent)), { timeout: 300_000 });
    await check(true, `collect before any swap: ${await page.$$eval(".toast", (ts) => ts.map((t) => t.textContent).find((x) => /Collect pool fees/.test(x)).slice(0, 100))}`);
    await page.evaluate(() => document.querySelectorAll(".toast").forEach((el) => el.remove()));

    // The rest needs SOL to spare and a day of slots: PRIORITY/FALLBACK=1
    // (test/local_v3.sh sets them; a local validator has both).
    const me = keypair.publicKey;
    const ck2 = v3.launchKeys(ccurveKey, ccfg.token2022);
    const rewards = async (key) => {
      const c = v3.decodeCurve((await conn.getAccountInfo(key)).data, key);
      return c.creatorFees + c.platformFees + c.creatorBaseFees + c.platformBaseFees;
    };
    const meta = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
    if (process.env.FALLBACK === "1") {
      step("CPMM creator fee: a swap on the pool, then collected into the launch's rewards from the pool box");
      // The page links to Raydium for swaps on the pool: this one is sent from here.
      // Each side's token program: Token-2022 for a Token-2022 launch's mint.
      const prog = (m) => (m.equals(ck2.mint) ? ck2.baseProgram : v3.TOKEN_PROGRAM_ID);
      const swapIn = (mintIn, amount) => {
        const [vin, vout, mintOut] = mintIn.equals(ck.mint0) ? [ck.vault0, ck.vault1, ck.mint1] : [ck.vault1, ck.vault0, ck.mint0];
        const data = Buffer.alloc(24);
        Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]).copy(data); // swap_base_input
        data.writeBigUInt64LE(amount, 8); // minimum out: 0
        return new TransactionInstruction({ programId: v3.CPMM_PROGRAM_ID, data, keys: [
          meta(me, true, false), meta(ck.authority, false, false), meta(ck.ammConfig, false, false), meta(ck.pool, false, true),
          meta(v3.ata(me, mintIn, prog(mintIn)), false, true), meta(v3.ata(me, mintOut, prog(mintOut)), false, true), meta(vin, false, true), meta(vout, false, true),
          meta(prog(mintIn), false, false), meta(prog(mintOut), false, false), meta(mintIn, false, false), meta(mintOut, false, false),
          meta(ck.observation, false, true),
        ] });
      };
      // CPMM opens the pool a second after the graduating block (NotApproved, 0x1770, until then).
      for (let i = 0; ; i++) {
        try {
          await sendAndConfirmTransaction(conn, new Transaction().add(swapIn(ccfg.quoteMint, 1_000n * 10n ** 6n)), [keypair], { commitment: "confirmed" });
          break;
        } catch (e) {
          if (i >= 30 || !/0x1770/.test(String(e?.message ?? e))) throw e;
          await new Promise((r) => setTimeout(r, 1_000));
        }
      }
      await check(true, "swapped 1,000 test USDC for the token on the CPMM pool");
      const before = await rewards(ccurveKey);
      await page.click("#cpmm-collect");
      await waitFor(`Collect pool fees for ${cname}: done`);
      const collected = (await rewards(ccurveKey)) - before;
      // CPMM's creator fee is its AmmConfig's rate (parts per million, offset 108) of the swap's input, rounded up.
      const rate = (await conn.getAccountInfo(ck.ammConfig)).data.readBigUInt64LE(108);
      const owed = (1_000n * 10n ** 6n * rate + 999_999n) / 1_000_000n;
      await check(collected === owed, `CPMM's creator fee, ${rate} ppm of the 1,000 test USDC swapped, collected into the launch's rewards: ${collected} base units`);

      step("CPMM sweep: tokens sent to the launch's own accounts, swept into its rewards from the pool box");
      // Someone sends the launch's authority 1 test USDC: CPMM owes nothing now, so the page sweeps.
      const dest = v3.ata(ck2.authority, ccfg.quoteMint);
      const transfer = new TransactionInstruction({ programId: v3.TOKEN_PROGRAM_ID, data: Buffer.from([3, ...new Uint8Array(new BigUint64Array([1_000_000n]).buffer)]),
        keys: [meta(v3.ata(me, ccfg.quoteMint), false, true), meta(dest, false, true), meta(me, true, false)] });
      const setup = new Transaction();
      if (!(await conn.getAccountInfo(dest))) setup.add(v3.createAtaIx(me, ck2.authority, ccfg.quoteMint));
      await sendAndConfirmTransaction(conn, setup.add(transfer), [keypair], { commitment: "confirmed" });
      const before2 = await rewards(ccurveKey);
      await page.click("#cpmm-collect");
      await waitFor(`Collect pool fees for ${cname}: done`);
      const swept = (await rewards(ccurveKey)) - before2;
      await check(swept === 1_000_000n, `the 1 test USDC sent to the launch was swept into its rewards (${swept} base units)`);
      await check((await v3.fetchBalance(conn, ck2.authority, ccfg.quoteMint)) === 0n, "and the launch's account is empty again");
    }

    if (process.env.FALLBACK === "1" || process.env.PRIORITY === "1") {
      step("a second CPMM launch, bought out with a priority fee and left ungraduated");
      await page.evaluate(() => document.getElementById("close")?.click());
      await page.click('.nav-tab[data-view="launch"]');
      await page.select("#config", String(ci));
      const fname = `E2E v3 ${Date.now() % 100000}`;
      await page.click("#wiz-next");
      await type("name", fname);
      await type("symbol", "E2EF");
      await page.click("#wiz-next");
      await type("first-buy", "5");
      await page.waitForSelector("#launch:not([disabled])");
      await page.click("#launch");
      await waitFor(`Launch ${fname}: done`);
      await page.waitForFunction(() => document.getElementById("detail").open);
      const fkey = new PublicKey((await text("d-key")).match(/curve (\S+)/)[1]);
      const fcurve = v3.decodeCurve((await conn.getAccountInfo(fkey)).data, fkey);
      const fleft = ccfg.saleAmount - fcurve.sold;
      // A recent priority fee on the wallet's account, so the page has a market price to pay
      // (a quiet cluster reports none): 50,000 micro-lamports a unit.
      await sendAndConfirmTransaction(conn, new Transaction().add(
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
        SystemProgram.transfer({ fromPubkey: me, toPubkey: me, lamports: 1 }),
      ), [keypair], { commitment: "confirmed" });
      await page.select("#priority", "fast");
      await tradeOnce("buy", "out", `${fleft / 10n ** ccfg.tokenDecimals}.${(fleft % 10n ** ccfg.tokenDecimals).toString().padStart(Number(ccfg.tokenDecimals), "0")}`, `Buy ${fname}: done.`);
      await page.select("#priority", "normal");
      const lastTx = lastToast;
      await check(/Priority fee 0\.\d{6} SOL/.test(lastTx.text), `the done message gives the priority fee: ${lastTx.text.match(/Priority fee [\d.]+ SOL/)?.[0]}`);
      const sig = lastTx.link.match(/\/tx\/([1-9A-HJ-NP-Za-km-z]+)/)[1];
      const landed = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      const keys = landed.transaction.message.staticAccountKeys ?? landed.transaction.message.accountKeys;
      const budget = landed.transaction.message.compiledInstructions.filter((i) => keys[i.programIdIndex].equals(ComputeBudgetProgram.programId));
      const price = budget.map((i) => Buffer.from(i.data)).find((d) => d[0] === 3)?.readBigUInt64LE(1);
      const limit = budget.map((i) => Buffer.from(i.data)).find((d) => d[0] === 2)?.readUInt32LE(1);
      // At least the fee just paid on the wallet's account (the page's own earlier transactions are samples too).
      await check(price >= 50_000n && limit > 0 && limit < 1_400_000 && landed.meta.computeUnitsConsumed <= limit,
        `the trade paid ${price} micro-lamports a unit, with a limit of ${limit} units from a simulation (it used ${landed.meta.computeUnitsConsumed})`);
      await page.waitForSelector("#graduate:not([hidden])");
      await check(await page.$eval("#graduate-fallback", (b) => b.hidden), "sold out just now: no fallback offered yet");
      if (process.env.FALLBACK === "1") {
        const saved = readState();
        saved.fallbackCurve = fkey.toBase58();
        saved.fallbackName = fname;
        writeFileSync(join(appDir, STATE), JSON.stringify(saved, null, 2) + "\n");
        await check(true, `left sold out for the fallback run: ${fkey.toBase58()} (sold out at slot ${v3.decodeCurve((await conn.getAccountInfo(fkey)).data, fkey).soldOutSlot})`);
      }
    }
  }

  // After the validator has warped a day ahead (test/local_v3.sh): the
  // launch the CPMM steps left sold out, graduated into pool v3 instead.
  if (only === "fallback") {
    step("the one-day fallback: a CPMM launch nobody graduated, graduated into this launchpad's pool a day later");
    const fkey = new PublicKey(state.fallbackCurve);
    const slot = await conn.getSlot("confirmed");
    const before = v3.decodeCurve((await conn.getAccountInfo(fkey)).data, fkey);
    await check(before.state === 1 && BigInt(slot) >= before.soldOutSlot + v3.CPMM_FALLBACK_SLOTS,
      `slot ${slot}: ${BigInt(slot) - before.soldOutSlot} slots since it sold out (the fallback opens at ${v3.CPMM_FALLBACK_SLOTS})`);
    // As a launch's link opens it: the dialog first, and its own Connect.
    await page.goto(`http://localhost:${port}/v3.html?curve=${fkey.toBase58()}${q ? `&${q}` : ""}`, { waitUntil: "networkidle0" });
    await page.waitForSelector("#detail-connect");
    await page.click("#detail-connect");
    await page.waitForFunction(() => document.getElementById("connect").textContent.includes("SOL"));
    await page.waitForSelector("#graduate-fallback:not([hidden])", { timeout: 60_000 });
    await check(/Raydium CPMM/.test(await text("graduate")), "both are offered: Raydium CPMM, and this launchpad's pool");
    await page.click("#graduate-fallback");
    await waitFor(`Graduate ${state.fallbackName} into this launchpad's pool: done`);
    const after = v3.decodeCurve((await conn.getAccountInfo(fkey)).data, fkey);
    const pk = v3.poolKeys(after.mint);
    const pool = v3.decodePool((await conn.getAccountInfo(pk.pool)).data, pk.pool);
    await check(after.state === 2 && after.pool.equals(pk.pool) && pool.feeBps === 25n && pool.quote > 0n && pool.base > 0n,
      `graduated into pool v3 ${pk.pool.toBase58()} at the fallback's 25 bps, ${pool.quote} quote / ${pool.base} base`);
    await page.waitForSelector("#pool-box:not([hidden])", { timeout: 60_000 });
    await check(await page.$eval("#graduate-fallback", (b) => b.hidden), "and the page shows its pool, with no graduate buttons");
    await check(await page.$eval("#cpmm-box", (b) => b.hidden), "no Raydium box: it isn't in CPMM");
    await page.waitForFunction(() => document.getElementById("d-fee").textContent === "pool 0.25%", { timeout: 30_000 });
    await check(true, "the fee shown is the fallback pool's: pool 0.25%");
  }

  console.log(only
    ? `\nok: the layout and ONLY=${only}, driven and checked through the page`
    : "\nok: the wizard, the token page, the pool page, the dashboard and the platform console, each driven and checked through the page");
} catch (e) {
  console.error("FAILED:", e.message);
  failed = true;
  // What the page showed when it failed.
  if (process.env.SHOTS) {
    for (const pg of await browser.pages().catch(() => [])) {
      await pg.screenshot({ path: `${process.env.SHOTS}/v3-e2e-failed.png`, fullPage: true }).catch(() => {});
    }
  }
} finally {
  await browser.close();
  server.kill();
}
process.exit(failed ? 1 : 0);
