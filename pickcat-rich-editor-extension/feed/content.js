/**
 * 首页信息流网格布局 —— 内容脚本（命名空间 pcf）
 *
 * 目标：把首页 / 论坛 / 分类页的信息流从「一行一个帖子」切换成一屏多张卡片的网格，
 *      并在列表控制栏放一个列表 / 网格切换按钮，点击即时切换、选择保存在本机。
 *      同时提供信息流过滤：按标题关键词与作者屏蔽帖子，顶部提示条可一键临时恢复。
 *
 * 做法：
 *   1. 只在信息流页面生效，识别站点自带的 section[aria-label$="帖子"] 容器；
 *   2. 网格布局完全交给 feed.css 里的 .pcf-grid 完成，不改站点任何业务逻辑；
 *   3. 切换按钮与过滤按钮注入到 [aria-label="首页列表控制"] 这一行，样式复用站点 --ui-* 令牌；
 *   4. 站点是 SPA 且会频繁重渲染，用 MutationObserver 做定时复查，按钮被移除后自动补回；
 *   5. 布局选择写入 chrome.storage.local 的 pcr_feed_layout（grid / list，默认 grid）；
 *   6. 过滤规则写入 pcf_filter（keywords / authors），命中卡片加 .pcf-filtered 隐藏，
 *      「显示全部」只在当前会话内临时放行，不改动已保存的规则。
 */

