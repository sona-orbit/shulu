#!/usr/bin/env node
// lib/keeper.mjs —— 看管一個 profile 的 Chrome：開、還原登入、用完就關、存登入、清快取。
//
//   node lib/keeper.mjs <profile> headless|window     開 Chrome 並看管到關掉
//   node lib/keeper.mjs <profile> adopt <port>        接管已經在跑、沒人看管的 Chrome（閒置就關）
//
// 每個 Chrome 配一支，由 lib/browser.mjs 的 ensureChrome 啟動，不用自己跑。
// 誰在用記在 profiles/.run/<profile>/leases/：
//   work-*.json  { pid }          那個程序還活著就算在用（結束或當掉都算用完）
//   hold.json    { until, idle }  沒有程序看著的情況（inspect_page、等人登入）：閒置 idle 毫秒就算用完
// 沒人用滿 GRACE_MS 就關整個 Chrome。紀錄寫 profiles/.run/keeper.log。

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  PROFILES_DIR, chromeArgs, connectCdp, findChromeExecutable, findFreePort, leaseState, listChromes, listTabs,
  portFile, probeChromeVersion, profileDir, runDir, sleep, stopFile, withLock,
} from "./browser.mjs";

const GRACE_MS = 20_000;
const [profile, mode, adoptPort] = process.argv.slice(2);
const dir = profileDir(profile);
const LOG = path.join(PROFILES_DIR, ".run", "keeper.log");
const note = (event, extra = {}) => {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1_000_000) fs.renameSync(LOG, LOG + ".old");
    fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), profile, event, ...extra }) + "\n");
  } catch { /* 紀錄寫不了不影響看管 */ }
};

// ---- 關掉就消失的登入（session cookie）：加密存起來，下次開再放回去 ------------
// 有到期日的 cookie Chrome 自己會存；這裡只補它不存的那種。金鑰放 Mac 登入鑰匙圈，拿不到就不存（不落明文）。
const SESSION_FILE = path.join(dir, ".shulu-session");
function sessionKey() {
  if (process.platform !== "darwin") return null;
  const sec = (args, input) => execFileSync("/usr/bin/security", args, { input, encoding: "utf8", timeout: 8000, stdio: ["pipe", "pipe", "ignore"] }).trim();
  const find = () => { try { return sec(["find-generic-password", "-a", "shulu", "-s", "shulu-session-key", "-w"]); } catch { return ""; } };
  try {
    let hex = find();
    // 兩個看管程式同時建第一把時，後到的會「已存在」：不管錯誤，再讀一次就好
    if (!hex) { try { sec(["-i"], `add-generic-password -a shulu -s shulu-session-key -w ${crypto.randomBytes(32).toString("hex")}\n`); } catch { /* 已存在 */ } hex = find(); }
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
  } catch { return null; }
}
function toParam(c) {
  const p = { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly };
  for (const k of ["sameSite", "priority", "sourceScheme", "sourcePort", "partitionKey"]) if (c[k] !== undefined) p[k] = c[k];
  if (!c.session && c.expires > 0) p.expires = c.expires;
  return p;
}
async function browserCdp(port) {
  const info = await probeChromeVersion(port);
  return info ? connectCdp(info.webSocketDebuggerUrl) : null;
}
const limit = (promise, ms) => Promise.race([promise, sleep(ms).then(() => { throw new Error("逾時"); })]);
async function saveSession(port) {
  let cdp;
  try {
    cdp = await limit(browserCdp(port), 5000);
    if (!cdp) return 0;
    const { cookies } = await limit(cdp.send("Storage.getCookies"), 10_000);
    // 接管來的 Chrome 可能是從 ssh 開的，拿不到鑰匙圈、存檔的登入下次讀不回來，所以全部存；下次關的時候就只剩會消失的那種
    const keep = cookies.filter((c) => c.session || mode === "adopt").map(toParam);
    if (!keep.length) { fs.rmSync(SESSION_FILE, { force: true }); return 0; }
    const key = sessionKey();
    if (!key) return -1;
    const iv = crypto.randomBytes(12), enc = crypto.createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([enc.update(JSON.stringify(keep), "utf8"), enc.final()]);
    fs.writeFileSync(SESSION_FILE + ".tmp", Buffer.concat([iv, enc.getAuthTag(), body]), { mode: 0o600 });
    fs.renameSync(SESSION_FILE + ".tmp", SESSION_FILE);
    return keep.length;
  } catch { return -1; } finally { cdp?.close(); }
}
async function restoreSession(port) {
  if (!fs.existsSync(SESSION_FILE)) return 0;
  let cdp;
  try {
    const key = sessionKey(), raw = fs.readFileSync(SESSION_FILE);
    if (!key) return -1;
    const dec = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    dec.setAuthTag(raw.subarray(12, 28));
    const saved = JSON.parse(Buffer.concat([dec.update(raw.subarray(28)), dec.final()]).toString("utf8"));
    cdp = await limit(browserCdp(port), 5000);
    const id = (c) => [c.name, c.domain, c.path, JSON.stringify(c.partitionKey || "")].join("|");
    const have = new Set((await limit(cdp.send("Storage.getCookies"), 10_000)).cookies.map(id));
    const cookies = saved.filter((c) => !have.has(id(c)));
    if (cookies.length) await limit(cdp.send("Storage.setCookies", { cookies }), 10_000);
    return cookies.length;
  } catch { return -1; } finally { cdp?.close(); }
}

// ---- 關掉之後清掉可重建的東西（只清這張清單，登入資料不在裡面） ------------------
const JUNK_ROOT = ["CertificateRevocation", "WasmTtsEngine", "component_crx_cache", "extensions_crx_cache", "optimization_guide_model_store",
  "OptGuideOnDeviceModel", "OptGuideOnDeviceClassifierModel", "GraphiteDawnCache", "GrShaderCache", "ShaderCache", "BrowserMetrics", "Crashpad"];
