/**
 * 顶栏导航重排 —— 内容脚本
 *
 * 目标：
 *   1. 把「论坛 / 作品 / 搜索 / 创作」重排为左 / 中 / 右三组，每一项的位置可在设置页单独配置；
 *   2. 四个入口各自可切换「图标 + 文本 / 纯文本 / 纯图标」三种状态。
 *
 * 实现约束：
 *   - 三组容器是扩展新建的 .pcn-slot 节点，只搬运站点原生元素，不复制、不重建业务节点，
 *     保留站点 Vue 事件与弹层锚点；
 *   - 中间组用左右自动外边距落在可用区域中心，再用 --pcn-shift 补偿两侧宽度差；
 *   - 不改站点业务逻辑，新增节点与样式均使用 pcn- 前缀；
 *   - 存储键 pcr_topbar_mode（旧全局状态，用于迁移）/ pcr_topbar_item_modes（每项状态）/
 *     pcr_topbar_layout（位置）/ pcr_topbar_glass（组件透明度与模糊度）/
 *     pcr_topbar_shade（组件上缘内阴影强度与模糊范围）。
 */

(() => {
  'use strict';

  const MODE_KEY = 'pcr_topbar_mode';
  const ITEM_MODE_KEY = 'pcr_topbar_item_modes';
  const MODES = ['both', 'text', 'icon'];
  const DEFAULT_MODE = 'both';

  const LAYOUT_KEY = 'pcr_topbar_layout';
  const DEFAULTS_MARKER_KEY = 'pcr_topbar_defaults_v2';
  const ZONES = ['left', 'center', 'right'];
  const ITEMS = ['forum', 'works', 'search', 'create'];
  const DEFAULT_LAYOUT = { forum: 'center', works: 'center', search: 'center', create: 'center' };
  const DEFAULT_ITEM_MODES = { forum: 'icon', works: 'icon', search: 'both', create: 'both' };
  /** 上一版出厂默认：创作靠右。只用于一次性迁移，不覆盖用户自定义 */
  const LEGACY_DEFAULT_LAYOUT = { forum: 'center', works: 'center', search: 'center', create: 'right' };

  /** 组件毛玻璃：opacity 为背景不透明度（%），blur 为背景模糊半径（px） */
  const GLASS_KEY = 'pcr_topbar_glass';
  const DEFAULT_GLASS = { opacity: 35, blur: 5 };
  const GLASS_LIMITS = { opacity: [0, 100], blur: [0, 40] };

  /** 组件上缘内阴影：opacity 为最深不透明度百分比，blur 为渐变结束位置（占组件高度百分比） */
  const SHADE_KEY = 'pcr_topbar_shade';
  const DEFAULT_SHADE = { opacity: 6, blur: 46 };
  const SHADE_LIMITS = { opacity: [0, 10], blur: [10, 80] };

  /** 帖子详情页底部操作栏：顶栏同款毛玻璃分组，默认开启 */
  const BOTTOMBAR_KEY = 'pcr_topbar_bottombar';

  /** 组件材质：glass = 质感通透（当前毛玻璃），flat = 扁平纯色 */
  const MATERIAL_KEY = 'pcr_topbar_material';
  const DEFAULT_MATERIAL = 'glass';

  const HEADER_SEL = 'header[role="banner"]';
  const NAV_SEL = 'nav[aria-label="内容导航"]';
  const SEARCH_SEL = 'form[role="search"]';
  const CREATE_SEL = 'button[aria-label="创作"]';
  const BOTTOMBAR_SEL = 'div[aria-label="帖子底部操作"]';

  const ICONS = {
    forum: '<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.8-.9L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5Z"/>',
    works: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>'
      + '<rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    top: '<path d="M12 19V5"/><path d="m5.5 11.5 6.5-6.5 6.5 6.5"/>'
  };

  let legacyMode = DEFAULT_MODE;
  let legacyExplicit = false;
  let itemModes = { ...DEFAULT_ITEM_MODES };
  let layout = { ...DEFAULT_LAYOUT };
  let glass = { ...DEFAULT_GLASS };
  let shade = { ...DEFAULT_SHADE };
  let postBottombar = true;
  let material = DEFAULT_MATERIAL;
  let appliedItemModes = '';
  let header = null;
  let rightGroup = null;
  let navEl = null;
  let searchForm = null;
  let createBtn = null;
  /** 论坛 / 作品链接的稳定引用：拆分到不同位置后 nav 会变空，之后全靠缓存 */
  let forumLink = null;
  let worksLink = null;
  /** 三个位置容器：left / center / right */
  const slots = { left: null, center: null, right: null };
  let tries = 0;
  /** 顶栏标记看护：站点会整体重写顶栏 class，需要立刻补回 pcn-* 标记 */
  let headerObserver = null;
  let watchedHeader = null;
  let repairing = false;
  /** 顶栏尺寸看护：正文区收窄（如公式编辑器分屏让位）时顶栏宽度会变，居中位移要跟着重算 */
  let headerSizeObserver = null;

  function normalizeMode(value) {
    return MODES.indexOf(value) === -1 ? DEFAULT_MODE : value;
  }

  /** 每项状态独立归一化；缺省项回退到传入的默认组（旧全局状态或新出厂默认） */
  function normalizeItemModes(raw, fallback) {
    const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_ITEM_MODES;
    const next = {};
    ITEMS.forEach((key) => {
      const value = raw && typeof raw === 'object' ? raw[key] : null;
      const fb = MODES.indexOf(base[key]) === -1 ? DEFAULT_ITEM_MODES[key] : base[key];
      next[key] = MODES.indexOf(value) === -1 ? fb : value;
    });
    return next;
  }

  /** 旧版全局状态 → 四项统一状态 */
  function legacyModes(mode) {
    const value = normalizeMode(mode);
    return { forum: value, works: value, search: value, create: value };
  }

  /**
   * 一次性默认值迁移：
   * 旧版出厂默认是「创作靠右」，新版改为全部居中。
   * 只在没有迁移标记、且保存值完全等于旧默认时迁移，避免覆盖用户自定义。
   */
  function migrateLegacyLayout(raw) {
    if (raw && raw[DEFAULTS_MARKER_KEY]) return null;
    const saved = raw && raw[LAYOUT_KEY];
    if (!saved || typeof saved !== 'object') return null;
    const isLegacyDefault = ITEMS.every((key) => saved[key] === LEGACY_DEFAULT_LAYOUT[key]);
    return isLegacyDefault ? { ...DEFAULT_LAYOUT } : null;
  }

  function normalizeLayout(raw) {
    const next = { ...DEFAULT_LAYOUT };
    if (raw && typeof raw === 'object') {
      ITEMS.forEach((key) => {
        if (ZONES.indexOf(raw[key]) !== -1) next[key] = raw[key];
      });
    }
    return next;
  }

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function normalizeShade(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      opacity: clampNumber(src.opacity, SHADE_LIMITS.opacity[0], SHADE_LIMITS.opacity[1], DEFAULT_SHADE.opacity),
      blur: clampNumber(src.blur, SHADE_LIMITS.blur[0], SHADE_LIMITS.blur[1], DEFAULT_SHADE.blur)
    };
  }

  function normalizeGlass(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      opacity: clampNumber(src.opacity, GLASS_LIMITS.opacity[0], GLASS_LIMITS.opacity[1], DEFAULT_GLASS.opacity),
      blur: clampNumber(src.blur, GLASS_LIMITS.blur[0], GLASS_LIMITS.blur[1], DEFAULT_GLASS.blur)
    };
  }

  /** 材质接受 glass / glass-flat / flat，旧数据或异常值按 glass 处理 */
  function normalizeMaterial(raw) {
    if (raw === 'flat') return 'flat';
    if (raw === 'glass-flat') return 'glass-flat';
    return DEFAULT_MATERIAL;
  }

  function icon(name) {
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
      + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + (ICONS[name] || '') + '</svg>';
  }

  function readSettings() {
    let done = false;
    const fallback = () => {
      if (done) return;
      done = true;
      legacyMode = DEFAULT_MODE;
      legacyExplicit = false;
      itemModes = { ...DEFAULT_ITEM_MODES };
      layout = { ...DEFAULT_LAYOUT };
      glass = { ...DEFAULT_GLASS };
      shade = { ...DEFAULT_SHADE };
      postBottombar = true;
      material = DEFAULT_MATERIAL;
      applyAll();
    };
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(
          [MODE_KEY, ITEM_MODE_KEY, LAYOUT_KEY, DEFAULTS_MARKER_KEY, GLASS_KEY, SHADE_KEY, BOTTOMBAR_KEY, MATERIAL_KEY],
          (raw) => {
          if (done) return;
          if (chrome.runtime && chrome.runtime.lastError) { fallback(); return; }
          done = true;

          legacyExplicit = !!(raw && Object.prototype.hasOwnProperty.call(raw, MODE_KEY));
          legacyMode = normalizeMode(raw && raw[MODE_KEY]);
          itemModes = normalizeItemModes(
            raw && raw[ITEM_MODE_KEY],
            legacyExplicit ? legacyModes(legacyMode) : DEFAULT_ITEM_MODES
          );

          const migrated = migrateLegacyLayout(raw);
          layout = migrated || normalizeLayout(raw && raw[LAYOUT_KEY]);
          glass = normalizeGlass(raw && raw[GLASS_KEY]);
          shade = normalizeShade(raw && raw[SHADE_KEY]);
          postBottombar = !(raw && raw[BOTTOMBAR_KEY] === false);
          material = normalizeMaterial(raw && raw[MATERIAL_KEY]);

          // 写回一次性迁移结果与标记，避免下次再按旧默认处理
          const patch = {};
          if (migrated) patch[LAYOUT_KEY] = migrated;
          if (!raw || !raw[DEFAULTS_MARKER_KEY]) patch[DEFAULTS_MARKER_KEY] = true;
          if (Object.keys(patch).length) {
            try { chrome.storage.local.set(patch); } catch (e) { /* 写入失败不影响本次渲染 */ }
          }

          applyAll();
        });
        return;
      }
    } catch (e) { /* 扩展上下文失效时回退默认值 */ }
    fallback();
  }

  function bindStorage() {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        let changed = false;
        if (changes[ITEM_MODE_KEY]) {
          itemModes = normalizeItemModes(
            changes[ITEM_MODE_KEY].newValue,
            legacyExplicit ? legacyModes(legacyMode) : DEFAULT_ITEM_MODES
          );
          changed = true;
        }
        if (changes[MODE_KEY]) {
          // 旧版全局开关仍然生效：整体覆盖四项，方便脚本或旧设置继续使用
          legacyExplicit = true;
          legacyMode = normalizeMode(changes[MODE_KEY].newValue);
          itemModes = legacyModes(legacyMode);
          changed = true;
        }
        if (changes[LAYOUT_KEY]) {
          layout = normalizeLayout(changes[LAYOUT_KEY].newValue);
          changed = true;
        }
        if (changes[GLASS_KEY]) {
          glass = normalizeGlass(changes[GLASS_KEY].newValue);
          changed = true;
        }
        if (changes[SHADE_KEY]) {
          shade = normalizeShade(changes[SHADE_KEY].newValue);
          changed = true;
        }
        if (changes[BOTTOMBAR_KEY]) {
          postBottombar = changes[BOTTOMBAR_KEY].newValue !== false;
          changed = true;
        }
        if (changes[MATERIAL_KEY]) {
          material = normalizeMaterial(changes[MATERIAL_KEY].newValue);
          changed = true;
        }
        if (changed) applyAll();
      });
    } catch (e) { /* noop */ }
  }

  /** 创作按钮与其余顶栏组件统一成毛玻璃胶囊。
      站点的 bg-primary! / text-on-primary! 在 @layer utilities 里且带 !important，
      普通 CSS（含更高特异性）无法稳定覆盖，这里用内联 !important 直接压过去；
      悬停态用指针事件同步切换，避免依赖会失效的 :hover 规则。 */
  function applyCreateStyle(hover) {
    if (!createBtn) return;
    createBtn.dataset.pcnCreateStyled = '1';
    createBtn.style.setProperty('background-color', hover
      ? 'var(--pcn-flat-create-bg-hover, var(--pcn-glass-bg-hover, rgba(255, 255, 255, 0.84)))'
      : 'var(--pcn-flat-create-bg, var(--pcn-glass-bg, rgba(255, 255, 255, 0.64)))', 'important');
    createBtn.style.setProperty('color',
      'var(--pcn-flat-create-fg, var(--pcn-glass-fg, var(--ui-text, inherit)))', 'important');
    createBtn.style.setProperty('box-shadow',
      'var(--pcn-flat-shadow, var(--pcn-glass-shadow, 0 12px 34px rgba(15, 20, 30, 0.14)))', 'important');
    createBtn.style.setProperty('border',
      '1px solid var(--pcn-flat-create-border, var(--pcn-glass-border, rgba(15, 20, 30, 0.08)))', 'important');
    createBtn.style.setProperty('border-radius', '999px', 'important');
    createBtn.style.setProperty('backdrop-filter',
      'var(--pcn-flat-filter, blur(var(--pcn-glass-blur, 10px)) saturate(1.2))', 'important');
    createBtn.style.setProperty('-webkit-backdrop-filter',
      'var(--pcn-flat-filter, blur(var(--pcn-glass-blur, 10px)) saturate(1.2))', 'important');
  }

  function bindCreate(btn) {
    if (btn.dataset.pcnCreateBound === '1') return;
    btn.dataset.pcnCreateBound = '1';
    btn.addEventListener('pointerenter', () => applyCreateStyle(true));
    btn.addEventListener('pointerleave', () => applyCreateStyle(false));
    btn.addEventListener('focus', () => applyCreateStyle(true));
    btn.addEventListener('blur', () => applyCreateStyle(false));
  }

  /** 每个入口各自的显示状态（图标 + 文本 / 纯文本 / 纯图标） */
  function applyItemModes() {
    if (!header) return;

    header.dataset.pcnForumMode = itemModes.forum;
    header.dataset.pcnWorksMode = itemModes.works;
    header.dataset.pcnSearchMode = itemModes.search;
    header.dataset.pcnCreateMode = itemModes.create;
    // 清掉旧版全局属性，避免残留样式
    header.removeAttribute('data-pcn-mode');

    const key = ITEMS.map((item) => itemModes[item]).join('|');
    // 状态没变时不重写内联样式，避免看护周期把悬停背景顶掉
    const needCreateRestyle = createBtn && createBtn.dataset.pcnCreateStyled !== '1';
    if (key === appliedItemModes && !needCreateRestyle) return;
    appliedItemModes = key;
    applyCreateStyle(false);

    // 只有搜索项的状态真正变化时才处理展开态，
    // 避免低频看护在用户已展开输入框后又把它收起来。
    const form = header.querySelector('.pcn-search');
    if (!form) return;
    if (itemModes.search === 'both') {
      form.classList.remove('is-expanded');
      return;
    }
    const input = form.querySelector('input');
    if (!input || !input.value.trim()) form.classList.remove('is-expanded');
  }

  /** 搜索框在纯文本 / 纯图标模式下收成一个按钮，点击展开原生输入框 */
  function bindSearchForm(form) {
    if (form.dataset.pcnBound === '1') return;
    form.dataset.pcnBound = '1';

    const input = form.querySelector('input');
    const toggle = form.querySelector('.pcn-search-toggle');
    if (!toggle) return;

    toggle.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      form.classList.add('is-expanded');
      requestAnimationFrame(() => {
        if (input) input.focus();
      });
    });

    document.addEventListener('mousedown', (e) => {
      if (itemModes.search === 'both' || !form.classList.contains('is-expanded')) return;
      if (form.contains(e.target)) return;
      if (input && input.value.trim()) return;
      form.classList.remove('is-expanded');
    }, true);

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !form.classList.contains('is-expanded')) return;
      form.classList.remove('is-expanded');
      if (input) input.blur();
    });
  }

  function prepareNav(nav) {
    nav.classList.add('pcn-nav');
    nav.querySelectorAll('a[href]').forEach((link) => {
      const key = (link.getAttribute('href') || '').indexOf('works') !== -1 ? 'works' : 'forum';
      link.classList.add('pcn-' + key);
      if (!link.querySelector('.pcn-ico')) {
        const span = document.createElement('span');
        span.className = 'pcn-ico';
        span.setAttribute('aria-hidden', 'true');
        span.innerHTML = icon(key);
        link.insertBefore(span, link.firstChild);
        if (!link.getAttribute('title')) {
          link.setAttribute('title', (link.textContent || '').trim());
        }
      }
      if (link.dataset.pcnSegBound !== '1') {
        link.dataset.pcnSegBound = '1';
        link.addEventListener('pointerenter', () => applyNavSegStyle(link));
        link.addEventListener('pointerleave', () => applyNavSegStyle(null));
      }
    });
  }

  function prepareSearch(form) {
    form.classList.add('pcn-search');
    if (form.querySelector('.pcn-search-toggle')) return;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pcn-search-toggle';
    toggle.setAttribute('aria-label', '搜索');
    toggle.setAttribute('title', '搜索');
    toggle.innerHTML = '<span class="pcn-search-ico">' + icon('search') + '</span>'
      + '<span class="pcn-search-text">搜索</span>';
    form.appendChild(toggle);
  }

  /** 在站点右侧操作组之前依次插入左 / 中 / 右三个位置容器 */
  function ensureSlots() {
    if (!header || !rightGroup || rightGroup.parentElement !== header) return;
    ZONES.forEach((zone) => {
      let slot = header.querySelector(':scope > .pcn-slot-' + zone);
      if (!slot) {
        slot = document.createElement('div');
        slot.className = 'pcn-slot pcn-slot-' + zone;
        header.insertBefore(slot, rightGroup);
      }
      slots[zone] = slot;
    });
  }

  /**
   * 单个位置容器内只保留目标元素，并保持给定顺序。
   * 只有顺序不一致时才真正搬动节点，避免看护周期里反复 append 造成抽搐。
   */
  function syncSlot(zone, elements) {
    const slot = slots[zone];
    if (!slot) return;

    const current = [...slot.children];
    const same = current.length === elements.length && elements.every((el, i) => current[i] === el);
    if (!same) elements.forEach((el) => slot.appendChild(el));

    // 已被移到别组、却还留在这里的节点，顺手清出去
    const keep = new Set(elements);
    [...slot.children].forEach((el) => {
      if (!keep.has(el)) slot.removeChild(el);
    });
  }

  /** 首次从原生 nav 里识别论坛 / 作品链接；之后沿用缓存，避免拆分后查不到 */
  function resolveNavLinks(nav) {
    if (forumLink && forumLink.isConnected) {
      if (!worksLink || !worksLink.isConnected) {
        worksLink = [...nav.querySelectorAll('a[href]')]
          .find((a) => a !== forumLink && (a.getAttribute('href') || '').indexOf('works') !== -1)
          || null;
      }
      return;
    }

    const links = [...nav.querySelectorAll('a[href]')];
    forumLink = links.find((a) => {
      const href = a.getAttribute('href') || '';
      return href === '/' || href === '';
    }) || links[0] || null;
    worksLink = links.find((a) => a !== forumLink && (a.getAttribute('href') || '').indexOf('works') !== -1)
      || links.find((a) => a !== forumLink)
      || null;
  }

  /** 按配置把四个入口分配到左 / 中 / 右三组 */
  function applyLayout() {
    if (!header || !navEl || !searchForm || !createBtn) return;
    resolveNavLinks(navEl);

    // 论坛与作品位置相同时保留原生 nav 包裹，位置不同则拆开单独搬运
    const grouped = !!forumLink && !!worksLink && layout.forum === layout.works;
    navEl.classList.toggle('pcn-nav-split', !grouped);

    if (grouped) {
      // 保证 nav 内部始终是「论坛在前、作品在后」
      if (forumLink.parentElement !== navEl) navEl.insertBefore(forumLink, navEl.firstElementChild);
      if (worksLink.parentElement !== navEl) navEl.appendChild(worksLink);
      if (forumLink.nextElementSibling !== worksLink) navEl.insertBefore(worksLink, forumLink.nextElementSibling);
    }

    const desired = { left: [], center: [], right: [] };
    if (grouped) {
      desired[layout.forum].push(navEl);
    } else {
      if (forumLink) desired[layout.forum].push(forumLink);
      if (worksLink) desired[layout.works].push(worksLink);
    }
    // 搜索入口按钮（搜索页美化的胶囊）与原生搜索框一起进同一组，避免被位置同步清掉
    const searchTab = header.querySelector('.pcs-searchtab');
    if (searchTab) desired[layout.search].push(searchTab);
    desired[layout.search].push(searchForm);
    desired[layout.create].push(createBtn);

    ZONES.forEach((zone) => syncSlot(zone, desired[zone]));
    applyNavSegStyle();
    applyRightGlass();
  }

  /** 右侧控件（通知 / 头像 / 主题 / 登录等）与创作、搜索统一成毛玻璃胶囊。
      站点给这些按钮加了 bg-transparent! / text-muted! / hover:bg-accented! 等
      @layer utilities 的 !important，纯 CSS 压不住，这里统一用内联 !important 写入。 */
  function applyRightGlass(hoverEl) {
    if (!rightGroup) return;
    rightGroup.querySelectorAll(':scope > a[href], :scope > button, :scope > [role="button"]')
      .forEach((el) => {
        if (el.classList.contains('pcn-create') || el.classList.contains('pcn-search')) return;
        if (el.dataset.pcnGlassBound !== '1') {
          el.dataset.pcnGlassBound = '1';
          el.addEventListener('pointerenter', () => applyRightGlass(el));
          el.addEventListener('pointerleave', () => applyRightGlass(null));
        }
        const hover = hoverEl === el || el.matches(':hover');
        el.style.setProperty('background-color', hover
          ? 'var(--pcn-flat-bg-hover, var(--pcn-glass-bg-hover, rgba(255, 255, 255, 0.84)))'
          : 'var(--pcn-flat-bg, var(--pcn-glass-bg, rgba(255, 255, 255, 0.64)))', 'important');
        el.style.setProperty('border',
          '1px solid var(--pcn-flat-border, var(--pcn-glass-border, rgba(15, 20, 30, 0.08)))', 'important');
        el.style.setProperty('border-radius', '999px', 'important');
        el.style.setProperty('box-shadow',
          'var(--pcn-flat-shadow, var(--pcn-glass-shadow, 0 12px 34px rgba(15, 20, 30, 0.14)))', 'important');
        el.style.setProperty('color',
          'var(--pcn-flat-fg, var(--pcn-glass-fg, var(--ui-text, inherit)))', 'important');
      });
  }

  /** 论坛 / 作品同组时渲染分段控制器：当前路由用深色药丸高亮。
      站点给作品链接加了 bg-transparent! / hover:bg-accented!（@layer utilities 的 !important），
      普通 CSS 压不住，这里用内联 !important 控制底色、文字色与投影。 */
  function applyNavSegStyle(hoverEl) {
    const links = [forumLink, worksLink].filter(Boolean);
    if (!links.length) return;
    const grouped = !!navEl && !navEl.classList.contains('pcn-nav-split');
    links.forEach((a) => {
      if (!grouped) {
        ['background-color', 'color', 'box-shadow'].forEach((prop) => a.style.removeProperty(prop));
        return;
      }
      const active = a.getAttribute('aria-current') === 'page' || a.classList.contains('router-link-active');
      const hover = hoverEl === a || a.matches(':hover');
      a.style.setProperty('background-color',
        active ? 'var(--pcn-seg-active-bg, #1d1d1f)'
          : hover ? 'var(--pcn-seg-hover-bg, rgba(15, 20, 30, 0.06))' : 'transparent', 'important');
      a.style.setProperty('color',
        active ? 'var(--pcn-seg-active-fg, #ffffff)'
          : 'var(--pcn-seg-fg, var(--ui-text-muted, #5f6875))', 'important');
      a.style.setProperty('box-shadow',
        active ? 'var(--pcn-flat-shadow, var(--pcn-seg-active-shadow, 0 2px 6px rgba(15, 20, 30, 0.22)))' : 'none', 'important');
    });
  }

  /**
   * 左右两侧宽度不同时，自动外边距只能把中间组推到「剩余空间等分」的位置，
   * 这里量出中间组的实际中心，再用 --pcn-shift 补偿到顶栏自己的中心。
   * 注意基准取顶栏（而非视口）：公式编辑器分屏时页面正文区会整体收窄，
   * 顶栏跟着变窄，此时仍按视口居中的话中间组会被推到右侧面板下面。
   */
  function alignCenter() {
    if (!header) return;
    const slot = slots.center;
    const current = parseFloat(header.style.getPropertyValue('--pcn-shift')) || 0;

    // 中间组为空时清掉历史位移，避免残留
    if (!slot || !slot.isConnected || !slot.children.length) {
      if (current) header.style.removeProperty('--pcn-shift');
      return;
    }

    const rect = slot.getBoundingClientRect();
    if (!rect.width) return;
    // rect 已包含当前相对位移，先减掉再算布局中心
    const layoutCenter = rect.left + rect.width / 2 - current;
    // 顶栏内容盒中心（左右内边距不对称时补半差），没有收窄时与视口中心一致
    const hRect = header.getBoundingClientRect();
    const cs = getComputedStyle(header);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const target = hRect.left + (padL + hRect.width - padR) / 2;
    const shift = Math.round(target - layoutCenter);
    if (Math.abs(shift - current) >= 1) {
      header.style.setProperty('--pcn-shift', shift + 'px');
    }
  }

  function applyAll() {
    applyBottombar();
    applyMaterial();
    applyGlass();
    applyShade();
    if (!header) return;
    applyItemModes();
    applyLayout();
    alignCenter();
  }

  /** 帖子底部操作栏开关：关闭后恢复站点原生样式 */
  function applyBottombar() {
    document.documentElement.classList.toggle('pcn-post-bottombar', postBottombar);
    ensureBottombarTop();
  }

  /** 把「返回顶部」按钮挂进底部操作组，站点重渲染后自动补回并保持在末尾 */
  function ensureBottombarTop() {
    if (!postBottombar) {
      document.querySelectorAll('.pcn-bottombar-top').forEach((el) => el.remove());
      return;
    }
    const bar = document.querySelector(BOTTOMBAR_SEL);
    const group = bar && bar.lastElementChild;
    if (!group) return;

    let btn = group.querySelector('.pcn-bottombar-top');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pcn-bottombar-top';
      btn.title = '返回顶部';
      btn.setAttribute('aria-label', '返回顶部');
      btn.innerHTML = icon('top');
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        scrollPostToTop(bar);
      });
    }
    if (group.lastElementChild !== btn) group.appendChild(btn);
  }

  /** 帖子页可能滚在 window，也可能滚在内层容器，逐级向上找可滚动祖先 */
  function scrollPostToTop(bar) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior = reduce ? 'auto' : 'smooth';
    let el = bar.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
      const style = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1) {
        el.scrollTo({ top: 0, behavior: behavior });
        return;
      }
      el = el.parentElement;
    }
    (document.scrollingElement || document.documentElement).scrollTo({ top: 0, behavior: behavior });
  }

  /** 材质类名只挂在 html 上，CSS 负责把顶栏 / 底栏玻璃切换成对应表面 */
  function applyMaterial() {
    const root = document.documentElement;
    root.classList.toggle('pcn-flat', material === 'flat');
    root.classList.toggle('pcn-glass-flat', material === 'glass-flat');
  }

  /** 把毛玻璃配置写成 CSS 变量，设置页拖动滑杆后即时生效。
      同时写到根元素，让首页 Hero、搜索页的大搜索框等页外组件也能同步。 */
  function applyGlass() {
    const alpha = String(glass.opacity / 100);
    const blur = glass.blur + 'px';
    document.documentElement.style.setProperty('--pcn-glass-alpha', alpha);
    document.documentElement.style.setProperty('--pcn-glass-blur', blur);
    if (!header) return;
    header.style.setProperty('--pcn-glass-alpha', alpha);
    header.style.setProperty('--pcn-glass-blur', blur);
  }

  /** 把内阴影配置写成 CSS 变量，设置页拖动滑杆后即时生效 */
  function applyShade() {
    const opacity = String(shade.opacity / 100);
    const fade = shade.blur + '%';
    document.documentElement.style.setProperty('--pcn-shade-opacity', opacity);
    document.documentElement.style.setProperty('--pcn-shade-fade', fade);
    if (!header) return;
    header.style.setProperty('--pcn-shade-opacity', opacity);
    header.style.setProperty('--pcn-shade-fade', fade);
  }

  /**
   * 站点在路由切换 / 滚动状态变化时会改写顶栏节点的 class，
   * 把扩展加上的 pcn-* 标记一起覆盖掉。这里做一次轻量体检，
   * 只判断标记和节点是否还在位，避免无谓重排。
   */
  function needsRepair() {
    if (!header || !header.isConnected) return true;
    if (!header.classList.contains('pcn-header')) return true;

    const inHeader = (el) => el && el.isConnected && header.contains(el);
    if (rightGroup && (!inHeader(rightGroup) || !rightGroup.classList.contains('pcn-right'))) return true;
    if (navEl && !inHeader(navEl)) return true;
    if (searchForm && !inHeader(searchForm)) return true;
    if (createBtn && !inHeader(createBtn)) return true;
    if (forumLink && !inHeader(forumLink)) return true;
    if (worksLink && !inHeader(worksLink)) return true;

    if (navEl && !navEl.classList.contains('pcn-nav')) return true;
    if (searchForm && !searchForm.classList.contains('pcn-search')) return true;
    if (createBtn && !createBtn.classList.contains('pcn-create')) return true;
    if (forumLink && (!forumLink.classList.contains('pcn-forum') || !forumLink.querySelector('.pcn-ico'))) return true;
    if (worksLink && (!worksLink.classList.contains('pcn-works') || !worksLink.querySelector('.pcn-ico'))) return true;
    if (searchForm && !searchForm.querySelector('.pcn-search-toggle')) return true;

    return ZONES.some((zone) => !slots[zone] || !slots[zone].isConnected);
  }

  /** 标记被站点清掉后立即补装。
      必须在 MutationObserver 的微任务里同步完成：站点在渲染帧内改写 class，
      若推迟到 requestAnimationFrame 会晚一帧，用户仍能看到一帧错乱。 */
  function scheduleRepair() {
    if (repairing) return;
    repairing = true;
    try {
      if (needsRepair()) ensure();
    } finally {
      repairing = false;
    }
  }

  /** 监听顶栏自身的 class 变化；顶栏被整体替换时由低频看护兜底 */
  function watchHeader() {
    if (!header) return;
    if (!headerObserver) {
      headerObserver = new MutationObserver(() => {
        if (needsRepair()) scheduleRepair();
      });
    }
    if (watchedHeader === header) return;
    headerObserver.disconnect();
    headerObserver.observe(header, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class']
    });
    watchedHeader = header;

    // 宽度变化（窗口缩放、正文区让位）时重新居中中间组：只观察盒子尺寸，自身不会触发循环
    if (!headerSizeObserver) {
      headerSizeObserver = new ResizeObserver(() => alignCenter());
    }
    headerSizeObserver.disconnect();
    headerSizeObserver.observe(header);
  }

  function ensure() {
    if (!document.body) return false;

    const found = document.querySelector(HEADER_SEL);
    if (!found) return false;

    const nav = found.querySelector(NAV_SEL);
    const form = found.querySelector(SEARCH_SEL);
    const create = found.querySelector(CREATE_SEL);
    if (!nav || !form || !create) return false;

    // 右侧操作组只标记一次；之后搜索框 / 创作可能已被搬到位置容器里。
    // 站点改写 class 会清掉 pcn-right，此时优先沿用仍在顶栏内的缓存引用，
    // 避免把位置容器误认成右侧操作组。
    let right = found.querySelector('.pcn-right');
    if (!right) {
      if (rightGroup && rightGroup.isConnected && found.contains(rightGroup) && rightGroup !== found) {
        right = rightGroup;
      } else {
        right = form.parentElement;
        if (!right || !right.contains(create) || right.classList.contains('pcn-slot')) return false;
      }
    }

    header = found;
    rightGroup = right;
    navEl = nav;
    searchForm = form;
    createBtn = create;

    header.classList.add('pcn-header');
    right.classList.add('pcn-right');

    prepareNav(nav);
    prepareSearch(form);
    create.classList.add('pcn-create');
    bindCreate(create);

    ensureSlots();
    applyAll();
    watchHeader();
    return true;
  }

  function boot() {
    if (ensure()) return;
    if (++tries > 40) return;
    setTimeout(boot, 250);
  }

  /** 帖子详情页需要把封面模糊背景延伸到顶栏后方，避免顶部露出白色空带 */
  const POST_PATH_RE = /^\/forum\/post\//;
  function syncPageKind() {
    document.documentElement.classList.toggle('pcn-post-page', POST_PATH_RE.test(location.pathname));
  }

  syncPageKind();
  readSettings();
  bindStorage();
  boot();

  window.addEventListener('resize', () => requestAnimationFrame(alignCenter));
  // 首页 Hero 收起 / 展开顶栏中间组时，通知这里重新测量居中位移
  window.addEventListener('pcn:topbar-align', () => requestAnimationFrame(alignCenter));

  // 站点是 SPA，登录状态或路由变化可能替换顶栏节点；低频看护即可，成本极低。
  setInterval(() => {
    syncPageKind();
    ensureBottombarTop();
    ensure();
  }, 1200);
})();

