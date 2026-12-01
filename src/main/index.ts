/**
 * Reactory Desktop — Electron Main Process Entry
 *
 * Boot sequence:
 *   1. Show splash window
 *   2. Start embedded MongoDB (or connect to external)
 *   3. Compile environment & start the Express API server
 *   4. Start the static client server for the PWA build
 *   5. Open main BrowserWindow pointing at the client server
 *   6. Hide splash, show main window
 */
import path from 'path';
import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron';
import log from 'electron-log/main';
import { JsonStore } from './store';
import { MongoManager } from './mongodb';
import { ReactoryServerManager } from './server';
import { ClientServer } from './client-server';
import { createSplashWindow, closeSplash } from './splash';
import { createTray } from './tray';
import { setupAutoUpdater } from './updater';
import { resolveEnv, PATHS } from './env';
import { buildMenu } from './menu';
import { resolveTheme, createAppIcon } from './theme';
import type { ResolvedTheme } from './theme';

// ── Logging ────────────────────────────────────────────────
log.initialize();
log.transports.file.level = 'info';
log.transports.console.level = 'debug';
log.info(`Reactory Desktop v${app.getVersion()} starting…`);

// ── Persistent settings ────────────────────────────────────
export const store = new JsonStore();

// ── State ──────────────────────────────────────────────────
let mainWindow: BrowserWindow | null = null;
let mongoManager: MongoManager | null = null;
let serverManager: ReactoryServerManager | null = null;
let clientServer: ClientServer | null = null;
let currentTheme: ResolvedTheme | null = null;

// ── Helpers ────────────────────────────────────────────────

/**
 * Map of well-known resource names to their dev-mode paths.
 * In dev mode, we resolve from existing workspace env vars.
 * In packaged mode, everything lives under process.resourcesPath.
 */
function getDevResourceMap(): Record<string, string | undefined> {
  const clientConfigId = store.get('clientConfigId');
  return {
    server: process.env.REACTORY_SERVER,
    'reactory-data': process.env.REACTORY_DATA,
    client: process.env.REACTORY_CLIENT
      ? path.join(process.env.REACTORY_CLIENT, 'build', clientConfigId, 'electron')
      : undefined,
  };
}

/**
 * Directory of the Bun runtime shipped with the app. Packaged builds carry it
 * at resources/bun (electron-builder extraResources); unpackaged runs use the
 * copy `yarn fetch:bun` placed in resources/bun/<platform>/<arch>.
 */
function getBundledBunDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bun');
  }
  const platformDir = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
  return path.resolve(__dirname, '..', '..', 'resources', 'bun', platformDir, process.arch);
}

function getResourcePath(...segments: string[]): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, ...segments);
  }

  // Dev mode: check if the first segment maps to a known workspace path
  const [first, ...rest] = segments;
  const devMap = getDevResourceMap();
  const mapped = devMap[first];
  if (mapped) {
    return rest.length > 0 ? path.join(mapped, ...rest) : mapped;
  }

  // Fallback: look in build/ first, then project root
  const buildPath = path.resolve(__dirname, '..', '..', 'build', ...segments);
  const rootPath = path.resolve(__dirname, '..', '..', ...segments);
  const fs = require('fs');
  return fs.existsSync(buildPath) ? buildPath : rootPath;
}

// ── Main Window ────────────────────────────────────────────

