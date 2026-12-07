/**
 * lib/snapshot.js —— DOM + a11y → 紧凑语义快照（@eN refs）
 *
 * 格式（见 ARCHITECTURE.md 第 4 节）：
 *   URL https://example.com/ | Title "Example Domain" | 8 els
 *   @e1 link "More information..." href=https://iana.org/...
 *   @e2 button "Sign in"
 *   @e3 input[email] "Email" placeholder=you@example.com value=""
 *   @e4 input[password] "Password" value="•••"
 *   @e5 textarea "Message" empty
 *   @e6 select "Country" value=US options=[US,CN,...]
 *   @e7 checkbox "I agree" checked
 *   @e8 file "Upload PDF" accept=.pdf
 *   --- text ---
 *   H1 Example Domain
 *   P This domain is for use in illustrative examples...
 *
 * 要点：
 *   - 只收可见元素（display/visibility/opacity/aria-hidden/bbox）；隐藏的 <input type=file>
 *     例外（真实站点几乎都用 display:none + 自定义按钮，upload 依赖它，标注 hidden）；
 *   - ref 用 data-sb-ref 属性绑定到 DOM，快照重编号时先清掉旧属性；
 *   - 同 href 链接去重（默认最多 3 个）；敏感值一律 '•••'；
 *   - 预算裁剪优先级：可交互元素 > 标题 > 正文 > frame 标注；宁可截断正文也不丢交互元素；
 *   - shadow DOM（open）与同源 iframe 递归穿透；跨域 iframe 只做标注，不卡死；
 *   - stats.rawChars = 完整 body innerText + 可交互元素全量序列化字符数（压缩比证据）。
 */
'use strict';

const MASK = '•••';

/** 文本块选择器（快照正文区） */
const TEXT_TAGS = { h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, p: 1, li: 1, blockquote: 1, pre: 1, figcaption: 1, dd: 1, dt: 1, caption: 1 };

const SENSITIVE_NAME_RE = /pass(word|wd)?|pwd|secret|token|otp|cvv|api[-_]?key/i;

function numOr(v, d) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

/** 快照选项默认值（config.snapshot 可覆盖） */
function normalizeOptions(opts) {
  const o = opts || {};
  return {
    maxChars: Math.max(40, Math.round(numOr(o.maxChars, 6000))),
    maxElements: Math.max(1, Math.round(numOr(o.maxElements, 150))),
    includeText: o.includeText !== false,
    includeRawStats: o.includeRawStats !== false,
    sameHrefLimit: Math.max(1, Math.round(numOr(o.sameHrefLimit, 3))),
    sensitive: o.sensitive !== false,
    nameChars: Math.max(8, Math.round(numOr(o.nameChars, 80))),
    hrefChars: Math.max(16, Math.round(numOr(o.hrefChars, 160))),
    valueChars: Math.max(8, Math.round(numOr(o.valueChars, 80))),
    textBlockChars: Math.max(24, Math.round(numOr(o.textBlockChars, 200))),
    maxOptions: Math.max(1, Math.round(numOr(o.maxOptions, 8))),
    optionChars: Math.max(4, Math.round(numOr(o.optionChars, 16))),
    maxTexts: Math.max(1, Math.round(numOr(o.maxTexts, 400))),
    maxTextBlocks: Math.max(1, Math.round(numOr(o.maxTextBlocks, 20))),
    textBudgetCap: Math.max(40, Math.round(numOr(o.textBudgetCap, 2000))),
    textBudgetRatio: Math.min(1, Math.max(0, numOr(o.textBudgetRatio, 0.3))),
  };
}

function withDefaults(opts) {
  const o = opts || {};
  return {
    maxChars: numOr(o.maxChars, 6000),
    maxElements: numOr(o.maxElements, 150),
    includeText: o.includeText !== false,
    includeRawStats: o.includeRawStats !== false,
    sameHrefLimit: numOr(o.sameHrefLimit, 3),
    sensitive: o.sensitive !== false,
    nameChars: numOr(o.nameChars, 80),
    hrefChars: numOr(o.hrefChars, 160),
    valueChars: numOr(o.valueChars, 80),
    textBlockChars: numOr(o.textBlockChars, 200),
    maxOptions: numOr(o.maxOptions, 8),
    optionChars: numOr(o.optionChars, 16),
    maxTexts: numOr(o.maxTexts, 400),
    maxTextBlocks: numOr(o.maxTextBlocks, 20),
    textBudgetCap: numOr(o.textBudgetCap, 2000),
    textBudgetRatio: numOr(o.textBudgetRatio, 0.3),
  };
}

// ---------- 纯文本工具（Node 侧，同时被格式化与 raw 统计使用） ----------

function normText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

function truncText(s, n) {
  const t = normText(s);
  if (!n || t.length <= n) return t;
  return t.slice(0, Math.max(1, n - 1)) + '…';
}

