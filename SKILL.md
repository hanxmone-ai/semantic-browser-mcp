---
name: semantic-browser
description: Token-efficient browser automation and MCP workflow using compact @eN semantic DOM snapshots instead of expensive screenshots, supporting persistent profiles, section drill-downs, diffs, and real Chrome direct control for AI agents and web QA.
---

# Semantic Browser

## Core Principles

1. **Choose the right transport**:
   - Public static pages / HTTP APIs: prefer lightweight HTTP fetch first.
   - JS-rendered apps, authenticated dashboards, forms, file uploads, or E2E QA: use `semantic-browser` (CLI or MCP).
2. **Use `state` by default, not `screenshot`**:
   - Full-page screenshots consume ~1,300+ vision tokens and suffer from coordinate drift.
   - `@eN` semantic snapshots typically use only 200–800 tokens while exposing element roles, names, states, and stable `@eN` handles.
   - Call `screenshot` only when visual layout or canvas rendering truly matters (it returns a file path, never inline base64).
3. **Refresh `state` after any page transition**:
   - `@eN` references are re-indexed on each `state` call; after navigation, modal open, or form submit, always re-run `state` before reusing refs.
4. **Human-in-the-loop on verification gates**:
   - When `challenge` is reported, never retry headless in a loop or attempt to bypass bot checks. Switch to `browser_login` to open a visible browser window for manual completion.

## Standard Workflow (CLI & MCP)

```bash
# 1. Open target URL and fetch an overview snapshot
semantic-browser open https://example.com
semantic-browser state

# 2. Drill into a @sec_X section on long pages or diff only changes
semantic-browser state --mode section --section @sec_2
semantic-browser state --diff

# 3. Execute precise actions (click / type / upload)
semantic-browser click @e3
semantic-browser type @e2 "hello" --clear --submit
semantic-browser upload @e5 ./sample.pdf

# 4. Re-read state to verify post-action DOM changes
semantic-browser state
```

## MCP Batch Fast Path (Real Chrome Direct)

When the target site is already signed in inside your daily Chrome (macOS requires enabling `Chrome menu -> View -> Developer -> Allow JavaScript from Apple Events` once), batch reads and actions in a single `browser_real_run` call:

```json
{
  "steps": [
    { "op": "state" },
    {
      "op": "act",
      "includeState": true,
      "actions": [
        { "op": "click", "ref": "@e3" },
        { "op": "type", "ref": "@e5", "text": "test", "clear": true }
      ]
    }
  ]
}
```

## Compliance & Security Boundaries

- Intended strictly for authorized QA testing, personal productivity workflows, and compliant web automation. Never bypass access controls or solve CAPTCHAs automatically.
- Persistent browser profile directories (default `~/.semantic-browser/profiles/`, mode `700`) hold session state; never commit or share them.
