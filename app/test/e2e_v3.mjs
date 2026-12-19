// Drives the v3 page in a real browser against devnet, the way a person
// would: connect, pick the test-USDC config, launch with a first buy, trade
// exact in and exact out both ways, claim creator rewards, buy out the sale,
// graduate, trade in the pool, claim the locked liquidity's fees and the
// vested tokens, and verify the program against its recorded commit. The
// wallet is a stand-in with Phantom's interface that signs in Node with a
// local keypair (which needs test USDC: run test/devnet_v3.mjs first).
//
//   KEYPAIR=devnet.json CHROME=/path/to/chrome node test/e2e_v3.mjs
//
// CHROME_PROFILE=<dir> gives Chrome a profile directory of its own, where
// the default temporary one won't do.
//
// Every step waits for the page's own "done" message, and the run fails on
// any error message the page shows.

import { readFileSync } from "node:fs";
import { createPrivateKey, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import puppeteer from "puppeteer-core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as v3 from "../launchpad_v3.js";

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
  page.on("pageerror", (e) => { console.error("page error:", e.message); failed = true; });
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

  const state = JSON.parse(readFileSync(join(appDir, "devnet_v3.json"), "utf8"));
  const conn = new Connection("https://api.devnet.solana.com", "confirmed");
  await page.goto(`http://localhost:${port}/v3.html`, { waitUntil: "networkidle0" });

  /** Waits for a toast containing `text`; fails on an error toast. */
  async function waitFor(text) {
    const result = await page.waitForFunction((t) => {
      const toasts = [...document.querySelectorAll(".toast")];
      const err = toasts.find((el) => el.classList.contains("error"));
      if (err) return { error: err.textContent };
      return toasts.some((el) => el.textContent.includes(t)) ? { ok: true } : false;
    }, {}, text);
    const v = await result.jsonValue();
    if (v.error) throw new Error(`the page showed an error: ${v.error}`);
    await page.evaluate(() => document.querySelectorAll(".toast").forEach((el) => el.remove()));
    console.log("✓", text);
  }
  async function type(id, value) {
    await page.$eval(`#${id}`, (el) => (el.value = ""));
    await page.type(`#${id}`, value);
  }
  const text = (id) => page.$eval(`#${id}`, (el) => el.textContent);
  async function tradeOnce(sideName, modeName, amount, done) {
    await page.click(`.tab[data-side="${sideName}"]`);
    if (modeName) await page.click(`.tab[data-mode="${modeName}"]`);
    await type("amount", amount);
    await new Promise((r) => setTimeout(r, 300)); // let the page re-quote
    await page.waitForSelector("#trade:not([disabled])");
    console.log("  quote:", await text("quote"));
    await page.click("#trade");
    await waitFor(done);
  }

  await page.click("#connect");
  await page.waitForFunction(() => document.getElementById("connect").textContent.includes("SOL"));
  console.log("✓ connected:", await text("connect"));

  // The test-USDC config.
  const index = await page.$eval("#config", (sel, cfg) => [...sel.options].findIndex((o) => o.textContent.startsWith(cfg.slice(0, 4))), state.config);
  if (index < 0) throw new Error("the test config isn't listed");
  await page.select("#config", String(index));
  console.log("  terms:", (await text("terms")).slice(0, 160), "…");

  const name = `E2E v3 ${Date.now() % 100000}`;
  await type("name", name);
  await type("symbol", "E2E3");
  await type("first-buy", "5");
  await page.waitForSelector("#launch:not([disabled])");
  await page.click("#launch");
  await waitFor(`Launch ${name}: done`);
  await page.waitForFunction(() => document.getElementById("detail").open);
  console.log("  " + (await text("d-proof")));

  await tradeOnce("buy", "in", "25", `Buy ${name}: done`);
  await tradeOnce("buy", "out", "1000000", `Buy ${name}: done`);
  await tradeOnce("sell", "in", "500000", `Sell ${name}: done`);
  await tradeOnce("sell", "out", "1", `Sell ${name}: done`);
  console.log("  " + (await text("holding")));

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
  await page.waitForSelector("#pool-box:not([hidden])");
  console.log("  " + (await text("p-state")));

  await tradeOnce("buy", null, "10", `Buy ${name}: done`);
  await tradeOnce("sell", null, "100000", `Sell ${name}: done`);
  await page.waitForSelector("#claim-lp:not([hidden])");
  console.log("  locked liquidity fees:", await text("d-lpfees"));
  await page.click("#claim-lp");
  await waitFor("Claim liquidity fees: done");

  // Vesting unlocks after a 20-slot cliff.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 3_000));
    await page.click(`.tab[data-side="buy"]`); // nudges nothing; the page refreshes on reopen
    await page.evaluate(() => document.getElementById("close").click());
    await page.evaluate((k) => [...document.querySelectorAll(".token h3")].find((h) => h.textContent.startsWith(k))?.parentElement.click(), name);
    await page.waitForFunction(() => document.getElementById("detail").open);
    if (await page.$("#claim-vest:not([hidden])")) break;
  }
  console.log("  vesting:", await text("d-vest"));
  await page.click("#claim-vest");
  await waitFor("Claim vested tokens: done");

  await page.click("#verify");
  await page.waitForFunction(() => /✓|✗|Couldn't/.test(document.getElementById("verify-result").textContent), { timeout: 180_000 });
  const verdict = await text("verify-result");
  console.log("  " + verdict);
  if (!verdict.startsWith("✓")) throw new Error("verification failed");
  console.log("ok: launched, traded four ways, claimed, graduated, traded in the pool, claimed LP fees and vesting, and verified, through the page");
} catch (e) {
  console.error("FAILED:", e.message);
  failed = true;
} finally {
  await browser.close();
  server.kill();
}
process.exit(failed ? 1 : 0);
