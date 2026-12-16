/*!
 * PwReports —— 项目周报模块（零构建，浏览器端）
 * 依赖：lib/sync.js（window.PwSync），须在其后加载。
 *
 * 职责：
 *  - 数据层：localStorage(pw_reports_v1) + 可选本地目录同步(reports.json)
 *  - 归属：按「项目 ID」关联，用 PwSync.canonicalProject 归一化
 *  - UI：把周报块挂载到任意容器（主页项目详情 / 项目总览详情），自带编辑弹窗
 *  - 变更：写盘 + 触发项目目录镜像重建 + 派发 pw:reports-changed
 *
 * 控制台 API：PwReports.all() / byProject(id) / add(o) / update(id,o) / remove(id)
 */
(function () {
  'use strict';

  var KEY = 'pw_reports_v1', FILE = 'reports.json', SCHEMA = '1.0.0';
  var records = [];

  function nowISO() {
    return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
  }
  function genId() {
    return 'rpt_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function canonical(v) {
    return window.PwSync && PwSync.canonicalProject ? PwSync.canonicalProject(v) : String(v || '');
  }
  function projectLabel(v) {
    return window.PwSync && PwSync.projectLabel ? PwSync.projectLabel(v) : String(v || '未归属');
  }

  /* ---------- 数据层 ---------- */
  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      records = raw ? (JSON.parse(raw).records || []) : [];
      if (window.PwSync && PwSync.wipeFilter) records = PwSync.wipeFilter(records);
    } catch (e) { records = []; }
  }
  function saveLocal() {
    localStorage.setItem(KEY, JSON.stringify({ schema_version: SCHEMA, updated_at: nowISO(), records: records }));
  }

  var sync = window.PwSync ? PwSync.create({
    storageKey: KEY, dataFile: FILE, schema: SCHEMA,
    getRecords: function () { return records; },
    applyDisk: function (rows) { records = rows; },
    reload: function () { load(); },
    setSync: function () {},
    toast: function () {},
    nowISO: nowISO
  }) : null;

  /* 桥接优先：无 File System Access 授权时，经本机 8081 /save-data 写全局 JSON。
   * 成功返回 true；桥接不可用/被拒时返回 false，交由授权通道兜底。 */
  async function bridgeWrite() {
    if (typeof fetch !== 'function') return false;
    var payload = { schema_version: SCHEMA, updated_at: nowISO(), records: records };
    if (window.PwSync && PwSync.wipeEpoch) {
      var we = PwSync.wipeEpoch();
      if (we) payload.wipe_epoch = we;
    }
    var text = JSON.stringify(payload, null, 2);
    var b64 = btoa(unescape(encodeURIComponent(text))); // UTF-8 安全转 base64（周报含中文）
    try {
      var url = (window.PW_BRIDGE_URL || 'http://127.0.0.1:8081') + '/save-data';
      var resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: FILE, data: b64 })
      });
      if (!resp.ok) return false;
      var j = await resp.json();
      return !!(j && j.ok);
    } catch (e) { return false; }
  }

  async function persist() {
    saveLocal();
    var written = false;
    // 1) 桥接优先：本机工作台服务可用时无需授权即可落盘
    try { written = await bridgeWrite(); } catch (e) {}
    // 2) 授权兜底：脱离本机桥接时，退回 File System Access 写盘
    if (!written && sync && sync.hasHandle()) {
      var my = sync.bumpSeq();
      try { await sync.write(); written = true; } catch (e) { console.warn('[PwReports] 授权写盘失败', e); }
    }
    try { window.dispatchEvent(new CustomEvent('pw:reports-changed')); } catch (e) {}
    try {
      // 有授权句柄时镜像会被 PwSync 内部写盘一并重建；无句柄时该调用会安全失败，全局 JSON 仍是权威源。
      if (window.PwSync && PwSync.refreshProjectMirror) PwSync.refreshProjectMirror().catch(function () {});
    } catch (e) {}
    return written;
  }

  function byProject(pid) {
    var key = canonical(pid);
    return records.filter(function (r) { return canonical(r.project) === key; });
  }
  function add(o) {
    var t = nowISO();
    var rec = Object.assign({}, o || {}, {
      id: (o && o.id) || genId(),
      project: canonical(o && o.project),
      created_at: (o && o.created_at) || t,
      updated_at: t
    });
    records.push(rec);
    persist();
    refreshMounts();
    return rec;
  }
  function update(id, o) {
    var i = records.findIndex(function (r) { return r.id === id; });
    if (i < 0) return null;
    records[i] = Object.assign({}, records[i], o || {}, { project: canonical((o && o.project) || records[i].project), updated_at: nowISO() });
    persist();
    refreshMounts();
    return records[i];
  }
  function remove(id) {
    var i = records.findIndex(function (r) { return r.id === id; });
    if (i < 0) return false;
    records.splice(i, 1);
    persist();
    refreshMounts();
    return true;
  }

  /* ---------- 当前周默认文案 ---------- */
  function currentWeek() {
    var d = new Date();
    var m = function (n) { return String(n).padStart(2, '0'); };
    var mon = new Date(d); mon.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    var sun = new Date(mon); sun.setDate(mon.getDate() + 6);
    var y0 = new Date(mon.getFullYear(), 0, 1);
    var wk = Math.ceil(((mon - y0) / 86400000 + y0.getDay() + 1) / 7);
    return {
      week: mon.getFullYear() + '-W' + m(wk),
      label: m(mon.getMonth() + 1) + '/' + m(mon.getDate()) + '–' + m(sun.getMonth() + 1) + '/' + m(sun.getDate()),
      title: mon.getFullYear() + ' 年第 ' + wk + ' 周周报'
    };
  }

  /* ---------- 全局样式（注入一次，embed 内同样生效） ---------- */
  function injectStyle() {
    if (document.getElementById('pwRptStyle')) return;
    var st = document.createElement('style');
    st.id = 'pwRptStyle';
    st.textContent = [
      '.pw-rpt{font-size:12px;color:var(--txt)}',
      '.pw-rpt .rpt-head{display:flex;align-items:center;gap:8px;margin:14px 0 8px}',
      '.pw-rpt .rpt-head h5{margin:0;font-size:12px;font-weight:700;letter-spacing:.3px}',
      '.pw-rpt .rpt-count{color:var(--txt-3);font-size:11px}',
      '.pw-rpt .rpt-add{margin-left:auto;border:1px solid var(--line);background:rgba(var(--ovr),.05);color:var(--accent);border-radius:8px;padding:4px 10px;cursor:pointer;font-size:11px}',
      '.pw-rpt .rpt-add:hover{border-color:var(--accent)}',
      '.pw-rpt .rpt-list{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto}',
      '.pw-rpt .rpt-item{border:1px solid var(--line);border-radius:9px;padding:8px 10px;cursor:pointer;background:rgba(var(--ovr),.03);transition:border-color .15s}',
      '.pw-rpt .rpt-item:hover{border-color:var(--accent)}',
      '.pw-rpt .rpt-top{display:flex;align-items:center;gap:8px}',
      '.pw-rpt .rpt-title{font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pw-rpt .rpt-week{color:var(--accent);font-size:10.5px;flex-shrink:0}',
      '.pw-rpt .rpt-del{border:none;background:none;color:var(--txt-3);cursor:pointer;font-size:13px;padding:0 2px;flex-shrink:0}',
      '.pw-rpt .rpt-del:hover{color:var(--red)}',
      '.pw-rpt .rpt-meta{color:var(--txt-3);font-size:10.5px;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pw-rpt .rpt-empty{color:var(--txt-3);font-size:11px;padding:10px 4px;border:1px dashed var(--line);border-radius:9px;text-align:center}',
      '#pwRptModal{position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.42);backdrop-filter:blur(4px)}',
      '#pwRptModal.on{display:flex}',
      '#pwRptModal .rpt-box{width:min(560px,92vw);max-height:88vh;overflow:auto;border:1px solid var(--line-hi);border-radius:16px;padding:20px;background:var(--panel-solid);box-shadow:var(--shadow);color:var(--txt)}',
      '#pwRptModal h3{margin:0 0 14px;font-size:15px}',
      '#pwRptModal label{display:block;font-size:11px;color:var(--txt-2);margin:10px 0 4px}',
      '#pwRptModal input,#pwRptModal textarea{width:100%;box-sizing:border-box;border:1px solid var(--line);border-radius:9px;background:rgba(var(--ovr),.05);color:var(--txt);padding:8px 10px;font:inherit;font-size:12px;resize:vertical}',
      '#pwRptModal textarea{min-height:72px;line-height:1.6}',
      '#pwRptModal .rpt-acts{display:flex;gap:8px;margin-top:18px;justify-content:flex-end}',
      '#pwRptModal .rpt-btn{border:1px solid var(--line);border-radius:9px;padding:7px 14px;cursor:pointer;font-size:12px;background:rgba(var(--ovr),.05);color:var(--txt)}',
      '#pwRptModal .rpt-btn.primary{background:var(--accent);color:#0b1622;border-color:var(--accent);font-weight:700}',
      '#pwRptModal .rpt-btn.danger{color:var(--red);border-color:var(--red)}',
      '.pw-rpt-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:10000;background:var(--panel-solid);color:var(--txt);border:1px solid var(--line-hi);border-radius:10px;padding:9px 16px;font-size:12px;box-shadow:var(--shadow)}'
    ].join('\n');
    document.head.appendChild(st);
  }
  function toast(msg, err) {
    var t = document.createElement('div');
    t.className = 'pw-rpt-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 2600);
  }

  /* ---------- 编辑弹窗（自包含，挂载在 body） ---------- */
  var modalEl = null, curPid = null, curId = null;
  function ensureModal() {
    if (modalEl) return;
    modalEl = document.createElement('div');
    modalEl.id = 'pwRptModal';
    modalEl.innerHTML =
      '<div class="rpt-box">' +
        '<h3 id="rptMTitle">周报</h3>' +
        '<label>标题</label><input id="rptFTitle" maxlength="80">' +
        '<label>周期（如 12/15–12/21 或 2026-W51）</label><input id="rptFWeek" maxlength="40">' +
        '<label>本周完成</label><textarea id="rptFDone" placeholder="本周完成的工作与进展"></textarea>' +
        '<label>下周计划</label><textarea id="rptFPlan" placeholder="下周计划推进的事项"></textarea>' +
        '<label>风险与问题（可选）</label><textarea id="rptFRisk" placeholder="阻碍、风险或需要协调的事项"></textarea>' +
        '<div class="rpt-acts">' +
          '<button class="rpt-btn danger" id="rptDel">删除</button>' +
          '<button class="rpt-btn" id="rptCancel">取消</button>' +
          '<button class="rpt-btn primary" id="rptSave">保存</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modalEl);
    modalEl.addEventListener('click', function (e) { if (e.target === modalEl) closeEditor(); });
    modalEl.querySelector('#rptCancel').onclick = closeEditor;
    modalEl.querySelector('#rptSave').onclick = saveEditor;
    modalEl.querySelector('#rptDel').onclick = delEditor;
  }
  function openEditor(pid, id) {
    injectStyle();
    ensureModal();
    curPid = pid; curId = id || null;
    var r = id ? records.find(function (x) { return x.id === id; }) : null;
    var def = currentWeek();
    modalEl.querySelector('#rptMTitle').textContent = (r ? '编辑周报 · ' : '新增周报 · ') + projectLabel(pid);
    modalEl.querySelector('#rptFTitle').value = r ? (r.title || '') : def.title;
    modalEl.querySelector('#rptFWeek').value = r ? (r.week || '') : def.label;
    modalEl.querySelector('#rptFDone').value = r ? (r.done || '') : '';
    modalEl.querySelector('#rptFPlan').value = r ? (r.plan || '') : '';
    modalEl.querySelector('#rptFRisk').value = r ? (r.risk || '') : '';
    modalEl.querySelector('#rptDel').style.display = r ? '' : 'none';
    modalEl.classList.add('on');
    setTimeout(function () { modalEl.querySelector('#rptFTitle').focus(); }, 30);
  }
  function closeEditor() { if (modalEl) modalEl.classList.remove('on'); }
  function saveEditor() {
    var payload = {
      project: canonical(curPid),
      title: modalEl.querySelector('#rptFTitle').value.trim(),
      week: modalEl.querySelector('#rptFWeek').value.trim(),
      done: modalEl.querySelector('#rptFDone').value,
      plan: modalEl.querySelector('#rptFPlan').value,
      risk: modalEl.querySelector('#rptFRisk').value
    };
    if (!payload.title && !payload.done && !payload.plan) { toast('请至少填写标题或内容'); return; }
    if (curId) { update(curId, payload); toast('周报已更新'); }
    else { add(payload); toast('周报已添加，授权目录后自动落盘'); }
    closeEditor();
  }
  function delEditor() {
    if (!curId) return;
    if (!window.confirm('确定删除这条周报吗？此操作不可撤销。')) return;
    remove(curId);
    closeEditor();
    toast('周报已删除');
  }

  /* ---------- 挂载渲染 ---------- */
  function snippet(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 70);
  }
  function mount(el, pid) {
    if (!el) return;
    injectStyle();
    el.className = 'pw-rpt';
    el.setAttribute('data-rpt-project', canonical(pid));
    draw(el, pid);
  }
  function draw(el, pid) {
    var list = byProject(pid).sort(function (a, b) {
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });
    var html = '<div class="rpt-head"><h5>📆 项目周报</h5><span class="rpt-count">' + list.length + ' 篇</span>' +
      '<button class="rpt-add" type="button">＋ 新增周报</button></div>';
    if (!list.length) {
      html += '<div class="rpt-empty">暂无周报，点击「新增周报」记录本周进展</div>';
    } else {
      html += '<div class="rpt-list">' + list.map(function (r) {
        var sum = snippet(r.done || r.plan || r.risk);
        return '<div class="rpt-item" data-id="' + esc(r.id) + '">' +
          '<div class="rpt-top"><span class="rpt-title">' + esc(r.title || '（无标题）') + '</span>' +
          (r.week ? '<span class="rpt-week">' + esc(r.week) + '</span>' : '') +
          '<button class="rpt-del" type="button" title="删除" data-del="' + esc(r.id) + '">✕</button></div>' +
          (sum ? '<div class="rpt-meta">' + esc(sum) + '</div>' : '') +
          '</div>';
      }).join('') + '</div>';
    }
    el.innerHTML = html;
    el.querySelector('.rpt-add').onclick = function () { openEditor(pid, null); };
    el.querySelectorAll('.rpt-item').forEach(function (it) {
      it.onclick = function (e) {
        if (e.target && e.target.getAttribute('data-del')) return;
        openEditor(pid, it.getAttribute('data-id'));
      };
    });
    el.querySelectorAll('[data-del]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation();
        var id = b.getAttribute('data-del');
        if (!window.confirm('确定删除这条周报吗？此操作不可撤销。')) return;
        remove(id); toast('周报已删除');
      };
    });
  }
  function refreshMounts() {
    document.querySelectorAll('[data-rpt-project]').forEach(function (el) {
      draw(el, el.getAttribute('data-rpt-project'));
    });
  }

  /* ---------- 公共 API ---------- */
  window.PwReports = {
    init: function () { load(); if (sync) sync.init(); },
    all: function () { return records.slice(); },
    byProject: byProject,
    add: add,
    update: update,
    remove: remove,
    mount: mount,
    refresh: refreshMounts,
    currentWeek: currentWeek
  };
})();
