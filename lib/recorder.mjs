// lib/recorder.mjs —— 錄製：開一個分頁讓使用者手動操作，記錄 click、
// 輸入（合併成 fill）、Enter、select、導航，停止後整理成草稿 steps，
// 讓 Claude 再改成參數化流程。
//
// 跟 runner.mjs 的目標定位邏輯分開：這裡要在使用者「操作當下」就地算出
// 建議 target，所以注入腳本裡有一份自己的、較簡化的 target 建議邏輯。

import { openNewPageSession, HOLD_WINDOW_MS } from "./browser.mjs";

function log(...args) {
  console.error("[shulu/recorder]", ...args);
}

// 目前正在錄製中的 profile：profile -> { port, tab, session, events, offBinding }
const activeRecordings = new Map();

// ---- 注入到頁面裡的錄製腳本 -------------------------------------------------
//
// 透過 Runtime.addBinding 暴露一個 __shuluRecord(jsonString) 函式，
// 頁面裡的事件監聽器把每個動作包成 JSON 字串呼叫它，Node 端再用
// Runtime.bindingCalled 事件收到。
const RECORD_SCRIPT = `
(() => {
  if (window.__shuluRecording) return; // 避免同一頁重複安裝監聽器。
  window.__shuluRecording = true;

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

  function alternatives(el) {
    const alts = [];
    if (el.getAttribute('placeholder')) alts.push({ placeholder: el.getAttribute('placeholder') });
    if (el.getAttribute('aria-label')) alts.push({ aria: el.getAttribute('aria-label') });
    const text = (el.innerText || '').trim();
    if (text) alts.push({ text_contains: text.slice(0, 40) });
    return alts;
  }

  function send(type, detail) {
    if (!window.__shuluRecord) return;
    try {
      window.__shuluRecord(JSON.stringify({ type, time: Date.now(), ...detail }));
    } catch (e) {
      // binding 還沒接上時先忽略，不影響使用者操作。
    }
  }

  document.addEventListener('click', (ev) => {
    const el = ev.target && ev.target.closest
      ? ev.target.closest('a, button, [role], input, textarea, select, *')
      : ev.target;
    if (!el) return;
    send('click', {
      suggested_target: suggestTarget(el),
      alternatives: alternatives(el),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || '').trim().slice(0, 80),
    });
  }, true);

  document.addEventListener('input', (ev) => {
    const el = ev.target;
    if (!el || !('value' in el)) return;
    const isPassword = (el.getAttribute('type') || '').toLowerCase() === 'password';
    send('input', {
      suggested_target: suggestTarget(el),
      alternatives: alternatives(el),
      value: isPassword ? null : el.value,
      is_password: isPassword,
    });
  }, true);

  document.addEventListener('change', (ev) => {
    const el = ev.target;
    if (!el || el.tagName !== 'SELECT') return;
    send('select', {
      suggested_target: suggestTarget(el),
      value: el.value,
    });
  }, true);

  document.addEventListener('keydown', (ev) => {
    if (['Enter', 'Tab', 'Escape'].includes(ev.key)) {
      send('keydown', { key: ev.key });
    }
  }, true);

  send('navigation', { url: location.href });
})();
`;

/**
 * 開始錄製：開一個新分頁、導到 url、注入錄製腳本，並記錄後續的操作事件。
 */
export async function startRecording(profile, url, options = {}) {
  if (activeRecordings.has(profile)) {
    throw new Error(`profile「${profile}」已經在錄製中，請先 stop_recording`);
  }
  const { port, tab, session } = await openNewPageSession(profile, url, { hold: HOLD_WINDOW_MS, ...options });
  await session.send("Page.enable");
  await session.send("Runtime.enable");
  await session.send("DOM.enable");

  const entry = { port, tab, session, events: [] };

  const off = session.on("Runtime.bindingCalled", (params) => {
    if (params.name !== "__shuluRecord") return;
    try {
      entry.events.push(JSON.parse(params.payload));
    } catch (err) {
      log("解析錄製事件失敗（忽略）：", err.message);
    }
  });
  entry.offBinding = off;

  await session.send("Runtime.addBinding", { name: "__shuluRecord" });
  // 讓以後每次「換頁 / 重新載入」都自動重新注入腳本。
  await session.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORD_SCRIPT });
  // 立刻套用到目前已經載入的頁面（新文件事件觸發前的 script 不會自動套用）。
  try {
    await session.send("Runtime.evaluate", { expression: RECORD_SCRIPT });
  } catch (err) {
    log("套用錄製腳本到目前頁面失敗（忽略，之後換頁會自動套用）：", err.message);
  }

  activeRecordings.set(profile, entry);
  return { ok: true, profile, tab_id: tab.id };
}

