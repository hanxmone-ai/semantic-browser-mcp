# Semantic Browser MCP

**Token-efficient browser automation and Model Context Protocol (MCP) server for AI agents and automated QA.**

Instead of sending expensive full-page screenshots (`1,300+` tokens per turn) or megabytes of raw HTML to your LLM, `semantic-browser-mcp` distills any web page into a compact, deterministic **`@eN` accessibility/DOM snapshot** (`200–800` tokens) with section drill-down, table pagination, state diffs, persistent profiles, and direct macOS Chrome driving.

## Free vs Managed

This repo is the full, MIT-licensed engine. The paid options sell different things — not the same file at different prices.

| Option | What you get | Best for |
| --- | --- | --- |
| **This repo (free, MIT)** | Full source, self-hosted with `npx semantic-browser-mcp`. No account, no call limits. | Developers who can run Playwright/Chrome themselves. |
| **MCPize Pro ($9/mo)** | Managed hosted endpoint: no deployment, health checks, updates, 1,000 calls/month (50 free to try). | Teams that want zero ops. |
| **MCPmarket package (one-time)** | Packaged production workflow + 30 days of setup support + maintained notes. | Teams that want a supported package. |

If you only need the code, use this repo. If you do not want to run the infrastructure, use MCPize. If you need the packaged workflow and setup help, use the MCPmarket package.

## Key Capabilities

- **Compact `@eN` Semantic Snapshots**: Extracts interactive controls (`link`, `button`, `textbox`, `combobox`, `tab`, etc.), headings, sections (`@sec_X`), and tables (`@tbl_X`) with stable refs.
- **90%+ Token Reduction vs Screenshots**: Overview mode keeps context tiny; drill down into `@sec_X` or paginate tables on demand; use `--diff` to return only state changes.
- **Two Execution Modes**:
  1. **Managed Playwright Daemon**: Persistent isolated profiles (`~/.semantic-browser/profiles/`), multi-step actions, file upload, and visible-browser human-in-the-loop login (`browser_login`) for 2FA/verification gates.
  2. **Real Chrome Direct Mode (macOS)**: Drive your already-logged-in Chrome window via Apple Events (`browser_real` / `browser_real_run`) with batch multi-step execution (`act` + `includeState`) in one round trip.
- **MCP Server + CLI**: Works over `stdio` (Claude Desktop, Cursor, Codex, Antigravity) or localhost-only `streamable-http` (`127.0.0.1:8791` with auto-generated 600-mode Bearer token).

## Quick Start

```bash
npm install
npx playwright install chromium   # or use system Google Chrome channel

# Run MCP server over stdio
npx semantic-browser-mcp

# Or use CLI directly
node cli.js open https://example.com
node cli.js state
node cli.js click @e1
```

## MCP Client Configuration

```json
{
  "mcpServers": {
    "semantic-browser": {
      "command": "node",
      "args": ["/path/to/semantic-browser-mcp/bin/mcp.js"]
    }
  }
}
```

### Exposed MCP Tools

- **Managed Browser**: `browser_open`, `browser_state`, `browser_see`, `browser_click`, `browser_type`, `browser_press`, `browser_upload`, `browser_screenshot`, `browser_eval`, `browser_tabs`, `browser_status`, `browser_login`, `browser_login_status`, `browser_close`
- **Real Chrome Direct (macOS)**: `browser_real`, `browser_real_info`, `browser_real_tabs`, `browser_real_state`, `browser_real_run`

## Intended Use & Compliance

Built for **automated QA regression testing, developer workflow automation, and authorized data extraction** on systems and accounts you own or have permission to access. It intentionally does **not** include CAPTCHA/bot-challenge bypasses — when a human-verification gate appears, `browser_login` pauses cleanly for the user to complete verification manually.

## License

MIT — Copyright (c) 2026 Han Chew
