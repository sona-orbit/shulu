// lib/browser.mjs —— 啟動 / 連線 Chrome，封裝 Chrome DevTools Protocol（CDP）
// 連線，以及分頁（target）管理。
//
// 零相依：只用 Node.js 內建的 fetch、WebSocket、child_process、fs、net。

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.dirname(__dirname);
export const PROFILES_DIR = path.join(ROOT_DIR, "profiles");

function log(...args) {
  // 規格要求：stdout 只能輸出 MCP 協定訊息，所有 log 一律寫 stderr。
  console.error("[shulu/browser]", ...args);
}

// ---- 找 Chrome 執行檔 ---------------------------------------------------

/**
 * 依環境變數 SHULU_CHROME，或系統預設路徑，找出可用的 Chrome/Chromium
 * 執行檔路徑。找不到就丟例外。
 */
export function findChromeExecutable() {
  if (process.env.SHULU_CHROME && fs.existsSync(process.env.SHULU_CHROME)) {
    return process.env.SHULU_CHROME;
  }
  const candidates = [];
  if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable");
    candidates.push("/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "找不到 Chrome 執行檔，請安裝 Google Chrome，或用 SHULU_CHROME 環境變數指定路徑"
  );
}

// ---- 找空 port ----------------------------------------------------------

/**
 * 找一個目前沒人用的 TCP port（讓作業系統隨機挑一個空的）。
 */
export function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---- profile 路徑 / port 檔 -----------------------------------------------

/** 改過名的 profile：舊名字留成捷徑（symlink），一律換算成現在的名字，兩個名字才不會被當成兩組（2026-12-23 改名）。 */
export function canonical(profile) {
  try { return path.basename(fs.realpathSync(path.join(PROFILES_DIR, profile))); } catch { return profile; }
}

export function profileDir(profile) {
  return path.join(PROFILES_DIR, canonical(profile));
}

export function portFile(profile) {
  return path.join(profileDir(profile), ".shulu-port");
}

function ensureProfileDir(profile) {
  const dir = profileDir(profile);
  fs.mkdirSync(dir, { recursive: true });
  try {
    // profiles/ 裡存著登入 cookie，資料夾權限限制成 700（僅本人可讀寫）。
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows 等不支援 chmod 的平台就算了，不影響功能。
  }
  return dir;
}

function readPortFile(profile) {
  const file = portFile(profile);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8").trim();
  const port = Number.parseInt(raw, 10);
  return Number.isFinite(port) && port > 0 ? port : null;
}

/**
 * 用 /json/version 端點探測某個 port 上是不是真的有 Chrome CDP 在聽。
 * 連得上回傳版本資訊物件，連不上回傳 null。
 */
export async function probeChromeVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ---- 誰在用（用完就關）-----------------------------------

const HOLD_IDLE_MS = 10 * 60_000;      // 沒有程序看著時（inspect_page），閒置多久就關
const HOLD_WINDOW_MS = 30 * 60_000;    // 開視窗等人登入，畫面多久沒變化就關
const WAIT_BUSY_MS = 3 * 60_000;       // 同一組登入有別的工作在用，最多等多久

export const runDir = (profile) => path.join(PROFILES_DIR, ".run", canonical(profile));
export const stopFile = (profile) => path.join(runDir(profile), "stop");
const leaseDir = (profile) => path.join(runDir(profile), "leases");
const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
};
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
};
const caller = () => path.basename(process.argv[1] || "node") + (process.argv[2] && !process.argv[2].startsWith("-") ? " " + process.argv[2].slice(0, 40) : "");

/** 現在誰在用。workers＝還活著的程序；hold＝還沒到閒置時間。touch：有動靜，閒置時間重新算。 */
export function leaseState(profile, { touch = false } = {}) {
  const out = { workers: [], hold: false, who: "" };
  let names = [];
  try { names = fs.readdirSync(leaseDir(profile)).filter((n) => n.endsWith(".json")); } catch { return out; }
  for (const name of names) {
    const file = path.join(leaseDir(profile), name);
    const lease = readJson(file);
    if (!lease) continue;
    if (name === "hold.json") {
      if (touch) writeJson(file, { ...lease, until: Date.now() + lease.idle });
      if (touch || lease.until > Date.now()) out.hold = true;
      out.who ||= lease.who;
    } else if (isAlive(lease.pid)) {
      out.workers.push(lease);
      out.who = lease.who;
    } else fs.rmSync(file, { force: true });
  }
  return out;
}

