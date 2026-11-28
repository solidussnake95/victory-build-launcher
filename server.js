#!/usr/bin/env node
/**
 * Victory Build Launcher
 * A local, dependency-free launcher for VIctory-style compatibility layers
 * (Rust + Windows + Direct3D 12). It clones the repository, checks the
 * toolchain, writes victory.toml, streams a cargo build and starts the title
 * with the switches the project's own scripts/play.ps1 uses.
 */
import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { MILESTONES as PW_MILESTONES, scoreEffort, byStars } from "./public/scoring.js";

const pExec = promisify(execFile);
// Packaged builds run from a read-only app bundle, so the desktop shell points
// ROOT at a writable folder. Running `node server.js` keeps the old behaviour.
const CODE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.VICTORY_LAUNCHER_ROOT
  ? path.resolve(process.env.VICTORY_LAUNCHER_ROOT)
  : CODE_ROOT;
// The UI ships with the code; config, clones and temp scripts go to ROOT.
const PUBLIC = path.join(CODE_ROOT, "public");
const TMP = path.join(ROOT, "tmp");
const CONFIG_PATH = path.join(ROOT, "launcher.config.json");
const requestedPort = Number(process.env.VICTORY_LAUNCHER_PORT);
const PORT = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort < 65536 ? requestedPort : 8765;
const HOST = "127.0.0.1";
const isWin = process.platform === "win32";

// Vendor DLLs never live in the launcher folder: they are fetched from the
// vendor's repository on demand and stored in the user's data folder instead.
const DATA_ROOT = process.env.VICTORY_LAUNCHER_DATA
  ? path.resolve(process.env.VICTORY_LAUNCHER_DATA)
  : isWin && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "VictoryLauncher")
    : path.join(os.homedir(), ".victory-launcher");
const UPSCALERS = path.join(DATA_ROOT, "upscalers");

const VSW_HERE = "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe";

const PROFILES = {
  "belobug-amd": {
    id: "belobug-amd",
    name: "VIctory — Belobug AMD (RX 7900 XTX)",
    repoUrl: "https://github.com/Belobug/VIctory-Belobug-AMD.git",
    branch: "a-publier",
    folder: "VIctory-Belobug-AMD",
    package: "victory",
    features: "diagnostics",
    note: "The most active fork: renderer patches and frame-time work. Currently wants 64 GB of RAM."
  },
  "marvisak": {
    id: "marvisak",
    name: "VIctory — Marvisak (upstream)",
    repoUrl: "https://github.com/Marvisak/VIctory.git",
    branch: "main",
    folder: "VIctory",
    package: "victory",
    features: "diagnostics",
    note: "The original project: the loader, platform services, the Direct3D 12 back end and the shader recompiler."
  },
  "custom": {
    id: "custom",
    name: "Custom repository",
    repoUrl: "",
    branch: "",
    folder: "victory-build",
    package: "victory",
    features: "diagnostics",
    note: "Any VIctory fork: set the repository URL and branch, and change the package name if it differs."
  }
};

const DEFAULT_CONFIG = {
  profileId: "belobug-amd",
  engine: "victory",
  repoUrl: PROFILES["belobug-amd"].repoUrl,
  branch: PROFILES["belobug-amd"].branch,
  repoDir: path.join(ROOT, "projects", PROFILES["belobug-amd"].folder),
  binary: "",
  gameDir: "",
  gameExe: "",
  fidelityfxDir: "",
  cacheDir: "",
  dataDir: "",
  // Folders the user registered by hand ("Install my own copy"), so a build that
  // lives outside projects\ still shows up in Installed copies.
  extraCopies: [],
  build: { profile: "diag", features: "diagnostics", package: "victory", locked: true, jobs: "" },
  run: {
    build: "diag",
    mode: "script",
    safe: false,
    rayTracing: false,
    fullscreen: false,
    fsr4k: "",
    console: "",
    flags: [],
    values: { VICTORY_OUTPUT: "", VICTORY_FRAME_INTERVAL_MS: "", VICTORY_AMBIENT_SETTLE: "", VICTORY_D3D12_DRED: "" },
    envText: ""
  }
};

/* ------------------------------------------------------------------ config */

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadConfig() {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    stored = {};
  }
  const cfg = clone(DEFAULT_CONFIG);
  for (const key of Object.keys(cfg)) {
    if (stored[key] === undefined) continue;
    if (key === "build" || key === "run") {
      cfg[key] = { ...cfg[key], ...stored[key], values: { ...cfg[key].values, ...(stored[key].values || {}) } };
    } else if (Array.isArray(cfg[key])) {
      if (Array.isArray(stored[key])) cfg[key] = stored[key].filter((item) => typeof item === "string");
    } else if (typeof stored[key] === "string" || typeof stored[key] === "boolean") {
      cfg[key] = stored[key];
    }
  }
  return cfg;
}

let cfg = loadConfig();

// Earlier builds kept the downloaded DLLs next to server.js. Move them out and
// repoint the FSR folder, so the launcher folder stays free of vendor files.
function migrateLegacyUpscalers() {
  const legacy = path.join(ROOT, "upscalers");
  if (!fs.existsSync(legacy)) return;
  const move = (from, to) => {
    try {
      fs.renameSync(from, to);
    } catch {
      fs.copyFileSync(from, to);
      fs.unlinkSync(from);
    }
  };
  for (const vendor of Object.keys({ fsr: 1, dlss: 1 })) {
    const from = path.join(legacy, vendor);
    if (!fs.existsSync(from)) continue;
    const to = path.join(UPSCALERS, vendor);
    try {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) {
        const source = path.join(from, name);
        const target = path.join(to, name);
        if (!fs.existsSync(target)) move(source, target);
      }
    } catch (err) {
      console.error("cannot move upscaler files:", err.message);
    }
  }
  try {
    for (const vendor of fs.readdirSync(legacy)) {
      const dir = path.join(legacy, vendor);
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    }
    if (!fs.readdirSync(legacy).length) fs.rmdirSync(legacy);
  } catch {
    /* leave it if something is still there */
  }
  if (cfg.fidelityfxDir && path.resolve(cfg.fidelityfxDir).toLowerCase().startsWith(path.resolve(legacy).toLowerCase())) {
    cfg.fidelityfxDir = path.join(UPSCALERS, "fsr");
    saveConfig();
  }
}

function saveConfig() {
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  } catch (err) {
    console.error("cannot save config:", err.message);
  }
}

migrateLegacyUpscalers();

function normalizePath(p) {
  return String(p || "").trim().replace(/^"(.*)"$/, "$1");
}

function applyConfig(incoming) {
  if (!incoming || typeof incoming !== "object") return cfg;
  for (const key of ["profileId", "repoUrl", "branch", "repoDir", "binary", "gameDir", "gameExe", "fidelityfxDir", "cacheDir", "dataDir"]) {
    if (typeof incoming[key] === "string") cfg[key] = normalizePath(incoming[key]);
  }
  if (["victory", "xcl"].includes(incoming.engine)) cfg.engine = incoming.engine;
  if (Array.isArray(incoming.extraCopies)) {
    cfg.extraCopies = incoming.extraCopies.filter((item) => typeof item === "string");
  }
  if (incoming.build && typeof incoming.build === "object") {
    const b = incoming.build;
    cfg.build = {
      profile: ["diag", "release", "dev"].includes(b.profile) ? b.profile : cfg.build.profile,
      features: String(b.features ?? "").trim(),
      package: String(b.package ?? "").trim(),
      locked: Boolean(b.locked),
      jobs: String(b.jobs ?? "").trim().replace(/[^0-9]/g, "")
    };
  }
  if (incoming.run && typeof incoming.run === "object") {
    const r = incoming.run;
    cfg.run = {
      build: r.build === "release" ? "release" : "diag",
      mode: r.mode === "direct" ? "direct" : "script",
      safe: Boolean(r.safe),
      rayTracing: Boolean(r.rayTracing),
      fullscreen: Boolean(r.fullscreen),
      fsr4k: ["quality", "balanced", "performance"].includes(r.fsr4k) ? r.fsr4k : "",
      console: ["series-s", "series-x"].includes(r.console) ? r.console : "",
      flags: Array.isArray(r.flags) ? r.flags.filter((f) => /^VICTORY_[A-Z0-9_]+$/.test(f)) : [],
      values: {
        VICTORY_OUTPUT: String(r.values?.VICTORY_OUTPUT ?? "").trim(),
        VICTORY_FRAME_INTERVAL_MS: String(r.values?.VICTORY_FRAME_INTERVAL_MS ?? "").trim(),
        VICTORY_AMBIENT_SETTLE: String(r.values?.VICTORY_AMBIENT_SETTLE ?? "").trim(),
        VICTORY_D3D12_DRED: ["", "light", "1"].includes(r.values?.VICTORY_D3D12_DRED) ? r.values.VICTORY_D3D12_DRED : ""
      },
      envText: String(r.envText ?? "")
    };
  }
  saveConfig();
  return cfg;
}

function tomlString(value) {
  return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// victory.toml is parsed with serde's deny_unknown_fields, so writing a key the
// checked-out branch does not know makes the whole file fail to parse and the
// run exits before the game starts. Read the fields each repository accepts.
const tomlKeyCache = new Map();
const TOML_KEYS = ["fidelityfx_dir", "cache_dir", "data_dir"];

function repoTomlKeys(dir) {
  const resolved = path.resolve(dir || "");
  // The checkout changes while cloning and on every update, so the cache is
  // tied to .git/HEAD: the first read of a half-cloned tree must not stick.
  let stamp = 0;
  try {
    stamp = Math.round(fs.statSync(path.join(resolved, ".git", "HEAD")).mtimeMs);
  } catch {
    /* no repository yet */
  }
  const key = `${resolved}|${stamp}`;
  const cached = tomlKeyCache.get(key);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.keys;
  const keys = new Set(["game_dir"]);
  if (!dir || !fs.existsSync(dir)) return keys;

  const queue = [dir];
  const base = path.resolve(dir);
  let seen = 0;
  while (queue.length && seen < 400) {
    const current = queue.shift();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (["target", ".git", "node_modules"].includes(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (path.relative(base, full).split(path.sep).length <= 4) queue.push(full);
        continue;
      }
      if (!/\.rs$/i.test(entry.name)) continue;
      seen += 1;
      try {
        if (fs.statSync(full).size > 300_000) continue;
        const text = fs.readFileSync(full, "utf8");
        for (const name of TOML_KEYS) if (text.includes(name)) keys.add(name);
      } catch {
        /* unreadable */
      }
    }
  }
  if (tomlKeyCache.size > 40) tomlKeyCache.clear();
  tomlKeyCache.set(key, { at: Date.now(), keys });
  return keys;
}

function victoryToml(c, keys) {
  const allowed = keys || repoTomlKeys(c.repoDir);
  const lines = [
    "# Written by Victory Build Launcher.",
    "# Paths must live outside the repository. Environment variables take precedence over this file.",
    "",
    "[paths]",
    `game_dir = ${tomlString(c.gameDir || "D:\\victory-data\\game")}`
  ];
  if (c.fidelityfxDir && allowed.has("fidelityfx_dir")) lines.push(`fidelityfx_dir = ${tomlString(c.fidelityfxDir)}`);
  if (c.cacheDir && allowed.has("cache_dir")) lines.push(`cache_dir = ${tomlString(c.cacheDir)}`);
  if (c.dataDir && allowed.has("data_dir")) lines.push(`data_dir = ${tomlString(c.dataDir)}`);
  return lines.join("\n") + "\n";
}

/* ------------------------------------------------------------------- paths */

function profileDir(profile) {
  if (profile === "release") return "release";
  if (profile === "dev") return "debug";
  return "diag";
}

function binaryName() {
  const base = cfg.engine === "xcl" ? "xcl" : "victory";
  return isWin ? `${base}.exe` : base;
}

function exeCandidates(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /\.exe$/i.test(name) && !/^(xtask|build-script-build)\.exe$/i.test(name));
  } catch {
    return [];
  }
}

