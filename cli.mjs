#!/usr/bin/env node
// cli.mjs —— 熟路（shulu）引擎的命令列介面。
//
// 給人在終端機手動操作用，不走 MCP 協定。常見用途：
//   node cli.mjs run <流程名稱> key=value ...   —— 執行一份流程
//   node cli.mjs list                            —— 列出所有流程
//   node cli.mjs open <profile> [url]             —— 開一個有頭瀏覽器視窗
//                                                     （方便手動登入、建立 profile）

import process from "node:process";

import * as recipesLib from "./lib/recipes.mjs";
import * as runner from "./lib/runner.mjs";
import * as browser from "./lib/browser.mjs";

function usage() {
  console.error(`用法：
  node cli.mjs run <流程名稱> [key=value ...] [--confirm] [--headless] [--keep-open]
  node cli.mjs list
  node cli.mjs open <profile> [url]     開視窗給人登入
  node cli.mjs close <profile>          用完就關（先存登入）；run 跑完會自己關
  node cli.mjs logins                   這台有哪些登入可以複用（不開瀏覽器）
  node cli.mjs sweep                    替沒人看管的熟路 Chrome 補上看管，閒置 10 分鐘就關
`);
}

// 把 run 子命令剩下的 argv 解析成 { params, flags }。
// key=value 形式的參數進 params；--confirm / --headless / --keep-open 這幾個固定旗標進 flags。
function parseRunArgs(argv) {
  const params = {};
  const flags = { confirm: false, headless: undefined, keepOpen: false }; // headless 未指定時交給 SHULU_HEADLESS 決定
  for (const arg of argv) {
    if (arg === "--confirm") {
      flags.confirm = true;
    } else if (arg === "--headless") {
      flags.headless = true;
    } else if (arg === "--keep-open") {
      flags.keepOpen = true;
    } else {
      const eq = arg.indexOf("=");
      if (eq === -1) {
        console.error(`忽略無法辨識的參數：${arg}`);
        continue;
      }
      const key = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      params[key] = value;
    }
  }
  return { params, flags };
}

async function cmdRun(argv) {
  const [name, ...rest] = argv;
  if (!name) {
    usage();
    process.exit(1);
  }
  const { params, flags } = parseRunArgs(rest);

  let recipe;
  try {
    recipe = recipesLib.loadRecipe(name);
  } catch (err) {
    console.error(`讀不到流程「${name}」：${err.message}`);
    process.exit(1);
    return;
  }

  const result = await runner.executeRecipe(recipe, {
    params,
    confirm: flags.confirm,
    headless: flags.headless,
    keepOpen: flags.keepOpen,
  });

  console.log(JSON.stringify(result, null, 2));
  process.exit(result.status === "done" ? 0 : 1);
}

function cmdList() {
  const { recipes, errors } = recipesLib.listRecipes();
  for (const r of recipes) {
    const mutateTag = r.mutates ? "[mutates]" : "";
    console.log(`- ${r.name} ${mutateTag}  ${r.description || ""}`.trimEnd());
  }
  if (errors.length > 0) {
    console.error("\n以下流程檔格式有問題：");
    for (const e of errors) {
      console.error(`  - ${e.file}: ${e.errors.join("；")}`);
    }
  }
}

async function cmdOpen(argv) {
  const [profile, url] = argv;
  if (!profile) {
    usage();
    process.exit(1);
  }
  await browser.openWindow(profile, url || "about:blank");
  console.log(`已經用 profile「${profile}」開了一個瀏覽器視窗，可以手動操作（例如登入）。做完請跑 node cli.mjs close ${profile}；30 分鐘沒動靜也會自己關。`);
}

async function cmdClose([profile]) {
  if (!profile) { usage(); process.exit(1); }
  const out = await browser.closeChrome(profile);
  console.log(JSON.stringify({ profile, ...out }));
  process.exit(out.ok ? 0 : 1);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "run":
      await cmdRun(rest);
      break;
    case "list":
      cmdList();
      break;
    case "open":
      await cmdOpen(rest);
      break;
    case "close":
      await cmdClose(rest);
      break;
    case "logins": {
      const { listLogins } = await import("./lib/logins.mjs");
      console.log(JSON.stringify(listLogins(), null, 1));
      break;
    }
    case "sweep":
      console.log(JSON.stringify({ adopted: browser.sweep() }));
      break;
    default:
      usage();
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error("執行時發生例外：", err.stack || err.message || err);
  process.exit(1);
});
