const { app, BrowserWindow, shell, Tray, Menu, globalShortcut, nativeImage, nativeTheme, dialog, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { BackendPool } = require('./backend-pool.cjs');

const IS_PACKAGED = app.isPackaged;
/** Monorepo root in dev; unused for module resolution when packaged. */
const ROOT = IS_PACKAGED ? path.dirname(process.execPath) : path.resolve(__dirname, '../..');
try { app.setName('bot'); } catch { /* ignore */ }
if (process.platform === 'win32') {
  try { app.setAppUserModelId('com.she.bot'); } catch { /* ignore */ }
}

/*
 * Where the two services are.
 *
 * These used to be pinned to 5577/5578, and `API_ORIGIN` recognised only `SHE_API_ORIGIN` — a
 * variable nothing else in the project sets. Every other part uses `SHE_PORT`: the launcher passes
 * it to the server it spawns, `.env.example` documents it, and the packaged path below reads it. So
 * the shell was the one component that could not be told where the backend actually was.
 *
 * That is not hypothetical. Windows/Hyper-V reserves 5541-5640 on this machine, so 5577 cannot be
 * bound at all and `resolvePreferredPort` moves the API elsewhere. Measured: `/api/health` answered
 * 200 on the moved port at the same moment this shell logged 「API 未运行」 and drew the failure page.
 */
/*
 * 可变：端口自愈会改它（见 pickFreePort）。声明成 let 是刻意的 —— 曾经因为"探测地址与服务
 * 实际监听的端口"两处不一致，出现过"后端 200 却没被识别"的故障（见上面的说明）。
 */
let API_ORIGIN = process.env.SHE_API_ORIGIN || `http://127.0.0.1:${process.env.SHE_PORT || '5577'}`;
let API_HEALTH = `${API_ORIGIN}/api/health`;

/** 把 API_ORIGIN / API_HEALTH 同时切到某个端口（永远成对改，不单独改一个）。 */
function useApiPort(port) {
  API_ORIGIN = `http://127.0.0.1:${port}`;
  API_HEALTH = `${API_ORIGIN}/api/health`;
}
/** Same convention for the Vite dev server; only consulted when this shell starts on its own. */
const UI_DEV_URL = process.env.SHE_UI_URL || `http://127.0.0.1:${process.env.SHE_UI_PORT || '5578'}`;
/**
 * 后端进程的堆上限（MB）。
 *
 * 默认 12288：这台机器 31.8 GB 内存，Node 默认 old-space 只有 ~4 GB，而一个 61.9 MB 的会话转写
 * 反序列化后是几百 MB 的 JS 对象 —— 46 个会话一起读就撞死了（2026-11-22 两次 OOM，堆 4039/4148 MB）。
 * 抬到 12 GB 是**给机器给得起的余量**，不是根治；根治是"别一次读全部"（session-store 已惰性）。
 * 用 SHE_MAX_OLD_SPACE_MB 覆盖；设 0 表示"不干预，用 Node 默认"。
 */
const HEAP_MB = (() => {
  const raw = Number(process.env.SHE_MAX_OLD_SPACE_MB);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 12288;
})();
/** 传给 node 的命令行参数（空数组 = 不干预）。 */
const HEAP_ARGS = HEAP_MB > 0 ? [`--max-old-space-size=${Math.round(HEAP_MB)}`] : [];

/** When '0', the desktop will not spawn anything — it only attaches. */
const START_OWN = IS_PACKAGED ? true : process.env.SHE_ELECTRON_SPAWN !== '0';
/** pnpm is a .cmd shim on Windows; naming it explicitly avoids PATH surprises. */
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
function dataRoot() {
  try { return app.getPath('userData'); } catch { return path.join(ROOT, '.she-userdata'); }
}
const LOG_DIR = IS_PACKAGED ? path.join(dataRoot(), 'logs') : path.join(path.resolve(__dirname, '../..'), '.she');

/**
 * 后端把控制面凭据写在哪。
 *
 * 必须和后端 `appDir()` 的解析**完全一致**（`packages/server/src/index.ts`）：`SHE_APP_DIR`，否则
 * `~/.she-app`。桌面端不给后端设 `SHE_APP_DIR`（那会搬走插件 / 主题 / 后台任务，是另一件事），
 * 所以两边默认都落在同一个 `~/.she-app` 上。不一致的后果是界面永远拿到 `null` 凭据、每个控制面
 * 请求都 401 —— 而这种故障看起来像"服务端坏了"，不像配错路径。
 */
function controlTokenPath() {
  const appDir = process.env.SHE_APP_DIR ? path.resolve(process.env.SHE_APP_DIR) : path.join(os.homedir(), '.she-app');
  return path.join(appDir, 'control-token');
}

/**
 * 交给前端的控制面凭据；没有就返回 `null`（例如用户显式关掉了校验，或后端还没起来）。
 *
 * 优先用环境里显式给的（`SHE_CONTROL_TOKEN`），否则读后端生成的那份文件。**不做任何异步等待**：
 * preload 在开窗那一刻就要用到它，而开窗之前调用方已经等过 `/api/health`（见 `ensureBackend`），
 * 所以文件此刻已经存在。读不到就如实返回 null，界面会收到 401 并把原因说出来 —— 比给一个空字符串
 * 去冒充凭据好。
 */
function readControlToken() {
  const fromEnv = (process.env.SHE_CONTROL_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const v = fs.readFileSync(controlTokenPath(), 'utf8').trim();
    return v || null;
  } catch {
    return null;
  }
}

/** @type {{child: import('node:child_process').ChildProcess, name: string}[]} */
const children = [];
/** @type {BrowserWindow | null} Most recently focused window. */
let mainWindow = null;
/**
 * Every open window.
 *
 * Was a single window, so "open another one" was impossible and each new
 * createWindow() call silently orphaned the previous one. Each window is a
 * separate renderer with its own sessionStorage, so they get independent
 * conversations for free.
 * @type {Set<BrowserWindow>}
 */
const windows = new Set();
/**
 * One backend per workspace, for the windows on it.
 *
 * Null until the first backend is reachable, because the pool can only adopt an existing server
 * once it knows where that server is. See `backend-pool.cjs` for why the key is the workspace
 * rather than the window.
 */
let pool = null;
/**
 * Settings fields that must never be forwarded to another backend.
 *
 * These describe *which* project a backend serves. Forwarding `workspaceRoot` would move another
 * window's backend to a different project — exactly the cross-window contamination the pool exists
 * to remove.
 */
const SETTINGS_NOT_FORWARDED = ['workspaceRoot', 'kbDbPath'];
/**
 * Which origin each window is showing.
 *
 * The window that opens a project first owns its backend; a second window on the same project must
 * load *that* origin rather than `appUrl`, or the two would end up on different servers for one
 * workspace — the split-brain the pool exists to prevent. A WeakMap rather than a field on the
 * window object so a destroyed window is not kept alive by this table.
 * @type {WeakMap<BrowserWindow, string>}
 */
const windowOrigin = new WeakMap();
/**
 * The app URL once the backend is reachable.
 *
 * Windows created before the backend is ready load the status page and are
 * pointed at the real URL when it resolves. Without this, only the FIRST window
 * was ever navigated — every later window (menu / Ctrl+Shift+N / sidebar
 * button) stayed on the loading spinner forever.
 * @type {string | null}
 */
let appUrl = null;
/** @type {Tray | null} */
let tray = null;
let isQuitting = false;

// ─── logging ────────────────────────────────────────────────────────────────

function ensureLogDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch { /* ignore */ }
}

