"use strict";
// Branches: allocation strategies replayed on daily candles (hypertrade's /branches, folded into the desk). The replay
// and the projection run on the server; this page edits the config and draws what comes back. Uses app.js's helpers.

let BL = null; // the list
let BE = null; // the branch open in the editor: { id?, name, config }
let brAt = 0;

const REBAL = { none: "never rebalanced", weekly: "weekly", monthly: "monthly", threshold5pct: "5-point band" };
const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);
const yearAgo = () => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
};
const freshBranch = () => ({ name: "", config: { startDate: yearAgo(), initialCapitalUsd: 10000, allocations: [{ coin: "BTC", weightPct: 50 }, { coin: "USDC", weightPct: 50 }], rebalance: "monthly" } });

function allocSummary(c) {
  const legs = c.allocations.map((a) => `${fmt(a.weightPct, 1)}% ${a.coin}${a.side === "short" ? " short" : ""}${(a.leverage || 1) > 1 ? " " + fmt(a.leverage, 1) + "x" : ""}`).join(" / ");
  return (legs || "nothing held") + (c.dca?.length ? " + DCA" : "");
}

// ---------- list ----------

async function loadBranches(force) {
  if (!force && BL && Date.now() - brAt < 60_000) return;
  brAt = Date.now();
  try {
    BL = await api("/api/branches");
    renderBranchList();
  } catch (e) {
    $("br-list").innerHTML = `<p class="empty">${esc(e.message)}</p>`;
  }
}

function renderBranchList() {
  $("br-list").innerHTML = BL.length
    ? BL.slice()
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .map(
          (b) => `<div class="branch" data-id="${b.id}" tabindex="0" role="button">
        <div class="hd"><b>${esc(b.name)}</b><span class="muted small">${esc(allocSummary(b.config))} · ${REBAL[b.config.rebalance] || b.config.rebalance} · from ${esc(b.config.startDate)} with ${usd(b.config.initialCapitalUsd)}</span></div>
        ${b.config.description ? `<div class="muted small">${esc(b.config.description)}</div>` : ""}
      </div>`,
        )
        .join("")
    : `<p class="empty">No branches yet. Start one with New branch.</p>`;
}

const openFromList = (e) => {
  const row = e.target.closest(".branch");
  if (row && (e.type === "click" || e.key === "Enter")) openBranch(row.dataset.id);
};
$("br-list").addEventListener("click", openFromList);
$("br-list").addEventListener("keydown", openFromList);
$("br-new").onclick = () => {
  BE = freshBranch();
  renderEditor();
  renderResult(null);
};
$("be-close").onclick = () => {
  BE = null;
  $("br-edit").hidden = true;
  $("br-result").hidden = true;
};

async function openBranch(id) {
  $("be-state").textContent = "";
  try {
    const b = await api("/api/branches/" + id);
    BE = { id: b.id, name: b.name, config: b.config };
    renderEditor();
    renderResult(b.result);
    $("br-edit").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    $("br-list").insertAdjacentHTML("afterbegin", `<p class="neg small">${esc(e.message)}</p>`);
  }
}

// ---------- editor ----------

const allocRow = (a = {}) => `<div class="r" data-row="alloc">
  <input data-k="coin" placeholder="Coin" value="${esc(a.coin || "")}" autocomplete="off" aria-label="Coin">
  <input data-k="weightPct" inputmode="decimal" placeholder="Weight %" value="${a.weightPct ?? ""}" aria-label="Weight %">
  <select data-k="side" aria-label="Side"><option value="long">Long</option><option value="short"${a.side === "short" ? " selected" : ""}>Short</option></select>
  <input data-k="leverage" inputmode="decimal" placeholder="1x" value="${(a.leverage || 1) > 1 ? a.leverage : ""}" aria-label="Leverage">
  <button class="ghost" data-del type="button" aria-label="Remove">×</button></div>`;
const dcaRow = (d = {}) => `<div class="r" data-row="dca">
  <input data-k="coin" placeholder="Coin" value="${esc(d.coin || "")}" autocomplete="off" aria-label="Coin">
  <input data-k="amountUsd" inputmode="decimal" placeholder="$ each time" value="${d.amountUsd ?? ""}" aria-label="Amount in USD">
  <select data-k="every" aria-label="Every"><option value="weekly">Weekly</option><option value="monthly"${d.every === "monthly" ? " selected" : ""}>Monthly</option></select>
  <span></span><button class="ghost" data-del type="button" aria-label="Remove">×</button></div>`;
