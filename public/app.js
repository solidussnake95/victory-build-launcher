/* Victory Build Launcher — UI logic (no framework, no build step) */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let STATE = null;
let logEl = null;
let saveTimer = null;
let previewTimer = null;

const JOB_BUTTONS = [
  "#buildBtn",
  "#cloneBtn",
  "#updateBtn",
  "#runBtn",
  "#prepToolchainBtn",
  "#prepHooksBtn",
  "#checkConfigBtn",
  "#shadersBtn",
  "#warmBtn"
];

/* --------------------------------------------------------------------- api */

async function api(pathname, body) {
  const options = body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  };
  const res = await fetch(pathname, options);
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));
}

function bytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/* ------------------------------------------------------------------ config */

function collectConfig() {
  const resolution = $("#runResolution").value;
  const output = resolution === "custom" ? $("#runOutput").value.trim() : resolution;
  return {
    profileId: $("#profileId").value,
    engine: $("#engine").value,
    repoUrl: $("#repoUrl").value.trim(),
    branch: $("#branch").value.trim(),
    repoDir: $("#repoDir").value.trim(),
    binary: $("#binary").value.trim(),
    gameDir: $("#gameDir").value.trim(),
    gameExe: $("#gameExe").value.trim(),
    fidelityfxDir: $("#fidelityfxDir").value.trim(),
    cacheDir: $("#cacheDir").value.trim(),
    dataDir: $("#dataDir").value.trim(),
    build: {
      profile: $("#buildProfile").value,
      features: $("#buildFeatures").value.trim(),
      package: $("#buildPackage").value.trim(),
      locked: $("#buildLocked").checked,
      jobs: $("#buildJobs").value.trim()
    },
    run: {
      build: $("#runBuild").value,
      mode: $("#runMode").value,
      safe: $("#runSafe").checked,
      rayTracing: $("#runRay").checked,
      fullscreen: $("#runFullscreen").checked,
      fsr4k: $("#runFsr").value,
      console: $("#runConsole").value,
      flags: $$("[data-flag]").filter((el) => el.checked).map((el) => el.dataset.flag),
      values: {
        VICTORY_OUTPUT: output,
        VICTORY_FRAME_INTERVAL_MS: $("#runFrame").value.trim(),
        VICTORY_AMBIENT_SETTLE: $("#runAmbient").value.trim(),
        VICTORY_D3D12_DRED: $("#runDred").value
      },
      envText: $("#runEnvExtra").value
    }
  };
}

function fillConfig(cfg) {
  $("#profileId").value = cfg.profileId || "custom";
  $("#engine").value = cfg.engine === "xcl" ? "xcl" : "victory";
  $("#repoUrl").value = cfg.repoUrl || "";
  $("#branch").value = cfg.branch || "";
  $("#repoDir").value = cfg.repoDir || "";
  $("#binary").value = cfg.binary || "";
  $("#gameDir").value = cfg.gameDir || "";
  $("#gameExe").value = cfg.gameExe || "";
  $("#fidelityfxDir").value = cfg.fidelityfxDir || "";
  $("#cacheDir").value = cfg.cacheDir || "";
  $("#dataDir").value = cfg.dataDir || "";

  $("#buildProfile").value = cfg.build?.profile || "diag";
  $("#buildFeatures").value = cfg.build?.features ?? "diagnostics";
  $("#buildPackage").value = cfg.build?.package ?? "victory";
  $("#buildLocked").checked = cfg.build?.locked !== false;
  $("#buildJobs").value = cfg.build?.jobs || "";

  $("#runBuild").value = cfg.run?.build === "release" ? "release" : "diag";
  $("#runMode").value = cfg.run?.mode === "direct" ? "direct" : "script";
  $("#runSafe").checked = Boolean(cfg.run?.safe);
  $("#runRay").checked = Boolean(cfg.run?.rayTracing);
  $("#runFsr").value = cfg.run?.fsr4k || "";
  $("#runConsole").value = cfg.run?.console || "";
  const output = cfg.run?.values?.VICTORY_OUTPUT || "";
  const presets = ["1920x1080", "2560x1440", "3840x2160"];
  $("#runResolution").value = presets.includes(output) ? output : output ? "custom" : "";
  $("#runOutput").value = presets.includes(output) ? "" : output;
  $("#runOutputWrap").classList.toggle("hidden", $("#runResolution").value !== "custom");
  $("#runFullscreen").checked = Boolean(cfg.run?.fullscreen);
  $("#runFrame").value = cfg.run?.values?.VICTORY_FRAME_INTERVAL_MS || "";
  $("#runAmbient").value = cfg.run?.values?.VICTORY_AMBIENT_SETTLE || "";
  $("#runDred").value = cfg.run?.values?.VICTORY_D3D12_DRED || "";
  $("#runEnvExtra").value = cfg.run?.envText || "";

  const flags = Array.isArray(cfg.run?.flags) ? cfg.run.flags : [];
  for (const el of $$("[data-flag]")) el.checked = flags.includes(el.dataset.flag);

  highlightPreset();
  applyEngineUI();
}

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const config = collectConfig();
    const writeToml = config.engine === "victory" && Boolean(config.gameDir) && Boolean(STATE?.repo?.exists);
    try {
      const res = await api("/api/config", { config, writeToml });
      if (writeToml && res.toml) $("#tomlOut").textContent = res.toml;
    } catch (err) {
      console.warn("persist failed", err);
    }
  }, 500);
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    updateBuildPreview();
    updateRunPreview();
  }, 400);
}

