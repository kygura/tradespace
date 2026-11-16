"use strict";
// Trading Desk: the tabs, the Today view (the scan's last runs, read once when the tab opens) and the Accounts view
// (where each account stands, the capital plan and the regime pace). Uses the helpers and state from app.js.

// ---------- tabs ----------

const TABS = ["today", "journal", "accounts", "branches"];
let tab = "today";
try {
  const saved = localStorage.getItem("desk-tab");
  if (TABS.includes(saved)) tab = saved;
} catch {}

function showTab(t) {
  tab = t;
  for (const x of TABS) {
    $("p-" + x).hidden = x !== t;
    $("tab-" + x).setAttribute("aria-selected", String(x === t));
  }
  try {
    localStorage.setItem("desk-tab", t);
  } catch {}
  if (t === "today" && Date.now() - todayAt > 5 * 60_000) loadToday();
  if (t === "branches" && typeof loadBranches === "function") loadBranches(); // branches.js, loaded after this file
}
document.querySelector(".tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (b) showTab(b.dataset.tab);
});

// ---------- Today ----------

let T = null;
let todayAt = 0;

async function loadToday() {
  todayAt = Date.now();
  $("td-refresh").disabled = true;
  try {
    T = await api("/api/today");
    renderToday();
    fillDeskSettings();
    renderDesk();
  } catch (e) {
    $("td-ideas").innerHTML = `<p class="empty">${esc(e.message)}</p>`;
  } finally {
    $("td-refresh").disabled = false;
  }
}
$("td-refresh").onclick = loadToday;

const MODE = { dry_run: ["dry run", "soft"], live: ["live", "go"], killed: ["paused", "block"] };
const LABEL = { range: "Range", trend_up: "Uptrend", trend_down: "Downtrend", capitulation: "Capitulation", bottoming: "Bottoming", unclear: "No clear structure" };

function renderRegime(r) {
  const box = $("td-regime");
  if (!r) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const cr = r.changeRisk || {};
  const st = r.stance || {};
  box.innerHTML = `<div class="hdrow"><h2>${esc(LABEL[r.label] || r.label)}${r.label === "range" && r.zone ? ", " + esc(r.zone) + " part" : ""}</h2><span class="muted small">${r.asOf ? "as of " + when(r.asOf) : ""}</span></div>
    ${st.text ? `<p>${esc(st.text)}</p>` : `<p>${esc(r.headline || "")}</p>`}
    ${r.prop ? `<p class="small muted">${esc(r.prop)}</p>` : ""}
    <div class="reg-row">
      ${st.riskScale != null ? `<span>Risk ×${fmt(st.riskScale)}</span>` : ""}
      ${st.maxLeverage != null ? `<span>Propr up to ${fmt(st.maxLeverage, 0)}x</span>` : ""}
      ${cr.band ? `<span>Change risk ${esc(cr.band)}${cr.lean && cr.lean !== "none" ? ", leaning " + esc(cr.lean) : ""}</span>` : ""}
    </div>`;
}

/** Ideas from the last 24 hours of runs, newest first, one per coin, side and setup. */
function todayIdeas(runs) {
  const newest = runs[0] ? Date.parse(runs[0].generated_at) : 0;
  const seen = new Set();
  const out = [];
  for (const run of runs) {
    if (newest - Date.parse(run.generated_at) > 24 * 3600_000) break;
    const ex = run.report?.execution;
    for (const i of run.report?.ideas || []) {
      const k = i.coin + "|" + i.side + "|" + i.setup;
      if (seen.has(k)) continue;
      seen.add(k);
      const match = (d) => d.coin === i.coin && d.side === i.side && d.setup === i.setup;
      out.push({ idea: i, at: run.generated_at, preview: (ex?.previews || []).find(match), decision: (ex?.decisions || []).find(match), mode: ex?.mode });
    }
  }
  return out;
}