/** 双引号字符串（转义反斜杠与引号），用于 name/title */
function quote(s) {
  return '"' + String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** 属性值：空 -> ""；纯 token -> 原样；含空白/引号 -> 加引号 */
function attrVal(v, max) {
  const s = truncText(v, max);
  if (s === '') return '""';
  if (s === MASK) return quote(MASK);
  if (/^[^\s"'`]+$/.test(s)) return s;
  return quote(s);
}

/** options=[...] 里的单个 token（去掉会破坏 DSL 的 , [ ]） */
function optToken(v, max) {
  let s = truncText(v, max);
  if (!s) return '∅';
  s = s.replace(/[,[\]]/g, '／');
  return s;
}

function estimateTokens(chars) {
  return Math.ceil(Math.max(0, Number(chars) || 0) / 4);
}

/** 从快照文本里取 URL（diff 判断是否同一页） */
function snapshotUrl(text) {
  const m = /^URL\s+(\S+)/.exec(String(text || ''));
  return m ? m[1] : '';
}

// ---------- 角色推断 / 序列化（Node 侧，纯函数可单测） ----------

const EXPLICIT_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'combobox', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'switch', 'option', 'treeitem', 'slider', 'spinbutton', 'textbox', 'searchbox',
]);

/** DOM 描述 -> DSL role（如 input[email] / select[multiple]） */
function inferRole(item) {
  if (!item) return null;
  const tag = String(item.tag || '').toLowerCase();
  const type = String(item.type || '').toLowerCase();
  const explicit = String(item.roleAttr || '').toLowerCase().trim();
  if (explicit && EXPLICIT_ROLES.has(explicit)) {
    if (explicit === 'textbox') return 'input[text]';
    if (explicit === 'searchbox') return 'input[search]';
    return explicit;
  }
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'textarea') return 'textarea';
  if (tag === 'select') return item.multiple ? 'select[multiple]' : 'select';
  if (tag === 'input') {
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'file') return 'file';
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
    if (type === 'hidden') return null;
    if (type === 'range') return 'slider';
    return 'input[' + (type || 'text') + ']';
  }
  if (item.editable) return 'editable';
  if (explicit) return explicit;
  return 'element';
}

function itemIsSensitive(item, opts) {
  if (!item) return false;
  if (item.masked === true) return true;
  if (String(item.type || '').toLowerCase() === 'password') return true;
  if (opts && opts.sensitive === false) return false;
  const hint = [item.name, item.tag, item.type, item.roleAttr].join(' ');
  return SENSITIVE_NAME_RE.test(hint);
}

/** 值打码：密码/敏感字段一律 '•••'，其余按需截断 */
function displayValue(item, opts) {
  const raw = String(item.value == null ? '' : item.value);
  if (raw === '') return '';
  if (raw === MASK) return MASK;
  if (itemIsSensitive(item, opts)) return MASK;
  return truncText(raw, opts.valueChars);
}

function valuePart(item, opts, textareaStyle) {
  const v = displayValue(item, opts);
  if (v === '') return textareaStyle ? 'empty' : 'value=""';
  return 'value=' + attrVal(v, opts.valueChars);
}

/**
 * 单个元素 -> 一行 DSL（ref 缺省时不输出 @eN，用于 raw 统计里也可带 ref）。
 * @param {object} item 浏览器采集的描述
 * @param {object} opts normalizeOptions() 结果
 * @returns {string|null}
 */
function serializeItem(item, opts) {
  const o = withDefaults(opts);
  const role = inferRole(item);
  if (!role) return null;
  const parts = [];
  if (item.ref) parts.push('@' + String(item.ref).replace(/^@/, ''));
  parts.push(role);
  const name = o.sensitive ? truncText(item.name, o.nameChars) : truncText(item.name, o.nameChars);
  if (name) parts.push(quote(name));
  if (item.disabled === true) parts.push('disabled');
  if (item.hidden === true) parts.push('hidden');

  if (role === 'link') {
    if (item.href) parts.push('href=' + attrVal(item.href, o.hrefChars));
    return parts.join(' ');
  }
  if (role === 'file') {
    if (item.accept) parts.push('accept=' + attrVal(item.accept, 48));
    if (item.multiple === true) parts.push('multiple');
    return parts.join(' ');
  }
  if (role === 'checkbox' || role === 'radio' || role === 'switch') {
    parts.push(item.checked === true ? 'checked' : 'unchecked');
    return parts.join(' ');
  }
  if (role === 'select' || role === 'select[multiple]') {
    const selected = Array.isArray(item.selected) ? item.selected.map(String) : [];
    if (item.multiple === true) {
      if (selected.length) parts.push('selected=[' + selected.map((v) => optToken(v, o.optionChars)).join(',') + ']');
    } else if (selected.length) {
      const v = displayValue({ value: selected[0] }, o);
      parts.push(v === '' ? 'value=""' : 'value=' + attrVal(v, o.valueChars));
    }
    if (Array.isArray(item.options) && item.options.length) {
      const tokens = item.options.map((op) => optToken(op && (op.value !== '' && op.value != null ? op.value : op.text), o.optionChars));
      parts.push('options=[' + tokens.join(',') + (item.optionsTruncated ? ',…' : '') + ']');
    }
    return parts.join(' ');
  }
  if (role === 'textarea' || role === 'editable' || role === 'textbox') {
    if (item.placeholder && item.placeholder !== item.name) parts.push('placeholder=' + attrVal(item.placeholder, 40));
    parts.push(valuePart(item, o, true));
    return parts.join(' ');
  }
  if (role.indexOf('input[') === 0 || role === 'combobox' || role === 'searchbox' || role === 'slider' || role === 'spinbutton') {
    if (item.placeholder && item.placeholder !== item.name) parts.push('placeholder=' + attrVal(item.placeholder, 40));
    parts.push(valuePart(item, o, false));
    if (role === 'combobox' && item.expanded !== undefined) parts.push(item.expanded ? 'expanded' : 'collapsed');
    return parts.join(' ');
  }
  // button / tab / menuitem / option / element ...
  return parts.join(' ');
}

