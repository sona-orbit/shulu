// lib/runner.mjs —— 執行流程步驟、目標（target）定位、核對（expect）、擷取
// （extract）。這是整個引擎的核心：把一份已經代入參數的流程，在一個瀏覽器
// 分頁上一步一步跑完，回報結果。
//
// 設計重點：
//   - 參數驗證、params 缺失、mutates/confirm 的檢查都在「開瀏覽器之前」完成，
//     方便單元測試（不用真的開 Chrome 就能測到這些分支）。
//   - 真正碰瀏覽器的部分都透過 lib/browser.mjs 提供的 CDP session 執行。

import fs from "node:fs";
import path from "node:path";
import {
  validateRecipe,
  resolveParams,
  applyParams,
} from "./recipes.mjs";
import {
  openNewPageSession,
  closeTab,
  releaseChrome,
  HOLD_IDLE_MS,
  ROOT_DIR,
} from "./browser.mjs";

export const EVIDENCE_DIR = path.join(ROOT_DIR, "evidence");
const EVIDENCE_KEEP = 200;

function log(...args) {
  console.error("[shulu/runner]", ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- 共用：in-page 目標定位邏輯（以字串形式注入頁面） -----------------------
//
// 這段 JS 字串會被貼到每個需要定位元素的 Runtime.evaluate 表達式最前面，
// 提供 isVisible / roleMatches / textOf / matchAll / resolveSingle 幾個
// 函式，整個 target 物件（css/text/role/.../within/nth）的比對邏輯都在這。
const LOCATOR_FUNCS = `
  function __shulu_isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.tagName === 'INPUT' && el.type === 'file') return true;   // 上傳欄位幾乎都藏起來，upload 步驟要找得到
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (!style) return true;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return true;
  }
  function __shulu_textOf(el) {
    if (!el) return '';
    const t = ('innerText' in el) ? el.innerText : (el.textContent || '');
    return (t || '').trim();
  }
  function __shulu_roleMatches(el, role) {
    const tag = el.tagName.toLowerCase();
    const attrRole = el.getAttribute('role');
    if (role === 'button') return tag === 'button' || attrRole === 'button';
    if (role === 'link') return tag === 'a' || attrRole === 'link';
    if (role === 'textbox') return tag === 'input' || tag === 'textarea' || attrRole === 'textbox';
    return attrRole === role;
  }
  function __shulu_matchAll(target, root) {
    let universe;
    if (target.css) {
      try {
        universe = Array.from(root.querySelectorAll(target.css));
      } catch (e) {
        return { error: 'css 選擇器語法錯誤：' + e.message };
      }
    } else {
      universe = Array.from(root.querySelectorAll('*'));
    }
    let list = universe.filter(__shulu_isVisible);
    if (target.role !== undefined) {
      list = list.filter((el) => __shulu_roleMatches(el, target.role));
    }
    if (target.text !== undefined) {
      list = list.filter((el) => __shulu_textOf(el) === target.text);
    }
    if (target.text_contains !== undefined) {
      list = list.filter((el) => __shulu_textOf(el).includes(target.text_contains));
    }
    if (target.placeholder !== undefined) {
      list = list.filter((el) => (el.getAttribute('placeholder') || '') === target.placeholder);
    }
    if (target.aria !== undefined) {
      list = list.filter((el) => (el.getAttribute('aria-label') || '').includes(target.aria));
    }
    return { list };
  }
  function __shulu_resolveSingle(target) {
    let root = document;
    if (target && target.within) {
      const inner = __shulu_resolveSingle(target.within);
      if (inner.error) return { error: '找不到 within 容器：' + inner.error };
      root = inner.element;
    }
    const { list, error } = __shulu_matchAll(target || {}, root);
    if (error) return { error };
    if (!list || list.length === 0) {
      return { error: '找不到符合的元素', count: 0 };
    }
    let idx = 0;
    if (target.nth !== undefined && target.nth !== null) {
      idx = Number(target.nth);
      if (!(idx >= 0 && idx < list.length)) {
        return { error: 'nth=' + target.nth + ' 超出範圍（共 ' + list.length + ' 個）', count: list.length };
      }
    } else if (list.length > 1) {
      return {
        error: '找到 ' + list.length + ' 個符合，請加 nth 或更精確的條件',
        count: list.length,
        ambiguous: true,
      };
    }
    return { element: list[idx], count: list.length, index: idx };
  }
`;

/**
 * 組出一段完整的 IIFE 表達式，前面接上定位用的共用函式。
 */
function buildScript(body) {
  return `(() => {\n${LOCATOR_FUNCS}\n${body}\n})()`;
}

/**
 * 在頁面上定位一個 target，必要時先 scrollIntoView，回傳序列化後的結果：
 *   { error, count } 或 { count, index, center:{x,y}, rect, tag, type, value }
 */
async function locate(session, target, { scrollIntoView = false } = {}) {
  const body = `
    const r = __shulu_resolveSingle(${JSON.stringify(target)});
    if (r.error) return { error: r.error, count: r.count || 0 };
    const el = r.element;
    ${scrollIntoView ? "el.scrollIntoView({ block: 'center', inline: 'center' });" : ""}
    const rect = el.getBoundingClientRect();
    return {
      count: r.count,
      index: r.index,
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute('type') || '').toLowerCase(),
      value: ('value' in el) ? el.value : null,
    };
  `;
  const { result } = await session.send("Runtime.evaluate", {
    expression: buildScript(body),
    returnByValue: true,
    awaitPromise: false,
  });
  if (result && result.subtype === "error") {
    return { error: "頁面執行定位腳本時出錯：" + (result.description || result.value) };
  }
  return result.value;
}

/**
 * 讀取目前頁面網址。
 */
async function getCurrentUrl(session) {
  const { result } = await session.send("Runtime.evaluate", {
    expression: "location.href",
    returnByValue: true,
  });
  return result && result.value;
}

/**
 * 讀取目前頁面標題。
 */
async function getCurrentTitle(session) {
  const { result } = await session.send("Runtime.evaluate", {
    expression: "document.title",
    returnByValue: true,
  });
  return result && result.value;
}

/**
 * 檢查頁面文字是否包含某段子字串（用在 wait: text_appears、expect: text/not_text）。
 */
async function pageContainsText(session, text) {
  const { result } = await session.send("Runtime.evaluate", {
    expression: `(document.body && document.body.innerText || '').includes(${JSON.stringify(text)})`,
    returnByValue: true,
  });
  return Boolean(result && result.value);
}

// 遇到這些關鍵字就視為驗證碼 / 人機驗證頁面，直接 needs_help。
const CAPTCHA_KEYWORDS = ["验证", "驗證", "captcha", "滑块", "滑塊"];

/**
 * 掃一下頁面文字，看有沒有驗證碼關鍵字。回傳命中的關鍵字，沒有就回傳 null。
 */
async function detectCaptcha(session) {
  const { result } = await session.send("Runtime.evaluate", {
    expression: "(document.body && document.body.innerText || '').slice(0, 20000)",
    returnByValue: true,
  });
  // 12-15：IG 頁尾的「Meta 驗證」（Meta Verified 訂閱連結）不是驗證碼，先拿掉再比對
  const text = ((result && result.value) || "").replace(/Meta\s*(驗證|验证|Verified)/g, "");
  for (const kw of CAPTCHA_KEYWORDS) {
    if (text.toLowerCase().includes(kw.toLowerCase())) return kw;
  }
  return null;
}

// ---- 滑鼠 / 鍵盤輸入（模擬真人操作） ---------------------------------------

async function mouseClick(session, x, y) {
  await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await sleep(30);
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}

// 常見具名按鍵對照表（CDP Input.dispatchKeyEvent 用）。
const KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
};

function resolveKeyDef(name) {
  if (KEY_MAP[name]) return KEY_MAP[name];
  if (typeof name === "string" && name.length === 1) {
    return { key: name, code: name, windowsVirtualKeyCode: name.charCodeAt(0), text: name };
  }
  return { key: name, code: name, windowsVirtualKeyCode: 0 };
}

async function dispatchKey(session, name, modifiers = 0) {
  const def = resolveKeyDef(name);
  const base = { ...def, modifiers };
  await session.send("Input.dispatchKeyEvent", { type: "keyDown", ...base });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/**
 * 全選目前焦點所在欄位（Mac 用 Cmd+A，其他平台用 Ctrl+A）。
 */
async function selectAll(session) {
  const modifiers = process.platform === "darwin" ? 4 : 2; // 4=Meta, 2=Ctrl
  const def = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers };
  await session.send("Input.dispatchKeyEvent", { type: "keyDown", ...def });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...def });
}

