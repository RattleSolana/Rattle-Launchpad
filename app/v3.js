// The v3 page: platform configs, launches, trading on the curve (exact in
// and exact out, with referrals), creator rewards, vesting, graduation, the
// pool, and "verify this program". Every number shown comes from
// launchpad_v3.js, which computes exactly what the program does. Names come
// from the chain, so they are only ever set as text.

import { Connection, PublicKey } from "@solana/web3.js";
import * as v3 from "./launchpad_v3.js";
import { sourcesAt, verify } from "./verify_v3.js";

const params = new URLSearchParams(location.search);
const RPC = params.get("rpc") ?? "https://api.devnet.solana.com";
/** A referrer from a link (?ref=<wallet>): they get the config's referral share of fees. */
const REF = (() => { try { return params.get("ref") ? new PublicKey(params.get("ref")) : null; } catch { return null; } })();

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

let wallet = null;
let configs = []; // decoded configs, with .quote = { decimals, symbol }
let launches = [];
let slot = 0n;
let open = null; // { curve, config, keys, name, symbol }
let pool = null;
let side = "buy";
let mode = "in";

$("program-link").href = explorer("address", v3.PROGRAM_ID.toBase58());

// ----------------------------------------------------------------- format

const short = (k) => `${k.slice(0, 4)}…${k.slice(-4)}`;
const pct = (bps) => `${(Number(bps) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
function units(n, decimals, digits = 4) {
  return (Number(n) / 10 ** Number(decimals)).toLocaleString(undefined, { maximumFractionDigits: digits });
}
const quoteText = (c, n) => `${units(n, c.quote.decimals)} ${c.quote.symbol}`;
const tokenText = (c, n) => units(n, c.tokenDecimals, 2);

function parseAmount(text, decimals) {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [whole, frac = ""] = t.split(".");
  if (frac.length > Number(decimals)) return null;
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(Number(decimals), "0") || "0");
}

function toast(text, link, error = false) {
  const el = document.createElement("div");
  el.className = `toast${error ? " error" : ""}`;
  el.textContent = text;
  if (link) {
    const a = document.createElement("a");
    a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = " View transaction";
    el.append(a);
  }
  $("toasts").append(el);
  setTimeout(() => el.remove(), 12_000);
}

function explain(e) {
  const text = String(e?.message ?? e);
  const m = text.match(/"Custom":(\d+)/) ?? text.match(/custom program error: 0x([0-9a-f]+)/);
  if (m) {
    const code = m[0].includes("0x") ? parseInt(m[1], 16) : Number(m[1]);
    return v3.ERRORS[code] ?? `error ${code}`;
  }
  return text.slice(0, 200);
}

// ----------------------------------------------------------------- wallet

const provider = () => window.phantom?.solana ?? window.solflare ?? window.backpack ?? window.solana ?? null;

async function showBalance() {
  $("connect").textContent = `${short(wallet.publicKey.toBase58())} · ${units(await conn.getBalance(wallet.publicKey), 9)} SOL`;
}

$("connect").onclick = async () => {
  const p = provider();
  if (!p) return toast("No Solana wallet found. Install Phantom, Solflare or Backpack, and switch it to devnet.", null, true);
  try {
    await p.connect();
    wallet = p;
    await showBalance();
    $("launch").disabled = !configs.length;
    if (open) await showDetail(open.curve.address);
  } catch (e) {
    toast(`Wallet: ${e.message ?? e}`, null, true);
  }
};

/** Signs with the wallet, then with any new accounts' keypairs, and sends. */
async function send(tx, what, signers = []) {
  try {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = blockhash;
    if (signers.length) tx.partialSign(...signers);
    const signed = await wallet.signTransaction(tx);
    const sig = await conn.sendRawTransaction(signed.serialize());
    await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    const status = await conn.getSignatureStatus(sig);
    if (status.value?.err) throw new Error(JSON.stringify(status.value.err));
    toast(`${what}: done.`, explorer("tx", sig));
    await showBalance();
    return sig;
  } catch (e) {
    toast(`${what} failed: ${explain(e)}`, null, true);
    return null;
  }
}

// ---------------------------------------------------------------- configs

async function quoteInfo(mint) {
  if (mint.equals(v3.NATIVE_MINT)) return { decimals: 9n, symbol: "SOL" };
  const a = await conn.getAccountInfo(mint);
  return { decimals: BigInt(a?.data?.[44] ?? 6), symbol: short(mint.toBase58()) };
}

async function loadConfigs() {
  configs = await v3.fetchConfigs(conn);
  const known = await fetch("devnet_v3.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  for (const c of configs) {
    c.quote = await quoteInfo(c.quoteMint);
    if (known.quoteMint && c.quoteMint.toBase58() === known.quoteMint) c.quote.symbol = "tUSDC";
  }
  const sel = $("config");
  sel.textContent = "";
  for (const [i, c] of configs.entries()) {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = `${short(c.address.toBase58())} · raises ${quoteText(c, c.threshold)} · ${v3.FEE_MODES[Number(c.feeMode)]} fee`;
    sel.append(o);
  }
  if (!configs.length) $("terms").textContent = "No platform configs yet.";
  showConfig();
}

function showConfig() {
  const c = configs[Number($("config").value)];
  if (!c) return;
  const lines = [
    `Quote: ${c.quote.symbol} · supply ${tokenText(c, c.totalSupply)} (${c.tokenDecimals} decimals), ${tokenText(c, c.saleAmount)} for sale in ${c.segments.length} segment${c.segments.length > 1 ? "s" : ""}`,
    `Fee: ${c.feeMode === 0n ? pct(c.feeStartBps) : `${pct(c.feeStartBps)} falling ${v3.FEE_MODES[Number(c.feeMode)]}ly to ${pct(c.feeEndBps)} over ${c.feePeriod}${c.feeMode === 2n ? "-slot steps" : " slots"}`}${c.dynMaxBps > 0n ? `, plus up to ${pct(c.dynMaxBps)} when volatile` : ""}`,
    `Of each fee: creator ${pct(c.creatorShareBps)}, referrer ${pct(c.referralShareBps)} of the rest, platform the remainder`,
    `Graduates at ${quoteText(c, c.threshold)}; migration fee ${pct(c.migrationFeeBps)}; locked liquidity ${pct(c.lpCreatorBps)} creator / ${pct(10_000n - c.lpCreatorBps)} platform; pool fee ${pct(c.poolFeeBps)}`,
    c.vestAmount > 0n ? `Creator vesting: ${tokenText(c, c.vestAmount)} tokens over ${c.vestDuration} slots after a ${c.vestCliff}-slot cliff, from graduation` : "No creator vesting",
    `Metadata: ${v3.POLICIES[Number(c.metadataPolicy)]}`,
  ];
  $("terms").replaceChildren(...lines.map((t) => Object.assign(document.createElement("div"), { textContent: t })));
  $("first-buy-label").textContent = `First buy (${c.quote.symbol})`;
  drawCurve($("preview"), c, null);
}
$("config").onchange = showConfig;

/** Price along the curve, with the sold part filled when `sold` is given. */
function drawCurve(svg, c, sold) {
  const W = 600, H = Number(svg.viewBox.baseVal.height), n = 120;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const s = (c.saleAmount * BigInt(i)) / BigInt(n);
    pts.push([s, Number(v3.price(c, s))]);
  }
  const max = Math.max(...pts.map((p) => p[1])) || 1;
  const xy = ([s, p]) => [(Number(s) / Number(c.saleAmount)) * (W - 20) + 10, H - 10 - (p / max) * (H - 30)];
  const line = pts.map((p, i) => `${i ? "L" : "M"}${xy(p).map((v) => v.toFixed(1)).join(",")}`).join(" ");
  const ns = "http://www.w3.org/2000/svg";
  svg.textContent = "";
  if (sold !== null) {
    const upTo = pts.filter((p) => p[0] <= sold);
    if (upTo.length > 1) {
      const fill = document.createElementNS(ns, "path");
      const end = xy(upTo[upTo.length - 1]);
      fill.setAttribute("d", `${upTo.map((p, i) => `${i ? "L" : "M"}${xy(p).join(",")}`).join(" ")} L${end[0]},${H - 10} L10,${H - 10} Z`);
      fill.setAttribute("fill", "rgba(126,224,168,.18)");
      svg.append(fill);
    }
  }
  for (const g of c.segments.slice(0, -1)) {
    const x = (Number(g.end) / Number(c.saleAmount)) * (W - 20) + 10;
    const mark = document.createElementNS(ns, "line");
    Object.entries({ x1: x, x2: x, y1: 10, y2: H - 10, stroke: "#262b33", "stroke-dasharray": "3 4" }).forEach(([k, v]) => mark.setAttribute(k, v));
    svg.append(mark);
  }
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", line);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "#7ee0a8");
  path.setAttribute("stroke-width", "2");
  svg.append(path);
}

// ---------------------------------------------------------------- launches

async function loadLaunches() {
  try {
    const [curves, s] = await Promise.all([v3.fetchCurves(conn), conn.getSlot()]);
    slot = BigInt(s);
    const metas = await conn.getMultipleAccountsInfo(curves.map((c) => v3.launchKeys(c.address).metadata));
    launches = curves.map((curve, i) => {
      const m = v3.decodeMetadata(metas[i]?.data);
      return { curve, config: configs.find((c) => c.address.equals(curve.config)), name: m?.name ?? "?", symbol: m?.symbol ?? "" };
    }).filter((l) => l.config).sort((a, b) => Number(b.curve.launchSlot - a.curve.launchSlot));
  } catch (e) {
    $("grid").textContent = `Couldn't load launches: ${e.message}`;
    return;
  }
  const grid = $("grid");
  grid.textContent = "";
  if (!launches.length) grid.append(Object.assign(document.createElement("p"), { className: "muted", textContent: "No launches yet." }));
  for (const l of launches) {
    const c = l.config;
    const b = document.createElement("button");
    b.className = "token";
    const h = document.createElement("h3");
    h.textContent = `${l.name} `;
    const sym = Object.assign(document.createElement("span"), { className: "muted", textContent: l.symbol });
    h.append(sym);
    const row = (k, v) => {
      const d = Object.assign(document.createElement("div"), { className: "row" });
      d.append(Object.assign(document.createElement("span"), { textContent: k }), Object.assign(document.createElement("b"), { textContent: v }));
      return d;
    };
    const progress = Object.assign(document.createElement("div"), { className: "progress" });
    const bar = document.createElement("i");
    bar.style.width = `${(Number(l.curve.sold) / Number(c.saleAmount)) * 100}%`;
    progress.append(bar);
    b.append(h, row("Raised", quoteText(c, l.curve.reserve)), row("State", v3.STATES[l.curve.state]), progress);
    b.onclick = () => showDetail(l.curve.address);
    grid.append(b);
  }
}