function ladderLine(p) {
  if (!p) return "";
  const rungs = p.rungs || [];
  const from = rungs[0]?.px;
  const to = rungs[rungs.length - 1]?.px;
  return `${rungs.length} order${rungs.length === 1 ? "" : "s"}${rungs.length > 1 ? " from " + px(from) + " to " + px(to) : ""}${p.avgEntry ? ", average " + px(p.avgEntry) : ""}${p.rrAvg ? ", R:R " + fmt(p.rrAvg) : ""} · Propr ${fmt(p.proprLeverage ?? p.leverage, 1)}x · ${usd(p.riskUsd)} at risk (${fmt(p.riskPct)}%)`;
}

function ideaCard(x, n) {
  const i = x.idea;
  const reg = i.regime;
  const d = x.decision;
  const p = x.preview;
  let status = "";
  if (d && (d.status === "placed" || d.status === "would_place")) status = `<span class="pill go">${d.status === "placed" ? "placed on Propr" : "the auto-trader would place it"}</span>`;
  else if (p?.auto) status = `<span class="pill go">auto-trader would take it</span>`;
  else if (p && p.reasons?.length) status = `<span class="pill soft" title="${esc(p.reasons.join(" · "))}">auto-trader skips it</span>`;
  const why = !p?.auto && p?.reasons?.length ? `<p class="small muted">Auto-trader: ${p.reasons.map(esc).join(" · ")}</p>` : "";
  return `<div class="idea">
    <div class="hd"><b>${esc(i.coin)} ${i.side}</b><span class="tag">${esc(String(i.setup).replace(/_/g, " "))}</span>${status}<span class="muted small">${ago(x.at)}</span></div>
    <p class="lv">Entry ${px(i.entry)} · stop ${px(i.stop)} · target ${px(i.target)} · <b>R:R ${fmt(i.rr)}</b></p>
    ${i.thesis ? `<p class="small">${esc(i.thesis)}</p>` : ""}
    ${reg?.note ? `<p class="small muted">${esc(reg.note)}</p>` : ""}
    ${p?.plan ? `<p class="ladder">${ladderLine(p.plan)}</p>` : ""}
    ${why}
    <div class="row"><button class="ghost slim" data-gate="${n}">Gate it</button></div>
  </div>`;
}

let ideas = [];
function renderToday() {
  const runs = T?.runs || [];
  const latest = runs[0];
  renderRegime(latest?.report?.regime);
  const ex = latest?.report?.execution;
  const m = MODE[ex?.mode || latest?.mode];
  $("td-mode").hidden = !m;
  if (m) {
    $("td-mode").className = "pill " + m[1];
    $("td-mode").textContent = "auto-trader " + m[0];
    $("td-mode").title = ex?.modeReason || "";
  }
  if (!latest) {
    $("td-lede").textContent = "";
    $("td-ideas").innerHTML =
      T?.source === "redis" || T?.source === "feed"
        ? `<p class="empty">No scan has reached the desk yet. In perp-radar's GitHub settings, add the repository variable <code>KV_REST_API_URL</code> and the secret <code>KV_REST_API_TOKEN</code> (the same values Vercel's Upstash Redis shows). The next scan fills this.</p>`
        : `<p class="empty">No scan yet on this machine: run <code>bun run scan</code>.</p>`;
    return;
  }
  ideas = todayIdeas(runs);
  $("td-lede").textContent = `Last scan ${ago(latest.generated_at)} (${when(latest.generated_at)}). ${ideas.length ? ideas.length + " idea" + (ideas.length === 1 ? "" : "s") + " in the last 24 hours." : "No idea cleared the filters in the last 24 hours."}${ex?.halted ? " Auto-trader stopped: " + ex.halted : ""}`;
  $("td-ideas").innerHTML = ideas.length ? ideas.map(ideaCard).join("") : `<p class="empty">Nothing to trade from the radar right now. That's a fine answer in the middle of a range.</p>`;
}

// "Gate it": the idea goes into the journal's form and through the gate, sized for Propr.
$("td-ideas").addEventListener("click", (e) => {
  const b = e.target.closest("[data-gate]");
  if (!b) return;
  const x = ideas[+b.dataset.gate];
  if (!x) return;
  const i = x.idea;
  $("line").value = "";
  setFields({ account: "propr", pair: i.coin, side: i.side, entry: i.entry, stop: i.stop, target: i.target, risk_pct: "", leverage: x.preview?.plan?.proprLeverage ?? "" });
  showTab("journal");
  runGate(false);
  $("new-h").scrollIntoView({ behavior: "smooth", block: "start" });
});

