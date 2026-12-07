/**
 * lib/challenge.js —— 人机验证/风控挑战页识别（Lead 维护）
 *
 * 目的：agent 遇到人机验证时"停下来交给人"，而不是反复 headless 重试或空转。
 * 覆盖：PerimeterX/HUMAN（Fiverr 等）、Cloudflare challenge、DataDome、Akamai、reCAPTCHA/hCaptcha 页面。
 * 说明：只做识别与提示，不做任何绕过/自动解题。
 */
'use strict';

/** 在页面内执行的检测函数（可被 page.evaluate 序列化） */
function detectInPage() {
  const CHALLENGE_IFRAME_RE = /captcha|challenge|px-cdn|px-captcha|datadome|arkoselabs|hcaptcha|recaptcha/i;
  const bodyText = (document.body && document.body.innerText) || '';
  const html = (document.documentElement && document.documentElement.outerHTML) || '';
  const title = document.title || '';
  const lower = (bodyText + '\n' + title).toLowerCase();

  const iframes = Array.from(document.querySelectorAll('iframe'))
    .map((f) => f.src || '')
    .filter((src) => src && CHALLENGE_IFRAME_RE.test(src));

  const errcode = (bodyText.match(/ERRCODE\s+([A-Z0-9]+)/) || [])[1] || null;
  const pxScript = Array.from(document.scripts)
    .map((s) => s.src || '')
    .find((src) => /px-cdn\.net|captcha\.px|perimeterx/i.test(src)) || null;

  const signals = [];
  if (/it needs a human touch/i.test(bodyText)) signals.push('human-touch-text');
  if (errcode) signals.push('errcode:' + errcode);
  if (document.querySelector('#px-captcha, [id*="px-captcha"], [class*="px-captcha"]')) signals.push('px-captcha-node');
  if (iframes.length) signals.push('challenge-iframe');
  if (/just a moment|checking your browser|verify you are human|verify you are a human/i.test(lower) && /cloudflare|cf-|challenge/i.test(html)) signals.push('cloudflare');
  if (/datadome|geo\.captcha-delivery\.com/i.test(html + iframes.join(' '))) signals.push('datadome');
  if (/captcha-delivery\.com/i.test(html)) signals.push('captcha-delivery');
  if (/access denied|请求被拒绝|访问被拒绝/i.test(title)) signals.push('access-denied-title');
  const hs = document.querySelector('input[name="h-captcha"], iframe[src*="hcaptcha"], iframe[src*="recaptcha"]');
  if (hs) signals.push('captcha-widget');

  if (!signals.length) return null;

  let vendor = 'unknown';
  const hay = (html.slice(0, 300000) + ' ' + iframes.join(' ')).toLowerCase();
  if (/px-cdn|perimeterx|px-captcha|pxcr|_pxhd/.test(hay) || /human touch/i.test(bodyText)) vendor = 'perimeterx';
  else if (/cloudflare|cf-challenge|cf_chl|just a moment/.test(hay)) vendor = 'cloudflare';
  else if (/datadome|captcha-delivery|cookie_agent/.test(hay)) vendor = 'datadome';
  else if (/hcaptcha/.test(hay)) vendor = 'hcaptcha';
  else if (/recaptcha|g-recaptcha/.test(hay)) vendor = 'recaptcha';
  else if (/arkoselabs|funcaptcha/.test(hay)) vendor = 'arkose';

  return {
    vendor,
    kind: vendor === 'perimeterx' ? 'human-touch' : 'challenge',
    errcode,
    signals: signals.slice(0, 10),
    title: title.slice(0, 120),
    hint: '页面被风控/人机验证拦截。请用 `browser login <url>` 打开可见 Chrome 人工完成验证（human-in-the-loop），不要 headless 反复重试，也不要自动解题。',
  };
}

/**
 * 检测当前页面是否是人机验证/风控挑战页。
 * @param {import('playwright-core').Page} page
 * @returns {Promise<null|{vendor:string,kind:string,errcode:string|null,signals:string[],title:string,hint:string}>}
 */
async function detectChallenge(page) {
  if (!page) return null;
  try {
    return await page.evaluate(detectInPage);
  } catch (_) {
    return null;
  }
}

/** 供测试使用（把检测函数拿到任意页面 evaluate） */
async function detectChallengeInPage(page) {
  if (!page) return null;
  try {
    return await page.evaluate(detectInPage);
  } catch (_) {
    return null;
  }
}

module.exports = { detectChallenge, detectChallengeInPage, detectInPage };
