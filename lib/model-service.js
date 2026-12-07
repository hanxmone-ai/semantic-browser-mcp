/**
 * lib/model-service.js —— 本机模型服务生命周期（B local-llm 维护）
 *
 * 服务：mlx_lm.server（OpenAI 兼容 /v1），默认 127.0.0.1:8799
 * 脚本：scripts/local-model-start.sh|stop.sh|status.sh（幂等，可被 CLI 直接调用）
 * 状态目录：<stateDir>/model/（server.pid、server.log、model.env、start.lock）
 * 模型缓存：<stateDir>/models/（HF_HOME）
 *
 * 导出：
 *   ensureModel(cfg, opts?) → {ok, mode, endpoint, model, started, alreadyRunning, pid, ms, coldStartMs?}
 *   modelStatus(cfg)        → {ok, mode, endpoint, model, running, healthy, pid, uptimeSec, rssMB, models, log, logBytes, disabled?}
 *   stopModel(cfg)          → {ok, stopped, wasRunning, pid, port}
 *   modelPaths(cfg)         → 路径表
 *
 * 失败语义：ensureModel 失败抛 LlmError（MODEL_DISABLED / MODEL_NOT_RUNNING /
 * MODEL_GATEWAY_DOWN / MODEL_START_TIMEOUT / MODEL_START_FAILED），不静默降级。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { LlmError, modelHealth } = require('./llm');

const PKG_ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(PKG_ROOT, 'scripts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stateRoot(cfg) {
  if (cfg && cfg.stateDir) return cfg.stateDir;
  if (process.env.SEMANTIC_BROWSER_HOME) return path.resolve(process.env.SEMANTIC_BROWSER_HOME);
  return path.join(os.homedir(), '.semantic-browser');
}

function modelPaths(cfg) {
  const root = stateRoot(cfg);
  return {
    stateRoot: root,
    modelDir: path.join(root, 'model'),
    venv: path.join(root, 'model-venv'),
    venvPython: path.join(root, 'model-venv', 'bin', 'python'),
    hfHome: process.env.HF_HOME || path.join(root, 'models'),
    pid: path.join(root, 'model', 'server.pid'),
    log: path.join(root, 'model', 'server.log'),
    envFile: path.join(root, 'model', 'model.env'),
    lock: path.join(root, 'model', 'start.lock'),
    startScript: path.join(SCRIPTS_DIR, 'local-model-start.sh'),
    stopScript: path.join(SCRIPTS_DIR, 'local-model-stop.sh'),
    statusScript: path.join(SCRIPTS_DIR, 'local-model-status.sh'),
  };
}

function modeOf(cfg) {
  return ((cfg && cfg.localModel && cfg.localModel.mode) || 'mac').toLowerCase();
}

function readPid(p) {
  try {
    const pid = parseInt(String(fs.readFileSync(p.pid, 'utf8')).trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (_) {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLogTail(logFile, lines = 20) {
  try {
    const text = fs.readFileSync(logFile, 'utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-lines).join('\n');
  } catch (_) {
    return '';
  }
}

/** 从 endpoint 反推本机脚本需要的 host/port（仅 localhost 才覆盖） */
function endpointHostPort(cfg) {
  const lm = (cfg && cfg.localModel) || {};
  if (modeOf(cfg) !== 'mac') return null;
  try {
    const u = new URL(lm.endpoint || 'http://127.0.0.1:8799/v1');
    const host = u.hostname;
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return null;
    return { host, port: u.port || (u.protocol === 'https:' ? '443' : '80') };
  } catch (_) {
    return null;
  }
}

function scriptEnv(cfg, extra = {}) {
  const p = modelPaths(cfg);
  const lm = (cfg && cfg.localModel) || {};
  const env = {
    ...process.env,
    SEMANTIC_BROWSER_HOME: p.stateRoot,
    HF_HOME: p.hfHome,
  };
  if (lm.model) env.SEMANTIC_BROWSER_MODEL = lm.model;
  const hp = endpointHostPort(cfg);
  if (hp) {
    env.SEMANTIC_BROWSER_MODEL_HOST = hp.host;
    env.SEMANTIC_BROWSER_MODEL_PORT = String(hp.port);
  }
  return { ...env, ...extra };
}