const assumeRow = (a = {}) => `<div class="r" data-row="assume">
  <input data-k="coin" placeholder="Coin" value="${esc(a.coin || "")}" autocomplete="off" aria-label="Coin">
  <input data-k="annualReturnPct" inputmode="decimal" placeholder="Return %/yr" value="${a.annualReturnPct ?? ""}" aria-label="Annual return %">
  <input data-k="annualVolPct" inputmode="decimal" placeholder="Volatility %/yr" value="${a.annualVolPct ?? ""}" aria-label="Annual volatility %">
  <span></span><button class="ghost" data-del type="button" aria-label="Remove">×</button></div>`;

function renderEditor() {
  const c = BE.config;
  $("br-edit").hidden = false;
  $("be-h").textContent = BE.id ? BE.name : "New branch";
  $("be-name").value = BE.name;
  $("be-desc").value = c.description || "";
  $("be-start").value = c.startDate.slice(0, 10);
  $("be-capital").value = c.initialCapitalUsd;
  $("be-rebalance").value = c.rebalance;
  $("be-allocs").innerHTML = c.allocations.map(allocRow).join("");
  $("be-dca").innerHTML = (c.dca || []).map(dcaRow).join("");
  $("be-scn").checked = !!c.scenario;
  $("be-scn-box").hidden = !c.scenario;
  $("be-horizon").value = c.scenario?.horizonDays ?? 180;
  $("be-paths").value = c.scenario?.paths ?? 200;
  $("be-assume").innerHTML = (c.scenario?.assumptions || []).map(assumeRow).join("");
  $("be-del").hidden = !BE.id;
  $("be-state").textContent = "";
  weightSum();
  perpHint();
}

function weightSum() {
  const total = [...$("be-allocs").querySelectorAll('[data-k="weightPct"]')].reduce((t, i) => t + (parseNum(i.value) || 0), 0);
  $("be-sum").textContent = `${fmt(total, 2)}% of capital${Math.abs(total - 100) > 0.01 ? " (anything short of 100% sits idle at $0, over 100% is not financed)" : ""}`;
}

/** A number from the page's own field, Spanish decimals included (matches the journal's parseNum loosely). */
function parseNum(v) {
  const s = String(v ?? "").trim().replace(/\s/g, "");
  if (!s) return NaN;
  return Number(/,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, ""));
}

function readRows(box) {
  return [...$(box).querySelectorAll(".r")].map((r) => Object.fromEntries([...r.querySelectorAll("[data-k]")].map((i) => [i.dataset.k, i.value.trim()])));
}

/** The editor's fields as a config the server checks. Blank rows are dropped; anything else wrong is the server's to name. */
function readEditor() {
  const n = (v) => (v === "" ? undefined : parseNum(v));
  const config = {
    startDate: $("be-start").value,
    initialCapitalUsd: n($("be-capital").value),
    rebalance: $("be-rebalance").value,
    allocations: readRows("be-allocs")
      .filter((a) => a.coin || a.weightPct)
      .map((a) => {
        const out = { coin: a.coin, weightPct: n(a.weightPct) };
        if (a.side === "short") out.side = "short";
        const lev = n(a.leverage);
        if (lev != null && lev !== 1) out.leverage = lev;
        return out;
      }),
  };
  const desc = $("be-desc").value.trim();
  if (desc) config.description = desc;
  const dca = readRows("be-dca")
    .filter((d) => d.coin || d.amountUsd)
    .map((d) => ({ coin: d.coin, amountUsd: n(d.amountUsd), every: d.every }));
  if (dca.length) config.dca = dca;
  if ($("be-scn").checked)
    config.scenario = {
      horizonDays: n($("be-horizon").value),
      paths: n($("be-paths").value),
      assumptions: readRows("be-assume")
        .filter((a) => a.coin)
        .map((a) => ({ coin: a.coin.toUpperCase(), annualReturnPct: n(a.annualReturnPct) ?? 0, annualVolPct: n(a.annualVolPct) ?? 0 })),
    };
  return { name: $("be-name").value.trim(), config };
}

