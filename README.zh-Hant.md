# 熟路（shulu）

[![熟路](docs/assets/og.jpg)](https://sonaorbit.app/shulu/)

「學一次，之後照流程跑」的瀏覽器自動化引擎。

Claude 第一次用 MCP 工具逐步探索網頁（`inspect_page`），或由人手動操作錄下步驟
（`start_recording` / `stop_recording`），整理成宣告式的 JSON 流程（recipe）存起來；
之後同一件事只要呼叫 `run_recipe` 加參數，由本機程式一次跑完、自己核對結果，
不需要 Claude 一步一步盯著畫面操作。

- **零相依套件**：只用 Node.js 內建模組（`fetch`、`WebSocket`、`child_process`、`fs`、`net`、`readline`），不用 `npm install`。
- **透過 CDP 控制系統的 Google Chrome**（不是打包的無頭瀏覽器），所以吃得到你平常登入的各種網站。
- **MCP 伺服器走 stdio**，自己實作最小可用的 JSON-RPC 2.0 協定（`initialize`、`tools/list`、`tools/call`、`ping`）。
- 每個「profile」= 一個獨立的 Chrome `user-data-dir` = 一組登入身分；多帳號就是多個 profile。

## 用完就關

每個 Chrome 由一支看管程式 `lib/keeper.mjs` 開和關，不會留在背景。

- `ensureChrome` 會登記「誰在用」（`profiles/.run/<profile>/leases/`）。那個程序結束或當掉，約 20 秒後關掉整個 Chrome。同一組登入有別的工作在用就排隊，最多 3 分鐘。
- `inspect_page`、`open_profile`、`start_recording` 要跨好幾次呼叫，不會馬上關：做完呼叫 `close_profile` 或 `node cli.mjs close <profile>`；忘了關，閒置 10 分鐘（給人登入的視窗 30 分鐘）會自己關。
- 關之前把「關掉就消失」的登入加密存成 `profiles/<profile>/.shulu-session`（macOS，金鑰在鑰匙圈 `shulu-session-key`），下次開自動放回。關之後清掉可重建的快取、網站離線快取和擴充程式。
- `node cli.mjs logins` 列出這台有哪些登入還在，不開瀏覽器。
- 紀錄在 `profiles/.run/keeper.log`：`done` 正常用完、`asked` 有人叫它關、`idle` 沒人關被收掉。

## 需求

- macOS 或 Linux，Node.js 22.13 以上（要有內建 `WebSocket` 與 `node:sqlite`）。
- 系統裝了 Google Chrome（macOS 預設路徑，Linux 依序找 `google-chrome`、`chromium`）；其他路徑用環境變數 `SHULU_CHROME` 指定。
- 不需要 `npm install`。

## 快速開始

```bash
git clone https://github.com/sona-orbit/shulu.git && cd shulu
node test/selftest.mjs                                   # 自測（不開瀏覽器）
node cli.mjs run example-wikipedia-search keyword=貓      # 跑範例流程，會開一個 Chrome
SHULU_HEADLESS=1 node cli.mjs run example-wikipedia-search keyword=貓   # 不開視窗
```

## 接到 Claude Code（或其他 MCP 客戶端）

```bash
claude mcp add -s user shulu -- node "$PWD/shulu.mjs"
```

加完之後在任何 Claude Code 對話裡都能用 `shulu` 底下的工具。Codex 等其他 MCP 客戶端一樣是用 stdio 啟動 `node shulu.mjs`。

## 讓 AI 知道怎麼用

把 [docs/prompt.md](docs/prompt.md) 的內容貼進 AI 的指示檔（`CLAUDE.md`、`AGENTS.md`）。範例流程有三個：`example-wikipedia-search`、`example-hacker-news-top`、`example-form-submit`（要 `--confirm` 才會送出）。

## 第一次使用：建立 profile 並登入

大部分站點需要登入狀態。先用 CLI 開一個有畫面的分頁手動登入一次，之後同一個 profile
就會沿用這份登入狀態：

```bash
node cli.mjs open my-site https://example.com/login
```

登入完成後執行 `node cli.mjs close my-site`，登入會存在
`profiles/my-site/`（這個資料夾權限是 `700`，只有你自己能讀）。之後跑流程時指定
`"profile": "my-site"` 就會用同一份登入狀態。MCP 工具裡對應的是 `open_profile`。

## 流程（recipe）格式重點

一份流程是存在 `recipes/<name>.json` 的 JSON 檔，描述「怎麼在某個網站上完成某件事」。

```json
{
  "name": "example-wikipedia-search",
  "description": "到中文維基百科搜尋關鍵字，擷取第一段摘要",
  "site": "zh.wikipedia.org",
  "profile": "default",
  "mutates": false,
  "params": {
    "keyword": { "description": "要搜尋的關鍵字", "required": true }
  },
  "steps": [
    { "goto": "https://zh.wikipedia.org/wiki/Special:Search?search={keyword|url}&go=Go" },
    { "wait": { "css": "#mw-content-text" }, "timeout": 15000 },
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

完整範例見 `recipes/example-wikipedia-search.json`。

### 參數代入

字串裡的 `{name}` 會換成對應參數值；`{name|url}` 會先做 `encodeURIComponent` 再代入
（適合放進 URL query string）。流程沒宣告的參數會被忽略；宣告了 `default` 的參數沒給值
時用預設值；宣告 `required: true` 卻沒給值 → 直接回 `needs_help`，不會去開瀏覽器。

### 目標（target）

所有需要指到頁面元素的步驟（`click`、`fill`、`wait` 等）都用同一種 target 物件，可以混用，
**全部條件都要成立**：

| 鍵 | 意義 |
|---|---|
| `css` | CSS 選擇器 |
| `text` | 可見文字完全相等（`text_contains` 則是包含） |
| `role` | 例如 `button`、`link`、`textbox` |
| `placeholder` | input/textarea 的 placeholder |
| `aria` | aria-label 包含這段文字 |
| `nth` | 符合多個時取第幾個（從 0 起）。沒給且符合超過 1 個 → `needs_help` |
| `within` | 先定位到這個 target，再在它裡面找 |

只算**看得見**的元素。點擊、輸入都走 CDP 的滑鼠/鍵盤事件（`Input.dispatchMouseEvent` /
`Input.insertText` / `Input.dispatchKeyEvent`），不是用 `element.click()`，點擊前會先
`scrollIntoView`。

### 步驟（steps）種類

每個步驟是一個物件，用第一個出現的動作鍵決定種類，可以附 `timeout`（毫秒，預設 15000）、
`optional: true`（失敗就跳過不中斷）、`note`（給人看的說明）：

| 步驟 | 說明 |
|---|---|
| `goto` | 導航到網址，等 load 事件（逾時不算失敗） |
| `wait` | 輪詢直到 target 出現、`url_includes` 成立或 `text_appears` |
| `click` | 真實滑鼠點擊 |
| `fill` | 點進欄位、全選、輸入文字；**password 欄位一律拒絕代填** |
| `press` | 按鍵，例如 `"Enter"`、`"Tab"`、`"Escape"` |
| `select` | 下拉選單，依選項文字或 value |
| `upload` | 透過 `DOM.setFileInputFiles` 上傳檔案 |
| `scroll` | 捲動頁面（`times`/`pixels`）或捲到某個 target |
| `sleep` | 單純等待（毫秒） |
| `extract` | 從頁面擷取資料，見下 |
| `eval` | 在頁面跑一段 JS（可以是 async，例如「一直捲到底再回傳」），回傳值存進 `data[name]` |
| `expect` | 步驟中途核對條件（條件種類同下方「完成條件」） |
| `screenshot` | 存一張截圖到 `evidence/` |

### 擷取（extract）

- 有 `list`：對每個符合的元素依 `fields` 取值，組成陣列存到 `data[name]`；`limit` 限制筆數。
- 沒有 `list`：`fields` 直接在整頁找第一個符合的元素，組成單一物件存到 `data[name]`。
- 每個 field 可以是 `{ css, attr? }`：沒給 `attr` 取文字，給了（例如 `"href"`）取屬性值
  並轉成絕對網址。
- `required` 列出的欄位若空白，那一筆不收，並記進 `rows_skipped[name]`。

### 完成條件（expect）

陣列，全部成立才算 `done`：`url_includes`、`text`、`not_text`、`selector`、
`min_rows: { 名稱: 數量 }`、`field_equals: { path, value }`。任何一條不成立 → `needs_help`。

### `mutates` 與 confirm

會改變外部狀態的流程（按讚、留言、發文、送出表單……）要標 `"mutates": true`。執行這種流程
時若沒帶 `confirm: true`，`run_recipe` 不會真的動手，只回 `needs_confirm` 並附上
`will_do`（流程描述＋代入後的參數），等使用者確認。

### 回傳格式

`run_recipe`、`dry_run` 回傳同一種格式：

```json
{
  "status": "done | needs_help | needs_confirm",
  "recipe": "xxx",
  "profile": "yyy",
  "data": { "...": "..." },
  "rows_skipped": { "...": 0 },
  "failed_step": { "index": 3, "step": { "...": "..." }, "reason": "..." },
  "evidence": "/path/to/evidence/xxxx.png",
  "final_url": "...",
  "steps_ms": [120, 3400],
  "total_ms": 5230
}
```

`needs_help` 一定附截圖與用中文寫清楚的 `failed_step.reason`；`done` 時也會存一張結尾截圖。

## MCP 工具清單

| 工具 | 參數 | 作用 |
|---|---|---|
| `find_recipe` | `query` | 用名稱/描述/site 關鍵字搜尋已存的流程 |
| `list_recipes` | — | 列出所有流程摘要 |
| `get_recipe` | `name` | 取得某個流程的完整 JSON |
| `run_recipe` | `name`, `params`, `profile?`, `confirm?`, `headless?`, `keep_open?` | 執行已存檔的流程 |
| `dry_run` | `recipe`（完整草稿物件）, `params`, `profile?`, `confirm?`, `keep_open?` | 不存檔，直接試跑一份流程草稿 |
| `save_recipe` | `recipe`, `overwrite?` | 驗證格式後存檔 |
| `delete_recipe` | `name` | 刪除流程 |
| `inspect_page` | `profile`, `url?`, `tab?` | 探索頁面：可見互動元素（含建議 target）、重複結構候選、頁面文字前 4000 字 |
| `start_recording` | `profile`, `url` | 開一個分頁讓人手動操作，開始錄製 click/輸入/選單/按鍵/換頁 |
| `stop_recording` | `profile` | 停止錄製，回傳可以再加工的草稿 steps |
| `open_profile` | `profile`, `url?` | 開一個有畫面的分頁，方便手動登入 |
| `close_profile` | `profile` | 存好登入並關掉這個 profile 的 Chrome |
| `list_profiles` | — | 列出所有 profile 與是否有 Chrome 在跑 |
| `status` | — | 伺服器版本、流程數量、各 profile 狀態 |

建議流程（工具描述裡也寫了）：先 `find_recipe` 看有沒有現成的；沒有就用 `inspect_page`
摸清楚頁面結構，寫一份草稿用 `dry_run` 反覆試到成功，再 `save_recipe` 存起來；或者請人
用 `start_recording` 示範一次，再把草稿參數化、`dry_run` 驗證、`save_recipe`。

## CLI（不經 MCP，手動測試用）

```bash
node cli.mjs run <流程名稱> key=value ... [--confirm] [--headless] [--keep-open]
node cli.mjs list
node cli.mjs open <profile> [url]
node cli.mjs close <profile>
node cli.mjs logins
```

## 原始碼與自己加的東西分開放

- 根目錄的 `shulu.mjs`、`cli.mjs`、`lib/`、`recipes/`、`test/`、`README.md`、`SPEC.md` 是熟路原始碼。
- `custom/` 放使用者後來自己加的流程（`custom/recipes/`，引擎會一起讀）、腳本與資料，不進 git；`recipes/` 只有範例進 git。
- `profiles/`（登入 cookie）與 `evidence/`（執行截圖）不進 git。

## 安全與限制

- 不代填密碼、不碰付款/下單、不解驗證碼：偵測到頁面文字含「验证」「驗證」「captcha」
  「滑块」「滑塊」就直接 `needs_help`，並保留分頁讓人處理。
- `mutates: true` 的流程沒 `confirm: true` 不會真的執行。
- `profiles/` 底下存的是登入 cookie，資料夾權限鎖 `700`。
- `evidence/` 底下自動只保留最新 200 張截圖，舊的會被清掉。
- 不做自動修復、不快取答案、不呼叫任何 LLM——流程壞了就回 `needs_help`，由人（或
  Claude 用 `inspect_page`）修好流程再重新 `save_recipe`。

## 檔案結構

```
shulu.mjs              MCP 伺服器入口
cli.mjs                命令列介面
lib/browser.mjs        啟動/連線 Chrome、CDP 連線封裝、分頁管理
lib/keeper.mjs         看管 Chrome：開、存登入、用完就關、清快取
lib/logins.mjs         列出這台有哪些登入
lib/runner.mjs         執行步驟、目標定位、核對、擷取
lib/recorder.mjs       錄製手動操作
lib/recipes.mjs        流程讀寫、搜尋、參數代入、格式驗證
recipes/               範例流程 JSON
custom/                使用者自己加的流程、腳本、資料
profiles/<profile>/    每個 profile 一個獨立的 Chrome user-data-dir（權限 700）
evidence/              執行留下的截圖證據
test/selftest.mjs      不開瀏覽器的自測腳本
```


## 授權

[MIT](LICENSE)：可以使用、修改、商用，保留版權聲明即可。