const workFile = (profile, pid) => path.join(leaseDir(profile), `work-${pid}.json`);
const uses = new Map(); // 這個程序裡同一個 profile 開了幾次（MCP 伺服器會重複用）

/** 用完了。hold 有給就改成「閒置多久才關」，沒給就讓看管程式馬上收。長時間活著的程序（MCP）一定要呼叫；短腳本結束時會自動算用完。 */
export function releaseChrome(profile, { hold = 0 } = {}) {
  if (hold) holdChrome(profile, hold);
  const left = (uses.get(profile) || 0) - 1;
  if (left > 0) { uses.set(profile, left); return; }
  uses.delete(profile);
  fs.rmSync(workFile(profile, process.pid), { force: true });
}
function holdChrome(profile, idle) {
  const old = readJson(path.join(leaseDir(profile), "hold.json"));
  const ms = old && old.until > Date.now() ? Math.max(old.idle, idle) : idle;
  writeJson(path.join(leaseDir(profile), "hold.json"), { until: Date.now() + ms, idle: ms, who: caller() });
}

/** 同一個 profile 的開與關一次只做一件。 */
export async function withLock(profile, fn) {
  const lock = path.join(runDir(profile), "lock");
  fs.mkdirSync(runDir(profile), { recursive: true });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let pid = 0;
      try { pid = Number(fs.readFileSync(lock, "utf8")); } catch { continue; }
      if (pid && !isAlive(pid)) { fs.rmSync(lock, { force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`profile「${profile}」一直有別的程式在開或關（pid ${pid}）`);
      await sleep(150);
    }
  }
  try { return await fn(); } finally { fs.rmSync(lock, { force: true }); }
}

/** Chrome 的啟動參數。關掉自動化用不到、又會一直佔空間的東西。 */
export function chromeArgs(profile, port, headless) {
  const args = [
    `--user-data-dir=${profileDir(profile)}`,
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    // 一律開 Default 這個 Chrome 使用者。同一個設定檔裡加了第二個使用者時，Chrome 會開「上次用的那個」，
    // 流程就會用錯帳號。
    "--profile-directory=Default",
    "--disable-extensions",
    "--disable-sync",
    "--disable-component-update",
    "--disable-features=OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,OptimizationHints",
    "--disk-cache-size=52428800",
  ];
  // 不用桌面鑰匙圈加密 cookie：在 VNC 桌面登入、之後由背景服務跑時才讀得到同一份登入
  if (process.platform === "linux") args.push("--password-store=basic");
  // 視窗太窄時 Search Console 的檢查欄會收成放大鏡、填不進去（12-19）
  if (headless) args.push("--headless=new", "--window-size=1440,900");
  return args;
}

/**
 * 啟動看管程式。macOS 上從 ssh 或 screen 進來的程序拿不到登入鑰匙圈（Chrome 會變成沒登入），
 * 這時改請 launchd 在桌面工作階段裡啟動。
 */
function startKeeper(profile, ...args) {
  profile = canonical(profile);
  fs.mkdirSync(runDir(profile), { recursive: true });
  const cmd = [process.execPath, path.join(ROOT_DIR, "lib", "keeper.mjs"), profile, ...args.map(String)];
  let gui = true;
  if (process.platform === "darwin") {
    try { gui = execFileSync("/bin/launchctl", ["managername"], { encoding: "utf8" }).trim() === "Aqua"; } catch { /* 當成桌面 */ }
  }
  if (gui) {
    spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true, cwd: ROOT_DIR }).unref();
    return;
  }
  // 每次用新名字：剛關完馬上再開時，舊的看管程式還沒退場，同名會被 launchd 拒絕。結束時它會自己登出
  const label = `local.shulu-keeper.${profile}.${Date.now()}`;
  const domain = `gui/${process.getuid()}`;
  const file = path.join(runDir(profile), "keeper.plist");
  const esc = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${esc(label)}</string>
