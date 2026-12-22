/* ============================================================
 * PwSync — 个人工作台 E 盘自动同步共享层
 *
 * 五个业务模块（任务 / 日程 / 笔记 / 项目 / 知识库）共用同一套实现：
 *   - IndexedDB 持久化目录句柄（pw_workspace_sync / handles / workspace_dir）
 *   - 权限查询与续期（queryPermission / requestPermission）
 *   - 拉取磁盘并按 updated_at 判定冲突（整文件 last-write-wins）
 *   - 写盘（createWritable）
 *   - syncSeq 竞态保护（只让最后一次写入更新状态栏）
 *
 * 用法（在模块作用域内）：
 *   const sync = PwSync.create({
 *     storageKey: 'pw_tasks_v1',        // localStorage 业务键
 *     dataFile:   'tasks.json',         // 业务目录下的文件名（目录名取设置中心「项目存储路径」末段，默认 data）
 *     schema:     SCHEMA,
 *     getRecords: () => records,
 *     applyDisk:  rows => { records = rows; },
 *     reload:     () => { rebuildIndex(); render(); },
 *     setSync:    setSync,
 *     toast:      toast,
 *     nowISO:     nowISO
 *   });
 *   sync.init();   // 授权统一在设置中心完成（PwSync.authorizeWorkspace）
 *
 * 写盘路径（persist 内）：
 *   if (sync.hasHandle()) {
 *     const my = sync.bumpSeq();
 *     try {
 *       await sync.write();
 *       if (my === sync.seq()) setSync(true, '已自动同步到E盘 · ' + sync.stamp());
 *     } catch (e) { ... }
 *   }
 * ============================================================ */
