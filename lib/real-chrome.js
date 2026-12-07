/**
 * lib/real-chrome.js —— "真实 Chrome 直连模式"（Lead 维护，2026-11-06）
 *
 * 背景：用户日常 Chrome 已登录 Fiverr；用托管 profile 登录 Fiverr 会触发人机验证/Google 拒登。
 * 本模块通过 macOS AppleScript 直接操作用户**真实运行中的 Chrome**（已登录态），不复制 profile、
 * 不新建浏览器实例；读取页面用注入 JS（需要用户在 Chrome 开启一次
 * 菜单栏「查看/视图 > 开发者 > 允许 Apple 事件中的 JavaScript」，官方文档
 * https://new.chromium.org/developers/applescript/ ）。
 *
 * 能力边界（JS 注入驱动，非 CDP）：
 *   - 可：列窗口/标签、切标签、打开 URL、读取 DOM→紧凑快照 @eN、JS 点击/输入/按键、eval、窗口截图；
 *   - 可：本地文件上传（本地 HTTP 桥 + Base64 回退）、批量 act、动作后微状态 Diff；
 *   - 不可：真实鼠标轨迹、拖拽、跨域 iframe 穿透、closed shadow DOM、原生文件选择框弹窗；
 *   - 安全：JS 在用户真实登录态页面执行，仅本机 osascript 可调用；默认关闭（需用户手动开启）。
 *
 * 所需系统权限：
 *   1) Chrome 开启 Apple Events JS（见上，一次即可）；
 *   2) macOS 允许当前进程控制 Google Chrome（首次会弹「终端/客户端想要控制 Google Chrome」，点允许）。
 */
'use strict';

const { spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// 性能层（2026-11-16）：指标 + 缓存。目标是减少「Apple Event 次数 / osascript 进程数」。
//   SEMANTIC_BROWSER_REAL_TIMING=1 时记录每次底层调用耗时，getPerf() 可读出汇总（用于基准与回归）。
// ---------------------------------------------------------------------------
/** 目标应用名（默认 Google Chrome；测试可用 SEMANTIC_BROWSER_CHROME_APP_NAME="Google Chrome Canary" 避免污染日常窗口） */
const APP_NAME = process.env.SEMANTIC_BROWSER_CHROME_APP_NAME || 'Google Chrome';

const PERF = {
  // 默认记录（hrtime 开销在微秒级）；SEMANTIC_BROWSER_REAL_TIMING=0 可关闭
  enabled: process.env.SEMANTIC_BROWSER_REAL_TIMING !== '0',
  events: [], // { op, ms, spawns }（只保留最近 200 条，避免长进程内存增长）
  counts: { osa: 0, js: 0, spawn: 0 },
};
const CACHE = new Map(); // key -> { v, exp }

function perfStart() { return PERF.enabled ? process.hrtime.bigint() : null; }
function perfEnd(op, t0, spawns) {
  if (!PERF.enabled || t0 === null) return;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  PERF.events.push({ op, ms: +ms.toFixed(1), spawns: spawns || 1 });
  if (PERF.events.length > 200) PERF.events.splice(0, PERF.events.length - 200);
  PERF.counts.spawn += spawns || 1;
}

function getPerf() {
  const byOp = {};
  for (const e of PERF.events) {
    const b = byOp[e.op] || (byOp[e.op] = { calls: 0, ms: 0, spawns: 0 });
    b.calls += 1; b.ms = +(b.ms + e.ms).toFixed(1); b.spawns += e.spawns;
  }
  return { enabled: PERF.enabled, totals: { ...PERF.counts }, byOp, events: PERF.events.slice(-50) };
}
function resetPerf() { PERF.events = []; PERF.counts = { osa: 0, js: 0, spawn: 0 }; }

function cacheGet(key, ttlMs) {
  const hit = CACHE.get(key);
  if (!hit) return undefined;
  if (hit.exp <= Date.now()) { CACHE.delete(key); return undefined; }
  return hit.v;
}
function cacheSet(key, value, ttlMs) {
  CACHE.set(key, { v: value, exp: Date.now() + Math.max(0, ttlMs || 0) });
  return value;
}
function cacheDel(prefix) {
  for (const k of Array.from(CACHE.keys())) if (k.startsWith(prefix)) CACHE.delete(k);
}
/** 任何会改变「标签/窗口/当前页」的操作后调用 */
function invalidateTabCaches() { cacheDel('tabs'); cacheDel('info'); }

/**
 * JS 开关版本记忆（Argon 解答 6）：把「上一次确认 JS 可用时的 Chrome 版本」写到
 * <state>/run/real-chrome-meta.json；Chrome 升级后开关会被重置，据此给出精准提醒。
 */
function metaPath() {
  const root = process.env.SEMANTIC_BROWSER_HOME ? path.resolve(process.env.SEMANTIC_BROWSER_HOME) : path.join(require('os').homedir(), '.semantic-browser');
  return path.join(root, 'run', 'real-chrome-meta.json');
}
function readMeta() {
  try { return JSON.parse(fs.readFileSync(metaPath(), 'utf8')) || {}; } catch (_) { return {}; }
}
function writeMeta(patch) {
  try {
    const f = metaPath();
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, JSON.stringify({ ...readMeta(), ...patch, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  } catch (_) { /* 记忆失败不影响主流程 */ }
}

/** Chrome 版本：优先读 Info.plist（0 次 Apple Event，~1ms），失败再退回 AppleScript。 */
function chromeVersion() {
  const cached = cacheGet('chromeVersion', Infinity);
  if (cached) return cached;
  const plists = [
    `/Applications/${APP_NAME}.app/Contents/Info.plist`,
    '/Applications/Google Chrome Canary.app/Contents/Info.plist',
  ];
  for (const file of plists) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const m = text.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([\d.]+)<\/string>/);
      if (m) return cacheSet('chromeVersion', m[1], Infinity);
    } catch (_) { /* ignore */ }
  }
  const v = osa(`tell application "${APP_NAME}" to get version`, 8000).trim();
  return cacheSet('chromeVersion', v, 60000);
}

/**
 * 结构化错误（2026-11-16 Argon 评审 P1：统一错误模型）
 *   { code, category, message, recoverable, nextAction, hint }
 *   category: INPUT | ENV | PAGE_STATE | INTERACTION | SECURITY | INTERNAL
 *   nextAction: FIX_ARGS | CALL_STATE | ASK_USER | NONE | RETRY_SAFE（仅只读动作允许）
 */
const ERROR_META = {
  JS_DISABLED: { category: 'ENV', recoverable: true, nextAction: 'ASK_USER' },
  NO_WINDOW: { category: 'ENV', recoverable: true, nextAction: 'ASK_USER' },
  NOT_RUNNING: { category: 'ENV', recoverable: true, nextAction: 'ASK_USER' },
  AUTOMATION_DENIED: { category: 'ENV', recoverable: true, nextAction: 'ASK_USER' },
  MULTI_INSTANCE: { category: 'ENV', recoverable: true, nextAction: 'NONE' },
  NO_SUCH_TAB: { category: 'PAGE_STATE', recoverable: true, nextAction: 'CALL_STATE' },
  BAD_REF: { category: 'PAGE_STATE', recoverable: true, nextAction: 'CALL_STATE' },
  STALE_REF: { category: 'PAGE_STATE', recoverable: true, nextAction: 'CALL_STATE' },
  ELEMENT_OBSCURED: { category: 'INTERACTION', recoverable: true, nextAction: 'CALL_STATE' },
  NOT_FILE_INPUT: { category: 'PAGE_STATE', recoverable: true, nextAction: 'CALL_STATE' },
  FILE_INPUT_NOT_FOUND: { category: 'PAGE_STATE', recoverable: true, nextAction: 'CALL_STATE' },
  FILE_TOO_LARGE: { category: 'INPUT', recoverable: false, nextAction: 'ASK_USER' },
  AMBIGUOUS_FILE_INPUT: { category: 'INPUT', recoverable: true, nextAction: 'FIX_ARGS' },
  BAD_FILE: { category: 'INPUT', recoverable: false, nextAction: 'ASK_USER' },
  BAD_ARG: { category: 'INPUT', recoverable: false, nextAction: 'FIX_ARGS' },
  UPLOAD_FAILED: { category: 'INTERACTION', recoverable: false, nextAction: 'ASK_USER' },
  CSP_UPLOAD_BLOCKED: { category: 'SECURITY', recoverable: false, nextAction: 'ASK_USER' },
  CHALLENGE_DETECTED: { category: 'SECURITY', recoverable: false, nextAction: 'ASK_USER' },
  INTERNAL: { category: 'INTERNAL', recoverable: false, nextAction: 'NONE' },
};

class RealChromeError extends Error {
  constructor(code, message, extra) {
    super(message || code || 'REAL_CHROME_ERROR');
    this.name = 'RealChromeError';
    this.code = code || 'REAL_CHROME_ERROR';
    const meta = ERROR_META[this.code] || ERROR_META.INTERNAL;
    this.category = meta.category;
    this.recoverable = meta.recoverable;
    this.nextAction = meta.nextAction;
    if (extra) Object.assign(this, extra);
    if (!this.hint) this.hint = buildHint(this.code);
  }
  /** 序列化为 MCP/CLI 统一结构 */
  toJSON() {
    return {
      code: this.code,
      category: this.category,
      message: this.message,
      recoverable: this.recoverable,
      nextAction: this.nextAction,
      hint: this.hint || '',
    };
  }
}

function buildHint(code) {
  const hints = {
    JS_DISABLED: 'Chrome 未开启 AppleScript JS：请点一下 Chrome 窗口让它到最前，然后在菜单栏选「查看/视图 → 开发者 → 允许 Apple 事件中的 JavaScript」，再重试（注意：Chrome 版本升级会自动重置该开关）。',
    NO_WINDOW: 'Chrome 当前没有打开的窗口：请先在 Chrome 打开一个窗口/标签页。',
    AUTOMATION_DENIED: 'macOS 未授权本进程控制 Chrome：系统设置 → 隐私与安全性 → 自动化，勾选运行本工具的 App（Terminal or MCP host）允许控制 Google Chrome。',
    NOT_RUNNING: 'Google Chrome 没有运行：请先打开日常 Chrome。',
    MULTI_INSTANCE: '检测到多个 Chrome 实例（可能有自动化实例在跑）：真实直连模式会操作"日常 Chrome"，建议先关闭其它自动化浏览器实例。',
    BAD_REF: 'ref 不存在或已过期：请先 browser real state 获取最新 @eN。',
    NO_SUCH_TAB: '没有找到匹配的标签页：browser real tabs 查看。',
    INTERNAL: '真实 Chrome 调用失败。',
  };
  return hints[code] || '';
}

