#!/usr/bin/env node
/**
 * lib/mcp.js —— Semantic Browser MCP server（MCP 接入层，维护者：mcp-integrator）
 *
 * 传输：
 *   - stdio（默认）：Claude Desktop / ChatGPT desktop（Codex 宿主）/ Codex CLI / Cursor 等
 *       `semantic-browser-mcp`
 *   - streamable HTTP：`browser-mcp --http [--port 8791]`
 *       仅绑定 127.0.0.1；Bearer token 从 <state>/run/http-token 读（缺省自动生成 32 bytes hex，
 *       文件权限 600）；无 token / 错 token 一律 401。
 *
 * 工具：browser_open / browser_state / browser_see / browser_click / browser_type / browser_press /
 *       browser_upload / browser_screenshot / browser_eval / browser_tabs / browser_status /
 *       browser_login / browser_login_status / browser_close / browser_real
 *
 * 真实 Chrome 直连（browser_real，2026-11-06 新增）：
 *   当目标站点已经在用户「日常 Chrome」里登录时，用 browser_real 直接操作那个
 *   已登录的浏览器（AppleScript + 注入 JS），无需复制 profile / 无需重新登录 / 不会触发 Google
 *   "不安全" 拦截。action 覆盖 info/tabs/focus/open/close-tab/state/click/type/press/upload/
 *   screenshot/eval；`browser_real_run` 可一次调用批量执行多步（最快路径）；
 *   不需要 daemon（本进程内直接调 lib/real-chrome.js）。
 *   一次性前提（用户手动开过一次即可长期生效）：Chrome 菜单 View → Developer →
 *   Allow JavaScript from Apple Events。未开启时该工具返回 JS_DISABLED 并附开启指引。
 * 实现：全部映射 daemon RPC（lib/client.js → ~/.semantic-browser/run/browser.sock），本文件不碰 Playwright。
 *
 * 人工登录（human-in-the-loop，带人机校验的站点）：
 *   - browser_login {url, waitLoginSec?} → rpc('login') 打开**可见** Chrome；waitLoginSec>0 时每 2s
 *     调 rpc('login-status') 轮询直到 loggedIn===true 或超时。只轮询状态，绝不自动重试 login。
 *   - browser_login_status {url?} → rpc('login-status')，报告登录态 / challenge / 命中依据。
 *   - open/state 结果里的 challenge 字段 → 输出最开头加 ⚠️ CHALLENGE 显眼提示（引导人工完成，
 *     不要 headless 反复重试；本文件不实现任何验证码绕过逻辑）。
 *
 * 输出约定（token 效率）：
 *   - 成功：紧凑纯文本（绝不是一个 JSON 大对象）
 *   - 失败：isError:true + 首行 `ERROR <CODE>: <message>`（CODE 透传 daemon 错误码）
 *   - screenshot：只回文件路径与尺寸，不回 base64
 *
 * 安全：
 *   - 不向 stdout 写任何日志（stdio 传输下 stdout 是协议通道）；日志只走 stderr
 *   - 不打印 token / cookie / 输入框内容
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const { rpc, health, RpcError, sleep } = require('./client');
const { loadConfig } = require('./config');

/** 真实 Chrome 直连模块（测试可用 SEMANTIC_BROWSER_MCP_REAL_CHROME_MODULE 指向 mock，绝对或相对本目录） */
let _realChromeModule = null;
function realChrome() {
  if (_realChromeModule) return _realChromeModule;
  const override = process.env.SEMANTIC_BROWSER_MCP_REAL_CHROME_MODULE;
  const spec = override
    ? (path.isAbsolute(override) ? override : path.resolve(__dirname, override))
    : './real-chrome';
  _realChromeModule = require(spec);
  return _realChromeModule;
}

/** 统一 real-Chrome 状态文本（browser_real_info 与 browser_real(action=info) 共用） */
function fmtRealInfo(info) {
  const c = info.chrome;
  const jsTxt = c.jsEnabled === true ? 'enabled' : c.jsEnabled === false ? 'disabled' : 'unknown (no window)';
  const lines = [
    `Chrome: ${c.version} | instances=${c.instances} | userInstances=${c.userInstances ?? '?'} | automationInstances=${c.automationInstances ?? 0} | windows=${c.windows} | appleEventsJS=${jsTxt}`,
    c.active && c.active.url ? `active tab: ${c.active.title} — ${c.active.url}` : 'active tab: (none)',
    ...(info.warnings || []),
    c.jsEnabled === true ? '' : 'TO ENABLE: click the Chrome window, then menu bar View > Developer > Allow JavaScript from Apple Events',
  ].filter(Boolean);
  return lines.join('\n');
}

/** RealChromeError → isError 文本（结构化：code/category/recoverable/nextAction + 提示） */
function realChromeErrorResult(err) {
  const code = (err && err.code) || 'INTERNAL';
  const msg = (err && err.message) || String(err);
  const meta = [
    err && err.category ? `category=${err.category}` : null,
    err && err.recoverable !== undefined ? `recoverable=${err.recoverable}` : null,
    err && err.nextAction ? `nextAction=${err.nextAction}` : null,
  ].filter(Boolean).join(' ');
  const detail = [meta, err && err.hint ? `hint: ${err.hint}` : null].filter(Boolean).join('\n');
  return errText(code, msg, detail || undefined);
}

const NAME = 'semantic-browser';
const VERSION = '0.1.0';

/** 所有工具描述都必须带上的操作纪律（ARCHITECTURE §8） */
const WORKFLOW_NOTE =
  'Workflow rules: call browser_state FIRST to get the current @eN refs and only then act on them; ' +
  'refs are renumbered by every browser_state call, so refs from earlier turns become invalid — ' +
  're-run browser_state after any navigation, click that changes the page, or form submission. ' +
  'Prefer browser_state over browser_screenshot: the text snapshot is far cheaper in tokens; ' +
  'use screenshots only when layout/visuals actually matter. For very large pages use browser_see ' +
  '(goal-driven compressed summary by the local model) instead of a full state/screenshot to save tokens.';

const SERVER_INSTRUCTIONS =
  'Semantic Browser controls a real Chrome browser (persistent login profiles) on the user\'s Mac ' +
  'through a local daemon. Typical loop: browser_open(url) → browser_state() for @eN refs → ' +
  'browser_click/browser_type/browser_press/browser_upload with those refs → browser_state() again ' +
  'to see the new page. Refs are only valid until the next browser_state call and are renumbered. ' +
  'Text snapshots (browser_state) are the token-efficient default; browser_screenshot only returns a ' +
  'file path and should be used sparingly. browser_see gives a compressed, goal-focused page summary ' +
  'for large pages. Every tool returns compact plain text; errors start with "ERROR <CODE>:". ' +
  'ANTI-BOT / HUMAN VERIFICATION: sensitive sites (PerimeterX, Cloudflare, DataDome) flag a ' +
  'headless browser and show a human-verification challenge (e.g. "It needs a human touch", ' +
  'PXCR10002539). Retrying headless does NOT help. Call browser_login(url) to open a VISIBLE Chrome ' +
  'window, ask the human to complete login/2FA/verification in that window, then call ' +
  'browser_login_status to confirm and continue with the normal tools — the session stays headed. ' +
  'Never loop retries and never attempt to auto-solve a CAPTCHA. ' +
  'REAL CHROME DIRECT MODE: if the target website is ALREADY LOGGED IN inside the user\'s normal ' +
  'Chrome (typical: authenticated web dashboards with an existing session), prefer browser_real instead of the managed ' +
  'profile tools. browser_real drives that already-logged-in Chrome directly: action="info" to check ' +
  'Chrome/JS availability, action="tabs" to list tabs, action="state" to read the page with @eN refs, ' +
  'then action="click"/"type"/"press"/"upload" with those refs. It needs no login, no profile copy and ' +
  'does not trigger Google sign-in restrictions. Chrome must be running and the user must have enabled ' +
  'View > Developer > Allow JavaScript from Apple Events once (if not, browser_real returns JS_DISABLED ' +
  'with instructions). If the user has not enabled it, fall back to browser_login (visible Chrome) and ' +
  'ask the human to finish login/verification in that window.';

