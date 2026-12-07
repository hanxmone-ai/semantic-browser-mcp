/**
 * tests/unit/browser.test.js —— 真实 Chrome（headless，channel=chrome）引擎行为测试
 *
 * profile=dev-a（SEMANTIC_BROWSER_HOME=~/.semantic-browser-dev-a），fixture 由 tests/fixtures/serve.js 提供。
 * 覆盖：open/state/click/type/select/check/upload/screenshot/eval/wait/scroll/tabs/back/reload、
 *       错误码、密码打码、链接折叠、正文预算、diff、登录态持久、崩溃恢复、拟人化动作。
 */
'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const H = require('./helpers');

const d = (cmd, args) => engine.dispatch(cmd, args || {});

let server;
let base;
let engine;
let config;

/** 断言 dispatch 抛出指定错误码 */
async function expectCode(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.strictEqual(err.code, code, '期望错误码 ' + code + '，实际 ' + err.code + ': ' + err.message);
    return err;
  }
  assert.fail('期望抛出 ' + code + '，但调用成功返回');
}

async function openForm() {
  return d('open', { url: base + '/form.html' });
}

before(async () => {
  server = await H.start(0);
  base = server.url;
  const made = H.makeEngine();
  engine = made.engine;
  config = made.config;
});

after(async () => {
  if (engine) await engine.shutdown();
  if (server) await server.close();
});

beforeEach(async () => {
  await openForm();
});

// ---------- 快照 ----------

test('open/state：紧凑 DSL、stats、隐藏元素过滤', async () => {
  const open = await d('open', { url: base + '/form.html' });
  assert.strictEqual(open.ok, true);
  assert.match(open.url, /\/form\.html$/);
  assert.match(open.title, /Fixture Form/);

  const st = await d('state');
  assert.strictEqual(st.ok, true);
  assert.match(st.url, /\/form\.html$/);
  const lines = st.snapshot.split('\n');
  assert.match(lines[0], /^URL http:\/\/127\.0\.0\.1:\d+\/form\.html \| Title "Fixture Form — 表单\/输入\/选择\/上传" \| \d+ els$/);
  assert.ok(st.snapshot.includes('@e1 link "表单"'));
  assert.match(st.snapshot, /input\[text\] "姓名 Name" placeholder=请输入姓名 value=""/);
  assert.match(st.snapshot, /input\[email\] "邮箱 Email" placeholder=you@example\.com value=""/);
  assert.match(st.snapshot, /input\[password\] "密码 Password".*value=""/);
  assert.match(st.snapshot, /textarea "简介 Bio" placeholder=介绍一下自己 empty/);
  assert.match(st.snapshot, /select "国家 Country" value=CN options=\[CN,US,JP\]/);
  assert.match(st.snapshot, /checkbox "我同意条款" unchecked/);
  assert.match(st.snapshot, /file "上传文件 Upload" accept=\.txt,\.pdf,\.png/);
  assert.ok(st.snapshot.includes('--- text ---'));
  assert.ok(st.snapshot.includes('H1 测试表单 Fixture'));
  assert.ok(!st.snapshot.includes('隐藏面板'), 'display:none 的正文不应出现');
  assert.ok(!st.snapshot.includes('Ghost'), '隐藏按钮不应出现');
  const disabledLine = st.snapshot.split('\n').find((l) => l.includes('禁用按钮'));
  assert.ok(disabledLine && disabledLine.includes('disabled'), '禁用按钮应标注 disabled');

  // stats
  assert.strictEqual(st.stats.chars, st.snapshot.length);
  assert.strictEqual(st.stats.tokensEst, Math.ceil(st.snapshot.length / 4));
  assert.ok(st.stats.elements >= 10, '交互元素数量异常: ' + st.stats.elements);
  assert.strictEqual(st.stats.truncated, false);
  assert.ok(st.stats.rawChars > st.stats.chars, 'rawChars 应大于快照: ' + st.stats.rawChars);
  assert.ok(st.stats.rawTextChars > 0 && st.stats.rawElsChars > 0);

  // refs 映射
  const refs = Object.entries(st.refs);
  assert.ok(refs.length >= 10);
  for (const [id, desc] of refs) {
    assert.match(id, /^e\d+$/);
    assert.ok(desc.role, 'refs 缺 role');
  }
  assert.strictEqual(H.refByRole(st.refs, 'checkbox'), H.refByName(st.refs, /我同意条款/));
});

