/**
 * 站点弹出菜单的基础缩放动画
 *
 * 目标：所有站点的 role=menu / listbox / menubar 弹出菜单
 * 打开时做一个最简单的「由小放大到正常大小」，不位移、不过冲、不形变。
 * 插件自己的浮层（pco- / pcr-）保持原有动画。
 */
(() => {
  'use strict';

  const MENU_SELECTOR = '[role="menu"], [role="listbox"], [role="menubar"]';
  const OWN_SURFACE = '#pco-root, [class*="pco-"], [class*="pcr-"]';
  const DURATION = 160;
  const FROM_SCALE = 0.9;

  const seen = new WeakSet();      // 已经播放过动画的菜单
  const pending = new WeakSet();   // 等待布局完成的菜单
  let speed = 1;

  // 跟随扩展的动画速度设置
  try {
    chrome.storage.sync.get({ animSpeed: 1 }, (result) => {
      const value = Number(result && result.animSpeed);
      if (value > 0) speed = value;
    });
  } catch (e) { /* 忽略 */ }

  function prefersReduced() {
    return window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /** 菜单是否真的显示在视口内 */
  function isShown(el) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;

    const rect = el.getBoundingClientRect();
    const width = el.offsetWidth || rect.width;
    const height = el.offsetHeight || rect.height;
    if (width < 8 || height < 8) return false;

    return rect.bottom > 0 && rect.right > 0 &&
      rect.top < window.innerHeight && rect.left < window.innerWidth;
  }

  /** 基础缩放：0.92 → 1 */
  function play(el) {
    if (prefersReduced()) return;

    let animation;
    try {
      animation = el.animate(
        [{ scale: String(FROM_SCALE) }, { scale: '1' }],
        {
          duration: Math.round(DURATION / speed),
          easing: 'cubic-bezier(.2, .8, .3, 1)',
          fill: 'both'
        }
      );
    } catch (e) {
      return;
    }

    // 结束后交还给站点自然样式，避免长期占用 fill
    animation.onfinish = () => {
      try { animation.cancel(); } catch (e) { /* 忽略 */ }
    };
  }

  /** 等菜单完成布局后再播放，最多等 3 帧 */
  function animateWhenReady(el, attempt) {
    if (!el.isConnected) {
      pending.delete(el);
      return;
    }

    if (!isShown(el)) {
      if (attempt < 3) {
        requestAnimationFrame(() => animateWhenReady(el, attempt + 1));
        return;
      }
      pending.delete(el);
      return;
    }

    pending.delete(el);
    seen.add(el);
    play(el);
  }

  function scan() {
    scanScheduled = false;
    const menus = document.querySelectorAll(MENU_SELECTOR);

    for (let i = 0; i < menus.length; i++) {
      const el = menus[i];
      if (el.closest(OWN_SURFACE)) continue;

      if (!isShown(el)) {
        if (seen.has(el)) seen.delete(el);
        continue;
      }

      // 首次扫描：页面上本来就开着的菜单只登记，不补播
      if (!booted) {
        seen.add(el);
        continue;
      }

      if (seen.has(el) || pending.has(el)) continue;
      pending.add(el);
      animateWhenReady(el, 0);
    }

    booted = true;
  }

  let booted = false;
  let scanScheduled = false;

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(scan);
  }

  function containsMenu(node) {
    return !!node && node.nodeType === 1 && (
      (node.matches && node.matches(MENU_SELECTOR)) ||
      (node.querySelector && !!node.querySelector(MENU_SELECTOR))
    );
  }

  /** 新插入的菜单直接排队播放，避免等通用扫描而错过打开时机 */
  function primeNewMenus(node) {
    if (!node || node.nodeType !== 1) return false;

    let found = false;
    const list = [];
    if (node.matches && node.matches(MENU_SELECTOR)) list.push(node);
    if (node.querySelectorAll) {
      const nested = node.querySelectorAll(MENU_SELECTOR);
      for (let i = 0; i < nested.length; i++) list.push(nested[i]);
    }

    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.closest(OWN_SURFACE)) continue;
      if (seen.has(el) || pending.has(el)) continue;
      pending.add(el);
      requestAnimationFrame(() => animateWhenReady(el, 0));
      found = true;
    }
    return found;
  }

  const observer = new MutationObserver((records) => {
    let changed = false;

    for (let i = 0; i < records.length; i++) {
      const record = records[i];

      if (record.type === 'childList') {
        for (let j = 0; j < record.addedNodes.length; j++) {
          if (primeNewMenus(record.addedNodes[j])) changed = true;
        }
        for (let j = 0; j < record.removedNodes.length; j++) {
          if (containsMenu(record.removedNodes[j])) {
            changed = true;
            break;
          }
        }
      } else if (containsMenu(record.target)) {
        // 菜单或它的容器切换显隐属性时补扫一次
        changed = true;
      }
    }

    if (changed) scheduleScan();
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'data-state', 'data-headlessui-state', 'aria-hidden', 'hidden']
  });

  document.addEventListener('pointerdown', scheduleScan, true);
  document.addEventListener('pointerup', scheduleScan, true);
  document.addEventListener('keydown', scheduleScan, true);
  document.addEventListener('focusin', scheduleScan, true);

  scheduleScan();
})();
