/**
 * lib/humanize.js —— 拟人化工具（随机延迟 / 鼠标贝塞尔轨迹 / 打字节奏）
 *
 * 设计原则：
 *   - 所有延迟都来自 cfg.actions 的可配置区间，`humanize:false`（--fast）时退化为 0 延迟；
 *   - 不依赖 Playwright 的 steps 线性插值，自己算近似贝塞尔轨迹，headless 下同样生效；
 *   - 纯工具模块，无全局状态（鼠标坐标由调用方持有并传入）。
 */
'use strict';

/** 区间归一化：[min,max] / 数字 / 缺省值 */
function normRange(v, fallback) {
  if (Array.isArray(v) && v.length === 2) {
    const a = Number(v[0]);
    const b = Number(v[1]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      return [Math.max(0, Math.min(a, b)), Math.max(0, Math.max(a, b))];
    }
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    const x = Math.max(0, v);
    return [x, x];
  }
  return fallback.slice();
}

function rand(min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0;
  if (max <= min) return min;
  return min + Math.random() * (max - min);
}

function randInt(min, max) {
  return Math.round(rand(min, max));
}

/** 0/负值直接 resolve，避免 setTimeout 空转 */
function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 解析拟人化配置。
 * @param {object} cfg 引擎配置（cfg.humanize / cfg.actions）
 * @param {boolean} [override] 命令级覆盖（args.humanize）
 */
function resolveHumanize(cfg, override) {
  const actions = (cfg && cfg.actions) || {};
  const baseEnabled = !(cfg && cfg.humanize === false);
  const enabled = override === undefined ? baseEnabled : override !== false;
  return {
    enabled,
    typeDelay: normRange(actions.typeDelay, [30, 90]),
    hesitation: normRange(actions.hesitation, [40, 180]),
    mouseSteps: normRange(actions.mouseSteps, [4, 9]),
    moveDelay: normRange(actions.moveDelay, [2, 9]),
    clickHold: normRange(actions.clickHold, [25, 75]),
    postClick: normRange(actions.postClick, [40, 140]),
    arcScale: Number.isFinite(actions.arcScale) ? actions.arcScale : 0.2,
  };
}

/** 区间 -> 毫秒（关闭拟人化时恒为 0） */
function pickDelay(range, enabled) {
  return enabled ? randInt(range[0], range[1]) : 0;
}

/** 二次贝塞尔轨迹点（带上行/下行弧度，近似人类手腕弧线） */
function bezierPoints(from, to, steps, arcScale) {
  const x0 = Number(from && from.x) || 0;
  const y0 = Number(from && from.y) || 0;
  const x2 = Number(to && to.x) || 0;
  const y2 = Number(to && to.y) || 0;
  const dx = x2 - x0;
  const dy = y2 - y0;
  const dist = Math.hypot(dx, dy);
  const n = Math.max(1, Math.round(steps || 1));
  if (dist < 2 || n === 1) return [{ x: x2, y: y2 }];
  // 垂直方向偏移出控制点：距离越远弧越大，方向随机
  const k = Math.min(0.35, Math.max(0.08, Number(arcScale) || 0.2));
  const arc = Math.min(140, Math.max(8, dist * k)) * (Math.random() < 0.5 ? -1 : 1);
  const nx = -dy / dist;
  const ny = dx / dist;
  const cx = (x0 + x2) / 2 + nx * arc;
  const cy = (y0 + y2) / 2 + ny * arc;
  const pts = [];
  for (let i = 1; i <= n; i += 1) {
    const t = i / n;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * x0 + 2 * mt * t * cx + t * t * x2,
      y: mt * mt * y0 + 2 * mt * t * cy + t * t * y2,
    });
  }
  return pts;
}

/**
 * 移动到目标点；更新调用方持有的 cursor。
 * @param {import('playwright-core').Page} page
 * @param {{x:number,y:number}} cursor
 * @param {{x:number,y:number}} target
 * @param {object} opts resolveHumanize() 结果
 */
async function moveMouse(page, cursor, target, opts) {
  if (!opts || !opts.enabled) {
    await page.mouse.move(target.x, target.y);
    cursor.x = target.x;
    cursor.y = target.y;
    return;
  }
  const steps = randInt(opts.mouseSteps[0], opts.mouseSteps[1]);
  const pts = bezierPoints(cursor, target, steps, opts.arcScale);
  for (const p of pts) {
    await page.mouse.move(p.x, p.y);
    await sleep(pickDelay(opts.moveDelay, opts.enabled));
  }
  cursor.x = target.x;
  cursor.y = target.y;
}

/** 拟人化点击：移动 → 停顿 → 按下 → 松开 → 动作后停顿 */
async function humanClick(page, cursor, target, opts) {
  await moveMouse(page, cursor, target, opts);
  await sleep(pickDelay(opts.hesitation, opts.enabled));
  await page.mouse.down();
  await sleep(pickDelay(opts.clickHold, opts.enabled));
  await page.mouse.up();
  await sleep(pickDelay(opts.postClick, opts.enabled));
}

/**
 * 逐字符输入（每字符随机间隔）。用 pressSequentially 单字符调用，
 * 保留 Playwright 对非 ASCII/组合字符的处理，同时做到节奏随机。
 * @returns {Promise<number>} 输入字符数
 */
async function typeWithRhythm(locator, text, opts) {
  const chars = Array.from(String(text == null ? '' : text));
  for (const ch of chars) {
    await locator.pressSequentially(ch, { delay: 0 });
    await sleep(pickDelay(opts.typeDelay, opts.enabled));
  }
  return chars.length;
}

module.exports = {
  normRange,
  rand,
  randInt,
  sleep,
  resolveHumanize,
  pickDelay,
  bezierPoints,
  moveMouse,
  humanClick,
  typeWithRhythm,
};
