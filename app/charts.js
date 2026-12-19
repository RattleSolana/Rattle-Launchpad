// SVG charts for the v3 page: the price curve a config defines, and the
// trades a launch has had. Plain SVG, no libraries; numbers in, nodes out.
// Every label is set as text, never as HTML.

const NS = "http://www.w3.org/2000/svg";
const COLORS = { line: "#7ee0a8", fill: "rgba(126,224,168,.16)", grid: "#262b33", text: "#8b93a1", sell: "#ff8a7a", mark: "#e8eaed" };

function el(name, attrs = {}, text) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A short number: 1.23k, 4.5M, 0.000123. */
export function compact(x) {
  if (!Number.isFinite(x)) return "–";
  const a = Math.abs(x);
  if (a === 0) return "0";
  if (a >= 1e15) return x.toExponential(2).replace("e+", "e");
  if (a >= 1e12) return `${(x / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${(x / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(x / 1e3).toFixed(2)}k`;
  if (a >= 1) return x.toFixed(2);
  if (a >= 0.001) return x.toPrecision(3);
  // 0.00000593 → 0.0₅593: the zeros after the point counted in a subscript.
  let zeros = Math.floor(-Math.log10(a));
  let n = Math.round(a * 10 ** (zeros + 3));
  if (n >= 1000) { zeros -= 1; n = 100; }
  if (zeros < 3) return x.toPrecision(3);
  const digits = String(n).replace(/0+$/, "");
  const sub = String(zeros).split("").map((d) => "₀₁₂₃₄₅₆₇₈₉"[d]).join("");
  return `${x < 0 ? "-" : ""}0.0${sub}${digits}`;
}

/**
 * Draws price against supply sold. `points` are [fraction sold 0..1, price];
 * `marks` are fractions where segments end; `sold` (0..1 or null) fills the
 * part already sold; `label` names the price unit. Uses a log scale when the
 * price spans more than 30x, so early segments don't flatten into the axis.
 * Hovering shows the price at that point.
 */
export function drawCurve(svg, { points, marks = [], sold = null, unit = "", end = "", start = "0% sold", tip: tipText = null }) {
  const W = svg.viewBox.baseVal.width, H = svg.viewBox.baseVal.height;
  const L = 58, R = 12, T = 14, B = 26;
  const prices = points.map((p) => p[1]).filter((p) => p > 0);
  const lo = Math.min(...prices), hi = Math.max(...prices);
  const log = hi / lo > 30;
  const f = (p) => (log ? Math.log10(Math.max(p, lo)) : p);
  const [y0, y1] = log ? [Math.log10(lo), Math.log10(hi)] : [0, hi];
  const X = (s) => L + s * (W - L - R);
  const Y = (p) => H - B - ((f(p) - y0) / (y1 - y0 || 1)) * (H - T - B);
  svg.textContent = "";

  // Grid and price labels: four lines.
  for (let i = 0; i <= 3; i++) {
    const v = y0 + ((y1 - y0) * i) / 3;
    const p = log ? 10 ** v : v;
    const y = H - B - (i / 3) * (H - T - B);
    svg.append(el("line", { x1: L, x2: W - R, y1: y, y2: y, stroke: COLORS.grid }));
    svg.append(el("text", { x: L - 6, y: y + 4, "text-anchor": "end", "font-size": 11, fill: COLORS.text }, compact(p)));
  }
  svg.append(el("text", { x: L, y: H - 8, "font-size": 11, fill: COLORS.text }, start));
  svg.append(el("text", { x: W - R, y: H - 8, "font-size": 11, fill: COLORS.text, "text-anchor": "end" }, end || "100% sold"));
  if (unit) svg.append(el("text", { x: L, y: T - 2, "font-size": 11, fill: COLORS.text }, `${unit}${log ? " · log scale" : ""}`));

  for (const m of marks) {
    svg.append(el("line", { x1: X(m), x2: X(m), y1: T, y2: H - B, stroke: COLORS.grid, "stroke-dasharray": "3 4" }));
  }
  const d = points.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(" ");
  if (sold !== null && sold > 0) {
    const upTo = points.filter((p) => p[0] <= sold);
    if (upTo.length > 1) {
      const last = upTo[upTo.length - 1];
      const fill = `${upTo.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(" ")} L${X(last[0])},${H - B} L${X(0)},${H - B} Z`;
      svg.append(el("path", { d: fill, fill: COLORS.fill }));
      svg.append(el("circle", { cx: X(last[0]), cy: Y(last[1]), r: 4, fill: COLORS.line }));
    }
  }
  svg.append(el("path", { d, fill: "none", stroke: COLORS.line, "stroke-width": 2 }));
  // Graduation: the end of the curve.
  const g = points[points.length - 1];
  svg.append(el("circle", { cx: X(g[0]), cy: Y(g[1]), r: 4, fill: "none", stroke: COLORS.mark, "stroke-width": 1.5 }));

  // Hover readout.
  const cross = el("line", { y1: T, y2: H - B, stroke: COLORS.text, "stroke-dasharray": "2 3", visibility: "hidden" });
  const tip = el("text", { y: T + 12, "font-size": 12, fill: COLORS.mark, visibility: "hidden" });
  svg.append(cross, tip);
  svg.onmousemove = (e) => {
    const r = svg.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    const s = Math.min(1, Math.max(0, (x - L) / (W - L - R)));
    const p = points.reduce((a, b) => (Math.abs(b[0] - s) < Math.abs(a[0] - s) ? b : a));
    cross.setAttribute("x1", X(p[0])); cross.setAttribute("x2", X(p[0]));
    tip.textContent = tipText ? tipText(p) : `${(p[0] * 100).toFixed(1)}% sold · ${compact(p[1])} ${unit}`;
    const right = X(p[0]) > W * 0.6;
    tip.setAttribute("x", X(p[0]) + (right ? -6 : 6));
    tip.setAttribute("text-anchor", right ? "end" : "start");
    cross.setAttribute("visibility", "visible"); tip.setAttribute("visibility", "visible");
  };
  svg.onmouseleave = () => { cross.setAttribute("visibility", "hidden"); tip.setAttribute("visibility", "hidden"); };
}

