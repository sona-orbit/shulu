#!/usr/bin/env node
// shulu.mjs —— 熟路（shulu）引擎的 MCP 伺服器入口。
//
// 走 stdio、JSON-RPC 2.0，自己實作最小可用的 MCP 協定（initialize、
// notifications/initialized、tools/list、tools/call、ping）。
// 規定：stdout 只能輸出協定訊息，任何 log 一律寫到 stderr。
//
// 用法：node shulu.mjs
// 裝進 Claude Code：claude mcp add -s user shulu -- node /絕對路徑/shulu.mjs

import readline from "node:readline";
import process from "node:process";
import path from "node:path";

import * as recipesLib from "./lib/recipes.mjs";
import * as runner from "./lib/runner.mjs";
import * as browser from "./lib/browser.mjs";
import * as recorder from "./lib/recorder.mjs";

const SERVER_NAME = "shulu";
const SERVER_VERSION = "0.1.0";

function log(...args) {
  console.error("[shulu]", ...args);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendProtocolError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

/**
 * 把工具的回傳值包成 MCP tools/call 的標準結果格式
 * （一個 text 內容區塊，內容是 JSON 字串）。
 */
function toolSuccess(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function toolError(message) {
  return { content: [{ type: "text", text: String(message) }], isError: true };
}

// ---- 共用小工具 -------------------------------------------------------------

/**
 * 整理所有 profile 的狀態（名稱、是否有 Chrome 在跑、port）。
 */
async function listProfilesStatus() {
  const names = browser.listProfileNames();
  const profiles = [];
  for (const name of names) {
    const st = await browser.chromeStatus(name);
    profiles.push({ name, running: st.running, port: st.port });
  }
  return profiles;
}

// ---- 工具實作 ---------------------------------------------------------------

async function toolFindRecipe(args) {
  return recipesLib.findRecipes(args.query || "");
}

async function toolListRecipes() {
  return recipesLib.listRecipes();
}

async function toolGetRecipe(args) {
  const recipe = recipesLib.loadRecipe(args.name);
  if (!recipe) throw new Error(`流程不存在：${args.name}`);
  return recipe;
}

async function toolRunRecipe(args) {
  const recipe = recipesLib.loadRecipe(args.name);
  if (!recipe) throw new Error(`流程不存在：${args.name}`);
  return runner.executeRecipe(recipe, {
    params: args.params || {},
    profile: args.profile,
    confirm: args.confirm,
    headless: args.headless,
    keepOpen: args.keep_open,
  });
}

async function toolDryRun(args) {
  if (!args.recipe || typeof args.recipe !== "object") {
    throw new Error("dry_run 需要在 recipe 參數放一份完整的流程草稿物件");
  }
  return runner.executeRecipe(args.recipe, {
    params: args.params || {},
    profile: args.profile,
    confirm: args.confirm,
    headless: args.headless,
    keepOpen: args.keep_open,
  });
}

async function toolSaveRecipe(args) {
  try {
    const file = recipesLib.saveRecipe(args.recipe, args.overwrite === true);
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, reason: err.message, errors: err.errors || null };
  }
}

async function toolDeleteRecipe(args) {
  const ok = recipesLib.deleteRecipe(args.name);
  return { ok };
}

async function toolInspectPage(args) {
  const profile = args.profile;
  let session;
  let openedPort;
  let openedTab;
  if (args.url) {
    // 先開空白分頁再導航，才能等到 load 事件；直接開網址會在載入前就讀到空白頁。
    const opened = await browser.openNewPageSession(profile, "about:blank", { headless: args.headless, hold: browser.HOLD_IDLE_MS });
    session = opened.session;
    await runner.navigateAndWait(session, args.url);
    openedPort = opened.port;
    openedTab = opened.tab;
  } else {
    const port = await browser.ensureChrome(profile, { headless: args.headless, hold: browser.HOLD_IDLE_MS });
    const tabs = await browser.listTabs(port);
    let tab = tabs[0];
    if (args.tab) {
      tab = tabs.find((t) => t.id === args.tab) || tab;
    }
    if (!tab) {
      tab = await browser.createTab(port, "about:blank");
    }
    session = await browser.connectCdp(tab.webSocketDebuggerUrl);
    openedPort = port;
    openedTab = tab;
  }
  try {
    const page = await runner.inspectPage(session);
    return { profile, tab_id: openedTab.id, ...page };
  } finally {
    session.close(); // 只是斷開 CDP debugger，分頁留著給下一次 inspect；閒置 10 分鐘整個 Chrome 會自己關，做完請呼叫 close_profile。
  }
}

async function toolStartRecording(args) {
  return recorder.startRecording(args.profile, args.url);
}

async function toolStopRecording(args) {
  return recorder.stopRecording(args.profile);
}

async function toolOpenProfile(args) {
  const { port, tab, switched } = await browser.openWindow(args.profile, args.url || "about:blank");
  return { ok: true, profile: args.profile, port, tab_id: tab.id, switched_from_background: switched, after: "人操作完請呼叫 close_profile（會先存登入）；畫面 30 分鐘沒動靜也會自己關" };
}

async function toolCloseProfile(args) {
  return { profile: args.profile, ...(await browser.closeChrome(args.profile)) };
}

async function toolListProfiles() {
  return { profiles: await listProfilesStatus() };
}

async function toolStatus() {
  const { recipes } = recipesLib.listRecipes();
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    recipes_count: recipes.length,
    profiles: await listProfilesStatus(),
  };
}