/** Append a line to .she/desktop.log so launch failures are diagnosable. */
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  console.log(line);
  try {
    ensureLogDir();
    const file = path.join(LOG_DIR, 'desktop.log');
    capLog(file);
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch { /* ignore */ }
}

/**
 * Cap a log file, keeping the newest part.
 *
 * These logs grow for the lifetime of an install and nothing rotated them, so a desktop app
 * that is opened daily accumulates forever — the shape of bug that surfaces much later as
 * "why is my disk filling up" rather than as an error. `launcher-server.log` had reached 7 MB
 * on the machine this was found on.
 *
 * Truncated from the FRONT, because the recent lines are what explain a failure. The cut
 * advances to the next newline so a multi-byte character is never split, which would leave a
 * replacement glyph at the top and make the first line look corrupt.
 */
function capLog(file, maxBytes = 2 * 1024 * 1024) {
  try {
    if (!fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size <= maxBytes) return;

    // Read only the tail so capping a large file stays cheap.
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
    fs.closeSync(fd);

    const text = buf.toString('utf8');
    const brk = text.indexOf('\n');
    const body = brk === -1 ? text : text.slice(brk + 1);
    fs.writeFileSync(file, `…（日志过大已截断，仅保留最近 ${Math.round(maxBytes / 1024)}KB）\n${body}`, 'utf8');
  } catch {
    // Never let log housekeeping stop the app from starting.
  }
}

// ─── process helpers ────────────────────────────────────────────────────────

/**
 * Spawn a long-lived helper process, capturing its output to log files.
 * Previously stdio was 'ignore', so a failed spawn was completely invisible.
 */
function spawnProc(command, args, name, opts = {}) {
  ensureLogDir();
  let out = 'ignore';
  let err = 'ignore';
  try {
    const outFile = path.join(LOG_DIR, `desktop-${name}.log`);
    const errFile = path.join(LOG_DIR, `desktop-${name}.err.log`);
    // Bound before opening: these are reopened on every launch, so without a cap they only
    // ever grow.
    capLog(outFile);
    capLog(errFile);
    out = fs.openSync(outFile, 'a');
    err = fs.openSync(errFile, 'a');
  } catch { /* fall back to ignore */ }

  log(`spawn ${name}: ${command} ${args.join(' ')}`);
  const child = spawn(command, args, {
    cwd: opts.cwd || ROOT,
    shell: opts.shell !== undefined ? opts.shell : true,
    windowsHide: true,
    // Tell the server a native folder picker exists, so the home screen can
    // offer a real browse button instead of a path textbox.
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', SHE_NATIVE_PICKER: '1', ...(opts.env || {}) },
    stdio: ['ignore', out, err],
  });
  child.on('error', (e) => log(`${name} spawn error: ${e.message}`));
  child.on('exit', (code, signal) => log(`${name} exited code=${code} signal=${signal}`));

  const entry = { child, name, command, args, restarts: 0, stopped: false };
  children.push(entry);
  return entry;
}

