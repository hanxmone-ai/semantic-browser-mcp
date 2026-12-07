/**
 * lib/actions.js —— 命令实现（ARCHITECTURE.md 第 3/5 节）
 *
 * 由 engine.js 持有 Playwright 生命周期，本模块只实现“拿到页面后做什么”：
 *   - ref 解析：[data-sb-ref="eN"] locator，跨 frame 查找（主 frame + 同源 iframe）
 *     （Playwright CSS 引擎默认穿透 open shadow DOM，所以 shadow 内元素同样可定位）
 *   - click：scrollIntoView → 贝塞尔鼠标轨迹 → 随机停顿 → 点击；被遮挡时重试一次
 *   - type：focus → 可选清空 → 逐字随机节奏输入 → 可选 Enter 提交
 *   - upload：setInputFiles（绝对路径且文件必须存在，否则 BAD_ARG）
 *   - screenshot：默认落 cfg.paths.shots，返回 path/width/height/bytes
 *   - 所有动作返回 {ok:true,...}，错误抛 EngineError(code,message)
 *
 * 安全：type 的输入内容绝不写日志；密码等敏感值不进入任何返回值。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const humanize = require('./humanize');
const { snapshotPage, diffSnapshots, snapshotUrl } = require('./snapshot');
const { detectChallenge } = require('./challenge');

const DEFAULT_TIMEOUT_MS = 15000;

/** 引擎错误：daemon/CLI 直接透传 code */
class EngineError extends Error {
  constructor(code, message) {
    super(message || code || 'INTERNAL');
    this.name = 'EngineError';
    this.code = code || 'INTERNAL';
  }
}

function fail(code, message) {
  throw new EngineError(code, message);
}

function numOr(v, d) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function truncMsg(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function timeoutOf(ctx, args) {
  const actionDefaults = (ctx.cfg && ctx.cfg.actions) || {};
  return Math.max(100, Math.round(numOr(args && args.timeoutMs, numOr(actionDefaults.timeoutMs, DEFAULT_TIMEOUT_MS))));
}

function humanizeOpts(ctx, args) {
  return humanize.resolveHumanize(ctx.cfg, args ? args.humanize : undefined);
}

// ---------- 错误映射（Playwright 文案 -> 契约错误码） ----------

const TARGET_CLOSED_RE = /Target page, context or browser has been closed|Target closed|browser has been closed|Browser has been closed|Connection closed|Protocol error.*closed|The page has been closed/i;
const TIMEOUT_RE = /Timeout \d+ ?ms exceeded|Timeout of \d+ ?ms exceeded|waiting for .*?(to be visible|to be stable|to be attached|to be enabled|to be editable|to be checked)|exceeded while waiting|Timeout (of )?\d+/i;
const NAV_RE = /net::ERR_|NS_ERROR_|Navigation failed|Cannot navigate to invalid URL|frame got detached|frame was detached/i;

/** Playwright/未知异常 -> EngineError */
function mapError(err, fallbackCode) {
  if (err instanceof EngineError) return err;
  const msg = truncMsg((err && err.message) || String(err), 400);
  if (TARGET_CLOSED_RE.test(msg)) return new EngineError('TARGET_CLOSED', msg);
  if (TIMEOUT_RE.test(msg)) return new EngineError('TIMEOUT', msg);
  if (NAV_RE.test(msg)) return new EngineError('NAV_FAILED', msg);
  return new EngineError(fallbackCode || 'INTERNAL', msg || '未知错误');
}

async function titleOf(page) {
  try {
    return String(await page.title());
  } catch (_) {
    return '';
  }
}

async function pageInfo(page, opts) {
  const info = { ok: true, url: page.url(), title: await titleOf(page) };
  if (opts && opts.withChallenge) {
    const challenge = await detectChallenge(page);
    info.challenge = challenge || null;
  }
  return info;
}

// ---------- 参数校验 / ref 解析 ----------

const REF_RE = /^e\d+$/;

function normalizeRef(ref) {
  let r = ref;
  if (typeof r === 'number' && Number.isFinite(r)) r = 'e' + r;
  if (typeof r !== 'string' || !r.trim()) {
    fail('BAD_ARG', '缺少 ref 参数（形如 "e12" 或 "@e12"，请先执行 state 拿最新快照）');
  }
  const id = r.trim().replace(/^@/, '');
  if (!REF_RE.test(id)) fail('BAD_ARG', 'ref 格式无效: ' + ref + '（应为 e12 这样的快照编号）');
  return id;
}

/** 跨 frame 找 [data-sb-ref="eN"]，找不到 -> BAD_REF */
async function findLocator(page, ref) {
  const id = normalizeRef(ref);
  const sel = '[data-sb-ref="' + id + '"]';
  const frames = [];
  try {
    frames.push(page.mainFrame());
  } catch (_) { /* ignore */ }
  try {
    for (const f of page.frames()) if (!frames.includes(f)) frames.push(f);
  } catch (_) { /* ignore */ }
  for (const frame of frames) {
    try {
      const loc = frame.locator(sel);
      const n = await loc.count();
      if (n === 1) return { id: id, locator: loc, frame: frame };
      if (n > 1) return { id: id, locator: loc.first(), frame: frame };
    } catch (_) { /* frame 可能已 detached，继续下一个 */ }
  }
  fail('BAD_REF', '找不到 ref=' + id + '（页面可能已变化或 ref 已过期，请重新 state 获取最新 @eN）');
}

async function prepareLocator(locator, timeout) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: Math.min(timeout, 3000) });
  } catch (_) { /* 滚动失败交给后续 waitFor 暴露真实原因 */ }
  await locator.waitFor({ state: 'visible', timeout: timeout });
}

function normalizeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) fail('BAD_ARG', 'open 需要 url 参数（非空字符串）');
  let s = raw.trim();
  if (/^javascript:/i.test(s) || /^vbscript:/i.test(s)) fail('BAD_ARG', '不允许的 URL scheme: ' + s.split(':')[0]);
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    if (/^[\w.-]+\.[a-zA-Z]{2,}(?:[:/?#]|$)/.test(s)) s = 'https://' + s;
    else fail('BAD_ARG', '无效的 url: ' + raw);
  }
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    fail('BAD_ARG', '无效的 url: ' + raw);
  }
  if (!['http:', 'https:', 'file:', 'data:', 'about:'].includes(u.protocol)) {
    fail('BAD_ARG', '不支持的 URL scheme: ' + u.protocol);
  }
  return u.href;
}

/** 动作后等待稳定（导航中则等 domcontentloaded，有上限，不阻塞） */
async function settle(page, h) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 800 });
  } catch (_) { /* 多数动作不触发导航，不是错误 */ }
  await humanize.sleep(h && h.enabled ? humanize.randInt(40, 120) : 40);
}

async function scrollYOf(page) {
  try {
    return await page.evaluate(function () {
      return Number(window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0);
    });
  } catch (_) {
    return 0;
  }
}

// ---------- 命令实现 ----------

/** open / goto：打开或复用当前标签页 */
async function open(ctx, args) {
  const url = normalizeUrl(args.url);
  const page = await ctx.getPage();
  const waitUntil = ['load', 'domcontentloaded', 'networkidle', 'commit'].includes(args.waitUntil) ? args.waitUntil : 'domcontentloaded';
  const timeout = timeoutOf(ctx, args);
  try {
    await page.goto(url, { waitUntil: waitUntil, timeout: timeout });
  } catch (err) {
    // 失败导航也会在后台收尾（如错误页），等它稳定再返回错误，避免下一条命令撞上 context destroyed
    try { await page.waitForLoadState('domcontentloaded', { timeout: 1500 }); } catch (_) { /* ignore */ }
    throw mapError(err, 'NAV_FAILED');
  }
  // 人机验证/风控挑战页识别：让 agent 立即知道"要人工介入"，而不是继续 headless 重试
  return pageInfo(page, { withChallenge: true });
}