const JUNK_USER = ["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "Extensions", path.join("Service Worker", "CacheStorage")]; // 擴充一律停用，Google 帳號會自動同步下來又佔 1 GB；CacheStorage 是網站的離線快取
function prune() {
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* 下次再清 */ } };
  for (const n of JUNK_ROOT) rm(path.join(dir, n));
  let users = [];
  try { users = fs.readdirSync(dir).filter((n) => n === "Default" || /^Profile \d+$/.test(n)); } catch { /* 沒有就算了 */ }
  for (const u of users) for (const n of JUNK_USER) rm(path.join(dir, u, n));
}

// ---- 有沒有別的程式接著這個 Chrome（沒登記的腳本直接連除錯埠也算在用） -----------
function externalClient(port, chromePid) {
  try {
    const out = execFileSync(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fp"],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").some((l) => l[0] === "p" && ![chromePid, process.pid].includes(Number(l.slice(1))));
  } catch { return false; }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function main() {
  fs.mkdirSync(runDir(profile), { recursive: true });
  let port, pid, child = null, stopping = false;
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => { stopping = true; });
  if (mode === "adopt") {
    port = Number(adoptPort);
    pid = listChromes().find((c) => c.profile === profile && c.port === port)?.pid;
    if (!pid) return;
  } else {
    port = await findFreePort();
    child = spawn(findChromeExecutable(), chromeArgs(profile, port, mode === "headless"), { stdio: "ignore", detached: true });
    pid = child.pid;
    if (!pid) { note("start-failed"); return; }
    let up = null;
    for (let i = 0; i < 100 && !up && child.exitCode === null && child.signalCode === null; i++) { await sleep(150); up = await probeChromeVersion(port); }
    if (!up) { note("start-failed", { code: child.exitCode }); if (alive(pid)) process.kill(pid); return; }
    const restored = await restoreSession(port);
    fs.writeFileSync(portFile(profile), String(port));
    note("open", { mode, port, restored });
  }
  fs.writeFileSync(path.join(runDir(profile), "keeper.json"), JSON.stringify({ pid: process.pid, chrome: pid, port, mode, since: Date.now() }));

  const running = () => (child ? child.exitCode === null && child.signalCode === null : alive(pid));
  const t0 = Date.now();
  let lastUsed = Date.now(), lastLook = 0, signature = "", emptySince = 0, reason = "", who = "";
  while (running()) {
    await sleep(1000);
    const now = Date.now();
    if (stopping || fs.existsSync(stopFile(profile))) { reason = "asked"; break; }
    let st = leaseState(profile);
    if (now - lastLook > 10_000) {
      lastLook = now;
      const tabs = await listTabs(port).catch(() => null);
      const sig = tabs ? tabs.map((t) => t.id + t.url + t.title).sort().join("\n") : signature;
      if (sig !== signature || externalClient(port, pid)) { signature = sig; lastUsed = now; if (st.hold) st = leaseState(profile, { touch: true }); }
      // 人把視窗關光了（macOS 的 Chrome 還活著）：不用等閒置時間
      if (tabs && tabs.length === 0 && mode === "window" && !st.workers.length) { emptySince ||= now; if (now - emptySince > 9000) { reason = "windows-closed"; break; } } else emptySince = 0;
    }
    if (st.workers.length || st.hold) { lastUsed = now; who = st.who || who; if (st.workers.length) reason = "done"; else reason = "idle"; continue; }
    if (now - lastUsed < GRACE_MS) continue;
    // 拿到鎖再看一次，避免剛好有人要用
    const close = await withLock(profile, async () => {
      const s = leaseState(profile);
      if (s.workers.length || s.hold || externalClient(port, pid)) return false;
      await shut();
      return true;
    }).catch(() => false);
    if (close) return;
    lastUsed = Date.now() - GRACE_MS + 5000;
  }
  await withLock(profile, shut);

  async function shut() {
    let saved = 0, forced = false;
    if (running()) {
      saved = await saveSession(port);
      try { const cdp = await limit(browserCdp(port), 4000); await limit(cdp.send("Browser.close"), 4000).catch(() => {}); cdp.close(); } catch { /* 下面會再收 */ }
      for (let i = 0; i < 200 && running(); i++) await sleep(100);
      for (const sig of ["SIGTERM", "SIGKILL"]) if (running()) { forced = true; try { process.kill(pid, sig); } catch { /* 已經走了 */ } for (let i = 0; i < 50 && running(); i++) await sleep(100); }
      await sleep(500);
    } else reason = "exited";
    prune();
    for (const f of [portFile(profile), stopFile(profile), path.join(runDir(profile), "keeper.json"), path.join(runDir(profile), "leases", "hold.json")]) fs.rmSync(f, { force: true });
    fs.writeFileSync(path.join(runDir(profile), "last-close.json"), JSON.stringify({ at: Date.now(), saved }));
    // idle＝開了之後沒有人收，記下是誰
    note("close", { reason: reason || "idle", who, minutes: Math.round((Date.now() - t0) / 6000) / 10, saved, ...(forced && { forced }) });
  }
}

main().catch((err) => { note("keeper-error", { error: String(err.message || err).slice(0, 300) }); process.exitCode = 1; }).finally(() => {
  // 由 launchd 啟動的（見 browser.mjs 的 startKeeper）：把自己從清單拿掉，不留空殼
  const label = process.env.XPC_SERVICE_NAME || "";
  if (label.startsWith("local.shulu-keeper.")) { try { execFileSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore", timeout: 5000 }); } catch { /* 正在退場 */ } }
});
