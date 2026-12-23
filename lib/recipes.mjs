// lib/recipes.mjs —— 流程（recipe）的讀寫、搜尋、參數代入、格式驗證。
//
// 一個流程是一個存在 recipes/<name>.json 的 JSON 檔，描述「怎麼在某個網站上
// 完成某件事」。這個模組只處理「資料」本身：不碰瀏覽器，也不執行步驟
// （執行交給 lib/runner.mjs）。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---- 路徑設定 -------------------------------------------------------------

// 這個檔案在 lib/ 底下，所以專案根目錄是上一層。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.dirname(__dirname);
export const RECIPES_DIR = path.join(ROOT_DIR, "recipes");
// custom/recipes/：使用者自己加的流程（和原始碼分開放，換電腦時一眼看出哪些是後來加的）
export const CUSTOM_DIR = path.join(ROOT_DIR, "custom", "recipes");

function ensureRecipesDir() {
  fs.mkdirSync(RECIPES_DIR, { recursive: true });
}

// 流程名稱只允許英數字、連字號、底線，避免路徑穿越或奇怪字元造成檔名問題。
const NAME_RE = /^[a-zA-Z0-9_-]+$/;

function recipePath(name) {
  return path.join(RECIPES_DIR, `${name}.json`);
}

// ---- 格式驗證 ---------------------------------------------------------

// 規格允許的步驟動作鍵（第一個出現在步驟物件裡的動作鍵決定這一步的種類）。
export const STEP_ACTIONS = [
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

// 步驟物件裡，除了動作鍵之外還允許出現的中繼鍵。
const STEP_META_KEYS = new Set(["timeout", "optional", "note"]);

// expect 陣列裡允許的核對條件鍵。
const EXPECT_KEYS = [
  "url_includes",
  "text",
  "selector",
  "not_text",
  "min_rows",
  "field_equals",
];

/**
 * 判斷某個值是不是一般物件（不是陣列、不是 null）。
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 找出一個步驟物件裡，第一個出現在 STEP_ACTIONS 清單中的鍵，
 * 用它判定這個步驟的種類。物件鍵的順序以 JSON 原始寫法為準
 * （JS 的物件會保留插入順序）。
 */
function detectStepAction(step) {
  for (const key of Object.keys(step)) {
    if (STEP_ACTIONS.includes(key)) return key;
  }
  return null;
}

/**
 * 驗證一個流程物件的格式是否合法。
 * 回傳 { valid, errors } ，errors 是中文說明字串陣列。
 * 不會丟例外，方便呼叫端統一處理錯誤訊息。
 */
export function validateRecipe(recipe) {
  const errors = [];

  if (!isPlainObject(recipe)) {
    return { valid: false, errors: ["流程必須是一個 JSON 物件"] };
  }

  if (typeof recipe.name !== "string" || recipe.name.trim() === "") {
    errors.push("缺少必填欄位 name（流程名稱）");
  } else if (!NAME_RE.test(recipe.name)) {
    errors.push("name 只能用英數字、連字號、底線");
  }

  if (recipe.description !== undefined && typeof recipe.description !== "string") {
    errors.push("description 必須是字串");
  }

  if (recipe.site !== undefined && typeof recipe.site !== "string") {
    errors.push("site 必須是字串");
  }

  if (recipe.profile !== undefined && typeof recipe.profile !== "string") {
    errors.push("profile 必須是字串");
  }

  if (recipe.mutates !== undefined && typeof recipe.mutates !== "boolean") {
    errors.push("mutates 必須是布林值 true/false");
  }

  // params：物件，每個 key 對應 { description?, required?, default? }
  if (recipe.params !== undefined) {
    if (!isPlainObject(recipe.params)) {
      errors.push("params 必須是物件");
    } else {
      for (const [pname, pdef] of Object.entries(recipe.params)) {
        if (!isPlainObject(pdef)) {
          errors.push(`params.${pname} 必須是物件`);
          continue;
        }
        if (pdef.required !== undefined && typeof pdef.required !== "boolean") {
          errors.push(`params.${pname}.required 必須是布林值`);
        }
        if (pdef.description !== undefined && typeof pdef.description !== "string") {
          errors.push(`params.${pname}.description 必須是字串`);
        }
      }
    }
  }

  // steps：必填，非空陣列，每個元素是物件，且恰好能辨識出一個動作鍵。
  if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) {
    errors.push("steps 必須是非空陣列");
  } else {
    recipe.steps.forEach((step, idx) => {
      if (!isPlainObject(step)) {
        errors.push(`steps[${idx}] 必須是物件`);
        return;
      }
      const action = detectStepAction(step);
      if (!action) {
        errors.push(
          `steps[${idx}] 找不到合法的動作鍵（需要是其中之一：${STEP_ACTIONS.join(", ")}）`
        );
        return;
      }
      for (const key of Object.keys(step)) {
        if (key === action) continue;
        if (STEP_META_KEYS.has(key)) continue;
        errors.push(`steps[${idx}] 有未知的鍵「${key}」`);
      }
      if (step.timeout !== undefined && typeof step.timeout !== "number") {
        errors.push(`steps[${idx}].timeout 必須是數字（毫秒）`);
      }
      if (step.optional !== undefined && typeof step.optional !== "boolean") {
        errors.push(`steps[${idx}].optional 必須是布林值`);
      }
    });
  }

  // expect：選填陣列，每個元素是物件，且至少含一個合法核對條件鍵。
  if (recipe.expect !== undefined) {
    if (!Array.isArray(recipe.expect)) {
      errors.push("expect 必須是陣列");
    } else {
      recipe.expect.forEach((cond, idx) => {
        if (!isPlainObject(cond)) {
          errors.push(`expect[${idx}] 必須是物件`);
          return;
        }
        const hasKnownKey = Object.keys(cond).some((k) => EXPECT_KEYS.includes(k));
        if (!hasKnownKey) {
          errors.push(
            `expect[${idx}] 沒有合法的核對條件（需要是其中之一：${EXPECT_KEYS.join(", ")}）`
          );
        }
      });
    }
  }

  return { valid: errors.length === 0, errors };
}