/** state：紧凑快照（支持 diff） */
async function state(ctx, args) {
  let page = await ctx.getPage();
  const snapCfg = (ctx.cfg && ctx.cfg.snapshot) || {};
  const opts = Object.assign({}, snapCfg);
  if (args.maxChars !== undefined) {
    if (!Number.isFinite(args.maxChars)) fail('BAD_ARG', 'maxChars 必须是数字');
    opts.maxChars = args.maxChars;
  }
  if (args.includeText !== undefined) opts.includeText = args.includeText !== false;
  const wantRaw = args.includeRawStats !== false;
  let snap = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      snap = await snapshotPage(page, opts);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const msg = truncMsg((err && err.message) || err, 300);
      // 导航提交瞬间 evaluate 可能被销毁（Failed to navigate / context destroyed），重试一次
      if (attempt === 0 && /Execution context was destroyed|Cannot find context|most likely because of a navigation|context was destroyed/i.test(msg)) {
        await humanize.sleep(150);
        page = await ctx.getPage();
        continue;
      }
      break;
    }
  }
  if (!snap) {
    throw lastErr instanceof EngineError ? lastErr : new EngineError('INTERNAL', '快照失败: ' + truncMsg((lastErr && lastErr.message) || lastErr, 300));
  }
  const store = ctx.pageState(page);
  const prev = typeof args.prevText === 'string' ? args.prevText
    : (typeof args.prev === 'string' ? args.prev : store.lastSnapshot);
  let text = snap.text;
  let stats = Object.assign({}, snap.stats, { mode: 'full' });
  if (args.diff === true && prev) {
    const prevUrl = snapshotUrl(prev);
    const curUrl = page.url();
    if (!prevUrl || prevUrl === curUrl || prevUrl === snapshotUrl(snap.text)) {
      const d = diffSnapshots(prev, text);
      text = d.text;
      stats = Object.assign({}, snap.stats, {
        chars: text.length,
        tokensEst: Math.ceil(text.length / 4),
        mode: 'diff',
        added: d.added,
        removed: d.removed,
      });
    }
  }
  store.lastSnapshot = snap.text;
  if (!wantRaw) {
    delete stats.rawChars;
    delete stats.rawTokensEst;
  }
  // 人机验证/风控挑战页识别（agent 看到 challenge 就应停手转人工）
  const challenge = await detectChallenge(page);
  return {
    ok: true, url: page.url(), title: await titleOf(page),
    snapshot: text, stats: stats, refs: snap.refs,
    challenge: challenge || null,
  };
}

/** click：滚动可见 → 拟人轨迹 → 点击；被遮挡重试一次 */
async function click(ctx, args) {
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  const h = humanizeOpts(ctx, args);
  const { locator } = await findLocator(page, args.ref);
  try {
    await prepareLocator(locator, timeout);
  } catch (err) {
    throw mapError(err, 'TIMEOUT');
  }
  let firstErr = null;
  try {
    if (h.enabled) {
      const box = await locator.boundingBox();
      if (box) {
        const jx = Math.min(6, Math.max(1, box.width * 0.12));
        const jy = Math.min(5, Math.max(1, box.height * 0.12));
        const target = {
          x: box.x + box.width / 2 + humanize.rand(-jx, jx),
          y: box.y + box.height / 2 + humanize.rand(-jy, jy),
        };
        await humanize.humanClick(page, ctx.mouse, target, h);
      } else {
        await locator.click({ timeout: timeout });
      }
    } else {
      await locator.click({ timeout: timeout });
    }
    await settle(page, h);
    return await pageInfo(page);
  } catch (err) {
    firstErr = err;
  }
  // 一次重试：被遮挡/拦截时重新滚动再点
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    await humanize.sleep(120);
    await locator.click({ timeout: timeout });
    await settle(page, h);
    return await pageInfo(page);
  } catch (err2) {
    const mapped = mapError(err2);
    if (mapped.code === 'INTERNAL') {
      const orig = truncMsg((firstErr && firstErr.message) || '', 200);
      throw new EngineError(/intercept|obscur|not visible|not stable/i.test(orig) ? 'TIMEOUT' : 'INTERNAL', truncMsg((err2 && err2.message) || String(err2), 400));
    }
    throw mapped;
  }
}

