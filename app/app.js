// The launchpad page: lists launches, launches tokens, trades on a curve, and
// claims fees. Names come from the chain, so they are only ever set as text.

import { Connection, PublicKey } from "@solana/web3.js";
import * as lp from "./launchpad.js";

const RPC = new URLSearchParams(location.search).get("rpc") ?? "https://api.devnet.solana.com";
/**
 * fetch for the RPC connection that waits and retries when the endpoint
 * rate-limits (HTTP 429), as the public devnet endpoint often does. Safe for
 * sending too: a signed transaction resent is the same transaction, so it
 * can only land once.
 */
async function retryingFetch(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 429 || i >= 6) return res;
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
}

const conn = new Connection(RPC, { commitment: "confirmed", fetch: retryingFetch, disableRetryOnRateLimit: true });
const $ = (id) => document.getElementById(id);
const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;

let wallet = null; // the wallet's provider, once connected
let config = null;
let slot = 0n; // the cluster's slot, refreshed with the page
let open = null; // the curve shown in the dialog
let pool = null; // its pool, once it graduated
let held = 0n; // the wallet's balance of its token, from its SPL token account
let side = "buy";

$("program-link").href = explorer("address", lp.PROGRAM_ID.toBase58());

// --------------------------------------------------------------- format

const sol = (lamports) => `${(Number(lamports) / 1e9).toLocaleString(undefined, { maximumFractionDigits: 4 })} SOL`;
const tokens = (base) => (Number(base) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 });
const short = (key) => `${key.slice(0, 4)}…${key.slice(-4)}`;
const pct = (bps) => `${(Number(bps) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;

function toast(text, link, error = false) {
  const el = document.createElement("div");
  el.className = `toast${error ? " error" : ""}`;
  el.textContent = text;
  if (link) {
    const a = document.createElement("a");
    a.href = link;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = " View transaction";
    el.append(a);
  }
  $("toasts").append(el);
  setTimeout(() => el.remove(), 12_000);
}

/** Parses a decimal string into an integer with `decimals` places. */
function parseAmount(text, decimals) {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [whole, frac = ""] = t.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

// --------------------------------------------------------------- wallet

function provider() {
  return window.phantom?.solana ?? window.solflare ?? window.backpack ?? window.solana ?? null;
}

async function showBalance() {
  $("connect").textContent = `${short(wallet.publicKey.toBase58())} · ${sol(await conn.getBalance(wallet.publicKey))}`;
}

async function connect() {
  const p = provider();
  if (!p) {
    toast("No Solana wallet found. Install Phantom, Solflare or Backpack, and switch it to devnet.", null, true);
    return;
  }
  try {
    await p.connect();
    wallet = p;
    await showBalance();
    $("launch").disabled = false;
    if (open) await showDetail(open.key);
  } catch (e) {
    toast(`Wallet: ${e.message ?? e}`, null, true);
  }
}

/** Signs with the wallet, then with any new accounts' keypairs, and sends. */
async function send({ tx, signers }, what) {
  try {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = blockhash;
    const signed = await wallet.signTransaction(tx);
    if (signers.length) signed.partialSign(...signers);
    const sig = await conn.sendRawTransaction(signed.serialize());
    await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    const status = await conn.getSignatureStatus(sig);
    if (status.value?.err) throw new Error(JSON.stringify(status.value.err));
    toast(`${what}: done.`, explorer("tx", sig));
    await showBalance();
    return sig;
  } catch (e) {
    toast(`${what} failed: ${lp.explain(e)}`, null, true);
    return null;
  }
}

// ------------------------------------------------------------- launches

async function loadConfig() {
  config = await lp.fetchConfig(conn);
  if (config) {
    $("platform-terms").textContent = `The platform takes ${pct(config.platformBps)}; creators may set up to ${pct(config.maxCreatorBps)}.`;
  }
}

async function loadLaunches() {
  let launches;
  try {
    [launches, slot] = await Promise.all([lp.fetchCurves(conn), conn.getSlot().then(BigInt)]);
  } catch (e) {
    $("grid").textContent = `Couldn't load launches: ${e.message}`;
    return;
  }
  launches.sort((a, b) => lp.marketCapSol(b) - lp.marketCapSol(a));
  const grid = $("grid");
  grid.replaceChildren();
  if (!launches.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No launches yet. Be the first.";
    grid.append(p);
  }
  for (const c of launches) {
    const card = document.createElement("button");
    card.className = "token";
    const h = document.createElement("h3");
    h.textContent = c.name || "(unnamed)";
    const by = document.createElement("div");
    by.className = "muted mono";
    by.textContent = `by ${short(c.creator.toBase58())}`;
    const row = (label, value) => {
      const r = document.createElement("div");
      r.className = "row";
      const b = document.createElement("b");
      b.textContent = value;
      r.append(label, b);
      return r;
    };
    const bar = document.createElement("div");
    bar.className = "progress";
    const fill = document.createElement("i");
    fill.style.width = `${Math.max(lp.progress(c) * 100, 0.5)}%`;
    bar.append(fill);
    card.append(h, by,
      row("Market cap", sol(BigInt(Math.round(lp.marketCapSol(c) * 1e9)))),
      row(c.graduated ? "Graduated, raised" : c.soldOut ? "Sold out, raised" : "Sold", c.soldOut ? sol(c.raisedSol) : `${(lp.progress(c) * 100).toFixed(2)}%`),
      row("Creator earns", pct(c.creatorBps)),
      bar);
    card.onclick = () => showDetail(c.key);
    grid.append(card);
  }
}