/**
 * Keep a helper process alive.
 *
 * The API server was observed dying on its own (exit code -1, empty stderr).
 * Because nothing restarted it, the UI kept running against a dead backend and
 * every feature looked broken. Supervise it so a crash self-heals instead of
 * silently taking the whole product down.
 */
function spawnSupervised(command, args, name, { isHealthy, cwd, env, shell }) {
  let stopping = false;

  const start = () => {
    const entry = spawnProc(command, args, name, { cwd, env, shell });
    entry.child.on('exit', async () => {
      if (stopping || isQuitting) return;
      // Give the process a moment to release its port before restarting.
      await new Promise((r) => setTimeout(r, 1200));
      if (stopping || isQuitting) return;
      if (await isHealthy()) {
        log(`${name} exited but something is still serving — not restarting`);
        return;
      }
      entry.restarts += 1;
      if (entry.restarts > 8) {
        log(`${name} giving up after ${entry.restarts} restarts`);
        return;
      }
      log(`${name} restarting (attempt ${entry.restarts})`);
      start();
    });
    return entry;
  };

  const first = start();
  return {
    get restarts() { return first.restarts; },
    stop() { stopping = true; },
  };
}

/** Kill a process tree; child.kill() alone orphans the node grandchild on Windows. */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGTERM');
    }
  } catch { /* ignore */ }
}

function stopChildren() {
  for (const entry of children) {
    if (entry.stop) entry.stop();
    const { child, name } = entry;
    if (child.exitCode == null && child.pid) {
      log(`stopping ${name} (pid ${child.pid})`);
      killTree(child.pid);
    }
  }
  children.length = 0;
}

// ─── readiness probes ───────────────────────────────────────────────────────

function waitHttp(url, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve(true);
        else retry();
      });
      req.on('error', retry);
      req.setTimeout(2000, () => { req.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() - started > timeoutMs) reject(new Error(`timeout waiting for ${url}`));
      else setTimeout(tick, 400);
    };
    tick();
  });
}

/** Is something already bound to this port (even if it is not healthy)? */
function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { try { sock.destroy(); } catch { /* ignore */ } resolve(v); };
    sock.on('connect', () => done(true));
    sock.on('error', () => done(false));
    sock.setTimeout(1200, () => done(false));
  });
}

// ─── backend bring-up ───────────────────────────────────────────────────────

/**
 * 找一个能监听的端口：先试首选，再往后试 30 个。
 *
 * 为什么需要：Hyper-V 会预留端口段，5577 在某些机器上根本绑不上；残留进程也会占着它。
 * 用户双击图标时期待的是"能用"，不是"去改配置里的端口号"。
 */
async function pickFreePort(preferred) {
  for (let i = 0; i < 30; i++) {
    const port = preferred + i;
    if (!(await portInUse(port))) return port;
  }
  return preferred; /* 30 个都被占：返回首选，让后面的错误信息如实报出来 */
}

/**
 * Ensure an API origin and a UI origin are reachable, spawning what is missing.
 *
 * Returns `{ url, problems }` — the caller decides what to do about failures
 * instead of silently loading a dead page.
 *
 * Note: the API server also serves the built UI from packages/ui/dist, so a
 * single process is enough. We prefer the Vite dev server when it is already
 * running (hot reload) and otherwise fall back to the API origin, which removes
 * the "UI is up but API is down" failure mode entirely.
 */