/** type：聚焦 → 可选清空 → 逐字输入 → 可选提交（不记录输入内容） */
async function type(ctx, args) {
  const page = await ctx.getPage();
  const text = args.text;
  if (typeof text !== 'string') fail('BAD_ARG', 'type 需要 text 字符串');
  if (text.length > 20000) fail('BAD_ARG', 'text 过长（>20000 字符），请分段输入');
  const timeout = timeoutOf(ctx, args);
  const h = humanizeOpts(ctx, args);
  const { locator } = await findLocator(page, args.ref);
  try {
    await prepareLocator(locator, timeout);
  } catch (err) {
    throw mapError(err, 'TIMEOUT');
  }
  try {
    if (args.clear === true) {
      try {
        await locator.fill('');
      } catch (_) {
        await locator.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await locator.press('Backspace');
      }
    }
    await locator.focus({ timeout: timeout });
    // 追加语义：光标放到末尾
    try { await locator.press('End'); } catch (_) { /* 某些控件不支持 End，忽略 */ }
    if (h.enabled) await humanize.typeWithRhythm(locator, text, h);
    else await locator.pressSequentially(text, { delay: 0 });
    if (args.submit === true) {
      await locator.press('Enter');
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: Math.min(timeout, 5000) });
      } catch (_) { /* 提交后不一定导航（AJAX 表单），有上限等待即可 */ }
    }
    await settle(page, h);
    return await pageInfo(page);
  } catch (err) {
    throw mapError(err);
  }
}

async function press(ctx, args) {
  const key = args.key;
  if (typeof key !== 'string' || !key.trim()) fail('BAD_ARG', 'press 需要 key（如 Enter / Tab / Control+A）');
  const page = await ctx.getPage();
  const h = humanizeOpts(ctx, args);
  try {
    await page.keyboard.press(key);
  } catch (err) {
    throw mapError(err);
  }
  await settle(page, h);
  return pageInfo(page);
}

async function hover(ctx, args) {
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  const h = humanizeOpts(ctx, args);
  const { locator } = await findLocator(page, args.ref);
  try {
    await prepareLocator(locator, timeout);
    if (h.enabled) {
      const box = await locator.boundingBox();
      if (box) {
        await humanize.moveMouse(page, ctx.mouse, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, h);
        await humanize.sleep(humanize.pickDelay(h.hesitation, h.enabled));
      }
    }
    await locator.hover({ timeout: timeout });
  } catch (err) {
    throw mapError(err);
  }
  return { ok: true };
}

async function scroll(ctx, args) {
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  if (args.ref !== undefined && args.ref !== null) {
    const { locator } = await findLocator(page, args.ref);
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: timeout });
    } catch (err) {
      throw mapError(err);
    }
    await humanize.sleep(80);
    return { ok: true, scrollY: await scrollYOf(page) };
  }
  const to = args.to;
  let expr;
  if (to === 'top') {
    expr = 'window.scrollTo(0, 0)';
  } else if (to === 'bottom') {
    expr = 'window.scrollTo(0, document.documentElement.scrollHeight)';
  } else if (typeof to === 'number') {
    if (!Number.isFinite(to)) fail('BAD_ARG', 'scroll.to 数字无效');
    expr = 'window.scrollTo(0, ' + Math.round(to) + ')';
  } else if (to !== undefined && to !== null) {
    fail('BAD_ARG', 'scroll.to 只支持 "top" | "bottom" | 数字');
  } else {
    if (args.dy !== undefined && !Number.isFinite(args.dy)) fail('BAD_ARG', 'scroll.dy 必须是数字');
    const dy = Math.round(numOr(args.dy, 600));
    if (dy === 0) fail('BAD_ARG', 'scroll 需要 dy 或 ref 或 to');
    expr = 'window.scrollBy(0, ' + dy + ')';
  }
  try {
    await page.evaluate(expr);
  } catch (err) {
    throw mapError(err);
  }
  await humanize.sleep(120);
  return { ok: true, scrollY: await scrollYOf(page) };
}

async function select(ctx, args) {
  const values = args.values;
  if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== 'string')) {
    fail('BAD_ARG', 'select 需要 values 字符串数组（如 ["CN"]）');
  }
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  const h = humanizeOpts(ctx, args);
  const { locator, id } = await findLocator(page, args.ref);
  let tag = '';
  try {
    tag = await locator.evaluate((el) => String(el.tagName || '').toLowerCase());
  } catch (_) { /* ignore */ }
  if (tag !== 'select') fail('BAD_ARG', 'ref=' + id + ' 不是 <select> 元素（当前 ' + (tag || '未知') + '）');
  let selected;
  try {
    selected = await locator.selectOption(values, { timeout: timeout });
  } catch (err) {
    const mapped = mapError(err);
    if (/did not find some options|no option|not a <select>/i.test(mapped.message)) {
      throw new EngineError('BAD_ARG', mapped.message);
    }
    throw mapped;
  }
  await settle(page, h);
  return { ok: true, selected: selected, url: page.url(), title: await titleOf(page) };
}