$("refresh").onclick = loadLaunches;

$("launch").onclick = async () => {
  const c = configs[Number($("config").value)];
  const name = $("name").value.trim();
  const symbol = $("symbol").value.trim();
  if (!name || !symbol) return toast("A name and a symbol, please.", null, true);
  const firstBuy = parseAmount($("first-buy").value || "0", c.quote.decimals);
  if (firstBuy === null) return toast("The first buy isn't a number.", null, true);
  $("launch").disabled = true;
  const built = await v3.launchTx(conn, wallet.publicKey, c, { name, symbol, uri: $("uri").value.trim() }, { maxIn: firstBuy, minOut: 0n });
  const sig = await send(built.tx, `Launch ${name}`, [built.curve]);
  $("launch").disabled = false;
  if (sig) {
    await loadLaunches();
    await showDetail(built.curve.publicKey);
  }
};

// ------------------------------------------------------------------ detail

async function showDetail(address) {
  const [info, s] = await Promise.all([conn.getAccountInfo(address), conn.getSlot()]);
  slot = BigInt(s);
  const curve = v3.decodeCurve(info.data, address);
  if (!curve) return toast("That isn't a v3 launch.", null, true);
  const l = launches.find((x) => x.curve.address.equals(address));
  const config = configs.find((c) => c.address.equals(curve.config));
  const keys = { ...v3.launchKeys(address), config: config.address };
  open = { curve, config, keys, name: l?.name ?? "?", symbol: l?.symbol ?? "" };
  const c = config;
  $("d-name").textContent = `${open.name} `;
  $("d-badge").textContent = "";
  $("d-badge").append(Object.assign(document.createElement("span"), { className: `badge${curve.state === 2 ? " grad" : ""}`, textContent: v3.STATES[curve.state] }));
  $("d-key").textContent = `curve ${address.toBase58()} · mint ${keys.mint.toBase58()}`;
  const p = Number(v3.price(c, curve.sold < c.saleAmount ? curve.sold : c.saleAmount - 1n)) / 65536;
  $("d-price").textContent = `${(p * 10 ** Number(c.tokenDecimals - c.quote.decimals)).toPrecision(4)} ${c.quote.symbol}`;
  $("d-raised").textContent = quoteText(c, curve.state === 2 ? c.threshold : curve.reserve);
  $("d-sold").textContent = `${((Number(curve.sold) / Number(c.saleAmount)) * 100).toFixed(1)}%`;
  $("d-fee").textContent = curve.state === 0 ? pct(v3.rate(c, curve, slot)) : `pool ${pct(c.poolFeeBps)}`;
  drawCurve($("chart"), c, curve.sold);

  const commit = v3.sourceCommit(curve);
  $("d-proof").textContent = commit ? `Built from commit ${commit.slice(0, 10)}.` : "No source commit recorded.";
  $("verify").hidden = !commit;
  $("verify-result").textContent = "";

  pool = null;
  if (curve.state === 2) {
    const pk = v3.poolKeys(keys.mint);
    pool = v3.decodePool((await conn.getAccountInfo(pk.pool))?.data, pk.pool);
  }
  await refreshWallet();
  updateQuote();
  if (!$("detail").open) $("detail").showModal();
}

