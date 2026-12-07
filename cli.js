#!/usr/bin/env node
/**
 * cli.js —— `browser` 命令实现（Lead 维护）
 *
 * 设计目标：给 AI Agent / 大模型最省 token 的浏览器调用面：
 *   browser open <url>          打开页面（复用常驻浏览器，登录态不丢）
 *   browser state               语义快照（@e1 link "..."，纯文本，可直接喂模型）
 *   browser click @e3           按 ref 精确点击（拟人化鼠标轨迹）
 *   browser type @e2 "文本"      输入（逐字随机节奏）
 *   browser upload @e5 ./a.pdf  文件上传
 *   browser see --goal "登录"    本机小模型先做页面识别/压缩（省大模型 token）
 *   browser screenshot          截图（只返回文件路径，不回传 base64）
 *
 * 输出约定：
 *   - 默认人类可读；`--json` 输出结构化 JSON（供其他工具/脚本调用）
 *   - `state` 的 stdout 只有快照文本（便于管道），统计信息走 stderr
 *   - 出错：stderr `ERROR [CODE] message`，exit 1；--json 时为 {"ok":false,...}
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { loadConfig, saveStateConfig, expandHome, paths, stateDir } = require('./lib/config');
const { rpc, ensureDaemon, health, stopDaemon, RpcError } = require('./lib/client');

const VERSION = (() => { try { return require('./package.json').version; } catch (_) { return '0.1.0'; } })();

/** 解析后的 flags 供顶层错误处理使用（保证 --json 失败也输出结构化 JSON） */
let activeFlags = {};

const HELP = `Semantic Browser ${VERSION} —— token-efficient 浏览器自动化（真实 Chrome 登录态 + @eN 语义快照 + 本机小模型识别）

用法：browser <命令> [参数] [flags]

页面与状态
  open <url>                  打开/切换页面（复用常驻浏览器）
  state [--diff]              语义快照（@eN refs；长页面自动裁剪）
  see --goal "..."            本机小模型做页面识别/压缩（login/form/search/... + 建议动作）
  screenshot [--full]         截图到文件，只返回路径
  tabs                        列出标签页
  back / forward / reload     导航
  wait [--selector s|--text t|ms]  等待元素/文本/时间
  eval '<js>'                 在页面执行 JS（返回结果）

精确动作（先 state 拿 ref）
  click @e3 [--fast]          点击（拟人化鼠标轨迹 + 随机延迟）
  type @e2 "文本" [--submit] [--clear]   输入
  press Enter                 按键
  hover @e3 / scroll 800      悬停/滚动（scroll 也可 --ref @e3）
  select @e4 CN               <select> 选择
  check @e7 / check @e7 --off 勾选/取消
  upload @e5 <文件...>        文件上传（绝对路径或相对当前目录）

登录态（持久化 profile，~/.semantic-browser/profiles/）
  login [url]                 打开可见 Chrome 手动登录一次，之后所有命令复用
  profiles                    列出 profile
  import-chrome [--from Default]  从真实 Chrome 复制 cookies（需先完全退出 Chrome）
  close                       关闭浏览器（daemon 保留，下次命令自动重启浏览器）

daemon / 模型 / 其他
  status                      查看 daemon + 模型状态
  daemon start|stop|status|restart|logs
  model start|stop|status     本机小模型服务
  mcp [--http]                启动 MCP server（stdio / HTTP）
  config [get|set|path]       查看/修改本机配置
  bench                       跑 token 省量基准
  version / help              版本/帮助

全局 flags
  --json                      机器可读输出
  --profile <name>            使用指定浏览器 profile（默认 default）
  --headed                    本次用可见浏览器启动（反爬更稳）
  --fast                      关闭拟人化延迟（仅测试）
  --max-chars <n>             快照字符预算（默认 6000）
  --diff                      只输出相对上次快照的变化
  --stats                     把统计信息打到 stderr（含压缩比）
  --timeout <ms>              动作超时

示例
  browser open https://example.com
  browser state
  browser click @e1
  browser see --goal "找到登录入口并说明页面类型"
  browser login https://x.com
`;

const BOOL_FLAGS = new Set([
  'json', 'headed', 'fast', 'diff', 'stats', 'submit', 'clear', 'includeText', 'includeRefs',
  'full', 'help', 'version', 'noColor', 'off', 'daemon', 'http', 'dryRun', 'uninstall',
  'state', 'force', 'perf', 'append', 'noState',
]);
const VALUE_FLAGS = new Set([
  'profile', 'maxChars', 'maxElements', 'timeout', 'path', 'goal', 'port', 'selector', 'text',
  'dy', 'to', 'ref', 'from', 'host', 'waitLogin', 'fromDir', 'loginUrl',
  'mode', 'section', 'steps', 'file', 'pageSize',
]);

