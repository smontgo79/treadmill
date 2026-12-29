// UI: import plans, preview, confirm, run, live status, STOP.
import { WebBluetoothTreadmill } from "./ble.js";
import { Runner, SimTreadmill, State, defaultConfig } from "./runner.js";

const $ = (sel) => document.querySelector(sel);
const app = $("#app");
const STORE = "tb-plans-v1";
const fmt = (s) => {
  s = Math.max(0, Math.round(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let plans = [];
let selected = null;
let maxSpeed = Number(localStorage.getItem("tb-max") || 20);
const DEFAULT_CORR = 2.0; // measured: belt runs about 2% slow under load
const MAX_CORR = 5;       // a bigger error means a belt problem, not a calibration problem
let corr = (() => { const v = parseFloat(localStorage.getItem("tb-corr")); return Number.isFinite(v) ? Math.min(MAX_CORR, Math.max(0, v)) : DEFAULT_CORR; })();
const factor = () => 1 + corr / 100;
let runner = null;
let tm = null;
let wakeLock = null;
let audioCtx = null;
let beeps = 0;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function primeAudio() { // must run inside a tap so the browser allows sound later
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume?.(); } catch (_) { /* no sound */ }
}
function beep() {
  beeps++;
  try {
    if (!audioCtx) return;
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; g.gain.value = 0.25;
    o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.4);
  } catch (_) { /* ignore */ }
}
let timer = null;

try { plans = JSON.parse(localStorage.getItem(STORE) || "[]"); } catch (_) { plans = []; }

function savePlans() {
  try { localStorage.setItem(STORE, JSON.stringify(plans)); } catch (_) { /* storage full or blocked */ }
}

function parsePlansFile(text) {
  const d = JSON.parse(text);
  const list = d.format === "treadmill-bridge-plans" ? d.plans : Array.isArray(d.steps) ? [d] : null;
  if (!list) throw new Error("This is not a plans file. Create it with: python -m bridge bundle");
  for (const p of list) {
    if (!p.name || !Array.isArray(p.steps) || !p.steps.length) throw new Error("A plan has no steps");
    for (const s of p.steps) {
      if (![s.duration_s, s.speed_kmh, s.incline_pct].every(Number.isFinite)) throw new Error(`Bad step in ${p.name}`);
    }
  }
  return list.map((p, i) => ({ id: p.id ?? `${p.name}-${i}`, ...p }));
}

function notice(msg, alert = false) {
  const el = $("#bt-note");
  el.textContent = msg;
  el.className = "note" + (alert ? " alert" : "");
  el.hidden = !msg;
}

const total = (p) => p.total_s ?? p.steps.reduce((a, s) => a + s.duration_s, 0);

// ---------- screens ----------

function home() {
  const supported = WebBluetoothTreadmill.supported();
  notice(supported ? "" : "This browser has no Bluetooth. On iPhone, open this page in the Bluefy app, not Safari. You can still try Demo mode.");
  app.innerHTML = `
    <div class="card">
      <div class="row"><strong>Workouts</strong><span class="pill">${plans.length}</span></div>
      <input id="file" type="file" accept=".json,application/json" hidden>
      <button id="import" style="margin-top:8px">Import plans.json</button>
    </div>
    <div id="list"></div>
    <div class="card">
      <label>Max speed (km/h)
        <input id="max" type="number" min="1" max="20" step="0.5" value="${maxSpeed}"></label>
      <span class="muted">Steps above this are cut back to it.</span>
      <label>Speed correction (%)
        <input id="corr" type="number" min="0" max="${MAX_CORR}" step="0.1" value="${corr}"></label>
      <span class="muted">The belt measured about 2% slower than the console under load. This raises the speed sent to the treadmill by this much so your real pace matches the plan. 0 turns it off.</span>
    </div>`;
  const list = $("#list");
  if (!plans.length) list.innerHTML = `<p class="muted">No workouts yet. On your laptop run <code>python -m bridge bundle</code>, then import the plans.json it creates.</p>`;
  plans.forEach((p, i) => {
    const b = document.createElement("button");
    b.className = "plan";
    b.innerHTML = `<strong>${esc(p.name)}</strong><br><small>${fmt(total(p))} · ${p.steps.length} steps</small>`;
    b.onclick = () => preview(i);
    list.append(b);
  });
  $("#import").onclick = () => $("#file").click();
  $("#file").onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      plans = parsePlansFile(await f.text());
      savePlans();
      home();
    } catch (err) {
      notice(`Import failed: ${err.message}`, true);
    }
  };
  $("#corr").onchange = (e) => {
    corr = Math.min(MAX_CORR, Math.max(0, Number(e.target.value) || 0));
    localStorage.setItem("tb-corr", String(corr));
    e.target.value = corr;
  };
  $("#max").onchange = (e) => {
    maxSpeed = Math.min(20, Math.max(1, Number(e.target.value) || 20));
    localStorage.setItem("tb-max", String(maxSpeed));
    e.target.value = maxSpeed;
  };
}

