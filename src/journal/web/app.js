"use strict";
// Trading journal page. All maths and every gate check run on the server; this page shows them and sends what he types.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (x, d = 2) => (x == null || !Number.isFinite(+x) ? "—" : (+x).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: 0 }));
const usd = (x) => (x == null || !Number.isFinite(+x) ? "—" : (x < 0 ? "−$" : "$") + Math.abs(Math.round(x)).toLocaleString("en-US"));
const pct = (x) => (x == null || !Number.isFinite(+x) ? "—" : (x > 0 ? "+" : x < 0 ? "−" : "") + fmt(Math.abs(x), 2) + "%");
const px = (x) => (x == null || !Number.isFinite(+x) ? "—" : (+x).toLocaleString("en-US", { maximumSignificantDigits: 6 }));
const ago = (iso) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return !Number.isFinite(s) ? "" : s < 90 ? "just now" : s < 5400 ? Math.round(s / 60) + " min ago" : s < 129600 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago";
};
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");

let S = null;
let source = "manual";
let lastGate = null;
let armedOverride = false;

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: opts.body instanceof FormData ? {} : { "content-type": "application/json" } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || r.statusText);
  return body;
}

// ---------- render ----------

function renderAccounts() {
  $("accounts").innerHTML = ["breakout", "propr"]
    .map((id) => {
      const a = S.stats[id];
      const prog = a.target_usd > 0 ? Math.max(0, Math.min(1, a.progress_usd / a.target_usd)) : 0;
      return `<article class="acct">
        <div class="hd"><b>${a.firm}</b><span class="tag">${a.source === "propr" ? "live from Propr" : "from the journal"}</span></div>
        <div class="muted small">${esc(a.label)}</div>
        <div class="bal">${usd(a.balance_usd)} <span class="small ${a.bal_pct >= 0 ? "pos" : "neg"}">${pct(a.bal_pct)}</span></div>
        <div class="bar" title="Progress to the ${a.tgt}% target"><i style="width:${(prog * 100).toFixed(1)}%"></i></div>
        <dl>
          <dt>Target ${a.tgt}%</dt><dd>${usd(a.progress_usd)} of ${usd(a.target_usd)}</dd>
          <dt>Firm's daily room</dt><dd>${usd(a.daily_room_usd)}</dd>
          <dt>Room to the ${a.dd}% floor</dt><dd>${usd(a.floor_room_usd)}</dd>
          <dt>Open risk</dt><dd>${fmt(a.open_risk)}% of ${S.limits.openRisk}%</dd>
          <dt>Your day room</dt><dd>${fmt(a.own_day_room)}% · ${a.today_losses} of ${S.limits.dayLosses} losses</dd>
          <dt>Your week room</dt><dd>${fmt(a.week_room)}%</dd>
        </dl>
        ${a.unprotected.length ? `<p class="neg small">No stop on ${esc(a.unprotected.join(", "))}.</p>` : ""}
        ${a.halved ? `<p class="neg small">Down 4% or more: risk caps are halved.</p>` : ""}
      </article>`;
    })
    .join("");
}

function renderTop() {
  $("regime").textContent = S.regime ? S.regime.headline : S.regimeError ? "Regime not read yet (" + S.regimeError + "), so its caps aren't applied." : "Reading the regime…";
  const p = S.propr;
  $("sync").hidden = !p.enabled;
  $("sync-state").textContent = !p.enabled ? "Propr sync off (no API key on the server)" : p.error ? "Propr: " + p.error : p.readAt ? "Propr read " + ago(p.readAt) : "Reading Propr…";
  $("lev-wrap").hidden = $("f-account").value !== "propr";
}

function tradeLine(r) {
  const rr = r.planned_rr != null ? "R:R " + fmt(r.planned_rr) : "no R:R";
  return `${esc(r.pair)} ${r.side} · ${px(r.entry)} → stop ${px(r.stop)} · target ${px(r.target)} · ${fmt(r.risk_pct)}% risk · ${rr}${r.leverage ? " · " + fmt(r.leverage, 1) + "x" : ""}`;
}