function camel(s) {
  return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function parseArgv(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--')) {
      const raw = a.slice(2);
      const eq = raw.indexOf('=');
      const key = camel(eq >= 0 ? raw.slice(0, eq) : raw);
      const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
      if (inline !== undefined) flags[key] = inline;
      else if (BOOL_FLAGS.has(key)) flags[key] = true;
      else if (VALUE_FLAGS.has(key)) flags[key] = argv[++i];
      else flags[key] = true; // 未知 flag 当布尔，交给命令忽略
    } else if (a.startsWith('-') && a.length === 2 && !/^-\d/.test(a)) {
      flags[a.slice(1)] = true;
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function output(flags, obj, human) {
  if (flags.json) {
    process.stdout.write(JSON.stringify(obj) + '\n');
    return;
  }
  if (human !== undefined) process.stdout.write(String(human).replace(/\s+$/, '') + '\n');
}

function fail(flags, err) {
  const code = (err && err.code) || 'INTERNAL';
  const message = (err && err.message) || String(err);
  if (flags && flags.json) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code, message } }) + '\n');
  }
  process.stderr.write(`ERROR [${code}] ${message}\n`);
  process.exit(1);
}

function statsLine(stats, stderr) {
  if (!stats) return;
  const parts = [`${stats.chars} chars ≈ ${stats.tokensEst} tokens`, `${stats.elements} els`];
  if (stats.rawChars) parts.push(`raw ${stats.rawChars} chars ≈ ${stats.rawTokensEst} tok（压缩 ${(stats.rawChars / Math.max(1, stats.chars)).toFixed(1)}×）`);
  if (stats.truncated) parts.push('已裁剪');
  stderr.write(`# stats: ${parts.join(' | ')}\n`);
}

function shortUrl(r) {
  return `${r.url || ''}${r.title ? ' | ' + r.title : ''}`;
}

function fmtSee(r) {
  const u = r.understanding || {};
  const lines = [];
  lines.push(`URL: ${r.url}`);
  lines.push(`TITLE: ${r.title}`);
  lines.push(`页面类型: ${u.page || 'unknown'}`);
  if (u.summary) lines.push(`摘要: ${u.summary}`);
  if (Array.isArray(u.key_facts) && u.key_facts.length) {
    lines.push('关键信息:');
    for (const f of u.key_facts) lines.push(`  - ${typeof f === 'string' ? f : JSON.stringify(f)}`);
  }
  if (Array.isArray(u.actions) && u.actions.length) {
    lines.push('建议动作:');
    for (const a of u.actions) lines.push(`  ${a.ref || '?'} ${a.do || 'click'} ${a.label || ''}`.replace(/\s+$/, ''));
  }
  if (Array.isArray(u.notes) && u.notes.length) {
    lines.push('备注:');
    for (const n of u.notes) lines.push(`  - ${typeof n === 'string' ? n : JSON.stringify(n)}`);
  }
  const meta = u.meta || {};
  lines.push(`# 本机模型: ${meta.model || '?'} | ${meta.ms || r.ms || '?'}ms | 快照 ${r.snapshotChars} chars ≈ ${r.snapshotTokensEst || '?'} tok`);
  return lines.join('\n');
}

/** 把 flags 合并成 profile 配置 */
function makeConfig(flags) {
  const overrides = { profile: flags.profile || process.env.SEMANTIC_BROWSER_PROFILE || 'default' };
  if (flags.headed) overrides.headless = false;
  if (flags.fast) overrides.humanize = false;
  if (flags.maxChars) overrides.snapshot = { maxChars: parseInt(flags.maxChars, 10) };
  if (flags.maxElements) overrides.snapshot = { ...(overrides.snapshot || {}), maxElements: parseInt(flags.maxElements, 10) };
  if (flags.timeout) overrides.actions = { timeoutMs: parseInt(flags.timeout, 10) };
  return loadConfig(overrides);
}

function refArg(pos) {
  const ref = pos || '';
  if (!/^@?e\d+$/i.test(ref)) {
    throw Object.assign(new Error(`ref 不合法：${JSON.stringify(ref)}（应为 @e1 这种形式，先执行 browser state）`), { code: 'BAD_REF' });
  }
  return ref.startsWith('@') ? ref : '@' + ref;
}

function challengeWarn(res) {
  const c = res && res.challenge;
  if (!c) return;
  process.stderr.write(
    `⚠️ 检测到人机验证：vendor=${c.vendor}${c.errcode ? ' code=' + c.errcode : ''}` +
    `（tokens 里的 signals: ${(c.signals || []).join(',')}）\n` +
    `   请用 \`browser login <url>\` 打开可见窗口由真人完成验证；不要 headless 重试/自动解题。\n`,
  );
}

async function cmdState(flags, cfg) {
  const res = await rpc('state', {
    maxChars: flags.maxChars ? parseInt(flags.maxChars, 10) : cfg.snapshot.maxChars,
    diff: Boolean(flags.diff),
    includeText: flags.includeText !== undefined ? Boolean(flags.includeText) : cfg.snapshot.includeText,
    includeRawStats: true,
  }, { config: cfg, profile: cfg.profile });
  challengeWarn(res); // 即使 --json 也把人工介入提示打到 stderr（stdout 保持纯 JSON）
  if (flags.json) return output(flags, res);
  process.stdout.write(res.snapshot + (res.snapshot.endsWith('\n') ? '' : '\n'));
  statsLine(res.stats, process.stderr);
}

/** positional = [cmd, ref, ...text] → 文本部分 */
function splitText(positional) {
  return positional.slice(2).join(' ');
}