async function ensureBackend() {
  const problems = [];

  // 1. API (required)
  let apiUp = false;
  try {
    await waitHttp(API_HEALTH, 1500);
    apiUp = true;
    log('API already up');
  } catch {
    if (!START_OWN) {
      // Name the address that was probed. Without it the only way to tell "the backend is down"
      // from "the backend is up somewhere else" is to go read the log and reconstruct the port.
      problems.push(`API 未运行（SHE_ELECTRON_SPAWN=0，已禁用自动启动）— 已在 ${API_ORIGIN} 探测`);
    } else if (await portInUse(5577)) {
      problems.push('端口 5577 已被占用，但 /api/health 无响应 — 可能是上次残留进程');
    } else if (IS_PACKAGED) {
      log('starting packaged API…');
      const runtime = path.join(process.resourcesPath, 'runtime');
      const nodeBin = path.join(runtime, 'node.exe');
      const serverDir = path.join(runtime, 'server');
      const entry = path.join(serverDir, 'dist', 'index.js');
      const uiDir = path.join(runtime, 'ui');
      const ud = dataRoot();
      const workspace = process.env.SHE_WORKSPACE || path.join(ud, 'workspace');
      /*
       * 端口自愈：5577 被占就往后找，并把探测地址一起改掉（两处必须成对）。
       * 只在真的占了的时候才换 —— 正常情况下端口不变，界面上显示的地址也不变。
       */
      const preferredPort = Number(process.env.SHE_PORT || 5577);
      const port = await pickFreePort(preferredPort);
      if (port !== preferredPort) {
        log(`端口 ${preferredPort} 被占用，改用 ${port}`);
        useApiPort(port);
      }
      try { fs.mkdirSync(workspace, { recursive: true }); } catch { /* ignore */ }
      try { fs.mkdirSync(path.join(workspace, '.she', 'skills'), { recursive: true }); } catch { /* ignore */ }
      // Seed bundled skills once (do not overwrite user edits).
      const bundledSkills = path.join(runtime, 'skills');
      if (fs.existsSync(bundledSkills)) {
        const destSkills = path.join(workspace, '.she', 'skills');
        for (const name of fs.readdirSync(bundledSkills)) {
          const from = path.join(bundledSkills, name);
          const to = path.join(destSkills, name);
          if (!fs.existsSync(to)) {
            try {
              fs.cpSync(from, to, { recursive: true });
            } catch (e) {
              log('seed skill failed', name, e.message);
            }
          }
        }
      }
      if (!fs.existsSync(nodeBin) || !fs.existsSync(entry)) {
        problems.push('安装包缺少 runtime（node.exe 或 server），请重装 Pulse');
      } else {
        spawnSupervised(nodeBin, [...HEAP_ARGS, entry], 'server', {
          cwd: serverDir,
          shell: false,
          env: {
            SHE_UI_DIR: uiDir,
            SHE_PORT: String(port),
            SHE_HOST: '127.0.0.1',
            SHE_WORKSPACE: workspace,
            // Do not invent a global SHE_KB_PATH. An unset path stores the
            // knowledge base in this workspace's .she/kb.sqlite. A global file
            // made every project look empty and mixed their notes together.
            ...(process.env.SHE_KB_PATH ? { SHE_KB_PATH: process.env.SHE_KB_PATH } : {}),
            SHE_NATIVE_PICKER: '1',
          },
          isHealthy: async () => {
            try { await waitHttp(API_HEALTH, 1200); return true; } catch { return false; }
          },
        });
      }
    } else {
      log('starting API…');
      spawnSupervised(PNPM, ['--filter', '@she/server', 'dev'], 'server', {
        /* pnpm 起的是孙子进程，命令行 flag 传不进去，只能走 NODE_OPTIONS。 */
        env: HEAP_MB > 0
          ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=${Math.round(HEAP_MB)}`.trim() }
          : {},
        isHealthy: async () => {
          try { await waitHttp(API_HEALTH, 1200); return true; } catch { return false; }
        },
      });
    }
    if (!problems.length) {
      try {
        await waitHttp(API_HEALTH, 120000);
        apiUp = true;
        log('API up');
      } catch {
        problems.push('API 启动超时（见 logs/desktop-server.*.log 或 .she/desktop-server.*.log）');
      }
    }
  }

  if (!apiUp) {
    return { url: null, problems };
  }

  // 2. UI: prefer the Vite dev server (dev only), else API static build.
  if (!IS_PACKAGED) {
  try {
    await waitHttp(UI_DEV_URL, 1200);
    log('UI dev server already up');
    return { url: UI_DEV_URL, problems };
  } catch { /* fall through */ }

  if (START_OWN && !(await portInUse(5578))) {
    log('starting UI dev server…');
    spawnSupervised(PNPM, ['--filter', '@she/ui', 'dev'], 'ui', {
      isHealthy: async () => {
        try { await waitHttp(UI_DEV_URL, 1200); return true; } catch { return false; }
      },
    });
    try {
      await waitHttp(UI_DEV_URL, 120000);
      log('UI up');
      return { url: UI_DEV_URL, problems };
    } catch {
      problems.push('UI 开发服务器启动超时，改用服务端内置界面');
    }
  }

  } // end !IS_PACKAGED vite path
  // The API origin serves packages/ui/dist — works without the dev server.
  log(IS_PACKAGED ? 'packaged: using API origin UI' : 'falling back to API origin (built UI)');
  return { url: API_ORIGIN, problems };
}

// ─── per-workspace backends ─────────────────────────────────────────────────

/**
 * Start a server for one workspace.
 *
 * Mirrors the launcher's own spawn (same cwd, same entry, same "run the build" contract) because a
 * second way of starting the server would be a second thing to keep in step — and the launcher's
 * one is known to produce a working backend.
 */
function spawnWorkspaceBackend(root, port) {
  const serverDir = IS_PACKAGED
    ? path.join(process.resourcesPath, 'runtime', 'server')
    : path.join(ROOT, 'packages', 'server');
  const nodeBin = IS_PACKAGED
    ? path.join(process.resourcesPath, 'runtime', 'node.exe')
    : (process.platform === 'win32' ? 'node.exe' : 'node');

  // One log per workspace backend. Sharing the launcher's log would interleave several servers'
  // startup lines, which is the moment you most need to read them separately.
  let out = 'ignore';
  try {
    ensureLogDir();
    out = fs.openSync(path.join(LOG_DIR, `desktop-ws-${port}.log`), 'a');
  } catch { /* keep ignoring output rather than failing to start */ }

  const env = {
    ...process.env,
    SHE_PORT: String(port),
    SHE_HOST: '127.0.0.1',
    // This is the whole trick: the config loader reads SHE_WORKSPACE into `config.workspace.root`
    // at boot, so a process started for W *is* the W backend — no switch request needed.
    SHE_WORKSPACE: root,
  };
  /*
   * Drop the storage overrides, so state follows the workspace.
   *
   * With SHE_STATE_DIR unset the conversations live in `<ws>/.she/`, which is what makes the pool
   * key — the workspace — also the unit of ownership. Inheriting a shared state directory would put
   * two servers on one sessions file, which is the data loss this design exists to avoid.
   * SHE_KB_PATH goes for the same reason: one global knowledge base makes every project see the
   * same notes, which is a bug this project already fixed once.
   */
  delete env.SHE_STATE_DIR;
  delete env.SHE_KB_PATH;
  if (IS_PACKAGED) env.SHE_UI_DIR = path.join(process.resourcesPath, 'runtime', 'ui');

  const child = spawn(nodeBin, [...HEAP_ARGS, 'dist/index.js'], {
    cwd: serverDir,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env,
  });
  child.on('error', (e) => log(`workspace backend ${port} spawn error: ${e.message}`));
  child.on('exit', (code) => log(`workspace backend ${port} exited code=${code}`));
  return child;
}

/** Which workspace a running server is mounted on, for adopting the launcher's backend. */
function fetchCurrentWorkspace(origin) {
  return new Promise((resolve) => {
    const req = http.get(`${origin}/api/workspaces`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body).current ?? null); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(4000, () => { req.destroy(); resolve(null); });
  });
}

/** Send JSON and read the reply, for shell→backend calls that are not a window navigation. */
function postJSON(origin, path, body, method = 'POST') {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body ?? {});
    const req = http.request(`${origin}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(out); } catch { /* a non-JSON reply is still a reply */ }
        resolve({ ok: res.statusCode < 400, status: res.statusCode, json });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.write(payload);
    req.end();
  });
}

// ─── window ─────────────────────────────────────────────────────────────────

function statusPage(title, body) {
  const html = `<!doctype html><meta charset="utf-8">
<style>
  body{margin:0;height:100vh;display:grid;place-items:center;background:#0b0d12;color:#e6edf3;
       font:14px/1.65 system-ui,"Segoe UI",sans-serif}
  .card{max-width:660px;padding:28px 32px;border:1px solid rgba(130,150,190,.22);border-radius:14px;
        background:#11151e}
  h1{margin:0 0 10px;font-size:17px}
  ul{margin:10px 0 14px;padding-left:20px}
  li{margin:4px 0;color:#ffb4a2}
  code{background:#171c28;padding:2px 6px;border-radius:6px;font-size:12.5px}
  .hint{color:#8b949e;font-size:13px}
  .spin{width:14px;height:14px;border:2px solid #7c9cff;border-top-color:transparent;border-radius:50%;
        display:inline-block;animation:s .8s linear infinite;vertical-align:-2px;margin-right:8px}
  @keyframes s{to{transform:rotate(360deg)}}
</style>
<div class="card"><h1>${title}</h1>${body}</div>`;

  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function loadingPage() {
  return statusPage(
    '<span class="spin"></span>Pulse 正在启动…',
    `<p class="hint">正在拉起后端服务（首次启动约需数秒）。</p>
     <p class="hint">日志：<code>.she/desktop.log</code></p>`,
  );
}

function errorPage(problems) {
  return statusPage(
    'Pulse 启动失败',
    `<p class="hint">后端没有起来，所以界面无法工作。原因：</p>
     <ul>${problems.map((p) => `<li>${p}</li>`).join('')}</ul>
     <p class="hint">排查：查看 <code>.she/desktop.log</code> 与
     <code>.she/desktop-server.err.log</code>；<br>
     或手动运行 <code>SHE.bat</code> 后重开桌面版。</p>`,
  );
}

function createWindow(origin) {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    title: 'Pulse',
    backgroundColor: '#111318',
    show: false,
    autoHideMenuBar: true,
    icon: fs.existsSync(path.join(__dirname, 'assets', 'icon.png'))
      ? path.join(__dirname, 'assets', 'icon.png')
      : undefined,
    // Native OS chrome (black title bar + min/max/close). Frameless was reverted per product ask.
    frame: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Renderer runs in the OS sandbox. The preload only uses contextBridge +
      // ipcRenderer, both of which are available under sandbox: true, so there
      // is no reason to weaken isolation here.
      sandbox: true,
      /*
       * The access token, handed to the preload.
       *
       * A sandboxed preload has no `process.env`, so `additionalArguments` is the supported way to
       * get a value in — it arrives on the renderer's `process.argv` and nowhere else. Only the
       * single-token form can be passed: `SHE_AUTH_TOKENS` holds several tenants' tokens and picking
       * one for the desktop would silently make this shell one tenant's client, which is a decision
       * the operator has to make on purpose instead.
       *
       * 控制面凭据也走同一条路（第四轮评测 2b）：设置 / 工作区 / 配置这几个接口现在要求一份凭据，
       * 而它由后端生成在 `<appDir>/control-token`。桌面端读出来交给 preload，用户因此**不需要**
       * 手输任何东西 —— 否则"更安全"的代价会变成每个人都去关掉它。
       *
       * 两个凭据是两件事，可以同时存在：租户 token 回答"你是谁"，控制面凭据回答"你能不能改运行
       * 档位"。前端的 `lib/api.ts` 只发一个头（`x-she-token`），所以这里把两份合并成一份前端凭据：
       * 只要有一份能过对应的门，请求就能到。
       */
      additionalArguments: (() => {
        const tenant = process.env.SHE_AUTH_TOKEN;
        if (tenant) return [`--she-auth-token=${tenant}`];
        const control = readControlToken();
        return control ? [`--she-auth-token=${control}`] : [];
      })(),
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  // Show a real status page immediately so a slow/failed boot is never a blank
  // window; if the backend is already up, go straight to the app.
  //
  // `origin` is the backend this window is tied to. It is passed in rather than read from `appUrl`
  // because with one server per workspace, "the app" is no longer a single URL — a window opened
  // while looking at project B must join B's server, not the one the app happened to start with.
  const target = origin ?? appUrl;
  if (target) windowOrigin.set(win, target);
  win.loadURL(target ?? loadingPage());
  win.once('ready-to-show', () => win.show());

  windows.add(win);
  win.on('focus', () => { mainWindow = win; });
  win.on('closed', () => {
    windows.delete(win);
    if (mainWindow === win) mainWindow = [...windows][windows.size - 1] ?? null;
  });

  /**
   * Closing hides to the tray, but asks first if the agent is mid-task.
   *
   * The renderer publishes `window.__sheBusy`, so main can decide without an
   * IPC round-trip. Hiding while a turn is running would look like the work was
   * cancelled, so the user gets a real choice.
   */
  win.on('close', async (e) => {
    if (isQuitting) return;
    e.preventDefault();

    let busy = false;
    try {
      busy = await win.webContents.executeJavaScript('window.__sheBusy === true');
    } catch { /* renderer gone: treat as idle */ }

    if (!busy) {
      win.hide();
      return;
    }

    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['继续运行（取消）', '转到后台继续', '停止并退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      message: '智能体还在执行任务',
      detail:
        '任务不会因为关窗口而中断。\n\n' +
        '· 继续运行：什么都不做，回到界面\n' +
        '· 转到后台继续：隐藏窗口，任务照常跑完（可从托盘恢复）\n' +
        '· 停止并退出：终止一切，正在执行的任务会丢失',
    });

    if (response === 0) return;
    if (response === 1) { win.hide(); return; }
    isQuitting = true;
    app.quit();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow = win;
  return win;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // Prefer an existing window before creating another.
    const alive = [...windows].filter((w) => !w.isDestroyed());
    if (alive.length) { mainWindow = alive[alive.length - 1]; }
    else { createWindow(); return; }
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * Open an additional window.
 *
 * It joins the backend the window you were just using is on, rather than whatever the app started
 * with. That is the user's rule for two windows on one project: the window that got there first owns
 * it, and the new one attaches without moving anything. Opening a window on a *different* project is
 * then a deliberate act — picking that workspace — and only then does this window get its own
 * server.
 */
function openNewWindow() {
  const from = focused();
  const origin = (from && windowOrigin.get(from)) || appUrl;
  const win = createWindow(origin);
  // Offset slightly so a second window does not land exactly on the first.
  try {
    const [x, y] = win.getPosition();
    win.setPosition(x + 28, y + 28);
  } catch { /* ignore */ }
  return win;
}

/**
 * Move a window onto the backend for `root`, starting one if this workspace has none yet.
 *
 * Returns the origin it ended up on, or null when the pool is unavailable (Vite dev server, an
 * older shell) so the caller can fall back to the in-page switch instead of doing nothing.
 */
async function openWorkspaceInWindow(win, root) {
  if (!pool || !win || win.isDestroyed() || !root) return null;
  const entry = await pool.ensure(root);
  windowOrigin.set(win, entry.origin);
  /*
   * `?ws=` carries the target across the navigation.
   *
   * Changing origin is unavoidable here — the backend for another workspace is a different port —
   * and per-origin `sessionStorage` means the "I already entered a workspace" flag does not survive
   * it. Without the parameter the window would land on the landing page and the user would have to
   * pick the folder they just picked again.
   */
  await win.loadURL(`${entry.origin}/?ws=${encodeURIComponent(entry.root)}`);
  log(`window moved to backend for ${entry.root} (${entry.origin})`);
  return entry.origin;
}

function createTray() {
  const trayIconFile = path.join(__dirname, 'assets', 'icon-32.png');
  const fromFile = fs.existsSync(trayIconFile) ? nativeImage.createFromPath(trayIconFile) : nativeImage.createEmpty();
  const img = fromFile.isEmpty() ? nativeImage.createEmpty() : fromFile;
  tray = new Tray(
    img.isEmpty()
      ? nativeImage.createFromDataURL(
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAFUlEQVQ4T2NkYGD4z0AEYBxVSF+FAP7uAv6j3o2ZAAAAAElFTkSuQmCC',
        )
      : img,
  );
  tray.setToolTip('Pulse');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Pulse', click: () => showMainWindow() },
      { label: 'New Window', click: () => openNewWindow() },
      { label: 'Hide', click: () => mainWindow && mainWindow.hide() },
      { type: 'separator' },
      { label: 'Quit', click: () => { isQuitting = true; app.quit(); } },
    ]),
  );
  tray.on('double-click', () => showMainWindow());
}

// ─── lifecycle ──────────────────────────────────────────────────────────────

// ─── native dialogs ─────────────────────────────────────────────────────────
//
// Lets the renderer offer a real folder/file picker, the way Cursor does,
// instead of making the user type absolute paths.

/**
 * The window the user is interacting with.
 *
 * Module-level because both the IPC handlers and the application menu need it,
 * and with several windows open "mainWindow" alone is not enough.
 */
function focused() {
  const w = BrowserWindow.getFocusedWindow();
  if (w && !w.isDestroyed()) return w;
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  const alive = [...windows].filter((x) => !x.isDestroyed());
  return alive[alive.length - 1];
}

function registerIpc() {
  ipcMain.handle('she:pickFolder', async () => {
    const win = focused();
    const r = await dialog.showOpenDialog(win, {
      title: '选择工作区',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  });

  ipcMain.handle('she:pickFile', async (_e, filters) => {
    const win = focused();
    const r = await dialog.showOpenDialog(win, {
      title: '选择文件',
      properties: ['openFile', 'multiSelections'],
      filters: Array.isArray(filters) && filters.length
        ? filters
        : [{ name: '知识文件', extensions: ['md', 'txt', 'json', 'jsonl', 'csv', 'yaml', 'yml'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths;
  });

  /** Open another window; lets the renderer offer it from the UI. */
  ipcMain.handle('she:newWindow', () => { openNewWindow(); });

  /**
   * Switch this window to a workspace, using that workspace's own backend.
   *
   * The renderer used to POST `/api/workspaces/switch`, which moves the *server's* workspace root.
   * With one shared server that moved every window at once — the reported "window A changes when
   * window B runs something". Routing it here means the switch is scoped to one window: it gets the
   * backend for that workspace, and no other window's server is touched.
   *
   * Two failure modes, deliberately kept apart:
   *
   *   · Returns **null** when there is no pool at all (dev-server UI, an older shell). Only this
   *     means "this shell cannot do per-workspace backends", and only this may fall back to the
   *     in-page switch.
   *   · **Throws** when the pool exists but could not deliver — no port, spawn failed, health
   *     timeout. That must NOT fall back. Falling back would move the shared backend, which is the
   *     cross-window pollution this whole mechanism removes; and it would do it precisely when
   *     something is already wrong, i.e. silently, which is how it went unnoticed the first time.
   *     The renderer surfaces the error instead.
   */
  ipcMain.handle('she:openWorkspace', async (_e, root) => {
    if (!pool) return null;
    return (await openWorkspaceInWindow(focused(), root)) ?? null;
  });

  /**
   * The renderer just wrote settings; let the other workspaces' backends catch up.
   *
   * Settings live in one `.env`, but each backend keeps its own `config` in memory and reads that
   * file only at startup — so a change made in one window took effect in that window alone until the
   * others were restarted. Measured before this existed: window A set the input price to 7 and read
   * back 7, while window B went on reading 1.
   *
   * The body is **replayed through the same `PUT /api/settings`** the writing window just called,
   * rather than applied by a bespoke "reload" endpoint: that handler already syncs `process.env`,
   * decides whether a change is structural enough to rebuild agents, and relocates state when the
   * workspace moves. A second implementation of those rules would be a second place for them to
   * drift apart.
   *
   * Workspace-scoped fields are stripped — see `SETTINGS_NOT_FORWARDED`. Best-effort by design: the
   * write already succeeded, and a backend that could not be reached still reads the file on its
   * next start, so a failure here is logged rather than surfaced as an error.
   */
  ipcMain.handle('she:settingsChanged', async (e, body) => {
    if (!pool) return { sent: 0, failed: 0 };
    const payload = { ...(body || {}) };
    for (const key of SETTINGS_NOT_FORWARDED) delete payload[key];
    if (Object.keys(payload).length === 0) return { sent: 0, failed: 0 };

    const sender = e.sender ? windowOrigin.get(BrowserWindow.fromWebContents(e.sender)) : null;
    let sent = 0;
    let failed = 0;
    await Promise.all(pool.list().map(async (entry) => {
      // The sender's own backend has already applied this; re-sending would rebuild its agents.
      if (entry.origin === sender) return;
      const r = await postJSON(entry.origin, '/api/settings', payload, 'PUT');
      if (r.ok) { sent++; return; }
      failed++;
      log(`settings broadcast to ${entry.origin} failed: ${r.error ?? `HTTP ${r.status}`}`);
    }));
    if (sent || failed) log(`settings broadcast: ${sent} ok, ${failed} failed`);
    return { sent, failed };
  });

  ipcMain.handle('she:minimize', () => {
    const w = focused();
    if (w) w.minimize();
  });
  ipcMain.handle('she:maximize', () => {
    const w = focused();
    if (!w) return;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  });
  ipcMain.handle('she:close', () => {
    const w = focused();
    if (w) w.close();
  });
}

app.whenReady().then(async () => {
  log('desktop starting');

  // Force a dark native theme so the OS-drawn title bar and its buttons match
  // the app instead of showing a light strip above the content.
  try { nativeTheme.themeSource = 'dark'; } catch { /* older Electron */ }

  registerIpc();

  /**
   * Application menu.
   *
   * Kept hidden by default (autoHideMenuBar) so the window stays clean, but a
   * real File menu now exists: 「新建窗口」is the discoverable path to a second
   * window, alongside Ctrl+Shift+N and the tray item.
   */
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: '文件',
        submenu: [
          { label: '新建窗口', accelerator: 'CommandOrControl+Shift+N', click: () => openNewWindow() },
          { label: '新建会话', accelerator: 'CommandOrControl+N', click: () => focused()?.webContents.send('she:newSession') },
          { type: 'separator' },
          { label: '显示主窗口', accelerator: 'CommandOrControl+Shift+S', click: () => showMainWindow() },
          { label: '退出', click: () => { isQuitting = true; app.quit(); } },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
          { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        ],
      },
      {
        label: '视图',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { label: '新建窗口', click: () => openNewWindow() },
          { label: '最小化', role: 'minimize' },
          { label: '关闭窗口', role: 'close' },
        ],
      },
    ]),
  );

  const win = createWindow();
  createTray();
  globalShortcut.register('CommandOrControl+Shift+S', () => showMainWindow());
  globalShortcut.register('CommandOrControl+Shift+N', () => openNewWindow());

  let url = null;
  let problems = [];
  try {
    ({ url, problems } = await ensureBackend());
  } catch (err) {
    problems = [`未预期的启动错误：${err && err.message ? err.message : String(err)}`];
  }

  if (!url) {
    log('startup failed:', problems.join(' | '));
    await win.loadURL(errorPage(problems));
    return;
  }

  if (problems.length) log('warnings:', problems.join(' | '));
  log(`loading ${url}`);
  appUrl = url;
  /*
   * The pool can only be built once we know where the first backend is, and only when that backend
   * also serves the UI.
   *
   * Against the Vite dev server the UI origin is not an API origin, so a window's `/api/...` calls
   * would keep going through Vite's proxy to the single launcher backend no matter which server this
   * window was "moved" to — a pool would look like it worked while changing nothing. Better to leave
   * it off and say so than to move windows around for no effect.
   */
  if (url === API_ORIGIN) {
    /*
     * No port range is configured, on purpose.
     *
     * The first version scanned a fixed window (5700–5739) and on this machine every one of those was
     * unavailable — Windows/Hyper-V had reserved 5641–5740 — so every workspace switch failed. The
     * pool now asks the OS for a free port (bind port 0, read it back, close), which cannot land in a
     * reserved range because the OS never hands one out.
     */
    pool = new BackendPool({ spawnChild: spawnWorkspaceBackend, log });
    const current = await fetchCurrentWorkspace(url);
    if (current) pool.register(current, url);
    else log('pool: 未能确认当前工作区，新窗口将回退到共享后端');
  } else {
    log('pool: 界面由开发服务器提供，逐工作区后端已禁用（窗口共享同一后端）');
  }
  // Point every open window at the app, not just the first one.
  for (const w of windows) {
    if (w.isDestroyed()) continue;
    if (!windowOrigin.has(w)) windowOrigin.set(w, url);
    w.loadURL(url).catch(() => { /* closed mid-navigation */ });
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  // Workspace backends are children of this process, so they go down with it. The launcher's own
  // backend is adopted, not spawned, so the pool leaves it to `she stop`.
  try { if (pool) pool.stopAll(); } catch { /* ignore */ }
  stopChildren();
});

app.on('before-quit', () => { isQuitting = true; });

app.on('window-all-closed', () => {
  // Tray app: stay alive on Windows/Linux unless the user is quitting.
  if (process.platform === 'darwin') return;
  if (isQuitting) stopChildren();
});
