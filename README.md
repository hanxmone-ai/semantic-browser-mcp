# Semantic Browser MCP

[![Semantic Browser MCP MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/hanxmone-ai/semantic-browser-mcp/badges/score.svg)](https://glama.ai/mcp/servers/hanxmone-ai/semantic-browser-mcp)

**Token-efficient browser automation and Model Context Protocol (MCP) server for AI agents and automated QA.**

Instead of sending expensive full-page screenshots (`1,300+` tokens per turn) or megabytes of raw HTML to your LLM, `semantic-browser-mcp` distills any web page into a compact, deterministic **`@eN` accessibility/DOM snapshot** (`200–800` tokens) with section drill-down, table pagination, state diffs, persistent profiles, and direct macOS Chrome driving.

**Demo (3 min):** [A screenshot costs 1,728 tokens. A snapshot costs 160.](https://youtu.be/WgeEUFlU6b4) — live 5-step form flow, 129k-char API docs drill-down, and human-in-the-loop 2FA handoff.

## Free vs Managed

This repo is the full, MIT-licensed engine. Every paid option sells a different packaging or runtime — not the same file at different prices.

| Option | What you get | Best for |
| --- | --- | --- |
| **This repo (free, MIT)** | Full source, self-hosted with `npx semantic-browser-mcp`. No account, no call limits. | Developers running Playwright/Chrome themselves. |
| **[MCPize Pro ($9/mo)](https://mcpize.com/mcp/semantic-browser)** | Managed hosted MCP endpoint: zero deployment, health checks, auto-updates, 1,000 calls/month (50 free/mo). | Teams that want hosted zero-ops MCP access. |
| **[Apify Actor ($10 / 1k results)](https://apify.com/hanxmone/semantic-web-snapshot)** | Pay-per-event cloud snapshot batch API (`semantic-web-snapshot`), no subscription. | Batch URL crawling and extraction pipelines. |
| **Agensi Skill ($19 one-time)** | Zero-dependency pure-Python stdlib HTML-to-`@eN` distiller `SKILL.md` bundle (no Node or Playwright needed). | Agent sandboxes needing a lightweight single-script distiller. |
| **[MCPmarket Pro ($29 one-time)](https://mcpmarket.com/tools/skills/mp-semantic-browser-pro-511732c2)** | Hardened Docker/HTTP production playbook, 2FA/macOS Chrome guardrails, E2E `--diff` QA recipes + 30 days of setup support (`hanxmone@gmail.com`). | Teams deploying into production CI/containers with support. |
| **[Direct Checkout ($29 one-time)](https://buy.polar.sh/polar_cl_bxe8XEMWfytZ78kO5AjZxVgWE1IjZoiPunEDa2U4S7n)** | Same Pro production playbook v0.0.3 + 30-day support (`support@byteautoai.site`), instant download via [Byte Auto LLC](https://byteautoai.site/). | Direct purchase with VAT/sales-tax invoice via Polar. |

If you want full DIY control, use this repo. If you want zero-ops hosted MCP, use MCPize. If you run batch URL jobs without a subscription, use Apify. If your agent sandbox only has Python stdlib, use the Agensi skill. If you want production Docker/HTTP/QA playbooks with setup support, use MCPmarket Pro.

**Need a custom browser-agent pipeline, 2FA handoff, or n8n/Playwright Docker hardening?**
I take fixed-scope, async engineering engagements ($300–$1,500, written spec + recorded demo). Email `support@byteautoai.site` with your target workflow and error logs.

**Live n8n Example:** [Extract Dynamic Web Pages to JSON for n8n & AI Workflows](https://apify.com/hanxmone/semantic-web-snapshot/examples/n8n-dynamic-page-to-json) · [Home Services AI Front-Desk n8n Kit ($59)](https://buy.polar.sh/polar_cl_HychNHd9sLVeQCtGeTwZs89jfx404OJ75YSKG03EqiX)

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
