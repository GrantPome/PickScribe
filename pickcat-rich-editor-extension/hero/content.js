/**
 * 首页 Hero —— 内容脚本
 *
 * 只在社区首页（/）生效：
 *   1. 在站点顶栏下方插入一块首屏 Hero，内含放大的 PICKCAT LOGO 与搜索框；
 *   2. 首屏高度按「正好露出一行帖子」计算，往下滚动才是完整信息流；
 *   3. 滚动时大 LOGO 与搜索框会平滑缩小、移动到顶栏里各自的原始位置
 *      （桌面：左侧小 LOGO / 中间原生搜索；移动端：移动顶栏 LOGO / 搜索按钮）；
 *   4. 顶栏透明期间「论坛 / 作品」导航始终可见；原生搜索被压到 0 宽并隐藏内容，
 *      随滚动展开，等缩放完成后再恢复；顶栏 LOGO 在首屏隐藏，等 Hero LOGO 落位后再显示。
 *   5. 搜索框下方提供「↓ 滚动继续刷帖」，点击平滑滚动到信息流正常位置。
 *
 * 背景跟随站点明暗主题（html.light / html.dark），不依赖任何图片资源。
 * 搜索提交到站点原生结果页 /search?q=...，与站内搜索行为一致。
 * 设置页「站点外观 → 首屏」可关闭该功能（pcr_hero_home），关闭后不注入 Hero；
 * 搜索框上方内容可切换 LOGO / 自定义文本 / 预设文本（pcr_hero_brand），
 * 文本模式使用衬线字体，顶栏原生 LOGO 首屏常驻且不参与缩放。
 */

