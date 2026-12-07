/**
 * tests/fixtures/serve.js —— 本地测试页服务器（Lead 提供，verifier 可扩展）
 *
 * 用法：
 *   node tests/fixtures/serve.js [port]          # 默认 8877，端口 0 = 随机
 *   const { start } = require('./serve'); const s = await start(0);
 *
 * 端点：
 *   /                 → 测试页索引
 *   /form.html        → 表单（输入/下拉/复选/文件上传）
 *   /list.html        → 长导航 + 列表（快照裁剪测试）
 *   /cookie-login.html→ 登录态持久测试页（cookie 由服务器 Set-Cookie 下发）
 *   /upload.html      → 文件上传测试页
 *   /api/me           → {loggedIn,user}
 *   POST /api/login   → Set-Cookie session=...; HttpOnly
 *   POST /api/logout  → 清 cookie
 *   POST /api/upload  → 记录最近上传（filename/bytes），返回 JSON
 *   GET  /api/upload  → 最近上传记录
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

let lastUpload = null;
const uploads = [];

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, code, obj, headers) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(headers || {}) });
  res.end(body);
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  const cookies = parseCookies(req);

  if (p === '/api/me') {
    const user = cookies.session ? 'demo-user' : null;
    return json(res, 200, { loggedIn: Boolean(user), user, cookies });
  }
  if (p === '/api/login' && req.method === 'POST') {
    return json(res, 200, { ok: true, user: 'demo-user' }, {
      'set-cookie': 'session=demo-session-token; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax',
    });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    return json(res, 200, { ok: true }, { 'set-cookie': 'session=; HttpOnly; Path=/; Max-Age=0' });
  }
  if (p === '/api/upload' && req.method === 'POST') {
    const body = await readBody(req);
    const ct = req.headers['content-type'] || '';
    let names = [];
    // 极简 multipart 解析：只为拿到 filename，够测试用
    const m = ct.match(/boundary=(.+)$/);
    if (m) {
      const boundary = '--' + m[1];
      for (const part of body.toString('latin1').split(boundary)) {
        const fm = part.match(/filename="([^"]*)"/);
        if (fm) names.push(fm[1]);
      }
    }
    lastUpload = { bytes: body.length, names, contentType: ct, at: new Date().toISOString() };
    uploads.push(lastUpload);
    return json(res, 200, { ok: true, ...lastUpload });
  }
  if (p === '/api/upload' && req.method === 'GET') {
    return json(res, 200, { ok: true, last: lastUpload, count: uploads.length });
  }
  if (p === '/' || p === '') {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.html') || f === 'serve.js');
    const links = files.map((f) => `<li><a href="/${f}">${f}</a></li>`).join('\n');
    res.writeHead(200, { 'content-type': MIME['.html'] });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Semantic Browser fixtures</title></head>
<body><h1>Semantic Browser fixtures</h1><ul>${links}</ul></body></html>`);
  }

  // 静态文件
  const safe = path.normalize(p).replace(/^([.]{2}[/\\])+/, '');
  const file = path.join(DIR, safe);
  if (!file.startsWith(DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
}

function start(port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handler(req, res).catch((err) => {
        try { json(res, 500, { ok: false, error: err.message }); } catch (_) { /* ignore */ }
      });
    });
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: `http://${host}:${addr.port}`,
        lastUpload: () => lastUpload,
        uploads: () => uploads.slice(),
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

if (require.main === module) {
  const port = parseInt(process.argv[2] || process.env.PORT || '8877', 10);
  start(port).then((s) => {
    console.log(`[fixtures] ${s.url}`);
    const stop = () => s.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { start };