/**
 * Draws trades over time: `trades` are { time (seconds), price, volume,
 * buy }. A line through the prices, a dot per trade (green buys, red sells),
 * and volume bars along the bottom.
 */
export function drawTrades(svg, trades, { unit = "" } = {}) {
  const W = svg.viewBox.baseVal.width, H = svg.viewBox.baseVal.height;
  const L = 58, R = 12, T = 14, B = 26, V = 28;
  svg.textContent = "";
  if (!trades.length) {
    svg.append(el("text", { x: W / 2, y: H / 2, "text-anchor": "middle", "font-size": 13, fill: COLORS.text }, "No trades yet"));
    return;
  }
  const t0 = Math.min(...trades.map((t) => t.time)), t1 = Math.max(...trades.map((t) => t.time));
  const p0 = Math.min(...trades.map((t) => t.price)), p1 = Math.max(...trades.map((t) => t.price));
  const vmax = Math.max(...trades.map((t) => t.volume)) || 1;
  const pad = (p1 - p0) * 0.1 || p1 * 0.1 || 1;
  const X = (t) => L + (t1 === t0 ? 0.5 : (t - t0) / (t1 - t0)) * (W - L - R);
  const Y = (p) => H - B - V - ((p - (p0 - pad)) / (p1 - p0 + 2 * pad)) * (H - T - B - V);
  for (let i = 0; i <= 2; i++) {
    const p = p0 - pad + ((p1 - p0 + 2 * pad) * i) / 2;
    const y = Y(p);
    svg.append(el("line", { x1: L, x2: W - R, y1: y, y2: y, stroke: COLORS.grid }));
    svg.append(el("text", { x: L - 6, y: y + 4, "text-anchor": "end", "font-size": 11, fill: COLORS.text }, compact(p)));
  }
  for (const t of trades) {
    const h = (t.volume / vmax) * (V - 4);
    svg.append(el("rect", { x: X(t.time) - 2, y: H - B - h, width: 4, height: h, fill: t.buy ? COLORS.line : COLORS.sell, opacity: 0.5 }));
  }
  const sorted = [...trades].sort((a, b) => a.time - b.time);
  svg.append(el("path", { d: sorted.map((t, i) => `${i ? "L" : "M"}${X(t.time).toFixed(1)},${Y(t.price).toFixed(1)}`).join(" "), fill: "none", stroke: COLORS.text, "stroke-width": 1 }));
  for (const t of sorted) {
    const dot = el("circle", { cx: X(t.time), cy: Y(t.price), r: 3.5, fill: t.buy ? COLORS.line : COLORS.sell });
    dot.append(el("title", {}, `${t.buy ? "Buy" : "Sell"} at ${compact(t.price)} ${unit}`));
    svg.append(dot);
  }
  const when = (s) => new Date(s * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  svg.append(el("text", { x: L, y: H - 8, "font-size": 11, fill: COLORS.text }, when(t0)));
  svg.append(el("text", { x: W - R, y: H - 8, "font-size": 11, fill: COLORS.text, "text-anchor": "end" }, when(t1)));
  if (unit) svg.append(el("text", { x: L, y: T - 2, "font-size": 11, fill: COLORS.text }, `${unit} · ${trades.length} trade${trades.length === 1 ? "" : "s"}`));
}