for (const [btn, box, row] of [["be-add-alloc", "be-allocs", allocRow], ["be-add-dca", "be-dca", dcaRow], ["be-add-assume", "be-assume", assumeRow]])
  $(btn).onclick = () => {
    $(box).insertAdjacentHTML("beforeend", row());
    $(box).lastElementChild.querySelector("input").focus();
  };
$("br-edit").addEventListener("click", (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    del.closest(".r").remove();
    weightSum();
  }
});
$("be-allocs").addEventListener("input", weightSum);
$("be-allocs").addEventListener("change", perpHint);
$("be-allocs").addEventListener("input", perpHint);

/** The projection only models unlevered long-only branches; say so in the editor before the run does. */
function perpHint() {
  const perp = readRows("be-allocs").some((a) => a.side === "short" || parseNum(a.leverage) > 1);
  $("be-scn-perp").hidden = !(perp && $("be-scn").checked);
}
$("be-scn").onchange = () => {
  $("be-scn-box").hidden = !$("be-scn").checked;
  perpHint();
  if ($("be-scn").checked && !$("be-assume").children.length)
    for (const a of readRows("be-allocs")) if (a.coin && !/^USD[CT]$/i.test(a.coin)) $("be-assume").insertAdjacentHTML("beforeend", assumeRow({ coin: a.coin.toUpperCase() }));
};

async function saveBranch() {
  const body = readEditor();
  if (!body.name) throw new Error("Give the branch a name");
  const b = BE.id ? await api("/api/branches/" + BE.id, { method: "PUT", body: JSON.stringify(body) }) : await api("/api/branches", { method: "POST", body: JSON.stringify(body) });
  const changed = JSON.stringify(b.config) !== JSON.stringify(BE.config);
  BE = { id: b.id, name: b.name, config: b.config };
  $("be-h").textContent = b.name;
  $("be-del").hidden = false;
  loadBranches(true);
  return changed;
}

$("be-save").onclick = async () => {
  $("be-state").textContent = "Saving…";
  try {
    if (await saveBranch()) renderResult(null);
    $("be-state").textContent = "Saved.";
  } catch (e) {
    $("be-state").textContent = e.message;
  }
};

$("be-run").onclick = async () => {
  $("be-run").disabled = true;
  $("be-state").textContent = "Saving…";
  try {
    await saveBranch();
    $("be-state").textContent = "Fetching daily candles and replaying…";
    renderResult(await api(`/api/branches/${BE.id}/run`, { method: "POST", body: "{}" }));
    $("be-state").textContent = "";
    $("br-result").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    $("be-state").textContent = e.message;
  } finally {
    $("be-run").disabled = false;
  }
};

$("be-del").onclick = async () => {
  if (!BE?.id || !confirm(`Delete ${BE.name}?`)) return;
  try {
    await api("/api/branches/" + BE.id, { method: "DELETE" });
    $("be-close").onclick();
    loadBranches(true);
  } catch (e) {
    $("be-state").textContent = e.message;
  }
};

// ---------- result ----------

