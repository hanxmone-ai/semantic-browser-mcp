/**
 * lib/config.js —— 配置 / 路径 / 多 profile 解析（Lead 维护）
 *
 * 加载优先级（后者覆盖前者，深度合并）：
 *   config.default.json  <  ~/.semantic-browser/config.json  <  SEMANTIC_BROWSER_CONFIG(文件)  <  调用方 overrides
 *
 * 所有路径都收敛到 STATE_DIR（默认 ~/.semantic-browser，权限 700）：
 *   run/browser.sock  profiles/<name>/  shots/  logs/  run/http-token  config.json
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const PKG_ROOT = path.resolve(__dirname, '..'); // semantic-browser-mcp
const DEFAULT_CONFIG_FILE = path.join(PKG_ROOT, 'config.default.json');

function stateDir() {
  return process.env.SEMANTIC_BROWSER_HOME
    ? path.resolve(process.env.SEMANTIC_BROWSER_HOME)
    : path.join(os.homedir(), '.semantic-browser');
}

function paths(profile) {
  const root = stateDir();
  const name = profile || 'default';
  // 每个 profile 一个独立 daemon（不同账号可同时在线，互不串台）
  const suffix = name === 'default' ? '' : '-' + name.replace(/[^A-Za-z0-9_.-]/g, '_');
  return {
    root,
    config: path.join(root, 'config.json'),
    run: path.join(root, 'run'),
    socket: path.join(root, 'run', `browser${suffix}.sock`),
    pid: path.join(root, 'run', `daemon${suffix}.pid`),
    httpToken: path.join(root, 'run', 'http-token'),
    logs: path.join(root, 'logs'),
    daemonLog: path.join(root, 'logs', `daemon${suffix}.log`),
    shots: path.join(root, 'shots'),
    profiles: path.join(root, 'profiles'),
    profileDir: path.join(root, 'profiles', name),
    downloads: path.join(root, 'downloads'),
  };
}

function ensureDirs(profile) {
  const p = paths(profile);
  for (const dir of [p.root, p.run, p.logs, p.shots, p.profiles, p.profileDir, p.downloads]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // 信任自己：已有目录也压紧权限（不递归遍历 Chrome profile，只压目录本身）
  for (const dir of [p.root, p.run, p.logs, p.shots, p.profiles, p.profileDir, p.downloads]) {
    try { fs.chmodSync(dir, 0o700); } catch (_) { /* ignore */ }
  }
  return p;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`配置读取失败 ${file}: ${err.message}`);
  }
}

function expandHome(p) {
  if (!p) return p;
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** 从 ~/.config/semantic-browser/env 之类文件里读 KEY=VALUE（仅用于本机服务，返回到内存，不落盘不打印） */
function readEnvFile(file) {
  const out = {};
  const f = expandHome(file);
  try {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch (_) { /* 文件不存在则跳过 */ }
  return out;
}

function gatewayKey(cfg) {
  const g = (cfg.localModel || {}).gateway || {};
  if (g.apiKey) return g.apiKey;
  if (g.apiKeyEnv && process.env[g.apiKeyEnv]) return process.env[g.apiKeyEnv];
  if (g.apiKeyFile) {
    const env = readEnvFile(g.apiKeyFile);
    if (g.apiKeyEnv && env[g.apiKeyEnv]) return env[g.apiKeyEnv];
  }
  return '';
}

/**
 * @param {object} [overrides] 调用方覆盖（CLI flags / 测试注入）
 * @returns {object} 完整配置（含只读派生字段 paths/socket 等）
 */
function loadConfig(overrides) {
  const fileCfg = process.env.SEMANTIC_BROWSER_CONFIG
    ? readJson(path.resolve(expandHome(process.env.SEMANTIC_BROWSER_CONFIG)), {})
    : {};
  const stateCfg = readJson(path.join(stateDir(), 'config.json'), {});
  let cfg = deepMerge(readJson(DEFAULT_CONFIG_FILE, {}), stateCfg);
  cfg = deepMerge(cfg, fileCfg);
  cfg = deepMerge(cfg, overrides || {});
  cfg.paths = paths(cfg.profile);
  cfg.root = PKG_ROOT;
  cfg.stateDir = stateDir();
  if (cfg.localModel && cfg.localModel.mode === 'gateway') cfg.localModel.apiKey = gatewayKey(cfg);
  return cfg;
}

function saveStateConfig(patch) {
  const file = path.join(stateDir(), 'config.json');
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const cur = readJson(file, {});
  const next = deepMerge(cur, patch);
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

module.exports = {
  PKG_ROOT,
  stateDir,
  paths,
  ensureDirs,
  loadConfig,
  saveStateConfig,
  expandHome,
  readEnvFile,
  deepMerge,
};