function configuredBinary(repo) {
  const value = String(cfg.binary || "").trim();
  if (!value) return null;
  const resolved = path.isAbsolute(value) ? value : path.resolve(repo, value);
  return fs.existsSync(resolved) ? resolved : null;
}

function chosenExe(repo, profile) {
  return configuredBinary(repo) || exePath(repo, profile);
}

function exePath(repo, profile) {
  const dir = path.join(repo, "target", profileDir(profile));
  const preferred = path.join(dir, binaryName());
  if (fs.existsSync(preferred)) return preferred;

  // A bare file name the user chose applies inside each profile's folder.
  const explicit = String(cfg.binary || "").trim();
  if (explicit && !path.isAbsolute(explicit) && !/[\\/]/.test(explicit)) {
    const named = path.join(dir, explicit);
    if (fs.existsSync(named)) return named;
  }

  // Forks may name their binary differently. Use the package name when it is
  // known, then a single remaining binary; never a cargo helper like xtask.exe.
  const candidates = exeCandidates(dir);
  if (!candidates.length) return preferred;
  const pkg = String(cfg.build?.package || "").trim().toLowerCase();
  if (pkg) {
    const named = candidates.find((name) => name.toLowerCase() === `${pkg}.exe`);
    if (named) return path.join(dir, named);
  }
  if (candidates.length === 1) return path.join(dir, candidates[0]);

  let best = null;
  for (const name of candidates) {
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      if (!best || stat.size > best.size) best = { full, size: stat.size };
    } catch {
      /* ignore */
    }
  }
  return best ? best.full : preferred;
}

function buildInfo(repo) {
  const out = {};
  for (const profile of ["diag", "release", "dev"]) {
    const file = exePath(repo, profile);
    try {
      const st = fs.statSync(file);
      out[profile] = { path: file, exists: true, size: st.size, mtime: st.mtimeMs };
    } catch {
      out[profile] = { path: file, exists: false };
    }
  }
  return out;
}

async function git(dir, args) {
  const { stdout } = await pExec("git", args, { cwd: dir, windowsHide: true, timeout: 60000, maxBuffer: 8 << 20 });
  return stdout.trim();
}

function detectEngine(dir) {
  try {
    const manifest = fs.readFileSync(path.join(dir, "Cargo.toml"), "utf8");
    if (/(crates\/xcl|apps\/xcl)/.test(manifest) || /name\s*=\s*"xcl"/.test(manifest)) return "xcl";
  } catch {
    /* no manifest yet */
  }
  if (fs.existsSync(path.join(dir, "crates", "xcl"))) return "xcl";
  if (fs.existsSync(path.join(dir, "apps", "victory")) || fs.existsSync(path.join(dir, "victory.example.toml"))) {
    return "victory";
  }
  return null;
}

// What a repository can actually upscale with. VIctory forks carry the AMD
// FidelityFX bridge (FSR 4.1.2, FSR 3.1 where the card has no FSR 4); XCL runs
// the game's own console FSR DLL. No VIctory fork implements DLSS/NGX, so DLSS
// is only reported when a repository mentions it, together with the variables
// it documents, instead of inventing a switch.
function detectUpscalers(dir) {
  const info = { fsr: false, dlss: false, dlssVars: [], native: cfg.engine === "xcl", source: "none", documented: false };
  if (cfg.engine === "xcl") {
    // XCL runs the game's own console FSR DLL: supported, with no switch.
    return { ...info, fsr: true, native: true, source: "engine" };
  }
  if (!dir || !fs.existsSync(dir)) return info;

  const upscale = /\b(?:fsr|fidelityfx)\b/i;
  const docs = ["README.md", "victory.example.toml", "Cargo.toml", path.join("docs", "SETTINGS.md"), path.join("scripts", "play.ps1")];
  let text = "";
  for (const rel of docs) {
    try {
      const full = path.join(dir, rel);
      if (fs.statSync(full).size > 400_000) continue;
      text += fs.readFileSync(full, "utf8") + "\n";
    } catch {
      /* not there */
    }
  }

  const vars = new Set();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9_]*?(?:DLSS|NGX)[A-Z0-9_]*\b/g)) vars.add(match[0]);
  info.dlssVars = [...vars].slice(0, 8);
  info.dlss = /\bdlss\b|\bngx\b/i.test(text);
  info.documented = upscale.test(text);
  info.fsr = info.documented;

  // Quiet docs are not proof: some branches keep FidelityFX in the crates and
  // say nothing in the README (and some branches keep neither). Look at the
  // sources, bounded, before deciding.
  if (!info.fsr) {
    const queue = [dir];
    const base = path.resolve(dir);
    let seen = 0;
    while (queue.length && seen < 400 && !info.fsr) {
      const current = queue.shift();
      let entries = [];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (["target", ".git", "node_modules"].includes(entry.name)) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          const depth = path.relative(base, full).split(path.sep).length;
          if (depth <= 5) queue.push(full);
          continue;
        }
        if (!/\.(rs|toml|ps1)$/i.test(entry.name)) continue;
        seen += 1;
        try {
          if (fs.statSync(full).size > 200_000) continue;
          if (upscale.test(fs.readFileSync(full, "utf8"))) info.fsr = true;
        } catch {
          /* unreadable */
        }
        if (info.fsr) break;
      }
    }
  }

  info.source = info.fsr || info.dlss ? "repo" : "none";
  return info;
}

async function repoStatus() {
  const dir = cfg.repoDir;
  const res = {
    dir,
    exists: false,
    isRepo: false,
    branch: null,
    commit: null,
    subject: null,
    date: null,
    dirty: 0,
    hasToml: false,
    hasExample: false,
    hasPlay: false,
    detectedEngine: null,
    toolchain: null,
    profiles: PROFILES,
    builds: buildInfo(dir)
  };
  if (!dir) return res;
  res.exists = fs.existsSync(dir);
  res.upscalers = detectUpscalers(dir);
  if (!res.exists) return res;
  res.hasToml = fs.existsSync(path.join(dir, "victory.toml"));
  res.hasExample = fs.existsSync(path.join(dir, "victory.example.toml"));
  res.hasPlay = fs.existsSync(path.join(dir, "scripts", "play.ps1"));
  res.detectedEngine = detectEngine(dir);
  res.tomlKeys = [...repoTomlKeys(dir)];
  try {
    res.toolchain = (fs.readFileSync(path.join(dir, "rust-toolchain.toml"), "utf8").match(/channel\s*=\s*"([^"]+)"/) || [])[1] || null;
  } catch {
    res.toolchain = null;
  }
  res.isRepo = fs.existsSync(path.join(dir, ".git"));
  if (!res.isRepo) return res;
  try {
    res.branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const log = await git(dir, ["log", "-1", "--format=%h%n%s%n%cI"]);
    const [commit, subject, date] = log.split("\n");
    res.commit = commit || null;
    res.subject = subject || null;
    res.date = date || null;
    const dirty = await git(dir, ["status", "--porcelain"]);
    res.dirty = dirty ? dirty.split("\n").filter(Boolean).length : 0;
  } catch (err) {
    res.error = String(err.message || err);
  }
  res.builds = buildInfo(dir);
  return res;
}

// Every clone the launcher knows about: the folders under projects\ plus the
// one currently selected when it lives elsewhere.
async function installedCopies() {
  const root = path.join(ROOT, "projects");
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
  // Folders the user registered by hand, wherever they live on disk.
  for (const extra of cfg.extraCopies || []) {
    const abs = path.resolve(extra);
    if (!dirs.some((dir) => path.resolve(dir).toLowerCase() === abs.toLowerCase())) dirs.push(abs);
  }
  if (cfg.repoDir && fs.existsSync(cfg.repoDir) && !dirs.some((dir) => path.resolve(dir).toLowerCase() === path.resolve(cfg.repoDir).toLowerCase())) {
    dirs.push(cfg.repoDir);
  }

  const out = [];
  const extras = new Set((cfg.extraCopies || []).map((item) => path.resolve(item).toLowerCase()));
  for (const dir of dirs) {
    const isExtra = extras.has(path.resolve(dir).toLowerCase());
    // A registered folder does not have to be a git clone: a private build
    // copied from elsewhere still counts if it looks like a project.
    if (!fs.existsSync(path.join(dir, ".git"))) {
      const looksLikeProject =
        fs.existsSync(path.join(dir, "Cargo.toml")) || buildInfo(dir).release?.exists || buildInfo(dir).diag?.exists;
      if (!isExtra || !looksLikeProject) continue;
    }
    const item = {
      name: path.basename(dir),
      dir,
      branch: null,
      commit: null,
      subject: null,
      date: null,
      remote: null,
      engine: detectEngine(dir),
      built: [],
      extra: isExtra,
      current: path.resolve(dir).toLowerCase() === path.resolve(cfg.repoDir || "").toLowerCase()
    };
    try {
      item.branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const log = await git(dir, ["log", "-1", "--format=%h%n%s%n%cI"]);
      const [commit, subject, date] = log.split("\n");
      item.commit = commit || null;
      item.subject = subject || null;
      item.date = date || null;
      item.remote = (await git(dir, ["remote", "get-url", "origin"])) || null;
    } catch (err) {
      // A registered folder with no git history is fine; anything else is not.
      if (!isExtra) {
        item.error = String(err.message || err);
      }
    }
    const builds = buildInfo(dir);
    item.built = ["diag", "release", "dev"].filter((key) => builds[key]?.exists);
    out.push(item);
  }
  out.sort((a, b) => Number(b.current) - Number(a.current) || String(b.date || "").localeCompare(String(a.date || "")));
  return out;
}

let updateCache = { at: 0, dir: null, data: null };
let updateInFlight = null;

