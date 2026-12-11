/**
 * 评论区 AI 内容预警（帖子浮层 + 原站点共用）
 *
 * 只标记、不自动隐藏：命中评论盖上模糊遮罩，用户点击后才显示正文；
 * 查看后左上角出现「AI · 风险」角标，可一键重新模糊。
 *
 * 数据来源：
 * - 浮层评论：article.pco-comment[data-role="comment"]（data-id）
 * - 原生评论：#comments 下的 [data-post-id]（站点 PostCommentRow）
 */
(() => {
  if (window.__pcsCommentGuard) return;
  window.__pcsCommentGuard = true;

  const CONFIG_KEY = 'pcai_config';
  const CACHE_KEY = 'pcc_comment_guard_cache';
  const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
  const CACHE_LIMIT = 500;
  const BATCH = 8;                 // 评论区单批比信息流略大：评论更短
  const MAX_PER_PAGE = 100;        // 单页最多分析条数，避免长楼消耗过多额度
  const FAIL_COOLDOWN = 60 * 1000;

  const RISK_LABEL = {
    flame: '疑似引战',
    spam: '疑似刷屏',
    low: '疑似低质评论'
  };

  const OVERLAY_SELECTOR = 'article.pco-comment[data-role="comment"]';
  const NATIVE_SELECTOR = '#comments [data-post-id]';

  // 初始先关闭，等读取真实配置后再决定是否显示遮罩，避免关闭状态下一闪而过
  let cfg = { enabled: true, moderate: false, ready: false };
  let cache = {};                 // host:commentId → { h, risk, reason, at }
  let revealed = new Set();       // 本次页面会话中用户已查看的评论
  let busy = false;
  let scanTimer = null;
  let sessionCount = 0;
  let failUntil = 0;
  let pending = new Set();        // 正在请求中的评论 key

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 600);
  }

  function isOverlay(el) {
    return el.matches(OVERLAY_SELECTOR);
  }

  function commentId(el) {
    return isOverlay(el) ? el.getAttribute('data-id') : el.getAttribute('data-post-id');
  }

  function commentKey(el) {
    const id = commentId(el);
    return id ? location.host + ':' + id : '';
  }

  function bodyOf(el) {
    if (isOverlay(el)) return el.querySelector('.pco-md.pco-md--sm') || el.querySelector('.pco-md');
    return el.querySelector('.comment-body');
  }

  function authorOf(el) {
    const node = isOverlay(el)
      ? el.querySelector('.pco-comment-name')
      : el.querySelector('a[href*="/profile/"], [data-username]');
    if (!node) return '';
    return String(node.textContent || node.getAttribute('data-username') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
  }

  function textOf(el) {
    const body = bodyOf(el);
    if (!body) return '';
    return String(body.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  }

  function hashText(text) {
    // 只保留文字与数字：浮层与原站点对表情 / 标点的渲染可能不同，归一后避免缓存来回失效
    const s = String(text || '')
      .replace(/\s+/g, '')
      .replace(/[^\p{L}\p{N}]/gu, '')
      .toLowerCase();
    let h = 5381;
    for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /** 当前视口附近的评论：带 id、正文非空、未被隐藏 */
  function candidates() {
    const out = [];
    const seen = new Set();
    document.querySelectorAll(OVERLAY_SELECTOR + ',' + NATIVE_SELECTOR).forEach((el) => {
      const key = commentKey(el);
      if (!key || seen.has(key)) return;
      if (!el.getClientRects().length) return;   // display:none 的评论不分析
      const rect = el.getBoundingClientRect();
      if (rect.bottom < -300 || rect.top > window.innerHeight * 1.5) return;
      if (isOverlay(el) && el.querySelector('.pco-empty')) return; // 已删除回复
      const text = textOf(el);
      if (!text || text.length < 2) return;
      seen.add(key);
      out.push({ el, key, text, author: authorOf(el), h: hashText(text) });
    });
    return out;
  }

  function removeMask(el) {
    el.classList.remove('pccg-flagged', 'pccg-revealed');
    el.querySelectorAll(':scope > .pccg-mask, :scope > .pccg-tag').forEach((node) => {
      if (node.parentNode) node.parentNode.removeChild(node);
    });
  }

  function clearAllMasks() {
    document.querySelectorAll('.pccg-mask, .pccg-tag').forEach((node) => {
      if (node.parentNode) node.parentNode.removeChild(node);
    });
    document.querySelectorAll('.pccg-flagged, .pccg-revealed').forEach((el) => {
      el.classList.remove('pccg-flagged', 'pccg-revealed');
    });
  }

  function ensureMask(el, key, entry) {
    const label = RISK_LABEL[entry.risk] || 'AI 预警';
    el.classList.add('pccg-flagged');

    let mask = el.querySelector(':scope > .pccg-mask');
    if (!mask) {
      mask = document.createElement('div');
      mask.className = 'pccg-mask';
      mask.setAttribute('role', 'button');
      mask.setAttribute('tabindex', '0');
      mask.innerHTML =
        '<div class="pccg-mask-inner">' +
          '<span class="pccg-chip"></span>' +
          '<span class="pccg-hint">点击查看</span>' +
        '</div>';
      mask.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        revealComment(el, key);
      });
      mask.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        revealComment(el, key);
      });
      el.appendChild(mask);
    }
    mask.dataset.risk = entry.risk;
    mask.title = entry.reason || '点击查看评论';
    mask.setAttribute('aria-label', label + '，' + (entry.reason || '点击查看评论'));
    const chip = mask.querySelector('.pccg-chip');
    if (chip && chip.textContent !== label) chip.textContent = label;

    let tag = el.querySelector(':scope > .pccg-tag');
    if (!tag) {
      tag = document.createElement('button');
      tag.type = 'button';
      tag.className = 'pccg-tag';
      tag.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        remaskComment(el, key);
      });
      el.appendChild(tag);
    }
    tag.dataset.risk = entry.risk;
    const tagText = 'AI · ' + label;
    if (tag.textContent !== tagText) tag.textContent = tagText;
    tag.title = entry.reason || label;
    tag.setAttribute('aria-label', '重新模糊：' + label);

    const isRevealed = revealed.has(key);
    el.classList.toggle('pccg-revealed', isRevealed);
    if (mask.hidden !== isRevealed) mask.hidden = isRevealed;
    if (tag.hidden !== !isRevealed) tag.hidden = !isRevealed;
  }

  function revealComment(el, key) {
    revealed.add(key);
    el.classList.add('pccg-revealed');
    const mask = el.querySelector(':scope > .pccg-mask');
    if (mask) mask.hidden = true;
    const tag = el.querySelector(':scope > .pccg-tag');
    if (tag) tag.hidden = false;
  }

  function remaskComment(el, key) {
    revealed.delete(key);
    el.classList.remove('pccg-revealed');
    const mask = el.querySelector(':scope > .pccg-mask');
    if (mask) mask.hidden = false;
    const tag = el.querySelector(':scope > .pccg-tag');
    if (tag) tag.hidden = true;
  }

  /** 应用缓存 + 收集未判定评论，交给后台批量判断 */
  function scan() {
    // AI 总开关或内容预警关闭时，不保留任何旧遮罩
    if (!cfg.enabled || !cfg.moderate) {
      clearAllMasks();
      return;
    }
    const items = candidates();
    const batch = [];
    items.forEach((item) => {
      const entry = cache[item.key];
      if (entry && (!entry.h || entry.h === item.h)) {
        if (entry.risk && entry.risk !== 'none') ensureMask(item.el, item.key, entry);
        else removeMask(item.el);
        return;
      }
      removeMask(item.el); // 评论被编辑或还没有结果：先移除旧遮罩
      if (!cfg.enabled || !cfg.moderate || !cfg.ready) return;
      if (busy || pending.has(item.key)) return;
      if (Date.now() < failUntil || sessionCount >= MAX_PER_PAGE) return;
      if (batch.length >= BATCH) return;
      batch.push({ id: item.key, title: '', text: item.text, author: item.author, h: item.h });
    });
    if (!batch.length) return;
    sendBatch(batch);
  }

  function sendBatch(batch) {
    busy = true;
    batch.forEach((item) => pending.add(item.id));
    const finish = () => {
      busy = false;
      batch.forEach((item) => pending.delete(item.id));
    };

    try {
      chrome.runtime.sendMessage({ type: 'pcf-moderate', items: batch }, (res) => {
        const err = chrome.runtime.lastError;
        finish();
        if (err) {
          failUntil = Date.now() + FAIL_COOLDOWN;
          return;
        }
        if (!res || !res.ok) {
          if (res && res.code === 'AI_DISABLED') {
            cfg.enabled = false;
            cfg.moderate = false;
            clearAllMasks();
            return;
          }
          if (res && res.code === 'FEATURE_DISABLED') {
            cfg.moderate = false;
            clearAllMasks();
            return;
          }
          failUntil = Date.now() + FAIL_COOLDOWN;
          return;
        }

        sessionCount += batch.length;
        const flagged = new Map(((res.results) || []).map((r) => [r.id, r]));
        const now = Date.now();
        batch.forEach((item) => {
          const hit = flagged.get(item.id);
          cache[item.id] = {
            h: item.h,
            risk: hit ? hit.risk : 'none',
            reason: hit ? hit.reason : '',
            at: now
          };
        });
        pruneCache();
        persistCache();
        scan();
      });
    } catch (e) {
      finish();
      failUntil = Date.now() + FAIL_COOLDOWN;
    }
  }

  function pruneCache() {
    const now = Date.now();
    Object.keys(cache).forEach((key) => {
      const entry = cache[key];
      if (!entry || !entry.at || now - entry.at > CACHE_TTL) delete cache[key];
    });
    const left = Object.keys(cache);
    if (left.length > CACHE_LIMIT) {
      left
        .sort((a, b) => (cache[a].at || 0) - (cache[b].at || 0))
        .slice(0, left.length - CACHE_LIMIT)
        .forEach((key) => { delete cache[key]; });
    }
  }

  function persistCache() {
    try {
      chrome.storage.local.set({ [CACHE_KEY]: cache });
    } catch (e) { /* 扩展上下文失效时忽略 */ }
  }

  function applyCache(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const now = Date.now();
    cache = {};
    Object.keys(src).forEach((key) => {
      const entry = src[key];
      if (!entry || typeof entry !== 'object') return;
      if (!entry.at || now - entry.at > CACHE_TTL) return;
      const risk = entry.risk === 'flame' || entry.risk === 'spam' || entry.risk === 'low' ? entry.risk : 'none';
      cache[key] = {
        h: String(entry.h || ''),
        risk,
        reason: String(entry.reason || ''),
        at: Number(entry.at) || 0
      };
    });
    scheduleScan();
  }

  function applyConfig(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    cfg.enabled = c.aiEnabled !== false;
    cfg.moderate = cfg.enabled && c.aiModerate !== false;
    const localBase = /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(String(c.baseUrl || ''));
    // 没有 Key 时不发空请求；本地 Ollama / 本地地址无需 Key
    cfg.ready = cfg.enabled && (!!String(c.apiKey || '').trim() || c.provider === 'ollama' || localBase);
    if (!cfg.moderate) clearAllMasks();
    scheduleScan();
  }

  function boot() {
    try {
      chrome.storage.local.get([CONFIG_KEY, CACHE_KEY], (raw) => {
        if (chrome.runtime.lastError) return;
        applyCache(raw && raw[CACHE_KEY]);
        applyConfig(raw && raw[CONFIG_KEY]);
      });
    } catch (e) { /* 扩展上下文失效时忽略 */ }

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[CONFIG_KEY]) applyConfig(changes[CONFIG_KEY].newValue);
        if (changes[CACHE_KEY]) applyCache(changes[CACHE_KEY].newValue);
      });
    } catch (e) { /* 扩展上下文失效时忽略 */ }

    // 站点与浮层都是动态渲染：DOM 变化 + 滚动 + 低频轮询三重触发
    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('scroll', scheduleScan, true);
    setInterval(scheduleScan, 2500);
  }

  boot();
})();