async function check(ctx, args) {
  const checked = args.checked === undefined ? true : args.checked === true || args.checked === 'true';
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  const h = humanizeOpts(ctx, args);
  const { locator, id } = await findLocator(page, args.ref);
  let info = '';
  try {
    info = await locator.evaluate((el) => String(el.tagName || '').toLowerCase() + ':' + String(el.type || ''));
  } catch (_) { /* ignore */ }
  if (info !== 'input:checkbox' && info !== 'input:radio') {
    fail('BAD_ARG', 'ref=' + id + ' 不是 checkbox/radio（当前 ' + (info || '未知') + '）');
  }
  try {
    await locator.setChecked(checked, { timeout: timeout });
  } catch (err) {
    throw mapError(err);
  }
  await settle(page, h);
  return { ok: true, checked: checked, url: page.url(), title: await titleOf(page) };
}

async function upload(ctx, args) {
  const files = args.files;
  if (!Array.isArray(files) || files.length === 0 || files.some((f) => typeof f !== 'string' || !f.trim())) {
    fail('BAD_ARG', 'upload 需要 files 数组（绝对路径）');
  }
  for (const f of files) {
    if (!path.isAbsolute(f)) fail('BAD_ARG', 'upload 文件必须是绝对路径: ' + f);
    let st = null;
    try { st = fs.statSync(f); } catch (_) { st = null; }
    if (!st || !st.isFile()) fail('BAD_ARG', 'upload 文件不存在或不是文件: ' + f);
  }
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  const { locator, id } = await findLocator(page, args.ref);
  let info = '';
  try {
    info = await locator.evaluate((el) => String(el.tagName || '').toLowerCase() + ':' + String(el.type || ''));
  } catch (_) { /* ignore */ }
  if (info !== 'input:file') fail('BAD_ARG', 'ref=' + id + ' 不是 <input type=file>（当前 ' + (info || '未知') + '）');
  try {
    await locator.setInputFiles(files, { timeout: timeout });
  } catch (err) {
    throw mapError(err);
  }
  await humanize.sleep(60);
  return Object.assign({ ok: true, files: files, names: files.map((f) => path.basename(f)) }, await pageInfo(page));
}

function pngSize(buf) {
  try {
    if (buf && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
  } catch (_) { /* ignore */ }
  return { width: 0, height: 0 };
}

async function screenshot(ctx, args) {
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  const shotsDir = (ctx.cfg && ctx.cfg.paths && ctx.cfg.paths.shots) || path.join(process.cwd(), 'shots');
  fs.mkdirSync(shotsDir, { recursive: true, mode: 0o700 });
  let file;
  if (args.path !== undefined && args.path !== null) {
    if (typeof args.path !== 'string' || !args.path.trim()) fail('BAD_ARG', 'screenshot.path 必须是非空字符串');
    file = path.isAbsolute(args.path) ? args.path : path.resolve(shotsDir, args.path);
  } else {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    file = path.join(shotsDir, 'shot-' + stamp + '.png');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await page.screenshot({ path: file, fullPage: args.fullPage === true, timeout: timeout });
  } catch (err) {
    throw mapError(err);
  }
  const buf = fs.readFileSync(file);
  const dims = pngSize(buf);
  return { ok: true, path: file, width: dims.width, height: dims.height, bytes: buf.length };
}

async function evalExpr(ctx, args) {
  const expression = args.expression;
  if (typeof expression !== 'string' || !expression.trim()) fail('BAD_ARG', 'eval 需要 expression 字符串');
  const page = await ctx.getPage();
  let value;
  try {
    value = await page.evaluate(expression);
  } catch (err) {
    throw mapError(err);
  }
  let safe;
  try {
    safe = JSON.parse(JSON.stringify(value === undefined ? null : value));
  } catch (_) {
    safe = String(value);
  }
  return { ok: true, value: safe };
}

async function wait(ctx, args) {
  const kind = args.kind || 'timeout';
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  try {
    if (kind === 'timeout') {
      const ms = Number.isFinite(args.timeoutMs) ? args.timeoutMs : (Number.isFinite(args.value) ? args.value : 1000);
      await humanize.sleep(Math.max(0, Math.min(Math.round(ms), 60000)));
      return { ok: true };
    }
    if (kind === 'selector') {
      if (typeof args.value !== 'string' || !args.value) fail('BAD_ARG', 'wait.kind=selector 需要 value（CSS 选择器）');
      await page.waitForSelector(args.value, { state: 'visible', timeout: timeout });
      return { ok: true };
    }
    if (kind === 'text') {
      if (typeof args.value !== 'string' || !args.value) fail('BAD_ARG', 'wait.kind=text 需要 value（要等待的文字）');
      await page.waitForFunction(function (t) {
        const b = document.body;
        return !!(b && String(b.innerText || '').includes(t));
      }, args.value, { timeout: timeout });
      return { ok: true };
    }
    if (kind === 'idle') {
      await page.waitForLoadState('networkidle', { timeout: timeout });
      return { ok: true };
    }
  } catch (err) {
    throw mapError(err);
  }
  fail('BAD_ARG', 'wait.kind 无效: ' + kind + '（支持 selector|text|idle|timeout）');
}

async function historyNav(ctx, args, dir) {
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  try {
    if (dir === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: timeout });
    else await page.goForward({ waitUntil: 'domcontentloaded', timeout: timeout });
  } catch (err) {
    throw mapError(err);
  }
  return pageInfo(page);
}