// ---- 截圖 / 證據保存 --------------------------------------------------------

function timestampTag() {
  const d = new Date();
  const p = (n, len = 2) => String(n).padStart(len, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

function pruneEvidence() {
  try {
    const files = fs
      .readdirSync(EVIDENCE_DIR)
      .filter((f) => f.endsWith(".png"))
      .sort(); // 檔名以時間戳開頭，字串排序等於時間排序
    const excess = files.length - EVIDENCE_KEEP;
    for (let i = 0; i < excess; i++) {
      fs.unlinkSync(path.join(EVIDENCE_DIR, files[i]));
    }
  } catch (err) {
    log("清理 evidence 時出錯（忽略）：", err.message);
  }
}

async function takeScreenshot(session, label) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const { data } = await session.send("Page.captureScreenshot", { format: "png" });
  const safeLabel = String(label || "shot").replace(/[^a-zA-Z0-9_-]/g, "_");
  const file = path.join(EVIDENCE_DIR, `${timestampTag()}-${safeLabel}.png`);
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  pruneEvidence();
  return file;
}

// ---- data 路徑存取（給 field_equals / min_rows 用） -------------------------

function getByPath(data, pathStr) {
  const parts = String(pathStr).split(".");
  let cur = data;
  for (const part of parts) {
    if (cur == null) return undefined;
    const idx = /^\d+$/.test(part) ? Number(part) : part;
    cur = cur[idx];
  }
  return cur;
}

// ---- extract ---------------------------------------------------------------

async function runExtract(session, def) {
  const fields = def.fields || {};
  const required = Array.isArray(def.required) ? def.required : [];
  const limitRaw = def.limit;
  const limit = limitRaw === undefined || limitRaw === null || limitRaw === ""
    ? Infinity
    : Number(limitRaw);
  const finiteLimit = Number.isFinite(limit) ? limit : Infinity;

  const body = def.list
    ? `
      function absolutize(url) {
        try { return new URL(url, location.href).href; } catch (e) { return url; }
      }
      function oneValue(el, fdef) {
        if (fdef.attr) {
          let v = el.getAttribute(fdef.attr);
          if (v != null && (fdef.attr === 'href' || fdef.attr === 'src')) v = absolutize(v);
          return v == null ? '' : v;
        }
        return __shulu_textOf(el);
      }
      function extractField(item, fdef) {
        const targets = fdef.css ? Array.from(item.querySelectorAll(fdef.css)) : [item];
        if (fdef.all) return targets.map((el) => oneValue(el, fdef));
        return targets.length ? oneValue(targets[0], fdef) : '';
      }
      const fields = ${JSON.stringify(fields)};
      const required = ${JSON.stringify(required)};
      let items;
      try { items = Array.from(document.querySelectorAll(${JSON.stringify(def.list)})); }
      catch (e) { return { error: 'list 選擇器語法錯誤：' + e.message }; }
      const limit = ${JSON.stringify(finiteLimit)};
      const limited = Number.isFinite(limit) ? items.slice(0, limit) : items;
      const rows = [];
      let skipped = 0;
      for (const item of limited) {
        const row = {};
        for (const fname of Object.keys(fields)) {
          row[fname] = extractField(item, fields[fname]);
        }
        const missing = required.some((r) => {
          const v = row[r];
          return v === '' || v === null || v === undefined || (Array.isArray(v) && v.length === 0);
        });
        if (missing) { skipped++; continue; }
        rows.push(row);
      }
      return { rows, skipped, total: items.length };
    `
    : `
      function absolutize(url) {
        try { return new URL(url, location.href).href; } catch (e) { return url; }
      }
      function oneValue(el, fdef) {
        if (fdef.attr) {
          let v = el.getAttribute(fdef.attr);
          if (v != null && (fdef.attr === 'href' || fdef.attr === 'src')) v = absolutize(v);
          return v == null ? '' : v;
        }
        return __shulu_textOf(el);
      }
      function extractField(root, fdef) {
        const base = fdef.css ? root.querySelector(fdef.css) : (root.body || root.documentElement);
        if (!base) return fdef.all ? [] : '';
        if (fdef.all) {
          const all = fdef.css ? Array.from(root.querySelectorAll(fdef.css)) : [base];
          return all.map((el) => oneValue(el, fdef));
        }
        return oneValue(base, fdef);
      }
      const fields = ${JSON.stringify(fields)};
      const row = {};
      for (const fname of Object.keys(fields)) {
        row[fname] = extractField(document, fields[fname]);
      }
      return { row };
    `;

  const { result } = await session.send("Runtime.evaluate", {
    expression: buildScript(body),
    returnByValue: true,
  });
  return result && result.value;
}

// ---- expect 條件核對 --------------------------------------------------------

/**
 * 核對單一 expect 條件，回傳 { ok, reason }。
 */
async function checkExpectCondition(session, data, cond) {
  if (cond.url_includes !== undefined) {
    const url = await getCurrentUrl(session);
    const ok = (url || "").includes(cond.url_includes);
    return { ok, reason: ok ? "" : `網址沒有包含「${cond.url_includes}」（目前：${url}）` };
  }
  if (cond.text !== undefined) {
    const ok = await pageContainsText(session, cond.text);
    return { ok, reason: ok ? "" : `頁面沒有出現文字「${cond.text}」` };
  }
  if (cond.not_text !== undefined) {
    const found = await pageContainsText(session, cond.not_text);
    return { ok: !found, reason: found ? `頁面出現了不該出現的文字「${cond.not_text}」` : "" };
  }
  if (cond.selector !== undefined) {
    const r = await locate(session, cond.selector, {});
    // 核對「存在」時，找到多個也算成立；只有要操作元素時才要求唯一。
    const ok = !r.error || r.count > 1;
    return { ok, reason: ok ? "" : `找不到指定的元素：${r.error}` };
  }
  if (cond.min_rows !== undefined) {
    for (const [name, min] of Object.entries(cond.min_rows)) {
      const rows = data[name];
      const count = Array.isArray(rows) ? rows.length : 0;
      if (count < Number(min)) {
        return { ok: false, reason: `data.${name} 只有 ${count} 筆，少於要求的 ${min} 筆` };
      }
    }
    return { ok: true, reason: "" };
  }
  if (cond.field_equals !== undefined) {
    const { path: p, value } = cond.field_equals;
    const actual = getByPath(data, p);
    const ok = String(actual) === String(value);
    return { ok, reason: ok ? "" : `data.${p} 的值是「${actual}」，不是預期的「${value}」` };
  }
  return { ok: false, reason: "未知的 expect 條件" };
}

async function checkAllExpect(session, data, expectList) {
  for (const cond of expectList || []) {
    const r = await checkExpectCondition(session, data, cond);
    if (!r.ok) return r;
  }
  return { ok: true, reason: "" };
}

// ---- 單一步驟執行 -----------------------------------------------------------

const STEP_ACTIONS = [
  "goto",
  "wait",
  "click",
  "fill",
  "press",
  "type",
  "select",
  "upload",
  "scroll",
  "sleep",
  "extract",
  "eval",
  "expect",
  "screenshot",
];

function detectAction(step) {
  for (const key of Object.keys(step)) {
    if (STEP_ACTIONS.includes(key)) return key;
  }
  return null;
}

/**
 * 執行一個步驟。回傳 { ok, reason, captcha }：
 *   ok === false 時 reason 說明失敗原因（中文）；captcha === true 代表是
 *   因為偵測到驗證碼頁面而中止。
 */
async function runStep(session, step, ctx) {
  const action = detectAction(step);
  const timeout = typeof step.timeout === "number" ? step.timeout : 15000;

  switch (action) {
    case "goto": {
      const url = step.goto;
      await session.send("Page.navigate", { url });
      await new Promise((resolve) => {
        let done = false;
        const off = session.on("Page.loadEventFired", () => {
          if (done) return;
          done = true;
          off();
          resolve();
        });
        setTimeout(() => {
          if (done) return;
          done = true;
          off();
          resolve(); // 逾時不算失敗，繼續。
        }, timeout);
      });
      const captcha = await detectCaptcha(session);
      if (captcha) {
        return { ok: false, captcha: true, reason: `偵測到可能的驗證碼/人機驗證頁面（關鍵字：${captcha}），需要人工處理` };
      }
      return { ok: true };
    }

    case "wait": {
      const w = step.wait;
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (w && typeof w === "object" && w.url_includes !== undefined) {
          const url = await getCurrentUrl(session);
          if ((url || "").includes(w.url_includes)) return { ok: true };
        } else if (w && typeof w === "object" && w.text_appears !== undefined) {
          if (await pageContainsText(session, w.text_appears)) return { ok: true };
        } else {
          const r = await locate(session, w, {});
          // 等待「出現」時，找到多個也算出現了。
          if (!r.error || r.count > 1) return { ok: true };
        }
        await sleep(300);
      }
      if (w && typeof w === "object" && w.url_includes !== undefined) {
        return { ok: false, reason: `等了 ${timeout}ms，網址一直沒包含「${w.url_includes}」` };
      }
      if (w && typeof w === "object" && w.text_appears !== undefined) {
        return { ok: false, reason: `等了 ${timeout}ms，頁面一直沒出現文字「${w.text_appears}」` };
      }
      return { ok: false, reason: `等了 ${timeout}ms，一直找不到目標元素` };
    }

    case "click": {
      const r = await locate(session, step.click, { scrollIntoView: true });
      if (r.error) return { ok: false, reason: `找不到要點擊的元素：${r.error}` };
      await mouseClick(session, r.center.x, r.center.y);
      return { ok: true };
    }

    case "fill": {
      const spec = step.fill;
      const target = spec.target;
      const value = spec.value !== undefined ? String(spec.value) : "";
      const r = await locate(session, target, { scrollIntoView: true });
      if (r.error) return { ok: false, reason: `找不到要填入的欄位：${r.error}` };
      if (r.type === "password") {
        return { ok: false, reason: "不代填密碼" };
      }
      await mouseClick(session, r.center.x, r.center.y);
      if (spec.clear !== false) {
        await selectAll(session);
      }
      await session.send("Input.insertText", { text: value });
      await sleep(50);
      const after = await locate(session, target, {});
      if (after.error) {
        return { ok: false, reason: `填完後讀不到欄位內容：${after.error}` };
      }
      if (String(after.value || "") !== value) {
        return {
          ok: false,
          reason: `填入後讀回的值不符：預期「${value}」，實際「${after.value}」`,
        };
      }
      return { ok: true };
    }

    case "press": {
      await dispatchKey(session, step.press);
      return { ok: true };
    }

    case "type": {
      // 不點擊、直接把文字送進目前焦點（真實輸入事件）；給點了會跑掉焦點的編輯器用（11-24 TikTok 改說明：貼上事件畫面會變但存不進去）
      await session.send("Input.insertText", { text: String(step.type) });
      return { ok: true };
    }

    case "select": {
      const { target, value } = step.select;
      const body = `
        const r = __shulu_resolveSingle(${JSON.stringify(target)});
        if (r.error) return { error: r.error };
        const el = r.element;
        const wanted = ${JSON.stringify(String(value))};
        let matched = null;
        for (const opt of Array.from(el.options || [])) {
          if (opt.value === wanted || opt.textContent.trim() === wanted) { matched = opt; break; }
        }
        if (!matched) return { error: '下拉選單找不到選項「' + wanted + '」' };
        el.value = matched.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: matched.value };
      `;
      const { result } = await session.send("Runtime.evaluate", {
        expression: buildScript(body),
        returnByValue: true,
      });
      const out = result && result.value;
      if (!out || out.error) return { ok: false, reason: out ? out.error : "下拉選單操作失敗" };
      return { ok: true };
    }

    case "upload": {
      const { target, files } = step.upload;
      const checkBody = `
        const r = __shulu_resolveSingle(${JSON.stringify(target)});
        if (r.error) return { error: r.error };
        window.__shulu_upload_target = r.element;
        return { ok: true, tag: r.element.tagName.toLowerCase() };
      `;
      const checkRes = await session.send("Runtime.evaluate", {
        expression: buildScript(checkBody),
        returnByValue: true,
      });
      const out = checkRes.result && checkRes.result.value;
      if (!out || out.error) return { ok: false, reason: `找不到檔案輸入欄位：${out ? out.error : "未知錯誤"}` };
      const handleRes = await session.send("Runtime.evaluate", {
        expression: "window.__shulu_upload_target",
        returnByValue: false,
      });
      if (!handleRes.result || !handleRes.result.objectId) {
        return { ok: false, reason: "拿不到檔案輸入欄位的操作把柄" };
      }
      await session.send("DOM.setFileInputFiles", {
        files,
        objectId: handleRes.result.objectId,
      });
      await session.send("Runtime.evaluate", {
        expression: "delete window.__shulu_upload_target",
      });
      return { ok: true };
    }

    case "scroll": {
      const s = step.scroll;
      if (s && typeof s === "object" && (s.css || s.text || s.text_contains || s.role || s.placeholder || s.aria || s.within)) {
        const r = await locate(session, s, { scrollIntoView: true });
        if (r.error) return { ok: false, reason: `找不到要捲到的元素：${r.error}` };
        return { ok: true };
      }
      const times = (s && s.times) || 1;
      const pixels = (s && s.pixels) || 800;
      for (let i = 0; i < times; i++) {
        await session.send("Runtime.evaluate", {
          expression: `window.scrollBy(0, ${Number(pixels)})`,
        });
        await sleep(250);
      }
      return { ok: true };
    }

    case "sleep": {
      await sleep(Number(step.sleep) || 0);
      return { ok: true };
    }

    case "extract": {
      const def = step.extract;
      const out = await runExtract(session, def);
      if (!out || out.error) return { ok: false, reason: `擷取失敗：${out ? out.error : "未知錯誤"}` };
      if (def.list) {
        ctx.data[def.name] = out.rows;
        ctx.rowsSkipped[def.name] = out.skipped;
      } else {
        ctx.data[def.name] = out.row;
      }
      return { ok: true };
    }

    case "eval": {
      const { name, js } = step.eval;
      // awaitPromise：js 可以是 async 表達式（例如一直捲到底再回傳），會等它跑完。
      const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
        expression: js,
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails) {
        return { ok: false, reason: `eval 執行出錯：${exceptionDetails.exception?.description || exceptionDetails.text || "未知錯誤"}` };
      }
      ctx.data[name] = result ? result.value : null;
      return { ok: true };
    }

    case "expect": {
      const r = await checkExpectCondition(session, ctx.data, step.expect);
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    }

    case "screenshot": {
      const file = await takeScreenshot(session, step.screenshot || "step");
      ctx.lastEvidence = file;
      return { ok: true };
    }

    default:
      return { ok: false, reason: `不認得的步驟：${JSON.stringify(step)}` };
  }
}

