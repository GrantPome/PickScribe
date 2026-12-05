/**
 * 顶栏导航重排 —— 内容脚本
 *
 * 目标：
 *   1. 把「论坛 / 作品 / 搜索 / 创作」重排为左 / 中 / 右三组，每一项的位置可在设置页单独配置；
 *   2. 设置页可切换三种显示方式：图标 + 文本（默认）、纯文本、纯图标。
 *
 * 实现约束：
 *   - 三组容器是扩展新建的 .pcn-slot 节点，只搬运站点原生元素，不复制、不重建业务节点，
 *     保留站点 Vue 事件与弹层锚点；
 *   - 中间组用左右自动外边距落在可用区域中心，再用 --pcn-shift 补偿两侧宽度差；
 *   - 不改站点业务逻辑，新增节点与样式均使用 pcn- 前缀；
 *   - 存储键 pcr_topbar_mode / pcr_topbar_layout，与设置页保持一致。
 */

(() => {
  'use strict';

  const MODE_KEY = 'pcr_topbar_mode';
  const MODES = ['both', 'text', 'icon'];
  const DEFAULT_MODE = 'both';

  const LAYOUT_KEY = 'pcr_topbar_layout';
  const ZONES = ['left', 'center', 'right'];
  const ITEMS = ['forum', 'works', 'search', 'create'];
  const DEFAULT_LAYOUT = { forum: 'center', works: 'center', search: 'center', create: 'right' };

  const HEADER_SEL = 'header[role="banner"]';
  const NAV_SEL = 'nav[aria-label="内容导航"]';
  const SEARCH_SEL = 'form[role="search"]';
  const CREATE_SEL = 'button[aria-label="创作"]';

  const ICONS = {
    forum: '<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.8-.9L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5Z"/>',
    works: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>'
      + '<rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'
  };

  let mode = DEFAULT_MODE;
  let layout = { ...DEFAULT_LAYOUT };
  let appliedMode = null;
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

  function normalizeMode(value) {
    return MODES.indexOf(value) === -1 ? DEFAULT_MODE : value;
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
      mode = DEFAULT_MODE;
      layout = { ...DEFAULT_LAYOUT };
      applyAll();
    };
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get([MODE_KEY, LAYOUT_KEY], (raw) => {
          if (done) return;
          if (chrome.runtime && chrome.runtime.lastError) { fallback(); return; }
          done = true;
          mode = normalizeMode(raw && raw[MODE_KEY]);
          layout = normalizeLayout(raw && raw[LAYOUT_KEY]);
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
        if (changes[MODE_KEY]) {
          mode = normalizeMode(changes[MODE_KEY].newValue);
          changed = true;
        }
        if (changes[LAYOUT_KEY]) {
          layout = normalizeLayout(changes[LAYOUT_KEY].newValue);
          changed = true;
        }
        if (changed) applyAll();
      });
    } catch (e) { /* noop */ }
  }

  /** 显示方式（图标 + 文本 / 纯文本 / 纯图标） */
  function applyMode() {
    if (!header) return;
    // 只有显示方式真正变化时才处理搜索框的展开态，
    // 避免低频看护在用户已展开输入框后又把它收起来。
    const changed = appliedMode !== mode || header.dataset.pcnMode !== mode;
    header.dataset.pcnMode = mode;
    appliedMode = mode;
    if (!changed) return;

    const form = header.querySelector('.pcn-search');
    if (!form) return;
    if (mode === 'both') {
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
      if (mode === 'both' || !form.classList.contains('is-expanded')) return;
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
      if (!link.querySelector('.pcn-ico')) {
        const key = (link.getAttribute('href') || '').indexOf('works') !== -1 ? 'works' : 'forum';
        const span = document.createElement('span');
        span.className = 'pcn-ico';
        span.setAttribute('aria-hidden', 'true');
        span.innerHTML = icon(key);
        link.insertBefore(span, link.firstChild);
        if (!link.getAttribute('title')) {
          link.setAttribute('title', (link.textContent || '').trim());
        }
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
    desired[layout.search].push(searchForm);
    desired[layout.create].push(createBtn);

    ZONES.forEach((zone) => syncSlot(zone, desired[zone]));
  }

  /**
   * 左右两侧宽度不同时，自动外边距只能把中间组推到「剩余空间等分」的位置，
   * 这里量出中间组的实际中心，再用 --pcn-shift 补偿到视口中心。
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
    const target = document.documentElement.clientWidth / 2;
    const shift = Math.round(target - layoutCenter);
    if (Math.abs(shift - current) >= 1) {
      header.style.setProperty('--pcn-shift', shift + 'px');
    }
  }

  function applyAll() {
    if (!header) return;
    applyMode();
    applyLayout();
    alignCenter();
  }

  function ensure() {
    if (!document.body) return false;

    const found = document.querySelector(HEADER_SEL);
    if (!found) return false;

    const nav = found.querySelector(NAV_SEL);
    const form = found.querySelector(SEARCH_SEL);
    const create = found.querySelector(CREATE_SEL);
    if (!nav || !form || !create) return false;

    // 右侧操作组只标记一次；之后搜索框 / 创作可能已被搬到位置容器里
    let right = found.querySelector('.pcn-right');
    if (!right) {
      right = form.parentElement;
      if (!right || !right.contains(create)) return false;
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

    ensureSlots();
    applyAll();
    return true;
  }

  function boot() {
    if (ensure()) return;
    if (++tries > 40) return;
    setTimeout(boot, 250);
  }

  readSettings();
  bindStorage();
  boot();

  window.addEventListener('resize', () => requestAnimationFrame(alignCenter));
  // 首页 Hero 收起 / 展开顶栏中间组时，通知这里重新测量居中位移
  window.addEventListener('pcn:topbar-align', () => requestAnimationFrame(alignCenter));

  // 站点是 SPA，登录状态或路由变化可能替换顶栏节点；低频看护即可，成本极低。
  setInterval(ensure, 1200);
})();