/* ------------------------------------------------------------------ render */

function renderProfiles(profiles) {
  const select = $("#profileId");
  select.innerHTML = "";
  for (const key of Object.keys(profiles)) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = profiles[key].name;
    select.appendChild(option);
  }
}

function upscalerText(repo) {
  const up = repo?.upscalers;
  if (!up) return "—";
  const bits = [];
  if (up.native) bits.push('<span class="ok">the game’s own AMD FSR 4</span>');
  else if (up.fsr) bits.push('<span class="ok">AMD FSR 4.1.2</span> <span class="muted">(FSR 3.1 on cards without FSR 4)</span>');
  if (up.dlss) {
    bits.push(`<span class="ok">DLSS</span>${up.dlssVars?.length ? ` <span dir="ltr" class="muted">${esc(up.dlssVars.join(", "))}</span>` : ""}`);
  }
  return bits.length ? bits.join(" · ") : '<span class="bad">no upscaler found</span>';
}

function applyTomlNote(repo) {
  const el = $("#ffxTomlNote");
  if (!el) return;
  const keys = repo?.tomlKeys;
  const missing = Boolean(repo?.exists) && Array.isArray(keys) && !keys.includes("fidelityfx_dir");
  el.classList.toggle("hidden", !missing);
  if (missing) {
    el.textContent =
      "This branch's victory.toml does not accept fidelityfx_dir (its parser refuses unknown fields), so the file is written with game_dir only and the FSR folder reaches the game as VICTORY_FIDELITYFX_DIR.";
  }
}

function applyUpscalerUI(repo) {
  const up = repo?.upscalers || {};
  const supported = Boolean(up.fsr || up.native);
  const select = $("#runFsr");
  const dir = $("#fidelityfxDir");
  if (select) select.disabled = !supported;
  if (dir) dir.disabled = !supported;

  const note = $("#upscalerNote");
  if (!note) return;
  let text;
  if (up.native) {
    text = "XCL runs the game’s own AMD FSR 4 console DLL. There is no FSR switch to set and nothing to point at.";
  } else if (up.fsr) {
    text = up.documented
      ? "This project documents AMD FSR 4.1.2 (FSR 3.1 where the card has no FSR 4). Point “FSR 4.1.2” in Setup at the folder holding amd_fidelityfx_upscaler_dx12.dll."
      : "FidelityFX is present in this project’s sources even though its docs do not mention it, so FSR 4.1.2 is available; the run log says if the AMD DLL is missing.";
  } else if (repo?.exists) {
    text = "No FidelityFX/FSR reference in this repository’s docs or sources, so the switch is disabled. Some forks keep FSR only on their release branch (for Belobug that is a-publier, not main).";
  } else {
    text = "Build a project first — its upscaler support is read from the repository.";
  }
  if (up.dlss) {
    text += ` DLSS: this project handles it itself${up.dlssVars?.length ? ` — variables ${up.dlssVars.join(", ")}` : ""}.`;
  } else if (supported) {
    text += " DLSS is not implemented by these layers (no NGX path), so there is no DLSS switch.";
  }
  note.textContent = text;
}

function renderRepo(repo) {
  applyUpscalerUI(repo);
  applyTomlNote(repo);
  if (!repo || !repo.exists) {
    $("#repoInfo").innerHTML = `<p class="muted">No repository at: <span dir="ltr">${esc(repo?.dir || "—")}</span></p>`;
    $("#repoPill").textContent = "Repo: not cloned";
    $("#repoPill").className = "pill bad";
    return;
  }
  const built = repo.builds?.diag?.exists || repo.builds?.release?.exists;
  $("#repoPill").textContent = repo.isRepo
    ? `Repo: ${repo.branch || "—"} @ ${repo.commit || "—"}${repo.dirty ? ` (+${repo.dirty})` : ""}`
    : "Repo: folder only";
  $("#repoPill").className = `pill ${repo.isRepo ? (built ? "ok" : "") : "bad"}`;

  const rows = [
    ["Path", `<span dir="ltr">${esc(repo.dir)}</span>`],
    ["git repository", repo.isRepo ? '<span class="ok">yes</span>' : '<span class="bad">no</span>'],
    ["Branch", esc(repo.branch || "—")],
    ["Last commit", repo.commit ? `<span dir="ltr">${esc(repo.commit)}</span> — ${esc(repo.subject || "")}` : "—"],
    ["Commit date", esc((repo.date || "").slice(0, 19).replace("T", " ") || "—")],
    ["Local changes", repo.dirty ? `<span class="bad">${repo.dirty} file(s)</span>` : '<span class="ok">clean</span>'],
    ["victory.toml", repo.hasToml ? '<span class="ok">present</span>' : '<span class="bad">missing</span>'],
    ["scripts/play.ps1", repo.hasPlay ? '<span class="ok">present</span>' : '<span class="bad">missing</span>'],
    ["Engine (detected)", repo.detectedEngine ? `<span class="ok">${repo.detectedEngine === "xcl" ? "XCL" : "VIctory"}</span>` : "—"],
    ["Upscaler", upscalerText(repo)],
    ["Pinned toolchain", repo.toolchain ? `<span dir="ltr">${esc(repo.toolchain)}</span>` : "—"]
  ];
  $("#repoInfo").innerHTML = rows
    .map(([k, v]) => `<div class="k">${k}</div><div class="v">${v}</div>`)
    .join("");
}

