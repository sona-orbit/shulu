# Shulu (熟路)

[![Shulu](docs/assets/og.jpg)](https://sonaorbit.app/shulu/)

A browser automation engine for AI agents: work out a web task once, save it as a JSON recipe, then replay it in one call.

**Introduction: https://sonaorbit.app/shulu/** ([繁體中文](https://sonaorbit.app/shulu/zh-Hant/))

- **No dependencies.** Node.js built-ins only, nothing to `npm install`. The whole engine is about 117 KB of code.
- **Uses your installed Google Chrome** over the DevTools Protocol. No bundled browser to download.
- **MCP server over stdio**, for Claude Code, Codex and other MCP clients. There is also a plain CLI.
- **One profile per login.** Each profile is its own Chrome data folder, separate from your everyday Chrome.
- **Closes after use.** A keeper process saves the login, quits Chrome and clears rebuildable caches when nobody is using it.

## Requirements

macOS or Linux, Node.js 22.13+, and Google Chrome (or Chromium on Linux). Set `SHULU_CHROME` to use another path. Restoring session-only cookies uses the macOS Keychain, so that part is macOS only.

## Quick start

```bash
git clone https://github.com/sona-orbit/shulu.git && cd shulu
node test/selftest.mjs
node cli.mjs run example-wikipedia-search keyword=貓 --headless
```

Add it to Claude Code:

```bash
claude mcp add -s user shulu -- node "$PWD/shulu.mjs"
```

## Sign in once

```bash
node cli.mjs open my-site https://example.com/login   # opens a window; you type the password
node cli.mjs close my-site                            # saves the login and quits Chrome
```

Recipes with `"profile": "my-site"` then reuse that login.

## Teach your agent to use it

Paste [docs/prompt.en.md](docs/prompt.en.md) (or the Traditional Chinese [docs/prompt.md](docs/prompt.md)) into your agent's instruction file (`CLAUDE.md`, `AGENTS.md`). It covers when to use Shulu, the recipe format, logins and confirmation rules.

## Example recipes

| Recipe | What it shows |
|---|---|
| `example-wikipedia-search` | A search with a parameter, extracting one record |
| `example-hacker-news-top` | Extracting a list and requiring 10 rows |
| `example-form-submit` | A form that is only submitted with `--confirm` |

## Limits by design

- Never fills password fields, never solves captchas. It stops and returns `needs_help` with a screenshot.
- Recipes marked `"mutates": true` do nothing without `confirm: true`.
- No LLM calls and no self-repair. When a site changes, the recipe reports which step failed.
- Logins stay in `profiles/` on your machine and are git-ignored.

Tool messages and the full reference are in Traditional Chinese: [README.zh-Hant.md](README.zh-Hant.md), [SPEC.md](SPEC.md).

## License

[MIT](LICENSE)