async function checkUpdates(force) {
  const dir = cfg.repoDir;
  if (!force && updateCache.data && updateCache.dir === dir && Date.now() - updateCache.at < 60000) {
    return updateCache.data;
  }
  if (updateInFlight) return updateInFlight;

  updateInFlight = (async () => {
    const result = {
      ok: false,
      skipped: false,
      checkedAt: Date.now(),
      upstream: null,
      behind: 0,
      ahead: 0,
      commits: [],
      error: null
    };

    if (!dir || !fs.existsSync(path.join(dir, ".git"))) {
      result.skipped = true;
      result.error = "No git repository yet.";
      updateCache = { at: Date.now(), dir, data: result };
      return result;
    }

    const opts = { cwd: dir, windowsHide: true, timeout: 60000, maxBuffer: 8 << 20 };
    try {
      try {
        await pExec("git", ["fetch", "--quiet", "--prune", "origin"], opts);
      } catch {
        await pExec("git", ["fetch", "--quiet", "--prune"], opts);
      }

      let upstream = "";
      try {
        upstream = await git(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      } catch {
        upstream = "";
      }
      if (!upstream) {
        let branch = cfg.branch;
        if (!branch) {
          branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
        }
        if (branch && branch !== "HEAD") upstream = `origin/${branch}`;
      }
      if (!upstream) throw new Error("No upstream branch configured for this checkout.");
      await git(dir, ["rev-parse", "--verify", "--quiet", upstream]);

      result.upstream = upstream;
      result.behind = Number(await git(dir, ["rev-list", "--count", `HEAD..${upstream}`])) || 0;
      result.ahead = Number(await git(dir, ["rev-list", "--count", `${upstream}..HEAD`])) || 0;

      if (result.behind > 0) {
        const log = await git(dir, [
          "log",
          "--no-decorate",
          "--format=%h%x09%cI%x09%an%x09%s",
          `HEAD..${upstream}`,
          "-n",
          "15"
        ]);
        result.commits = log
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [hash, date, author, subject] = line.split("\t");
            return { hash, date, author, subject };
          });
      }
      result.ok = true;
    } catch (err) {
      result.error = String(err.message || err).replace(/\s+/g, " ").slice(0, 300);
    }

    updateCache = { at: Date.now(), dir, data: result };
    return result;
  })().finally(() => {
    updateInFlight = null;
  });

  return updateInFlight;
}

/* --------------------------------------------------------------- processes */

const sseClients = new Set();
const logLines = [];
let pendingLines = [];
let flushTimer = null;
let activeJob = null;
let pendingBuild = false;

function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function pushLine(stream, text) {
  const item = { time: Date.now(), stream, text };
  logLines.push(item);
  if (logLines.length > 4000) logLines.splice(0, logLines.length - 4000);
  pendingLines.push(item);
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const lines = pendingLines;
      pendingLines = [];
      broadcast({ type: "log", lines });
    }, 60);
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jobSnapshot() {
  if (!activeJob) return null;
  return {
    id: activeJob.id,
    kind: activeJob.kind,
    label: activeJob.label,
    command: activeJob.command,
    running: !activeJob.done,
    code: activeJob.code,
    startedAt: activeJob.startedAt,
    endedAt: activeJob.endedAt || null
  };
}

function startJob({ kind, label, command, cwd, env }) {
  if (activeJob && !activeJob.done) throw new HttpError(409, "A job is already running. Stop it first.");
  if (!fs.existsSync(cwd)) throw new HttpError(400, `Directory not found: ${cwd}`);

  pushLine("system", `$ ${command.display}`);
  const child = spawn(command.cmd, command.args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, CARGO_TERM_COLOR: "never", ...(env || {}) }
  });

  const job = {
    id: `${kind}-${Date.now()}`,
    kind,
    label,
    command: command.display,
    child,
    startedAt: Date.now(),
    done: false,
    code: null
  };
  activeJob = job;
  broadcast({ type: "job-start", job: jobSnapshot() });

  let buffer = "";
  const onChunk = (stream) => (chunk) => {
    buffer += chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.trim().length) pushLine(stream, line.replace(/\x1b\[[0-9;]*m/g, ""));
    }
  };
  child.stdout?.on("data", onChunk("out"));
  child.stderr?.on("data", onChunk("err"));

  const finish = (code, note) => {
    if (job.done) return;
    job.done = true;
    job.code = code;
    job.endedAt = Date.now();
    if (buffer.trim()) pushLine("out", buffer.trim());
    if (note) pushLine("system", note);
    pushLine(
      "system",
      code === 0
        ? `✔ Finished successfully (${job.label})`
        : `✘ Exited with code ${code} (${job.label})`
    );
    const chained = job.kind === "clone" && pendingBuild;
    pendingBuild = false;
    broadcast({ type: "job-end", job: jobSnapshot() });
    activeJob = job;

    if (chained && code === 0) {
      startBuild("Building the layer").catch((err) =>
        pushLine("err", `Could not start the build: ${err.message}`)
      );
    }
  };

  child.on("error", (err) => {
    pushLine("err", `Could not start the command: ${err.message}`);
    finish(-1);
  });
  child.on("close", (code, signal) => {
    finish(code === null ? -1 : code, signal ? `stopped by signal ${signal}` : null);
  });

  return jobSnapshot();
}

// A job that is not a process: used for downloads, which stream through fetch
// and report their own progress to the same log and the same Stop button.
function startTask({ kind, label, run }) {
  if (activeJob && !activeJob.done) throw new HttpError(409, "A job is already running. Stop it first.");
  const job = {
    id: `${kind}-${Date.now()}`,
    kind,
    label,
    command: label,
    child: null,
    startedAt: Date.now(),
    done: false,
    code: null
  };
  activeJob = job;
  pushLine("system", `$ ${label}`);
  broadcast({ type: "job-start", job: jobSnapshot() });

  (async () => {
    try {
      await run((text, stream = "out") => pushLine(stream, text));
      job.done = true;
      job.code = 0;
      job.endedAt = Date.now();
      pushLine("system", `✔ Finished successfully (${label})`);
    } catch (err) {
      job.done = true;
      job.code = 1;
      job.endedAt = Date.now();
      pushLine("err", String(err.message || err));
      pushLine("system", `✘ Failed (${label})`);
    }
    broadcast({ type: "job-end", job: jobSnapshot() });
  })();

  return jobSnapshot();
}

/* ---------------------------------------------------------------- upscalers */

// Both vendors publish these binaries themselves; the launcher only downloads
// them into upscalers\<vendor> and writes SOURCE.txt with the exact origin.
const UPSCALER_SOURCES = {
  fsr: {
    title: "AMD FSR 4.1.2 (FidelityFX SDK v2.4.0)",
    vendor: "AMD GPUOpen",
    source: "https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/v2.4.0/Kits/FidelityFX/signedbin",
    license: "MIT — AMD FidelityFX SDK (signed binaries)",
    files: [
      {
        name: "amd_fidelityfx_upscaler_dx12.dll",
        url: "https://raw.githubusercontent.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/v2.4.0/Kits/FidelityFX/signedbin/amd_fidelityfx_upscaler_dx12.dll"
      }
    ]
  },
  dlss: {
    title: "NVIDIA DLSS (RTX DLSS SDK)",
    vendor: "NVIDIA",
    source: "https://github.com/NVIDIA/DLSS/tree/main/lib/Windows_x86_64/rel",
    license: "NVIDIA DLSS SDK licence — proprietary, redistribution limited by NVIDIA's terms",
    files: [
      { name: "nvngx_dlss.dll", url: "https://raw.githubusercontent.com/NVIDIA/DLSS/main/lib/Windows_x86_64/rel/nvngx_dlss.dll" },
      { name: "nvngx_dlssg.dll", url: "https://raw.githubusercontent.com/NVIDIA/DLSS/main/lib/Windows_x86_64/rel/nvngx_dlssg.dll" },
      { name: "nvngx_dlssd.dll", url: "https://raw.githubusercontent.com/NVIDIA/DLSS/main/lib/Windows_x86_64/rel/nvngx_dlssd.dll" }
    ]
  }
};

function upscalerDir(vendor) {
  return path.join(UPSCALERS, vendor);
}