test('state：maxChars 预算裁剪（交互元素优先，正文先丢）', async () => {
  await d('open', { url: base + '/list.html' });
  const st = await d('state', { maxChars: 420 });
  assert.ok(st.snapshot.length <= 420, '快照超预算: ' + st.snapshot.length);
  assert.strictEqual(st.stats.truncated, true);
  assert.ok(st.stats.elements >= 3, '交互元素应优先保留');
  const textCap = Math.min(config.snapshot.textBudgetCap, Math.floor(420 * config.snapshot.textBudgetRatio));
  assert.ok(st.stats.textChars <= textCap, '正文预算超限: ' + st.stats.textChars + ' > ' + textCap);
});

test('state：长正文页有正文预算/块数上限/重复去重', async () => {
  await d('eval', {
    expression: `(() => {
      document.body.innerHTML = '';
      const h = document.createElement('h1'); h.textContent = '长文测试'; document.body.appendChild(h);
      const dup = '完全重复段落：内容一样，应只保留一份。';
      for (let i = 0; i < 2; i++) { const p = document.createElement('p'); p.textContent = dup; document.body.appendChild(p); }
      for (let i = 0; i < 30; i++) {
        const p = document.createElement('p');
        p.textContent = '第 ' + i + ' 段：' + '这是一段用于测试正文预算的长文本，内容重复度较高，应当被文本块上限和预算裁剪。'.repeat(3);
        document.body.appendChild(p);
      }
      document.title = '长文测试页';
      return 1;
    })()`,
  });
  const st = await d('state');
  const hardBudget = Math.min(config.snapshot.textBudgetCap, Math.floor(config.snapshot.maxChars * config.snapshot.textBudgetRatio));
  assert.ok(st.stats.textChars <= hardBudget, '正文预算超限: ' + st.stats.textChars + ' > ' + hardBudget);
  assert.strictEqual(st.stats.textBudget, hardBudget, 'stats.textBudget 应来自 config');
  assert.ok(st.stats.textBlocks <= config.snapshot.maxTextBlocks, '文本块超过上限: ' + st.stats.textBlocks);
  assert.strictEqual(st.snapshot.split('\n').filter((l) => l.includes('完全重复段落')).length, 1, '完全重复段落应去重');
  assert.strictEqual(st.stats.truncated, true);
});

test('state：相关 flags（includeText / includeRawStats）×  refs 可用', async () => {
  const noText = await d('state', { includeText: false });
  assert.ok(!noText.snapshot.includes('--- text ---'));
  const noRaw = await d('state', { includeRawStats: false });
  assert.strictEqual(noRaw.stats.rawChars, undefined);
  assert.strictEqual(noRaw.stats.rawTokensEst, undefined);
  const st = await d('state');
  const emailRef = H.refByName(st.refs, /邮箱 Email/);
  assert.ok(emailRef);
});

test('state：列表页导航链接折叠（+N similar links，ref 指向第一个）', async () => {
  await d('open', { url: base + '/list.html' });
  const st = await d('state');
  assert.ok(st.snapshot.length <= 1800, '折叠后快照应 <=1800，实际 ' + st.snapshot.length);
  assert.strictEqual(st.stats.collapsedLinks, 74);
  assert.ok(st.snapshot.includes('(+57 similar links)'), '导航组折叠数不对');
  assert.ok(st.snapshot.includes('(+17 similar links)'), '列表组折叠数不对');
  assert.strictEqual(st.snapshot.split('\n').filter((l) => l.includes('nav=')).length, 3);
  assert.strictEqual(st.snapshot.split('\n').filter((l) => l.includes('item=')).length, 3);
  // 折叠行本身不带 @eN（避免 ref 重复）；组内保留的前 3 个链接可精确点击
  const collapseLine = st.snapshot.split('\n').find((l) => l.includes('(+57 similar links)'));
  assert.ok(/^link /.test(collapseLine), '折叠行不应以 @eN 开头: ' + collapseLine);
  const firstNav = st.snapshot.split('\n').find((l) => l.includes('nav=0'));
  const ref = /^(@e\d+)/.exec(firstNav)[1];
  const clicked = await d('click', { ref: ref });
  assert.match(clicked.url, /\/list\.html\?nav=0$/);
});

