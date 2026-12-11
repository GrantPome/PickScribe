/**
 * 我的图库（个人图盘）常驻表情浮层 —— 共享数据与界面。
 *
 * 数据：常驻图片清单存放在 localStorage（站点同源），发帖编辑器与回复框共用一份；
 *       可选图片来自站点接口 /api/v1/files?scope=OWN&state=READY。
 * 界面：createStrip 生成表情浮层顶部的「我的图库」常驻条；
 *       openManager 打开「勾选常驻图片 + 拖动排序」的设置窗。
 * 插入逻辑由各浮层通过 onPick 回调自己处理，本文件不直接操作编辑器。
 */
(function () {
  'use strict';
  // 同一页面可能被多个 content_scripts 条目重复注入，只初始化一次
  if (window.PickScribeGallery) return;

  var PIN_KEY = 'pcr_gallery_pins';   // 常驻清单存储键（站点同源 localStorage）
  var MAX_PINS = 24;                  // 常驻上限，避免表情浮层被塞满
  var FILES_TTL = 60 * 1000;          // 个人图盘列表缓存时长

  var filesCache = [];                // 个人图盘图片（已去重）
  var filesAt = 0;                    // 上次成功拉取时间
  var filesError = '';                // 最近一次拉取的错误文案
  var fetching = null;                // 正在进行的请求（并发复用）
  var managerEl = null;               // 当前打开的设置窗
  var dragId = '';                    // 正在拖动的常驻图片 id
  var tipTimer = 0;

  /** 统一转义，拼 innerHTML 时防止文件名 / id 里的特殊字符破坏结构 */
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** 站点文件对象可能是 {id} 或 {file:{id}}，统一取 id */
  function fileId(file) {
    if (!file) return '';
    return file.id || (file.file && file.file.id) || '';
  }

  /** 个人图盘图片地址（站点按文件 id 直出图片） */
  function thumbUrl(id) {
    return '/api/v1/files/' + encodeURIComponent(id);
  }

  // ---------------------------- 常驻清单 ----------------------------

  function readPins() {
    try {
      var arr = JSON.parse(localStorage.getItem(PIN_KEY) || '[]');
      if (!Array.isArray(arr)) return [];
      var out = [];
      arr.forEach(function (id) {
        if (typeof id === 'string' && id && out.indexOf(id) < 0) out.push(id);
      });
      return out.slice(0, MAX_PINS);
    } catch (e) {
      return [];
    }
  }

  function writePins(list) {
    try {
      localStorage.setItem(PIN_KEY, JSON.stringify(list.slice(0, MAX_PINS)));
    } catch (e) { /* 隐私模式 / 存储已满时忽略，界面仍按内存中的清单走 */ }
    refreshAllStrips();
  }

  /** 切换某张图片的常驻状态；返回 { ok, added } 或 { ok:false, reason:'max' } */
  function togglePin(id) {
    if (!id) return { ok: false, reason: 'empty' };
    var pins = readPins();
    var idx = pins.indexOf(id);
    if (idx >= 0) {
      pins.splice(idx, 1);
      writePins(pins);
      return { ok: true, added: false };
    }
    if (pins.length >= MAX_PINS) return { ok: false, reason: 'max' };
    pins.push(id);
    writePins(pins);
    return { ok: true, added: true };
  }

  function removePin(id) {
    var pins = readPins();
    var idx = pins.indexOf(id);
    if (idx < 0) return;
    pins.splice(idx, 1);
    writePins(pins);
  }

  /** 左右移动一位（键盘排序用） */
  function movePin(id, delta) {
    var pins = readPins();
    var from = pins.indexOf(id);
    var to = from + delta;
    if (from < 0 || to < 0 || to >= pins.length) return;
    pins.splice(from, 1);
    pins.splice(to, 0, id);
    writePins(pins);
  }

  /** 把 fromId 插到 toId 之前（拖动排序用） */
  function reorderPin(fromId, toId) {
    var pins = readPins();
    var from = pins.indexOf(fromId);
    if (from < 0 || fromId === toId) return;
    pins.splice(from, 1);
    var to = pins.indexOf(toId);
    if (to < 0) to = pins.length;
    pins.splice(to, 0, fromId);
    writePins(pins);
  }

  // ---------------------------- 个人图盘数据 ----------------------------

  function errorText(err) {
    var status = err && err.status;
    if (status === 401) return '登录后可以使用个人图盘';
    if (status === 403) return '当前账号暂时无法使用个人图盘';
    if (status === 404) return '个人图盘接口暂不可用';
    if (status === 429) return '请求过于频繁，请稍后再试';
    return '个人图盘加载失败，请稍后重试';
  }

  /** 站点列表接口可能返回数组或 {items}，统一取列表 */
  function listOf(data) {
    if (Array.isArray(data)) return data;
    return data && Array.isArray(data.items) ? data.items : [];
  }

  /** 读取个人图盘图片：按游标翻页，最多 10 页，命中缓存则直接返回 */
  function loadFiles(force) {
    if (!force && filesCache.length && Date.now() - filesAt < FILES_TTL) {
      return Promise.resolve(filesCache);
    }
    if (fetching) return fetching;
    var p = (async function () {
      var out = [];
      var seen = {};
      var cursor = '';
      for (var page = 0; page < 10; page++) {
        var url = '/api/v1/files?scope=OWN&state=READY';
        if (cursor) url += '&cursor=' + encodeURIComponent(cursor);
        var res = await fetch(url, {
          credentials: 'include',
          headers: { Accept: 'application/json' }
        });
        if (!res.ok) {
          var err = new Error('HTTP ' + res.status);
          err.status = res.status;
          throw err;
        }
        var data = await res.json();
        listOf(data).forEach(function (file) {
          var id = fileId(file);
          if (!id || seen[id]) return;
          seen[id] = 1;
          out.push(file);
        });
        var info = data && data.pageInfo;
        if (!(info && info.hasNextPage && info.nextCursor)) break;
        cursor = info.nextCursor;
      }
      filesCache = out;
      filesAt = Date.now();
      filesError = '';
      return out;
    })();
    fetching = p;
    p.then(function () { if (fetching === p) fetching = null; },
      function () { if (fetching === p) fetching = null; });
    p.catch(function (err) { filesError = errorText(err); });
    return p;
  }

  function invalidate() {
    filesAt = 0;
  }

  // ---------------------------- 表情浮层里的常驻条 ----------------------------

  function stripEmptyText() {
    if (filesError) return esc(filesError);
    return '还没有常驻图片，点「管理」从个人图盘挑选';
  }

  function refreshStrip(el) {
    if (!el) return;
    var row = el.querySelector('[data-pcgp="row"]');
    if (!row) return;
    var pins = readPins();
    if (!pins.length) {
      row.innerHTML = '<span class="pcgp-empty">' + stripEmptyText() + '</span>';
      return;
    }
    row.innerHTML = pins.map(function (id) {
      return '<button type="button" class="pcgp-thumb" data-pcgp="pick" data-id="' + esc(id) + '" ' +
        'title="插入这张图片">' +
        '<img src="' + esc(thumbUrl(id)) + '" alt="" loading="lazy" draggable="false" />' +
      '</button>';
    }).join('');
  }

  function refreshAllStrips() {
    var list = document.querySelectorAll('.pcgp-strip');
    for (var i = 0; i < list.length; i++) refreshStrip(list[i]);
  }

  /**
   * 生成表情浮层顶部的常驻条。
   * opts.onPick(id)：点击某张常驻图片时插入它（由调用方实现）。
   */
  function createStrip(opts) {
    opts = opts || {};
    var el = document.createElement('div');
    el.className = 'pcgp-strip';
    el.innerHTML =
      '<div class="pcgp-head">' +
        '<span class="pcgp-title">我的图库</span>' +
        '<button type="button" class="pcgp-manage" data-pcgp="manage">管理</button>' +
      '</div>' +
      '<div class="pcgp-row" data-pcgp="row"></div>';

    // 按下时保住编辑器焦点与选区，避免插入落点丢失
    el.addEventListener('mousedown', function (e) { e.preventDefault(); }, true);
    el.addEventListener('click', function (e) {
      var hit = e.target && e.target.closest ? e.target.closest('[data-pcgp]') : null;
      if (!hit) return;
      var kind = hit.getAttribute('data-pcgp');
      if (kind === 'manage') {
        e.preventDefault();
        e.stopPropagation();
        openManager();
        return;
      }
      if (kind === 'pick') {
        e.preventDefault();
        e.stopPropagation();
        var id = hit.getAttribute('data-id');
        if (id && typeof opts.onPick === 'function') opts.onPick(id);
      }
    });

    refreshStrip(el);
    // 先按缓存画出来，图盘列表回来后再补一次（比如图盘里删掉的图会显示不出来）
    loadFiles().then(function () { refreshStrip(el); }, function () { refreshStrip(el); });
    return el;
  }

  // ---------------------------- 「勾选 + 排序」设置窗 ----------------------------

  function managerHtml() {
    return '' +
      '<div class="pcgp-modal" role="dialog" aria-modal="true" aria-label="我的图库常驻设置">' +
        '<div class="pcgp-mhead">' +
          '<b>我的图库常驻</b>' +
          '<span class="pcgp-mcount" data-pcgp="pincount">0 / ' + MAX_PINS + '</span>' +
          '<button type="button" class="pcgp-x" data-pcgp="close" title="关闭" aria-label="关闭">×</button>' +
        '</div>' +
        '<div class="pcgp-mbody">' +
          '<div class="pcgp-msec">' +
            '<div class="pcgp-mlabel"><span>常驻顺序</span>' +
              '<span class="pcgp-msub">拖动排序，聚焦后 Alt + ←/→ 也可移动</span></div>' +
            '<div class="pcgp-pins" data-pcgp="pins"></div>' +
          '</div>' +
          '<div class="pcgp-msec">' +
            '<div class="pcgp-mlabel"><span>个人图盘</span>' +
              '<span class="pcgp-msub">点图片加入或移出常驻</span></div>' +
            '<div class="pcgp-files" data-pcgp="files"></div>' +
          '</div>' +
        '</div>' +
        '<div class="pcgp-mfoot">' +
          '<span class="pcgp-fhint" data-pcgp="tip">常驻设置保存在本机，编辑器与回复框共用</span>' +
          '<button type="button" class="pcgp-done" data-pcgp="close">完成</button>' +
        '</div>' +
      '</div>';
  }

  function openManager() {
    if (managerEl) return;
    var mask = document.createElement('div');
    mask.className = 'pcgp-mask';
    mask.innerHTML = managerHtml();
    document.body.appendChild(mask);
    managerEl = mask;

    var modal = mask.querySelector('.pcgp-modal');
    var pinsBox = mask.querySelector('[data-pcgp="pins"]');
    var filesBox = mask.querySelector('[data-pcgp="files"]');
    var countEl = mask.querySelector('[data-pcgp="pincount"]');
    var tipEl = mask.querySelector('[data-pcgp="tip"]');
    var tipDefault = tipEl ? tipEl.textContent : '';

    /** 底部提示位临时展示一条消息，随后恢复默认文案 */
    function flash(msg) {
      if (!tipEl) return;
      clearTimeout(tipTimer);
      tipEl.textContent = msg;
      tipEl.classList.add('is-warn');
      tipTimer = setTimeout(function () {
        tipEl.textContent = tipDefault;
        tipEl.classList.remove('is-warn');
      }, 2400);
    }

    function paintPins() {
      var pins = readPins();
      if (countEl) countEl.textContent = pins.length + ' / ' + MAX_PINS;
      if (!pins.length) {
        pinsBox.innerHTML = '<span class="pcgp-mstate">还没有常驻图片：在下方个人图盘里点选即可加入，最多 ' +
          MAX_PINS + ' 张。</span>';
        return;
      }
      pinsBox.innerHTML = pins.map(function (id) {
        return '<div class="pcgp-pin" draggable="true" tabindex="0" data-id="' + esc(id) + '" ' +
          'title="拖动排序，聚焦后 Alt + ←/→ 也可移动">' +
          '<img src="' + esc(thumbUrl(id)) + '" alt="" loading="lazy" draggable="false" />' +
          '<button type="button" class="pcgp-pin-x" data-pcgp="unpin" data-id="' + esc(id) + '" ' +
            'title="取消常驻" aria-label="取消常驻">×</button>' +
        '</div>';
      }).join('');
    }

    function paintFiles() {
      if (!filesBox) return;
      if (fetching && !filesCache.length) {
        filesBox.innerHTML = '<span class="pcgp-mstate">正在读取个人图盘…</span>';
        return;
      }
      if (filesError && !filesCache.length) {
        filesBox.innerHTML = '<span class="pcgp-mstate is-err">' + esc(filesError) + '</span>' +
          '<button type="button" class="pcgp-retry" data-pcgp="retry">重试</button>';
        return;
      }
      if (!filesCache.length) {
        filesBox.innerHTML = '<span class="pcgp-mstate">个人图盘还没有图片。</span>';
        return;
      }
      var pins = readPins();
      filesBox.innerHTML = filesCache.map(function (file) {
        var id = fileId(file);
        var on = pins.indexOf(id) >= 0;
        return '<button type="button" class="pcgp-file' + (on ? ' is-pinned' : '') + '" ' +
          'data-pcgp="file" data-id="' + esc(id) + '" title="' + (on ? '移出常驻' : '加入常驻') + '">' +
          '<img src="' + esc(thumbUrl(id)) + '" alt="" loading="lazy" draggable="false" />' +
          (on ? '<span class="pcgp-check" aria-hidden="true">✓</span>' : '') +
        '</button>';
      }).join('');
    }

    /** 只同步图盘网格里的选中态，避免每次勾选都重建整个网格（图片多时会丢滚动位置） */
    function syncFileMarks() {
      if (!filesBox) return;
      var pins = readPins();
      var cells = filesBox.querySelectorAll('.pcgp-file');
      for (var i = 0; i < cells.length; i++) {
        var id = cells[i].getAttribute('data-id');
        var on = pins.indexOf(id) >= 0;
        cells[i].classList.toggle('is-pinned', on);
        cells[i].title = on ? '移出常驻' : '加入常驻';
        var check = cells[i].querySelector('.pcgp-check');
        if (on && !check) {
          var mark = document.createElement('span');
          mark.className = 'pcgp-check';
          mark.setAttribute('aria-hidden', 'true');
          mark.textContent = '✓';
          cells[i].appendChild(mark);
        } else if (!on && check) {
          check.remove();
        }
      }
    }

    function repaint() {
      paintPins();
      syncFileMarks();
    }

    /** 图盘数据变化（首次加载 / 重试成功）时整块重画 */
    function paintAll() {
      paintFiles();
      paintPins();
    }

    function closeManager() {
      if (!managerEl) return;
      clearTimeout(tipTimer);
      managerEl.remove();
      managerEl = null;
      document.removeEventListener('keydown', onKey, true);
      refreshAllStrips();
    }

    function onKey(e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeManager();
    }

    // 点击：取消常驻 / 加入常驻 / 重试 / 关闭
    modal.addEventListener('click', function (e) {
      var hit = e.target && e.target.closest ? e.target.closest('[data-pcgp]') : null;
      if (!hit) return;
      var kind = hit.getAttribute('data-pcgp');
      if (kind === 'close') {
        closeManager();
        return;
      }
      if (kind === 'unpin') {
        removePin(hit.getAttribute('data-id'));
        repaint();
        return;
      }
      if (kind === 'file') {
        var res = togglePin(hit.getAttribute('data-id'));
        if (res.reason === 'max') flash('常驻最多 ' + MAX_PINS + ' 张，先取消一些再添加');
        repaint();
        return;
      }
      if (kind === 'retry') {
        filesError = '';
        paintFiles();
        loadFiles(true).then(paintAll, paintAll);
      }
    });

    // 拖动排序
    pinsBox.addEventListener('dragstart', function (e) {
      var pin = e.target && e.target.closest ? e.target.closest('.pcgp-pin') : null;
      if (!pin) return;
      dragId = pin.getAttribute('data-id') || '';
      try {
        e.dataTransfer.setData('text/plain', dragId);
        e.dataTransfer.effectAllowed = 'move';
      } catch (err) { /* 部分环境不支持 dataTransfer */ }
      pin.classList.add('is-drag');
    });
    pinsBox.addEventListener('dragover', function (e) {
      if (!dragId) return;
      var pin = e.target && e.target.closest ? e.target.closest('.pcgp-pin') : null;
      if (!pin) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (err) { /* noop */ }
    });
    pinsBox.addEventListener('drop', function (e) {
      if (!dragId) return;
      var pin = e.target && e.target.closest ? e.target.closest('.pcgp-pin') : null;
      if (pin) {
        e.preventDefault();
        var target = pin.getAttribute('data-id');
        if (target && target !== dragId) reorderPin(dragId, target);
      }
      dragId = '';
      repaint();
    });
    pinsBox.addEventListener('dragend', function () {
      dragId = '';
      var drag = pinsBox.querySelector('.pcgp-pin.is-drag');
      if (drag) drag.classList.remove('is-drag');
    });

    // 键盘排序：聚焦常驻图片后 Alt + ←/→ 左右移动
    pinsBox.addEventListener('keydown', function (e) {
      var pin = e.target && e.target.closest ? e.target.closest('.pcgp-pin') : null;
      if (!pin || !e.altKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      var id = pin.getAttribute('data-id');
      movePin(id, e.key === 'ArrowLeft' ? -1 : 1);
      repaint();
      // 移动后把焦点还给同一张图片，方便连续调整
      var again = pinsBox.querySelector('.pcgp-pin[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
      if (again) { try { again.focus(); } catch (err) { /* noop */ } }
    });

    // 点击遮罩关闭；同时阻止事件穿透到页面（编辑器 / 浮层自己的点击与快捷键）
    mask.addEventListener('click', function (e) {
      if (e.target === mask) closeManager();
    });
    ['mousedown', 'pointerdown', 'click', 'keydown', 'wheel'].forEach(function (name) {
      mask.addEventListener(name, function (e) { e.stopPropagation(); });
    });
    document.addEventListener('keydown', onKey, true);

    // 打开时先画常驻（本地数据），再拉图盘列表
    paintPins();
    paintFiles();
    loadFiles(true).then(paintAll, paintAll);
    try { modal.focus({ preventScroll: true }); } catch (e) { /* noop */ }
  }

  // ---------------------------- 样式 ----------------------------

  function injectStyle() {
    if (document.getElementById('pcgp-style')) return;
    var style = document.createElement('style');
    style.id = 'pcgp-style';
    style.textContent = [
      /* 常驻条：同时适配站点表情弹窗与回复框表情浮层 */
      '.pcgp-strip{--pcgp-text:var(--ui-text,#1c1d21);--pcgp-muted:var(--ui-text-muted,#65666d);',
      '  --pcgp-dim:var(--ui-text-dimmed,#8a8b92);--pcgp-border:var(--ui-border,rgba(23,24,28,.1));',
      '  --pcgp-soft:var(--ui-bg-accented,rgba(23,24,28,.045));--pcgp-primary:var(--ui-primary,#e5484d);',
      '  display:flex;flex-direction:column;gap:6px;padding:2px 0 8px;margin-bottom:6px;',
      '  border-bottom:1px solid var(--pcgp-border);}',
      '.pcgp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.pcgp-title{font-size:11.5px;font-weight:700;color:var(--pcgp-text);letter-spacing:.02em;}',
      '.pcgp-manage{height:22px;padding:0 9px;border:1px solid var(--pcgp-border);border-radius:var(--ps-r-pill);',
      '  background:transparent;color:var(--pcgp-muted);font:inherit;font-size:11px;line-height:1;',
      '  cursor:pointer;transition:color .22s cubic-bezier(.22,1,.36,1),border-color .22s,background .22s;}',
      '.pcgp-manage:hover{color:var(--pcgp-primary);border-color:var(--pcgp-primary);background:var(--pcgp-soft);}',
      '.pcgp-manage:active{transform:scale(.96);}',
      '.pcgp-row{display:flex;align-items:center;gap:5px;overflow-x:auto;overflow-y:hidden;',
      '  padding-bottom:2px;scrollbar-width:thin;}',
      '.pcgp-row::-webkit-scrollbar{height:4px;}',
      '.pcgp-row::-webkit-scrollbar-thumb{background:var(--pcgp-border);border-radius:var(--ps-r-pill);}',
      '.pcgp-thumb{flex:none;width:30px;height:30px;padding:0;border:1px solid var(--pcgp-border);',
      '  border-radius:var(--ps-r-sm);background:var(--pcgp-soft);overflow:hidden;cursor:pointer;',
      '  transition:border-color .22s,transform .18s cubic-bezier(.22,1,.36,1);}',
      '.pcgp-thumb img{width:100%;height:100%;object-fit:cover;display:block;}',
      '.pcgp-thumb:hover{border-color:var(--pcgp-primary);}',
      '.pcgp-thumb:active{transform:scale(.92);}',
      '.pcgp-empty{font-size:11px;line-height:1.5;color:var(--pcgp-dim);padding:2px 0;}',

      /* 设置窗 */
      '.pcgp-mask{--pcgp-bg:var(--ui-bg-elevated,#fff);--pcgp-text:var(--ui-text,#1c1d21);',
      '  --pcgp-muted:var(--ui-text-muted,#65666d);--pcgp-dim:var(--ui-text-dimmed,#8a8b92);',
      '  --pcgp-border:var(--ui-border,rgba(23,24,28,.1));--pcgp-soft:var(--ui-bg-accented,rgba(23,24,28,.045));',
      '  --pcgp-muted-bg:var(--ui-bg-muted,rgba(23,24,28,.03));--pcgp-primary:var(--ui-primary,#e5484d);',
      '  position:fixed;inset:0;z-index:2147483605;display:flex;align-items:center;justify-content:center;',
      '  padding:20px;background:rgba(8,10,16,.44);animation:pcgpFade .18s ease both;}',
      '.pcgp-modal{width:min(600px,100%);max-height:min(78vh,680px);display:flex;flex-direction:column;',
      '  background:var(--pcgp-bg);color:var(--pcgp-text);border:1px solid var(--pcgp-border);',
      '  border-radius:var(--ps-r-xl);box-shadow:0 24px 64px rgba(8,10,16,.3);overflow:hidden;outline:none;',
      '  animation:pcgpIn .26s cubic-bezier(.22,1,.36,1) both;font-size:13px;line-height:1.55;}',
      '.pcgp-mhead{flex:none;display:flex;align-items:center;gap:8px;padding:12px 16px;',
      '  border-bottom:1px solid var(--pcgp-border);}',
      '.pcgp-mhead b{font-size:14px;}',
      '.pcgp-mcount{margin-left:auto;font-size:11.5px;color:var(--pcgp-dim);font-variant-numeric:tabular-nums;}',
      '.pcgp-x{flex:none;width:26px;height:26px;border:0;border-radius:var(--ps-r-sm);background:transparent;',
      '  color:var(--pcgp-muted);font-size:17px;line-height:1;cursor:pointer;',
      '  transition:background .22s,color .22s;}',
      '.pcgp-x:hover{background:var(--pcgp-soft);color:var(--pcgp-text);}',
      '.pcgp-mbody{flex:1;min-height:0;overflow:auto;padding:12px 16px 16px;display:flex;',
      '  flex-direction:column;gap:14px;overscroll-behavior:contain;}',
      '.pcgp-msec{display:flex;flex-direction:column;gap:8px;}',
      '.pcgp-mlabel{display:flex;align-items:baseline;justify-content:space-between;gap:10px;',
      '  font-size:12px;font-weight:600;color:var(--pcgp-text);}',
      '.pcgp-msub{font-size:11px;font-weight:400;color:var(--pcgp-dim);}',
      '.pcgp-pins{display:flex;flex-wrap:wrap;gap:8px;min-height:64px;padding:8px;',
      '  border:1px dashed var(--pcgp-border);border-radius:var(--ps-r-lg);background:var(--pcgp-muted-bg);}',
      '.pcgp-pin{position:relative;width:52px;height:52px;border-radius:var(--ps-r-md);overflow:hidden;',
      '  border:2px solid transparent;cursor:grab;outline:none;',
      '  transition:border-color .2s,box-shadow .2s,transform .18s cubic-bezier(.22,1,.36,1);}',
      '.pcgp-pin:focus-visible{border-color:var(--pcgp-primary);',
      '  box-shadow:0 0 0 2px color-mix(in oklab,var(--pcgp-primary) 26%,transparent);}',
      '.pcgp-pin.is-drag{opacity:.55;transform:scale(.96);}',
      '.pcgp-pin img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;}',
      '.pcgp-pin-x{position:absolute;top:2px;right:2px;width:16px;height:16px;padding:0;border:0;',
      '  border-radius:var(--ps-r-circle);background:rgba(10,12,16,.62);color:#fff;font-size:11px;line-height:16px;',
      '  cursor:pointer;opacity:0;transition:opacity .18s;}',
      '.pcgp-pin:hover .pcgp-pin-x,.pcgp-pin:focus-within .pcgp-pin-x{opacity:1;}',
      '.pcgp-files{display:grid;grid-template-columns:repeat(auto-fill,minmax(62px,1fr));gap:6px;}',
      '.pcgp-file{position:relative;aspect-ratio:1;padding:0;border:1px solid var(--pcgp-border);',
      '  border-radius:var(--ps-r-md);overflow:hidden;background:var(--pcgp-soft);cursor:pointer;',
      '  transition:border-color .2s,box-shadow .2s,transform .18s cubic-bezier(.22,1,.36,1);}',
      '.pcgp-file img{width:100%;height:100%;object-fit:cover;display:block;}',
      '.pcgp-file:hover{border-color:var(--pcgp-primary);}',
      '.pcgp-file:active{transform:scale(.96);}',
      '.pcgp-file.is-pinned{border-color:var(--pcgp-primary);',
      '  box-shadow:0 0 0 2px color-mix(in oklab,var(--pcgp-primary) 24%,transparent);}',
      '.pcgp-check{position:absolute;right:3px;bottom:3px;width:16px;height:16px;border-radius:var(--ps-r-circle);',
      '  background:var(--pcgp-primary);color:#fff;font-size:11px;line-height:16px;text-align:center;}',
      '.pcgp-mstate{font-size:12px;line-height:1.6;color:var(--pcgp-muted);padding:4px 2px;}',
      '.pcgp-mstate.is-err{color:#e5484d;}',
      '.pcgp-retry{margin-left:8px;padding:0;border:0;background:transparent;color:var(--pcgp-primary);',
      '  font:inherit;font-size:12px;cursor:pointer;}',
      '.pcgp-mfoot{flex:none;display:flex;align-items:center;gap:12px;padding:10px 16px;',
      '  border-top:1px solid var(--pcgp-border);}',
      '.pcgp-fhint{flex:1;font-size:11.5px;line-height:1.5;color:var(--pcgp-dim);}',
      '.pcgp-fhint.is-warn{color:#e5484d;}',
      '.pcgp-done{flex:none;height:30px;padding:0 16px;border:1px solid var(--pcgp-primary);',
      '  border-radius:var(--ps-r-md);background:var(--pcgp-primary);color:#fff;font:inherit;font-size:12.5px;',
      '  font-weight:500;cursor:pointer;transition:filter .2s,transform .18s;}',
      '.pcgp-done:hover{filter:brightness(1.06);}',
      '.pcgp-done:active{transform:scale(.97);}',
      '@keyframes pcgpFade{from{opacity:0;}to{opacity:1;}}',
      '@keyframes pcgpIn{from{opacity:0;transform:scale(.96) translateY(6px);}',
      '  to{opacity:1;transform:scale(1) translateY(0);}}',
      '@media (prefers-reduced-motion:reduce){.pcgp-mask,.pcgp-modal{animation:none;}}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  injectStyle();

  window.PickScribeGallery = {
    createStrip: createStrip,
    refreshStrip: refreshStrip,
    refreshAllStrips: refreshAllStrips,
    openManager: openManager,
    loadFiles: loadFiles,
    invalidate: invalidate,
    readPins: readPins,
    togglePin: togglePin,
    MAX_PINS: MAX_PINS
  };
})();