function parseLastJsonLine(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      return JSON.parse(lines[i]);
    } catch (_) {
      /* 继续找上一行 */
    }
  }
  return null;
}

function runScriptSync(name, cfg, extraEnv = {}, timeoutMs = 20000) {
  const p = modelPaths(cfg);
  const script = { start: p.startScript, stop: p.stopScript, status: p.statusScript }[name];
  if (!script) throw new LlmError('INTERNAL', `未知脚本：${name}`);
  if (!fs.existsSync(script)) {
    throw new LlmError('MODEL_SCRIPT_MISSING', `缺少脚本 ${script}`);
  }
  const r = spawnSync('/bin/bash', [script], {
    env: scriptEnv(cfg, extraEnv),
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const json = parseLastJsonLine(r.stdout);
  return {
    json,
    status: r.status,
    signal: r.signal,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    error: r.error || null,
  };
}

function psField(pid, field) {
  try {
    const r = spawnSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
    const v = String(r.stdout || '').trim();
    return v || null;
  } catch (_) {
    return null;
  }
}

function etimeToSec(etime) {
  if (!etime) return null;
  let s = etime.trim();
  let days = 0;
  if (s.includes('-')) {
    const [d, rest] = s.split('-', 2);
    days = parseInt(d, 10) || 0;
    s = rest;
  }
  const parts = s.split(':').map((x) => parseInt(x, 10) || 0);
  let sec = 0;
  for (const part of parts) sec = sec * 60 + part;
  return days * 86400 + sec;
}

/**
 * 模型状态（不会抛错；mode=off 也返回结构化结果）。
 */
async function modelStatus(cfg) {
  const mode = modeOf(cfg);
  const lm = (cfg && cfg.localModel) || {};
  const p = modelPaths(cfg);
  const base = {
    mode,
    endpoint: lm.endpoint || null,
    model: lm.model || null,
    running: false,
    healthy: false,
    pid: null,
    uptimeSec: null,
    rssMB: null,
    models: [],
    log: p.log,
    logBytes: 0,
  };
  if (fs.existsSync(p.log)) {
    try {
      base.logBytes = fs.statSync(p.log).size;
    } catch (_) {
      /* ignore */
    }
  }

  if (mode === 'off') {
    return { ...base, ok: false, disabled: true, endpoint: null, error: { code: 'MODEL_DISABLED', message: 'localModel.mode=off' } };
  }
  if (mode === 'gateway') {
    const h = await modelHealth(cfg);
    return {
      ...base,
      ok: h.ok,
      endpoint: h.endpoint,
      model: h.model,
      gateway: true,
      running: h.ok,
      healthy: h.ok,
      healthyLatencyMs: h.latencyMs,
      models: h.models,
      ...(h.ok ? {} : { error: h.error }),
    };
  }

  // mac：pid 文件 + 直接健康探测（比 shell status 少一次子进程，且不用 python）
  const pid = readPid(p);
  const running = pidAlive(pid);
  const h = await modelHealth(cfg);
  const out = {
    ...base,
    ok: h.ok,
    endpoint: h.endpoint || base.endpoint,
    model: h.model || base.model,
    running,
    healthy: h.ok,
    pid: running ? pid : null,
    healthyLatencyMs: h.latencyMs,
    models: h.models,
  };
  if (running) {
    const etime = psField(pid, 'etime');
    out.uptimeSec = etimeToSec(etime);
    const rssKb = parseInt(psField(pid, 'rss') || '', 10);
    out.rssMB = Number.isFinite(rssKb) ? Math.round(rssKb / 1024) : null;
  }
  if (!h.ok) out.error = h.error;
  return out;
}

/**
 * 确保模型可用：健康就直接返回；未运行且 cfg.localModel.autostart !== false 时后台启动并等健康。
 * @param {object} cfg
 * @param {{timeoutMs?:number, force?:boolean}} [opts] timeoutMs 等待上限（默认 cfg.localModel.startTimeoutMs || 90000）
 */
async function ensureModel(cfg, opts = {}) {
  const mode = modeOf(cfg);
  const lm = (cfg && cfg.localModel) || {};
  const t0 = Date.now();

  if (mode === 'off') {
    throw new LlmError('MODEL_DISABLED', '本机模型已禁用（localModel.mode=off）');
  }
  if (mode === 'gateway') {
    const h = await modelHealth(cfg);
    if (!h.ok) {
      throw new LlmError(
        'MODEL_GATEWAY_DOWN',
        `网关模型不可用（${h.endpoint || lm.endpoint}）：${h.error ? h.error.message : 'health 失败'}`,
      );
    }
    return {
      ok: true,
      mode,
      gateway: true,
      endpoint: h.endpoint,
      model: h.model,
      started: false,
      alreadyRunning: true,
      ms: Date.now() - t0,
    };
  }

  // mac
  const p = modelPaths(cfg);
  let status = await modelStatus(cfg);
  if (status.healthy) {
    return {
      ok: true,
      mode,
      endpoint: status.endpoint,
      model: status.model,
      started: false,
      alreadyRunning: true,
      pid: status.pid,
      ms: Date.now() - t0,
    };
  }
  if (lm.autostart === false) {
    throw new LlmError(
      'MODEL_NOT_RUNNING',
      `本机模型未运行（${status.endpoint}），且 localModel.autostart=false；请先执行 scripts/local-model-start.sh`,
    );
  }

  const waitMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : Number(lm.startTimeoutMs) > 0 ? Number(lm.startTimeoutMs) : 90000;

  // 后台启动（脚本自带幂等锁）；脚本自己的等待上限比调用方宽 5s，由本函数负责轮询判定
  let child = null;
  let spawnError = null;
  try {
    child = spawn('/bin/bash', [p.startScript], {
      detached: true,
      stdio: 'ignore',
      env: scriptEnv(cfg, { SEMANTIC_BROWSER_MODEL_START_TIMEOUT: String(Math.ceil(waitMs / 1000) + 5) }),
    });
    child.on('error', (err) => {
      spawnError = err;
    });
    child.unref();
  } catch (err) {
    spawnError = err;
  }
  if (spawnError) {
    throw new LlmError('MODEL_START_FAILED', `无法启动脚本 ${p.startScript}：${spawnError.message}`);
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(400);
    status = await modelStatus(cfg);
    if (status.healthy) {
      return {
        ok: true,
        mode,
        endpoint: status.endpoint,
        model: status.model,
        started: true,
        alreadyRunning: false,
        pid: status.pid,
        ms: Date.now() - t0,
        coldStartMs: Date.now() - t0,
      };
    }
    // pid 文件存在但进程已死 → 启动失败，立即报错
    const pid = readPid(p);
    if (pid && !pidAlive(pid)) {
      throw new LlmError('MODEL_START_FAILED', `模型进程启动后退出（pid=${pid}）。日志尾部：\n${readLogTail(p.log, 20)}`, {
        log: p.log,
      });
    }
  }

  // 超时：清理我们可能残留的进程后报错（不静默降级）
  try {
    runScriptSync('stop', cfg, {}, 8000);
  } catch (_) {
    /* 忽略清理失败，保留原始超时错误 */
  }
  throw new LlmError(
    'MODEL_START_TIMEOUT',
    `本机模型 ${waitMs}ms 内未就绪（可能模型未下载完或 MLX 依赖损坏）。日志尾部：\n${readLogTail(p.log, 20)}`,
    { log: p.log },
  );
}

/**
 * 停止本机模型服务（幂等）。
 * gateway 由远端管理，会抛 MODEL_NOT_MANAGED（不假装成功）。
 */
async function stopModel(cfg) {
  const mode = modeOf(cfg);
  if (mode === 'off') {
    return { ok: true, mode, stopped: false, wasRunning: false, pid: null, port: null, disabled: true };
  }
  if (mode === 'gateway') {
    throw new LlmError('MODEL_NOT_MANAGED', 'gateway 模式的模型在远端网关，不能由本机停止');
  }
  const r = runScriptSync('stop', cfg, {}, 20000);
  if (r.json && r.json.ok) return { ...r.json, mode };
  throw new LlmError(
    'MODEL_STOP_FAILED',
    `停止本机模型失败（exit=${r.status}）：${(r.stderr || r.stdout || '').trim().slice(-500)}`,
  );
}

module.exports = {
  ensureModel,
  modelStatus,
  stopModel,
  modelPaths,
  readLogTail,
  modeOf,
  stateRoot,
  PID_ALIVE: pidAlive,
};