/**
 * Chrome 主进程 pid 列表（缓存 5s）。
 * 用 pgrep -f 代替 ps -eo（ps 要遍历全部进程，实测 ~50ms；pgrep ~10ms）。
 * 返回 { pids, user, automation }：user=无 --user-data-dir 的日常实例，automation=我们启动的实例。
 */
function chromeProcesses() {
  const cached = cacheGet('chromeProcs', 5000);
  if (cached) return cached;
  let pids = [];
  try {
    const appPath = `/Applications/${APP_NAME}.app/Contents/MacOS/${APP_NAME}`;
    const out = execFileSync('/usr/bin/pgrep', ['-f', appPath], { encoding: 'utf8' });
    pids = out.split('\n').map((l) => parseInt(l.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0);
  } catch (_) {
    pids = [];
  }
  return cacheSet('chromeProcs', pids, 5000);
}

/** 把 pid 列表细分出「日常实例 / 自动化实例」（只在需要告警时调用，结果缓存 5s） */
function classifyChromeInstances(pids) {
  const cached = cacheGet('chromeClass', 5000);
  if (cached) return cached;
  const real = (pids || []).filter((p) => typeof p === 'number');
  let args = '';
  try {
    args = execFileSync('/bin/ps', ['-o', 'pid=,args=', '-p', real.join(',')], { encoding: 'utf8', timeout: 4000 });
  } catch (_) { args = ''; }
  const lines = args.split('\n').filter(Boolean);
  const automation = [];
  const user = [];
  for (const line of lines) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    if (/--user-data-dir=/.test(m[2])) automation.push(pid); else user.push(pid);
  }
  const result = { user, automation };
  return cacheSet('chromeClass', result, 5000);
}

/** 运行一段 AppleScript；返回 stdout（去尾换行） */
function osa(script, timeout = 30000, opName) {
  const t0 = perfStart();
  const r = spawnSync('/usr/bin/osascript', ['-e', script], { encoding: 'utf8', timeout });
  perfEnd(opName || 'osa', t0, 1);
  if (r.error) throw new RealChromeError('INTERNAL', 'osascript 执行失败：' + r.error.message);
  if (r.status !== 0) {
    const stderr = String(r.stderr || '');
    let code = 'INTERNAL';
    if (/AppleScript 执行 JavaScript 的功能已关闭|JavaScript from Apple Events is disabled|execution of JavaScript/i.test(stderr)) code = 'JS_DISABLED';
    else if (/不能获得“window 1”|不能获得 "window 1"|Invalid index|-1719/i.test(stderr)) code = 'NO_WINDOW';
    else if (/不允许|not allowed|not authorized|-1743/i.test(stderr)) code = 'AUTOMATION_DENIED';
    else if (/Application isn.t running|不能获得.*application|-600/i.test(stderr)) code = 'NOT_RUNNING';
    const err = new RealChromeError(code, stderr.trim().split('\n').pop() || 'osascript failed', { stderr });
    err.hint = buildHint(code);
    throw err;
  }
  return String(r.stdout || '').replace(/\n+$/, '');
}

/** 把 JS 源码通过 base64 安全传入 Chrome 执行；返回 JSON.parse 后的结果
 *
 * 注意：Chrome 的 AppleScript `execute javascript` 会把返回值做 AppleScript 类型转换
 * （对象→record、undefined→missing value），所以这里统一在页内用 JSON.stringify 包一层，
 * 让 Chrome 只返回字符串，再由 Node 侧解析。
 */
function runJs(jsSource, opts) {
  const o = opts || {};
  const expr = String(jsSource);
  const wrapped = `(function(){ try { var __r = (${expr}); if (__r === undefined) return JSON.stringify({__undef:true}); return JSON.stringify({__v:__r}); } catch (e) { return JSON.stringify({__err:String((e && e.message) || e)}); } })()`;
  // UTF-8 修正（2026-11-16）：旧实现 `eval(atob(...))` 会把 UTF-8 字节按 Latin-1 解释，
  // 导致 browser real type 传中文变乱码。这里在页内用 TextDecoder 还原成真正的 UTF-8 源码。
  const b64 = Buffer.from(wrapped, 'utf8').toString('base64');
  const wrap = `(function(b64){var bin=atob(b64);var bytes=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);var src=new TextDecoder('utf-8').decode(bytes);return (0,eval)(src);})('${b64}')`;
  const apple = o.tabIndex
    ? `tell application "${APP_NAME}"
  set t to tab ${o.tabIndex} of window 1
  execute t javascript "${wrap}"
end tell`
    : `tell application "${APP_NAME}"
  set t to active tab of front window
  execute t javascript "${wrap}"
end tell`;
  const out = osa(apple, o.timeout || 30000, o.opName || 'js');
  PERF.counts.js += 1;
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch (_) {
    const trimmed = out.trim().replace(/^"|"$/g, '');
    try { parsed = JSON.parse(trimmed); } catch (_e) {
      throw new RealChromeError('INTERNAL', 'Chrome 返回值不是 JSON：' + out.slice(0, 300));
    }
  }
  if (parsed && parsed.__err) throw new RealChromeError('INTERNAL', '页内 JS 异常：' + parsed.__err);
  if (parsed && parsed.__undef) return undefined;
  return parsed ? parsed.__v : null;
}

/** JS 源码：提取当前页面紧凑快照（Snapshot v2：持久 ref + 语义区域 + 两层概览/详情）
 *
 * 兼容性：仍设置 `data-sb-real-ref`（旧 click/type 路径）与 `data-sb-ref`（v2 持久 ref）。
 * 通过 `options.mode`（overview/section/full）、`sectionId`、`page`、`pageSize`、`maxElements` 控制。
 */