function renderBuilds(builds) {
  const grid = $("#buildCards");
  if (!builds) {
    grid.innerHTML = '<p class="muted">—</p>';
    return;
  }
  const labels = { diag: "Diagnostic (diag)", release: "Release", dev: "Debug (dev)" };
  grid.innerHTML = Object.keys(labels)
    .map((key) => {
      const b = builds[key] || { exists: false, path: "" };
      const when = b.exists ? new Date(b.mtime).toLocaleString() : "—";
      return `
        <div class="build-card">
          <div class="bc-head">
            <span class="bc-name">${labels[key]}</span>
            <span class="badge ${b.exists ? "ok" : ""}">${b.exists ? "built" : "not built"}</span>
          </div>
          <span class="bc-path" dir="ltr">${esc(b.path)}</span>
          <span class="muted">${b.exists ? `${bytes(b.size)} · ${esc(when)}` : "Build it from the Build tab"}</span>
        </div>`;
    })
    .join("");

  const diag = builds.diag?.exists;
  const release = builds.release?.exists;
  $("#buildPill").textContent = diag
    ? "Build: diag ready"
    : release
      ? "Build: release ready"
      : "Build: nothing built";
  $("#buildPill").className = `pill ${diag || release ? "ok" : ""}`;
}

function installTarget(item) {
  if (item.status !== "fail") return null;
  if (item.id === "rustup") return { id: "Rustlang.Rustup", name: "Rustup" };
  if (item.id === "git") return { id: "Git.Git", name: "Git" };
  return null;
}

async function loadChecks(force) {
  const grid = $("#checkGrid");
  grid.innerHTML = '<div class="check skeleton">Checking…</div>';
  try {
    const data = await api(`/api/system${force ? "?force=1" : ""}`);
    grid.innerHTML = data.items
      .map((item) => {
        const install = installTarget(item);
        const sources = Array.isArray(item.sources) ? item.sources : [];
        const links = sources.length
          ? `<div class="check-links">${sources
              .map(
                (source) =>
                  `<a class="btn ghost small" href="${esc(source.url)}" target="_blank" rel="noreferrer">Download · ${esc(source.label)}</a>`
              )
              .join("")}</div>`
          : "";
        return `
        <div class="check">
          <span class="dot ${item.status}"></span>
          <div class="check-body">
            <div class="check-title">${esc(item.label)}</div>
            <div class="check-value">${esc(item.value)}</div>
            ${item.hint ? `<div class="check-hint">${esc(item.hint)}</div>` : ""}
            ${install ? `<button class="btn ghost small install" data-install="${install.id}">Install ${install.name}</button>` : ""}
            ${links}
          </div>
        </div>`;
      })
      .join("");
  } catch (err) {
    grid.innerHTML = `<div class="check"><span class="dot fail"></span><div class="check-body">
      <div class="check-title">Check failed</div><div class="check-value">${esc(err.message)}</div></div></div>`;
  }
}

/* -------------------------------------------------------------------- jobs */

function setJob(job) {
  const running = Boolean(job && job.running);
  const dot = $("#jobDot");
  dot.className = "dot" + (running ? " run" : job ? (job.code === 0 ? " ok" : " fail") : "");
  $("#jobLabel").textContent = job
    ? `${job.label}${running ? " — running…" : ""}`
    : "No job running";
  $("#jobCode").textContent = job && !running ? `exit ${job.code}` : "";
  for (const id of JOB_BUTTONS) {
    const el = $(id);
    if (el) el.disabled = running;
  }
  $("#stopBtn").disabled = !running;
  $("#stopRunBtn").disabled = !running;
  $("#stopBtnTop").disabled = !running;
}

function appendLog(lines) {
  if (!logEl) return;
  const fragment = document.createDocumentFragment();
  for (const line of lines) {
    const span = document.createElement("span");
    span.className = line.stream === "err" ? "l-err" : line.stream === "system" ? "l-sys" : "l-out";
    span.textContent = `${line.text}\n`;
    fragment.appendChild(span);
  }
  logEl.appendChild(fragment);
  while (logEl.childNodes.length > 4000) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}

function note(text, stream = "system") {
  appendLog([{ stream, text }]);
}

async function runJob(kind, extra) {
  try {
    const data = await api("/api/job", { kind, config: collectConfig(), ...(extra || {}) });
    if (data.job) setJob(data.job);
    return data;
  } catch (err) {
    note(`⚠ ${err.message}`, "err");
    return null;
  }
}

async function detectAndApplyEngine() {
  try {
    const state = await api("/api/state");
    const detected = state.repo?.detectedEngine;
    if (!detected || $("#engine").value === detected) return;
    $("#engine").value = detected;
    applyEngineUI();
    persist();
    schedulePreview();
    note(`Detected engine: ${detected === "xcl" ? "XCL" : "VIctory"}. Build and run now follow it.`);
  } catch (err) {
    console.warn(err);
  }
}

async function loadInstalled() {
  const list = $("#installedList");
  if (!list) return;
  try {
    const data = await api("/api/installed");
    renderInstalled(data.copies || []);
  } catch (err) {
    list.innerHTML = `<p class="muted">${esc(err.message)}</p>`;
  }
}

