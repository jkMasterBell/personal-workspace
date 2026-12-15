/**
 * 本地文件打开服务（PersonalWorkspace 配套）
 *
 * 浏览器出于安全禁止 http 页面直接打开 file:// 本地文件，
 * 此服务提供两个受控接口：
 *   - POST /open { path }           -> 用系统默认程序打开该文件
 *   - POST /save { path, data(base64) } -> 把拖入的文件副本写入 ROOT/files
 *
 * 安全约束：
 *  1. 仅监听 127.0.0.1，不对外暴露；
 *  2. 仅接受来自本机 8080（工作台）页面的请求（Origin 校验）；
 *  3. 路径必须在白名单根目录（默认本脚本所在项目的根目录）内，拒绝 .. 穿越；
 *  4. /save 只能写入 ROOT/files，避免覆盖项目代码；/open 仅打开已存在的普通文件，拒绝目录。
 *
 * 启动：node lib/open-file-server.js [--port 8081] [--root <项目根目录>]
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const PORT = parseInt(arg('--port', '8081'), 10);
// 默认白名单根目录 = 本脚本所在目录的上级（即项目根目录），可克隆到任意位置
const ROOT = path.resolve(arg('--root', path.join(__dirname, '..')));
// 拖入文件副本的存放根目录：只允许写入这里，避免覆盖项目代码
const SAVE_ROOT = path.join(ROOT, 'files');
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:8080',
  'http://localhost:8080',
  'http://127.0.0.1:' + PORT,
  'http://localhost:' + PORT,
]);

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// 判断 target 是否位于 root 之内（大小写不敏感，Windows 语义）
function insideRoot(target, root) {
  const t = path.resolve(target).toLowerCase();
  const r = root.toLowerCase();
  return t === r || t.startsWith(r + path.sep);
}

// 文本类扩展名：用 notepad++ 打开，并在单实例模式下主动把窗口激活到前台
const TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.log', '.json', '.js', '.ts', '.css', '.html', '.htm', '.csv', '.xml', '.yml', '.yaml', '.ini', '.cfg', '.conf', '.sql', '.py']);
const FOCUS_PS = path.join(__dirname, 'focus-notepad.ps1');

function findNotepadPP() {
  const candidates = [
    'E:\\Notepad++\\notepad++.exe',
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Notepad++', 'notepad++.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Notepad++', 'notepad++.exe'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (e) {}
  }
  return null;
}

// WPS 文档：扩展名 -> 对应程序 + 进程名（用于激活窗口）
const WPS_EXTS = {
  '.doc': 'wps', '.docx': 'wps', '.wps': 'wps', '.rtf': 'wps',
  '.xls': 'et', '.xlsx': 'et', '.et': 'et', '.csvw': 'et',
  '.ppt': 'wpp', '.pptx': 'wpp', '.dps': 'wpp',
  '.pdf': 'wpspdf',
};
let _wpsDir = null;
function findWpsExe(prog) {
  if (!_wpsDir) {
    const candidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WPS Office'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WPS Office'),
      path.join(process.env.LOCALAPPDATA || (process.env.USERPROFILE + '\\AppData\\Local'), 'Kingsoft', 'WPS Office'),
      'E:\\WPS Office', 'C:\\WPS Office',
    ];
    for (const base of candidates) {
      try {
        if (!fs.existsSync(base)) continue;
        // 找到 office6 目录（版本子目录下）
        const stack = [base]; let found = null;
        while (stack.length && !found) {
          const d = stack.pop();
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (!e.isDirectory()) continue;
            const full = path.join(d, e.name);
            if (e.name.toLowerCase() === 'office6') { found = full; break; }
            stack.push(full);
          }
        }
        if (found) { _wpsDir = found; break; }
      } catch (e) {}
    }
  }
  if (!_wpsDir) return null;
  const exe = path.join(_wpsDir, prog + '.exe');
  try { return fs.existsSync(exe) ? exe : null; } catch (e) { return null; }
}

// 单实例程序：新文件在已有窗口打开，但窗口可能最小化/后台。启动后延时激活窗口到前台。
function focusWindow(procNames) {
  const child = spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', FOCUS_PS, '-ProcNames'].concat(procNames),
    { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function openWithSystem(filePath) {
  if (process.platform === 'win32') {
    const ext = path.extname(filePath).toLowerCase();
    const npp = findNotepadPP();
    if (npp && TEXT_EXTS.has(ext)) {
      // 用 notepad++ 打开文件（单实例默认行为）
      const child = spawn(npp, [filePath], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      setTimeout(() => focusWindow(['notepad++']), 400);
      return;
    }
    // WPS 文档：按类型调 wps/et/wpp/wpspdf，激活窗口
    const wpsProg = WPS_EXTS[ext];
    if (wpsProg) {
      const exe = findWpsExe(wpsProg);
      if (exe) {
        const child = spawn(exe, [filePath], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        setTimeout(() => focusWindow(['wps', 'et', 'wpp', 'wpspdf']), 700);
        return;
      }
    }
    // 其他类型用系统关联程序（不加 windowsHide，确保窗口可见）
    const child = spawn('cmd.exe', ['/c', 'start', '""', filePath], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return;
  }
  if (process.platform === 'darwin') {
    spawn('open', [filePath], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn('xdg-open', [filePath], { detached: true, stdio: 'ignore' }).unref();
}

const server = http.createServer((req, res) => {
  // 预检：Origin 必须在白名单内才回显（与正式请求同规则），避免 localhost/127.0.0.1 混用被拦
  if (req.method === 'OPTIONS') {
    const reqOrigin = req.headers.origin || '';
    const preflightAllowed = ALLOWED_ORIGINS.has(reqOrigin);
    const h = {
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
      'Vary': 'Origin',
    };
    if (preflightAllowed) h['Access-Control-Allow-Origin'] = reqOrigin;
    res.writeHead(204, h);
    return res.end();
  }

  // CORS：仅回显白名单内的 Origin
  const origin = req.headers.origin || '';
  const allowed = ALLOWED_ORIGINS.has(origin);
  if (allowed) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');

  const route = req.url.split('?')[0];
  if (req.method !== 'POST' || (route !== '/open' && route !== '/save')) {
    return json(res, 404, { ok: false, error: 'not found' });
  }

  // Origin 校验：必须有且属于白名单（本机工作台页面）
  if (!allowed) {
    return json(res, 403, { ok: false, error: 'forbidden origin' });
  }

  let raw = '';
  // /save 需要承载 base64 文件体，单独放宽到 80MB；/open 仍保持 8KB
  const bodyLimit = route === '/save' ? 80 * 1024 * 1024 : 8192;
  let tooLarge = false;
  req.on('data', (c) => {
    if (tooLarge) return;
    if (raw.length + c.length > bodyLimit) { tooLarge = true; return; }
    raw += c;
  });
  req.on('end', () => {
    if (tooLarge) return json(res, 413, { ok: false, error: 'request too large' });
    let body;
    try { body = JSON.parse(raw || '{}'); }
    catch (e) { return json(res, 400, { ok: false, error: 'bad json' }); }

    const input = String(body.path || '').trim();
    if (!input) return json(res, 400, { ok: false, error: 'empty path' });
    const clean = input.replace(/^["']|["']$/g, '');

    // 拖拽文件副本落盘：只允许写入 ROOT/files 内
    if (route === '/save') {
      const data = String(body.data || '');
      if (!/^[A-Za-z0-9+/=\r\n]+$/.test(data)) return json(res, 400, { ok: false, error: 'bad data' });
      let buf;
      try { buf = Buffer.from(data, 'base64'); }
      catch (e) { return json(res, 400, { ok: false, error: 'bad data' }); }
      if (!buf.length || buf.length > 50 * 1024 * 1024) return json(res, 413, { ok: false, error: 'file too large' });
      let saveTarget;
      try { saveTarget = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(SAVE_ROOT, clean); }
      catch (e) { return json(res, 400, { ok: false, error: 'bad path' }); }
      if (!insideRoot(saveTarget, SAVE_ROOT)) {
        return json(res, 403, { ok: false, error: 'path outside files directory', path: saveTarget });
      }
      try {
        fs.mkdirSync(path.dirname(saveTarget), { recursive: true });
        fs.writeFileSync(saveTarget, buf);
        console.log('[save]', new Date().toISOString(), saveTarget, buf.length);
        return json(res, 200, { ok: true, path: saveTarget });
      } catch (e) {
        return json(res, 500, { ok: false, error: 'save failed: ' + e.message });
      }
    }

    // 路径校验：相对路径按项目根目录解析（拖入文件只保存了相对名）
    let target;
    try { target = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(ROOT, clean); }
    catch (e) { return json(res, 400, { ok: false, error: 'bad path' }); }
    if (!insideRoot(target, ROOT)) {
      return json(res, 403, { ok: false, error: 'path outside workspace', path: target });
    }

    let st;
    try { st = fs.statSync(target); }
    catch (e) { return json(res, 404, { ok: false, error: 'file not found', path: target }); }
    if (!st.isFile()) return json(res, 400, { ok: false, error: 'not a file', path: target });

    try {
      openWithSystem(target);
      console.log('[open]', new Date().toISOString(), target);
      return json(res, 200, { ok: true, path: target });
    } catch (e) {
      return json(res, 500, { ok: false, error: 'open failed: ' + e.message });
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('open-file-server listening on http://127.0.0.1:' + PORT);
  console.log('whitelist root:', ROOT);
  console.log('allowed origins:', [...ALLOWED_ORIGINS].join(', '));
});
