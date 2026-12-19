// Layout check for the v3 page, desktop and mobile: no card may overflow
// horizontally (any part of it past its edge, or a clipped badge), and the
// page itself may not scroll sideways. ?layout-test adds worst-case cards
// to the real ones: 32-byte names, 10-byte symbols, wide glyphs, every
// state, each config's quote (SOL and test USDC). Saves a screenshot of
// each width. Reads devnet; sends nothing.
//
//   node test/layout_v3.mjs        (SHOTS=<dir> for the screenshots)
//
// test/e2e_v3.mjs runs the same check (checkLayout) before it starts.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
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
    console.log("ok: no overflow, desktop and mobile");
  } catch (e) {
    console.error("FAILED:", e.message);
    failed = true;
  } finally {
    await browser.close();
    server.kill();
  }
  process.exit(failed ? 1 : 0);
}