async function refreshWallet() {
  // The dialog can close (or show another launch) while this loads: write
  // only to the launch it started for, and stop if it's no longer shown.
  const o = open;
  const { curve, config: c, keys } = o;
  const me = wallet?.publicKey;
  const [quoteBal, baseBal] = me ? await Promise.all([v3.fetchBalance(conn, me, c.quoteMint), v3.fetchBalance(conn, me, keys.mint)]) : [0n, 0n];
  o.quoteBal = c.quoteMint.equals(v3.NATIVE_MINT) && me ? BigInt(await conn.getBalance(me)) : quoteBal;
  o.baseBal = baseBal;
  if (open !== o) return;
  $("holding").textContent = me ? `You hold ${tokenText(c, baseBal)} ${open.symbol} and ${quoteText(c, open.quoteBal)}.` : "Connect a wallet to trade.";
  $("graduate").hidden = !(me && curve.state === 1);
  $("mode-out").hidden = curve.state === 2; // the pool swaps exact in

  const isCreator = me && curve.creator.equals(me);
  const isPlatform = me && c.feeRecipient.equals(me);
  $("d-cfees").textContent = quoteText(c, curve.creatorFees);
  $("d-cterms").textContent = `(${pct(c.creatorShareBps)} of every fee${c.migrationCreatorBps > 0n ? `, ${pct(c.migrationCreatorBps)} of the migration fee` : ""})`;
  $("claim-creator").hidden = !(isCreator && curve.creatorFees > 0n);
  $("d-pfees").textContent = quoteText(c, curve.platformFees);
  $("claim-platform").hidden = !(isPlatform && curve.platformFees > 0n);

  $("vest-line").hidden = c.vestAmount === 0n;
  const due = v3.vested(c, curve, slot);
  $("d-vest").textContent = curve.state === 2
    ? `${tokenText(c, curve.vestClaimed)} of ${tokenText(c, c.vestAmount)} claimed; ${tokenText(c, due)} claimable now`
    : `${tokenText(c, c.vestAmount)} tokens, unlocking after graduation`;
  $("claim-vest").hidden = !(isCreator && due > 0n);

  $("pool-box").hidden = !pool;
  $("lpfee-line").hidden = !pool;
  if (pool) {
    const pk = v3.poolKeys(keys.mint);
    $("p-state").textContent = `${quoteText(c, pool.quote)} and ${tokenText(c, pool.base)} ${open.symbol}; ${pool.shares} shares; fee ${pct(pool.feeBps)}.`;
    const positions = await conn.getMultipleAccountsInfo([pk.creatorPosition, pk.platformPosition, me ? v3.positionAddress(pk.pool, me) : pk.pool]);
    if (open !== o) return;
    const [cp, pp, mine] = positions.map((a, i) => v3.decodePosition(a?.data, [pk.creatorPosition, pk.platformPosition, null][i]));
    const fees = [];
    o.lpClaims = [];
    for (const pos of [cp, pp, mine]) {
      if (pos && me && pos.owner.equals(me)) {
        const amount = v3.claimable(pool, pos);
        fees.push(`${quoteText(c, amount)}${pos.locked ? " (locked)" : ""}`);
        if (amount > 0n) o.lpClaims.push(pos.address ?? v3.positionAddress(pk.pool, me));
      }
    }
    $("d-lpfees").textContent = fees.length ? fees.join(" + ") : `${quoteText(c, v3.claimable(pool, cp))} creator, ${quoteText(c, v3.claimable(pool, pp))} platform`;
    $("claim-lp").hidden = !o.lpClaims.length;
    o.myShares = mine && !mine.locked ? mine.shares : 0n;
    $("lp-mine").textContent = o.myShares > 0n ? `Your liquidity: ${o.myShares} shares` : "";
    $("lp-remove").hidden = !(o.myShares > 0n);
    $("lp-add").disabled = !me;
  }
}