function renderOpen(force) {
  // Don't wipe an exit price he's typing when the page refreshes itself.
  const typing = $("open").contains(document.activeElement) || [...$("open").querySelectorAll("input[data-f]")].some((i) => i.value.trim());
  if (typing && !force) return;
  const list = S.rows.filter((r) => r.status === "open" || r.status === "planned");
  $("open").innerHTML = list.length
    ? list
        .map(
          (r) => `<div class="trade" data-id="${r.id}">
        <div class="hd"><b>${r.account === "breakout" ? "Breakout" : "Propr"}</b><span>${tradeLine(r)}</span>
          <span class="tag">${r.status === "planned" ? "planned" : r.source === "propr" ? "from Propr" : "open"}</span>${r.gate?.override ? `<span class="pill block">against the gate</span>` : ""}</div>
        <div class="muted small">${when(r.opened)}${r.note ? " · " + esc(r.note) : ""}</div>
        ${r.flags.length ? `<p class="flags">${r.flags.map(esc).join(" · ")}</p>` : ""}
        <div class="row">${
          r.status === "planned"
            ? `<button data-act="fill">Filled</button><button class="ghost" data-act="cancel">Cancel</button>`
            : r.source === "propr"
              ? `<span class="muted small">Closes by itself when the position is gone on Propr.</span>`
              : `<input data-f="exit" inputmode="decimal" placeholder="exit price"><input data-f="result_usd" inputmode="decimal" placeholder="or result $"><button data-act="close">Close</button><button class="ghost" data-act="cancel">Didn't fill</button>`
        }</div>
      </div>`,
        )
        .join("")
    : `<p class="empty">Nothing open.</p>`;
}

function renderClosed() {
  const a = S.stats.all;
  $("stats").textContent = a.closed
    ? `${a.closed} closed · ${fmt(a.win_rate, 0)}% won · average ${fmt(a.avg_r)}R · total ${fmt(a.total_r)}R · worst run ${a.worst_streak} · ${usd(a.pnl_usd)}`
    : "No closed trades yet.";
  const list = S.rows.filter((r) => r.status === "closed").slice(0, 60);
  $("closed").innerHTML = list.length
    ? `<div class="tablewrap"><table><thead><tr><th class="l">When</th><th class="l">Trade</th><th>Entry</th><th>Exit</th><th>R</th><th>P&amp;L</th><th class="l"></th></tr></thead><tbody>${list
        .map(
          (r) => `<tr><td class="l">${when(r.closed)}</td><td class="l">${r.account === "breakout" ? "BO" : "PR"} ${esc(r.pair)} ${r.side}</td><td>${px(r.entry)}</td><td>${px(r.exit)}</td>
          <td class="${(r.realized_r ?? 0) >= 0 ? "pos" : "neg"}">${fmt(r.realized_r)}</td><td class="${(r.pnl_pct ?? 0) >= 0 ? "pos" : "neg"}">${usd(r.pnl_usd)}</td>
          <td class="l">${r.flags.length ? `<span class="pill block" title="${esc(r.flags.join(" · "))}">${r.flags.length} broken</span>` : ""}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : "";
}

function renderLog() {
  const a = S.stats.all;
  $("log-lede").textContent = `This week: ${a.blocked_week} blocked, ${a.override_week} entered against the gate.`;
  const list = S.rows.filter((r) => r.status === "blocked" || r.gate?.override).slice(0, 30);
  $("gatelog").innerHTML = list.length
    ? list
        .map(
          (r) => `<div class="trade" data-id="${r.id}"><div class="hd"><span class="pill ${r.status === "blocked" ? "block" : "block"}">${r.status === "blocked" ? "blocked" : "entered anyway"}</span>
        <span>${r.account === "breakout" ? "Breakout" : "Propr"} ${tradeLine(r)}</span><span class="muted small">${when(r.opened)}</span></div>
        <p class="flags">${(r.gate?.reasons || []).map(esc).join(" · ")}</p>
        <div class="row"><button class="link" data-act="delete">Remove</button></div></div>`,
        )
        .join("")
    : `<p class="empty">Nothing blocked yet.</p>`;
}

function renderLimits() {
  $("rules").innerHTML = S.rules.map((r) => `<li>${esc(r)}</li>`).join("");
  for (const k of ["riskBreakout", "riskPropr", "openRisk", "dayLossPct", "dayLosses", "weekLossPct", "minRR", "cooldownMin"]) if (document.activeElement !== $("g-" + k)) $("g-" + k).value = S.limits[k];
  $("g-oneAlt").checked = S.limits.oneAlt;
  $("g-state").textContent = S.pending ? "Looser limits take effect " + when(S.pending.effectiveAt) + "." : "";
}

function renderAccountForms() {
  const box = $("acct-forms");
  if (box.contains(document.activeElement)) return;
  box.innerHTML = ["breakout", "propr"]
    .map((id) => {
      const a = S.accounts[id];
      return `<h3>${id === "breakout" ? "Breakout" : "Propr"}</h3><div class="grid" data-acct="${id}">
        <label>Size $<input data-k="size" value="${a.size}" inputmode="numeric"></label>
        <label>Plan<select data-k="plan">${["classic", "pro", "turbo"].map((p) => `<option value="${p}"${a.plan === p ? " selected" : ""}>${p[0].toUpperCase() + p.slice(1)}</option>`).join("")}</select></label>
        <label>Split %<input data-k="split" value="${a.split}" inputmode="numeric"></label>
        <label>Stage<select data-k="stage">${[["eval", "Evaluation"], ["passed", "Passed, funding pending"], ["funded", "Funded"]].map(([v, l]) => `<option value="${v}"${a.stage === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>
      </div><div class="actions"><button class="ghost" data-save="${id}">Save ${id === "breakout" ? "Breakout" : "Propr"}</button></div>`;
    })
    .join("");
  $("payouts").innerHTML = S.payouts.length
    ? `<div class="tablewrap"><table><tbody>${S.payouts
        .map((p) => `<tr><td class="l">${esc(p.date.slice(0, 10))}</td><td class="l">${p.account === "breakout" ? "Breakout" : "Propr"}</td><td>${usd(p.net_usd)}</td><td class="l"><button class="link" data-del-pay="${p.id}">Remove</button></td></tr>`)
        .join("")}</tbody></table></div>`
    : `<p class="empty">No payouts yet.</p>`;
}

function renderAll(force) {
  renderTop();
  renderAccounts();
  renderOpen(force);
  renderClosed();
  renderLog();
  renderLimits();
  renderAccountForms();
  if (typeof renderDesk === "function") renderDesk();
}

// ---------- the draft and its gate ----------

const FIELDS = { account: "f-account", pair: "f-pair", side: "f-side", entry: "f-entry", stop: "f-stop", target: "f-target", risk_pct: "f-risk", leverage: "f-lev" };
function fields() {
  const o = {};
  for (const [k, id] of Object.entries(FIELDS)) o[k] = $(id).value.trim();
  return o;
}
function setFields(d) {
  for (const [k, id] of Object.entries(FIELDS)) {
    const v = d[k];
    if (v == null || v === "") {
      if (k !== "account" && k !== "side") $(id).value = "";
      continue;
    }
    $(id).value = String(v);
  }
  $("lev-wrap").hidden = $("f-account").value !== "propr";
}

let gateSeq = 0;
let gateTimer = null;
function scheduleGate(fromLine) {
  clearTimeout(gateTimer);
  gateTimer = setTimeout(() => runGate(fromLine), 180);
}
async function runGate(fromLine) {
  const seq = ++gateSeq;
  const body = fromLine ? { line: $("line").value } : fields();
  let res;
  try {
    res = await api("/api/gate", { method: "POST", body: JSON.stringify(body) });
  } catch (e) {
    $("add-state").textContent = e.message;
    return;
  }
  if (seq !== gateSeq) return;
  if (fromLine) setFields(res.draft);
  showGate(res);
}

function showGate(res) {
  const box = $("gate");
  armedOverride = false;
  $("add-override").textContent = "I already entered it";
  if (!res.gate) {
    lastGate = null;
    box.hidden = true;
    $("add-open").disabled = $("add-plan").disabled = true;
    $("add-override").hidden = true;
    $("add-open").textContent = "Log as open";
    return;
  }
  const d = res.draft;
  const g = res.gate;
  const m = g.per[d.account];
  lastGate = res;
  const firm = d.account === "breakout" ? "Breakout" : "Propr";
  const tile = (v, l) => `<div><b>${v}</b><span>${l}</span></div>`;
  const reasons = m.go
    ? `<p>Inside every limit: yours, ${firm}'s${g.regime ? " and the regime's" : ""}.${d.account === "propr" && m.setLev ? " Set Propr to " + fmt(m.setLev, 1) + "x." : ""}</p>`
    : `<ul>${m.blocks.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`;
  const row = (id) => {
    const x = g.per[id];
    return `<tr><td class="l">${id === "breakout" ? "Breakout" : "Propr"}${id === d.account ? " · this trade" : ""}</td><td>${fmt(x.risk)}% · ${usd(x.riskUsd)}</td><td>${usd(x.notional)}</td><td>${px(x.units)}</td>
      <td>${x.levNeed != null ? fmt(x.levNeed) + "x" : "—"}${id === "propr" && x.setLev ? " · set " + fmt(x.setLev, 1) + "x" : ""}</td><td class="l"><span class="pill ${x.go ? "go" : "block"}">${x.go ? "GO" : "BLOCK"}</span></td></tr>`;
  };
  box.hidden = false;
  box.className = "gate " + (m.go ? "go" : "block");
  box.innerHTML = `<div><span class="v">${m.go ? "GO" : "BLOCK"}</span><span class="muted">${esc(d.pair)} ${d.side} on ${firm}</span></div>${reasons}
    <div class="tiles">${tile(g.rr != null ? fmt(g.rr) : "—", "R:R planned")}${tile(fmt(m.risk) + "%", usd(m.riskUsd) + " at risk")}${tile(g.stopPct != null ? fmt(g.stopPct) + "%" : "—", "stop distance")}${tile(px(m.units), esc(d.pair) + " to buy or sell")}${tile(usd(m.notional), "size, " + (m.levNeed != null ? fmt(m.levNeed) : "—") + "x of " + m.firmLev + "x")}</div>
    <p class="muted small">${g.regime ? esc(g.regime.note) : "Regime not read yet, so its caps aren't applied."}</p>
    <div class="tablewrap"><table><thead><tr><th class="l">Account</th><th>Risk</th><th>Size</th><th>Units</th><th>Leverage</th><th class="l">Gate</th></tr></thead><tbody>${row("propr")}${row("breakout")}</tbody></table></div>`;
  $("add-open").disabled = false;
  $("add-open").textContent = m.go ? "Log as open" : "Record the attempt";
  $("add-plan").disabled = !m.go;
  $("add-override").hidden = m.go;
}

async function addTrade(kind) {
  if (!lastGate) return;
  const body = { ...fields(), line: $("line").value, source, kind };
  $("add-state").textContent = "Saving…";
  try {
    const res = await api("/api/trades", { method: "POST", body: JSON.stringify(body) });
    S = res.state;
    renderAll(true);
    $("add-state").textContent = res.saved === "blocked" ? "Recorded as a blocked attempt." : res.saved === "planned" ? "Saved as planned." : kind === "override" ? "Logged as open, against the gate." : "Logged as open.";
    $("line").value = "";
    setFields({ pair: "", entry: "", stop: "", target: "", risk_pct: "", leverage: "" });
    source = "manual";
    $("shot-state").hidden = true;
    showGate({ gate: null });
  } catch (e) {
    $("add-state").textContent = e.message;
  }
}

// ---------- screenshot ----------

// The server takes up to 4 MB. Big or huge screenshots are scaled to 2000 px on the long side first; the numbers stay
// readable at that size.
async function shrink(file) {
  const MAX_SIDE = 2000;
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return file;
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= 3.5 * 1024 * 1024) return file;
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  let blob = await new Promise((r) => c.toBlob(r, "image/png"));
  if (!blob || blob.size > 3.5 * 1024 * 1024) blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
  return blob ? new File([blob], "shot." + (blob.type === "image/png" ? "png" : "jpg"), { type: blob.type }) : file;
}

async function readShot(file) {
  if (!file || !file.type.startsWith("image/")) return;
  if (!S.vision) {
    $("shot-state").hidden = false;
    $("shot-state").textContent = "Screenshot reading is off: ANTHROPIC_API_KEY isn't set on the server.";
    return;
  }
  $("shot-state").hidden = false;
  $("shot-state").textContent = "Reading the screenshot…";
  try {
    const fd = new FormData();
    fd.append("image", await shrink(file));
    const { fields: f } = await api("/api/screenshot", { method: "POST", body: fd });
    setFields({ account: f.firm || $("f-account").value, pair: f.pair || "", side: f.side || $("f-side").value, entry: f.entry ?? "", stop: f.stop ?? "", target: f.target ?? "", risk_pct: "", leverage: f.leverage ?? "" });
    source = "screenshot";
    const missing = ["entry", "stop", "target"].filter((k) => f[k] == null);
    $("shot-state").textContent =
      "Read from the screenshot. Check every field before you log it." +
      (missing.length ? " Not visible: " + missing.join(", ") + "." : "") +
      (f.status === "closed" ? " It looks closed: log it, then close it with its exit." : "") +
      (f.notes ? " " + f.notes : "");
    runGate(false);
  } catch (e) {
    $("shot-state").textContent = e.message;
  }
}

// ---------- events ----------

$("line").addEventListener("input", () => scheduleGate(true));
$("line").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && lastGate) addTrade("open");
});
for (const id of Object.values(FIELDS))
  $(id).addEventListener("input", () => {
    if (id === "f-account") $("lev-wrap").hidden = $("f-account").value !== "propr";
    scheduleGate(false);
  });