// ---- 高階流程：執行整份流程 --------------------------------------------------

function emptyResult(status, recipeName, profile) {
  return {
    status,
    recipe: recipeName,
    profile,
    data: {},
    rows_skipped: {},
    failed_step: null,
    evidence: null,
    final_url: null,
    steps_ms: [],
    total_ms: 0,
  };
}

/**
 * 執行一份「已經過格式驗證」的流程（draft 或存檔都可以）。
 *
 * options:
 *   params    — 呼叫端給的參數值（物件）
 *   profile   — 覆蓋流程預設的 profile
 *   confirm   — mutates 流程需要 true 才會真的執行
 *   headless  — 是否無頭模式
 *   keepOpen  — 跑完是否保留分頁
 *
 * 回傳符合 SPEC「回傳格式」章節的物件。
 */
export async function executeRecipe(recipe, options = {}) {
  const { valid, errors } = validateRecipe(recipe);
  const profileGuess = options.profile || recipe.profile || "default";
  if (!valid) {
    const out = emptyResult("needs_help", recipe.name || null, profileGuess);
    out.failed_step = { index: -1, step: null, reason: "流程格式不合法：" + errors.join("；") };
    return out;
  }

  const profile = options.profile || recipe.profile || "default";
  const { ok: paramsOk, values, missing } = resolveParams(recipe, options.params || {});
  if (!paramsOk) {
    const out = emptyResult("needs_help", recipe.name, profile);
    out.failed_step = {
      index: -1,
      step: null,
      reason: `缺少必填參數：${missing.join("、")}`,
    };
    return out;
  }

  if (recipe.mutates === true && options.confirm !== true) {
    return {
      status: "needs_confirm",
      recipe: recipe.name,
      profile,
      will_do: {
        description: recipe.description || "",
        mutates: true,
        params: values,
      },
      data: {},
      rows_skipped: {},
      failed_step: null,
      evidence: null,
      final_url: null,
      steps_ms: [],
      total_ms: 0,
    };
  }

  const applied = applyParams(recipe, values);
  return runSteps(applied, { profile, headless: options.headless, keepOpen: options.keepOpen });
}

