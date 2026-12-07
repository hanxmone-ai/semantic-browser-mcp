/**
 * lib/engine.js —— Playwright 生命周期 + 命令分发（ARCHITECTURE.md 第 3 节）
 *
 *   const { createEngine } = require('./lib/engine');
 *   const engine = createEngine(cfg);
 *   const result = await engine.dispatch('open', { url: 'https://example.com' });
 *   await engine.shutdown();
 *
 * 特性：
 *   - 懒启动：第一次需要页面的命令才拉起 Chrome（launchPersistentContext + channel=chrome）
 *   - 持久登录态：userDataDir = cfg.paths.profileDir（daemon 已按 profile 隔离）
 *   - 崩溃 / 页面关闭自动恢复：检测到上下文失效则下次命令重新 launch；页面没了自动补新页
 *   - 内部串行队列：daemon 虽已串行，这里再兜一层，防止并发命令互相踩页面
 *   - 错误统一为 EngineError{code,message}，code 取契约错误码
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { EngineError, mapError, ACTION_IMPLS } = require('./actions');
const {
  isStealthEnabled, stealthLaunchArgs, applyStealthInitScript, realChromeUserAgent,
} = require('./stealth');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncMsg(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/** 构造 launchPersistentContext 参数（导出便于测试/排查） */
function launchOptions(cfg, headless) {
  const stealth = isStealthEnabled(cfg);
  const isHeadless = headless !== false;
  const useChromium =
    process.env.SEMANTIC_BROWSER_CHROMIUM === '1' ||
    cfg.chromeChannel === 'chromium' ||
    cfg.chromeChannel === null ||
    process.platform !== 'darwin';
  const opts = {
    headless: isHeadless,
    locale: cfg.locale || 'en-US',
    timezoneId: cfg.timezone || cfg.timezoneId || 'UTC',
    acceptDownloads: true,
  };
  if (!useChromium) {
    opts.channel = cfg.chromeChannel || 'chrome';
  }
  const inRootContainer =
    process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0;
  if (stealth && !inRootContainer && process.env.SEMANTIC_BROWSER_NO_SANDBOX !== '1') {
    // 1) Enable Chromium sandbox on desktop to avoid --no-sandbox warnings and fingerprint flags
    opts.chromiumSandbox = true;
    // 2) Strip --enable-automation (primary source of navigator.webdriver=true)
    opts.ignoreDefaultArgs = ['--enable-automation'];
  } else if (inRootContainer || process.env.SEMANTIC_BROWSER_NO_SANDBOX === '1') {
    opts.chromiumSandbox = false;
  }
  const vp = cfg.viewport;
  if (isHeadless) {
    if (vp && Number(vp.width) > 0 && Number(vp.height) > 0) {
      opts.viewport = { width: Math.round(Number(vp.width)), height: Math.round(Number(vp.height)) };
    }
    if (stealth) {
      // headless 默认 UA 含 "HeadlessChrome"，是第一眼被拦的特征；换成真实 Chrome UA（版本读本机 Chrome）
      opts.userAgent = realChromeUserAgent();
    }
  } else {
    // headed 不要模拟 viewport：真实窗口的 outer/inner/screen 本身就是指纹的一部分
    opts.viewport = null;
  }
  const extra = [];
  if (stealth) extra.push(...stealthLaunchArgs(cfg));
  if (!isHeadless && cfg.humanLogin && Array.isArray(cfg.humanLogin.browserArgs)) extra.push(...cfg.humanLogin.browserArgs);
  if (Array.isArray(cfg.chromeArgs)) extra.push(...cfg.chromeArgs);
  if (!isHeadless) extra.push('--start-maximized');
  if (extra.length) opts.args = [...new Set(extra)];
  if (cfg.proxy) opts.proxy = typeof cfg.proxy === 'string' ? { server: cfg.proxy } : cfg.proxy;
  if (cfg.paths && cfg.paths.downloads) {
    try { fs.mkdirSync(cfg.paths.downloads, { recursive: true, mode: 0o700 }); } catch (_) { /* ignore */ }
    opts.downloadsPath = cfg.paths.downloads;
  }
  return opts;
}

/**
 * @param {object} config loadConfig() 结果（必须含 paths.profileDir）
 * @returns {{dispatch:(cmd:string,args?:object)=>Promise<any>, shutdown:()=>Promise<void>, cfg:object}}
 */