// ---- 工具清單（含給 Claude 看的中文說明與 JSON Schema） ----------------------

const targetSchema = {
  type: "object",
  description:
    "指到頁面元素的條件物件，可混用 css/text/text_contains/role/placeholder/aria/nth/within，全部條件都要成立。",
  properties: {
    css: { type: "string" },
    text: { type: "string" },
    text_contains: { type: "string" },
    role: { type: "string" },
    placeholder: { type: "string" },
    aria: { type: "string" },
    nth: { type: "number" },
    within: { type: "object" },
  },
};

const TOOLS = [
  {
    name: "find_recipe",
    description:
      "建流程的第一步：用名稱、描述、site 關鍵字比對現有流程，看有沒有現成可用的。找到就直接 run_recipe；找不到才考慮 inspect_page 探索或請人 start_recording 示範。",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "關鍵字" } },
      required: ["query"],
    },
    handler: toolFindRecipe,
  },
  {
    name: "list_recipes",
    description: "列出全部流程的摘要（name/description/site/profile/mutates/params）。",
    inputSchema: { type: "object", properties: {} },
    handler: toolListRecipes,
  },
  {
    name: "get_recipe",
    description: "取某個流程的完整 JSON，想看細節或準備修改時用。",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    handler: toolGetRecipe,
  },
  {
    name: "run_recipe",
    description:
      "執行一個已存檔的流程。mutates:true 的流程沒帶 confirm:true 會回 needs_confirm，不會真的執行。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        params: { type: "object" },
        profile: { type: "string" },
        confirm: { type: "boolean" },
        headless: { type: "boolean" },
        keep_open: { type: "boolean" },
      },
      required: ["name"],
    },
    handler: toolRunRecipe,
  },
  {
    name: "dry_run",
    description:
      "試跑一份還沒存檔的流程草稿（直接把完整流程 JSON 放進 recipe 參數）。建流程時反覆用這個工具，一步步調整 steps 直到 done，再用 save_recipe 存檔。",
    inputSchema: {
      type: "object",
      properties: {
        recipe: { type: "object", description: "完整流程物件（不存檔）" },
        params: { type: "object" },
        profile: { type: "string" },
        confirm: { type: "boolean" },
        headless: { type: "boolean", description: "true＝背景開、不出現視窗" },
        keep_open: { type: "boolean" },
      },
      required: ["recipe"],
    },
    handler: toolDryRun,
  },
  {
    name: "save_recipe",
    description:
      "驗證格式後把流程存到 recipes/。同名流程沒給 overwrite:true 會拒絕覆蓋。dry_run 跑成功後再用這個存檔。",
    inputSchema: {
      type: "object",
      properties: {
        recipe: { type: "object" },
        overwrite: { type: "boolean" },
      },
      required: ["recipe"],
    },
    handler: toolSaveRecipe,
  },
  {
    name: "delete_recipe",
    description: "刪除一個已存檔的流程。",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    handler: toolDeleteRecipe,
  },
  {
    name: "inspect_page",
    description:
      "打開（或用目前分頁）一個頁面，回傳網址、標題、最多 150 個可見互動元素（每個附建議 target 與是否唯一）、重複結構候選（同 class 出現 ≥5 次的容器）、頁面前 4000 字純文字。find_recipe 找不到現成流程時，先用這個探索頁面結構，再用 dry_run 試寫 steps。",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string" },
        url: { type: "string" },
        tab: { type: "string", description: "指定分頁 id，不給就用目前第一個分頁或開新分頁" },
        headless: { type: "boolean", description: "true＝背景開、不出現視窗。不需要人看或操作時用 true；該 profile 已有 Chrome 在跑時會沿用現有的那個" },
      },
      required: ["profile"],
    },
    handler: toolInspectPage,
  },
  {
    name: "start_recording",
    description:
      "開一個分頁，讓使用者手動操作一次（登入、搜尋、點擊等），在背景記錄 click/輸入/Enter/select/導航，之後用 stop_recording 拿草稿。",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string" },
        url: { type: "string" },
      },
      required: ["profile", "url"],
    },
    handler: toolStartRecording,
  },
  {
    name: "stop_recording",
    description:
      "停止錄製，回傳整理好的草稿 steps（每步附建議 target 與備選 target；密碼欄位不記值）。拿到草稿後請改成參數化流程、用 dry_run 驗證，再 save_recipe。",
    inputSchema: {
      type: "object",
      properties: { profile: { type: "string" } },
      required: ["profile"],
    },
    handler: toolStopRecording,
  },
  {
    name: "open_profile",
    description: "開一個有畫面的分頁，讓使用者手動登入某個帳號；登入狀態會留在這個 profile 裡。profile 正在無視窗模式跑時會先換成視窗（登入保住）。使用者操作完一定要呼叫 close_profile。",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string" },
        url: { type: "string" },
      },
      required: ["profile"],
    },
    handler: toolOpenProfile,
  },
  {
    name: "close_profile",
    description: "用完就關：先存登入，再關掉這個 profile 的整個 Chrome。用過 inspect_page、open_profile、start_recording 或 keep_open 之後一定要呼叫；run_recipe 跑完會自己關，不用呼叫。別的程序正在用就不會關。",
    inputSchema: { type: "object", properties: { profile: { type: "string" } }, required: ["profile"] },
    handler: toolCloseProfile,
  },
  {
    name: "list_profiles",
    description: "列出所有 profile，以及各自目前是否有 Chrome 在跑。",
    inputSchema: { type: "object", properties: {} },
    handler: toolListProfiles,
  },
  {
    name: "status",
    description: "回報伺服器版本、流程數量、各 profile 狀態。",
    inputSchema: { type: "object", properties: {} },
    handler: toolStatus,
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// 這個 schema 常數目前只用來在文件/描述裡示範 target 的形狀，
// 避免未使用變數警告，這裡保留引用。
void targetSchema;

// ---- JSON-RPC 處理 -----------------------------------------------------------

async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (method === "initialize") {
    sendResult(id, {
      // 規格要求：protocolVersion 回應用客戶端給的版本。
      protocolVersion: (params && params.protocolVersion) || "2024-11-05",
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      capabilities: { tools: {} },
    });
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, {
      tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    });
    return;
  }

  if (method === "tools/call") {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) {
      sendResult(id, toolError(`沒有這個工具：${name}`));
      return;
    }
    try {
      const data = await tool.handler(args);
      sendResult(id, toolSuccess(data));
    } catch (err) {
      log(`工具 ${name} 執行出錯：`, err && err.stack ? err.stack : err);
      sendResult(id, toolError(err && err.message ? err.message : String(err)));
    }
    return;
  }

  sendProtocolError(id, -32601, `Method not found: ${method}`);
}

function handleNotification(msg) {
  // notifications/initialized 等通知不需要回應，只需記錄就好。
  log(`收到通知：${msg.method}`);
}

function dispatch(msg) {
  if (!msg || msg.jsonrpc !== "2.0") {
    log("收到非 JSON-RPC 2.0 訊息，忽略：", JSON.stringify(msg));
    return;
  }
  if (msg.id === undefined) {
    handleNotification(msg);
    return;
  }
  handleRequest(msg).catch((err) => {
    log("處理請求時發生未捕捉的例外：", err);
    sendProtocolError(msg.id, -32603, "Internal error: " + err.message);
  });
}

// ---- 啟動：逐行讀 stdin，每行一個 JSON-RPC 訊息 ------------------------------

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    log("JSON 解析失敗，忽略這一行：", err.message);
    return;
  }
  dispatch(msg);
});

rl.on("close", () => {
  log("stdin 關閉，熟路伺服器結束");
  process.exit(0);
});

log(`熟路（shulu）MCP 伺服器已啟動（version ${SERVER_VERSION}），等待 stdio 上的 JSON-RPC 訊息`);