<key>ProgramArguments</key><array>${cmd.map((a) => `<string>${esc(a)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${esc(ROOT_DIR)}</string>
<key>RunAtLoad</key><true/><key>AbandonProcessGroup</key><true/></dict></plist>`);
  execFileSync("/bin/launchctl", ["bootstrap", domain, file], { stdio: "ignore", timeout: 15_000 });
}

const keeperAlive = (profile) => {
  const k = readJson(path.join(runDir(profile), "keeper.json"));
  return Boolean(k && isAlive(k.pid));
};

/**
 * 啟動或重用某個 profile 的 Chrome，回傳可用的 CDP HTTP port。用完會自動關，呼叫端不用自己關：
 * - 一般：這個程序活著就算在用，結束（或當掉）後約 20 秒關掉。長時間活著的程序用完要呼叫 releaseChrome。
 * - options.hold（毫秒）：不綁程序，改成閒置這麼久才關（inspect_page、等人登入）。
 * - options.owner（pid）：綁到別的程序（例如叫這支腳本的那個程式）。
 * 同一組登入正被別的工作用著時，最多等 3 分鐘，還是不行就丟例外。
 */
export async function ensureChrome(profile, options = {}) {
  ensureProfileDir(profile);
  const me = options.owner || process.pid;
  const mine = (w) => w.pid === me || w.pid === process.pid || w.pid === process.ppid;
  const deadline = Date.now() + (options.wait ?? WAIT_BUSY_MS);
  for (;;) {
    const got = await withLock(profile, async () => {
      const others = leaseState(profile).workers.filter((w) => !mine(w));
      if (others.length) return { busy: others[0].who };
      fs.rmSync(stopFile(profile), { force: true });
      const had = readJson(workFile(profile, me));
      if (options.hold) holdChrome(profile, options.hold);
      else writeJson(workFile(profile, me), { pid: me, who: caller(), since: Date.now() });
      try {
        const existing = readPortFile(profile);
        if (existing && (await probeChromeVersion(existing))) {
          log(`profile ${profile} 已有 Chrome 在跑，沿用 port ${existing}`);
          if (!keeperAlive(profile)) startKeeper(profile, "adopt", existing);
          return { port: existing };
        }
        fs.rmSync(portFile(profile), { force: true });
        const headless = options.headless === true || (options.headless === undefined && process.env.SHULU_HEADLESS === "1");
        log(`啟動 Chrome（profile=${profile}, headless=${headless}）`);
        startKeeper(profile, headless ? "headless" : "window");
        const limit = Date.now() + 30_000;
        while (Date.now() < limit) {
          await sleep(200);
          const port = readPortFile(profile);
          if (port && (await probeChromeVersion(port))) return { port };
        }
        throw new Error(`Chrome 30 秒內沒有開起來（profile=${profile}，看 profiles/.run/keeper.log）`);
      } catch (err) {
        if (!had) fs.rmSync(workFile(profile, me), { force: true });
        throw err;
      }
    });
    if (got.port) {
      if (!options.hold && me === process.pid) uses.set(profile, (uses.get(profile) || 0) + 1);
      return got.port;
    }
    if (Date.now() > deadline) throw new Error(`profile「${profile}」正被別的工作使用（${got.busy}），等了還沒用完`);
    await sleep(2000);
  }
}

/** 關掉某個 profile 的 Chrome（會先存登入）。有別的程序正在用就不關，除非 force。回傳 { ok, note }。 */
export async function closeChrome(profile, { force = false } = {}) {
  const status = await chromeStatus(profile);
  if (!status.running && !keeperAlive(profile)) return { ok: true, note: "本來就沒開" };
  const busy = leaseState(profile).workers.filter((w) => w.pid !== process.pid && w.pid !== process.ppid);
  if (busy.length && !force) return { ok: false, note: `正被 ${busy[0].who} 使用，沒有關` };
  if (!keeperAlive(profile)) {
    startKeeper(profile, "adopt", status.port);
    for (let i = 0; i < 50 && !keeperAlive(profile); i++) await sleep(100);
  }
  fs.writeFileSync(stopFile(profile), "");
  for (let i = 0; i < 200; i++) {
    await sleep(200);
    if (!keeperAlive(profile) && !(await chromeStatus(profile)).running) {
      const saved = readJson(path.join(runDir(profile), "last-close.json"))?.saved;
      return { ok: true, note: saved === -1 ? "已關閉；關掉就消失的那種登入沒存成（拿不到鑰匙圈），其他登入照常保留" : "已關閉，登入已存" };
    }
  }
  return { ok: false, note: "40 秒內沒有關掉，看 profiles/.run/keeper.log" };
}