/**
 * 真正打開瀏覽器、跑完所有步驟、核對 expect 的部分。
 * 只會在上面 executeRecipe 確認參數齊全、confirm 通過之後呼叫。
 */
async function runSteps(recipe, { profile, headless, keepOpen }) {
  const startTotal = Date.now();
  const ctx = { data: {}, rowsSkipped: {}, lastEvidence: null };
  const out = emptyResult("done", recipe.name, profile);
  out.rows_skipped = ctx.rowsSkipped;

  let session = null;
  let port = null;
  let tab = null;
  try {
    const opened = await openNewPageSession(profile, "about:blank", { headless });
    port = opened.port;
    tab = opened.tab;
    session = opened.session;
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    await session.send("DOM.enable");

    const steps = recipe.steps || [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const t0 = Date.now();
      let result;
      try {
        result = await runStep(session, step, ctx);
      } catch (err) {
        result = { ok: false, reason: `步驟執行時發生例外：${err.message}` };
      }
      out.steps_ms.push(Date.now() - t0);

      if (!result.ok) {
        if (step.optional === true) {
          continue; // optional 步驟失敗就跳過，繼續下一步。
        }
        out.status = "needs_help";
        out.failed_step = { index: i, step, reason: result.reason || "未知原因" };
        out.data = ctx.data;
        out.final_url = await safeGetUrl(session);
        out.evidence = await takeScreenshot(session, `${recipe.name || "recipe"}-fail`);
        out.total_ms = Date.now() - startTotal;
        if (keepOpen !== true) await closeTab(port, tab.id);
        return out;
      }
    }

    // 所有步驟跑完，核對整體 expect。
    const expectResult = await checkAllExpect(session, ctx.data, recipe.expect);
    out.data = ctx.data;
    out.final_url = await safeGetUrl(session);
    if (!expectResult.ok) {
      out.status = "needs_help";
      out.failed_step = {
        index: (recipe.steps || []).length,
        step: { expect: recipe.expect },
        reason: expectResult.reason,
      };
      out.evidence = await takeScreenshot(session, `${recipe.name || "recipe"}-expect-fail`);
    } else {
      out.status = "done";
      out.evidence = ctx.lastEvidence || (await takeScreenshot(session, `${recipe.name || "recipe"}-done`));
    }

    out.total_ms = Date.now() - startTotal;
    if (keepOpen !== true) await closeTab(port, tab.id);
    return out;
  } catch (err) {
    out.status = "needs_help";
    out.failed_step = { index: -1, step: null, reason: `執行流程時發生例外：${err.message}` };
    out.total_ms = Date.now() - startTotal;
    if (session) {
      try {
        out.evidence = await takeScreenshot(session, `${recipe.name || "recipe"}-error`);
      } catch {
        // 連截圖都失敗就算了，至少把例外原因回報出去。
      }
      if (keepOpen !== true && port && tab) await closeTab(port, tab.id);
    }
    return out;
  } finally {
    // 用完就關：MCP 伺服器一直活著，要主動說用完了。keep_open 只多留到閒置 10 分鐘
    if (port) releaseChrome(profile, { hold: keepOpen === true ? HOLD_IDLE_MS : 0 });
    if (session) { try { session.close(); } catch { /* 已經斷了 */ } }
  }
}