async function back(ctx, args) {
  return historyNav(ctx, args, 'back');
}

async function forward(ctx, args) {
  return historyNav(ctx, args, 'forward');
}

async function reload(ctx, args) {
  const page = await ctx.getPage();
  const timeout = timeoutOf(ctx, args);
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: timeout });
  } catch (err) {
    throw mapError(err);
  }
  return pageInfo(page);
}

async function tabs(ctx) {
  const current = await ctx.getPage();
  const context = ctx.context();
  const list = context ? context.pages().filter((p) => !p.isClosed()) : [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    out.push({ index: i, url: p.url(), title: await titleOf(p), active: p === current });
  }
  return { ok: true, tabs: out, active: list.indexOf(current) };
}

async function switchTab(ctx, args) {
  await ctx.getPage(); // 确保浏览器在线
  const context = ctx.context();
  if (!context) fail('TARGET_CLOSED', '浏览器未运行');
  const list = context.pages().filter((p) => !p.isClosed());
  const idx = args.index;
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
    fail('BAD_ARG', 'switch.index 超出范围（0..' + (list.length - 1) + '）');
  }
  const target = list[idx];
  ctx.setPage(target);
  try { await target.bringToFront(); } catch (_) { /* headless 下可能不支持，忽略 */ }
  return pageInfo(target);
}

async function closeTab(ctx, args) {
  const current = await ctx.getPage();
  const context = ctx.context();
  if (!context) fail('TARGET_CLOSED', '浏览器未运行');
  let list = context.pages().filter((p) => !p.isClosed());
  const idx = args.index === undefined ? list.indexOf(current) : args.index;
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
    fail('BAD_ARG', 'close-tab.index 超出范围（0..' + (list.length - 1) + '）');
  }
  const target = list[idx];
  if (list.length === 1) {
    // 最后一个标签页不关闭（关掉会让持久上下文退出），改为空白页保留浏览器
    try { await target.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5000 }); } catch (_) { /* ignore */ }
  } else {
    try {
      await target.close();
    } catch (err) {
      throw mapError(err);
    }
    if (target === current) {
      const rest = context.pages().filter((p) => !p.isClosed());
      if (rest.length) ctx.setPage(rest[0]);
    }
  }
  const info = await tabs(ctx);
  return { ok: true, tabs: info.tabs, active: info.active };
}

/** dispatch 命令名 -> 实现（engine.js 再补 session/close/daemon-stop） */
const ACTION_IMPLS = {
  open: open,
  goto: open,
  state: state,
  click: click,
  type: type,
  press: press,
  hover: hover,
  scroll: scroll,
  select: select,
  check: check,
  upload: upload,
  screenshot: screenshot,
  eval: evalExpr,
  wait: wait,
  back: back,
  forward: forward,
  reload: reload,
  tabs: tabs,
  switch: switchTab,
  'close-tab': closeTab,
};

module.exports = {
  EngineError,
  mapError,
  normalizeUrl,
  normalizeRef,
  findLocator,
  pageInfo,
  ACTION_IMPLS,
  DEFAULT_TIMEOUT_MS,
};