$("close").onclick = () => { $("detail").close(); open = null; };

$("verify").onclick = async () => {
  const commit = v3.sourceCommit(open.curve);
  $("verify-result").textContent = "Fetching the sources and compiling…";
  try {
    const files = await sourcesAt(commit);
    const a = await verify(conn, v3.PROGRAM_ID, "launchpad.rt", files);
    const b = await verify(conn, v3.POOL_PROGRAM_ID, "pool.rt", files);
    $("verify-result").textContent = a.same && b.same
      ? `✓ The deployed launchpad and pool are exactly what commit ${commit.slice(0, 10)} compiles to (${a.size} and ${b.size} bytes).`
      : `✗ Launchpad: ${a.why}; pool: ${b.why}. The programs were upgraded since, or not built from that commit.`;
  } catch (e) {
    $("verify-result").textContent = `Couldn't verify: ${e.message}`;
  }
};

// ------------------------------------------------------------------- trade

for (const t of document.querySelectorAll(".tab[data-side]")) {
  t.onclick = () => {
    side = t.dataset.side;
    document.querySelectorAll(".tab[data-side]").forEach((x) => x.classList.toggle("active", x === t));
    updateQuote();
  };
}
for (const t of document.querySelectorAll(".tab[data-mode]")) {
  t.onclick = () => {
    mode = t.dataset.mode;
    document.querySelectorAll(".tab[data-mode]").forEach((x) => x.classList.toggle("active", x === t));
    updateQuote();
  };
}
$("amount").oninput = updateQuote;
$("slippage").oninput = updateQuote;

