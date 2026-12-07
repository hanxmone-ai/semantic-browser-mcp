/**
 * lib/llm.js —— OpenAI-compatible 模型客户端（B local-llm 维护）
 *
 * 三种模式（cfg.localModel.mode）：
 *   mac     —— 本机 MLX 服务 http://127.0.0.1:8799/v1（默认）
 *   gateway —— OpenAI-compatible 网关（key 从环境变量或配置读取，仅内存）
 *   off     —— 禁用本机模型（调用即抛 MODEL_DISABLED，不静默改用远端）
 *
 * 导出：
 *   chat(messages, opts?, cfg) → {content, usage, ms, model, finishReason}
 *   modelHealth(cfg)           → {ok, mode, endpoint, model, latencyMs, models, modelLoaded, error?}
 *   resolveTarget(cfg)         → {mode, endpoint, model, apiKey, timeoutMs, maxTokens, temperature}
 *   LlmError, readEnvFile
 *
 * 工作区红线：不打印/不落盘任何 key；错误信息里只出现路径与变量名。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_ENDPOINT = 'http://127.0.0.1:8799/v1';
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_TOKENS = 768;
const VALID_MODES = new Set(['mac', 'gateway', 'off']);

class LlmError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = 'LlmError';
    this.code = code || 'INTERNAL';
    if (detail !== undefined) this.detail = detail;
  }
}

function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

/** 读 KEY=VALUE 环境文件（只进内存，不打印、不落盘） */
function readEnvFile(file) {
  const out = {};
  const f = expandHome(file);
  if (!f) return out;
  let text = '';
  try {
    text = fs.readFileSync(f, 'utf8');
  } catch (_) {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function stripTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

/**
 * 解析当前配置指向的模型端点。
 * @param {object} cfg 完整配置（或直接传 localModel 段）
 */
function resolveTarget(cfg) {
  const lm = (cfg && cfg.localModel) || (cfg && cfg.endpoint ? cfg : {}) || {};
  const mode = lm.mode || 'mac';
  if (!VALID_MODES.has(mode)) {
    throw new LlmError('BAD_CONFIG', `localModel.mode 非法：${mode}（只支持 mac|gateway|off）`);
  }
  if (mode === 'off') {
    throw new LlmError('MODEL_DISABLED', '本机模型已禁用（localModel.mode=off）');
  }

  const timeoutMs = Number(lm.timeoutMs) > 0 ? Number(lm.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxTokens = Number(lm.maxTokens) > 0 ? Number(lm.maxTokens) : DEFAULT_MAX_TOKENS;
  const temperature = Number.isFinite(Number(lm.temperature)) ? Number(lm.temperature) : 0.1;

  if (mode === 'gateway') {
    const g = lm.gateway || {};
    let apiKey = g.apiKey || '';
    if (!apiKey && g.apiKeyEnv && process.env[g.apiKeyEnv]) apiKey = process.env[g.apiKeyEnv];
    if (!apiKey && g.apiKeyFile) {
      const env = readEnvFile(g.apiKeyFile);
      if (g.apiKeyEnv && env[g.apiKeyEnv]) apiKey = env[g.apiKeyEnv];
    }
    if (!apiKey) apiKey = lm.apiKey || '';
    return {
      mode,
      endpoint: stripTrailingSlash(g.endpoint || lm.endpoint || DEFAULT_ENDPOINT),
      model: g.model || lm.model || 'local',
      apiKey,
      timeoutMs,
      maxTokens,
      temperature,
    };
  }

  return {
    mode,
    endpoint: stripTrailingSlash(lm.endpoint || DEFAULT_ENDPOINT),
    model: lm.model || '',
    apiKey: lm.apiKey || '',
    timeoutMs,
    maxTokens,
    temperature,
  };
}

function authHeaders(target) {
  const headers = { 'content-type': 'application/json' };
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
  return headers;
}

/** 收集底层网络错误链里的 code（Node fetch 把 ECONNREFUSED 包在 TypeError.cause 里） */
function collectErrorCodes(err) {
  const out = [];
  const seen = new Set();
  const walk = (e) => {
    if (!e || typeof e !== 'object' || seen.has(e)) return;
    seen.add(e);
    if (typeof e.code === 'string') out.push(e.code);
    if (Array.isArray(e.errors)) e.errors.forEach(walk);
    if (e.cause) walk(e.cause);
  };
  walk(err);
  return out;
}

/** 把底层网络错误包装成带 code 的 LlmError（不泄露 key / body） */
function wrapFetchError(err, endpoint, timeoutMs) {
  if (err && err.code === 'LLM_TIMEOUT') return err;
  if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
    return new LlmError('LLM_TIMEOUT', `模型请求超时（${timeoutMs}ms，${endpoint}）`);
  }
  if (err instanceof LlmError) return err;
  const codes = collectErrorCodes(err);
  if (codes.includes('ECONNREFUSED') || codes.includes('ECONNRESET') || codes.includes('EHOSTUNREACH')) {
    return new LlmError(
      'LLM_CONNECT',
      `模型服务未监听（${endpoint}）：先用 scripts/local-model-start.sh 启动，或检查 localModel.mode/endpoint`,
    );
  }
  if (codes.includes('ENOTFOUND') || codes.includes('EAI_AGAIN')) {
    return new LlmError('LLM_CONNECT', `模型端点域名解析失败（${endpoint}）`);
  }
  return new LlmError('LLM_NETWORK', `模型请求失败（${endpoint}）：${err && err.message ? err.message : String(err)}`);
}

async function fetchJson(url, { method = 'GET', headers, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      throw new LlmError('LLM_BAD_RESPONSE', `模型返回非 JSON（HTTP ${res.status}）：${String(text).slice(0, 300)}`);
    }
    if (!res.ok) {
      const msg = json && (json.error?.message || json.error || json.detail);
      throw new LlmError(
        'LLM_HTTP',
        `模型 HTTP ${res.status}${msg ? `：${typeof msg === 'string' ? msg.slice(0, 300) : JSON.stringify(msg).slice(0, 300)}` : ''}`,
        { status: res.status },
      );
    }
    return { json, status: res.status, ms: Date.now() - t0 };
  } catch (err) {
    if (err instanceof LlmError) throw err;
    throw wrapFetchError(err, url, timeoutMs);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * OpenAI /chat/completions。
 * @param {Array<{role:string,content:string}>} messages
 * @param {object} [opts] {temperature, maxTokens, timeoutMs, model, stop, responseFormat, signal?}
 * @param {object} cfg 完整配置
 * @returns {Promise<{content:string, usage:object|null, ms:number, model:string, finishReason:string|null}>}
 */
async function chat(messages, opts = {}, cfg) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LlmError('BAD_ARG', 'chat(messages) 需要非空消息数组');
  }
  for (const m of messages) {
    if (!m || typeof m !== 'object' || !m.role) {
      throw new LlmError('BAD_ARG', 'messages 每项必须是 {role, content}');
    }
  }
  const target = resolveTarget(cfg);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : target.timeoutMs;
  const body = {
    model: opts.model || target.model,
    messages,
    max_tokens: Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : target.maxTokens,
    temperature: Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : target.temperature,
    stream: false,
  };
  // mlx_lm.server 会忽略未知字段；gateway(LiteLLM) 支持 json_object 时更稳。默认不传，JSON 由提示词保证。
  if (opts.responseFormat) body.response_format = opts.responseFormat;
  if (opts.stop) body.stop = opts.stop;

  const { json, ms } = await fetchJson(`${target.endpoint}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(target),
    body,
    timeoutMs,
  });

  const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : undefined;
  if (typeof content !== 'string' || content.length === 0) {
    throw new LlmError('LLM_BAD_RESPONSE', '模型返回缺少 choices[0].message.content', {
      keys: json && typeof json === 'object' ? Object.keys(json).slice(0, 8) : [],
    });
  }
  return {
    content,
    usage: json.usage || null,
    ms,
    model: json.model || body.model,
    finishReason: choice.finish_reason || null,
  };
}

/**
 * 模型健康检查（永不抛错，返回状态对象）。
 * @returns {Promise<{ok:boolean, mode:string, endpoint:string|null, model:string|null,
 *   latencyMs:number|null, models:string[], modelLoaded:boolean|null, error?:{code,message}}>}
 */
async function modelHealth(cfg) {
  let target;
  try {
    target = resolveTarget(cfg);
  } catch (err) {
    return {
      ok: false,
      mode: (cfg && cfg.localModel && cfg.localModel.mode) || 'off',
      endpoint: null,
      model: (cfg && cfg.localModel && cfg.localModel.model) || null,
      latencyMs: null,
      models: [],
      modelLoaded: null,
      error: { code: err.code || 'BAD_CONFIG', message: err.message },
    };
  }
  const timeoutMs = Math.min(3000, target.timeoutMs);
  const t0 = Date.now();
  try {
    const { json } = await fetchJson(`${target.endpoint}/models`, {
      headers: authHeaders(target),
      timeoutMs,
    });
    const models = Array.isArray(json?.data)
      ? json.data.map((m) => (m && m.id) || '').filter(Boolean)
      : [];
    // mlx_lm.server 加载模型期间 /v1/models 已 200，/health 503；本地模式追加就绪探测
    let ready = null;
    if (target.mode === 'mac') {
      try {
        // 注意 /health 在站点根路径，不在 /v1 下
        const healthUrl = `${target.endpoint.replace(/\/v1$/, '')}/health`;
        const h = await fetchJson(healthUrl, {
          headers: authHeaders(target),
          timeoutMs: Math.min(1500, timeoutMs),
        });
        ready = !!(h.json && (h.json.status === 'ok' || h.json.ok === true));
      } catch (err) {
        if (err.code === 'LLM_HTTP' && err.detail && err.detail.status === 503) ready = false;
        // 404（旧版无 /health）或其它错误：保持 null=未知，不影响 models 结论
      }
    }
    const ok = ready !== false;
    return {
      ok,
      mode: target.mode,
      endpoint: target.endpoint,
      model: target.model,
      latencyMs: Date.now() - t0,
      models,
      modelLoaded: target.model ? models.includes(target.model) : null,
      ready,
      ...(ok ? {} : { error: { code: 'MODEL_LOADING', message: '模型正在加载（httpd 已监听，/health 未就绪）' } }),
    };
  } catch (err) {
    return {
      ok: false,
      mode: target.mode,
      endpoint: target.endpoint,
      model: target.model,
      latencyMs: Date.now() - t0,
      models: [],
      modelLoaded: null,
      error: { code: err.code || 'LLM_HEALTH_FAILED', message: err.message },
    };
  }
}

module.exports = {
  chat,
  modelHealth,
  resolveTarget,
  readEnvFile,
  LlmError,
  DEFAULT_ENDPOINT,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_TOKENS,
};