// ---------- auto-trader settings ----------

const AS_NUM = ["riskPct", "rungs", "leverage", "highRiskPct", "highLeverage", "ladderLeverage", "ttlHours", "maxEntriesPerDay"];
function fillDeskSettings() {
  if ($("as-card").contains(document.activeElement)) return;
  const doc = T?.settings;
  const s = doc?.settings || {};
  for (const k of AS_NUM) $("as-" + k).value = s[k] ?? "";
  $("as-ladderLeverageMode").value = s.ladderLeverageMode || "";
  $("as-firstAtMarket").checked = s.firstAtMarket !== false;
  $("as-paused").checked = s.paused === true;
  $("as-state").textContent = doc?.updatedAt ? "Saved " + ago(doc.updatedAt) + "." : "Using the repo's defaults.";
}
$("as-save").onclick = async () => {
  const body = { firstAtMarket: $("as-firstAtMarket").checked, paused: $("as-paused").checked };
  for (const k of AS_NUM) body[k] = $("as-" + k).value.trim();
  if ($("as-ladderLeverageMode").value) body.ladderLeverageMode = $("as-ladderLeverageMode").value;
  $("as-state").textContent = "Saving…";
  try {
    const res = await api("/api/desk-settings", { method: "PUT", body: JSON.stringify(body) });
    T = { ...(T || {}), settings: res.settings };
    document.activeElement.blur();
    fillDeskSettings();
    $("as-state").textContent = "Saved. The next scan uses these.";
  } catch (e) {
    $("as-state").textContent = e.message;
  }
};

// ---------- Accounts ----------

// The plan from the accounts doc (14 Nov): each stage adds one account, paid from payouts.
const PLAN = [
  { buy: "Breakout Pro $10K + Propr $10K", fee: 110, funded: 20, net: 256, has: (a) => a.breakout.size >= 10000 },
  { buy: "Breakout Pro $50K, 90/10 split", fee: 336, funded: 70, net: 976, has: (a) => a.breakout.size >= 50000 },
  { buy: "Propr Pro $25K", fee: 185, funded: 95, net: 1296, has: (a) => a.propr.size >= 25000 },
  { buy: "Breakout Pro $100K, 90/10 split", fee: 654, funded: 195, net: 2736, has: (a) => a.breakout.size >= 100000 },
  { buy: "Propr Pro $50K", fee: 355, funded: 245, net: 3376, has: (a) => a.propr.size >= 50000 },
  { buy: "Propr Pro $100K", fee: 699, funded: 345, net: 4656, has: (a) => a.propr.size >= 100000 },
];

const PACE = [
  { key: "range-low", regime: "Range, lower part", evals: "Push: normal risk", propr: "Up to 10x on high-conviction range-low longs, 3–5x otherwise", breakout: "Normal size", htf: "None; trade the swings" },
  { key: "range-low-fragile", regime: "Range low under pressure", evals: "Keep going, risk ×0.75, stops under the range low", propr: "5x at most", breakout: "Size ×0.75", htf: "None yet" },
  { key: "range-mid", regime: "Range middle or upper part", evals: "Clean extremes only; shorts and profit-taking near the top", propr: "3–5x", breakout: "Normal or ×0.9", htf: "None" },
  { key: "capitulation", regime: "Capitulation", evals: "Stop pushing: half risk or flat", propr: "1–2x", breakout: "Half size or flat", htf: "Start building in steps" },
  { key: "bottoming", regime: "Bottoming", evals: "Resume at moderate risk on higher lows", propr: "1–2x", breakout: "×0.75", htf: "Hold; add on higher lows" },
  { key: "uptrend", regime: "Uptrend", evals: "With the trend", propr: "3–5x", breakout: "Normal", htf: "Hold" },
];