/** 開有畫面的視窗給人操作（登入）。正在無視窗模式跑就先關掉再開。視窗沒動靜 30 分鐘會自己關。 */
export async function openWindow(profile, url) {
  let status = await chromeStatus(profile);
  let switched = false;
  if (status.running && (await isHeadlessChrome(status.port))) {
    const closed = await closeChrome(profile);
    if (!closed.ok) throw new Error(closed.note);
    switched = true;
  }
  const opened = await openNewPageSession(profile, url, { headless: false, hold: HOLD_WINDOW_MS });
  opened.session.close();
  if (await isHeadlessChrome(opened.port)) throw new Error("開出來的不是視窗");
  return { port: opened.port, tab: opened.tab, switched };
}

/** 正在跑的熟路 Chrome：[{ pid, profile, port }]。要指定 UTF-8，不然排程環境的 ps 會把中文路徑印成 M-gM^F…，比對不到。 */
export function listChromes() {
  const lines = execFileSync("ps", ["axww", "-o", "pid=,command="], {
    encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" },
  }).split("\n");
  const out = [];
  for (const line of lines) {
    if (line.includes("--type=") || !line.includes("--user-data-dir=")) continue;
    const at = line.indexOf(`--user-data-dir=${PROFILES_DIR}/`);
    const port = /--remote-debugging-port=(\d+)/.exec(line);
    if (at < 0 || !port) continue;
    const profile = canonical(line.slice(at + `--user-data-dir=${PROFILES_DIR}/`.length).split(/[\s/]/)[0]);
    out.push({ pid: Number(line.trim().split(/\s+/)[0]), profile, port: Number(port[1]) });
  }
  return out;
}

/** 替沒人看管的熟路 Chrome（舊版程式開的）補上看管程式，閒置就會關。回傳補了哪些。 */
export function sweep() {
  const found = [];
  for (const c of listChromes()) {
    if (keeperAlive(c.profile)) continue;
    holdChrome(c.profile, HOLD_IDLE_MS);
    startKeeper(c.profile, "adopt", c.port);
    found.push(c.profile);
  }
  return found;
}

export { HOLD_IDLE_MS, HOLD_WINDOW_MS };

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 檢查某 profile 目前是否有 Chrome 在跑（不會啟動新的）。
 */
export async function chromeStatus(profile) {
  const port = readPortFile(profile);
  if (!port) return { running: false, port: null };
  const info = await probeChromeVersion(port);
  return { running: Boolean(info), port: info ? port : null };
}

/**
 * 列出 profiles/ 底下所有 profile 名稱。
 */
export function listProfileNames() {
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  return fs
    .readdirSync(PROFILES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

// ---- CDP 連線封裝 ---------------------------------------------------------

/**
 * 代表一個對 Chrome 某分頁（target）的 CDP WebSocket 連線。
 * 提供 send(method, params) 做 request/response，以及 on(event, handler)
 * 訂閱事件通知。
 */
class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;

    ws.addEventListener("message", (ev) => this._onMessage(ev.data));
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, pending] of this.pending) {
        pending.reject(new Error("CDP 連線已關閉"));
      }
      this.pending.clear();
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message || "CDP 回傳錯誤"));
      } else {
        resolve(msg.result);
      }
      return;
    }
    if (msg.method) {
      const handlers = this.listeners.get(msg.method);
      if (handlers) {
        for (const handler of handlers) {
          try {
            handler(msg.params);
          } catch (err) {
            log("事件處理器丟出例外：", err);
          }
        }
      }
    }
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("CDP 連線已關閉"));
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(payload);
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // 忽略關閉時的錯誤。
    }
  }
}