// ---------- 浏览器内采集函数（整段在页面上下文执行，不能引用模块变量） ----------

function collectPageInBrowser(opts) {
  opts = opts || {};
  const ITEM_SEL = [
    'a[href]', 'button', 'input', 'textarea', 'select', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="combobox"]',
    '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
    '[role="switch"]', '[role="option"]', '[role="searchbox"]', '[role="textbox"]', '[role="slider"]',
    '[contenteditable="true"]', '[contenteditable=""]', '[onclick]', '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  const TEXT_TAGS = { h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, p: 1, li: 1, blockquote: 1, pre: 1, figcaption: 1, dd: 1, dt: 1, caption: 1 };
  const MAX_ITEMS = Math.max(1, opts.maxElements || 150);
  const MAX_TEXTS = Math.max(1, opts.maxTexts || 400);
  const NAME_MAX = 240;
  const TEXT_MAX = 320;
  const MAX_OPTIONS = Math.max(2, opts.maxOptions || 8);

  const result = {
    url: String(location.href || ''),
    title: String(document.title || ''),
    bodyTextLen: 0,
    rawElsChars: 0,
    rawDomChars: 0,
    items: [],
    texts: [],
    totalCandidates: 0,
    textsTruncated: false,
    crossFrames: [],
    linkCounts: {},
  };
  const seenRoots = new WeakSet();
  const seenDocs = new WeakSet();
  let refSeq = 0;

  function norm(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }
  function trunc(s, n) {
    const t = norm(s);
    if (!n || t.length <= n) return t;
    return t.slice(0, Math.max(1, n - 1)) + '…';
  }
  function quoteInPage(s) {
    return '"' + norm(s).replace(/"/g, "'") + '"';
  }
  function isSensitive(el) {
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (type === 'password') return true;
    const hint = ['name', 'id', 'placeholder', 'autocomplete', 'aria-label', 'data-testid', 'data-test']
      .map(function (a) { return el.getAttribute(a) || ''; }).join(' ');
    return /pass(word|wd)?|pwd|secret|token|otp|cvv|api[-_]?key/i.test(hint);
  }
  function readValue(el) {
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const v = String(el.value == null ? '' : el.value);
      // 敏感字段只在非空时打码（空值仍显示 value=""，模型需要知道没填）
      if (isSensitive(el)) return v.length ? '•••' : '';
      return v.length > 200 ? v.slice(0, 200) : v;
    }
    if (el.isContentEditable) {
      const v = String(el.innerText != null ? el.innerText : el.textContent);
      if (isSensitive(el)) return v.length ? '•••' : '';
      return trunc(v, 200);
    }
    return '';
  }
  /** 阅读值（raw 统计用）：不裁剪，敏感值仍只计 '•••' */
  function readValueFull(el) {
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const v = String(el.value == null ? '' : el.value);
      return isSensitive(el) ? (v.length ? '•••' : '') : v;
    }
    if (el.isContentEditable) {
      const v = String(el.innerText != null ? el.innerText : el.textContent);
      return isSensitive(el) ? (v.length ? '•••' : '') : v;
    }
    return '';
  }
  function visible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const tag = String(el.tagName || '').toLowerCase();
      if (tag === 'input' && String(el.getAttribute('type') || 'text').toLowerCase() === 'hidden') return false;
      if (el.closest && el.closest('[aria-hidden="true"],[inert]')) return false;
      if (el.getClientRects().length === 0) return false;
      if (typeof el.checkVisibility === 'function') {
        try {
          if (!el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return false;
        } catch (_) { /* 旧内核不支持该选项，退回 bbox 判断 */ }
      } else {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }
  function visibleArea(el) {
    try {
      const r = el.getBoundingClientRect();
      return Math.max(0, r.width) * Math.max(0, r.height);
    } catch (_) {
      return 0;
    }
  }
  function labelText(el) {
    const doc = el.ownerDocument;
    const id = el.getAttribute('id');
    if (id && doc) {
      try {
        const esc = (window.CSS && window.CSS.escape) ? window.CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&');
        const lbl = doc.querySelector('label[for="' + esc + '"]');
        if (lbl) {
          const t = norm(lbl.innerText || lbl.textContent);
          if (t) return t;
        }
      } catch (_) { /* ignore */ }
    }
    const wrap = el.closest ? el.closest('label') : null;
    if (wrap) {
      const t = norm(wrap.innerText || wrap.textContent);
      if (t) return t;
    }
    return '';
  }
  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && norm(aria)) return aria;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const doc = el.ownerDocument;
      const t = norm(lb.split(/\s+/).map(function (id) {
        const e = doc.getElementById(id);
        return e ? (e.innerText || e.textContent) : '';
      }).join(' '));
      if (t) return t;
    }
    const lbl = labelText(el);
    if (lbl) return lbl;
    const title = el.getAttribute('title');
    if (title && norm(title)) return title;
    const alt = el.getAttribute('alt');
    if (alt && norm(alt)) return alt;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input') {
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') {
        const v = norm(el.value);
        if (v) return v;
      }
    }
    const txt = norm(el.innerText != null ? el.innerText : el.textContent);
    if (txt) return txt;
    return el.getAttribute('name') || '';
  }
  function descriptor(el, ref) {
    const tag = String(el.tagName || '').toLowerCase();
    const rawType = tag === 'input'
      ? (el.getAttribute('type') || 'text')
      : (tag === 'button' ? (el.getAttribute('type') || 'submit') : '');
    const type = String(rawType).toLowerCase();
    const d = {
      ref: ref,
      tag: tag,
      type: type,
      roleAttr: String(el.getAttribute('role') || '').toLowerCase(),
      name: trunc(accessibleName(el), NAME_MAX),
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
    };
    if (el.isContentEditable) d.editable = true;
    if (tag === 'a') {
      const h = el.getAttribute('href');
      if (h !== null && h !== '') {
        try { d.href = new URL(h, el.ownerDocument.baseURI).href; } catch (_) { d.href = h; }
      }
    } else if (tag === 'input') {
      if (type === 'checkbox' || type === 'radio') d.checked = el.checked === true;
      if (type === 'file') {
        d.accept = String(el.accept || '');
        d.multiple = el.multiple === true;
      }
      d.placeholder = String(el.placeholder || '');
      d.value = readValue(el);
    } else if (tag === 'textarea') {
      d.placeholder = String(el.placeholder || '');
      d.value = readValue(el);
    } else if (tag === 'select') {
      d.multiple = el.multiple === true;
      const list = Array.prototype.slice.call(el.options || []);
      d.optionsTruncated = list.length > MAX_OPTIONS;
      d.options = list.slice(0, MAX_OPTIONS).map(function (op) {
        return { value: String(op.value), text: trunc(op.text, 24) };
      });
      d.selected = el.multiple
        ? Array.prototype.map.call(el.selectedOptions || [], function (op) { return String(op.value); })
        : [String(el.value == null ? '' : el.value)];
    } else if (tag === 'summary') {
      const par = el.parentElement;
      if (par && String(par.tagName || '').toLowerCase() === 'details') d.expanded = par.open === true;
    }
    return d;
  }
  /** 链接折叠分组键：同 origin+pathname+query 参数名集合（query 值不同视为同类导航链接） */
  function linkGroupKeyInPage(href) {
    try {
      const u = new URL(href, document.baseURI);
      const keys = [];
      u.searchParams.forEach(function (v, k) { if (keys.indexOf(k) === -1) keys.push(k); });
      keys.sort();
      return u.origin + u.pathname + '?' + keys.join('&');
    } catch (_) {
      return String(href);
    }
  }
  /** 交互元素「全量序列化」字符数（不裁剪，用于 rawChars 基准，含所有选项/完整值） */
  function rawElLen(el) {
    const tag = String(el.tagName || '').toLowerCase();
    const type = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
    const parts = [tag + (type ? ':' + type : '')];
    const nm = accessibleName(el);
    if (nm) parts.push(nm);
    const h = el.getAttribute('href');
    if (h !== null) {
      try { parts.push(new URL(h, el.ownerDocument.baseURI).href); } catch (_) { parts.push(h); }
    }
    if (tag === 'input' || tag === 'textarea') {
      const ph = el.getAttribute('placeholder');
      if (ph) parts.push('placeholder=' + ph);
      parts.push('value=' + readValueFull(el));
      if (type === 'checkbox' || type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      if (type === 'file') parts.push('accept=' + (el.accept || '') + (el.multiple ? ' multiple' : ''));
    } else if (tag === 'select') {
      if (el.multiple) parts.push('multiple');
      const opts = el.options || [];
      for (let i = 0; i < opts.length; i += 1) parts.push(String(opts[i].value) + ':' + opts[i].text);
      parts.push('selected=' + (el.multiple ? Array.prototype.map.call(el.selectedOptions || [], function (o) { return String(o.value); }).join(',') : String(el.value)));
    } else if (tag === 'summary') {
      const par = el.parentElement;
      const open = !!(par && String(par.tagName || '').toLowerCase() === 'details' && par.open);
      parts.push(open ? 'expanded' : 'collapsed');
    }
    if (el.disabled === true) parts.push('disabled');
    return parts.join(' ').length + 1; // +1 换行
  }
  function matchesItem(el) {
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'a') return el.hasAttribute('href');
    if (tag === 'button' || tag === 'textarea' || tag === 'select' || tag === 'summary') return true;
    if (tag === 'input') return String(el.getAttribute('type') || 'text').toLowerCase() !== 'hidden';
    if (el.isContentEditable) return true;
    const role = String(el.getAttribute('role') || '').toLowerCase();
    if (role && /^(button|link|checkbox|radio|combobox|tab|menuitem|menuitemcheckbox|menuitemradio|switch|option|searchbox|textbox|slider|spinbutton)$/.test(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && ti !== '-1') return true;
    return false;
  }
  function matchesText(el, tag) {
    if (!TEXT_TAGS[tag]) return false;
    const par = el.parentElement;
    if (par && TEXT_TAGS[String(par.tagName || '').toLowerCase()]) return false; // 只取最外层文本块
    if (el.closest && el.closest(ITEM_SEL)) return false; // 可交互元素内的文字由元素名承载
    // 文本块内部还有可交互元素（如 <li><a>…</a></li>）时内容已由元素行/折叠行承载，避免重复
    try { if (el.querySelector && el.querySelector(ITEM_SEL)) return false; } catch (_) { /* ignore */ }
    return visible(el);
  }
  function kindOfTag(tag) {
    const t = tag === 'p' ? 'P' : tag === 'li' ? 'LI' : tag === 'blockquote' ? 'QUOTE' : tag === 'pre' ? 'PRE'
      : tag === 'figcaption' ? 'FIG' : tag === 'dd' ? 'DD' : tag === 'dt' ? 'DT' : tag === 'caption' ? 'CAPTION'
        : tag.toUpperCase();
    return t;
  }
  function accountDoc(doc) {
    if (!doc || seenDocs.has(doc)) return;
    seenDocs.add(doc);
    try {
      const body = doc.body;
      result.bodyTextLen += body ? String(body.innerText || '').length : 0;
      const de = doc.documentElement;
      if (de) result.rawDomChars += String(de.outerHTML || '').length;
    } catch (_) { /* ignore */ }
  }
  function clearRefs(root) {
    try {
      const list = root && root.querySelectorAll ? root.querySelectorAll('[data-sb-ref]') : [];
      for (let i = 0; i < list.length; i += 1) list[i].removeAttribute('data-sb-ref');
    } catch (_) { /* ignore */ }
  }
  function handleFrame(el, depth) {
    if (!visible(el)) return;
    let cdoc = null;
    try { cdoc = el.contentDocument; } catch (_) { cdoc = null; }
    const title = norm(el.getAttribute('title') || (cdoc && cdoc.title) || '');
    const src = el.getAttribute('src') || '';
    if (cdoc && cdoc.documentElement) {
      if (depth < 1) {
        if (title || src) result.texts.push({ kind: 'FRAME', text: 'same-origin iframe ' + (title ? quoteInPage(title) + ' ' : '') + (src ? 'src=' + trunc(src, 120) : '') });
        walkRoot(cdoc.documentElement, cdoc, depth + 1);
      }
    } else {
      const area = visibleArea(el);
      if (area >= 10000 && result.crossFrames.length < 5) {
        result.crossFrames.push({ title: title, src: trunc(src, 160), area: Math.round(area) });
        result.texts.push({ kind: 'IFRAME', text: 'cross-origin iframe ' + (title ? quoteInPage(title) + ' ' : '') + (src ? 'src=' + trunc(src, 120) + ' ' : '') + '(unreadable)' });
      }
    }
  }
  function walkRoot(root, doc, depth) {
    if (!root || !doc || seenRoots.has(root) || depth > 3) return;
    seenRoots.add(root);
    clearRefs(root);
    accountDoc(doc);
    const start = root.nodeType === 9 ? root.documentElement : root;
    if (!start) return;
    let walker;
    try {
      walker = doc.createTreeWalker(start, NodeFilter.SHOW_ELEMENT, null);
    } catch (_) {
      return;
    }
    let node = walker.nextNode();
    while (node) {
      const tag = String(node.tagName || '').toLowerCase();
      try {
        if (node.shadowRoot) walkRoot(node.shadowRoot, doc, depth + 1);
        if (tag === 'iframe' || tag === 'frame') {
          handleFrame(node, depth);
        } else if (matchesItem(node)) {
          const type = String(node.getAttribute('type') || '').toLowerCase();
          const hiddenFile = tag === 'input' && type === 'file' && !visible(node);
          if (visible(node) || hiddenFile) {
            result.totalCandidates += 1;
            // raw 基准：所有交互元素的全量序列化（不受 maxElements 裁剪影响）
            result.rawElsChars += rawElLen(node);
            // 链接折叠用的分组计数（覆盖超过 maxElements 的链接）
            if (tag === 'a') {
              const hv = node.getAttribute('href');
              if (hv) {
                try {
                  const gk = linkGroupKeyInPage(new URL(hv, node.ownerDocument.baseURI).href);
                  result.linkCounts[gk] = (result.linkCounts[gk] || 0) + 1;
                } catch (_) { /* ignore */ }
              }
            }
            if (result.items.length < MAX_ITEMS) {
              refSeq += 1;
              const ref = 'e' + refSeq;
              try { node.setAttribute('data-sb-ref', ref); } catch (_) { /* ignore */ }
              const d = descriptor(node, ref);
              if (hiddenFile) d.hidden = true;
              result.items.push(d);
            }
          }
        } else if (matchesText(node, tag)) {
          if (result.texts.length >= MAX_TEXTS) {
            result.textsTruncated = true;
          } else {
            const txt = norm(node.innerText != null ? node.innerText : node.textContent);
            if (txt.length >= 2) result.texts.push({ kind: kindOfTag(tag), text: trunc(txt, TEXT_MAX) });
          }
        }
      } catch (_) { /* 单个节点异常不影响整体快照 */ }
      node = walker.nextNode();
    }
  }

  try {
    walkRoot(document, document, 0);
  } catch (_) { /* 主文档遍历失败时返回已采集部分 */ }
  return result;
}