/** Reads the launch form into program parameters, or explains what's wrong. */
function launchParams() {
  const creatorBps = parseAmount($("creator-fee").value, 2);
  const forSale = parseAmount($("sale").value, 12); // millions of tokens, 6 decimals
  const sniperBps = parseAmount($("sniper-fee").value, 2);
  const sniperSlots = parseAmount($("sniper-slots").value, 0);
  if (creatorBps === null || (config && creatorBps > config.maxCreatorBps)) {
    return `Your fee can be up to ${config ? pct(config.maxCreatorBps) : "the platform's cap"}.`;
  }
  if (forSale === null || forSale === 0n || forSale > (lp.DEFAULTS.virtualTokens / 10n) * 9n) {
    return "Up to 965.7M tokens can go on sale.";
  }
  if (sniperBps === null || sniperBps > lp.LIMITS.maxSniperBps) return "The anti-sniper fee can be up to 50%.";
  if (sniperSlots === null || sniperSlots > lp.LIMITS.maxSniperSlots) return "The anti-sniper window can be up to 1500 slots.";
  return { creatorBps, forSale, sniperBps, sniperSlots };
}

async function launch() {
  const name = $("name").value.trim();
  if (!name || new TextEncoder().encode(name).length > 32) {
    toast("A name is 1 to 32 bytes.", null, true);
    return;
  }
  const symbol = $("symbol").value.trim();
  const uri = $("uri").value.trim();
  const bytes = (s) => new TextEncoder().encode(s).length;
  if (!symbol || bytes(symbol) > lp.META_LIMITS.symbol) {
    toast("A symbol is 1 to 10 bytes.", null, true);
    return;
  }
  if (bytes(uri) > lp.META_LIMITS.uri) {
    toast("A metadata URI is at most 200 bytes.", null, true);
    return;
  }
  const params = launchParams();
  if (typeof params === "string") {
    toast(params, null, true);
    return;
  }
  $("launch").disabled = true;
  try {
    const built = await lp.launchTx(conn, wallet.publicKey, name, params, { symbol, uri });
    if (await send(built, `Launch ${name}`)) {
      $("name").value = "";
      $("symbol").value = "";
      $("uri").value = "";
      await loadLaunches();
      await showDetail(built.curve);
    }
  } finally {
    $("launch").disabled = false;
  }
}

// --------------------------------------------------------------- detail

function drawChart(c) {
  // Along the curve, price = k / (virtual tokens)², as tokens sell.
  const k = Number(c.virtualSol) * Number(c.virtualTokens);
  const start = Number(c.startVirtualTokens);
  const forSale = Number(c.forSale);
  const priceAt = (sold) => (k / (start - sold) ** 2) * 1e6 / 1e9;
  const W = 600, H = 220, pad = 28;
  const max = priceAt(forSale);
  const x = (sold) => pad + (sold / forSale) * (W - 2 * pad);
  const y = (p) => H - pad - (p / max) * (H - 2 * pad);
  const pts = [];
  for (let i = 0; i <= 100; i++) pts.push(`${x(forSale * i / 100).toFixed(1)},${y(priceAt(forSale * i / 100)).toFixed(1)}`);
  const sold = forSale - Number(c.realTokens);
  const done = pts.slice(0, Math.round(sold / forSale * 100) + 1);
  $("chart").innerHTML = `
    <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#262b33"/>
    <polyline points="${pts.join(" ")}" fill="none" stroke="#3a414c" stroke-width="2"/>
    <polygon points="${x(0)},${H - pad} ${done.join(" ")} ${x(sold)},${H - pad}" fill="rgba(126,224,168,.15)"/>
    <polyline points="${done.join(" ")}" fill="none" stroke="#7ee0a8" stroke-width="2.5"/>
    <circle cx="${x(sold)}" cy="${y(priceAt(sold))}" r="5" fill="#7ee0a8"/>
    <text x="${pad}" y="${H - 8}" fill="#8b93a1" font-size="11">0 sold</text>
    <text x="${W - pad}" y="${H - 8}" fill="#8b93a1" font-size="11" text-anchor="end">${tokens(c.forSale)} sold</text>
    <text x="${pad + 4}" y="${pad - 8}" fill="#8b93a1" font-size="11">price, SOL per token (top ${max.toPrecision(2)})</text>`;
}

