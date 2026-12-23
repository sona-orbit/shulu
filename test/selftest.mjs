#!/usr/bin/env node
// test/selftest.mjs —— 熟路（shulu）引擎的自測腳本。
//
// 原則：**不開瀏覽器**。只測三件事：
//   1. 參數代入（lib/recipes.mjs 的 resolveParams / substituteString / applyParams）
//   2. 流程格式驗證（lib/recipes.mjs 的 validateRecipe）
//      以及 lib/runner.mjs 的 executeRecipe 在「不用開瀏覽器」就能判斷的分支
//      （參數缺少 → needs_help；mutates 未 confirm → needs_confirm）
//   3. MCP 的 JSON-RPC 往返（initialize / tools/list / tools/call / ping）
//      —— 用 child_process 把 shulu.mjs 當子行程啟動，走 stdio 對話。
//
// 用法：node test/selftest.mjs

import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import * as recipesLib from "../lib/recipes.mjs";
import * as runner from "../lib/runner.mjs";
import { buildDraftSteps } from "../lib/recorder.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.dirname(__dirname);
const SHULU_ENTRY = path.join(ROOT_DIR, "shulu.mjs");

// ---- 最小化的斷言小工具（不用任何測試框架） ----------------------------------

let passCount = 0;
let failCount = 0;
const failures = [];

function assert(cond, msg) {
  if (cond) {
    passCount++;
  } else {
    failCount++;
    failures.push(msg);
    console.error(`✗ FAIL: ${msg}`);
  }
}

function assertEqual(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, `${msg}（預期 ${JSON.stringify(expected)}，實際 ${JSON.stringify(actual)}）`);
}

// ---- 1. 參數代入測試 ---------------------------------------------------------

function testParamSubstitution() {
  console.log("\n== 參數代入測試 ==");

  const recipe = {
    name: "param-test",
    mutates: false,
    params: {
      keyword: { description: "關鍵字", required: true },
      lang: { description: "語言", default: "zh" },
      note: { description: "選填備註" },
    },
    steps: [{ goto: "https://example.com/search?q={keyword|url}&lang={lang}&note={note}" }],
  };

  // 1a. 全部給值，lang 用自訂值覆蓋 default。
  {
    const r = recipesLib.resolveParams(recipe, { keyword: "你好 世界", lang: "en" });
    assert(r.ok === true, "有給必填參數時 resolveParams.ok 應為 true");
    assertEqual(r.missing, [], "沒有缺少參數時 missing 應為空陣列");
    assertEqual(r.values.keyword, "你好 世界", "keyword 應該用給的值");
    assertEqual(r.values.lang, "en", "lang 給了值時應該覆蓋 default");
  }

  // 1b. 缺少必填參數 keyword → missing。
  {
    const r = recipesLib.resolveParams(recipe, { lang: "en" });
    assert(r.ok === false, "缺少必填參數時 resolveParams.ok 應為 false");
    assertEqual(r.missing, ["keyword"], "missing 應該包含 keyword");
  }

  // 1c. 完全沒給值，只有 default 的 lang 會進 values，required 的 keyword 進 missing。
  {
    const r = recipesLib.resolveParams(recipe, {});
    assertEqual(r.missing, ["keyword"], "全空時 missing 應該只有 keyword");
    assertEqual(r.values.lang, "zh", "lang 沒給值時應該用 default");
    assert(!Object.prototype.hasOwnProperty.call(r.values, "note"), "note 沒給值也沒 default 時不該進 values");
  }

  // 1d. substituteString：{name} 原樣代入、{name|url} 做 URL 編碼、未宣告參數忽略。
  {
    const values = { keyword: "你好 世界", lang: "en" };
    const out = recipesLib.substituteString(
      "q={keyword}&qurl={keyword|url}&lang={lang}&x={undeclared}",
      values
    );
    assert(out.includes("q=你好 世界"), "{name} 應該原樣代入，不做 URL 編碼");
    assert(out.includes(`qurl=${encodeURIComponent("你好 世界")}`), "{name|url} 應該做 URL 編碼");
    assert(out.includes("lang=en"), "有宣告且有值的參數應該正確代入");
    assert(out.includes("x="), "沒有對應值的標記應該換成空字串而不是原樣保留");
  }

  // 1e. applyParams：深入 steps/expect 做代入，其餘欄位（name 等）保持不變。
  {
    const values = { keyword: "貓", lang: "en", note: "" };
    const applied = recipesLib.applyParams(recipe, values);
    assertEqual(applied.name, recipe.name, "applyParams 不該更動 name");
    assert(
      applied.steps[0].goto.includes(encodeURIComponent("貓")),
      "applyParams 應該把 steps 裡的 {keyword|url} 換成編碼後的值"
    );
    assert(applied.steps[0].goto.includes("lang=en"), "applyParams 應該把 {lang} 換成對應值");
  }
}