// ---------- 组装快照（Node 侧，纯函数可单测） ----------

/**
 * @param {object} p {url,title,items,texts,bodyTextLen,totalCandidates,textsTruncated,crossFrames,opts}
 * @returns {{text:string, refs:object, stats:object}}
 */
/** 链接折叠分组键：同 origin+pathname+query 参数名集合（query 值不同视为同类导航链接） */
function linkGroupKey(href) {
  try {
    const u = new URL(String(href));
    const keys = [];
    u.searchParams.forEach((v, k) => { if (!keys.includes(k)) keys.push(k); });
    keys.sort();
    return u.origin + u.pathname + '?' + keys.join('&');
  } catch (_) {
    return String(href);
  }
}

/** 文本归一化键（用于完全重复判定） */
function normalizeTextKey(s) {
  return normText(s).toLowerCase();
}

/**
 * 保守的「近似重复段落」判定：完全相等，或长度相近且前 85% 完全一致。
 * 不做数字归一化——避免把「第 1 条 / 第 2 条」这类编号列表误删。
 */
function textsNearDuplicate(a, b) {
  const x = normalizeTextKey(a);
  const y = normalizeTextKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const min = Math.min(x.length, y.length);
  const max = Math.max(x.length, y.length);
  if (min < 40) return false;
  if (max > min * 1.25) return false;
  const prefix = Math.floor(min * 0.85);
  return x.slice(0, prefix) === y.slice(0, prefix);
}

