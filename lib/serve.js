/**
 * 一键启动器：同一进程内启动 8080 静态站点 + 8081 本地文件桥接。
 * 用法：npm start  （可选环境变量 PORT / BRIDGE_PORT 改端口）
 * 仅监听 127.0.0.1，不对外暴露。
 *
 * 说明：桥接服务以前用子进程 spawn，但父进程以 -WindowStyle Hidden 启动时，
 * 被强杀后的子进程无法可靠重启（Windows 隐藏进程 spawn 的已知怪异行为）。
 * 改为同进程加载桥接模块后，两个服务同生共死，重启脚本即可完整恢复。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '8080', 10);
const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT || '8081', 10);
// 静态站只允许本机工作台页面跨端口读取；无 Origin 的本机脚本（curl / 启动探测）放行
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:' + PORT, 'http://localhost:' + PORT,
  'http://127.0.0.1:' + BRIDGE_PORT, 'http://localhost:' + BRIDGE_PORT
]);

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
    // 健康检查：与 8081 桥接同口径，附带桥接在线探测，便于启动脚本 / curl 一次排障
    if (urlPath === '/api/health' && req.method === 'GET') {
      const healthOrigin = req.headers.origin;
      if (healthOrigin && !ALLOWED_ORIGINS.has(healthOrigin)) {
        res.writeHead(403); return res.end('Forbidden origin');
      }
      let staticOk = false;
      try { fs.accessSync(path.join(ROOT, 'index.html')); staticOk = true; } catch (e) {}
      portHasListener(BRIDGE_PORT).then((bridgeOk) => {
        const body = Buffer.from(JSON.stringify({
          ok: staticOk,
          service: 'personal-workspace-static',
          port: PORT,
          pid: process.pid,
          uptime_sec: Math.round(process.uptime()),
          root: ROOT,
          bridge_port: BRIDGE_PORT,
          bridge_ok: bridgeOk,
          time: new Date().toISOString()
        }));
        res.writeHead(staticOk ? 200 : 503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store'
        });
        res.end(body);
      });
      return;
    }
    const rel = path.normalize(urlPath).replace(/^([/\\])+/, '');
    const lowRel = rel.toLowerCase().replace(/\\/g, '/');
    // 敏感文件（Git 元数据、本地手册、本地环境变量）一律不对外提供
    if (lowRel === '.git' || lowRel.startsWith('.git/') || lowRel === '用户手册.md' || lowRel.startsWith('.env')) {
      res.writeHead(403); return res.end('Forbidden');
    }
    // 带 Origin 的请求必须来自本机工作台端口；浏览器跨站 fetch 会被拦，本机脚本无 Origin 放行
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      res.writeHead(403); return res.end('Forbidden origin');
    }
    const filePath = path.resolve(ROOT, rel);
    // 与桥接 insideRoot 同口径：大小写不敏感且要求尾分隔符，
    // 防止 /../PersonalWorkspace2/... 这类同级前缀目录绕过。
    const lowTarget = filePath.toLowerCase();
    const lowRoot = ROOT.toLowerCase();
    if (lowTarget !== lowRoot && !lowTarget.startsWith(lowRoot + path.sep)) {
      res.writeHead(403); return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  });
  server.listen(PORT, '127.0.0.1', () => console.log(`[工作台] 静态站点: http://127.0.0.1:${PORT}/`));
  return server;
}

// 用真实连接探测端口是否有服务监听（TIME_WAIT 不会误判为占用）
function portHasListener(port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    socket.connect(port, '127.0.0.1');
  });
}

(async () => {
  if (await portHasListener(PORT)) {
    console.log(`[工作台] 端口 ${PORT} 已有服务监听，跳过静态服务（复用现有）。`);
  } else {
    serveStatic();
  }
  if (await portHasListener(BRIDGE_PORT)) {
    console.log(`[工作台] 端口 ${BRIDGE_PORT} 已有服务监听，跳过文件桥接（复用现有，同进程无法重复监听）。`);
  } else {
    // 同进程加载桥接服务：它会读取 BRIDGE_PORT 环境变量并自行 listen
    require('./open-file-server.js');
  }
  console.log('[工作台] 已启动。按 Ctrl+C 停止。');
})();