function renderResult(run) {
  const box = $("br-result");
  if (!run?.result?.equity?.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const r = run.result;
  const s = r.stats;
  const cap = BE.config.initialCapitalUsd;
  const first = r.equity[0];
  const last = r.equity.at(-1);
  const days = Math.round((last.ts - first.ts) / 86_400_000);
  const ret = (s.finalValue / cap - 1) * 100;
  const btc = r.benchmarks.btc.at(-1)?.value;
  $("br-when").textContent = "run " + ago(run.computed_at);
  $("br-line").textContent =
    `${usd(cap)} on ${dayOf(first.ts)} became ${usd(s.finalValue)} by ${dayOf(last.ts)} (${pct(ret)} over ${days} days). Deepest fall from a peak: ${fmt(s.maxDrawdownPct, 1)}%.` +
    (btc != null ? ` Holding BTC over the same days ended at ${usd(btc)}: the branch ended ${Math.abs(s.vsBtcPct) < 0.05 ? "level with" : fmt(Math.abs(s.vsBtcPct), 1) + "% " + (s.vsBtcPct > 0 ? "above" : "below")} that.` : "");
  const tile = (v, l, cls = "") => `<div><b class="${cls}">${v}</b><span>${l}</span></div>`;
  const sign = (x) => (x >= 0 ? "pos" : "neg");
  const mc = r.montecarlo;
  $("br-stats").innerHTML =
    tile(usd(s.finalValue), "final value") +
    tile(pct(s.cagrPct), "a year (CAGR)", sign(s.cagrPct)) +
    tile("−" + fmt(s.maxDrawdownPct, 1) + "%", "deepest fall", s.maxDrawdownPct >= 20 ? "neg" : "") +
    tile(pct(s.vsBtcPct), "vs holding BTC", sign(s.vsBtcPct)) +
    tile(pct(s.vsUsdcPct), "vs holding USDC", sign(s.vsUsdcPct)) +
    (mc ? tile(`${usd(mc.p10.at(-1).value)}–${usd(mc.p90.at(-1).value)}`, `in ${mc.median.length - 1} days, 10th–90th pct (median ${usd(mc.median.at(-1).value)})`) : "");
  $("br-fan-key").hidden = !mc;
  $("br-equity").innerHTML = lineChart(
    [
      { pts: r.benchmarks.usdc, cls: "s-usdc" },
      { pts: r.benchmarks.btc, cls: "s-btc" },
      { pts: r.equity, cls: "s-branch" },
      ...(mc ? [{ pts: mc.median, cls: "s-med" }] : []),
    ],
    { fan: mc ? { lo: mc.p10, hi: mc.p90 } : null, money: true },
  );
  let peak = -Infinity;
  const dd = r.equity.map((p) => ((peak = Math.max(peak, p.value)), { ts: p.ts, value: peak > 0 ? ((p.value - peak) / peak) * 100 : 0 }));
  $("br-dd").innerHTML = lineChart([{ pts: dd, cls: "s-dd", area: true }], { h: 120, zeroTop: true });
  $("br-warn").innerHTML = (r.warnings || []).map((w) => `<p class="neg small">${esc(w)}</p>`).join("");
  $("br-notes").textContent = run.notes?.length ? "History below Hyperliquid's listing: " + run.notes.join("; ") + "." : "";
}

/** A small SVG line chart: several series on one time axis, an optional p10–p90 band, value labels on the right. */
function lineChart(series, { fan = null, money = false, h = 240, zeroTop = false } = {}) {
  const W = 800, H = h, L = 4, R = 64, T = 8, B = 20;
  const all = series.flatMap((s) => s.pts).concat(fan ? fan.lo.concat(fan.hi) : []);
  if (!all.length) return "";
  const t0 = Math.min(...all.map((p) => p.ts)), t1 = Math.max(...all.map((p) => p.ts));
  let v0 = Math.min(...all.map((p) => p.value)), v1 = Math.max(...all.map((p) => p.value));
  if (zeroTop) v1 = 0;
  if (v1 === v0) (v0 -= 1), (v1 += 1);
  const x = (ts) => L + ((ts - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - v0) / (v1 - v0)) * (H - T - B);
  const path = (pts) => pts.map((p, i) => (i ? "L" : "M") + x(p.ts).toFixed(1) + " " + y(p.value).toFixed(1)).join("");
  const label = (v) => (money ? (Math.abs(v) >= 1e6 ? "$" + fmt(v / 1e6, 1) + "M" : Math.abs(v) >= 1e4 ? "$" + fmt(v / 1e3, 0) + "K" : usd(v)) : fmt(v, 0) + "%");
  const ticks = [0, 0.5, 1].map((f) => v0 + f * (v1 - v0));
  const grid = ticks.map((v) => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${W - R + 6}" y="${y(v) + 4}">${label(v)}</text>`).join("");
  const dates = [t0, t1].map((t, i) => `<text x="${i ? W - R : L}" y="${H - 4}" text-anchor="${i ? "end" : "start"}">${dayOf(t)}</text>`).join("");
  const band = fan ? `<path class="s-fan" d="${path(fan.hi)}${fan.lo.slice().reverse().map((p) => "L" + x(p.ts).toFixed(1) + " " + y(p.value).toFixed(1)).join("")}Z"/>` : "";
  const lines = series
    .map((s) => (s.area ? `<path class="${s.cls}" d="${path(s.pts)}L${x(s.pts.at(-1).ts)} ${y(0)}L${x(s.pts[0].ts)} ${y(0)}Z"/>` : `<path class="${s.cls}" d="${path(s.pts)}"/>`))
    .join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Chart">${grid}${band}${lines}${dates}</svg>`;
}

if (tab === "branches") loadBranches();