/**
 * @param {object} p {url,title,items,texts,bodyTextLen,totalCandidates,textsTruncated,crossFrames,
 *                   rawElsChars,rawDomChars,linkCounts,opts}
 * @returns {{text:string, refs:object, stats:object}}
 */
function buildSnapshot(p) {
  const src = p || {};
  const o = normalizeOptions(src.opts);
  const url = normText(src.url) || 'about:blank';
  const title = normText(src.title);
  const rawItems = Array.isArray(src.items) ? src.items : [];
  const texts = Array.isArray(src.texts) ? src.texts : [];
  const bodyTextLen = Number.isFinite(src.bodyTextLen) ? Math.max(0, src.bodyTextLen) : 0;
  const allCandidates = Number.isFinite(src.totalCandidates) ? Math.max(rawItems.length, src.totalCandidates) : rawItems.length;
  let truncated = src.textsTruncated === true || allCandidates > rawItems.length;

  const limited = rawItems.slice(0, o.maxElements);
  if (rawItems.length > o.maxElements) truncated = true;

  // 0) 链接分组计数：优先用页面侧全量统计（不受 maxElements 截断影响）
  const pageCounts = src.linkCounts && typeof src.linkCounts === 'object' ? src.linkCounts : null;
  const groupTotals = new Map();
  if (!pageCounts) {
    for (const it of limited) {
      if (it && inferRole(it) === 'link' && it.href) {
        const k = linkGroupKey(it.href);
        groupTotals.set(k, (groupTotals.get(k) || 0) + 1);
      }
    }
  }

  // 1) 序列化 + 链接折叠 + raw 元素统计
  const rawElsGiven = Number.isFinite(src.rawElsChars) ? Math.max(0, src.rawElsChars) : null;
  const rawDomChars = Number.isFinite(src.rawDomChars) ? Math.max(0, src.rawDomChars) : 0;
  const needFallbackRaw = rawElsGiven === null;
  let fullLineChars = 0;
  const nameSet = new Set();
  const groupKept = new Map();
  const groupFirst = new Map();
  const groupCollapsed = new Set();
  const entries = [];
  let collapsedLinks = 0;
  for (const it of limited) {
    if (!it) continue;
    const role = inferRole(it);
    if (!role) continue;
    if (needFallbackRaw) {
      const full = serializeItem(it, {
        nameChars: 4000, hrefChars: 4000, valueChars: 4000, maxOptions: 500, optionChars: 200, sensitive: o.sensitive,
      });
      if (full) fullLineChars += full.length + 1;
    }
    if (role === 'link' && it.href) {
      const key = linkGroupKey(it.href);
      const total = pageCounts ? Math.max(0, Number(pageCounts[key]) || 0) : (groupTotals.get(key) || 0);
      const kept = groupKept.get(key) || 0;
      if (total > o.sameHrefLimit && kept >= o.sameHrefLimit) {
        // 同组链接超出上限：折叠成一行，ref 指向该组第一个链接
        if (!groupCollapsed.has(key)) {
          groupCollapsed.add(key);
          const first = groupFirst.get(key) || { ref: it.ref, name: it.name };
          const folded = Math.max(0, total - o.sameHrefLimit);
          collapsedLinks += folded;
          const label = truncText(first.name, 40);
          // 折叠行不重复使用组内首个 ref（否则快照里同一 @eN 出现两行，模型会误判 ref 数）
          const line = 'link' + (label ? ' ' + quote(label) : '') + ' (+' + folded + ' similar links)';
          entries.push({ kind: 'collapse', ref: null, item: null, line: line });
        }
        continue;
      }
      groupKept.set(key, kept + 1);
      if (!groupFirst.has(key)) groupFirst.set(key, { ref: it.ref, name: it.name });
    }
    const line = serializeItem(it, o);
    if (!line) continue;
    entries.push({ kind: 'el', ref: it.ref, item: it, line: line });
    const nm = normText(it.name).toLowerCase();
    if (nm) nameSet.add(nm);
  }
  const rawElsChars = rawElsGiven === null ? fullLineChars : rawElsGiven;
  const rawTextChars = bodyTextLen;
  const formulaRaw = rawTextChars + rawElsChars;
  let rawChars = Math.max(formulaRaw, rawDomChars);
  let rawBasis = rawChars > formulaRaw ? 'dom' : 'formula';

  // 2) 头部 + 交互元素（含折叠行）预算裁剪：交互元素优先
  const makeHeader = (n) => 'URL ' + url + ' | Title ' + quote(title) + ' | ' + n + ' els';
  if (makeHeader(0).length + 1 >= o.maxChars) truncated = true;
  let avail = o.maxChars - (makeHeader(entries.length).length + 1);
  const selected = [];
  for (const e of entries) {
    const cost = e.line.length + 1;
    if (cost <= avail) {
      selected.push(e);
      avail -= cost;
      continue;
    }
    truncated = true;
    if (avail > 60) {
      selected.push({ kind: e.kind, ref: e.ref, item: e.item, line: e.line.slice(0, Math.max(10, avail - 1)) + '…' });
      avail = 0;
      break;
    }
  }

  // 3) 正文：总预算 textChars <= min(textBudgetCap, ratio*maxChars)；标题优先，其次正文，最后 frame 标注；
  //    文本块上限 maxTextBlocks，完全/近似重复段落去重，与元素名重复的正文跳过
  let textLines = [];
  let textChars = 0;
  const textBudget = Math.max(0, Math.min(
    Math.min(Math.round(o.textBudgetCap), Math.floor(o.maxChars * o.textBudgetRatio)),
    avail - ('--- text ---'.length + 1)
  ));
  if (o.includeText && texts.length) {
    if (textBudget <= 0) {
      truncated = true;
    } else {
      const seenTextKeys = [];
      const cand = [];
      for (const t of texts) {
        if (cand.length >= o.maxTextBlocks) {
          truncated = true;
          break;
        }
        const kind = String((t && t.kind) || 'TEXT').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'TEXT';
        const txt = truncText(t && t.text, o.textBlockChars);
        if (!txt) continue;
        const lower = normalizeTextKey(txt);
        if (nameSet.has(lower)) continue; // 与元素名重复
        if (seenTextKeys.some((prev) => textsNearDuplicate(prev, txt))) continue; // 完全/近似重复段落
        seenTextKeys.push(txt);
        cand.push({ idx: cand.length, kind: kind, line: kind + ' ' + txt });
      }
      if (cand.length) {
        const picked = new Set();
        let left = textBudget;
        const take = (list) => {
          for (const e of list) {
            const cost = e.line.length + 1;
            if (cost <= left) {
              picked.add(e.idx);
              left -= cost;
            } else {
              truncated = true;
            }
          }
        };
        const isHeading = (e) => /^H[1-6]$/.test(e.kind);
        take(cand.filter(isHeading));
        take(cand.filter((e) => !isHeading(e) && e.kind !== 'FRAME' && e.kind !== 'IFRAME'));
        take(cand.filter((e) => e.kind === 'FRAME' || e.kind === 'IFRAME'));
        textLines = cand.filter((e) => picked.has(e.idx)).map((e) => e.line);
        for (const l of textLines) textChars += l.length + 1;
      }
    }
  }

  // 4) 硬预算兜底（保证 chars <= maxChars）
  const elCount = selected.filter((e) => e.kind !== 'collapse').length;
  const header = makeHeader(elCount) + (truncated ? ' | truncated' : '');
  const out = [header];
  for (const e of selected) out.push(e.line);
  if (textLines.length) {
    out.push('--- text ---');
    for (const l of textLines) out.push(l);
  }
  let text = out.join('\n');
  if (text.length > o.maxChars) {
    text = text.slice(0, Math.max(1, o.maxChars - 1)) + '…';
    truncated = true;
  }
  if (rawChars < text.length) {
    rawChars = text.length;
    rawBasis = 'snapshot';
  }

  // 5) stats / refs
  const refs = {};
  for (const e of selected) {
    if (e.kind === 'collapse' || !e.item) continue;
    const role = inferRole(e.item);
    const d = { role: role };
    const nm = truncText(e.item.name, 60);
    if (nm) d.name = nm;
    if (e.item.href) d.href = truncText(e.item.href, 200);
    if (e.ref) refs[String(e.ref)] = d;
  }
  const stats = {
    chars: text.length,
    tokensEst: estimateTokens(text.length),
    elements: elCount,
    truncated: truncated,
    rawChars: rawChars,
    rawTokensEst: estimateTokens(rawChars),
    rawTextChars: rawTextChars,
    rawElsChars: rawElsChars,
    rawDomChars: rawDomChars,
    rawBasis: rawBasis,
    totalElements: allCandidates,
    collapsedLinks: collapsedLinks,
    deduped: collapsedLinks,
    textBlocks: textLines.length,
    textChars: textChars,
    textBudget: textBudget,
  };
  return { text: text, refs: refs, stats: stats };
}