// ---- 2. 流程格式驗證測試 ------------------------------------------------------

function testRecipeValidation() {
  console.log("\n== 流程格式驗證測試 ==");

  const validRecipe = {
    name: "valid-one",
    description: "一個合法的流程",
    site: "example.com",
    profile: "default",
    mutates: false,
    params: { q: { required: true } },
    steps: [
      { goto: "https://example.com/?q={q}" },
      { wait: { css: "body" }, timeout: 5000 },
      { extract: { name: "result", fields: { title: { css: "h1" } } } },
    ],
    expect: [{ selector: { css: "h1" } }],
  };
  {
    const { valid, errors } = recipesLib.validateRecipe(validRecipe);
    assert(valid === true, `合法流程應該通過驗證（errors: ${errors.join("；")}）`);
  }

  // 2a. 缺少 name。
  {
    const bad = { ...validRecipe };
    delete bad.name;
    const { valid, errors } = recipesLib.validateRecipe(bad);
    assert(valid === false, "缺少 name 應該驗證失敗");
    assert(errors.some((e) => e.includes("name")), "錯誤訊息應該提到 name");
  }

  // 2b. 缺少 steps。
  {
    const bad = { ...validRecipe, steps: [] };
    const { valid, errors } = recipesLib.validateRecipe(bad);
    assert(valid === false, "steps 空陣列應該驗證失敗");
    assert(errors.some((e) => e.includes("steps")), "錯誤訊息應該提到 steps");
  }

  // 2c. 步驟沒有可辨識的動作鍵。
  {
    const bad = { ...validRecipe, steps: [{ foo: "bar" }] };
    const { valid, errors } = recipesLib.validateRecipe(bad);
    assert(valid === false, "沒有合法動作鍵的步驟應該驗證失敗");
    assert(errors.some((e) => e.includes("動作鍵")), "錯誤訊息應該提到動作鍵");
  }

  // 2d. 步驟裡有未知的鍵。
  {
    const bad = { ...validRecipe, steps: [{ goto: "https://x", weird_key: 1 }] };
    const { valid, errors } = recipesLib.validateRecipe(bad);
    assert(valid === false, "步驟裡有未知鍵應該驗證失敗");
    assert(errors.some((e) => e.includes("未知的鍵")), "錯誤訊息應該提到未知的鍵");
  }

  // 2e. expect 裡沒有合法核對條件。
  {
    const bad = { ...validRecipe, expect: [{ not_a_real_condition: true }] };
    const { valid, errors } = recipesLib.validateRecipe(bad);
    assert(valid === false, "expect 沒有合法條件應該驗證失敗");
    assert(errors.some((e) => e.includes("expect")), "錯誤訊息應該提到 expect");
  }

  // 2f. mutates 型別錯誤。
  {
    const bad = { ...validRecipe, mutates: "yes" };
    const { valid } = recipesLib.validateRecipe(bad);
    assert(valid === false, "mutates 不是布林值應該驗證失敗");
  }
}

// ---- 2g. executeRecipe 不開瀏覽器就能判斷的分支 --------------------------------

/** 錄製草稿：密碼不會出現在任何步驟，點擊後的換頁不重開網址。 */
function testRecordingDraft() {
  const t = { css: "#a" };
  const steps = buildDraftSteps([
    { type: "navigation", url: "about:blank" },
    { type: "navigation", url: "https://example.com/form?x=1" },
    { type: "input", suggested_target: t, value: "你好" },
    { type: "input", suggested_target: { css: "#p" }, value: null, is_password: true },
    { type: "click", suggested_target: { text: "Go" }, text: "Go" },
    { type: "navigation", url: "https://example.com/done?pw=secret" },
    { type: "navigation", url: "https://example.com/next?pw=secret" },
  ]);
  assert(!JSON.stringify(steps).includes("secret"), "錄製草稿不應該出現密碼");
  assertEqual(steps[0].goto, "https://example.com/form?x=1", "錄製草稿第一步應該是開網址，不含 about:blank");
  assertEqual(steps[4].wait?.url_includes, "example.com/done", "點擊後的換頁應該記成等待");
  assertEqual(steps[5].goto, "https://example.com/next", "輸入過密碼之後的網址應該去掉參數");
}

