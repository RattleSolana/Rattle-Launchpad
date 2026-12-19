// Drives the launchpad page in a real browser against devnet, the way a
// person would: connect a wallet, launch a token, buy, sell, claim. The
// wallet is a stand-in with Phantom's interface (connect, publicKey,
// signTransaction) that signs in Node with a local keypair.
//
//   KEYPAIR=devnet.json CHROME=/path/to/chrome node test/e2e.mjs
//
// Every step waits for the page's own "done" message, and the run fails on
// any error message the page shows.

import { readFileSync } from "node:fs";
import { createPrivateKey, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import puppeteer from "puppeteer-core";
import { Keypair } from "@solana/web3.js";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const secret = Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, "utf8")));
const keypair = Keypair.fromSecretKey(secret);
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 8000 + Math.floor(Math.random() * 1000);

// Ed25519 signing with Node's crypto: a PKCS#8 wrapper around the 32-byte seed.
const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(secret.slice(0, 32))]);
const key = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });

const server = spawn("python3", ["-m", "http.server", String(port)], { cwd: appDir, stdio: "ignore" });
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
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

  await page.goto(`http://localhost:${port}/`, { waitUntil: "networkidle0" });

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

  await page.click("#connect");
  await page.waitForFunction(() => document.getElementById("connect").textContent.includes("SOL"));
  console.log("✓ connected:", await page.$eval("#connect", (el) => el.textContent));

  const name = `E2E ${Date.now() % 100000}`;
  await type("name", name);
  await type("symbol", "E2E");
  await page.waitForSelector("#launch:not([disabled])");
  await page.click("#launch");
  await waitFor(`Launch ${name}: done`);
  await page.waitForFunction(() => document.getElementById("detail").open);

  await type("amount", "0.01");
  await page.waitForSelector("#trade:not([disabled])");
  console.log("  quote:", await page.$eval("#quote", (el) => el.textContent));
  await page.click("#trade");
  await waitFor(`Buy ${name}: done`);
  await page.waitForFunction(() => /You hold [1-9]/.test(document.getElementById("holding").textContent));
  const holding = await page.$eval("#holding", (el) => el.textContent);
  console.log("  " + holding);

  const held = Number(holding.match(/You hold ([\d,.]+)/)[1].replace(/,/g, ""));
  await page.click('.tab[data-side="sell"]');
  await type("amount", String(Math.floor(held / 2)));
  await page.waitForSelector("#trade:not([disabled])");
  console.log("  quote:", await page.$eval("#quote", (el) => el.textContent));
  await page.click("#trade");
  await waitFor(`Sell ${name}: done`);

  await page.waitForSelector("#claim-creator:not([hidden]):not([disabled])");
  await page.click("#claim-creator");
  await waitFor("done");
  console.log("ok: launched, bought, sold and claimed through the page");
} catch (e) {
  console.error("FAILED:", e.message);
  failed = true;
} finally {
  await browser.close();
  server.kill();
}
process.exit(failed ? 1 : 0);