async function cmdImportChrome(flags, cfg) {
  const targetProfile = cfg.profile;
  let sourceName = flags.from || 'Default';
  let chromeRoot = process.env.SEMANTIC_BROWSER_CHROME_ROOT
    ? path.resolve(expandHome(process.env.SEMANTIC_BROWSER_CHROME_ROOT))
    : path.join(process.env.HOME || '', 'Library', 'Application Support', 'Google', 'Chrome');
  let copiedMode = 'live';
  if (flags.fromDir) {
    // 用户用 Finder 把 Chrome profile 复制到可读目录（绕开 TCC），这里直接读副本
    const dir = path.resolve(expandHome(flags.fromDir));
    if (!fs.existsSync(dir)) {
      throw Object.assign(new Error(`--from-dir 目录不存在：${dir}`), { code: 'BAD_ARG' });
    }
    if (fs.existsSync(path.join(dir, 'Default'))) {
      chromeRoot = dir; sourceName = 'Default';
    } else if (fs.existsSync(path.join(dir, 'Cookies')) || fs.existsSync(path.join(dir, 'Network'))) {
      chromeRoot = path.dirname(dir); sourceName = path.basename(dir);
    } else {
      throw Object.assign(new Error(`--from-dir 需要 Chrome user data 根目录（含 Default/）或 profile 目录（含 Cookies/Network）：${dir}`), { code: 'BAD_ARG' });
    }
    copiedMode = 'copy';
  }
  const source = path.join(chromeRoot, sourceName);
  if (!fs.existsSync(source)) {
    throw Object.assign(new Error(`找不到 Chrome profile 目录：${source}`), { code: 'BAD_ARG' });
  }
  // Chrome 运行时 cookie 数据库被锁，拷贝会得到不一致状态 → 先要求退出（仅直读真实 Chrome 时检查）
  let chromeRunning = false;
  if (copiedMode === 'live' && !process.env.SEMANTIC_BROWSER_SKIP_CHROME_CHECK) { // 测试专用开关
    try {
      const out = execFileSync('/usr/bin/pgrep', ['-f', 'Google Chrome.app/Contents/MacOS/Google Chrome'], { encoding: 'utf8' });
      chromeRunning = Boolean(out.trim());
    } catch (_) { chromeRunning = false; }
  }
  if (chromeRunning) {
    throw Object.assign(new Error('Chrome 正在运行：请先完全退出 Google Chrome（Cmd+Q），再执行 import-chrome。或改用 `browser login` 手动登录一次。'), { code: 'CHROME_RUNNING' });
  }
  const destRoot = paths(targetProfile).profileDir;
  const destDefault = path.join(destRoot, 'Default');
  fs.mkdirSync(path.join(destDefault, 'Network'), { recursive: true, mode: 0o700 });
  const prefix = sourceName === 'Default' ? 'Default' : sourceName;
  const files = [
    ['Local State', path.join(destRoot, 'Local State')],
    [path.join(prefix, 'Preferences'), path.join(destDefault, 'Preferences')],
    [path.join(prefix, 'Network', 'Cookies'), path.join(destDefault, 'Network', 'Cookies')],
    [path.join(prefix, 'Cookies'), path.join(destDefault, 'Cookies')],
    [path.join(prefix, 'Login Data'), path.join(destDefault, 'Login Data')],
    [path.join(prefix, 'Web Data'), path.join(destDefault, 'Web Data')],
  ];
  const copied = [];
  for (const [rel, dst] of files) {
    const src = path.join(chromeRoot, rel);
    if (!fs.existsSync(src)) continue;
    try {
      fs.copyFileSync(src, dst);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        throw Object.assign(new Error(
          'macOS 拒绝读取 Chrome 数据目录（TCC 权限）。两种解决方式：\n' +
          '  ① 系统设置 → 隐私与安全性 → 完全磁盘访问权限，把运行本工具的 App（Terminal / your MCP host）加进去后重试 import-chrome；\n' +
          '  ② 在 Finder 里把 ~/Library/Application Support/Google/Chrome/Default 复制到 ~/Downloads/chrome-default-copy，然后运行：\n' +
          '     browser import-chrome --from-dir ~/Downloads/chrome-default-copy\n' +
          '  ③ 或者直接 `browser login <url>` 手动登录一次（推荐，最稳）。',
        ), { code: 'CHROME_TCC' });
      }
      throw err;
    }
    fs.chmodSync(dst, 0o600);
    copied.push(rel);
  }
  try { fs.chmodSync(destRoot, 0o700); } catch (_) { /* ignore */ }
  const result = { ok: true, source: chromeRoot + '/' + sourceName, sourceMode: copiedMode, target: destRoot, copied, note: '首次启动托管浏览器若弹 Keychain 授权请允许；登录态异常时改用 browser login 手动登录' };
  output(flags, result, `已复制 ${copied.length} 个文件到 ${destRoot}\n文件：${copied.join(', ')}\n提示：${result.note}`);
}

/**
 * `browser real ...` —— 真实 Chrome 直连模式（AppleScript + 注入 JS）
 * 适合"日常 Chrome 已登录该站点"的场景：不复制 profile、不需要重新登录/过人机验证。
 */
