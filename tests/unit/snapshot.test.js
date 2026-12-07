/**
 * tests/unit/snapshot.test.js —— 快照纯函数单元测试（不启动浏览器）
 *
 * 覆盖：DSL 格式、角色推断、密码打码、链接折叠、预算裁剪（元素优先/正文预算）、
 *       rawChars 基准、diff、文本去重。
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const snap = require('../../lib/snapshot');

const MASK = '•••';

function baseItem(over) {
  return Object.assign({ ref: 'e1', tag: 'button', type: '', roleAttr: '', name: '' }, over || {});
}

/** 与 ARCHITECTURE.md 第 4 节示例等价的页面数据 */
function canonicalPage() {
  const items = [
    baseItem({ ref: 'e1', tag: 'a', name: 'More information...', href: 'https://iana.org/help/example-domains' }),
    baseItem({ ref: 'e2', tag: 'button', type: 'submit', name: 'Sign in' }),
    baseItem({ ref: 'e3', tag: 'input', type: 'email', name: 'Email', placeholder: 'you@example.com', value: '' }),
    baseItem({ ref: 'e4', tag: 'input', type: 'password', name: 'Password', value: '' }),
    baseItem({ ref: 'e5', tag: 'textarea', name: 'Message', value: '' }),
    baseItem({
      ref: 'e6', tag: 'select', name: 'Country', selected: ['US'], multiple: false,
      options: [{ value: 'US', text: 'United States' }, { value: 'CN', text: 'China' }],
    }),
    baseItem({ ref: 'e7', tag: 'input', type: 'checkbox', name: 'I agree', checked: true }),
    baseItem({ ref: 'e8', tag: 'input', type: 'file', name: 'Upload PDF', accept: '.pdf' }),
  ];
  const texts = [
    { kind: 'H1', text: 'Example Domain' },
    { kind: 'P', text: 'This domain is for use in illustrative examples in documents.' },
  ];
  return { url: 'https://example.com/', title: 'Example Domain', items, texts, bodyTextLen: 1200, totalCandidates: 8 };
}

test('快照 DSL：与契约示例逐行等价', () => {
  const r = snap.buildSnapshot(canonicalPage());
  const lines = r.text.split('\n');
  assert.strictEqual(lines[0], 'URL https://example.com/ | Title "Example Domain" | 8 els');
  assert.match(lines[1], /^@e1 link "More information\.\.\." href=https:\/\/iana\.org\/help\/example-domains$/);
  assert.match(lines[2], /^@e2 button "Sign in"$/);
  assert.match(lines[3], /^@e3 input\[email\] "Email" placeholder=you@example\.com value=""$/);
  assert.match(lines[4], /^@e4 input\[password\] "Password" value=""$/); // 空密码不打码
  assert.match(lines[5], /^@e5 textarea "Message" empty$/);
  assert.match(lines[6], /^@e6 select "Country" value=US options=\[US,CN\]$/);
  assert.match(lines[7], /^@e7 checkbox "I agree" checked$/);
  assert.match(lines[8], /^@e8 file "Upload PDF" accept=\.pdf$/);
  assert.match(lines[9], /^--- text ---$/);
  assert.match(lines[10], /^H1 Example Domain$/);
  assert.match(lines[11], /^P This domain is for use in illustrative examples in documents\.$/);
});

test('密码/敏感字段打码：非空值绝不出现在快照里', () => {
  const page = canonicalPage();
  page.items[3] = baseItem({ ref: 'e4', tag: 'input', type: 'password', name: 'Password', value: 'hunter2' });
  const r = snap.buildSnapshot(page);
  assert.ok(r.text.includes('input[password] "Password" value="' + MASK + '"'));
  assert.ok(!r.text.includes('hunter2'));
  // refs 里也不能带值
  assert.strictEqual(JSON.stringify(r.refs), JSON.stringify(r.refs).replace('hunter2', ''));
});

