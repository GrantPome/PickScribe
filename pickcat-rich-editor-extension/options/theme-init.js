/**
 * 设置页主题预置：在样式表生效前决定浅色 / 深色。
 * 必须在 <head> 里、options.css 之前同步执行，否则已选「亮色模式」的用户
 * 在深色系统上会先闪一下深色界面。
 */
(function () {
  var root = document.documentElement;
  var KEY = 'pco_theme';
  var SIMPLE_KEY = 'pco_settings_simple';

  function resolve(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  root.dataset.theme = resolve('system');

  /* 单页路由关闭时提前移除 is-paged，避免所有分区先收拢再展开的闪动 */
  try {
    if (window.localStorage.getItem('pco_settings_paged') === '0') root.classList.remove('is-paged');
  } catch (e) { /* 忽略无 localStorage 的环境 */ }

  try {
    chrome.storage.local.get([KEY, SIMPLE_KEY], function (raw) {
      root.dataset.theme = resolve(raw && raw[KEY]);
      /* 默认简易模式；仅当用户明确关闭时才展示完整说明，避免首屏闪烁 */
      if (raw && raw[SIMPLE_KEY] === false) root.classList.remove('is-simple');
    });
  } catch (e) {
    /* 本地预览或缺 chrome 环境时保持跟随系统与简易模式 */
  }
})();