function cmdReal(flags, pos) {
  const sub = pos[0] || 'info';
  const rc = require('./lib/real-chrome');
  const rest = pos.slice(1);
  const emit = (obj, human) => output(flags, obj, human);
  const realErr = (err) => {
    const e = new Error(err.message || String(err));
    e.code = err.code || 'INTERNAL';
    // --json 时保留结构化字段（Argon P2-1）
    e.category = err.category;
    e.recoverable = err.recoverable;
    e.nextAction = err.nextAction;
    e.hint = err.hint;
    const meta = [err.category ? `category=${err.category}` : null, err.nextAction ? `nextAction=${err.nextAction}` : null].filter(Boolean).join(' ');
    e.message = `${err.message}${meta ? ' [' + meta + ']' : ''}${err.hint ? '（提示：' + err.hint + '）' : ''}`;
    if (flags.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: e.code, category: err.category, message: err.message, recoverable: err.recoverable, nextAction: err.nextAction, hint: err.hint || '' } }) + '\n');
    }
    throw e;
  };
  try {
    switch (sub) {
      case 'info': {
        const info = rc.getInfo({ force: Boolean(flags.force) });
        const c = info.chrome;
        const human = [
          `Chrome: ${c.version} | 实例 ${c.instances}（日常 ${c.userInstances ?? '?'} / 自动化 ${c.automationInstances ?? 0}） | 窗口 ${c.windows} | AppleEvents-JS: ${c.jsEnabled === true ? '已开启 ✅' : c.jsEnabled === false ? '未开启 ❌' : '未知（无窗口）'}`,
          c.active && c.active.url ? `当前标签: ${c.active.title} — ${c.active.url}` : '当前没有活动标签',
          ...(info.warnings || []),
          c.jsEnabled === true ? '' : '请打开 Chrome 窗口置前 → 菜单栏「查看/视图」→「开发者」→ 勾选「允许 Apple 事件中的 JavaScript」',
        ].filter(Boolean).join('\n');
        return emit({ ok: true, ...info }, human);
      }
      case 'tabs': {
        const tabs = rc.listTabs();
        const human = tabs.map((t) => `${t.active ? '*' : ' '} [${t.window}.${t.index}] ${t.title} — ${t.url}`).join('\n') || '(无标签)';
        return emit({ ok: true, tabs, active: tabs.find((t) => t.active) || null }, human);
      }
      case 'close-tab': {
        const res = rc.closeTab(rest[0]);
        return emit(res, `已关闭标签页 ${res.closed.window}.${res.closed.index}`);
      }
      case 'focus': {
        if (!rest[0]) throw Object.assign(new Error('用法：browser real focus <url或标题子串|1.2>'), { code: 'BAD_ARG' });
        const active = rc.focusTab(rest[0]);
        return emit({ ok: true, ...active }, `已切换：${active.title} — ${active.url}`);
      }
      case 'open': {
        if (!rest[0]) throw Object.assign(new Error('用法：browser real open <url>'), { code: 'BAD_ARG' });
        const active = rc.openUrl(rest[0]);
        return emit({ ok: true, ...active }, `已在真实 Chrome 打开：${active.title} — ${active.url}`);
      }
      case 'activate': {
        osascriptActivate();
        return emit({ ok: true }, 'Chrome 已置前');
      }
      case 'state': {
        const modeArg = flags.mode ? String(flags.mode) : undefined;
        const res = rc.getState({
          maxChars: flags.maxChars ? parseInt(flags.maxChars, 10) : undefined,
          mode: modeArg,
          sectionId: flags.section ? String(flags.section) : undefined,
          page: flags.page ? parseInt(flags.page, 10) : undefined,
          pageSize: flags.pageSize ? parseInt(flags.pageSize, 10) : undefined,
          maxElements: flags.maxElements ? parseInt(flags.maxElements, 10) : undefined,
        });
        challengeWarn(res);
        if (flags.json) return emit({ ok: true, ...res, mode: 'real-chrome' });
        process.stdout.write(res.snapshot + (res.snapshot.endsWith('\n') ? '' : '\n'));
        statsLine(res.stats, process.stderr);
        return;
      }
      case 'click': {
        const res = rc.click(rest[0]);
        return emit(res, `OK real click ${rest[0]} → ${res.title}`);
      }
      case 'type': {
        const ref = rest[0];
        const text = rest.slice(1).join(' ');
        if (!ref || text === '') throw Object.assign(new Error('用法：browser real type @e2 "文本" [--clear] [--submit]'), { code: 'BAD_ARG' });
        const mode = flags.append || flags.mode === 'append' ? 'append' : 'replace';
        const res = rc.type(ref, text, { mode, submit: Boolean(flags.submit) });
        return emit(res, `OK real type ${ref} (${String(text).length} chars, ${mode})${flags.submit ? ' + submit' : ''}`);
      }
      case 'act': {
        let actions = null;
        if (flags.steps) actions = JSON.parse(String(flags.steps));
        else if (flags.file) actions = JSON.parse(fs.readFileSync(path.resolve(expandHome(String(flags.file))), 'utf8'));
        if (!Array.isArray(actions) || !actions.length) {
          throw Object.assign(new Error('用法：browser real act --steps \'[{"op":"click","ref":"@e3"},{"op":"type","ref":"@e5","text":"hi"}]\''), { code: 'BAD_ARG' });
        }
        const res = rc.act(actions, { includeState: flags.noState ? false : true, mode: flags.mode });
        if (flags.json) return emit(res);
        const lines = [`OK real act (${res.actions.length})${res.stoppedByNavigation ? ' [stopped by navigation]' : ''}`];
        for (const sub of res.actions) lines.push(`  - ${sub.op} ${sub.ok ? 'ok' : 'FAILED ' + (sub.error || '')}`);
        if (res.snapshot) lines.push(res.snapshot);
        return emit(res, lines.join('\n'));
      }
      case 'press': {
        if (!rest[0]) throw Object.assign(new Error('用法：browser real press Enter'), { code: 'BAD_ARG' });
        const res = rc.press(rest[0]);
        return emit(res, `OK real press ${rest[0]} → ${res.title}`);
      }
      case 'eval': {
        const expr = rest.join(' ');
        if (!expr) throw Object.assign(new Error('用法：browser real eval "<js>"'), { code: 'BAD_ARG' });
        const res = rc.evalExpr(expr);
        return emit(res, typeof res.value === 'string' ? res.value : JSON.stringify(res.value));
      }
      case 'upload': {
        if (!rest[0]) throw Object.assign(new Error('用法：browser real upload <文件> [--selector "input[type=file]"]'), { code: 'BAD_ARG' });
        const f = path.resolve(expandHome(rest[0]));
        return rc.upload(f, flags.selector).then((res) => emit(res, `OK real upload ${res.uploaded.name} (${res.uploaded.size} bytes) → input.files=${res.uploaded.count}`));
      }
      case 'screenshot': {
        const res = rc.screenshot(flags.path ? path.resolve(expandHome(flags.path)) : undefined);
        return emit(res, res.path);
      }
      case 'perf': {
        const perf = rc.getPerf();
        const disabledHint = perf.enabled ? '' : '（设置 SEMANTIC_BROWSER_REAL_TIMING=1 后才会记录明细）';
        const lines = [`底层调用：osascript spawn ${perf.totals.spawn} 次 / runJs ${perf.totals.js} 次${disabledHint}`];
        for (const [op, v] of Object.entries(perf.byOp || {})) lines.push(`  ${op}: ${v.calls} 次, ${v.ms}ms 合计`);
        return emit({ ok: true, ...perf }, lines.join('\n'));
      }
      case 'run': {
        // browser real run --steps '<json>' | --file steps.json | stdin
        let steps = null;
        if (flags.steps) steps = JSON.parse(String(flags.steps));
        else if (flags.file) steps = JSON.parse(fs.readFileSync(path.resolve(expandHome(String(flags.file))), 'utf8'));
        else if (!process.stdin.isTTY) {
          const chunks = [];
          const fd = 0;
          const buf = Buffer.alloc(65536);
          while (true) { let n = 0; try { n = fs.readSync(fd, buf, 0, buf.length, null); } catch (_) { break; } if (!n) break; chunks.push(Buffer.from(buf.slice(0, n))); }
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (text) steps = JSON.parse(text);
        }
        if (!Array.isArray(steps)) throw Object.assign(new Error('用法：browser real run --steps \'[{"op":"state"},{"op":"click","ref":"@e3"}]\'（或 --file steps.json / stdin）'), { code: 'BAD_ARG' });
        return rc.runSteps(steps, { maxChars: flags.maxChars ? parseInt(flags.maxChars, 10) : undefined }).then((res) => {
          if (!res.ok) process.exitCode = 1; // Argon P1-2：失败必须非零退出
          if (flags.json) return emit(res);
          const lines = res.steps.map((x) => (x.ok
            ? `[${x.step}] ${x.op} ok ${x.ms}ms${x.url ? ' → ' + x.title : ''}`
              + (x.tabs ? '\n' + x.tabs.map((t) => `${t.active ? '*' : ' '} [${t.window}.${t.index}] ${t.title} — ${t.url}`).join('\n') : '')
              + (x.uploaded ? `\nuploaded ${x.uploaded.name} (${x.uploaded.size} bytes)` : '')
              + (x.path ? `\nscreenshot: ${x.path}` : '')
              + (x.value !== undefined ? '\n' + (typeof x.value === 'string' ? x.value : JSON.stringify(x.value)) : '')
              + (x.effects ? '\neffects: ' + JSON.stringify(x.effects) : '')
              + (x.warning ? '\n⚠️ ' + x.warning : '')
              + (x.snapshot ? '\n' + x.snapshot : '')
            : `[${x.step}] ${x.op} FAILED ${x.error && x.error.code}: ${x.error && x.error.message}`));
          return emit(res, lines.join('\n'));
        });
      }
      default:
        throw Object.assign(new Error(`未知 real 子命令：${sub}（real info|tabs|focus|open|state|click|type|press|eval|upload|screenshot|run|perf|activate）`), { code: 'BAD_ARG' });
    }
  } catch (err) {
    if (err instanceof rc.RealChromeError || (err && err.hint)) return realErr(err);
    throw err;
  }
}

