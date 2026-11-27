// Desktop shell for the Victory Build Launcher.
//
// The launcher itself is still server.js: this process only starts it on a
// private port and shows it in a real application window, so the app runs as a
// normal .exe instead of a browser tab.
const { app, BrowserWindow, shell, dialog, Menu } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");

const APP_ROOT = path.join(__dirname, "..");
const SERVER = path.join(APP_ROOT, "server.js");
const PUBLIC = path.join(APP_ROOT, "public");

// Everything the launcher writes (config, clones, temp scripts) goes to the
// user's data folder: the app bundle itself is read-only once installed.
const DATA_ROOT = path.join(
  process.env.LOCALAPPDATA || app.getPath("userData"),
  "VictoryLauncher"
);
fs.mkdirSync(DATA_ROOT, { recursive: true });

let serverProcess = null;
let mainWindow = null;
let baseUrl = null;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = require("node:http").get(url + "/api/state", (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => {
        if (Date.now() > deadline) reject(new Error("The launcher server did not start."));
        else setTimeout(tick, 250);
      });
      req.setTimeout(2000, () => req.destroy());
    };
    tick();
  });
}

async function startServer() {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;

  serverProcess = spawn(process.execPath, [SERVER, "--no-open"], {
    cwd: DATA_ROOT,
    env: {
      ...process.env,
      // Run as plain Node, not as a second copy of Electron.
      ELECTRON_RUN_AS_NODE: "1",
      VICTORY_LAUNCHER_PORT: String(port),
      VICTORY_LAUNCHER_ROOT: DATA_ROOT
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  serverProcess.stdout.on("data", (d) => process.stdout.write(`[launcher] ${d}`));
  serverProcess.stderr.on("data", (d) => process.stderr.write(`[launcher] ${d}`));
  serverProcess.on("exit", (code) => {
    if (code !== 0 && !app.isQuitting) {
      dialog.showErrorBox(
        "Victory Build Launcher",
        `The launcher server stopped unexpectedly (exit ${code}).`
      );
    }
  });

  await waitForServer(baseUrl);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: "#0d1117",
    show: false,
    autoHideMenuBar: true,
    title: "Victory Build Launcher",
    icon: path.join(APP_ROOT, "build", "icon.ico"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  Menu.setApplicationMenu(null);
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.loadURL(baseUrl);

  // Keep the app window on the launcher; send anything external to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (baseUrl && !url.startsWith(baseUrl)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  try {
    await startServer();
    createWindow();
  } catch (err) {
    dialog.showErrorBox("Victory Build Launcher", String(err.message || err));
    app.quit();
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => app.quit());

app.on("before-quit", () => {
  app.isQuitting = true;
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
    serverProcess = null;
  }
});