$("add-open").onclick = () => addTrade(lastGate && lastGate.gate.per[lastGate.draft.account].go ? "open" : "attempt");
$("add-plan").onclick = () => addTrade("planned");
$("add-override").onclick = () => {
  if (!armedOverride) {
    armedOverride = true;
    $("add-override").textContent = "Tap again: it's already on the exchange";
    return;
  }
  addTrade("override");
};

const drop = $("drop");
$("pick").onclick = () => $("file").click();
$("file").onchange = () => readShot($("file").files[0]);
drop.addEventListener("dragover", (e) => {
  e.preventDefault();
  drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  readShot(e.dataTransfer.files[0]);
});
document.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (item) readShot(item.getAsFile());
});

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const card = b.closest("[data-id]");
  try {
    if (card && b.dataset.act) {
      const id = card.dataset.id;
      const act = b.dataset.act;
      let res;
      if (act === "delete") res = await api("/api/trades/" + id, { method: "DELETE" });
      else if (act === "close") {
        const body = {};
        card.querySelectorAll("[data-f]").forEach((i) => (body[i.dataset.f] = i.value.trim()));
        res = await api("/api/trades/" + id + "/close", { method: "POST", body: JSON.stringify(body) });
      } else {
        res = await api("/api/trades/" + id + "/" + act, { method: "POST", body: "{}" });
        if (res.blocked) alertLine("Filled against the gate: " + res.reasons.join(" "));
      }
      S = res.state;
      renderAll(true);
    } else if (b.dataset.save) {
      const body = {};
      document.querySelectorAll(`[data-acct="${b.dataset.save}"] [data-k]`).forEach((i) => (body[i.dataset.k] = i.value));
      document.activeElement.blur();
      S = (await api("/api/accounts/" + b.dataset.save, { method: "PUT", body: JSON.stringify(body) })).state;
      renderAll();
    } else if (b.dataset.delPay) {
      S = (await api("/api/payouts/" + b.dataset.delPay, { method: "DELETE" })).state;
      renderAll();
    }
  } catch (err) {
    alertLine(err.message);
  }
});
function alertLine(msg) {
  $("add-state").textContent = msg;
}