function preview(i) {
  selected = plans[i];
  const rows = selected.steps
    .map((s, n) => `<tr><td>${n + 1}</td><td>${esc(s.name)}</td><td>${fmt(s.duration_s)}</td><td>${s.speed_kmh.toFixed(1)}</td><td>${s.incline_pct.toFixed(1)}</td></tr>`)
    .join("");
  const warn = (selected.warnings || []).map((w) => `<div class="note">${esc(w)}</div>`).join("");
  const over = selected.steps.some((s) => s.speed_kmh * factor() > maxSpeed);
  app.innerHTML = `
    <button class="link" id="back">‹ Workouts</button>
    <h2>${esc(selected.name)}</h2>
    <p class="muted">${fmt(total(selected))} total</p>
    ${warn}
    ${corr > 0 ? `<div class="note">Speed correction +${corr}%: the console will be set ${corr}% above the plan speeds shown here.</div>` : ""}
    ${over ? `<div class="note">Some steps are above your ${maxSpeed} km/h max and will be cut back.</div>` : ""}
    <div class="card"><table><tr><th>#</th><th>Step</th><th>Time</th><th>km/h</th><th>%</th></tr>${rows}</table></div>
    <div class="card">
      <label><input type="checkbox" id="ok1"> I am standing on the side rails, clear of the belt.</label>
      <label><input type="checkbox" id="ok2"> The safety key is clipped to me.</label>
    </div>
    <button class="primary" id="go" disabled>Connect and start</button>
    <p><button class="link" id="demo">Demo mode (no treadmill)</button></p>`;
  const sync = () => ($("#go").disabled = !($("#ok1").checked && $("#ok2").checked));
  $("#ok1").onchange = $("#ok2").onchange = sync;
  $("#back").onclick = home;
  $("#go").onclick = () => start(false);
  $("#demo").onclick = () => start(true);
}

async function start(demo) {
  primeAudio();
  const cfg = { ...defaultConfig(), maxSpeedKmh: maxSpeed, speedFactor: factor(), dataWarnS: demo ? 0 : 5, dataAbortS: demo ? 0 : 20 };
  const notes = [];
  try {
    if (demo) {
      tm = new SimTreadmill();
      cfg.countdownS = 3;
    } else {
      tm = new WebBluetoothTreadmill({ resetOnConnect: true });
      notice("Choose the treadmill in the list (Paragon X).");
      await tm.connect(); // opens the Bluetooth picker, must follow the tap
      notice("");
    }
  } catch (err) {
    notice(`Could not connect: ${err.message}. Check the console is awake (press any key), then try again.`, true);
    return;
  }
  if (!demo) {
    // A console that still holds a previous session sends data while idle. That state ended in a freeze before.
    notice("Checking the console...");
    await wait(2500);
    notice("");
    if (tm.last.t && (tm.last.elapsed_s || 0) > 0) {
      const go = await askDirty(tm.last.elapsed_s);
      if (!go) { await tm.disconnect(); home(); return; }
    }
  }
  runner = new Runner(tm, cfg, demo ? fastClock() : undefined);
  runner.onAlarm = beep;
  if (!demo) {
    tm.onNote = (n) => { if (!runner.notes.includes(n)) runner.notes.push(n); };
    tm.onDisconnect = () => {
      if (runner && [State.RUNNING, State.PAUSED, State.COUNTDOWN].includes(runner.state)) {
        runner.notes.push("Bluetooth disconnected. The belt may keep running. Press STOP on the console.");
        runner.stopFlag = true;
      }
    };
  }
  await keepAwake();
  running();
  timer = setInterval(render, 500);
  await runner.run(selected);
  clearInterval(timer);
  releaseAwake();
  render();
  await tm.disconnect();
  finished();
}

function askDirty(elapsed) {
  app.innerHTML = `
    <h2>Console still holds an old session</h2>
    <div class="note alert">The console is reporting a workout timer of ${fmt(elapsed)} before anything has started. A run that began like this froze the console after 46 seconds.</div>
    <p>Switch the treadmill off at the power switch, wait 10 seconds, switch it on, then connect again.</p>
    <button class="primary" id="dis">Disconnect</button>
    <p><button class="link" id="any">Start anyway</button></p>`;
  return new Promise((resolve) => {
    $("#dis").onclick = () => resolve(false);
    $("#any").onclick = () => resolve(true);
  });
}

function fastClock() {
  // Demo runs 20x faster so the whole flow can be seen in under a minute.
  const f = 20;
  const t0 = performance.now();
  return { clock: () => ((performance.now() - t0) / 1000) * f, sleep: (s) => new Promise((r) => setTimeout(r, (s * 1000) / f)) };
}