/** What the trade form would send now: { kind, a, b, text } or { error }. */
function plan() {
  const { curve, config: c } = open;
  const buy = side === "buy";
  const poolMode = curve.state === 2;
  const exactIn = mode === "in" || poolMode;
  // Exact in: buys pay quote, sells give tokens. Exact out: buys get tokens, sells get quote.
  const inQuote = buy === exactIn;
  $("amount-label").textContent = exactIn ? (buy ? `Pay (${c.quote.symbol})` : `Sell (${open.symbol})`) : (buy ? `Get (${open.symbol})` : `Get (${c.quote.symbol})`);
  $("trade").textContent = `${buy ? "Buy" : "Sell"}${poolMode ? " in the pool" : ""}`;
  const amount = parseAmount($("amount").value, inQuote ? c.quote.decimals : c.tokenDecimals);
  const slip = Number($("slippage").value);
  if (!amount || !(slip >= 0 && slip < 50)) return null;
  const keep = BigInt(Math.round((1 - slip / 100) * 10_000));
  const extra = BigInt(Math.round((1 + slip / 100) * 10_000));
  if (poolMode) {
    const q = v3.quoteSwap(pool, buy ? 0 : 1, amount);
    if (q.error) return { error: v3.ERRORS[q.error] };
    const min = (q.out * keep) / 10_000n;
    return { pool: true, side: buy ? 0 : 1, amount, min, text: `≈ ${buy ? `${tokenText(c, q.out)} ${open.symbol}` : quoteText(c, q.out)} (at least ${buy ? tokenText(c, min) : quoteText(c, min)}); pool fee ${pct(pool.feeBps)}` };
  }
  // Quote at the next slot, the earliest the trade can land.
  const at = slot + 1n;
  const ref = REF && !REF.equals(wallet?.publicKey ?? v3.PROGRAM_ID);
  let kind, a, b;
  if (buy && exactIn) { kind = v3.KIND.buyExactIn; a = amount; b = 0n; }
  else if (buy) { kind = v3.KIND.buyExactOut; a = amount; b = 0n; }
  else if (exactIn) { kind = v3.KIND.sellExactIn; a = amount; b = 0n; }
  else { kind = v3.KIND.sellExactOut; a = amount; b = open.baseBal; }
  const q = v3.quoteTrade(c, curve, kind, a, kind === v3.KIND.buyExactOut ? 1n << 62n : b, at, ref);
  if (q.error) return { error: v3.ERRORS[q.error] };
  if (kind === v3.KIND.buyExactIn) b = (q.tokens * keep) / 10_000n;
  if (kind === v3.KIND.buyExactOut) b = (q.pays * extra) / 10_000n;
  if (kind === v3.KIND.sellExactIn) b = (q.gets * keep) / 10_000n;
  if (kind === v3.KIND.sellExactOut) b = (q.tokens * extra) / 10_000n;
  const fee = `fee ${quoteText(c, q.fee)} (${pct(q.rate)})${ref ? `, ${quoteText(c, q.referral)} of it to your referrer` : ""}`;
  const text = buy
    ? `${tokenText(c, q.tokens)} ${open.symbol} for ${quoteText(c, q.pays)}; ${fee}${q.newSold === c.saleAmount ? "; this buy sells out the curve" : ""}`
    : `${tokenText(c, q.tokens)} ${open.symbol} for ${quoteText(c, q.gets)}; ${fee}`;
  return { kind, a, b, ref, text };
}