(() => {
  'use strict';

  const HOME_PATH = '/';
  /** 键 pcr_hero_home：与设置页保持一致，控制首屏大搜索（默认开启） */
  const HERO_KEY = 'pcr_hero_home';
  /** 键 pcr_hero_brand：搜索框上方的品牌内容 { mode: 'logo' | 'custom' | 'preset', text } */
  const BRAND_KEY = 'pcr_hero_brand';
  /** 系统预设文本：自定义文本留空时使用 */
  const BRAND_PRESET = '善用搜索功能';
  const ROOT_CLASS = 'pcn-home-hero';
  /** 文本品牌模式：顶栏原生 LOGO 首屏常驻，不参与缩放 */
  const TEXT_BRAND_CLASS = 'pcn-hero-text-brand';
  const SETTLED_CLASS = 'pcn-hero-settled';
  const FLY_CLASS = 'pcn-flying';
  const HERO_CLASS = 'pcn-hero';
  const HEADER_SEL = 'header[role="banner"]';
  /** 站点品牌字标：与顶栏共用同一份站点资源，currentColor 自动跟随明暗主题 */
  const WORDMARK_SVG =
    '<svg class="pcn-hero-logo-svg" viewBox="52 12 1096 180" role="img" aria-label="PICKCAT" focusable="false">' +
      '<use href="/images/brand/pickcat-wordmark.svg#wordmark"></use>' +
    '</svg>';

  // 滚动进度到达 0.94 时完全交给顶栏原生控件
  const FADE_END = 0.94;
  // 飞行搜索框在此进度已精确落到顶栏终点，之后用「模糊 + 淡入淡出」完成交接
  const HANDOFF_START = 0.82;

  /** 搜索框交接进度：0 完全使用飞行框，1 完全使用顶栏原生搜索 */
  function handoffProgress(raw) {
    return smoothstep(clamp((raw - HANDOFF_START) / (FADE_END - HANDOFF_START), 0, 1));
  }

  /** 开关是否开启；ready 之前不做任何注入，避免关闭状态下首屏闪一下 Hero */
  let enabled = true;
  let ready = false;
  /** 当前品牌配置；mode 为 logo 时渲染 LOGO，text / preset 时渲染文字 */
  let brand = { mode: 'logo', text: '' };
  /** 已构建 Hero 的品牌签名，变化时重建内容 */
  let builtBrandSig = '';
  let hero = null;
  let heroLogo = null;
  let heroSearch = null;
  /** 文本品牌模式下搜索框飞走后留在文档流里的同尺寸占位 */
  let searchSpacer = null;
  let scrollBox = null;
  let headerH = 0;
  let starts = null;
  let flying = false;
  let rafPending = false;
  let lastHeroH = 0;
  let searchForm = null;
  let nativeSearchWidth = 0;
  let headerGap = 10;
  let wasScrolled = false;
  /** 交接前顶栏搜索宽度已展开完成，需要重新对齐一次中间组，避免淡入时位置偏移 */
  let handoffAligned = false;
  let heroHint = null;
  /** 顶栏搜索框完整展开时的位置（位置配置 / 显示方式变化后重测） */
  let searchTarget = null;
  /** 顶栏 LOGO 宽度 + 间距：首屏隐藏 LOGO 时左侧组件靠这个值贴到最左 */
  let logoInset = 0;
  /** 左侧组件让位进度：0 = LOGO 隐藏（贴最左），1 = LOGO 显示（回到原位） */
  let leftProgress = 0;
  /** 提示按钮点击后主动淡出，避免与飞行中的搜索框重叠 */
  let hintDismissed = false;
  let hintDismissedAt = 0;
  /** 「滚动继续刷帖」的自定义滚动动画帧 */
  let hintScrollRaf = 0;

  const ICON_SEARCH = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function lerp(from, to, t) {
    return from + (to - from) * t;
  }

  function smoothstep(t) {
    const x = clamp(t, 0, 1);
    return x * x * (3 - 2 * x);
  }

  function isHome() {
    return location.pathname === HOME_PATH;
  }

  /** 存储值归一：只有显式 false / '0' 才算关闭，未设置时保持开启 */
  function normalizeEnabled(value) {
    return value !== false && value !== '0';
  }

  /** 品牌配置归一：非法值回退到 LOGO 模式 */
  function normalizeBrand(value) {
    const src = value && typeof value === 'object' ? value : {};
    const mode = src.mode === 'custom' || src.mode === 'preset' ? src.mode : 'logo';
    const text = typeof src.text === 'string' ? src.text.trim().slice(0, 24) : '';
    return { mode, text };
  }

  /** 文本品牌内容：自定义文本留空时回退到系统预设 */
  function brandText() {
    return brand.mode === 'custom' && brand.text ? brand.text : BRAND_PRESET;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
  }

  function scrollTop() {
    return (scrollBox && scrollBox.scrollTop) || window.scrollY || 0;
  }

  function visibleHeader() {
    return [...document.querySelectorAll(HEADER_SEL)].find((el) => el.offsetHeight > 0) || null;
  }

  /** 顶栏当前真正使用的搜索入口：开启搜索页美化后，原生表单被 .pcs-searchtab 顶替 */
  function resolveSearchEntry(header) {
    if (!header) return null;
    return header.querySelector('.pcs-searchtab') || header.querySelector('form[role="search"]');
  }

  /**
   * 帖子浮层打开 / 关闭期间，站点页面会被整体缩放（overlay 会给 html 加 pco-lock）。
   * 此时 getBoundingClientRect 得到的是缩放后的矩形，不能用来重算首屏高度与落点，
   * 否则关闭浮层后高度回退，信息流会整体跳动、浮层落点也会偏移。
   */
  function pageScaled() {
    return document.documentElement.classList.contains('pco-lock');
  }

  /**
   * 自定义平滑滚动：原生 behavior: smooth 无法调速，
   * 这里用 rAF + 缓入缓出，时长约为原生的两倍（速度慢一半）。
   */
  function slowScrollTo(box, top) {
    if (hintScrollRaf) cancelAnimationFrame(hintScrollRaf);

    const start = box ? box.scrollTop : window.scrollY;
    const delta = top - start;
    if (Math.abs(delta) < 1) return;

    const duration = Math.min(2200, Math.max(900, Math.abs(delta) * 2.2));
    const startTime = performance.now();

    const step = (now) => {
      const t = Math.min(1, (now - startTime) / duration);
      // easeInOutCubic：起步和收尾都更柔和
      const eased = t < 0.5
        ? 4 * t * t * t
        : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const y = start + delta * eased;
      if (box) box.scrollTo(0, y);
      else window.scrollTo(0, y);
      hintScrollRaf = t < 1 ? requestAnimationFrame(step) : 0;
    };

    hintScrollRaf = requestAnimationFrame(step);
  }

  function buildHero() {
    const section = document.createElement('section');
    section.className = HERO_CLASS;
    section.setAttribute('aria-label', 'PICKCAT 首页');

    // 品牌区：LOGO 或文字；文字模式使用衬线字体，尺寸由 CSS 控制
    const text = brandText();
    const brandHtml = brand.mode === 'logo'
      ? '<a class="pcn-hero-logo" href="/" aria-label="PICKCAT 首页">' + WORDMARK_SVG + '</a>'
      : '<a class="pcn-hero-wordmark" href="/" aria-label="' + escapeHtml(text) + ' 首页">' +
          escapeHtml(text) +
        '</a>';

    section.innerHTML =
      '<div class="pcn-hero-bg" aria-hidden="true"></div>' +
      '<div class="pcn-hero-inner">' +
        brandHtml +
        '<form class="pcn-hero-search" role="search">' +
          '<input type="text" name="q" inputmode="search" enterkeyhint="search" autocomplete="off" ' +
            'placeholder="搜索帖子、用户和作品" aria-label="搜索帖子、用户和作品">' +
          '<button type="submit" aria-label="搜索" title="搜索">' + ICON_SEARCH + '</button>' +
        '</form>' +
      '</div>' +
      '<button type="button" class="pcn-hero-hint">' +
        '<span class="pcn-hero-hint-arrow" aria-hidden="true">↓</span>' +
        '<span>滚动继续刷帖</span>' +
      '</button>';

    const form = section.querySelector('.pcn-hero-search');
    const input = form.querySelector('input');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = (input.value || '').trim();
      if (!q) { input.focus(); return; }
      location.assign('/search?q=' + encodeURIComponent(q));
    });

    // 点击提示：先淡出自身，再平滑滚动到 Hero 完全离开、信息流回到正常位置
    section.querySelector('.pcn-hero-hint').addEventListener('click', () => {
      hintDismissed = true;
      hintDismissedAt = Date.now();
      const hint = section.querySelector('.pcn-hero-hint');
      if (hint) hint.classList.add('is-dismissed');

      const box = scrollBox || document.querySelector('[data-page-scroll]');
      const target = Math.max(0, (section.offsetHeight || 0) - headerH);
      slowScrollTo(box && typeof box.scrollTo === 'function' ? box : null, target);
    });

    return section;
  }

  /** 记录 Hero 内容在页面顶部的自然位置，作为缩放动画的起点 */
  function measureStarts(offsetY) {
    if (!heroSearch || pageScaled()) return;
    const searchRect = heroSearch.getBoundingClientRect();
    if (!searchRect.width) return;

    const next = {
      search: {
        left: searchRect.left,
        top: searchRect.top + offsetY,
        width: searchRect.width,
        height: searchRect.height
      }
    };

    // 文本品牌不参与缩放，只记录搜索框的起点
    if (brand.mode === 'logo' && heroLogo) {
      const logoRect = heroLogo.getBoundingClientRect();
      if (logoRect.width && logoRect.height) {
        next.logo = {
          left: logoRect.left,
          top: logoRect.top + offsetY,
          width: logoRect.width,
          height: logoRect.height
        };
      }
    }

    starts = next;
  }

  const COLLAPSE_PROPS = [
    'width', 'min-width', 'flex', 'margin-left', 'margin-right',
    'overflow', 'padding', 'visibility', 'opacity', 'filter', 'pointer-events'
  ];

  function clearSearchCollapse() {
    if (!searchForm) return;
    COLLAPSE_PROPS.forEach((prop) => searchForm.style.removeProperty(prop));
  }

  /** 量取顶栏 LOGO 宽度与顶栏间距，作为左侧组件的让位距离 */
  function measureLogoInset(header) {
    if (!header) return;
    const logoEl = header.querySelector('a[aria-label="PICKCAT 首页"]')
      || header.querySelector('a[href="/"]');
    if (!logoEl) { logoInset = 0; return; }
    const logoImg = [...logoEl.querySelectorAll('img, svg')]
      .find((img) => img.getBoundingClientRect().width > 0);
    const width = (logoImg || logoEl).getBoundingClientRect().width;
    const gap = parseFloat(getComputedStyle(header).columnGap) || 10;
    logoInset = width > 0 ? Math.round(width + gap) : 0;
  }

  /** 把让位进度写到顶栏，由 topbar.css 的 .pcn-slot-left 消费 */
  function applyLeftProgress(header, progress) {
    leftProgress = progress;
    if (!header) return;
    header.style.setProperty('--pcn-left-inset', logoInset + 'px');
    header.style.setProperty('--pcn-left-progress', progress.toFixed(4));
  }

  /** 量取顶栏搜索框完整展开时的宽度与位置：飞行终点与压缩动画都依赖它 */
  function refreshSearchTarget() {
    const header = visibleHeader();
    // 移动端顶栏由 hero.css 整体淡出 / 恢复，不做宽度压缩，也不需要桌面搜索框终点
    if (!header || header.classList.contains('pcn-mobile-header')) return;
    // 页面整体缩放时量到的位置不是真实落点，保留上一次的测量结果
    if (pageScaled()) return;

    // 搜索页美化开启时原生表单被 .pcs-searchtab 顶替，入口可能变化，这里重新识别
    const entry = resolveSearchEntry(header);
    if (!entry) return;
    if (entry !== searchForm) {
      clearSearchCollapse();
      searchForm = entry;
      nativeSearchWidth = 0;
      searchTarget = null;
    }
    if (searchForm.closest('header') !== header) return;

    // 终点按「LOGO 已显示」的最终布局测量，实际位置再按滚动进度补偿
    const prevProgress = header.style.getPropertyValue('--pcn-left-progress');
    const prevPriority = header.style.getPropertyPriority('--pcn-left-progress');
    header.style.setProperty('--pcn-left-progress', '1');

    const saved = COLLAPSE_PROPS.map((prop) => [
      prop,
      searchForm.style.getPropertyValue(prop),
      searchForm.style.getPropertyPriority(prop)
    ]);
    saved.forEach(([prop]) => searchForm.style.removeProperty(prop));

    const rect = searchForm.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(searchForm).borderTopLeftRadius) || 8;

    saved.forEach(([prop, value, priority]) => {
      if (value) searchForm.style.setProperty(prop, value, priority);
    });
    if (prevProgress) header.style.setProperty('--pcn-left-progress', prevProgress, prevPriority);
    else header.style.setProperty('--pcn-left-progress', leftProgress.toFixed(4));

    if (rect.width > 1 && rect.height > 1) {
      nativeSearchWidth = Math.round(rect.width);
      searchTarget = {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        radius: Math.min(radius, rect.height / 2)
      };
    }
  }

  /** 首屏把顶栏搜索入口压到 0 宽（内容隐藏），随滚动展开到完整宽度 */
  function collapseSearch(raw, settled) {
    if (!searchForm) return;
    if (settled) {
      clearSearchCollapse();
      return;
    }

    // 顶栏搜索在飞行框落到终点前先完成宽度展开，避免交接时布局还在移动
    const t = smoothstep(clamp((raw - 0.45) / (HANDOFF_START - 0.45), 0, 1));
    const handoff = handoffProgress(raw);
    const width = Math.round((nativeSearchWidth || 0) * t);
    const margin = -Math.round((headerGap / 2) * (1 - t));

    // 顶栏的纯文本 / 纯图标模式给搜索框写了 !important，这里必须同级覆盖
    searchForm.style.setProperty('width', width + 'px', 'important');
    searchForm.style.setProperty('min-width', '0px', 'important');
    searchForm.style.setProperty('flex', '0 0 auto', 'important');
    searchForm.style.setProperty('margin-left', margin + 'px', 'important');
    searchForm.style.setProperty('margin-right', margin + 'px', 'important');

    if (handoff > 0) {
      // 交接阶段恢复内容显示，靠透明度和模糊逐渐显现
      searchForm.style.removeProperty('padding');
      searchForm.style.removeProperty('overflow');
    } else {
      searchForm.style.setProperty('overflow', 'hidden', 'important');
      searchForm.style.setProperty('padding', '0', 'important');
    }

    searchForm.style.setProperty('visibility', handoff > 0 ? 'visible' : 'hidden', 'important');
    searchForm.style.setProperty('opacity', handoff.toFixed(3), 'important');
    searchForm.style.setProperty('pointer-events', handoff > 0.5 ? 'auto' : 'none', 'important');
    if (handoff > 0 && handoff < 1) {
      searchForm.style.setProperty('filter', 'blur(' + ((1 - handoff) * 8).toFixed(2) + 'px)', 'important');
    } else {
      searchForm.style.removeProperty('filter');
    }
  }

  /** 提示文字紧跟搜索框下方 */
  function updateHintTop() {
    if (!hero || !starts) return;
    hero.style.setProperty('--pcn-hint-top', Math.round(starts.search.top + starts.search.height + 24) + 'px');
  }

  /** 顶栏里 LOGO 与搜索框的实际位置，作为缩放动画的终点 */
  function targetRects() {
    const header = visibleHeader();
    if (!header) return null;

    let logo = null;
    // 文本品牌不缩放 LOGO，只有 LOGO 模式才需要终点
    if (brand.mode === 'logo') {
      const logoEl = header.querySelector('a[aria-label="PICKCAT 首页"]')
        || header.querySelector('a[href="/"]');
      if (!logoEl) return null;

      // 用真正显示出来的 LOGO 图形尺寸，避免移动端外链盒子比图形略高
      const logoImg = [...logoEl.querySelectorAll('img, svg')]
        .find((img) => img.getBoundingClientRect().width > 0);
      const logoRect = (logoImg || logoEl).getBoundingClientRect();
      if (!logoRect.width) return null;
      logo = {
        left: logoRect.left,
        top: logoRect.top,
        width: logoRect.width,
        height: logoRect.height
      };
    }

    let searchRect;
    let radius = 8;

    const desktopForm = searchForm && searchForm.closest('header') === header ? searchForm : null;

    if (desktopForm) {
      // 原生搜索此刻可能被压到 0 宽，终点使用完整展开时记录的位置
      if (!searchTarget) refreshSearchTarget();
      if (!searchTarget) return null;
      searchRect = {
        left: searchTarget.left,
        top: searchTarget.top,
        width: searchTarget.width,
        height: searchTarget.height
      };
      // 搜索框在左侧组时，终点要跟随「LOGO 让位进度」一起左移
      if (desktopForm.closest('.pcn-slot-left')) {
        searchRect.left += (leftProgress - 1) * logoInset;
      }
      radius = searchTarget.radius || 8;
    } else {
      // 移动端：直接使用移动顶栏里的搜索按钮位置
      const searchEl = [...header.querySelectorAll('form[role="search"], .pcs-searchtab, button[aria-label*="搜索"]')]
        .find((el) => el.getBoundingClientRect().width > 0);
      if (!searchEl) return null;
      const rect = searchEl.getBoundingClientRect();
      searchRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      radius = parseFloat(getComputedStyle(searchEl).borderTopLeftRadius) || 8;
    }

    if (!searchRect.width || !searchRect.height) return null;

    return {
      logo,
      search: {
        left: searchRect.left,
        top: searchRect.top,
        width: searchRect.width,
        height: searchRect.height,
        radius: Math.min(radius, searchRect.height / 2)
      }
    };
  }

  function setBox(el, from, to, t) {
    el.style.left = lerp(from.left, to.left, t) + 'px';
    el.style.top = lerp(from.top, to.top, t) + 'px';
    el.style.width = lerp(from.width, to.width, t) + 'px';
    el.style.height = lerp(from.height, to.height, t) + 'px';
  }

  /**
   * 搜索框进入飞行后会脱离文档流。LOGO 模式下 LOGO 一起飞走，首屏内容整体为空；
   * 文本品牌模式下文字仍留在文档流里，若不占位会被重新垂直居中，滚动开始时上下抽搐。
   */
  function reserveSearchSpace() {
    if (searchSpacer || !heroSearch) return;
    const inner = heroSearch.parentElement;
    if (!inner) return;
    const rect = heroSearch.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    searchSpacer = document.createElement('div');
    searchSpacer.className = 'pcn-hero-search-spacer';
    searchSpacer.setAttribute('aria-hidden', 'true');
    searchSpacer.style.width = rect.width + 'px';
    searchSpacer.style.height = rect.height + 'px';
    inner.insertBefore(searchSpacer, heroSearch);
  }

  function releaseSearchSpace() {
    if (!searchSpacer) return;
    if (searchSpacer.parentNode) searchSpacer.parentNode.removeChild(searchSpacer);
    searchSpacer = null;
  }

  function startFly() {
    if (flying || !heroSearch) return;
    // 文本品牌随页面自然滚走，只有 LOGO 模式飞入顶栏
    if (brand.mode === 'logo' && heroLogo) heroLogo.classList.add(FLY_CLASS);
    else reserveSearchSpace();
    heroSearch.classList.add(FLY_CLASS);
    flying = true;
  }

  function stopFly() {
    if (!flying) return;
    [heroLogo, heroSearch].forEach((el) => {
      if (!el) return;
      el.classList.remove(FLY_CLASS);
      ['left', 'top', 'width', 'height', 'border-radius', 'opacity', 'filter', 'pointer-events'].forEach((prop) => {
        el.style.removeProperty(prop);
      });
    });
    releaseSearchSpace();
    flying = false;
  }

  /** 移动端底部固定主导航的高度，避免第一行帖子被底栏盖住 */
  function bottomNavInset() {
    const nav = document.querySelector('nav[aria-label="主导航"]');
    if (!nav) return 0;
    const rect = nav.getBoundingClientRect();
    if (!rect.height || rect.top < window.innerHeight * 0.5) return 0;
    if (getComputedStyle(nav).position !== 'fixed') return 0;
    return rect.height;
  }

  /**
   * 首屏高度 = 视口高度 - 列表顶部留白 - 单条帖子高度 - 底部固定栏高度，
   * 这样首屏底部刚好完整露出一行帖子，第二行落在折叠线以下。
   */
  function computeHeroHeight() {
    if (!hero || pageScaled()) return;
    const firstArticle = document.querySelector('main article');
    if (!firstArticle) return;

    const heroRect = hero.getBoundingClientRect();
    const articleRect = firstArticle.getBoundingClientRect();
    const gap = articleRect.top - heroRect.bottom;
    // 列表还没渲染出真实高度时先不计算，等下一轮 ensure 再试
    if (articleRect.height < 40 || gap <= 0 || gap > 480) return;

    const viewportH = (scrollBox && scrollBox.clientHeight) || window.innerHeight;
    const target = Math.round(viewportH - gap - articleRect.height - bottomNavInset());
    const height = Math.max(320, target);
    if (Math.abs(height - lastHeroH) <= 1) return;

    lastHeroH = height;
    document.documentElement.style.setProperty('--pcn-hero-h', height + 'px');
    if (!flying && scrollTop() === 0) measureStarts(0);
    updateHintTop();
  }

  function updateScrollState() {
    rafPending = false;
    if (!document.documentElement.classList.contains(ROOT_CLASS) || !hero) return;
    // 浮层打开 / 关闭动画期间页面处于缩放状态：暂停驱动，避免按缩放后的矩形写入落点
    if (pageScaled()) return;

    const y = scrollTop();
    const heroH = hero.offsetHeight || lastHeroH || 0;
    // 用 Hero 自身高度决定动画距离，滚动离开首屏时正好完成缩放
    const distance = Math.max(220, Math.min(520, heroH - headerH));
    const raw = distance > 0 ? clamp(y / distance, 0, 1) : 0;
    const settled = raw >= FADE_END;

    // LOGO 模式：首屏隐藏顶栏 LOGO，左侧组件贴最左，随滚动平滑让位；
    // 文本模式：顶栏 LOGO 常驻，左侧组件始终留在原位。
    const leftHost = searchForm ? searchForm.closest('header') : null;
    applyLeftProgress(leftHost, brand.mode === 'logo'
      ? smoothstep(clamp(raw / FADE_END, 0, 1))
      : 1);

    const root = document.documentElement;
    const settledChanged = root.classList.contains(SETTLED_CLASS) !== settled;
    root.classList.toggle(SETTLED_CLASS, settled);
    collapseSearch(raw, settled);

    if (!handoffAligned && raw >= HANDOFF_START) {
      handoffAligned = true;
      window.dispatchEvent(new Event('pcn:topbar-align'));
    } else if (raw < HANDOFF_START - 0.02) {
      handoffAligned = false;
    }

    if (heroHint) {
      // 点击后主动淡出；否则随滚动快速淡出，避免与飞行中的搜索框重叠
      if (hintDismissed) {
        heroHint.classList.add('is-dismissed');
        heroHint.style.pointerEvents = 'none';
      } else {
        const hintOpacity = clamp(1 - raw / 0.12, 0, 1);
        heroHint.style.opacity = String(hintOpacity);
        heroHint.style.pointerEvents = hintOpacity < 0.2 ? 'none' : '';
      }
    }
    // 回到首屏一段时间后恢复提示，方便再次使用
    if (raw <= 0 && hintDismissed && Date.now() - hintDismissedAt > 800) {
      hintDismissed = false;
      if (heroHint) {
        heroHint.classList.remove('is-dismissed');
        heroHint.style.opacity = '';
        heroHint.style.pointerEvents = '';
      }
    }

    if (settledChanged || (raw <= 0 && wasScrolled)) {
      // 搜索框展开状态变化、回到首屏后，让 topbar 重新对齐中间组
      window.dispatchEvent(new Event('pcn:topbar-align'));
    }
    wasScrolled = raw > 0;

    if (raw <= 0) {
      stopFly();
      measureStarts(0);
      updateHintTop();
      return;
    }

    // 首帧滚动或窗口尺寸变化后需重新量起点；若正在动画中，先临时回到文档流再测量
    if (!starts) {
      if (flying) stopFly();
      measureStarts(y);
    }
    const targets = targetRects();
    if (!targets) {
      stopFly();
      return;
    }

    startFly();

    const progress = smoothstep(clamp(raw / HANDOFF_START, 0, 1));
    const handoff = handoffProgress(raw);
    // 交接阶段飞行框逐渐模糊淡出，顶栏原生搜索同步模糊淡入，避免瞬间切换
    const opacity = settled ? 0 : 1 - handoff;

    if (brand.mode === 'logo' && heroLogo && starts.logo && targets.logo) {
      setBox(heroLogo, starts.logo, targets.logo, progress);
      heroLogo.style.opacity = String(settled ? 0 : 1);
    }
    setBox(heroSearch, starts.search, targets.search, progress);
    heroSearch.style.opacity = String(opacity);
    heroSearch.style.filter = handoff > 0 ? 'blur(' + (handoff * 6).toFixed(2) + 'px)' : '';
    heroSearch.style.pointerEvents = (settled || handoff > 0.5) ? 'none' : 'auto';
    heroSearch.style.borderRadius = lerp(999, targets.search.radius, progress) + 'px';
  }

  function scheduleUpdate() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(updateScrollState);
  }

  function cleanup() {
    document.documentElement.classList.remove(ROOT_CLASS, SETTLED_CLASS, TEXT_BRAND_CLASS);
    document.documentElement.style.removeProperty('--pcn-hero-h');
    document.documentElement.style.removeProperty('--pcn-hint-top');
    document.querySelectorAll('.pcn-mobile-header').forEach((el) => el.classList.remove('pcn-mobile-header'));
    stopFly();
    clearSearchCollapse();
    // 离开首页后撤销左侧组件的让位偏移，避免残留空白
    document.querySelectorAll(HEADER_SEL).forEach((el) => {
      el.style.removeProperty('--pcn-left-inset');
      el.style.removeProperty('--pcn-left-progress');
    });
    leftProgress = 1;
    searchForm = null;
    nativeSearchWidth = 0;
    searchTarget = null;
    hintDismissed = false;
    hintDismissedAt = 0;
    if (hero && hero.isConnected) hero.remove();
    hero = null;
    heroLogo = null;
    heroSearch = null;
    heroHint = null;
    starts = null;
    builtBrandSig = '';
    lastHeroH = 0;
  }

  function ensure() {
    if (!ready) return;
    if (!enabled || !isHome()) {
      cleanup();
      return;
    }

    const headers = [...document.querySelectorAll(HEADER_SEL)];
    if (!headers.length) return;

    // 站点有两个 header：桌面版与移动版。移动版带 desktop:hidden。
    const mobileHeader = headers.find((h) => (h.className || '').indexOf('desktop:hidden') !== -1);
    if (mobileHeader) mobileHeader.classList.add('pcn-mobile-header');

    // 移动端顶栏高度可能随公告等行变化，量出来供 Hero 负边距使用
    const mobileHeight = mobileHeader ? Math.round(mobileHeader.getBoundingClientRect().height) : 0;
    if (mobileHeight) {
      document.documentElement.style.setProperty('--pcn-mobile-header-h', mobileHeight + 'px');
    }

    // 当前实际可见的顶栏高度，用于判断首屏是否已滚完
    const visible = headers.find((h) => h.offsetHeight > 0);
    headerH = visible ? visible.offsetHeight : 0;
    const desktopHeader = headers.find((h) => h !== mobileHeader);
    const desktopActive = !!desktopHeader && desktopHeader === visible;

    // 插到最后一个 header 之后：桌面端跳过隐藏的移动 header，移动端则刚好压在移动顶栏下
    const anchor = headers[headers.length - 1];
    document.documentElement.classList.add(ROOT_CLASS);
    // 文本模式让顶栏原生 LOGO 首屏常驻（见 hero.css 的 .pcn-hero-text-brand）
    document.documentElement.classList.toggle(TEXT_BRAND_CLASS, brand.mode !== 'logo');

    // 品牌模式或文本变化时也需要重建 Hero 内容
    const brandSig = brand.mode + '|' + brandText();
    if (!hero || !hero.isConnected || hero.previousElementSibling !== anchor || builtBrandSig !== brandSig) {
      if (flying) stopFly();
      if (hero && hero.isConnected) hero.remove();
      hero = buildHero();
      heroLogo = hero.querySelector('.pcn-hero-logo, .pcn-hero-wordmark');
      heroSearch = hero.querySelector('.pcn-hero-search');
      heroHint = hero.querySelector('.pcn-hero-hint');
      anchor.insertAdjacentElement('afterend', hero);
      builtBrandSig = brandSig;
      starts = null;
      lastHeroH = 0;
    }

    if (desktopActive) {
      const nextForm = resolveSearchEntry(desktopHeader);
      if (nextForm !== searchForm) {
        clearSearchCollapse();
        searchForm = nextForm;
        searchTarget = null;
        nativeSearchWidth = 0;
      }
      // 搜索框可能位于左 / 中 / 右任意位置容器，间距取所在容器
      const parent = searchForm ? searchForm.parentElement : null;
      headerGap = parseFloat(getComputedStyle(parent || desktopHeader).columnGap)
        || parseFloat(getComputedStyle(desktopHeader).columnGap)
        || 10;
      measureLogoInset(desktopHeader);
    } else {
      clearSearchCollapse();
      searchForm = null;
      searchTarget = null;
      nativeSearchWidth = 0;
    }

    scrollBox = document.querySelector('[data-page-scroll]');
    computeHeroHeight();
    updateScrollState();

    // 位置配置 / 显示方式变化后，等 topbar 对齐完成再重测搜索框终点
    if (desktopActive && !searchTarget) {
      window.dispatchEvent(new Event('pcn:topbar-align'));
      requestAnimationFrame(refreshSearchTarget);
    }
  }

  document.addEventListener('scroll', scheduleUpdate, { passive: true, capture: true });
  window.addEventListener('resize', () => {
    starts = null;
    nativeSearchWidth = 0;
    searchTarget = null;
    requestAnimationFrame(() => {
      ensure();
      scheduleUpdate();
    });
  });
  // topbar 重新对齐后，搜索入口可能被替换、落点也会变化：
  // 先重新识别入口并量一次终点，再按当前滚动进度补一次压缩 / 飞行
  window.addEventListener('pcn:topbar-align', () => {
    if (!hero || !document.documentElement.classList.contains(ROOT_CLASS)) return;
    requestAnimationFrame(() => {
      refreshSearchTarget();
      scheduleUpdate();
    });
  });

  // 开关变化时即时启停；顶栏显示方式或入口位置变化后，原生搜索宽度 / 落点都会变，重新测量
  try {
    if (chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[HERO_KEY]) {
          enabled = normalizeEnabled(changes[HERO_KEY].newValue);
          starts = null;
          nativeSearchWidth = 0;
          searchTarget = null;
          ensure();
        }
        if (changes[BRAND_KEY]) {
          brand = normalizeBrand(changes[BRAND_KEY].newValue);
          starts = null;
          ensure();
        }
        if (changes.pcr_topbar_mode || changes.pcr_topbar_layout) {
          nativeSearchWidth = 0;
          searchTarget = null;
          ensure();
        }
      });
    }
  } catch (e) { /* 扩展上下文失效时忽略 */ }

  // 站点是 SPA：站点内跳转后尽快移除 / 恢复 Hero，避免在其它页面短暂残留
  function scheduleEnsure() {
    setTimeout(ensure, 80);
    setTimeout(ensure, 400);
  }

  document.addEventListener('click', (e) => {
    const link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (href.charAt(0) !== '/' || href.indexOf('//') === 0) return;
    scheduleEnsure();
  }, true);

  window.addEventListener('popstate', scheduleEnsure);

  // 先读开关与品牌配置再注入：关闭时首页保持站点原始布局
  try {
    if (chrome && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get([HERO_KEY, BRAND_KEY], (raw) => {
        enabled = normalizeEnabled(raw && raw[HERO_KEY]);
        brand = normalizeBrand(raw && raw[BRAND_KEY]);
        ready = true;
        ensure();
      });
    } else {
      ready = true;
      ensure();
    }
  } catch (e) {
    // 扩展上下文失效时按默认开启处理
    ready = true;
    ensure();
  }

  setInterval(ensure, 900);
})();
