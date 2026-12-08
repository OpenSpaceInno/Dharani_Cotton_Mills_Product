const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { pathToFileURL } = require('url');

let mainWindow = null;
let isCleanupDone = false;
const SERVER_PORT = process.env.PORT || 3001;
const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production';

function readAppPackageMetadata() {
  const candidates = [
    path.resolve(__dirname, '../package.json'),
    ...(app.isPackaged ? [path.join(process.resourcesPath, 'app', 'package.json')] : []),
  ];
  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      }
    } catch {}
  }
  return {};
}

const APP_META = readAppPackageMetadata();
const APP_MODE = process.env.DHARANI_APP_MODE || APP_META.dharaniAppMode || 'user-plant';
const IS_ADMIN_REMOTE = APP_MODE === 'admin-remote';

function readConfiguredRemoteAppUrl() {
  if (process.env.REMOTE_APP_URL) {
    return String(process.env.REMOTE_APP_URL).trim().replace(/\/+$/, '');
  }
  if (IS_ADMIN_REMOTE && process.env.REMOTE_URL) {
    return String(process.env.REMOTE_URL).trim().replace(/\/+$/, '');
  }
  const envCandidates = [];
  try {
    envCandidates.push(path.join(app.getPath('userData'), '.env'));
  } catch {}
  if (app.isPackaged) {
    envCandidates.push(path.join(process.resourcesPath, 'app', '.env'));
    envCandidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'server', '.env'));
    envCandidates.push(path.join(process.resourcesPath, 'app', 'server', '.env'));
  } else {
    envCandidates.push(path.resolve(__dirname, '../.env'));
    envCandidates.push(path.resolve(__dirname, '../server/.env'));
  }
  const keysToCheck = IS_ADMIN_REMOTE
    ? ['REMOTE_APP_URL', 'REMOTE_URL', 'VITE_REMOTE_URL', 'CLOUD_SERVER_URL']
    : ['REMOTE_APP_URL'];

  for (const envPath of envCandidates) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const content = fs.readFileSync(envPath, 'utf8');
      for (const key of keysToCheck) {
        const match = content.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm'));
        if (match && match[1]) {
          const val = match[1].trim().replace(/^['"]|['"]$/g, '').replace(/\/+$/, '');
          if (/^https?:\/\//i.test(val)) return val;
        }
      }
    } catch {}
  }
  if (IS_ADMIN_REMOTE) {
    return String(APP_META.dharaniRemoteUrl || 'https://s2s26mxiceiwaixpqp6mz9pk.213.210.37.249.sslip.io')
      .trim()
      .replace(/\/+$/, '');
  }
  return '';
}

const REMOTE_APP_URL = readConfiguredRemoteAppUrl();

function logStartup(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  console.log(msg);
  try {
    const logDir = app.getPath('userData');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'startup.log'), line);
  } catch {}
}

// Request single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// Helper to check if server port is responding
function isServerReady(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
      resolve(res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(600, () => {
      req.destroy();
      resolve(false);
    });
  });
}

// Start backend server directly in-process (skipped when configured in Remote Thin Client mode)
async function ensureServerRunning() {
  if (REMOTE_APP_URL) {
    logStartup(`Remote client mode active (REMOTE_APP_URL=${REMOTE_APP_URL}). Skipping local backend startup.`);
    return;
  }
  try {
    process.env.USER_DATA_DIR = app.getPath('userData');
    if (app.isPackaged) {
      process.env.NODE_ENV = 'production';
    }
  } catch {}

  const running = await isServerReady(SERVER_PORT);
  if (running) {
    console.log(`Backend server already responding on port ${SERVER_PORT}`);
    return;
  }

  logStartup('Initializing backend server within Electron main process...');
  try {
    let serverEntry;
    if (app.isPackaged) {
      const unpackedEntry = path.join(process.resourcesPath, 'app.asar.unpacked', 'server', 'index.js');
      const directAppEntry = path.join(process.resourcesPath, 'app', 'server', 'index.js');
      serverEntry = fs.existsSync(unpackedEntry) ? unpackedEntry : directAppEntry;
    } else {
      serverEntry = path.resolve(__dirname, '../server/index.js');
    }
    logStartup(`Server entry resolved to: ${serverEntry}`);
    await import(pathToFileURL(serverEntry).href);
    logStartup('Backend server initialized successfully!');
  } catch (err) {
    logStartup(`Error starting in-process backend server: ${err.stack || err.message || err}`);
    dialog.showErrorBox(
      'Server Startup Warning',
      `The local backend server could not be started:\n\n${err.message || err}\n\nThe app will attempt to connect to http://localhost:${SERVER_PORT}.`
    );
  }
}

