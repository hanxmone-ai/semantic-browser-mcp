/**
 * lib/distill.js —— 初级网页识别 / 页面压缩（B local-llm 维护）
 *
 * 契约见 ARCHITECTURE.md §6：
 *   distillPage({goal, snapshotText, url, title, cfg}) → {
 *     page, summary, key_facts, actions:[{ref,do,label}], notes,
 *     meta:{model, ms, endpoint, mode}
 *   }
 *
 * 设计要点：
 * - 输入是确定性压缩后的**文本快照**（@eN DSL），不是 HTML；
 * - 两道确定性压缩：① 快照截断到 cfg.localModel.snapshotMaxChars；
 *   ② digestSnapshot() 去掉长 href、限链接条数、正文限长（保 ref 不变）→ 降低小模型 prefill 延迟；
 * - 提示词克制：中文输出、只输出 JSON、ref 必须来自输入、≤5 条 actions、summary ≤160 字；
 * - 解析容错：剥 ```json 围栏、从噪音里找第一个平衡的 JSON 对象；
 * - 解析失败 → 抛 DISTILL_FAILED（带原始输出片段），**不静默回退**；
 * - ref 校验：只保留出现在输入快照里的 @eN，被过滤的数量写进 notes（不静默丢弃）；
 * - 模型生命周期由调用方（daemon 的 see 命令）用 model-service.ensureModel 负责，本模块只发请求。
 */
'use strict';

const { chat, resolveTarget, LlmError } = require('./llm');

const PAGE_TYPES = ['login', 'search', 'form', 'article', 'list', 'product', 'chat', 'error', 'other'];
const ACTION_VERBS = ['click', 'type', 'press', 'hover', 'scroll', 'select', 'check', 'upload', 'wait'];
const SUMMARY_MAX_CHARS = 160;
const MAX_ACTIONS = 5;
const MAX_FACTS = 6;
const MAX_NOTES = 6;

// 英文提示词更省 token（Qwen 对英文 tokenize 约 4 字符/token，中文约 1 字/token）
const SYSTEM_PROMPT = [
  'You are a webpage-snapshot analyzer running locally. Input is a compact rendered-page snapshot:',
  '- line 1: URL / Title / element count;',
  '- then one interactive element per line: `@eN type "label" attrs` (e.g. `@e3 button "Sign in"`);',
  '- after `--- text ---`: page text excerpts.',
  'Given the user goal, output EXACTLY ONE JSON object, no markdown, no code fences, no explanation:',
  '{"page":"article","summary":"...","key_facts":["..."],"actions":[{"ref":"@e3","do":"click","label":"..."}],"notes":["..."]}',
  'Rules:',
  '1. `page` classifies the PAGE ITSELF (not the goal), exactly one word from: login, search, form, article (article/blog/news/wiki content), list, product, chat, error, other.',
  '2. `ref` must be copied verbatim from an input @eN; give 1-3 next actions that best serve the user goal (max 5); use [] if unsure. Never invent refs.',
  '3. `summary` in Chinese, <=50 characters, 1 sentence, describes the page (not the next action), only what the snapshot shows.',
  '4. `key_facts` <=3 and `notes` <=2, each a short Chinese string (notable prices/titles/errors/captcha/login-wall only).',
  '5. `do` is one of: click,type,press,hover,scroll,select,check,upload,wait.',
  '6. Never invent facts. Keep the whole JSON compact (under 80 tokens).',
  'Example (a sign-in page with @e1 email, @e2 password, @e3 button):',
  '{"page":"login","summary":"登录页，包含邮箱和密码输入框","key_facts":["需要密码登录"],"actions":[{"ref":"@e2","do":"type","label":"输入密码"},{"ref":"@e3","do":"click","label":"登录"}],"notes":[]}',
  'Output the JSON object now:',
].join('\n');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 截断到 N 个字符（按码点，避免切坏 emoji） */
function truncateChars(s, maxChars) {
  const chars = Array.from(String(s || ''));
  if (chars.length <= maxChars) return { text: String(s || ''), truncated: false, dropped: 0 };
  const dropped = chars.length - maxChars;
  return {
    text: chars.slice(0, maxChars).join('') + `\n…（快照已截断，省略 ${dropped} 字符）`,
    truncated: true,
    dropped,
  };
}

/** 输入快照里出现过的所有 @eN（用于 ref 校验） */
function extractRefs(snapshotText) {
  const set = new Set();
  const re = /@e\d+/g;
  let m;
  while ((m = re.exec(snapshotText)) !== null) set.add(m[0]);
  return set;
}