function renderInstalled(copies) {
  const list = $("#installedList");
  if (!copies.length) {
    list.innerHTML = '<p class="muted">No clone here yet — pick a project below and press Build, or register a build you already have with “Install my own copy”.</p>';
    return;
  }
  list.innerHTML = copies
    .map((copy) => {
      const built = copy.built?.length ? `built: ${copy.built.join(" · ")}` : "not built";
      const when = (copy.date || "").slice(0, 10);
      return `
      <div class="installed-row ${copy.current ? "current" : ""}">
        <div class="installed-main">
          <span class="installed-name">${esc(copy.name)}</span>
          <span class="installed-meta" dir="ltr">${esc(copy.dir)}</span>
          <span class="installed-meta">${esc(copy.branch || "?")} @ ${esc(copy.commit || "—")}${when ? ` · ${esc(when)}` : ""}</span>
        </div>
        <div class="installed-tags">
          <span class="tag ${copy.built?.length ? "ok" : ""}">${esc(built)}</span>
          <span class="tag">${copy.engine === "xcl" ? "XCL" : "VIctory"}</span>
          ${copy.extra ? '<span class="tag">registered</span>' : ""}
          ${copy.current ? '<span class="tag ok">current</span>' : `<button class="btn ghost small" data-switch="${esc(copy.dir)}">Switch</button>`}
          ${copy.extra && !copy.current ? `<button class="btn ghost small" data-unregister="${esc(copy.dir)}" data-name="${esc(copy.name)}">Forget</button>` : ""}
          <button class="btn ghost small danger" data-remove="${esc(copy.dir)}" data-name="${esc(copy.name)}">Remove</button>
        </div>
      </div>`;
    })
    .join("");
}

async function registerCopy() {
  try {
    const picked = await api("/api/browse", { kind: "folder", initial: "" });
    if (!picked?.path) return;
    const res = await api("/api/register-copy", { dir: picked.path });
    renderInstalled(res.copies || []);
    note(`Registered ${picked.path} as an installed copy (${res.engine === "xcl" ? "XCL" : "VIctory"}). Switch to it to use it.`);
    loadChecks(true);
  } catch (err) {
    note(`⚠ ${err.message}`, "err");
  }
}

async function forgetCopy(dir, name) {
  const label = name || dir;
  const ok = window.confirm(
    `Forget ${label}?\n\n${dir}\n\nThe folder and its builds stay on disk; it just stops appearing in this list.`
  );
  if (!ok) return;
  try {
    const res = await api("/api/unregister-copy", { dir });
    renderInstalled(res.copies || []);
    note(`Forgot ${label}. The folder is still on disk.`);
  } catch (err) {
    note(`⚠ ${err.message}`, "err");
  }
}

async function removeCopy(dir, name) {
  const label = name || dir;
  const ok = window.confirm(
    `Remove ${label} from this PC?\n\n${dir}\n\nThe whole folder is deleted, including its builds and target\\ — this cannot be undone.`
  );
  if (!ok) return;
  try {
    const res = await api("/api/remove-copy", { dir });
    renderInstalled(res.copies || []);
    note(`Removed ${label}.`);
    loadChecks();
  } catch (err) {
    note(`⚠ ${err.message}`, "err");
  }
}

async function switchCopy(dir) {
  try {
    const res = await api("/api/switch", { dir });
    STATE = await api("/api/state");
    fillConfig(res.config);
    renderRepo(STATE.repo);
    renderBuilds(STATE.repo.builds);
    $("#tomlOut").textContent = STATE.toml;
    $("#profileId").value = "custom";
    note(`Switched to ${res.repo.dir}`);
    updateBuildPreview();
    updateRunPreview();
    loadInstalled();
    checkUpdates(true);
  } catch (err) {
    note(`⚠ ${err.message}`, "err");
  }
}

async function refreshDerived() {
  try {
    STATE = await api("/api/state");
    renderRepo(STATE.repo);
    renderBuilds(STATE.repo.builds);
    $("#tomlOut").textContent = STATE.toml;
    setJob(STATE.job);
    if (STATE.update) renderUpdate(STATE.update);
  } catch (err) {
    console.warn(err);
  }
}

/* --------------------------------------------------------------- updates */