test('角色推断：input type / textarea / select / role 属性 / contenteditable', () => {
  assert.strictEqual(snap.inferRole({ tag: 'a', href: 'x' }), 'link');
  assert.strictEqual(snap.inferRole({ tag: 'button' }), 'button');
  assert.strictEqual(snap.inferRole({ tag: 'summary' }), 'button');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'email' }), 'input[email]');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'text' }), 'input[text]');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'checkbox' }), 'checkbox');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'radio' }), 'radio');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'file' }), 'file');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'submit' }), 'button');
  assert.strictEqual(snap.inferRole({ tag: 'input', type: 'hidden' }), null);
  assert.strictEqual(snap.inferRole({ tag: 'textarea' }), 'textarea');
  assert.strictEqual(snap.inferRole({ tag: 'select' }), 'select');
  assert.strictEqual(snap.inferRole({ tag: 'select', multiple: true }), 'select[multiple]');
  assert.strictEqual(snap.inferRole({ tag: 'div', roleAttr: 'button', name: 'X' }), 'button');
  assert.strictEqual(snap.inferRole({ tag: 'div', roleAttr: 'combobox' }), 'combobox');
  assert.strictEqual(snap.inferRole({ tag: 'div', editable: true }), 'editable');
});

test('同 pathname 链接折叠：保留 3 个 + 一行 (+N similar links)，ref 指向第一个', () => {
  const items = [];
  for (let i = 0; i < 60; i += 1) {
    items.push(baseItem({ ref: 'e' + (i + 1), tag: 'a', name: '导航重复项 ' + i, href: 'https://site.test/list?nav=' + i }));
  }
  // 另一组同 pathname、不同 query 参数名 -> 独立折叠组
  for (let i = 0; i < 20; i += 1) {
    items.push(baseItem({ ref: 'e' + (61 + i), tag: 'a', name: '条目 ' + i, href: 'https://site.test/list?item=' + i }));
  }
  const r = snap.buildSnapshot({ url: 'https://site.test/list', title: 'List', items, texts: [], totalCandidates: 80 });
  const lines = r.text.split('\n');
  assert.strictEqual(lines.filter((l) => l.includes('nav=')).length, 3, 'nav 组只保留 3 个');
  assert.strictEqual(lines.filter((l) => l.includes('item=')).length, 3, 'item 组只保留 3 个');
  // 折叠行不带 @eN 前缀（避免与组内首个元素的 ref 重复，模型会误判 ref 数）
  assert.ok(r.text.includes('link "导航重复项 0" (+57 similar links)'));
  assert.ok(r.text.includes('link "条目 0" (+17 similar links)'));
  assert.ok(!/^@e\d+ link "导航重复项 0" \(\+57/m.test(r.text), '折叠行不应重复使用 @eN');
  assert.strictEqual(r.stats.collapsedLinks, 74);
  assert.strictEqual(r.stats.elements, 6);
  // 组内前 3 个链接仍各自有 ref，可精确点击（折叠行只是提示，不是可点元素）
  assert.ok(r.refs.e1 && r.refs.e1.href.includes('nav=0'));
  assert.ok(r.refs.e2 && r.refs.e2.href.includes('nav=1'));
  assert.ok(r.refs.e3 && r.refs.e3.href.includes('nav=2'));
});

test('链接折叠计数优先使用页面全量 linkCounts（超过 maxElements 也准确）', () => {
  const items = [];
  for (let i = 0; i < 5; i += 1) {
    items.push(baseItem({ ref: 'e' + (i + 1), tag: 'a', name: 'L' + i, href: 'https://site.test/p?x=' + i }));
  }
  const key = snap.linkGroupKey('https://site.test/p?x=1');
  const r = snap.buildSnapshot({
    url: 'https://site.test/p', title: 'P', items, texts: [], totalCandidates: 80,
    linkCounts: { [key]: 60 },
  });
  assert.ok(r.text.includes('(+57 similar links)'), '应按全量 60 计算折叠数量');
  assert.strictEqual(r.stats.collapsedLinks, 57);
});

test('rawChars 基准：取「innerText+交互元素全量序列化」与「完整 DOM 序列化」较大值', () => {
  const page = canonicalPage();
  // DOM 口径更大（例如短页面/空页面快照结构开销高于正文时的兜底）
  const dom = snap.buildSnapshot(Object.assign({}, page, { rawElsChars: 400, rawDomChars: 5000 }));
  assert.strictEqual(dom.stats.rawChars, 5000);
  assert.strictEqual(dom.stats.rawBasis, 'dom');
  assert.strictEqual(dom.stats.rawElsChars, 400);
  assert.strictEqual(dom.stats.rawTextChars, 1200);
  assert.strictEqual(dom.stats.rawTokensEst, Math.ceil(5000 / 4));
  // 契约口径更大时用 formula
  const formula = snap.buildSnapshot(Object.assign({}, page, { rawElsChars: 5000, rawDomChars: 1000 }));
  assert.strictEqual(formula.stats.rawChars, 6200);
  assert.strictEqual(formula.stats.rawBasis, 'formula');
  // 任何情况下 rawChars 不应小于快照本身
  const fallback = snap.buildSnapshot(Object.assign({}, page, { rawElsChars: 0, rawDomChars: 0, bodyTextLen: 0 }));
  assert.ok(fallback.stats.rawChars >= fallback.stats.chars);
});

test('预算裁剪：maxChars 上限硬保证 + 交互元素优先、正文先丢', () => {
  const items = [];
  for (let i = 0; i < 10; i += 1) {
    items.push(baseItem({ ref: 'e' + (i + 1), tag: 'button', name: 'Action ' + i }));
  }
  const texts = [];
  for (let i = 0; i < 30; i += 1) {
    texts.push({ kind: 'P', text: '段落 ' + i + '：' + '这是一段很长的正文内容。'.repeat(12) });
  }
  const budgetCfg = { maxChars: 420, textBudgetCap: 800, textBudgetRatio: 0.35 };
  const r = snap.buildSnapshot({
    url: 'https://site.test/long', title: 'Long', items, texts,
    bodyTextLen: 5000, totalCandidates: 10, opts: budgetCfg,
  });
  assert.ok(r.text.length <= 420, '快照必须 <= maxChars，实际 ' + r.text.length);
  assert.ok(r.stats.elements >= 5, '交互元素应优先保留，实际 ' + r.stats.elements);
  assert.ok(r.stats.truncated);
  // 正文预算：textChars <= min(textBudgetCap, ratio * maxChars)
  const hardBudget = Math.min(budgetCfg.textBudgetCap, Math.floor(budgetCfg.maxChars * budgetCfg.textBudgetRatio));
  assert.ok(r.stats.textChars <= hardBudget, '正文预算超限: ' + r.stats.textChars + ' > ' + hardBudget);
  assert.ok(r.stats.textBudget <= hardBudget, 'stats.textBudget 不应超过硬预算');
});

test('正文预算：按 config 口径（textBudgetCap/textBudgetRatio/maxTextBlocks）裁剪并去重', () => {
  // 重复段落放在前面：文本块上限是「按文档顺序保留前 N 块」
  const texts = [{ kind: 'H1', text: '标题' }];
  texts.push({ kind: 'P', text: '完全重复段落：内容完全一样，应只保留一份。' });
  texts.push({ kind: 'P', text: '完全重复段落：内容完全一样，应只保留一份。' });
  const near = '近似重复段落前缀内容很长很长，用来验证保守的近似去重逻辑是否正确工作。'.repeat(3);
  texts.push({ kind: 'P', text: near + '尾部甲' });
  texts.push({ kind: 'P', text: near + '尾部乙' });
  for (let i = 0; i < 40; i += 1) {
    texts.push({ kind: 'P', text: '第 ' + i + ' 段：' + '用于测试正文预算的说明文字。'.repeat(8) });
  }

  // 与 config.default.json 当前默认一致：textBudgetCap=800，ratio=0.35，maxTextBlocks=20
  const budgetCfg = { maxChars: 6000, textBudgetCap: 800, textBudgetRatio: 0.35, maxTextBlocks: 20 };
  const r = snap.buildSnapshot({
    url: 'https://site.test/text', title: 'Text', items: [], texts,
    bodyTextLen: 9000, totalCandidates: 0, opts: budgetCfg,
  });
  assert.ok(r.stats.textChars <= 800, 'textChars 超预算: ' + r.stats.textChars);
  assert.strictEqual(r.stats.textBudget, 800, 'stats.textBudget 应等于 config 的 textBudgetCap');
  assert.ok(r.stats.textBlocks <= 20, '文本块超过 20: ' + r.stats.textBlocks);
  const dupCount = (r.text.match(/完全重复段落/g) || []).length;
  assert.strictEqual(dupCount, 1, '完全重复段落应只出现一次');
  const nearLines = r.text.split('\n').filter((l) => l.includes('近似重复段落前缀'));
  assert.strictEqual(nearLines.length, 1, '近似重复段落应只出现一次');
});

test('maxElements 上限 + totalElements 统计', () => {
  const items = [];
  for (let i = 0; i < 20; i += 1) {
    items.push(baseItem({ ref: 'e' + (i + 1), tag: 'button', name: 'B' + i }));
  }
  const r = snap.buildSnapshot({
    url: 'https://site.test/x', title: 'X', items, texts: [], totalCandidates: 20,
    opts: { maxElements: 5 },
  });
  assert.strictEqual(r.stats.elements, 5);
  assert.strictEqual(r.stats.totalElements, 20);
  assert.strictEqual(r.stats.truncated, true);
});

test('diff：+/- 行、ref 重编号不算变化、无变化提示', () => {
  const prev = [
    'URL https://site.test/a | Title "A" | 2 els',
    '@e1 link "A" href=https://site.test/a',
    '@e2 button "B"',
    '--- text ---',
    'P old paragraph',
  ].join('\n');
  const next = [
    'URL https://site.test/a | Title "A" | 3 els',
    '@e1 link "A" href=https://site.test/a',
    '@e2 button "C"',
    '@e3 button "New"',
    '--- text ---',
    'P new paragraph',
  ].join('\n');
  const d = snap.diffSnapshots(prev, next);
  assert.match(d.text.split('\n')[0], /\| diff \+3 -2$/);
  assert.ok(d.text.includes('+ @e2 button "C"'));
  assert.ok(d.text.includes('+ @e3 button "New"'));
  assert.ok(d.text.includes('- @e2 button "B"'));
  assert.ok(d.text.includes('+ P new paragraph'));
  assert.ok(!d.text.includes('@e1 link "A"'), '未变化行不应出现在 diff 里');
  assert.strictEqual(d.added, 3);
  assert.strictEqual(d.removed, 2);

  const same = snap.diffSnapshots(prev, prev);
  assert.ok(same.text.includes('(no changes)'));
  assert.strictEqual(same.added, 0);
});

test('工具函数：tokens 估算 / URL 提取 / includeText 开关', () => {
  assert.strictEqual(snap.estimateTokens(0), 0);
  assert.strictEqual(snap.estimateTokens(5), 2);
  assert.strictEqual(snap.estimateTokens(8), 2);
  assert.strictEqual(snap.snapshotUrl('URL https://x.test/a | Title "x"'), 'https://x.test/a');
  assert.strictEqual(snap.snapshotUrl('garbage'), '');
  const page = canonicalPage();
  const noText = snap.buildSnapshot(Object.assign({}, page, { opts: { includeText: false } }));
  assert.ok(!noText.text.includes('--- text ---'));
  assert.strictEqual(noText.stats.textChars, 0);
});

test('serializeItem：textarea/file/select multiple/disabled 等形态', () => {
  assert.strictEqual(
    snap.serializeItem({ tag: 'textarea', name: 'Msg', value: 'hello' }, {}),
    'textarea "Msg" value=hello'
  );
  assert.strictEqual(
    snap.serializeItem({ tag: 'select', multiple: true, name: 'Tags', selected: ['a', 'b'], options: [{ value: 'a' }, { value: 'b' }] }, {}),
    'select[multiple] "Tags" selected=[a,b] options=[a,b]'
  );
  assert.strictEqual(
    snap.serializeItem({ tag: 'button', name: 'Go', disabled: true }, {}),
    'button "Go" disabled'
  );
  assert.strictEqual(
    snap.serializeItem({ tag: 'input', type: 'file', name: 'Up', accept: '.pdf', hidden: true }, {}),
    'file "Up" hidden accept=.pdf'
  );
});