function upscalersStatus() {
  const out = {};
  for (const [vendor, def] of Object.entries(UPSCALER_SOURCES)) {
    const dir = upscalerDir(vendor);
    const files = def.files
      .map((file) => {
        try {
          const stat = fs.statSync(path.join(dir, file.name));
          return { name: file.name, size: stat.size, mtime: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    out[vendor] = {
      title: def.title,
      vendor: def.vendor,
      source: def.source,
      license: def.license,
      dir,
      expected: def.files.length,
      files,
      installed: files.length === def.files.length,
      inUse: vendor === "fsr" && Boolean(cfg.fidelityfxDir) && path.resolve(cfg.fidelityfxDir) === path.resolve(dir)
    };
  }
  return out;
}

async function downloadTo(url, dest, log, label) {
  const res = await fetch(url, { headers: { "user-agent": "victory-build-launcher" } });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from ${url}`);
  const total = Number(res.headers.get("content-length") || 0);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const out = fs.createWriteStream(part);
  let bytes = 0;
  let mark = -10;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", resolve));
    if (total) {
      const pct = Math.floor((bytes / total) * 100);
      if (pct >= mark + 10) {
        mark = pct;
        log(`  ${label}: ${pct}% (${(bytes / 1048576).toFixed(1)} MB)`);
      }
    }
  }
  await new Promise((resolve, reject) =>
    out.end((err) => (err ? reject(err) : resolve()))
  );
  const size = fs.statSync(part).size;
  if (size < 100_000) {
    fs.unlinkSync(part);
    throw new Error(`Download too small (${size} bytes) from ${url}`);
  }
  fs.renameSync(part, dest);
  return { size, sha256: crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex") };
}

function renderSourceText(vendor, results) {
  const def = UPSCALER_SOURCES[vendor];
  const lines = [
    `${def.title}`,
    `Vendor:  ${def.vendor}`,
    `Source:  ${def.source}`,
    `Licence: ${def.license}`,
    `Fetched: ${new Date().toISOString()} by Victory Build Launcher`,
    "",
    "Files:"
  ];
  for (const item of results) {
    lines.push(`  ${item.name}  ${(item.size / 1048576).toFixed(1)} MB  sha256 ${item.sha256}`);
  }
  return `${lines.join("\n")}\n`;
}

async function stopActiveJob() {
  if (!activeJob || activeJob.done) return false;
  const pid = activeJob.child?.pid;
  pushLine("system", "… stop requested");
  if (pid && isWin) {
    await pExec("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }).catch(() => {});
  } else if (pid) {
    try {
      activeJob.child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  return true;
}

/* ------------------------------------------------------------- plan-makers */

function buildPlan() {
  const b = cfg.build;

  if (cfg.engine === "xcl") {
    // XCL documents `cargo build --release --workspace`; it has no diag profile.
    const args = ["build"];
    if (b.locked) args.push("--locked");
    args.push("--release", "--workspace");
    if (b.jobs) args.push("-j", b.jobs);
    return {
      cmd: "cargo",
      args,
      env: {},
      display: `cargo ${args.join(" ")}`,
      cwd: cfg.repoDir
    };
  }

  const profile = ["diag", "release", "dev"].includes(b.profile) ? b.profile : "diag";
  const args = ["build"];
  if (b.locked) args.push("--locked");
  if (profile !== "dev") args.push("--profile", profile);
  const pkg = String(b.package || "").trim();
  if (pkg) args.push("-p", pkg);
  if (String(b.features || "").trim()) args.push("--features", String(b.features).trim());
  if (b.jobs) args.push("-j", b.jobs);
  return {
    cmd: "cargo",
    args,
    env: {},
    display: `cargo ${args.join(" ")}`,
    cwd: cfg.repoDir
  };
}

// Some forks (DexNom's VIctory) do not ship the BCPack format tables: git
// ignores crates/victory-formats/src/bcpack-tables.bin, and the build stops on
// `include_bytes!` until Initialize-FormatTables.ps1 has put a verified copy in
// place. Run it once per checkout, before cargo, when the file is missing.
async function prepareFormatTables(dir) {
  const bin = path.join(dir, "crates", "victory-formats", "src", "bcpack-tables.bin");
  const script = path.join(dir, "Initialize-FormatTables.ps1");
  if (fs.existsSync(bin) || !fs.existsSync(script)) return;
  pushLine("system", "This checkout has no BCPack format tables — the repository ignores the .bin. Running Initialize-FormatTables.ps1…");
  try {
    const { stdout, stderr } = await pExec(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
      { cwd: dir, windowsHide: true, timeout: 120000, maxBuffer: 4 << 20 }
    );
    for (const line of `${stdout || ""}${stderr || ""}`.split(/\r?\n/)) {
      const text = line.trim();
      if (text) pushLine(/error/i.test(text) ? "err" : "out", text);
    }
  } catch (err) {
    pushLine("err", `Initialize-FormatTables.ps1 failed: ${err.message}`);
  }
  if (!fs.existsSync(bin)) {
    pushLine("err", "The BCPack format tables are still missing; the build will fail on victory-formats.");
  }
}

async function startBuild(label) {
  await prepareFormatTables(cfg.repoDir);
  const plan = buildPlan();
  return startJob({ kind: "build", label, command: plan, cwd: plan.cwd });
}

function collectEnv(r) {
  const env = {};
  for (const name of r.flags || []) env[name] = "1";
  if (r.safe) {
    env.VICTORY_UNDER_WIDE = "0";
    env.VICTORY_LAND_ECHO = "0";
  }
  for (const [name, value] of Object.entries(r.values || {})) {
    if (name === "VICTORY_FSR_4K") continue;
    if (value) env[name] = String(value);
  }
  if (r.rayTracing) env.VICTORY_BVH_BUILDER = "1";
  if (r.fsr4k) env.VICTORY_FSR_4K = r.fsr4k;
  // The FSR folder always travels as the documented variable, including on
  // branches whose victory.toml has no fidelityfx_dir field.
  if (cfg.fidelityfxDir) env.VICTORY_FIDELITYFX_DIR = cfg.fidelityfxDir;
  Object.assign(env, parseEnvText(r.envText));
  return env;
}

function parseEnvText(text) {
  const env = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function xclRunPlan() {
  const repo = cfg.repoDir;
  const exe = chosenExe(repo, "release");
  const gameDir = String(cfg.gameDir || "").trim();
  const env = parseEnvText(cfg.run.envText);

  if (!gameDir) throw new HttpError(400, "Set the game folder in Setup: XCL runs the whole folder, not an executable.");
  if (!fs.existsSync(gameDir)) throw new HttpError(400, `Game folder not found: ${gameDir}`);
  if (!fs.existsSync(exe)) throw new HttpError(400, `XCL is not built yet: ${exe}. Build it first.`);

  const args = ["run", gameDir];
  return {
    cmd: exe,
    args,
    env,
    cwd: repo,
    display: `${exe} run ${gameDir}`,
    script: Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"),
    mode: "xcl"
  };
}

// The layer creates an ordinary WS_OVERLAPPEDWINDOW and has no fullscreen
// switch, so the launcher waits for that window and makes it borderless on the
// monitor through Win32. Nothing touches the layer's files.
function borderlessScript(gameExe, engine) {
  const game = gameExe ? String(gameExe).split(/[\\/]/).pop().replace(/\.exe$/i, "") : "";
  const log = path.join(TMP, "borderless.log");
  // Which process owns the window. VIctory draws it itself; XCL runs the title
  // and the title's own process can own it, so both names are watched.
  const base = engine === "xcl" ? ["xcl"] : ["victory"];
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$log = ${psQuote(log)}`,
    "function Write-Log([string]$m) { \"$(Get-Date -Format 'HH:mm:ss') $m\" | Add-Content -Path $log -Encoding UTF8 }",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type @'",
    "using System;",
    "using System.Text;",
    "using System.Runtime.InteropServices;",
    "public static class VictoryWindow {",
    "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);',
    '  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
    "  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }",
    "  // WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU",
    "  public const int FRAME_BITS = 0x00C00000 | 0x00040000 | 0x00020000 | 0x00010000 | 0x00080000;",
    "  // Strip the frame bits in place instead of forcing WS_POPUP. Forcing the",
    "  // style made the title reset it on every frame, which is what flickered.",
    "  public static void StripFrame(IntPtr h) {",
    "    int style = GetWindowLong(h, -16);",
    "    int next = style & ~FRAME_BITS;",
    "    if (next != style) { SetWindowLong(h, -16, next); }",
    "  }",
    "  public static bool HasFrame(IntPtr h) {",
    "    return (GetWindowLong(h, -16) & FRAME_BITS) != 0;",
    "  }",
    "}",
    "'@",
    `$names = @(${base.map((n) => `'${n}'`).join(", ")})`,
    `$game = ${psQuote(game)}`,
    "if ($game -ne '') { $names += $game.ToLower() }",    "Write-Log (\"waiting for a window of: \" + ($names -join ', '))",
    "$applied = 0",
    "$misses = 0",
    "$clean = 0",
    "while ($true) {",
    "  $found = New-Object System.Collections.ArrayList",
    "  $cb = [VictoryWindow+EnumProc]{",
    "    param($h, $l)",
    "    if ([VictoryWindow]::IsWindowVisible($h)) {",
    "      $sb = New-Object System.Text.StringBuilder 512",
    "      [void][VictoryWindow]::GetWindowText($h, $sb, 512)",
    "      $r = New-Object VictoryWindow+RECT",
    "      [void][VictoryWindow]::GetWindowRect($h, [ref]$r)",
    "      $w = $r.Right - $r.Left",
    "      $hh = $r.Bottom - $r.Top",
    "      if ($w -gt 320 -and $hh -gt 240) {",
    "        [uint32]$procId = 0",
    "        [void][VictoryWindow]::GetWindowThreadProcessId($h, [ref]$procId)",
    "        $p = Get-Process -Id $procId -ErrorAction SilentlyContinue",
    "        if ($p -and ($names -contains $p.ProcessName.ToLower())) {",
    "          [void]$found.Add([pscustomobject]@{ Handle = $h; W = $w; H = $hh; Name = $p.ProcessName; Title = $sb.ToString() })",
    "        }",
    "      }",
    "    }",
    "    return $true",
    "  }",
    "  [void][VictoryWindow]::EnumWindows($cb, [IntPtr]::Zero)",
    "  if ($found.Count -gt 0) {",
    "    $misses = 0",
    "    $best = $found | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1",
    "    $b = [System.Windows.Forms.Screen]::FromHandle($best.Handle).Bounds",
    "    $drifted = [VictoryWindow]::HasFrame($best.Handle) -or $best.W -ne $b.Width -or $best.H -ne $b.Height",
    "    if (-not $drifted) {",
    "      if ($applied -gt 0) {",
    "        $clean++",
    "        if ($clean -ge 15) { Write-Log 'fullscreen is holding; helper stops watching'; break }",
    "      }",
    "    } elseif ($applied -ge 3) {",
    "      # The title keeps putting its own frame back. Stop instead of resizing",
    "      # it again: retrying is what makes the window flash.",
    "      Write-Log 'the title keeps resetting its own window; leaving it alone so it does not flicker'",
    "      break",
    "    } else {",
    "      [VictoryWindow]::StripFrame($best.Handle)",
    "      [void][VictoryWindow]::SetWindowPos($best.Handle, [IntPtr]::Zero, $b.X, $b.Y, $b.Width, $b.Height, 0x0064)",
    "      $applied++",
    "      $clean = 0",
    "      if ($applied -eq 1) { Write-Log (\"applied to \" + $best.Name + \" '\" + $best.Title + \"' \" + $best.W + \"x\" + $best.H + \" -> \" + $b.Width + \"x\" + $b.Height) }",
    "      else { Write-Log (\"the title reset its window; applied once more (\" + $applied + \" of 3)\") }",
    "      Start-Sleep -Milliseconds 1500",
    "    }",
    "  } else {",
    "    $misses++",
    "    if ($applied -gt 0 -and $misses -ge 5) { Write-Log 'the window is gone; helper stops'; break }",
    "    if ($applied -eq 0 -and $misses -ge 300) { Write-Log 'no matching window for five minutes; helper stops'; break }",
    "  }",
    "  Start-Sleep -Milliseconds 1000",
    "}",
    "Write-Log 'done'",
    ""
  ].join("\r\n");
}

function applyBorderlessFullscreen() {
  try {
    fs.mkdirSync(TMP, { recursive: true });
    const file = path.join(TMP, `borderless-${Date.now()}.ps1`);
    // A BOM keeps Windows PowerShell 5.1 reading it as UTF-8.
    fs.writeFileSync(file, "\uFEFF" + borderlessScript(cfg.gameExe, cfg.engine), "utf8");
    // No `detached`: a detached powershell.exe on Windows starts without a
    // console and exits at once without running the script at all.
    spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], {
      stdio: "ignore",
      windowsHide: true
    }).unref();
    return file;
  } catch (err) {
    pushLine("err", `fullscreen helper failed to start: ${err.message}`);
    return null;
  }
}

function runPlan() {
  if (cfg.engine === "xcl") return xclRunPlan();
  const repo = cfg.repoDir;
  const r = cfg.run;
  const profile = r.build === "release" ? "release" : "diag";
  const victoryExe = chosenExe(repo, profile);
  const gameExe = String(cfg.gameExe || "").trim();
  const env = collectEnv(r);

  if (!gameExe) throw new HttpError(400, "Set the game executable path (‎.exe‎) in the Run tab.");
  if (!fs.existsSync(gameExe)) throw new HttpError(400, `Game executable not found: ${gameExe}`);
  if (!fs.existsSync(victoryExe)) {
    throw new HttpError(400, `The layer is not built yet: ${victoryExe}. Run the build first (${profile}).`);
  }

  if (r.mode === "script" && fs.existsSync(path.join(repo, "scripts", "play.ps1"))) {
    const lines = [
      "# Written by Victory Build Launcher — passes the settings to scripts\\play.ps1",
      "$ErrorActionPreference = 'Stop'",
      `$repo = ${psQuote(repo)}`,
      `$exe = ${psQuote(gameExe)}`,
      "$play = Join-Path $repo 'scripts\\play.ps1'",
      "if (-not (Test-Path $play)) { Write-Host 'scripts\\play.ps1 missing' -ForegroundColor Red; exit 1 }",
      "$more = @{}"
    ];
    for (const [name, value] of Object.entries(env)) {
      lines.push(`$more[${psQuote(name)}] = ${psQuote(value)}`);
    }
    lines.push(
      `& $play -Exe $exe -Build ${profile}` +
        (r.safe ? " -Safe" : "") +
        (r.rayTracing ? " -RayTracing" : "") +
        (r.fsr4k ? ` -Fsr4K ${psQuote(r.fsr4k)}` : "") +
        " -More $more"
    );
    lines.push("exit $LASTEXITCODE");
    const script = lines.join("\n") + "\n";
    fs.mkdirSync(TMP, { recursive: true });
    const scriptPath = path.join(TMP, `run-${Date.now()}.ps1`);
    // A BOM keeps Windows PowerShell 5.1 reading the Arabic notes as UTF-8.
    fs.writeFileSync(scriptPath, "\uFEFF" + script, "utf8");
    return {
      cmd: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      env: {},
      cwd: repo,
      display: `powershell -File ${path.relative(ROOT, scriptPath)}`,
      script,
      mode: "script"
    };
  }

  const args = ["run", gameExe, "--execute"];
  if (r.console) args.push("--console", r.console);
  return {
    cmd: victoryExe,
    args,
    env,
    cwd: repo,
    display: `${victoryExe} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`,
    script: Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    mode: "direct"
  };
}

/* -------------------------------------------------------------- sys checks */

let checksCache = { at: 0, data: null };

async function probe(cmd, args, cwd) {
  try {
    const { stdout, stderr } = await pExec(cmd, args, {
      cwd,
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 4 << 20
    });
    return { ok: true, out: `${stdout || ""}${stderr || ""}`.trim() };
  } catch (err) {
    return { ok: false, out: `${err.stdout || ""}`.trim(), err: String(err.message || err) };
  }
}

async function powershell(script) {
  return probe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

async function systemChecks(force) {
  if (!force && checksCache.data && Date.now() - checksCache.at < 20000) return checksCache.data;
  const items = [];
  // Where each tool comes from, for a machine that does not have it yet.
  const src = (label, url) => ({ label, url });
  const RUST = () => [src("rustup.rs", "https://rustup.rs/")];

  const release = os.release();
  const winMajor = Number(release.split(".")[0]);
  items.push({
    id: "os",
    label: "Operating system",
    status: isWin ? (winMajor >= 10 ? "ok" : "warn") : "fail",
    value: `${os.platform()} ${release} · ${os.arch()}`,
    hint: isWin ? "" : "The layer runs on Windows 10/11 x64 only.",
    sources: isWin ? [] : [src("Windows 11", "https://www.microsoft.com/software-download/windows11")]
  });

  const ram = Math.round(os.totalmem() / 2 ** 30);
  items.push({
    id: "ram",
    label: "Memory",
    status: ram >= 32 ? "ok" : "warn",
    value: `${ram} GB`,
    hint: ram >= 32 ? "" : "This fork uses about 30 GB of private memory: 64 GB is recommended."
  });

  const rustup = await probe("rustup", ["--version"]);
  items.push({
    id: "rustup",
    label: "rustup",
    status: rustup.ok ? "ok" : "fail",
    value: rustup.ok ? rustup.out.split("\n")[0] : "not installed",
    hint: rustup.ok ? "" : "Install it: winget install --id Rustlang.Rustup -e, then re-run the check.",
    sources: RUST()
  });

  const cargo = await probe("cargo", ["--version"]);
  items.push({
    id: "cargo",
    label: "cargo",
    status: cargo.ok ? "ok" : "fail",
    value: cargo.ok ? cargo.out.split("\n")[0] : "not found in PATH",
    hint: cargo.ok ? "" : "Install Rust through rustup, then start the launcher from a new window.",
    sources: RUST()
  });

  if (cfg.repoDir && fs.existsSync(cfg.repoDir)) {
    const toolchain = await probe("rustup", ["show", "active-toolchain"], cfg.repoDir);
    items.push({
      id: "toolchain",
      label: "Pinned toolchain for this repository",
      status: toolchain.ok ? "ok" : "warn",
      value: toolchain.ok ? toolchain.out.split("\n")[0] : "not installed yet",
      hint: toolchain.ok ? "" : "Use “Install toolchain” in the Build tab, or install it yourself with rustup.",
      sources: RUST()
    });
  }

  let msvcOk = false;
  let msvcValue = "Visual Studio / Build Tools not found";
  if (isWin && fs.existsSync(VSW_HERE)) {
    const vs = await probe(VSW_HERE, [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath"
    ]);
    if (vs.ok && vs.out.trim()) {
      msvcOk = true;
      msvcValue = vs.out.trim().split("\n")[0];
    }
  }
  items.push({
    id: "msvc",
    label: "MSVC build tools (C++)",
    status: msvcOk ? "ok" : "fail",
    value: msvcValue,
    hint: msvcOk ? "" : "Install Visual Studio Build Tools with the “Desktop development with C++” workload.",
    sources: [src("Visual Studio Build Tools", "https://visualstudio.microsoft.com/visual-cpp-build-tools/")]
  });

  let sdkValue = "Windows SDK not found";
  let sdkOk = false;
  if (isWin) {
    const kits = "C:\\Program Files (x86)\\Windows Kits\\10\\Include";
    try {
      const versions = fs.readdirSync(kits).filter((d) => /^\d+\./.test(d)).sort();
      if (versions.length) {
        sdkOk = true;
        sdkValue = versions[versions.length - 1];
      }
    } catch {
      /* ignore */
    }
  }
  items.push({
    id: "sdk",
    label: "Windows SDK",
    status: sdkOk ? "ok" : "warn",
    value: sdkValue,
    hint: sdkOk ? "" : "Usually installed with Build Tools; some tests need it to build DXIL.",
    sources: [
      src("Windows SDK", "https://developer.microsoft.com/windows/downloads/windows-sdk/"),
      src("Build Tools", "https://visualstudio.microsoft.com/visual-cpp-build-tools/")
    ]
  });

  const gitInfo = await probe("git", ["--version"]);
  items.push({
    id: "git",
    label: "Git",
    status: gitInfo.ok ? "ok" : "fail",
    value: gitInfo.ok ? gitInfo.out.split("\n")[0] : "not installed",
    hint: gitInfo.ok ? "" : "Install it: winget install --id Git.Git -e",
    sources: [src("Git for Windows", "https://git-scm.com/download/win")]
  });

  if (isWin) {
    const gpu = await powershell(
      "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + ' | driver ' + $_.DriverVersion }"
    );
    const gpuLines = gpu.ok ? gpu.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    items.push({
      id: "gpu",
      label: "Graphics card",
      status: gpuLines.length ? "ok" : "warn",
      value: gpuLines.join(" · ") || "could not read",
      hint: "Required: a Direct3D 12 card with Shader Model 6.6 and mesh shaders.",
      sources: [
        src("AMD drivers", "https://www.amd.com/en/support"),
        src("NVIDIA drivers", "https://www.nvidia.com/download/index.aspx"),
        src("Intel drivers", "https://www.intel.com/content/www/us/en/download-center/home.html")
      ]
    });

    const cpu = await powershell("(Get-CimInstance Win32_Processor).Name");
    items.push({
      id: "cpu",
      label: "Processor",
      status: cpu.ok && cpu.out.trim() ? "ok" : "warn",
      value: cpu.out.trim() || "could not read",
      hint: "Required: a CPU with AVX2."
    });
  }

  const winget = await probe("winget", ["--version"]);
  items.push({
    id: "winget",
    label: "winget",
    status: winget.ok ? "ok" : "warn",
    value: winget.ok ? winget.out.split("\n")[0] : "not available",
    hint: "Makes installing Rust, Git and Build Tools easier.",
    sources: [
      src("App Installer (winget)", "https://aka.ms/getwinget"),
      src("winget-cli releases", "https://github.com/microsoft/winget-cli/releases")
    ]
  });

  const data = { at: Date.now(), items, repo: cfg.repoDir };
  checksCache = { at: Date.now(), data };
  return data;
}

/* ---------------------------------------------------------------- projects */

// Each entry carries the build recipe its repository documents. Forks that do
// not document a `diag` profile or a `diagnostics` feature build with release
// and no package filter (cargo then builds the workspace's default members).
const PROJECT_REGISTRY = [
  {
    repo: "Belobug/VIctory-Belobug-AMD",
    package: "victory",
    profile: "diag",
    features: "diagnostics",
    // The fork documents this branch for its renderer work; the GitHub default
    // (main) is an older tree with no FidelityFX fields and no renderer patches.
    branch: "a-publier"
  },
  { repo: "avatarmanz/VIctory-7900XTX", package: "", profile: "release", features: "" },
  { repo: "DexNom/VIctory", package: "", profile: "release", features: "" },
  { repo: "fxceless/victory-fork", package: "", profile: "release", features: "" },
  { repo: "stellarr-studio/kelvaroq", package: "", profile: "release", features: "" },
  { repo: "uiliannn/VItoriaBr", package: "", profile: "release", features: "" },
  { repo: "Marvisak/VIctory", package: "", profile: "release", features: "" },
  { repo: "xcl-dev/xcl", package: "", profile: "release", features: "", engine: "xcl" }
];

// The ladder the site draws, in its own order: Groundwork, Exe runs, First
// frame, Main menu, In the world, Playable.
const MILESTONES = PW_MILESTONES.filter((m) => m.key !== "complete").map((m) => ({
  key: m.key,
  label: m.label
}));
const TRACKER_URL = "https://portwatch-vi.xyz/data/tracker.json";
// The site is the source of truth, so it is revalidated every minute. It serves
// an ETag, so an unchanged tracker costs a 304 and no body.
const TRACKER_TTL = 60 * 1000;
// Unauthenticated GitHub allows 60 requests an hour and this asks for 8 repos,
// so it cannot be polled at the same rate as the tracker.
const GITHUB_TTL = 15 * 60 * 1000;

let trackerCache = { at: 0, map: null, etag: null, updated: null };
let githubCache = { at: 0, map: new Map() };
let projectsCache = { at: 0, data: null };
const readmeCache = new Map();

/* What a project's README says you need to run (or build) it. Only lines the
   document actually states become rows: no guessed specs. */
function readmeRequirements(markdown, extra = {}) {
  const text = String(markdown || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ");
  const items = [];
  const add = (label, value) => {
    if (value && !items.some((item) => item.label === label)) items.push({ label, value });
  };

  const os = text.match(/Windows (10|11)(?:\/(10|11))? x64/);
  if (os) add("OS", `Windows ${os[2] ? `10/${os[2]}` : os[1]} x64`);

  const cpu = text.match(/CPU with ([A-Za-z0-9.]+)/);
  if (cpu) add("CPU", cpu[1].toUpperCase());

  const gpu = text.match(/Direct3D 12 GPU(?: with shader model ([\d.]+)([^,.;]*))?/);
  if (gpu) {
    const tail = (gpu[2] || "").trim().replace(/^and\s+/i, "+ ");
    add("GPU", gpu[1] ? `Direct3D 12, shader model ${gpu[1]}${tail ? ` ${tail}` : ""}` : "Direct3D 12");
  }

  const ram = text.match(/([\d.]+) GB of RAM recommended/i);
  const used = text.match(/about ([\d.]+) GB of private memory/i);
  if (ram) add("RAM", `${ram[1]} GB recommended${used ? ` (about ${used[1]} GB in use)` : ""}`);

  const vram = text.match(/([\d.]+) GB of VRAM/i);
  if (vram) add("VRAM", `about ${vram[1]} GB`);

  const msvc = /MSVC build tools/i.test(text);
  if (extra.rustChannel || msvc) {
    add("Build", [extra.rustChannel ? `Rust ${extra.rustChannel}` : "Rust", msvc ? "MSVC build tools" : ""]
      .filter(Boolean)
      .join(" + "));
  }

  const fsr = text.match(/FidelityFX SDK ([\d.]+)/i);
  if (fsr) add("Upscaling", `AMD FidelityFX SDK ${fsr[1]} signed DLLs (optional)`);

  if (/your own (dump|copy) of the title/i.test(text)) add("Game", "Your own copy of the supported title's files");

  return items;
}

// The local clone of a repository, matched by its git remote rather than by
// folder name: many forks are cloned into a folder called simply "VIctory", so a
// name match hands DexNom's card the folder of whichever fork was cloned last.
async function localCloneFor(repoFullName) {
  const root = path.join(ROOT, "projects");
  if (!fs.existsSync(root)) return null;
  const want = normalizeRepoUrl(`https://github.com/${repoFullName}`);
  const name = String(repoFullName).split("/")[1]?.toLowerCase() || "";
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (!fs.existsSync(path.join(dir, "README.md"))) continue;
    if (!fs.existsSync(path.join(dir, ".git"))) continue;
    let remote = "";
    try {
      remote = await git(dir, ["remote", "get-url", "origin"]);
    } catch {
      remote = "";
    }
    if (remote && normalizeRepoUrl(remote) === want) return dir;
    // A clone with no origin still counts when the folder is named after it.
    if (!remote && entry.name.toLowerCase() === name) return dir;
  }
  return null;
}

async function readRequirements(entry, githubRepo) {
  const local = await localCloneFor(entry.repo);
  let markdown = "";
  let rustChannel = "";

  if (local) {
    try {
      markdown = fs.readFileSync(path.join(local, "README.md"), "utf8");
    } catch {
      markdown = "";
    }
    try {
      const toml = fs.readFileSync(path.join(local, "rust-toolchain.toml"), "utf8");
      rustChannel = (toml.match(/channel\s*=\s*"([^"]+)"/) || [])[1] || "";
    } catch {
      rustChannel = "";
    }
  } else {
    const branch = entry.branch || githubRepo?.default_branch || "main";
    const key = `${entry.repo}@${branch}`;
    const hit = readmeCache.get(key);
    if (hit && Date.now() - hit.at < 6 * 3600 * 1000) {
      markdown = hit.text;
    } else {
      try {
        const res = await fetch(`https://raw.githubusercontent.com/${entry.repo}/${branch}/README.md`, {
          headers: { "user-agent": "victory-build-launcher" },
          signal: AbortSignal.timeout(12000)
        });
        markdown = res.ok ? await res.text() : "";
        readmeCache.set(key, { at: Date.now(), text: markdown });
      } catch {
        markdown = hit?.text || "";
      }
    }
  }

  return { requirements: readmeRequirements(markdown, { rustChannel }), clone: local, dir: local };
}

async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, {
    headers: { "user-agent": "victory-build-launcher", accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadTracker() {
  if (trackerCache.map && Date.now() - trackerCache.at < TRACKER_TTL) return trackerCache.map;
  try {
    const headers = { "user-agent": "victory-build-launcher", accept: "application/json" };
    if (trackerCache.etag) headers["if-none-match"] = trackerCache.etag;
    const res = await fetch(TRACKER_URL, { headers, signal: AbortSignal.timeout(12000) });

    // 304: the site has not published anything new since the last read.
    if (res.status === 304) {
      trackerCache = { ...trackerCache, at: Date.now() };
      return trackerCache.map;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const map = new Map();
    for (const effort of data.efforts || []) {
      if (effort.repo) map.set(effort.repo.toLowerCase(), effort);
    }
    trackerCache = {
      at: Date.now(),
      map,
      etag: res.headers.get("etag") || trackerCache.etag,
      updated: data.updated || null
    };
    return map;
  } catch {
    // A failed revalidation keeps the last good map instead of blanking the UI.
    return trackerCache.map || null;
  }
}

async function loadGithub() {
  if (githubCache.map.size && Date.now() - githubCache.at < GITHUB_TTL) return githubCache.map;
  const results = await Promise.allSettled(
    PROJECT_REGISTRY.map((entry) => fetchJson(`https://api.github.com/repos/${entry.repo}`))
  );
  const map = new Map();
  results.forEach((result, index) => {
    if (result.status === "fulfilled") map.set(PROJECT_REGISTRY[index].repo, result.value);
  });
  // Keep the previous values for repos that failed this round (rate limit, 404).
  if (map.size === 0 && githubCache.map.size) return githubCache.map;
  const merged = new Map(githubCache.map);
  for (const [repo, value] of map) merged.set(repo, value);
  githubCache = { at: Date.now(), map: merged };
  return merged;
}

function normalizeRepoUrl(value) {
  return String(value || "").trim().toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");
}

async function loadProjects(force) {
  if (!force && projectsCache.data && Date.now() - projectsCache.at < TRACKER_TTL) {
    return projectsCache.data;
  }

  const tracker = await loadTracker();
  const github = await loadGithub();

  const currentRepo = normalizeRepoUrl(cfg.repoUrl);

  // The site is the list. PROJECT_REGISTRY only supplies the build recipe for
  // the repositories it knows; everything else the tracker publishes is listed
  // too, so the app shows the same race the site does.
  const recipes = new Map(PROJECT_REGISTRY.map((entry) => [entry.repo.toLowerCase(), entry]));
  const repos = new Map();
  for (const [key, effort] of tracker || new Map()) {
    if (effort?.repo) repos.set(key, effort.repo);
  }
  // A repository the launcher knows but the tracker has not published yet still
  // appears, so a fork never vanishes from the list.
  for (const entry of PROJECT_REGISTRY) {
    const key = entry.repo.toLowerCase();
    if (!repos.has(key)) repos.set(key, entry.repo);
  }

  const projects = [...repos.entries()].map(([key, repoName]) => {
    const entry = recipes.get(key) || { repo: repoName, package: "", profile: "release", features: "" };
    const tracked = tracker?.get(key) || null;
    const repo = github.get(entry.repo) || null;
    const gta = tracked?.gta || null;
    // The site's own model decides the score and the ladder, so the launcher and
    // the race cannot disagree about either.
    const scored = scoreEffort(tracked || {});
    const steps = MILESTONES.map((milestone) => {
      if (milestone.key === "groundwork") return scored.groundwork > 0;
      return Number(gta?.[milestone.key]) >= 1;
    });
    const isCurrent = normalizeRepoUrl(`https://github.com/${entry.repo}`) === currentRepo;
    const engine = entry.engine || "victory";

    return {
      repo: entry.repo,
      name: tracked?.name || entry.repo.split("/")[1],
      url: `https://github.com/${entry.repo}`,
      branch: entry.branch || repo?.default_branch || tracked?.branch || "",
      package: entry.package || "",
      profile: entry.profile,
      features: entry.features,
      engine,
      upscalers: engine === "xcl" ? [] : ["fsr4"],
      nativeUpscaler: engine === "xcl",
      gpu: tracked?.gpu || [],
      approach: tracked?.approach || "",
      target: tracked?.target || "",
      tier: tracked?.tier || "",
      verification: tracked?.verification || null,
      summary: tracked?.summary || "",
      // The number the race shows, 0-100, straight from PortWatch's model.
      score: scored.score,
      reached: scored.reached,
      reachedLabel: scored.reachedLabel,
      steps,
      story: typeof gta?.story === "number" ? gta.story : null,
      render: typeof gta?.render === "number" ? gta.render : null,
      fps: typeof gta?.fps === "number" ? gta.fps : null,
      stability: gta?.stability ?? null,
      stars: repo?.stargazers_count ?? tracked?.stats?.stars ?? null,
      pushedAt: repo?.pushed_at || tracked?.stats?.pushedAt || null,
      commits7d: tracked?.stats?.commits7d ?? null,
      archived: Boolean(repo?.archived ?? tracked?.stats?.archived),
      nuked: tracked?.nuked || null,
      current: isCurrent,
      behind: isCurrent ? updateCache.data?.behind ?? null : null
    };
  }).sort(
    // Same order as the race: nuked last, then the site's score, then stars.
    (a, b) =>
      Number(Boolean(a.nuked)) - Number(Boolean(b.nuked)) ||
      b.score - a.score ||
      byStars({ stats: { stars: a.stars } }, { stats: { stars: b.stars } })
  );

  // Requirements come from a README, which means a network read per project.
  // Only the ones near the top of the list get that treatment; the rest keep an
  // empty list instead of delaying the whole page.
  await Promise.all(
    projects.slice(0, 12).map(async (project) => {
      const entry = recipes.get(project.repo.toLowerCase()) || { repo: project.repo };
      try {
        const found = await readRequirements(entry, github.get(project.repo));
        project.requirements = found.requirements;
        project.localClone = Boolean(found.clone);
        project.localClonePath = found.dir || null;
      } catch {
        project.requirements = [];
        project.localClone = false;
        project.localClonePath = null;
      }
    })
  );
  for (const project of projects) {
    if (!project.requirements) {
      project.requirements = [];
      project.localClone = false;
      project.localClonePath = null;
    }
  }

  const data = {
    checkedAt: Date.now(),
    tracker: Boolean(tracker),
    trackerUpdated: trackerCache.updated || null,
    githubLive: github.size > 0,
    milestones: MILESTONES,
    projects
  };
  projectsCache = { at: Date.now(), data };
  return data;
}

/* ------------------------------------------------------------------ static */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(path.resolve(PUBLIC))) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "cache-control": "no-store"
    });
    res.end(data);
  });
}