// ---------- 动作 ----------

test('click：按钮点击生效并返回 {url,title}', async () => {
  const st = await d('state');
  const hello = H.refByName(st.refs, /打招呼 Hello/);
  assert.ok(hello);
  const r = await d('click', { ref: hello });
  assert.strictEqual(r.ok, true);
  assert.match(r.url, /\/form\.html$/);
  const value = await d('eval', { expression: 'document.getElementById("result").textContent' });
  assert.strictEqual(value.value, 'HELLO_CLICKED');
});

test('click：导航类点击 + back / forward / reload / goto', async () => {
  const st = await d('state');
  const toList = H.refByName(st.refs, /^长列表$/);
  assert.ok(toList);
  const clicked = await d('click', { ref: toList });
  assert.match(clicked.url, /\/list\.html$/);
  const back = await d('back');
  assert.match(back.url, /\/form\.html$/);
  const fwd = await d('forward');
  assert.match(fwd.url, /\/list\.html$/);
  const reloaded = await d('reload');
  assert.match(reloaded.url, /\/list\.html$/);
  const goto = await d('goto', { url: base + '/form.html' });
  assert.match(goto.url, /\/form\.html$/);
});

test('type：clear 覆盖输入 + submit 提交（不泄漏输入内容）', async () => {
  let st = await d('state');
  await d('type', { ref: H.refByName(st.refs, /姓名 Name/), text: '王小明', clear: true });
  assert.strictEqual((await d('eval', { expression: 'document.getElementById("name").value' })).value, '王小明');

  st = await d('state');
  const submitResult = await d('type', {
    ref: H.refByName(st.refs, /邮箱 Email/),
    text: 'tester@example.com',
    clear: true,
    submit: true,
  });
  assert.strictEqual(submitResult.ok, true);
  const resultJson = (await d('eval', { expression: 'document.getElementById("result").textContent' })).value;
  const parsed = JSON.parse(resultJson);
  assert.strictEqual(parsed.email, 'tester@example.com');
  assert.strictEqual(parsed.name, '王小明');
});

test('type：密码输入后快照打码、明文不出现', async () => {
  const st = await d('state');
  const pw = H.refByName(st.refs, /密码 Password/);
  await d('type', { ref: pw, text: 'Secret-123!', clear: true });
  const after = await d('state');
  const line = after.snapshot.split('\n').find((l) => l.includes('input[password]'));
  assert.match(line, /value="•••"/);
  assert.ok(!after.snapshot.includes('Secret-123!'));
  // 清空后恢复 value=""
  await d('type', { ref: H.refByName(after.refs, /密码 Password/), text: '', clear: true });
  const cleared = await d('state');
  assert.match(cleared.snapshot.split('\n').find((l) => l.includes('input[password]')), /value=""/);
});

test('select / check：下拉选择与复选框', async () => {
  let st = await d('state');
  const sel = await d('select', { ref: H.refByName(st.refs, /国家 Country/), values: ['JP'] });
  assert.deepStrictEqual(sel.selected, ['JP']);
  st = await d('state');
  assert.match(st.snapshot, /select "国家 Country" value=JP/);

  const cb = H.refByName(st.refs, /我同意条款/);
  await d('check', { ref: cb, checked: true });
  assert.strictEqual((await d('eval', { expression: 'document.getElementById("agree").checked' })).value, true);
  await d('check', { ref: cb, checked: false });
  assert.strictEqual((await d('eval', { expression: 'document.getElementById("agree").checked' })).value, false);
});