function createMainWindow(port: number): BrowserWindow {
  const savedBounds = store.get('windowBounds');
  const title = currentTheme
    ? `${currentTheme.appName} Desktop`
    : 'Reactory Desktop';

  const win = new BrowserWindow({
    width: savedBounds?.width ?? 1400,
    height: savedBounds?.height ?? 900,
    x: savedBounds?.x,
    y: savedBounds?.y,
    show: false,
    title,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: true,
    },
  });

  // Set the dock/taskbar icon from the theme if available
  if (currentTheme) {
    const appIcon = createAppIcon(currentTheme);
    if (appIcon) win.setIcon(appIcon);
  }

  const url = `http://localhost:${port}`;
  log.info(`Loading client from ${url}`);
  win.loadURL(url);

  win.on('ready-to-show', () => {
    closeSplash();
    win.show();
    win.focus();
  });

  win.on('close', () => {
    const bounds = win.getBounds();
    store.set('windowBounds', bounds);
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  return win;
}

// ── Boot Sequence ──────────────────────────────────────────

async function boot(): Promise<void> {
  log.info('Boot sequence starting…');

  // ── Step 0: Resolve theme ──
  const serverConfigId = store.get('serverConfigId');
  const clientConfigId = store.get('clientConfigId');
  const themeId = store.get('themeId');
  log.info(`Server config: ${serverConfigId}, Client config: ${clientConfigId}, Theme: ${themeId}`);
  currentTheme = resolveTheme(themeId, clientConfigId);
  log.info(`Theme resolved: "${currentTheme.id}" — ${currentTheme.appName} (${currentTheme.colors.primary})`);

  const splash = createSplashWindow({ theme: currentTheme });

  try {
    // ── Step 1: MongoDB ──
    const useEmbedded = store.get('useEmbeddedMongo');
    let mongoUri: string;

    if (useEmbedded) {
      splash.webContents.send('splash:status', 'Starting database…');
      mongoManager = new MongoManager({
        dbPath: path.join(app.getPath('userData'), 'mongodb-data'),
        mongodPath: getResourcePath('mongodb', 'mongod'),
        port: 27018,
        dbName: 'reactory',
      });
      mongoUri = await mongoManager.start();
      log.info(`Embedded MongoDB running at ${mongoUri}`);
    } else {
      mongoUri = store.get('mongoUri') || 'mongodb://localhost:27017/reactory';
      log.info(`Using external MongoDB at ${mongoUri}`);
    }

    // ── Step 2: Environment ──
    splash.webContents.send('splash:status', 'Preparing environment…');
    const apiPort = store.get('apiPort');
    const clientPort = store.get('clientPort');
    const serverPath = getResourcePath('server');
    const env = resolveEnv({
      mongoUri,
      apiPort,
      clientPort,
      dataRoot: getResourcePath('reactory-data'),
      clientBuildPath: getResourcePath('client'),
      isPackaged: app.isPackaged,
      serverPath,
      serverConfigId,
      clientConfigId,
    });

    // ── Step 3: Start Express API Server ──
    // The compiled server is launched through its own `bin/run.sh --bun`
    // launcher so the desktop app and a standalone deployment share one boot
    // path (Bun runtime). Set REACTORY_SERVER_RUNTIME=node to force the
    // Electron Node fork instead.
    splash.webContents.send('splash:status', 'Starting API server…');
    serverManager = new ReactoryServerManager({
      serverPath,
      env,
      runtime: (process.env.REACTORY_SERVER_RUNTIME as 'bun' | 'node' | undefined) || 'bun',
      serverConfigId,
      envId: app.isPackaged ? 'production' : 'local',
      bunDir: getBundledBunDir(),
    });
    await serverManager.start();
    log.info(`Reactory API server running on port ${apiPort}`);

    // ── Step 4: Start Client Server ──
    splash.webContents.send('splash:status', 'Starting client…');
    const clientBuildPath = getResourcePath('client');
    clientServer = new ClientServer({
      clientBuildPath,
      port: clientPort,
      apiPort,
    });
    await clientServer.start();
    log.info(`Client server running on port ${clientPort} (serving ${clientBuildPath})`);

    // ── Step 5: Create main window ──
    splash.webContents.send('splash:status', 'Loading application…');
    mainWindow = createMainWindow(clientPort);

    // ── Step 6: System tray + auto-update ──
    createTray(mainWindow, apiPort, currentTheme);
    if (app.isPackaged) {
      setupAutoUpdater(mainWindow);
    }

    log.info('Boot sequence complete ✅');

  } catch (err: any) {
    log.error('Boot failed:', err);
    closeSplash();
    dialog.showErrorBox(
      'Reactory Desktop — Startup Error',
      `The application failed to start.\n\n${err.message}\n\nCheck the logs at:\n${log.transports.file.getFile().path}`
    );
    app.quit();
  }
}

// ── App Lifecycle ──────────────────────────────────────────

/** Prevents the shutdown routine from running twice. */
let isQuitting = false;

/**
 * Shared, idempotent cleanup — stops all child services in order.
 * Called from both the 'before-quit' event and SIGINT/SIGTERM handlers.
 */
async function shutdown(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;
  log.info('Shutdown initiated…');

  if (clientServer?.isRunning()) {
    try { await clientServer.stop(); log.info('Client server stopped'); }
    catch (err) { log.error('Error stopping client server:', err); }
  }

  if (serverManager?.isRunning()) {
    try { await serverManager.stop(); log.info('Express server stopped'); }
    catch (err) { log.error('Error stopping API server:', err); }
  }

  if (mongoManager?.isRunning()) {
    try { await mongoManager.stop(); log.info('MongoDB stopped'); }
    catch (err) { log.error('Error stopping MongoDB:', err); }
  }

  log.info('Shutdown complete');
}

app.whenReady().then(() => {
  buildMenu(!app.isPackaged);
  boot();
});

app.on('activate', () => {
  // macOS: re-create window when dock icon is clicked
  if (BrowserWindow.getAllWindows().length === 0 && serverManager?.isRunning()) {
    const port = store.get('clientPort');
    mainWindow = createMainWindow(port);
  }
});

app.on('window-all-closed', () => {
  // On macOS, keep app running even with no windows
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (isQuitting) return; // already in shutdown path — let Electron proceed

  // Prevent immediate exit; run async cleanup first then re-trigger quit
  event.preventDefault();
  shutdown().finally(() => app.exit(0));
});

// Handle Ctrl+C / kill in the Electron main process (dev mode terminal)
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log.info(`Received ${sig} — initiating clean shutdown`);
    shutdown().finally(() => process.exit(0));
  });
}

// ── IPC Handlers ───────────────────────────────────────────

ipcMain.handle('app:getVersion', () => app.getVersion());
ipcMain.handle('app:getPort', () => store.get('apiPort'));
ipcMain.handle('app:getMongoUri', () => {
  return store.get('useEmbeddedMongo')
    ? 'embedded'
    : store.get('mongoUri');
});
ipcMain.handle('app:getLogs', () => {
  return log.transports.file.getFile().path;
});
