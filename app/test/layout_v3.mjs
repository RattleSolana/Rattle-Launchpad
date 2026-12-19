// Layout check for the v3 page, desktop and mobile: no card may overflow
// horizontally (any part of it past its edge, or a clipped badge), and the
// page itself may not scroll sideways. ?layout-test adds worst-case cards
// to the real ones: 32-byte names, 10-byte symbols, wide glyphs, every
// state, each config's quote (SOL and test USDC). Saves a screenshot of
// each width. Then the platform console (?view=platform) of the test
// config's partner, with worst-case rows, the same way. Reads devnet; sends
// nothing.
//
//   node test/layout_v3.mjs        (SHOTS=<dir> for the screenshots)
//
// The token page too, with the holder-rewards box filled with worst-case
// numbers (?layout-test shows it even where the config has no share).
//
// test/e2e_v3.mjs runs the same checks before it starts.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import puppeteer from "puppeteer-core";

export const WIDTHS = [[1400, 1000, "desktop"], [375, 812, "mobile"]];

/** Loads `url` at each width; throws on any overflow. Returns the screenshot paths. */
export async function checkLayout(browser, url, shots = process.env.SHOTS ?? tmpdir()) {
  const paths = [];
  for (const [width, height, name] of WIDTHS) {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width, height });
      await page.goto(url, { waitUntil: "networkidle2", timeout: 120_000 });
      await page.waitForFunction(() => document.querySelectorAll(".token").length >= 8, { timeout: 120_000 });
      await new Promise((r) => setTimeout(r, 1_500)); // images
      const problems = await page.evaluate(() => {
        const out = [];
        const doc = document.documentElement;
        if (doc.scrollWidth > window.innerWidth + 1) out.push(`the page scrolls sideways: ${doc.scrollWidth} > ${window.innerWidth}`);
        for (const card of document.querySelectorAll(".token")) {
          const box = card.getBoundingClientRect();
          const name = card.querySelector("h3")?.textContent ?? "?";
          if (box.right > window.innerWidth + 0.5) out.push(`card "${name}" runs past the window`);
          if (card.scrollWidth > card.clientWidth + 1) out.push(`card "${name}" overflows: ${card.scrollWidth} > ${card.clientWidth}`);
          for (const el of card.querySelectorAll("*")) {
            const r = el.getBoundingClientRect();
            if (r.width && (r.right > box.right + 0.5 || r.left < box.left - 0.5)) out.push(`card "${name}": <${el.tagName.toLowerCase()} class="${el.className}"> "${el.textContent.slice(0, 30)}" sticks out`);
          }
          const badge = card.querySelector(".badge");
          if (!badge || badge.scrollWidth > badge.clientWidth + 1) out.push(`card "${name}": the badge is clipped`);
        }
        return out;
      });
      const path = join(shots, `v3-layout-${name}.png`);
      await page.screenshot({ path, fullPage: true });
      paths.push(path);
      if (problems.length) throw new Error(`${name} (${width}px):\n  ${problems.slice(0, 12).join("\n  ")}`);
      console.log(`✓ ${name} (${width}px): ${await page.$$eval(".token", (c) => c.length)} cards, none overflow; ${path}`);
    } finally {
      await page.close();
    }
  }
  return paths;
}

/**
 * The platform console (?view=platform) of the partner who owns the
 * devnet test config, at each width, with worst-case rows (?layout-test):
 * nothing inside it may run past its card or the window.
 */
