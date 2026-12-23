// lib/logins.mjs —— 這台有哪些登入可以複用。直接讀 Chrome 存檔，不開瀏覽器；只看有沒有、何時到期，不讀內容。
// 只能看出「存檔裡還有登入」；網站那邊提早登出的看不出來，要用之前以實際開頁為準。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { listProfileNames, profileDir } from "./browser.mjs";

// 網站 → 登入用的 cookie（網域結尾, 名稱）
const SITES = {
  Google: [".google.com", "SID"], Threads: [".threads.com", "sessionid"], Instagram: [".instagram.com", "sessionid"],
  TikTok: [".tiktok.com", "sessionid"], X: [".x.com", "auth_token"], Apple: [".apple.com", "myacinfo"],
  Cloudflare: ["dash.cloudflare.com", "vses2"], 小紅書: [".rednote.com", "web_session"],
};

export function listLogins() {
  return listProfileNames().map((profile) => {
    const user = path.join(profileDir(profile), "Default");
    const out = { profile, google: [], sites: {}, other: [], last_used: null };
    try { out.google = (JSON.parse(fs.readFileSync(path.join(user, "Preferences"), "utf8")).account_info || []).map((a) => a.email); } catch { /* 沒有就空白 */ }
    const file = [path.join(user, "Cookies"), path.join(user, "Network", "Cookies")].find((f) => fs.existsSync(f));
    if (!file) return out;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shulu-"));
    try {
      fs.copyFileSync(file, path.join(tmp, "c"));
      if (fs.existsSync(file + "-journal")) fs.copyFileSync(file + "-journal", path.join(tmp, "c-journal"));
      const db = new DatabaseSync(path.join(tmp, "c"));
      const rows = db.prepare("select host_key h, name n, cast(expires_utc/1000000-11644473600 as integer) e, cast(last_access_utc/1000000-11644473600 as integer) a from cookies").all();
      db.close();
      const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
      for (const [site, [host, name]] of Object.entries(SITES)) {
        const c = rows.find((r) => r.n === name && r.h === host);
        if (c) out.sites[site] = c.e <= 0 ? "短期登入，可能已過期" : c.e * 1000 < Date.now() ? "已過期" : `存到 ${day(c.e)}`;
      }
      const last = Math.max(0, ...rows.map((r) => r.a));
      if (last > 0) out.last_used = day(last);
      out.other = [...new Set(rows.map((r) => r.h.replace(/^\./, "").split(".").slice(-2).join(".")))].slice(0, 12);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    return out;
  });
}