test('upload：文件上传真实生效（服务器收到文件）', async () => {
  await d('open', { url: base + '/upload.html' });
  let st = await d('state');
  const fileRef = H.refByRole(st.refs, 'file');
  assert.ok(fileRef);
  const f1 = path.join(H.FIXTURES, 'sample-upload.txt');
  const f2 = path.join(H.FIXTURES, 'sample-upload.pdf');
  const up = await d('upload', { ref: fileRef, files: [f1, f2] });
  assert.deepStrictEqual(up.names, ['sample-upload.txt', 'sample-upload.pdf']);
  await d('click', { ref: H.refByName(st.refs, /上传 Upload/) });
  await d('wait', { kind: 'text', value: 'sample-upload' });
  const last = server.lastUpload();
  assert.ok(last, '服务器应收到上传');
  assert.deepStrictEqual(last.names.slice().sort(), ['sample-upload.pdf', 'sample-upload.txt']);
});

test('upload：隐藏的 <input type=file> 也出现在快照里且可上传', async () => {
  await d('eval', {
    expression: `(() => {
      const i = document.createElement('input');
      i.type = 'file'; i.id = 'hidden-upload'; i.style.display = 'none';
      document.body.appendChild(i);
      return 1;
    })()`,
  });
  const st = await d('state');
  const line = st.snapshot.split('\n').find((l) => l.includes('file') && l.includes('hidden'));
  assert.ok(line, '隐藏 file input 应以 hidden 标注出现在快照');
  const ref = /^@(e\d+)/.exec(line)[1];
  await d('upload', { ref: ref, files: [path.join(H.FIXTURES, 'sample-upload.txt')] });
  assert.strictEqual((await d('eval', { expression: 'document.getElementById("hidden-upload").files.length' })).value, 1);
});

test('screenshot：默认落 shots 目录、尺寸正确、fullPage 更高', async () => {
  const shot = await d('screenshot', {});
  assert.strictEqual(shot.ok, true);
  assert.ok(shot.path.startsWith(path.join(H.HOME, 'shots')), '默认路径应在 shots 目录: ' + shot.path);
  assert.ok(fs.existsSync(shot.path));
  assert.strictEqual(shot.width, 1280);
  assert.strictEqual(shot.height, 800);
  assert.ok(shot.bytes > 1000);

  const custom = await d('screenshot', { path: 'unit-test/custom.png' });
  assert.ok(custom.path.startsWith(path.join(H.HOME, 'shots')));
  assert.ok(fs.existsSync(custom.path));

  await d('open', { url: base + '/list.html' });
  const full = await d('screenshot', { fullPage: true });
  assert.ok(full.height > 800, '长页面 fullPage 截图应高于视口: ' + full.height);
});

test('eval：表达式求值 + 不可序列化值兜底', async () => {
  assert.strictEqual((await d('eval', { expression: '2 + 2' })).value, 4);
  assert.match((await d('eval', { expression: 'document.title' })).value, /Fixture Form/);
  assert.strictEqual((await d('eval', { expression: 'undefined' })).value, null);
  const obj = (await d('eval', { expression: '({a: 1, b: [2, 3]})' })).value;
  assert.deepStrictEqual(obj, { a: 1, b: [2, 3] });
});

test('wait：selector / text / timeout / 错误码', async () => {
  assert.strictEqual((await d('wait', { kind: 'selector', value: '#result' })).ok, true);
  assert.strictEqual((await d('wait', { kind: 'timeout', value: 40 })).ok, true);
  const st = await d('state');
  await d('click', { ref: H.refByName(st.refs, /打招呼 Hello/) });
  assert.strictEqual((await d('wait', { kind: 'text', value: 'HELLO_CLICKED' })).ok, true);
  await expectCode(d('wait', { kind: 'selector', value: '#no-such-el', timeoutMs: 300 }), 'TIMEOUT');
  await expectCode(d('wait', { kind: 'bogus' }), 'BAD_ARG');
  await expectCode(d('wait', { kind: 'selector' }), 'BAD_ARG');
});

test('scroll / hover / press', async () => {
  await d('open', { url: base + '/list.html' });
  const down = await d('scroll', { dy: 500 });
  assert.ok(down.scrollY > 0, 'scrollY 应 >0: ' + down.scrollY);
  const bottom = await d('scroll', { to: 'bottom' });
  assert.ok(bottom.scrollY > 0);
  const st = await d('state');
  const loadMore = H.refByName(st.refs, /加载更多/);
  assert.strictEqual((await d('scroll', { ref: loadMore })).ok, true);
  await d('scroll', { to: 'top' });

  const linkRef = H.refByName(st.refs, /导航重复项 0/);
  assert.strictEqual((await d('hover', { ref: linkRef })).ok, true);
  const pressed = await d('press', { key: 'Tab' });
  assert.strictEqual(pressed.ok, true);

  await expectCode(d('scroll', { to: 'diagonal' }), 'BAD_ARG');
  await expectCode(d('scroll', { dy: 'x' }), 'BAD_ARG');
  await expectCode(d('press', {}), 'BAD_ARG');
});

