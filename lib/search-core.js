/* ============================================================
 * PwSearch — 个人工作台共享检索核心
 * ------------------------------------------------------------
 * 由设置中心 pw_workspace_settings_v1.search 驱动：
 *   minChars / maxResults / sort / engine / fuzzy / highlight
 * 约定：
 *   - maxResults 仅在「有搜索词」时截断，浏览全部不受影响
 *   - rank 保持各模块领域排序为主，sort 偏好作次级
 *   - highlight 只操作 DOM 文本节点，不拼 innerHTML（防 XSS）
 * 事件：pw:search-prefs-changed（本标签页）/ storage（跨标签页）
 * ============================================================ */
(function(){
  'use strict';

  var PREFS_KEY = 'pw_workspace_settings_v1';
  var DEFAULT = {
    minChars: 1,
    maxResults: 100,
    sort: 'relevance',
    engine: 'bigram',
    fuzzy: true,
    highlight: true
  };
  var _prefs = readPrefs();

  function readPrefs(){
    try{
      var raw = localStorage.getItem(PREFS_KEY);
      var o = raw ? JSON.parse(raw) : null;
      var s = (o && o.search && typeof o.search === 'object') ? o.search : {};
      var p = {};
      Object.keys(DEFAULT).forEach(function(k){ p[k] = DEFAULT[k]; });
      Object.keys(s).forEach(function(k){
        if(Object.prototype.hasOwnProperty.call(DEFAULT,k)) p[k] = s[k];
      });
      p.minChars = Math.max(1, Number(p.minChars) || 1);
      p.maxResults = Math.max(1, Number(p.maxResults) || DEFAULT.maxResults);
      return p;
    }catch(e){
      return Object.assign({}, DEFAULT);
    }
  }

  function prefs(){ return Object.assign({}, _prefs); }
  function refresh(){ _prefs = readPrefs(); return prefs(); }

  /* ---------- 分词 ---------- */
  function tokenize(s){
    s = String(s == null ? '' : s).toLowerCase();
    var out = [];
    var p = _prefs;
    (s.match(/[a-z0-9_.:-]+/g) || []).forEach(function(t){
      out.push(t);
      if(p.fuzzy){
        var tight = t.replace(/[-.:]/g, '');
        if(tight && tight !== t) out.push(tight);
      }
    });
    (s.match(/[\u4e00-\u9fa5]+/g) || []).forEach(function(seg){
      for(var i=0;i<seg.length;i++){
        out.push(seg[i]);
        if(p.engine !== 'char' && i+1 < seg.length) out.push(seg.slice(i,i+2));
      }
    });
    return out;
  }

  /* textOf 可返回字符串，或 {title, tags, body} 用于相关度加权 */
  function fullTextOf(v){
    if(v && typeof v === 'object' && !Array.isArray(v)){
      return [
        v.title || '',
        Array.isArray(v.tags) ? v.tags.join(' ') : (v.tags || ''),
        v.body || v.content || ''
      ].join(' ');
    }
    return String(v == null ? '' : v);
  }

  function buildFulltext(records, textOf){
    var ft = new Map();
    (records || []).forEach(function(r){
      var seen = new Set(tokenize(fullTextOf(textOf(r))));
      seen.forEach(function(tok){
        var hit = ft.get(tok);
        if(!hit){ hit = new Set(); ft.set(tok, hit); }
        hit.add(r.id);
      });
    });
    return ft;
  }

  /* ---------- 查询：倒排索引取交集 ---------- */
  function query(index, q){
    q = String(q == null ? '' : q).trim().toLowerCase();
    if(!q) return { ids: null, terms: [] };
    var p = _prefs;
    var uniq = [], seen = {};
    tokenize(q).forEach(function(t){
      if(t.length < p.minChars || seen[t]) return;
      seen[t] = 1; uniq.push(t);
    });
    if(!uniq.length) return { ids: new Set(), terms: [] };
    var ids = null;
    uniq.forEach(function(tok){
      var hit = (index && typeof index.get === 'function') ? (index.get(tok) || new Set()) : new Set();
      var next = new Set();
      if(ids === null){ hit.forEach(function(id){ next.add(id); }); }
      else { ids.forEach(function(id){ if(hit.has(id)) next.add(id); }); }
      ids = next;
    });
    return { ids: ids || new Set(), terms: uniq };
  }

  /* ---------- 相关度：标题 > 标签 > 正文 ---------- */
  function scoreOf(r, terms, textOf){
    if(!terms || !terms.length) return 0;
    var v = textOf(r);
    var title = String(v && typeof v === 'object' ? (v.title || '') : (v || ''));
    var tags = '';
    var body = '';
    if(v && typeof v === 'object' && !Array.isArray(v)){
      tags = Array.isArray(v.tags) ? v.tags.join(' ') : String(v.tags || '');
      body = String(v.body || v.content || '');
    }
    var tl = title.toLowerCase(), gl = tags.toLowerCase(), bl = body.toLowerCase();
    var s = 0;
    terms.forEach(function(term){
      if(tl.indexOf(term) >= 0) s += 4;
      if(gl.indexOf(term) >= 0) s += 2;
      if(bl.indexOf(term) >= 0) s += 1;
    });
    return s;
  }

  /* ---------- 排序 + 截断 ----------
   * 主排序：调用方传入的领域比较器（保持各模块原领域排序）
   * 次级：sort 偏好（relevance / updated / title）
   * 截断：仅当 q 非空且超过 maxResults
   */
  function rank(rows, opts){
    opts = opts || {};
    var p = _prefs;
    var terms = opts.terms || [];
    var q = String(opts.q || '').trim();
    var textOf = opts.textOf || function(r){ return r && r.title ? r.title : (r && r.name ? r.name : ''); };
    var domainCompare = opts.domainCompare || null;
    var list = (rows || []).slice();
    var scores = {};
    if(terms.length){
      list.forEach(function(r){ scores[r.id] = scoreOf(r, terms, textOf); });
    }
    list.sort(function(a,b){
      if(domainCompare){
        var d = domainCompare(a,b);
        if(d) return d;
      }
      var c = 0;
      if(p.sort === 'updated'){
        var ua = String((a && (a.updated_at || a.created_at)) || '');
        var ub = String((b && (b.updated_at || b.created_at)) || '');
        c = ub.localeCompare(ua);
      } else if(p.sort === 'title'){
        var ta = String((a && (a.title || a.name)) || '');
        var tb = String((b && (b.title || b.name)) || '');
        c = ta.localeCompare(tb, 'zh');
      } else {
        c = (scores[b.id] || 0) - (scores[a.id] || 0);
      }
      if(c) return c;
      return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
    });
    if(q && p.maxResults > 0 && list.length > p.maxResults){
      return list.slice(0, p.maxResults);
    }
    return list;
  }

  /* ---------- 高亮：一次遍历文本节点，合并正则 ---------- */
  function escapeRegex(s){
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function highlight(node, terms){
    if(!node || !_prefs.highlight) return node;
    var p = _prefs;
    var valid = [];
    (terms || []).forEach(function(t){
      t = String(t == null ? '' : t);
      if(t.length >= p.minChars && valid.indexOf(t) < 0) valid.push(t);
    });
    if(!valid.length) return node;
    valid.sort(function(a,b){ return b.length - a.length; });
    var re;
    try{ re = new RegExp(valid.map(escapeRegex).join('|'), 'gi'); }
    catch(e){ return node; }

    var texts = [];
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
      acceptNode: function(n){
        if(!n.nodeValue) return NodeFilter.FILTER_REJECT;
        var par = n.parentNode;
        while(par && par !== node){
          var tag = String(par.nodeName || '').toLowerCase();
          if(tag === 'mark' || tag === 'script' || tag === 'style') return NodeFilter.FILTER_REJECT;
          par = par.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    }, false);
    while(walker.nextNode()) texts.push(walker.currentNode);

    texts.forEach(function(tn){
      var text = tn.nodeValue;
      re.lastIndex = 0;
      var frag = document.createDocumentFragment();
      var last = 0, m, hit = false;
      while((m = re.exec(text)) !== null){
        if(m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var mk = document.createElement('mark');
        mk.className = 'pw-hit';
        mk.textContent = m[0];
        frag.appendChild(mk);
        last = m.index + m[0].length;
        hit = true;
        if(m[0].length === 0) re.lastIndex++;
      }
      if(hit){
        if(last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
        tn.parentNode.replaceChild(frag, tn);
      }
    });
    return node;
  }

  /* ---------- 样式（幂等注入） ---------- */
  function injectStyle(){
    var id = 'pw-search-core-style';
    if(document.getElementById(id)) return;
    var s = document.createElement('style');
    s.id = id;
    s.textContent = 'mark.pw-hit{background:rgba(110,160,240,.24);color:inherit;border-radius:3px;padding:0 1px;box-shadow:inset 0 -1px 0 rgba(110,160,240,.55)}';
    (document.head || document.documentElement).appendChild(s);
  }
  injectStyle();

  /* ---------- 事件 ---------- */
  function onPrefsChanged(fn){
    if(typeof fn !== 'function') return;
    document.addEventListener('pw:search-prefs-changed', fn);
  }

  document.addEventListener('pw:search-prefs-changed', refresh);
  window.addEventListener('storage', function(e){
    if(e && e.key === PREFS_KEY){
      refresh();
      document.dispatchEvent(new CustomEvent('pw:search-prefs-changed'));
    }
  });

  window.PwSearch = {
    KEY: PREFS_KEY,
    DEFAULTS: Object.assign({}, DEFAULT),
    prefs: prefs,
    refresh: refresh,
    tokenize: tokenize,
    fullTextOf: fullTextOf,
    buildFulltext: buildFulltext,
    query: query,
    scoreOf: scoreOf,
    rank: rank,
    highlight: highlight,
    onPrefsChanged: onPrefsChanged
  };
})();
