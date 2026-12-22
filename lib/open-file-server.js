/**
 * 本地文件打开服务（PersonalWorkspace 配套）
 *
 * 浏览器出于安全禁止 http 页面直接打开 file:// 本地文件，
 * 此服务提供两个受控接口：
 *   - GET  /api/health              -> 桥接健康状态（供启动脚本与排障探测）
 *   - POST /open { path }           -> 用系统默认程序打开该文件
 *   - POST /open-folder { path }    -> 用文件管理器打开本机目录（可位于 ROOT 之外）
 *   - POST /save { path, data(base64) } -> 把拖入的文件副本写入 ROOT/files
 *   - POST /fm/trash-list           -> 列出 files/.trash 回收站条目
 *   - POST /fm/trash-restore { name } -> 按原路径恢复回收站条目
 *   - POST /fm/trash-purge { name? | all? } -> 彻底删除单条或清空回收站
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
const PORT = parseInt(arg('--port', process.env.BRIDGE_PORT || '8081'), 10);
// 默认白名单根目录 = 本脚本所在目录的上级（即项目根目录），可克隆到任意位置
const ROOT = path.resolve(arg('--root', path.join(__dirname, '..')));
// 拖入文件副本的存放根目录：只允许写入这里，避免覆盖项目代码
const SAVE_ROOT = path.join(ROOT, 'files');
// 业务数据同步根目录：/save-data 专用，只允许写入 data/（含其项目镜像子目录）
const DATA_ROOT = path.join(ROOT, 'data');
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

// 原子写数据 JSON：先写同目录临时文件、备份上一版，最后 rename 覆盖目标，
// 避免写盘中断留下半截 JSON；备份 <name>.bak 由 .gitignore 忽略。
function atomicWriteJSON(target, buf) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, '.tmp-' + path.basename(target) + '.' + process.pid + '-' + Date.now());
  fs.writeFileSync(tmp, buf);
  try {
    if (fs.existsSync(target)) fs.copyFileSync(target, target + '.bak');
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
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

// 打开本地文件夹：用系统文件管理器（资源管理器）定位到指定目录
function openFolder(dirPath) {
  if (process.platform === 'win32') {
    // explorer.exe 接受绝对路径；detached + unref 避免阻塞并忽略其退出码
    const child = spawn('explorer.exe', [dirPath], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return;
  }
  if (process.platform === 'darwin') {
    spawn('open', [dirPath], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn('xdg-open', [dirPath], { detached: true, stdio: 'ignore' }).unref();
}

/* ============================================================
 * 文件管理（仅在 SAVE_ROOT = files/ 目录内）
 *   FM 接口让浏览器能浏览/新建/改名/移动/删除 files/ 下的文件，
 *   全部路径都经 fmResolve 校验：相对 files/ 解析，拒绝 . / .. 穿越与越界。
 *   删除采用软删除（移到 files/.trash/），避免不可逆丢失。
 * ============================================================ */
const FM_ROOT = SAVE_ROOT;
const TRASH_DIR = path.join(FM_ROOT, '.trash');
const TRASH_META = path.join(TRASH_DIR, '.meta.json');

