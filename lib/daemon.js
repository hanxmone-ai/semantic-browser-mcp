/**
 * lib/daemon.js —— 常驻浏览器 daemon（Lead 维护）
 *
 * 职责：
 *   - 单实例（pid 锁），unix socket 上提供 HTTP JSON RPC（不监听 TCP）
 *   - 串行执行命令（一个浏览器上下文，天然串行）
 *   - 命令分两类：
 *       普通命令 → engine.dispatch(cmd,args)
 *       增强命令 → see（本机小模型识别）/ login（headed 登录）/ model-* / profiles /
 *                  import-chrome / daemon-status / daemon-stop
 *   - 错误统一转成 {ok:false,error:{code,message,detail?}}
 *
 * 启动：node lib/daemon.js [--profile default]
 * 测试可用 SEMANTIC_BROWSER_ENGINE=<mock 模块绝对路径> 替换引擎。
 */
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { loadConfig, ensureDirs, paths } = require('./config');

const startedAt = Date.now();
let shuttingDown = false;

function log(...args) {
  const line = `[${new Date().toISOString()}] [daemon:${process.pid}] ${args.join(' ')}`;
  // daemon 的 stdout/stderr 被 client 重定向到 ~/.semantic-browser/logs/daemon.log
  console.error(line);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') out.profile = argv[++i];
    else if (a.startsWith('--profile=')) out.profile = a.slice(10);
  }
  return out;
}

/** 单实例锁：pid 文件 exclusive create；陈旧 pid 自动清理。 */
function acquireLock(cfg) {
  const pidFile = cfg.paths.pid;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(pidFile, String(process.pid), { flag: 'wx', mode: 0o600 });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let pid = 0;
      try { pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10) || 0; } catch (_) { pid = 0; }
      let alive = false;
      if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch (_) { alive = false; } }
      if (alive) {
        log(`已有 daemon 在运行 pid=${pid}，本进程退出`);
        process.exit(0);
      }
      try { fs.unlinkSync(pidFile); } catch (_) { /* ignore */ }
    }
  }
  throw new Error('无法获取 daemon pid 锁');
}

function releaseLock(cfg) {
  try {
    const cur = parseInt(fs.readFileSync(cfg.paths.pid, 'utf8').trim(), 10);
    if (cur === process.pid) fs.unlinkSync(cfg.paths.pid);
  } catch (_) { /* ignore */ }
  try { fs.unlinkSync(cfg.paths.socket); } catch (_) { /* ignore */ }
}

function makeError(code, message, detail) {
  const e = new Error(message || code);
  e.code = code || 'INTERNAL';
  if (detail !== undefined) e.detail = detail;
  return e;
}

function loadEngineFactory() {
  const modPath = process.env.SEMANTIC_BROWSER_ENGINE
    ? path.resolve(process.env.SEMANTIC_BROWSER_ENGINE)
    : path.join(__dirname, 'engine.js');
  // eslint-disable-next-line import/no-dynamic-require
  const mod = require(modPath);
  const fn = mod.createEngine || (mod.default && mod.default.createEngine);
  if (typeof fn !== 'function') throw makeError('ENGINE_MISSING', `引擎模块 ${modPath} 未导出 createEngine`);
  return fn;
}

function lazy(modulePath, factoryName, code, hint) {
  try {
    // eslint-disable-next-line import/no-dynamic-require
    const mod = require(path.join(__dirname, modulePath));
    return mod;
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(modulePath)) {
      throw makeError(code || 'MODULE_MISSING', `${hint || modulePath + ' 模块不可用: ' + err.message}`);
    }
    throw err;
  }
}

class Queue {
  constructor() { this.chain = Promise.resolve(); }
  run(fn) {
    const p = this.chain.then(() => fn());
    this.chain = p.then(() => undefined, () => undefined);
    return p;
  }
}