function paceKey(r) {
  if (!r) return null;
  if (r.label === "range") {
    if (r.zone === "low" || r.zone === "below") return r.changeRisk?.band === "high" && r.changeRisk?.lean === "breakdown" ? "range-low-fragile" : "range-low";
    return "range-mid";
  }
  return { capitulation: "capitulation", bottoming: "bottoming", trend_up: "uptrend" }[r.label] || null;
}

const STAGE = { eval: "in evaluation", passed: "passed, funding pending", funded: "funded" };

function renderDesk() {
  if (!S) return;
  const a = S.accounts;
  const name = (id) => (id === "breakout" ? "Breakout" : "Propr");
  const plan = (id) => a[id].plan[0].toUpperCase() + a[id].plan.slice(1);

  // Where you are
  const passed = ["breakout", "propr"].filter((id) => a[id].stage === "passed");
  $("ac-lede").textContent = passed.length
    ? passed.map((id) => `${name(id)} ${plan(id)} ${usd(a[id].size)} passed its evaluation; funding waits on your KYC and the agreement.`).join(" ")
    : ["breakout", "propr"].every((id) => a[id].stage === "funded")
      ? "Both accounts are funded."
      : "Evaluations under way.";
  const paid = (S.payouts || []).reduce((t, p) => t + (+p.net_usd || 0), 0);
  const stage = PLAN.reduce((s, p, i) => (p.has(a) ? i + 1 : s), 1);
  const next = PLAN[stage];
  const tile = (v, l) => `<div><b>${v}</b><span>${l}</span></div>`;
  $("ac-now").innerHTML =
    ["breakout", "propr"].map((id) => tile(`${name(id)} ${usd(a[id].size)}`, `${plan(id)} · ${STAGE[a[id].stage] || a[id].stage} · ${a[id].split}% split`)).join("") +
    tile(usd(paid), "paid out so far") +
    tile(`Stage ${stage} of ${PLAN.length}`, next ? "next: " + next.buy : "plan complete");

  // The plan
  $("plan-table").innerHTML =
    `<thead><tr><th class="l">Stage</th><th class="l">Buy</th><th>Fee</th><th>Funded total</th><th>Net a month at 1.6%</th></tr></thead><tbody>` +
    PLAN.map((p, i) => `<tr class="${i + 1 === stage ? "hl" : i + 1 < stage ? "done" : ""}"><td class="l">${i + 1}</td><td class="l">${esc(p.buy)}</td><td>${usd(p.fee)}</td><td>$${p.funded}K</td><td>${usd(p.net)}</td></tr>`).join("") +
    `</tbody>`;
  $("plan-next").textContent = next
    ? `Stage ${stage + 1} (${next.buy}) is due once unspent payouts reach ${usd(next.fee * 2)}, twice its ${usd(next.fee)} fee. Paid out so far: ${usd(paid)}.`
    : "Every rung is bought. Next is topping both firms up to their caps.";

  // Regime and pace: from the Today feed when it's loaded, otherwise the journal's own regime read.
  const r = T?.runs?.[0]?.report?.regime || null;
  const k = paceKey(r);
  $("pace-lede").textContent = r ? `Now: ${LABEL[r.label] || r.label}${r.label === "range" && r.zone ? ", " + r.zone + " part" : ""}${k ? "" : " (no row for it; trade smaller and only the cleanest extremes)"}.` : S.regime ? "Now: " + S.regime.headline : "Open Today once to place the current regime in this table.";
  $("pace-table").innerHTML =
    `<thead><tr><th class="l">Regime</th><th class="l">Evaluations</th><th class="l">Propr leverage</th><th class="l">Breakout</th><th class="l">Higher-timeframe exposure</th></tr></thead><tbody>` +
    PACE.map((p) => `<tr class="${p.key === k ? "hl" : ""}"><td class="l">${esc(p.regime)}</td><td class="l">${esc(p.evals)}</td><td class="l">${esc(p.propr)}</td><td class="l">${esc(p.breakout)}</td><td class="l">${esc(p.htf)}</td></tr>`).join("") +
    `</tbody>`;
}

showTab(tab);
if (tab !== "today") loadToday();
