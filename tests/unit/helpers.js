/**
 * tests/unit/helpers.js —— 单元测试公共工具（profile=dev-a 隔离，不干扰 default/leadtest）
 *
 * 注意：文件名为 helpers.js，不匹配 node --test 的测试文件模式，不会被当成用例执行。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// 先固定隔离目录再加载 config（config.stateDir() 每次读 env）
const HOME = process.env.SEMANTIC_BROWSER_HOME || path.join(os.homedir(), '.semantic-browser-dev-a');
process.env.SEMANTIC_BROWSER_HOME = HOME;

const { loadConfig, ensureDirs } = require('../../lib/config');
const { createEngine, EngineError } = require('../../lib/engine');
const { start } = require('../fixtures/serve');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

/** 测试配置：dev-a profile、headless、关拟人化（需要时用 args.humanize=true 单独测） */
function makeConfig(overrides) {
  const cfg = loadConfig(Object.assign({
    profile: 'dev-a',
    headless: true,
    humanize: false,
    viewport: { width: 1280, height: 800 },
    actions: { timeoutMs: 8000 },
  }, overrides || {}));
  ensureDirs(cfg.profile);
  // 上次异常退出可能残留 Chrome 单例锁，清理后测试才可重复运行
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
    try { fs.rmSync(path.join(cfg.paths.profileDir, f), { force: true }); } catch (_) { /* ignore */ }
  }
  return cfg;
}

function makeEngine(overrides) {
  const cfg = makeConfig(overrides);
  return { config: cfg, engine: createEngine(cfg) };
}

/** 从 state.refs 里按 name 正则找 ref id（如 "e5"），找不到返回 null */
function refByName(refs, re) {
  for (const [id, d] of Object.entries(refs || {})) {
    if (re.test(d.name || '')) return id;
  }
  return null;
}

function refByRole(refs, role) {
  for (const [id, d] of Object.entries(refs || {})) {
    if (d.role === role) return id;
  }
  return null;
}

/** 从快照文本里找某行对应的 ref（如 /Hello/ -> "e13"） */
function refOfLine(snapshot, re) {
  for (const line of String(snapshot || '').split('\n')) {
    if (!re.test(line)) continue;
    const m = /^@(e\d+)/.exec(line);
    if (m) return m[1];
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等待条件成立 */
async function waitUntil(fn, opts) {
  const o = opts || {};
  const timeout = o.timeout || 5000;
  const interval = o.interval || 100;
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error('waitUntil 超时' + (lastErr ? ': ' + lastErr.message : ''));
}

module.exports = {
  HOME,
  FIXTURES,
  start,
  loadConfig,
  ensureDirs,
  createEngine,
  EngineError,
  makeConfig,
  makeEngine,
  refByName,
  refByRole,
  refOfLine,
  sleep,
  waitUntil,
};