function osascriptActivate() {
  const { spawnSync } = require('child_process');
  const appName = process.env.SEMANTIC_BROWSER_CHROME_APP_NAME || 'Google Chrome';
  spawnSync('/usr/bin/osascript', ['-e', `tell application "${appName}" to activate`], { encoding: 'utf8', timeout: 8000 });
}

async function main() {
  const argv = process.argv.slice(2);
  const { flags, positional } = parseArgv(argv);
  activeFlags = flags;
  if (flags.version) return output(flags, { version: VERSION }, VERSION);
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.help) {
    if (flags.json) return output(flags, { ok: true, version: VERSION, commands: HELP.split('\n').filter((l) => /^  \S/.test(l)).map((l) => l.trim().split(/\s+/)[0]) });
    process.stdout.write(HELP);
    return;
  }
  const cfg = makeConfig(flags);
  const pos = positional.slice(1);

  switch (cmd) {
    case 'version':
      return output(flags, { ok: true, version: VERSION }, VERSION);
    case 'status': {
      const h = await health(cfg, 1500);
      let model = null;
      if (h) { try { model = await rpc('model-status', {}, { config: cfg }); } catch (err) { model = { ok: false, error: { code: err.code, message: err.message } }; } }
      else { model = { ok: false, running: false, note: 'daemon 未运行，无法查询模型状态' }; }
      const out = { ok: true, daemon: h || { running: false }, model };
      return output(flags, out, [
        `daemon: ${h ? `running pid=${h.pid} profile=${h.profile} browser=${h.browser} headed=${h.headed}` : 'stopped'}`,
        `socket: ${cfg.paths.socket}`,
        `profile: ${cfg.profile} (${cfg.paths.profileDir})`,
        `model: ${model && model.modelRunning ? `running ${model.model || ''} ${model.endpoint || ''}` : 'stopped/unavailable ' + ((model && model.error && model.error.message) || (model && model.note) || '')}`,
      ].join('\n'));
    }
    case 'open':
    case 'goto': {
      if (!pos[0]) throw Object.assign(new Error('用法：browser open <url>'), { code: 'BAD_ARG' });
      const res = await rpc('open', {
        url: pos[0],
        waitUntil: 'domcontentloaded',
        headed: Boolean(flags.headed),
      }, { config: cfg });
      challengeWarn(res);
      if (res.headed) process.stderr.write('# 当前使用可见 Chrome（headed）模式\n');
      if (res.autoHeaded) process.stderr.write('# 该域名在 headedHosts 中，已自动切换到可见 Chrome\n');
      if (flags.state) {
        const st = await rpc('state', { maxChars: cfg.snapshot.maxChars, diff: false }, { config: cfg });
        if (flags.json) return output(flags, { ok: true, open: res, state: st });
        process.stdout.write(`OK ${shortUrl(res)}\n`);
        process.stdout.write(st.snapshot + (st.snapshot.endsWith('\n') ? '' : '\n'));
        statsLine(st.stats, process.stderr);
        return;
      }
      return output(flags, { ok: true, ...res }, `OK ${shortUrl(res)}`);
    }
    case 'state':
      return cmdState(flags, cfg);
    case 'see': {
      const res = await rpc('see', {
        goal: flags.goal || '',
        maxChars: flags.maxChars ? parseInt(flags.maxChars, 10) : cfg.localModel.snapshotMaxChars,
        includeRefs: Boolean(flags.includeRefs),
      }, { config: cfg, timeoutMs: (cfg.localModel.timeoutMs || 30000) + 30000 });
      if (!flags.json) challengeWarn(res);
      return output(flags, res, fmtSee(res));
    }
    case 'click': {
      const ref = refArg(pos[0]);
      const res = await rpc('click', { ref, humanize: !flags.fast }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK click ${ref} → ${shortUrl(res)}`);
    }
    case 'type': {
      const ref = refArg(pos[0]);
      const text = splitText(positional);
      if (!text) throw Object.assign(new Error('用法：browser type @e2 "文本" [--submit] [--clear]'), { code: 'BAD_ARG' });
      const res = await rpc('type', { ref, text, clear: Boolean(flags.clear), submit: Boolean(flags.submit), humanize: !flags.fast }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK type ${ref} (${text.length} chars)${flags.submit ? ' + submit' : ''} → ${shortUrl(res)}`);
    }
    case 'press': {
      if (!pos[0]) throw Object.assign(new Error('用法：browser press Enter'), { code: 'BAD_ARG' });
      const res = await rpc('press', { key: pos[0] }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK press ${pos[0]} → ${shortUrl(res)}`);
    }
    case 'hover': {
      const res = await rpc('hover', { ref: refArg(pos[0]) }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK hover ${pos[0]}`);
    }
    case 'scroll': {
      const args = {};
      if (flags.ref) args.ref = refArg(flags.ref);
      if (flags.dy !== undefined) args.dy = parseInt(flags.dy, 10);
      if (flags.to !== undefined) args.to = parseInt(flags.to, 10);
      if (pos[0] && args.dy === undefined && args.to === undefined) {
        if (/^@?e\d+$/i.test(pos[0])) args.ref = refArg(pos[0]);
        else args.dy = parseInt(pos[0], 10) || 600;
      }
      const res = await rpc('scroll', args, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK scroll → y=${res.scrollY}`);
    }
    case 'select': {
      const ref = refArg(pos[0]);
      const values = pos.slice(1);
      if (!values.length) throw Object.assign(new Error('用法：browser select @e4 CN'), { code: 'BAD_ARG' });
      const res = await rpc('select', { ref, values }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK select ${ref} = ${(res.selected || values).join(',')}`);
    }
    case 'check': {
      const res = await rpc('check', { ref: refArg(pos[0]), checked: !flags.off }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK check ${pos[0]} = ${!flags.off}`);
    }
    case 'upload': {
      const ref = refArg(pos[0]);
      const files = pos.slice(1).map((f) => path.resolve(expandHome(f)));
      if (!files.length) throw Object.assign(new Error('用法：browser upload @e5 ./a.pdf [./b.pdf]'), { code: 'BAD_ARG' });
      const res = await rpc('upload', { ref, files }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK upload ${ref} ← ${(res.names || []).join(', ')}`);
    }
    case 'screenshot': {
      const res = await rpc('screenshot', {
        path: flags.path ? path.resolve(expandHome(flags.path)) : undefined,
        fullPage: Boolean(flags.full),
      }, { config: cfg });
      return output(flags, res, res.path);
    }
    case 'eval': {
      const expression = pos.join(' ');
      if (!expression) throw Object.assign(new Error('用法：browser eval "document.title"'), { code: 'BAD_ARG' });
      const res = await rpc('eval', { expression, awaitPromise: true }, { config: cfg });
      return output(flags, res, typeof res.value === 'string' ? res.value : JSON.stringify(res.value));
    }
    case 'wait': {
      const args = {};
      if (flags.selector) { args.kind = 'selector'; args.value = flags.selector; }
      else if (flags.text) { args.kind = 'text'; args.value = flags.text; }
      else if (pos[0]) { args.kind = 'timeout'; args.timeoutMs = parseInt(pos[0], 10); }
      else args.kind = 'idle';
      if (flags.timeout) args.timeoutMs = parseInt(flags.timeout, 10);
      const res = await rpc('wait', args, { config: cfg, timeoutMs: (args.timeoutMs || 15000) + 5000 });
      return output(flags, { ok: true, ...res }, 'OK wait');
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const res = await rpc(cmd, {}, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK ${cmd} → ${shortUrl(res)}`);
    }
    case 'tabs': {
      const res = await rpc('tabs', {}, { config: cfg });
      if (flags.json) return output(flags, res);
      return output(flags, res, res.tabs.map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || ''} — ${t.url}`).join('\n'));
    }
    case 'switch': {
      const idx = parseInt(pos[0], 10);
      if (Number.isNaN(idx)) throw Object.assign(new Error('用法：browser switch <index>'), { code: 'BAD_ARG' });
      const res = await rpc('switch', { index: idx }, { config: cfg });
      return output(flags, { ok: true, ...res }, `OK switch ${idx} → ${shortUrl(res)}`);
    }
    case 'close-tab': {
      const res = await rpc('close-tab', { index: pos[0] ? parseInt(pos[0], 10) : undefined }, { config: cfg });
      return output(flags, res, 'OK close-tab');
    }
    case 'login': {
      const url = pos[0] || flags.loginUrl || 'about:blank';
      const waitSec = flags.waitLogin !== undefined ? Math.max(0, Math.min(110, parseInt(flags.waitLogin, 10) || 0)) : 0;
      const res = await rpc('login', { url }, {
        config: cfg,
        timeoutMs: Math.max(60000, (cfg.login && cfg.login.timeoutMs) || 60000) + 30000,
      });
      challengeWarn(res);
      if (waitSec > 0) {
        process.stderr.write(`# 等待人工登录（最多 ${waitSec}s，每 2s 检查一次）…\n`);
        const start = Date.now();
        let last = null;
        while (Date.now() - start < waitSec * 1000) {
          await new Promise((r) => setTimeout(r, 2000));
          try { last = await rpc('login-status', { url }, { config: cfg }); } catch (e) { last = { ok: false, error: { code: e.code, message: e.message } }; }
          if (last && last.loggedIn === true) {
            return output(flags, { ok: true, ...res, login: last, waitedMs: Date.now() - start },
              `✅ 登录成功：${last.url}\n请继续后续 browser 命令（窗口保持打开，登录态已保存）。`);
          }
          if (last && last.challenge) process.stderr.write('# 仍在人机验证页，等待人工完成…\n');
        }
        const msg = last && last.loggedIn === false
          ? `等待 ${waitSec}s 仍未检测到登录成功（仍在登录页）。请确认已在窗口完成登录后重试 browser login-status。`
          : `等待 ${waitSec}s 超时：未确认登录成功。可继续重跑 browser login-status，或检查窗口状态。`;
        const err = Object.assign(new Error(msg), { code: 'LOGIN_TIMEOUT' });
        err.detail = last;
        throw err;
      }
      return output(flags, { ok: true, ...res },
        `已打开可见 Chrome：${res.url}\n请在窗口内完成登录（验证码/2FA 由你本人处理），完成后:\n` +
        `  browser login-status        # 确认是否已登录\n` +
        `  browser login --wait-login 180   # 或让命令自动等待\n` +
        `登录态保存在 ${cfg.paths.profileDir}，本会话后续命令继续用这个窗口。`);
    }
    case 'login-status': {
      const res = await rpc('login-status', { url: pos[0] || flags.loginUrl }, { config: cfg });
      if (!flags.json && res.challenge) challengeWarn(res);
      return output(flags, res, [
        `URL: ${res.url}`,
        `TITLE: ${res.title}`,
        `challenge: ${res.challenge ? `${res.challenge.vendor}/${res.challenge.kind}` : '无'}`,
        `loggedIn: ${res.loggedIn === true ? '是 ✅' : res.loggedIn === false ? '否' : '未知（未配置该站点预设）'}`,
        res.matched && res.matched.length ? `命中登录标志: ${res.matched.join(', ')}` : '',
        res.hint ? `提示: ${res.hint}` : '',
      ].filter(Boolean).join('\n'));
    }
    case 'real':
      return cmdReal(flags, pos);
    case 'close': {
      const res = await rpc('close', {}, { config: cfg });
      return output(flags, { ok: true, ...res }, 'OK 浏览器已关闭（daemon 仍在；下次命令自动重启）');
    }
    case 'profiles': {
      const res = await rpc('profiles', {}, { config: cfg });
      if (flags.json) return output(flags, res);
      return output(flags, res, res.profiles.map((p) => `${p.active ? '*' : ' '} ${p.name}  ${p.path}  (${p.mtime})`).join('\n') || '(无)');
    }
    case 'import-chrome':
      return cmdImportChrome(flags, cfg);
    case 'session': {
      const res = await rpc('session', {}, { config: cfg });
      return output(flags, res, JSON.stringify(res, null, 2));
    }
    case 'daemon': {
      const sub = pos[0] || 'status';
      if (sub === 'start') {
        const h = await ensureDaemon(cfg);
        return output(flags, { ok: true, ...h }, `daemon started pid=${h.pid} socket=${h.socket}`);
      }
      if (sub === 'stop') {
        const stopped = await stopDaemon(cfg);
        return output(flags, { ok: true, stopped }, stopped ? 'daemon stopped' : 'daemon 未运行');
      }
      if (sub === 'restart') {
        await stopDaemon(cfg);
        await new Promise((r) => setTimeout(r, 300));
        const h = await ensureDaemon(cfg);
        return output(flags, { ok: true, ...h }, `daemon restarted pid=${h.pid}`);
      }
      if (sub === 'logs') {
        const file = cfg.paths.daemonLog;
        let text = '';
        try { text = fs.readFileSync(file, 'utf8').split('\n').slice(-80).join('\n'); } catch (_) { text = `(无日志 ${file})`; }
        return output(flags, { ok: true, log: text }, text);
      }
      const h = await health(cfg, 1500);
      const res = h ? await rpc('daemon-status', {}, { config: cfg }) : { ok: true, running: false };
      return output(flags, res, h ? `running pid=${h.pid} uptime=${Math.round(h.uptimeMs / 1000)}s profile=${h.profile} browser=${h.browser} headed=${h.headed}` : 'stopped');
    }
    case 'model': {
      const sub = pos[0] || 'status';
      const map = { status: 'model-status', start: 'model-start', stop: 'model-stop' };
      const rpcCmd = map[sub];
      if (!rpcCmd) throw Object.assign(new Error('用法：browser model start|stop|status'), { code: 'BAD_ARG' });
      const res = await rpc(rpcCmd, {}, { config: cfg, timeoutMs: 120000 });
      return output(flags, res, JSON.stringify(res, null, 2));
    }
    case 'mcp': {
      const mcpArgs = [path.join(__dirname, 'lib', 'mcp.js'), ...argv.slice(1)];
      const child = spawn(process.execPath, mcpArgs, { stdio: 'inherit', env: process.env });
      child.on('exit', (code) => process.exit(code || 0));
      return;
    }
    case 'bench': {
      const bench = path.join(__dirname, 'tests', 'bench', 'token-bench.mjs');
      if (!fs.existsSync(bench)) throw Object.assign(new Error(`基准脚本不存在：${bench}`), { code: 'NOT_IMPLEMENTED' });
      const child = spawn(process.execPath, [bench, ...argv.slice(1)], { stdio: 'inherit', env: process.env });
      child.on('exit', (code) => process.exit(code || 0));
      return;
    }
    case 'config': {
      const sub = pos[0] || 'show';
      if (sub === 'path') return output(flags, { path: path.join(stateDir(), 'config.json') }, path.join(stateDir(), 'config.json'));
      if (sub === 'get') {
        if (!pos[1]) throw Object.assign(new Error('用法：browser config get <dot.path>'), { code: 'BAD_ARG' });
        let cur = cfg;
        for (const part of pos[1].split('.')) cur = cur == null ? cur : cur[part];
        return output(flags, { key: pos[1], value: cur }, JSON.stringify(cur, null, 2));
      }
      if (sub === 'set') {
        if (!pos[1] || pos[2] === undefined) throw Object.assign(new Error('用法：browser config set <dot.path> <json值>'), { code: 'BAD_ARG' });
        let value;
        try { value = JSON.parse(pos[2]); } catch (_) { value = pos[2]; }
        const patch = {};
        let node = patch;
        const parts = pos[1].split('.');
        parts.forEach((p, i) => { if (i === parts.length - 1) node[p] = value; else node = (node[p] = {}); });
        const next = saveStateConfig(patch);
        return output(flags, { ok: true, config: next }, `已写入 ${path.join(stateDir(), 'config.json')}\n${pos[1]} = ${JSON.stringify(value)}`);
      }
      const safe = JSON.parse(JSON.stringify(cfg, (k, v) => (k === 'apiKey' && v ? '***' : v)));
      return output(flags, safe, JSON.stringify(safe, null, 2));
    }
    default:
      throw Object.assign(new Error(`未知命令：${cmd}（browser help 查看用法）`), { code: 'BAD_ARG' });
  }
}

main().catch((err) => fail(activeFlags, err));