// ---- 讀寫 -------------------------------------------------------------

/**
 * 依名稱讀取流程，不存在回傳 null。
 */
export function loadRecipe(name) {
  ensureRecipesDir();
  let file = recipePath(name);
  // 找不到就到 custom/recipes/ 找；同名時以 recipes/ 底下的為準
  if (!fs.existsSync(file)) file = path.join(CUSTOM_DIR, path.basename(file));
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8");
  return JSON.parse(raw);
}

/**
 * 列出所有流程名稱（不含 .json 副檔名），依字母排序。
 */
export function listRecipeNames() {
  ensureRecipesDir();
  const names = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5));
  return [...new Set([...names(RECIPES_DIR), ...names(CUSTOM_DIR)])].sort();
}

/**
 * 列出所有流程的摘要（name、description、site、profile、mutates、params）。
 * 讀取失敗（JSON 壞掉）的檔案會略過，並記在 errors 裡。
 */
export function listRecipes() {
  const names = listRecipeNames();
  const recipes = [];
  const errors = [];
  for (const name of names) {
    try {
      const recipe = loadRecipe(name);
      recipes.push(summarize(recipe));
    } catch (err) {
      errors.push({ name, error: String(err && err.message ? err.message : err) });
    }
  }
  return { recipes, errors };
}

function summarize(recipe) {
  return {
    name: recipe.name,
    description: recipe.description || "",
    site: recipe.site || "",
    profile: recipe.profile || "default",
    mutates: recipe.mutates === true,
    params: recipe.params || {},
  };
}

/**
 * 用關鍵字搜尋流程：比對 name、description、site 是否包含關鍵字（不分大小寫）。
 * query 為空字串時回傳全部。
 */