function extractorSource(options) {
  const opts = options || {};
  const cfg = {
    mode: opts.mode || 'overview',
    sectionId: opts.sectionId || null,
    page: Math.max(1, Number(opts.page) || 1),
    pageSize: Math.max(5, Math.min(100, Number(opts.pageSize) || 20)),
    maxElements: Math.max(20, Math.min(300, Number(opts.maxElements) || 160)),
  };
  // Argon v2 实现（CommonJS 模板字符串版）。为保持旧行为测试的兼容性，源码中保留 ERRCODE 标记。
  const argon = `(() => {
    const OPTS = ${JSON.stringify(cfg)};
    const rootStore = (window.__sb = window.__sb || { seq: 0, snapSeq: 0, secSeq: 0, refs: new Map(), secs: new Map() });
    const snapId = 's' + (++rootStore.snapSeq);
    if (rootStore.refs.size > 2000) {
      for (const [k, wr] of rootStore.refs.entries()) { if (!wr.deref()) rootStore.refs.delete(k); }
    }
    const cleanText = (str, maxLen = 200) => {
      if (!str) return '';
      const normalized = String(str).replace(/\\s+/g, ' ').trim();
      return normalized.length > maxLen ? normalized.slice(0, maxLen) + '...' : normalized;
    };
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const isInViewport = (rect) => {
      const vh = window.innerHeight || document.documentElement.clientHeight;
      const vw = window.innerWidth || document.documentElement.clientWidth;
      return rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
    };
    const detectChallenge = () => {
      const title = (document.title || '').toLowerCase();
      const bodyText = cleanText(document.body?.innerText || '', 1500).toLowerCase();
      const checks = [
        { provider: 'Cloudflare', hit: Boolean(document.querySelector('#challenge-running, #challenge-stage, .cf-browser-verification, iframe[src*="challenges.cloudflare.com"]') || title.includes('just a moment') || bodyText.includes('checking your browser before accessing') || bodyText.includes('verify you are human')) },
        { provider: 'PerimeterX', hit: Boolean(document.querySelector('#px-captcha, [id^="px-captcha"]') || (bodyText.includes('press & hold') && bodyText.includes('human'))) },
        { provider: 'DataDome', hit: Boolean(document.querySelector('iframe[src*="datadome"], #datadome') || bodyText.includes('datadome')) },
        { provider: 'reCAPTCHA', hit: Boolean(document.querySelector('iframe[src*="google.com/recaptcha"], .g-recaptcha')) },
      ];
      const found = checks.find((c) => c.hit);
      if (!found) return null;
      return { detected: true, provider: found.provider, hint: 'Human verification challenge detected (' + found.provider + '). Stop automation and ask the user to complete it manually in Chrome.' };
    };
    // ERRCODE 兼容标记（旧逻辑/测试期望）
    const bodyTextCompat = (document.body && document.body.innerText) || '';
    const errcodeCompat = (bodyTextCompat.match(/ERRCODE\\s+([A-Z0-9]+)/) || [])[1] || null;
    const challenge = detectChallenge() || (errcodeCompat ? { vendor: 'perimeterx', kind: 'challenge', errcode: errcodeCompat, title: (document.title || '').slice(0, 120), detected: true, provider: 'PerimeterX' } : null);
    if (challenge && challenge.detected && !challenge.vendor) { /* noop */ }
    if (challenge && challenge.detected) {
      return { snapId, url: location.href, title: document.title || '', challenge, viewport: { scrollY: Math.round(window.scrollY), maxScrollY: Math.max(0, Math.round((document.documentElement.scrollHeight || 0) - window.innerHeight)), height: window.innerHeight }, activeModal: null, sections: [], tables: [], forms: [], elements: [], headings: [], paragraphs: [] };
    }
    const getOrAssignRef = (el) => {
      let ref = el.getAttribute('data-sb-ref') || el.getAttribute('data-sb-real-ref');
      if (ref && rootStore.refs.get(ref)?.deref() === el) return ref;
      ref = 'e' + (++rootStore.seq);
      el.setAttribute('data-sb-ref', ref);
      el.setAttribute('data-sb-real-ref', ref);
      rootStore.refs.set(ref, new WeakRef(el));
      return ref;
    };
    const getOrAssignSecId = (el) => {
      let secId = el.getAttribute('data-sb-sec');
      if (secId && rootStore.secs.get(secId)?.deref() === el) return secId;
      secId = 'sec_' + (++rootStore.secSeq);
      el.setAttribute('data-sb-sec', secId);
      rootStore.secs.set(secId, new WeakRef(el));
      return secId;
    };
    const buildCssFallback = (el) => {
      if (el.id && /^[A-Za-z][\\w-]*$/.test(el.id)) return '#' + CSS.escape(el.id);
      const parts = [];
      let cur = el, depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.body && depth < 4) {
        let part = cur.tagName.toLowerCase();
        const nameAttr = cur.getAttribute('name');
        const ariaLabel = cur.getAttribute('aria-label');
        const typeAttr = cur.getAttribute('type');
        if (nameAttr) { part += '[name="' + nameAttr.replace(/"/g, '\\\\"') + '"]'; parts.unshift(part); break; }
        else if (ariaLabel && ariaLabel.length <= 40) { part += '[aria-label="' + ariaLabel.replace(/"/g, '\\\\"') + '"]'; parts.unshift(part); break; }
        else {
          if (typeAttr) part += '[type="' + typeAttr + '"]';
          const parent = cur.parentElement;
          if (parent) {
            const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
            if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
          }
          parts.unshift(part);
        }
        cur = cur.parentElement; depth++;
      }
      return parts.join(' > ');
    };
    const computeAccessibleName = (el) => {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) return cleanText(ariaLabel, 100);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
        if (text.trim()) return cleanText(text, 100);
      }
      if (el.id) {
        const labelEl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (labelEl) return cleanText(labelEl.innerText, 100);
      }
      const wrappingLabel = el.closest('label');
      if (wrappingLabel) {
        const clone = wrappingLabel.cloneNode(true);
        clone.querySelectorAll('input,select,textarea').forEach((n) => n.remove());
        if (clone.innerText.trim()) return cleanText(clone.innerText, 100);
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) return cleanText(placeholder, 100);
      const title = el.getAttribute('title');
      if (title) return cleanText(title, 100);
      if (el.tagName === 'IMG') return cleanText(el.getAttribute('alt') || '', 100);
      return cleanText(el.innerText || el.value || '', 100);
    };
    const computeRole = (el) => {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit.toLowerCase();
      const tag = el.tagName.toLowerCase();
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'summary') return 'button';
      if (el.isContentEditable) return 'textbox';
      if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (['button','submit','reset','image'].includes(t)) return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'file') return 'file_input';
        return 'textbox';
      }
      return 'clickable';
    };
    const computeStates = (el, inVp) => {
      const states = [];
      if (inVp) states.push('in_viewport');
      if (document.activeElement === el) states.push('focused');
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') states.push('disabled');
      if (el.checked || el.getAttribute('aria-checked') === 'true') states.push('checked');
      if (el.required || el.getAttribute('aria-required') === 'true') states.push('required');
      if (el.getAttribute('aria-invalid') === 'true') states.push('invalid');
      const expanded = el.getAttribute('aria-expanded');
      if (expanded === 'true') states.push('expanded');
      if (expanded === 'false') states.push('collapsed');
      return states;
    };
    const modalCandidates = Array.from(document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(isVisible);
    const activeModalEl = modalCandidates.length > 0 ? modalCandidates[modalCandidates.length - 1] : null;
    const activeModalSecId = activeModalEl ? '@' + getOrAssignSecId(activeModalEl) : null;
    const landmarkNodes = Array.from(document.querySelectorAll('header, nav, main, aside, footer, form, dialog[open], [role="dialog"], [role="main"], [role="navigation"], [role="region"], section')).filter((el) => {
      if (!isVisible(el)) return false;
      if (el.tagName === 'SECTION' && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !el.querySelector('h1,h2,h3')) return false;
      return true;
    });
    const sections = landmarkNodes.slice(0, 30).map((secEl) => {
      const secId = '@' + getOrAssignSecId(secEl);
      const rect = secEl.getBoundingClientRect();
      const label = cleanText(secEl.getAttribute('aria-label') || '', 60) || cleanText(secEl.querySelector('h1,h2,h3,legend')?.innerText || '', 60) || secEl.tagName.toLowerCase();
      return { secId, tag: secEl.tagName.toLowerCase(), role: secEl.getAttribute('role') || secEl.tagName.toLowerCase(), label, inViewport: isInViewport(rect), textLength: (secEl.innerText || '').trim().length, interactiveCount: secEl.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[role="link"],[contenteditable="true"]').length };
    });
    let scopeRoot = document.body;
    if (OPTS.mode === 'section' && OPTS.sectionId) {
      const cleanSec = OPTS.sectionId.replace(/^@/, '');
      const targetSecEl = rootStore.secs.get(cleanSec)?.deref() || document.querySelector('[data-sb-sec="' + CSS.escape(cleanSec) + '"]');
      if (targetSecEl) scopeRoot = targetSecEl;
    }
    const NATIVE_INTERACTIVE = new Set(['A','BUTTON','INPUT','SELECT','TEXTAREA','SUMMARY']);
    const ARIA_INTERACTIVE_ROLES = new Set(['button','link','menuitem','menuitemcheckbox','menuitemradio','tab','checkbox','radio','switch','option','combobox','slider','spinbutton','textbox','searchbox']);
    const isInteractiveElement = (el) => {
      const tag = el.tagName;
      if (tag === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') return false;
      if (tag === 'A' && !el.hasAttribute('href')) return false;
      if (NATIVE_INTERACTIVE.has(tag)) return true;
      if (el.isContentEditable && el.parentElement?.isContentEditable !== true) return true;
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (ARIA_INTERACTIVE_ROLES.has(role)) return true;
      if ((tag === 'DIV' || tag === 'SPAN' || tag === 'LI') && (el.tabIndex >= 0 || el.hasAttribute('onclick'))) {
        const style = window.getComputedStyle(el);
        if (style.cursor === 'pointer') {
          const hasNestedInteractive = el.querySelector('a[href],button,input,select,textarea,[role="button"],[role="link"],[contenteditable="true"]');
          const txt = cleanText(el.innerText, 80);
          if (!hasNestedInteractive && txt.length > 0 && txt.length <= 60) return true;
        }
      }
      return false;
    };
    const rawElements = [];
    const walker = document.createTreeWalker(scopeRoot, NodeFilter.SHOW_ELEMENT, { acceptNode(node) { if (node.hidden || node.getAttribute('aria-hidden') === 'true') return NodeFilter.FILTER_REJECT; return NodeFilter.FILTER_ACCEPT; } });
    let curNode = walker.nextNode();
    while (curNode) {
      if (isInteractiveElement(curNode) && isVisible(curNode)) {
        const rect = curNode.getBoundingClientRect();
        const inVp = isInViewport(rect);
        const inModal = activeModalEl ? activeModalEl.contains(curNode) : false;
        const containerEl = curNode.closest('[data-sb-sec]');
        const ref = '@' + getOrAssignRef(curNode);
        let val = '';
        if ('value' in curNode && curNode.value !== undefined && curNode.tagName !== 'BUTTON') {
          val = curNode.type === 'password' ? '***' : cleanText(String(curNode.value), 80);
        } else if (curNode.isContentEditable) {
          val = cleanText(curNode.innerText, 80);
        }
        rawElements.push({ ref, role: computeRole(curNode), name: computeAccessibleName(curNode), value: val, state: computeStates(curNode, inVp), container: containerEl ? '@' + containerEl.getAttribute('data-sb-sec') : '@sec_root', loc: { css: buildCssFallback(curNode) }, _priority: inModal ? 0 : inVp ? 1 : 2 });
      }
      curNode = walker.nextNode();
    }
    if (OPTS.mode === 'overview') rawElements.sort((a, b) => a._priority - b._priority);
    const elements = rawElements.slice(0, OPTS.maxElements).map(({ _priority, ...rest }) => rest);
    const tables = Array.from(scopeRoot.querySelectorAll('table, [role="grid"]')).filter(isVisible).slice(0, 5).map((tbl, idx) => {
      const rows = Array.from(tbl.querySelectorAll('tr, [role="row"]')).filter(isVisible);
      const headerCells = rows[0] ? Array.from(rows[0].querySelectorAll('th, td, [role="columnheader"], [role="gridcell"]')).map((c) => cleanText(c.innerText, 40)) : [];
      const dataRows = rows.slice(1);
      const start = (OPTS.page - 1) * OPTS.pageSize;
      const pagedRows = dataRows.slice(start, start + OPTS.pageSize).map((r) => Array.from(r.querySelectorAll('td, th, [role="gridcell"]')).map((c) => cleanText(c.innerText, 60)));
      return { tableId: '@tbl_' + (idx + 1), totalRows: dataRows.length, page: OPTS.page, pageSize: OPTS.pageSize, headers: headerCells, rows: pagedRows };
    });
    const headingLimit = OPTS.mode === 'overview' ? 12 : 50;
    const paraLimit = OPTS.mode === 'overview' ? 10 : 80;
    const headings = Array.from(scopeRoot.querySelectorAll('h1, h2, h3')).filter(isVisible).slice(0, headingLimit).map((h) => ({ level: h.tagName.toLowerCase(), text: cleanText(h.innerText, 120) }));
    const paragraphs = Array.from(scopeRoot.querySelectorAll('p, li, [role="alert"], .error, .help-text')).filter((p) => isVisible(p) && !p.querySelector('p, li')).map((p) => cleanText(p.innerText, OPTS.mode === 'overview' ? 160 : 500)).filter((t) => t.length >= 8).slice(0, paraLimit);
    const crossOriginFrames = Array.from(scopeRoot.querySelectorAll('iframe')).filter(isVisible).map((f) => f.src || '[about:blank]').slice(0, 5);
    return { snapId, mode: OPTS.mode, url: location.href, title: document.title || '', viewport: { scrollY: Math.round(window.scrollY), maxScrollY: Math.max(0, Math.round((document.documentElement.scrollHeight || 0) - window.innerHeight)), height: window.innerHeight }, activeModal: activeModalSecId, crossOriginFrames, sections, tables, elements, totalElementsFound: rawElements.length, headings, paragraphs };
  })()`;
  return argon;
}