(function () {
  'use strict';

  var SYNC_DB = 'pw_workspace_sync',
      SYNC_STORE = 'handles',
      SYNC_KEY = 'workspace_dir';

  function idbOpen() {
    return new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) { reject(new Error('浏览器不支持IndexedDB')); return; }
      var req = indexedDB.open(SYNC_DB, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(SYNC_STORE)) db.createObjectStore(SYNC_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('IndexedDB打开失败')); };
    });
  }

  async function idbGetHandle() {
    try {
      var db = await idbOpen();
      var val = await new Promise(function (res, rej) {
        var tx = db.transaction(SYNC_STORE, 'readonly');
        var r = tx.objectStore(SYNC_STORE).get(SYNC_KEY);
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { rej(r.error); };
      });
      db.close();
      return val || null;
    } catch (e) { return null; }
  }

  async function idbSaveHandle(h) {
    try {
      var db = await idbOpen();
      await new Promise(function (res, rej) {
        var tx = db.transaction(SYNC_STORE, 'readwrite');
        tx.objectStore(SYNC_STORE).put(h, SYNC_KEY);
        tx.oncomplete = res;
        tx.onerror = function () { rej(tx.error); };
      });
      db.close();
      return true;
    } catch (e) { return false; }
  }

  function permOf(h) {
    if (!h || !h.queryPermission) return Promise.resolve('unknown');
    try { return h.queryPermission({ mode: 'readwrite' }); }
    catch (e) { return Promise.resolve('unknown'); }
  }

  /* ============================================================
   * 项目镜像目录：全局 JSON 继续作为运行时数据源，另按项目拆出便于检索的目录。
   * 目录只新增/覆盖，不删除旧目录；项目改名时优先复用 _index.json 里的目录名。
   * ============================================================ */
  var mirrorChain = Promise.resolve(), mirrorBootstrapped = false;

  function readStore(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return [];
      var obj = JSON.parse(raw);
      return obj && Array.isArray(obj.records) ? obj.records : [];
    } catch (e) { return []; }
  }

  /* ---- 增量合并：pull 不再整文件覆盖，而是按记录 id 合并两端 ----
   * 规则：
   *   1) 磁盘独有记录 → 无条件并入本地（外部写入磁盘的新记录必须能被浏览器看到）
   *   2) 本地独有记录 → 保留（权限过期期间的新录入不丢）
   *   3) 同一 id → 取记录 updated_at 较新者；都没有时间戳时，磁盘文件更新才用磁盘
   * 注意：不以「文件级时间戳」推断删除。当前没有墓碑(tombstone)机制，
   * 若用 localT>diskT 把磁盘独有记录判为删除，会误伤所有外部写入磁盘的新记录
   * （典型症状：外部写好 test 项目，浏览器刷新后始终看不到）。真正的删除同步
   * 需要记录级 deleted 标记，后续再做；当前磁盘独有即视为需并入。
   * 合并结果由调用方写回 localStorage 与磁盘，保证幂等。
   */
  function recTime(r) {
    return String((r && (r.updated_at || r.created_at)) || '');
  }
  /* ---- 清空世代（墓碑）：一次「清空全部」后写入 epoch，早于它的记录一律视为已删除。
   * 解决增量合并不识别删除的问题：旧标签页内存 / 本地缓存里的记录即使被 merge，
   * 也会在加载、合并、写盘三条路径被过滤，无法复活到磁盘。存 localStorage 供同源标签页共享。 */
  var WIPE_KEY = 'pw_wipe_epoch';
  function wipeEpoch() {
    try { return localStorage.getItem(WIPE_KEY) || ''; } catch (e) { return ''; }
  }
  function setWipeEpoch(iso) {
    try { localStorage.setItem(WIPE_KEY, iso); } catch (e) {}
  }
  function notWiped(r) {
    var ep = wipeEpoch();
    if (!ep) return true;              // 从未清空过：不过滤
    var t = recTime(r);
    return !t || t >= ep;              // 无时间戳记录保留；早于 epoch 的视为已删除
  }
  function wipeFilter(rows) {
    return (rows || []).filter(notWiped);
  }
  function recKey(r, i) {
    var id = r && r.id != null ? String(r.id) : '';
    return id || ('__no_id_' + i);
  }
  function mergeRecords(local, disk, localT, diskT) {
    local = wipeFilter(local);
    disk = wipeFilter(disk);
    var slots = {}, order = [];
    function put(r, fromDisk, idx) {
      var k = recKey(r, idx), slot = slots[k], t = recTime(r), take = false;
      if (!slot) {
        slots[k] = { rec: r, t: t };
        order.push(k);
        return;
      }
      if (t > slot.t) take = true;
      else if (t === slot.t && !t && fromDisk && diskT > localT) take = true;
      if (take) slot.rec = r;
    }
    (local || []).forEach(function (r, i) { put(r, false, i); });
    // 磁盘独有记录无条件并入，不再用文件时间戳推断「已删除」。
    (disk || []).forEach(function (r, i) { put(r, true, i); });
    return order.map(function (k) { return slots[k].rec; });
  }

  function projectRegistry() {
    return readStore('pw_projects_v1').map(function (p) {
      return { id: String(p.id || ''), name: String(p.name || p.id || '未命名项目'), raw: p };
    }).filter(function (p) { return !!p.id; });
  }

  function resolveProjectValue(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return { key: '__unassigned__', id: '', name: '未归属', canonical: '', legacy: false };
    var ps = projectRegistry(), p = null, i;
    for (i = 0; i < ps.length; i++) { if (ps[i].id === s) { p = ps[i]; break; } }
    for (i = 0; i < ps.length && !p; i++) { if (ps[i].name === s) { p = ps[i]; break; } }
    for (i = 0; i < ps.length && !p; i++) {
      if (String(ps[i].name).toLowerCase() === s.toLowerCase()) { p = ps[i]; break; }
    }
    if (p) return { key: 'project:' + p.id, id: p.id, name: p.name, canonical: p.id, legacy: false };
    return { key: 'legacy:' + s, id: '', name: s, canonical: s, legacy: true };
  }

  function canonicalProjectValue(raw) { return resolveProjectValue(raw).canonical; }
  function projectLabel(raw) { return resolveProjectValue(raw).name; }

  function projectDir(id) {
    try {
      var raw = localStorage.getItem('pw_project_mirror_v1');
      var o = raw ? JSON.parse(raw) : null;
      var hit = o && Array.isArray(o.projects) && o.projects.filter(function (x) { return x && x.id === id; })[0];
      if (hit && hit.dir) return hit.dir;
    } catch (e) {}
    // 兜底也按项目 ID 命名：真实项目目录与名称无关，改名不影响路径。
    return mirrorDirName({ id: id, name: '' }, 'project:' + id);
  }

  function projectOptions(records) {
    var out = [], seen = {};
    function add(value, label) {
      var k = '|' + String(value);
      if (!value || seen[k]) return;
      seen[k] = 1;
      out.push({ value: String(value), label: String(label || value) });
    }
    projectRegistry().forEach(function (p) { add(p.id, p.name); });
    (records || []).forEach(function (r) {
      var info = resolveProjectValue(r && r.project);
      add(info.canonical, info.name);
    });
    return out;
  }

  function safeSlug(s, fallback) {
    var v = String(s == null ? '' : s)
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 48);
    return v || (fallback || 'item');
  }

  function hash8(s) {
    var h = 2166136261, str = String(s || '');
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }

  /**
   * 项目镜像目录名规则：
   *  - 真实项目（有 id，key=project:<id>）：只用项目 ID 生成，与项目名无关。
   *    这样新建项目按 ID 落盘，改名也不会产生重复目录。
   *  - 历史自由输入值（legacy:<name>，无 id）：没有稳定 ID，只能沿用名称 slug。
   *  - 未归属：固定前缀。
   */
  function mirrorDirName(g, key) {
    if (key === '__unassigned__') return '_未归属__' + hash8('__unassigned__');
    if (g && g.id && String(key).indexOf('project:') === 0) {
      return safeSlug(g.id, 'project') + '__' + hash8('project:' + g.id);
    }
    return safeSlug((g && g.name) || 'item', 'item') + '__' + hash8(key);
  }

  async function readJSONFile(dir, file) {
    try {
      var fh = await dir.getFileHandle(file);
      return JSON.parse(await (await fh.getFile()).text());
    } catch (e) { return null; }
  }

  async function writeJSONFile(dir, file, obj) {
    var fh = await dir.getFileHandle(file, { create: true });
    var w = await fh.createWritable();
    await w.write(JSON.stringify(obj, null, 2));
    await w.close();
  }

  // FileSystem Access API 没有原子 rename：覆盖前保留上一版 <file>.bak 供恢复
  async function backupJSONFile(dir, file) {
    try {
      var cur = await readJSONFile(dir, file);
      if (!cur) return;
      var w = await (await dir.getFileHandle(file + '.bak', { create: true })).createWritable();
      await w.write(JSON.stringify(cur, null, 2));
      await w.close();
    } catch (e) { console.warn('[PwSync] 备份失败：' + (e && e.message || e)); }
  }

  async function mirrorRecords(dataDir, file, storageKey) {
    var local = readStore(storageKey);
    if (local.length) return local;
    var obj = await readJSONFile(dataDir, file);
    return obj && Array.isArray(obj.records) ? obj.records : [];
  }

  function mirrorStamp() { return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00'); }

  async function mirrorAll(rootHandle) {
    if (!rootHandle) return { ok: false, error: '未授权数据目录' };
    mirrorChain = mirrorChain.catch(function () {}).then(async function () {
      var dataDir = await resolveDataDir(rootHandle);
      var oldIndex = await readJSONFile(dataDir, '_index.json');
      var dirByKey = {};
      if (oldIndex && Array.isArray(oldIndex.projects)) {
        oldIndex.projects.forEach(function (x) { if (x && x.key && x.dir) dirByKey[x.key] = x.dir; });
      }
      if (oldIndex && oldIndex.unassigned && oldIndex.unassigned.dir) {
        dirByKey.__unassigned__ = oldIndex.unassigned.dir;
      }

      var projects = (await mirrorRecords(dataDir, 'projects.json', 'pw_projects_v1'))
        .filter(function (p) { return p && p.id; });
      var tasks = await mirrorRecords(dataDir, 'tasks.json', 'pw_tasks_v1');
      var notes = await mirrorRecords(dataDir, 'notes.json', 'pw_notes_v1');
      var kb = await mirrorRecords(dataDir, 'knowledge.json', 'pw_kb_v1');
      var reports = await mirrorRecords(dataDir, 'reports.json', 'pw_reports_v1');

      var groups = {};
      function group(key, info) {
        if (!groups[key]) {
          groups[key] = {
            key: key, id: info.id || '', name: info.name || '未命名', rawProject: null,
            tasks: [], notes: [], knowledge: [], reports: [], aliases: {}
          };
        }
        return groups[key];
      }

      projects.forEach(function (p) {
        var g = group('project:' + p.id, { id: p.id, name: p.name || p.id });
        g.rawProject = p;
      });
      tasks.forEach(function (r) {
        var info = resolveProjectValue(r && r.project), g = group(info.key, info);
        g.tasks.push(r);
        if (info.legacy) g.aliases[String(r.project)] = 1;
      });
      notes.forEach(function (r) {
        var info = resolveProjectValue(r && r.project), g = group(info.key, info);
        g.notes.push(r);
        if (info.legacy) g.aliases[String(r.project)] = 1;
      });
      kb.forEach(function (r) {
        var info = resolveProjectValue(r && r.project), g = group(info.key, info);
        g.knowledge.push(r);
        if (info.legacy) g.aliases[String(r.project)] = 1;
      });
      reports.forEach(function (r) {
        var info = resolveProjectValue(r && r.project), g = group(info.key, info);
        g.reports.push(r);
        if (info.legacy) g.aliases[String(r.project)] = 1;
      });

      // 只镜像有稳定 ID 的真实项目（project:<id>）与未归属桶。
      // 无 ID 的历史自由文本（legacy:<name>）一律跳过：不生成目录、不写入索引。
      // 这些记录本身仍在全局 JSON（权威源），不受影响；仅不为它们建检索副本。
      var entries = [], keys = Object.keys(groups).filter(function (k) {
        return k.indexOf('legacy:') !== 0;
      });
      keys.sort(function (a, b) {
        if (a === '__unassigned__') return 1;
        if (b === '__unassigned__') return -1;
        return String(groups[a].name).localeCompare(String(groups[b].name), 'zh-CN');
      });

      for (var i = 0; i < keys.length; i++) {
        var g = groups[keys[i]];
        // 真实项目一律按项目 ID 生成目录，改名也不产生重复目录。
        var dirName = (keys[i].indexOf('project:') === 0 && g.id)
          ? mirrorDirName(g, keys[i])
          : (dirByKey[keys[i]] || mirrorDirName(g, keys[i]));
        var pdir = await dataDir.getDirectoryHandle(dirName, { create: true });
        var projectRecord = g.rawProject || { id: g.id || keys[i], name: g.name, source: 'legacy-project-value' };
        var stamp = mirrorStamp();
        await writeJSONFile(pdir, 'project.json', {
          schema_version: '1.0.0', updated_at: stamp, key: g.key, record: projectRecord
        });
        await writeJSONFile(pdir, 'tasks.json', {
          schema_version: '1.0.0', updated_at: stamp, project: g.name, records: g.tasks
        });
        await writeJSONFile(pdir, 'notes.json', {
          schema_version: '1.0.0', updated_at: stamp, project: g.name, records: g.notes
        });
        await writeJSONFile(pdir, 'knowledge.json', {
          schema_version: '1.0.0', updated_at: stamp, project: g.name, records: g.knowledge
        });
        await writeJSONFile(pdir, 'reports.json', {
          schema_version: '1.0.0', updated_at: stamp, project: g.name, records: g.reports
        });
        entries.push({
          key: g.key, id: g.id, name: g.name, dir: dirName,
          aliases: Object.keys(g.aliases).sort(),
          counts: { tasks: g.tasks.length, notes: g.notes.length, knowledge: g.knowledge.length, reports: g.reports.length }
        });
      }

      var unassigned = entries.filter(function (x) { return x.key === '__unassigned__'; })[0];
      try {
        localStorage.setItem('pw_project_mirror_v1', JSON.stringify({
          generated_at: mirrorStamp(), projects: entries,
          unassigned: unassigned || null
        }));
      } catch (e) {}
      await writeJSONFile(dataDir, '_index.json', {
        schema_version: '1.0.0',
        layout: 'project-mirror-v1',
        generated_at: mirrorStamp(),
        root_dir: dataDirName(),
        source: 'localStorage + global JSON',
        note: '镜像目录仅供按项目检索；运行时仍以全局 JSON / localStorage 为准。',
        projects: entries.filter(function (x) { return x.key !== '__unassigned__'; }),
        unassigned: unassigned || { key: '__unassigned__', name: '未归属', dir: '_未归属__' + hash8('__unassigned__'), counts: { tasks: 0, notes: 0, knowledge: 0, reports: 0 } }
      });

      // 清理孤儿目录：删除旧索引登记过、但本次重建未再生成的镜像目录。
      // 安全边界：只删名字符合 "<slug>__<8位hex>" 命名规则、且不在本次保留集合里的目录，
      // 避免误删数据目录里用户手动放置的其他文件夹。删除失败不影响主流程。
      try {
        var keepDirs = {};
        entries.forEach(function (x) { if (x && x.dir) keepDirs[x.dir] = 1; });
        if (unassigned && unassigned.dir) keepDirs[unassigned.dir] = 1;
        var oldDirs = [];
        if (oldIndex && Array.isArray(oldIndex.projects)) {
          oldIndex.projects.forEach(function (x) { if (x && x.dir) oldDirs.push(x.dir); });
        }
        if (oldIndex && oldIndex.unassigned && oldIndex.unassigned.dir) oldDirs.push(oldIndex.unassigned.dir);
        for (var di = 0; di < oldDirs.length; di++) {
          var dname = oldDirs[di];
          if (keepDirs[dname]) continue;
          if (!/__[0-9a-f]{8}$/.test(dname)) continue;
          try { await dataDir.removeEntry(dname, { recursive: true }); } catch (e) {}
        }
      } catch (e) {}

      return { ok: true, projects: entries.length, generated_at: mirrorStamp() };
    });
    return mirrorChain;
  }

  function syncStamp() {
    var d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' +
           String(d.getMinutes()).padStart(2, '0') + ':' +
           String(d.getSeconds()).padStart(2, '0');
  }

  /**
   * 业务 JSON 目录名，取自设置中心「项目存储路径」的最后一段。
   * 默认 data；浏览器拿不到绝对路径，只能把配置末段作为授权目录下的子目录名。
   */
  // 业务 JSON 的干净文件名（去掉可能带的 data/ 前缀），用于识别数据目录层级。
  function cleanDataFile(file) {
    return String(file || '').replace(/^data\//i, '');
  }

  /* 解析真正的数据目录句柄：
   * 授权可能指向项目根（其下有 data\）或 data 目录本身。
   * 若授权根下直接存在任一业务 JSON，说明根就是数据目录，直接用根；
   * 否则退回 根\dataDirName()。这样两种授权层级都能正确读写，不再多拼一层。
   */
  async function resolveDataDir(rootHandle) {
    if (!rootHandle) return rootHandle;
    var probes = ['projects.json', 'tasks.json', 'notes.json', 'knowledge.json', 'reports.json'];
    for (var i = 0; i < probes.length; i++) {
      try {
        await rootHandle.getFileHandle(probes[i], { create: false });
        return rootHandle; // 根下直接有业务 JSON → 根即数据目录
      } catch (e) {}
    }
    return await rootHandle.getDirectoryHandle(dataDirName(), { create: true });
  }

  function dataDirName() {
    var name = 'data';
    try {
      var raw = localStorage.getItem('pw_workspace_settings_v1');
      var p = raw ? JSON.parse(raw) : null;
      var d = p && p.sync && p.sync.dataPath;
      if (d) {
        var parts = String(d).replace(/\\/g, '/').split('/').filter(Boolean);
        if (parts.length) name = parts[parts.length - 1];
      }
    } catch (e) {}
    return name;
  }

  /** 设置中心统一授权：只选目录并存句柄，不读写任何业务数据 */
  async function authorizeWorkspace() {
    if (!window.showDirectoryPicker) {
      throw new Error('当前浏览器不支持直接写文件，请改用导出 JSON');
    }
    // 必须在用户手势内直接请求权限：await showDirectoryPicker 之后手势可能已被消费，
    // 若先 await permOf 再 requestPermission，Chrome 会拒绝/挂起，表现为「选完没反应」。
    // 选择器返回的 handle 通常已是 granted，这里再请求一次是幂等的，兼容返回 prompt 的浏览器。
    var h = await window.showDirectoryPicker({ mode: 'readwrite' });
    if (h.requestPermission) {
      var p = await Promise.race([
        Promise.resolve(h.requestPermission({ mode: 'readwrite' })).catch(function () { return 'denied'; }),
        new Promise(function (res) { setTimeout(function () { res('timeout'); }, 8000); })
      ]);
      if (p === 'timeout') throw new Error('权限确认超时，请在弹窗中点「允许」后重试');
      if (p !== 'granted') {
        // 兜底：再查一次实时权限，有些浏览器选择器已授权但 requestPermission 返回 denied
        var q = await permOf(h);
        if (q !== 'granted') throw new Error('未获得目录写入授权，请在弹窗中点「允许」');
      }
    }
    await idbSaveHandle(h);
    return h;
  }

  /* ============================================================
   * 诊断 + 强制合并：设置中心一键查看「本地 vs 磁盘」并按 id 合并。
   * 不依赖各模块私有 sync 实例，直接从共享句柄库读磁盘。
   * ============================================================ */
  var STORE_MAP = [
    { key: 'pw_projects_v1', file: 'projects.json', label: '项目' },
    { key: 'pw_tasks_v1', file: 'tasks.json', label: '任务' },
    { key: 'pw_notes_v1', file: 'notes.json', label: '笔记' },
    { key: 'pw_kb_v1', file: 'knowledge.json', label: '知识库' },
    { key: 'pw_reports_v1', file: 'reports.json', label: '周报' }
  ];

  function storeSnapshot(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return { t: '', records: [] };
      var o = JSON.parse(raw);
      return { t: o.updated_at || '', records: Array.isArray(o.records) ? o.records : [] };
    } catch (e) { return { t: '', records: [] }; }
  }

  async function diagnoseSync() {
    var out = {
      picker: !!window.showDirectoryPicker,
      handle: false,
      perm: 'none',
      dataDir: dataDirName(),
      stores: []
    };
    var h = await idbGetHandle();
    out.handle = !!h;
    if (!h) return out;
    out.perm = await permOf(h);
    if (out.perm !== 'granted') return out;
    var dataDir;
    try {
      dataDir = await resolveDataDir(h);
      // 记录实际解析到的目录层级，便于判断是否授权错位。
      out.resolvedDir = dataDir && dataDir.name;
      out.probeFiles = [];
      for (var q = 0; q < STORE_MAP.length; q++) {
        try { await dataDir.getFileHandle(STORE_MAP[q].file, { create: false }); out.probeFiles.push(STORE_MAP[q].file); }
        catch (e) {}
      }
    }
    catch (e) { out.error = '无法打开数据目录：' + (e && e.message || e); return out; }
    for (var i = 0; i < STORE_MAP.length; i++) {
      var s = STORE_MAP[i];
      var lo = storeSnapshot(s.key);
      var disk = await readJSONFile(dataDir, s.file);
      var diskRecs = disk && Array.isArray(disk.records) ? disk.records : [];
      var ids = {};
      lo.records.forEach(function (r) { ids[String(r && r.id)] = 1; });
      var diskOnly = diskRecs.filter(function (r) { return r && r.id && !ids[String(r.id)]; })
        .map(function (r) { return (r.name || r.title || r.id) + ' [' + r.id + ']'; });
      var merged = mergeRecords(lo.records, diskRecs, lo.t, (disk && disk.updated_at) || '');
      out.stores.push({
        label: s.label, key: s.key,
        localCount: lo.records.length, diskCount: diskRecs.length,
        localT: lo.t, diskT: (disk && disk.updated_at) || '',
        diskOnly: diskOnly, mergedCount: merged.length
      });
    }
    return out;
  }

  async function forceSync() {
    var h = await idbGetHandle();
    if (!h) return { ok: false, error: '未授权数据目录' };
    var perm = await permOf(h);
    if (perm !== 'granted') return { ok: false, error: '目录授权已过期，请重新授权' };
    var dataDir = await resolveDataDir(h);
    var report = [];
    for (var i = 0; i < STORE_MAP.length; i++) {
      var s = STORE_MAP[i];
      var lo = storeSnapshot(s.key);
      var disk = await readJSONFile(dataDir, s.file);
      if (!disk || !Array.isArray(disk.records)) { report.push({ label: s.label, skipped: '磁盘无文件' }); continue; }
      var merged = mergeRecords(lo.records, disk.records, lo.t, disk.updated_at || '');
      var changed = JSON.stringify(merged) !== JSON.stringify(lo.records);
      var stamp = (disk.updated_at > lo.t ? disk.updated_at : (lo.t || disk.updated_at)) || mirrorStamp();
      if (changed) {
        try {
          localStorage.setItem(s.key, JSON.stringify({ schema_version: '1.0.0', updated_at: stamp, records: merged }));
        } catch (e) {}
      }
      try {
        var outObj = { schema_version: '1.0.0', updated_at: stamp, records: merged };
        if (wipeEpoch()) outObj.wipe_epoch = wipeEpoch();
        await writeJSONFile(dataDir, s.file, outObj);
      } catch (e) {}
      report.push({
        label: s.label, localCount: lo.records.length, diskCount: disk.records.length,
        mergedCount: merged.length, added: merged.length - lo.records.length, changed: changed
      });
    }
    try { await mirrorAll(h); } catch (e) {}
    return { ok: true, report: report };
  }

  /**
   * 创建同步实例。每个模块各持一个实例，句柄库在模块间共享。
   * @param {Object} cfg
   * @param {string} cfg.storageKey  localStorage 业务键
   * @param {string} cfg.dataFile    data/ 下的文件名
   * @param {string} cfg.schema      schema_version
   * @param {Function} cfg.getRecords 返回当前 records 数组
   * @param {Function} cfg.applyDisk  用磁盘数据替换 records（赋值即可）
   * @param {Function} cfg.reload     重建索引 + 重渲染
   * @param {Function} cfg.setSync    状态栏更新
   * @param {Function} cfg.toast      提示
   * @param {Function} cfg.nowISO     生成 ISO 时间戳
   */
  function create(cfg) {
    var dirHandle = null,
        savedHandle = null,
        syncSeq = 0;

    var storageKey = cfg.storageKey,
        dataFile = cfg.dataFile,
        schema = cfg.schema,
        getRecords = cfg.getRecords,
        applyDisk = cfg.applyDisk,
        reload = cfg.reload,
        setSync = cfg.setSync,
        toast = cfg.toast,
        nowISO = cfg.nowISO;

    if (typeof getRecords !== 'function') throw new Error('PwSync.create: 缺少 getRecords');
    if (typeof applyDisk !== 'function') throw new Error('PwSync.create: 缺少 applyDisk');
    if (typeof reload !== 'function') throw new Error('PwSync.create: 缺少 reload');
    if (typeof setSync !== 'function') throw new Error('PwSync.create: 缺少 setSync');
    if (typeof toast !== 'function') throw new Error('PwSync.create: 缺少 toast');
    if (typeof nowISO !== 'function') nowISO = function () {
      return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
    };

    async function write() {
      var dataDir = await resolveDataDir(dirHandle);
      await backupJSONFile(dataDir, cleanDataFile(dataFile));
      var fh = await dataDir.getFileHandle(cleanDataFile(dataFile), { create: true });
      var w = await fh.createWritable();
      var rows = wipeFilter(getRecords());
      if (rows.length !== getRecords().length) applyDisk(rows); // 同步剔除已删除记录的内存副本
      var payload = {
        schema_version: schema,
        updated_at: nowISO(),
        records: rows
      };
      if (wipeEpoch()) payload.wipe_epoch = wipeEpoch();
      await w.write(JSON.stringify(payload, null, 2));
      await w.close();
      // 镜像失败不应影响主 JSON 写入状态，但要留痕便于排查。
      try { await mirrorAll(dirHandle); }
      catch (e) { console.warn('[PwSync] 项目镜像写入失败：' + (e && e.message || e)); }
    }

    async function pull() {
      if (!dirHandle) return false;
      try {
        var dataDir = await resolveDataDir(dirHandle);
        var fh = await dataDir.getFileHandle(cleanDataFile(dataFile));
        var obj = JSON.parse(await (await fh.getFile()).text());
        if (obj && Array.isArray(obj.records)) {
          // 磁盘副本若带 wipe_epoch 标记，用它校准本地世代（取较新者），防止跨浏览器旧世代记录复活
          if (obj.wipe_epoch && obj.wipe_epoch > wipeEpoch()) setWipeEpoch(obj.wipe_epoch);
          var diskT = obj.updated_at || '', localT = '', localRecords = [];
          try {
            var raw = localStorage.getItem(storageKey);
            if (raw) {
              var lo = JSON.parse(raw);
              localT = lo.updated_at || '';
              localRecords = Array.isArray(lo.records) ? lo.records : [];
            }
          } catch (e) {}

          // 增量合并：先按清空世代过滤两端记录，再按 id 合并；早于 epoch 的旧数据不会复活。
          var merged = mergeRecords(localRecords, obj.records, localT, diskT);
          var mergedJson = JSON.stringify(merged);
          var localChanged = mergedJson !== JSON.stringify(localRecords);
          var diskChanged = mergedJson !== JSON.stringify(obj.records);
          var stamp = (diskT > localT ? diskT : (localT || diskT)) || nowISO();
          function stamped(records) {
            var o = { schema_version: schema, updated_at: stamp, records: records };
            if (wipeEpoch()) o.wipe_epoch = wipeEpoch();
            return o;
          }
          if (localChanged) {
            // 合并后出现新记录：时间戳取两端较新者，保证下次 pull 边界稳定。
            try { localStorage.setItem(storageKey, JSON.stringify(stamped(merged))); }
            catch (e) {}
          }
          applyDisk(merged);
          reload();

          if (diskChanged) {
            // 任一端有独有/较新记录时回写磁盘：既让外部新增可见，也把本地离线录入推回磁盘。
            try {
              await backupJSONFile(dataDir, cleanDataFile(dataFile));
              var w = await fh.createWritable();
              await w.write(JSON.stringify(stamped(merged), null, 2));
              await w.close();
            } catch (e) { console.warn('[PwSync] 合并回写磁盘失败：' + (e && e.message || e)); }
          }

          if (storageKey === 'pw_projects_v1') {
            if (window.dispatchEvent) {
              try { window.dispatchEvent(new CustomEvent('pw:project-registry-changed')); } catch (e) {}
            }
            try { await mirrorAll(dirHandle); }
            catch (e) { console.warn('[PwSync] 项目库拉取后镜像失败：' + (e && e.message || e)); }
          }
          return true;
        }
      } catch (e) {}
      return false;
    }

    // 页面加载：静默恢复句柄。权限有效则自动连接；过期则提示一键恢复（无需重选目录）
    async function init() {
      if (!window.showDirectoryPicker) return;
      var h = await idbGetHandle();
      if (!h) { setSync(false, '未授权数据目录 · 请在设置中心授权'); return; }
      savedHandle = h;
      var p = await permOf(h);
      if (p === 'granted') {
        dirHandle = h;
        await pull();
        // 首次升级：旧数据自动迁移到项目镜像目录；同页多模块只做一次，失败不影响主流程。
        if (!mirrorBootstrapped) {
          mirrorBootstrapped = true;
          try { await mirrorAll(h); }
          catch (e) { console.warn('[PwSync] 启动时项目镜像失败：' + (e && e.message || e)); }
        }
        setSync(true, 'E盘已自动连接 · ' + syncStamp());
      } else {
        dirHandle = null;
        setSync(false, '数据目录授权已过期 · 请在设置中心恢复');
      }
    }

    // 手动授权：首次选目录 / 权限过期时一键恢复
    async function connect() {
      if (!window.showDirectoryPicker) {
        toast('当前浏览器不支持直接写E盘，请用导出JSON。', 'err');
        return;
      }
      try {
        var h = savedHandle;
        if (h) {
          var p = await permOf(h);
          if (p !== 'granted') {
            p = await h.requestPermission({ mode: 'readwrite' });
            if (p !== 'granted') { toast('未获得E盘写入授权', 'err'); return; }
          }
        } else {
          h = await window.showDirectoryPicker({ mode: 'readwrite' });
        }
        dirHandle = h;
        var ok = await idbSaveHandle(h);
        savedHandle = h;
        // 本地有数据但磁盘无文件 → 首次推送；已有文件则读取磁盘为准
        var hadFile = await pull();
        if (!hadFile) { await write(); }
        try { await mirrorAll(h); }
        catch (e) { console.warn('[PwSync] 授权后项目镜像失败：' + (e && e.message || e)); }
        reload();
        setSync(true, 'E盘已连接' + (ok ? ' · 已记住授权' : '') + ' · ' + syncStamp());
        toast(ok ? 'E盘已授权并记住，刷新后自动同步' : 'E盘已连接（未能记住授权）');
      } catch (e) {
        if (e.name !== 'AbortError') toast('连接失败：' + e.message, 'err');
      }
    }

    return {
      init: init,
      connect: connect,
      pull: pull,
      write: write,
      stamp: syncStamp,
      hasHandle: function () { return !!dirHandle; },
      bumpSeq: function () { return ++syncSeq; },
      seq: function () { return syncSeq; }
    };
  }

  window.PwSync = {
    create: create,
    stamp: syncStamp,
    dataDirName: dataDirName,
    authorizeWorkspace: authorizeWorkspace,
    projects: projectRegistry,
    resolveProject: resolveProjectValue,
    canonicalProject: canonicalProjectValue,
    projectLabel: projectLabel,
    projectDir: projectDir,
    projectOptions: projectOptions,
    mergeRecords: mergeRecords,
    wipeFilter: wipeFilter,
    wipeEpoch: wipeEpoch,
    setWipeEpoch: setWipeEpoch,
    diagnose: diagnoseSync,
    forceSync: forceSync,
    refreshProjectMirror: async function () {
      var h = await idbGetHandle();
      if (!h) throw new Error('未授权数据目录');
      var p = await permOf(h);
      if (p !== 'granted') throw new Error('目录授权已过期，请重新授权');
      return mirrorAll(h);
    }
  };
})();