async function safeGetUrl(session) {
  try {
    return await getCurrentUrl(session);
  } catch {
    return null;
  }
}

// ---- inspect_page：探索頁面上可互動的元素 -----------------------------------

const INSPECT_SCRIPT = `
  function suggestTarget(el) {
    if (el.id) return { css: '#' + CSS.escape(el.id) };
    for (const attr of el.getAttributeNames()) {
      if (attr.startsWith('data-') && el.getAttribute(attr)) {
        return { css: '[' + attr + '="' + el.getAttribute(attr).replace(/"/g, '\\\\"') + '"]' };
      }
    }
    const aria = el.getAttribute('aria-label');
    if (aria) return { aria };
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return { placeholder };
    const text = (el.innerText || '').trim();
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' && text) return { role: 'button', text };
    if (tag === 'a' && text) return { role: 'link', text };
    // 退而求其次：簡化的 css 路徑（最多往上追 3 層）。
    const parts = [];
    let cur = el;
    for (let depth = 0; depth < 3 && cur && cur.nodeType === 1; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.className && typeof cur.className === 'string') {
        const cls = cur.className.trim().split(/\\s+/).slice(0, 2).join('.');
        if (cls) part += '.' + cls;
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return { css: parts.join(' > ') };
  }
  function countMatches(css) {
    try { return document.querySelectorAll(css).length; } catch (e) { return -1; }
  }
  const interactiveSelector =
    'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [onclick]';
  const nodes = Array.from(document.querySelectorAll(interactiveSelector)).filter(__shulu_isVisible);
  const elements = nodes.slice(0, 150).map((el) => {
    const suggested = suggestTarget(el);
    const unique = suggested.css ? countMatches(suggested.css) === 1 : null;
    return {
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || '').trim().slice(0, 80),
      type: el.getAttribute('type') || '',
      placeholder: el.getAttribute('placeholder') || '',
      aria_label: el.getAttribute('aria-label') || '',
      suggested_target: suggested,
      target_unique: unique,
    };
  });

  // 找出重複結構的候選（同一個 class 出現 >= 5 次的容器）。
  const classCounts = new Map();
  document.querySelectorAll('[class]').forEach((el) => {
    if (typeof el.className !== 'string') return;
    for (const cls of el.className.trim().split(/\\s+/)) {
      if (!cls) continue;
      if (!classCounts.has(cls)) classCounts.set(cls, []);
      classCounts.get(cls).push(el);
    }
  });
  const repeated = [];
  for (const [cls, els] of classCounts.entries()) {
    if (els.length >= 5) {
      repeated.push({
        css: '.' + cls,
        count: els.length,
        sample_text: (els[0].innerText || '').trim().slice(0, 120),
      });
    }
  }
  repeated.sort((a, b) => b.count - a.count);

  return {
    url: location.href,
    title: document.title,
    elements,
    repeated_structures: repeated.slice(0, 20),
    page_text: (document.body ? document.body.innerText : '').slice(0, 4000),
  };
`;

/**
 * 探索一個頁面：回傳網址、標題、可見互動元素清單（附建議 target）、
 * 重複結構候選、頁面前 4000 字純文字。
 */
export async function navigateAndWait(session, url, timeout = 20000, settleMs = 1500) {
  await session.send("Page.enable");
  await session.send("Page.navigate", { url });
  await new Promise((resolve) => {
    let done = false;
    const off = session.on("Page.loadEventFired", () => {
      if (done) return;
      done = true;
      off();
      resolve();
    });
    setTimeout(() => {
      if (done) return;
      done = true;
      off();
      resolve(); // 逾時不算失敗，照樣往下讀頁面。
    }, timeout);
  });
  // 單頁應用 load 之後還會再渲染一陣子，多等一下再讀。
  await new Promise((r) => setTimeout(r, settleMs));
}

export async function inspectPage(session) {
  await session.send("Runtime.enable");
  await session.send("DOM.enable");
  const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
    expression: buildScript(INSPECT_SCRIPT),
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new Error("探索頁面時出錯：" + (exceptionDetails.text || "未知錯誤"));
  }
  return result.value;
}

export { locate, getCurrentUrl, getCurrentTitle, takeScreenshot, detectCaptcha };