function updateQuote() {
  if (!open || open.baseBal === undefined) return;
  let p = null;
  try { p = plan(); } catch { p = null; }
  $("quote").textContent = p ? (p.error ? `✗ ${p.error}` : p.text) : "\u00a0";
  $("trade").disabled = !wallet || !p || !!p.error || open.curve.state === 1;
}

// Shows a launch again after an action, if the dialog still shows it
// (it may have been closed, or switched, while the transaction ran).
async function reshow(o) {
  if (open === o) await showDetail(o.curve.address);
}

$("trade").onclick = async () => {
  const p = plan();
  const o = open;
  if (!o) return;
  if (!p || p.error || !wallet) return;
  const { config: c, keys } = o;
  const me = wallet.publicKey;
  let tx;
  if (p.pool) {
    tx = v3.swapTx(keys.mint, c.quoteMint, me, p.side, p.amount, p.min);
  } else {
    let referrer = null;
    if (p.ref && (await conn.getAccountInfo(v3.ata(REF, c.quoteMint)))) referrer = v3.ata(REF, c.quoteMint);
    tx = v3.tradeTx(keys, c.quoteMint, me, p.kind, p.a, p.b, referrer);
  }
  if (await send(tx, `${side === "buy" ? "Buy" : "Sell"} ${o.name}`)) await reshow(o);
};

$("graduate").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.graduateTx(o.keys, o.config, wallet.publicKey), `Graduate ${o.name}`)) {
    await loadLaunches();
    await reshow(o);
  }
};

const claim = (platform) => async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.claimTx(o.keys, o.config.quoteMint, wallet.publicKey, platform), platform ? "Claim platform fees" : "Claim creator rewards")) {
    await reshow(o);
  }
};
$("claim-creator").onclick = claim(false);
$("claim-platform").onclick = claim(true);
$("claim-vest").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.vestTx(o.keys, wallet.publicKey), "Claim vested tokens")) await reshow(o);
};
$("claim-lp").onclick = async () => {
  const o = open;
  if (!o) return;
  for (const pos of o.lpClaims) {
    await send(v3.poolClaimTx(o.keys.mint, o.config.quoteMint, pos, wallet.publicKey), "Claim liquidity fees");
  }
  await reshow(o);
};
$("lp-add").onclick = async () => {
  const o = open;
  if (!o) return;
  const c = o.config;
  const q = parseAmount($("lp-quote").value, c.quote.decimals);
  if (!q) return toast("How much quote to add?", null, true);
  // Base in proportion, rounded up, with 1% room; the program takes only what the shares need.
  const base = (q * pool.base * 101n) / (pool.quote * 100n) + 1n;
  if (await send(v3.addLiquidityTx(o.keys.mint, c.quoteMint, wallet.publicKey, q, base, 1n), "Add liquidity")) await reshow(o);
};
$("lp-remove").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.removeLiquidityTx(o.keys.mint, o.config.quoteMint, wallet.publicKey, o.myShares, 0n, 0n), "Remove liquidity")) {
    await reshow(o);
  }
};

// ------------------------------------------------------------------- start

await loadConfigs();
await loadLaunches();
const link = params.get("curve");
if (link) await showDetail(new PublicKey(link));
setInterval(async () => {
  slot = BigInt(await conn.getSlot().catch(() => Number(slot)));
  const o = open;
  if (o && o.curve.state === 0) {
    $("d-fee").textContent = pct(v3.rate(o.config, o.curve, slot));
    updateQuote();
  }
}, 4_000);