function createEngine(config) {
  if (!config || typeof config !== 'object') throw new EngineError('BAD_ARG', 'createEngine 需要 cfg 对象');
  const cfg = config;
  const paths = cfg.paths || {};
  if (!paths.profileDir) throw new EngineError('BAD_ARG', 'cfg.paths.profileDir 缺失（应由 lib/config.js loadConfig 提供）');
  const headless = cfg.headless !== false;
  const logger = cfg.logger && typeof cfg.logger.debug === 'function' ? cfg.logger : null;

  let context = null;   // Playwright BrowserContext（persistent）
  let page = null;      // 当前活动页
  let launchMs = null;
  let launchedAt = null;
  let closed = false;
  let chain = Promise.resolve();
  const pageStates = new WeakMap();
  const mouse = { x: 0, y: 0 };

  function debug() {
    if (!logger) return;
    try { logger.debug.apply(logger, arguments); } catch (_) { /* ignore */ }
  }

  function pageState(p) {
    let st = pageStates.get(p);
    if (!st) {
      st = { lastSnapshot: null };
      pageStates.set(p, st);
    }
    return st;
  }

  function contextPages() {
    if (!context) return [];
    try { return context.pages().filter((p) => !p.isClosed()); } catch (_) { return []; }
  }

  /** context 是否还活着（Chrome 崩溃/被外部关闭 -> false） */
  function contextAlive() {
    if (!context) return false;
    try {
      const browser = context.browser();
      if (browser && typeof browser.isConnected === 'function' && !browser.isConnected()) return false;
      context.pages();
      return true;
    } catch (_) {
      return false;
    }
  }

  /** 丢弃失效上下文（不等待关闭，避免崩溃时卡住） */
  function resetBrowser() {
    const c = context;
    context = null;
    page = null;
    if (c) {
      try { c.close().catch(() => { /* ignore */ }); } catch (_) { /* ignore */ }
    }
  }

  async function launch() {
    const { chromium } = require('playwright-core'); // 懒 require：daemon 只做状态查询时不加载
    fs.mkdirSync(paths.profileDir, { recursive: true, mode: 0o700 });
    // 上次异常退出可能残留单例锁，不清理的话 Chrome 会拒绝接管同一 profile
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try { fs.rmSync(path.join(paths.profileDir, f), { force: true }); } catch (_) { /* ignore */ }
    }
    const t0 = Date.now();
    let c;
    try {
      c = await chromium.launchPersistentContext(paths.profileDir, launchOptions(cfg, headless));
    } catch (err) {
      const msg = truncMsg((err && err.message) || err, 400);
      throw new EngineError('BROWSER_LAUNCH_FAILED', 'Chrome 启动失败（channel=' + (cfg.chromeChannel || 'chrome') + '）：' + msg);
    }
    context = c;
    if (isStealthEnabled(cfg)) {
      // 每个 frame 注入一次：webdriver/chrome.runtime/languages/notification 一致性修补
      await applyStealthInitScript(c);
    }
    launchMs = Date.now() - t0;
    launchedAt = Date.now();
    debug('browser launched', { launchMs: launchMs, profileDir: paths.profileDir, headless: headless });
    c.on('close', () => {
      if (context === c) {
        context = null;
        page = null;
        debug('browser context closed');
      }
    });
    c.on('page', (p) => {
      // 新标签页/弹窗：仅当没有可用页面时才接管，保持“当前页”稳定
      if (!page || page.isClosed()) page = p;
    });
    return c;
  }

  async function ensurePage() {
    if (closed) throw new EngineError('INTERNAL', 'engine 已关闭（shutdown 后请重新 createEngine）');
    if (!context || !contextAlive()) {
      resetBrowser();
      await launch();
    }
    if (page && !page.isClosed()) return page;
    const pages = contextPages();
    page = pages[0] || await context.newPage();
    return page;
  }

  async function closeBrowser() {
    const c = context;
    context = null;
    page = null;
    if (!c) return;
    try {
      // 浏览器可能已崩溃，close 会挂：用超时竞速兜底
      await Promise.race([c.close(), sleep(6000)]);
    } catch (_) { /* ignore */ }
  }

  // 传给 actions 实现的引擎上下文（页面/配置/快照历史/鼠标坐标）
  const ctx = {
    cfg: cfg,
    headless: headless,
    getPage: ensurePage,
    setPage: function (p) { page = p; },
    context: function () { return context; },
    pageState: pageState,
    mouse: mouse,
  };

  async function sessionInfo() {
    return {
      ok: true,
      profile: cfg.profile || 'default',
      headed: !headless,
      headless: headless,
      userDataDir: paths.profileDir,
      launchMs: launchMs == null ? null : launchMs,
      launchedAt: launchedAt,
      running: !!context && contextAlive(),
      stealth: isStealthEnabled(cfg),
      chromeChannel: cfg.chromeChannel || 'chrome',
    };
  }

  async function closeCommand() {
    await closeBrowser();
    return { ok: true, closed: true };
  }

  // actions 的实现签名为 (ctx, args)，这里统一绑定引擎上下文
  const handlers = {};
  for (const [name, fn] of Object.entries(ACTION_IMPLS)) {
    handlers[name] = (args) => fn(ctx, args);
  }
  handlers.session = () => sessionInfo();
  handlers.close = () => closeCommand();
  // 真正退出由 daemon 负责，engine 兜底返回
  handlers['daemon-stop'] = async () => ({ ok: true });

  function enqueue(fn) {
    const run = () => fn();
    const p = chain.then(run, run);
    chain = p.then(() => undefined, () => undefined);
    return p;
  }

  async function dispatch(cmd, args) {
    const name = String(cmd == null ? '' : cmd).trim();
    return enqueue(async () => {
      if (closed) throw new EngineError('INTERNAL', 'engine 已关闭');
      if (!name) throw new EngineError('BAD_ARG', 'cmd 不能为空');
      const handler = handlers[name];
      if (!handler) {
        throw new EngineError('BAD_ARG', '未知命令: ' + name + '（可用: ' + Object.keys(handlers).join(', ') + '）');
      }
      try {
        return await handler(args && typeof args === 'object' ? args : {});
      } catch (err) {
        const mapped = err instanceof EngineError ? err : mapError(err);
        // TARGET_CLOSED 后清理现场：上下文死了就下次重新 launch；只是页面死了就补页
        if (mapped.code === 'TARGET_CLOSED') {
          if (context && !contextAlive()) resetBrowser();
          else if (page && page.isClosed()) page = null;
        }
        throw mapped;
      }
    });
  }

  async function shutdown() {
    closed = true;
    await closeBrowser();
  }

  return {
    dispatch: dispatch,
    shutdown: shutdown,
    get cfg() { return cfg; },
  };
}

module.exports = {
  createEngine,
  EngineError,
  launchOptions,
  COMMANDS: Object.keys(ACTION_IMPLS).concat(['session', 'close', 'daemon-stop']),
};
