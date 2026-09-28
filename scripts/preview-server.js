'use strict';

/**
 * 开发预览静态服务：node scripts/preview-server.js [port]
 * 路由：/ → src/renderer/index.html（相对资源同根）；/docs/... → 项目 docs/（线稿等文档）；
 *       /wireframes → 线稿 v2 约束清单。仅读静态文件，不触碰业务数据。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT = path.join(__dirname, '..');
const RENDERER = path.join(PROJECT, 'src', 'renderer');
const PORT = Number(process.argv[2]) || 8787;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  let rel;
  if (urlPath === '/') rel = 'index.html';
  else if (urlPath === '/wireframes') rel = 'docs/wireframes/v2/00-约束清单.html';
  else rel = urlPath.replace(/^\/+/, '');

  const filePath = rel.startsWith('docs/')
    ? path.join(PROJECT, rel)
    : path.join(RENDERER, rel);

  if (!filePath.startsWith(PROJECT)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`not found: ${rel}`);
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`preview: http://127.0.0.1:${PORT}/`));
