/* ============================================================
 * PwModulePrefs — 个人工作台共享「模块偏好」读取核心
 * ------------------------------------------------------------
 * 由设置中心 pw_workspace_settings_v1.module 驱动：
 *   taskView / projView / noteCategory / kbType / weekStart / remind
 * 约定：
 *   - 只保存偏好，不写业务数据；默认值兜底，任何非法值回退默认
 *   - 与 PwSearch 共用「保存后发 pw:search-prefs-changed」事件
 *   - 内部刷新后派发 pw:module-prefs-changed 供各模块重渲染
 *   - 跨标签页通过 storage 事件同步
 * ============================================================ */
(function(){
  'use strict';

  var PREFS_KEY = 'pw_workspace_settings_v1';
  var DEFAULT = {
    taskView: 'table',     // table | group | all
    projView: 'board',     // board | list
    noteCategory: '',      // 空 = 全部分类
    kbType: '概念',        // 概念 | 排障 | 决策 | 方法 | 片段
    weekStart: 'mon',      // mon | sun
    remind: 15             // 默认提醒提前量（分钟）
  };
  var ALLOW = {
    taskView: ['table','group','all'],
    projView: ['board','list'],
    kbType: ['概念','排障','决策','方法','片段'],
    weekStart: ['mon','sun']
  };

  function readPrefs(){
    try{
      var raw = localStorage.getItem(PREFS_KEY);
      var o = raw ? JSON.parse(raw) : null;
      var m = (o && o.module && typeof o.module === 'object') ? o.module : {};
      var p = {};
      Object.keys(DEFAULT).forEach(function(k){ p[k] = DEFAULT[k]; });
      Object.keys(m).forEach(function(k){
        if(Object.prototype.hasOwnProperty.call(DEFAULT,k)) p[k] = m[k];
      });
      Object.keys(ALLOW).forEach(function(k){
        if(ALLOW[k].indexOf(p[k]) < 0) p[k] = DEFAULT[k];
      });
      var r = Number(p.remind);
      p.remind = isFinite(r) && r >= 0 && r <= 1440 ? Math.round(r) : DEFAULT.remind;
      p.noteCategory = String(p.noteCategory == null ? '' : p.noteCategory).trim();
      return p;
    }catch(e){
      return Object.assign({}, DEFAULT);
    }
  }

  var _prefs = readPrefs();

  function get(){ return Object.assign({}, _prefs); }
  function refresh(){
    _prefs = readPrefs();
    try{
      document.dispatchEvent(new CustomEvent('pw:module-prefs-changed', { detail: get() }));
    }catch(e){}
    return get();
  }
  function onChange(fn){
    if(typeof fn !== 'function') return;
    document.addEventListener('pw:module-prefs-changed', fn);
  }

  /* 本周起止：按 weekStart 偏好，返回 {start, end, label}（YYYY-MM-DD，含两端） */
  function weekBounds(base){
    var d = base ? new Date(base + 'T00:00:00') : new Date();
    if(isNaN(d.getTime())) d = new Date();
    var day = d.getDay(); // 0=周日
    var diff = _prefs.weekStart === 'sun' ? day : (day === 0 ? 6 : day - 1);
    var start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff);
    var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
    function fmt(x){
      return x.getFullYear() + '-' + String(x.getMonth()+1).padStart(2,'0') + '-' + String(x.getDate()).padStart(2,'0');
    }
    return { start: fmt(start), end: fmt(end), label: (_prefs.weekStart === 'sun' ? '周日' : '周一') + '起算' };
  }

  /* 判断某日期是否落在偏好定义的本周内 */
  function inThisWeek(dateStr, base){
    if(!dateStr) return false;
    var w = weekBounds(base);
    return dateStr >= w.start && dateStr <= w.end;
  }

  /* 设置中心保存后派发的是 search-prefs-changed，这里复用同一事件 */
  document.addEventListener('pw:search-prefs-changed', refresh);
  window.addEventListener('storage', function(e){
    if(e && e.key === PREFS_KEY) refresh();
  });

  window.PwModulePrefs = {
    KEY: PREFS_KEY,
    DEFAULTS: Object.assign({}, DEFAULT),
    get: get,
    refresh: refresh,
    onChange: onChange,
    weekBounds: weekBounds,
    inThisWeek: inThisWeek
  };
})();
