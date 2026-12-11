/**
 * 帖子关系图谱 —— 内容脚本（命名空间 pcx）
 *
 * 目标：把一个帖子的回复按 replyToPostNumber 还原成「从左到右的缩进树」，
 *      用固定位置 + 轻量景深代替力导向，打开就能看清哪条是主线、哪里分叉。
 *
 * 做法：
 *   1. 对外只暴露 window.PCOGraph.open(topicId)，同时监听 pco:open-graph 事件，
 *      浮层（overlay）与原站点帖子页共用同一个入口；
 *   2. 数据走站点自己的公开接口：/api/v1/topics/{id} 与 /posts?sort=earliest 游标翻页；
 *   3. 全屏对话框内渲染：卡片固定 260×112，层距 / 行距固定，父节点垂直居中于子节点之间；
 *   4. 贝塞尔连线用 1.5/z 反向补偿线宽，任何缩放级别下视觉线宽都不变；
 *   5. 缩放全程补间（滚轮以光标为锚点、按钮 / 适应视图走缓出补间），不做跳变；
 *   6. 卡片取色按用户头像抽主色（canvas 缩样 → 色相分桶 → 夹到可读区间），
 *      头像取不到时退回名字哈希色，绝不出现无色的卡片；
 *   7. 超过 8 层的子树先折叠成「+N」徽标，点开再全量展开。
 */