function relTime(iso) {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const diff = Math.round((Date.now() - t) / 1000);
  if (diff < 60) return "just now";
  const mins = Math.round(diff / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d ago`;
  return new Date(t).toLocaleDateString();
}

function renderUpdate(data) {
  const box = $("#updateBox");
  const pill = $("#updatePill");
  if (!box) return;

  if (!data) {
    pill.textContent = "Updates: —";
    pill.className = "pill";
    box.innerHTML = '<p class="muted">Not checked yet.</p>';
    return;
  }

  if (data.skipped) {
    pill.textContent = "Updates: —";
    pill.className = "pill";
    box.innerHTML = '<p class="muted">Clone the repository first; this then checks the remote for new commits.</p>';
    return;
  }

  if (!data.ok) {
    pill.textContent = "Updates: unknown";
    pill.className = "pill bad";
    box.innerHTML = `<p class="muted">⚠ ${esc(data.error || "Could not reach the remote.")}</p>`;
    return;
  }

  const checked = esc(relTime(new Date(data.checkedAt).toISOString()));

  if (data.behind > 0) {
    const n = data.behind;
    pill.textContent = `Updates: ${n} new`;
    pill.className = "pill bad";
    const list = data.commits
      .map(
        (c) => `<li class="commit">
          <span class="hash">${esc(c.hash)}</span>
          <span class="subject">${esc(c.subject)}</span>
          <span class="meta">${esc(relTime(c.date))}</span>
        </li>`
      )
      .join("");
    box.innerHTML = `
      <p class="up-warn"><strong>${n} new commit${n === 1 ? "" : "s"}</strong> on <span dir="ltr">${esc(data.upstream)}</span>.
        Use <strong>Update</strong> above to pull them.${data.ahead ? ` Your branch also has ${data.ahead} local commit${data.ahead === 1 ? "" : "s"}.` : ""}</p>
      <ul class="commit-list">${list}</ul>
      <p class="hint">Checked ${checked}${n > data.commits.length ? ` · showing the newest ${data.commits.length}` : ""}.</p>`;
    return;
  }

  pill.textContent = "Updates: up to date";
  pill.className = "pill ok";
  box.innerHTML = `
    <p class="up-good">Up to date with <span dir="ltr">${esc(data.upstream)}</span>${data.ahead ? ` · ${data.ahead} local commit(s) not pushed` : ""}.</p>
    <p class="hint">Checked ${checked}. This runs again when you open the launcher, after an update, and every 10 minutes.</p>`;
}

async function checkUpdates(force) {
  const btn = $("#checkUpdatesBtn");
  if (btn) btn.disabled = true;
  try {
    const data = await api(`/api/update-check${force ? "?force=1" : ""}`);
    renderUpdate(data);
    return data;
  } catch (err) {
    const box = $("#updateBox");
    if (box) box.innerHTML = `<p class="muted">⚠ ${esc(err.message)}</p>`;
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* --------------------------------------------------------------- projects */

let projectsData = null;
let projectFilter = "all";

function compactNumber(n) {
  if (n === null || n === undefined) return "—";
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

function stabilityLabel(value) {
  if (value === null || value === undefined || value === "unknown") return "Unknown";
  const n = Number(value);
  if (Number.isNaN(n)) return String(value);
  if (n >= 0.95) return "Stable";
  if (n >= 0.8) return "Rarely crashes";
  if (n >= 0.6) return "Crashes sometimes";
  return "Fragile";
}

function metricBar(label, value) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return `<div class="metric"><span>${label}</span><span class="bar"><i style="width:${pct}%"></i></span><b>${pct}%</b></div>`;
}

function matchesGpu(project) {
  if (projectFilter === "all") return true;
  return (project.gpu || []).map((gpu) => String(gpu).toLowerCase()).includes(projectFilter);
}

function renderProjects(data) {
  const meta = $("#projectsMeta");
  const list = $("#projectList");
  const shown = data.projects.filter(matchesGpu);

  meta.textContent = [
    `${shown.length} of ${data.projects.length} projects`,
    data.tracker ? "progress from PortWatch" : "PortWatch metrics unavailable",
    data.githubLive ? "GitHub live" : "GitHub unavailable",
    data.trackerUpdated ? `site updated ${relTime(new Date(data.trackerUpdated).toISOString())}` : "",
    `checked ${relTime(new Date(data.checkedAt).toISOString())}`
  ]
    .filter(Boolean)
    .join(" · ");

  if (!shown.length) {
    list.innerHTML = '<div class="check skeleton">No project matches this filter.</div>';
    return;
  }

  list.innerHTML = shown
    .map((project, index) => {
      const steps = data.milestones
        .map((milestone, i) => `<span class="lstep${project.steps[i] ? " on" : ""}">${esc(milestone.label)}</span>`)
        .join("");
      const width = Math.round(project.score ?? 0);

      const tags = [`<span class="tag">${esc(project.approach || "Layer")}</span>`];
      if (project.engine === "xcl") tags.push('<span class="tag ok">XCL</span>');
      if (project.nativeUpscaler) tags.push('<span class="tag">FSR (game’s own)</span>');
      else if (project.upscalers?.length) tags.push('<span class="tag">FSR 4.1.2</span>');
      if (project.gpu?.length) tags.push(`<span class="tag">${esc(project.gpu.join(" · "))}</span>`);
      if (project.verification === "portwatch") tags.push('<span class="tag ok">verified</span>');
      else if (project.verification === "self-reported") tags.push('<span class="tag">self-reported</span>');
      if (project.nuked) tags.push('<span class="tag danger">taken down</span>');
      if (project.current) tags.push('<span class="tag cur">current</span>');

      const metrics = [];
      if (project.story !== null) metrics.push(metricBar("Story", project.story));
      if (project.render !== null) metrics.push(metricBar("Rendering", project.render));
      metrics.push(
        `<div class="metric"><span>Performance</span><b>${project.fps !== null ? `${esc(project.fps)} FPS` : "—"}</b></div>`
      );
      metrics.push(`<div class="metric"><span>Stability</span><b>${esc(stabilityLabel(project.stability))}</b></div>`);

      const requirements = Array.isArray(project.requirements) ? project.requirements : [];
      const reqs = requirements.length
        ? `<details class="reqs">
            <summary>Recommended requirements</summary>
            <dl class="req-list">${requirements
              .map((item) => `<dt>${esc(item.label)}</dt><dd>${esc(item.value)}</dd>`)
              .join("")}</dl>
            <p class="req-src">${project.localClone ? "Read from the local clone's README" : "Read from the repository's README"}</p>
          </details>`
        : '<p class="req-src">This README does not list requirements.</p>';

      return `
        <article class="project-card${project.current ? " current" : ""}">
          <div class="pc-rank">${index + 1}</div>
          <div class="pc-main">
            <div class="pc-head"><h3>${esc(project.name)}</h3>${tags.join("")}</div>
            <a class="pc-repo" href="${esc(project.url)}" target="_blank" rel="noreferrer">${esc(project.repo)}</a>
            <div class="ladder-bar"><i style="width:${width}%"></i></div>
            <div class="ladder-steps">${steps}</div>
            <div class="metrics">${metrics.join("")}</div>
            ${reqs}
          </div>
          <div class="pc-side">
            <span class="pc-score" title="PortWatch score: how close this is to playing the game, start to finish">${project.score !== null && project.score !== undefined ? `${Math.round(project.score)}%` : "—"}</span>
            <span class="pc-reached">${esc(project.reachedLabel || "")}</span>
            <span class="pc-stars">★ ${compactNumber(project.stars)}</span>
            <span>pushed ${esc(relTime(project.pushedAt))}</span>
            ${project.commits7d !== null ? `<span>${project.commits7d >= 100 ? "100+" : project.commits7d} commits / 7d</span>` : ""}
            ${project.behind > 0 ? `<span class="up-warn">${project.behind} new commit(s)</span>` : ""}
            ${project.archived ? '<span class="up-warn">archived</span>' : ""}
            <div class="actions">
              <button class="btn small" data-build="${esc(project.repo)}">Build</button>
              <a class="btn ghost small" href="${esc(project.url)}" target="_blank" rel="noreferrer">GitHub</a>
              ${project.localClonePath && !project.current ? `<button class="btn ghost small danger" data-remove-copy="${esc(project.localClonePath)}" data-name="${esc(project.repo.split("/")[1])}">Remove copy</button>` : ""}
            </div>
          </div>
        </article>`;
    })
    .join("");
}

async function loadProjects(force) {
  const btn = $("#refreshProjectsBtn");
  const list = $("#projectList");
  if (btn) btn.disabled = true;
  if (!projectsData) list.innerHTML = '<div class="check skeleton">Loading projects…</div>';
  try {
    const data = await api(`/api/projects${force ? "?force=1" : ""}`);
    projectsData = data;
    renderProjects(data);
  } catch (err) {
    list.innerHTML = `<div class="check"><span class="dot fail"></span><div class="check-body">
      <div class="check-title">Could not load projects</div>
      <div class="check-value">${esc(err.message)}</div></div></div>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

function applyEngineUI() {
  const engine = $("#engine")?.value || "victory";
  const isXcl = engine === "xcl";

  for (const el of $$(".victory-only")) {
    // The custom-size field hides on its own whenever Resolution is a preset, so
    // this must not un-hide it — only close it for XCL.
    if (el.id === "runOutputWrap") {
      if (isXcl) el.classList.add("hidden");
      continue;
    }
    el.classList.toggle("hidden", isXcl);
  }
  for (const id of ["#buildNote", "#xclRunNote", "#xclConfigNote"]) {
    const el = $(id);
    if (el) el.classList.toggle("hidden", !isXcl);
  }
  // XCL has no xtask, so its repository hooks command would always fail.
  for (const id of ["#tomlCard", "#checkConfigBtn", "#warmBtn", "#prepHooksBtn", "#prepHooksHint"]) {
    const el = $(id);
    if (el) el.classList.toggle("hidden", isXcl);
  }
  for (const id of ["#buildProfile", "#buildFeatures", "#buildPackage"]) {
    const el = $(id);
    if (el) el.disabled = isXcl;
  }
  applyUpscalerUI(STATE?.repo);
}

function applyRecipe(project) {
  $("#profileId").value = "custom";
  $("#engine").value = project.engine === "xcl" ? "xcl" : "victory";
  $("#repoUrl").value = `${project.url}.git`;
  $("#branch").value = project.branch || "";
  $("#buildPackage").value = project.package || "";
  $("#buildProfile").value = project.profile || "release";
  $("#buildFeatures").value = project.features || "";
  $("#runBuild").value = project.profile === "diag" ? "diag" : "release";
  const base = (STATE?.launcherDir || "").replace(/[\\/]+$/, "");
  if (base) $("#repoDir").value = `${base}\\projects\\${project.repo.split("/")[1]}`;
  $("#profileNote").textContent = project.summary || "";
  highlightPreset();
  applyEngineUI();
  persist();
  schedulePreview();
}

async function buildProject(repo) {
  const project = projectsData?.projects.find((entry) => entry.repo === repo);
  if (!project) return;
  applyRecipe(project);
  const tab = $('.tab-btn[data-tab="build"]');
  if (tab) tab.click();
  note(
    `Building ${project.repo}: ${project.profile} profile${project.features ? ` with ${project.features}` : ""}.`
  );
  await runJob("install-build");
}

async function updateBuildPreview() {
  try {
    const data = await api("/api/preview", { kind: "build", config: collectConfig() });
    $("#buildPreview").textContent = data.error ? `⚠ ${data.error}` : data.display;
  } catch (err) {
    $("#buildPreview").textContent = `⚠ ${err.message}`;
  }
}

async function updateRunPreview() {
  try {
    const data = await api("/api/preview", { kind: "run", config: collectConfig() });
    const el = $("#runPreview");
    if (data.error) {
      el.textContent = `⚠ ${data.error}`;
      return;
    }
    el.textContent =
      data.mode === "script"
        ? data.script
        : `${data.display}\n\n${data.script || ""}`.trim();
  } catch (err) {
    $("#runPreview").textContent = `⚠ ${err.message}`;
  }
}

/* -------------------------------------------------------------------- bind */

function highlightPreset() {
  const current = $("#buildProfile").value;
  for (const el of $$(".preset")) el.classList.toggle("active", el.dataset.preset === current);
}

function bindUI() {
  for (const btn of $$(".tab-btn")) {
    btn.addEventListener("click", () => {
      for (const other of $$(".tab-btn")) other.classList.toggle("active", other === btn);
      for (const panel of $$(".panel")) panel.classList.toggle("active", panel.id === `panel-${btn.dataset.tab}`);
      if (btn.dataset.tab === "projects" && !projectsData) loadProjects(false);
    });
  }

  $("#recheckBtn").addEventListener("click", () => loadChecks(true));
  $("#checkUpdatesBtn").addEventListener("click", () => checkUpdates(true));
  $("#refreshProjectsBtn").addEventListener("click", () => loadProjects(true));

  for (const chip of $$("#projectFilters .chip")) {
    chip.addEventListener("click", () => {
      projectFilter = chip.dataset.gpu;
      for (const other of $$("#projectFilters .chip")) other.classList.toggle("active", other === chip);
      if (projectsData) renderProjects(projectsData);
    });
  }

  $("#projectList").addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove-copy]");
    if (remove) {
      removeCopy(remove.dataset.removeCopy, remove.dataset.name);
      return;
    }
    const buildButton = event.target.closest("[data-build]");
    if (buildButton) buildProject(buildButton.dataset.build);
  });

  $("#binaryClearBtn").addEventListener("click", () => {
    $("#binary").value = "";
    persist();
    schedulePreview();
    refreshDerived();
  });

  $("#checkGrid").addEventListener("click", (event) => {
    const button = event.target.closest("[data-install]");
    if (button) runJob("winget-install", { package: button.dataset.install });
  });

  $("#applyFullscreenBtn").addEventListener("click", async () => {
    try {
      await api("/api/borderless", {});
      note("Fullscreen helper started — it looks for the victory window for up to five minutes and logs to tmp\\borderless.log.");
    } catch (err) {
      note(`⚠ ${err.message}`, "err");
    }
  });

  $("#refreshInstalledBtn").addEventListener("click", () => loadInstalled());
  $("#registerCopyBtn").addEventListener("click", () => registerCopy());

  $("#installedList").addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove]");
    if (remove) {
      removeCopy(remove.dataset.remove, remove.dataset.name);
      return;
    }
    const forget = event.target.closest("[data-unregister]");
    if (forget) {
      forgetCopy(forget.dataset.unregister, forget.dataset.name);
      return;
    }
    const button = event.target.closest("[data-switch]");
    if (button) switchCopy(button.dataset.switch);
  });

  $("#dlFsrBtn").addEventListener("click", () => runJob("upscaler-download", { vendor: "fsr" }));
  $("#dlDlssBtn").addEventListener("click", () => runJob("upscaler-download", { vendor: "dlss" }));

  $("#profileId").addEventListener("change", () => {
    const profile = STATE?.profiles?.[$("#profileId").value];
    if (!profile) return;
    if (profile.repoUrl) $("#repoUrl").value = profile.repoUrl;
    if (profile.branch) $("#branch").value = profile.branch;
    if (profile.package) $("#buildPackage").value = profile.package;
    if (profile.features) $("#buildFeatures").value = profile.features;
    const base = (STATE?.launcherDir || "").replace(/[\\/]+$/, "");
    if (base && profile.folder) $("#repoDir").value = `${base}\\projects\\${profile.folder}`;
    $("#profileNote").textContent = profile.note || "";
    persist();
    schedulePreview();
  });

  for (const btn of $$("[data-browse]")) {
    btn.addEventListener("click", async () => {
      const target = $(btn.dataset.target);
      btn.disabled = true;
      try {
        const data = await api("/api/browse", {
          kind: btn.dataset.browse,
          initial: target.value.trim()
        });
        if (data.path) {
          target.value = data.path;
          target.dispatchEvent(new Event("change", { bubbles: true }));
          if (target.id === "gameDir") loadGameExes(data.path);
        }
      } catch (err) {
        note(`⚠ ${err.message}`, "err");
      } finally {
        btn.disabled = false;
      }
    });
  }

  $("#openRepoBtn").addEventListener("click", () => api("/api/open", { path: $("#repoDir").value.trim() }).catch(() => {}));
  $("#openGameBtn").addEventListener("click", () => api("/api/open", { path: $("#gameDir").value.trim() }).catch(() => {}));

  $("#cloneBtn").addEventListener("click", () => runJob("clone"));
  $("#updateBtn").addEventListener("click", () => runJob("update"));
  $("#prepToolchainBtn").addEventListener("click", () => runJob("toolchain"));
  $("#prepHooksBtn").addEventListener("click", () => runJob("hooks"));
  $("#buildBtn").addEventListener("click", () => runJob("build"));
  $("#runBtn").addEventListener("click", () => runJob("run"));
  $("#checkConfigBtn").addEventListener("click", () => runJob("config-check"));
  $("#warmBtn").addEventListener("click", () => runJob("warm"));
  $("#shadersBtn").addEventListener("click", () => runJob("shaders", { path: $("#shaderPath").value.trim() }));

  for (const id of ["#stopBtn", "#stopRunBtn", "#stopBtnTop"]) {
    $(id).addEventListener("click", async () => {
      try {
        await api("/api/stop", {});
      } catch (err) {
        note(`⚠ ${err.message}`, "err");
      }
    });
  }

  $("#clearLogBtn").addEventListener("click", () => {
    logEl.textContent = "";
  });

  for (const preset of $$(".preset")) {
    preset.addEventListener("click", () => {
      const value = preset.dataset.preset;
      $("#buildProfile").value = value;
      if (value === "release") {
        $("#buildFeatures").value = "";
        $("#runBuild").value = "release";
      } else {
        $("#buildFeatures").value = "diagnostics";
        $("#runBuild").value = "diag";
      }
      highlightPreset();
      persist();
      schedulePreview();
    });
  }

  $("#buildProfile").addEventListener("change", highlightPreset);

  $("#engine").addEventListener("change", () => {
    applyEngineUI();
    persist();
    schedulePreview();
  });

  $("#gameDir").addEventListener("change", () => loadGameExes($("#gameDir").value.trim()));

  $("#runResolution").addEventListener("change", () => {
    const custom = $("#runResolution").value === "custom";
    $("#runOutputWrap").classList.toggle("hidden", !custom);
    if (!custom) $("#runOutput").value = "";
    schedulePreview();
  });

  $("#gameExeSelect").addEventListener("change", () => {
    const value = $("#gameExeSelect").value;
    if (value) {
      $("#gameExe").value = value;
      persist();
      schedulePreview();
    }
  });

  for (const el of $$(".panel input, .panel select, .panel textarea")) {
    el.addEventListener("change", () => {
      persist();
      schedulePreview();
    });
  }
}