async function main() {
  const argv = parseArgs(process.argv.slice(2));
  const profile = argv.profile || 'default';
  const cfg = loadConfig({ profile });
  ensureDirs(profile);

  acquireLock(cfg);
  const queue = new Queue();
  let engine = null;
  let engineCfg = cfg;
  let headed = Boolean(cfg.headless) === false;

  const createEngine = loadEngineFactory();
  function getEngine() {
    if (!engine) {
      engine = createEngine(engineCfg);
      headed = Boolean(engineCfg.headless) === false;
    }
    return engine;
  }

  /** 提取 hostname（容错处理裸域名） */
  function hostOf(url) {
    if (!url) return '';
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : 'https://' + url);
      return String(u.hostname || '').toLowerCase();
    } catch (_) { return ''; }
  }

  /** 命中 headedHosts 的站点强制用可见 Chrome（反自动化风控站点） */
  function matchHeadedHost(url) {
    const host = hostOf(url);
    if (!host) return false;
    return (cfg.headedHosts || []).some((h) => {
      const hh = String(h || '').toLowerCase().replace(/^\./, '');
      return hh && (host === hh || host.endsWith('.' + hh));
    });
  }

  /** 登录成功判定预设（按域名） */
  function findLoginPreset(url) {
    const host = hostOf(url);
    if (!host) return null;
    for (const [domain, preset] of Object.entries(cfg.loginPresets || {})) {
      const d = String(domain).toLowerCase();
      if (host === d || host.endsWith('.' + d)) return { domain: d, ...preset };
    }
    return null;
  }

  /** 切换 引擎浏览器模式（headless <-> headed）；同模式复用，切换则重启引擎（浏览器懒启动） */
  async function ensureMode(wantHeaded) {
    const curHeaded = Boolean(engineCfg.headless) === false;
    if (engine && curHeaded === wantHeaded) return;
    if (engine) {
      try { await engine.shutdown(); } catch (_) { /* ignore */ }
      engine = null;
    }
    engineCfg = { ...cfg, headless: !wantHeaded };
    engine = createEngine(engineCfg);
    headed = wantHeaded;
  }

  async function dispatchRaw(cmd, args) {
    const a = args || {};
    switch (cmd) {
      case 'daemon-status':
        return {
          ok: true,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          profile: cfg.profile,
          socket: cfg.paths.socket,
          userDataDir: cfg.paths.profileDir,
          browserActive: Boolean(engine && typeof engine.isActive === 'function' ? engine.isActive() : engine),
          headed: Boolean(engineCfg.headless) === false,
          stealth: cfg.stealth !== false,
          headedHosts: cfg.headedHosts || [],
        };
      case 'daemon-stop':
        return { ok: true, stopping: true };
      case 'session':
        return {
          ...(await getEngine().dispatch('session', a)),
          profile: cfg.profile,
          userDataDir: cfg.paths.profileDir,
          headless: engineCfg.headless,
        };
      case 'close': {
        // 关闭浏览器并把下次启动模式恢复为配置默认（login 之后保持 headed 仅限本次会话）
        const res = engine ? await engine.dispatch('close', a) : { ok: true, closed: true };
        if (engine) { try { await engine.shutdown(); } catch (_) { /* ignore */ } }
        engine = null;
        engineCfg = cfg;
        return res;
      }
      case 'profiles': {
        const root = cfg.paths.profiles;
        let entries = [];
        try {
          entries = fs.readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => {
              const st = fs.statSync(path.join(root, d.name));
              return { name: d.name, path: path.join(root, d.name), mtime: st.mtime.toISOString(), active: d.name === cfg.profile };
            });
        } catch (_) { entries = []; }
        return { ok: true, profiles: entries, active: cfg.profile, root };
      }
      case 'open':
      case 'goto': {
        const url = a.url || 'about:blank';
        const autoHeaded = a.headed !== true && matchHeadedHost(url);
        if (a.headed === true || autoHeaded) await ensureMode(true);
        const res = await getEngine().dispatch(cmd, a);
        return {
          ...res,
          headed: Boolean(engineCfg.headless) === false,
          autoHeaded,
        };
      }
      case 'login': {
        const url = a.url || 'about:blank';
        const loginCfg = cfg.login || {};
        await ensureMode(true);
        let opened = null;
        let navError = null;
        try {
          opened = await getEngine().dispatch('open', {
            url,
            waitUntil: a.waitUntil || 'commit',
            timeoutMs: a.timeoutMs || loginCfg.timeoutMs || 60000,
          });
        } catch (err) {
          navError = err;
        }
        // 软等待挑战/登录脚本加载（不抛错，挑战页 DOM 本身就很有价值）
        try {
          await getEngine().dispatch('wait', { kind: 'timeout', timeoutMs: loginCfg.settleMs || 3000 });
        } catch (_) { /* ignore */ }
        let st = null;
        try {
          st = await getEngine().dispatch('state', { maxChars: 8000, includeRawStats: false });
        } catch (_) { /* ignore */ }
        const challenge = (st && st.challenge) || (opened && opened.challenge) || null;
        const preset = findLoginPreset((st && st.url) || url);
        const baseHint = challenge
          ? '检测到人机验证/风控挑战：请在弹出的 Chrome 窗口内由真人完成验证（human-in-the-loop）。完成后用 `browser login-status` 确认，或 `browser login --wait-login 180` 自动等待。不要用 headless 反复重试，也不要自动解题。'
          : '已打开可见 Chrome：请在窗口内完成登录（验证码/2FA 也可以人工处理）。登录窗口会保持打开，后续 browser 命令继续用这个会话；登录态保存在 profile（~/.semantic-browser/profiles/）里，下次仍可复用。';
        return {
          ok: true,
          url: (st && st.url) || (opened && opened.url) || url,
          title: (st && st.title) || (opened && opened.title) || '',
          headed: true,
          challenge,
          loginPreset: preset ? preset.domain : null,
          hint: navError ? `${baseHint}（注意：页面导航提示 ${String(navError.message).slice(0, 160)}，但窗口已打开可继续操作）` : baseHint,
        };
      }
      case 'login-status': {
        // 人工登录完成后的判定：challenge 消失 + 命中预设的成功文本 + 不在登录路径
        let st;
        try {
          st = await getEngine().dispatch('state', { maxChars: 8000, includeRawStats: false });
        } catch (err) {
          if (err && err.code === 'TARGET_CLOSED') {
            throw makeError('TARGET_CLOSED', '浏览器未打开：请先执行 browser login <url>（或 browser open <url>）');
          }
          throw err;
        }
        const preset = findLoginPreset((st && st.url) || a.url);
        const snapshot = (st && st.snapshot) || '';
        const matched = preset ? (preset.successText || []).filter((t) => snapshot.includes(t)) : [];
        const url = (st && st.url) || '';
        const onLoginPath = (() => {
          let pathname = '';
          try { pathname = new URL(url).pathname.toLowerCase(); } catch (_) { pathname = String(url || '').toLowerCase(); }
          const hints = preset ? (preset.loginPathHints || []) : ['/login', '/signin', '/signup', '/join'];
          return hints.some((h) => {
            const hh = String(h || '').toLowerCase();
            return hh && (pathname === hh || pathname.startsWith(hh + '/'));
          });
        })();
        const challenge = (st && st.challenge) || null;
        const loggedIn = preset
          ? Boolean(matched.length) && !onLoginPath && !challenge
          : null;
        return {
          ok: true,
          url,
          title: (st && st.title) || '',
          challenge,
          loggedIn,
          matched,
          preset: preset ? preset.domain : null,
          hint: challenge
            ? '仍在人机验证页：请在窗口内完成验证后重试 login-status。'
            : (loggedIn === true
              ? '已登录 ✅（命中成功文本），可以继续后续操作。'
              : (loggedIn === false
                ? '尚未登录：请在可见窗口完成登录后重试。'
                : '未配置该站点的 loginPresets，无法自动判定；可用 browser state 人工查看页面。')),
        };
      }
      case 'see': {
        const norm = lazy('distill.js', 'distillPage', 'DISTILL_MODULE_MISSING',
          '本机小模型模块 lib/distill.js 尚未安装');
        const modelSvc = lazy('model-service.js', 'ensureModel', 'MODEL_MODULE_MISSING',
          '本机模型服务模块 lib/model-service.js 尚未安装');
        const lm = cfg.localModel || {};
        if (lm.mode !== 'off' && lm.autostart) {
          try { await modelSvc.ensureModel(cfg); } catch (err) {
            throw makeError('MODEL_UNAVAILABLE', `本机模型启动失败: ${err.message}`);
          }
        }
        const maxChars = a.maxChars || lm.snapshotMaxChars || 5000;
        const st = await getEngine().dispatch('state', { maxChars });
        const t0 = Date.now();
        const understanding = await norm.distillPage({
          goal: a.goal || '',
          snapshotText: st.snapshot,
          url: st.url,
          title: st.title,
          cfg,
        });
        return {
          ok: true,
          url: st.url,
          title: st.title,
          challenge: st.challenge || null,
          snapshotChars: st.snapshot.length,
          snapshotTokensEst: st.stats ? st.stats.tokensEst : undefined,
          refs: a.includeRefs ? st.refs : undefined,
          understanding,
          ms: Date.now() - t0,
        };
      }
      case 'model-status': {
        const svc = lazy('model-service.js', 'modelStatus', 'MODEL_MODULE_MISSING',
          '本机模型服务模块尚未安装');
        const status = await svc.modelStatus(cfg);
        return { ...status, ok: true, modelRunning: status.running === true, modelHealthy: status.healthy === true };
      }
      case 'model-start': {
        const svc = lazy('model-service.js', 'ensureModel', 'MODEL_MODULE_MISSING',
          '本机模型服务模块尚未安装');
        return { ok: true, ...(await svc.ensureModel(cfg, { force: true })) };
      }
      case 'model-stop': {
        const svc = lazy('model-service.js', 'stopModel', 'MODEL_MODULE_MISSING',
          '本机模型服务模块尚未安装');
        return { ok: true, ...(await svc.stopModel(cfg)) };
      }
      case 'import-chrome':
        throw makeError('NOT_IMPLEMENTED', 'import-chrome 在 CLI 侧实现（需要先完全退出 Chrome）');
      default: {
        // 浏览器尚未打开（daemon 刚起 / 上次 close 之后）：除 open/goto 外一律 TARGET_CLOSED，
        // 避免悄悄拉起 about:blank 后返回误导性的 BAD_REF。
        if (!engine && cmd !== 'open' && cmd !== 'goto') {
          throw makeError('TARGET_CLOSED', '浏览器未打开：请先执行 browser open <url>（或 browser login <url> 手动登录）');
        }
        const res = await getEngine().dispatch(cmd, a);
        return res && res.ok !== undefined ? res : { ok: true, ...(res || {}) };
      }
    }
  }

  async function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutdown 开始');
    try { if (engine) await engine.shutdown(); } catch (err) { log('engine.shutdown 失败', err.message); }
    try { server.close(); } catch (_) { /* ignore */ }
    releaseLock(cfg);
    log('shutdown 完成');
    process.exit(code || 0);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      const body = JSON.stringify({
        ok: true,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        profile: cfg.profile,
        browser: Boolean(engine),
        headed: Boolean(engineCfg.headless) === false,
        socket: cfg.paths.socket,
        version: require('../package.json').version,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(body);
    }
    if (req.method === 'POST' && url.pathname === '/rpc') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let payload;
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: { code: 'BAD_REQUEST', message: 'body 不是 JSON' } }));
        }
        const cmd = payload.cmd;
        const args = payload.args || {};
        if (!cmd || typeof cmd !== 'string') {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: { code: 'BAD_ARG', message: '缺少 cmd' } }));
        }
        queue.run(() => dispatchRaw(cmd, args))
          .then((result) => {
            const body = JSON.stringify({ ok: true, result });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
            res.end(body);
            if (cmd === 'daemon-stop') setTimeout(() => shutdown(0), 50);
          })
          .catch((err) => {
            const code = err && err.code && typeof err.code === 'string' && /^[A-Z_]+$/.test(err.code) ? err.code : 'INTERNAL';
            log(`命令失败 cmd=${cmd} code=${code}: ${err && err.message}`);
            const body = JSON.stringify({
              ok: false,
              error: { code, message: String((err && err.message) || err).slice(0, 2000), detail: err && err.detail },
            });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(body);
          });
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  // 清理陈旧 socket 后监听（仅本机 unix socket，权限 600）
  try { fs.unlinkSync(cfg.paths.socket); } catch (_) { /* ignore */ }
  server.on('error', (err) => { log('server error', err.message); shutdown(1); });
  server.listen(cfg.paths.socket, () => {
    try { fs.chmodSync(cfg.paths.socket, 0o600); } catch (_) { /* ignore */ }
    log(`daemon 就绪 profile=${cfg.profile} socket=${cfg.paths.socket} headless=${cfg.headless}`);
  });

  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('uncaughtException', (err) => { log('uncaughtException', err && err.stack); shutdown(1); });
  process.on('unhandledRejection', (err) => { log('unhandledRejection', err && err.stack); });
}

main().catch((err) => {
  console.error('[daemon] 启动失败:', err && err.stack ? err.stack : err);
  try {
    const cfg = loadConfig({ profile: parseArgs(process.argv.slice(2)).profile || 'default' });
    releaseLock(cfg);
  } catch (_) { /* ignore */ }
  process.exit(1);
});
