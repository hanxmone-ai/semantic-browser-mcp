/**
 * lib/client.js —— CLI/MCP → daemon 的 RPC 客户端（Lead 维护）
 *
 * 用法：
 *   const { rpc } = require('./lib/client');
 *   const result = await rpc('open', { url: 'https://example.com' }, { profile: 'default' });
 *
 * 特性：
 *   - unix socket HTTP JSON（不监听 TCP），socket 权限 600
 *   - daemon 未启动时自动拉起（detached，日志 ~/.semantic-browser/logs/daemon.log）
 *   - 并发启动竞争由 daemon 的 pid 锁 + 重试兜底
 *   - 命令级超时；网络/浏览器错误以 RpcError{code,message} 抛出，不自动重试
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig, ensureDirs } = require('./config');

class RpcError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.code = code || 'INTERNAL';
    this.detail = detail;
  }
}

function httpJson(cfg, method, urlPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath: cfg.paths.socket,
        path: urlPath,
        method,
        headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        timeout: timeoutMs || 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch (_) { return reject(new RpcError('BAD_RESPONSE', `daemon 返回非 JSON: ${text.slice(0, 200)}`)); }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('timeout', () => { req.destroy(new RpcError('TIMEOUT', `daemon 响应超时（${timeoutMs || 30000}ms）`)); });
    req.on('error', (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

async function health(cfg, timeoutMs = 1500) {
  try {
    const r = await httpJson(cfg, 'GET', '/health', undefined, timeoutMs);
    return r.json && r.json.ok ? r.json : null;
  } catch (_) {
    return null;
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

function readPid(cfg) {
  try { return parseInt(fs.readFileSync(cfg.paths.pid, 'utf8').trim(), 10) || null; } catch (_) { return null; }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 确保 daemon 在线；必要时拉起。返回 health 信息。 */
async function ensureDaemon(config, opts) {
  const opts2 = opts || {};
  const cfg = config || loadConfig();
  ensureDirs(cfg.profile);
  const t = cfg.daemon || {};
  const startedAt = Date.now();
  let h = await health(cfg, 800);
  if (h) return h;

  // 已有 pid 但 socket 不通：等一小会（可能是刚启动），否则判定陈旧 pid
  const pid = readPid(cfg);
  if (pid && pidAlive(pid) && !h) {
    for (let i = 0; i < 10; i++) {
      await sleep(150);
      h = await health(cfg, 500);
      if (h) return h;
    }
  }

  const logFd = fs.openSync(cfg.paths.daemonLog, 'a', 0o600);
  try { fs.chmodSync(cfg.paths.daemonLog, 0o600); } catch (_) { /* ignore */ }
  const env = { ...process.env, SEMANTIC_BROWSER_HOME: cfg.stateDir };
  const child = spawn(process.execPath, [path.join(__dirname, 'daemon.js'), '--profile', cfg.profile], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env,
  });
  child.unref();

  const deadline = startedAt + (opts2.startTimeoutMs || t.startTimeoutMs || 15000);
  while (Date.now() < deadline) {
    await sleep(150);
    h = await health(cfg, 500);
    if (h) return h;
  }
  throw new RpcError('DAEMON_START_FAILED', `daemon 启动超时，见日志 ${cfg.paths.daemonLog}`);
}

/** 发一条 RPC。--no-daemon 场景由调用方自行处理。 */
async function rpc(cmd, args, opts) {
  const opts2 = opts || {};
  const cfg = opts2.config || loadConfig({ profile: opts2.profile });
  await ensureDaemon(cfg, { startTimeoutMs: opts2.startTimeoutMs });
  const h = await health(cfg, 1500);
  if (h && h.profile && h.profile !== cfg.profile) {
    throw new RpcError('PROFILE_MISMATCH', `daemon(socket=${cfg.paths.socket}) 的 profile=${h.profile}，与请求的 profile=${cfg.profile} 不一致。请用 --profile ${cfg.profile} 单独启动 daemon（每个 profile 有独立 socket），或 browser daemon restart --profile ${cfg.profile}`);
  }
  const res = await httpJson(cfg, 'POST', '/rpc', { cmd, args: args || {} }, opts2.timeoutMs);
  const json = res.json || {};
  if (!json.ok) {
    const e = json.error || {};
    throw new RpcError(e.code || 'INTERNAL', e.message || 'daemon 返回错误', e.detail);
  }
  return json.result;
}

async function stopDaemon(config) {
  const cfg = config || loadConfig();
  try {
    await httpJson(cfg, 'POST', '/rpc', { cmd: 'daemon-stop', args: {} }, 3000);
    return true;
  } catch (_) {
    const pid = readPid(cfg);
    if (pid && pidAlive(pid)) { try { process.kill(pid, 'SIGTERM'); } catch (_e) { /* ignore */ } return true; }
    return false;
  }
}

module.exports = { rpc, ensureDaemon, health, stopDaemon, RpcError, sleep };
