/**
 * 创作小工具栏 —— 自定义链接
 *
 * 站点右侧栏的「创作」区块由页面自身渲染，这里只做纯增量增强：
 *   1. 在标题右上角注入「+」按钮，点击弹出新建链接表单（名称 / 链接 / 图标）；
 *   2. 自定义链接保存在 chrome.storage.local 的 pcr_creation_links，站点重渲染后自动补回；
 *   3. 图标留空时先取目标网站的 favicon.ico，再退到公共 favicon 服务，最后用首字母色块兜底；
 *   4. 注入节点统一带 data-pcw-own，避免被「小组件」模块当成站点板块参与拖拽排序。
 *
 * 工程约定与站内其他模块一致：经典内容脚本、pcc- 前缀、复用站点 --ui-* 设计令牌，
 * 不修改站点任何业务逻辑，只在其后追加自己的节点。
 */

(function () {
  'use strict';

  // ============================ 0. 常量 ============================

  const STORAGE_KEY = 'pcr_creation_links';   // 自定义链接列表
  const SECTION_SEL = 'section[aria-label="创作"]';
  const MAX_LINKS = 40;                        // 上限，避免右栏被无限撑长
  const SYNC_DELAY = 120;                      // 站点重渲染后的补挂延迟

  const ICONS = {
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    caret: '<path d="m9 18 6-6-6-6"/>'
  };

  // ============================ 1. 运行状态 ============================

  let links = [];        // [{ id, name, url, icon }]
  let loaded = false;
  let observer = null;
  let syncTimer = 0;
  let pop = null;        // 新建表单浮层
  let popOwner = null;   // 触发表单的「+」按钮

  // ============================ 2. 工具函数 ============================

  function svg(name, size) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ' +
      'aria-hidden="true">' + ICONS[name] + '</svg>';
  }

  function makeId() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  /** 把用户输入整理成合法的 http/https 地址；站内相对路径也支持 */
  function normalizeUrl(raw) {
    let value = String(raw || '').trim();
    if (!value) return '';
    if (value.startsWith('/')) value = location.origin + value;
    if (!/^https?:\/\//i.test(value)) {
      // 只给「像域名」的输入补协议，避免把随意文本当成网址
      if (!/^[\w-]+(\.[\w-]+)+/.test(value)) return '';
      value = 'https://' + value;
    }
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      return url.href;
    } catch (e) {
      return '';
    }
  }

  /** 自定义图标地址：允许 http/https 与内联图片，其余视为未填写 */
  function normalizeIcon(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (/^data:image\//i.test(value)) return value;
    if (/^https?:\/\//i.test(value)) return value;
    if (/^[\w-]+(\.[\w-]+)+\//.test(value)) return 'https://' + value;
    return '';
  }

  /** 图标候选：目标站点 favicon → DuckDuckGo → Google，逐级失败后回退首字母 */
  function faviconCandidates(rawUrl) {
    const out = [];
    try {
      const url = new URL(rawUrl);
      out.push(url.origin + '/favicon.ico');
      out.push('https://icons.duckduckgo.com/ip3/' + url.hostname + '.ico');
      out.push('https://www.google.com/s2/favicons?domain=' +
        encodeURIComponent(url.hostname) + '&sz=64');
    } catch (e) { /* 无效地址就不提供候选 */ }
    return out;
  }

  function hostLabel(rawUrl) {
    try {
      return new URL(rawUrl).hostname.replace(/^www\./i, '');
    } catch (e) {
      return '';
    }
  }

  /** 首字母色块底色：按名称散列到固定色相，同一链接每次颜色一致 */
  function colorFor(seed) {
    let hash = 0;
    const text = String(seed || '?');
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 360;
    return 'hsl(' + hash + ' 58% 46%)';
  }

  // ============================ 3. 存储 ============================

  function normalizeList(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    raw.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const url = normalizeUrl(item.url);
      if (!url) return;
      let id = typeof item.id === 'string' && item.id ? item.id : makeId();
      while (seen.has(id)) id = makeId();
      seen.add(id);
      const name = (typeof item.name === 'string' ? item.name.trim() : '').slice(0, 24) ||
        hostLabel(url) || '自定义链接';
      out.push({ id: id, name: name, url: url, icon: normalizeIcon(item.icon) });
    });
    return out.slice(0, MAX_LINKS);
  }

  function loadLinks() {
    try {
      chrome.storage.local.get(STORAGE_KEY, (raw) => {
        links = normalizeList(raw && raw[STORAGE_KEY]);
        loaded = true;
        ensure();
      });
    } catch (e) {
      loaded = true;
      ensure();
    }
  }

  function saveLinks() {
    try {
      chrome.storage.local.set({ [STORAGE_KEY]: links }, () => {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* 扩展上下文失效时忽略 */ }
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local' || !changes[STORAGE_KEY]) return;
    links = normalizeList(changes[STORAGE_KEY].newValue);
    ensure();
  }

  // ============================ 4. 挂载与自愈 ============================

  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = 0;
      ensure();
    }, SYNC_DELAY);
  }

  function ensure() {
    if (!loaded || !document.body) return;
    const section = document.querySelector(SECTION_SEL);
    if (!section) {
      // 站点切走页面后，表单不能再悬空挂着
      if (pop && (!popOwner || !popOwner.isConnected)) closePop(false);
      return;
    }
    section.classList.add('pcc-ready');
    ensureAddButton(section);
    renderLinks(section);
  }

  function ensureAddButton(section) {
    let btn = section.querySelector('.pcc-add');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pcc-add';
      btn.setAttribute('data-pcw-own', '');
      btn.title = '新建自定义链接';
      btn.setAttribute('aria-label', '新建自定义链接');
      btn.innerHTML = svg('plus', 15);
      section.appendChild(btn);
    }
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPop(btn);
    });
  }

  function renderLinks(section) {
    // 塞进站点原生列表网格，让「小组件」编辑模式统一接管拖拽与移除
    const grid = section.querySelector('div.grid') || section;

    // 存储里已经不存在的链接，同步把节点收走
    grid.querySelectorAll('[data-pcc-id]').forEach((el) => {
      if (!links.some((link) => link.id === el.dataset.pccId)) el.remove();
    });

    links.forEach((link) => {
      const existing = grid.querySelector('[data-pcc-id="' + link.id + '"]');
      if (existing) {
        updateLink(existing, link);
        return;
      }
      // 只补缺失项、不重排已有节点，避免打断小组件里的拖拽顺序
      grid.appendChild(buildLink(link));
    });
  }

  // ============================ 5. 自定义链接行 ============================

  /** 自定义链接就是一个原生列表项，交互和站点自带条目保持一致 */
  function buildLink(link) {
    const a = document.createElement('a');
    a.className = 'pcc-link';
    a.dataset.pccId = link.id;
    a.dataset.pccSig = '';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    updateLink(a, link);
    return a;
  }

  /** 就地刷新内容：名称 / 地址 / 图标变化时才重绘，避免影响拖拽状态 */
  function updateLink(a, link) {
    const sig = link.name + '\n' + link.url + '\n' + link.icon;
    if (a.dataset.pccSig === sig) return;
    a.dataset.pccSig = sig;
    a.href = link.url;
    a.title = link.url;

    let ico = a.querySelector('.pcc-ico');
    if (!ico) {
      ico = document.createElement('span');
      ico.className = 'pcc-ico';
      ico.setAttribute('aria-hidden', 'true');
      a.appendChild(ico);
    }
    paintIcon(ico, link);

    let name = a.querySelector('.pcc-name');
    if (!name) {
      name = document.createElement('span');
      name.className = 'pcc-name';
      a.appendChild(name);
    }
    name.textContent = link.name;

    if (!a.querySelector('.pcc-caret')) {
      const caret = document.createElement('span');
      caret.className = 'pcc-caret';
      caret.innerHTML = svg('caret', 16);
      a.appendChild(caret);
    }
  }

  /** 图标：用户指定 → 站点 favicon → 公共服务 → 首字母色块 */
  function paintIcon(box, link) {
    box.textContent = '';
    box.classList.remove('is-letter');
    box.style.background = '';

    const sources = [];
    if (link.icon) sources.push(link.icon);
    faviconCandidates(link.url).forEach((url) => {
      if (!sources.includes(url)) sources.push(url);
    });

    if (!sources.length) {
      paintLetter(box, link);
      return;
    }

    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';

    let index = 0;
    img.addEventListener('error', () => {
      index += 1;
      if (index < sources.length) {
        img.src = sources[index];
      } else {
        img.remove();
        paintLetter(box, link);
      }
    });
    img.src = sources[0];
    box.appendChild(img);
  }

  function paintLetter(box, link) {
    const seed = link.name || hostLabel(link.url) || '?';
    box.classList.add('is-letter');
    box.textContent = seed.trim().charAt(0).toUpperCase() || '?';
    box.style.background = colorFor(seed);
  }

  function addLink(data) {
    if (links.length >= MAX_LINKS) return false;
    links = links.concat([{
      id: makeId(),
      name: data.name,
      url: data.url,
      icon: data.icon || ''
    }]);
    saveLinks();
    ensure();
    return true;
  }

  // ============================ 6. 新建表单浮层 ============================

  function openPop(anchor) {
    closePop();
    popOwner = anchor;

    pop = document.createElement('form');
    pop.className = 'pcc-pop';
    pop.noValidate = true;   // 允许省略协议，由 normalizeUrl 统一补全与校验
    pop.setAttribute('data-pcw-own', '');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '新建自定义链接');
    pop.innerHTML =
      '<div class="pcc-pop-head">新建链接</div>' +
      '<label class="pcc-field">' +
        '<span class="pcc-label">名称</span>' +
        '<input class="pcc-input" name="name" type="text" maxlength="24" ' +
          'placeholder="例如 我的主页" autocomplete="off">' +
      '</label>' +
      '<label class="pcc-field">' +
        '<span class="pcc-label">链接</span>' +
        '<input class="pcc-input" name="url" type="url" inputmode="url" ' +
          'placeholder="https://example.com" autocomplete="off" required>' +
      '</label>' +
      '<label class="pcc-field">' +
        '<span class="pcc-label">图标地址<em>可选，留空自动获取网站图标</em></span>' +
        '<span class="pcc-icon-row">' +
          '<span class="pcc-ico pcc-preview" aria-hidden="true"></span>' +
          '<input class="pcc-input" name="icon" type="text" ' +
            'placeholder="https://example.com/icon.png" autocomplete="off">' +
        '</span>' +
      '</label>' +
      '<div class="pcc-err" role="alert" hidden></div>' +
      '<div class="pcc-pop-foot">' +
        '<button class="pcc-btn pcc-cancel" type="button">取消</button>' +
        '<button class="pcc-btn pcc-submit" type="submit">添加</button>' +
      '</div>';

    document.body.appendChild(pop);
    positionPop(anchor);

    const nameInput = pop.querySelector('[name="name"]');
    const urlInput = pop.querySelector('[name="url"]');
    const iconInput = pop.querySelector('[name="icon"]');
    const preview = pop.querySelector('.pcc-preview');
    const errEl = pop.querySelector('.pcc-err');

    // 输入链接或图标时实时刷新预览
    let previewTimer = 0;
    const refreshPreview = () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        if (!pop) return;
        const url = normalizeUrl(urlInput.value);
        paintIcon(preview, {
          name: (nameInput.value || '').trim() || hostLabel(url),
          url: url,
          icon: normalizeIcon(iconInput.value)
        });
      }, 200);
    };
    urlInput.addEventListener('input', refreshPreview);
    iconInput.addEventListener('input', refreshPreview);
    nameInput.addEventListener('input', refreshPreview);
    refreshPreview();

    pop.querySelector('.pcc-cancel').addEventListener('click', (e) => {
      e.preventDefault();
      closePop();
    });

    const showError = (message, field) => {
      errEl.textContent = message;
      errEl.hidden = false;
      if (field) field.focus();
    };

    pop.addEventListener('submit', (e) => {
      e.preventDefault();
      const url = normalizeUrl(urlInput.value);
      if (!url) {
        showError('请输入有效的网址，例如 https://example.com', urlInput);
        return;
      }
      const name = (nameInput.value || '').trim().slice(0, 24) || hostLabel(url) || '自定义链接';
      if (!addLink({ name: name, url: url, icon: normalizeIcon(iconInput.value) })) {
        showError('自定义链接已达上限（' + MAX_LINKS + ' 个）');
        return;
      }
      closePop();
    });

    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeydown, true);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('scroll', onWindowScroll, true);

    requestAnimationFrame(() => {
      if (!pop) return;
      // 等表单排版完成再量一次高度，避免首帧位置偏高
      positionPop(anchor);
      nameInput.focus();
    });
  }

  function positionPop(anchor) {
    if (!pop || !anchor) return;
    const rect = pop.getBoundingClientRect();
    const box = anchor.getBoundingClientRect();
    let left = box.right - rect.width;
    left = Math.max(8, Math.min(left, window.innerWidth - rect.width - 8));
    let top = box.bottom + 8;
    if (top + rect.height > window.innerHeight - 8) {
      top = Math.max(8, box.top - rect.height - 8);
    }
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function onDocPointerDown(e) {
    if (!pop) return;
    if (pop.contains(e.target) || (popOwner && popOwner.contains(e.target))) return;
    closePop(false);
  }

  function onDocKeydown(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    closePop();
  }

  function onWindowResize() {
    if (pop && popOwner) positionPop(popOwner);
  }

  function onWindowScroll(e) {
    if (!pop) return;
    if (pop.contains(e.target)) return;
    closePop(false);
  }

  function closePop(restoreFocus) {
    if (!pop) return;
    const owner = popOwner;
    pop.remove();
    pop = null;
    popOwner = null;
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKeydown, true);
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('scroll', onWindowScroll, true);
    // 只有键盘 / 取消 / 提交这类主动关闭才把焦点还给入口按钮
    if (restoreFocus !== false && owner && owner.isConnected) owner.focus();
  }

  // ============================ 7. 启动 ============================

  function boot() {
    loadLinks();
    observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      chrome.storage.onChanged.addListener(onStorageChanged);
    } catch (e) { /* 旧环境无 onChanged 时忽略 */ }
  }

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot, { once: true });
})();