async function showDetail(key) {
  const [c, s] = await Promise.all([lp.fetchCurve(conn, key), conn.getSlot().then(BigInt)]);
  if (!c) {
    toast("That account isn't a launch of this program.", null, true);
    return;
  }
  open = c;
  slot = s;
  pool = c.graduated ? await lp.fetchPool(conn, c.pool) : null;
  history.replaceState(null, "", `?token=${c.key.toBase58()}`);
  $("d-name").textContent = c.name || "(unnamed)";
  const badge = $("d-badge");
  const sniping = lp.sniperBps(c, slot);
  badge.className = c.soldOut ? "badge grad" : sniping > 0n ? "badge snipe" : "";
  badge.textContent = c.graduated ? "in its pool" : c.soldOut ? "sold out" : sniping > 0n ? `anti-sniper +${pct(sniping)}` : "";
  $("d-key").textContent = c.key.toBase58();
  const price = pool ? lp.poolPriceSol(pool) : lp.priceSol(c);
  $("d-price").textContent = `${price.toPrecision(3)} SOL`;
  $("d-mcap").textContent = sol(BigInt(Math.round(price * Number(c.startVirtualTokens) / 1e6 * 1e9)));
  $("d-sol").textContent = pool ? `${sol(pool.sol)} (pool)` : sol(c.realSol);
  $("d-fee").textContent = pool ? pct(lp.POOL_FEE_BPS) : pct(lp.feeBps(c, slot));
  $("graduate").hidden = !(wallet && c.soldOut && !c.graduated);
  drawChart(c);
  held = wallet ? await lp.tokenBalance(conn, c.key, wallet.publicKey) : 0n;
  $("holding").textContent = wallet ? `You hold ${tokens(held)} tokens (SPL mint ${c.mint.toBase58()}).` : "Connect a wallet to trade.";
  $("d-cfees").textContent = sol(c.creatorFees);
  $("d-cterms").textContent = `(${pct(c.creatorBps)} of every trade)`;
  $("d-pfees").textContent = sol(c.platformFees);
  $("d-pterms").textContent = `(${pct(c.platformBps)}, plus anti-sniper fees)`;
  const me = wallet?.publicKey;
  $("claim-creator").hidden = !(me && c.creator.equals(me));
  $("claim-creator").disabled = c.creatorFees === 0n;
  $("claim-platform").hidden = !(me && config && config.recipient.equals(me) && (c.config.equals(lp.CONFIG) || c.config.equals(lp.OLD_CONFIG)));
  $("claim-platform").disabled = c.platformFees === 0n;
  updateQuote();
  if (!$("detail").open) $("detail").showModal();
}

function setSide(s) {
  side = s;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.side === s));
  $("amount-label").textContent = s === "buy" ? "Pay (SOL)" : "Sell (tokens)";
  $("trade").textContent = s === "buy" ? "Buy" : "Sell";
  $("amount").value = "";
  updateQuote();
}

/**
 * The quote for the amount typed, with a 1% slippage floor; or null. The
 * anti-sniper fee only falls, so quoting at the last slot seen is safe.
 */
