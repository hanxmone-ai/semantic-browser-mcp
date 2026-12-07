/**
 * lib/stealth.js —— 反自动化指纹修补（Lead 维护）
 *
 * 背景：Fiverr 等 PerimeterX/HUMAN 站点会检测 Playwright/CDP 的自动化特征。
 * 实测（2026-11-06）默认 headless 暴露：navigator.webdriver=true、UA 含 HeadlessChrome、
 * window.chrome.runtime 缺失、视口 outer/inner/screen 三值一致 → 触发 PXCR10002539 人机验证。
 * 本模块只做"让真实 Chrome 更像真实 Chrome"的合法指纹修补，不绕过验证码、不伪造行为；
 * 人机验证由用户本人在可见窗口完成（human-in-the-loop）。
 */
'use strict';

const fs = require('fs');

/** 本机 Google Chrome 主版本号（读 Info.plist；失败返回 null） */
function chromeMajorVersion() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/Info.plist',
    '/Applications/Google Chrome Canary.app/Contents/Info.plist',
  ];
  for (const file of candidates) {
    try {
      const plist = fs.readFileSync(file, 'utf8');
      const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([\d.]+)<\/string>/);
      if (m) return String(m[1]).split('.')[0];
    } catch (_) { /* ignore */ }
  }
  return null;
}

/** 真实 Chrome 的 macOS UA（headless 默认 UA 含 "HeadlessChrome"，是明显自动化信号） */
function realChromeUserAgent() {
  const major = chromeMajorVersion() || '156';
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * 注入到每个 frame 的初始化脚本（Playwright addInitScript）。
 * 只修补自动化特征；不改 UA/Accept-Language 等与服务端头一致性相关的东西。
 */
function stealthInitScript() {
  try {
    // 1) navigator.webdriver（CDP 自动化最基础特征）
    try {
      Object.defineProperty(Navigator.prototype, 'webdriver', {
        get: () => false,
        configurable: true,
      });
    } catch (_) { /* ignore */ }

    // 2) window.chrome（headless 下常缺失；真实 Chrome 有 chrome.runtime/loadTimes/csi）
    try {
      if (!window.chrome) window.chrome = {};
      const c = window.chrome;
      if (!c.runtime) c.runtime = {};
      if (!c.loadTimes) c.loadTimes = function loadTimes() { return {}; };
      if (!c.csi) c.csi = function csi() {
        return { startE: Date.now(), onloadT: Date.now(), pageT: 1, tran: 15 };
      };
      if (!c.app) c.app = { isInstalled: false, InstallState: { DISABLED: 'disabled' }, RunningState: { RUNNING: 'running' } };
    } catch (_) { /* ignore */ }

    // 3) 语言列表：Playwright 固定 locale 时 navigator.languages 常只有 1 项，真实 Chrome 有多项
    try {
      const langs = navigator.languages;
      if (langs && langs.length < 2) {
        const base = navigator.language || 'zh-CN';
        const list = [base];
        if (base.toLowerCase().startsWith('zh')) list.push('zh');
        list.push('en-US', 'en');
        Object.defineProperty(Navigator.prototype, 'languages', {
          get: () => list,
          configurable: true,
        });
      }
    } catch (_) { /* ignore */ }

    // 4) Notification.permission 与 permissions.query 一致性（部分风控会查）
    try {
      if (typeof Notification !== 'undefined' && navigator.permissions && navigator.permissions.query) {
        const orig = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (params) => {
          if (params && params.name === 'notifications') {
            return Promise.resolve({ state: Notification.permission, onchange: null });
          }
          return orig(params);
        };
      }
    } catch (_) { /* ignore */ }
  } catch (_) { /* 永不因修补失败而阻断页面 */ }
}

/** 是否启用 stealth（配置 stealth!==false 时默认开启） */
function isStealthEnabled(cfg) {
  return !(cfg && cfg.stealth === false);
}

/** 追加到 launch args 的 stealth 开关 */
function stealthLaunchArgs(cfg) {
  if (!isStealthEnabled(cfg)) return [];
  return ['--disable-blink-features=AutomationControlled'];
}

/** 对 context 应用 init script（失败只记录，不阻断） */
async function applyStealthInitScript(context) {
  if (!context || typeof context.addInitScript !== 'function') return false;
  try {
    await context.addInitScript(stealthInitScript);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  chromeMajorVersion,
  realChromeUserAgent,
  stealthInitScript,
  isStealthEnabled,
  stealthLaunchArgs,
  applyStealthInitScript,
};