/* -------------------------------------------------------------------- http */

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, "Request too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

function openInExplorer(target) {
  if (!isWin || !target || !fs.existsSync(target)) return;
  const p = fs.statSync(target).isFile() ? path.dirname(target) : target;
  try {
    spawn("explorer.exe", [p], { detached: true, stdio: "ignore", windowsHide: false }).unref();
  } catch {
    /* ignore */
  }
}

async function pickDialog(kind, initial) {
  fs.mkdirSync(TMP, { recursive: true });
  const scriptPath = path.join(TMP, `pick-${Date.now()}.ps1`);
  const script =
    kind === "file"
      ? [
          "Add-Type -AssemblyName System.Windows.Forms",
          "$dlg = New-Object System.Windows.Forms.OpenFileDialog",
          "$dlg.Filter = 'Executables (*.exe)|*.exe|All files (*.*)|*.*'",
          initial ? `$dlg.InitialDirectory = ${psQuote(path.dirname(initial))}` : "",
          "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.FileName) }"
        ]
      : [
          "Add-Type -AssemblyName System.Windows.Forms",
          "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
          "$dlg.Description = 'Choose a folder'",
          "$dlg.ShowNewFolderButton = $true",
          initial ? `$dlg.SelectedPath = ${psQuote(initial)}` : "",
          "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }"
        ];
  fs.writeFileSync(scriptPath, script.filter(Boolean).join("\n"), "utf8");
  const result = await probe("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath], ROOT);
  try {
    fs.unlinkSync(scriptPath);
  } catch {
    /* ignore */
  }
  const picked = result.ok ? result.out.trim() : "";
  if (!picked) return "";
  // A dialog that failed prints PowerShell error text instead of a path.
  const resolved = path.resolve(picked);
  return fs.existsSync(resolved) ? resolved : "";
}

async function listExes(dir) {
  const found = [];
  async function scan(current, depth) {
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isFile() && /\.exe$/i.test(entry.name)) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          /* ignore */
        }
        found.push({ name: entry.name, path: full, size });
      } else if (entry.isDirectory() && depth > 0 && !/^(cache|saves?|temp|tmp)$/i.test(entry.name)) {
        await scan(full, depth - 1);
      }
    }
  }
  if (dir && fs.existsSync(dir)) await scan(dir, 1);
  return found.slice(0, 200);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no"
      });
      res.write(`data: ${JSON.stringify({ type: "hello" })}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          /* ignore */
        }
      }, 15000);
      req.on("close", () => {
        clearInterval(ping);
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === "/api/state" && req.method === "GET") {
      const repo = await repoStatus();
      return json(res, 200, {
        config: cfg,
        profiles: PROFILES,
        repo,
        job: jobSnapshot(),
        update: updateCache.dir === cfg.repoDir ? updateCache.data : null,
        toml: victoryToml(cfg, new Set(repo.tomlKeys || ["game_dir"])),
        launcherDir: ROOT
      });
    }

    if (pathname === "/api/system" && req.method === "GET") {
      return json(res, 200, await systemChecks(url.searchParams.get("force") === "1"));
    }

    if (pathname === "/api/installed" && req.method === "GET") {
      return json(res, 200, { copies: await installedCopies(), current: cfg.repoDir });
    }

    // Register a build that already sits on disk, so a private copy outside
    // projects\ can be switched to and run without cloning anything.
    if (pathname === "/api/register-copy" && req.method === "POST") {
      const body = await readBody(req);
      const dir = normalizePath(body.dir || "");
      if (!dir) throw new HttpError(400, "No folder given.");
      const abs = path.resolve(dir);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        throw new HttpError(400, `Folder not found: ${abs}`);
      }
      const builds = buildInfo(abs);
      const looksLikeProject =
        fs.existsSync(path.join(abs, "Cargo.toml")) ||
        fs.existsSync(path.join(abs, ".git")) ||
        builds.release?.exists ||
        builds.diag?.exists;
      if (!looksLikeProject) {
        throw new HttpError(400, "That folder holds no Cargo.toml, no .git and no built layer — it does not look like a project.");
      }
      const engine = detectEngine(abs);
      if (engine) cfg.engine = engine;
      if (!(cfg.extraCopies || []).some((item) => path.resolve(item).toLowerCase() === abs.toLowerCase())) {
        cfg.extraCopies = [...(cfg.extraCopies || []), abs];
      }
      saveConfig();
      pushLine("system", `registered ${abs} as an installed copy (${cfg.engine})`);
      return json(res, 200, { dir: abs, engine: cfg.engine, copies: await installedCopies() });
    }

    if (pathname === "/api/unregister-copy" && req.method === "POST") {
      const body = await readBody(req);
      const dir = normalizePath(body.dir || "");
      if (!dir) throw new HttpError(400, "No folder given.");
      const abs = path.resolve(dir);
      if (cfg.repoDir && path.resolve(cfg.repoDir).toLowerCase() === abs.toLowerCase()) {
        throw new HttpError(409, "This is the copy in use. Switch to another copy first, then forget it.");
      }
      cfg.extraCopies = (cfg.extraCopies || []).filter((item) => path.resolve(item).toLowerCase() !== abs.toLowerCase());
      saveConfig();
      pushLine("system", `forgot ${abs} (the folder itself was left on disk)`);
      return json(res, 200, { dir: abs, copies: await installedCopies() });
    }

    if (pathname === "/api/switch" && req.method === "POST") {
      const body = await readBody(req);
      const dir = normalizePath(body.dir || "");
      if (!dir || !fs.existsSync(dir)) throw new HttpError(400, `Folder not found: ${dir}`);
      const registered = (cfg.extraCopies || []).some((item) => path.resolve(item).toLowerCase() === path.resolve(dir).toLowerCase());
      if (!fs.existsSync(path.join(dir, ".git")) && !registered) {
        throw new HttpError(400, "That folder is not a git clone. Register it first with “Install my own copy”.");
      }
      cfg.repoDir = dir;
      cfg.profileId = "custom";
      cfg.binary = "";
      try {
        cfg.branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
        const remote = await git(dir, ["remote", "get-url", "origin"]);
        if (remote) cfg.repoUrl = remote;
      } catch {
        /* a clone without remotes still switches */
      }
      const engine = detectEngine(dir);
      if (engine) cfg.engine = engine;
      saveConfig();
      updateCache = { at: 0, dir: null, data: null };
      tomlKeyCache.clear();
      pushLine("system", `switched to ${dir} (${cfg.branch || "?"}, ${cfg.engine})`);
      return json(res, 200, { config: cfg, repo: await repoStatus() });
    }

    if (pathname === "/api/remove-copy" && req.method === "POST") {
      const body = await readBody(req);
      const dir = normalizePath(body.dir || "");
      const root = path.resolve(ROOT, "projects");
      if (!dir) throw new HttpError(400, "No copy given.");
      const abs = path.resolve(dir);
      const registered = (cfg.extraCopies || []).some((item) => path.resolve(item).toLowerCase() === abs.toLowerCase());
      // Anything the launcher cloned lives under projects\. A copy the user
      // registered by hand can live anywhere, so it is removable too.
      if (!abs.toLowerCase().startsWith(root.toLowerCase() + path.sep) && !registered) {
        throw new HttpError(400, `Only clones inside ${root}, or copies you registered, can be removed from here.`);
      }
      if (!fs.existsSync(abs)) {
        // The folder is already gone: drop it from the list instead of failing.
        cfg.extraCopies = (cfg.extraCopies || []).filter((item) => path.resolve(item).toLowerCase() !== abs.toLowerCase());
        saveConfig();
        return json(res, 200, { removed: abs, copies: await installedCopies() });
      }
      if (!fs.existsSync(path.join(abs, ".git")) && !registered) {
        throw new HttpError(400, "That folder is not a git clone.");
      }
      if (activeJob && !activeJob.done) throw new HttpError(409, "A job is running — stop it before removing a copy.");
      if (cfg.repoDir && path.resolve(cfg.repoDir).toLowerCase() === abs.toLowerCase()) {
        throw new HttpError(409, "This is the copy in use. Switch to another copy first, then remove it.");
      }
      try {
        await fs.promises.rm(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (err) {
        // Windows keeps handles on target\ while a build or a game is running,
        // and rm() gives up on EBUSY/EPERM. rmdir /s /q clears more of them.
        const retry = await pExec("cmd.exe", ["/c", "rmdir", "/s", "/q", abs], { windowsHide: true }).catch(() => null);
        if (fs.existsSync(abs)) {
          throw new HttpError(
            500,
            `Could not remove ${abs}: ${err.message}. Close anything using it (a running game, a build, an editor) and try again.`
          );
        }
        void retry;
      }
      cfg.extraCopies = (cfg.extraCopies || []).filter((item) => path.resolve(item).toLowerCase() !== abs.toLowerCase());
      saveConfig();
      pushLine("system", `removed ${abs}`);
      return json(res, 200, { removed: abs, copies: await installedCopies() });
    }

    if (pathname === "/api/borderless" && req.method === "POST") {
      const file = applyBorderlessFullscreen();
      pushLine("system", `borderless helper started; it writes what it does to ${path.join("tmp", "borderless.log")}`);
      return json(res, 200, { ok: Boolean(file), log: path.join(TMP, "borderless.log") });
    }

    if (pathname === "/api/upscalers" && req.method === "GET") {
      return json(res, 200, { upscalers: upscalersStatus() });
    }

    if (pathname === "/api/projects" && req.method === "GET") {
      return json(res, 200, await loadProjects(url.searchParams.get("force") === "1"));
    }

    if (pathname === "/api/update-check" && req.method === "GET") {
      return json(res, 200, await checkUpdates(url.searchParams.get("force") === "1"));
    }

    if (pathname === "/api/logs" && req.method === "GET") {
      return json(res, 200, { lines: logLines.slice(-400), job: jobSnapshot() });
    }

    if (pathname === "/api/config" && req.method === "POST") {
      const body = await readBody(req);
      applyConfig(body.config || body);
      if (body.writeToml) {
        if (!fs.existsSync(cfg.repoDir)) throw new HttpError(400, `Project directory not found: ${cfg.repoDir}`);
        const keys = repoTomlKeys(cfg.repoDir);
        fs.writeFileSync(path.join(cfg.repoDir, "victory.toml"), victoryToml(cfg, keys), "utf8");
        pushLine("system", `wrote victory.toml in ${cfg.repoDir}`);
        if (cfg.fidelityfxDir && !keys.has("fidelityfx_dir")) {
          pushLine(
            "system",
            "this branch's victory.toml has no fidelityfx_dir field, so the file omits it; the FSR folder goes to the game as VICTORY_FIDELITYFX_DIR."
          );
        }
      }
      const warnings = [];
      if (cfg.gameDir && cfg.repoDir && path.resolve(cfg.gameDir).toLowerCase().startsWith(path.resolve(cfg.repoDir).toLowerCase())) {
        warnings.push("The game folder is inside the repository: paths must be outside it.");
      }
      if (cfg.gameDir && !fs.existsSync(cfg.gameDir)) warnings.push("The game folder does not exist on disk.");
      return json(res, 200, { config: cfg, toml: victoryToml(cfg), warnings });
    }

    if (pathname === "/api/browse" && req.method === "POST") {
      const body = await readBody(req);
      const picked = await pickDialog(body.kind === "file" ? "file" : "folder", body.initial || "");
      return json(res, 200, { path: picked });
    }

    if (pathname === "/api/open" && req.method === "POST") {
      const body = await readBody(req);
      openInExplorer(body.path);
      return json(res, 200, { ok: true });
    }

    if (pathname === "/api/exes" && req.method === "POST") {
      const body = await readBody(req);
      return json(res, 200, { exes: await listExes(body.dir || cfg.gameDir) });
    }

    if (pathname === "/api/preview" && req.method === "POST") {
      const body = await readBody(req);
      applyConfig(body.config || {});
      try {
        if (body.kind === "build") {
          const plan = buildPlan();
          return json(res, 200, { display: plan.display, script: plan.display, mode: "build", cwd: plan.cwd });
        }
        const plan = runPlan();
        return json(res, 200, { display: plan.display, script: plan.script, mode: plan.mode, cwd: plan.cwd });
      } catch (err) {
        return json(res, 200, { error: err.message });
      }
    }

    if (pathname === "/api/stop" && req.method === "POST") {
      const stopped = await stopActiveJob();
      return json(res, 200, { stopped });
    }

    if (pathname === "/api/job" && req.method === "POST") {
      const body = await readBody(req);
      applyConfig(body.config || {});
      const kind = String(body.kind || "");

      if (kind === "clone") {
        if (!cfg.repoUrl) throw new HttpError(400, "Set the repository URL first.");
        if (fs.existsSync(cfg.repoDir) && fs.readdirSync(cfg.repoDir).length) {
          throw new HttpError(400, "The target folder exists and is not empty. Choose another folder or use Update.");
        }
        fs.mkdirSync(path.dirname(cfg.repoDir), { recursive: true });
        const args = ["clone"];
        if (cfg.branch) args.push("--branch", cfg.branch);
        args.push("--recurse-submodules", cfg.repoUrl, cfg.repoDir);
        return json(res, 200, {
          job: startJob({
            kind: "clone",
            label: "Cloning the repository",
            command: { cmd: "git", args, display: `git ${args.join(" ")}` },
            cwd: path.dirname(cfg.repoDir)
          })
        });
      }

      if (kind === "update") {
        if (!fs.existsSync(path.join(cfg.repoDir, ".git"))) throw new HttpError(400, "Not a git repository.");
        const args = cfg.branch
          ? ["pull", "--ff-only", "origin", cfg.branch]
          : ["pull", "--ff-only"];
        return json(res, 200, {
          job: startJob({
            kind: "update",
            label: "Updating the repository",
            command: { cmd: "git", args, display: `git ${args.join(" ")}` },
            cwd: cfg.repoDir
          })
        });
      }

      if (kind === "toolchain") {
        return json(res, 200, {
          job: startJob({
            kind: "toolchain",
            label: "Installing the pinned toolchain",
            command: { cmd: "rustup", args: ["toolchain", "install"], display: "rustup toolchain install" },
            cwd: cfg.repoDir
          })
        });
      }

      if (kind === "upscaler-download") {
        const vendor = String(body.vendor || "");
        const def = UPSCALER_SOURCES[vendor];
        if (!def) throw new HttpError(400, "Unknown upscaler. Use fsr or dlss.");
        return json(res, 200, {
          job: startTask({
            kind: "upscaler-download",
            label: `Downloading ${def.title}`,
            run: async (log) => {
              const dir = upscalerDir(vendor);
              fs.mkdirSync(dir, { recursive: true });
              log(`Vendor:  ${def.vendor}`);
              log(`Source:  ${def.source}`);
              log(`Licence: ${def.license}`);
              log(`Folder:  ${dir}  (outside the launcher folder)`);
              const results = [];
              for (const file of def.files) {
                log(`GET ${file.url}`);
                const got = await downloadTo(file.url, path.join(dir, file.name), log, file.name);
                log(`  saved ${file.name} — ${(got.size / 1048576).toFixed(1)} MB`);
                results.push({ name: file.name, ...got });
              }
              fs.writeFileSync(path.join(dir, "SOURCE.txt"), renderSourceText(vendor, results), "utf8");
              log(`Wrote ${path.join(path.relative(ROOT, dir), "SOURCE.txt")} with the origin of every file.`);
              if (vendor === "fsr") {
                cfg.fidelityfxDir = dir;
                saveConfig();
                log(`FSR folder set to ${dir}`);
                log("Pick a preset in Run → Extra launch options → FSR 4.1.2 at 4K.");
              } else {
                log("No layer here implements NGX/DLSS: these files are for a project that loads them itself.");
              }
            }
          })
        });
      }

      if (kind === "winget-install") {
        const allowed = { "Rustlang.Rustup": "Rustup", "Git.Git": "Git" };
        const pkg = String(body.package || "");
        if (!allowed[pkg]) throw new HttpError(400, "Unsupported package for the installer.");
        const args = [
          "install",
          "--id",
          pkg,
          "-e",
          "--accept-source-agreements",
          "--accept-package-agreements",
          "--disable-interactivity"
        ];
        return json(res, 200, {
          job: startJob({
            kind: "winget-install",
            label: `Installing ${allowed[pkg]}`,
            command: { cmd: "winget", args, display: `winget ${args.join(" ")}` },
            cwd: ROOT
          })
        });
      }

      if (kind === "hooks") {
        return json(res, 200, {
          job: startJob({
            kind: "hooks",
            label: "Installing repository hooks",
            command: { cmd: "cargo", args: ["xtask", "install-hooks"], display: "cargo xtask install-hooks" },
            cwd: cfg.repoDir
          })
        });
      }

      if (kind === "install-build") {
        const alreadyCloned = fs.existsSync(path.join(cfg.repoDir, ".git"));
        if (alreadyCloned) {
          return json(res, 200, { job: await startBuild("Building the layer") });
        }
        if (!cfg.repoUrl) throw new HttpError(400, "Set the repository URL first.");
        if (fs.existsSync(cfg.repoDir) && fs.readdirSync(cfg.repoDir).length) {
          throw new HttpError(400, "The target folder exists and is not empty. Choose another folder or use Update.");
        }
        fs.mkdirSync(path.dirname(cfg.repoDir), { recursive: true });
        const cloneArgs = ["clone"];
        if (cfg.branch) cloneArgs.push("--branch", cfg.branch);
        cloneArgs.push("--recurse-submodules", cfg.repoUrl, cfg.repoDir);
        pendingBuild = true;
        return json(res, 200, {
          job: startJob({
            kind: "clone",
            label: "Cloning the repository",
            command: { cmd: "git", args: cloneArgs, display: `git ${cloneArgs.join(" ")}` },
            cwd: path.dirname(cfg.repoDir)
          })
        });
      }

      if (kind === "build") {
        return json(res, 200, { job: await startBuild("Building the layer") });
      }

      if (kind === "config-check") {
        // Use the binary that is already built: `cargo run` would quietly start
        // a whole debug build just to parse one file.
        const pkg = cfg.build.package || "victory";
        const exe = chosenExe(cfg.repoDir, cfg.run.build);
        const built = fs.existsSync(exe);
        return json(res, 200, {
          job: startJob({
            kind: "config-check",
            label: "Checking victory.toml",
            command: built
              ? { cmd: exe, args: ["config"], display: `${exe} config` }
              : { cmd: "cargo", args: ["run", "-p", pkg, "--", "config"], display: `cargo run -p ${pkg} -- config` },
            cwd: cfg.repoDir
          })
        });
      }

      if (kind === "shaders") {
        const target = normalizePath(body.path || cfg.gameDir);
        if (!target) throw new HttpError(400, "Set the shader archive path or the game folder.");
        const profile = cfg.engine === "xcl" ? "release" : cfg.run.build;
        const exe = chosenExe(cfg.repoDir, profile);
        if (!fs.existsSync(exe)) throw new HttpError(400, `The layer is not built yet: ${exe}`);
        const shaderArgs =
          cfg.engine === "xcl" ? ["shaders", target, "--precompile"] : ["shaders", target];
        return json(res, 200, {
          job: startJob({
            kind: "shaders",
            label: cfg.engine === "xcl" ? "Precompiling shader pipelines" : "Translating shaders ahead of time",
            command: { cmd: exe, args: shaderArgs, display: `${exe} ${shaderArgs.join(" ")}` },
            cwd: cfg.repoDir
          })
        });
      }

      if (kind === "warm") {
        if (cfg.engine === "xcl") {
          throw new HttpError(400, "XCL has no warm command. Use “Translate shaders ahead of time”: XCL precompiles pipelines with `xcl shaders --precompile`.");
        }
        const exe = chosenExe(cfg.repoDir, cfg.run.build);
        if (!fs.existsSync(exe)) throw new HttpError(400, `The layer is not built yet: ${exe}`);
        return json(res, 200, {
          job: startJob({
            kind: "warm",
            label: "Warming pipelines",
            command: { cmd: exe, args: ["warm", "--used"], display: `${exe} warm --used` },
            cwd: cfg.repoDir
          })
        });
      }

      if (kind === "run") {
        const plan = runPlan();
        const job = startJob({ kind: "run", label: "Launching the game", command: plan, cwd: plan.cwd });
        if (cfg.run.fullscreen) {
          pushLine("system", `borderless fullscreen requested: waiting for the ${cfg.engine === "xcl" ? "xcl" : "victory"} window to appear…`);
          applyBorderlessFullscreen();
        }
        return json(res, 200, { job });
      }

      throw new HttpError(400, `Unknown job kind: ${kind}`);
    }

    if (req.method === "GET") return serveStatic(req, res, pathname);
    return json(res, 404, { error: "Not found" });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) pushLine("err", String(err.stack || err.message || err));
    return json(res, status, { error: String(err.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`Victory Build Launcher → ${url}`);
  console.log(`Folder: ${ROOT}`);
  console.log(`Project: ${cfg.repoDir}`);
  if (!process.argv.includes("--no-open")) {
    try {
      spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } catch {
      /* ignore */
    }
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopActiveJob().finally(() => process.exit(0));
  });
}