/** 元素行分类：link / 可操作控件（表单相关优先保留） */
function classifyTag(tag) {
  const t = String(tag || '').toLowerCase();
  const isLink = t === 'link' || t === 'a' || t.startsWith('a[') || t.includes('role="link"');
  const isControl = !isLink && (
    t === 'button'
    || t === 'select'
    || t === 'textarea'
    || t === 'checkbox'
    || t === 'radio'
    || t === 'file'
    || t === 'combobox'
    || t === 'summary'
    || t.startsWith('input')
    || t.includes('role="button"')
    || t.includes('contenteditable')
  );
  return { isLink, isControl };
}

/**
 * 确定性压缩（进小模型前的最后一道裁剪）：
 * - 首行 URL/Title 原样保留；
 * - 元素行保留「@eN 类型 "标签"」主干，丢掉长 href（ref 才是动作需要的，URL 对分类/摘要无用）；
 * - 表单控件保留 value/placeholder/options/accept 等必要属性；
 * - 链接最多保留 maxLinkLines 条（导航栏刷屏内容对「初级识别」意义小）；
 * - 正文只保留前 textChars 字符；
 * - 结果再按 digestMaxChars 硬截断（先砍正文、再砍尾部元素）。
 * 目的：把 5k 字符快照压到 ~2.4k 字符，降低本机小模型 prefill 延迟（p95 目标）。
 */
function digestSnapshot(snapshotText, opts = {}) {
  const src = String(snapshotText || '');
  const snapshotMax = Number(opts.snapshotMaxChars) > 0 ? Number(opts.snapshotMaxChars) : 5000;
  const digestMaxChars = Number(opts.digestMaxChars) > 0
    ? Math.min(Number(opts.digestMaxChars), snapshotMax)
    : Math.min(2400, snapshotMax);
  const maxLinkLines = Number(opts.maxLinkLines) > 0 ? Number(opts.maxLinkLines) : 32;
  const textChars = Number(opts.textChars) > 0 ? Number(opts.textChars) : 700;

  const marker = '--- text ---';
  const idx = src.indexOf(marker);
  const headPart = idx >= 0 ? src.slice(0, idx) : src;
  const textPart = idx >= 0 ? src.slice(idx + marker.length) : '';

  const rawLines = headPart.split(/\r?\n/);
  const header = (rawLines.shift() || '').trim();
  const rows = []; // {line, isControl}
  let linkKept = 0;
  let droppedLinks = 0;
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(@e\d+)\s+(\S+)\s*(.*)$/);
    if (!m) {
      rows.push({ line: line.slice(0, 160), isControl: false });
      continue;
    }
    const [, ref, tag, rest] = m;
    const labelMatch = rest.match(/"([^"]*)"/);
    const label = labelMatch ? labelMatch[1] : '';
    const { isLink, isControl } = classifyTag(tag);
    if (isLink) {
      if (linkKept >= maxLinkLines) {
        droppedLinks += 1;
        continue;
      }
      linkKept += 1;
      // 链接只留标签，丢掉 href（长 URL 很贵且对识别无用）
      rows.push({ line: label ? `${ref} ${tag} "${label}"` : `${ref} ${tag}`, isControl: false });
      continue;
    }
    const keep = [];
    for (const pat of [/value="[^"]*"/, /placeholder=[^\s]+/, /options=\[[^\]]*\]/, /accept=[^\s]+/, /checked\b/, /empty\b/, /disabled\b/]) {
      const mm = rest.match(pat);
      if (mm) keep.push(mm[0]);
    }
    rows.push({
      line: `${ref} ${tag}${label ? ` "${label}"` : ''}${keep.length ? ' ' + keep.join(' ') : ''}`,
      isControl,
    });
  }

  // 正文截断到 textChars，保留行边界
  let text = textPart.replace(/^\s+/, '');
  if (text.length > textChars) {
    const cut = text.slice(0, textChars);
    const lastNl = cut.lastIndexOf('\n');
    text = (lastNl > textChars * 0.5 ? cut.slice(0, lastNl) : cut) + '\n…（正文截断）';
  }

  const headerLine = droppedLinks > 0
    ? `${header}${header.includes('|') ? ' ' : ' | '}linksDropped=${droppedLinks}`
    : header;
  const build = (rs, txt) => {
    const body = rs.map((r) => r.line).join('\n');
    return txt ? `${headerLine}\n${body}\n${marker}\n${txt}` : `${headerLine}\n${body}`;
  };
  let result = build(rows, text);
  // 超预算：先砍正文
  while (result.length > digestMaxChars && text.length > 200) {
    let t = text.slice(0, Math.floor(text.length * 0.75));
    const lastNl = t.lastIndexOf('\n');
    if (lastNl > 100) t = t.slice(0, lastNl);
    text = t;
    result = build(rows, text);
  }
  // 再砍尾部元素（从后往前砍非控件行，保留表单控件）
  while (result.length > digestMaxChars && rows.length > 8) {
    let cutAt = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (!rows[i].isControl) { cutAt = i; break; }
    }
    if (cutAt < 0) break;
    rows = rows.slice(0, cutAt);
    result = build(rows, text);
  }
  if (result.length > digestMaxChars) {
    result = result.slice(0, digestMaxChars);
    const lastNl = result.lastIndexOf('\n');
    result = (lastNl > 100 ? result.slice(0, lastNl) : result) + '\n…（快照压缩截断）';
  }
  return {
    text: result,
    originalChars: src.length,
    digestChars: result.length,
    applied: result.length < src.length,
    linksDropped: droppedLinks,
  };
}