/** 工具描述工厂：what + 统一操作纪律 */
function describe(what) {
  return `${what}\n\n${WORKFLOW_NOTE}`;
}

function safeJson(value, maxChars) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (_) {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  const cap = maxChars || 6000;
  return text.length > cap ? `${text.slice(0, cap)}… (truncated ${text.length - cap} chars)` : text;
}

function okText(text) {
  return { content: [{ type: 'text', text: String(text).replace(/\s+$/, '') + '\n' }] };
}

function errText(code, message, detail) {
  let text = `ERROR ${code || 'INTERNAL'}: ${message || 'unknown error'}`;
  if (detail !== undefined && detail !== null && detail !== '') {
    text += `\n${typeof detail === 'string' ? detail : safeJson(detail, 2000)}`;
  }
  return { isError: true, content: [{ type: 'text', text }] };
}

function rpcErrorResult(err) {
  if (err instanceof RpcError) return errText(err.code, err.message, err.detail);
  const code = err && err.code ? String(err.code) : 'INTERNAL';
  return errText(code, (err && err.message) || String(err));
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtSec(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const s = ms / 1000;
  return Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
}

// ---------------------------------------------------------------------------
// 人机验证（PerimeterX / Cloudflare / DataDome）/ 人工登录
// ---------------------------------------------------------------------------

/** 人工完成挑战的固定建议文案（browser_open/browser_state/browser_login 输出里必须出现） */
const CHALLENGE_SUGGESTION = 'Call browser_login for human verification instead of retrying headless in a loop';

/** challenge 对象/字符串 → 一行可读细节（vendor=… kind=… errcode=… matched=…） */
function challengeDetails(challenge) {
  if (!challenge) return '';
  if (typeof challenge === 'string') return challenge.trim();
  if (typeof challenge !== 'object') return String(challenge);
  const parts = [];
  for (const key of ['vendor', 'kind', 'errcode', 'errCode', 'code', 'url', 'title', 'reason', 'selector']) {
    const value = challenge[key];
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${key}=${String(value)}`);
  }
  if (Array.isArray(challenge.matched) && challenge.matched.length) {
    parts.push(`matched=${challenge.matched.map((m) => String(m)).join(',')}`);
  }
  if (Array.isArray(challenge.signals) && challenge.signals.length) {
    parts.push(`signals=${challenge.signals.map((s) => String(s)).join(',')}`);
  }
  if (!parts.length) {
    try {
      parts.push(JSON.stringify(challenge).slice(0, 400));
    } catch (_) {
      parts.push(String(challenge));
    }
  }
  return parts.join(' ');
}

/**
 * challenge → 显眼提示（用于输出**最开头**）。无 challenge 返回 ''（调用方保持原格式）。
 * 注意：这里只提示“人工完成 + 换 headed 窗口”，不包含任何自动绕过验证码的逻辑。
 */
function fmtChallengeBanner(challenge) {
  const details = challengeDetails(challenge);
  if (!details) return '';
  return (
    `⚠️ CHALLENGE human verification / anti-bot wall detected: ${details}. ${CHALLENGE_SUGGESTION}` +
    '（headless retries will NOT help — call browser_login to open a VISIBLE Chrome window and let the ' +
    'human finish the login/verification; never auto-solve the CAPTCHA）'
  );
}

/** login-status 结果 → 一行摘要（超时/当前状态用） */
function fmtLoginStatusBrief(status) {
  const s = status || {};
  const parts = [];
  if (s.url) parts.push(`url=${s.url}`);
  if (s.title !== undefined) parts.push(`title=${JSON.stringify(s.title)}`);
  parts.push(`loggedIn=${s.loggedIn === true ? 'true' : s.loggedIn === false ? 'false' : 'unknown'}`);
  parts.push(`challenge=${challengeDetails(s.challenge) || 'none'}`);
  if (Array.isArray(s.matched) && s.matched.length) parts.push(`matched=${s.matched.join(' | ')}`);
  return parts.join(' | ');
}

function isUnknownCommandError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const message = String(err.message || '');
  if (['UNKNOWN_CMD', 'UNKNOWN_COMMAND', 'BAD_CMD', 'NO_SUCH_COMMAND', 'NOT_IMPLEMENTED'].includes(code)) return true;
  return /unknown (?:cmd|command)|not implemented|未实现|未知命令|不支持.*命令/i.test(message);
}

// ---------------------------------------------------------------------------
// 结果格式化（紧凑文本）
// ---------------------------------------------------------------------------

function fmtOpened(r) {
  const lines = [];
  const banner = fmtChallengeBanner(r && r.challenge);
  // challenge 必须在文本开头（契约要求）；无 challenge 时保持原格式
  if (banner) lines.push(banner);
  lines.push(`opened: ${r.url || '(unknown url)'}`);
  if (r.title !== undefined) lines.push(`title: ${JSON.stringify(r.title)}`);
  lines.push(
    banner
      ? 'next: this page is an anti-bot challenge — call browser_login to open a headed window and let the ' +
          'human complete it; do not retry browser_open headless.'
      : 'next: call browser_state to get @eN refs.'
  );
  return okText(lines.join('\n'));
}

function fmtState(r) {
  const snapshot = typeof r.snapshot === 'string' ? r.snapshot : '';
  const stats = r.stats || {};
  const banner = fmtChallengeBanner(r && r.challenge);
  if (!snapshot) {
    const fallback = [];
    if (banner) fallback.push(banner, '');
    fallback.push('snapshot: (daemon returned no snapshot text)');
    if (r.url) fallback.push(`url: ${r.url}`);
    if (r.title !== undefined) fallback.push(`title: ${JSON.stringify(r.title)}`);
    if (Object.keys(stats).length) fallback.push(`stats: ${safeJson(stats, 1000)}`);
    return okText(fallback.join('\n'));
  }
  let text = banner ? `${banner}\n\n${snapshot}` : snapshot;
  if (stats.truncated) {
    text +=
      `\n[truncated] snapshot chars=${stats.chars} (~${stats.tokensEst} tokens), elements=${stats.elements}; ` +
      'page is larger — use browser_see for a compressed summary, or browser_state with a smaller maxChars.';
  }
  return okText(text);
}

/**
 * browser_login 输出：先给出「窗口已打开 + 请人工完成」引导；有 challenge 时最开头亮警告。
 * @param {object} login rpc('login') 结果
 * @param {null|{status:object,polls:number,elapsedMs:number,waitLoginSec:number,timedOut:boolean}} poll
 */
function fmtLogin(login, poll) {
  const r = login || {};
  const status = poll && poll.status ? poll.status : null;
  // 轮询过就用最新状态里的 challenge（可能已被人工完成而清掉），否则用 login 结果里的
  let challenge = r.challenge;
  if (status && Object.prototype.hasOwnProperty.call(status, 'challenge')) challenge = status.challenge;
  const banner = fmtChallengeBanner(challenge);
  const lines = [];
  if (banner) lines.push(banner, '');
  lines.push(`login window opened (headed): ${r.url || '(unknown url)'}`);
  if (r.title !== undefined && r.title !== '') lines.push(`title: ${JSON.stringify(r.title)}`);
  if (r.headed === false) {
    lines.push('warning: daemon reported headed=false — a visible Chrome window may not have opened; check the Mac screen.');
  }

  const succeeded = Boolean(poll && status && status.loggedIn === true);
  if (succeeded) {
    lines.push(
      `login detected: loggedIn=true (waited ${fmtSec(poll.elapsedMs)}, ${poll.polls} status check(s), ` +
        `waitLoginSec=${poll.waitLoginSec})`
    );
    lines.push('next: login detected — use browser_state to collect @eN refs, then continue with browser_click / browser_type.');
  } else if (poll) {
    lines.push(
      `login NOT detected after ${fmtSec(poll.elapsedMs)} (${poll.polls} status check(s), waitLoginSec=${poll.waitLoginSec}). ` +
        'The human may still be working in the visible window — this is a timeout, not a retry trigger.'
    );
    if (status) lines.push(`current status: ${fmtLoginStatusBrief(status)}`);
    lines.push(
      'next: the visible browser window remains open. Ask the human to complete login / verification (including 2FA), then call browser_login_status or browser_state. ' +
        'Never retry headless in a loop or auto-solve CAPTCHAs.'
    );
  } else {
    lines.push(
      'action required: ask the human to complete login / verification (including 2FA/SMS) in the opened Chrome window, ' +
        'then call browser_login_status to confirm.'
    );
    lines.push(
      'after login: this daemon session stays headed so subsequent browser_state / browser_click / browser_type calls reuse the authenticated session automatically.'
    );
  }

  if (!succeeded) {
    lines.push(
      'headless note: verification-gated sites (e.g. PerimeterX/Cloudflare/DataDome) challenge headless sessions. ' +
        'Never loop headless retries via browser_open and never auto-solve CAPTCHAs.'
    );
  }
  return okText(lines.join('\n'));
}

/** browser_login_status 输出：登录态 / challenge / 命中依据 / 下一步 */
function fmtLoginStatus(r) {
  const s = r || {};
  const banner = fmtChallengeBanner(s.challenge);
  const lines = [];
  if (banner) lines.push(banner, '');
  lines.push(`url: ${s.url || '(unknown)'}`);
  if (s.title !== undefined) lines.push(`title: ${JSON.stringify(s.title)}`);
  lines.push(`loggedIn: ${s.loggedIn === true ? 'true' : s.loggedIn === false ? 'false' : 'unknown'}`);
  lines.push(`challenge: ${challengeDetails(s.challenge) || 'none'}`);
  if (Array.isArray(s.matched) && s.matched.length) {
    lines.push('matched (detection evidence):');
    for (const item of s.matched) lines.push(`- ${typeof item === 'string' ? item : safeJson(item, 300)}`);
  }
  if (s.hint) lines.push(`hint: ${s.hint}`);
  if (s.loggedIn === true) {
    lines.push('next: logged in — call browser_state for @eN refs, then continue with browser_click / browser_type.');
  } else if (s.challenge) {
    lines.push('next: human verification detected — call browser_login to open a visible window for manual completion; do not retry headless.');
  } else if (s.loggedIn === false) {
    lines.push('next: not logged in — complete sign-in in the open visible window or call browser_login first.');
  } else {
    lines.push('next: unable to determine login status automatically — inspect the window or call browser_state.');
  }
  return okText(lines.join('\n'));
}

function fmtSee(r) {
  // 兼容两种形态：① daemon 已实现 see（distill 结果）；② 回退到 state 的 snapshot。
  if (r && typeof r.snapshot === 'string' && !r.summary && !r.page) {
    return okText(r.snapshot);
  }
  const lines = [];
  if (r.url) lines.push(`url: ${r.url}`);
  if (r.title !== undefined) lines.push(`title: ${JSON.stringify(r.title)}`);
  if (r.page) lines.push(`page: ${r.page}`);
  if (r.summary) lines.push(`summary: ${r.summary}`);
  if (Array.isArray(r.key_facts) && r.key_facts.length) {
    lines.push('key_facts:');
    for (const f of r.key_facts) lines.push(`- ${typeof f === 'string' ? f : safeJson(f, 500)}`);
  }
  if (Array.isArray(r.actions) && r.actions.length) {
    lines.push('actions:');
    for (const a of r.actions) {
      const ref = a && a.ref ? String(a.ref) : '?';
      const act = (a && a.do ? String(a.do) : 'do').trim();
      const label = a && a.label !== undefined ? JSON.stringify(a.label) : '';
      lines.push(`- ${ref} ${act} ${label}`.trim());
    }
  }
  if (Array.isArray(r.notes) && r.notes.length) {
    lines.push('notes:');
    for (const n of r.notes) lines.push(`- ${typeof n === 'string' ? n : safeJson(n, 500)}`);
  }
  if (r.meta) lines.push(`meta: ${safeJson(r.meta, 1000)}`);
  if (typeof r.snapshot === 'string') lines.push('snapshot:', r.snapshot);
  if (!lines.length) return okText(`see result: ${safeJson(r, 4000)}`);
  return okText(lines.join('\n'));
}

function fmtAction(verb, r, extra) {
  const parts = [`OK ${verb}${extra ? ` ${extra}` : ''}`];
  if (r && r.url) parts.push(`→ ${r.url}`);
  if (r && r.title !== undefined) parts.push(`title: ${JSON.stringify(r.title)}`);
  if (!r || (!r.url && r.title === undefined)) parts.push('(daemon returned no navigation info)');
  return okText(parts.join(' | '));
}

function fmtScreenshot(r) {
  const size = r.width && r.height ? `${r.width}x${r.height}` : '?x?';
  const bytes = r.bytes ? `, ${fmtBytes(r.bytes)}` : '';
  return okText(
    `screenshot saved: ${r.path}\nsize: ${size}${bytes}\n` +
      'note: only the file path is returned (no base64). Prefer browser_state for understanding the page.'
  );
}

function fmtEval(r) {
  const value = r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r;
  const rendered = typeof value === 'string' ? value : safeJson(value, 4000);
  return okText(`result: ${rendered}`);
}

function fmtTabs(r) {
  const tabs = Array.isArray(r.tabs) ? r.tabs : [];
  if (!tabs.length) return okText('tabs: (none)');
  const lines = tabs.map((t) => {
    const flags = [];
    if (t.active || t.index === r.active) flags.push('active');
    const suffix = flags.length ? ` [${flags.join(',')}]` : '';
    return `[${t.index}]${suffix} ${t.url || ''}${t.title !== undefined ? ` | ${JSON.stringify(t.title)}` : ''}`;
  });
  return okText(`tabs: ${tabs.length}\n${lines.join('\n')}`);
}

function fmtClosed(r) {
  if (r && r.closed) return okText('OK close: browser closed (daemon keeps running; next browser_open relaunches it).');
  return okText(`OK close: ${safeJson(r || {}, 500)}`);
}

// ---------------------------------------------------------------------------
// MCP server 构造
// ---------------------------------------------------------------------------

/**
 * @param {{profile?: string}} [options]
 * @returns {McpServer}
 */
function createMcpServer(options) {
  const opts = options || {};
  const profile = opts.profile || process.env.SEMANTIC_BROWSER_PROFILE || undefined;
  const rpcOpts = { profile };
  const DEFAULT_TIMEOUT_MS = 60000;
  const LOGIN_POLL_MS = 2000; // 契约：browser_login 每 2s 轮询一次 login-status
  const LOGIN_MAX_WAIT_SEC = 110; // 契约：waitLoginSec ∈ [0,110]

  function call(cmd, args, timeoutMs) {
    return rpc(cmd, args || {}, { ...rpcOpts, timeoutMs: timeoutMs || DEFAULT_TIMEOUT_MS });
  }

  const server = new McpServer({ name: NAME, version: VERSION }, { instructions: SERVER_INSTRUCTIONS });

  /** 统一包装：RpcError → isError 文本（错误码透传），不抛到 MCP 层 */
  function tool(handler) {
    return async (args) => {
      try {
        return await handler(args || {});
      } catch (err) {
        return rpcErrorResult(err);
      }
    };
  }

  // ---- browser_open --------------------------------------------------------
  server.registerTool(
    'browser_open',
    {
      title: 'Open URL',
      description: describe(
        'Open a URL in the managed real-Chrome browser (reuses the current tab when the page is already open) ' +
          'and return the final URL + title. The browser is launched lazily on first use and keeps its persistent ' +
          'login profile between calls. Use this before browser_state when starting a task on a new site. ' +
          'FOR ANTI-BOT / HUMAN-VERIFICATION SITES (PerimeterX, Cloudflare, DataDome) PREFER browser_login: ' +
          'a headless browser gets fingerprinted and this call will return an anti-bot challenge page instead of ' +
          'the real content (output then starts with "⚠️ CHALLENGE").'
      ),
      inputSchema: {
        url: z.string().describe('Absolute URL to open, e.g. "https://example.com".'),
        waitUntil: z
          .enum(['load', 'domcontentloaded', 'networkidle', 'commit'])
          .optional()
          .describe('Navigation completion event; default "load". Use "networkidle" for heavy SPA pages.'),
        timeoutMs: z.number().int().positive().optional().describe('Navigation timeout in ms (default 30000).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call(
        'open',
        { url: args.url, waitUntil: args.waitUntil, timeoutMs: args.timeoutMs },
        (args.timeoutMs || 30000) + 10000
      );
      return fmtOpened(result);
    })
  );

  // ---- browser_state -------------------------------------------------------
  server.registerTool(
    'browser_state',
    {
      title: 'Page snapshot (@eN refs)',
      description: describe(
        'Return a compact semantic snapshot of the current page: one line per interactive element with an @eN ref ' +
          '(links, buttons, inputs, selects, uploads...) plus the main readable text. THIS IS THE TOKEN-EFFICIENT ' +
          'WAY TO SEE A PAGE — always prefer it over screenshots. Element refs (@e1, @e2, ...) exist only for the ' +
          'snapshot that produced them; every new browser_state call renumbers them and invalidates old refs. ' +
          'If the output starts with "⚠️ CHALLENGE" the page is an anti-bot human-verification wall: STOP acting on ' +
          'the snapshot and use browser_login so the human can complete it in a visible window.'
      ),
      inputSchema: {
        maxChars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Snapshot character budget (default from config, usually 6000). Raise it only for very long forms.'),
        includeText: z.boolean().optional().describe('Include readable page text after the element list (default true).'),
        includeRawStats: z
          .boolean()
          .optional()
          .describe('Include compression stats (raw DOM chars) so you can judge snapshot vs page size.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('state', {
        maxChars: args.maxChars,
        includeText: args.includeText,
        includeRawStats: args.includeRawStats,
      });
      return fmtState(result);
    })
  );

  // ---- browser_see ---------------------------------------------------------
  server.registerTool(
    'browser_see',
    {
      title: 'Compressed page understanding',
      description: describe(
        'Goal-driven page understanding: the local small model reads the compact snapshot and returns a short ' +
          'summary, key facts, and up to 5 suggested actions (with @eN refs from the current snapshot). Best for ' +
          'large or information-dense pages where a full browser_state would waste tokens. Pass a clear goal ' +
          '(e.g. "find the login form", "what is the price?"). If the daemon on this machine does not implement ' +
          'the compressed view yet, it transparently falls back to browser_state and tells you so in the output.'
      ),
      inputSchema: {
        goal: z.string().describe('What you are looking for on this page, in natural language.'),
        maxChars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max snapshot characters fed to the local model (default ~5000).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    tool(async (args) => {
      try {
        const result = await call('see', { goal: args.goal, maxChars: args.maxChars }, 120000);
        return fmtSee(result);
      } catch (err) {
        if (!isUnknownCommandError(err)) throw err;
        // 过渡方案：Lead 的 daemon 尚未实现 see 时退化为 state（不静默：输出里明确说明）
        const snapshot = await call('state', { maxChars: args.maxChars });
        let text = typeof snapshot.snapshot === 'string' ? snapshot.snapshot : safeJson(snapshot, 6000);
        text +=
          '\n[note] this daemon build does not implement the compressed `see` view yet; ' +
          'returned browser_state snapshot instead (goal: "' +
          String(args.goal).slice(0, 200) +
          '").';
        return okText(text);
      }
    })
  );

  // ---- browser_click -------------------------------------------------------
  server.registerTool(
    'browser_click',
    {
      title: 'Click element',
      description: describe(
        'Click the element identified by an @eN ref from the MOST RECENT browser_state snapshot (humanized mouse ' +
          'movement is used by default; set humanize=false only for tests). Returns the resulting URL/title so you ' +
          'can tell whether navigation happened; call browser_state again afterwards before the next action.'
      ),
      inputSchema: {
        ref: z.string().describe('Element ref from the latest browser_state snapshot, e.g. "@e3".'),
        humanize: z.boolean().optional().describe('Human-like mouse path + small delays (default true).'),
        timeoutMs: z.number().int().positive().optional().describe('Action timeout in ms (default 15000).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('click', { ref: args.ref, humanize: args.humanize, timeoutMs: args.timeoutMs });
      return fmtAction('click', result, args.ref);
    })
  );

  // ---- browser_type --------------------------------------------------------
  server.registerTool(
    'browser_type',
    {
      title: 'Type into element',
      description: describe(
        'Focus an input/textarea identified by an @eN ref from the MOST RECENT browser_state snapshot and type text ' +
          'into it (humanized per-character delay). Optionally clear the field first and/or press Enter after typing ' +
          '(submit=true waits for navigation). The typed text is never logged. Call browser_state after submit to ' +
          'inspect the result page.'
      ),
      inputSchema: {
        ref: z.string().describe('Element ref from the latest browser_state snapshot, e.g. "@e4".'),
        text: z.string().describe('Text to type (never logged to stdout/stderr).'),
        clear: z.boolean().optional().describe('Clear the field before typing (default false).'),
        submit: z.boolean().optional().describe('Press Enter after typing and wait for navigation (default false).'),
        humanize: z.boolean().optional().describe('Human-like typing delays (default true).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('type', {
        ref: args.ref,
        text: args.text,
        clear: args.clear,
        submit: args.submit,
        humanize: args.humanize,
      });
      const meta = `${args.ref} (${String(args.text).length} chars${args.submit ? ', submitted' : ''})`;
      return fmtAction('type', result, meta);
    })
  );

  // ---- browser_press -------------------------------------------------------
  server.registerTool(
    'browser_press',
    {
      title: 'Press key',
      description: describe(
        'Press a keyboard key on the focused element (e.g. "Enter", "Escape", "Tab", "ArrowDown"). Use it to submit ' +
          'a search box or dismiss a dialog when clicking is not the natural interaction.'
      ),
      inputSchema: {
        key: z.string().describe('Playwright key name, e.g. "Enter", "Escape", "Tab", "PageDown", "Control+A".'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('press', { key: args.key });
      return fmtAction('press', result, args.key);
    })
  );

  // ---- browser_upload ------------------------------------------------------
  server.registerTool(
    'browser_upload',
    {
      title: 'Upload files',
      description: describe(
        'Set files on a file input identified by an @eN ref from the MOST RECENT browser_state snapshot. File paths ' +
          'must be absolute and must already exist on the user\'s machine; the tool never downloads anything. ' +
          'After uploading, some sites need an explicit browser_click on the submit button.'
      ),
      inputSchema: {
        ref: z.string().describe('Element ref of the file input from the latest browser_state snapshot, e.g. "@e8".'),
        files: z.array(z.string()).min(1).describe('Absolute file paths to attach.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('upload', { ref: args.ref, files: args.files });
      const names = Array.isArray(result.names) && result.names.length
        ? result.names
        : (result.files || args.files).map((f) => path.basename(String(f)));
      return okText(`OK upload ${args.ref} → ${names.length} file(s): ${names.join(', ')}`);
    })
  );

  // ---- browser_screenshot --------------------------------------------------
  server.registerTool(
    'browser_screenshot',
    {
      title: 'Screenshot to file',
      description: describe(
        'Capture a PNG screenshot of the current page and return ONLY the saved file path + dimensions ' +
          '(no base64 is sent to the model). Use this sparingly: browser_state is much cheaper and is usually ' +
          'enough to act; screenshots are for visual verification (layout, charts, canvas, captchas).'
      ),
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('Absolute output path. Omit to save under ~/.semantic-browser/shots/ with an auto-generated name.'),
        fullPage: z.boolean().optional().describe('Capture the full scrollable page instead of the viewport (default false).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('screenshot', { path: args.path, fullPage: args.fullPage });
      return fmtScreenshot(result);
    })
  );

  // ---- browser_eval --------------------------------------------------------
  server.registerTool(
    'browser_eval',
    {
      title: 'Evaluate JavaScript',
      description: describe(
        'Evaluate a JavaScript expression in the current page and return its value as compact JSON/text. ' +
          'Prefer DOM actions through browser_state/click/type; use eval only for reading data the snapshot omits ' +
          '(e.g. document.title, a table\'s rows) or for small page-side helpers. Side effects are possible — ' +
          'use with care.'
      ),
      inputSchema: {
        expression: z.string().describe('JavaScript expression evaluated in the page main world.'),
        awaitPromise: z.boolean().optional().describe('Await the result if it is a Promise (default true).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      const result = await call('eval', { expression: args.expression, awaitPromise: args.awaitPromise });
      return fmtEval(result);
    })
  );

  // ---- browser_tabs --------------------------------------------------------
  server.registerTool(
    'browser_tabs',
    {
      title: 'List tabs',
      description: describe(
        'List open tabs in the managed browser (index, URL, title, active flag). Use it to decide which tab to ' +
          'inspect; browser_state always describes the active tab.'
      ),
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    tool(async () => fmtTabs(await call('tabs', {})))
  );

  // ---- browser_status ------------------------------------------------------
  server.registerTool(
    'browser_status',
    {
      title: 'Daemon/browser status',
      description: describe(
        'Report whether the local browser daemon is running, whether Chrome is up, the profile in use, and the ' +
          'last launch latency. This does NOT launch Chrome or navigate anywhere — safe to call at any time.'
      ),
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    tool(async () => {
      const cfg = loadConfig({ profile });
      const h = await health(cfg, 2500);
      if (!h) {
        return okText(
          'daemon: not running\n' +
            `state dir: ${cfg.stateDir}\n` +
            'note: the daemon auto-starts on the next browser_open/browser_state/... call.'
        );
      }
      const lines = [
        `daemon: running (pid ${h.pid}, uptime ${fmtDuration(h.uptimeMs)}, profile ${h.profile || profile || 'default'})`,
        `browser: ${h.browser ? 'running' : 'not launched (auto-launches on first open)'}`,
      ];
      if (h.browser) {
        try {
          const s = await rpc('session', {}, { profile, timeoutMs: 5000 });
          if (s.headed !== undefined) lines.push(`headed: ${s.headed}`);
          if (s.headless !== undefined) lines.push(`headless: ${s.headless}`);
          if (s.userDataDir) lines.push(`userDataDir: ${s.userDataDir}`);
          if (s.launchMs !== undefined) lines.push(`lastLaunchMs: ${s.launchMs}`);
        } catch (err) {
          lines.push(`session: unavailable (${err.code || 'ERROR'}: ${err.message || err})`);
        }
      }
      return okText(lines.join('\n'));
    })
  );

  // ---- browser_login -------------------------------------------------------
  server.registerTool(
    'browser_login',
    {
      title: 'Human login in a visible (headed) Chrome',
      description: describe(
        'Open a VISIBLE (headed) real-Chrome window for the HUMAN to log in. USE THIS FOR SENSITIVE SITES ' +
          'ON ANY SITE THAT SHOWS A HUMAN-VERIFICATION CHALLENGE: a headless ' +
          'browser is fingerprinted (navigator.webdriver, HeadlessChrome UA, automation flags) and gets ' +
          'blocked with e.g. "It needs a human touch" / ERRCODE PXCR10002539 — retrying headless or ' +
          'browser_open in a loop will NOT help. Flow: call browser_login(url) → tell the user a visible ' +
          'Chrome window has opened on their Mac and ask them to finish login / 2FA / human ' +
          'verification → after they confirm, call browser_login_status (or browser_state) and continue ' +
          'with the normal tools. The daemon stays headed for the rest of the session, so subsequent ' +
          'browser_click/browser_type/browser_state calls reuse the same window and login profile. Set ' +
          'waitLoginSec > 0 to poll login status every 2s until loggedIn=true or timeout (timeout does NOT ' +
          'trigger an automatic retry). Never auto-solve a CAPTCHA and never loop retries.'
      ),
      inputSchema: {
        url: z
          .string()
          .describe('Absolute URL of the login page, e.g. "https://example.com/login".'),
        waitLoginSec: z
          .number()
          .int()
          .min(0)
          .max(LOGIN_MAX_WAIT_SEC)
          .optional()
          .describe(
            `0 (default) = open the visible window and return guidance immediately; >0 = poll browser login ` +
              `status every 2s for up to N seconds (max ${LOGIN_MAX_WAIT_SEC}) until loggedIn=true. ` +
              'Long human logins are usually better handled with 0 + a later browser_login_status call.'
          ),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    tool(async (args) => {
      // 1) 打开可见 Chrome（daemon 内部切 headed 并复用同一 profile；超时给足冷启动余量）
      const login = await call('login', { url: args.url }, 120000);

      // 2) 需要时轮询 login-status（只读状态；绝不重新发 login —— 不自动重试）
      const waitLoginSec = Math.max(0, Math.min(LOGIN_MAX_WAIT_SEC, Math.trunc(Number(args.waitLoginSec) || 0)));
      let poll = null;
      if (waitLoginSec > 0) {
        const startedAt = Date.now();
        const deadline = startedAt + waitLoginSec * 1000;
        let status = null;
        let polls = 0;
        // 立即检查一次，然后每 LOGIN_POLL_MS 一次，直到 loggedIn===true 或超时
        for (;;) {
          status = await call('login-status', { url: args.url }, 20000);
          polls += 1;
          if (status && status.loggedIn === true) break;
          const remain = deadline - Date.now();
          if (remain <= 0) break;
          await sleep(Math.min(LOGIN_POLL_MS, remain));
        }
        poll = {
          status,
          polls,
          elapsedMs: Date.now() - startedAt,
          waitLoginSec,
          timedOut: !(status && status.loggedIn === true),
        };
      }
      return fmtLogin(login, poll);
    })
  );

  // ---- browser_login_status ------------------------------------------------
  server.registerTool(
    'browser_login_status',
    {
      title: 'Login / human-challenge status',
      description: describe(
        'Report whether the current page looks LOGGED IN and whether an anti-bot HUMAN-VERIFICATION ' +
          'challenge is present (vendor/kind/errcode plus the detection evidence in `matched`). Call this ' +
          'after browser_login once the user says they finished logging in, or whenever a page looks like ' +
          'a verification wall. If challenge is set, ask the user to complete it in the visible window ' +
          '(browser_login) — do NOT retry headless and do NOT attempt to auto-solve the CAPTCHA. This tool ' +
          'only reads state; it never opens a window or navigates.'
      ),
      inputSchema: {
        url: z
          .string()
          .optional()
          .describe('Optional URL to check; omit to inspect the current tab/page.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    tool(async (args) => {
      const status = await call('login-status', args.url ? { url: args.url } : {}, 30000);
      return fmtLoginStatus(status);
    })
  );

  // ---- browser_close -------------------------------------------------------
  server.registerTool(
    'browser_close',
    {
      title: 'Close browser',
      description: describe(
        'Close Chrome (the daemon itself keeps running, so the next browser_open is fast and the login profile is ' +
          'preserved). Use it when the task is finished or to reset a stuck page. This does not delete cookies or ' +
          'the user profile.'
      ),
      inputSchema: {},
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    tool(async () => fmtClosed(await call('close', {})))
  );

  // ---- browser_real --------------------------------------------------------
  server.registerTool(
    'browser_real',
    {
      title: 'Real Chrome direct mode (already-logged-in daily Chrome)',
      description: describe(
        'Drive the user\'s REAL daily Chrome directly (AppleScript + injected JS) instead of the managed profile. ' +
          'USE THIS WHEN THE SITE IS ALREADY LOGGED IN IN THE USER\'S NORMAL CHROME — typical: authenticated admin portals, ' +
          'Google/Gmail accounts, or any site where the user says "I am already logged in in Chrome". It needs no ' +
          'login, does not copy profiles, and avoids Google\'s "browser not secure" sign-in block. ' +
          'Actions: info (Chrome version/windows/current tab/JS-enabled), tabs (list all tabs), focus (target=URL/title ' +
          'substring or "1.2"), open (url), close-tab (target), state (page snapshot with @eN refs; same ref rules as ' +
          'browser_state), click (ref), type (ref+text, clear/submit), press (key), upload (file + optional selector), ' +
          'screenshot (path), eval (expression; high risk). ' +
          'Prerequisite (one-time user action): Chrome menu View > Developer > Allow JavaScript from Apple Events. ' +
          'If not enabled the tool returns ERROR JS_DISABLED with instructions — then ask the human to enable it, or ' +
          'fall back to browser_login for a visible-chrome manual login.'
      ),
      inputSchema: {
        action: z
          .enum(['info', 'tabs', 'focus', 'open', 'close-tab', 'state', 'click', 'type', 'press', 'act', 'upload', 'screenshot', 'eval'])
          .describe('Operation to perform.'),
        target: z.string().optional().describe('focus/close-tab: URL or title substring, or "window.tab" like "1.2".'),
        url: z.string().optional().describe('open: absolute URL.'),
        ref: z.string().optional().describe('click/type: @eN ref from the most recent state (e.g. "@e3").'),
        text: z.string().optional().describe('type: text to enter (appended unless clear=true).'),
        textMode: z.enum(['replace', 'append']).optional().describe('type: replace (default) overwrites the field, append adds to the end.'),
        submit: z.boolean().optional().describe('type: press Enter / submit the form afterwards.'),
        key: z.string().optional().describe('press: key name, e.g. "Enter".'),
        file: z.string().optional().describe('upload: absolute path of the local file to upload.'),
        selector: z.string().optional().describe('upload: CSS selector of the file input (default: first file input).'),
        expression: z.string().optional().describe('eval: JavaScript expression evaluated in the page.'),
        path: z.string().optional().describe('screenshot: output file path (default under ~/.semantic-browser/shots).'),
        actions: z.array(z.object({}).passthrough()).optional().describe('act: sub-actions, e.g. [{op:"click",ref:"@e3"},{op:"type",ref:"@e5",text:"hi"}].'),
        includeState: z.boolean().optional().describe('act: also return the post-action snapshot (default true).'),
        maxChars: z.number().int().positive().optional().describe('state: snapshot char budget (default 6000 overview / 10000 section).'),
        mode: z.enum(['overview', 'section', 'full']).optional().describe('state: overview (default) / section (expand one area) / full.'),
        sectionId: z.string().optional().describe('state: section id like @sec_3 when mode=section.'),
        page: z.number().int().positive().optional().describe('state: table pagination page (default 1).'),
        pageSize: z.number().int().positive().optional().describe('state: table page size (default 20).'),
        maxElements: z.number().int().positive().optional().describe('state: max interactive elements (default 160).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (args) => {
      const a = args || {};
      try {
        const rc = realChrome();
        const need = (name) => {
          const v = a[name];
          if (v === undefined || v === null || v === '') {
            throw Object.assign(new Error(`action=${a.action} requires parameter ${name}`), { code: 'BAD_ARG' });
          }
          return v;
        };
        switch (a.action) {
          case 'info':
            return okText(fmtRealInfo(rc.getInfo()));
          case 'tabs': {
            const tabs = rc.listTabs();
            return okText(tabs.map((t) => `${t.active ? '*' : ' '} [${t.window}.${t.index}] ${t.title} — ${t.url}`).join('\n') || '(no tabs)');
          }
          case 'focus': {
            const active = rc.focusTab(need('target'));
            return okText(`Focused: ${active.title} — ${active.url}`);
          }
          case 'open': {
            const active = rc.openUrl(need('url'));
            return okText(`Opened in real Chrome: ${active.title || ''} — ${active.url || ''}`);
          }
          case 'close-tab': {
            const r = rc.closeTab(need('target'));
            return okText(`Closed tab ${r.closed.window}.${r.closed.index}`);
          }
          case 'state': {
            const st = rc.getState({
              mode: a.mode,
              sectionId: a.sectionId,
              page: a.page,
              pageSize: a.pageSize,
              maxElements: a.maxElements,
              maxChars: a.maxChars || 6000,
            });
            let text = st.snapshot;
            // 兼容旧 challenge 形态；v2 新形态已在 snapshot 中输出 [CHALLENGE_DETECTED]
            if (st.challenge && !st.challenge.detected) {
              text =
                `⚠️ CHALLENGE (${st.challenge.vendor}/${st.challenge.kind}${st.challenge.errcode ? ' ' + st.challenge.errcode : ''}): ` +
                'this page is a human-verification wall. Ask the human to complete it in the visible Chrome window, then retry; never loop retries or auto-solve it.\n' +
                text;
            }
            return okText(text);
          }
          case 'click': {
            const r = rc.click(need('ref'), { settleMs: a.settleMs });
            const lines = [`OK real click ${a.ref} → ${r.title || ''} (${r.url || ''})`];
            if (r.effects) lines.push('effects: ' + safeJson(r.effects, 800));
            if (r.warning) lines.push('⚠️ ' + r.warning + ' — the click produced no observable change; re-run browser_real_state before assuming success.');
            return okText(lines.join('\n'));
          }
          case 'type': {
            const r = rc.type(need('ref'), need('text'), { mode: a.textMode, submit: a.submit === true });
            return okText(`OK real type ${a.ref} (${String(a.text).length} chars)${a.submit ? ' + submit' : ''} → ${r.title || ''}`);
          }
          case 'act': {
            const actions = Array.isArray(a.actions) ? a.actions : null;
            if (!actions || !actions.length) throw Object.assign(new Error('action=act requires an actions array ([{op:"click",ref:"@e1"},...])'), { code: 'BAD_ARG' });
            const r = await rc.act(actions, { includeState: a.includeState !== false, mode: a.mode, maxChars: a.maxChars });
            const lines = [`OK real act (${r.actions.length} sub-actions${r.stoppedByNavigation ? ', stopped by navigation' : ''})`];
            for (const sub of r.actions) lines.push(`  - ${sub.op} ${sub.ok ? 'ok' : 'FAILED ' + (sub.error || '')}`);
            if (r.snapshot) lines.push(r.snapshot);
            return okText(lines.join('\n'));
          }
          case 'press': {
            const r = rc.press(need('key'));
            return okText(`OK real press ${a.key} → ${r.title || ''}`);
          }
          case 'upload': {
            const r = await rc.upload(need('file'), a.selector);
            return okText(`OK real upload ${r.uploaded.name} (${r.uploaded.size} bytes) → input.files=${r.uploaded.count}`);
          }
          case 'screenshot': {
            const r = rc.screenshot(a.path);
            return okText(`screenshot saved: ${r.path} (${r.width}x${r.height}, ${r.bytes} bytes)`);
          }
          case 'eval': {
            const r = rc.evalExpr(need('expression'));
            return okText(safeJson(r.value, 4000));
          }
          default:
            return errText('BAD_ARG', `unknown action: ${a.action}`);
        }
      } catch (err) {
        return realChromeErrorResult(err);
      }
    }
  );

  // ---- browser_real_run（2026-11-16：批量多步，一次调用完成整个交互序列） ----
  server.registerTool(
    'browser_real_run',
    {
      title: 'Real Chrome: run multiple steps in one call (fast path)',
      description: describe(
        'Run a sequence of real-Chrome actions in ONE tool call (AppleScript + injected JS). This is the FAST path: ' +
          'each individual tool call costs a Chrome round trip plus client round trips, while this executes the whole ' +
          'sequence inside one process. Prefer it over chaining browser_real_state / browser_real_click / ... one by one. ' +
          'steps examples: ' +
          '[{"op":"state"}] · [{"op":"state"},{"op":"click","ref":"@e3"},{"op":"state"}] · ' +
          '[{"op":"type","ref":"@e5","text":"hello","clear":true,"submit":true},{"op":"state","mode":"overview"}]. ' +
          'Supported ops: info, tabs, focus, open, close-tab, state, click, type, press, act (batch click/type/press/scroll in ONE round trip, includeState=true also returns the post-action snapshot), upload, screenshot, eval, sleep. ' +
          'By default the sequence STOPS at the first failing step (fail-fast, matching the workspace rule); set ' +
          'continueOnError:true on a step to continue. Refs (@eN) come from the immediately preceding state step and ' +
          'are only valid while the page is unchanged. Prerequisite: Chrome menu View > Developer > Allow JavaScript from ' +
          'Apple Events (otherwise ERROR JS_DISABLED).'
      ),
      inputSchema: {
        steps: z
          .array(z.object({}).passthrough())
          .min(1)
          .max(30)
          .describe('Ordered steps; each object needs "op" plus its parameters (see description).'),
        maxChars: z.number().int().positive().optional().describe('Default snapshot budget for state steps (default 6000).'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (args) => {
      const a = args || {};
      try {
        const rc = realChrome();
        const res = await rc.runSteps(a.steps || [], { maxChars: a.maxChars });
        const lines = [];
        for (const st of res.steps) {
          if (st.ok) {
            let head = `[${st.step}] ${st.op} ok (${st.ms}ms)`;
            if (st.title) head += ` → ${st.title}`;
            lines.push(head);
            if (st.effects) lines.push('  effects: ' + safeJson(st.effects, 500));
            if (st.warning) lines.push('  ⚠️ ' + st.warning);
            if (st.snapshot) lines.push(st.snapshot);
            if (st.tabs) lines.push(st.tabs.map((t) => `${t.active ? '*' : ' '} [${t.window}.${t.index}] ${t.title} — ${t.url}`).join('\n'));
            if (st.uploaded) lines.push(`uploaded ${st.uploaded.name} (${st.uploaded.size} bytes)`);
            if (st.chrome) lines.push(fmtRealInfo({ chrome: st.chrome, warnings: [] }));
            if (st.path) lines.push(`screenshot saved: ${st.path}`);
            if (st.actions) lines.push('  sub-actions: ' + st.actions.map((x) => `${x.op}:${x.ok ? 'ok' : 'FAILED'}`).join(', '));
            if (st.value !== undefined) lines.push(safeJson(st.value, 2000));
          } else {
            lines.push(`[${st.step}] ${st.op} FAILED ${st.error && st.error.code}: ${st.error && st.error.message}${st.error && st.error.hint ? '\n提示：' + st.error.hint : ''}`);
          }
        }
        const tail = `total ${res.totalMs}ms, ok=${res.ok}`;
        const text = lines.join('\n') + '\n' + tail;
        return res.ok ? okText(text) : { isError: true, content: [{ type: 'text', text }] };
      } catch (err) {
        return realChromeErrorResult(err);
      }
    }
  );

  // ---- browser_real 只读拆分（Argon 建议：降低人工确认次数） -----------------
  server.registerTool(
    'browser_real_info',
    {
      title: 'Real Chrome info (read-only)',
      description: describe('Read-only Chrome status for the real-Chrome direct mode: version, instances, windows, active tab, Apple Events JS switch. No side effects.'),
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const rc = realChrome(); // P0-1 修复：此前漏写，调用即 ReferenceError
        return okText(fmtRealInfo(rc.getInfo()));
      } catch (err) {
        return realChromeErrorResult(err);
      }
    }
  );

  server.registerTool(
    'browser_real_tabs',
    {
      title: 'Real Chrome tabs (read-only)',
      description: describe('List all tabs in the real (already-logged-in) Chrome. Read-only, no side effects.'),
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const rc = realChrome(); // P0-1 同类修复
        const tabs = rc.listTabs();
        return okText(tabs.map((t) => `${t.active ? '*' : ' '} [${t.window}.${t.index}] ${t.title} — ${t.url}`).join('\n') || '(no tabs)');
      } catch (err) {
        return realChromeErrorResult(err);
      }
    }
  );

  server.registerTool(
    'browser_real_state',
    {
      title: 'Real Chrome state (read-only)',
      description: describe('Read-only page snapshot from the real (already-logged-in) Chrome, with @eN refs and v2 sections. No side effects.'),
      inputSchema: {
        maxChars: z.number().int().positive().optional().describe('state: snapshot char budget (default 6000 overview / 10000 section).'),
        mode: z.enum(['overview', 'section', 'full']).optional().describe('state: overview (default) / section (expand one area) / full.'),
        sectionId: z.string().optional().describe('state: section id like @sec_3 when mode=section.'),
        page: z.number().int().positive().optional().describe('state: table pagination page (default 1).'),
        pageSize: z.number().int().positive().optional().describe('state: table page size (default 20).'),
        maxElements: z.number().int().positive().optional().describe('state: max interactive elements (default 160).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const a = args || {};
      try {
        const rc = realChrome(); // P0-1 同类修复
        const st = rc.getState({
          mode: a.mode,
          sectionId: a.sectionId,
          page: a.page,
          pageSize: a.pageSize,
          maxElements: a.maxElements,
          maxChars: a.maxChars || 6000,
        });
        let text = st.snapshot;
        if (st.challenge && !st.challenge.detected) {
          text =
            `⚠️ CHALLENGE (${st.challenge.vendor}/${st.challenge.kind}${st.challenge.errcode ? ' ' + st.challenge.errcode : ''}): ` +
            'this page is a human-verification wall. Ask the human to complete it in the visible Chrome window, then retry; never loop retries or auto-solve it.\n' +
            text;
        }
        return okText(text);
      } catch (err) {
        return realChromeErrorResult(err);
      }
    }
  );

  return server;
}

// ---------------------------------------------------------------------------
// HTTP token / streamable HTTP 传输
// ---------------------------------------------------------------------------

const TOKEN_RE = /^[0-9a-f]{32,256}$/i;

/**
 * 读取（必要时生成）HTTP Bearer token。token 只存在于内存与 600 权限文件里，绝不打印。
 * @param {string} tokenFile
 * @returns {string}
 */
function ensureHttpToken(tokenFile) {
  const dir = path.dirname(tokenFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) { /* ignore */ }

  let token = '';
  try {
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  if (token && !TOKEN_RE.test(token)) {
    throw new Error(
      `Invalid HTTP token file format: ${tokenFile} (expected 32+ hex chars). Delete it and restart to regenerate.`
    );
  }
  if (!token) {
    token = crypto.randomBytes(32).toString('hex'); // 32 bytes → 64 hex chars
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  }
  try { fs.chmodSync(tokenFile, 0o600); } catch (_) { /* ignore */ }
  return token;
}

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  try {
    return crypto.timingSafeEqual(bufA, bufB);
  } catch (_) {
    return false;
  }
}

function unauthorized(res) {
  res.writeHead(401, {
    'content-type': 'application/json; charset=utf-8',
    'www-authenticate': 'Bearer realm="semantic-browser-mcp"',
  });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'unauthorized' }, id: null }));
}

function bearerFromRequest(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : '';
}

/**
 * 启动 streamable HTTP 模式（仅 127.0.0.1）。
 * @param {{port?: number, tokenFile?: string, profile?: string, quiet?: boolean}} [options]
 * @returns {Promise<{port:number, tokenFile:string, close: () => Promise<void>}>}
 */
async function startHttpServer(options) {
  const opts = options || {};
  const cfg = loadConfig({ profile: opts.profile });
  const isCloud = Boolean(opts.cloud || process.env.SEMANTIC_BROWSER_CLOUD === '1');
  const listenHost = isCloud ? '0.0.0.0' : '127.0.0.1';
  const port = opts.port || (isCloud && Number(process.env.PORT)) || (cfg.http && cfg.http.port) || 8791;
  const tokenFile = opts.tokenFile || cfg.paths.httpToken;
  const envToken = process.env.SEMANTIC_BROWSER_HTTP_TOKEN || '';
  const token = isCloud ? envToken : ensureHttpToken(tokenFile);
  const sessions = new Map();
  const log = (msg) => { if (!opts.quiet) process.stderr.write(`[semantic-browser-mcp] ${msg}\n`); };

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, server: NAME, version: VERSION, sessions: sessions.size }));
        return;
      }

      // Require Bearer token locally (and in cloud if SEMANTIC_BROWSER_HTTP_TOKEN is configured)
      if (token && !constantTimeEqual(bearerFromRequest(req), token)) {
        unauthorized(res);
        return;
      }
      if (url.pathname !== '/mcp' && url.pathname !== '/') {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'not found' }, id: null }));
        return;
      }

      const sessionId = req.headers['mcp-session-id'];
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch (_) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' }, id: null }));
          return;
        }

        let transport = sessionId ? sessions.get(sessionId) : undefined;
        if (!transport) {
          const isInit = body && body.method === 'initialize';
          if (!isInit) {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'missing or unknown mcp-session-id' }, id: null })
            );
            return;
          }
          const server = createMcpServer({ profile: opts.profile });
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (sid) => { sessions.set(sid, transport); },
          });
          transport.onclose = () => {
            if (transport.sessionId) sessions.delete(transport.sessionId);
          };
          await server.connect(transport);
        }
        await transport.handleRequest(req, res, body);
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        const transport = sessionId ? sessions.get(sessionId) : undefined;
        if (!transport) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'missing or unknown mcp-session-id' }, id: null })
          );
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, POST, DELETE' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'method not allowed' }, id: null }));
    } catch (err) {
      process.stderr.write(`[semantic-browser-mcp] HTTP request error: ${err && err.stack ? err.stack : err}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null }));
      } else {
        try { res.end(); } catch (_) { /* ignore */ }
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, listenHost, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const boundPort = httpServer.address().port;
  log(`streamable HTTP: http://${listenHost}:${boundPort}/mcp`);
  if (!isCloud) {
    log(`Bearer token file: ${tokenFile} (0600, auto-generated when missing; value never printed)`);
  }
  log('stdio is not active in --http mode; press Ctrl-C to stop.');

  async function close() {
    for (const transport of sessions.values()) {
      try { await transport.close(); } catch (_) { /* ignore */ }
    }
    sessions.clear();
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return { port: boundPort, tokenFile, close };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `semantic-browser-mcp ${VERSION} — MCP server for Semantic Browser

Usage:
  semantic-browser-mcp                         # stdio mode (Claude Desktop / Codex / Cursor)
  semantic-browser-mcp --http [--port 8791]    # streamable HTTP mode (127.0.0.1 + Bearer token)
  semantic-browser-mcp --http --cloud          # cloud container HTTP mode (0.0.0.0:$PORT)
  semantic-browser-mcp --help
  semantic-browser-mcp --version

Options:
  --http               Enable streamable HTTP transport (default port 8791)
  --cloud              Bind 0.0.0.0:\${PORT:-8080} for container hosting
  --port <n>           HTTP port (1..65535)
  --token-file <path>  Bearer token path (default ~/.semantic-browser/run/http-token)
  --profile <name>     Browser profile name (default: default, or SEMANTIC_BROWSER_PROFILE)
  -h, --help           Show help
  -V, --version        Show version

Notes:
  - In stdio mode stdout is reserved for MCP JSON-RPC; logs write to stderr.
  - In local HTTP mode a 32-byte hex Bearer token is auto-generated (0600); missing/invalid token returns 401.
`;

function parseArgs(argv) {
  const opts = { http: false, cloud: false, port: null, tokenFile: null, profile: process.env.SEMANTIC_BROWSER_PROFILE || null, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--http') opts.http = true;
    else if (arg === '--cloud') opts.cloud = true;
    else if (arg === '--port') {
      const value = argv[++i];
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port requires an integer in 1..65535, got: ${value}`);
      opts.port = port;
    } else if (arg.startsWith('--port=')) {
      const port = Number(arg.slice('--port='.length));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port requires an integer in 1..65535, got: ${arg}`);
      opts.port = port;
    } else if (arg === '--token-file') {
      opts.tokenFile = argv[++i];
      if (!opts.tokenFile) throw new Error('--token-file requires a path');
    } else if (arg === '--profile') {
      opts.profile = argv[++i];
      if (!opts.profile) throw new Error('--profile requires a name');
    } else if (arg === '--host' || arg.startsWith('--host=') || arg === '--bind') {
      throw new Error('For security, local HTTP mode binds 127.0.0.1 unless --cloud is set; use SSH port forwarding for remote access.');
    } else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '-V' || arg === '--version') opts.version = true;
    else throw new Error(`Unknown option: ${arg} (use --help)`);
  }
  return opts;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (opts.http) {
    const handle = await startHttpServer({ port: opts.port || undefined, cloud: opts.cloud, tokenFile: opts.tokenFile || undefined, profile: opts.profile || undefined });
    let shuttingDown = false;
    const shutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stderr.write(`[semantic-browser-mcp] Received ${signal}, shutting down HTTP server...\n`);
      try { await handle.close(); } catch (_) { /* ignore */ }
      process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    // 保持进程运行（http server 引用即可）
    return;
  }

  // 默认 stdio
  const server = createMcpServer({ profile: opts.profile || undefined });
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    // 父进程（MCP 客户端）关掉 stdin：干净退出，不留孤儿进程
    process.exit(0);
  };
  await server.connect(transport);
  process.stderr.write(`[semantic-browser-mcp] stdio ready (${NAME} v${VERSION}${opts.profile ? `, profile=${opts.profile}` : ''})\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[semantic-browser-mcp] FATAL: ${err && err.message ? err.message : err}\n`);
    if (process.env.SEMANTIC_BROWSER_MCP_DEBUG && err && err.stack) process.stderr.write(err.stack + '\n');
    process.exit(1);
  });
}

module.exports = { createMcpServer, startHttpServer, ensureHttpToken, parseArgs, main, NAME, VERSION };