function running() {
  app.innerHTML = `
    <div class="card">
      <div class="muted" id="plan"></div>
      <div class="big" id="speed">0.0</div><div class="muted" id="speedlbl">km/h target</div>
      <div class="grid" style="margin-top:8px">
        <div><div class="big" style="font-size:1.8rem" id="incl">0.0</div><div class="muted">% incline</div></div>
        <div><div class="big" style="font-size:1.8rem" id="left">0:00</div><div class="muted">left in step</div></div>
      </div>
      <div class="bar"><div id="bar"></div></div>
      <div class="row"><span id="step"></span><span id="clock" class="muted"></span></div>
      <div class="muted" id="belt"></div>
    </div>
    <div id="msgs"></div>
    <div class="grid"><button id="pause">Pause</button><button id="resume">Resume</button></div>
    <div class="stopbar"><button class="stop" id="stop">STOP</button></div>`;
  $("#pause").onclick = () => runner.pause();
  $("#resume").onclick = () => runner.resume();
  $("#stop").onclick = () => runner.stop();
}

function render() {
  if (!runner || !$("#speed")) return;
  const s = runner.status();
  const t = s.telemetry || {};
  $("#plan").textContent = `${s.plan} · ${s.state}`;
  $("#speed").textContent = s.planSpeedKmh.toFixed(1);
  $("#speedlbl").textContent = Math.abs(s.targetSpeedKmh - s.planSpeedKmh) > 0.005 ? `km/h plan (console ${s.targetSpeedKmh.toFixed(2)})` : "km/h target";
  $("#incl").textContent = s.targetInclinePct.toFixed(1);
  $("#left").textContent = s.stepRemainingS === null ? "-" : fmt(s.stepRemainingS);
  $("#step").textContent = s.stepName ? `Step ${Math.min(s.stepIndex + 1, s.stepCount)}/${s.stepCount}: ${s.stepName}` : "";
  $("#clock").textContent = `${fmt(s.elapsedS)} / ${fmt(s.totalS)}`;
  $("#bar").style.width = `${s.totalS ? Math.min(100, (s.elapsedS / s.totalS) * 100) : 0}%`;
  $("#belt").textContent = t.speed_kmh !== undefined ? `Belt ${t.speed_kmh.toFixed(1)} km/h, incline ${(t.incline_pct ?? 0).toFixed(1)}%` : "";
  $("#msgs").innerHTML = s.notes.map((n) => `<div class="note${/BELT MAY STILL|disconnected|No data|stopped reporting/.test(n) ? " alert" : ""}">${esc(n)}</div>`).join("");
}

function finished() {
  const s = runner.status();
  const bad = s.state === State.ERROR;
  const stuck = s.notes.some((n) => /BELT MAY STILL/.test(n));
  const msg = bad ? `Error: ${s.error}` : s.state === State.FINISHED ? "Workout finished." : "Workout stopped.";
  app.innerHTML = `
    <h2>${esc(msg)}</h2>
    ${stuck ? `<div class="note alert">THE BELT MAY STILL BE RUNNING. Press STOP on the console or pull the safety key now.</div>` : ""}
    ${s.notes.map((n) => `<div class="note">${esc(n)}</div>`).join("")}
    <p class="muted">${fmt(s.elapsedS)} of ${fmt(s.totalS)} completed.</p>
    ${bad && /stopped reporting|no reply/.test(s.error) ? `<div class="note alert">The console stopped responding. Press STOP on the console. Before the next run, switch the treadmill off at the power switch for 10 seconds.</div>` : ""}
    <p class="muted">If the console shows LUBE, press any key to clear it before the next run.</p>
    <details><summary>Diagnostic log</summary>
      <textarea id="log" readonly rows="10" style="width:100%;font:11px monospace"></textarea>
      <button id="copy">Copy log</button></details>
    <p><button class="primary" id="done">Done</button></p>`;
  const logText = (tm && tm.logText ? tm.logText() : "(no log in demo mode)") + "\n--\n" + s.notes.join("\n");
  $("#log").value = logText;
  $("#copy").onclick = async () => {
    try { await navigator.clipboard.writeText(logText); $("#copy").textContent = "Copied"; }
    catch (_) { $("#log").select(); $("#copy").textContent = "Press and hold the text, then Copy"; }
  };
  $("#done").onclick = home;
}

// ---------- keep the screen on (iOS suspends Bluetooth timers when the phone locks) ----------

async function keepAwake() {
  try {
    if ("wakeLock" in navigator) {
      wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch (_) { /* not available, the freeze note will report any gap */ }
}
function releaseAwake() {
  try { wakeLock?.release(); } catch (_) { /* ignore */ }
  wakeLock = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && runner && [State.RUNNING, State.PAUSED].includes(runner.state)) keepAwake();
});

window.__tb = { get runner() { return runner; }, get plans() { return plans; }, get beeps() { return beeps; } }; // for tests
home();