function buildUserPrompt({ goal, snapshot, url, title }) {
  const parts = [];
  parts.push(`URL: ${url || '(unknown)'}`);
  parts.push(`Title: ${title || '(unknown)'}`);
  parts.push(`User goal: ${goal && String(goal).trim() ? String(goal).trim() : '(none; classify the page and suggest the most likely primary action)'}`);
  parts.push('Snapshot:');
  parts.push(snapshot);
  return parts.join('\n');
}

/** 剥 ```json / ``` 围栏 */
function stripFences(text) {
  let t = String(text || '').trim();
  const fence = t.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```\s*$/);
  if (fence) return fence[1].trim();
  return t;
}

/** 从任意文本中找第一个括号平衡的 JSON 对象（跳过字符串内的括号/转义） */
function findBalancedJsonObject(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 解析模型输出为对象；失败一律抛 DISTILL_FAILED（含原始片段，便于定位）。
 */
function parseDistillOutput(raw) {
  const text = stripFences(raw);
  const candidates = [text];
  const balanced = findBalancedJsonObject(text);
  if (balanced && balanced !== text) candidates.push(balanced);

  let lastErr = null;
  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (isPlainObject(obj)) return obj;
      lastErr = new Error('JSON 顶层不是对象');
    } catch (err) {
      lastErr = err;
    }
  }
  throw new LlmError('DISTILL_FAILED', `本机模型输出不是合法 JSON：${lastErr ? lastErr.message : '无 JSON 对象'}`, {
    raw: String(raw || '').slice(0, 1200),
  });
}

/** 纯截断（不附加提示语，用于 summary/label 等字段） */
function clip(s, maxChars) {
  const chars = Array.from(String(s || ''));
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : String(s || '');
}

function toStr(v, maxChars = 80) {
  if (typeof v === 'string') return clip(v.trim(), maxChars);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function toStringList(v, limit) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    let s = '';
    if (typeof item === 'string') s = item.trim();
    else if (typeof item === 'number' || typeof item === 'boolean') s = String(item);
    else if (isPlainObject(item)) {
      s = toStr(item.text || item.fact || item.note || item.label || '', 100);
    }
    if (s) out.push(clip(s, 100));
    if (out.length >= limit) break;
  }
  return out;
}

/** 校验/规范化模型输出，ref 必须来自输入快照 */
function normalizeUnderstanding(obj, { snapshotText, refs }) {
  const out = { page: 'other', summary: '', key_facts: [], actions: [], notes: [] };
  const page = String(obj.page || '').trim().toLowerCase();
  out.page = PAGE_TYPES.includes(page) ? page : 'other';

  out.summary = clip(toStr(obj.summary, SUMMARY_MAX_CHARS + 40), SUMMARY_MAX_CHARS).trim();
  out.key_facts = toStringList(obj.key_facts, MAX_FACTS);
  out.notes = toStringList(obj.notes, MAX_NOTES);

  const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
  const filtered = [];
  const usedRefs = new Set();
  let invalidRefs = 0;
  let duplicateRefs = 0;
  for (const a of rawActions) {
    if (!isPlainObject(a)) continue;
    const rawRef = String(a.ref || a.refId || '').trim();
    if (!rawRef) {
      invalidRefs += 1;
      continue;
    }
    const ref = rawRef.startsWith('@') ? rawRef : `@${rawRef}`;
    if (!/^@e\d+$/.test(ref) || !refs.has(ref)) {
      invalidRefs += 1;
      continue;
    }
    if (usedRefs.has(ref)) {
      duplicateRefs += 1;
      continue;
    }
    usedRefs.add(ref);
    let verb = String(a.do || a.action || 'click').trim().toLowerCase();
    if (!ACTION_VERBS.includes(verb)) verb = 'click';
    filtered.push({ ref, do: verb, label: clip(toStr(a.label || a.text || '', 80), 80).trim() });
    if (filtered.length >= MAX_ACTIONS) break;
  }
  out.actions = filtered;
  if (invalidRefs > 0) {
    out.notes = out.notes.slice(0, MAX_NOTES - 1).concat([`已过滤 ${invalidRefs} 条 ref 不在输入快照中的动作`]);
  }
  if (duplicateRefs > 0) {
    out.notes = out.notes.slice(0, MAX_NOTES - 1).concat([`已合并 ${duplicateRefs} 条重复 ref 的动作`]);
  }
  return out;
}

/**
 * 页面初级识别（本机小模型）。
 * @param {object} p
 * @param {string} [p.goal]
 * @param {string} p.snapshotText 紧凑 @eN 快照
 * @param {string} [p.url]
 * @param {string} [p.title]
 * @param {object} [p.cfg] 完整配置（兼容 ARCHITECTURE 里的 p.config）
 * @param {object} [p.config] 兼容别名
 * @returns {Promise<{page:string, summary:string, key_facts:string[], actions:Array<{ref,do,label}>,
 *   notes:string[], meta:{model:string, ms:number, endpoint:string, mode:string, usage?:object,
 *   snapshotChars:number, digestChars:number, promptChars:number, truncated:boolean}}>}
 */
async function distillPage({ goal, snapshotText, url, title, cfg, config }) {
  const conf = cfg || config || {};
  const lm = conf.localModel || {};
  const target = resolveTarget(conf); // mode=off 会抛 MODEL_DISABLED

  if (typeof snapshotText !== 'string' || snapshotText.trim().length === 0) {
    throw new LlmError('DISTILL_BAD_INPUT', 'distillPage 需要非空 snapshotText（先 browser state 拿快照）');
  }
  const maxChars = Number(lm.snapshotMaxChars) > 0 ? Number(lm.snapshotMaxChars) : 5000;
  const trunc = truncateChars(snapshotText, maxChars);
  const digest = lm.digest === false ? null : digestSnapshot(trunc.text, {
    snapshotMaxChars: maxChars,
    digestMaxChars: lm.digestMaxChars,
    maxLinkLines: lm.digestMaxLinkLines,
    textChars: lm.digestTextChars,
  });
  const inputText = digest ? digest.text : trunc.text;
  const refs = extractRefs(inputText);
  const userPrompt = buildUserPrompt({ goal, snapshot: inputText, url, title });
  const maxTokens = Number(lm.maxTokens) > 0 ? Number(lm.maxTokens) : 768;
  const timeoutMs = Number(lm.timeoutMs) > 0 ? Number(lm.timeoutMs) : 30000;

  const t0 = Date.now();
  const res = await chat(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
    { maxTokens, temperature: lm.temperature ?? 0.1, timeoutMs },
    conf,
  );
  const ms = res.ms;

  const parsed = parseDistillOutput(res.content); // DISTILL_FAILED 时抛出
  const understanding = normalizeUnderstanding(parsed, { snapshotText: inputText, refs });
  understanding.meta = {
    model: res.model || target.model,
    ms,
    endpoint: target.endpoint,
    mode: target.mode,
    usage: res.usage || null,
    finish_reason: res.finishReason || null,
    snapshotChars: trunc.text.length,
    snapshotTruncated: trunc.truncated,
    digestChars: inputText.length,
    digestApplied: Boolean(digest && digest.applied),
    linksDropped: digest ? digest.linksDropped : 0,
    promptChars: SYSTEM_PROMPT.length + userPrompt.length,
    distillationMs: Date.now() - t0,
  };
  return understanding;
}

module.exports = {
  distillPage,
  // 供测试/集成复用
  SYSTEM_PROMPT,
  buildUserPrompt,
  digestSnapshot,
  parseDistillOutput,
  normalizeUnderstanding,
  extractRefs,
  stripFences,
  truncateChars,
  classifyTag,
  PAGE_TYPES,
  ACTION_VERBS,
  SUMMARY_MAX_CHARS,
  MAX_ACTIONS,
};