async function loadUpscalers() {
  try {
    const data = await api("/api/upscalers");
    renderUpscalers(data.upscalers);
  } catch (err) {
    console.warn("upscalers", err);
  }
}

function renderUpscalers(list) {
  const map = { fsr: "#upFsrState", dlss: "#upDlssState" };
  for (const [vendor, selector] of Object.entries(map)) {
    const el = $(selector);
    const info = list?.[vendor];
    if (!el || !info) continue;
    const link = document.querySelector(`[data-source="${vendor}"]`);
    if (link && info.source) link.href = info.source;
    if (info.installed) {
      const files = info.files.map((f) => `${f.name} (${bytes(f.size)})`).join(", ");
      el.className = "up-state ok";
      el.innerHTML = `installed: ${esc(files)} in <span dir="ltr">${esc(info.dir)}</span>${info.inUse ? " · <strong>in use</strong>" : ""}`;
    } else {
      el.className = "up-state";
      el.textContent = `not downloaded — ${info.expected} file${info.expected > 1 ? "s" : ""} will land in upscalers\\${vendor}`;
    }
  }
}

async function loadGameExes(dir) {
  if (!dir) return;
  const select = $("#gameExeSelect");
  try {
    const data = await api("/api/exes", { dir });
    if (!data.exes.length) {
      select.classList.add("hidden");
      return;
    }
    select.innerHTML =
      '<option value="">— pick an executable we found —</option>' +
      data.exes
        .map((exe) => `<option value="${esc(exe.path)}">${esc(exe.name)} (${bytes(exe.size)})</option>`)
        .join("");
    select.classList.remove("hidden");

    // Saves a step: when no executable is chosen yet, take the biggest one.
    if (!$("#gameExe").value.trim()) {
      const best = data.exes.reduce((a, b) => (a.size >= b.size ? a : b));
      $("#gameExe").value = best.path;
      select.value = best.path;
      persist();
      schedulePreview();
    }
  } catch {
    select.classList.add("hidden");
  }
}