/**
 * 連到某個 webSocketDebuggerUrl，回傳就緒的 CdpSession。
 */
export function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => resolve(new CdpSession(ws)));
    ws.addEventListener("error", (ev) => reject(new Error("CDP WebSocket 連線失敗：" + ev.message)));
  });
}

/**
 * 透過 HTTP /json/new 在瀏覽器裡開一個新分頁，回傳分頁資訊
 * （含 id 與 webSocketDebuggerUrl）。
 */
export async function createTab(port, url = "about:blank") {
  const res = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
    { method: "PUT", signal: AbortSignal.timeout(5000) }
  );
  if (!res.ok) throw new Error("開新分頁失敗：HTTP " + res.status);
  return await res.json();
}

/**
 * 列出瀏覽器目前所有分頁（含 webSocketDebuggerUrl）。
 */
export async function listTabs(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("列分頁失敗：HTTP " + res.status);
  const all = await res.json();
  return all.filter((t) => t.type === "page");
}

/**
 * 關掉某個分頁。
 */
export async function closeTab(port, targetId) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`, {
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    log("關閉分頁時出錯（忽略）：", err.message);
  }
}

/** 背景分頁沒有焦點，文字會打不進欄位；讓頁面當成自己在前景，不必真的把視窗叫出來。 */
async function focusPage(session) {
  await session.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
}

/**
 * 高階輔助函式：確保某 profile 的 Chrome 在跑，開一個新分頁，
 * 並連上該分頁的 CDP，回傳 { port, tab, session }。
 * 用完記得呼叫 session.close()，必要時再 closeTab(port, tab.id)。整個 Chrome 會自己關（見 ensureChrome）。
 */
export async function openNewPageSession(profile, url, options = {}) {
  const port = await ensureChrome(profile, options);
  // 呼叫端要背景（headless: true），但這個 profile 已經有「有畫面」的 Chrome 在跑（沿用、不能關）：
  // 用背景分頁開，不把視窗叫到前面。/json/new 會讓縮小的視窗跳出來搶焦點。
  const tab =
    options.headless === true && !(await isHeadlessChrome(port))
      ? await createBackgroundTab(port, url || "about:blank")
      : await createTab(port, url || "about:blank");
  const session = await connectCdp(tab.webSocketDebuggerUrl);
  await focusPage(session);
  return { port, tab, session };
}

/** 這個除錯埠上的 Chrome 是不是無頭模式（/json/version 的 Browser 會是 HeadlessChrome/…）。 */
export async function isHeadlessChrome(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) });
    const info = await res.json();
    // 新版無頭模式（--headless=new）的 Browser 欄位也是 Chrome/…，User-Agent 才有 HeadlessChrome
    return /Headless/i.test(`${info.Browser || ""} ${info["User-Agent"] || ""}`);
  } catch {
    return false;
  }
}

/**
 * 用 CDP Target.createTarget {background: true} 開分頁：不切到前景、不把視窗叫出來。
 * 注意：有畫面的 Chrome 裡的背景分頁是「隱藏」狀態，靠捲動載入的流程可能變慢或載不到。
 */
export async function createBackgroundTab(port, url = "about:blank") {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) });
  const info = await res.json();
  const browserSession = await connectCdp(info.webSocketDebuggerUrl);
  try {
    const { targetId } = await browserSession.send("Target.createTarget", { url, background: true });
    const tabs = await listTabs(port);
    const tab = tabs.find((t) => t.id === targetId);
    if (!tab) throw new Error("背景分頁開了但在分頁清單裡找不到：" + targetId);
    return tab;
  } finally {
    browserSession.close();
  }
}

/**
 * 高階輔助函式：連到某 profile 目前「最後使用」的分頁（給 inspect_page 的
 * tab 參數用），找不到就跟 openNewPageSession 一樣開新分頁。
 */
export async function attachToTabOrNew(profile, options = {}) {
  const port = await ensureChrome(profile, options);
  const tabs = await listTabs(port);
  let tab = tabs[0];
  if (!tab) {
    tab = await createTab(port, "about:blank");
  }
  const session = await connectCdp(tab.webSocketDebuggerUrl);
  await focusPage(session);
  return { port, tab, session };
}
