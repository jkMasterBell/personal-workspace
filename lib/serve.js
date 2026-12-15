/**
 * 一键启动器：同时拉起 8080 静态站点 + 8081 本地文件打开桥接。
 * 用法：npm start  （可选环境变量 PORT / BRIDGE_PORT 改端口）
 * 仅监听 127.0.0.1，不对外暴露。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '8080', 10);
const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT || '8081', 10);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.md': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function serveStatic() {
  const server = http.createServer((req, res) => {
    let urlPath;
    try { urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); }
    catch (e) { res.writeHead(400); return res.end('Bad request'); }
    if (urlPath === '/') urlPath = '/index.html';
    const filePath = path.join(ROOT, path.normalize(urlPath).replace(/^([/\\])+/, ''));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  });
  server.listen(PORT, '127.0.0.1', () => console.log(`[工作台] 静态站点: http://127.0.0.1:${PORT}/`));
  return server;
}

function serveBridge() {
  const child = spawn(process.execPath, [path.join(__dirname, 'open-file-server.js'), '--port', String(BRIDGE_PORT), '--root', ROOT], { stdio: 'inherit' });
  child.on('exit', (code) => console.log(`[工作台] 文件桥接服务退出，code=${code}`));
  return child;
}

function portInUse(port) {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.once('error', () => resolve(true));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(false)));
  });
}

(async () => {
  if (await portInUse(PORT)) {
    console.log(`[工作台] 端口 ${PORT} 已被占用，跳过静态服务（复用现有）。`);
  } else {
    serveStatic();
  }
  if (await portInUse(BRIDGE_PORT)) {
    console.log(`[工作台] 端口 ${BRIDGE_PORT} 已被占用，跳过文件桥接（复用现有）。`);
  } else {
    serveBridge();
  }
  console.log('[工作台] 已启动。按 Ctrl+C 停止。');
})();