function currentQuote() {
  if (!open) return null;
  const amount = parseAmount($("amount").value, side === "buy" ? 9 : 6);
  if (amount === null || amount === 0n) return null;
  if (open.soldOut && !pool) return { amount, error: "Sold out: graduate it into its pool to keep trading." };
  if (pool) {
    if (side === "sell" && amount > held) return { amount, error: "You don't hold that many tokens." };
    const out = side === "buy" ? lp.quotePoolBuy(pool, amount) : lp.quotePoolSell(pool, amount);
    return out && { amount, out, min: lp.withSlippage(out), fee: lp.bpsUp(amount, lp.POOL_FEE_BPS), unspent: 0n, inPool: true };
  }
  if (side === "buy") {
    const q = lp.quoteBuy(open, amount, slot);
    return q && { amount, out: q.tokensOut, min: lp.withSlippage(q.tokensOut), unspent: q.refund, fee: q.fee };
  }
  if (amount > held) return { amount, error: "You don't hold that many tokens." };
  const q = lp.quoteSell(open, amount, slot);
  return q && { amount, out: q.solOut, min: lp.withSlippage(q.solOut), fee: q.fee };
}

function updateQuote() {
  const q = currentQuote();
  const el = $("quote");
  if (!q) {
    el.textContent = "\u00a0";
  } else if (q.error) {
    el.textContent = q.error;
  } else if (q.inPool) {
    el.textContent = side === "buy"
      ? `≈ ${tokens(q.out)} tokens from the pool (at least ${tokens(q.min)}); fee ${sol(q.fee)}, kept by the pool`
      : `≈ ${sol(q.out)} from the pool (at least ${sol(q.min)}); fee ${tokens(q.fee)} tokens, kept by the pool`;
  } else if (side === "buy") {
    el.textContent = `≈ ${tokens(q.out)} tokens (at least ${tokens(q.min)}); fee ${sol(q.fee)}${q.unspent > 0n ? `; the sale sells out, so ${sol(q.unspent)} of it stays in your wallet` : ""}`;
  } else {
    el.textContent = `≈ ${sol(q.out)} (at least ${sol(q.min)}); fee ${sol(q.fee)}`;
  }
  $("trade").disabled = !wallet || !q || !!q.error;
}

async function trade() {
  const q = currentQuote();
  if (!q || q.error || !wallet) return;
  $("trade").disabled = true;
  if (pool) {
    await send(side === "buy"
      ? lp.poolBuyTx(wallet.publicKey, pool.key, open.mint, q.amount, q.min)
      : lp.poolSellTx(wallet.publicKey, pool.key, open.mint, q.amount, q.min), `${side === "buy" ? "Buy" : "Sell"} ${open.name} in its pool`);
  } else if (side === "buy") {
    await send(lp.buyTx(wallet.publicKey, open.key, q.amount, q.min), `Buy ${open.name}`);
  } else {
    await send(lp.sellTx(wallet.publicKey, open.key, q.amount, q.min), `Sell ${open.name}`);
  }
  $("amount").value = "";
  await showDetail(open.key);
  // The buy that sells out a launch is followed straight away by its graduation.
  if (open.soldOut && !open.graduated) await graduate();
  loadLaunches();
}

/** Moves a sold-out launch into its pool; anyone may, paying the pool's rent. */
async function graduate() {
  $("graduate").disabled = true;
  try {
    const built = await lp.graduateTx(conn, wallet.publicKey, open.key);
    await send(built, `Graduate ${open.name} into its pool`);
    await showDetail(open.key);
  } finally {
    $("graduate").disabled = false;
  }
}

async function claim(which) {
  const button = $(`claim-${which}`);
  button.disabled = true;
  const built = which === "creator"
    ? lp.claimCreatorFeesTx(wallet.publicKey, open.key)
    : lp.claimPlatformFeesTx(wallet.publicKey, open.key, open.config);
  await send(built, which === "creator" ? "Claim creator fees" : "Claim platform fees");
  await showDetail(open.key);
}

// ---------------------------------------------------------------- wire up

$("connect").onclick = connect;
$("launch").onclick = launch;
$("refresh").onclick = loadLaunches;
$("close").onclick = () => { $("detail").close(); open = null; history.replaceState(null, "", location.pathname); };
$("amount").oninput = updateQuote;
$("trade").onclick = trade;
$("graduate").onclick = graduate;
$("claim-creator").onclick = () => claim("creator");
$("claim-platform").onclick = () => claim("platform");
document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => setSide(t.dataset.side)));
provider()?.connect?.({ onlyIfTrusted: true }).then(connect).catch(() => {});
await loadConfig();
await loadLaunches();
const linked = new URLSearchParams(location.search).get("token");
if (linked) {
  try {
    await showDetail(new PublicKey(linked));
  } catch {
    toast("That token link is broken.", null, true);
  }
}
setInterval(() => { loadLaunches(); if (open && !$("amount").value) showDetail(open.key); }, 15_000);