(() => {
  'use strict';

  // 同一隔离世界内只装一次
  if (window.PCOGraph) return;

  // ============================ 常量 ============================

  const ROOT_ID = 'pcx-root';

  /** 卡片与布局度量：与视觉稿保持一致，改这里即整体换密度 */
  const CARD_W = 260;
  const CARD_H = 112;
  const STEP_X = 356;     // 层距 = 卡宽 + 96
  const ROW_STEP = 132;   // 行距 = 卡高 + 20
  const MAX_DEPTH = 8;    // 默认折叠深度，点「+N」后全量展开

  /** 缩放区间与补间参数 */
  const ZOOM_MIN = 0.3;
  const ZOOM_MAX = 1.6;

  /** 回复接口是游标分页，逐页拉取，避免超大帖把图谱拖垮 */
  const PAGE_SIZE = 60;
  const MAX_POSTS = 500;

  const CLOSE_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path fill="currentColor" d="M10.586 12.001L4.929 6.344c-.359-.41-.404-1.01 0-1.414c.404-.405 1.005-.359 1.414 0L12 10.586l5.657-5.656c.409-.359 1.01-.404 1.414 0s.359 1.005 0 1.414l-5.657 5.657l5.657 5.656c.359.41.404 1.011 0 1.415s-1.005.359-1.414 0L12 13.415l-5.657 5.657c-.409.359-1.01.404-1.414 0s-.359-1.005 0-1.414Z"/>' +
    '</svg>';

  /** 文本选中：与浮层同一枚 I 形光标图标 */
  const SELECT_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">' +
    '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2">' +
    '<path d="M9 4h6M12 4v16M9 20h6"/></g></svg>';

  /** 导出：与浮层「下载」同一套描边笔画 */
  const DOWNLOAD_ICON =
    '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2">' +
    '<path d="M12 3.5v11"/><path d="m8 10.5 4 4 4-4"/>' +
    '<path d="M4 16v2.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V16"/></g>';

  // ============================ 工具 ============================

  const parser = new DOMParser();

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function absUrl(url) {
    if (!url) return '';
    try { return new URL(url, location.origin).href; } catch (e) { return ''; }
  }

  /** 用户对象取名字：username → nickname → displayName → name */
  function userName(user) {
    if (!user) return '';
    return String(
      user.username || user.nickname || user.displayName || user.name || user.display_name || ''
    ).trim();
  }

  /** 只有 id 时的兜底显示：截前 8 位，避免整段 uuid 撑破一行 */
  function shortId(id) {
    const s = String(id || '');
    return s.length > 10 ? s.slice(0, 8) : s;
  }

  function fmtCount(value) {
    const n = Number(value || 0);
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万';
    return String(n);
  }

  function timeAgo(value) {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 45) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
    return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
  }

  /** 正文 → 纯文本：用 DOMParser 解析，不触发任何图片 / 视频请求 */
  function plainText(html) {
    if (!html) return '';
    try {
      const doc = parser.parseFromString(String(html), 'text/html');
      return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
    } catch (e) {
      return '';
    }
  }

  async function fetchJson(url) {
    const res = await fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  // ============================ 头像取色 ============================

  const colorCache = new Map();   // 头像地址 → hsl 主色（空串表示抽不出彩色）

  function hashOf(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function hsl(h, s, l) {
    return 'hsl(' + Math.round(h) + ' ' + Math.round(s) + '% ' + Math.round(l) + '%)';
  }

  function fallbackColor(name) {
    return hsl(hashOf(String(name || '')) % 360, 56, 50);
  }

  /** 没有头像时的占位图：底色 + 两块异色图形，保证也有明确主色可抽 */
  const placeholderCache = new Map();
  function placeholderAvatar(name) {
    const key = String(name || '');
    if (placeholderCache.has(key)) return placeholderCache.get(key);
    const h = hashOf(key);
    const hue = h % 360;
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">' +
        '<rect width="64" height="64" fill="' + hsl(hue, 58, 52) + '"/>' +
        '<circle cx="26" cy="24" r="19" fill="' + hsl((hue + 42) % 360, 66, 42) + '"/>' +
        '<circle cx="47" cy="47" r="13" fill="' + hsl((hue + 196) % 360, 72, 68) + '"/>' +
      '</svg>';
    const uri = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    placeholderCache.set(key, uri);
    return uri;
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const l = (mx + mn) / 2;
    let h = 0;
    let s = 0;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (mx === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return [h, s * 100, l * 100];
  }

  /**
   * 从头像里抽主色：
   * 缩到 32×32 读像素 → 按 12° 色相分桶 → 丢掉灰 / 近黑 / 近白 →
   * 取权重最大的桶求均值 → 饱和度与亮度夹到色条可读区间
   */
  function extractColor(img) {
    const N = 32;
    const cv = document.createElement('canvas');
    cv.width = N;
    cv.height = N;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return '';
    try { ctx.drawImage(img, 0, 0, N, N); } catch (e) { return ''; }

    let data;
    try { data = ctx.getImageData(0, 0, N, N).data; } catch (e) { return ''; }

    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const c = rgbToHsl(r, g, b);
      const s = c[1] / 100;
      const l = c[2] / 100;
      if (s < 0.22 || l < 0.10 || l > 0.94) continue;   // 灰、黑、白不参与投票
      const key = Math.floor(c[0] / 12);
      let bk = buckets.get(key);
      if (!bk) { bk = { w: 0, r: 0, g: 0, b: 0 }; buckets.set(key, bk); }
      // 饱和度越高的像素权重越大，避免大片浅灰压过真正的彩色
      bk.w += 1 + s * 2;
      bk.r += r;
      bk.g += g;
      bk.b += b;
    }

    let best = null;
    buckets.forEach((v) => { if (!best || v.w > best.w) best = v; });
    if (!best) return '';

    const c = rgbToHsl(best.r / best.w, best.g / best.w, best.b / best.w);
    return hsl(c[0], Math.min(72, Math.max(46, c[1])), Math.min(58, Math.max(40, c[2])));
  }

  /** 预加载头像并取色，全部完成后再首帧渲染，色条不会闪一下 */
  function preloadColors(nodes) {
    const urls = [];
    nodes.forEach((n) => { if (n.avatar && urls.indexOf(n.avatar) < 0) urls.push(n.avatar); });
    return Promise.all(urls.map((url) => new Promise((resolve) => {
      if (colorCache.has(url)) { resolve(); return; }
      const img = new Image();
      img.onload = () => { colorCache.set(url, extractColor(img)); resolve(); };
      img.onerror = () => { colorCache.set(url, ''); resolve(); };
      img.src = url;
    })));
  }

  // ============================ 状态 ============================

  const G = {
    topicId: '',
    topicTitle: '',
    rootNode: null,
    byNo: new Map(),
    nodes: [],
    visible: [],
    maxDepth: MAX_DEPTH,
    graphW: 0,
    graphH: 0,
    focusNo: null,
    view: { z: 1, tx: 0, ty: 0 },
    zoomTarget: 1,
    zoomAnchor: null,
    anim: 0,
    drag: null,
    inertia: 0,
    moved: false,
    userTouched: false
  };

  let root = null;
  let el = null;
  let openSeq = 0;

  /** 文本选中模式：默认关闭，禁止划选；同一次会话内记忆 */
  let selectOn = false;
  let toastTimer = 0;
  let exportState = null;     // { url, blob, name, size }
  let exportSeq = 0;
  let previewFit = false;     // 原图预览：false = 100%，true = 适应窗口

  // ============================ 外壳 ============================

  function isOpen() {
    return !!(root && root.classList.contains('is-open'));
  }

  function ensureShell() {
    if (root && document.documentElement.contains(root)) return;

    root = document.createElement('div');
    root.id = ROOT_ID;
    root.innerHTML =
      '<div class="pcx-backdrop" data-pcx="close" aria-hidden="true"></div>' +
      '<section class="pcx-panel" role="dialog" aria-modal="true" aria-label="帖子关系图谱" tabindex="-1">' +
        '<header class="pcx-bar">' +
          '<div class="pcx-brand">' +
            '<b>帖子关系图谱</b>' +
            '<span data-pcx="meta"></span>' +
          '</div>' +
          '<div class="pcx-sp"></div>' +
          '<div class="pcx-zoom">' +
            '<button type="button" class="pcx-ibtn" data-pcx="zoom-out" title="缩小" aria-label="缩小">−</button>' +
            '<span class="pcx-pct" data-pcx="pct">100%</span>' +
            '<button type="button" class="pcx-ibtn" data-pcx="zoom-in" title="放大" aria-label="放大">+</button>' +
            '<button type="button" class="pcx-btn" data-pcx="fit">适应视图</button>' +
          '</div>' +
          '<button type="button" class="pcx-ibtn" data-pcx="select" title="文本选中模式" ' +
            'aria-pressed="false" aria-label="文本选中模式">' + SELECT_ICON + '</button>' +
          '<button type="button" class="pcx-btn" data-pcx="export" title="导出关系图谱为图片">' +
            '<span class="pcx-btn-ico">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">' + DOWNLOAD_ICON + '</svg>' +
            '</span>导出</button>' +
          '<button type="button" class="pcx-ibtn" data-pcx="close" title="关闭" aria-label="关闭">' +
            CLOSE_ICON +
          '</button>' +
        '</header>' +
        '<div class="pcx-vp" data-pcx="vp">' +
          '<div class="pcx-stage" data-pcx="stage">' +
            '<svg class="pcx-edges" data-pcx="edges" aria-hidden="true"></svg>' +
            '<div class="pcx-nodes" data-pcx="nodes"></div>' +
          '</div>' +
          '<div class="pcx-state" data-pcx="state" hidden></div>' +
          '<div class="pcx-hint" data-pcx="hint">拖拽平移 · <b>Ctrl/⌘ + 滚轮</b> 缩放 · 点节点高亮链路</div>' +
        '</div>' +
      '</section>' +
      // 导出层：结构参考帖子分享（头 / 预览 / 下载与复制）
      '<div class="pcx-export" data-pcx="export-layer" hidden>' +
        '<div class="pcx-export-backdrop" data-pcx="export-close" aria-hidden="true"></div>' +
        '<section class="pcx-export-card" role="dialog" aria-label="导出关系图谱">' +
          '<header class="pcx-export-head">' +
            '<b>导出关系图谱</b>' +
            '<span data-pcx="export-info"></span>' +
            '<button type="button" class="pcx-ibtn" data-pcx="export-close" ' +
              'title="关闭" aria-label="关闭">' + CLOSE_ICON + '</button>' +
          '</header>' +
          '<div class="pcx-export-body">' +
            '<div class="pcx-export-loading" data-pcx="export-loading">' +
              '<span class="pcx-spin" aria-hidden="true"></span>正在生成…' +
            '</div>' +
            '<img class="pcx-export-img" data-pcx="export-img" alt="关系图谱预览" hidden />' +
          '</div>' +
          '<footer class="pcx-export-foot">' +
            '<button type="button" class="pcx-btn" data-pcx="export-download">下载 PNG</button>' +
            '<button type="button" class="pcx-btn is-primary" data-pcx="export-copy">复制图片</button>' +
          '</footer>' +
        '</section>' +
      '</div>' +
      // 原图预览：点导出预览图打开，按 100% 显示，可切「适应窗口」
      '<div class="pcx-preview" data-pcx="preview-layer" hidden>' +
        '<div class="pcx-preview-scroll" data-pcx="preview-close">' +
          '<img class="pcx-preview-img" data-pcx="preview-img" alt="关系图谱原图" draggable="false" />' +
        '</div>' +
        '<div class="pcx-preview-bar">' +
          '<span data-pcx="preview-info"></span>' +
          '<span class="pcx-preview-hint">点击图片切换 100% / 适应窗口 · 点空白返回</span>' +
          '<button type="button" class="pcx-btn" data-pcx="preview-fit">适应窗口</button>' +
          '<button type="button" class="pcx-btn" data-pcx="preview-close">返回</button>' +
        '</div>' +
      '</div>' +
      '<div class="pcx-toast" data-pcx="toast" hidden></div>';

    document.body.appendChild(root);

    el = {
      panel: root.querySelector('.pcx-panel'),
      vp: root.querySelector('[data-pcx="vp"]'),
      stage: root.querySelector('[data-pcx="stage"]'),
      edges: root.querySelector('[data-pcx="edges"]'),
      nodes: root.querySelector('[data-pcx="nodes"]'),
      pct: root.querySelector('[data-pcx="pct"]'),
      meta: root.querySelector('[data-pcx="meta"]'),
      hint: root.querySelector('[data-pcx="hint"]'),
      state: root.querySelector('[data-pcx="state"]')
    };

    bind();
    if (selectOn) root.classList.add('is-select');
    paintSelect();
    if (selectOn && el.hint) el.hint.innerHTML = '文本选中已开启 · 可自由划选复制';
  }

  function bind() {
    root.addEventListener('click', (e) => {
      const actEl = e.target.closest('[data-pcx]');
      if (!actEl) return;
      const act = actEl.getAttribute('data-pcx');
      if (act === 'close') {
        e.preventDefault();
        close();
      } else if (act === 'select') {
        e.preventDefault();
        toggleSelect();
      } else if (act === 'export') {
        e.preventDefault();
        openExport();
      } else if (act === 'export-close') {
        e.preventDefault();
        closeExport();
      } else if (act === 'export-download') {
        e.preventDefault();
        downloadExport();
      } else if (act === 'export-copy') {
        e.preventDefault();
        copyExport();
      } else if (act === 'export-img') {
        e.preventDefault();
        openPreview();
      } else if (act === 'preview-img' || act === 'preview-fit') {
        e.preventDefault();
        togglePreviewFit();
      } else if (act === 'preview-close') {
        e.preventDefault();
        closePreview();
      } else if (act === 'retry') {
        e.preventDefault();
        open(G.topicId);
      } else if (act === 'zoom-in') {
        e.preventDefault();
        const r = el.vp.getBoundingClientRect();
        smoothZoom(G.zoomTarget * 1.25, r.width / 2, r.height / 2);
        G.userTouched = true;
      } else if (act === 'zoom-out') {
        e.preventDefault();
        const r = el.vp.getBoundingClientRect();
        smoothZoom(G.zoomTarget / 1.25, r.width / 2, r.height / 2);
        G.userTouched = true;
      } else if (act === 'fit') {
        e.preventDefault();
        fit();
        G.userTouched = true;
      }
    });

    el.nodes.addEventListener('click', onNodesClick);

    // 原图预览：点图片与操作栏以外的地方返回导出面板
    root.addEventListener('click', (e) => {
      const layer = root.querySelector('[data-pcx="preview-layer"]');
      if (!layer || layer.hidden) return;
      // 触发打开的这一次点击来自导出面板，不能在同一个事件里把预览层关掉
      if (!layer.contains(e.target)) return;
      if (e.target.closest('[data-pcx="preview-img"], .pcx-preview-bar')) return;
      closePreview();
    });

    el.vp.addEventListener('click', (e) => {
      if (G.moved) return;
      if (e.target.closest('.pcx-node')) return;
      if (!G.focusNo) return;
      G.focusNo = null;
      applyFocus(null);
    });

    el.vp.addEventListener('pointerdown', onPointerDown);
    el.vp.addEventListener('wheel', onWheel, { passive: false });

    window.addEventListener('resize', () => {
      if (isOpen() && !G.userTouched) initialView();
    });
  }

  // ============================ 打开 / 关闭 ============================

  async function open(topicId) {
    const id = String(topicId || '').trim();
    if (!id) return;

    ensureShell();
    document.documentElement.classList.add('pcx-lock');
    // 先让初始帧落地，再加 is-open，遮罩淡入与面板回正才会走出过渡
    root.classList.remove('is-open');
    void root.offsetWidth;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (root) root.classList.add('is-open');
      });
    });
    closeExport(true);

    const seq = ++openSeq;
    G.topicId = id;
    G.userTouched = false;
    G.zoomTarget = 1;
    cancelAnim();
    stopInertia();
    G.view.z = 1;
    G.view.tx = 0;
    G.view.ty = 0;
    apply();

    el.meta.textContent = '正在读取回复…';
    setStatus('loading', '正在读取回复…');

    if (el.panel && typeof el.panel.focus === 'function') el.panel.focus();

    try {
      const topic = await fetchJson('/api/v1/topics/' + encodeURIComponent(id));
      const posts = await loadPosts(id);
      if (seq !== openSeq) return;

      buildModel(topic, posts);
      await preloadColors(G.nodes);
      if (seq !== openSeq) return;

      render();
      applyFocus(null);
      setStatus('');
      el.meta.textContent = G.visible.length + ' 个节点 · 从左到右缩进树';
      initialView();
    } catch (err) {
      if (seq !== openSeq) return;
      el.meta.textContent = '读取失败';
      setStatus('error', (err && err.message) || String(err));
    }
  }

  function close() {
    if (!isOpen()) return;
    openSeq += 1;
    exportSeq += 1;
    root.classList.remove('is-open');
    document.documentElement.classList.remove('pcx-lock');
    cancelAnim();
    stopInertia();
    if (exportState && exportState.url) {
      try { URL.revokeObjectURL(exportState.url); } catch (e) { /* noop */ }
    }
    exportState = null;
    const node = root;
    setTimeout(() => {
      if (node && !node.classList.contains('is-open')) {
        node.remove();
        if (root === node) { root = null; el = null; }
      }
    }, 200);
  }

  /** 逐步翻页拉全部回复：接口按游标分页，页与页之间顺序取，最多 MAX_POSTS 条 */
  async function loadPosts(topicId) {
    const base = '/api/v1/topics/' + encodeURIComponent(topicId) + '/posts?limit=' +
      PAGE_SIZE + '&sort=earliest';
    const out = [];
    let cursor = '';
    for (let i = 0; i < 12 && out.length < MAX_POSTS; i++) {
      const page = await fetchJson(base + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      const items = (page && page.items) || [];
      if (!items.length) break;
      out.push.apply(out, items);
      const next = page && page.pageInfo && page.pageInfo.nextCursor;
      if (!next || next === cursor) break;
      cursor = next;
    }
    return out.slice(0, MAX_POSTS);
  }

  function setStatus(kind, text) {
    if (!el) return;
    if (!kind) {
      el.state.hidden = true;
      el.state.innerHTML = '';
      return;
    }
    el.state.hidden = false;
    if (kind === 'loading') {
      el.state.innerHTML = '<span class="pcx-spin" aria-hidden="true"></span><span>' + esc(text) + '</span>';
    } else {
      el.state.innerHTML =
        '<div class="pcx-state-box">' +
          '<strong>帖子关系图谱读取失败</strong>' +
          '<p>' + esc(text) + '</p>' +
          '<button type="button" class="pcx-btn" data-pcx="retry">重新加载</button>' +
        '</div>';
    }
  }

  // ============================ 数据 → 树 ============================

  function buildModel(topic, posts) {
    const first = topic && topic.firstPost ? topic.firstPost : null;
    const rawRoot = first || {
      id: (topic && topic.id) || '',
      postNumber: 1,
      author: (topic && topic.author) || null,
      cookedHtml: '',
      likeCount: (topic && topic.likeCount) || 0,
      createdAt: (topic && topic.createdAt) || ''
    };

    const make = (post, no, isRoot) => {
      const a = post.author || {};
      return {
        no: no,
        pid: isRoot ? 0 : (Number(post.replyToPostNumber) || 1),
        name: userName(a) || (a.id ? shortId(a.id) : (post.deleted ? '已删除用户' : '匿名用户')),
        avatar: absUrl(a.avatar && a.avatar.url),
        deleted: !!post.deleted,
        text: post.deleted
          ? '这条回复已被删除'
          : (plainText(post.cookedHtml) || (isRoot ? String((topic && topic.title) || '') : '')),
        likes: Number(isRoot && topic && topic.likeCount != null ? topic.likeCount : post.likeCount) || 0,
        time: timeAgo(post.createdAt || (isRoot && topic && topic.createdAt)),
        children: [],
        parent: null
      };
    };

    const nodes = [];
    const byNo = new Map();
    const rootNode = make(rawRoot, 1, true);
    byNo.set(1, rootNode);
    nodes.push(rootNode);

    (posts || []).forEach((post) => {
      const no = Number(post.postNumber);
      if (!no || byNo.has(no)) return;
      const node = make(post, no, false);
      byNo.set(no, node);
      nodes.push(node);
    });

    // 挂父：父楼删了 / 父楼不在本页时，直接挂回楼主，不让子树断在半空
    nodes.forEach((node) => {
      if (node === rootNode) return;
      const parent = node.pid && node.pid !== node.no ? byNo.get(node.pid) : null;
      const target = parent || rootNode;
      target.children.push(node);
      node.parent = target;
    });

    // 环或互相引用的节点从楼主出发不可达，补挂一次
    const reachable = new Set();
    (function walk(n) {
      if (reachable.has(n)) return;
      reachable.add(n);
      n.children.forEach(walk);
    })(rootNode);
    nodes.forEach((node) => {
      if (reachable.has(node)) return;
      rootNode.children.push(node);
      node.parent = rootNode;
    });

    nodes.forEach((node) => node.children.sort((a, b) => a.no - b.no));
    rootNode.children.sort((a, b) => a.no - b.no);

    G.rootNode = rootNode;
    G.byNo = byNo;
    G.nodes = nodes;
    G.focusNo = null;
    G.maxDepth = MAX_DEPTH;
    G.topicTitle = String((topic && topic.title) || '').trim();
  }

  // ============================ 布局 ============================

  function prepare() {
    G.visible = [];
    const shown = new Set();
    (function walk(n, depth, path) {
      if (shown.has(n)) return;
      shown.add(n);
      n.depth = depth;
      n.path = path.concat(n);
      n.collapsed = depth >= G.maxDepth && n.children.length > 0;
      n.vkids = depth < G.maxDepth ? n.children.filter((k) => !shown.has(k)) : [];
      G.visible.push(n);
      n.vkids.forEach((k) => walk(k, depth + 1, n.path));
    })(G.rootNode, 0, []);
  }

  function place() {
    let cursor = 0;
    (function walk(n) {
      n.x = n.depth * STEP_X;
      if (!n.vkids.length) {
        n.y = cursor * ROW_STEP;
        cursor += 1;
      } else {
        n.vkids.forEach(walk);
        const first = n.vkids[0];
        const last = n.vkids[n.vkids.length - 1];
        // 父节点垂直居中于首尾子节点之间，多条子边才不会歪
        n.y = (first.y + last.y) / 2;
      }
    })(G.rootNode);
    return cursor;
  }

  function render() {
    prepare();
    const rows = place();

    let dmax = 0;
    G.visible.forEach((n) => { if (n.depth > dmax) dmax = n.depth; });
    G.graphW = dmax * STEP_X + CARD_W;
    G.graphH = (rows - 1) * ROW_STEP + CARD_H;

    el.edges.setAttribute('width', G.graphW);
    el.edges.setAttribute('height', G.graphH);

    renderEdges();
    renderNodes();
  }

  function renderEdges() {
    let svg = '';
    G.visible.forEach((n) => {
      const p = n.parent;
      if (!p || p.depth === undefined) return;

      // 父卡右边中点 → 子卡左边中点
      const sx = p.x + CARD_W;
      const sy = p.y + CARD_H / 2;
      const ex = n.x;
      const ey = n.y + CARD_H / 2;
      // 0.45 让曲线中段最舒展；28 保底，父子距离近时不打结
      const k = Math.max((ex - sx) * 0.45, 28);

      svg += '<path data-for="' + n.no + '" d="M' + sx + ' ' + sy +
        ' C' + (sx + k) + ' ' + sy + ', ' + (ex - k) + ' ' + ey + ', ' + ex + ' ' + ey + '"/>';
    });
    el.edges.innerHTML = svg;
  }

  function renderNodes() {
    const html = G.visible.map((n, i) => {
      const uc = colorCache.get(n.avatar) || fallbackColor(n.name);
      const src = n.avatar || placeholderAvatar(n.name);
      return '<article class="pcx-node" data-no="' + n.no + '"' +
          ' style="left:' + n.x + 'px;top:' + n.y + 'px;' +
            '--i:' + Math.min(i, 24) + ';--uc:' + esc(uc) + '">' +
        '<span class="pcx-bar-uc"></span>' +
        (n.pid === 0 ? '<span class="pcx-root-tag">楼主</span>' : '') +
        '<div class="pcx-head">' +
          '<img class="pcx-ava" src="' + esc(src) + '" alt="" draggable="false" />' +
          '<span class="pcx-name">' + esc(n.name) + '</span>' +
          '<span class="pcx-no">#' + n.no + '</span>' +
        '</div>' +
        '<p class="pcx-body">' + esc(n.text || '（没有可显示的正文）') + '</p>' +
        '<div class="pcx-foot">' +
          '<span>♥ ' + esc(fmtCount(n.likes)) + '</span>' +
          '<span>↳ ' + n.children.length + '</span>' +
          '<span class="pcx-sp">' + esc(n.time) + '</span>' +
        '</div>' +
        (n.collapsed ? '<button type="button" class="pcx-more" data-expand="1">+' +
          countDesc(n) + '</button>' : '') +
      '</article>';
    }).join('');

    el.nodes.innerHTML = html;
  }

  function countDesc(n) {
    let c = 0;
    (function walk(x) {
      x.children.forEach((k) => { c += 1; walk(k); });
    })(n);
    return c;
  }

  // ============================ 焦点链路 ============================

  function applyFocus(no) {
    if (!el) return;
    const target = no ? G.byNo.get(no) : null;
    const set = target ? new Set(target.path) : null;

    Array.prototype.forEach.call(el.nodes.querySelectorAll('.pcx-node'), (card) => {
      const node = G.byNo.get(Number(card.getAttribute('data-no')));
      const on = !!set && set.has(node);
      card.classList.toggle('is-focus', on);
      card.classList.toggle('is-dim', !!set && !on);
    });

    Array.prototype.forEach.call(el.edges.querySelectorAll('path'), (p) => {
      const node = G.byNo.get(Number(p.getAttribute('data-for')));
      const on = !!set && set.has(node);
      p.classList.toggle('is-focus', on);
      p.classList.toggle('is-dim', !!set && !on);
    });
  }

  function onNodesClick(e) {
    if (G.moved) return;
    // 正在划选文字时不触发节点选中，避免复制动作打断阅读
    if (selectOn) {
      const sel = window.getSelection && window.getSelection();
      if (sel && String(sel).length) return;
    }

    const more = e.target.closest('[data-expand]');
    if (more) {
      e.stopPropagation();
      G.maxDepth = 99;
      render();
      applyFocus(G.focusNo);
      return;
    }

    const card = e.target.closest('.pcx-node');
    if (!card) return;
    const no = Number(card.getAttribute('data-no'));
    G.focusNo = G.focusNo === no ? null : no;
    applyFocus(G.focusNo);
  }

  // ============================ 视图变换 ============================

  function apply() {
    if (!el) return;
    el.stage.style.transform = 'translate3d(' + G.view.tx + 'px, ' + G.view.ty + 'px, 0) scale(' + G.view.z + ')';
    // 线宽反向补偿：缩放后视觉线宽始终是 1.5px
    el.edges.style.setProperty('--ew', (1.5 / G.view.z).toFixed(3) + 'px');
    el.pct.textContent = Math.round(G.view.z * 100) + '%';
  }

  function cancelAnim() {
    if (G.anim) cancelAnimationFrame(G.anim);
    G.anim = 0;
  }

  /** 以光标为锚点的指数逼近：每帧收敛 25%，锚点下的内容全程不漂移 */
  function smoothZoom(z, cx, cy) {
    cancelAnim();
    G.zoomTarget = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    G.zoomAnchor = { x: cx, y: cy, tx0: G.view.tx, ty0: G.view.ty, z0: G.view.z };
    G.anim = requestAnimationFrame(zoomFrame);
  }

  function zoomFrame() {
    const diff = G.zoomTarget - G.view.z;
    const done = Math.abs(diff) < 0.0015;
    const next = done ? G.zoomTarget : G.view.z + diff * 0.25;
    const k = next / G.zoomAnchor.z0;
    G.view.z = next;
    G.view.tx = G.zoomAnchor.x - (G.zoomAnchor.x - G.zoomAnchor.tx0) * k;
    G.view.ty = G.zoomAnchor.y - (G.zoomAnchor.y - G.zoomAnchor.ty0) * k;
    apply();
    G.anim = done ? 0 : requestAnimationFrame(zoomFrame);
  }

  /** 平移 + 缩放一起补间，用于「适应视图」，easeOutCubic 420ms */
  function tweenTo(z, tx, ty, dur) {
    cancelAnim();
    G.zoomTarget = z;
    const from = { z: G.view.z, tx: G.view.tx, ty: G.view.ty };
    const t0 = performance.now();
    (function frame() {
      const p = Math.min(1, (performance.now() - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      G.view.z = from.z + (z - from.z) * e;
      G.view.tx = from.tx + (tx - from.tx) * e;
      G.view.ty = from.ty + (ty - from.ty) * e;
      apply();
      G.anim = p < 1 ? requestAnimationFrame(frame) : 0;
    })();
  }

  function fit() {
    if (!el || !G.graphW || !G.graphH) return;
    const r = el.vp.getBoundingClientRect();
    const pad = 56;
    const z = Math.min(1, Math.max(ZOOM_MIN, Math.min(
      (r.width - pad * 2) / G.graphW,
      (r.height - pad * 2) / G.graphH
    )));
    tweenTo(z, (r.width - G.graphW * z) / 2, (r.height - G.graphH * z) / 2, 420);
  }

  /** 初始视图：90% 落在左上角，先看清最近几层；需要总览时再点「适应视图」 */
  function initialView() {
    if (!el) return;
    const r = el.vp.getBoundingClientRect();
    const z = 0.9;
    G.view.z = z;
    G.zoomTarget = z;
    G.view.tx = 72;
    G.view.ty = Math.max(0, (r.height - G.graphH * z) / 2);
    apply();
  }

  // ============================ 拖拽与滚轮 ============================

  function stopInertia() {
    if (G.inertia) cancelAnimationFrame(G.inertia);
    G.inertia = 0;
  }

  function startInertia(vx, vy) {
    stopInertia();
    (function step() {
      vx *= 0.93;
      vy *= 0.93;
      if (Math.abs(vx) < 0.06 && Math.abs(vy) < 0.06) { G.inertia = 0; return; }
      G.view.tx += vx;
      G.view.ty += vy;
      apply();
      G.inertia = requestAnimationFrame(step);
    })();
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    // 文本选中模式下不再拖动画布，否则一划就变成平移
    if (selectOn) return;
    stopInertia();
    // 一按住就停住缩放补间，视觉上像「抓住了」当前画面
    cancelAnim();
    G.zoomTarget = G.view.z;
    G.drag = {
      x: e.clientX,
      y: e.clientY,
      tx: G.view.tx,
      ty: G.view.ty,
      last: performance.now(),
      vx: 0,
      vy: 0
    };
    G.moved = false;
    el.vp.classList.add('is-dragging');
    // 不用 setPointerCapture：捕获后 click 会派发到视口，节点点击就收不到了
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
  }

  function onDragMove(e) {
    if (!G.drag) return;
    const now = performance.now();
    const nx = G.drag.tx + (e.clientX - G.drag.x);
    const ny = G.drag.ty + (e.clientY - G.drag.y);
    const dt = Math.max(8, now - G.drag.last);
    G.drag.vx = (nx - G.view.tx) / dt * 16;
    G.drag.vy = (ny - G.view.ty) / dt * 16;
    G.drag.last = now;
    G.view.tx = nx;
    G.view.ty = ny;
    if (Math.abs(e.clientX - G.drag.x) + Math.abs(e.clientY - G.drag.y) > 4) G.moved = true;
    apply();
  }

  function endDrag() {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    if (!G.drag) return;
    const vx = G.drag.vx;
    const vy = G.drag.vy;
    const moved = G.moved;
    G.drag = null;
    if (el) el.vp.classList.remove('is-dragging');
    if (moved) {
      G.userTouched = true;
      startInertia(vx, vy);
    }
  }

  function onWheel(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey) {
      const r = el.vp.getBoundingClientRect();
      // 以「目标缩放」为基准累乘，连续滚轮不会因为动画未结束而吃掉增量
      smoothZoom(G.zoomTarget * Math.exp(-e.deltaY * 0.0022), e.clientX - r.left, e.clientY - r.top);
    } else {
      G.view.tx -= e.deltaX;
      G.view.ty -= e.deltaY;
      apply();
    }
    G.userTouched = true;
  }

  // ============================ 键盘 ============================

  // 挂在 window 捕获阶段：图谱在前台时 Esc 只关当前层，不惊动浮层与站点
  window.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (previewOpen()) { closePreview(); return; }
    if (exportLayerOpen()) { closeExport(); return; }
    close();
  }, true);

  // ============================ 文本选中模式 ============================

  /** 默认禁止划选，开启后整层可自由选择与复制（同一次会话内记忆） */
  function toggleSelect() {
    if (!root) return;
    selectOn = !selectOn;
    root.classList.toggle('is-select', selectOn);
    paintSelect();
    if (el && el.hint) {
      el.hint.innerHTML = selectOn
        ? '文本选中已开启 · 可自由划选复制'
        : '拖拽平移 · <b>Ctrl/⌘ + 滚轮</b> 缩放 · 点节点高亮链路';
    }
    toast(selectOn ? '已开启文本选中，可自由划选复制' : '已关闭文本选中，避免误选');
  }

  function paintSelect() {
    if (!root) return;
    const btn = root.querySelector('[data-pcx="select"]');
    if (!btn) return;
    btn.classList.toggle('is-on', selectOn);
    btn.setAttribute('aria-pressed', selectOn ? 'true' : 'false');
    btn.title = selectOn ? '关闭文本选中' : '文本选中模式';
  }

  // ============================ 轻提示 ============================

  function toast(text, kind) {
    if (!root) return;
    const box = root.querySelector('[data-pcx="toast"]');
    if (!box) return;
    box.textContent = text;
    box.classList.toggle('is-err', kind === 'err');
    box.hidden = false;
    clearTimeout(toastTimer);
    requestAnimationFrame(() => box.classList.add('is-on'));
    toastTimer = setTimeout(() => {
      box.classList.remove('is-on');
      toastTimer = setTimeout(() => { box.hidden = true; }, 200);
    }, 1800);
  }

  // ============================ 导出关系图谱 ============================

  const EXPORT_PAD = 64;
  const exportImgCache = new Map();

  function exportEls() {
    if (!root) return null;
    return {
      layer: root.querySelector('[data-pcx="export-layer"]'),
      info: root.querySelector('[data-pcx="export-info"]'),
      img: root.querySelector('[data-pcx="export-img"]'),
      loading: root.querySelector('[data-pcx="export-loading"]')
    };
  }

  function exportLayerOpen() {
    const x = exportEls();
    return !!(x && x.layer && !x.layer.hidden);
  }

  function topicUrlText() {
    return location.host + '/forum/post/' + G.topicId;
  }

  function exportFileName() {
    const base = String(G.topicTitle || '帖子')
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    return (base || '帖子') + '-关系图谱.png';
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve) => {
      try {
        if (!canvas.toBlob) { resolve(null); return; }
        canvas.toBlob((b) => resolve(b), 'image/png');
      } catch (e) { resolve(null); }
    });
  }

  function loadExportImage(src) {
    if (!src) return Promise.resolve(null);
    if (exportImgCache.has(src)) return exportImgCache.get(src);
    const job = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth ? img : null);
      img.onerror = () => resolve(null);
      try { img.src = src; } catch (e) { resolve(null); }
    });
    exportImgCache.set(src, job);
    return job;
  }

  function exportNodeSrc(n) {
    const url = n.avatar;
    if (!url) return placeholderAvatar(n.name);
    // 跨域头像会污染画布，导致整张图编码失败：这类图退回色块
    return /^data:/i.test(url) || /^blob:/i.test(url) || url.indexOf(location.origin + '/') === 0
      ? url
      : '';
  }

  /** 导出用深拷贝：不改动当前折叠状态与画布坐标 */
  function cloneTree(node, seen) {
    if (!node || seen.has(node)) return null;
    seen.add(node);
    const copy = {
      no: node.no,
      pid: node.pid,
      name: node.name,
      text: node.text,
      likes: node.likes,
      time: node.time,
      avatar: node.avatar,
      color: colorCache.get(node.avatar) || fallbackColor(node.name),
      children: []
    };
    node.children.forEach((k) => {
      const c = cloneTree(k, seen);
      if (c) { c.parent = copy; copy.children.push(c); }
    });
    return copy;
  }

  /** 全量布局（不受当前折叠深度影响），返回节点、宽度与高度 */
  function layoutTree(rootCopy) {
    const nodes = [];
    const shown = new Set();
    (function walk(n, depth) {
      if (shown.has(n)) return;
      shown.add(n);
      n.depth = depth;
      n.vkids = n.children.filter((k) => !shown.has(k));
      nodes.push(n);
      n.vkids.forEach((k) => walk(k, depth + 1));
    })(rootCopy, 0);

    let cursor = 0;
    (function place(n) {
      n.x = n.depth * STEP_X;
      if (!n.vkids.length) {
        n.y = cursor * ROW_STEP;
        cursor += 1;
      } else {
        n.vkids.forEach(place);
        n.y = (n.vkids[0].y + n.vkids[n.vkids.length - 1].y) / 2;
      }
    })(rootCopy);

    let dmax = 0;
    nodes.forEach((n) => { if (n.depth > dmax) dmax = n.depth; });
    return {
      nodes: nodes,
      w: dmax * STEP_X + CARD_W,
      h: Math.max(CARD_H, (cursor - 1) * ROW_STEP + CARD_H)
    };
  }

  /** 导出配色直接取当前面板的解析值，深色主题导出也是深色 */
  function exportPalette() {
    const cs = getComputedStyle(el.panel);
    const card = el.nodes.querySelector('.pcx-node');
    const ccs = card ? getComputedStyle(card) : cs;
    const tag = el.nodes.querySelector('.pcx-root-tag');
    const edge = el.edges.querySelector('path');
    return {
      bg: cs.backgroundColor || '#ffffff',
      card: ccs.backgroundColor || '#ffffff',
      text: cs.color || '#1c1d21',
      border: ccs.borderTopColor || 'rgba(28, 29, 33, 0.1)',
      muted: getComputedStyle(el.pct).color || '#65666d',
      dim: el.hint ? getComputedStyle(el.hint).color : '#8a8b92',
      edge: edge ? getComputedStyle(edge).stroke : 'rgba(28, 29, 33, 0.24)',
      primary: tag ? getComputedStyle(tag).backgroundColor : '#fa322d',
      font: cs.fontFamily || 'system-ui, sans-serif'
    };
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  /** 逐字折行，最多 maxLines 行，末行补省略号 */
  function fitText(c, text, maxW, maxLines) {
    const chars = Array.from(String(text || ''));
    const lines = [];
    let line = '';
    for (let i = 0; i < chars.length; i++) {
      const test = line + chars[i];
      if (line && c.measureText(test).width > maxW) {
        lines.push(line);
        line = chars[i];
        if (lines.length === maxLines) break;
      } else {
        line = test;
      }
    }
    if (lines.length < maxLines && line) lines.push(line);
    if (lines.length === maxLines) {
      const used = lines.join('').length;
      if (used < chars.length) {
        let last = lines[maxLines - 1];
        while (last && c.measureText(last + '…').width > maxW) last = last.slice(0, -1);
        lines[maxLines - 1] = last + '…';
      }
    }
    return lines;
  }

  function drawExportEdges(c, L, pal, ox, oy) {
    c.strokeStyle = pal.edge;
    c.lineWidth = 1.5;
    c.lineCap = 'round';
    L.nodes.forEach((n) => {
      const p = n.parent;
      if (!p) return;
      const sx = ox + p.x + CARD_W;
      const sy = oy + p.y + CARD_H / 2;
      const ex = ox + n.x;
      const ey = oy + n.y + CARD_H / 2;
      const k = Math.max((ex - sx) * 0.45, 28);
      c.beginPath();
      c.moveTo(sx, sy);
      c.bezierCurveTo(sx + k, sy, ex - k, ey, ex, ey);
      c.stroke();
    });
  }

  function drawExportCard(c, n, pal, ox, oy, imgs) {
    const x = ox + n.x;
    const y = oy + n.y;

    roundRect(c, x, y, CARD_W, CARD_H, 12);
    c.fillStyle = pal.card;
    c.fill();
    c.lineWidth = 1;
    c.strokeStyle = pal.border;
    c.stroke();

    // 头像色条裁进圆角
    c.save();
    roundRect(c, x, y, CARD_W, CARD_H, 12);
    c.clip();
    c.fillStyle = n.color;
    c.fillRect(x, y, 3, CARD_H);
    c.restore();

    // 楼主标记
    if (n.pid === 0) {
      c.font = '600 10px ' + pal.font;
      const tagW = Math.ceil(c.measureText('楼主').width) + 12;
      const tagX = x + CARD_W - 10 - tagW;
      const tagY = y - 1;
      roundRect(c, tagX, tagY, tagW, 16, 4);
      c.fillStyle = pal.primary;
      c.fill();
      c.fillStyle = '#ffffff';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText('楼主', tagX + tagW / 2, tagY + 8);
      c.textAlign = 'left';
      c.textBaseline = 'alphabetic';
    }

    // 头像
    const img = imgs.get(exportNodeSrc(n));
    const ax = x + 15;
    const ay = y + 12;
    c.save();
    c.beginPath();
    c.arc(ax + 10, ay + 10, 10, 0, Math.PI * 2);
    c.closePath();
    c.clip();
    if (img) c.drawImage(img, ax, ay, 20, 20);
    else { c.fillStyle = n.color; c.fillRect(ax, ay, 20, 20); }
    c.restore();
    c.beginPath();
    c.arc(ax + 10, ay + 10, 10, 0, Math.PI * 2);
    c.strokeStyle = pal.border;
    c.lineWidth = 1;
    c.stroke();

    // 昵称与楼层
    c.fillStyle = pal.text;
    c.font = '650 12.5px ' + pal.font;
    c.textBaseline = 'middle';
    const name = (fitText(c, n.name, CARD_W - 94, 1)[0] || '');
    c.fillText(name, x + 42, ay + 10);

    c.fillStyle = pal.dim;
    c.font = '400 11.5px ' + pal.font;
    c.textAlign = 'right';
    c.fillText('#' + n.no, x + CARD_W - 12, ay + 10);
    c.textAlign = 'left';

    // 正文两行
    c.fillStyle = pal.muted;
    c.font = '400 13px ' + pal.font;
    c.textBaseline = 'alphabetic';
    fitText(c, n.text || '（没有可显示的正文）', CARD_W - 27, 2)
      .forEach((line, i) => c.fillText(line, x + 15, y + 53 + i * 19));

    // 指标行
    c.fillStyle = pal.dim;
    c.font = '400 11.5px ' + pal.font;
    c.fillText('♥ ' + fmtCount(n.likes), x + 15, y + 95);
    c.fillText('↳ ' + n.children.length, x + 59, y + 95);
    if (n.time) {
      c.textAlign = 'right';
      c.fillText(n.time, x + CARD_W - 12, y + 95);
      c.textAlign = 'left';
    }
  }

  async function drawExportNodes(c, L, pal, ox, oy) {
    const imgs = new Map();
    await Promise.all(L.nodes.map((n) => {
      const src = exportNodeSrc(n);
      return loadExportImage(src).then((img) => { if (img) imgs.set(src, img); });
    }));
    L.nodes.forEach((n) => drawExportCard(c, n, pal, ox, oy, imgs));
  }

  /** 把整张关系网画成分享图：小标签 + 标题 + 元信息 + 关系网 + 页脚 */
  async function buildExportCanvas() {
    const tree = cloneTree(G.rootNode, new Set());
    if (!tree) throw new Error('没有可导出的节点');
    const L = layoutTree(tree);
    const pal = exportPalette();

    const PAD = EXPORT_PAD;
    const W = Math.max(820, Math.ceil(L.w + PAD * 2));

    const mx = document.createElement('canvas').getContext('2d');
    mx.font = '650 26px ' + pal.font;
    const titleLines = fitText(mx, G.topicTitle || '帖子关系图谱', W - PAD * 2, 2);

    const titleTop = 98;
    const titleLine = 36;
    const metaTop = titleTop + titleLines.length * titleLine + 14;
    const headH = metaTop + 52;
    const footH = 84;
    const H = headH + L.h + footH;

    // 画布尺寸受浏览器上限约束：整体等比缩放，宁可小一点也不能开不出来
    const s = Math.max(0.12, Math.min(2, 14000 / W, 14000 / H, Math.sqrt(56e6 / (W * H))));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(W * s));
    cv.height = Math.max(1, Math.round(H * s));
    const c = cv.getContext('2d');
    c.scale(s, s);

    c.fillStyle = pal.bg;
    c.fillRect(0, 0, W, H);

    // 头部
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    c.fillStyle = pal.dim;
    c.font = '500 13px ' + pal.font;
    c.fillText('帖子关系图谱', PAD, 62);

    c.fillStyle = pal.text;
    c.font = '650 26px ' + pal.font;
    titleLines.forEach((line, i) => c.fillText(line, PAD, titleTop + i * titleLine));

    c.fillStyle = pal.muted;
    c.font = '400 14px ' + pal.font;
    c.fillText(Math.max(0, G.nodes.length - 1) + ' 条回复 · ' + L.nodes.length +
      ' 个节点 · ' + topicUrlText(), PAD, metaTop);

    c.strokeStyle = pal.border;
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(PAD, headH - 22);
    c.lineTo(W - PAD, headH - 22);
    c.stroke();

    // 关系网
    const ox = (W - L.w) / 2;
    const oy = headH;
    drawExportEdges(c, L, pal, ox, oy);
    await drawExportNodes(c, L, pal, ox, oy);

    // 页脚
    c.strokeStyle = pal.border;
    c.beginPath();
    c.moveTo(PAD, H - 64);
    c.lineTo(W - PAD, H - 64);
    c.stroke();

    c.fillStyle = pal.dim;
    c.font = '400 13px ' + pal.font;
    c.fillText(topicUrlText(), PAD, H - 28);
    c.textAlign = 'right';
    c.fillText('由 PickScribe 生成', W - PAD, H - 28);
    c.textAlign = 'left';

    return { canvas: cv, width: W, height: H };
  }

  async function openExport() {
    if (!G.rootNode) return;
    const x = exportEls();
    if (!x || !x.layer) return;
    x.layer.hidden = false;
    void x.layer.offsetWidth;
    x.layer.classList.add('is-on');
    x.img.hidden = true;
    x.img.removeAttribute('src');
    x.loading.hidden = false;
    x.info.textContent = '正在生成…';

    const seq = ++exportSeq;
    try {
      const res = await buildExportCanvas();
      if (seq !== exportSeq) return;
      const blob = await canvasToBlob(res.canvas);
      if (!blob) throw new Error('图片编码失败');
      if (seq !== exportSeq) return;
      if (exportState && exportState.url) {
        try { URL.revokeObjectURL(exportState.url); } catch (e) { /* noop */ }
      }
      const url = URL.createObjectURL(blob);
      exportState = {
        url: url,
        blob: blob,
        name: exportFileName(),
        size: res.canvas.width + '×' + res.canvas.height
      };
      x.img.src = url;
      x.img.hidden = false;
      x.loading.hidden = true;
      x.info.textContent = res.canvas.width + '×' + res.canvas.height + ' · ' +
        Math.max(1, Math.round(blob.size / 1024)) + ' KB';
    } catch (err) {
      if (seq !== exportSeq) return;
      x.loading.hidden = true;
      x.info.textContent = '生成失败';
      toast('导出失败：' + ((err && err.message) || err), 'err');
    }
  }

  function closeExport(immediate) {
    const x = exportEls();
    if (!x || !x.layer || x.layer.hidden) return;
    exportSeq += 1;
    closePreview(true);
    x.layer.classList.remove('is-on');
    if (immediate) { x.layer.hidden = true; return; }
    const layer = x.layer;
    setTimeout(() => {
      if (!layer.classList.contains('is-on')) layer.hidden = true;
    }, 200);
  }

  // ---------------------------- 原图预览（点击预览完整恢复） ----------------------------

  function previewEls() {
    if (!root) return null;
    return {
      layer: root.querySelector('[data-pcx="preview-layer"]'),
      img: root.querySelector('[data-pcx="preview-img"]'),
      info: root.querySelector('[data-pcx="preview-info"]'),
      fitBtn: root.querySelector('[data-pcx="preview-fit"]')
    };
  }

  function previewOpen() {
    const p = previewEls();
    return !!(p && p.layer && !p.layer.hidden);
  }

  /** 点导出预览图：原图按 100% 完整展开，再点图片切「适应窗口」 */
  function openPreview() {
    if (!exportState || !exportState.url) return;
    const p = previewEls();
    if (!p || !p.layer) return;
    p.img.src = exportState.url;
    p.info.textContent = exportState.name +
      (exportState.size ? ' · ' + exportState.size : '');
    previewFit = false;
    applyPreviewFit();
    p.layer.hidden = false;
    void p.layer.offsetWidth;
    p.layer.classList.add('is-on');
  }

  function closePreview(immediate) {
    const p = previewEls();
    if (!p || !p.layer || p.layer.hidden) return;
    p.layer.classList.remove('is-on');
    if (immediate) {
      p.layer.hidden = true;
      p.img.removeAttribute('src');
      return;
    }
    const layer = p.layer;
    setTimeout(() => {
      if (!layer.classList.contains('is-on')) {
        layer.hidden = true;
        p.img.removeAttribute('src');
      }
    }, 180);
  }

  function togglePreviewFit() {
    previewFit = !previewFit;
    applyPreviewFit();
  }

  function applyPreviewFit() {
    const p = previewEls();
    if (!p) return;
    p.layer.classList.toggle('is-fit', previewFit);
    if (p.fitBtn) p.fitBtn.textContent = previewFit ? '100%' : '适应窗口';
  }

  function downloadExport() {
    if (!exportState || !exportState.url) return;
    const a = document.createElement('a');
    a.href = exportState.url;
    a.download = exportState.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('关系图谱已下载');
  }

  async function copyExport() {
    if (!exportState || !exportState.blob) return;
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error('unsupported');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': exportState.blob })]);
      toast('关系图谱已复制到剪贴板');
    } catch (e) {
      toast('复制失败，请点「下载 PNG」保存', 'err');
    }
  }

  // ============================ 对外接口 ============================

  window.PCOGraph = {
    open: open,
    close: close
  };

  document.addEventListener('pco:open-graph', (e) => {
    const detail = (e && e.detail) || {};
    open(detail.topicId || detail.id);
  });
})();