async function testExecuteRecipePureBranches() {
  console.log("\n== executeRecipe 純邏輯分支測試（不開瀏覽器） ==");

  // 格式不合法 → needs_help，且 index 為 -1。
  {
    const bad = { name: "broken", steps: [] };
    const result = await runner.executeRecipe(bad, {});
    assertEqual(result.status, "needs_help", "格式不合法的流程應該回 needs_help");
    assertEqual(result.failed_step.index, -1, "格式不合法時 failed_step.index 應該是 -1");
  }

  // 缺少必填參數 → needs_help。
  {
    const recipe = {
      name: "needs-param",
      mutates: false,
      params: { keyword: { required: true } },
      steps: [{ goto: "https://example.com/?q={keyword}" }],
    };
    const result = await runner.executeRecipe(recipe, { params: {} });
    assertEqual(result.status, "needs_help", "缺少必填參數應該回 needs_help");
    assert(
      result.failed_step.reason.includes("keyword"),
      "缺少參數的原因應該提到參數名稱 keyword"
    );
  }

  // mutates:true 但沒有 confirm → needs_confirm，且 will_do.params 正確代入參數值。
  {
    const recipe = {
      name: "dangerous-action",
      description: "會刪除帳號",
      mutates: true,
      params: { target: { required: true } },
      steps: [{ click: { text: "刪除" } }],
    };
    const result = await runner.executeRecipe(recipe, { params: { target: "張三" } });
    assertEqual(result.status, "needs_confirm", "mutates 流程沒 confirm 應該回 needs_confirm");
    assert(result.will_do.mutates === true, "will_do.mutates 應該是 true");
    assertEqual(result.will_do.params.target, "張三", "will_do.params 應該帶入解析後的參數值");
    assertEqual(result.will_do.description, recipe.description, "will_do.description 應該等於流程描述");
  }
}

// ---- 3. MCP JSON-RPC 往返測試（走 child_process + stdio） ---------------------

// 把一個 child_process 包成「送訊息、等下一行回應」的簡單介面。
function createMcpClient() {
  const child = spawn(process.execPath, [SHULU_ENTRY], {
    cwd: ROOT_DIR,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buffer = "";
  const pendingLines = [];
  const waiters = [];

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim() === "") continue;
      if (waiters.length > 0) {
        waiters.shift()(line);
      } else {
        pendingLines.push(line);
      }
    }
  });

  // 子行程的 stderr 是正常的 log，不當成錯誤，只在除錯時可以打開看。
  child.stderr.setEncoding("utf8");
  // child.stderr.on("data", (chunk) => process.stderr.write(`[子行程] ${chunk}`));

  function send(msg) {
    child.stdin.write(JSON.stringify(msg) + "\n");
  }

  // 等下一行 stdout 輸出，解析成 JSON；timeoutMs 內沒收到就丟例外。
  function nextLine(timeoutMs = 5000) {
    if (pendingLines.length > 0) {
      return Promise.resolve(pendingLines.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onLine);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`等待子行程回應逾時（${timeoutMs}ms）`));
      }, timeoutMs);
      function onLine(line) {
        clearTimeout(timer);
        resolve(line);
      }
      waiters.push(onLine);
    });
  }

  async function request(method, params) {
    const id = Math.floor(Math.random() * 1e9);
    send({ jsonrpc: "2.0", id, method, params });
    const line = await nextLine();
    return JSON.parse(line);
  }

  function notify(method, params) {
    send({ jsonrpc: "2.0", method, params });
  }

  function close() {
    child.kill();
  }

  return { request, notify, nextLine, close };
}

// 確認「這段時間內沒有收到任何一行輸出」——用來驗證通知不應該有回應。
function assertNoResponseWithin(client, ms) {
  return client
    .nextLine(ms)
    .then(() => false)
    .catch(() => true);
}