export async function checkPlatformLayout(browser, base, shots = process.env.SHOTS ?? tmpdir()) {
  const { Connection, PublicKey } = await import("@solana/web3.js");
  const state = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "devnet_v3.json"), "utf8"));
  const conn = new Connection("https://api.devnet.solana.com", "confirmed");
  const info = await conn.getAccountInfo(new PublicKey(state.config));
  const partner = new PublicKey(info.data.slice(8, 40)).toBase58();
  const paths = [];
  for (const [width, height, name] of WIDTHS) {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width, height });
      await page.goto(`${base}/v3.html?view=platform&layout-test&partner=${partner}`, { waitUntil: "networkidle2", timeout: 120_000 });
      await page.waitForFunction(() => document.querySelectorAll(".plat-config .plat-launch").length >= 2, { timeout: 120_000 });
      await page.waitForFunction(() => document.querySelectorAll("#cfg-curve path").length >= 1, { timeout: 60_000 });
      // Open the folded parts, so they are checked too.
      await page.evaluate(() => document.querySelectorAll("#view-platform details").forEach((d) => (d.open = true)));
      const problems = await page.evaluate(() => {
        const out = [];
        const doc = document.documentElement;
        if (doc.scrollWidth > window.innerWidth + 1) out.push(`the page scrolls sideways: ${doc.scrollWidth} > ${window.innerWidth}`);
        for (const card of document.querySelectorAll("#view-platform .card, #view-platform .tile")) {
          const box = card.getBoundingClientRect();
          const what = card.dataset.config ? `config ${card.dataset.config.slice(0, 4)}` : card.className;
          if (box.right > window.innerWidth + 0.5) out.push(`${what} runs past the window`);
          if (card.scrollWidth > card.clientWidth + 1) out.push(`${what} overflows: ${card.scrollWidth} > ${card.clientWidth}`);
          for (const el of card.querySelectorAll("*")) {
            const r = el.getBoundingClientRect();
            if (r.width && (r.right > box.right + 0.5 || r.left < box.left - 0.5)) out.push(`${what}: <${el.tagName.toLowerCase()} class="${el.className?.baseVal ?? el.className}"> "${(el.textContent ?? "").slice(0, 30)}" sticks out`);
          }
        }
        return out;
      });
      const path = join(shots, `v3-platform-${name}.png`);
      await page.screenshot({ path, fullPage: true });
      paths.push(path);
      if (problems.length) throw new Error(`platform, ${name} (${width}px):\n  ${problems.slice(0, 12).join("\n  ")}`);
      console.log(`✓ platform ${name} (${width}px): ${await page.$$eval(".plat-config", (c) => c.length)} configs, ${await page.$$eval(".plat-launch", (c) => c.length)} rows, nothing overflows; ${path}`);
    } finally {
      await page.close();
    }
  }
  return paths;
}

/**
 * The token page (the test launch, ?layout-test) at each width, with the
 * holder-rewards box filled with worst-case numbers: nothing in the page
 * runs past it or the window.
 */
export async function checkTokenPageLayout(browser, base, shots = process.env.SHOTS ?? tmpdir()) {
  const state = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "devnet_v3.json"), "utf8"));
  const paths = [];
  for (const [width, height, name] of WIDTHS) {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width, height });
      await page.goto(`${base}/v3.html?layout-test&curve=${state.lastCurve}`, { waitUntil: "networkidle2", timeout: 120_000 });
      await page.waitForFunction(() => document.getElementById("detail").open && !document.getElementById("stake-box").hidden
        && /tokens/.test(document.getElementById("s-mine").textContent), { timeout: 120_000 });
      const problems = await page.evaluate(() => {
        const out = [];
        const doc = document.documentElement;
        if (doc.scrollWidth > window.innerWidth + 1) out.push(`the page scrolls sideways: ${doc.scrollWidth} > ${window.innerWidth}`);
        const dialog = document.querySelector("#detail .detail");
        const box = dialog.getBoundingClientRect();
        if (dialog.scrollWidth > dialog.clientWidth + 1) out.push(`the token page overflows: ${dialog.scrollWidth} > ${dialog.clientWidth}`);
        for (const el of document.querySelectorAll("#stake-box, #stake-box *")) {
          const r = el.getBoundingClientRect();
          if (r.width && (r.right > box.right + 0.5 || r.left < box.left - 0.5)) out.push(`<${el.tagName.toLowerCase()} id="${el.id}"> "${(el.textContent ?? "").slice(0, 30)}" sticks out`);
        }
        return out;
      });
      const path = join(shots, `v3-token-${name}.png`);
      await page.screenshot({ path, fullPage: true });
      paths.push(path);
      if (problems.length) throw new Error(`token page, ${name} (${width}px):\n  ${problems.slice(0, 12).join("\n  ")}`);
      console.log(`✓ token page ${name} (${width}px): the holder-rewards box fits; ${path}`);
    } finally {
      await page.close();
    }
  }
  return paths;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const port = 8000 + Math.floor(Math.random() * 1000);
  const server = spawn("python3", ["-m", "http.server", String(port)], { cwd: appDir, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 800));
  const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"], timeout: 120_000, userDataDir: process.env.CHROME_PROFILE });
  let failed = false;
  try {
    await checkLayout(browser, `http://localhost:${port}/v3.html?layout-test`);
    await checkPlatformLayout(browser, `http://localhost:${port}`);
    await checkTokenPageLayout(browser, `http://localhost:${port}`);
    console.log("ok: no overflow, desktop and mobile: cards, platform console, token page");
  } catch (e) {
    console.error("FAILED:", e.message);
    failed = true;
  } finally {
    await browser.close();
    server.kill();
  }
  process.exit(failed ? 1 : 0);
}