test('tabs / switch / close-tab', async () => {
  await d('open', { url: base + '/list.html' });
  await d('eval', { expression: 'window.open("' + base + '/form.html", "_blank")' });
  const tabs2 = await H.waitUntil(async () => {
    const t = await d('tabs');
    return t.tabs.length === 2 ? t : null;
  }, { timeout: 5000 });
  assert.strictEqual(tabs2.tabs.length, 2);
  assert.strictEqual(tabs2.active, 0);

  const switched = await d('switch', { index: 1 });
  assert.match(switched.url, /\/form\.html$/);
  const active = await d('tabs');
  assert.strictEqual(active.active, 1);

  const closed = await d('close-tab', { index: 1 });
  assert.strictEqual(closed.tabs.length, 1);
  assert.match(closed.tabs[0].url, /\/list\.html$/);

  await expectCode(d('switch', { index: 5 }), 'BAD_ARG');
  await expectCode(d('close-tab', { index: 5 }), 'BAD_ARG');
});

test('ref 解析失败：BAD_REF / BAD_ARG', async () => {
  await expectCode(d('click', { ref: 'e999' }), 'BAD_REF');
  await expectCode(d('click', { ref: '@e999' }), 'BAD_REF');
  await expectCode(d('click', { ref: 'abc' }), 'BAD_ARG');
  await expectCode(d('click', {}), 'BAD_ARG');
});

// ---------- diff / 登录态 / 恢复 ----------

test('state diff：+/- 行、无变化提示、跨页面回退全量', async () => {
  await d('state'); // 基线
  const st = await d('state');
  await d('click', { ref: H.refByName(st.refs, /打招呼 Hello/) });
  const diff = await d('state', { diff: true });
  assert.strictEqual(diff.stats.mode, 'diff');
  assert.ok(diff.snapshot.includes('+ PRE HELLO_CLICKED'), 'diff 应包含新增行: ' + diff.snapshot);
  assert.ok(diff.snapshot.includes('- PRE （尚未提交）'));
  assert.ok(diff.snapshot.length < st.snapshot.length);

  const noChange = await d('state', { diff: true });
  assert.ok(noChange.snapshot.includes('(no changes)'));

  await d('open', { url: base + '/list.html' });
  const afterNav = await d('state', { diff: true });
  assert.strictEqual(afterNav.stats.mode, 'full', '跨页面 diff 应回退全量快照');
});

test('登录态持久：登录 -> close -> 重新拉起仍已登录（cookie 复用）', async () => {
  await d('open', { url: base + '/cookie-login.html' });
  // profile 可能残留上次会话：等 /api/me 返回后先退出，保证从"未登录"开始
  await d('wait', { kind: 'selector', value: '#status[data-logged-in]' });
  const loggedIn = (await d('eval', { expression: 'document.getElementById("status").dataset.loggedIn' })).value === 'true';
  if (loggedIn) {
    let st0 = await d('state');
    await d('click', { ref: H.refByName(st0.refs, /退出 Logout/) });
    await d('wait', { kind: 'selector', value: '#status[data-logged-in="false"]' });
  }
  const st = await d('state');
  await d('click', { ref: H.refByName(st.refs, /登录 Login/) });
  await d('wait', { kind: 'selector', value: '#status[data-logged-in="true"]' });

  const closed = await d('close');
  assert.strictEqual(closed.closed, true);
  const session = await d('session');
  assert.strictEqual(session.running, false);

  await d('open', { url: base + '/cookie-login.html' });
  await d('wait', { kind: 'selector', value: '#status[data-logged-in="true"]' });
  const status = await d('eval', { expression: 'document.getElementById("status").textContent' });
  assert.match(status.value, /已登录 user=demo-user/);
});

