/* PickScribe 公式编辑器面板（共享模块）
 * 编辑页（pcr）与帖子浮层（pco）共用同一套 UI：
 *   预览 + 源码 + 符号面板 + 点击定位 + 行内/块级切换 + 浮动/分屏窗口形态。
 *
 * 设计约束：
 *   1) 面板只产出 TeX 字符串，插到哪由宿主通过 onCommit 决定，不直接操作任何编辑器 DOM；
 *   2) 分屏让位只做两件事：给 html 挂 pcr-math-split（+ --pcr-math-split-w）、给 fixed 顶栏补内边距，
 *      其余宿主的布局（浮层根节点是 fixed 全屏）靠监听 window 的 pcr:math-split 事件自己适配；
 *   3) TeX 永远是唯一真源，绝不从渲染后的 textContent 反推源码。
 *
 * 依赖：shared/math-kernel.js（window.PickScribeMath），样式在本文件注入（每 frame 一次）。
 */
(function () {
  'use strict';

  const NS = 'pcr';
  const STYLE_ID = NS + '-math-style';
  const MATH_PANEL_KEY = 'pcr_math_panel';   // 窗口形态：{ mode:'float'|'split', x, y, w }
  const MATH_SPLIT_MIN = 340;                // 分屏最窄宽度
  const MATH_SPLIT_W = 460;                  // 分屏默认宽度
  const MATH_COLORS = ['#e5484d', '#e8590c', '#f59f00', '#2f9e44', '#1c7ed6', '#7048e8', '#e64980', '#171717'];

  let pop = null;              // 当前面板根节点
  let watch = null;            // 兜底监听：面板被外部移除时把让位一起撤回
  let splitBars = [];          // 分屏时被临时让位的站点固定顶栏（{ el, pad }）
  let splitOn = false;         // 当前是否处于分屏让位
  let splitW = 0;              // 当前让位宽度（0 表示未分屏）
  let onCloseHook = null;      // 关闭回调（宿主用）
  let onDocDown = null;        // 点击面板外关闭
  let onWinResize = null;      // 视口变化

  /** 内核是否就绪（内容脚本顺序是 katex → 内核 → 面板，正常都在） */
  function kernel() {
    return window.PickScribeMath || null;
  }

  // ============================ 样式注入 ============================

  /**
   * 注入面板样式。
   * 令牌带三级回退：编辑页用 --pcr-*，浮层用 --pco-*，最后落到写死值，
   * 这样同一个面板在两套宿主里都能拿到正确的配色，不依赖 content.js 先注入。
   */
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const css = `
.${NS}-pop.${NS}-math{
  /* —— 配色令牌（宿主未定义时回退到浮层 / 默认值） —— */
  --pcr-accent:var(--ui-primary,var(--ui-accent,var(--pco-primary,#fa322d)));
  --pcr-accent-soft:var(--ui-accent-soft,color-mix(in oklab,var(--pcr-accent) 12%,transparent));
  --pcr-border:var(--ui-border,var(--pco-border,#d4dbe4));
  --pcr-surface:var(--ui-bg-elevated,var(--ui-surface,var(--pco-bg,#ffffff)));
  --pcr-canvas:var(--ui-bg-muted,var(--ui-canvas,var(--pco-soft,#f3f4f6)));
  --pcr-text:var(--ui-text,var(--ui-foreground,var(--pco-text,#171717)));
  --pcr-subtle:var(--ui-text-muted,var(--ui-muted,var(--pco-muted,#5f6875)));
  --pcr-surface-hover:color-mix(in oklab,var(--pcr-text) 7%,transparent);

  position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:10005;
  width:min(620px,calc(100vw - 28px));max-height:min(84vh,780px);padding:0;display:flex;flex-direction:column;
  overflow:hidden;box-sizing:border-box;transform-origin:center center;
  background:var(--pcr-surface);border:1px solid var(--pcr-border);border-radius:var(--ps-r-xl);
  box-shadow:0 24px 64px rgba(0,0,0,.22);color:var(--pcr-text);
  font-size:13px;line-height:1.5;pointer-events:auto;
  animation:${NS}MathIn .26s cubic-bezier(.16,1,.3,1) both;}
@keyframes ${NS}MathIn{
  from{opacity:0;transform:translate(-50%,-50%) translateY(10px) scale(.98);}
  to{opacity:1;transform:translate(-50%,-50%) translateY(0) scale(1);}
}
/* 浮动（可拖动）：坐标由内联 left / top 决定，取消居中用的 translate */
.${NS}-pop.${NS}-math.is-float{transform:none;animation:${NS}MathFade .18s ease both;}
@keyframes ${NS}MathFade{from{opacity:0;}to{opacity:1;}}
/* 分屏（停靠右侧）：贴满视口高度，宽度与页面让位共用 --pcr-math-split-w，
   拖动左边缘改宽度时两处同步，正文不会在面板下面留一条被压住的内容 */
.${NS}-pop.${NS}-math.is-split{left:auto;right:0;top:0;bottom:0;transform:none;height:auto;max-height:none;
  width:var(--${NS}-math-split-w,460px);border-radius:0;border-right:0;box-shadow:-12px 0 36px rgba(0,0,0,.16);
  animation:${NS}MathDock .3s cubic-bezier(.16,1,.3,1) both;}
@keyframes ${NS}MathDock{from{opacity:0;transform:translateX(26px);}to{opacity:1;transform:none;}}
/* 分屏时预览区吃掉剩余高度（符号表按内容高度、超出再滚动），避免右侧一长条空白 */
.${NS}-math.is-split .${NS}-math-preview{flex:1 1 auto;max-height:none;min-height:110px;}
.${NS}-math.is-split .${NS}-math-grid{flex:0 1 auto;max-height:none;min-height:0;}
.${NS}-math.is-split .${NS}-math-input{min-height:64px;max-height:180px;}
/* 分屏时左边缘的宽度拖拽热区（浮动窗口下不出现） */
.${NS}-math-resize{position:absolute;left:0;top:0;bottom:0;width:9px;z-index:4;cursor:ew-resize;touch-action:none;}
.${NS}-math-resize::after{content:'';position:absolute;left:0;top:50%;width:3px;height:36px;
  margin-top:-18px;border-radius:0 var(--ps-r-xs) var(--ps-r-xs) 0;background:var(--pcr-border);opacity:0;transition:opacity .2s;}
.${NS}-math:hover .${NS}-math-resize::after{opacity:.85;}
.${NS}-math-resize:hover::after,.${NS}-math-resize.is-on::after{opacity:1;background:var(--pcr-accent);}
.${NS}-pop.${NS}-math.is-float .${NS}-math-resize{display:none;}
/* 分屏时页面让位：body 是 auto 宽度，加右内边距即可让内容区整体收窄、重排；
   过渡节奏与面板入场一致，看起来是「面板推进来、内容顺势让开」 */
html.${NS}-math-split body{padding-right:var(--${NS}-math-split-w,460px) !important;
  transition:padding-right .3s cubic-bezier(.16,1,.3,1);}
/* 分屏时如果站点顶栏是 fixed，body 内边距管不到它，靠补内边距把右端内容推离面板 */
html.${NS}-math-split header[data-${NS}-math-push="1"]{transition:padding-right .3s cubic-bezier(.16,1,.3,1);}
/* 拖动宽度时关掉让位过渡：否则页面会追着上一次过渡跑，明显迟滞 */
html.${NS}-math-resizing body,
html.${NS}-math-resizing header[data-${NS}-math-push="1"]{transition:none !important;}
.${NS}-math-head{display:flex;align-items:center;gap:10px;padding:11px 14px;border-bottom:1px solid var(--pcr-border);
  cursor:move;user-select:none;touch-action:none;}
.${NS}-math.is-split .${NS}-math-head{cursor:default;}
.${NS}-math-grip{flex:none;display:inline-flex;align-items:center;justify-content:center;width:13px;height:18px;
  color:var(--pcr-subtle);opacity:.75;}
.${NS}-math-grip svg{width:13px;height:13px;}
.${NS}-dragging .${NS}-math-head{cursor:grabbing;}
.${NS}-math-tools{display:flex;align-items:center;gap:6px;margin-left:auto;}
.${NS}-math-dock{flex:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;
  border:0;background:transparent;color:var(--pcr-subtle);border-radius:var(--ps-r-sm);cursor:pointer;
  transition:background .18s,color .18s;}
.${NS}-math-dock:hover{background:var(--pcr-surface-hover);color:var(--pcr-text);}
.${NS}-math-dock.is-on{background:var(--pcr-accent-soft);color:var(--pcr-accent);}
.${NS}-math-dock svg{width:15px;height:15px;}
.${NS}-math-title{font-size:13px;font-weight:600;color:var(--pcr-text);}
.${NS}-math-seg{display:inline-flex;padding:2px;gap:2px;background:var(--pcr-canvas);border-radius:var(--ps-r-md);}
.${NS}-math-seg button{border:0;background:transparent;color:var(--pcr-subtle);font-size:12px;
  padding:3px 10px;border-radius:var(--ps-r-sm);cursor:pointer;transition:background .18s,color .18s;}
.${NS}-math-seg button.is-on{background:var(--pcr-surface);color:var(--pcr-text);box-shadow:0 1px 3px rgba(0,0,0,.12);}
.${NS}-math-x{margin-left:0;border:0;background:transparent;color:var(--pcr-subtle);font-size:19px;
  line-height:1;cursor:pointer;padding:0 2px;border-radius:var(--ps-r-sm);}
.${NS}-math-x:hover{background:var(--pcr-surface-hover);color:var(--pcr-text);}
.${NS}-math-preview{position:relative;flex:none;min-height:96px;max-height:34vh;overflow:auto;
  display:flex;align-items:center;justify-content:center;padding:18px 16px;background:var(--pcr-canvas);}
.${NS}-math-canvas{font-size:19px;line-height:1.9;max-width:100%;}
.${NS}-math-canvas .katex-display{margin:0;}
.${NS}-math-hits{position:absolute;inset:0;cursor:text;}
.${NS}-math-caret{position:absolute;display:none;border-radius:var(--ps-r-xs);pointer-events:none;
  background:var(--pcr-accent-soft);box-shadow:inset 0 0 0 1px var(--pcr-accent);}
.${NS}-math-empty{position:absolute;inset:0;display:none;align-items:center;justify-content:center;
  font-size:12.5px;color:var(--pcr-subtle);pointer-events:none;}
.${NS}-math.is-empty .${NS}-math-empty{display:flex;}
.${NS}-math-src{border-top:1px solid var(--pcr-border);}
.${NS}-math-input{display:block;width:100%;box-sizing:border-box;border:0;outline:none;resize:none;
  min-height:52px;max-height:110px;padding:10px 14px;background:var(--pcr-surface);color:var(--pcr-text);
  font:12.5px/1.75 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
.${NS}-math-input::placeholder{color:var(--pcr-subtle);}
.${NS}-math-err{display:none;padding:0 14px 8px;font-size:11.5px;line-height:1.6;color:#e5484d;
  background:var(--pcr-surface);word-break:break-all;}
.${NS}-math-err.is-show{display:block;}
/* 暗色：令牌由宿主主题提供，这里只提亮错误色，避免深底上读不清 */
@media (prefers-color-scheme:dark){
  .${NS}-math-err{color:#ff6b6b;}
}
.${NS}-math-tabs{display:flex;flex-wrap:wrap;gap:2px;padding:8px 12px 0;border-top:1px solid var(--pcr-border);}
.${NS}-math-tab{border:1px solid transparent;background:transparent;color:var(--pcr-subtle);
  font-size:12px;padding:3px 9px;border-radius:var(--ps-r-sm);cursor:pointer;}
.${NS}-math-tab:hover{background:var(--pcr-surface-hover);color:var(--pcr-text);}
.${NS}-math-tab.is-on{background:var(--pcr-accent-soft);border-color:var(--pcr-accent);color:var(--pcr-accent);}
.${NS}-math-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(62px,1fr));gap:6px;
  padding:8px 12px;max-height:168px;overflow:auto;}
.${NS}-math-cell{height:36px;display:flex;align-items:center;justify-content:center;overflow:hidden;
  border:1px solid var(--pcr-border);border-radius:var(--ps-r-md);background:var(--pcr-surface);color:var(--pcr-text);
  cursor:pointer;padding:0 6px;font-size:12px;transition:border-color .16s,background .16s;}
.${NS}-math-cell:hover{border-color:var(--pcr-accent);background:var(--pcr-accent-soft);}
.${NS}-math-cell .katex{font-size:.92em;}
.${NS}-math-colors{display:flex;align-items:center;gap:6px;padding:0 12px 10px;}
.${NS}-math-colors span{font-size:11.5px;color:var(--pcr-subtle);}
.${NS}-math-dot{width:16px;height:16px;border-radius:var(--ps-r-xs);border:1px solid var(--pcr-border);cursor:pointer;
  transition:transform .18s cubic-bezier(.22,1,.36,1);}
.${NS}-math-dot:hover{transform:scale(1.15);}
.${NS}-math-foot{display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid var(--pcr-border);}
.${NS}-math-hint{font-size:11.5px;color:var(--pcr-subtle);line-height:1.5;margin-right:auto;}
.${NS}-math-btn{border:1px solid var(--pcr-border);background:var(--pcr-surface);color:var(--pcr-text);
  font-size:12.5px;padding:6px 14px;border-radius:var(--ps-r-md);cursor:pointer;flex:none;white-space:nowrap;
  transition:background .18s,border-color .18s;}
.${NS}-math-btn:hover{background:var(--pcr-surface-hover);}
.${NS}-math-btn.is-primary{background:var(--pcr-accent);border-color:var(--pcr-accent);color:#fff;}
.${NS}-math-btn.is-primary:hover{filter:brightness(1.06);}
@media (max-width:520px){
  .${NS}-math-grid{grid-template-columns:repeat(auto-fill,minmax(54px,1fr));max-height:132px;}
  .${NS}-math-hint{display:none;}
}`;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  // ============================ 窗口形态记忆 ============================

  /** 读取上次的窗口形态（损坏数据一律回落到浮动居中） */
  function readPanel() {
    const def = { mode: 'float', x: 0, y: 0, w: MATH_SPLIT_W };
    try {
      const raw = JSON.parse(localStorage.getItem(MATH_PANEL_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return def;
      return {
        mode: raw.mode === 'split' ? 'split' : 'float',
        x: typeof raw.x === 'number' ? raw.x : 0,
        y: typeof raw.y === 'number' ? raw.y : 0,
        w: typeof raw.w === 'number' ? raw.w : MATH_SPLIT_W
      };
    } catch (e) { return def; }
  }

  /** 记住窗口形态（只覆盖传入的字段） */
  function savePanel(patch) {
    const next = Object.assign(readPanel(), patch || {});
    try { localStorage.setItem(MATH_PANEL_KEY, JSON.stringify(next)); } catch (e) { /* 忽略写入失败 */ }
    return next;
  }

  /** 分屏最大宽度：不超过视口 66% 与 760px，避免把正文挤得没法读 */
  function splitMax() {
    return Math.max(MATH_SPLIT_MIN, Math.min(760, Math.round(window.innerWidth * 0.66)));
  }

  /**
   * 分屏让位：body 加右内边距把正文整体收窄（auto 宽度会自然重排，不会横向溢出）。
   * 站点顶栏若是 position:fixed，body 内边距管不到它，这里补一份内边距把右端内容推离面板。
   * 关闭 / 切回浮动时逐一复原，避免把页面永久挤窄。
   * 另外派发 pcr:math-split 事件，让 fixed 布局的宿主（帖子浮层）自己让位。
   */
  function setSplitPush(on, width, opts) {
    const root = document.documentElement;
    const w = Math.max(MATH_SPLIT_MIN, Math.round(width || MATH_SPLIT_W));
    const wasOn = splitOn;
    const wasW = splitW;
    if (!on) {
      root.classList.remove(NS + '-math-split');
      root.style.removeProperty('--' + NS + '-math-split-w');
      if (splitOn) {
        splitBars.forEach((it) => {
          it.el.style.paddingRight = it.pad;
          it.el.removeAttribute('data-' + NS + '-math-push');
        });
        splitBars = [];
      }
      splitOn = false;
      splitW = 0;
    } else {
      root.style.setProperty('--' + NS + '-math-split-w', w + 'px');
      root.classList.add(NS + '-math-split');
      splitOn = true;
      splitW = w;
      if (!opts || opts.pushHeaders !== false) {
        document.querySelectorAll('header[role="banner"]').forEach((el) => {
          if (getComputedStyle(el).position !== 'fixed') return;   // 文档流里的顶栏已被 body 内边距带动
          let rec = splitBars.filter((x) => x.el === el)[0];
          if (!rec) { rec = { el, pad: el.style.paddingRight }; splitBars.push(rec); }
          el.setAttribute('data-' + NS + '-math-push', '1');
          el.style.paddingRight = w + 'px';
        });
      }
    }
    // 只在状态真的变化时通知宿主（打开面板时的关闭清理、切回浮动都会走到这里）
    if (splitOn !== wasOn || (splitOn && splitW !== wasW)) {
      try {
        window.dispatchEvent(new CustomEvent('pcr:math-split', { detail: { on: splitOn, width: splitW } }));
      } catch (e) { /* 老浏览器不支持 CustomEvent 时忽略 */ }
    }
  }

  // ============================ 面板 ============================

  /** 关闭公式编辑器（分屏的话把页面让位一并撤回） */
  function close() {
    if (watch) { watch.disconnect(); watch = null; }
    if (onDocDown) { document.removeEventListener('mousedown', onDocDown); onDocDown = null; }
    if (onWinResize) { window.removeEventListener('resize', onWinResize); onWinResize = null; }
    setSplitPush(false);
    document.documentElement.classList.remove(NS + '-math-resizing');
    document.body.classList.remove(NS + '-dragging');
    if (pop) pop.remove();
    pop = null;
    const cb = onCloseHook;
    onCloseHook = null;
    if (cb) { try { cb(); } catch (e) { /* 宿主回调异常不影响清理 */ } }
  }

  /**
   * 打开公式编辑器。
   * opts.tex          初始 TeX（选中文字 / 已有公式回填）
   * opts.display      是否块级
   * opts.onCommit     (tex, display) => void，必填；面板自身不碰编辑器
   * opts.onClose      关闭后的回调（可选）
   * opts.allowSplit   是否允许分屏（默认允许）
   * opts.pushHeaders  分屏时是否给站点 fixed 顶栏补内边距（浮层传 false）
   * opts.zIndex      自定义层级（浮层要盖在自己的根节点之上）
   * opts.title       面板标题
   * opts.hint        底部提示文案
   * opts.okText      主按钮文案
   * @returns {boolean} 是否成功打开（内核缺失时返回 false）
   */
  function open(opts) {
    const K = kernel();
    if (!K) return false;
    close();   // 已有一个公式窗口时先关掉，避免叠两层
    injectStyles();

    const o = opts || {};
    const commitCb = typeof o.onCommit === 'function' ? o.onCommit : function () {};
    onCloseHook = typeof o.onClose === 'function' ? o.onClose : null;
    const allowSplit = o.allowSplit !== false;
    const pushHeaders = o.pushHeaders !== false;

    let mode = o.display ? 'block' : 'inline';
    const container = o.container || document.body;

    const popEl = document.createElement('div');
    popEl.className = NS + '-pop ' + NS + '-math is-empty';
    popEl.innerHTML =
      '<div class="' + NS + '-math-head" title="按住拖动窗口' + (allowSplit ? '，双击切换分屏' : '') + '">' +
        '<span class="' + NS + '-math-grip" aria-hidden="true">' +
          '<svg viewBox="0 0 16 16" fill="currentColor">' +
            '<circle cx="5.2" cy="4" r="1.15"/><circle cx="10.8" cy="4" r="1.15"/>' +
            '<circle cx="5.2" cy="8" r="1.15"/><circle cx="10.8" cy="8" r="1.15"/>' +
            '<circle cx="5.2" cy="12" r="1.15"/><circle cx="10.8" cy="12" r="1.15"/>' +
          '</svg>' +
        '</span>' +
        '<span class="' + NS + '-math-title">' + (o.title || '公式编辑器') + '</span>' +
        '<div class="' + NS + '-math-tools">' +
          '<div class="' + NS + '-math-seg">' +
            '<button type="button" data-mode="inline">行内</button>' +
            '<button type="button" data-mode="block">块级</button>' +
          '</div>' +
          (allowSplit
            ? '<button type="button" class="' + NS + '-math-dock" title="分屏显示：停靠右侧，正文自动让位">' +
                '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">' +
                  '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M10 3v10"/>' +
                '</svg>' +
              '</button>'
            : '') +
          '<button type="button" class="' + NS + '-math-x" title="关闭（Esc）">×</button>' +
        '</div>' +
      '</div>' +
      '<div class="' + NS + '-math-preview">' +
        '<div class="' + NS + '-math-canvas"></div>' +
        '<div class="' + NS + '-math-caret"></div>' +
        '<div class="' + NS + '-math-hits" title="点一下定位到源码"></div>' +
        '<div class="' + NS + '-math-empty">在下方输入 TeX，或点选下方符号</div>' +
      '</div>' +
      '<div class="' + NS + '-math-src">' +
        '<textarea class="' + NS + '-math-input" spellcheck="false" rows="2" ' +
          'placeholder="例如：\\frac{a}{b} + \\sqrt{x}，支持粘贴 $...$ / $$...$$"></textarea>' +
        '<div class="' + NS + '-math-err"></div>' +
      '</div>' +
      '<div class="' + NS + '-math-tabs"></div>' +
      '<div class="' + NS + '-math-grid"></div>' +
      '<div class="' + NS + '-math-colors"><span>上色</span></div>' +
      '<div class="' + NS + '-math-foot">' +
        '<span class="' + NS + '-math-hint">' + (o.hint || '点预览里的符号可定位源码 · Tab 跳占位 · Ctrl+Enter 插入') + '</span>' +
        '<button type="button" class="' + NS + '-math-btn" data-act="cancel">取消</button>' +
        '<button type="button" class="' + NS + '-math-btn is-primary" data-act="ok">' + (o.okText || '插入公式') + '</button>' +
      '</div>' +
      '<div class="' + NS + '-math-resize" title="拖动调整宽度"></div>';
    if (o.zIndex) popEl.style.zIndex = String(o.zIndex);
    container.appendChild(popEl);
    pop = popEl;

    // 兜底：站点重渲染 / 路由切换把面板摘掉时，让位样式不能留在页面里
    watch = new MutationObserver(() => {
      if (pop && !pop.isConnected) close();
    });
    watch.observe(container, { childList: true });

    // —— 窗口形态：浮动（可拖动）/ 分屏（停靠右侧 + 页面让位）——
    let panel = readPanel();
    if (!allowSplit) panel.mode = 'float';
    let dragging = null;
    let resizing = false;
    const head = pop.querySelector('.' + NS + '-math-head');
    const dockBtn = pop.querySelector('.' + NS + '-math-dock');
    const resizeBar = pop.querySelector('.' + NS + '-math-resize');

    /** 同步分屏按钮的选中态与提示 */
    function syncDockBtn() {
      if (!dockBtn) return;
      const on = panel.mode === 'split';
      dockBtn.classList.toggle('is-on', on);
      dockBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      dockBtn.title = on ? '退出分屏，回到浮动窗口（双击标题栏同样可切换）'
        : '分屏显示：停靠右侧，正文自动让位';
    }

    /** 分屏宽度：夹在允许范围内，同时写进 CSS 变量（面板宽度与页面让位用的是同一个值） */
    function applySplitWidth(w) {
      const next = Math.max(MATH_SPLIT_MIN, Math.min(splitMax(), Math.round(w)));
      panel.w = next;
      setSplitPush(true, next, { pushHeaders });
      return next;
    }

    /** 切到分屏：停靠右侧，页面把位置让出来 */
    function toSplit() {
      pop.classList.remove('is-float');
      pop.classList.add('is-split');
      pop.style.left = '';
      pop.style.top = '';
      panel.mode = 'split';
      applySplitWidth(panel.w);
      syncDockBtn();
      savePanel({ mode: 'split', w: panel.w });
    }

    /** 切回浮动：按上次拖到的位置恢复，并撤掉页面让位 */
    function toFloat(x, y) {
      pop.classList.remove('is-split');
      pop.classList.add('is-float');
      setSplitPush(false);
      panel.mode = 'float';
      syncDockBtn();
      // 先落到 0,0 再量尺寸，避免读到分屏态的盒子
      pop.style.left = '0px';
      pop.style.top = '0px';
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const gap = 8;
      const sx = (typeof x === 'number' && x > 0) ? x : panel.x;
      const sy = (typeof y === 'number' && y > 0) ? y : panel.y;
      const left = Math.max(gap, Math.min(sx > 0 ? sx : Math.round((vw - w) / 2), vw - w - gap));
      const top = Math.max(gap, Math.min(sy > 0 ? sy : Math.round((vh - h) / 2), vh - h - gap));
      pop.style.left = left + 'px';
      pop.style.top = top + 'px';
      panel.x = left;
      panel.y = top;
      savePanel({ mode: 'float', x: left, y: top });
    }

    /** 浮动 / 分屏切换（双击标题栏或点分屏按钮） */
    function toggleSplit() {
      if (!allowSplit) return;
      if (panel.mode === 'split') toFloat(); else toSplit();
    }

    // 标题栏拖动：按钮 / 输入框上不触发，拖动中始终夹在视口内
    head.addEventListener('pointerdown', (e) => {
      if (panel.mode === 'split') return;
      if (e.button !== 0 || !e.isPrimary) return;
      if (e.target.closest('button, input, textarea, a')) return;
      const r = pop.getBoundingClientRect();
      dragging = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      document.body.classList.add(NS + '-dragging');
      try { head.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const gap = 8;
      pop.style.left = Math.max(gap, Math.min(e.clientX - dragging.dx, vw - w - gap)) + 'px';
      pop.style.top = Math.max(gap, Math.min(e.clientY - dragging.dy, vh - h - gap)) + 'px';
    });
    /** 结束拖动并记住位置 */
    function endMathDrag() {
      if (!dragging) return;
      dragging = null;
      document.body.classList.remove(NS + '-dragging');
      const r = pop.getBoundingClientRect();
      panel.x = Math.round(r.left);
      panel.y = Math.round(r.top);
      savePanel({ x: panel.x, y: panel.y });
    }
    head.addEventListener('pointerup', endMathDrag);
    head.addEventListener('pointercancel', endMathDrag);
    head.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      toggleSplit();
    });

    // 分屏左边缘拖动改宽度
    resizeBar.addEventListener('pointerdown', (e) => {
      if (panel.mode !== 'split') return;
      resizing = true;
      resizeBar.classList.add('is-on');
      document.body.classList.add(NS + '-dragging');
      document.documentElement.classList.add(NS + '-math-resizing');
      try { resizeBar.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      e.preventDefault();
      e.stopPropagation();
    });
    resizeBar.addEventListener('pointermove', (e) => {
      if (!resizing) return;
      applySplitWidth(window.innerWidth - e.clientX);
    });
    /** 结束拖动宽度并记住 */
    function endMathResize() {
      if (!resizing) return;
      resizing = false;
      resizeBar.classList.remove('is-on');
      document.body.classList.remove(NS + '-dragging');
      document.documentElement.classList.remove(NS + '-math-resizing');
      savePanel({ w: panel.w });
    }
    resizeBar.addEventListener('pointerup', endMathResize);
    resizeBar.addEventListener('pointercancel', endMathResize);

    // 视口变化：分屏宽度重新夹取；浮动位置下次打开时自动回收进视口
    onWinResize = () => {
      if (!pop) return;
      if (panel.mode === 'split') applySplitWidth(panel.w);
    };
    window.addEventListener('resize', onWinResize);

    if (dockBtn) {
      dockBtn.addEventListener('mousedown', (e) => e.preventDefault());
      dockBtn.addEventListener('click', toggleSplit);
    }
    if (panel.mode === 'split') toSplit(); else toFloat();

    const input = pop.querySelector('.' + NS + '-math-input');
    const canvas = pop.querySelector('.' + NS + '-math-canvas');
    const carets = pop.querySelector('.' + NS + '-math-caret');
    const hits = pop.querySelector('.' + NS + '-math-hits');
    const errEl = pop.querySelector('.' + NS + '-math-err');
    const tabsEl = pop.querySelector('.' + NS + '-math-tabs');
    const gridEl = pop.querySelector('.' + NS + '-math-grid');
    const colorsEl = pop.querySelector('.' + NS + '-math-colors');

    let aligned = null;
    let groupKey = K.PALETTE.length ? K.PALETTE[0].key : '';

    input.value = o.tex != null ? String(o.tex) : '';

    /** 渲染预览 + 重建对齐结果 */
    function renderPreview() {
      const tex = input.value;
      carets.style.display = 'none';
      aligned = null;
      pop.classList.toggle('is-empty', !tex.trim());
      if (!tex.trim()) {
        canvas.textContent = '';
        errEl.classList.remove('is-show');
        errEl.textContent = '';
        return;
      }
      const res = K.renderTo(canvas, tex, { display: mode === 'block' });
      if (!res.ok) {
        errEl.textContent = res.error || '公式语法有误';
        errEl.classList.add('is-show');
        return;
      }
      errEl.classList.remove('is-show');
      errEl.textContent = '';
      const katexEl = canvas.querySelector('.katex');
      if (!katexEl) return;
      try {
        aligned = K.align(K.parse(tex), katexEl);
      } catch (e) {
        aligned = null;
      }
    }

    /** 点击预览 → 把光标放到源码对应片段 */
    function locateFromPoint(clientX, clientY) {
      if (!aligned) return null;
      const hit = K.pointToOffset(aligned, clientX, clientY);
      if (!hit) return null;
      input.focus();
      input.setSelectionRange(hit.offset, hit.offset);
      showCaretBox(hit.rect);
      return hit;
    }

    /** 悬停/点击时在预览上画出命中框 */
    function showCaretBox(rect) {
      if (!rect) { carets.style.display = 'none'; return; }
      const box = pop.getBoundingClientRect();
      const previewBox = pop.querySelector('.' + NS + '-math-preview').getBoundingClientRect();
      if (rect.top < previewBox.top || rect.bottom > previewBox.bottom) {
        carets.style.display = 'none';
        return;
      }
      carets.style.display = 'block';
      carets.style.left = (rect.left - box.left) + 'px';
      carets.style.top = (rect.top - box.top) + 'px';
      carets.style.width = Math.max(2, rect.width) + 'px';
      carets.style.height = Math.max(2, rect.height) + 'px';
    }

    /** 把光标处文本包进某个命令 */
    function wrapSelection(openStr, closeStr, fallback) {
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const v = input.value;
      const picked = v.slice(s, e) || fallback;
      const ins = openStr + picked + closeStr;
      input.value = v.slice(0, s) + ins + v.slice(e);
      const caret = picked === fallback ? s + openStr.length : s + ins.length;
      input.setSelectionRange(caret, caret);
      input.focus();
      renderPreview();
    }

    /** 插入符号/模板；{} 作为占位，光标落在第一个占位里 */
    function insertSnippet(snippet) {
      const s = input.selectionStart;
      const e = input.selectionEnd;
      const v = input.value;
      const before = v.slice(0, s);
      const after = v.slice(e);
      let ins = snippet;
      // 命令紧贴字母/数字会被连读（如 a\alpha），自动补空格
      if (/[A-Za-z0-9]$/.test(before) && /^[A-Za-z\\]/.test(ins)) ins = ' ' + ins;
      if (/[A-Za-z0-9]$/.test(ins) && /^[A-Za-z0-9]/.test(after)) ins = ins + ' ';
      input.value = before + ins + after;
      const slot = ins.indexOf('{}');
      const caret = slot >= 0 ? s + slot + 1 : s + ins.length;
      input.setSelectionRange(caret, caret);
      input.focus();
      renderPreview();
    }

    /** 切换行内 / 块级 */
    function setMode(next) {
      mode = next;
      pop.querySelectorAll('.' + NS + '-math-seg button').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.mode === next);
      });
      renderPreview();
    }

    /** 提交：把 TeX 交给宿主，由宿主决定插入或原位替换 */
    function commit() {
      const tex = input.value.trim();
      if (!tex) { input.focus(); return; }
      const display = mode === 'block';
      close();
      commitCb(tex, display);
    }

    // —— 顶部：模式 / 关闭 ——
    pop.querySelectorAll('.' + NS + '-math-seg button').forEach((b) => {
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => setMode(b.dataset.mode));
    });
    pop.querySelector('.' + NS + '-math-x').addEventListener('click', close);

    // —— 预览：点击定位 / 悬停高亮 ——
    hits.addEventListener('click', (e) => {
      e.preventDefault();
      locateFromPoint(e.clientX, e.clientY);
    });
    hits.addEventListener('mousemove', (e) => {
      if (!aligned) return;
      const hit = K.pointToOffset(aligned, e.clientX, e.clientY);
      showCaretBox(hit ? hit.rect : null);
    });
    hits.addEventListener('mouseleave', () => { carets.style.display = 'none'; });

    // —— 源码：输入 / 粘贴 / 快捷键 ——
    input.addEventListener('input', renderPreview);
    input.addEventListener('paste', (e) => {
      const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
      const m = text.trim().match(/^\$\$([\s\S]+)\$\$$/) || text.trim().match(/^\$([\s\S]+)\$$/) ||
        text.trim().match(/^\\\[([\s\S]+)\\\]$/) || text.trim().match(/^\\\(([\s\S]+)\\\)$/);
      if (!m) return;   // 普通粘贴交给浏览器
      e.preventDefault();
      insertSnippet(m[1].trim());
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); return; }
      if (e.key === 'Tab') {
        // 在 {} 占位之间跳转
        e.preventDefault();
        const v = input.value;
        const from = e.shiftKey ? 0 : input.selectionStart;
        let pos;
        if (e.shiftKey) {
          const before = v.lastIndexOf('{}', Math.max(0, input.selectionStart - 1));
          pos = before >= 0 ? before + 1 : v.indexOf('{}') + 1;
        } else {
          const next = v.indexOf('{}', from);
          pos = next >= 0 ? next + 1 : (v.indexOf('{}') >= 0 ? v.indexOf('{}') + 1 : input.selectionStart);
        }
        if (pos > 0) input.setSelectionRange(pos, pos);
      }
    });

    // —— 符号面板 ——
    K.PALETTE.forEach((g) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = NS + '-math-tab' + (g.key === groupKey ? ' is-on' : '');
      tab.dataset.group = g.key;
      tab.textContent = g.label;
      tab.addEventListener('mousedown', (e) => e.preventDefault());
      tab.addEventListener('click', () => {
        groupKey = g.key;
        tabsEl.querySelectorAll('.' + NS + '-math-tab').forEach((t) => t.classList.toggle('is-on', t.dataset.group === g.key));
        showGroup(g.key);
      });
      tabsEl.appendChild(tab);
    });

    function showGroup(key) {
      const g = K.PALETTE.filter((x) => x.key === key)[0] || K.PALETTE[0];
      gridEl.innerHTML = '';
      (g ? g.items : []).forEach((item) => {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = NS + '-math-cell';
        cell.title = item.ins;
        const html = K.renderHtml(item.show);
        if (html) cell.innerHTML = html;
        else cell.textContent = item.show;
        cell.addEventListener('mousedown', (e) => e.preventDefault());
        cell.addEventListener('click', () => insertSnippet(item.ins));
        gridEl.appendChild(cell);
      });
    }
    showGroup(groupKey);

    // —— 上色 ——
    MATH_COLORS.forEach((c) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = NS + '-math-dot';
      dot.style.background = c;
      dot.title = '给选中片段上色';
      dot.addEventListener('mousedown', (e) => e.preventDefault());
      dot.addEventListener('click', () => wrapSelection('\\textcolor{' + c + '}{', '}', 'x'));
      colorsEl.appendChild(dot);
    });

    // —— 底部按钮 ——
    pop.querySelector('[data-act="cancel"]').addEventListener('click', close);
    pop.querySelector('[data-act="ok"]').addEventListener('click', commit);

    // —— 面板内键盘：Esc 关闭（textarea 之外的焦点也能退） ——
    pop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    // 点击面板外关闭（分屏是常驻窗口，点正文不收起）
    onDocDown = (e) => {
      if (!pop) return;
      if (panel.mode === 'split') return;
      if (e.target.closest && e.target.closest('.' + NS + '-math')) return;
      close();
    };
    document.addEventListener('mousedown', onDocDown);

    // —— 初始状态 ——
    setMode(mode);
    renderPreview();
    setTimeout(() => {
      if (!pop) return;
      input.focus();
      if (input.value) input.setSelectionRange(input.value.length, input.value.length);
    }, 30);
    return true;
  }

  window.PickScribeMathPanel = {
    open: open,
    close: close,
    isOpen: function () { return !!pop; }
  };
})();