// 回收站元数据：记录每个软删除条目的原始相对路径与删除时间，
// 以便恢复时回到原目录；对历史无元数据的条目按 <时间戳>_<原名> 兼容解析。
function loadTrashMeta() {
  try {
    const o = JSON.parse(fs.readFileSync(TRASH_META, 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch (e) { return {}; }
}
function saveTrashMeta(meta) {
  fs.mkdirSync(TRASH_DIR, { recursive: true });
  const tmp = TRASH_META + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, TRASH_META);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}
function originalNameOf(trashed) {
  const m = /^[0-9a-z]+_(.+)$/.exec(String(trashed || ''));
  return m ? m[1] : String(trashed || '');
}
function trashSafeTarget(name) {
  if (!validName(name)) return null;
  // 元数据文件不是回收站条目，禁止被恢复或彻底删除
  if (name === '.meta.json' || name.indexOf('.tmp-') === 0) return null;
  const abs = path.join(TRASH_DIR, name);
  if (!insideRoot(abs, TRASH_DIR) || abs === TRASH_DIR) return null;
  return abs;
}

function fmResolve(rel) {
  const clean = String(rel == null ? '' : rel).replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  if (parts.some(function (p) { return p === '.' || p === '..'; })) return null;
  const target = path.resolve(FM_ROOT, parts.join(path.sep));
  if (!insideRoot(target, FM_ROOT)) return null;
  return target;
}

function fmIsTrash(rel) {
  const parts = String(rel == null ? '' : rel).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[0] === '.trash';
}

function fmList(dirAbs) {
  const out = [];
  let ents;
  try { ents = fs.readdirSync(dirAbs, { withFileTypes: true }); }
  catch (e) { return null; }
  ents.forEach(function (e) {
    if (e.name === '.trash') return; // 回收站隐藏，不出现在普通浏览
    const full = path.join(dirAbs, e.name);
    let st;
    try { st = fs.statSync(full); } catch (err) { return; }
    out.push({
      name: e.name,
      type: e.isDirectory() ? 'dir' : 'file',
      size: e.isDirectory() ? 0 : st.size,
      mtime: st.mtime.toISOString(),
      ext: e.isDirectory() ? '' : path.extname(e.name).toLowerCase()
    });
  });
  out.sort(function (a, b) {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return out;
}

function validName(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s || s === '.' || s === '..' || s.length > 200) return false;
  return !/[\\/:*?"<>|]/.test(s);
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
    // 文件名可能含 & 等 cmd 元字符：显式给目标路径加引号并以 windowsVerbatimArguments
    // 原样传递，避免 cmd 把路径中的 & 解析为命令分隔符。
    const child = spawn('cmd.exe', ['/c', 'start', '""', '"' + filePath + '"'], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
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
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

  // 健康检查：无需 Origin 白名单，便于启动脚本 / curl 直接探测桥接可用性
  if (route === '/api/health' && req.method === 'GET') {
    let dirsOk = false;
    try { fs.accessSync(FM_ROOT); fs.accessSync(DATA_ROOT); dirsOk = true; } catch (e) {}
    return json(res, dirsOk ? 200 : 503, {
      ok: dirsOk,
      service: 'personal-workspace-bridge',
      port: PORT,
      pid: process.pid,
      uptime_sec: Math.round(process.uptime()),
      root: ROOT,
      files_dir: FM_ROOT,
      data_dir: DATA_ROOT,
      time: new Date().toISOString()
    });
  }

  const FM_ROUTES = ['/fm/list', '/fm/mkdir', '/fm/rename', '/fm/move', '/fm/delete',
    '/fm/trash-list', '/fm/trash-restore', '/fm/trash-purge'];
  const isFM = FM_ROUTES.indexOf(route) >= 0;
  if (req.method !== 'POST' || (route !== '/open' && route !== '/save' && route !== '/save-data' && route !== '/extract-text' && route !== '/open-folder' && !isFM)) {
    return json(res, 404, { ok: false, error: 'not found' });
  }

  // Origin 校验：必须有且属于白名单（本机工作台页面）
  if (!allowed) {
    return json(res, 403, { ok: false, error: 'forbidden origin' });
  }

  let raw = '';
  // /save 与 /save-data 需要承载 base64 文件体，放宽到 180MB（支持 120MB 原文件）；/open 仍保持 8KB
  const bodyLimit = (route === '/save' || route === '/save-data') ? 180 * 1024 * 1024 : 8192;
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
    // FM 的 list/mkdir 根目录时 path 允许为空；其余接口仍需非空路径
    if (!input && !isFM) return json(res, 400, { ok: false, error: 'empty path' });
    const clean = input.replace(/^["']|["']$/g, '');

    // 拖拽文件副本落盘：只允许写入 ROOT/files 内
    if (route === '/save') {
      const data = String(body.data || '');
      if (!/^[A-Za-z0-9+/=\r\n]+$/.test(data)) return json(res, 400, { ok: false, error: 'bad data' });
      let buf;
      try { buf = Buffer.from(data, 'base64'); }
      catch (e) { return json(res, 400, { ok: false, error: 'bad data' }); }
      if (!buf.length || buf.length > 120 * 1024 * 1024) return json(res, 413, { ok: false, error: 'file too large (max 120MB)' });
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

    /* ---------- 业务数据写盘：无 File System Access 授权时的自动落盘通道 ----------
     * 路径相对 DATA_ROOT(data/) 解析，仅允许 .json，严格限制在 data/ 内（含项目镜像子目录）。
     * body: { path, data }  或  { files: [{ path, data }, ...] }，data 为 base64。
     */
    if (route === '/save-data') {
      var items = Array.isArray(body.files) ? body.files : [{ path: clean, data: body.data }];
      if (!items.length || items.length > 200) return json(res, 400, { ok: false, error: 'bad files count' });
      var written = [];
      for (var si = 0; si < items.length; si++) {
        var it = items[si] || {};
        var rel = String(it.path || '').trim().replace(/^["']|["']$/g, '');
        if (!rel) return json(res, 400, { ok: false, error: 'empty path' });
        var b64 = String(it.data || '');
        if (!/^[A-Za-z0-9+/=\r\n]*$/.test(b64)) return json(res, 400, { ok: false, error: 'bad data' });
        var sbuf;
        try { sbuf = Buffer.from(b64, 'base64'); }
        catch (e) { return json(res, 400, { ok: false, error: 'bad data' }); }
        if (!sbuf.length) return json(res, 400, { ok: false, error: 'empty data' });
        if (sbuf.length > 50 * 1024 * 1024) return json(res, 413, { ok: false, error: 'file too large' });
        // 仅允许 .json，且相对 data/ 解析；绝对路径同样要落在 data/ 内
        var starget;
        try { starget = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(DATA_ROOT, rel); }
        catch (e) { return json(res, 400, { ok: false, error: 'bad path' }); }
        if (!insideRoot(starget, DATA_ROOT)) {
          return json(res, 403, { ok: false, error: 'path outside data directory', path: starget });
        }
        if (path.extname(starget).toLowerCase() !== '.json') {
          return json(res, 400, { ok: false, error: 'only .json allowed' });
        }
        try {
          fs.mkdirSync(path.dirname(starget), { recursive: true });
          atomicWriteJSON(starget, sbuf);
          written.push({ path: starget, bytes: sbuf.length });
        } catch (e) {
          return json(res, 500, { ok: false, error: 'save-data failed: ' + e.message });
        }
      }
      console.log('[save-data]', new Date().toISOString(), written.map(function (w) { return w.path; }).join(', '));
      return json(res, 200, { ok: true, files: written });
    }

    /* ---------- 文档正文抽取：供 AI 沉淀本地总结，路径相对 files/ ----------
     * body: { path, maxChars? } -> { ok, text, chars, ext, truncated, meta }
     */
    if (route === '/extract-text') {
      const abs = fmResolve(clean);
      if (abs === null) return json(res, 403, { ok: false, error: 'path outside files directory' });
      Promise.resolve().then(() => require('./extract-text').extractTextFromFile(abs, body.maxChars))
        .then(result => json(res, 200, Object.assign({ ok: true }, result)))
        .catch(e => {
          const code = e && e.code === 'ENOENT' ? 404 : (e && /不支持|超过/.test(e.message) ? 400 : 500);
          json(res, code, { ok: false, error: (e && e.message) || 'extract failed' });
        });
      return;
    }

    /* ---------- 文件管理接口（均在 files/ 内） ---------- */
    if (isFM) {
      // 列出目录
      if (route === '/fm/list') {
        const abs = fmResolve(clean);
        if (abs === null) return json(res, 403, { ok: false, error: 'path outside files directory' });
        let st;
        try { st = fs.statSync(abs); }
        catch (e) { return json(res, 404, { ok: false, error: 'folder not found', path: clean }); }
        if (!st.isDirectory()) return json(res, 400, { ok: false, error: 'not a directory' });
        const entries = fmList(abs);
        if (entries === null) return json(res, 500, { ok: false, error: 'read failed' });
        return json(res, 200, { ok: true, path: clean, entries: entries });
      }

      // 新建文件夹
      if (route === '/fm/mkdir') {
        const name = body.name;
        if (!validName(name)) return json(res, 400, { ok: false, error: 'invalid name' });
        const parent = fmResolve(clean);
        if (parent === null) return json(res, 403, { ok: false, error: 'path outside files directory' });
        if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) return json(res, 404, { ok: false, error: 'parent not found' });
        const dest = path.join(parent, String(name).trim());
        if (fs.existsSync(dest)) return json(res, 409, { ok: false, error: 'already exists' });
        try {
          fs.mkdirSync(dest);
          console.log('[fm/mkdir]', new Date().toISOString(), dest);
          return json(res, 200, { ok: true, path: path.relative(FM_ROOT, dest).split(path.sep).join('/') });
        } catch (e) { return json(res, 500, { ok: false, error: 'mkdir failed: ' + e.message }); }
      }

      // 重命名（文件或文件夹）：path=所在目录, from=原名, name=新名
      if (route === '/fm/rename') {
        const name = body.name;
        if (!validName(name)) return json(res, 400, { ok: false, error: 'invalid name' });
        if (!validName(body.from)) return json(res, 400, { ok: false, error: 'invalid from' });
        const parent = fmResolve(clean);
        if (parent === null || fmIsTrash(clean)) return json(res, 403, { ok: false, error: 'path outside files directory' });
        const src = path.join(parent, String(body.from).trim());
        if (!fs.existsSync(src)) return json(res, 404, { ok: false, error: 'not found' });
        const dest = path.join(parent, String(name).trim());
        if (path.resolve(dest).toLowerCase() === path.resolve(src).toLowerCase()) return json(res, 200, { ok: true, path: clean });
        if (fs.existsSync(dest)) return json(res, 409, { ok: false, error: 'target exists' });
        try {
          fs.renameSync(src, dest);
          console.log('[fm/rename]', new Date().toISOString(), src, '->', dest);
          return json(res, 200, { ok: true, path: path.relative(FM_ROOT, dest).split(path.sep).join('/') });
        } catch (e) { return json(res, 500, { ok: false, error: 'rename failed: ' + e.message }); }
      }

      // 移动（文件或文件夹）到目标目录
      if (route === '/fm/move') {
        const src = fmResolve(clean);
        const toDir = fmResolve(body.to);
        if (src === null || toDir === null || fmIsTrash(clean) || fmIsTrash(body.to)) return json(res, 403, { ok: false, error: 'path outside files directory' });
        if (!fs.existsSync(src)) return json(res, 404, { ok: false, error: 'source not found' });
        if (!fs.existsSync(toDir) || !fs.statSync(toDir).isDirectory()) return json(res, 404, { ok: false, error: 'target folder not found' });
        const dest = path.join(toDir, path.basename(src));
        if (path.resolve(dest).toLowerCase() === path.resolve(src).toLowerCase()) return json(res, 200, { ok: true, path: clean });
        // 禁止把文件夹移动进它自己内部
        if (fs.statSync(src).isDirectory() && insideRoot(dest, src)) return json(res, 400, { ok: false, error: 'cannot move into itself' });
        if (fs.existsSync(dest)) return json(res, 409, { ok: false, error: 'target exists' });
        try {
          fs.renameSync(src, dest);
          console.log('[fm/move]', new Date().toISOString(), src, '->', dest);
          return json(res, 200, { ok: true, path: path.relative(FM_ROOT, dest).split(path.sep).join('/') });
        } catch (e) { return json(res, 500, { ok: false, error: 'move failed: ' + e.message }); }
      }

      // 软删除：移到 files/.trash/，加时间戳避免同名冲突
      if (route === '/fm/delete') {
        const src = fmResolve(clean);
        if (src === null || fmIsTrash(clean)) return json(res, 403, { ok: false, error: 'path outside files directory' });
        if (!fs.existsSync(src)) return json(res, 404, { ok: false, error: 'not found' });
        try {
          fs.mkdirSync(TRASH_DIR, { recursive: true });
          const stamp = Date.now().toString(36) + '_';
          const dest = path.join(TRASH_DIR, stamp + path.basename(src));
          fs.renameSync(src, dest);
          const meta = loadTrashMeta();
          meta[path.basename(dest)] = {
            orig: path.relative(FM_ROOT, src).split(path.sep).join('/'),
            deleted_at: new Date().toISOString()
          };
          saveTrashMeta(meta);
          console.log('[fm/delete]', new Date().toISOString(), src, '-> trash');
          return json(res, 200, { ok: true, path: clean, trashed: path.basename(dest) });
        } catch (e) { return json(res, 500, { ok: false, error: 'delete failed: ' + e.message }); }
      }

      // 回收站列表：files/.trash/
      if (route === '/fm/trash-list') {
        let names;
        try {
          if (!fs.existsSync(TRASH_DIR)) return json(res, 200, { ok: true, entries: [] });
          names = fs.readdirSync(TRASH_DIR);
        } catch (e) { return json(res, 500, { ok: false, error: 'trash read failed: ' + e.message }); }
        const meta = loadTrashMeta();
        const entries = [];
        names.forEach(function (name) {
          if (name === '.meta.json' || name.indexOf('.tmp-') === 0) return;
          const full = path.join(TRASH_DIR, name);
          let st;
          try { st = fs.statSync(full); } catch (e) { return; }
          const info = meta[name] || {};
          const orig = typeof info.orig === 'string' ? info.orig : '';
          entries.push({
            name: name,
            orig_path: orig,
            orig_name: orig ? path.basename(orig.replace(/\\/g, '/')) : originalNameOf(name),
            deleted_at: info.deleted_at || st.mtime.toISOString(),
            type: st.isDirectory() ? 'dir' : 'file',
            size: st.isDirectory() ? 0 : st.size,
            mtime: st.mtime.toISOString()
          });
        });
        entries.sort(function (a, b) { return String(b.deleted_at).localeCompare(String(a.deleted_at)); });
        return json(res, 200, { ok: true, entries: entries });
      }

      // 从回收站恢复到原路径（重名自动加「_恢复」后缀，不覆盖现有文件）
      if (route === '/fm/trash-restore') {
        const name = String(body.name || '').trim();
        const src = trashSafeTarget(name);
        if (src === null) return json(res, 400, { ok: false, error: 'invalid name' });
        if (!fs.existsSync(src)) return json(res, 404, { ok: false, error: 'not found in trash' });
        const meta = loadTrashMeta();
        const info = meta[name] || {};
        let origRel = typeof info.orig === 'string' ? info.orig.replace(/\\/g, '/') : '';
        if (origRel) {
          const probe = fmResolve(origRel);
          if (probe === null || fmIsTrash(origRel) || !insideRoot(probe, FM_ROOT)) origRel = '';
        }
        if (!origRel) origRel = originalNameOf(name);
        const destNameBase = path.basename(origRel);
        if (!validName(destNameBase)) return json(res, 400, { ok: false, error: 'invalid original name' });
        let destDir = fmResolve(path.dirname(origRel));
        if (destDir === null || fmIsTrash(path.dirname(origRel)) || !insideRoot(destDir, FM_ROOT)) destDir = FM_ROOT;
        let destName = destNameBase;
        let dest = path.join(destDir, destName);
        if (fs.existsSync(dest)) {
          const m = /^(.*?)(\.[^.]*)?$/.exec(destNameBase);
          const stem = m[1], ext = m[2] || '';
          let n = 1;
          do { n++; destName = stem + '_恢复' + (n > 2 ? n - 1 : '') + ext; dest = path.join(destDir, destName); }
          while (fs.existsSync(dest));
        }
        try {
          fs.mkdirSync(destDir, { recursive: true });
          fs.renameSync(src, dest);
          delete meta[name];
          saveTrashMeta(meta);
          const rel = path.relative(FM_ROOT, dest).split(path.sep).join('/');
          console.log('[fm/trash-restore]', new Date().toISOString(), name, '->', rel);
          return json(res, 200, { ok: true, path: rel });
        } catch (e) { return json(res, 500, { ok: false, error: 'restore failed: ' + e.message }); }
      }

      // 彻底删除：单条 { name } 或全部 { all: true }；严格限定 files/.trash/ 内
      if (route === '/fm/trash-purge') {
        const meta = loadTrashMeta();
        let targets;
        if (body.all === true) {
          let names;
          try {
            if (!fs.existsSync(TRASH_DIR)) return json(res, 200, { ok: true, purged: [] });
            names = fs.readdirSync(TRASH_DIR);
          } catch (e) { return json(res, 500, { ok: false, error: 'trash read failed: ' + e.message }); }
          targets = names.filter(function (n) { return n !== '.meta.json' && n.indexOf('.tmp-') !== 0 && validName(n); });
        } else {
          const name = String(body.name || '').trim();
          const abs = trashSafeTarget(name);
          if (abs === null) return json(res, 400, { ok: false, error: 'invalid name' });
          if (!fs.existsSync(abs)) return json(res, 404, { ok: false, error: 'not found in trash' });
          targets = [name];
        }
        try {
          targets.forEach(function (n) {
            const abs = path.join(TRASH_DIR, n);
            if (!insideRoot(abs, TRASH_DIR) || abs === TRASH_DIR) return;
            fs.rmSync(abs, { recursive: true, force: true });
            delete meta[n];
          });
          saveTrashMeta(meta);
          console.log('[fm/trash-purge]', new Date().toISOString(), body.all === true ? 'ALL' : targets.join(', '));
          return json(res, 200, { ok: true, purged: targets });
        } catch (e) { return json(res, 500, { ok: false, error: 'purge failed: ' + e.message }); }
      }

      return json(res, 404, { ok: false, error: 'not found' });
    }

    // 打开本地文件夹（项目"本地路径"）：可位于工作台根目录之外，
    // 但仍受 Origin 白名单保护；仅允许已存在的目录。
    if (route === '/open-folder') {
      let folder;
      try { folder = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(ROOT, clean); }
      catch (e) { return json(res, 400, { ok: false, error: 'bad path' }); }
      let dst;
      try { dst = fs.statSync(folder); }
      catch (e) { return json(res, 404, { ok: false, error: 'folder not found', path: folder }); }
      if (!dst.isDirectory()) return json(res, 400, { ok: false, error: 'not a directory', path: folder });
      try {
        openFolder(folder);
        console.log('[open-folder]', new Date().toISOString(), folder);
        return json(res, 200, { ok: true, path: folder });
      } catch (e) {
        return json(res, 500, { ok: false, error: 'open failed: ' + e.message });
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

let listenRetries = 0;
function startListen() {
  server.listen(PORT, '127.0.0.1', () => {
    console.log('open-file-server listening on http://127.0.0.1:' + PORT);
    console.log('whitelist root:', ROOT);
    console.log('allowed origins:', [...ALLOWED_ORIGINS].join(', '));
  });
}
// 端口被占用时不要崩溃退出（父进程守护会重启会造成抢端口死循环），
// 而是等待端口释放后重试，最多重试 20 次（约 10 秒）。
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && listenRetries < 20) {
    listenRetries++;
    console.log('open-file-server: 端口 ' + PORT + ' 被占用，' + (listenRetries * 500) + 'ms 后重试 (' + listenRetries + '/20)');
    setTimeout(() => { try { server.close(); } catch (e) {} startListen(); }, 500);
  } else {
    console.error('open-file-server 启动失败:', err.message);
    process.exit(1);
  }
});
startListen();
