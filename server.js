'use strict';

/**
 * 本地阅读器服务：静态资源 + 桌面/安卓同步 API。
 * 仅监听本机与局域网，不依赖任何外部网络服务。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = __dirname;
const READER_DIR = path.join(ROOT, 'reader');
const LIBRARY_DIR = path.join(ROOT, 'library');
const BOOKS_DIR = path.join(LIBRARY_DIR, 'books');
const STATE_FILE = path.join(LIBRARY_DIR, 'state.json');
const PORT = Number(process.env.READER_PORT || 8765);
const MAX_BODY = 300 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.epub': 'application/epub+zip',
  '.pdf': 'application/pdf'
};

function ensureDirs() {
  fs.mkdirSync(BOOKS_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      version: 1,
      settings: {},
      bookmarks: {},
      progress: {},
      history: [],
      booksMeta: {}
    }, null, 2), 'utf8');
  }
}

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function safeFileName(name) {
  return String(name || 'book').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 160);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return { version: 1, settings: {}, bookmarks: {}, progress: {}, booksMeta: {} };
  }
}

function writeState(data) {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

function listBooks() {
  const state = readState();
  const books = [];
  for (const entry of fs.readdirSync(BOOKS_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const id = path.parse(entry.name).name;
    const stat = fs.statSync(path.join(BOOKS_DIR, entry.name));
    const meta = state.booksMeta[id] || {};
    books.push({
      id,
      name: meta.name || entry.name,
      type: (meta.type || path.extname(entry.name).slice(1)).toLowerCase(),
      size: meta.size || stat.size,
      modified: Math.max(stat.mtimeMs, meta.addedAt || 0)
    });
  }
  return books.sort((a, b) => b.modified - a.modified);
}

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const item of ifaces[name] || []) {
      if (item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return out;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Book-Id,X-File-Name,X-File-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function json(res, code, obj) {
  cors(res);
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function readBody(req, callback) {
  let size = 0;
  const chunks = [];
  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_BODY) {
      callback(new Error('文件过大（上限 300MB）'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => callback(null, Buffer.concat(chunks)));
  req.on('error', err => callback(err));
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.resolve(READER_DIR, '.' + rel);
  if (!target.startsWith(READER_DIR)) return json(res, 403, { error: '禁止访问' });
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) return json(res, 404, { error: '文件不存在' });
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(target).pipe(res);
  });
}

function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  if (pathname === '/api/info' && method === 'GET') {
    return json(res, 200, { ok: true, device: 'desktop', version: 1, addresses: lanAddresses(), port: PORT });
  }
  if (pathname === '/api/library' && method === 'GET') {
    return json(res, 200, { ok: true, books: listBooks() });
  }
  if (pathname === '/api/state' && method === 'GET') {
    return json(res, 200, { ok: true, state: readState() });
  }
  if (pathname === '/api/state' && method === 'PUT') {
    readBody(req, (err, body) => {
      if (err) return json(res, 400, { error: err.message });
      try {
        const incoming = JSON.parse(body.toString('utf8'));
        const state = readState();
        for (const key of ['settings', 'bookmarks', 'progress', 'booksMeta']) {
          if (incoming[key] && typeof incoming[key] === 'object') state[key] = incoming[key];
        }
        writeState(state);
        json(res, 200, { ok: true });
      } catch (e) {
        json(res, 400, { error: '状态数据格式错误' });
      }
    });
    return;
  }
  if (pathname === '/api/book' && method === 'POST') {
    readBody(req, (err, body) => {
      if (err) return json(res, 400, { error: err.message });
      const id = safeId(req.headers['x-book-id']) || require('crypto').randomUUID();
      let rawName = req.headers['x-file-name'] || 'book.txt';
      try { rawName = decodeURIComponent(rawName); } catch (e) { /* 保留原值 */ }
      const name = safeFileName(rawName);
      const type = String(req.headers['x-file-type'] || path.extname(name).slice(1)).toLowerCase();
      const ext = ['.txt', '.epub', '.pdf', '.mobi', '.azw3', '.md', '.html', '.htm', '.docx'].includes('.' + type) ? '.' + type : '.txt';
      const target = path.join(BOOKS_DIR, id + ext);
      fs.writeFileSync(target, body);
      const state = readState();
      state.booksMeta[id] = { name, type: ext.slice(1), size: body.length, addedAt: Date.now() };
      writeState(state);
      json(res, 200, { ok: true, id, name, size: body.length });
    });
    return;
  }
  const bookMatch = pathname.match(/^\/api\/book\/([^/]+)$/);
  if (bookMatch) {
    const id = safeId(bookMatch[1]);
    if (method === 'GET') {
      const state = readState();
      const meta = state.booksMeta[id] || {};
      const found = fs.readdirSync(BOOKS_DIR).find(f => path.parse(f).name === id);
      if (!found) return json(res, 404, { error: '书籍不存在' });
      const file = path.join(BOOKS_DIR, found);
      const stat = fs.statSync(file);
      cors(res);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': 'attachment; filename="' + encodeURIComponent(meta.name || found) + '"'
      });
      fs.createReadStream(file).pipe(res);
      return;
    }
    if (method === 'DELETE') {
      const found = fs.readdirSync(BOOKS_DIR).find(f => path.parse(f).name === id);
      if (found) fs.unlinkSync(path.join(BOOKS_DIR, found));
      const state = readState();
      delete state.booksMeta[id];
      delete state.bookmarks[id];
      delete state.progress[id];
      writeState(state);
      return json(res, 200, { ok: true });
    }
  }
  json(res, 404, { error: '未知接口' });
}

function createServer() {
  ensureDirs();
  return http.createServer((req, res) => {
    if (req.method === 'OPTIONS') return json(res, 204, {});
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
    serveStatic(req, res, req.url);
  });
}

function startServer(port = PORT) {
  const server = createServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`阅读器已启动: http://127.0.0.1:${port}`);
    console.log('局域网同步地址: ' + (lanAddresses().join(', ') || '未检测到'));
  });
  return server;
}

module.exports = { startServer, createServer, PORT, lanAddresses };

if (require.main === module) startServer();