(() => {
  'use strict';

  // ============================ 0. 常量 ============================

  /** 设置键：信息流排列方式，默认网格 */
  const LAYOUT_KEY = 'pcr_feed_layout';
  /** 设置键：信息流过滤规则 { keywords: string[], authors: string[] } */
  const FILTER_KEY = 'pcf_filter';
  /** AI 总配置（与设置页共用 pcai_config）：aiEnabled / aiModerate */
  const AI_CONFIG_KEY = 'pcai_config';
  /** AI 预警结果的本地缓存：{ [topicId]: { h, risk, reason, at } } */
  const AI_CACHE_KEY = 'pcf_ai_guard_cache';
  /** 单次提交给模型的帖子数：批次越小越省钱，也越容易定位 */
  const AI_BATCH = 6;
  /** 单次会话最多分析多少张卡片，防止长时间刷信息流消耗过多额度 */
  const AI_MAX_PER_SESSION = 60;
  const AI_CACHE_LIMIT = 300;
  const AI_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
  /** 请求失败后的冷却时间，避免网络异常时反复请求 */
  const AI_FAIL_COOLDOWN = 60 * 1000;
  /** 风险类型 → 用户可读标签 */
  const AI_RISK_LABEL = {
    flame: '疑似引战',
    spam: '疑似重复刷屏',
    low: '疑似低质内容'
  };
  /** 视为信息流页面的路径：首页 / 论坛 / 分类 */
  const FEED_PATH = /^\/$|^\/forum\/?$|^\/forum\/category\/[^/?#]+\/?$/;
  /** 帖子列表容器：站点的 aria-label 为「推荐帖子 / 关注帖子 / 最新帖子」 */
  const FEED_SECTION = 'section[aria-label$="帖子"]';
  /** 列表控制栏：站点在这里放「关注 / 推荐 / 最新」排序标签 */
  const CONTROL_BAR = '[aria-label="首页列表控制"]';

  const ICONS = {
    list: '<path d="M9 6h12"/><path d="M9 12h12"/><path d="M9 18h12"/>' +
      '<path d="M4 6h.01"/><path d="M4 12h.01"/><path d="M4 18h.01"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>' +
      '<rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    filter: '<path d="M3 5h18l-7 8.2V19l-4 2v-7.8z"/>'
  };

  // ============================ 1. 运行状态 ============================

  let layout = 'grid';       // 当前排列方式：grid | list
  let observer = null;       // DOM 变化看护
  let syncTimer = null;      // 合并高频 DOM 变化
  let filter = { keywords: [], authors: [] };  // 当前过滤规则
  let revealAll = false;     // 「显示全部」临时放行（不持久化）
  let filterPop = null;      // 过滤设置浮层
  // AI 内容预警
  let aiEnabled = true;      // AI 总开关
  let aiGuardOn = true;      // 本页是否开启预警
  let aiReady = false;       // 模型配置是否可用（有 Key 或本地模型）
  let aiCache = {};          // topicId → 判定结果
  let aiBusy = false;        // 是否有批次正在请求
  let aiTimer = null;        // 合并高频 DOM 变化
  let aiSessionCount = 0;    // 本页已分析条数
  let aiFailUntil = 0;       // 失败冷却截止时间
  let aiPending = new Set(); // 正在请求中的 topicId
  let aiRevealed = new Set();// 用户已点击查看的 topicId（本页会话）

  // ============================ 2. 工具函数 ============================

  function isFeedPage() {
    return FEED_PATH.test(location.pathname || '/');
  }

  function icon(name, size) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ' +
      'aria-hidden="true">' + ICONS[name] + '</svg>';
  }

  // ============================ 3. 切换按钮 ============================

  function buildToggle() {
    const el = document.createElement('div');
    el.id = 'pcf-toggle';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', '信息流工具栏');
    el.innerHTML =
      '<button type="button" class="pcf-btn" data-pcf-layout="list" title="列表视图" aria-label="列表视图">' +
        icon('list', 16) +
      '</button>' +
      '<button type="button" class="pcf-btn" data-pcf-layout="grid" title="网格视图" aria-label="网格视图">' +
        icon('grid', 16) +
      '</button>' +
      '<button type="button" class="pcf-btn pcf-filter-btn" data-pcf-act="filter" ' +
        'title="信息流筛选" aria-label="信息流筛选" aria-expanded="false">' +
        icon('filter', 16) +
      '</button>';

    el.querySelectorAll('.pcf-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const act = btn.getAttribute('data-pcf-act');
        if (act === 'filter') {
          toggleFilterPop(btn);
          return;
        }
        setLayout(btn.getAttribute('data-pcf-layout'));
      });
    });
    return el;
  }

  function paintToggle(el) {
    if (!el) return;
    el.querySelectorAll('.pcf-btn[data-pcf-layout]').forEach((btn) => {
      const on = btn.getAttribute('data-pcf-layout') === layout;
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const f = el.querySelector('.pcf-filter-btn');
    if (f) {
      const on = filter.keywords.length > 0 || filter.authors.length > 0 || lowQualityActive();
      f.classList.toggle('is-on', on);
      f.setAttribute('title', on ? '信息流筛选（已启用）' : '信息流筛选');
    }
  }

  /** 把按钮放到列表控制栏右侧；站点重渲染把按钮删掉时会自动补回 */
  function ensureToggle() {
    const bar = document.querySelector(CONTROL_BAR);
    if (!bar) return;
    let el = bar.querySelector('#pcf-toggle');
    if (!el) {
      el = buildToggle();
      bar.appendChild(el);
    }
    paintToggle(el);
  }

  function removeToggle() {
    const el = document.getElementById('pcf-toggle');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  // ============================ 4. 布局应用 ============================

  /** 给信息流容器加 / 去网格类；不改动任何帖子节点本身 */
  function applySections() {
    const sections = document.querySelectorAll(FEED_SECTION);
    sections.forEach((section) => {
      const on = layout === 'grid';
      if (on !== section.classList.contains('pcf-grid')) {
        section.classList.toggle('pcf-grid', on);
      }
    });
  }

  /** 离开信息流页面时把残留的网格类、过滤状态与按钮清掉 */
  function clearAll() {
    document.querySelectorAll(FEED_SECTION + '.pcf-grid').forEach((section) => {
      section.classList.remove('pcf-grid');
    });
    document.querySelectorAll('article.pcf-filtered').forEach((card) => {
      card.classList.remove('pcf-filtered');
    });
    document.querySelectorAll('.pcf-filter-note').forEach((note) => {
      if (note.parentNode) note.parentNode.removeChild(note);
    });
    clearAiMasks();
    removeToggle();
    closeFilterPop();
  }

  function sync() {
    if (!isFeedPage()) {
      clearAll();
      return;
    }
    applySections();
    ensureToggle();
    applyFilter();
    applyAiGuard();
  }

  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      sync();
    }, 120);
  }

  function setLayout(next) {
    const value = next === 'list' ? 'list' : 'grid';
    if (layout === value) return;
    layout = value;
    try {
      chrome.storage.local.set({ [LAYOUT_KEY]: layout });
    } catch (e) { /* 扩展上下文失效时忽略 */ }
    sync();
  }

  function applyLayout(value) {
    layout = value === 'list' ? 'list' : 'grid';
    sync();
  }

  // ============================ 4.1 信息流过滤 ============================

  /** 文本列表统一按行 / 逗号 / 顿号 / 分号切分，最多保存 100 条 */
  function parseList(text) {
    return String(text || '')
      .split(/[\n,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);
  }

  function normalizeText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function normalizeAuthor(s) {
    return normalizeText(s).replace(/^@+/, '');
  }

  /** 作者名允许带「楼主」等后缀：整串或按空格切出的词命中都算 */
  function authorMatches(name, want) {
    if (!want) return false;
    if (name === want) return true;
    return name.split(' ').indexOf(want) !== -1;
  }

  function lowQualityActive() {
    return filter.lowQuality === true && aiEnabled && aiGuardOn;
  }

  function filterActive() {
    return filter.keywords.length > 0 || filter.authors.length > 0 || lowQualityActive();
  }

  /** 卡片内的帖子列表：优先 data-slot=root，兜底普通 article */
  function feedCards(section) {
    const cards = section.querySelectorAll('article[data-slot="root"]');
    return cards.length ? cards : section.querySelectorAll('article');
  }

  /** 卡片标题：优先 h2 / h3 里的帖子链接，退化到第一个帖子链接 */
  function cardTitle(card) {
    const link =
      card.querySelector('h2 a[href*="/forum/post/"]') ||
      card.querySelector('h3 a[href*="/forum/post/"]') ||
      card.querySelector('a[href*="/forum/post/"]');
    return link ? normalizeText(link.textContent) : '';
  }

  /** 卡片作者名：作者链接文本 + 站点可能带的 data-username */
  function cardAuthors(card) {
    const names = [];
    card.querySelectorAll('a[href*="/profile/"]').forEach((a) => {
      const name = normalizeAuthor(a.textContent);
      if (name) names.push(name);
    });
    card.querySelectorAll('[data-username]').forEach((n) => {
      const name = normalizeAuthor(n.getAttribute('data-username'));
      if (name) names.push(name);
    });
    return names;
  }

  /** 是否命中「低质量」过滤：使用 AI 预警的 low 判定，并校验内容指纹 */
  function isLowQualityCard(card) {
    if (!aiEnabled || !aiGuardOn) return false;
    const id = cardTopicId(card);
    if (!id) return false;
    const entry = aiCache[id];
    if (!entry || entry.risk !== 'low') return false;
    if (!entry.h) return true;
    return entry.h === aiPayload(card, id).h;
  }

  function matchesFilter(card) {
    if (!filterActive()) return false;
    if (lowQualityActive() && isLowQualityCard(card)) return true;
    const title = cardTitle(card);
    if (title) {
      for (let i = 0; i < filter.keywords.length; i += 1) {
        if (title.indexOf(normalizeText(filter.keywords[i])) !== -1) return true;
      }
    }
    if (filter.authors.length) {
      const authors = cardAuthors(card);
      for (let i = 0; i < filter.authors.length; i += 1) {
        const want = normalizeAuthor(filter.authors[i]);
        for (let j = 0; j < authors.length; j += 1) {
          if (authorMatches(authors[j], want)) return true;
        }
      }
    }
    return false;
  }

  /** 顶部提示条：显示隐藏条数，按钮临时显示 / 重新过滤 */
  function updateNote(section, matched) {
    let note = section.querySelector(':scope > .pcf-filter-note');
    if (!filterActive() || !matched) {
      if (note && note.parentNode) note.parentNode.removeChild(note);
      return;
    }
    if (!note) {
      note = document.createElement('div');
      note.className = 'pcf-filter-note';
      note.innerHTML =
        '<span class="pcf-filter-note-text"></span>' +
        '<button type="button" class="pcf-filter-note-btn"></button>';
      note.querySelector('.pcf-filter-note-btn').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        revealAll = !revealAll;
        sync();
      });
      section.insertBefore(note, section.firstChild);
    }
    const text = revealAll
      ? '已临时显示 ' + matched + ' 条被过滤的帖子'
      : '已按过滤规则隐藏 ' + matched + ' 条帖子';
    const label = revealAll ? '重新过滤' : '显示全部';
    const textEl = note.querySelector('.pcf-filter-note-text');
    const btnEl = note.querySelector('.pcf-filter-note-btn');
    // 只在文案变化时写入，避免 textContent 反复触发 MutationObserver
    if (textEl.textContent !== text) textEl.textContent = text;
    if (btnEl.textContent !== label) btnEl.textContent = label;
  }

  /** 逐卡片比对规则；隐藏只加类名，不改站点节点结构 */
  function applyFilter() {
    document.querySelectorAll(FEED_SECTION).forEach((section) => {
      let matched = 0;
      feedCards(section).forEach((card) => {
        const hit = matchesFilter(card);
        if (hit) matched += 1;
        card.classList.toggle('pcf-filtered', hit && !revealAll);
      });
      updateNote(section, matched);
    });
  }

  function applyFilterCfg(cfg) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    filter = {
      keywords: Array.isArray(c.keywords) ? c.keywords.map(String).filter(Boolean).slice(0, 100) : [],
      authors: Array.isArray(c.authors) ? c.authors.map(String).filter(Boolean).slice(0, 100) : [],
      lowQuality: c.lowQuality === true
    };
    revealAll = false;
    sync();
  }

  // ============================ 4.2 AI 内容预警 ============================
  // AI 只负责「标记」，不直接隐藏：命中卡片盖上模糊遮罩，用户点击后才显示正文。

  function cardTopicId(card) {
    const link = card.querySelector('a[href*="/forum/post/"]');
    if (!link) return '';
    const match = String(link.href || '').match(/\/forum\/post\/([^/?#]+)/);
    // 带上站点域名：两个站点共用同一份缓存，避免数字 id 相撞导致误遮罩
    return match ? location.host + ':' + match[1] : '';
  }

  function cardRawTitle(card) {
    const link =
      card.querySelector('h2 a[href*="/forum/post/"]') ||
      card.querySelector('h3 a[href*="/forum/post/"]') ||
      card.querySelector('a[href*="/forum/post/"]');
    return link ? String(link.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function cardAuthor(card) {
    const link = card.querySelector('a[href*="/profile/"]');
    if (link) return String(link.textContent || '').replace(/\s+/g, ' ').trim();
    const node = card.querySelector('[data-username]');
    return node ? String(node.getAttribute('data-username') || '').trim() : '';
  }

  /** 卡片正文：优先取段落，避开时间 / 浏览量等易变元信息，减少缓存失效 */
  function cardTextForAi(card) {
    const parts = [];
    card.querySelectorAll('p').forEach((p) => {
      const text = String(p.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) parts.push(text);
    });
    if (parts.length) return parts.join(' ').slice(0, 800);

    // 紧凑布局没有段落时，退回整卡文本（跳过自己注入的遮罩 / 标签）
    let out = '';
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (parent && parent.closest('.pcf-ai-mask, .pcf-ai-tag')) continue;
      const text = node.nodeValue;
      if (!text) continue;
      out += text + ' ';
      if (out.length > 900) break;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function hashText(text) {
    let h = 5381;
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /** 卡片 → 模型输入：标题 / 摘要 / 作者，带内容指纹用于缓存校验 */
  function aiPayload(card, id) {
    const title = cardRawTitle(card);
    let text = cardTextForAi(card);
    if (title && text.indexOf(title) === 0) text = text.slice(title.length).trim();
    return {
      id,
      title: title.slice(0, 160),
      text: text.slice(0, 400),
      author: cardAuthor(card).slice(0, 40),
      h: hashText(title + '\n' + text)
    };
  }

  function visibleFeedCards() {
    const list = [];
    document.querySelectorAll(FEED_SECTION).forEach((section) => {
      feedCards(section).forEach((card) => {
        if (!card.getClientRects().length) return; // 已被过滤隐藏的卡片不浪费额度
        const rect = card.getBoundingClientRect();
        if (rect.bottom < -240 || rect.top > window.innerHeight * 1.6) return;
        list.push(card);
      });
    });
    return list;
  }

  function clearAiMasks() {
    document.querySelectorAll('.pcf-ai-mask, .pcf-ai-tag').forEach((el) => {
      if (el.parentNode) el.parentNode.removeChild(el);
    });
    document.querySelectorAll('.pcf-ai-flagged, .pcf-ai-revealed').forEach((card) => {
      card.classList.remove('pcf-ai-flagged', 'pcf-ai-revealed');
    });
    if (aiTimer) {
      clearTimeout(aiTimer);
      aiTimer = null;
    }
  }

  function removeAiMask(card) {
    card.classList.remove('pcf-ai-flagged', 'pcf-ai-revealed');
    card.querySelectorAll(':scope > .pcf-ai-mask, :scope > .pcf-ai-tag').forEach((el) => {
      if (el.parentNode) el.parentNode.removeChild(el);
    });
  }

  function ensureAiMask(card, id, entry) {
    const label = AI_RISK_LABEL[entry.risk] || 'AI 预警';
    card.classList.add('pcf-ai-flagged');

    let mask = card.querySelector(':scope > .pcf-ai-mask');
    if (!mask) {
      mask = document.createElement('div');
      mask.className = 'pcf-ai-mask';
      mask.setAttribute('role', 'button');
      mask.setAttribute('tabindex', '0');
      mask.innerHTML =
        '<div class="pcf-ai-mask-inner">' +
          '<span class="pcf-ai-chip"></span>' +
          '<span class="pcf-ai-reason"></span>' +
          '<span class="pcf-ai-hint">点击查看内容</span>' +
        '</div>';
      mask.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        revealAiCard(card, id);
      });
      mask.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        revealAiCard(card, id);
      });
      card.appendChild(mask);
    }
    mask.dataset.risk = entry.risk;
    mask.setAttribute('aria-label', label + '，' + (entry.reason || '点击查看内容'));
    const chip = mask.querySelector('.pcf-ai-chip');
    if (chip && chip.textContent !== label) chip.textContent = label;
    const reasonText = entry.reason || 'AI 判断这条内容可能需要留意';
    const reason = mask.querySelector('.pcf-ai-reason');
    if (reason && reason.textContent !== reasonText) reason.textContent = reasonText;

    let tag = card.querySelector(':scope > .pcf-ai-tag');
    if (!tag) {
      tag = document.createElement('button');
      tag.type = 'button';
      tag.className = 'pcf-ai-tag';
      tag.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        remaskAiCard(card, id);
      });
      card.appendChild(tag);
    }
    tag.dataset.risk = entry.risk;
    const tagText = 'AI · ' + label;
    if (tag.textContent !== tagText) tag.textContent = tagText;
    tag.setAttribute('aria-label', '重新模糊：' + label);
    tag.hidden = !aiRevealed.has(id);

    const revealed = aiRevealed.has(id);
    card.classList.toggle('pcf-ai-revealed', revealed);
    mask.hidden = revealed;
  }

  function revealAiCard(card, id) {
    aiRevealed.add(id);
    card.classList.add('pcf-ai-revealed');
    const mask = card.querySelector(':scope > .pcf-ai-mask');
    if (mask) mask.hidden = true;
    const tag = card.querySelector(':scope > .pcf-ai-tag');
    if (tag) tag.hidden = false;
  }

  function remaskAiCard(card, id) {
    aiRevealed.delete(id);
    card.classList.remove('pcf-ai-revealed');
    const mask = card.querySelector(':scope > .pcf-ai-mask');
    if (mask) mask.hidden = false;
    const tag = card.querySelector(':scope > .pcf-ai-tag');
    if (tag) tag.hidden = true;
  }

  /** 应用缓存里的判定：命中的卡片盖遮罩，其余卡片移除旧遮罩 */
  function applyAiGuard() {
    if (!aiEnabled || !aiGuardOn) {
      clearAiMasks();
      return;
    }
    document.querySelectorAll(FEED_SECTION).forEach((section) => {
      feedCards(section).forEach((card) => {
        const id = cardTopicId(card);
        if (!id) { removeAiMask(card); return; }
        const entry = aiCache[id];
        if (!entry || !entry.risk || entry.risk === 'none') { removeAiMask(card); return; }
        const payload = aiPayload(card, id);
        if (entry.h && entry.h !== payload.h) { removeAiMask(card); return; }
        ensureAiMask(card, id, entry);
      });
    });
    queueModeration();
  }

  /** 把待分析卡片合并成一次请求；批次完成后自动继续下一批 */
  function queueModeration() {
    if (!aiEnabled || !aiGuardOn || !aiReady) return;
    if (aiTimer || aiBusy) return;
    if (Date.now() < aiFailUntil) return;
    if (aiSessionCount >= AI_MAX_PER_SESSION) return;
    aiTimer = setTimeout(() => {
      aiTimer = null;
      runModeration();
    }, 700);
  }

  function runModeration() {
    if (!aiEnabled || !aiGuardOn || !aiReady || aiBusy) return;
    if (Date.now() < aiFailUntil || aiSessionCount >= AI_MAX_PER_SESSION) return;

    const batch = [];
    visibleFeedCards().forEach((card) => {
      if (batch.length >= AI_BATCH) return;
      const id = cardTopicId(card);
      if (!id || aiPending.has(id)) return;
      const payload = aiPayload(card, id);
      if (!payload.title && !payload.text) return;
      const hit = aiCache[id];
      if (hit && hit.h === payload.h) return;   // 已判定过（含正常内容）
      batch.push(payload);
    });
    if (!batch.length) return;

    aiBusy = true;
    batch.forEach((item) => aiPending.add(item.id));
    const finish = () => {
      aiBusy = false;
      batch.forEach((item) => aiPending.delete(item.id));
    };

    try {
      chrome.runtime.sendMessage({ type: 'pcf-moderate', items: batch }, (res) => {
        const err = chrome.runtime.lastError;
        finish();
        if (err) {
          aiFailUntil = Date.now() + AI_FAIL_COOLDOWN;
          return;
        }
        if (!res || !res.ok) {
          if (res && res.code === 'AI_DISABLED') {
            aiEnabled = false;
            aiGuardOn = false;
            clearAiMasks();
            sync();
            return;
          }
          if (res && res.code === 'FEATURE_DISABLED') {
            aiGuardOn = false;
            clearAiMasks();
            sync();
            return;
          }
          aiFailUntil = Date.now() + AI_FAIL_COOLDOWN;
          return;
        }

        aiSessionCount += batch.length;
        const flagged = new Map(((res.results) || []).map((r) => [r.id, r]));
        const now = Date.now();
        batch.forEach((item) => {
          const hit = flagged.get(item.id);
          aiCache[item.id] = {
            h: item.h,
            risk: hit ? hit.risk : 'none',
            reason: hit ? hit.reason : '',
            at: now
          };
        });
        pruneAiCache();
        persistAiCache();
        sync();
      });
    } catch (e) {
      finish();
      aiFailUntil = Date.now() + AI_FAIL_COOLDOWN;
    }
  }

  function pruneAiCache() {
    const now = Date.now();
    const ids = Object.keys(aiCache);
    ids.forEach((id) => {
      const entry = aiCache[id];
      if (!entry || !entry.at || now - entry.at > AI_CACHE_TTL) delete aiCache[id];
    });
    const left = Object.keys(aiCache);
    if (left.length > AI_CACHE_LIMIT) {
      left
        .sort((a, b) => (aiCache[a].at || 0) - (aiCache[b].at || 0))
        .slice(0, left.length - AI_CACHE_LIMIT)
        .forEach((id) => { delete aiCache[id]; });
    }
  }

  function persistAiCache() {
    try {
      chrome.storage.local.set({ [AI_CACHE_KEY]: aiCache });
    } catch (e) { /* 扩展上下文失效时忽略 */ }
  }

  function applyAiConfig(cfg) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    aiEnabled = c.aiEnabled !== false;
    aiGuardOn = aiEnabled && c.aiModerate !== false;
    // 没有 Key 的自定义 / 云端模型不发请求，避免空请求反复失败；本地 Ollama 无需 Key
    const localBase = /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(String(c.baseUrl || ''));
    aiReady = aiEnabled && (!!String(c.apiKey || '').trim() || c.provider === 'ollama' || localBase);
    if (!aiGuardOn) clearAiMasks();
    sync();
  }

  function applyAiCache(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const now = Date.now();
    aiCache = {};
    Object.keys(src).forEach((id) => {
      const entry = src[id];
      if (!entry || typeof entry !== 'object') return;
      if (!entry.at || now - entry.at > AI_CACHE_TTL) return;
      const risk = entry.risk === 'flame' || entry.risk === 'spam' || entry.risk === 'low' ? entry.risk : 'none';
      aiCache[id] = { h: String(entry.h || ''), risk, reason: String(entry.reason || ''), at: Number(entry.at) || 0 };
    });
    sync();
  }

  /** 筛选面板里的 AI 预警开关：写回 pcai_config.aiModerate */
  function setAiGuard(on) {
    if (!aiEnabled) return;
    const next = !!on;
    if (next === aiGuardOn) return;
    aiGuardOn = next;
    if (!aiGuardOn) {
      clearAiMasks();
      aiRevealed.clear();
    }
    try {
      chrome.storage.local.get(AI_CONFIG_KEY, (raw) => {
        if (chrome.runtime.lastError) return;
        const cfg = raw && raw[AI_CONFIG_KEY] && typeof raw[AI_CONFIG_KEY] === 'object'
          ? raw[AI_CONFIG_KEY]
          : {};
        chrome.storage.local.set({ [AI_CONFIG_KEY]: { ...cfg, aiModerate: aiGuardOn } });
      });
    } catch (e) { /* 扩展上下文失效时忽略 */ }
    sync();
  }

  // ---------- 筛选设置浮层 ----------

  function buildFilterPop() {
    const el = document.createElement('div');
    el.id = 'pcf-filter-pop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '信息流筛选设置');
    el.hidden = true;
    el.innerHTML =
      '<div class="pcf-fp-head">' +
        '<strong>信息流筛选</strong>' +
        '<button type="button" class="pcf-fp-close" aria-label="关闭">×</button>' +
      '</div>' +
      '<label class="pcf-fp-field">' +
        '<span>屏蔽关键词<em>标题包含即隐藏，每行一个</em></span>' +
        '<textarea id="pcf-fp-keywords" rows="3" placeholder="例如：抽奖"></textarea>' +
      '</label>' +
      '<label class="pcf-fp-field">' +
        '<span>屏蔽作者<em>可写 @用户名，每行一个</em></span>' +
        '<textarea id="pcf-fp-authors" rows="2" placeholder="@用户名"></textarea>' +
      '</label>' +
      '<label class="pcf-fp-check" id="pcf-fp-ai-row">' +
        '<span class="pcf-fp-check-text">AI 内容预警' +
          '<em>标记引战 / 刷屏 / 低质，点击遮罩查看</em>' +
        '</span>' +
        '<input type="checkbox" id="pcf-fp-ai-guard" class="pcf-fp-switch" />' +
      '</label>' +
      '<label class="pcf-fp-check" id="pcf-fp-lowquality-row">' +
        '<span class="pcf-fp-check-text">隐藏低质量帖子' +
          '<em>使用 AI 预警的「低质」判定，判定后自动隐藏</em>' +
        '</span>' +
        '<input type="checkbox" id="pcf-fp-lowquality" class="pcf-fp-switch" />' +
      '</label>' +
      '<div class="pcf-fp-foot">' +
        '<button type="button" class="pcf-fp-btn" data-pcf-fp="clear">清空</button>' +
        '<button type="button" class="pcf-fp-btn pcf-fp-btn--primary" data-pcf-fp="save">保存并应用</button>' +
      '</div>';

    el.querySelector('.pcf-fp-close').addEventListener('click', closeFilterPop);
    el.querySelector('[data-pcf-fp="clear"]').addEventListener('click', () => {
      el.querySelector('#pcf-fp-keywords').value = '';
      el.querySelector('#pcf-fp-authors').value = '';
      const low = el.querySelector('#pcf-fp-lowquality');
      if (low) low.checked = false;
    });
    el.querySelector('[data-pcf-fp="save"]').addEventListener('click', () => {
      const low = el.querySelector('#pcf-fp-lowquality');
      const aiEl = el.querySelector('#pcf-fp-ai-guard');
      if (aiEl && !aiEl.disabled) setAiGuard(!!aiEl.checked);
      const next = {
        keywords: parseList(el.querySelector('#pcf-fp-keywords').value),
        authors: parseList(el.querySelector('#pcf-fp-authors').value),
        lowQuality: !!(low && low.checked)
      };
      filter = next;
      revealAll = false;
      try {
        chrome.storage.local.set({ [FILTER_KEY]: next });
      } catch (e) { /* 扩展上下文失效时忽略 */ }
      closeFilterPop();
      sync();
    });

    document.body.appendChild(el);
    return el;
  }

  function openFilterPop(anchor) {
    // 站点重渲染可能把浮层从 body 上摘掉，失效时重建
    if (!filterPop || !filterPop.isConnected) filterPop = buildFilterPop();
    filterPop.querySelector('#pcf-fp-keywords').value = filter.keywords.join('\n');
    filterPop.querySelector('#pcf-fp-authors').value = filter.authors.join('\n');

    // AI 内容预警：AI 总开关关闭时置灰；未配置模型时仍可切换但不会发起请求
    const aiEl = filterPop.querySelector('#pcf-fp-ai-guard');
    const aiRow = filterPop.querySelector('#pcf-fp-ai-row');
    const aiHint = aiRow ? aiRow.querySelector('.pcf-fp-check-text em') : null;
    if (aiEl) {
      aiEl.checked = aiGuardOn;
      aiEl.disabled = !aiEnabled;
    }
    if (aiRow) aiRow.classList.toggle('is-disabled', !aiEnabled);
    if (aiHint) {
      if (!aiEnabled) aiHint.textContent = '需先开启 AI 功能';
      else if (!aiReady) aiHint.textContent = '请先在设置页配置模型';
      else aiHint.textContent = '标记引战 / 刷屏 / 低质，点击遮罩查看';
    }

    // 低质量过滤依赖 AI 预警判定：AI 总开关关闭时不可用，预警关闭时提示先开启
    const low = filterPop.querySelector('#pcf-fp-lowquality');
    const lowRow = filterPop.querySelector('#pcf-fp-lowquality-row');
    const lowHint = lowRow ? lowRow.querySelector('.pcf-fp-check-text em') : null;
    if (low) {
      low.checked = filter.lowQuality === true;
      low.disabled = !aiEnabled;
    }
    if (lowRow) lowRow.classList.toggle('is-disabled', !aiEnabled);
    if (lowHint) {
      if (!aiEnabled) lowHint.textContent = '需先开启 AI 功能';
      else if (!aiGuardOn) lowHint.textContent = '开启 AI 内容预警后生效';
      else lowHint.textContent = '使用 AI 预警的「低质」判定，判定后自动隐藏';
    }

    filterPop.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');

    // 贴着按钮下方展开，右侧不够时向左收，底部不够时翻到按钮上方
    const rect = anchor.getBoundingClientRect();
    const width = filterPop.offsetWidth || 300;
    const height = filterPop.offsetHeight || 240;
    let left = rect.right - width;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 8);
    filterPop.style.left = left + 'px';
    filterPop.style.top = top + 'px';

    const input = filterPop.querySelector('#pcf-fp-keywords');
    if (input) input.focus();
  }

  function closeFilterPop() {
    if (!filterPop || filterPop.hidden) return;
    filterPop.hidden = true;
    const btn = document.querySelector('.pcf-filter-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleFilterPop(anchor) {
    if (filterPop && filterPop.isConnected && !filterPop.hidden) closeFilterPop();
    else openFilterPop(anchor);
  }

  // ============================ 5. 生命周期 ============================

  function boot() {
    try {
      chrome.storage.local.get([LAYOUT_KEY, FILTER_KEY, AI_CONFIG_KEY, AI_CACHE_KEY], (raw) => {
        if (chrome.runtime.lastError) return;
        applyLayout(raw && raw[LAYOUT_KEY]);
        applyFilterCfg(raw && raw[FILTER_KEY]);
        applyAiCache(raw && raw[AI_CACHE_KEY]);
        applyAiConfig(raw && raw[AI_CONFIG_KEY]);
      });
    } catch (e) {
      applyLayout(null);
    }

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[LAYOUT_KEY]) applyLayout(changes[LAYOUT_KEY].newValue);
        if (changes[FILTER_KEY]) applyFilterCfg(changes[FILTER_KEY].newValue);
        if (changes[AI_CONFIG_KEY]) applyAiConfig(changes[AI_CONFIG_KEY].newValue);
        if (changes[AI_CACHE_KEY]) applyAiCache(changes[AI_CACHE_KEY].newValue);
      });
    } catch (e) { /* noop */ }

    // 点空白处 / 按 Esc / 页面滚动时收起过滤浮层
    document.addEventListener('click', (e) => {
      if (!filterPop || filterPop.hidden) return;
      if (filterPop.contains(e.target)) return;
      if (e.target.closest && e.target.closest('.pcf-filter-btn')) return;
      closeFilterPop();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeFilterPop();
    });
    window.addEventListener('scroll', closeFilterPop, { passive: true });

    // 站点首屏是异步渲染的，先跑一次，再靠 MutationObserver 跟进
    sync();

    observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, { childList: true, subtree: true });

    // 站内前进 / 后退时路径会变，配合路由复查
    window.addEventListener('popstate', scheduleSync);
    setInterval(scheduleSync, 1500);
  }

  // 防止扩展被重复注入时出现两套按钮
  if (window.__pickscribeFeedLoaded) return;
  window.__pickscribeFeedLoaded = true;

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot, { once: true });
})();