function connectEvents() {
  const source = new EventSource("/api/events");
  source.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "log") appendLog(msg.lines);
    else if (msg.type === "job-start") setJob(msg.job);
    else if (msg.type === "job-end") {
      setJob(msg.job);
      refreshDerived();
      if (msg.job && (msg.job.kind === "clone" || msg.job.kind === "update")) {
        checkUpdates(true);
        loadInstalled();
      }
      if (msg.job && msg.job.kind === "clone") detectAndApplyEngine();
      if (msg.job && msg.job.kind === "winget-install") loadChecks(true);
      if (msg.job && msg.job.kind === "upscaler-download") {
        loadUpscalers();
        // The server may have changed the config (FSR folder); do not let a
        // pending form save overwrite it with the older values.
        clearTimeout(saveTimer);
        api("/api/state")
          .then((state) => {
            STATE = state;
            fillConfig(state.config);
            renderRepo(state.repo);
          })
          .catch(() => {});
      }
    }
  };
  source.onerror = () => {
    /* EventSource reconnects on its own */
  };
}

/* -------------------------------------------------------------------- init */

(async function init() {
  logEl = $("#log");
  bindUI();
  try {
    STATE = await api("/api/state");
  } catch (err) {
    note(`⚠ Could not load state: ${err.message}`, "err");
    return;
  }

  renderProfiles(STATE.profiles);
  fillConfig(STATE.config);
  renderRepo(STATE.repo);
  renderBuilds(STATE.repo.builds);
  $("#tomlOut").textContent = STATE.toml;
  if (STATE.config.gameDir && !STATE.config.gameExe) loadGameExes(STATE.config.gameDir);
  $("#profileNote").textContent = STATE.profiles[STATE.config.profileId]?.note || "";
  setJob(STATE.job);

  try {
    const logs = await api("/api/logs");
    if (logs.lines?.length) appendLog(logs.lines);
    if (logs.job) setJob(logs.job);
  } catch {
    /* ignore */
  }

  connectEvents();
  loadChecks(false);
  loadProjects(false);
  loadUpscalers();
  loadInstalled();
  updateBuildPreview();
  updateRunPreview();
  checkUpdates(false);
  setInterval(() => {
    if (!document.hidden) checkUpdates(false);
  }, 10 * 60 * 1000);

  // Keep the project list in step with PortWatch. The server revalidates the
  // tracker with an ETag, so an unchanged site costs a 304, not a download.
  setInterval(() => {
    if (!document.hidden) loadProjects(false);
  }, 60 * 1000);

  // Coming back to the window should not show a stale list.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) loadProjects(false);
  });
})();