async function createWindow() {
  const candidateIcons = [
    path.resolve(__dirname, '../build/icon.png'),
    path.resolve(__dirname, '../build/icon.ico'),
    path.resolve(__dirname, '../dist/favicon.ico'),
    path.resolve(__dirname, '../public/favicon.ico'),
  ];
  const iconPath = candidateIcons.find((p) => fs.existsSync(p)) || candidateIcons[0];

  mainWindow = new BrowserWindow({
    width: 1366,
    height: 850,
    minWidth: 1024,
    minHeight: 700,
    title: IS_ADMIN_REMOTE
      ? 'Dharani Cotton Mills — Remote Admin Console'
      : 'Dharani Cotton Mills — Weighbridge & Security System',
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
    backgroundColor: '#0f172a',
    show: true, // Display window immediately
  });

  const targetUrl = REMOTE_APP_URL || `http://localhost:${SERVER_PORT}`;
  const isAllowedAppUrl = (url) => {
    if (!url || url === 'about:blank') return true;
    if (REMOTE_APP_URL && url.startsWith(REMOTE_APP_URL)) return true;
    return (
      url.startsWith(`http://localhost:${SERVER_PORT}`) ||
      url.startsWith(`http://127.0.0.1:${SERVER_PORT}`)
    );
  };

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedAppUrl(url)) {
      return { action: 'allow' };
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedAppUrl(url)) {
      event.preventDefault();
    }
  });
  console.log(`Loading application from: ${targetUrl}`);
  mainWindow.loadURL(targetUrl);

  // Capture and forward renderer errors & console messages
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Renderer Console] [Level ${level}]: ${message} (${sourceId}:${line})`);
  });

  // If initial load fails because server is still spinning up or remote server is briefly unreachable, retry cleanly
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    const retryMs = IS_ADMIN_REMOTE ? 4000 : 800;
    console.log(`Initial page load waiting for backend (${errorCode}: ${errorDescription}), retrying in ${retryMs}ms...`);
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(targetUrl);
      }
    }, retryMs);
  });

  // If in development mode and devtools requested
  if (isDev && process.env.OPEN_DEVTOOLS === 'true') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// IPC Desktop controls
ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-maximize', () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
});
ipcMain.on('window-close', () => mainWindow?.close());
ipcMain.handle('window-is-maximized', () => mainWindow?.isMaximized() || false);
ipcMain.handle('app-version', () => app.getVersion());
ipcMain.handle('app-mode', () => APP_MODE);
ipcMain.handle('remote-app-url', () => REMOTE_APP_URL);

app.whenReady().then(async () => {
  await ensureServerRunning();
  await createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (event) => {
  if (REMOTE_APP_URL || isCleanupDone) return;
  event.preventDefault();
  isCleanupDone = true;

  let settled = false;
  const finishQuit = () => {
    if (settled) return;
    settled = true;
    app.quit();
  };

  try {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(SERVER_PORT) || 3001,
        path: '/api/system/disconnect-streams?kill=1&shutdown=1',
        method: 'POST',
        timeout: 800,
      },
      () => finishQuit()
    );
    req.on('error', finishQuit);
    req.on('timeout', () => {
      req.destroy();
      finishQuit();
    });
    req.end();
    setTimeout(finishQuit, 900);
  } catch {
    finishQuit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