async function testMcpJsonRpc() {
  console.log("\n== MCP JSON-RPC 往返測試 ==");
  const client = createMcpClient();

  try {
    // initialize：回應要原樣帶回 protocolVersion，serverInfo.name 要是 shulu。
    const initResp = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assertEqual(initResp.jsonrpc, "2.0", "initialize 回應應該是 jsonrpc 2.0");
    assert(!!initResp.result, "initialize 應該回 result 而不是 error");
    assertEqual(
      initResp.result.protocolVersion,
      "2024-11-05",
      "initialize 應該原樣回傳 protocolVersion"
    );
    assertEqual(initResp.result.serverInfo.name, "shulu", "serverInfo.name 應該是 shulu");
    assert(!!initResp.result.capabilities.tools, "capabilities 應該包含 tools");

    // notifications/initialized 是通知（沒有 id），不該有任何回應。
    client.notify("notifications/initialized", {});
    const noResponse = await assertNoResponseWithin(client, 400);
    assert(noResponse, "notifications/initialized 不應該產生任何回應");

    // ping → 空物件結果。
    const pingResp = await client.request("ping", {});
    assertEqual(pingResp.result, {}, "ping 應該回空物件 result");

    // tools/list → 應該有 14 個工具，且涵蓋規格表裡的所有名稱。
    const listResp = await client.request("tools/list", {});
    const tools = listResp.result.tools;
    assert(Array.isArray(tools), "tools/list 的 result.tools 應該是陣列");
    assertEqual(tools.length, 14, "tools/list 應該回 14 個工具");

    const expectedNames = [
      "find_recipe",
      "list_recipes",
      "get_recipe",
      "run_recipe",
      "dry_run",
      "save_recipe",
      "delete_recipe",
      "inspect_page",
      "start_recording",
      "stop_recording",
      "open_profile",
      "close_profile",
      "list_profiles",
      "status",
    ];
    const actualNames = tools.map((t) => t.name).sort();
    for (const name of expectedNames) {
      assert(actualNames.includes(name), `tools/list 應該包含工具「${name}」`);
    }
    for (const tool of tools) {
      assert(typeof tool.name === "string" && tool.name.length > 0, "每個工具都要有 name");
      assert(typeof tool.description === "string" && tool.description.length > 0, "每個工具都要有 description");
      assert(typeof tool.inputSchema === "object" && tool.inputSchema !== null, "每個工具都要有 inputSchema");
    }

    // tools/call list_recipes：不開瀏覽器，安全執行，驗證範例流程存在。
    const callResp = await client.request("tools/call", {
      name: "list_recipes",
      arguments: {},
    });
    assert(!callResp.result.isError, "list_recipes 工具呼叫不應該出錯");
    const text = callResp.result.content[0].text;
    const payload = JSON.parse(text);
    const names = payload.recipes.map((r) => r.name);
    assert(
      names.includes("example-wikipedia-search"),
      "list_recipes 的結果應該包含範例流程 example-wikipedia-search"
    );

    // tools/call 呼叫不存在的工具 → 應該回 isError:true，而不是協定層錯誤。
    const badCallResp = await client.request("tools/call", {
      name: "no_such_tool",
      arguments: {},
    });
    assert(badCallResp.result.isError === true, "呼叫不存在的工具應該回 isError:true");

    // 呼叫不存在的協定方法 → 應該是 JSON-RPC 層級的錯誤（error.code === -32601）。
    const unknownMethodResp = await client.request("no_such_method", {});
    assert(!!unknownMethodResp.error, "未知方法應該回 JSON-RPC error");
    assertEqual(unknownMethodResp.error.code, -32601, "未知方法的錯誤代碼應該是 -32601");
  } finally {
    client.close();
  }
}

// ---- 主程式 ------------------------------------------------------------------

async function main() {
  testParamSubstitution();
  testRecipeValidation();
  testRecordingDraft();
  await testExecuteRecipePureBranches();
  await testMcpJsonRpc();

  console.log(`\n== 結果：通過 ${passCount}，失敗 ${failCount} ==`);
  if (failCount > 0) {
    console.error("\n失敗項目：");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  } else {
    console.log("全部通過！");
    process.exit(0);
  }
}

main().catch((err) => {
  console.error("自測腳本發生未捕捉的例外：", err.stack || err.message || err);
  process.exit(1);
});