$("g-save").onclick = async () => {
  const body = { oneAlt: $("g-oneAlt").checked };
  for (const k of ["riskBreakout", "riskPropr", "openRisk", "dayLossPct", "dayLosses", "weekLossPct", "minRR", "cooldownMin"]) body[k] = $("g-" + k).value;
  try {
    const res = await api("/api/limits", { method: "PUT", body: JSON.stringify(body) });
    S = res.state;
    renderAll();
    $("g-state").textContent = res.applied === "now" ? "Saved." : "Tighter values apply now; the looser ones from " + when(S.pending.effectiveAt) + ".";
  } catch (e) {
    $("g-state").textContent = e.message;
  }
};
$("p-add").onclick = async () => {
  try {
    S = (await api("/api/payouts", { method: "POST", body: JSON.stringify({ account: $("p-account").value, net_usd: $("p-net").value, date: $("p-date").value || undefined }) })).state;
    $("p-net").value = "";
    renderAll();
  } catch (e) {
    alertLine(e.message);
  }
};
$("sync").onclick = async () => {
  $("sync-state").textContent = "Reading Propr…";
  try {
    S = (await api("/api/propr/sync", { method: "POST", body: "{}" })).state;
    renderAll();
  } catch (e) {
    $("sync-state").textContent = e.message;
  }
};

async function refresh() {
  try {
    S = await api("/api/state");
    renderAll();
    if (lastGate) runGate(false);
  } catch (e) {
    $("sync-state").textContent = e.message;
  }
}
// Once a minute while the page is in front (each load reads Propr when due); at once when it comes back.
refresh();
setInterval(() => document.visibilityState === "visible" && refresh(), 60_000);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