/** 页面快照入口：在页面上下文采集后组装 */
async function snapshotPage(page, opts) {
  const o = normalizeOptions(opts);
  const evalOpts = { maxElements: o.maxElements, maxOptions: o.maxOptions, maxTexts: o.maxTexts };
  let data;
  try {
    data = await page.evaluate(collectPageInBrowser, evalOpts);
  } catch (err) {
    throw new Error('Snapshot capture failed: ' + String((err && err.message) || err));
  }
  if (!data || typeof data !== 'object') throw new Error('Snapshot capture failed: empty page result');
  return buildSnapshot({
    url: data.url,
    title: data.title,
    items: data.items,
    texts: data.texts,
    bodyTextLen: data.bodyTextLen,
    totalCandidates: data.totalCandidates,
    textsTruncated: data.textsTruncated,
    crossFrames: data.crossFrames,
    rawElsChars: data.rawElsChars,
    rawDomChars: data.rawDomChars,
    linkCounts: data.linkCounts,
    opts: o,
  });
}

// ---------- diff（与上一快照比较，输出 +/- 行） ----------

/** 去掉 ref 编号后的行签名：元素 ref 重编号不应算作变化 */
function lineSignature(line) {
  return String(line).replace(/^@e\d+\s/, '@ ');
}

/** 去掉头部里的动态后缀（truncated / 旧 diff 计数），便于拼新头部 */
function stripHeaderMeta(header) {
  let h = String(header || '');
  for (let i = 0; i < 4; i += 1) {
    const next = h.replace(/\s*\|\s*(truncated|diff\s*\+\d+\s*-\d+)\s*$/i, '');
    if (next === h) break;
    h = next;
  }
  return h;
}

