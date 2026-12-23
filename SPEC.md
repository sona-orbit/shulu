# 熟路（shulu）規格

「學一次，之後照流程跑」的瀏覽器自動化引擎。Claude 第一次用 MCP 工具逐步探索網頁，或由使用者手動操作錄下步驟，存成宣告式的 JSON 流程（recipe）；之後同一件事只要呼叫 `run_recipe` 加參數，由本機程式一次跑完並自己核對結果，不需要 Claude 一步一步看畫面。

## 硬性條件

- Node.js 22.13 以上，**零相依套件**：不用 npm install。用內建的 `fetch`、`WebSocket`、`child_process`、`fs`。
- 透過 Chrome DevTools Protocol（CDP）控制系統的 Google Chrome：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`；Linux 時依序找 `google-chrome`、`chromium`。路徑可用環境變數 `SHULU_CHROME` 覆蓋。
- MCP 伺服器走 **stdio**、JSON-RPC 2.0、自己實作（initialize、notifications/initialized、tools/list、tools/call、ping）。protocolVersion 回應用客戶端給的版本。stdout 只能輸出協定訊息，log 一律寫 stderr。
- 檔案結構：
  - `shulu.mjs`：MCP 伺服器入口（`node shulu.mjs`）
  - `lib/browser.mjs`：啟動 / 連線 Chrome、CDP 連線封裝、分頁管理
  - `lib/runner.mjs`：執行步驟、目標定位、核對、擷取
  - `lib/recorder.mjs`：錄製
  - `lib/recipes.mjs`：流程讀寫、搜尋、參數代入、格式驗證
  - `cli.mjs`：命令列 `node cli.mjs run <name> key=value ...`、`node cli.mjs list`、`node cli.mjs open <profile> [url]`（給人手動登入用），方便不經 MCP 測試
  - `recipes/`：流程 JSON，一個檔一個流程，檔名 = `<name>.json`
  - `profiles/<profile>/`：每個 profile 一個獨立的 Chrome user-data-dir（**一個 profile 等於一組登入身分**，多帳號就是多個 profile）
  - `evidence/`：截圖證據，自動只保留最新 200 張

## 瀏覽器

- 每個 profile 一個 Chrome 行程，`--user-data-dir=profiles/<profile> --remote-debugging-port=<自動找空 port> --no-first-run --no-default-browser-check`，預設**有畫面**（headed），可用 `headless: true` 參數或 `SHULU_HEADLESS=1` 改無頭。
- 由 `lib/keeper.mjs` 看管，沒人用就存好登入並關掉。
- 還開著就重用：把 port 記在 `profiles/<profile>/.shulu-port`，連得上就沿用，連不上就重開。
- 每次執行流程開一個新分頁、跑完關掉（`keep_open: true` 時保留，方便人接手）。
- 不注入任何反偵測腳本、不改 UA。

## 流程格式（recipe）

```json
{
  "name": "example-wikipedia-search",
  "description": "到中文維基百科搜尋關鍵字，擷取標題與第一段摘要",
  "site": "zh.wikipedia.org",
  "profile": "default",
  "mutates": false,
  "params": {
    "keyword": { "description": "要搜尋的關鍵字", "required": true }
  },
  "steps": [
    { "goto": "https://zh.wikipedia.org/wiki/Special:Search?search={keyword|url}&go=Go" },
    { "wait": { "css": "#mw-content-text" } },
    { "extract": {
        "name": "summary",
        "fields": {
          "title": { "css": "#firstHeading .mw-page-title-main" },
          "paragraph": { "css": "#mw-content-text p" }
        },
        "required": ["paragraph"]
    } }
  ],
  "expect": [ { "selector": { "css": "#firstHeading" } } ]
}
```

### 參數代入

字串裡的 `{name}` 換成參數值；`{name|url}` 做 encodeURIComponent。缺必填參數 → 直接回 `needs_help`。未宣告的參數忽略。`default` 補預設值。

### 目標（target）

所有需要指到元素的步驟都用同一種 target 物件，可以混用，**全部條件都要成立**：

- `css`：CSS 選擇器
- `text`：可見文字（innerText trim 後完全相等；`text_contains` 為包含）
- `role`：例如 `button`、`link`、`textbox`（比對 tagName 與 role 屬性：button / a / input / textarea / [role]）
- `placeholder`、`aria`（aria-label 包含）
- `nth`：多個符合時取第幾個（從 0 起）；沒給 nth 且符合超過 1 個 → `needs_help`（原因寫「找到 N 個符合，請加 nth 或更精確的條件」）
- `within`：先找到這個 target，再在它裡面找

只算**看得見**的元素（有尺寸、不是 display:none / visibility:hidden）。定位在頁面內用一段注入的 JS 做（Runtime.evaluate），回傳元素中心座標；點擊、輸入用 CDP `Input.dispatchMouseEvent` / `Input.insertText` / `Input.dispatchKeyEvent`，像真人一樣，而不是用 element.click()。點擊前先 scrollIntoView。

### 步驟

每個步驟是一個物件，用第一個動作鍵決定種類，可附 `timeout`（毫秒，預設 15000）、`optional: true`（失敗就跳過）、`note`（說明）：

| 步驟 | 說明 |
|---|---|
| `goto: url` | 導航，等 load 事件（逾時不算失敗，繼續） |
| `wait: target` 或 `wait: { url_includes }` 或 `wait: { text_appears }` | 輪詢直到成立 |
| `click: target` | 真實滑鼠點擊 |
| `fill: { target, value, clear: true }` | 點進欄位、全選刪除、insertText；**target 是 password 欄位一律拒絕**（needs_help：「不代填密碼」）；填完讀回 value 核對 |
| `press: "Enter"` | 按鍵（Enter、Tab、Escape、ArrowDown 等） |
| `type: "文字"` | 不點擊、直接送真實文字輸入到目前焦點（點擊會讓焦點跑掉的編輯器用，例 TikTok 改說明）|
| `select: { target, value }` | 下拉選單，依選項文字或 value |
| `upload: { target, files: ["/abs/path"] }` | 用 DOM.setFileInputFiles |
| `scroll: { times, pixels }` 或 `scroll: target` | 捲動頁面或捲到元素 |
| `sleep: 毫秒` | 等待 |
| `extract: {...}` | 見下 |
| `eval: { name, js }` | 在頁面跑一段 JS 表達式，回傳值存進結果 `data[name]`（給難用選擇器表達的情況，例如讀 `window.__INITIAL_STATE__`） |
| `expect: {...}` | 中途核對，條件同下方 expect |
| `screenshot: name` | 存一張截圖 |

### 擷取（extract）

- `list` 有給：對每個符合的元素，在它裡面依 `fields` 取值 → 陣列存到 `data[name]`；`limit` 限制筆數。
- `list` 沒給：`fields` 直接在整頁找第一個 → 物件存到 `data[name]`。
- field：`{ css, attr?, text?: true(預設), all?: true(回傳陣列) }`；`attr: "href"` 時轉成絕對網址。
- `required` 裡的欄位空白的那筆不收，並計入 `rows_skipped[name]`（回傳給 Claude 看得到漏了幾筆）。

### 完成條件（expect）

陣列，全部要成立才算 `done`：`url_includes`、`text`（頁面出現這段字）、`selector`（target 存在）、`not_text`、`min_rows: { 名稱: 數量 }`、`field_equals: { path, value }`。任何一條失敗 → `needs_help`。

### mutates

`mutates: true` 的流程（按讚、留言、發文、送出表單）在 `run_recipe` 時必須帶 `confirm: true` 才執行，否則回 `needs_confirm` 並列出這次會做什麼（流程描述＋代入後的參數）。

## 回傳格式（run_recipe / dry_run 共用）

```json
{
  "status": "done | needs_help | needs_confirm",
  "recipe": "example-wikipedia-search",
  "profile": "default",
  "data": { "summary": { ... } },
  "rows_skipped": {},
  "failed_step": { "index": 3, "step": { ... }, "reason": "..." },
  "evidence": "evidence/20261016-031500-example-wikipedia-search-done.png",
  "final_url": "...",
  "steps_ms": [120, 3400, ...],
  "total_ms": 5230
}
```

needs_help 時一定附截圖與 `failed_step.reason`（用中文寫清楚哪一步、找不到什麼）。done 時也存一張結尾截圖。

## MCP 工具

| 工具 | 參數 | 作用 |
|---|---|---|
| `find_recipe` | `query` | 用名稱、描述、site 做關鍵字比對，回傳符合的流程（name、description、params、mutates、profile） |
| `list_recipes` | — | 全部流程摘要 |
| `get_recipe` | `name` | 流程完整 JSON |
| `run_recipe` | `name`, `params`, `profile?`, `confirm?`, `headless?`, `keep_open?` | 執行 |
| `dry_run` | `recipe`（完整流程物件，不存檔）, `params`, `profile?`, `confirm?`, `keep_open?` | 試跑草稿；Claude 建流程時反覆用它 |
| `save_recipe` | `recipe`, `overwrite?` | 驗證格式後存檔；同名且沒給 overwrite → 拒絕 |
| `delete_recipe` | `name` | 刪除 |
| `inspect_page` | `profile`, `url?`, `tab?` | 打開（或用目前分頁）頁面，回傳：網址、標題、可見的互動元素清單（每個附建議 target：優先順序 id → data-* 屬性 → aria-label → placeholder → role+text → 精簡 css 路徑，並標示該 target 目前是否唯一）、重複結構的候選清單（同一 class 出現 ≥5 次的容器，附一筆樣本的文字）、頁面純文字前 4000 字。上限 150 個元素 |
| `start_recording` | `profile`, `url` | 開分頁讓使用者手動操作；注入錄製腳本（Page.addScriptToEvaluateOnNewDocument＋Runtime.addBinding，換頁後持續有效），記錄 click、輸入（input 事件合併成一次 fill，最終值）、Enter、select、導航 |
| `stop_recording` | `profile` | 停止並回傳草稿 steps（每步附建議 target 與備選 target），Claude 再改成參數化流程、用 dry_run 驗證後 save_recipe。錄到 password 欄位的輸入不記值，改成 `{ "fill": ..., "value": "<不記錄密碼>" }` |
| `open_profile` | `profile`, `url?` | 開一個有畫面的分頁讓使用者手動登入；登入狀態存在該 profile |
| `close_profile` | `profile` | 存好登入並關掉這個 profile 的 Chrome |
| `list_profiles` | — | 列出 profile 與是否有 Chrome 在跑 |
| `status` | — | 版本、流程數、各 profile 狀態 |

工具描述（description）寫成中文，讓 Claude 知道建流程的順序：先 find_recipe；沒有就 inspect_page 探索 → 用 dry_run 一步步試 → 成功後 save_recipe；或請使用者 start_recording 示範一次。

## 安全

- 不代填密碼、不碰付款 / 下單、不解驗證碼；遇到驗證碼頁（頁面文字含「验证」「驗證」「captcha」「滑块」）直接 needs_help 並保留分頁讓人處理。
- `mutates` 流程要 confirm。
- profiles/ 含登入 cookie：資料夾權限 700。

## 不做的事

不做快取答案、不做自動修復流程（壞了就 needs_help，由 Claude 用 inspect_page 修好再 save）、不呼叫任何 LLM。