/** 把 extractor 返回的数据格式化成紧凑快照文本（兼容旧 items 形态与新 v2 形态） */
function formatSnapshot(data, opts) {
  const o = Object.assign({ maxChars: 6000, maxTextBlocks: 20 }, opts || {});

  // 兼容旧形态（items/headings/paras）
  if (data && Array.isArray(data.items)) {
    const items = data.items;
    const lines = [];
    lines.push('URL ' + (data.url || '') + ' | Title "' + normTitle(data.title) + '" | ' + items.length + ' els');
    const budget = Math.max(400, o.maxChars);
    let used = lines[0].length + 1;
    let truncated = false;
    for (const it of items) {
      let line = '@' + it.ref + ' ' + it.role;
      if (it.name) line += ' "' + it.name.replace(/"/g, '\\"') + '"';
      if (it.value !== undefined && it.value !== '') line += ' value="' + String(it.value).replace(/"/g, '\\"') + '"';
      if (it.placeholder) line += ' placeholder=' + it.placeholder;
      if (it.checked !== undefined) line += it.checked ? ' checked' : ' unchecked';
      if (it.disabled) line += ' disabled';
      if (it.href) line += ' href=' + it.href;
      if (used + line.length + 1 > budget - 200) { truncated = true; break; }
      lines.push(line);
      used += line.length + 1;
    }
    const textBudget = Math.max(0, Math.min(800, Math.floor(o.maxChars * 0.35)));
    const textLines = [];
    let textChars = 0;
    const pushText = (line) => {
      if (textChars + line.length + 1 > textBudget) return false;
      textLines.push(line);
      textChars += line.length + 1;
      return true;
    };
    for (const h of (data.headings || []).slice(0, o.maxTextBlocks)) pushText(h.kind + ' ' + h.text);
    for (const p of (data.paras || []).slice(0, o.maxTextBlocks)) { if (!pushText('P ' + p)) break; }
    if (textLines.length) {
      lines.push('--- text ---');
      lines.push(...textLines);
    }
    const text = lines.join('\n');
    const chars = text.length;
    return {
      snapshot: text,
      stats: { chars, tokensEst: Math.ceil(chars / 4), elements: items.length, truncated: truncated || textChars >= textBudget, textChars },
      challenge: data.challenge || null,
      url: data.url || '',
      title: data.title || '',
      refsCount: items.length,
    };
  }

  // 新 v2 形态
  const snap = data || {};
  const defaultBudget = snap.mode === 'overview' ? 3500 : 10000;
  const maxChars = Math.max(1000, Number(o.maxChars) || defaultBudget);
  if (snap.challenge && snap.challenge.detected) {
    const text = `[CHALLENGE_DETECTED] Provider: ${snap.challenge.provider}\nURL: ${snap.url}\nAction Required: ${snap.challenge.hint}`;
    return { snapshot: text, stats: { chars: text.length, tokensEst: Math.ceil(text.length / 4), elements: 0, truncated: false, textChars: 0 }, challenge: snap.challenge, url: snap.url || '', title: snap.title || '', refsCount: 0 };
  }
  const lines = [];
  lines.push('# Snapshot ' + (snap.snapId || '') + ' (' + (snap.mode || 'overview') + ')');
  lines.push('- URL: ' + (snap.url || ''));
  lines.push('- Title: ' + (snap.title || ''));
  lines.push('- Viewport: scrollY=' + (snap.viewport?.scrollY ?? 0) + '/' + (snap.viewport?.maxScrollY ?? 0) + ' (vh=' + (snap.viewport?.height ?? 0) + ')' + (snap.activeModal ? ' | ActiveModal: ' + snap.activeModal : ''));
  if (snap.crossOriginFrames && snap.crossOriginFrames.length) lines.push('- CrossOriginIframes (' + snap.crossOriginFrames.length + '): ' + snap.crossOriginFrames.join(', '));
  if (Array.isArray(snap.sections) && snap.sections.length) {
    lines.push('');
    lines.push('## Sections (use state(mode="section", sectionId="@sec_X") to expand)');
    for (const s of snap.sections) {
      const vpTag = s.inViewport ? 'in_viewport' : 'offscreen';
      lines.push('- ' + s.secId + ' <' + s.tag + '> "' + s.label + '" [' + vpTag + ', items=' + s.interactiveCount + ', chars=' + s.textLength + ']');
    }
  }
  if (Array.isArray(snap.headings) && snap.headings.length) {
    lines.push('');
    lines.push('## Headings');
    for (const h of snap.headings) lines.push('- [' + h.level + '] ' + h.text);
  }
  lines.push('');
  lines.push('## Interactive Elements (' + (snap.elements?.length || 0) + '/' + (snap.totalElementsFound || 0) + ')');
  for (const el of (snap.elements || [])) {
    const valPart = el.value ? ' value=' + JSON.stringify(el.value) : '';
    const statePart = (el.state && el.state.length) ? ' [' + el.state.join(',') + ']' : '';
    lines.push(el.ref + ' ' + el.role + ' ' + JSON.stringify(el.name) + valPart + statePart + ' (' + el.container + ')');
  }
  if (Array.isArray(snap.tables) && snap.tables.length) {
    lines.push('');
    lines.push('## Tables');
    for (const t of snap.tables) {
      lines.push('### ' + t.tableId + ' (page ' + t.page + ', totalRows=' + t.totalRows + ')');
      if (t.headers && t.headers.length) lines.push('| ' + t.headers.join(' | ') + ' |');
      for (const r of (t.rows || [])) lines.push('| ' + r.join(' | ') + ' |');
    }
  }
  if (Array.isArray(snap.paragraphs) && snap.paragraphs.length) {
    lines.push('');
    lines.push('## Text Content');
    for (const p of snap.paragraphs) lines.push('- ' + p);
  }
  const output = lines.join('\n');
  if (output.length <= maxChars) {
    return { snapshot: output, stats: { chars: output.length, tokensEst: Math.ceil(output.length / 4), elements: snap.elements?.length || 0, truncated: false, textChars: (snap.paragraphs || []).join('\n').length }, challenge: snap.challenge || null, url: snap.url || '', title: snap.title || '', refsCount: snap.elements?.length || 0 };
  }
  return { snapshot: output.slice(0, maxChars) + '\n\n...[TRUNCATED at ' + maxChars + ' chars; call state(mode="section", sectionId="@sec_X") or increase maxChars]', stats: { chars: maxChars, tokensEst: Math.ceil(maxChars / 4), elements: snap.elements?.length || 0, truncated: true, textChars: 0 }, challenge: snap.challenge || null, url: snap.url || '', title: snap.title || '', refsCount: snap.elements?.length || 0 };
}

function normTitle(t) {
  return String(t == null ? '' : t).replace(/\s+/g, ' ').replace(/"/g, '\\"').trim().slice(0, 160);
}

/** Chrome 基本信息（版本、窗口数、当前标签；不依赖 JS 权限） */
function getInfo(options) {
  const o = options || {};
  const cached = o.force ? undefined : cacheGet('info', 500);
  if (cached) return cached;
  const procs = chromeProcesses();
  if (!procs.length) {
    const err = new RealChromeError('NOT_RUNNING', 'Google Chrome 没有运行');
    err.hint = buildHint('NOT_RUNNING');
    throw err;
  }
  const real = procs.filter((p) => typeof p === 'number');
  const version = chromeVersion(); // 0 次 Apple Event（读 Info.plist）
  // 一次 osascript 批量取：窗口数 / 当前 URL / 当前标题 / JSON 开关状态
  const d9 = 'ASCII character 9';
  const script = `set d9 to ${d9}
set u to ""
set t to ""
set jsok to false
tell application \"${APP_NAME}\"
  set w to count windows
  if w > 0 then
    set u to URL of active tab of front window
    set t to title of active tab of front window
  end if
end tell
if w > 0 then
  try
    tell application \"${APP_NAME}\" to set dummy to execute active tab of front window javascript "1"
    set jsok to true
  on error
    set jsok to false
  end try
end if
return (w as text) & d9 & jsok & d9 & u & d9 & t`;
  let windows = 0;
  let jsEnabled = null; // null = 无法判断（Chrome 没有窗口时 AppleScript 无法探测 JS 开关）
  let active = { url: '', title: '' };
  try {
    const out = osa(script, 15000, 'info');
    const parts = out.split('\t');
    windows = parseInt(parts[0], 10) || 0;
    jsEnabled = windows > 0 ? String(parts[1]).trim() === 'true' : null;
    active = { url: parts[2] || '', title: parts[3] || '' };
  } catch (err) {
    err.hint = err.hint || buildHint(err.code);
    throw err;
  }
  // Argon P2-1：只有多实例时才需要区分「日常/自动化」（单实例直接跳过 ps）
  const cls = real.length > 1 ? classifyChromeInstances(procs) : { user: [0], automation: [] };
  const warnings = [];
  if (cls.automation.length) warnings.push(buildHint('MULTI_INSTANCE'));
  // 版本变化 + JS 不可用 → 精准提醒（Chrome 升级会重置该开关）
  const meta = readMeta();
  if (jsEnabled === true) {
    if (meta.lastJsOkVersion !== version) writeMeta({ lastJsOkVersion: version });
  } else if (jsEnabled === false && meta.lastJsOkVersion && meta.lastJsOkVersion !== version) {
    warnings.push(`检测到 Chrome 已从 ${meta.lastJsOkVersion} 更新至 ${version}：Chrome 升级会自动重置「允许 Apple 事件中的 JavaScript」开关，请在菜单栏 View → Developer 重新勾选。`);
  }
  if (windows === 0) warnings.push('Chrome 当前没有窗口：先打开一个 Chrome 窗口，才能检查/使用「允许 Apple 事件中的 JavaScript」。');
  const info = {
    chrome: {
      version,
      pids: real,
      instances: real.length,
      userInstances: cls.user.length,
      automationInstances: cls.automation.length,
      windows,
      active,
      jsEnabled,
    },
    warnings,
  };
  return cacheSet('info', info, 500); // Argon P1-1：1500ms → 500ms，避免跨交互步读到旧 URL
}

/**
 * 列出所有标签页（缓存 600ms）。
 * 优化：每个窗口用 `URL of every tab` / `title of every tab` / `active tab index` 三次批量取值，
 * 替代「每标签 4 次属性访问」——6 个标签：25 次 Apple Event → 5 次。
 */
function listTabs(options) {
  const o = options || {};
  const cached = o.force ? undefined : cacheGet('tabs', 600);
  if (cached) return cached;
  const script = `set d9 to ASCII character 9
set d10 to ASCII character 10
set out to ""
tell application \"${APP_NAME}\"
  set nw to count windows
  repeat with wi from 1 to nw
    set wURLs to URL of every tab of window wi
    set wTitles to title of every tab of window wi
    set act to active tab index of window wi
    repeat with ti from 1 to count of wURLs
      set out to out & (wi as text) & d9 & (ti as text) & d9 & (act as text) & d9 & ((item ti of wTitles) as text) & d9 & ((item ti of wURLs) as text) & d10
    end repeat
  end repeat
end tell
return out`;
  const out = osa(script, 15000, 'tabs');
  const tabs = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 5) continue;
    const win = parseInt(parts[0], 10);
    const idx = parseInt(parts[1], 10);
    const act = parseInt(parts[2], 10);
    tabs.push({
      window: win,
      index: idx,
      title: parts.slice(3, parts.length - 1).join('\t'),
      url: parts[parts.length - 1],
      active: win === 1 && idx === act,
    });
  }
  return cacheSet('tabs', tabs, 600);
}

/** 激活 Chrome 并切到匹配的标签页；match 可以是 URL/title 子串，或 '1.3'（窗口.标签） */
function focusTab(match) {
  // 注：子串定位使用 listTabs({ force: true })，避免用缓存里的旧标签索引切错页（Argon P1-1）
  if (!match) {
    osa(`tell application "${APP_NAME}" to activate`, 8000, 'activate');
    cacheDel('info');
    return getInfo({ force: true }).chrome.active;
  }
  const target = String(match);
  const idx = target.match(/^(\d+)\.(\d+)$/);
  let win;
  let tab;
  if (idx) {
    win = parseInt(idx[1], 10);
    tab = parseInt(idx[2], 10);
  } else {
    const tabs = listTabs({ force: true });
    const found = tabs.find((t) => t.url.includes(target) || t.title.includes(target));
    if (!found) {
      const err = new RealChromeError('NO_SUCH_TAB', `没有找到匹配的标签页：${target}`);
      err.hint = buildHint('NO_SUCH_TAB');
      throw err;
    }
    win = found.window;
    tab = found.index;
  }
  // 一次脚本：置前 + 切标签 + 返回目标页 URL/标题（不再额外 getInfo）
  const d9 = 'ASCII character 9';
  const script = `set d9 to ${d9}
tell application \"${APP_NAME}\"
  activate
  set active tab index of window ${win} to ${tab}
  set index of window ${win} to 1
  set u to URL of active tab of front window
  set t to title of active tab of front window
end tell
return u & d9 & t`;
  const out = osa(script, 12000, 'focus');
  const parts = out.split('\t');
  cacheDel('tabs');
  cacheDel('info');
  return { url: parts[0] || '', title: parts[1] || '' };
}

/** 关闭标签页：match 为 '窗口.标签' 或 URL/title 子串 */
function closeTab(match) {
  if (!match) throw new RealChromeError('BAD_ARG', 'close-tab 需要标签页（1.2 或 URL/标题子串）');
  const s = String(match);
  const idx = s.match(/^(\d+)\.(\d+)$/);
  let target = null;
  if (idx) target = { window: parseInt(idx[1], 10), index: parseInt(idx[2], 10) };
  else {
    const tabs = listTabs({ force: true });
    const found = tabs.find((t) => t.url.includes(s) || t.title.includes(s));
    if (!found) throw new RealChromeError('NO_SUCH_TAB', '没有找到匹配的标签页：' + s);
    target = { window: found.window, index: found.index };
  }
  osa(`tell application "${APP_NAME}"
  close tab ${target.index} of window ${target.window}
end tell`, 10000, 'close-tab');
  invalidateTabCaches();
  return { ok: true, closed: target };
}

/** 在新标签打开 URL（保持用户已有登录态） */
function openUrl(url) {
  const safe = String(url).replace(/"/g, '\\"');
  osa(`tell application "${APP_NAME}"
  activate
  if (count of windows) = 0 then make new window
  open location "${safe}"
end tell`, 20000, 'open');
  invalidateTabCaches();
  return getInfo({ force: true }).chrome.active;
}

/** 读取当前 active tab 的紧凑快照 */
function getState(opts) {
  const o = opts || {};
  const data = runJs(extractorSource(o), { timeout: 40000 });
  return formatSnapshot(data, o);
}

/**
 * act（2026-11-16 新增）：在**一次** AppleScript 往返里按顺序执行多个同步交互动作。
 *
 * 为什么有效：每个动作单独调用都要 1 次 osascript 进程（~60ms）+ 1 次 Apple Event（~35ms）；
 * 把 click+type+press+scroll 合并到一次页内 eval，往返数从 N 降到 1。
 * 限制（同步执行，必须不用 await）：动作之间不做网络等待；需要等页面刷新时，把 `waitMs`（总线忙等，≤300ms）
 * 或后续单独的 state/run 步骤放在外面。导航类点击（跳转到新页面）之后同一批里的后续动作会失败，属预期。
 */
function act(actions, options) {
  const o = options || {};
  const list = Array.isArray(actions) ? actions.slice(0, 20) : [];
  if (!list.length) throw new RealChromeError('BAD_ARG', 'act 需要非空 actions 数组');
  // Argon 解答 2：includeState 默认 true（几乎零成本，保证动作后总有最新快照）
  const wantState = o.includeState !== false;
  const snapSource = wantState ? extractorSource({ mode: o.mode, sectionId: o.sectionId, page: o.page, pageSize: o.pageSize, maxElements: o.maxElements }) : null;
  const js = `(() => {
  const ACTS = ${JSON.stringify(list)};
  const sleepSync = (ms) => { const end = Date.now() + Math.min(300, Math.max(0, ms | 0)); while (Date.now() < end) { /* busy wait */ } };
  const findEl = (ref) => {
    const r = String(ref || '').replace(/^@/, '');
    if (!r) return null;
    return window.__sb?.refs?.get(r)?.deref()
      || document.querySelector('[data-sb-ref="' + CSS.escape(r) + '"]')
      || document.querySelector('[data-sb-real-ref="' + CSS.escape(r) + '"]');
  };
  const out = [];
  const startHref = location.href;
  for (const a of ACTS) {
    const op = String(a.op || '').toLowerCase();
    // 导航守卫：前一动作已改变 URL → 后续动作在旧 DOM 上无意义，立即停止
    if (location.href !== startHref) { out.push({ op, ok: false, error: 'STOPPED_BY_NAVIGATION' }); break; }
    try {
      if (op === 'click') {
        const el = findEl(a.ref);
        if (!el) { out.push({ op, ok: false, error: 'BAD_REF' }); break; }
        try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
        const rect = el.getBoundingClientRect();
        const evOpts = { bubbles: true, cancelable: true, view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
        for (const t of ['pointerover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          try { el.dispatchEvent(t.startsWith('pointer') ? new PointerEvent(t, evOpts) : new MouseEvent(t, evOpts)); } catch (_) {}
        }
        try { el.click(); } catch (_) {}
        out.push({ op, ok: true, ref: a.ref });
      } else if (op === 'type') {
        const el = findEl(a.ref);
        if (!el) { out.push({ op, ok: false, error: 'BAD_REF' }); break; }
        try { el.focus(); } catch (_) {}
        if (el.isContentEditable) {
          // 富文本：replace 全选、append 折叠末尾（与 type() 语义一致）
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            if (a.mode === 'append') range.collapse(false);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand('insertText', false, String(a.text == null ? '' : a.text));
          } catch (_) {
            el.textContent = (a.mode === 'append' ? (el.textContent || '') : '') + String(a.text == null ? '' : a.text);
          }
          out.push({ op, ok: true, ref: a.ref, mode: a.mode === 'append' ? 'append' : 'replace', editable: true });
          if (a.waitMs) sleepSync(a.waitMs);
          continue;
        }
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : (el instanceof HTMLInputElement ? HTMLInputElement.prototype : null);
        const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
        const appendMode = a.mode === 'append';
        const oldVal = String(el.value == null ? '' : el.value);
        const next = appendMode ? oldVal + String(a.text == null ? '' : a.text) : String(a.text == null ? '' : a.text);
        try { if (el._valueTracker) el._valueTracker.setValue(oldVal); } catch (_) {}
        if (desc && desc.set) desc.set.call(el, next); else el.value = next;
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: String(a.text == null ? '' : a.text) })); } catch (_) { el.dispatchEvent(new Event('input', { bubbles: true })); }
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (a.submit) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
          const form = el.form || el.closest('form');
          if (form) { try { if (form.requestSubmit) form.requestSubmit(); else form.submit(); } catch (_) {} }
        }
        out.push({ op, ok: true, ref: a.ref, valueLen: String(el.value == null ? '' : el.value).length });
      } else if (op === 'press') {
        const el = document.activeElement || document.body;
        const key = String(a.key || 'Enter');
        for (const t of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new KeyboardEvent(t, { key, code: key, bubbles: true, cancelable: true }));
        if (key === 'Enter' || key === 'NumpadEnter') {
          const form = el.form || (el.closest && el.closest('form'));
          if (form) { try { if (form.requestSubmit) form.requestSubmit(); else form.submit(); } catch (_) {} }
        }
        out.push({ op, ok: true, key });
      } else if (op === 'scroll') {
        const dy = Number(a.dy) === 0 ? window.innerHeight : Number(a.dy);
        window.scrollBy(0, dy);
        out.push({ op, ok: true, scrollY: Math.round(window.scrollY) });
      } else if (op === 'wait') {
        sleepSync(a.ms || 100);
        out.push({ op, ok: true, ms: a.ms || 100 });
      } else {
        out.push({ op, ok: false, error: 'UNKNOWN_OP' });
      }
    } catch (e) {
      out.push({ op, ok: false, error: String((e && e.message) || e) });
      break;
    }
    if (a.waitMs) sleepSync(a.waitMs);
  }
  const base = { ok: out.every((x) => x.ok), actions: out, url: location.href, title: document.title,
    stoppedByNavigation: typeof startHref === 'string' && location.href !== startHref };
` + (snapSource ? `  base.snapshotData = (${snapSource});` : '') + `
  return base;
})()`;
  const res = runJs(js, { timeout: o.timeout || 40000, opName: o.includeState ? 'act+state' : 'act' });
  invalidateTabCaches(); // Argon P1-1
  if (!res || !res.ok) {
    const failed = (res && res.actions || []).find((x) => !x.ok) || { error: 'UNKNOWN' };
    const err = new RealChromeError(failed.error === 'BAD_REF' ? 'BAD_REF' : 'INTERNAL',
      `act 失败（${failed.op}: ${failed.error}）`, );
    err.actions = res && res.actions;
    if (err.code === 'BAD_REF') err.hint = buildHint('BAD_REF');
    throw err;
  }
  const out = { ok: true, actions: res.actions, url: res.url, title: res.title, mode: 'real-chrome' };
  if (res.snapshotData) Object.assign(out, formatSnapshot(res.snapshotData, { maxChars: o.maxChars }));
  return out;
}

/**
 * JS click（Argon P1 改造）：遮挡检测 + 完整事件序列 + 动作后 150ms 微状态 Diff
 *   - elementFromPoint 命中非目标（含其祖先/后代）→ ELEMENT_OBSCURED（不盲点）
 *   - 事件序列 pointerover→mouseover→pointerdown→mousedown→focus→pointerup→mouseup→click（composed: true）
 *   - 返回 effects: { urlChanged, titleChanged, focusMovedTo, modalOpened, domMutations, ariaLive }
 *     零变化时附 warning: 'NO_OBSERVABLE_EFFECT'（不代表失败，但调用方必须重新 state 判断）
 */
function click(ref, options) {
  const o = options || {};
  const r = normalizeRef(ref);
  // Argon P1-3：页内为同步求值，长忙等会冻结事件循环导致漏检异步变更 → 默认只等 30ms，
  // 明确约定「SPA 异步更新请随后再 state 确认」，需要更长等待时用 settleMs 显式传入。
  const waitMs = Math.max(0, Math.min(300, Number(o.settleMs !== undefined ? o.settleMs : 30)));
  const js = `(() => {
  const r = ${JSON.stringify(r)};
  const WAIT = ${waitMs};
  const el = window.__sb?.refs?.get(r)?.deref()
    || document.querySelector('[data-sb-ref="' + CSS.escape(r) + '"]')
    || document.querySelector('[data-sb-real-ref="' + CSS.escape(r) + '"]');
  if (!el) return { ok: false, code: 'STALE_REF' };
  if (!el.isConnected) return { ok: false, code: 'STALE_REF' };
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  // 遮挡检测
  let top = null;
  try { top = document.elementFromPoint(cx, cy); } catch (_) {}
  if (top && top !== el && !el.contains(top) && !top.contains(el)) {
    const desc = (top.tagName || '?') + (top.id ? '#' + top.id : '') + (top.className && typeof top.className === 'string' ? '.' + top.className.split(/\s+/).slice(0, 2).join('.') : '');
    return { ok: false, code: 'ELEMENT_OBSCURED', blockedBy: desc.slice(0, 120) };
  }
  const before = {
    url: location.href,
    title: document.title,
    active: document.activeElement ? (document.activeElement.getAttribute('data-sb-ref') || document.activeElement.tagName) : null,
    modals: document.querySelectorAll('[role="dialog"],dialog[open],[aria-modal="true"]').length,
    live: Array.from(document.querySelectorAll('[role="alert"],[aria-live]')).map((n) => (n.innerText || '').slice(0, 80)).join('|'),
    textLen: (document.body ? document.body.innerText || '' : '').length,
    nodes: document.querySelectorAll('*').length,
  };
  const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  const fire = (type) => {
    try {
      if (type.startsWith('pointer')) el.dispatchEvent(new PointerEvent(type, opts));
      else if (type === 'focus') { try { el.focus(); } catch (_) {} }
      else el.dispatchEvent(new MouseEvent(type, opts));
    } catch (_) {}
  };
  for (const t of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup']) fire(t);
  try { el.click(); } catch (_) {}
  // 等微状态稳定（同步忙等，保持单次 AppleScript 往返）
  // 同步忙等：MutationObserver 回调在同一任务内不会触发，改用同步 DOM 签名对比
  const end = Date.now() + WAIT;
  while (Date.now() < end) { /* busy wait */ }
  const after = {
    url: location.href,
    title: document.title,
    active: document.activeElement ? (document.activeElement.getAttribute('data-sb-ref') || document.activeElement.tagName) : null,
    modals: document.querySelectorAll('[role="dialog"],dialog[open],[aria-modal="true"]').length,
    live: Array.from(document.querySelectorAll('[role="alert"],[aria-live]')).map((n) => (n.innerText || '').slice(0, 80)).join('|'),
    textLen: (document.body ? document.body.innerText || '' : '').length,
    nodes: document.querySelectorAll('*').length,
  };
  const effects = {
    urlChanged: before.url !== after.url,
    titleChanged: before.title !== after.title,
    focusMovedTo: before.active !== after.active ? after.active : null,
    modalOpened: after.modals > before.modals,
    domTextChanged: after.textLen !== before.textLen,
    nodeCountDelta: after.nodes - before.nodes,
    ariaLive: after.live !== before.live ? after.live.slice(0, 200) : null,
  };
  const changed = effects.urlChanged || effects.titleChanged || effects.focusMovedTo || effects.modalOpened
    || effects.domTextChanged || effects.nodeCountDelta !== 0 || effects.ariaLive;
  return { ok: true, url: after.url, title: after.title, effects, changed: Boolean(changed) };
})()`;
  const res = runJs(js, { timeout: o.timeout || 30000, opName: 'click' });
  if (!res || !res.ok) {
    const code = (res && res.code) || 'INTERNAL';
    const err = new RealChromeError(code === 'ELEMENT_OBSCURED' ? 'ELEMENT_OBSCURED' : 'BAD_REF',
      code === 'ELEMENT_OBSCURED'
        ? `元素被遮挡（命中 ${res.blockedBy || '其它元素'}），未执行点击`
        : `真实 Chrome 点击失败：${code}`);
    if (code === 'ELEMENT_OBSCURED') err.hint = '元素被浮层/吸顶栏遮挡：先关闭弹窗或滚动页面，再 state() 重新取 ref。';
    throw err;
  }
  invalidateTabCaches(); // Argon P1-1：页面可能已导航/换标签
  const out = { ok: true, url: res.url, title: res.title, effects: res.effects, mode: 'real-chrome' };
  if (!res.changed) out.warning = 'NO_OBSERVABLE_EFFECT';
  return out;
}

/**
 * JS type（Argon P1 改造）：
 *   - 默认 mode='replace'（原实现是追加）；兼容 'append'
 *   - React 受控组件：先重置 el._valueTracker，再用 native setter 赋值
 *   - contenteditable 富文本（Quill/ProseMirror/Lexical）：focus + selectAll + execCommand('insertText')
 *   - 派发 InputEvent('input', { inputType: 'insertText' }) + change；submit 时 Enter + requestSubmit
 */
function type(ref, text, opts) {
  const r = normalizeRef(ref);
  const o = opts || {};
  const payload = {
    ref: r,
    text: String(text == null ? '' : text),
    mode: o.mode === 'append' ? 'append' : (o.append === true ? 'append' : 'replace'),
    submit: o.submit === true,
  };
  const js = `(() => {
  const p = ${JSON.stringify(payload)};
  const el = window.__sb?.refs?.get(p.ref)?.deref()
    || document.querySelector('[data-sb-ref="' + CSS.escape(p.ref) + '"]')
    || document.querySelector('[data-sb-real-ref="' + CSS.escape(p.ref) + '"]');
  if (!el) return { ok: false, code: 'STALE_REF' };
  try { el.scrollIntoView({ block: 'center' }); } catch (_) {}
  try { el.focus(); } catch (_) {}
  const isEditable = el.isContentEditable === true;
  if (isEditable) {
    // 富文本（Argon P1-2 修正）：replace → 全选后 insertText；append → 光标折叠到末尾再插入
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      if (p.mode === 'append') {
        range.selectNodeContents(el);
        range.collapse(false); // 折叠到内容末尾
      } else {
        range.selectNodeContents(el);
      }
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, p.text);
      if (p.mode === 'replace') {
        // execCommand 在部分编辑器里是插入而非替换：再兜底一次全量替换
        const cur = (el.innerText || '');
        if (cur.trim() !== p.text.trim()) {
          el.textContent = p.text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: p.text }));
        }
      }
    } catch (_) {
      el.textContent = p.mode === 'append' ? (el.textContent || '') + p.text : p.text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: p.text }));
    }
  } else {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : (el instanceof HTMLInputElement ? HTMLInputElement.prototype : null);
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    const old = String(el.value == null ? '' : el.value);
    const next = p.mode === 'append' ? old + p.text : p.text;
    // React 受控组件：重置值跟踪器，否则 React 认为值没变、不回写
    try { if (el._valueTracker) el._valueTracker.setValue(old); } catch (_) {}
    if (desc && desc.set) desc.set.call(el, next); else el.value = next;
    try { el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: p.text })); } catch (_) { el.dispatchEvent(new Event('input', { bubbles: true })); }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (p.submit) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    const form = el.form || el.closest('form');
    if (form) { try { if (form.requestSubmit) form.requestSubmit(); else form.submit(); } catch (_) {} }
  }
  const cur = el.isContentEditable ? (el.innerText || '') : String(el.value == null ? '' : el.value);
  return { ok: true, mode: p.mode, editable: isEditable, valueLen: cur.length, url: location.href, title: document.title };
})()`;
  const res = runJs(js, { timeout: o.timeout || 30000, opName: 'type' });
  if (!res || !res.ok) {
    const err = new RealChromeError('BAD_REF', '真实 Chrome 输入失败：' + ((res && res.code) || 'UNKNOWN'));
    throw err;
  }
  invalidateTabCaches();
  return { ok: true, url: res.url, title: res.title, mode: res.mode, editable: res.editable, valueLen: res.valueLen };
}

/** 键盘按键（dispatch 到当前焦点元素；Enter 会尝试提交表单） */
function press(key) {
  const k = String(key || 'Enter');
  const js = `(() => {
  const el = document.activeElement || document.body;
  const ev = (type) => new KeyboardEvent(type, { key: ${JSON.stringify(k)}, code: ${JSON.stringify(k)}, bubbles: true, cancelable: true });
  el.dispatchEvent(ev('keydown'));
  el.dispatchEvent(ev('keypress'));
  el.dispatchEvent(ev('keyup'));
  if (${JSON.stringify(k === 'Enter')}) {
    const form = el.form || (el.closest && el.closest('form'));
    if (form) { try { if (form.requestSubmit) form.requestSubmit(); else form.submit(); } catch (_) {} }
  }
  return { ok: true, url: location.href, title: document.title };
})()`;
  const res = runJs(js);
  invalidateTabCaches(); // Enter 可能提交表单/跳转，与 click/type 语义一致（Argon T011 建议 1）
  return { ok: true, url: res.url, title: res.title, key: k };
}

/** 当前页 origin 协议（file:// 页面不能发同步 XHR 到 localhost，需回退 Base64 通道） */
function rcEvalProtocol() {
  try {
    const r = runJs('location.protocol', { timeout: 8000, opName: 'protocol' });
    return r || 'http:';
  } catch (_) {
    return 'http:';
  }
}

/**
 * 上传本地文件（真实 Chrome 模式，v2）：
 * - 通道 A（<=15MB）：Node 读取文件 → Base64 分块注入内存 → 页面内还原 File/DataTransfer，无视 CSP。
 * - 超过上限（HTTP 桥 20MB / Base64 15MB）：直接 FILE_TOO_LARGE，请用户手动选择文件。
 *
 * 兼容调用方式：
 *   upload(filePath, selector?, opts?)
 *   upload({ filePath, selector?, ref?, mimeType?, maxDirectBytes?, allowHttpFallback? }, selector?, opts?)
 */
async function upload(filePathOrParams, selector, opts) {
  const crypto = require('crypto');
  const httpLib = require('http');
  const fsPromises = require('fs').promises;

  const params = (filePathOrParams && typeof filePathOrParams === 'object' && !Array.isArray(filePathOrParams))
    ? Object.assign({}, filePathOrParams)
    : { filePath: filePathOrParams, selector: selector };
  if (opts && typeof opts === 'object') Object.assign(params, opts);
  if (selector !== undefined && params.selector === undefined) params.selector = selector;

  const filePath = params.filePath;
  const ref = params.ref || null;
  const sel = params.selector || null;
  const explicitMime = params.mimeType || null;
  const maxDirectBytes = Number(params.maxDirectBytes) || (15 * 1024 * 1024);
  const allowHttpFallback = params.allowHttpFallback === true;

  const MIME_MAP = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain',
    '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.zip': 'application/zip',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  const guessMimeType = (fp, explicit) => {
    if (explicit) return explicit;
    const ext = path.extname(fp).toLowerCase();
    return MIME_MAP[ext] || 'application/octet-stream';
  };
  const fail = (code, message, hint) => {
    const err = new RealChromeError(code, message);
    err.hint = hint || '';
    throw err;
  };

  if (!filePath || typeof filePath !== 'string') {
    fail('BAD_FILE', 'upload 需要 filePath');
  }
  const abs = path.resolve(filePath);
  let stat;
  try { stat = await fsPromises.stat(abs); } catch (e) {
    fail('BAD_FILE', `文件不存在：${abs}`);
  }
  if (!stat.isFile()) fail('BAD_FILE', `不是普通文件：${abs}`);

  const fileName = path.basename(abs);
  const mimeType = guessMimeType(abs, explicitMime);

  // 预检目标 input[type=file]
  const precheckRes = await runJs(`(() => {
    const refAttr = ${JSON.stringify(ref ? String(ref).replace(/^@/, '') : null)};
    const sel = ${JSON.stringify(sel)};
    let el = null;
    if (refAttr) {
      el = window.__sb?.refs?.get(refAttr)?.deref() || document.querySelector('[data-sb-ref="' + CSS.escape(refAttr) + '"]') || document.querySelector('[data-sb-real-ref="' + CSS.escape(refAttr) + '"]');
    } else if (sel) {
      el = document.querySelector(sel);
    } else {
      const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
      if (inputs.length === 1) el = inputs[0];
      else if (inputs.length > 1) return { ok: false, code: 'AMBIGUOUS_FILE_INPUT', count: inputs.length };
    }
    if (!el) return { ok: false, code: 'FILE_INPUT_NOT_FOUND' };
    if (el.tagName !== 'INPUT' || (el.type || '').toLowerCase() !== 'file') return { ok: false, code: 'TARGET_NOT_FILE_INPUT', tag: el.tagName };
    return { ok: true, multiple: Boolean(el.multiple), accept: el.accept || '' };
  })()`);
  if (!precheckRes || !precheckRes.ok) {
    const code = (precheckRes && precheckRes.code) || 'FILE_INPUT_NOT_FOUND';
    fail(code === 'AMBIGUOUS_FILE_INPUT' ? 'BAD_REF' : 'BAD_REF', '无法定位 file input：' + code, code === 'AMBIGUOUS_FILE_INPUT' ? `找到 ${precheckRes.count} 个 file input，请传 ref 或 selector` : '请先 state() 查看页面');
  }

  // 通道 0（2026-11-16 新增，最快）：本地 localhost HTTP + 页内「异步 fetch + 短轮询」。
  // 旧通道 A 对 1.7MB 文件要 3+N 次 AppleScript 往返（≈0.8–1.5s）；这里通常 2 次（start + 1 次确认）。
  // 注意：不能用同步 XHR——跨端口会被 Chrome 阻塞导致 AppleScript 挂死（实测 ETIMEDOUT），
  // file:// 页面也不允许请求 http://127.0.0.1，这两种情况自动回退通道 A。
  let lastBridgeError = null;
  let pageProtocol = 'http:';
  try { pageProtocol = String(rcEvalProtocol()); } catch (_) { pageProtocol = 'http:'; }
  const useHttpBridge = params.transport !== 'base64'
    && pageProtocol !== 'file:'
    && stat.size <= (Number(params.maxHttpBridgeBytes) || 20 * 1024 * 1024); // Argon 解答 4：64MB → 20MB
  if (useHttpBridge) {
    // Argon 解答 4：一次性路径 token + 单次消费锁 + Origin 精确匹配
    const pathToken = require('crypto').randomBytes(16).toString('hex');
    let served = false;
    let pageOrigin = '*';
    try {
      const o = runJs('location.origin', { timeout: 8000, opName: 'origin' });
      if (o && typeof o === 'string' && /^https?:\/\//.test(o)) pageOrigin = o;
    } catch (_) { /* 保持 * */ }
    const server = httpLib.createServer((req, res) => {
      const corsHeaders = {
        'access-control-allow-origin': pageOrigin,
        'access-control-allow-private-network': 'true',
        'vary': 'Origin',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...corsHeaders,
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': '*',
          'access-control-max-age': '600',
        });
        res.end();
        return;
      }
      // 路径鉴权：仅 /<32 hex> 且只服务一次
      if (req.method !== 'GET' || req.url !== `/${pathToken}`) { res.writeHead(404); res.end(); return; }
      if (served) { res.writeHead(410); res.end(); return; }
      served = true;
      res.writeHead(200, {
        ...corsHeaders,
        'content-type': mimeType,
        'cache-control': 'no-store',
        'content-length': stat.size,
      });
      const stream = fs.createReadStream(abs);
      stream.pipe(res);
      res.on('finish', () => { try { server.close(); } catch (_) { /* ignore */ } });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const fileUrl = `http://127.0.0.1:${port}/${pathToken}`;
    try {
      const started = await runJs(`(() => {
  const P = ${JSON.stringify({ url: fileUrl, name: fileName, mime: mimeType, sel, ref: ref ? String(ref).replace(/^@/, '') : null })};
  window.__sbUp = null;
  (async () => {
    try {
      const r = await fetch(P.url, { cache: 'no-store' });
      if (!r.ok) { window.__sbUp = { ok: false, error: 'FETCH_HTTP_' + r.status }; return; }
      const buf = await r.arrayBuffer();
      const f = new File([buf], P.name, { type: P.mime });
      const dt = new DataTransfer();
      dt.items.add(f);
      let el = null;
      if (P.ref) el = window.__sb?.refs?.get(P.ref)?.deref() || document.querySelector('[data-sb-ref="' + CSS.escape(P.ref) + '"]') || document.querySelector('[data-sb-real-ref="' + CSS.escape(P.ref) + '"]');
      else if (P.sel) el = document.querySelector(P.sel);
      else { const inputs = Array.from(document.querySelectorAll('input[type="file"]')); el = inputs.length ? inputs[0] : null; }
      if (!el) { window.__sbUp = { ok: false, error: 'FILE_INPUT_NOT_FOUND' }; return; }
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      window.__sbUp = { ok: true, name: f.name, size: f.size, type: f.type, count: el.files.length };
    } catch (e) { window.__sbUp = { ok: false, error: String((e && e.message) || e) }; }
  })();
  return 'started';
})()`, { timeout: 15000, opName: 'upload-start' });
      if (started !== 'started') throw new RealChromeError('UPLOAD_FAILED', '上传启动异常：' + JSON.stringify(started));
      // Argon P1-4：连接被挂起时不能死等 60s。前 3 秒密集轮询（localhost 正常 <200ms 完成），
      // 3 秒内既没完成、页内又已报错 → 立即按可回退处理；3 秒后仍未完成再给到 20s 上限。
      const bridgeT0 = Date.now();
      let res = null;
      while (Date.now() - bridgeT0 < 15000) {
        res = await runJs('window.__sbUp', { timeout: 15000, opName: 'upload-poll' });
        if (res) break;
        if (Date.now() - bridgeT0 > 3000) {
          const e = new RealChromeError('UPLOAD_FAILED', '本地 HTTP 桥 3s 无响应（可能被 PNA/CSP/防火墙挂起），回退 Base64 通道');
          e.fallbackable = true;
          throw e;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      if (!res) {
        const e = new RealChromeError('UPLOAD_FAILED', '上传超时（60s）：页面未回传结果');
        e.fallbackable = true;
        throw e;
      }
      if (!res.ok) {
        if (res.error === 'FILE_INPUT_NOT_FOUND') fail('BAD_REF', '无法定位 file input', '请先 state() 查看页面');
        // 页面内 fetch 被 CSP connect-src / Mixed Content 拦截 → 标记可回退（Argon P1）
        const e = new RealChromeError('CSP_UPLOAD_BLOCKED', '页内 fetch 被拦截（可能是页面 CSP connect-src 或 Mixed Content）：' + res.error);
        e.fallbackable = true;
        throw e;
      }
      return { ok: true, uploaded: { name: res.name, size: res.size, type: res.type, count: res.count }, transport: 'http-bridge', mode: 'real-chrome' };
    } catch (bridgeErr) {
      // 只有「可回退」的错误才切 Base64 分片通道；其它（BAD_REF 等）直接抛出
      if (!bridgeErr || bridgeErr.fallbackable !== true) throw bridgeErr;
      if (stat.size > (Number(params.maxDirectBytes) || 15 * 1024 * 1024)) throw bridgeErr;
      params.transport = 'base64'; // 落到下方通道 A
      lastBridgeError = bridgeErr;
    } finally {
      try { server.close(); } catch (_) { /* ignore */ }
    }
  }

  // 通道 A：Base64 直传
  if (stat.size <= maxDirectBytes) {
    const fileBuf = await fsPromises.readFile(abs);
    const base64Full = fileBuf.toString('base64');
    const uploadId = 'up_' + crypto.randomBytes(6).toString('hex');
    const CHUNK_SIZE = 512 * 1024;
    try {
      await runJs(`(() => { window.__sbUploads = window.__sbUploads || {}; window.__sbUploads[${JSON.stringify(uploadId)}] = []; return true; })()`);
      for (let offset = 0; offset < base64Full.length; offset += CHUNK_SIZE) {
        const chunk = base64Full.slice(offset, offset + CHUNK_SIZE);
        await runJs(`(() => { window.__sbUploads[${JSON.stringify(uploadId)}].push(${JSON.stringify(chunk)}); return true; })()`);
      }
      const commitRes = await runJs(`(() => {
        const uid = ${JSON.stringify(uploadId)};
        const refAttr = ${JSON.stringify(ref ? String(ref).replace(/^@/, '') : null)};
        const sel = ${JSON.stringify(sel)};
        const fName = ${JSON.stringify(fileName)};
        const fMime = ${JSON.stringify(mimeType)};
        try {
          const chunks = window.__sbUploads?.[uid];
          if (!chunks) return { ok: false, error: 'UPLOAD_BUFFER_MISSING' };
          const b64 = chunks.join('');
          const binaryStr = atob(b64);
          const len = binaryStr.length;
          const bytes = new Uint8Array(len);
          for (let i = 0; i < len; i++) bytes[i] = binaryStr.charCodeAt(i);
          let el = null;
          if (refAttr) {
            el = window.__sb?.refs?.get(refAttr)?.deref() || document.querySelector('[data-sb-ref="' + CSS.escape(refAttr) + '"]') || document.querySelector('[data-sb-real-ref="' + CSS.escape(refAttr) + '"]');
          } else if (sel) {
            el = document.querySelector(sel);
          } else {
            el = document.querySelector('input[type="file"]');
          }
          if (!el) return { ok: false, error: 'FILE_INPUT_DETACHED' };
          const file = new File([bytes], fName, { type: fMime, lastModified: Date.now() });
          const dt = new DataTransfer();
          dt.items.add(file);
          el.files = dt.files;
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          return { ok: true, channel: 'base64_direct', fileName: fName, size: bytes.byteLength, mimeType: fMime, attachedCount: el.files?.length || 0 };
        } finally {
          if (window.__sbUploads) delete window.__sbUploads[uid];
        }
      })()`);
      if (!commitRes || !commitRes.ok) {
        fail('UPLOAD_FAILED', '页内上传失败：' + ((commitRes && commitRes.error) || 'unknown'), '刷新 state 后重试');
      }
      const outA = { ok: true, uploaded: { name: commitRes.fileName, size: commitRes.size, type: commitRes.mimeType, count: commitRes.attachedCount }, mode: commitRes.channel, channel: commitRes.channel, fileName: commitRes.fileName, size: commitRes.size, mimeType: commitRes.mimeType, attachedCount: commitRes.attachedCount };
      if (lastBridgeError) { outA.fallbackFrom = lastBridgeError.code; outA.fallbackReason = lastBridgeError.message; }
      return outA;
    } catch (err) {
      try { await runJs(`(() => { if (window.__sbUploads) delete window.__sbUploads[${JSON.stringify(uploadId)}]; })()`); } catch (_) {}
      if (err instanceof RealChromeError) throw err;
      fail('UPLOAD_FAILED', '上传注入失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  // 通道 B 已移除（Argon P1-3：旧实现向同步 runJs 传 async IIFE，100% 失败）。
  // 超过 HTTP 桥上限或不允许桥接时，明确报错让用户手动上传，不做"看起来能跑"的死代码。
  fail('FILE_TOO_LARGE',
    `文件 "${fileName}" (${(stat.size / (1024 * 1024)).toFixed(2)} MB) 超过自动上传上限`,
    '请让用户在 Chrome 中手动选择该文件；或先用较小文件/压缩后重试（当前限制：HTTP 桥 20MB / Base64 15MB）');
}

/**
 * 批量执行多步（2026-11-16 新增）：一次调用内跑完 state→click→type→state…
 * 收益：CLI 侧省掉每步的 node 启动（~40ms）+ osascript 进程（~60ms）与重复的 info/tabs 查询；
 * MCP 侧一次工具调用代替 N 次（也减少桌面端的人工确认次数）。
 *
 * steps: [{ op:'state', mode?, sectionId?, maxChars?, includeSnapshot? },
 *         { op:'click', ref }, { op:'type', ref, text, clear?, submit? }, { op:'press', key },
 *         { op:'eval', expression }, { op:'focus', target }, { op:'open', url },
 *         { op:'tabs' }, { op:'info' }, { op:'sleep', ms }, { op:'upload', file, selector? },
 *         { op:'screenshot', path? }]
 * 失败默认中断（与「报错即停」一致）；某步可写 continueOnError:true 继续。
 */
async function runSteps(steps, options) {
  const o = options || {};
  const list = Array.isArray(steps) ? steps : [];
  const results = [];
  const t0 = Date.now();
  for (let i = 0; i < list.length; i += 1) {
    const step = list[i] || {};
    const op = String(step.op || step.action || '').toLowerCase();
    const started = Date.now();
    try {
      if (!op) throw new RealChromeError('BAD_ARG', `step[${i}] 缺少 op`);
      const value = await execStep(op, step, o);
      // Argon 解答 3：反爬挑战视为硬中断（即使 continueOnError 也不继续）
      if (value && value.challenge && (value.challenge.detected || value.challenge.vendor)) {
        const ch = value.challenge;
        results.push({
          step: i, op, ok: false, ms: Date.now() - started,
          error: { code: 'CHALLENGE_DETECTED', category: 'SECURITY', recoverable: false, nextAction: 'ASK_USER',
            message: `检测到人机验证（${ch.vendor || ch.provider || 'unknown'}）：已停止后续步骤，请人工在 Chrome 中完成验证`,
            hint: ch.hint || buildHint('CHALLENGE_DETECTED') },
          challenge: ch,
        });
        break;
      }
      const item = { step: i, op, ok: true, ms: Date.now() - started };
      if (op === 'click') {
        item.url = value.url;
        item.title = value.title;
        item.effects = value.effects;
        if (value.warning) item.warning = value.warning;
      } else if (op === 'act' && value.snapshot) {
        item.url = value.url;
        item.title = value.title;
        item.actions = value.actions;
        item.stats = value.stats;
        item.challenge = value.challenge || null;
        item.snapshot = value.snapshot;
      } else if (op === 'state') {
        item.url = value.url;
        item.title = value.title;
        item.stats = value.stats;
        item.challenge = value.challenge || null;
        item.snapshot = step.includeSnapshot === false ? undefined : value.snapshot;
      } else if (op === 'tabs') {
        item.tabs = value;
      } else if (op === 'info') {
        item.chrome = value.chrome;
      } else if (op === 'upload') {
        item.uploaded = value.uploaded;
      } else if (op === 'screenshot') {
        item.path = value.path;
      } else if (op === 'eval') {
        item.value = value.value;
      } else if (op !== 'click') {
        item.url = value && value.url;
        item.title = value && value.title;
      }
      results.push(item);
    } catch (err) {
      results.push({
        step: i, op, ok: false, ms: Date.now() - started,
        error: { code: (err && err.code) || 'INTERNAL', message: (err && err.message) || String(err), hint: err && err.hint },
      });
      const READONLY_OPS = new Set(['info', 'tabs', 'state', 'screenshot', 'perf']);
      const allowContinue = step.continueOnError === true && READONLY_OPS.has(op); // 写操作一律报错即停
      if (!allowContinue) break;
    }
  }
  return { ok: results.every((r) => r.ok), steps: results, totalMs: Date.now() - t0, mode: 'real-chrome' };
}

/** runSteps 的单步执行器 */
async function execStep(op, step, o) {
  switch (op) {
    case 'info': return getInfo({ force: step.force === true });
    case 'tabs': return listTabs({ force: step.force === true });
    case 'focus': return focusTab(step.target);
    case 'open': return openUrl(step.url);
    case 'close-tab': return closeTab(step.target);
    case 'state': return getState({
      mode: step.mode, sectionId: step.sectionId, page: step.page, pageSize: step.pageSize,
      maxElements: step.maxElements, maxChars: step.maxChars || o.maxChars,
    });
    case 'act': return act(step.actions, {
      timeout: step.timeout, includeState: step.includeState !== false,
      mode: step.mode, sectionId: step.sectionId, page: step.page, pageSize: step.pageSize,
      maxElements: step.maxElements, maxChars: step.maxChars || o.maxChars,
    });
    case 'click': return click(step.ref);
    case 'type': return type(step.ref, step.text, {
      mode: step.mode, append: step.append === true, clear: step.clear === true, submit: step.submit === true,
    });
    case 'press': return press(step.key);
    case 'upload': return upload(step.file, step.selector, step.opts);
    case 'screenshot': return screenshot(step.path);
    case 'eval': return evalExpr(step.expression);
    case 'activate':
      osa(`tell application "${APP_NAME}" to activate`, 8000, 'activate');
      invalidateTabCaches();
      return { ok: true };
    case 'sleep': {
      const ms = Math.max(0, Math.min(120000, Number(step.ms) || 0));
      await new Promise((r) => setTimeout(r, ms));
      return { ok: true, sleptMs: ms };
    }
    default:
      throw new RealChromeError('BAD_ARG', `未知 op: ${op}`);
  }
}

/** 任意页内 JS（高危：等价于在用户已登录页面执行代码） */
function evalExpr(expression) {
  const js = `(() => { try { const v = eval(${JSON.stringify(String(expression || ''))}); return { ok: true, value: v === undefined ? null : v }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } })()`;
  const res = runJs(js, { timeout: 30000 });
  invalidateTabCaches();
  if (!res || !res.ok) throw new RealChromeError('INTERNAL', '页内 JS 执行失败：' + (res && res.error));
  return res;
}

/** 截取 Chrome 窗口（screencapture 区域截图） */
function screenshot(outPath) {
  const bounds = osa(`tell application "${APP_NAME}" to get bounds of front window`, 8000)
    .trim()
    .split(',')
    .map((s) => parseInt(s.trim(), 10));
  if (bounds.length !== 4 || bounds.some((n) => !Number.isFinite(n))) {
    throw new RealChromeError('NO_WINDOW', '拿不到 Chrome 窗口 bounds（可能没有窗口）');
  }
  const [left, top, right, bottom] = bounds;
  const w = Math.max(1, right - left);
  const h = Math.max(1, bottom - top);
  const target = outPath
    ? path.resolve(outPath)
    : path.join(require('os').homedir(), '.semantic-browser', 'shots', `real-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const r = spawnSync('/usr/sbin/screencapture', ['-x', '-R', `${left},${top},${w},${h}`, target], { encoding: 'utf8' });
  if (r.status !== 0) throw new RealChromeError('INTERNAL', 'screencapture 失败：' + (r.stderr || '').slice(0, 200));
  const st = fs.statSync(target);
  return { ok: true, path: target, width: w, height: h, bytes: st.size };
}

function normalizeRef(ref) {
  const s = String(ref == null ? '' : ref).trim();
  const m = s.match(/^@?e?(\d+)$/i);
  if (!m) {
    const err = new RealChromeError('BAD_REF', `ref 不合法：${JSON.stringify(ref)}（形如 @e3）`);
    err.hint = buildHint('BAD_REF');
    throw err;
  }
  return 'e' + m[1];
}

module.exports = {
  RealChromeError,
  chromeProcesses,
  getInfo,
  listTabs,
  focusTab,
  closeTab,
  openUrl,
  getState,
  click,
  type,
  press,
  evalExpr,
  upload,
  screenshot,
  extractorSource,
  formatSnapshot,
  normalizeRef,
  buildHint,
  // 2026-11-16 性能/批处理 API
  runSteps,
  act,
  getPerf,
  resetPerf,
  chromeVersion,
  invalidateTabCaches,
};