/**
 * @param {string} prevText 上一快照全文
 * @param {string} nextText 当前快照全文
 * @returns {{text:string, added:number, removed:number, changed:boolean}}
 */
function diffSnapshots(prevText, nextText) {
  const prev = String(prevText || '').split('\n').filter((l) => l.length > 0);
  const next = String(nextText || '').split('\n').filter((l) => l.length > 0);
  const prevHeader = prev[0] || '';
  const nextHeader = next[0] || '';
  const prevBody = prev.slice(1);
  const nextBody = next.slice(1);
  const prevCount = new Map();
  const nextCount = new Map();
  for (const l of prevBody) {
    const k = lineSignature(l);
    prevCount.set(k, (prevCount.get(k) || 0) + 1);
  }
  for (const l of nextBody) {
    const k = lineSignature(l);
    nextCount.set(k, (nextCount.get(k) || 0) + 1);
  }
  const added = [];
  for (const l of nextBody) {
    const k = lineSignature(l);
    const n = prevCount.get(k) || 0;
    if (n > 0) prevCount.set(k, n - 1);
    else added.push(l);
  }
  const removed = [];
  for (const l of prevBody) {
    const k = lineSignature(l);
    const n = nextCount.get(k) || 0;
    if (n > 0) nextCount.set(k, n - 1);
    else removed.push(l);
  }
  const baseHeader = stripHeaderMeta(nextHeader) || stripHeaderMeta(prevHeader);
  const header = baseHeader + ' | diff +' + added.length + ' -' + removed.length;
  const lines = [header];
  for (const l of added) lines.push('+ ' + l);
  for (const l of removed) lines.push('- ' + l);
  if (!added.length && !removed.length) lines.push('(no changes)');
  return { text: lines.join('\n'), added: added.length, removed: removed.length, changed: added.length > 0 || removed.length > 0 };
}

module.exports = {
  MASK,
  TEXT_TAGS,
  normalizeOptions,
  normText,
  truncText,
  quote,
  attrVal,
  optToken,
  estimateTokens,
  snapshotUrl,
  inferRole,
  itemIsSensitive,
  serializeItem,
  linkGroupKey,
  normalizeTextKey,
  textsNearDuplicate,
  collectPageInBrowser,
  buildSnapshot,
  snapshotPage,
  diffSnapshots,
  lineSignature,
};