test('浏览器崩溃恢复：杀掉 Chrome 进程后下一条命令自动重新拉起', async (t) => {
  const session = await d('session');
  const profileDir = session.userDataDir;
  let pid = null;
  try {
    const out = execSync('ps -ax -o pid=,command=', { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      if (line.includes(profileDir) && line.includes('Chrome')) {
        pid = parseInt(line.trim().split(/\s+/)[0], 10);
        break;
      }
    }
  } catch (_) { /* ignore */ }
  if (!pid) {
    t.skip('未找到 Chrome 进程，跳过崩溃恢复测试');
    return;
  }
  try { process.kill(pid, 'SIGKILL'); } catch (_) { /* ignore */ }
  await H.waitUntil(() => {
    try { process.kill(pid, 0); return false; } catch (_) { return true; }
  }, { timeout: 4000 }).catch(() => {});
  // 下一条命令应重新 launch，而不是抛错
  const after = await d('state');
  assert.strictEqual(after.ok, true);
  const session2 = await d('session');
  assert.strictEqual(session2.running, true);
  await openForm();
});

test('拟人化动作：humanize=true 时点击/输入仍正确', async () => {
  const st = await d('state');
  const typed = await d('type', { ref: H.refByName(st.refs, /姓名 Name/), text: '张三', clear: true, humanize: true });
  assert.strictEqual(typed.ok, true);
  assert.strictEqual((await d('eval', { expression: 'document.getElementById("name").value' })).value, '张三');
  const st2 = await d('state');
  await d('click', { ref: H.refByName(st2.refs, /打招呼 Hello/), humanize: true });
  assert.strictEqual((await d('eval', { expression: 'document.getElementById("result").textContent' })).value, 'HELLO_CLICKED');
});

// ---------- 参数 / 错误码 / session ----------

test('BAD_ARG：open/upload/select/check/eval 等参数校验', async () => {
  await expectCode(d('open', {}), 'BAD_ARG');
  await expectCode(d('open', { url: '' }), 'BAD_ARG');
  await expectCode(d('open', { url: 'javascript:alert(1)' }), 'BAD_ARG');
  await expectCode(d('open', { url: 'ftp://example.com/x' }), 'BAD_ARG');
  await expectCode(d('open', { url: 'http://127.0.0.1:1/' }), 'NAV_FAILED');

  const st = await d('state');
  await expectCode(d('upload', { ref: H.refByRole(st.refs, 'file'), files: ['relative.txt'] }), 'BAD_ARG');
  await expectCode(d('upload', { ref: H.refByRole(st.refs, 'file'), files: ['/no/such/file.txt'] }), 'BAD_ARG');
  await expectCode(d('upload', { ref: H.refByRole(st.refs, 'file'), files: [] }), 'BAD_ARG');
  await expectCode(d('select', { ref: H.refByName(st.refs, /国家 Country/), values: ['MARS'] }), 'BAD_ARG');
  await expectCode(d('select', { ref: H.refByName(st.refs, /国家 Country/), values: [] }), 'BAD_ARG');
  await expectCode(d('select', { ref: H.refByName(st.refs, /邮箱 Email/), values: ['a'] }), 'BAD_ARG');
  await expectCode(d('check', { ref: H.refByName(st.refs, /邮箱 Email/), checked: true }), 'BAD_ARG');
  await expectCode(d('eval', {}), 'BAD_ARG');
  await expectCode(d('type', { ref: H.refByName(st.refs, /邮箱 Email/) }), 'BAD_ARG');
  await expectCode(d('nope'), 'BAD_ARG');
});

test('session / daemon-stop / close 语义', async () => {
  const s = await d('session');
  assert.strictEqual(s.profile, 'dev-a');
  assert.strictEqual(s.headless, true);
  assert.strictEqual(s.headed, false);
  assert.match(s.userDataDir, /\.semantic-browser-dev-a\/profiles\/dev-a$/);
  assert.strictEqual(s.running, true);
  assert.ok(s.launchMs > 0);
  assert.deepStrictEqual(await d('daemon-stop'), { ok: true });
  // close 后命令仍可按需重新拉起
  await d('close');
  const state = await d('state');
  assert.strictEqual(state.ok, true);
});