/* 玻璃组件高光跟随指针：把指针相对组件的百分比位置写入 --glass-glow-x / y */
(() => {
  'use strict';

  const GLASS_SELECTOR = [
    'header.pcn-header .pcn-slot > .pcn-forum',
    'header.pcn-header .pcn-slot > .pcn-works',
    'header.pcn-header .pcn-search',
    'header.pcn-header .pcn-search-toggle',
    'header.pcn-header .pcn-right a',
    'header.pcn-header .pcn-right button',
    'header.pcn-header .pcn-right [role="button"]',
    'header.pcn-header .pcn-create',
    'header.pcn-header .pcs-searchtab',
    'header.pcn-header .pcn-nav',
    'header[role="banner"] form[role="search"]',
    '[data-slot="list"].bg-input',
    '.pcn-hero-search',
    '.pcs-form',
    '.pcs-searchtab'
  ].join(',');

  const SPREAD_MS = 300; // 与 CSS 中 --glass-spread 的过渡时长保持一致
  let raf = 0;
  let pending = null;
  let pressedEl = null;
  let pressAt = 0;
  let reformTimer = 0;

  function flush() {
    raf = 0;
    const p = pending;
    pending = null;
    if (!p || !p.el.isConnected) return;
    p.el.style.setProperty('--glass-glow-x', p.x.toFixed(2) + '%');
    p.el.style.setProperty('--glass-glow-y', p.y.toFixed(2) + '%');
  }

  function track(e) {
    const el = e.target instanceof Element ? e.target.closest(GLASS_SELECTOR) : null;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pending = {
      el,
      x: ((e.clientX - rect.left) / rect.width) * 100,
      y: ((e.clientY - rect.top) / rect.height) * 100
    };
    if (!raf) raf = requestAnimationFrame(flush);
  }

  /* 按下后锁住扩散终点：松手时过渡不回滚，光影继续向外扩散到结束 */
  function lockDiffuse(el) {
    el.style.setProperty('--glass-glow', '0');
    el.style.setProperty('--glass-spread', '170%');
  }

  function clearLock(el) {
    el.style.removeProperty('--glass-glow');
    el.style.removeProperty('--glass-spread');
  }

  /* 扩散走完后：先关过渡把范围瞬间收回指针中心（此时高光为 0，看不见），
     再恢复过渡，让高光从中心重新放大回未点击状态 */
  function reform(el) {
    reformTimer = 0;
    if (!el.isConnected || !el.matches(':hover')) {
      if (el.isConnected) clearLock(el);
      return;
    }
    const prevTransition = el.style.transition;
    el.style.transition = 'none';
    el.style.setProperty('--glass-glow', '0');
    el.style.setProperty('--glass-spread', '5%');
    void el.offsetWidth; // 让归位在无过渡状态下立即生效
    el.style.transition = prevTransition;
    el.style.removeProperty('--glass-glow');
    el.style.removeProperty('--glass-spread');
  }

  function onDown(e) {
    const el = e.target instanceof Element ? e.target.closest(GLASS_SELECTOR) : null;
    if (!el) return;
    clearTimeout(reformTimer);
    reformTimer = 0;
    if (pressedEl && pressedEl !== el) clearLock(pressedEl);
    pressedEl = el;
    pressAt = performance.now();
    lockDiffuse(el);
  }

  function onUp() {
    const el = pressedEl;
    pressedEl = null;
    if (!el) return;
    const remain = Math.max(0, SPREAD_MS - (performance.now() - pressAt));
    lockDiffuse(el);
    clearTimeout(reformTimer);
    reformTimer = setTimeout(() => reform(el), remain + 20);
  }

  document.addEventListener('pointerover', track, { passive: true, capture: true });
  document.addEventListener('pointermove', track, { passive: true, capture: true });
  document.addEventListener('pointerdown', onDown, { passive: true, capture: true });
  document.addEventListener('pointerup', onUp, { passive: true, capture: true });
  document.addEventListener('pointercancel', onUp, { passive: true, capture: true });
})();