/**
 * 把錄到的原始事件整理成草稿 steps：
 *   - 連續對同一個 target 的 input 事件合併成一次 fill（取最後的值）。
 *   - password 欄位的輸入不記值。
 *   - click / select / keydown(Enter 等) 各自對應一種步驟。
 *   - 點擊或按鍵之後的換頁是結果，記成「等網址換到那裡」，不重新開網址（表單會重複送出，網址裡也可能帶著剛填的內容）。
 *   - 輸入過密碼之後的網址去掉參數。
 */
export function buildDraftSteps(events) {
  const steps = [];
  let sawPassword = false;
  let prev = null;
  let pendingFill = null; // { target, alternatives, value, isPassword }

  function flushFill() {
    if (!pendingFill) return;
    steps.push({
      fill: {
        target: pendingFill.target,
        value: pendingFill.isPassword ? "<不記錄密碼>" : pendingFill.value,
      },
      _suggested: pendingFill.target,
      _alternatives: pendingFill.alternatives,
      note: pendingFill.isPassword ? "密碼欄位，請人工確認、不要存真實密碼" : "輸入文字",
    });
    pendingFill = null;
  }

  for (const ev of events) {
    if (ev.type === "input") {
      prev = "input";
      if (ev.is_password) sawPassword = true;
      const sameTarget =
        pendingFill &&
        JSON.stringify(pendingFill.target) === JSON.stringify(ev.suggested_target);
      if (!sameTarget) flushFill();
      pendingFill = {
        target: ev.suggested_target,
        alternatives: ev.alternatives || [],
        value: ev.value,
        isPassword: Boolean(ev.is_password),
      };
      continue;
    }
    // 其他事件種類前，先把累積中的 fill 收尾。
    flushFill();

    if (ev.type === "click") {
      steps.push({
        click: ev.suggested_target,
        _alternatives: ev.alternatives || [],
        note: `點擊「${ev.text || ev.tag}」`,
      });
    } else if (ev.type === "select") {
      steps.push({
        select: { target: ev.suggested_target, value: ev.value },
        note: "選擇下拉選單",
      });
    } else if (ev.type === "keydown") {
      steps.push({ press: ev.key, note: `按下 ${ev.key}` });
    } else if (ev.type === "navigation") {
      let url = null;
      try { url = new URL(ev.url); } catch { /* 不是一般網址就不記 */ }
      if (url && /^(https?|file):$/.test(url.protocol)) {
        if (prev === "click" || prev === "keydown") {
          steps.push({ wait: { url_includes: url.host + url.pathname }, note: "點擊後換頁" });
        } else {
          if (sawPassword) { url.search = ""; url.hash = ""; }
          steps.push({ goto: url.href, note: "導覽" });
        }
      }
    }
    prev = ev.type;
  }
  flushFill();
  return steps;
}

/**
 * 停止錄製，回傳整理後的草稿 steps（不會關閉分頁，方便人接手繼續看）。
 */
export async function stopRecording(profile) {
  const entry = activeRecordings.get(profile);
  if (!entry) {
    throw new Error(`profile「${profile}」目前沒有在錄製`);
  }
  activeRecordings.delete(profile);
  if (entry.offBinding) entry.offBinding();
  const steps = buildDraftSteps(entry.events);
  try {
    entry.session.close();
  } catch {
    // 忽略關閉連線時的錯誤。
  }
  return { ok: true, profile, steps, raw_events_count: entry.events.length };
}

/**
 * 查詢某 profile 是否正在錄製中。
 */
export function isRecording(profile) {
  return activeRecordings.has(profile);
}

/**
 * （測試/除錯用）強制結束並清掉所有錄製狀態，不整理草稿、不關連線。
 */
export function resetAllRecordings() {
  for (const [profile, entry] of activeRecordings.entries()) {
    try {
      if (entry.offBinding) entry.offBinding();
      entry.session.close();
    } catch {
      // 忽略。
    }
  }
  activeRecordings.clear();
}