export function findRecipes(query) {
  const { recipes, errors } = listRecipes();
  const q = (query || "").trim().toLowerCase();
  if (q === "") return { recipes, errors };
  // 用空白拆成多個關鍵字，命中越多排越前面；一個都沒命中的不回傳。
  const terms = q.split(/\s+/).filter(Boolean);
  const matched = recipes
    .map((r) => {
      const hay = `${r.name} ${r.description} ${r.site}`.toLowerCase();
      return { r, score: terms.filter((t) => hay.includes(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.r);
  return { recipes: matched, errors };
}

/**
 * 儲存流程到檔案。先驗證格式，不合法就丟例外（err.errors 是錯誤陣列）。
 * 同名檔案已存在且 overwrite !== true 時拒絕（err.code = "exists"）。
 */
export function saveRecipe(recipe, overwrite = false) {
  const { valid, errors } = validateRecipe(recipe);
  if (!valid) {
    const err = new Error("流程格式不合法：" + errors.join("；"));
    err.errors = errors;
    throw err;
  }
  ensureRecipesDir();
  const file = recipePath(recipe.name);
  if (fs.existsSync(file) && overwrite !== true) {
    const err = new Error(`流程「${recipe.name}」已存在，需要 overwrite: true 才能覆蓋`);
    err.code = "exists";
    throw err;
  }
  fs.writeFileSync(file, JSON.stringify(recipe, null, 2) + "\n", "utf8");
  return file;
}

/**
 * 刪除流程，回傳是否真的刪到東西。
 */
export function deleteRecipe(name) {
  ensureRecipesDir();
  const file = recipePath(name);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

// ---- 參數代入 ---------------------------------------------------------

/**
 * 依流程宣告的 params 與呼叫端給的參數值，算出最終要代入的參數表。
 *
 * 規則（照 SPEC）：
 *   - 流程沒宣告的參數：忽略（不放進結果）。
 *   - 有給值：用給的值（轉成字串，因為代入目標都是字串）。
 *   - 沒給值但有 default：用 default。
 *   - 沒給值也沒 default，但 required === true：記進 missing。
 *
 * 回傳 { ok, values, missing }：
 *   ok === false 時 missing 是缺少的必填參數名稱陣列。
 */
export function resolveParams(recipe, given) {
  const declared = recipe.params || {};
  const givenSafe = given || {};
  const values = {};
  const missing = [];

  for (const [pname, pdef] of Object.entries(declared)) {
    const hasGiven =
      Object.prototype.hasOwnProperty.call(givenSafe, pname) &&
      givenSafe[pname] !== undefined &&
      givenSafe[pname] !== null;
    if (hasGiven) {
      values[pname] = String(givenSafe[pname]);
    } else if (pdef.default !== undefined) {
      values[pname] = String(pdef.default);
    } else if (pdef.required === true) {
      missing.push(pname);
    }
    // 其餘情況（沒給值、沒有 default、非必填）：不放進 values，
    // 代入時會被當成空字串處理（見 substituteString）。
  }

  return { ok: missing.length === 0, values, missing };
}

// 比對字串裡的 {name} 或 {name|url} 這種代入標記。
const PARAM_TOKEN_RE = /\{([a-zA-Z0-9_]+)(\|url)?\}/g;

/**
 * 把一個字串裡所有 {name} / {name|url} 標記換成參數值。
 * 找不到對應參數值時換成空字串（流程作者該把它宣告成 required）。
 */
export function substituteString(str, values) {
  return str.replace(PARAM_TOKEN_RE, (whole, pname, urlFlag) => {
    const val = Object.prototype.hasOwnProperty.call(values, pname) ? values[pname] : "";
    return urlFlag ? encodeURIComponent(val) : val;
  });
}

/**
 * 遞迴走過整個資料結構（物件/陣列/字串/其他），把所有字串值做參數代入。
 * 回傳新的結構，不改動原物件。
 */
function deepSubstitute(node, values) {
  if (typeof node === "string") {
    return substituteString(node, values);
  }
  if (Array.isArray(node)) {
    return node.map((item) => deepSubstitute(item, values));
  }
  if (isPlainObject(node)) {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = deepSubstitute(v, values);
    }
    return out;
  }
  return node;
}

/**
 * 把參數值代入整份流程的 steps 與 expect，回傳一份新的流程物件
 * （name/description/site/profile/mutates/params 保持原樣，不做代入）。
 */
export function applyParams(recipe, values) {
  return {
    ...recipe,
    steps: deepSubstitute(recipe.steps, values),
    expect: recipe.expect !== undefined ? deepSubstitute(recipe.expect, values) : undefined,
  };
}
