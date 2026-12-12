/**
 * 帖子浮层预览 —— 内容脚本（命名空间 pco）
 *
 * 目标：在信息流（首页 / 论坛 / 分类 / 搜索）里点开帖子时，不切换页面，
 *      像小红书一样在当前页直接铺开一层帖子详情浮层；关闭后原地回到信息流。
 *
 * 做法：
 *   1. 在文档捕获阶段拦下 /forum/post/<id> 链接的普通左键点击，阻止站点路由跳转；
 *   2. 用被点击卡片的位置做 FLIP 展开动画：卡片原地放大成浮层，四周压暗并虚化；
 *   3. 数据走站点自己的公开接口 GET /api/v1/topics/{id} 与 /posts，
 *      正文直接使用接口返回的 cookedHtml，不发额外请求、不碰站点业务逻辑；
 *   4. 头像与点赞 / 评论 / 收藏 / 分享 / 更多放在正文与回复之间的分割线上（竖排操作栏）；
 *   5. 右侧回复区支持排序筛选（最热 / 最新 / 最早）、关键词筛选与直接发表回复；
 *   6. 浮层两侧提供左右切换按钮，按当前栏目（关注 / 推荐 / 最新 / 板块）的列表顺序
 *      切换上一个 / 下一个帖子，并提前预取相邻帖子的正文与回复；
 *   7. pushState 记一条历史，浏览器后退 / Esc / 点遮罩都能播放反向动画后关闭；
 *   8. 正文与回复里的图片点击后铺开大图，与站点原生的查看大图体验一致。
 *
 * 工程约定与站内其他模块一致：经典内容脚本、pco- 前缀、复用站点 --ui-* 设计令牌、
 * 路由变化立即收起；按住 Ctrl / Cmd / Shift / Alt 或中键时保持站点原生行为。
 */

(() => {
  'use strict';

  // 扩展被重载 / 更新后，旧内容脚本里的异步 chrome.* 调用会以
  // "Extension context invalidated" 拒绝；这是预期内的噪音，直接吞掉。
  window.addEventListener('unhandledrejection', (e) => {
    const msg = (e.reason && e.reason.message) || String(e.reason || '');
    if (msg.indexOf('Extension context invalidated') !== -1) e.preventDefault();
  });

  // ============================ 0. 常量 ============================

  /** 视为「信息流」的路径：只有这些页面才把帖子点击转成浮层 */
  const FEED_PATH = /^\/$|^\/forum(?:\/category\/[^/?#]+)?$|^\/search$/;
  const POST_HREF = /\/forum\/post\/([^/?#]+)/;
  /** 首屏兜底页大小（正常路径首屏直接走 COMMENT_PAGE 并自动补齐） */
  const COMMENT_LIMIT = 24;
  /** 一次加载全部评论时的上限，避免超大帖把浮层拖垮 */
  const COMMENT_ALL_MAX = 500;
  /** 接口是游标分页，逐页拉取时每页条数 */
  const COMMENT_PAGE = 60;
  /** 自动补页的间隔：翻页之间留一点空档，别把站点请求打得太密 */
  const COMMENT_PAGE_GAP = 140;
  /** 发送成功后「输入框 → 新评论」的飞行时长（毫秒，基准值） */
  const SEND_FLY_MS = 520;
  /** 审核中的回复最多等多久（毫秒）：期间飞行层一直停在输入框上转圈 */
  const REVIEW_WAIT_MS = 90000;
  /** 审核期间的轮询间隔（毫秒，逐步放缓） */
  const REVIEW_POLL_MS = 1500;
  /** 新评论定位后强调高亮的时长 */
  const LOCATE_FLASH_MS = 1800;
  /** 详情数据内存缓存：重复打开同一帖秒开 */
  const CACHE_TTL = 5 * 60 * 1000;
  /** 关闭动画时长（对齐 overlay.css：0.5s 位移结束 + 0.14s 交接淡出 = 0.64s，余 40ms 缓冲） */
  const CLOSE_MS = 680;
  /** 拖动关闭阈值：拖动超过该距离，或松手速度超过该值（px / ms）即关闭 */
  const DRAG_CLOSE_DISTANCE = 90;
  const DRAG_CLOSE_VELOCITY = 0.18;
  /** 设置键：浮窗模式默认开启，用户在设置里显式关闭后不再拦截帖子点击 */
  const SETTINGS_KEY = 'pco_config';
  /** 站点外观里的「点击图片查看大图」开关，与设置页保持同一个键 */
  const IMAGE_ZOOM_KEY = 'pcr_image_zoom';
  /** 文章目录的展开状态，跨帖子 / 跨会话记忆 */
  const TOC_KEY = 'pco_toc_open';
  /** 站内通知配置：静音对话与设置页 / 后台共用同一个键 */
  const NOTIFY_KEY = 'pco_notify';
  /** 浮层打开时页面后退的缩放比例，营造前后景空间层次 */
  const PAGE_SCALE = 0.955;

  /**
   * 图标全部沿用站点原生的一套（Mingcute）：
   * 点赞 / 评论 / 收藏 / 分享 / 更多 直接取自帖子详情页按钮的 SVG，
   * 其余（关闭、外链、搜索、表情、图片、AI、返回箭头）使用同系列的 Mingcute 图形，
   * 保证浮层里的图标风格与站点完全一致。
   */
  const ICONS = {
    close: '<path fill="currentColor" d="M10.586 12.001L4.929 6.344c-.359-.41-.404-1.01 0-1.414c.404-.405 1.005-.359 1.414 0L12 10.586l5.657-5.656c.409-.359 1.01-.404 1.414 0s.359 1.005 0 1.414l-5.657 5.657l5.657 5.656c.359.41.404 1.011 0 1.415s-1.005.359-1.414 0L12 13.415l-5.657 5.657c-.409.359-1.01.404-1.414 0s-.359-1.005 0-1.414Z"/>',
    external: '<path fill="currentColor" d="M5.006 8.006v10.988h10.988l.006-.051V13c.042-.639.603-1.142 1.259-.966c.453.122.711.515.741.966v6c-.029.799-.474 1.524-1.224 1.84c-.247.104-.509.15-.776.16H5c-.569-.021-1.103-.239-1.487-.667C3.18 19.961 3.018 19.494 3 19V8c.01-.267.056-.529.16-.776C3.476 6.474 4.201 6.029 5 6h6c.451.03.844.288.966.741c.176.656-.327 1.217-.966 1.259H5.057ZM17.586 5H15c-1.204-.079-1.357-1.672-.259-1.966L15 3h5c.271.018.511.096.707.293c.197.196.275.436.293.707v5l-.034.259c-.294 1.098-1.887.945-1.966-.259V6.414l-8.293 8.293c-.409.359-1.01.404-1.414 0s-.359-1.005 0-1.414Z"/>',
    heart: '<path fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2" d="M12 5.705c-3.692-3.947-9.114-.478-8.998 4.666q.102 4.59 7.19 8.8c.274.163.706.41 1.08.62a1.48 1.48 0 0 0 1.457 0c.373-.21.805-.457 1.08-.62q7.085-4.21 7.19-8.8c.115-5.144-5.307-8.613-8.999-4.666Z"/>',
    chat: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 11h6m-6 4h3m-8 6h8a9 9 0 1 0-9-9v8a1 1 0 0 0 1 1"/>',
    eye: '<path fill="currentColor" d="M15.446 12.237c-.837 1.246-1.389 2.48-2.978 2.73c-2.391.375-4.237-2.131-3.158-4.302c.198-.399.486-.751.836-1.026l1.616-1.087l.287 1.881a2.01 2.01 0 0 0 1.517 1.516ZM12.752 4.03c3.401.273 6.907 2.548 8.539 5.554c.4.737.711 1.567.711 2.416c0 1.224-.616 2.403-1.315 3.37c-2.12 2.935-5.783 4.895-9.439 4.6c-3.401-.273-6.907-2.548-8.539-5.554c-.4-.737-.711-1.567-.711-2.416c0-1.224.616-2.403 1.315-3.37c2.12-2.935 5.783-4.895 9.439-4.6m-1.343 1.995c-1.155.093-2.276.461-3.291 1.012c-1.547.839-3.09 2.223-3.825 3.852c-.155.345-.291.727-.291 1.111c0 .791.488 1.582.933 2.199c1.834 2.538 5.085 4.209 8.237 3.706c1.137-.181 2.225-.621 3.2-1.227c1.366-.85 2.664-2.08 3.335-3.567c.155-.345.291-.727.291-1.111c0-.791-.488-1.582-.933-2.199c-1.714-2.372-4.693-4.015-7.656-3.776"/>',
    bookmark: '<path fill="none" stroke="currentColor" stroke-width="2" d="M11.784 2.87a.25.25 0 0 1 .432 0l2.961 5.085a.25.25 0 0 0 .164.119l5.75 1.245a.25.25 0 0 1 .134.41l-3.92 4.388a.25.25 0 0 0-.063.192l.593 5.854a.25.25 0 0 1-.35.254l-5.384-2.373a.25.25 0 0 0-.202 0l-5.384 2.373a.25.25 0 0 1-.35-.254l.593-5.854a.25.25 0 0 0-.062-.192L2.776 9.73a.25.25 0 0 1 .133-.411l5.75-1.245a.25.25 0 0 0 .164-.119z"/>',
    share: '<path fill="none" stroke="currentColor" stroke-width="2" d="m16.407 6.81l-6 3.145m0 4.089l6 3.145M11 12a4 4 0 1 1-8 0a4 4 0 0 1 8 0Zm10-6.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0Zm0 13a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0Z"/>',
    more: '<path fill="currentColor" d="M12.5 12a.5.5 0 1 1-1 0a.5.5 0 0 1 1 0m6 0a.5.5 0 1 1-1 0a.5.5 0 0 1 1 0m-12 0a.5.5 0 1 1-1 0a.5.5 0 0 1 1 0"/><path fill="none" stroke="currentColor" stroke-width="2" d="M12.5 12a.5.5 0 1 1-1 0a.5.5 0 0 1 1 0Zm6 0a.5.5 0 1 1-1 0a.5.5 0 0 1 1 0Zm-12 0a.5.5 0 1 1-1 0a.5.5 0 0 1 1 0Z"/>',
    search: '<path fill="currentColor" d="m17.176 15.762l3.652 3.652c.359.41.405 1.01 0 1.414c-.404.405-1.004.359-1.414 0l-3.652-3.652c-1.145.85-2.399 1.459-3.814 1.702C5.871 19.921.72 14.327 2.272 8.355a8.5 8.5 0 0 1 1.979-3.618A8.55 8.55 0 0 1 7.68 2.478c6.112-2.146 12.292 3.095 11.198 9.47c-.243 1.415-.852 2.669-1.702 3.814M9.938 4.025a6.5 6.5 0 0 0-3.844 1.697a6.5 6.5 0 0 0-1.727 2.622c-1.558 4.436 2.021 9.03 6.695 8.631a6.5 6.5 0 0 0 3.844-1.697a6.5 6.5 0 0 0 1.727-2.622c1.558-4.436-2.021-9.03-6.695-8.631"/>',
    smile: '<path fill="currentColor" d="M8.697 13.59c.357.072.555.336.829.552c.702.553 1.58.856 2.474.856s1.772-.303 2.474-.856c.274-.216.472-.480.829-.552a1.010 1.01 0 0 1 1.195 1.045c-.031.487-.430.8-.784 1.08a6 6 0 0 1-1.106.691a6.05 6.05 0 0 1-6.322-.691c-.268-.212-.616-.477-.733-.824c-.242-.716.403-1.449 1.144-1.301m7.278-5.526l.418.216c.985.72.742 2.274-.418 2.656l-.475.077l-.475-.077l-.418-.216c-.985-.72-.742-2.274.418-2.656l.475-.077Zm-7 0l.418.216c.985.72.742 2.274-.418 2.656l-.475.077l-.475-.077l-.418-.216c-.985-.72-.742-2.274.418-2.656l.475-.077Zm3.805-6.035c1.747.135 3.445.737 4.888 1.731c5.510 3.795 5.807 11.855.587 16.043a10 10 0 0 1-3.237 1.734a10.02 10.02 0 0 1-8.686-1.296C.822 16.445.525 8.385 5.745 4.197a10 10 0 0 1 3.237-1.734a10.1 10.1 0 0 1 3.798-.434m-1.406 1.996a8 8 0 0 0-4.377 1.733C2.03 9.744 3.510 17.709 9.585 19.629a8 8 0 0 0 7.418-1.387c4.967-3.985 3.487-11.951-2.588-13.871a8.1 8.1 0 0 0-3.041-.346"/>',
    image: '<path fill="currentColor" d="M15.77 7.024a1.516 1.516 0 0 1 1.206 1.746a1.516 1.516 0 0 1-1.746 1.206a1.516 1.516 0 0 1-1.206-1.746a1.516 1.516 0 0 1 1.746-1.206m4.554-3.998C21.308 3.186 21.961 4.031 22 5v14c-.022.535-.202 1.03-.586 1.414s-.879.564-1.414.586H4c-.535-.022-1.03-.202-1.414-.586S2.022 19.535 2 19V5c.046-1.146.854-1.954 2-2h16ZM4 17.929V19h16v-1.071l-3.05-3.05l-.707.707c.198.198.393.378.467.660c.220.837-.709 1.554-1.461 1.124l-.213-.163l-5.157-5.157ZM4 5v10.1l5.171-5.171c.432-.378.983-.378 1.415 0l4.242 4.243l1.415-1.415c.432-.378.982-.378 1.414 0L20 15.101V5Z"/>',
    sparkles: '<path fill="currentColor" d="m2.084 17.326l1.464-1.189c1.017-.888 1.686-1.981 2.452-3.093c.766 1.111 1.435 2.205 2.451 3.093l1.464 1.189l-1.464 1.189c-1.016.888-1.685 1.981-2.451 3.092c-.767-1.112-1.435-2.204-2.452-3.091ZM6 16.485l-.797.841l.797.841l.796-.841Zm1.667-6.191c1.012-.714 1.811-1.216 2.696-1.973a15.2 15.2 0 0 0 3.056-3.569l1.355-2.356l1.355 2.356a15.3 15.3 0 0 0 3.057 3.569c.886.757 1.685 1.259 2.697 1.973c-1.012.714-1.811 1.216-2.697 1.973a15.3 15.3 0 0 0-3.057 3.569l-1.355 2.356l-1.355-2.356a15.2 15.2 0 0 0-3.056-3.569c-.885-.757-1.684-1.259-2.696-1.973m7.107-3.966c-1.006 1.523-2.254 2.826-3.674 3.966c1.420 1.140 2.668 2.443 3.674 3.966c1.007-1.523 2.255-2.826 3.676-3.966c-1.421-1.140-2.669-2.443-3.676-3.966"/>',
    chevronLeft: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14.657 17.657L9 12l5.657-5.657"/>',
    chevronRight: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9.343 17.657L15 12l-5.657-5.657"/>',
    arrowUp: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 19.5V5m0 0l-6.2 6.2M12 5l6.2 6.2"/>',
    layout: '<rect x="3" y="4.5" width="18" height="6" rx="1.6" fill="none" stroke="currentColor" stroke-width="2"/><rect x="3" y="13.5" width="18" height="6" rx="1.6" fill="none" stroke="currentColor" stroke-width="2"/>',
    split: '<rect x="3" y="4" width="7.4" height="16" rx="1.8" fill="none" stroke="currentColor" stroke-width="2"/><rect x="13.6" y="4" width="7.4" height="16" rx="1.8" fill="none" stroke="currentColor" stroke-width="2"/>',
    list: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2" d="M9 6h11M9 12h11M9 18h7"/><circle cx="4.6" cy="6" r="1.3" fill="currentColor"/><circle cx="4.6" cy="12" r="1.3" fill="currentColor"/><circle cx="4.6" cy="18" r="1.3" fill="currentColor"/>',
    width: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 12h16m0 0-4.2-4.2M20 12l-4.2 4.2M4 12l4.2-4.2M4 12l4.2 4.2"/>',
    full: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5"/>',
    dock: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 12H10.6m0 0 3.3-3.3M10.6 12l3.3 3.3M6 4.6v14.8"/>',
    cursor: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2" d="M9 4h6M12 4v16M9 20h6"/>',
    warning: '<path fill="currentColor" d="M11.741 16.966a1 1 0 0 1-.607-.466c-.439-.759.290-1.690 1.127-1.465c.254.068.475.237.607.466c.439.759-.290 1.690-1.127 1.465m-.707-8.224c.226-.843 1.396-.997 1.832-.242c.101.175.121.302.134.500v4.001c-.030.450-.288.844-.741.965c-.656.176-1.217-.326-1.259-.965V9ZM3.213 20.341c-1.104-.129-1.653-1.272-1.146-2.238l8.634-14.955c.414-.648 1.240-.953 1.951-.596c.274.138.482.338.647.596l8.634 14.955c.263.501.265 1.076-.040 1.560c-.276.437-.751.670-1.259.690H3.366Zm1.019-1.988h15.536L12 4.898Z"/>',
    // 浮层「更多」菜单用：与上面同属 Mingcute 描边系列，笔画统一 2px
    enter: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><rect x="4" y="3.5" width="16" height="17" rx="3.5"/><path d="M8.5 12h7"/><path d="m12.7 9.2 2.8 2.8-2.8 2.8"/></g>',
    link: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M10.5 13.5a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M13.5 10.5a4 4 0 0 0-5.7 0l-2.3 2.3a4 4 0 0 0 5.7 5.7l1.2-1.2"/></g>',
    download: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M12 3.5v11"/><path d="m8 10.5 4 4 4-4"/><path d="M4 16v2.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V16"/></g>',
    copy: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="3"/><path d="M15 6.5V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1"/></g>',
    quote: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M9.6 7.5H6.3a1.8 1.8 0 0 0-1.8 1.8v2.2a1.8 1.8 0 0 0 1.8 1.8h2.1c0 2.1-.9 3.4-2.9 4.4"/><path d="M19.5 7.5h-3.3a1.8 1.8 0 0 0-1.8 1.8v2.2a1.8 1.8 0 0 0 1.8 1.8h2.1c0 2.1-.9 3.4-2.9 4.4"/></g>',
    bellOff: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M17.8 14.6V10a5.9 5.9 0 0 0-9.2-4.9"/><path d="M6.2 9v5.6l-2 2.6a1 1 0 0 0 .8 1.6h12"/><path d="M9.7 20.1a2.5 2.5 0 0 0 4.6 0"/><path d="m3.6 3.6 16.8 16.8"/></g>',
    bulb: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M9.4 18h5.2"/><path d="M10.4 21h3.2"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.5.4.8.8.8 1.4v.3h5.6v-.3c0-.6.3-1 .8-1.4A6 6 0 0 0 12 3Z"/></g>',
    graph: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><circle cx="5.4" cy="6" r="2.4"/><circle cx="18.6" cy="6" r="2.4"/><circle cx="12" cy="18" r="2.4"/><path d="M7.8 6h8.4M6.5 8.2l4.1 7.6M17.5 8.2l-4.1 7.6"/></g>'
  };

  /**
   * 帖子编辑页（插件 content.js）工具栏的同一套 SVG。
   * 两个内容脚本不共享执行环境，这里原样复制 path；
   * 描边参数（fill=none / stroke-width 1.8 / 圆角端点）由 edIcon() 统一注入，
   * 保证浮层与帖子编辑页的图标笔画、尺寸、间距完全一致。
   */
  const ED_ICONS = {
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
    redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>',
    color: '<path d="M5 19h14"/><path d="M8.6 15.5 12 6l3.4 9.5"/><path d="M9.8 12.4h4.4"/>',
    highlight: '<path d="M15.5 3.8 20.2 8.5 11 17.7H6.2v-4.8z"/><path d="M4 21h16"/>',
    ol: '<path d="M10 6h10M10 12h10M10 18h10"/><text x="2.5" y="9" font-size="7.5" fill="currentColor" stroke="none">1</text><text x="2.5" y="15" font-size="7.5" fill="currentColor" stroke="none">2</text>',
    ul: '<path d="M10 6h10M10 12h10M10 18h10"/><circle cx="4.6" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.6" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.6" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
    task: '<rect x="3" y="4.5" width="6" height="6" rx="1.5"/><path d="m4.6 7.7 1.4 1.4 2-2.6"/><rect x="3" y="13.5" width="6" height="6" rx="1.5"/><path d="M12.5 7.5h8.5M12.5 16.5h8.5"/>',
    quote: '<path d="M7.5 8H5.5v4h3V8z" fill="currentColor" stroke="none"/><path d="M15.5 8h-2v4h3V8z" fill="currentColor" stroke="none"/><path d="M5.5 12c0 3 1.2 4.4 3 4.8"/><path d="M13.5 12c0 3 1.2 4.4 3 4.8"/>',
    code: '<path d="m9 8-5 4 5 4"/><path d="m15 8 5 4-5 4"/>',
    codeblock: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m9.5 9.5-2.5 2.5 2.5 2.5"/><path d="m14.5 9.5 2.5 2.5-2.5 2.5"/>',
    link: '<path d="M10.5 13.5a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M13.5 10.5a4 4 0 0 0-5.7 0l-2.3 2.3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
    video: '<rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="M10.4 9.2 14.9 12l-4.5 2.8z" fill="currentColor" stroke="none"/>',
    hr: '<path d="M3 12h18"/><path d="M6.5 8.5v7M12 8.5v7M17.5 8.5v7" stroke-dasharray="1 2.5"/>',
    alignLeft: '<path d="M3 6h18M3 10h12M3 14h18M3 18h12"/>',
    alignCenter: '<path d="M3 6h18M6 10h12M3 14h18M6 18h12"/>',
    alignRight: '<path d="M3 6h18M9 10h12M3 14h18M9 18h12"/>',
    table: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 9.5h18M3 14.5h18M9 4.5v15M15 4.5v15"/>',
    mathInline: '<path d="M4.5 8.5h5.5M7.25 8.5v7M4.5 15.5h5.5"/><path d="M14.5 9.5 18 15M18 9.5 14.5 15"/>',
    mathBlock: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M6.5 9.5h6M6.5 12.5h9M6.5 15.5h6"/>',
    clear: '<path d="M6 6l12 12M18 6 6 18"/>',
    search: '<circle cx="10.7" cy="10.7" r="6.1"/><path d="m15.3 15.3 4.3 4.3"/>'
  };

  /** 帖子编辑页风格的线条图标（与 icon() 的区别：默认描边而非填充） */
  function edIcon(name, size) {
    const px = size || 15;
    return '<svg width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" ' +
      'stroke-linejoin="round" aria-hidden="true">' + (ED_ICONS[name] || '') + '</svg>';
  }

  // ============================ 1. 运行状态 ============================

  let root = null;              // #pco-root
  let shell = null;             // 浮层主卡片
  let contentEl = null;         // 左侧正文
  let countEl = null;           // 回复数
  let current = null;           // { id, link, rect, controller, pushed }
  let restoreFocus = null;      // 打开前的焦点元素
  let closing = false;
  let routeTimer = null;
  let closeTimer = null;
  let shellFadeTimer = null;      // 关闭动画末段：面板淡出、原卡片接手
  let toastTimer = null;
  let prefetchController = null;  // 相邻帖子预取专用，关闭浮层时统一中止
  let overlayEnabled = true;      // 浮窗模式开关（默认开启，可在设置里关闭）
  let composerToolsEnabled = false; // 回复框工具条（排版 / 表情 / 图片 / AI），默认关闭
  let blurOn = true;              // 遮罩毛玻璃效果（设置项，默认开启）
  let glassOpacity = 55;          // 浮层玻璃浓度（%，设置项）
  let glassBlur = 5;              // 浮层玻璃模糊半径（px，设置项）
  let pageScaleOn = true;         // 背景页面同步缩放（设置项，默认开启）
  let animSpeed = 1;              // 动画速度倍率（设置项，1 为标准；越大越快）
  let cardTiltOn = false;         // 信息流卡片 3D 倾斜（设置项，默认关闭）
  let openTiltOn = true;          // 打开动画 3D 倾斜回正（设置项，默认开启）
  let dockEnabled = true;         // 帖子坞：最小化到左缘一列卡片（设置项，默认开启）
  let dockAutoHide = true;        // 浮层打开时坞自动贴边收起，悬停滑出（设置项，默认开启）
  let lastPointer = null;         // 最近一次按下位置（视口坐标），用于判定倾斜方向
  let imageZoomOn = true;         // 点击图片查看大图（站点外观设置项，默认开启）
  let pageEl = null;              // 浮层背后的站点页面容器，打开时整体后退缩放
  let drag = null;                // 拖动横条的手势状态 { id, x0, y0, x, y, t, v, dx, dy }
  let pendingBack = false;        // 关闭动画结束后需要补发的一次 history.back
  let originCard = null;          // 当前帖子在信息流里的原始卡片，全程与浮层同步移动缩放
  let stage = null;               // 只做位移的舞台层，尺寸缩放交给浮层自身
  let wideOn = false;             // 加宽窗口（同一次会话内记忆）
  let fullOn = true;              // 全屏显示：默认全屏，用户手动退出后由 pco_config.fullscreen 记住
  let selectOn = false;           // 文本选中模式：默认关闭，禁止鼠标划选（同一次会话内记忆）
  let selectProbe = null;         // 正文拖选探测起点：用于在划选被拦截时给出一次提示
  // 目录的标题节点 / 高亮序号 / 滚动上锁 / rAF 都按栏各存一份（见 panes），
  // 这里只保留「偏好」：新打开的栏默认是否展开目录
  let tocOn = false;              // 文章目录的展开状态（chrome.storage.local 记忆）
  let tocOpenAnim = false;        // 浮层刚打开：首次恢复展开时播放宽度过渡（换帖时不重复播）

  /** 当前浮层的数据与交互状态；关闭时整体丢弃 */
  let view = null;

  /**
   * 分屏（左右并排看两篇）。
   * 管线仍然是单例的：全局的 current / view / contentEl / countEl 永远指向「焦点栏」，
   * 另一栏的数据安静地存在自己的 pane 里，只在成为焦点时才接管全局指针。
   * 但目录与评论区是每栏各一份 DOM：分屏时可以把两篇各自的目录、各自的回复抽屉同时开着，
   * 谁也不占谁的宽度。
   */
  function makePane(id) {
    return {
      id: id,
      el: null, scrollEl: null, contentEl: null, likeEl: null, railEl: null,
      tocEl: null, tocListEl: null, sideEl: null,
      countEl: null, filterEl: null, commentsEl: null, innerEl: null,
      current: null, view: null, draft: '',
      tocHeads: [], tocActiveIdx: -1, tocLock: 0, tocFrame: 0,
      tocOn: false,           // 这一栏的目录是否展开
      sideOn: false           // 分屏时这一栏的回复抽屉是否拉出
    };
  }

  const panes = {
    a: makePane('a'),
    b: makePane('b')
  };
  let splitOn = false;            // 是否处于左右分屏
  let focusedPane = 'a';          // 焦点栏：操作栏、回复框、两侧箭头都作用于它

  function activePane() {
    return panes[focusedPane] || panes.a;
  }

  /** 把全局指针写回焦点栏：切焦点前调用，别丢了这一栏的加载状态 */
  function commitActivePane() {
    const pane = activePane();
    if (!pane) return;
    pane.current = current;
    pane.view = view;
  }

  /** 让全局指针指向焦点栏 */
  function bindActivePane() {
    const pane = activePane();
    current = pane.current;
    view = pane.view;
    contentEl = pane.contentEl;
    countEl = pane.countEl;
  }

  /** 焦点栏的滚动容器：分屏时另外一栏的滚动位置不能被误用 */
  function paneScroll() {
    const pane = activePane();
    return (pane && pane.scrollEl) || (root && root.querySelector('[data-role="scroll"]')) || null;
  }

  /** 反查某个正文容器属于哪一栏：renderTopic 只认全局 contentEl */
  function paneOfContent(el) {
    if (!el) return activePane();
    for (let i = 0; i < 2; i += 1) {
      const pane = panes[i === 0 ? 'a' : 'b'];
      if (pane.contentEl === el) return pane;
    }
    return activePane();
  }

  /** 反查事件目标属于哪一栏：排序、筛选这些按栏各自作用 */
  function paneOfEl(el) {
    const host = el && el.closest ? el.closest('.pco-main[data-pane]') : null;
    const id = host && host.getAttribute('data-pane');
    return panes[id] || activePane();
  }

  /** 一份新的帖子交互状态（单栏打开与分屏第二栏共用） */
  function makeView() {
    return {
      topic: null,
      posts: null,
      sort: 'hot',
      keyword: '',
      // 进入即补齐整个评论区：默认就渲染已拿到的全部，剩余页后台补
      showAll: true,
      allLoaded: false,
      partial: false,
      loadingAll: false,
      allFailed: false,
      pendingLocate: null,
      liked: false,
      likeCount: 0,
      bookmarkId: null,
      likeBusy: false,
      bookmarkBusy: false,
      commentBusy: false,
      commentLikeBusy: new Set(),
      replyTo: null
    };
  }

  /** 全屏回复编辑器：全屏层内的输入框是从原位置搬过去的，关闭时再放回 */
  let composerFull = false;
  let composerHome = null;        // 原回复框的父节点
  let composerAnchor = null;      // 原位置占位注释，退出全屏时按它插回去
  let composerAnimTimer = null;
  let composerPageOverflow = null; // 全屏时锁住页面滚动，退出时还原
  /** 打开表情/图片弹层前记录的光标位置，避免点按钮后光标被浏览器重置 */
  let insertPoint = null;
  /** 当前打开的表情 / 图片 / AI 弹层名，用于 fixed 定位与随窗口重排 */
  let openPopName = '';

  /** AI 助手：复用扩展后台的 pcai 端口（与帖子页 AI 回复同一套配置） */
  let aiPort = null;
  let aiPending = null;
  let aiSeq = 0;
  let aiBusy = false;
  let aiCommitFrame = 0;
  let aiPanelText = '';           // AI 助手面板里的流式文本
  let aiPanelBusy = false;        // 面板里的请求是否进行中
  let aiConfig = {
    aiEnabled: true, enabled: true, aiReply: true,
    provider: 'deepseek', model: 'deepseek-chat', apiKey: ''
  };

  /** 详情缓存（按帖子 id）与回复缓存（按「帖子 id + 排序」） */
  const cache = new Map();
  const commentCache = new Map();
  /** 正在预取的帖子 id，避免同一目标重复请求 */
  const prefetching = new Set();
  /**
   * 缓存条目上限：TTL 只让旧条目不参与命中，过期数据仍留在 Map 里占内存，
   * 长时间连续刷帖会一路涨上去，所以写入时主动淘汰。
   */
  const CACHE_MAX_TOPICS = 30;
  const CACHE_MAX_COMMENTS = 12;

  /** 写入缓存并淘汰：先清过期条目，再按写入顺序丢掉最旧的，控制内存上限 */
  function putCache(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    const now = Date.now();
    for (const [k, v] of map) {
      if (now - v.at >= CACHE_TTL) map.delete(k);
    }
    while (map.size > limit) map.delete(map.keys().next().value);
  }

  /** 回复排序：与站点 /posts 接口的 sort 取值一致 */
  const SORTS = [
    { value: 'hot', label: '最热' },
    { value: 'latest', label: '最新' },
    { value: 'earliest', label: '最早' }
  ];

  /** 回复编辑器的常用表情 */
  const EMOJIS = [
    '😀', '😄', '😁', '😊', '🙂', '😉', '😍', '🤔',
    '😅', '😢', '😡', '👍', '👎', '❤️', '🔥', '🎉',
    '✅', '❌', '👀', '🙏', '💡', '🚀', '☕', '🌙'
  ];

  /** AI 总结：与 ai/content.js 的默认提示词保持一致，用户在设置里改过的会优先使用 */
  const SUM_SYSTEM = '你是一个严谨的阅读助手。只依据用户提供的帖子内容作答，不要编造原文没有的信息。' +
    '所有回答都必须用 Markdown 排版：可用小标题（##）、要点列表（-）、**加粗**关键词；不要输出 HTML 或整段无格式纯文本。';
  const SUM_PROMPT = '请阅读下面的帖子，提炼它的核心信息，并直接用 Markdown 排版输出。{{lang}}{{length}}\n\n' +
    '标题：{{title}}\n\n正文：\n{{content}}';
  const SUM_LANG = { auto: '', zh: '请使用简体中文输出。', en: 'Please respond in English.' };
  const SUM_LENGTH = {
    short: '控制在 3 行以内，只给结论。',
    medium: '用 5-8 条要点分点说明，重点突出。',
    long: '用不超过 12 条要点分点说明，可加小标题分节。'
  };
  const SUM_MAX_CHARS = 12000;

  const reducedMotion = () => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  };

  /** 按用户设置的动画速度换算时长：speed > 1 更快，返回带 s 的合法 CSS 时长 */
  const sec = (base) => (base / animSpeed).toFixed(3) + 's';

  // ============================ 2. 工具 ============================

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function icon(name, size) {
    const px = size || 16;
    return '<svg width="' + px + '" height="' + px + '" viewBox="0 0 24 24" ' +
      'aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }

  function absUrl(url) {
    if (!url) return '';
    try { return new URL(url, location.origin).href; } catch (e) { return ''; }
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

  function isFeedPage() {
    const path = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return FEED_PATH.test(path);
  }

  /** 开放接口 post.open 的页面范围：只认首页 / 站点信息流，不包含搜索页与个人主页 */
  function isApiFeedPage() {
    const path = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return /^\/$|^\/forum(?:\/category\/[^/?#]+)?$/.test(path);
  }

  function postIdOf(href) {
    const m = String(href || '').match(POST_HREF);
    return m ? m[1] : '';
  }

  function avatarHtml(user, cls) {
    const url = absUrl(user && user.avatar && user.avatar.url);
    if (url) {
      return '<img class="' + cls + '" src="' + esc(url) + '" alt="" loading="lazy" ' +
        'referrerpolicy="no-referrer" />';
    }
    const initial = String((user && user.username) || '?').slice(0, 1);
    return '<span class="' + cls + ' pco-avatar--ph" aria-hidden="true">' + esc(initial) + '</span>';
  }

  function badgeHtml(user, small) {
    const badge = user && user.displayedBadge;
    const url = absUrl(badge && badge.image && badge.image.url);
    if (!url) return '';
    return '<span class="pco-badge' + (small ? ' pco-badge--sm' : '') + '" ' +
      'title="' + esc((badge && badge.name) || '徽章') + '">' +
      '<img src="' + esc(url) + '" alt="" loading="lazy" referrerpolicy="no-referrer" /></span>';
  }

  /**
   * 用户 id → 用户名缓存。
   * 帖子数据里已经带出来的作者先写入缓存；没有的（比如正文里 @ 的第三方用户）
   * 再按 id 调 GET /users/{id} 补全，失败或查不到时退回 @短id，绝不留空。
   */
  const mentionNames = new Map();
  const mentionTried = new Set();     // 已确认取不到名字的 id，避免反复请求
  const mentionLoading = new Set();   // 正在请求中的 id
  const mentionQueue = [];            // 待请求队列
  let mentionWorkers = 0;             // 并发中的请求数
  const MENTION_CONCURRENCY = 4;      // 最多 4 个并发，避免一屏几十个 @ 打爆接口

  /** 用户对象取名字：username → nickname → displayName → name */
  function userName(user) {
    if (!user) return '';
    return String(
      user.username || user.nickname || user.displayName || user.name || user.display_name || ''
    ).trim();
  }

  /** 只有 id 时的兜底显示：截前 8 位，避免整段 uuid 撑破一行 */
  function shortMentionId(id) {
    const s = String(id || '');
    return s.length > 10 ? s.slice(0, 8) : s;
  }

  /** 个人主页地址：站内路由是 /profile/<用户 id>；没有 id 就不做成链接 */
  function profileHref(user) {
    const id = user && user.id ? String(user.id) : '';
    return id ? '/profile/' + encodeURIComponent(id) : '';
  }

  /** 把单个 @ 节点换成用户名；没有名字就显示 @短id，绝不留空 */
  function applyMentionName(node) {
    const id = node.getAttribute('data-user-id');
    if (!id) return;
    const hit = mentionNames.get(id);
    // 站点渲染结果自带 data-username 等属性时优先使用（同样是页面已有数据）
    const attrName = userName({
      username: node.getAttribute('data-username'),
      nickname: node.getAttribute('data-nickname'),
      displayName: node.getAttribute('data-display-name')
    });
    const name = (hit && hit.name) || attrName;
    const text = '@' + (name || shortMentionId(id));
    if (node.textContent !== text) node.textContent = text;
    node.setAttribute('title', name ? '@' + name : '用户 ' + id);
    if (!name) requestMentionName(id);
  }

  /** 名字补全后，把整层里同一个 id 的 @ 节点全部就地刷新（正文 / 评论 / 回复框） */
  function paintMentionName(id) {
    if (!root) return;
    root.querySelectorAll('span.markdown-user-mention[data-user-id]').forEach((node) => {
      if (node.getAttribute('data-user-id') === id) applyMentionName(node);
    });
  }

  /** 登记一个待补全的 id（去重），由队列按并发度逐个请求 */
  function requestMentionName(id) {
    if (!id || mentionNames.has(id) || mentionTried.has(id) || mentionLoading.has(id)) return;
    mentionLoading.add(id);
    mentionQueue.push(id);
    pumpMentionQueue();
  }

  function pumpMentionQueue() {
    while (mentionWorkers < MENTION_CONCURRENCY && mentionQueue.length) {
      const id = mentionQueue.shift();
      mentionWorkers += 1;
      apiSend('/users/' + encodeURIComponent(id), 'GET')
        .then((user) => {
          const name = userName(user);
          if (name) {
            mentionNames.set(id, { name: name });
            paintMentionName(id);
          } else {
            mentionTried.add(id);
          }
        })
        .catch(() => { mentionTried.add(id); })
        .finally(() => {
          mentionLoading.delete(id);
          mentionWorkers -= 1;
          pumpMentionQueue();
        });
    }
  }

  /** 把容器里的 @{uuid} 占位替换成用户名：正文、评论、回复编辑区共用这一处 */
  function localizeMentions(container, map) {
    if (!container) return;
    if (map) {
      Object.keys(map).forEach((id) => {
        const name = map[id];
        if (name && !mentionNames.has(id)) mentionNames.set(id, { name: name });
      });
    }
    container.querySelectorAll('span.markdown-user-mention[data-user-id]').forEach(applyMentionName);
  }

  function noteMentionUser(map, user) {
    const id = user && user.id;
    const name = userName(user);
    if (id && name) map[id] = name;
  }

  function buildMentionMap(topic, posts) {
    const map = {};
    if (topic) {
      noteMentionUser(map, topic.author);
      noteMentionUser(map, topic.firstPost && topic.firstPost.author);
    }
    ((posts && posts.items) || []).forEach((p) => {
      if (!p) return;
      noteMentionUser(map, p.author);
      noteMentionUser(map, p.replyToUser);
      noteMentionUser(map, p.replyTo && p.replyTo.author);
      noteMentionUser(map, p.parentPost && p.parentPost.author);
    });
    return map;
  }

  // ============================ 3. 数据 ============================

  async function fetchJson(url, signal) {
    const res = await fetch(url, {
      credentials: 'include',
      signal,
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  const postsUrl = (topicId, sort, limit, cursor) =>
    '/api/v1/topics/' + encodeURIComponent(topicId) + '/posts?limit=' +
      (limit || COMMENT_LIMIT) + '&sort=' + sort +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');

  // ---------------------- 页面主世界请求桥 ----------------------
  // 站点会对写请求校验 Origin：content script 直接 fetch 的来源是 chrome-extension://，
  // 会被站点以 403 CROSS_SITE_REQUEST_FORBIDDEN 拒绝；发回复还要求先完成站点的
  // 「提交准备」（工作量证明）。因此写操作统一交给页面里的 shared/page-bridge.js 执行。

  let pageBridge = null;

  /** 注入页面桥并等待其就绪；同一页面只注入一次 */
  function ensurePageBridge() {
    if (pageBridge) return pageBridge.ready;

    const token = 'pco-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    const pending = new Map();

    // 由后台通过 chrome.scripting 注入 MAIN world，页面 CSP 的 script-src 不会拦截
    const ready = new Promise((resolve, reject) => {
      // 扩展在磁盘上更新但未重新加载时，运行中的 manifest 仍没有 scripting 权限
      let manifestPermissions = [];
      try { manifestPermissions = chrome.runtime.getManifest().permissions || []; } catch (e) { manifestPermissions = []; }
      if (manifestPermissions.indexOf('scripting') < 0) {
        reject(new Error('扩展已更新但尚未重新加载，请在扩展管理页点击「重新加载」后再刷新页面'));
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error('页面请求组件加载超时，请刷新页面后重试'));
      }, 15000);
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const portClosed = (raw) => /message port closed|receiving end does not exist|could not establish connection/i.test(raw || '');
      const attempt = (retried) => {
        try {
          chrome.runtime.sendMessage({ type: 'pco-install-page-bridge' }, (resp) => {
            const lastError = chrome.runtime.lastError;
            if (lastError) {
              const raw = lastError.message || '';
              // 后台可能刚被唤醒或仍是旧版本：短暂重试一次
              if (!retried && portClosed(raw)) {
                setTimeout(() => attempt(true), 300);
                return;
              }
              finish(reject, new Error(portClosed(raw)
                ? '扩展后台未响应，请在扩展管理页重新加载扩展后刷新页面'
                : (raw || '页面请求组件加载失败')));
              return;
            }
            if (!resp || !resp.ok) {
              finish(reject, new Error((resp && resp.message) || '页面请求组件加载失败'));
              return;
            }
            finish(resolve);
          });
        } catch (e) {
          finish(reject, e);
        }
      };
      attempt(false);
    });

    window.addEventListener('message', (event) => {
      if (event.source !== window || event.origin !== location.origin) return;
      const data = event.data;
      if (!data || data.__pco_bridge !== 'result' || data.token !== token) return;
      const job = pending.get(data.id);
      if (!job) return;
      pending.delete(data.id);
      clearTimeout(job.timer);
      job.resolve(data);
    });

    pageBridge = { token, ready, pending };
    return ready;
  }

  /** 通过页面桥发一次请求，返回 {status, text} 或 {error} */
  function bridgeRequest(action, payload, timeoutMs) {
    return ensurePageBridge().then(() => new Promise((resolve, reject) => {
      const id = 'pco-' + Date.now() + '-' + Math.random().toString(16).slice(2);
      const timer = setTimeout(() => {
        pageBridge.pending.delete(id);
        reject(new Error('请求超时，请重试'));
      }, timeoutMs || 30000);
      pageBridge.pending.set(id, { resolve, reject, timer });
      window.postMessage(Object.assign({
        __pco_bridge: 'request', id: id, token: pageBridge.token, action: action
      }, payload), location.origin);
    }));
  }

  /** 统一解析接口响应：204 / 空响应返回 null，错误带 status 与原始 data */
  function readApiResult(status, text) {
    if (status === 204) return null;
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (status >= 400 || status === 0) {
      const err = new Error((data && (data.message || data.reasonCode || data.code)) || ('HTTP ' + status));
      err.status = status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /** 直连接口：读操作与页面桥不可用时的兜底 */
  async function apiSendDirect(path, method, body, headers) {
    const res = await fetch('/api/v1' + path, {
      method: method,
      credentials: 'include',
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    return readApiResult(res.status, text);
  }

  /** 写接口统一入口：带 Cookie；POST 附带幂等键；写操作走页面主世界 */
  async function apiSend(path, method, body) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method === 'POST') {
      let key = '';
      try { key = crypto.randomUUID(); } catch (e) { key = ''; }
      if (!key) key = 'pco-' + Date.now() + '-' + Math.random().toString(16).slice(2);
      headers['Idempotency-Key'] = key;
    }

    if (method === 'GET' || method === 'HEAD') {
      return apiSendDirect(path, method, body, headers);
    }

    let result;
    try {
      if (method === 'POST' && path === '/posts') {
        // 回复需要在页面里完成提交准备（可能包含数秒的工作量证明）
        result = await bridgeRequest('post-reply', {
          body: body,
          idempotencyKey: headers['Idempotency-Key']
        }, 330000);
      } else {
        result = await bridgeRequest('fetch', {
          path: '/api/v1' + path,
          method: method,
          headers: headers,
          body: body
        }, 30000);
      }
    } catch (e) {
      // 回复绝不能退回直连（会被站点按跨站请求拒绝），直接暴露原因
      if (method === 'POST' && path === '/posts') throw e;
      return apiSendDirect(path, method, body, headers);
    }

    if (result && result.error) {
      const err = new Error(result.error);
      err.status = result.status || 0;
      err.data = null;
      if (result.text) {
        try { err.data = JSON.parse(result.text); } catch (e) { err.data = null; }
      }
      throw err;
    }
    return readApiResult(Number(result && result.status), String((result && result.text) || ''));
  }

  /**
   * 拉取主题详情，成功后渲染正文并加载当前排序下的回复。
   * paneId 指定渲染到哪一栏（默认焦点栏）：分屏时另一栏也能在后台各自加载。
   */
  async function loadTopic(topicId, paneId) {
    const pane = panes[paneId || focusedPane];
    const ctx = (pane && pane.current) || current;
    const state = (pane && pane.view) || view;
    const signal = ctx && ctx.controller && ctx.controller.signal;
    const cached = cache.get(topicId);
    if (cached && Date.now() - cached.at < CACHE_TTL) {
      applyTopic(cached.topic, pane && pane.id);
      loadComments(topicId, state ? state.sort : 'hot', false, pane && pane.id);
      return;
    }

    const base = '/api/v1/topics/' + encodeURIComponent(topicId);
    const sort = state ? state.sort : 'hot';
    try {
      const result = await Promise.all([
        fetchJson(base, signal),
        fetchJson(postsUrl(topicId, sort, COMMENT_PAGE), signal).catch(() => null)
      ]);
      if (!ctx || ctx.id !== topicId) return;
      const topic = result[0];
      const posts = result[1];
      putCache(cache, topicId, { topic: topic, at: Date.now() }, CACHE_MAX_TOPICS);
      if (posts && state) {
        const partial = !!(posts.pageInfo && posts.pageInfo.hasNextPage);
        putCache(commentCache, topicId + '|' + sort, { posts: posts, at: Date.now(), all: !partial }, CACHE_MAX_COMMENTS);
        state.partial = partial;
        state.allLoaded = !partial;
      }
      applyTopic(topic, pane && pane.id);
      applyPosts(topic, posts, pane && pane.id);
      // 首屏先出，剩余页在后台补齐（带限速），不阻塞打开动画
      if (posts && posts.pageInfo && posts.pageInfo.hasNextPage) {
        loadRemaining(topicId, sort, posts, pane && pane.id);
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (!ctx || ctx.id !== topicId) return;
      showError(pane && pane.id);
    }
  }

  /** 翻页间的空档：可被 AbortSignal 打断，避免切帖后还在傻等 */
  function pageGap(signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (signal && signal.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        resolve();
      }, COMMENT_PAGE_GAP);
      if (signal && signal.addEventListener) {
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }
    });
  }

  /**
   * 游标分页把所有回复拉全：单页 60 条，直到没有下一页或触顶。
   * first 是已经拿到的首屏数据，复用它可省掉一次请求；每翻一页之间限速。
   */
  async function fetchAllPosts(topicId, sort, signal, first) {
    const seen = new Set();
    const items = [];
    let page = first || null;
    let cursor = '';
    while (true) {
      if (!page) page = await fetchJson(postsUrl(topicId, sort, COMMENT_PAGE, cursor), signal);
      const list = (page && page.items) || [];
      list.forEach((post) => {
        const no = String(post.postNumber);
        if (seen.has(no)) return;
        seen.add(no);
        items.push(post);
      });
      const info = page && page.pageInfo;
      page = null;
      if (!info || !info.hasNextPage || !info.nextCursor) break;
      if (items.length >= COMMENT_ALL_MAX) break;
      cursor = info.nextCursor;
      await pageGap(signal);
    }
    return { items: items };
  }

  /** 切换排序或刷新回复；force 为 true 时跳过缓存 */
  async function loadComments(topicId, sort, force, paneId) {
    const pane = panes[paneId || focusedPane];
    const state = (pane && pane.view) || view;
    if (!state || !state.topic || !root) return;
    const key = topicId + '|' + sort;
    const all = !!state.showAll;
    const cached = commentCache.get(key);
    // 缓存里只有首屏时，即使要展示全部也不能直接用它凑数
    const cachedEnough = cached && (!all || !!cached.all);
    if (!force && cached && cachedEnough && Date.now() - cached.at < CACHE_TTL) {
      state.allLoaded = !!cached.all;
      applyPosts(state.topic, cached.posts, pane && pane.id);
      return;
    }

    const ctx = (pane && pane.current) || current;
    const signal = ctx && ctx.controller && ctx.controller.signal;
    try {
      const posts = all
        ? await fetchAllPosts(topicId, sort, signal)
        : await fetchJson(postsUrl(topicId, sort, COMMENT_LIMIT), signal);
      if (!ctx || ctx.id !== topicId) return;
      state.partial = !all && !!(posts && posts.pageInfo && posts.pageInfo.hasNextPage);
      state.allLoaded = all;
      state.allFailed = false;
      putCache(commentCache, key, { posts: posts, at: Date.now(), all: all }, CACHE_MAX_COMMENTS);
      applyPosts(state.topic, posts, pane && pane.id);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (!ctx || ctx.id !== topicId) return;
      state.allFailed = true;
      state.allLoaded = false;
      // 已经有内容时不要整列清空，只标记没拉全，底部保留重试入口
      if (state.posts && (state.posts.items || []).length) return;
      state.posts = null;
      // 每栏各有自己的回复抽屉：失败只标记这一栏的抽屉，不惊动另一栏
      if (pane && pane.el) {
        pane.el.classList.remove('is-side-loaded');
        pane.el.classList.add('is-side-error');
      }
    }
  }

  // ============================ 3.1 栏目相邻帖子 ============================

  /** 信息流列表容器：优先用站点 aria-label（推荐 / 最新 / 关注 / 板块），兜底整页卡片 */
  function resolveFeedScope(link) {
    let node = link && link.parentElement;
    while (node && node !== document.body) {
      if (node.tagName === 'SECTION') {
        const label = node.getAttribute('aria-label') || '';
        const ids = collectFeedIds(node);
        if (ids.length > 1 && (!label || /帖子|搜索|板块/.test(label))) return node;
      }
      node = node.parentElement;
    }
    return collectFeedIds(document.body).length > 1 ? document.body : null;
  }

  /** 按 DOM 顺序收集信息流卡片的帖子 id；同一卡片里的多个链接只取第一个 */
  function collectFeedIds(scope) {
    if (!scope || !scope.querySelectorAll) return [];
    const cards = scope.querySelectorAll('article[data-slot="root"]');
    const nodes = cards.length ? cards : scope.querySelectorAll('article');
    const ids = [];
    const seen = new Set();
    Array.prototype.forEach.call(nodes, (card) => {
      const links = card.querySelectorAll('a[href*="/forum/post/"]');
      for (let i = 0; i < links.length; i++) {
        const id = postIdOf(links[i].href);
        if (id && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
          break;
        }
      }
    });
    return ids;
  }

  /** 当前栏目最新的有序帖子列表：优先读实时 DOM，退化为打开时的快照 */
  function currentFeedIds() {
    if (!current) return [];
    let ids = [];
    if (current.scope && current.scope.isConnected) ids = collectFeedIds(current.scope);
    if (!ids.length && current.list) ids = current.list.slice();
    if (!ids.length) ids = collectFeedIds(document.body);
    if (current.id && ids.indexOf(current.id) === -1) ids.push(current.id);
    return ids;
  }

  function findFeedLink(topicId) {
    if (!current || !current.scope || !current.scope.isConnected) return null;
    const links = current.scope.querySelectorAll('a[href*="/forum/post/"]');
    for (let i = 0; i < links.length; i++) {
      if (postIdOf(links[i].href) === topicId) return links[i];
    }
    return null;
  }

  /** 按 id 在整页找卡片链接：开放接口打开时 current 还不存在，不能复用 findFeedLink */
  function findFeedLinkAnywhere(topicId) {
    if (!topicId) return null;
    const links = document.querySelectorAll('a[href*="/forum/post/"]');
    for (let i = 0; i < links.length; i++) {
      if (postIdOf(links[i].href) === topicId) return links[i];
    }
    return null;
  }

  /** 预取相邻帖子的正文与最热回复；命中缓存时切换瞬时完成 */
  async function prefetchTopic(topicId) {
    if (!topicId) return;
    const hit = cache.get(topicId);
    if (hit && Date.now() - hit.at < CACHE_TTL) return;
    if (prefetching.has(topicId)) return;
    prefetching.add(topicId);

    const signal = prefetchController && prefetchController.signal;
    const base = '/api/v1/topics/' + encodeURIComponent(topicId);
    try {
      const result = await Promise.all([
        fetchJson(base, signal),
        fetchJson(postsUrl(topicId, 'hot'), signal).catch(() => null)
      ]);
      putCache(cache, topicId, { topic: result[0], at: Date.now() }, CACHE_MAX_TOPICS);
      if (result[1]) putCache(commentCache, topicId + '|hot', { posts: result[1], at: Date.now() }, CACHE_MAX_COMMENTS);
    } catch (err) {
      /* 预取失败静默：真正切过去时会再请求一次 */
    } finally {
      prefetching.delete(topicId);
    }
  }

  function prefetchNeighbors() {
    if (!current || !root) return;
    const ids = currentFeedIds();
    const index = ids.indexOf(current.id);
    if (index === -1) return;
    if (ids[index - 1]) prefetchTopic(ids[index - 1]);
    if (ids[index + 1]) prefetchTopic(ids[index + 1]);
  }

  // ============================ 4. 模板 ============================

  function skeletonMain() {
    return '<div class="pco-skeleton" data-skel="main">' +
      '<div class="pco-skeleton-lines">' +
        '<div class="pco-sk-head"><span class="pco-sk pco-sk-avatar"></span>' +
          '<span class="pco-sk pco-sk-name"></span></div>' +
        '<div class="pco-sk pco-sk-title"></div>' +
        '<div class="pco-sk pco-sk-title pco-sk-title--short"></div>' +
        '<div class="pco-sk pco-sk-line"></div>' +
        '<div class="pco-sk pco-sk-line"></div>' +
        '<div class="pco-sk pco-sk-line pco-sk-line--short"></div>' +
        '<div class="pco-sk pco-sk-block"></div>' +
        '<div class="pco-sk pco-sk-line"></div>' +
        '<div class="pco-sk pco-sk-line pco-sk-line--short"></div>' +
      '</div>' +
      errorHtml() +
    '</div>';
  }

  function skeletonSide() {
    let bars = '';
    for (let i = 0; i < 6; i++) {
      bars += '<div class="pco-sk-comment">' +
        '<span class="pco-sk pco-sk-avatar pco-sk-avatar--sm"></span>' +
        '<span class="pco-sk-body">' +
          '<span class="pco-sk pco-sk-name pco-sk-name--sm"></span>' +
          '<span class="pco-sk pco-sk-line pco-sk-line--sm"></span>' +
          '<span class="pco-sk pco-sk-line pco-sk-line--sm pco-sk-line--short"></span>' +
        '</span>' +
      '</div>';
    }
    return '<div class="pco-skeleton pco-skeleton--side" data-skel="side">' +
      '<div class="pco-skeleton-lines">' + bars + '</div>' +
      '<div class="pco-error pco-error--side">' +
        '<span class="pco-error-ico">' + icon('warning', 18) + '</span>' +
        '<p>回复暂时加载失败</p>' +
        '<button type="button" class="pco-retry" data-act="retry">重新加载</button>' +
      '</div>' +
    '</div>';
  }

  function errorHtml() {
    return '<div class="pco-error pco-error--main">' +
      '<span class="pco-error-ico">' + icon('warning', 22) + '</span>' +
      '<strong>帖子暂时打不开</strong>' +
      '<p>网络或服务暂时不可用，可以重试，或直接打开原帖。</p>' +
      '<div class="pco-error-actions">' +
        '<button type="button" class="pco-retry" data-act="retry">重新加载</button>' +
        '<a class="pco-retry pco-retry--ghost" data-role="open" href="#" target="_blank" rel="noopener">打开原帖</a>' +
      '</div>' +
    '</div>';
  }

  /** 回复侧栏（每栏一份）：单栏时贴在正文右侧，分屏时成为这一栏自己的抽屉 */
  function sideTemplate() {
    const sorts = SORTS.map((s) =>
      '<button type="button" class="pco-sort' + (s.value === 'hot' ? ' is-active' : '') + '" ' +
        'data-act="sort" data-sort="' + s.value + '" aria-pressed="' + (s.value === 'hot') + '">' +
        s.label +
      '</button>'
    ).join('');
    return '<aside class="pco-side" data-role="side" aria-label="帖子回复">' +
      '<div class="pco-side-head">' +
        '<span class="pco-side-title">全部回复</span>' +
        '<span class="pco-side-count" data-role="count">…</span>' +
      '</div>' +
      '<div class="pco-side-tools">' +
        '<div class="pco-sorts" role="group" aria-label="回复排序">' + sorts + '</div>' +
        '<label class="pco-filter">' + icon('search', 14) +
          '<input type="search" data-role="filter" placeholder="筛选回复" ' +
            'aria-label="按用户名或关键词筛选回复" autocomplete="off" />' +
        '</label>' +
      '</div>' +
      '<div class="pco-comments" data-role="comments">' +
        '<div class="pco-comments-inner" data-role="comments-inner"></div>' +
        skeletonSide() +
      '</div>' +
    '</aside>';
  }

  /** 「更多」菜单项：图标 + 文案两栏，图标统一 15px 描边，和浮层其他按钮同一套笔画 */
  function railMenuHtml() {
    return [
      { act: 'more-detail', ico: 'enter', label: '在详情页打开' },
      { act: 'more-newtab', ico: 'external', label: '在新标签页打开' },
      { act: 'more-copy', ico: 'link', label: '复制帖子链接' },
      { act: 'more-export', ico: 'download', label: '导出 Markdown' },
      { act: 'more-copy-md', ico: 'copy', label: '复制 Markdown' },
      { act: 'more-copy-summary', ico: 'quote', label: '复制分享摘要' },
      { act: 'more-graph', ico: 'graph', label: '帖子关系图谱' },
      { act: 'more-mute', ico: 'bellOff', label: '静音对话' },
      { act: 'more-guide', ico: 'bulb', label: '功能引导' }
    ].map((it) =>
      '<button type="button" class="pco-menu-item" role="menuitem" data-act="' + it.act + '">' +
        '<span class="pco-menu-ico">' + icon(it.ico, 15) + '</span>' +
        '<span class="pco-menu-label">' + it.label + '</span>' +
      '</button>'
    ).join('');
  }

  /** 竖排操作栏（每栏一份）：两篇各有自己的点赞 / 回复 / 收藏 / 分享 / 更多 / 目录 */
  function railTemplate(id) {
    return '<div class="pco-rail" role="toolbar" aria-label="帖子操作">' +
      '<a class="pco-rail-avatar" data-role="rail-avatar" href="#" target="_blank" ' +
        'rel="noopener" title="查看作者主页" aria-label="查看作者主页"></a>' +
      '<span class="pco-rail-sep" aria-hidden="true"></span>' +
      '<button type="button" class="pco-rail-btn" data-act="like" aria-pressed="false" title="点赞">' +
        icon('heart', 18) +
        '<span class="pco-rail-num" data-role="like-count">—</span>' +
      '</button>' +
      '<button type="button" class="pco-rail-btn" data-act="comment" title="写回复">' +
        icon('chat', 18) +
        '<span class="pco-rail-num" data-role="comment-count">—</span>' +
      '</button>' +
      '<button type="button" class="pco-rail-btn" data-act="bookmark" aria-pressed="false" title="收藏">' +
        icon('bookmark', 18) +
      '</button>' +
      '<button type="button" class="pco-rail-btn" data-act="share" title="分享" ' +
        'aria-haspopup="dialog">' +
        icon('share', 18) +
      '</button>' +
      '<button type="button" class="pco-rail-btn" data-act="more" title="更多操作" ' +
        'aria-haspopup="true" aria-expanded="false">' +
        icon('more', 18) +
      '</button>' +
      '<button type="button" class="pco-rail-btn" data-act="top" title="返回顶部" ' +
        'aria-label="返回顶部" disabled>' +
        icon('arrowUp', 18) +
      '</button>' +
      '<button type="button" class="pco-rail-btn" data-act="toc" title="文章目录" ' +
        'aria-label="文章目录" aria-expanded="false" aria-controls="pco-toc-' + id + '" hidden>' +
        icon('list', 18) +
      '</button>' +
      '<span class="pco-rail-sep" aria-hidden="true"></span>' +
      '<button type="button" class="pco-rail-btn pco-rail-btn--nav" data-act="prev" ' +
        'title="上一个帖子" aria-label="上一个帖子" disabled>' +
        icon('chevronLeft', 18) +
      '</button>' +
      '<button type="button" class="pco-rail-btn pco-rail-btn--nav" data-act="next" ' +
        'title="下一个帖子" aria-label="下一个帖子" disabled>' +
        icon('chevronRight', 18) +
      '</button>' +
      '<div class="pco-rail-menu" data-role="rail-menu" role="menu" hidden>' +
        railMenuHtml() +
      '</div>' +
    '</div>';
  }

  /**
   * 单栏模板（目录 | 正文 | 回复）：分屏的两栏共用这一套结构（data-pane 区分左右）；
   * 单栏时右栏 hidden、目录宽 0，视觉与交互和分屏前完全一致。
   */
  function paneTemplate(id) {
    const empty = id === 'b'
      ? '<div class="pco-pane-empty" data-role="pane-empty" hidden>' +
          '<div class="pco-pane-empty-card">' +
            '<span class="pco-pane-empty-ico">' + icon('split', 17) + '</span>' +
            '<div class="pco-pane-empty-txt">' +
              '<strong>选择第二个页面</strong>' +
              '<p>点背后任意帖子卡片挑一篇</p>' +
            '</div>' +
            '<button type="button" class="pco-pane-empty-x" data-act="split-cancel" ' +
              'title="取消分屏" aria-label="取消分屏">' + icon('close', 14) + '</button>' +
          '</div>' +
        '</div>'
      : '';
    return '<section class="pco-main" data-pane="' + id + '"' + (id === 'b' ? ' hidden' : '') + '>' +
      empty +
      '<div class="pco-toc" data-role="toc">' +
        '<div class="pco-toc-head">文章目录</div>' +
        '<div class="pco-toc-list" data-role="toc-list" id="pco-toc-' + id + '"></div>' +
      '</div>' +
      '<div class="pco-scroll" data-role="scroll">' +
        '<div class="pco-content" data-role="content"></div>' +
        skeletonMain() +
        '<div class="pco-like-bottom" data-role="like-bottom" hidden>' +
          '<button type="button" class="pco-like-big" data-role="like-big" ' +
            'aria-pressed="false" aria-label="点赞（长按蓄力）" title="点赞（长按蓄力）">' +
            '<span class="pco-like-charge" aria-hidden="true"></span>' +
            '<span class="pco-like-heart" aria-hidden="true">' + icon('heart', 20) + '</span>' +
            '<span class="pco-like-label">点赞</span>' +
            '<span class="pco-like-num" data-role="like-bottom-count">—</span>' +
          '</button>' +
        '</div>' +
      '</div>' +
      sideTemplate() +
      railTemplate(id) +
      '<div class="pco-grabber" data-role="grabber" title="向上拖动关闭这一栏" ' +
        'aria-label="向上拖动关闭这一栏"><span></span></div>' +
    '</section>';
  }

  function shellTemplate() {
    return '<div class="pco-backdrop" data-act="close" aria-hidden="true"></div>' +
      '<div class="pco-stage">' +
      '<div class="pco-shell" role="dialog" aria-modal="true" aria-label="帖子预览" tabindex="-1">' +
        '<div class="pco-frame">' +
          '<div class="pco-panes">' +
            paneTemplate('a') +
            paneTemplate('b') +
          '</div>' +
          // 回复框只有一份：先放在这个隐藏的宿主里，挂载后由 placeComposer() 移进焦点栏的回复抽屉
          '<aside class="pco-composer-host" data-role="composer-host" hidden>' +
            '<div class="pco-composer">' +
              '<div class="pco-composer-box">' +
                '<div class="pco-composer-target" data-role="composer-target" hidden>' +
                  '<span>回复 <b data-role="composer-target-name"></b></span>' +
                  '<button type="button" class="pco-composer-target-x" data-act="reply-cancel">取消</button>' +
                '</div>' +
                '<div class="pco-composer-tools" data-role="tools">' +
                  '<div class="pco-tool-row">' +
                    '<button type="button" class="pco-tool pco-tool--text" data-act="tool-more" ' +
                      'title="展开更多排版功能" aria-expanded="false">Aa</button>' +
                    '<button type="button" class="pco-tool" data-act="tool-emoji" ' +
                      'title="插入表情" aria-expanded="false">' + icon('smile', 15) + '</button>' +
                    '<button type="button" class="pco-tool" data-act="tool-image" ' +
                      'title="插入图片" aria-expanded="false">' + icon('image', 15) + '</button>' +
                    '<button type="button" class="pco-tool" data-act="tool-ai" ' +
                      'title="AI 助手" aria-expanded="false">' + icon('sparkles', 15) + '</button>' +
                    '<button type="button" class="pco-tool pco-tool--full" data-act="composer-full" ' +
                      'title="全屏编辑" aria-label="全屏编辑" aria-expanded="false">' +
                      icon('full', 15) + '</button>' +
                  '</div>' +
                  '<div class="pco-tool-extra" data-role="extra-tools" hidden>' +
                    '<button type="button" class="pco-tool" data-act="fmt-bold" data-ed-cmd="bold" title="加粗">B</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-italic" data-ed-cmd="italic" title="斜体">I</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-strike" data-ed-cmd="strikeThrough" title="删除线">S</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-underline" data-ed-cmd="underline" title="下划线">U</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-quote" title="引用">' + edIcon('quote', 14) + '</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-code" title="行内代码">' + edIcon('code', 14) + '</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-link" title="链接">' + edIcon('link', 14) + '</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-list" title="列表">' + edIcon('ul', 14) + '</button>' +
                    '<button type="button" class="pco-tool" data-act="fmt-task" title="待办">' + edIcon('task', 14) + '</button>' +
                  '</div>' +
                  // 全屏编辑器的完整排版工具栏：仅在浮层回复框全屏时显示
                  '<div class="pco-ed-toolbar" data-role="full-tools" aria-label="排版工具">' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-undo" title="撤销">' + edIcon('undo') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-redo" title="重做">' + edIcon('redo') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn pco-ed-btn--icon" data-act="fmt-bold" data-ed-cmd="bold" title="加粗"><b>B</b></button>' +
                      '<button type="button" class="pco-ed-btn pco-ed-btn--icon" data-act="fmt-italic" data-ed-cmd="italic" title="斜体"><i>I</i></button>' +
                      '<button type="button" class="pco-ed-btn pco-ed-btn--icon" data-act="fmt-strike" data-ed-cmd="strikeThrough" title="删除线"><s>S</s></button>' +
                      '<button type="button" class="pco-ed-btn pco-ed-btn--icon" data-act="fmt-underline" data-ed-cmd="underline" title="下划线"><u>U</u></button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-h1" data-ed-heading="1" title="一级标题">H1</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-h2" data-ed-heading="2" title="二级标题">H2</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-h3" data-ed-heading="3" title="三级标题">H3</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-h4" data-ed-heading="4" title="四级标题">H4</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-p" data-ed-heading="p" title="正文">¶</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-align-left" data-ed-align="left" title="左对齐">' + edIcon('alignLeft') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-align-center" data-ed-align="center" title="居中">' + edIcon('alignCenter') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-align-right" data-ed-align="right" title="右对齐">' + edIcon('alignRight') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-color" title="文字颜色">' + edIcon('color') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-highlight" title="背景高亮">' + edIcon('highlight') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="fmt-list" title="无序列表">' + edIcon('ul') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-ol" title="有序列表">' + edIcon('ol') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="fmt-task" title="待办列表">' + edIcon('task') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="fmt-quote" title="引用">' + edIcon('quote') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="fmt-code" title="行内代码">' + edIcon('code') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-codeblock" title="代码块">' + edIcon('codeblock') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="fmt-link" title="链接">' + edIcon('link') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-table" title="表格">' + edIcon('table') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-hr" title="分割线">' + edIcon('hr') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-math-inline" title="行内公式">' + edIcon('mathInline') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-math-block" title="块级公式">' + edIcon('mathBlock') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-video" title="插入哔哩哔哩视频">' + edIcon('video') + '</button>' +
                    '</div>' +
                    '<div class="pco-ed-group">' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-clear" title="清除格式">' + edIcon('clear') + '</button>' +
                      '<button type="button" class="pco-ed-btn" data-act="ed-find" title="查找替换">' + edIcon('search') + '</button>' +
                    '</div>' +
                  '</div>' +
                  '<div class="pco-pop pco-emoji-pop" data-role="emoji-pop" hidden>' +
                    '<div class="pco-emoji-head">' +
                      '<span>表情</span>' +
                      '<span class="pco-emoji-colname" data-role="emoji-colname"></span>' +
                    '</div>' +
                    '<div class="pco-emoji-cols">' +
                      '<button type="button" class="pco-emoji-colnav" data-act="emoji-col-prev" ' +
                        'title="上一页表情合集" aria-label="上一页表情合集">' + icon('chevronLeft', 14) + '</button>' +
                      '<div class="pco-emoji-cols-grid" data-role="emoji-cols"></div>' +
                      '<button type="button" class="pco-emoji-colnav" data-act="emoji-col-next" ' +
                        'title="下一页表情合集" aria-label="下一页表情合集">' + icon('chevronRight', 14) + '</button>' +
                    '</div>' +
                    '<div class="pco-emoji-grid" data-role="emoji-grid"></div>' +
                    '<div class="pco-emoji-state" data-role="emoji-state"></div>' +
                    '<div class="pco-emoji-foot">' +
                      '<button type="button" class="pco-emoji-pagebtn" data-act="emoji-prev" ' +
                        'title="上一页" aria-label="上一页">' + icon('chevronLeft', 13) + '</button>' +
                      '<span data-role="emoji-page">1 / 1</span>' +
                      '<button type="button" class="pco-emoji-pagebtn" data-act="emoji-next" ' +
                        'title="下一页" aria-label="下一页">' + icon('chevronRight', 13) + '</button>' +
                    '</div>' +
                  '</div>' +
                  '<div class="pco-pop pco-image-pop" data-role="image-pop" hidden>' +
                    '<div class="pco-image-head">' +
                      '<span>选择图片</span>' +
                      '<button type="button" class="pco-image-refresh" data-act="image-refresh" ' +
                        'title="刷新个人图盘">刷新</button>' +
                    '</div>' +
                    '<div class="pco-image-body" data-role="image-body">' +
                      '<div class="pco-image-grid" data-role="image-grid"></div>' +
                      '<button type="button" class="pco-image-more" data-act="image-more" ' +
                        'data-role="image-more" hidden>加载更多图片</button>' +
                      '<div class="pco-image-state" data-role="image-state"></div>' +
                    '</div>' +
                    '<div class="pco-image-foot">' +
                      '<button type="button" class="pco-image-btn" data-act="image-upload">选择本地图片</button>' +
                      '<input type="file" accept="image/*" data-role="image-file" hidden />' +
                      '<span class="pco-image-quota" data-role="image-quota"></span>' +
                      '<button type="button" class="pco-image-btn" data-act="image-cancel">取消</button>' +
                      '<button type="button" class="pco-image-btn pco-image-btn--primary" ' +
                        'data-act="image-confirm" disabled>插入图片</button>' +
                    '</div>' +
                  '</div>' +
                  '<div class="pco-pop pco-ai-pop" data-role="ai-pop" hidden>' +
                    '<div class="pco-ai-head">AI 助手</div>' +
                    '<div class="pco-ai-actions">' +
                      '<button type="button" class="pco-ai-btn" data-act="ai-summary">总结本帖</button>' +
                      '<button type="button" class="pco-ai-btn" data-act="ai-write">写一条回复</button>' +
                      '<button type="button" class="pco-ai-btn" data-act="ai-polish">润色草稿</button>' +
                    '</div>' +
                    '<div class="pco-ai-status" data-role="ai-status">使用设置里的模型与密钥生成</div>' +
                    '<div class="pco-ai-out" data-role="ai-out" hidden></div>' +
                  '</div>' +
                '</div>' +
                '<div class="pco-editor" data-role="composer" contenteditable="true" ' +
                  'role="textbox" aria-multiline="true" data-placeholder="说说你的看法…" ' +
                  'aria-label="回复内容"></div>' +
                '<div class="pco-composer-bar">' +
                  '<span class="pco-composer-tip">Ctrl + Enter 发送</span>' +
                  '<a class="pco-side-link" data-role="open" href="#" target="_blank" rel="noopener">' +
                    '完整讨论' + icon('external', 12) +
                  '</a>' +
                  '<button type="button" class="pco-send" data-act="submit">回复</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</aside>' +
        '</div>' +
        '<div class="pco-actions">' +
          '<button type="button" class="pco-icon-btn" data-act="select" title="文本选择模式" ' +
            'aria-label="文本选择模式" aria-pressed="false">' + icon('cursor', 17) + '</button>' +
          '<button type="button" class="pco-icon-btn" data-act="dock" title="最小化到左侧（台前调度）" ' +
            'aria-label="最小化到左侧">' + icon('dock', 17) + '</button>' +
          '<button type="button" class="pco-icon-btn" data-act="wide" title="加宽窗口" ' +
            'aria-label="加宽窗口" aria-pressed="false">' + icon('width', 17) + '</button>' +
          '<button type="button" class="pco-icon-btn" data-act="full" title="全屏显示" ' +
            'aria-label="全屏显示" aria-pressed="false">' + icon('full', 17) + '</button>' +
          '<button type="button" class="pco-icon-btn" data-act="split" title="左右分屏（并排看两篇）" ' +
            'aria-label="左右分屏" aria-pressed="false">' + icon('split', 17) + '</button>' +
          '<button type="button" class="pco-icon-btn pco-icon-btn--close" data-act="close" ' +
            'title="关闭（Esc）" aria-label="关闭">' + icon('close', 18) + '</button>' +
        '</div>' +
      '</div>' +
      '</div>' +
      '<div class="pco-composer-full" data-role="composer-full" hidden>' +
        '<div class="pco-cf-head">' +
          '<div class="pco-cf-title">' +
            '<b data-role="cf-target">写回复</b>' +
            '<span class="pco-cf-topic" data-role="cf-topic"></span>' +
          '</div>' +
          '<span class="pco-cf-count" data-role="cf-count">0 字</span>' +
          '<button type="button" class="pco-cf-layout" data-act="composer-layout" ' +
            'title="工具栏布局：紧凑（点击切换）" aria-label="切换工具栏布局">' +
            icon('layout', 16) + '</button>' +
          '<button type="button" class="pco-cf-exit" data-act="composer-full-exit">' +
            icon('close', 16) + '<span>退出全屏</span>' +
          '</button>' +
        '</div>' +
        '<div class="pco-cf-body" data-role="cf-body"></div>' +
      '</div>';
  }

  // ============================ 5. 打开与动画 ============================

  function lockScroll() {
    const gap = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
    document.documentElement.style.setProperty('--pco-sbw', gap + 'px');
    document.documentElement.classList.add('pco-lock');
  }

  function unlockScroll() {
    document.documentElement.classList.remove('pco-lock');
    document.documentElement.style.removeProperty('--pco-sbw');
  }

  // ---------- 开合动画的“落定”时序 ----------
  /**
   * 开合动画期间只允许动画 transform / opacity：
   * 毛玻璃、嵌入内容（iframe / video）都等落定后再启用或加载，
   * 避免在缩放帧里做整屏模糊采样和嵌入文档初始化。
   */
  const OPEN_SETTLE_MS = 560;
  // 重内容（图片 / 视频 / 嵌入）的提前渲染余量：等于整段开合时长，即不再为动画让路，
  // 数据一到就在下一轮任务里渲染，浮层打开时正文已经就位
  const HEAVY_RENDER_LEAD_MS = 560;
  let settleTimer = null;
  let settleTasks = [];
  let settleAt = 0;       // 本次开启动画的落定时刻（performance.now 口径）
  let earlyTasks = [];    // 重内容提前渲染任务
  let earlyTimer = null;

  /** 落定后执行；已经落定时立即执行 */
  function whenSettled(fn) {
    if (!root) return;
    if (root.classList.contains('is-settled')) { fn(); return; }
    settleTasks.push(fn);
  }

  function flushSettleTasks() {
    const tasks = settleTasks;
    settleTasks = [];
    tasks.forEach((fn) => {
      try { fn(); } catch (e) { /* noop */ }
    });
  }

  /**
   * 重内容提前渲染：按落定时刻倒推 HEAVY_RENDER_LEAD_MS 执行；
   * 已经进入提前窗口或已落定则立即执行。与 whenSettled 一样只执行一次。
   */
  function whenSettledEarly(fn) {
    if (!root) return;
    if (root.classList.contains('is-settled')) { fn(); return; }
    earlyTasks.push(fn);
    if (earlyTimer) return;
    // 落定时刻还没排上（缓存数据同步命中时）按标准时长估算
    const settlePoint = settleAt || (performance.now() + Math.round(OPEN_SETTLE_MS / animSpeed));
    const lead = Math.round(HEAVY_RENDER_LEAD_MS / animSpeed);
    earlyTimer = setTimeout(flushEarlyTasks, Math.max(0, settlePoint - lead - performance.now()));
  }

  function flushEarlyTasks() {
    if (earlyTimer) { clearTimeout(earlyTimer); earlyTimer = null; }
    const tasks = earlyTasks;
    earlyTasks = [];
    tasks.forEach((fn) => {
      try { fn(); } catch (e) { /* noop */ }
    });
  }

  /** 关闭 / 切帖时丢弃还没跑的重内容渲染，避免落到已销毁的浮层上 */
  function clearEarlyTasks() {
    if (earlyTimer) { clearTimeout(earlyTimer); earlyTimer = null; }
    earlyTasks = [];
  }

  function settleOverlay() {
    if (!root) return;
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    settleAt = 0;
    // 还没到提前窗口的重内容先放进来，再走 rest 的媒体恢复流程
    flushEarlyTasks();
    restoreHeavyMedia();
    if (pageEl) pageEl.style.willChange = '';
    root.classList.remove('is-animating');
    root.classList.add('is-settled');
    // 落定后再决定坞要不要浮到遮罩之上（自动隐藏模式下就在这一刻抬上去）
    syncDockVisibility();
    flushSettleTasks();
    // 落定时统一重算两侧切换按钮：禁用态（首帖 / 末帖）与贴边位置都按「此刻」的
    // 相邻列表和最终尺寸决定。build() 里那次 paintNav / paintNavOffset 发生在
    // 动画开始前，首次打开时相邻列表与舞台尺寸都可能还没稳定，只算一次会让
    // 首开停在错误状态；放到落定点后每次打开（含重开）走的是同一条路径。
    paintNav();
    paintNavOffset();
    // 落定后才通知引导层：引导只在该状态之后挂载 DOM，避免参与开合动画
    guideNotify('overlay-settled', { composerTools: composerToolsEnabled });
  }

  /** 与新手引导（guide/guide.js）的唯一通信方式：自定义事件，不互相引用内部变量 */
  function guideNotify(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent('pco-guide:' + name, { detail: detail || {} }));
    } catch (e) { /* noop */ }
  }

  function scheduleSettle() {
    if (!root) return;
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    const dur = Math.max(0, Math.round(OPEN_SETTLE_MS / animSpeed));
    settleAt = performance.now() + dur;
    settleTimer = setTimeout(settleOverlay, dur);
  }

  // ---------- 背景页面的前后景缩放 ----------

  /** 以当前视口中心为原点后退一小步，让浮层与页面之间产生空间层次 */
  function pageBackIn() {
    if (!pageEl || !pageScaleOn || reducedMotion()) return;
    const box = pageEl.getBoundingClientRect();
    const ox = Math.round(window.innerWidth / 2 - box.left);
    const oy = Math.round(window.innerHeight / 2 - box.top);
    // 只动 transform：对整页做 filter 动画会逐帧重新合成整页，是开合掉帧的主要来源
    pageEl.style.transition = 'transform ' + sec(0.4) + ' cubic-bezier(0.32, 1.24, 0.44, 1)';
    pageEl.style.transformOrigin = ox + 'px ' + oy + 'px';
    pageEl.style.transform = 'scale(' + PAGE_SCALE + ')';
    pageEl.style.willChange = 'transform';
  }

  function pageBackOut() {
    if (!pageEl) return;
    pageEl.style.transform = '';
    pageEl.style.filter = '';
    pageEl.style.willChange = '';
  }

  function resetPage() {
    if (!pageEl) return;
    pageEl.style.transition = '';
    pageEl.style.transformOrigin = '';
    pageEl.style.transform = '';
    pageEl.style.filter = '';
    pageEl.style.willChange = '';
    pageEl = null;
  }

  // ---------- 正文图片大图预览（与原站点点击图片的效果一致） ----------

  function closeLightbox() {
    if (!root) return;
    const lb = root.querySelector('.pco-lightbox');
    if (!lb) return;
    lb.classList.remove('is-on');
    setTimeout(() => {
      if (lb.parentNode) lb.parentNode.removeChild(lb);
    }, 160);
  }

  function openLightbox(img) {
    if (!root || !imageZoomOn || !img) return;
    const src = img.currentSrc || img.src;
    if (!src) return;
    closeLightbox();

    const lb = document.createElement('div');
    lb.className = 'pco-lightbox';
    lb.setAttribute('role', 'dialog');
    lb.setAttribute('aria-modal', 'true');
    lb.setAttribute('aria-label', '查看大图');
    lb.innerHTML =
      '<img class="pco-lightbox-img" src="' + esc(src) + '" alt="' + esc(img.alt || '') + '" />' +
      '<button type="button" class="pco-lightbox-close" data-act="lightbox-close" ' +
        'title="关闭（Esc）" aria-label="关闭大图">' + icon('close', 20) + '</button>';
    root.appendChild(lb);

    requestAnimationFrame(() => {
      if (lb.parentNode) lb.classList.add('is-on');
    });
  }

  /** 帖子链接：给了 pane 就只改这一栏（含该栏里的错误态与回复框） */
  function setOpenLinks(topicId, pane) {
    if (!root) return;
    const href = '/forum/post/' + encodeURIComponent(topicId);
    const scope = (pane && pane.el) || root;
    scope.querySelectorAll('[data-role="open"]').forEach((el) => {
      el.setAttribute('href', href);
    });
  }

  function build(rect) {
    root = document.createElement('div');
    root.id = 'pco-root';
    root.innerHTML = shellTemplate();
    // 表情 / 图片 / AI 弹层改用 fixed 定位，必须脱离 .pco-shell 的 overflow 裁剪，
    // 所以统一挂到 #pco-root 下：root 自身不裁剪，且继续继承 --pco-* 设计令牌
    ['emoji', 'image', 'ai'].forEach((name) => {
      const pop = root.querySelector('[data-role="' + name + '-pop"]');
      if (!pop) return;
      root.appendChild(pop);
      // 弹层内容异步长出来后（表情合集、图库常驻条、图片列表）尺寸会变，
      // 贴靠位置跟着重算一次，否则会停在打开那一刻的坐标上
      if (window.ResizeObserver) new ResizeObserver(() => placePop()).observe(pop);
    });
    mountRailAi();
    applyAiAvailability();
    root.style.setProperty('--pco-dur', String(1 / animSpeed));
    applyGlassVars(root);
    if (!blurOn) root.classList.add('pco-no-blur');
    if (!imageZoomOn) root.classList.add('pco-no-zoom');
    // 全屏与加宽都是会话级偏好，重开浮层时恢复
    if (fullOn) root.classList.add('is-full');
    // 目录不再在挂载时提前展开：此时标题还没扫，展开只会露出一个空侧栏。
    // 统一等 buildToc 确认标题数量足够后，再恢复上次的展开状态；
    // 但这一次恢复要走宽度过渡（tocOpenAnim），不能直接落位，否则有目录的帖子会瞬变。
    tocOpenAnim = true;
    document.body.appendChild(root);
    lockScroll();

    // 站点是 Nuxt 应用，整页内容都在 #__nuxt 里；浮层挂在 body 下，不受这层缩放影响
    pageEl = document.getElementById('__nuxt');

    shell = root.querySelector('.pco-shell');
    stage = root.querySelector('.pco-stage');
    if (wideOn) root.classList.add('is-wide');
    if (selectOn) root.classList.add('is-select');
    paintNavOffset();
    // 两栏各自收集元素引用与滚动监听；单栏时只有 a 栏是显示的，行为与分屏前一致
    ['a', 'b'].forEach((id) => {
      const pane = panes[id];
      pane.el = root.querySelector('.pco-main[data-pane="' + id + '"]');
      if (!pane.el) return;
      pane.scrollEl = pane.el.querySelector('[data-role="scroll"]');
      pane.contentEl = pane.el.querySelector('[data-role="content"]');
      pane.likeEl = pane.el.querySelector('[data-role="like-bottom"]');
      pane.railEl = pane.el.querySelector('.pco-rail');
      pane.tocEl = pane.el.querySelector('[data-role="toc"]');
      pane.tocListEl = pane.el.querySelector('[data-role="toc-list"]');
      pane.sideEl = pane.el.querySelector('[data-role="side"]');
      pane.countEl = pane.el.querySelector('[data-role="count"]');
      pane.filterEl = pane.el.querySelector('[data-role="filter"]');
      pane.commentsEl = pane.el.querySelector('[data-role="comments"]');
      pane.innerEl = pane.el.querySelector('[data-role="comments-inner"]');
      pane.tocHeads = [];
      pane.tocActiveIdx = -1;
      pane.tocFrame = 0;
      pane.tocLock = 0;
      pane.tocOn = tocOn;          // 新开的栏沿用上次的目录展开状态
      pane.sideOn = false;
      if (pane.scrollEl) {
        pane.scrollEl.addEventListener('scroll', () => {
          onPaneScroll(pane);
        }, { passive: true });
      }
      bindLikeBottom(pane);
    });
    focusedPane = 'a';
    contentEl = panes.a.contentEl;
    countEl = panes.a.countEl;
    syncPaneLayout();
    // 回复框只有一份：挂载后立即搬进焦点栏的回复抽屉，编辑器再按新位置初始化
    placeComposer();
    initComposerEditor();
    syncComposerTools();
    paintViewControls();

    // 先把最终尺寸量出来，再倒推初始状态，保证卡片原位「长」成浮层
    const last = shell.getBoundingClientRect();
    const first = rect || { left: last.left, top: last.top, width: 0, height: 0 };
    const reduce = reducedMotion();

    // 从坞缩略图恢复时，这次动画的源是左下角那张缩略图，信息流里的原始卡片并没有参与；
    // 若还让它放大淡出，就会看到页面上的标题和正文被放大一圈再消失
    if (pendingRestore) resetOriginCard();
    else adoptOriginCard(current && current.id, false);

    const animate = !reduce && last.width > 0 && last.height > 0 &&
      first.width > 0 && first.height > 0;

    // 只要不是减弱动效，就有 0.46–0.52s 的缩放/位移；
    // 期间只允许 transform/opacity，毛玻璃与嵌入内容留到落定后
    const animating = !reduce;
    if (animating) root.classList.add('is-animating');

    if (animate) {
      // 位移层把浮层中心从屏幕中心搬到卡片中心
      const dx = (first.left + first.width / 2) - (last.left + last.width / 2);
      const dy = (first.top + first.height / 2) - (last.top + last.height / 2);
      // 尺寸交给 scale：从卡片大小拉伸到浮层大小（起始严格等于卡片，不做下限钳制）
      const sx0 = Math.max(0.04, first.width / last.width);
      const sy0 = Math.max(0.04, first.height / last.height);
      // 3D 倾斜回正：面板从点击所在侧倾斜展开后回正（模仿 iOS 27 APP 打开）。
      // 方向以「点击点相对卡片中心的位置」为准：点卡片左侧 → 面板左侧近，点右侧 → 右侧近。
      // 幅度固定：用归一化方向向量 × 固定角度，避免中间弱、四周强。
      let tiltTf = '';
      if (openTiltOn) {
        const anchorEl = (current && current.link) || null;
        const ar = anchorEl ? anchorEl.getBoundingClientRect() : first;
        const cw = Math.max(ar.width || first.width, 1);
        const ch = Math.max(ar.height || first.height, 1);
        // 优先用真实点击坐标，没有则退回到卡片中心
        const cx = lastPointer ? lastPointer.x : ar.left + cw / 2;
        const cy = lastPointer ? lastPointer.y : ar.top + ch / 2;
        // 点击点相对卡片中心的归一化位置，限制在 [-0.5, 0.5]
        const nx = Math.max(-0.5, Math.min(0.5, (cx - (ar.left + cw / 2)) / cw));
        const ny = Math.max(-0.5, Math.min(0.5, (cy - (ar.top + ch / 2)) / ch));
        const AMP_X = 11;
        const AMP_Y = 13;
        let rx = 5, ry = 0; // 默认：正中间点击时顶部略近，保留 3D 体感
        const len = Math.hypot(nx, ny);
        if (len > 0.015) {
          const ux = nx / len;
          const uy = ny / len;
          rx = -uy * AMP_X;  // 点上方→顶部近；点下方→底部近
          ry = ux * AMP_Y;    // 点左侧→左侧近；点右侧→右侧近
        }
        tiltTf = ' rotateX(' + rx.toFixed(2) + 'deg) rotateY(' + ry.toFixed(2) + 'deg)';
        // 透视点跟随卡片中心：避免从视口中心看偏移面板时方向被透视扭曲
        root.style.perspectiveOrigin = (ar.left + cw / 2).toFixed(1) + 'px 50%';
      }

      stage.style.transition = 'none';
      shell.style.transition = 'none';

      stage.style.transform = 'translate(' + dx + 'px, ' + dy + 'px)' + tiltTf;
      shell.style.transform = 'scale(' + sx0 + ', ' + sy0 + ')';
      // 原始卡片同步长向浮层：与浮层同向移动缩放，淡出交给后面的 rAF
      if (originCard && originCard.isConnected) {
        originCard.style.transition = 'none';
        originCard.style.transformOrigin = '50% 50%';
        originCard.style.willChange = 'transform, opacity';
      }
    } else {
      stage.style.transform = reduce ? 'none' : 'translateY(10px)';
      if (!reduce) shell.style.transform = 'scale(0.985)';
    }

    void shell.offsetWidth;
    stage.style.transition = '';
    shell.style.transition = '';

    requestAnimationFrame(() => {
      // 极端情况下开启动画还没起跑就被关闭打断：交给关闭动画，别再清内联值
      if (!root || !stage || !shell || closing) return;
      root.classList.add('is-open');
      pageBackIn();
      root.style.perspectiveOrigin = '';
      stage.style.transform = '';
      shell.style.transform = '';

      if (animate && originCard && originCard.isConnected) {
        // 卡片跟随浮层移动缩放（内联 var() 解析不到，这里写字面量曲线）。
        // 放大比例必须与浮层起始的 scale 严格一致，两者才能在起始帧完全重合。
        const gsx = Math.max(0.04, first.width / last.width);
        const gsy = Math.max(0.04, first.height / last.height);
        const dx = (last.left + last.width / 2) - (first.left + first.width / 2);
        const dy = (last.top + last.height / 2) - (first.top + first.height / 2);
        originCard.style.transition =
          'transform ' + sec(0.52) + ' cubic-bezier(0.16, 1.06, 0.32, 1), opacity ' + sec(0.16) + ' ease';
        originCard.style.transform = 'translate(' + dx + 'px, ' + dy + 'px) ' +
          'scale(' + (1 / gsx) + ', ' + (1 / gsy) + ')';
        originCard.style.opacity = '0';
      }

      // 动画落定后再启用毛玻璃、恢复 iframe / video，并执行延后的布局任务
      if (animating) scheduleSettle();
      else settleOverlay();
    });

    // 首帧把焦点交给关闭按钮，Esc 与键盘用户都能立刻操作
    setTimeout(() => {
      if (!root) return;
      const btn = root.querySelector('.pco-icon-btn--close');
      if (btn) btn.focus({ preventScroll: true });
    }, 140);
  }

  /** 没有卡片可量时，从视口中央给一个合理起始矩形，保证开合动画仍有空间感 */
  function centerOpenRect() {
    const width = Math.max(280, Math.min(520, window.innerWidth * 0.36));
    const height = Math.max(200, Math.min(340, window.innerHeight * 0.34));
    return {
      top: (window.innerHeight - height) / 2,
      left: (window.innerWidth - width) / 2,
      width,
      height
    };
  }

  function openPost(topicId, link, opts) {
    if (!topicId) return;
    // 上一条浮层还在退场时又点了卡片：直接接管，沿用它占用的那条历史记录，
    // 这样这一下点击不会被丢掉，历史里也不会多堆一条
    let reuseEntry = false;
    if (closing) {
      reuseEntry = !!(history.state && history.state.pco);
      cleanup(true);
    }
    if (root) cleanup();

    // 开放接口按 id 打开时没有卡片链接：用视口中央矩形兜底，不能依赖 link 非空
    const card = link ? (link.closest('article') || link) : null;
    if (card) clearCardTilt(card);  // 摘掉悬停倾斜，保证量到未变形的矩形
    // 从左侧停靠坞恢复时，起点就是坞里那张卡片；普通打开仍从信息流卡片长出
    const rect = (opts && opts.rect) || (card ? card.getBoundingClientRect() : centerOpenRect());
    // 恢复用的滚动位置与回复草稿；普通打开时为 null
    pendingRestore = (opts && opts.restore) || null;

    restoreFocus = document.activeElement;
    view = makeView();
    current = {
      id: topicId,
      link: link,
      scope: null,
      list: [],
      controller: null,
      pushed: false
    };
    try { current.controller = new AbortController(); } catch (e) { current.controller = null; }

    // 记录打开时所在栏目（关注 / 推荐 / 最新 / 板块）的有序列表，供左右切换
    current.scope = resolveFeedScope(link);
    const ids = collectFeedIds(current.scope || document.body);
    current.list = ids.indexOf(topicId) === -1 ? ids.concat([topicId]) : ids;
    try { prefetchController = new AbortController(); } catch (e) { prefetchController = null; }

    // 每次打开都是全新的两栏：左栏接管当前帖子，右栏清空待命
    splitOn = false;
    focusedPane = 'a';
    panes.a.sideOn = false;
    panes.b.sideOn = false;
    panes.a.current = current;
    panes.a.view = view;
    panes.a.draft = '';
    panes.b.current = null;
    panes.b.view = null;
    panes.b.draft = '';

    build(rect);
    bind();
    setOpenLinks(topicId);
    paintNav();
    // 帖子坞被关掉时，最小化按钮跟着下线（设置可能在浮层打开后才改）
    const dockBtn = root.querySelector('[data-act="dock"]');
    if (dockBtn) dockBtn.hidden = !dockEnabled;
    loadAiConfig();

    // 从坞里恢复：动画期间保留那张卡片，落定后再移除，画面才能无缝接上；
    // 普通打开则立刻把坞藏起来，避免它压在压暗的页面上
    if (opts && opts.restore) {
      dockRestoring = true;
      whenSettled(() => {
        dockRestoring = false;
        syncDockVisibility();
      });
    }
    syncDockVisibility();

    // 记一条与当前 URL 相同的历史：后退键能无缝关闭，而不是离开页面
    try {
      if (reuseEntry) history.replaceState({ pco: true, id: topicId }, '', location.href);
      else history.pushState({ pco: true, id: topicId }, '', location.href);
      current.pushed = true;
    } catch (e) { current.pushed = false; }

    loadTopic(topicId);
    // 相邻帖预取放到动画落定后，避免 JSON 解析和首帧动画抢主线程
    whenSettled(prefetchNeighbors);

    routeTimer = setInterval(() => {
      if (root && !isFeedPage()) cleanup();
    }, 800);
  }

  /** 开放接口：按 id 打开浮层；非信息流页静默失败（只回 ACK，不弹提示） */
  function openPostById(topicId) {
    if (!topicId) return { ok: false, code: 'BAD_REQUEST', message: '缺少 postId' };
    if (!isApiFeedPage()) return { ok: false, code: 'UNSUPPORTED_CONTEXT', message: '仅信息流页可用' };
    if (!overlayEnabled) return { ok: false, code: 'OVERLAY_DISABLED', message: '浮窗模式已关闭' };
    try {
      openPost(topicId, findFeedLinkAnywhere(topicId));
      return { ok: true, code: 'OK', data: { opened: true, postId: topicId } };
    } catch (e) {
      return { ok: false, code: 'INTERNAL', message: String((e && e.message) || e) };
    }
  }

  // ============================ 6. 渲染 ============================

  /** 主题数据到手：记录状态、渲染正文、刷新操作栏（paneId 指定渲染到哪一栏） */
  function applyTopic(topic, paneId) {
    const pane = panes[paneId || focusedPane];
    if (!root || !topic || !pane || !pane.view) return;
    const state = pane.view;
    const focused = pane === activePane();
    // 先清掉这一栏上一帖的目录，避免新帖正文还在骨架屏时露出旧目录或空目录
    resetToc(pane);
    const first = topic.firstPost || {};
    state.topic = topic;
    state.liked = !!(first.viewerState && first.viewerState.liked);
    state.likeCount = Number(first.likeCount != null ? first.likeCount : topic.likeCount) || 0;
    state.bookmarkId = (topic.viewerState && topic.viewerState.bookmarkId) || null;

    // 含图片 / 视频 / 作品嵌入的正文：跳过开合动画的主段，在落定前的一小段余量里就渲染，
    // 落定时内容已经就位
    const heavy = isHeavyHtml(first.cookedHtml);
    if (heavy && root.classList.contains('is-animating') && !root.classList.contains('is-settled')) {
      if (!state.pendingHeavy) {
        state.pendingHeavy = true;
        whenSettledEarly(() => {
          if (!root || state.topic !== topic) return;
          state.pendingHeavy = false;
          renderTopicInto(pane, topic);
          if (pane === activePane()) {
            paintRail(pane);
            consumeRestore();
          } else {
            paintRail(pane);
          }
        });
      }
      if (focused) paintRail(pane);
      return;
    }

    renderTopicInto(pane, topic);
    if (focused) {
      paintRail(pane);
      consumeRestore();
    } else {
      paintRail(pane);
    }
  }

  function applyPosts(topic, posts, paneId) {
    const pane = panes[paneId || focusedPane];
    if (!root || !pane || !pane.view || !topic) return;
    const state = pane.view;
    state.posts = posts || null;
    // 每栏都有自己的回复抽屉：后台栏同样把回复画进自己的抽屉，焦点切过去就是现成的
    // 回复里带图片 / 嵌入时同样提前到落定前的一小段余量，避免侧栏内容在缩放主段里重排
    const heavy = !!posts && (posts.items || []).some((p) => isHeavyHtml(p && p.cookedHtml));
    if (heavy && root.classList.contains('is-animating') && !root.classList.contains('is-settled')) {
      if (!state.pendingPosts) {
        state.pendingPosts = true;
        whenSettledEarly(() => {
          if (!root || pane.view !== state || state.posts !== posts) return;
          state.pendingPosts = false;
          renderComments(topic, posts, buildMentionMap(topic, posts), pane);
        });
      }
      return;
    }
    renderComments(topic, posts, buildMentionMap(topic, posts), pane);
  }

  /** 把某一栏的正文渲染出来：renderTopic 读全局 contentEl，这里临时换过去再还原 */
  function renderTopicInto(pane, topic) {
    if (!pane || !pane.contentEl) return;
    const empty = pane.el && pane.el.querySelector('[data-role="pane-empty"]');
    if (empty) empty.hidden = true;
    const prev = contentEl;
    const prevView = view;
    contentEl = pane.contentEl;
    view = pane.view || prevView;
    try {
      renderTopic(topic);
    } finally {
      contentEl = prev;
      view = prevView;
      if (pane === activePane()) contentEl = pane.contentEl;
    }
  }

  // ---------- 动画期间暂缓嵌入内容 ----------
  let deferredMedia = [];

  /** 正文 / 回复里是否有真正吃性能的媒体（行内表情是小图，不算） */
  function isHeavyHtml(html) {
    const s = String(html || '');
    if (/<(?:iframe|video)\b/i.test(s)) return true;
    return /<img\b(?![^>]*markdown-emoji)/i.test(s);
  }

  /** 开合动画期间先摘掉 iframe / video 的 src（保留尺寸占位），落定后再恢复 */
  function deferHeavyMedia(container) {
    if (!container || !root || root.classList.contains('is-settled')) return;
    container.querySelectorAll('iframe[src], video[src]').forEach((el) => {
      const src = el.getAttribute('src');
      if (!src) return;
      el.setAttribute('data-pco-src', src);
      el.setAttribute('data-pco-deferred', '1');
      el.removeAttribute('src');
      deferredMedia.push(el);
    });
    container.querySelectorAll('video source[src]').forEach((source) => {
      const src = source.getAttribute('src');
      if (!src) return;
      source.setAttribute('data-pco-src', src);
      source.removeAttribute('src');
      const video = source.closest('video');
      if (video) video.setAttribute('data-pco-deferred', '1');
    });
  }

  function restoreHeavyMedia() {
    const list = deferredMedia;
    deferredMedia = [];
    list.forEach((el) => {
      if (!el || !el.isConnected) return;
      const src = el.getAttribute('data-pco-src');
      if (src) el.setAttribute('src', src);
      el.removeAttribute('data-pco-src');
      el.removeAttribute('data-pco-deferred');
      el.querySelectorAll('source[data-pco-src]').forEach((source) => {
        source.setAttribute('src', source.getAttribute('data-pco-src'));
        source.removeAttribute('data-pco-src');
      });
    });
  }

  // ---------- 视频门面：先渲染等尺寸占位层，点击后才注入真实媒体 ----------

  const MEDIA_LABEL_RULES = [
    { test: /bilibili\.com|b23\.tv/i, label: '哔哩哔哩视频' },
    { test: /youtube\.com|youtu\.be/i, label: 'YouTube 视频' },
    { test: /codemao/i, label: '作品演示' },
    { test: /music\.163\.com/i, label: '网易云音乐' }
  ];

  /** 网易云播放器的高度由嵌入地址的 height 参数决定（歌曲通常 66px），不要按视频比例拉伸 */
  function musicHeightOf(src) {
    let height = 66;
    try {
      const raw = new URL(src, location.href).searchParams.get('height');
      const parsed = parseInt(raw, 10);
      if (parsed >= 40 && parsed <= 460) height = parsed;
    } catch (e) { /* noop */ }
    return height;
  }

  function mediaLabelFor(src) {
    const s = String(src || '');
    for (let i = 0; i < MEDIA_LABEL_RULES.length; i++) {
      if (MEDIA_LABEL_RULES[i].test.test(s)) return MEDIA_LABEL_RULES[i].label;
    }
    return '视频';
  }

  /** 记下真实媒体的地址与属性，但不留在 DOM 里，避免提前发起请求 */
  function captureMediaMeta(el) {
    const attr = (name) => el.getAttribute(name) || '';
    if (el.tagName === 'IFRAME') {
      const src = attr('src') || attr('data-src');
      const music = /music\.163\.com/i.test(src);
      return {
        kind: 'iframe',
        src: src,
        label: attr('title') || mediaLabelFor(src),
        title: attr('title'),
        allow: attr('allow'),
        music: music,
        height: music ? musicHeightOf(src) : 0
      };
    }
    if (el.tagName === 'VIDEO') {
      const src = attr('src') || attr('data-src');
      const sources = Array.prototype.map.call(el.querySelectorAll('source'), (source) => ({
        src: source.getAttribute('src') || source.getAttribute('data-src') || '',
        type: source.getAttribute('type') || ''
      })).filter((item) => item.src);
      return {
        kind: 'video',
        src: src,
        sources: sources,
        label: attr('title') || mediaLabelFor(src || (sources[0] && sources[0].src)),
        poster: attr('poster') || attr('data-poster'),
        loop: el.hasAttribute('loop'),
        muted: el.hasAttribute('muted')
      };
    }
    return null;
  }

  /**
   * 解析 HTML 前就把 iframe / video / source 的地址挪到 data-src、poster 挪到 data-poster。
   * 离屏容器里的媒体虽然还没插入文档，但 video 一旦带 src 仍可能开始预取，
   * 这里从字符串层面保证占位阶段一个媒体请求都不会发出。
   */
  function stripMediaSources(html) {
    return String(html || '').replace(/<(?:iframe|video|source)\b[^>]*>/gi, (tag) => {
      let out = tag
        .replace(/\sposter\s*=\s*"([\s\S]*?)"/i, ' data-poster="$1"')
        .replace(/\sposter\s*=\s*'([\s\S]*?)'/i, " data-poster='$1'")
        .replace(/\sposter\s*=\s*([^\s>"']+)/i, ' data-poster=$1');

      // 已有 data-src 时只摘掉 src，避免覆盖已记录的地址
      if (/\sdata-src\s*=/i.test(out)) {
        return out
          .replace(/\ssrc\s*=\s*"[^"]*"/i, '')
          .replace(/\ssrc\s*=\s*'[^']*'/i, '')
          .replace(/\ssrc\s*=\s*[^\s>"']+/i, '');
      }
      return out
        .replace(/\ssrc\s*=\s*"([\s\S]*?)"/i, ' data-src="$1"')
        .replace(/\ssrc\s*=\s*'([\s\S]*?)'/i, " data-src='$1'")
        .replace(/\ssrc\s*=\s*([^\s>"']+)/i, ' data-src=$1');
    });
  }

  function buildMediaHost(meta) {
    const host = document.createElement('div');
    host.className = 'pco-media-host';
    host.setAttribute('data-pco-media', '1');
    host.__pcoMeta = meta;
    if (meta.music) {
      // 播放器本身带控件，按 iframe 声明的真实高度收起，不再套 16:9 视频画幅
      host.classList.add('is-music');
      host.style.height = (meta.height + 2) + 'px';
    }
    const facade = document.createElement('button');
    facade.type = 'button';
    facade.className = 'pco-media-facade';
    facade.setAttribute('aria-label', '播放' + (meta.label || '视频'));
    facade.innerHTML =
      '<span class="pco-media-play">' +
        '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
          '<path fill="currentColor" d="M8.5 5.2v13.6L19 12z"/>' +
        '</svg>' +
      '</span>' +
      '<span class="pco-media-label"></span>' +
      '<span class="pco-media-spinner" hidden></span>';
    facade.querySelector('.pco-media-label').textContent = meta.label || '视频';
    facade.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      armMedia(host);
    });
    host.appendChild(facade);
    return host;
  }

  /** 点击占位层：注入真实 iframe / video 并自动播放，加载中显示转圈 */
  function armMedia(host) {
    if (!host || host.classList.contains('is-armed')) return;
    const meta = host.__pcoMeta;
    if (!meta) return;
    host.classList.add('is-armed');

    const facade = host.querySelector('.pco-media-facade');
    if (facade) {
      facade.disabled = true;
      facade.classList.add('is-loading');
      const spinner = facade.querySelector('.pco-media-spinner');
      if (spinner) spinner.hidden = false;
    }
    const ready = () => {
      if (!host.isConnected) return;
      host.classList.add('is-ready');
      if (facade && facade.parentNode) facade.parentNode.removeChild(facade);
      host.__pcoMeta = null;
    };

    if (meta.kind === 'iframe') {
      const frame = document.createElement('iframe');
      frame.className = 'pco-media-frame';
      frame.setAttribute('data-pco-injected', '1');
      // allow 里已含 fullscreen 时不再重复写 allowfullscreen，避免 Chrome 告警
      if (meta.allow) frame.setAttribute('allow', meta.allow);
      else frame.setAttribute('allowfullscreen', '');
      frame.setAttribute('scrolling', 'no');
      frame.setAttribute('frameborder', '0');
      frame.setAttribute('title', meta.title || meta.label || '视频');
      frame.addEventListener('load', ready, { once: true });
      frame.src = meta.src;
      host.appendChild(frame);
      return;
    }

    const video = document.createElement('video');
    video.className = 'pco-media-frame';
    video.setAttribute('data-pco-injected', '1');
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    if (meta.loop) video.loop = true;
    if (meta.muted) video.muted = true;
    if (meta.poster) video.setAttribute('poster', meta.poster);
    if (meta.src) video.src = meta.src;
    (meta.sources || []).forEach((item) => {
      const source = document.createElement('source');
      source.src = item.src;
      if (item.type) source.type = item.type;
      video.appendChild(source);
    });
    video.addEventListener('loadeddata', ready, { once: true });
    video.addEventListener('error', ready, { once: true });
    host.appendChild(video);
    try {
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => { /* 自动播放被拦截时保留控件 */ });
    } catch (e) { /* noop */ }
  }

  /** 在离屏容器里把 iframe / video 换成等尺寸占位层，再插入页面，全程不触发媒体请求 */
  function prepareVideoFacades(container) {
    if (!container || !container.querySelectorAll) return;
    container.querySelectorAll('iframe, video').forEach((el) => {
      const meta = captureMediaMeta(el);
      if (!meta || (!meta.src && !(meta.sources && meta.sources.length))) return;
      el.replaceWith(buildMediaHost(meta));
    });
  }

  /** 音频不做门面：搬入文档后再把地址放回去，保持原有的播放能力 */
  function restoreAudioSources(container) {
    if (!container || !container.querySelectorAll) return;
    container.querySelectorAll('audio').forEach((audio) => {
      const src = audio.getAttribute('data-src');
      if (src && !audio.hasAttribute('src')) audio.setAttribute('src', src);
      audio.querySelectorAll('source[data-src]').forEach((source) => {
        if (!source.hasAttribute('src')) source.setAttribute('src', source.getAttribute('data-src'));
        source.removeAttribute('data-src');
      });
    });
  }

  /** 关闭浮层 / 切帖：暂停并移除已注入的媒体，避免后台继续播放 */
  function teardownMedia(scope) {
    const box = scope || root;
    if (!box || !box.querySelectorAll) return;
    box.querySelectorAll('video[data-pco-injected]').forEach((video) => {
      try { video.pause(); } catch (e) { /* noop */ }
      video.removeAttribute('src');
      video.querySelectorAll('source').forEach((source) => source.removeAttribute('src'));
      try { video.load(); } catch (e) { /* noop */ }
      video.remove();
    });
    box.querySelectorAll('iframe[data-pco-injected]').forEach((frame) => {
      frame.removeAttribute('src');
      frame.remove();
    });
  }

  /**
   * 渲染帖子 / 回复里的 LaTeX。
   * 站点把 $...$ / $$...$$ 输出成 <span|div class="math"> 原始 TeX，正常页面由站点前端
   * 交给 KaTeX 渲染；浮层是独立插入的 DOM，需要自己补一次同样的渲染。
   *
   * 具体渲染统一走 shared/math-kernel.js 的 renderScope：
   *   - 取 TeX 只看 data-tex，不看渲染后的 textContent（KaTeX 产物会掺进 MathML 注解文本）；
   *   - 失败降级为原文并标 data-math-error，不吞掉整段正文；
   *   - 行内不换行、块级可横向滚动，这套排版规则和编辑器、审查预览共用。
   * 浮层这里保留 htmlAndMathml 输出，引用功能要靠 MathML 注解取回 TeX。
   */
  function renderMath(scope) {
    if (!scope) return;
    const K = window.PickScribeMath;
    if (!K || typeof K.renderScope !== 'function') return;
    K.renderScope(scope, {
      selector: '.math',
      markAttr: 'data-pco-math',
      output: 'htmlAndMathml',
      before: (el, display) => {
        el.classList.add(display ? 'pco-math-block' : 'pco-math-inline');
      }
    });
  }

  function renderTopic(topic) {
    if (!root || !contentEl || !topic) return;
    const author = topic.author || {};
    const authorHref = profileHref(author);
    const first = topic.firstPost || {};
    const map = buildMentionMap(topic, view && view.posts ? view.posts : null);

    const tags = (topic.tags || []).map((tag) =>
      '<a class="pco-tag" href="/forum/category/' + encodeURIComponent(tag.slug) + '">' +
        esc(tag.name) + '</a>'
    ).join('');

    // 帖子封面：不再做标题区的模糊背景，改为标题下方的清晰大图（无封面时不渲染）
    const coverId = topic.headerFileId ? String(topic.headerFileId) : '';
    const coverHtml = coverId
      ? '<div class="pco-cover">' +
          '<img src="/api/v1/files/' + encodeURIComponent(coverId) + '" alt="帖子封面" ' +
            'loading="eager" decoding="async" />' +
        '</div>'
      : '';

    // 先在离屏容器里解析：视频 / 嵌入在插入页面前就换成占位层，
    // 保证真实媒体地址不会在用户点击前发起任何请求
    const holder = document.createElement('div');
    holder.innerHTML = stripMediaSources(
      // 标题独占一行（更宽），「总结本帖」挪到下一行与标签同排
      '<div class="pco-title-row">' +
        '<h1 class="pco-title">' + esc(topic.title || '无标题帖子') + '</h1>' +
      '</div>' +
      coverHtml +
      '<div class="pco-author">' +
        (authorHref
          ? '<a class="pco-author-avatar" href="' + esc(authorHref) + '"' +
              ' aria-label="打开 ' + esc(author.username || '') + ' 的个人主页">' +
              avatarHtml(author, 'pco-avatar') + '</a>'
          : avatarHtml(author, 'pco-avatar')) +
        '<div class="pco-author-main">' +
          '<div class="pco-author-line">' +
            (authorHref
              ? '<a class="pco-author-name" href="' + esc(authorHref) + '">' +
                  esc(author.username || '匿名用户') + '</a>'
              : '<span class="pco-author-name">' + esc(author.username || '匿名用户') + '</span>') +
            badgeHtml(author, false) +
            '<span class="pco-time">' + esc(timeAgo(topic.createdAt)) + '</span>' +
          '</div>' +
          '<div class="pco-author-sub">' +
            (topic.kind === 'QUESTION' ? '问答' : '讨论') +
          '</div>' +
        '</div>' +
      '</div>' +
      // AI 助手：回到正文流原位（分割线下方、正文之前），宽度由 CSS 收口
      '<div class="pco-ai-panel" data-role="ai-panel"' +
          (aiHidden() || (!aiPanelText && !aiPanelBusy) ? ' hidden' : '') + '>' +
        '<div class="pco-ai-panel-head">' +
          '<span class="pco-ai-panel-title">' + icon('sparkles', 15) + 'AI 助手</span>' +
          '<span class="pco-ai-panel-hint">AI 总结</span>' +
        '</div>' +
        '<div class="pco-ai-panel-status" data-role="ai-panel-status">' +
          '使用设置里的模型与密钥生成</div>' +
        '<div class="pco-ai-panel-out" data-role="ai-panel-out"></div>' +
        // AI 生成说明：只在有总结内容时出现，复制正文时不包含这句
        '<p data-role="ai-note" hidden ' +
          'style="flex:none;margin:0;padding:8px 14px 0;font-size:11.5px;line-height:1.5;color:var(--pco-muted);">' +
          '内容由 AI 生成</p>' +
        '<div class="pco-ai-panel-foot">' +
          '<button type="button" class="pco-ai-foot-btn" data-act="ai-stop" hidden>停止</button>' +
          '<button type="button" class="pco-ai-foot-btn" data-act="ai-copy" hidden>复制</button>' +
        '</div>' +
      '</div>' +
      // 窄屏操作栏收起时，用这一行切换同一块面板
      '<div class="pco-ai-row">' +
        '<button type="button" class="pco-ai-row-btn" data-act="rail-ai">' +
          icon('sparkles', 15) + '<span>AI 助手</span></button>' +
      '</div>' +
      '<div class="pco-tags">' + (tags || '') +
        '<button type="button" class="pco-sum-btn" data-act="ai-summarize" ' +
          'title="用 AI 总结本帖" aria-label="用 AI 总结本帖">' +
          icon('sparkles', 13) + '<span>总结本帖</span>' +
        '</button>' +
      '</div>' +
      '<div class="pco-post-foot">' +
        '<span>' + icon('heart', 15) + esc(fmtCount(topic.likeCount != null ? topic.likeCount : first.likeCount)) + '</span>' +
        '<span>' + icon('chat', 15) + esc(fmtCount(topic.replyCount)) + '</span>' +
        '<span>' + icon('eye', 15) + esc(fmtCount(topic.viewCount)) + '</span>' +
      '</div>' +
      '<div class="pco-md pco-post-body">' +
        (first.cookedHtml || '<p class="pco-empty">正文为空</p>') +
      '</div>'
    );

    // 离屏把 iframe / video 换成等尺寸占位层；随后再清理旧媒体、搬入正式容器
    prepareVideoFacades(holder);
    teardownMedia(contentEl);
    contentEl.innerHTML = '';
    while (holder.firstChild) contentEl.appendChild(holder.firstChild);
    restoreAudioSources(contentEl);
    renderMath(contentEl);

    localizeMentions(contentEl, map);
    contentEl.querySelectorAll('iframe').forEach((frame) => {
      // allow 与 allowfullscreen 同时存在时 Chrome 会告警，且以 allow 为准；
      // 去掉冗余的 allowfullscreen，行为不变
      if (frame.hasAttribute('allow')) frame.removeAttribute('allowfullscreen');
      frame.loading = 'lazy';
    });
    contentEl.querySelectorAll('img').forEach((img) => {
      if (img.classList.contains('markdown-emoji')) return;
      // 封面在标题区首屏可见，保持 eager；其余正文图片延迟加载
      if (img.closest('.pco-cover')) return;
      img.loading = 'lazy';
      img.decoding = 'async';
    });
    // 视频 / 作品嵌入在动画期间不初始化，落定后再恢复 src
    deferHeavyMedia(contentEl);

    // 新内容挂上后重新按 AI 开关隐藏入口（标题「总结本帖」、面板等）
    applyAiAvailability();
    // 该帖已经生成过总结：按同一缓存键直接恢复展示，不重新请求
    restoreAiSummary(topic);

    // 内容与骨架交叉淡出，避免出现闪白或跳版（只影响这一栏，另一栏照旧）
    const paneNow = paneOfContent(contentEl);
    if (paneNow && paneNow.el) paneNow.el.classList.add('is-loaded');

    // 目录与回到顶部要读布局，推迟到动画落定，避免在缩放帧里强制重排。
    // 目录按栏各建各的：两篇文章各有自己的标题层级
    whenSettled(() => {
      if (!root || !paneNow) return;
      buildToc(paneNow);
      paintTopBtn(paneNow);
    });
  }

  // ============================ 6.0 文章导航与窗口视图 ============================

  /** 把全屏 / 加宽开关的状态同步到按钮上 */
  function paintViewControls() {
    if (!root) return;
    const full = root.querySelector('[data-act="full"]');
    if (full) {
      full.classList.toggle('is-on', fullOn);
      full.setAttribute('aria-pressed', fullOn ? 'true' : 'false');
      full.title = fullOn ? '退出全屏（Esc）' : '全屏显示';
    }
    const wide = root.querySelector('[data-act="wide"]');
    if (wide) {
      wide.classList.toggle('is-on', wideOn);
      wide.setAttribute('aria-pressed', wideOn ? 'true' : 'false');
      wide.title = wideOn ? '还原窗口宽度' : '加宽窗口';
      wide.disabled = fullOn;
    }
    const sel = root.querySelector('[data-act="select"]');
    if (sel) {
      sel.classList.toggle('is-on', selectOn);
      sel.setAttribute('aria-pressed', selectOn ? 'true' : 'false');
      sel.title = selectOn ? '关闭文本选择' : '文本选择模式';
    }
  }

  /** 文本选择模式：默认禁止鼠标划选，开启后可自由选择与复制 */
  function toggleSelect() {
    if (!root) return;
    selectOn = !selectOn;
    root.classList.toggle('is-select', selectOn);
    paintViewControls();
    toast(selectOn ? '已开启文本选择，可自由划选复制' : '已关闭文本选择，避免误选');
  }

  /** 在默认宽度与贴边宽度之间切换，宽度过渡由 CSS 完成 */
  function toggleWide() {
    if (!root || fullOn) return;
    wideOn = !wideOn;
    root.classList.toggle('is-wide', wideOn);
    paintViewControls();
    // 宽度有 0.3s 过渡，过渡结束后再校准两侧切换按钮
    scheduleNavOffset();
  }

  function toggleFull(force) {
    if (!root) return;
    const next = typeof force === 'boolean' ? force : !fullOn;
    if (next === fullOn) { paintViewControls(); return; }
    fullOn = next;
    root.classList.toggle('is-full', fullOn);
    paintViewControls();
    scheduleNavOffset();
    // 记住用户的选择：复用 pco_config 这个键里的 fullscreen 字段，不单独新建存储键
    saveFullPreference(fullOn);
  }

  /** 全屏偏好写回 pco_config（保留配置里的其他字段） */
  function saveFullPreference(on) {
    try {
      chrome.storage.local.get(SETTINGS_KEY, (raw) => {
        if (chrome.runtime.lastError) return;
        const cfg = Object.assign({}, raw && raw[SETTINGS_KEY], { fullscreen: on });
        chrome.storage.local.set({ [SETTINGS_KEY]: cfg });
      });
    } catch (e) { /* 扩展上下文失效时忽略 */ }
  }

  // ---------------------------- 6.0.1 左右分屏 ----------------------------

  /** 回复框只有一份：永远跟着焦点栏走，落在那一栏自己的回复侧栏里 */
  function placeComposer() {
    if (!root || composerFull) return;
    const pane = activePane();
    const box = root.querySelector('.pco-composer');
    if (!pane || !pane.sideEl || !box || box.parentNode === pane.sideEl) return;
    pane.sideEl.appendChild(box);
  }

  /** 把焦点栏存着的草稿写回唯一的回复框（切栏不会把 A 栏草稿带到 B 栏） */
  function restorePaneDraft() {
    const pane = activePane();
    if (!composerEditor) return;
    try { composerEditor.setMarkdown((pane && pane.draft) || ''); } catch (e) { /* noop */ }
  }

  /** 第二栏还空着：分屏停在第一步，等用户挑第二个页面 */
  function isSplitWaiting() {
    return !!(root && splitOn && panes.b && (!panes.b.current || !panes.b.current.id));
  }

  /**
   * 等待第二篇时把浮层让开：撤掉遮罩的压暗 / 模糊与页面滚动锁，
   * 背后的信息流可以直接滚、直接点；第二篇落位后原样恢复。
   */
  function applySplitWait() {
    if (!root) return;
    const wait = isSplitWaiting();
    root.classList.toggle('is-split-wait', wait);
    if (closing) return;
    if (wait) unlockScroll();
    else lockScroll();
  }

  /** 分屏按钮、焦点描边、每栏回复抽屉的显隐都收在这一个函数里 */
  function paintPaneFocus() {
    if (!root) return;
    ['a', 'b'].forEach((id) => {
      const pane = panes[id];
      if (!pane.el) return;
      pane.el.classList.toggle('is-focus', splitOn && id === focusedPane);
      pane.el.classList.toggle('is-side', splitOn && pane.sideOn);
    });
    root.classList.toggle('is-split', splitOn);
    // 窗口按钮与操作栏跟着焦点面板走：分屏时它们属于正在操作的那一块
    root.classList.toggle('is-focus-b', splitOn && focusedPane === 'b');
    // 分屏不再收口按钮：全部窗口按钮（含文本选择 / 加宽）都保留在同一行
    const btn = root.querySelector('[data-act="split"]');
    if (btn) {
      btn.classList.toggle('is-on', splitOn);
      btn.setAttribute('aria-pressed', splitOn ? 'true' : 'false');
      btn.title = splitOn ? '退出分屏' : '左右分屏（并排看两篇）';
    }
    // 操作栏里的评论按钮在分屏时兼作该栏回复抽屉的开关
    ['a', 'b'].forEach((id) => {
      const rail = panes[id] && panes[id].railEl;
      const commentBtn = rail && rail.querySelector('[data-act="comment"]');
      if (!commentBtn) return;
      const open = !!panes[id].sideOn;
      commentBtn.title = splitOn ? (open ? '收起回复区' : '写回复 / 看回复') : '写回复';
    });
    // 两栏各有一份操作栏：目录按钮与回复按钮都按栏刷新
    paintTocButton(panes.a);
    paintTocButton(panes.b);
    applySplitWait();
  }

  /** 分屏时每栏的回复区都是抽屉：单独开关某一栏的 */
  function setSideOpen(on, pane) {
    if (!root) return;
    const p = pane || activePane();
    if (!p || !p.el) return;
    p.sideOn = !!on && splitOn;
    paintPaneFocus();
    if (p.sideOn) {
      if (p === activePane()) {
        paintReplyTarget();
        paintCommentsFoot(p);
      }
      placeComposer();
    }
  }

  /**
   * 把某一栏的排序、筛选、计数、回复列表画进它自己的侧栏。
   * 每栏一份 DOM，所以两栏可以同时开着各自的回复抽屉，互不干扰。
   */
  function applySide(pane) {
    if (!root || !pane || !pane.sideEl) return;
    const state = pane.view;
    const topic = state && state.topic;
    paintSorts(pane);
    if (pane.countEl) pane.countEl.textContent = topic ? fmtCount(topic.replyCount) : '…';
    if (pane.filterEl) pane.filterEl.value = (state && state.keyword) || '';
    if (pane.innerEl) {
      if (topic && state.posts) {
        pane.el.classList.add('is-side-loaded');
        pane.el.classList.remove('is-side-error');
        renderComments(topic, state.posts, buildMentionMap(topic, state.posts), pane);
      } else {
        pane.innerEl.innerHTML = '';
        pane.el.classList.remove('is-side-loaded', 'is-side-error');
      }
    }
    if (topic) setOpenLinks(topic.id, pane);
  }

  /** 点哪一栏，操作栏 / 回复框 / 两侧箭头就跟着哪一栏 */
  function focusPane(id) {
    if (!splitOn || !panes[id] || focusedPane === id) return;
    // 左栏还空着（等第二个页面）：这一阶段不让空栏抢走焦点与操作栏
    if (isSplitWaiting()) return;
    closeRailMenu();
    if (composerFull) toggleComposerFull(false, true);
    const prev = activePane();
    if (prev && composerEditor) prev.draft = composerMarkdown();
    commitActivePane();
    focusedPane = id;
    bindActivePane();
    placeComposer();
    paintPaneFocus();
    restorePaneDraft();
    paintReplyTarget();
    paintTopBtn();
    // 空栏（还没装帖）没有作者与计数可画，先清空操作栏，别留着另一栏的
    if (view && view.topic) paintRail();
    else resetRail();
    paintNav();
  }

  /** 另一栏当前可用的帖子列表：空栏时借用焦点栏的栏目顺序，箭头能直接装上一篇 */
  function paneFeedIds() {
    if (current && current.id) return currentFeedIds();
    const other = panes[focusedPane === 'a' ? 'b' : 'a'];
    return (other && other.current && other.current.list) ? other.current.list.slice() : [];
  }

  /** 给第二栏装帖：id 为空时保留空态，等用户用箭头 / 坞挑一篇 */
  function setupPaneB(id) {
    const pane = panes.b;
    if (!pane.el) return;
    if (pane.current && pane.current.controller) {
      try { pane.current.controller.abort(); } catch (e) { /* noop */ }
    }
    teardownMedia(pane.el);
    if (pane.contentEl) pane.contentEl.innerHTML = '';
    pane.el.classList.remove('is-loaded', 'is-pane-error', 'is-side-loaded', 'is-side-error');
    if (pane.innerEl) pane.innerEl.innerHTML = '';
    pane.sideOn = false;
    resetToc(pane);
    pane.draft = '';
    const empty = pane.el.querySelector('[data-role="pane-empty"]');
    if (empty) empty.hidden = !!id;

    const base = current || {};
    pane.view = makeView();
    pane.current = {
      id: id || null,
      link: id ? findFeedLink(id) : null,
      scope: base.scope || null,
      list: base.list ? base.list.slice() : [],
      controller: null,
      pushed: false
    };
    try { pane.current.controller = new AbortController(); } catch (e) { pane.current.controller = null; }
    if (id) {
      applySplitWait();   // 第二篇就位：撤掉等待态的透明外壳，遮罩与滚动锁恢复
      loadTopic(id, 'b');
    }
  }

  /** 第二步的展开：左栏从被点中的那张卡片位置长成完整面板 */
  function growPaneFrom(pane, rect) {
    if (!pane || !pane.el || !rect || !rect.width || !rect.height) return;
    if (reducedMotion() || !pane.el.animate) return;
    const box = pane.el.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const sx = Math.max(0.06, Math.min(1, rect.width / box.width));
    const sy = Math.max(0.06, Math.min(1, rect.height / box.height));
    const dx = (rect.left + rect.width / 2) - (box.left + box.width / 2);
    const dy = (rect.top + rect.height / 2) - (box.top + box.height / 2);
    const dur = Math.round(360 / (animSpeed > 0 ? animSpeed : 1));
    // 用 Web Animations 而不是内联 transition：不会盖掉这一栏的宽度过渡
    const anim = pane.el.animate([
      { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(' + sx + ', ' + sy + ')', opacity: 0.4 },
      { transform: 'none', opacity: 1 }
    ], { duration: dur, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    anim.onfinish = () => {
      try { anim.cancel(); } catch (e) { /* noop */ }
    };
  }

  /**
   * 把某一篇装进还空着的左栏（分屏第二步）。
   * 返回 true 表示这一下已经消化掉了，不该再开新浮层。
   * rect 可选：卡片 / 坞缩略图的位置，左栏从那里长出来。
   */
  function fillSplitPane(topicId, link, rect) {
    if (!root || !splitOn || !panes.b.el || !panes.b.current || panes.b.current.id) return false;
    const id = String(topicId || '');
    if (!id) return false;
    let from = rect || null;
    let originEl = null;
    if (!from && link && link.isConnected) {
      const card = link.closest('article') || link;
      originEl = card;
      from = card.getBoundingClientRect();
    }
    // 记住左栏从哪张卡片长出来的：关左栏时原路缩回那张卡片
    panes.b.originEl = originEl;
    panes.b.originRect = from;
    setupPaneB(id);
    // setupPaneB 会按信息流里的卡片反查链接；点击带来的那个更准，优先用它
    if (link && panes.b.current) panes.b.current.link = link;
    paintPaneFocus();
    scheduleNavOffset();
    growPaneFrom(panes.b, from);
    return true;
  }

  /**
   * 分屏第一步：当前这篇整体滑到右侧半区，左侧留一张虚线占位卡等第二个页面。
   * 这一阶段撤掉压暗 / 模糊 / 滚动锁，背后的信息流可以直接滚动、直接点选。
   */
  function enterSplit() {
    if (!root || !panes.b.el) return;
    if (window.innerWidth < 900) {
      toast('窗口太窄，分屏放不下两篇，先加宽或全屏再试', 'err');
      return;
    }
    splitOn = true;
    panes.a.sideOn = false;
    panes.b.sideOn = false;
    panes.b.el.hidden = false;
    void panes.b.el.offsetWidth;   // 先以 0 宽落位，加类后才有 0 → 半宽的过渡
    setupPaneB(null);              // 不预载：左栏先空着，等用户挑第二篇
    paintPaneFocus();
    scheduleNavOffset();
    schedulePaneLayout();
    toast('点信息流卡片、帖子坞卡片或两侧箭头，把第二篇放到左边');
  }

  function exitSplit() {
    if (!root) return;
    const pane = panes.b;
    splitOn = false;
    // 焦点收回右栏，回复框 / 操作栏跟着回去；左栏随即缩回 0 宽
    const moved = focusedPane !== 'a';
    focusedPane = 'a';
    bindActivePane();
    placeComposer();
    panes.a.sideOn = false;
    panes.b.sideOn = false;
    paintPaneFocus();
    if (moved) { applySide(panes.a); restorePaneDraft(); }
    paintRail();
    paintNav();
    scheduleNavOffset();
    schedulePaneLayout();

    // 左栏的内容与节点等宽度收完再清：收起过程里不会先白一下
    const reset = () => {
      if (splitOn) return;          // 收拢期间又开回来了：留给新的一次分屏
      if (pane.current && pane.current.controller) {
        try { pane.current.controller.abort(); } catch (e) { /* noop */ }
      }
      teardownMedia(pane.el);
      if (pane.contentEl) pane.contentEl.innerHTML = '';
      if (pane.innerEl) pane.innerEl.innerHTML = '';
      resetToc(pane);
      if (pane.el) {
        pane.el.hidden = true;
        pane.el.classList.remove('is-loaded', 'is-focus', 'is-pane-error',
          'is-side', 'is-side-loaded', 'is-side-error');
      }
      const empty = pane.el && pane.el.querySelector('[data-role="pane-empty"]');
      if (empty) empty.hidden = true;
      pane.current = null;
      pane.view = null;
      pane.draft = '';
      pane.sideOn = false;
      pane.originEl = null;
      pane.originRect = null;
    };
    if (reducedMotion()) reset();
    else setTimeout(reset, Math.round(360 / (animSpeed > 0 ? animSpeed : 1)));
  }

  /**
   * 收起左栏：沿用浮层拖拽关闭的手感——从当前拖拽位置继续上滑、轻微缩小并淡出，
   * 宽度同时收回；transition 以元素当前的计算值为起点，所以不会跳回原位再走。
   */
  function dismissLeftPane() {
    const el = panes.b && panes.b.el;
    if (!root) return;
    if (!el || reducedMotion()) {
      exitSplit();
      return;
    }
    el.style.transition = 'transform calc(0.38s * var(--pco-dur)) cubic-bezier(0.3, 0.88, 0.26, 1), ' +
      'opacity calc(0.26s * var(--pco-dur)) ease';
    el.style.transform = 'translateY(-42%) scale(0.94)';
    el.style.opacity = '0';
    exitSplit();
    setTimeout(() => {
      if (!el) return;
      el.style.transition = '';
      el.style.transform = '';
      el.style.opacity = '';
    }, 440);
  }

  function toggleSplit() {
    if (!root || closing) return;
    if (splitOn) exitSplit();
    else enterSplit();
  }

  /** 两侧切换按钮贴住浮层边缘；窗口太宽或全屏时退到视口内侧 */
  function paintNavOffset() {
    if (!root || !stage) return;
    // 38px 按钮 + 14px 间距
    const outside = Math.round((window.innerWidth - stage.offsetWidth) / 2) - 52;
    const left = Math.max(10, outside);
    root.style.setProperty('--pco-nav-left', left + 'px');
    root.style.setProperty('--pco-nav-right', left + 'px');
    syncPaneLayout();
  }

  /**
   * 每栏宽度的自适应：栏够宽时目录 / 回复区改回「并排占宽」，
   * 栏窄（分屏常见）时退回覆盖式抽屉，正文不被挤成一条。
   */
  function syncPaneLayout() {
    if (!root) return;
    ['a', 'b'].forEach((id) => {
      const pane = panes[id];
      if (!pane || !pane.el) return;
      const w = pane.el.clientWidth;
      pane.el.classList.toggle('is-roomy', w >= 600);
      pane.el.classList.toggle('is-roomy-side', w >= 600);
    });
  }

  /** 分屏 / 收回时栏宽有 0.3s 过渡：等宽度落定再重新量一次，避免按旧宽度打标 */
  let paneLayoutTimer = 0;
  function schedulePaneLayout() {
    clearTimeout(paneLayoutTimer);
    paneLayoutTimer = setTimeout(syncPaneLayout, 360);
  }

  /** 尺寸变化有 0.3s 过渡，过渡结束后再校一次按钮位置 */
  function scheduleNavOffset() {
    paintNavOffset();
    setTimeout(paintNavOffset, 360);
  }

  /** 某一栏的目录按钮永远反映这一栏的目录状态 */
  function paintTocButton(pane) {
    if (!root) return;
    const p = pane || activePane();
    if (!p) return;
    const btn = p.railEl && p.railEl.querySelector('[data-act="toc"]');
    if (!btn) return;
    const open = !!(p.el && p.el.classList.contains('is-toc'));
    btn.hidden = !(p.tocHeads && p.tocHeads.length > 1);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('is-on', open);
    if (p.el) btn.setAttribute('aria-controls', 'pco-toc-' + p.id);
    // 整层也记一份「左栏目录是否展开」：全屏时两侧按钮的让位规则读它
    root.classList.toggle('is-toc', !!(panes.a.el && panes.a.el.classList.contains('is-toc')));
  }

  /**
   * 恢复目录状态时直接落位：抑制宽度过渡，避免浮层开启动画期间
   * 目录再从 0 → 288px 展开一次，视觉上像重复播放了展开动画。
   */
  function setTocInstant(pane, open) {
    if (!root || !pane || !pane.el) return;
    root.classList.add('pco-toc-instant');
    pane.el.classList.toggle('is-toc', open);
    pane.tocOn = open;
    paintTocButton(pane);
    void root.offsetWidth;   // 先按终值完成布局，移除抑制类后不会再补播过渡
    requestAnimationFrame(() => {
      if (root) root.classList.remove('pco-toc-instant');
    });
  }

  /**
   * 恢复「上次是展开的」目录。
   * 浮层刚打开时（tocOpenAnim）走正常类切换，让侧栏从 0 过渡到 288px；
   * 之后换帖只做瞬时落位，避免一次切换里收起、展开连播两段动画。
   */
  function restoreTocOpen(pane) {
    if (!root || !pane || !pane.el) return;
    if (!tocOpenAnim) {
      setTocInstant(pane, true);
      return;
    }
    tocOpenAnim = false;     // 只认第一次恢复；之后的换帖一律瞬时
    root.classList.remove('pco-toc-instant');
    pane.el.classList.add('is-toc');
    pane.tocOn = true;
    paintTocButton(pane);
  }

  /**
   * 切帖 / 重新渲染前先把这一栏的目录「归零」：清空条目、收起侧栏、隐藏入口。
   * 收起必须瞬时完成：从有目录的帖子切到没目录的帖子时，不能让竖栏边收边被看到；
   * 是否重新展开由 buildToc 落定后决定。
   */
  function resetToc(pane) {
    if (!root || !pane || !pane.el) return;
    pane.tocHeads = [];
    pane.tocActiveIdx = -1;
    root.classList.add('pco-toc-instant');
    pane.el.classList.remove('is-toc');
    void root.offsetWidth;   // 先按 0 宽完成布局，再放开过渡，不会补播收起动画
    root.classList.remove('pco-toc-instant');
    if (pane.tocListEl) pane.tocListEl.innerHTML = '';
    paintTocButton(pane);
  }

  /** 从某一栏的正文里抽取标题生成它自己的目录；标题不足两个时隐藏入口 */
  function buildToc(pane) {
    const p = pane || activePane();
    if (!root || !p || !p.contentEl || !p.tocListEl) return;
    const body = p.contentEl.querySelector('.pco-post-body');
    const list = p.tocListEl;
    if (!body || !list) return;
    p.tocHeads = [];
    p.tocActiveIdx = -1;

    // 与站点一致：帖子标题本身作为目录的第一项
    const title = p.contentEl.querySelector('.pco-title');
    const heads = (title ? [title] : []).concat(
      Array.prototype.slice
        .call(body.querySelectorAll('h1, h2, h3, h4, h5, h6'))
        .filter((h) => (h.textContent || '').trim() && !h.classList.contains('pco-empty'))
    );
    if (heads.length < 2) {
      // 没有可用大纲：入口与侧栏都不能出现在任何一帧里
      resetToc(p);
      return;
    }

    // 以最浅的标题层级作为缩进基准，避免正文从 h2 开始时整体右移
    const base = Math.min.apply(null, heads.map((h) => Number(h.tagName.charAt(1))));
    list.innerHTML = heads.map((h, i) => {
      if (!h.id) h.id = 'pco-head-' + p.id + '-' + i;
      const lvl = Math.max(0, Number(h.tagName.charAt(1)) - base);
      return '<button type="button" class="pco-toc-item" data-act="toc-jump" ' +
        'data-idx="' + i + '" style="--lvl:' + lvl + '">' +
        esc((h.textContent || '').trim()) + '</button>';
    }).join('');

    p.tocHeads = heads;
    // 沿用这一栏上次的展开状态：浮层刚打开时播放展开过渡，换帖时直接落位
    if (p.tocOn) restoreTocOpen(p);
    paintTocButton(p);
    paintTocFlow(p);
    paintTocActive(p);
    // 目录建好后才知道章节数：用于「这篇有点长」气泡的触发条件
    if (p === activePane()) {
      guideNotify('topic-rendered', {
        headingCount: p.tocHeads.length,
        hasToc: p.tocHeads.length > 1,
        tocOpen: p.el.classList.contains('is-toc')
      });
    }
  }

  function toggleToc() {
    if (!root) return;
    const pane = activePane();
    const btn = pane && pane.railEl && pane.railEl.querySelector('[data-act="toc"]');
    if (!pane || !pane.el || !btn) return;
    const open = !pane.el.classList.contains('is-toc');
    pane.el.classList.toggle('is-toc', open);
    pane.tocOn = open;
    paintTocButton(pane);
    tocOn = open;          // 记住偏好：下次打开浮层 / 新开的栏沿用
    saveTocPref();
    if (open) paintTocActive(pane);
  }

  /** 记住目录展开状态：换帖、刷新页面、下次打开浮层都沿用 */
  function saveTocPref() {
    try { chrome.storage.local.set({ [TOC_KEY]: tocOn }); } catch (e) { /* 扩展上下文失效时忽略 */ }
  }

  function loadTocPref() {
    try {
      chrome.storage.local.get(TOC_KEY, (raw) => {
        if (chrome.runtime.lastError) return;
        tocOn = !!(raw && raw[TOC_KEY]);
        // 目录已经建好（例如命中缓存秒开）时立即补上展开状态
        const pane = activePane();
        if (!tocOn || !root || !pane || !pane.tocHeads.length) return;
        pane.tocOn = true;
        restoreTocOpen(pane);
        paintTocActive(pane);
      });
    } catch (e) { /* 扩展上下文失效时保持收起 */ }
  }

  /** 目录项跳转：按标题相对滚动容器的位置换算，不受外层定位影响 */
  function jumpToHeading(idx, pane) {
    const p = pane || activePane();
    const head = p && p.tocHeads[idx];
    const scroll = (p && p.scrollEl) || paneScroll();
    if (!head || !scroll) return;
    const top = scroll.scrollTop +
      (head.getBoundingClientRect().top - scroll.getBoundingClientRect().top) - 14;
    scroll.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }

  /**
   * 目录折线：整列画成一条 SVG 路径。
   * 竖线 x 随层级内缩（12 / 28 / 44…），层级切换处用一段平滑曲线滑过去，
   * 与站点「文章目录」的画法一致；彩色副本再用 clip 裁到当前条目。
   */
  function paintTocFlow(pane) {
    const p = pane || activePane();
    const list = p && p.tocListEl;
    if (!root || !list) return;
    const stale = list.querySelector('.pco-toc-flow');
    if (stale) stale.remove();
    const items = Array.prototype.slice.call(list.querySelectorAll('.pco-toc-item'));
    if (!items.length) return;

    const SVG = 'http://www.w3.org/2000/svg';
    const lvls = items.map((el) => Number(el.style.getPropertyValue('--lvl')) || 0);
    const tops = items.map((el) => el.offsetTop);
    const hts = items.map((el) => el.offsetHeight);
    const xOf = (lvl) => 12 + 16 * lvl;

    let d = 'M ' + xOf(lvls[0]) + ' 0';
    for (let i = 0; i < items.length; i += 1) {
      const x = xOf(lvls[i]);
      const bot = tops[i] + hts[i];
      const nextLvl = i + 1 < items.length ? lvls[i + 1] : null;
      const changed = nextLvl !== null && nextLvl !== lvls[i];
      // 层级变化时竖线提前 11px 收住，剩下 22px 交给过渡曲线
      d += ' L ' + x + ' ' + (changed ? bot - 11 : bot);
      if (changed) {
        const nx = xOf(nextLvl);
        d += ' C ' + x + ' ' + bot + ', ' + nx + ' ' + bot + ', ' + nx + ' ' + (bot + 11);
      }
    }

    const w = list.clientWidth || 288;
    const h = Math.max(list.scrollHeight, tops[tops.length - 1] + hts[hts.length - 1]);

    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'pco-toc-flow');
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    svg.setAttribute('aria-hidden', 'true');

    const clip = document.createElementNS(SVG, 'clipPath');
    // clip 的 id 必须每栏唯一：两栏同时开目录时不能互相裁到对方的折线
    clip.setAttribute('id', 'pco-toc-clip-' + p.id);
    const rect = document.createElementNS(SVG, 'rect');
    rect.setAttribute('class', 'pco-toc-clip-rect');
    rect.setAttribute('x', '0');
    rect.setAttribute('width', String(w));
    rect.setAttribute('height', '0');
    clip.appendChild(rect);

    const base = document.createElementNS(SVG, 'path');
    base.setAttribute('class', 'pco-toc-flow-base');
    base.setAttribute('d', d);

    const active = document.createElementNS(SVG, 'path');
    active.setAttribute('class', 'pco-toc-flow-active');
    active.setAttribute('d', d);
    active.setAttribute('clip-path', 'url(#pco-toc-clip-' + p.id + ')');

    svg.appendChild(clip);
    svg.appendChild(base);
    svg.appendChild(active);
    list.appendChild(svg);
  }

  /**
   * 依据滚动位置高亮当前阅读到的标题，并把它保持在目录可视区域内。
   * 与站点一致：可见区内的标题整段高亮，裁剪窗用 CSS 过渡平滑滑动。
   */
  function paintTocActive(pane) {
    const p = pane || activePane();
    if (!root || !p || !p.tocHeads.length) return;
    const heads = p.tocHeads;
    const scroll = p.scrollEl;
    const list = p.tocListEl;
    if (!scroll || !list) return;

    const items = Array.prototype.slice.call(list.querySelectorAll('.pco-toc-item'));
    if (!items.length) return;

    const box = scroll.getBoundingClientRect();
    const line = box.top + 20;

    // 当前阅读位置：最后一个越过参考线的标题
    let active = 0;
    for (let i = 0; i < heads.length; i += 1) {
      const node = heads[i];
      if (node.isConnected && node.getBoundingClientRect().top <= line) active = i;
    }

    // 可见标题区间：首尾都在可视范围内时，整段折线一起高亮
    const visible = [];
    for (let i = 0; i < heads.length; i += 1) {
      const node = heads[i];
      if (!node.isConnected) continue;
      const top = node.getBoundingClientRect().top;
      const next = heads[i + 1];
      const bottom = next && next.isConnected ? next.getBoundingClientRect().top : box.bottom;
      if (top < box.bottom && Math.min(bottom, box.bottom) > line) visible.push(i);
    }
    const first = visible.length ? visible[0] : -1;
    const last = visible.length ? visible[visible.length - 1] : -1;
    const visibleSet = new Set(visible);

    let activeEl = null;
    items.forEach((el, i) => {
      el.classList.toggle('is-active', visibleSet.has(i));
      if (i === active) {
        el.setAttribute('aria-current', 'location');
        activeEl = el;
      } else {
        el.removeAttribute('aria-current');
      }
    });

    // 折线高亮：裁剪窗的 y / height 交给 CSS 过渡，切换标题时平滑滑动
    const clipRect = list.querySelector('.pco-toc-flow clipPath rect');
    if (clipRect) {
      if (first >= 0) {
        const start = items[first].offsetTop;
        const end = items[last].offsetTop + items[last].offsetHeight;
        clipRect.style.y = start + 'px';
        clipRect.style.height = Math.max(0, end - start) + 'px';
      } else {
        clipRect.style.height = '0px';
      }
    }
    const activePath = list.querySelector('.pco-toc-flow-active');
    if (activePath) activePath.style.opacity = first >= 0 ? '1' : '0';

    // 侧栏收起时不做滚动补偿，避免把隐藏列表滚乱
    if (!activeEl || !p.el.classList.contains('is-toc')) return;
    const listBox = list.getBoundingClientRect();
    if (!listBox.height) return;
    const item = activeEl.getBoundingClientRect();
    const out = item.top < listBox.top || item.bottom > listBox.bottom;
    if (!out) {
      p.tocActiveIdx = active;
      return;
    }
    if (active === p.tocActiveIdx || Date.now() < p.tocLock) return;

    // 与站点一致：目录自身平滑滚动到当前标题，而不是瞬间跳位
    p.tocActiveIdx = active;
    p.tocLock = Date.now() + 360;
    const target = list.scrollTop + item.top - listBox.top - (listBox.height - item.height) / 2;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    list.scrollTo({ top: target, behavior: reduce ? 'auto' : 'smooth' });
  }

  /** 正文滚动：只更新这一栏自己的目录高亮与返回顶部按钮 */
  function onPaneScroll(pane) {
    if (!pane) return;
    if (pane.tocFrame) return;
    pane.tocFrame = requestAnimationFrame(() => {
      pane.tocFrame = 0;
      paintTocActive(pane);
      paintTopBtn(pane);
    });
  }

  /** 返回顶部：正文滚过一段距离后才可点，避免按钮时有时无导致操作栏跳动 */
  function paintTopBtn(pane) {
    if (!root) return;
    const p = pane || activePane();
    const btn = p && p.railEl && p.railEl.querySelector('[data-act="top"]');
    const box = p && p.scrollEl;
    if (!btn || !box) return;
    btn.disabled = box.scrollTop < 240;
  }

  function scrollContentTop() {
    const box = paneScroll();
    if (!box) return;
    box.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  // ============================ 6.1 切换相邻帖子 ============================

  /** 某一栏可用的帖子顺序：本栏已有列表就用它，空栏借用另一栏 */
  function feedIdsForPane(pane) {
    const own = pane && pane.current && pane.current.list ? pane.current.list : null;
    if (own && own.length) return own.slice();
    return paneFeedIds();
  }

  /** 切帖箭头：每栏各一份，状态按该栏自己的帖子计算 */
  function paintNav() {
    if (!root) return;
    const keys = splitOn ? ['a', 'b'] : ['a'];
    keys.forEach((key) => {
      const pane = panes[key];
      if (!pane || !pane.railEl) return;
      const cur = pane === activePane() ? current : pane.current;
      const ids = feedIdsForPane(pane);
      const index = cur && cur.id ? ids.indexOf(cur.id) : -1;
      const prev = pane.railEl.querySelector('[data-act="prev"]');
      const next = pane.railEl.querySelector('[data-act="next"]');
      if (prev) {
        const on = index === -1 ? (splitOn && ids.length > 0) : index > 0;
        prev.disabled = !on;
        prev.title = on ? '上一个帖子（←）' : '已经是第一个帖子';
        prev.setAttribute('aria-label', prev.title);
      }
      if (next) {
        const on = index === -1 ? (splitOn && ids.length > 0) : index < ids.length - 1;
        next.disabled = !on;
        next.title = on ? '下一个帖子（→）' : '已经是最后一个帖子';
        next.setAttribute('aria-label', next.title);
      }
    });
  }

  function goNeighbor(step) {
    if (!root || !current || closing) return;
    const ids = paneFeedIds();
    const index = current.id ? ids.indexOf(current.id) : -1;
    // 空栏第一次装帖：正序从列表开头取，倒序从末尾取
    const target = index === -1
      ? (step > 0 ? ids[0] : ids[ids.length - 1])
      : ids[index + step];
    if (!target) return;
    // 分屏第一步：箭头挑中的这一篇装进左边，而不是替换右边正在看的那篇
    if (isSplitWaiting()) {
      fillSplitPane(target, findFeedLink(target));
      return;
    }
    switchPost(target, step > 0 ? 'next' : 'prev');
  }

  /** 切换帖子前清空某一栏的操作栏，避免短暂显示上一篇的作者与计数 */
  function resetRail(pane) {
    if (!root) return;
    const p = pane || activePane();
    const scope = (p && p.railEl) || null;
    closeRailMenu(p);
    closeCommentMenu();
    closeCommentDialog();
    closePops();
    if (scope) {
      const avatar = scope.querySelector('[data-role="rail-avatar"]');
      if (avatar) {
        avatar.innerHTML = '';
        avatar.setAttribute('href', '#');
      }
      scope.querySelectorAll('.pco-rail-btn.is-on').forEach((el) => el.classList.remove('is-on'));
      const like = scope.querySelector('[data-act="like"]');
      if (like) {
        like.setAttribute('aria-pressed', 'false');
        like.title = '点赞';
      }
      const bookmark = scope.querySelector('[data-act="bookmark"]');
      if (bookmark) {
        bookmark.setAttribute('aria-pressed', 'false');
        bookmark.title = '收藏';
      }
      const likeNum = scope.querySelector('[data-role="like-count"]');
      if (likeNum) likeNum.textContent = '—';
      const commentNum = scope.querySelector('[data-role="comment-count"]');
      if (commentNum) commentNum.textContent = '—';
    }
    const bottomWrap = p && p.likeEl;
    if (bottomWrap) {
      bottomWrap.hidden = true;
      const bottomBtn = bottomWrap.querySelector('[data-role="like-big"]');
      if (bottomBtn) {
        bottomBtn.classList.remove('is-on');
        bottomBtn.setAttribute('aria-pressed', 'false');
        bottomBtn.style.setProperty('--charge', '0');
      }
      const bottomNum = bottomWrap.querySelector('[data-role="like-bottom-count"]');
      if (bottomNum) bottomNum.textContent = '—';
    }
  }

  /** 清空正文与回复，露出骨架，等新帖数据填充 */
  function resetPanel() {
    if (!root) return;
    closeLightbox();
    // 切帖前停掉已注入的媒体，避免上一篇的视频在后台继续播放（分屏时只停焦点栏）
    const pane = activePane();
    teardownMedia((pane && pane.el) || root);
    root.classList.remove('is-error');
    if (pane && pane.el) pane.el.classList.remove('is-side-loaded', 'is-side-error', 'is-loaded');
    if (countEl) countEl.textContent = '…';
    if (contentEl) contentEl.innerHTML = '';
    const inner = (pane && pane.innerEl) || null;
    if (inner) {
      inner.innerHTML = '';
      // 换帖时恢复入场动画（只在每个帖子的首屏播一次）
      inner.classList.remove('pco-quiet');
    }
    const out = aiOut();
    if (out) {
      out.hidden = true;
      out.innerHTML = '';
    }
    const aiPop = root.querySelector('[data-role="ai-pop"]');
    if (aiPop) aiPop.classList.remove('is-summary');
    // 换帖时目录清空，等新正文渲染完再重建（侧栏展开状态保留）
    if (pane) {
      pane.tocHeads = [];
      pane.tocActiveIdx = -1;
      if (pane.tocListEl) pane.tocListEl.innerHTML = '';
    }
    const tocBtn = pane && pane.railEl && pane.railEl.querySelector('[data-act="toc"]');
    if (tocBtn) tocBtn.hidden = true;
    // AI 结果属于上一篇帖子，换帖时清空，避免误用
    aiPanelText = '';
    aiPanelBusy = false;
    paintAiPanel(false);
    setAiPanelStatus('使用设置里的模型与密钥生成');
  }

  /** 命中缓存时给正文与回复加一段同向轻滑，外层浮层本身不重播动画 */
  function animateSwap(dir) {
    if (!root || !contentEl || reducedMotion()) return;
    const pane = activePane();
    const inner = pane && pane.innerEl;
    [contentEl, inner].forEach((el) => {
      if (!el) return;
      el.classList.remove('pco-anim-next', 'pco-anim-prev');
      void el.offsetWidth;
      el.classList.add(dir === 'prev' ? 'pco-anim-prev' : 'pco-anim-next');
    });
  }

  function switchPost(topicId, dir, opts) {
    if (!root || !current || closing || !topicId || topicId === current.id) return;
    // 切换到别的帖子时先退出全屏回复，避免把草稿带到新帖子里
    if (composerFull) toggleComposerFull(false, true);
    insertPoint = null;

    current.id = topicId;
    const cardLink = findFeedLink(topicId);
    current.link = cardLink || null;
    if (cardLink) restoreFocus = cardLink;

    // 换帖只改焦点栏的链接，另一栏的「打开原帖」不能被带走
    setOpenLinks(topicId, activePane());
    // 切换帖子后，跟随的对象换成新帖子的卡片
    adoptOriginCard(topicId, true);
    try {
      if (current.pushed) history.replaceState({ pco: true, id: topicId }, '', location.href);
    } catch (e) { /* noop */ }

    if (view) {
      view.topic = null;
      view.posts = null;
      view.sort = 'hot';
      view.keyword = '';
      view.liked = false;
      view.likeCount = 0;
      view.bookmarkId = null;
      view.likeBusy = false;
      view.bookmarkBusy = false;
      view.commentBusy = false;
      view.showAll = true;
      view.allLoaded = false;
      view.partial = false;
      view.loadingAll = false;
      view.allFailed = false;
      view.pendingLocate = null;
      if (view.commentLikeBusy) view.commentLikeBusy.clear();
    }
    paintSorts();

    const filter = activePane() && activePane().filterEl;
    if (filter) filter.value = '';
    const composer = root.querySelector('[data-role="composer"]');
    if (composer) {
      if (composerEditor) composerEditor.clear();
      else composer.innerHTML = '';
      growComposer(composer);
    }
    if (view) view.replyTo = null;
    paintReplyTarget();
    abortAi();

    resetRail();
    resetPanel();
    // 从坞切换时窗口整体收缩/展开，内容不再单独滑动
    if (!opts || opts.swap !== false) animateSwap(dir);

    const scroll = paneScroll();
    if (scroll) scroll.scrollTop = 0;
    const comments = activePane() && activePane().commentsEl;
    if (comments) comments.scrollTop = 0;

    const cached = cache.get(topicId);
    if (cached && Date.now() - cached.at < CACHE_TTL) {
      applyTopic(cached.topic);
      loadComments(topicId, 'hot');
    } else {
      loadTopic(topicId);
    }

    paintNav();
    prefetchNeighbors();
    // 换帖只动焦点栏：把新的 current / view 写回它的 pane
    commitActivePane();
    paintPaneFocus();
  }

  // ============================ 6.2 操作栏与提示 ============================

  /** 某一栏的操作栏（默认焦点栏）：作者、点赞、回复数、收藏与正文底部的大点赞 */
  function paintRail(pane) {
    const p = pane || activePane();
    const state = p && p.view;
    if (!root || !p || !state || !state.topic) return;
    const scope = p.railEl;
    if (!scope) return;
    const topic = state.topic;
    const author = topic.author || {};

    const avatar = scope.querySelector('[data-role="rail-avatar"]');
    if (avatar) {
      avatar.innerHTML = avatarHtml(author, 'pco-rail-avatar-img');
      avatar.setAttribute('href', '/profile/' + encodeURIComponent(author.id || ''));
    }

    const likeBtn = scope.querySelector('[data-act="like"]');
    if (likeBtn) {
      likeBtn.classList.toggle('is-on', state.liked);
      likeBtn.setAttribute('aria-pressed', state.liked ? 'true' : 'false');
      likeBtn.title = state.liked ? '取消点赞' : '点赞';
    }

    const likeNum = scope.querySelector('[data-role="like-count"]');
    if (likeNum) likeNum.textContent = fmtCount(state.likeCount);

    // 正文底部的点赞按钮（长按蓄力）：跟着这一栏
    const bottomWrap = p.likeEl;
    if (bottomWrap) {
      bottomWrap.hidden = false;
      const bottomBtn = bottomWrap.querySelector('[data-role="like-big"]');
      if (bottomBtn) {
        bottomBtn.classList.toggle('is-on', state.liked);
        bottomBtn.setAttribute('aria-pressed', state.liked ? 'true' : 'false');
      }
      const bottomNum = bottomWrap.querySelector('[data-role="like-bottom-count"]');
      if (bottomNum) bottomNum.textContent = fmtCount(state.likeCount);
    }

    const commentNum = scope.querySelector('[data-role="comment-count"]');
    if (commentNum) commentNum.textContent = fmtCount(topic.replyCount);

    const bookmarkBtn = scope.querySelector('[data-act="bookmark"]');
    if (bookmarkBtn) {
      const on = state.bookmarkId != null;
      bookmarkBtn.classList.toggle('is-on', on);
      bookmarkBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      bookmarkBtn.title = on ? '取消收藏' : '收藏';
    }
  }

  function paintSorts(pane) {
    const list = pane ? [pane] : [panes.a, panes.b];
    list.forEach((p) => {
      if (!p || !p.sideEl || !p.view) return;
      p.sideEl.querySelectorAll('[data-act="sort"]').forEach((btn) => {
        const on = btn.getAttribute('data-sort') === p.view.sort;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    });
  }

  function toast(message, type) {
    if (!root) {
      // 原生帖子页没有浮层根节点：用独立容器承载同一套提示样式
      let host = document.getElementById('pco-toast-root');
      if (!host) {
        host = document.createElement('div');
        host.id = 'pco-toast-root';
        document.body.appendChild(host);
      }
      let box = host.querySelector('.pco-toast');
      if (!box) {
        box = document.createElement('div');
        box.className = 'pco-toast';
        host.appendChild(box);
      }
      box.textContent = message;
      box.className = 'pco-toast pco-toast--' + (type || 'ok') + ' is-show';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastTimer = null;
        if (box) box.classList.remove('is-show');
      }, 2400);
      return;
    }
    let el = root.querySelector('.pco-toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'pco-toast';
      root.appendChild(el);
    }
    el.textContent = message;
    el.className = 'pco-toast pco-toast--' + (type || 'ok') + ' is-show';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (el) el.classList.remove('is-show');
    }, 2400);
  }

  /** 浮层里的写操作：点赞（点赞对象是主题首帖） */
  async function toggleLike() {
    if (!view || !view.topic || view.likeBusy) return;
    const first = view.topic.firstPost || {};
    if (!first.id) {
      toast('暂时拿不到点赞目标，请打开原帖操作', 'err');
      return;
    }

    const next = !view.liked;
    view.likeBusy = true;
    try {
      await apiSend('/posts/' + encodeURIComponent(first.id) + '/like', next ? 'PUT' : 'DELETE');
      view.liked = next;
      view.likeCount = Math.max(0, view.likeCount + (next ? 1 : -1));
      // 同步缓存里的点赞状态，避免 5 分钟内重开浮层显示旧状态
      first.likeCount = view.likeCount;
      first.viewerState = first.viewerState || {};
      first.viewerState.liked = next;
      paintRail();
    } catch (err) {
      toast(err.status === 401 ? '请先登录后再点赞' : '点赞失败：' + err.message, 'err');
    } finally {
      if (view) view.likeBusy = false;
    }
  }

  // 正文底部长按点赞：按住蓄力，松手按力度喷出不同规模的彩带
  const LIKE_CHARGE_MS = 900;
  const LIKE_HOLD_MS = 260;

  function bindLikeBottom(pane) {
    if (!root) return;
    const target = pane || activePane();
    const wrap = (target && target.likeEl) || root.querySelector('[data-role="like-bottom"]');
    const btn = wrap && wrap.querySelector('[data-role="like-big"]');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';

    let startedAt = 0;
    let rafId = 0;

    const setCharge = (v) => {
      btn.style.setProperty('--charge', v.toFixed(3));
    };
    const resetCharge = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      btn.classList.remove('is-charging');
      setCharge(0);
    };
    const tick = () => {
      const p = Math.min(1, (performance.now() - startedAt) / LIKE_CHARGE_MS);
      setCharge(p);
      rafId = p < 1 ? requestAnimationFrame(tick) : 0;
    };

    btn.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (!view || !view.topic) return;
      ev.preventDefault();
      ev.stopPropagation();
      try { btn.setPointerCapture(ev.pointerId); } catch (_) {}
      startedAt = performance.now();
      btn.classList.add('is-charging');
      btn.classList.remove('is-burst');
      tick();
    });

    const finish = (cancelled) => {
      if (!startedAt) return;
      const held = performance.now() - startedAt;
      startedAt = 0;
      resetCharge();
      if (cancelled) return;
      if (held < LIKE_HOLD_MS) {
        toggleLike();
        return;
      }
      const level = held >= LIKE_CHARGE_MS ? 3 : held >= 620 ? 2 : 1;
      chargedLike(btn, level);
    };

    btn.addEventListener('pointerup', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    });
    btn.addEventListener('pointercancel', (ev) => {
      ev.stopPropagation();
      finish(true);
    });
    btn.addEventListener('contextmenu', (ev) => ev.preventDefault());
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      // 键盘触发（detail 为 0）没有指针事件，直接按普通点赞处理
      if (ev.detail === 0) toggleLike();
    });
  }

  /** 长按释放：确保点赞，并按蓄力等级播放彩带 */
  async function chargedLike(btn, level) {
    btn.style.setProperty('--pco-burst-scale', String(1.08 + level * 0.05));
    btn.classList.remove('is-burst');
    void btn.offsetWidth;
    btn.classList.add('is-burst');
    setTimeout(() => btn.classList.remove('is-burst'), 520);
    if (view && !view.liked) await toggleLike();
    if (!view || !view.liked) return;
    spawnConfetti(btn, level);
  }

  /** 彩带粒子：等级越高，数量、速度和扩散范围越大 */
  function spawnConfetti(anchor, level) {
    if (reducedMotion()) return;
    const rect = anchor.getBoundingClientRect();
    const theme = getComputedStyle(root || document.documentElement);
    const primary = (theme.getPropertyValue('--pco-primary') || '').trim() || '#e5484d';
    const palette = level >= 3
      ? [primary, '#ffd166', '#4cc9f0', '#80ed99', '#ff8fab', '#c77dff']
      : [primary, '#ffd166', '#4cc9f0', '#80ed99'];
    const count = [0, 18, 30, 46][level] || 18;
    const force = [0, 0.9, 1.15, 1.45][level] || 1;
    const ribbonRatio = level >= 2 ? 0.62 : 0.35;

    const canvas = document.createElement('canvas');
    canvas.className = 'pco-confetti';
    document.body.appendChild(canvas);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const parts = [];
    for (let i = 0; i < count; i++) {
      const angle = (-150 + Math.random() * 120) * Math.PI / 180;
      const speed = (6 + Math.random() * 9) * force;
      const ribbon = Math.random() < ribbonRatio;
      parts.push({
        x: cx,
        y: cy,
        vx: Math.cos(angle) * speed + (Math.random() - 0.5) * 2,
        vy: Math.sin(angle) * speed,
        g: 0.24 + Math.random() * 0.14,
        w: ribbon ? 3 + Math.random() * 3 : 3 + Math.random() * 4,
        h: ribbon ? 7 + Math.random() * 7 : 3 + Math.random() * 4,
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 0.4,
        color: palette[(Math.random() * palette.length) | 0],
        shape: ribbon ? 'rect' : (Math.random() < 0.5 ? 'circle' : 'square'),
        ttl: 58 + Math.floor(Math.random() * 34),
        life: 0
      });
    }

    const draw = () => {
      ctx.clearRect(0, 0, w, h);
      let alive = false;
      for (const p of parts) {
        p.life += 1;
        if (p.life > p.ttl) continue;
        p.vy += p.g;
        p.vx *= 0.992;
        p.vy *= 0.994;
        p.x += p.vx;
        p.y += p.vy;
        p.rot += p.vr;
        const fade = p.life > p.ttl * 0.72
          ? 1 - (p.life - p.ttl * 0.72) / (p.ttl * 0.28)
          : 1;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, fade));
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.shape === 'circle') {
          ctx.beginPath();
          ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.shape === 'square') {
          ctx.fillRect(-p.w / 2, -p.w / 2, p.w, p.w);
        } else {
          ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        }
        ctx.restore();
        alive = true;
      }
      if (alive) requestAnimationFrame(draw);
      else canvas.remove();
    };
    requestAnimationFrame(draw);
  }

  /** 收藏 / 取消收藏（接口：POST /bookmarks，DELETE /bookmarks/{id}） */  async function toggleBookmark() {
    if (!view || !view.topic || view.bookmarkBusy) return;
    const topic = view.topic;
    view.bookmarkBusy = true;
    try {
      if (view.bookmarkId) {
        await apiSend('/bookmarks/' + encodeURIComponent(view.bookmarkId), 'DELETE');
        view.bookmarkId = null;
        toast('已取消收藏');
      } else {
        const res = await apiSend('/bookmarks', 'POST', {
          bookmarkableType: 'TOPIC',
          bookmarkableId: topic.id
        });
        view.bookmarkId = (res && (res.bookmarkId || (res.bookmark && res.bookmark.id))) || null;
        toast('已收藏');
      }
      topic.viewerState = topic.viewerState || {};
      topic.viewerState.bookmarkId = view.bookmarkId;
      paintRail();
    } catch (err) {
      toast(err.status === 401 ? '请先登录后再收藏' : '收藏失败：' + err.message, 'err');
    } finally {
      if (view) view.bookmarkBusy = false;
    }
  }

  function topicUrl(topicId) {
    let id = topicId || (view && view.topic ? view.topic.id : '');
    if (!id) {
      // 原生帖子页没有 view，退回当前地址里的帖子 id
      const m = location.pathname.match(/^\/forum\/post\/([^/?#]+)/);
      if (m) id = m[1];
    }
    return location.origin + '/forum/post/' + encodeURIComponent(id || '');
  }

  async function sharePost() {
    const url = topicUrl();
    try {
      await navigator.clipboard.writeText(url);
      toast('链接已复制到剪贴板');
    } catch (err) {
      // 剪贴板接口被拒时退化为临时 textarea
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      toast(ok ? '链接已复制到剪贴板' : '复制失败，请手动复制', ok ? 'ok' : 'err');
    }
  }

  // ============================ 6.2.1 导出与分享 ============================

  /** 纯文本复制：优先剪贴板接口，被拒时退回临时 textarea */
  async function copyPlainText(text) {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) { /* 降级到 execCommand */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      return ok;
    } catch (e3) {
      return false;
    }
  }

  /** 下载文件名：去掉非法字符并截断，标题为空时用帖子 id 兜底 */
  function safeFileName(name) {
    const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
    const id = view && view.topic ? view.topic.id : '';
    return (s || ('post-' + (id || Date.now()))).slice(0, 60);
  }

  /** 日期格式化为 YYYY-MM-DD；无效值返回空串 */
  function formatDate(v) {
    if (!v) return '';
    const d = new Date(v);
    if (isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /**
   * 站点正文 HTML → Markdown。
   * 用 DOM 递归而不是大正则，保证嵌套列表、表格、代码块与公式结构正确；
   * 公式直接取 KaTeX 的 annotation 原始 LaTeX，避免把渲染用的多层 span 写成乱码。
   */
  function htmlToMarkdown(html) {
    const box = document.createElement('div');
    box.innerHTML = html || '';

    /** 行内元素拼成一行 Markdown */
    function inline(node) {
      if (node.nodeType === 3) return (node.nodeValue || '').replace(/\s+/g, ' ');
      if (node.nodeType !== 1) return '';
      const el = node;
      const tag = el.tagName.toLowerCase();
      // 公式：取 KaTeX 的 LaTeX 注解；没有注解时按普通内容降级
      if (el.classList && el.classList.contains('katex')) {
        const tex = el.querySelector('annotation[encoding="application/x-tex"]');
        if (tex) {
          const src = (tex.textContent || '').trim();
          return el.closest('.katex-display') ? '$$' + src + '$$' : '$' + src + '$';
        }
      }
      if (tag === 'br') return '\n';
      if (tag === 'img') {
        const src = absUrl(el.getAttribute('src') || el.getAttribute('data-src'));
        if (!src) return (el.getAttribute('alt') || '').trim();
        return '![' + (el.getAttribute('alt') || '') + '](' + src + ')';
      }
      if (tag === 'code') {
        return '`' + (el.textContent || '').replace(/`/g, '\\`') + '`';
      }
      const inner = Array.from(el.childNodes).map(inline).join('');
      if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : '';
      if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : '';
      if (tag === 'del' || tag === 's' || tag === 'strike') return inner.trim() ? '~~' + inner.trim() + '~~' : '';
      if (tag === 'a') {
        const href = absUrl(el.getAttribute('href'));
        const t = inner.trim() || href;
        return href ? '[' + t + '](' + href + ')' : t;
      }
      return inner;
    }

    /** 块级元素拆成多个 Markdown 块 */
    function blocks(node, depth) {
      const out = [];
      const walk = (n) => {
        if (n.nodeType === 3) {
          const t = (n.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (t) out.push(t);
          return;
        }
        if (n.nodeType !== 1) return;
        const el = n;
        const tag = el.tagName.toLowerCase();
        // 块级公式
        if (el.classList && el.classList.contains('katex-display')) {
          const tex = el.querySelector('annotation[encoding="application/x-tex"]');
          if (tex) { out.push('$$\n' + (tex.textContent || '').trim() + '\n$$'); return; }
        }
        const hm = tag.match(/^h([1-6])$/);
        if (hm) {
          const t = inline(el).trim();
          if (t) out.push('#'.repeat(Number(hm[1])) + ' ' + t);
          return;
        }
        if (tag === 'p') {
          const t = inline(el).trim();
          if (t) out.push(t);
          return;
        }
        if (tag === 'pre') {
          const codeEl = el.querySelector('code') || el;
          const cm = String(codeEl.className || '').match(/language-([\w-]+)/);
          const code = (codeEl.textContent || '').replace(/\s+$/, '');
          out.push('```' + (cm ? cm[1] : '') + '\n' + code + '\n```');
          return;
        }
        if (tag === 'blockquote') {
          const inner = blocks(el, depth).join('\n\n');
          out.push(inner.split('\n').map((l) => '> ' + l).join('\n'));
          return;
        }
        if (tag === 'ul' || tag === 'ol') {
          const items = Array.from(el.children).filter((li) => li.tagName && li.tagName.toLowerCase() === 'li');
          const pad = '  '.repeat(depth);
          const lines = items.map((li, i) => {
            const marker = tag === 'ol' ? (i + 1) + '. ' : '- ';
            const body = blocks(li, depth + 1).join('\n\n').split('\n');
            return pad + marker + body[0] +
              body.slice(1).map((l) => '\n' + pad + '  ' + l).join('');
          });
          if (lines.length) out.push(lines.join('\n'));
          return;
        }
        if (tag === 'table') {
          const rows = Array.from(el.querySelectorAll('tr'));
          if (!rows.length) return;
          const cells = (tr) => Array.from(tr.children)
            .map((td) => inline(td).replace(/\|/g, '\\|').trim());
          const head = cells(rows[0]);
          const bodyRows = rows.slice(1).map(cells);
          const width = Math.max(head.length, 1, ...bodyRows.map((r) => r.length));
          const pad = (r) => { const c = r.slice(); while (c.length < width) c.push(''); return c; };
          const lines = ['| ' + pad(head).join(' | ') + ' |',
            '| ' + pad(head).map(() => '---').join(' | ') + ' |']
            .concat(bodyRows.map((r) => '| ' + pad(r).join(' | ') + ' |'));
          out.push(lines.join('\n'));
          return;
        }
        if (tag === 'hr') { out.push('---'); return; }
        if (tag === 'br') return;
        // 常见块级容器：继续向下拆，避免把整段挤成一行
        if (/^(div|section|article|figure|figcaption|main|header|footer|details|summary|dl|dt|dd)$/.test(tag)) {
          Array.from(el.childNodes).forEach(walk);
          return;
        }
        const t = inline(el).trim();
        if (t) out.push(t);
      };
      Array.from(node.childNodes).forEach(walk);
      return out.filter(Boolean);
    }

    return blocks(box, 0).join('\n\n')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /** 拼装导出文档：标题 + 作者/原文/日期 + 正文 */
  function buildPostMarkdown() {
    if (!view || !view.topic) return '';
    const topic = view.topic;
    const first = topic.firstPost || {};
    const author = topic.author || first.author || {};
    const name = author.displayName || author.name || author.username || '';
    const meta = [];
    if (name) meta.push('> 作者：' + name);
    meta.push('> 原文：' + topicUrl());
    const date = formatDate(first.createdAt || first.publishedAt || topic.createdAt);
    if (date) meta.push('> 发布时间：' + date);
    const parts = ['# ' + (topic.title || '无标题帖子'), ''];
    if (meta.length) parts.push(meta.join('\n'), '');
    parts.push('---', '', htmlToMarkdown(first.cookedHtml || ''));
    return parts.join('\n').trim() + '\n';
  }

  /** 导出为 .md 文件 */
  function exportMarkdown() {
    const md = buildPostMarkdown();
    if (!md.trim()) { toast('暂时没有可导出的内容', 'err'); return; }
    try {
      const blob = new Blob(['\ufeff' + md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeFileName(view && view.topic ? view.topic.title : '') + '.md';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* noop */ } }, 4000);
      toast('Markdown 已导出');
    } catch (e) {
      toast('导出失败：' + ((e && e.message) || e), 'err');
    }
  }

  /** 复制 Markdown 全文 */
  async function copyMarkdown() {
    const md = buildPostMarkdown();
    if (!md.trim()) { toast('暂时没有可复制的内容', 'err'); return; }
    const ok = await copyPlainText(md);
    toast(ok ? 'Markdown 已复制' : '复制失败，请手动复制', ok ? 'ok' : 'err');
  }

  /** 复制分享摘要：标题 + 正文前 120 字 + 链接 */
  async function copyShareSummary() {
    if (!view || !view.topic) return;
    const topic = view.topic;
    const first = topic.firstPost || {};
    const text = plainText(first.cookedHtml || '').replace(/\s+/g, ' ').trim();
    const brief = text.length > 120 ? text.slice(0, 120) + '…' : text;
    const summary = (topic.title || '无标题帖子') + '\n\n' + (brief || '（暂无正文）') + '\n\n' + topicUrl();
    const ok = await copyPlainText(summary);
    toast(ok ? '分享摘要已复制' : '复制失败，请手动复制', ok ? 'ok' : 'err');
  }

  // ============================ 6.2.2 分享为图片 ============================

  /**
   * 用 Canvas 手绘分享图，而不是截浏览器画面：
   * 内容脚本没有全站截图权限（chrome.tabs.captureVisibleTab 需要 <all_urls>），
   * 站点图片 / 头像 / 表情又都是同源资源，画布不会被污染，手绘最稳。
   */

  /** 分享图固定宽度：长图与卡片同宽，共用一套排版参数 */
  const SHARE_W = 1080;
  /** 卡片版式的高度上限（3:4）：正文放不下就裁到上限并做底部渐隐 */
  const SHARE_CARD_H = 1440;
  /** 卡片版式的高度下限（2:3）：内容再少也留出基本版式，但不硬撑满 3:4 */
  const SHARE_CARD_MIN_H = 720;
  /** 单张图最多渲染的正文块数：超大帖只保留前段，避免内存与耗时不封顶 */
  const SHARE_MAX_BLOCKS = 240;
  const SHARE_MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace';

  /** 图片按 URL 缓存已解码对象，同一张图在正文里出现多次只加载一次 */
  const shareImgCache = new Map();
  /** 当前预览中的分享图：{ kind, mode, data, url, blob, name } */
  let shareState = null;
  /** 浮层贴着哪个按钮弹出（按钮消失时退化为居中显示） */
  let shareAnchor = null;
  /** 触发按钮的位置快照：从菜单里点「分享为长图」时菜单会先收起，之后量不到 rect */
  let shareAnchorRect = null;
  /** 生成序号：连续点两次时只认最后一次的结果，避免旧图回落覆盖新图 */
  let shareSeq = 0;

  // ---------------------------- 颜色 / 字体 ----------------------------

  function cssColorParts(value) {
    const s = String(value || '').trim();
    const m = s.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      if (p.length >= 3 && !isNaN(p[0]) && !isNaN(p[1]) && !isNaN(p[2])) {
        return {
          rgb: [p[0] | 0, p[1] | 0, p[2] | 0],
          alpha: p.length > 3 && !isNaN(p[3]) ? p[3] : 1
        };
      }
    }
    const h = s.match(/^#([0-9a-f]{3,8})$/i);
    if (h) {
      let v = h[1];
      if (v.length === 3 || v.length === 4) v = v.split('').map((c) => c + c).join('');
      return {
        rgb: [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)],
        alpha: v.length >= 8 ? parseInt(v.slice(6, 8), 16) / 255 : 1
      };
    }
    return null;
  }

  function cssRgb(value, fallback) {
    const p = cssColorParts(value);
    return p ? p.rgb : fallback;
  }

  function cssAlpha(value) {
    const p = cssColorParts(value);
    return p ? p.alpha : 1;
  }

  function rgbStr(c) { return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')'; }
  function rgbaStr(c, a) { return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')'; }

  function mixRgb(a, b, t) {
    return [
      Math.round(a[0] + (b[0] - a[0]) * t),
      Math.round(a[1] + (b[1] - a[1]) * t),
      Math.round(a[2] + (b[2] - a[2]) * t)
    ];
  }

  function rgbLum(c) { return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255; }

  /** 分享图配色跟随当前浮层主题（明 / 暗），不额外定义一套色板 */
  function sharePalette() {
    const shell = root && root.querySelector('.pco-shell');
    const cs = shell ? getComputedStyle(shell) : null;
    const rawBg = cs ? cs.backgroundColor : '';
    const fg = cssRgb(cs && cs.color, [28, 29, 33]);
    let bg = cssRgb(rawBg, [255, 255, 255]);
    // 半透明背景（毛玻璃主题）无法直接当底色：按文字亮度倒推白 / 黑底
    if (cssAlpha(rawBg) < 0.6) bg = rgbLum(fg) > 0.55 ? [22, 23, 27] : [255, 255, 255];
    const dark = rgbLum(bg) < 0.45;
    const accent = cssRgb(cs && cs.getPropertyValue('--pco-primary'), [229, 72, 77]);
    return {
      dark: dark,
      bg: rgbStr(bg),
      text: rgbStr(fg),
      body: rgbStr(mixRgb(fg, bg, 0.08)),
      muted: rgbStr(mixRgb(fg, bg, 0.42)),
      dim: rgbStr(mixRgb(fg, bg, 0.6)),
      line: rgbaStr(fg, 0.12),
      soft: rgbaStr(fg, dark ? 0.09 : 0.05),
      accent: rgbStr(accent),
      accentSoft: rgbaStr(accent, dark ? 0.18 : 0.1),
      accentFaint: rgbaStr(accent, 0.2)
    };
  }

  /** 沿用浮层的字体栈，分享图看起来和浮层里是同一套字 */
  function shareFamily() {
    const shell = root && root.querySelector('.pco-shell');
    const fam = shell ? getComputedStyle(shell).fontFamily : '';
    return fam || 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
  }

  function shareFont(size, weight, italic, mono, family) {
    return (italic ? 'italic ' : '') + (weight || 400) + ' ' + size + 'px ' +
      (mono ? SHARE_MONO : family);
  }

  // ---------------------------- 图片加载 ----------------------------

  /** 只有同源 / data: / blob: 的图片能画进画布，跨域图会污染画布导致导出失败 */
  function isShareSafeUrl(url) {
    return /^data:/i.test(url) || /^blob:/i.test(url) || url.indexOf(location.origin + '/') === 0;
  }

  function loadShareImage(src) {
    const url = absUrl(src);
    if (!url || !isShareSafeUrl(url)) return Promise.resolve(null);
    if (shareImgCache.has(url)) return shareImgCache.get(url);
    const job = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth ? img : null);
      img.onerror = () => resolve(null);
      try { img.src = url; } catch (e) { resolve(null); }
    });
    shareImgCache.set(url, job);
    return job;
  }

  // ---------------------------- 公式栅格化 ----------------------------

  /**
   * 公式走 KaTeX 的 MathML：先在页面里量出尺寸，再塞进 SVG 的 foreignObject，
   * 由浏览器原生 MathML 排版后当图片画进画布（KaTeX 的 HTML 版依赖站点样式表，
   * 脱离文档就会散架，MathML 则只依赖系统字形，稳妥）。
   */
  const shareMathCache = new Map();

  function rasterizeShareMath(mathEl, fontSize, color) {
    if (!mathEl) return Promise.resolve(null);
    const key = (mathEl.outerHTML || '') + '|' + fontSize + '|' + color;
    if (shareMathCache.has(key)) return shareMathCache.get(key);
    const job = new Promise((resolve) => {
      try {
        // 量尺寸：MathML 在文档里由浏览器排版，量完立刻撤掉
        const holder = document.createElement('div');
        holder.style.cssText = 'position:fixed;left:-99999px;top:0;pointer-events:none;' +
          'font-size:' + fontSize + 'px;color:' + color + ';line-height:normal;';
        const probe = mathEl.cloneNode(true);
        probe.removeAttribute('style');
        holder.appendChild(probe);
        document.body.appendChild(holder);
        const rect = probe.getBoundingClientRect();
        // 留一点余量：MathML 在 SVG 里按行盒排版，字形的下伸部分会比测量值多一点，
        // 不留余量会被 foreignObject 直接裁掉（表现为公式下半截消失）
        const w = Math.ceil(rect.width) + 8;
        const h = Math.ceil(rect.height) + 12;
        holder.remove();
        if (!w || !h || !isFinite(w) || !isFinite(h)) { resolve(null); return; }

        const xml = new XMLSerializer().serializeToString(probe);
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' +
          '<foreignObject width="100%" height="100%">' +
          '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + w + 'px;height:' + h + 'px;' +
          'display:flex;align-items:center;justify-content:center;' +
          'font-size:' + fontSize + 'px;color:' + color + ';line-height:normal;">' +
          xml + '</div></foreignObject></svg>';
        const img = new Image();
        img.onload = () => resolve({ img: img, w: w, h: h });
        img.onerror = () => resolve(null);
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      } catch (e) { resolve(null); }
    });
    shareMathCache.set(key, job);
    return job;
  }

  // ---------------------------- 正文 HTML → 排版块 ----------------------------

  const SHARE_BLOCK_TAGS = {
    P: 1, DIV: 1, SECTION: 1, ARTICLE: 1, HEADER: 1, FOOTER: 1, ASIDE: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    UL: 1, OL: 1, LI: 1, BLOCKQUOTE: 1, PRE: 1, TABLE: 1, FIGURE: 1,
    FIGCAPTION: 1, HR: 1, DL: 1, DT: 1, DD: 1, DETAILS: 1, SUMMARY: 1
  };

  function shareBlocks(html) {
    const box = document.createElement('div');
    box.innerHTML = html || '';
    const out = [];
    walkShareBlocks(box, out, { quote: 0 });
    return out;
  }

  function walkShareBlocks(node, out, ctx) {
    let pending = [];
    const flush = () => {
      if (!pending.length) return;
      const runs = shareRuns(pending);
      pending = [];
      if (runs.length) out.push({ type: 'p', runs: runs, quote: ctx.quote || 0 });
    };
    Array.prototype.forEach.call(node.childNodes || [], (child) => {
      if (child.nodeType === 3) { pending.push(child); return; }
      if (child.nodeType !== 1) return;
      if (child.tagName === 'BR' || !SHARE_BLOCK_TAGS[child.tagName]) { pending.push(child); return; }
      flush();
      blockShare(child, out, ctx);
    });
    flush();
  }

  function blockShare(el, out, ctx) {
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const runs = shareRuns(el.childNodes);
      if (runs.length) {
        out.push({ type: 'h', level: Number(tag.slice(1)), runs: runs, quote: ctx.quote || 0 });
      }
      return;
    }
    if (tag === 'UL' || tag === 'OL') {
      listShare(el, out, ctx, tag === 'OL', 0);
      return;
    }
    if (tag === 'BLOCKQUOTE') {
      walkShareBlocks(el, out, { quote: (ctx.quote || 0) + 1 });
      return;
    }
    if (tag === 'PRE') {
      out.push({ type: 'code', text: el.textContent || '' });
      return;
    }
    if (tag === 'HR') {
      out.push({ type: 'hr' });
      return;
    }
    if (tag === 'TABLE') {
      const rows = [];
      el.querySelectorAll('tr').forEach((tr) => {
        const cells = [];
        tr.querySelectorAll('th,td').forEach((td) => cells.push((td.textContent || '').trim()));
        if (cells.length) rows.push(cells.join('   '));
      });
      if (rows.length) out.push({ type: 'code', text: rows.join('\n') });
      return;
    }
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'HEADER' ||
        tag === 'FOOTER' || tag === 'ASIDE' || tag === 'FIGURE' || tag === 'DETAILS' ||
        tag === 'SUMMARY' || tag === 'DL' || tag === 'DT' || tag === 'DD' || tag === 'FIGCAPTION') {
      walkShareBlocks(el, out, ctx);
      return;
    }
    const runs = shareRuns(el.childNodes);
    if (runs.length) out.push({ type: 'p', runs: runs, quote: ctx.quote || 0 });
  }

  function listShare(el, out, ctx, ordered, depth) {
    let index = Number(el.getAttribute('start') || 1) || 1;
    Array.prototype.forEach.call(el.children || [], (li) => {
      if (li.tagName !== 'LI') return;
      // 列表项自己的行内内容：嵌套列表单独递归，不并入这段文字
      const holder = document.createElement('div');
      Array.prototype.forEach.call(li.childNodes, (c) => {
        if (c.nodeType === 1 && (c.tagName === 'UL' || c.tagName === 'OL')) return;
        holder.appendChild(c.cloneNode(true));
      });
      const runs = shareRuns(holder.childNodes);
      const marker = ordered ? ((index++) + '.') : '•';
      if (runs.length) {
        out.push({ type: 'li', runs: runs, marker: marker, depth: depth, quote: ctx.quote || 0 });
      }
      Array.prototype.forEach.call(li.children || [], (c) => {
        if (c.tagName === 'UL' || c.tagName === 'OL') {
          listShare(c, out, ctx, c.tagName === 'OL', depth + 1);
        }
      });
    });
  }

  /** 行内节点 → 富文本片段（粗体 / 斜体 / 删除线 / 行内代码 / 链接 / @提及 / 图片） */
  function shareRuns(nodes) {
    const runs = [];
    const sameStyle = (a, b) => !!a.bold === !!b.bold && !!a.italic === !!b.italic &&
      !!a.strike === !!b.strike && !!a.mono === !!b.mono && !!a.link === !!b.link &&
      !!a.mention === !!b.mention;

    /** cookedHtml 里 @ 只有 @{uuid} 占位：先用浮层已渲染的 DOM，再退缓存 / 短 id */
    const mentionName = (id) => {
      if (!id) return '';
      const dom = mentionNameFromDom(id);
      if (dom) return dom;
      const hit = mentionNames.get(id);
      return (hit && hit.name) || '';
    };
    const mentionText = (id) => '@' + (mentionName(id) || shortMentionId(id) || '');
    const fixMentionText = (s) => s.indexOf('@{') === -1
      ? s
      : s.replace(/@\{([0-9a-zA-Z-]{4,})\}/g, (m, id) => mentionText(id));

    const pushText = (text, style) => {
      const s = fixMentionText(String(text || ''));
      if (!s) return;
      const last = runs[runs.length - 1];
      if (last && !last.img && sameStyle(last, style)) { last.text += s; return; }
      runs.push(Object.assign({ text: s }, style));
    };

    const walkNode = (node, style) => {
      if (node.nodeType === 3) {
        pushText((node.nodeValue || '').replace(/[ \t\r\n]+/g, ' '), style);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (tag === 'br') { pushText('\n', style); return; }
      // 公式：优先把 KaTeX 的 MathML 直接栅格化成图片；没有 MathML 才退回 TeX 文本
      if (el.classList && el.classList.contains('katex')) {
        const math = el.querySelector('math');
        if (math) {
          const display = !!(el.closest && el.closest('.katex-display')) ||
            !!(el.classList.contains('katex-display'));
          runs.push({ math: math.cloneNode(true), display: display });
          return;
        }
        const tex = el.querySelector('annotation[encoding="application/x-tex"]');
        pushText(tex ? '$' + (tex.textContent || '').trim() + '$' : (el.textContent || ''), style);
        return;
      }
      // @提及：整体作为一个词元，不拆字、不折词，整段带浅色胶囊
      if (el.classList && el.classList.contains('markdown-user-mention')) {
        const id = el.getAttribute('data-user-id') || '';
        const raw = (el.textContent || '').trim().replace(/^@/, '');
        const name = raw && raw.indexOf('{') === -1 ? raw : mentionName(id);
        runs.push({ text: '@' + (name || shortMentionId(id) || ''), mention: true });
        return;
      }
      if (tag === 'img') {
        const src = el.getAttribute('src') || el.getAttribute('data-src') ||
          el.getAttribute('data-original') || '';
        if (src) {
          runs.push({
            img: absUrl(src),
            alt: el.getAttribute('alt') || '',
            emoji: !!(el.classList && el.classList.contains('markdown-emoji'))
          });
        }
        return;
      }
      const next = Object.assign({}, style);
      if (tag === 'strong' || tag === 'b') next.bold = true;
      if (tag === 'em' || tag === 'i') next.italic = true;
      if (tag === 'del' || tag === 's' || tag === 'strike') next.strike = true;
      if (tag === 'code') next.mono = true;
      if (tag === 'a') next.link = true;
      Array.prototype.forEach.call(el.childNodes || [], (c) => walkNode(c, next));
    };

    Array.prototype.forEach.call(nodes || [], (n) => walkNode(n, {}));
    return runs.filter((r) => r.img || r.math || r.mention || (r.text && (r.text.trim() || r.text === '\n')));
  }

  /** 浮层里已经渲染出的 @ 用户名（正文 / 评论都查），没渲染过就返回空 */
  function mentionNameFromDom(id) {
    if (!id) return '';
    const scope = root || document;
    const nodes = scope.querySelectorAll('span.markdown-user-mention[data-user-id]');
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('data-user-id') !== id) continue;
      const t = (nodes[i].textContent || '').trim().replace(/^@/, '');
      if (t && t.indexOf('{') === -1) return t;
    }
    return '';
  }

  // ---------------------------- 版式参数 ----------------------------

  function shareSpec(mode) {
    if (mode === 'card') {
      return {
        mode: mode, pad: 84, content: SHARE_W - 168,
        titleSize: 50, titleLine: 68, titleMax: 3,
        body: 26, bodyLine: 46, para: 18,
        hSizes: [36, 31, 27, 24, 22, 21], hLines: [48, 42, 36, 32, 30, 28],
        codeSize: 19, codeLine: 32, codePad: 22
      };
    }
    return {
      mode: 'long', pad: 64, content: SHARE_W - 128,
      titleSize: 42, titleLine: 58, titleMax: 8,
      body: 22, bodyLine: 39, para: 20,
      hSizes: [33, 28, 24, 21, 20, 19], hLines: [46, 40, 34, 30, 28, 26],
      codeSize: 18, codeLine: 30, codePad: 20
    };
  }

  /** 等宽文本按可用宽度硬折行（代码块 / 表格） */
  function wrapMono(ctx, text, maxW, fontStr) {
    ctx.font = fontStr;
    const out = [];
    String(text).split('\n').forEach((raw) => {
      let line = '';
      for (let i = 0; i < raw.length; i++) {
        const ch = raw.charAt(i);
        const test = line + ch;
        if (line && ctx.measureText(test).width > maxW) { out.push(line); line = ch; }
        else line = test;
      }
      out.push(line);
    });
    return out;
  }

  // ---------------------------- 排版 ----------------------------

  /**
   * 分享图排版：只测量并生成绘制指令（ops），不直接画。
   * 这样高度未知时也能先排完，再按结果开画布。
   */
  function shareLayout(ctx, spec, pal, kind, data) {
    const family = shareFamily();
    const mode = spec.mode;
    const W = SHARE_W;
    let ops = [];
    let y = 0;

    const font = (size, weight, italic, mono) =>
      shareFont(size, weight, italic, mono, family);

    // ---- 行内片段 → 词元 ----
    const tokenize = (text) => {
      const out = [];
      let buf = '';
      const flush = () => { if (buf) { out.push({ text: buf }); buf = ''; } };
      String(text || '').split('').forEach((ch) => {
        if (ch === '\n') { flush(); out.push({ br: true }); return; }
        if (ch === ' ') { flush(); out.push({ text: ' ', space: true }); return; }
        // 中日韩字符与全角标点逐字断行，拉丁文按词断行
        if (/[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) {
          flush(); out.push({ text: ch }); return;
        }
        buf += ch;
      });
      flush();
      return out;
    };

    const itemsOf = (runs, opt) => {
      const out = [];
      (runs || []).forEach((r) => {
        if (r.math !== undefined) {
          out.push({ math: r._math || null, size: opt.size, lh: opt.lineHeight });
          return;
        }
        if (r.img) {
          out.push({ img: r._img || null, emoji: !!r.emoji, size: opt.size, lh: opt.lineHeight });
          return;
        }
        if (r.mention) {
          out.push({
            text: r.text, font: font(opt.size, opt.weight, false, false),
            lh: opt.lineHeight, size: opt.size, color: pal.accent, mention: true
          });
          return;
        }
        if (r.text == null) return;
        const size = r.mono ? Math.round(opt.size * 0.9) : opt.size;
        const weight = r.bold ? 700 : opt.weight;
        const f = font(size, weight, r.italic, r.mono);
        const lh = r.mono ? Math.round(opt.lineHeight * 0.94) : opt.lineHeight;
        const base = {
          font: f, lh: lh, size: size,
          color: r.link ? pal.accent : opt.color,
          code: !!r.mono, strike: !!r.strike, underline: !!r.link
        };
        tokenize(r.text).forEach((t) => out.push(Object.assign({}, base, t)));
      });
      return out;
    };

    const buildLines = (items, opt) => {
      const lines = [];
      let cur = { items: [], width: 0, height: 0 };
      const breakLine = () => { lines.push(cur); cur = { items: [], width: 0, height: 0 }; };
      items.forEach((it) => {
        if (it.br) { breakLine(); return; }
        // 公式：整块当行内图片，超宽按比例缩到内容宽度
        if (it.math) {
          const m = it.math;
          if (!m) return;
          let mw = m.w;
          let mh = m.h;
          if (mw > opt.width) {
            const k = opt.width / mw;
            mw = opt.width;
            mh = Math.max(1, Math.round(mh * k));
          }
          if (cur.items.length && cur.width + mw > opt.width) breakLine();
          cur.items.push({ math: m, w: mw, h: mh });
          cur.width += mw;
          cur.height = Math.max(cur.height, mh);
          return;
        }
        if (it.img) {
          if (!it.img) return;
          if (it.emoji) {
            const es = Math.round(opt.size * 1.25);
            if (cur.items.length && cur.width + es > opt.width) breakLine();
            cur.items.push({ img: it.img, w: es, h: es });
            cur.width += es;
            cur.height = Math.max(cur.height, es);
            return;
          }
          const nw = it.img.naturalWidth || 1;
          const nh = it.img.naturalHeight || 1;
          const iw = Math.min(nw, opt.width);
          const ih = Math.round(iw * nh / Math.max(1, nw));
          if (cur.items.length && cur.width + iw > opt.width) breakLine();
          cur.items.push({ img: it.img, w: iw, h: ih });
          cur.width += iw;
          cur.height = Math.max(cur.height, ih);
          breakLine();
          return;
        }
        ctx.font = it.font;
        // @提及整体带浅色胶囊，量宽时把左右内边距算进去
        const w = ctx.measureText(it.text).width + (it.mention ? 12 : 0);
        if (!cur.items.length && it.space) return;
        if (cur.width + w > opt.width && cur.items.length) {
          breakLine();
          if (it.space) return;
        }
        cur.items.push({
          text: it.text, font: it.font, color: it.color,
          code: it.code, strike: it.strike, underline: it.underline,
          mention: !!it.mention, size: it.size, w: w
        });
        cur.width += w;
        cur.height = Math.max(cur.height, it.lh);
      });
      if (cur.items.length) lines.push(cur);
      return lines;
    };

    /** 最后一行放不下时按宽度截断并补省略号 */
    const trimEllipsis = (items, opt) => {
      const f = font(opt.size, opt.weight, false, false);
      ctx.font = f;
      const ew = ctx.measureText('…').width;
      const kept = [];
      let acc = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.img) { kept.push(it); acc += it.w; continue; }
        if (acc + it.w + ew > opt.width) break;
        kept.push(it);
        acc += it.w;
      }
      kept.push({ text: '…', font: f, color: opt.color, w: ew, size: opt.size });
      return kept;
    };

    /** 把一段行内内容按当前 y 落成绘制指令，返回消耗的高度 */
    const placeRuns = (runs, opt) => {
      const lines = buildLines(itemsOf(runs, opt), opt);
      if (!lines.length) return 0;
      let limit = lines.length;
      let cut = false;
      if (opt.maxLines && lines.length > opt.maxLines) { limit = opt.maxLines; cut = true; }
      let total = 0;
      for (let i = 0; i < limit; i++) total += lines[i].height || opt.lineHeight;
      // 用局部 ly 走行，全局 y 交给调用方按返回值推进，避免高度被加两遍
      let ly = y;
      for (let i = 0; i < limit; i++) {
        const ln = lines[i];
        const lh = ln.height || opt.lineHeight;
        const items = (cut && i === limit - 1) ? trimEllipsis(ln.items, opt) : ln.items;
        let x = opt.x;
        if (opt.align === 'center') {
          const lw = items.reduce((s, it) => s + it.w, 0);
          x = opt.x + Math.max(0, (opt.width - lw) / 2);
        }
        items.forEach((it) => {
          // 公式：栅格化后的图片，按行高垂直居中
          if (it.math) {
            ops.push({
              type: 'img', img: it.math.img, x: x, y: ly + (lh - it.h) / 2,
              w: it.w, h: it.h, radius: 0
            });
            x += it.w;
            return;
          }
          if (it.img) {
            ops.push({ type: 'img', img: it.img, x: x, y: ly + (lh - it.h) / 2, w: it.w, h: it.h, radius: 14 });
            x += it.w;
            return;
          }
          // @提及：浅色圆角底 + 强调色文字
          if (it.mention) {
            const ph = Math.round(it.size * 1.62);
            ops.push({
              type: 'rect', x: x, y: ly + (lh - ph) / 2, w: it.w, h: ph,
              radius: 6, fill: pal.soft
            });
            ops.push({
              type: 'text', text: it.text, x: x + 6,
              y: ly + (lh + it.size * 0.72) / 2,
              font: it.font, color: it.color
            });
            x += it.w;
            return;
          }
          const baseline = ly + (lh + it.size * 0.72) / 2;
          if (it.code) {
            ops.push({
              type: 'rect', x: x - 4, y: ly + (lh - it.size * 1.55) / 2,
              w: it.w + 8, h: it.size * 1.55, radius: 5, fill: pal.soft
            });
          }
          ops.push({
            type: 'text', text: it.text, x: x, y: baseline,
            font: it.font, color: it.color, underline: it.underline
          });
          if (it.strike) {
            ops.push({ type: 'rule', x1: x, x2: x + it.w, y: baseline - it.size * 0.28, color: it.color });
          }
          x += it.w;
        });
        ly += lh;
      }
      return total;
    };

    // ---- 顶部品牌行 ----
    const brand = (x, top, rightLabel) => {
      ops.push({ type: 'dot', x: x + 6, y: top + 12, r: 6, fill: pal.accent });
      ops.push({ type: 'text', text: 'PickScribe', x: x + 22, y: top + 19, font: font(21, 700), color: pal.text });
      if (rightLabel) {
        const fd = font(18, 400);
        ctx.font = fd;
        const rw = ctx.measureText(rightLabel).width;
        ops.push({
          type: 'text', text: rightLabel, x: x + spec.content - rw, y: top + 19,
          font: fd, color: pal.dim
        });
      }
    };

    // ---- 作者行 ----
    const authorRow = (x, size) => {
      const top = y;
      ops.push({
        type: 'avatar', x: x, y: top, w: size, h: size,
        img: data._avatar || null, initial: data.initial || '',
        fill: pal.soft, color: pal.muted,
        font: font(Math.round(size * 0.44), 600)
      });
      const tx = x + size + 22;
      ops.push({
        type: 'text', text: data.author || '匿名用户', x: tx,
        y: top + size * 0.46, font: font(24, 600), color: pal.text
      });
      if (data.meta) {
        ops.push({
          type: 'text', text: data.meta, x: tx,
          y: top + size * 0.46 + 26, font: font(18, 400), color: pal.dim
        });
      }
      return size;
    };

    // ---- 正文块循环 ----
    const blockLoop = (x, width) => {
      let count = 0;
      (data.blocks || []).forEach((b) => {
        if (count++ >= SHARE_MAX_BLOCKS) return;
        if (b.type === 'h') {
          const lv = Math.max(1, Math.min(6, b.level || 2));
          y += lv <= 2 ? 16 : 10;
          y += placeRuns(b.runs, {
            x: x, width: width, size: spec.hSizes[lv - 1], weight: 700,
            lineHeight: spec.hLines[lv - 1], color: pal.text
          }) + 14;
          return;
        }
        if (b.type === 'code') {
          const raw = String(b.text || '').replace(/\n+$/, '');
          if (!raw.trim()) return;
          const f = font(spec.codeSize, 400, false, true);
          const lines = wrapMono(ctx, raw, width - spec.codePad * 2, f);
          if (!lines.length) return;
          const lh = spec.codeLine;
          const boxH = lines.length * lh + spec.codePad * 2;
          ops.push({ type: 'rect', x: x, y: y, w: width, h: boxH, radius: 14, fill: pal.soft });
          lines.forEach((ln, i) => {
            ops.push({
              type: 'text', text: ln, x: x + spec.codePad,
              y: y + spec.codePad + lh * i + lh * 0.5 + spec.codeSize * 0.36,
              font: f, color: pal.body
            });
          });
          y += boxH + spec.para;
          return;
        }
        if (b.type === 'hr') {
          y += 16;
          ops.push({ type: 'rect', x: x, y: y, w: width, h: 1, radius: 0.5, fill: pal.line });
          y += 24;
          return;
        }
        // 段落 / 列表项 / 引用
        const inset = b.type === 'li'
          ? 26 + (b.depth || 0) * 28
          : (b.quote ? 26 : 0);
        const before = y;
        if (b.type === 'li') {
          ops.push({
            type: 'text', text: b.marker || '•', x: x,
            y: y + spec.bodyLine / 2 + spec.body * 0.36,
            font: font(spec.body, 400), color: pal.muted
          });
        }
        const used = placeRuns(b.runs, {
          x: x + inset, width: width - inset, size: spec.body, weight: 400,
          lineHeight: spec.bodyLine, color: b.quote ? pal.muted : pal.body
        });
        if (b.quote && used > 8) {
          ops.push({
            type: 'rect', x: x + 6, y: before + 4, w: 4, h: used - 8,
            radius: 2, fill: pal.accent
          });
        }
        y += used + spec.para;
      });
    };

    // ---- 长图页脚 ----
    const footerLong = (x, width) => {
      ops.push({ type: 'text', text: '原文链接', x: x, y: y + 4, font: font(18, 600), color: pal.muted });
      y += 28;
      y += placeRuns([{ text: data.url, link: true }], {
        x: x, width: width, size: 18, weight: 400, lineHeight: 28, color: pal.dim, maxLines: 2
      });
      y += 24;
      const f = font(18, 400);
      ctx.font = f;
      const txt = '由 PickScribe 浮层分享 · Pickcat 社区';
      const tw = ctx.measureText(txt).width;
      ops.push({ type: 'text', text: txt, x: x + width - tw, y: y + 4, font: f, color: pal.dim });
      y += 26;
    };

    // ---- 卡片底部链接胶囊 ----
    const footerCard = (x, width, top) => {
      ops.push({ type: 'rect', x: x, y: top, w: width, h: 88, radius: 44, fill: pal.soft });
      ops.push({ type: 'dot', x: x + 36, y: top + 44, r: 7, fill: pal.accent });
      const f = font(20, 500);
      ctx.font = f;
      let text = String(data.url || '');
      const maxW = width - 108;
      if (ctx.measureText(text).width > maxW) {
        while (text.length > 6 && ctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
        text += '…';
      }
      ops.push({ type: 'text', text: text, x: x + 58, y: top + 52, font: f, color: pal.text });
    };

    // ---- 长图版式 ----
    const layoutLong = () => {
      y = spec.pad;
      brand(spec.pad, y, kind === 'post' ? '社区帖子' : '社区回复');
      y += 58;

      if (kind === 'post') {
        y += placeRuns([{ text: data.title || '', bold: true }], {
          x: spec.pad, width: spec.content, size: spec.titleSize, weight: 700,
          lineHeight: spec.titleLine, color: pal.text, maxLines: spec.titleMax
        }) + 28;
      } else {
        y += placeRuns([{ text: data.title || '', bold: true }], {
          x: spec.pad, width: spec.content, size: 30, weight: 700,
          lineHeight: 42, color: pal.text
        }) + 24;
      }

      y += authorRow(spec.pad, kind === 'post' ? 56 : 60) + 26;

      if (kind === 'comment' && data.replyTo) {
        y += placeRuns([{ text: '回复 @' + data.replyTo }], {
          x: spec.pad, width: spec.content, size: 20, weight: 400,
          lineHeight: 30, color: pal.muted
        }) + 12;
      }

      ops.push({ type: 'rect', x: spec.pad, y: y, w: spec.content, h: 1, radius: 0.5, fill: pal.line });
      y += 34;

      blockLoop(spec.pad, spec.content);

      y += 14;
      ops.push({ type: 'rect', x: spec.pad, y: y, w: spec.content, h: 1, radius: 0.5, fill: pal.line });
      y += 28;
      footerLong(spec.pad, spec.content);
      y += spec.pad;
    };

    // ---- 卡片版式（高度跟着内容走，最多撑到 3:4） ----
    const layoutCard = () => {
      y = spec.pad;
      brand(spec.pad, y, 'pickcat.dao3.fun');
      y += 88;

      if (kind === 'comment') {
        // 评论卡片：弯引号装饰 + 更大正文，署名压到正文之后
        ops.push({
          type: 'text', text: '“', x: spec.pad - 12, y: y + 110,
          font: '700 150px Georgia, "Times New Roman", serif', color: pal.accentFaint
        });
        y += 104;
        spec.body = 28;
        spec.bodyLine = 50;
      } else {
        y += placeRuns([{ text: data.title || '', bold: true }], {
          x: spec.pad, width: spec.content, size: spec.titleSize, weight: 700,
          lineHeight: spec.titleLine, color: pal.text, maxLines: spec.titleMax
        }) + 34;
        y += authorRow(spec.pad, 76) + 30;
      }
      const bodyTop = y;

      // 正文只排一次：排完就知道内容有多高，卡片高度按它收
      const outer = ops;
      const inner = [];
      ops = inner;
      y = bodyTop;
      blockLoop(spec.pad, spec.content);
      const contentBottom = y;
      ops = outer;
      y = contentBottom;

      // 短内容按实际行高收高（下限 2:3），长内容最多到 3:4 再裁剪
      const minBody = kind === 'comment' ? 140 : 120;
      // 正文底部到页脚顶部的留白：评论卡要容纳「署名 + 间距」，帖子卡只有间距
      const gapAfterBody = kind === 'comment' ? 26 + 76 + 40 : 40;
      // 上限 3:4 时正文区还能占多高，超出就裁剪 + 渐隐
      const maxBody = (SHARE_CARD_H - spec.pad - 88 - gapAfterBody) - bodyTop;
      const bodyH = Math.max(minBody, Math.min(maxBody, contentBottom - bodyTop));
      const H = Math.min(SHARE_CARD_H, Math.max(SHARE_CARD_MIN_H,
        Math.ceil(bodyTop + bodyH + gapAfterBody + 88 + spec.pad)));
      const footerTop = H - spec.pad - 88;
      const authorTop = footerTop - 40 - 76;

      const overflow = contentBottom > bodyTop + bodyH + 1;
      ops.push({ type: 'clip', x: spec.pad, y: bodyTop, w: spec.content, h: bodyH });
      inner.forEach((o) => ops.push(o));
      ops.push({ type: 'unclip' });
      if (overflow) {
        ops.push({
          type: 'fade', x: spec.pad, y: bodyTop + bodyH - 150, w: spec.content, h: 150, color: pal.bg
        });
      }

      if (kind === 'comment') {
        const keep = y;
        y = authorTop;
        authorRow(spec.pad, 76);
        y = keep;
      }

      footerCard(spec.pad, spec.content, footerTop);
      y = H;

      // 氛围光铺在最底层：头部与正文已经落进 ops，这里补到最前面，避免盖住文字
      ops = [
        { type: 'glow', x: W - 30, y: 10, r: 380, color: pal.accentSoft },
        { type: 'glow', x: 20, y: H + 60, r: 320, color: pal.accentSoft }
      ].concat(ops);
    };

    if (mode === 'card') layoutCard();
    else layoutLong();

    return { ops: ops, height: Math.ceil(y) };
  }

  // ---------------------------- 绘制 ----------------------------

  function shareRoundRect(c, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r || 0, w / 2, h / 2));
    c.beginPath();
    if (typeof c.roundRect === 'function') { c.roundRect(x, y, w, h, rr); return; }
    c.moveTo(x + rr, y);
    c.lineTo(x + w - rr, y);
    c.quadraticCurveTo(x + w, y, x + w, y + rr);
    c.lineTo(x + w, y + h - rr);
    c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    c.lineTo(x + rr, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - rr);
    c.lineTo(x, y + rr);
    c.quadraticCurveTo(x, y, x + rr, y);
    c.closePath();
  }

  function paintShareOps(c, ops) {
    c.textBaseline = 'alphabetic';
    c.textAlign = 'left';
    ops.forEach((op) => {
      if (op.type === 'text') {
        c.font = op.font;
        c.fillStyle = op.color;
        c.fillText(op.text, op.x, op.y);
        if (op.underline) {
          const w = c.measureText(op.text).width;
          c.strokeStyle = op.color;
          c.lineWidth = 1.5;
          c.beginPath();
          c.moveTo(op.x, op.y + 4);
          c.lineTo(op.x + w, op.y + 4);
          c.stroke();
        }
        return;
      }
      if (op.type === 'rect') {
        c.fillStyle = op.fill;
        shareRoundRect(c, op.x, op.y, op.w, op.h, op.radius);
        c.fill();
        return;
      }
      if (op.type === 'dot') {
        c.fillStyle = op.fill;
        c.beginPath();
        c.arc(op.x, op.y, op.r, 0, Math.PI * 2);
        c.fill();
        return;
      }
      if (op.type === 'rule') {
        c.strokeStyle = op.color;
        c.lineWidth = 1.5;
        c.beginPath();
        c.moveTo(op.x1, op.y);
        c.lineTo(op.x2, op.y);
        c.stroke();
        return;
      }
      if (op.type === 'img') {
        if (!op.img) return;
        c.save();
        shareRoundRect(c, op.x, op.y, op.w, op.h, op.radius || 0);
        c.clip();
        c.drawImage(op.img, op.x, op.y, op.w, op.h);
        c.restore();
        return;
      }
      if (op.type === 'avatar') {
        c.save();
        shareRoundRect(c, op.x, op.y, op.w, op.h, op.w / 2);
        c.clip();
        if (op.img) {
          const iw = op.img.naturalWidth || op.w;
          const ih = op.img.naturalHeight || op.h;
          const s = Math.max(op.w / iw, op.h / ih);
          c.drawImage(op.img, op.x + (op.w - iw * s) / 2, op.y + (op.h - ih * s) / 2, iw * s, ih * s);
        } else {
          c.fillStyle = op.fill;
          c.fillRect(op.x, op.y, op.w, op.h);
          c.font = op.font;
          c.fillStyle = op.color;
          c.textAlign = 'center';
          c.textBaseline = 'middle';
          c.fillText(op.initial || '?', op.x + op.w / 2, op.y + op.h / 2 + 1);
          c.textAlign = 'left';
          c.textBaseline = 'alphabetic';
        }
        c.restore();
        return;
      }
      if (op.type === 'clip') {
        c.save();
        c.beginPath();
        c.rect(op.x, op.y, op.w, op.h);
        c.clip();
        return;
      }
      if (op.type === 'unclip') { c.restore(); return; }
      if (op.type === 'glow') {
        const g = c.createRadialGradient(op.x, op.y, 0, op.x, op.y, op.r);
        g.addColorStop(0, op.color);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        c.fillStyle = g;
        c.fillRect(op.x - op.r, op.y - op.r, op.r * 2, op.r * 2);
        return;
      }
      if (op.type === 'fade') {
        const p = cssRgb(op.color, [255, 255, 255]);
        const g = c.createLinearGradient(0, op.y, 0, op.y + op.h);
        g.addColorStop(0, rgbaStr(p, 0));
        g.addColorStop(1, rgbaStr(p, 1));
        c.fillStyle = g;
        c.fillRect(op.x, op.y, op.w, op.h);
      }
    });
  }

  // ---------------------------- 组装分享数据 ----------------------------

  /** topic 不传时用浮层当前打开的帖子；原生帖子页直接把接口结果传进来 */
  function shareTopicData(topicArg) {
    const topic = topicArg || (view && view.topic);
    if (!topic) return null;
    const first = topic.firstPost || {};
    const author = topic.author || first.author || {};
    const created = first.createdAt || first.publishedAt || topic.createdAt;
    const meta = [];
    const date = formatDate(created) || timeAgo(created);
    if (date) meta.push(date);
    if (Number(topic.likeCount)) meta.push(fmtCount(topic.likeCount) + ' 赞');
    if (Number(topic.postCount)) meta.push(fmtCount(topic.postCount) + ' 回复');
    const name = userName(author);
    const blocks = shareBlocks(first.cookedHtml || '');
    if (!blocks.length) blocks.push({ type: 'p', runs: [{ text: '（本帖暂无正文）' }], quote: 0 });
    return {
      title: topic.title || '无标题帖子',
      author: name || (author.id ? shortMentionId(author.id) : '匿名用户'),
      initial: String(name || '?').slice(0, 1),
      avatar: absUrl(author.avatar && author.avatar.url),
      meta: meta.join(' · '),
      url: topicUrl(topic.id),
      replyTo: '',
      blocks: blocks
    };
  }

  /** postsArg 是原生帖子页刚拉到的回复列表，用来找「回复了谁」 */
  function shareCommentData(post, postsArg) {
    if (!post) return null;
    const a = post.author || {};
    const parentNo = Number(post.replyToPostNumber) || 1;
    let parent = parentNo > 1 ? findCommentPost(parentNo, '') : null;
    if (!parent && parentNo > 1 && Array.isArray(postsArg)) {
      parent = postsArg.find((p) => Number(p.postNumber) === parentNo) || null;
    }
    const meta = [];
    const t = timeAgo(post.createdAt);
    if (t) meta.push(t);
    if (post.pinned) meta.push('置顶');
    meta.push('#' + (post.postNumber || ''));
    const name = userName(a);
    const blocks = shareBlocks(post.cookedHtml || '');
    if (!blocks.length) blocks.push({ type: 'p', runs: [{ text: '（这条回复已被删除）' }], quote: 0 });
    return {
      title: '#' + (post.postNumber || '') + ' 楼',
      author: name || (a.id ? shortMentionId(a.id) : '已删除用户'),
      initial: String(name || '?').slice(0, 1),
      avatar: absUrl(a.avatar && a.avatar.url),
      meta: meta.join(' · '),
      url: topicUrl(),
      replyTo: parent
        ? (userName(parent.author) || shortMentionId(parent.author && parent.author.id))
        : '',
      blocks: blocks
    };
  }

  // ---------------------------- 生成图片 ----------------------------

  async function buildShareCanvas(kind, mode, data) {
    const pal = sharePalette();
    const spec = shareSpec(mode);

    // 先把正文里的图片、公式与头像准备好，排版时才能拿到宽高
    const jobs = [];
    (data.blocks || []).forEach((b) => {
      (b.runs || []).forEach((r) => {
        if (r.img && r._img === undefined) {
          r._img = null;
          jobs.push(loadShareImage(r.img).then((img) => { r._img = img; }));
        }
        if (r.math && r._math === undefined) {
          r._math = null;
          jobs.push(rasterizeShareMath(r.math, spec.body, pal.body).then((m) => { r._math = m; }));
        }
      });
    });
    jobs.push(loadShareImage(data.avatar).then((img) => { data._avatar = img; }));
    await Promise.all(jobs);

    const mctx = document.createElement('canvas').getContext('2d');
    const out = shareLayout(mctx, spec, pal, kind, data);

    const canvas = document.createElement('canvas');
    canvas.width = SHARE_W;
    canvas.height = Math.max(320, out.height);
    const c = canvas.getContext('2d');
    c.fillStyle = pal.bg;
    c.fillRect(0, 0, canvas.width, canvas.height);
    paintShareOps(c, out.ops);
    return canvas;
  }

  function shareCanvasToBlob(canvas) {
    return new Promise((resolve) => {
      try {
        if (!canvas.toBlob) { resolve(null); return; }
        canvas.toBlob((b) => resolve(b), 'image/png');
      } catch (e) { resolve(null); }
    });
  }

  // ---------------------------- 临时浮层（分享面板） ----------------------------
  // 用贴着按钮弹出的临时小浮层，不做全屏模态：不打断阅读，点空白 / Esc / 切路由即消失。
  // 面板挂在 body 上（#pco-share-root），浮层与原生帖子页共用同一套。

  function ensureShareLayer() {
    let host = document.getElementById('pco-share-root');
    if (host) return host.querySelector('[data-role="share"]');
    host = document.createElement('div');
    host.id = 'pco-share-root';
    host.innerHTML =
      '<div class="psp" data-role="share" role="dialog" aria-label="分享" hidden>' +
        '<div class="psp-head">' +
          '<b>分享</b>' +
          '<span data-role="share-info"></span>' +
          '<button type="button" class="psp-x" data-act="share-close" title="关闭" aria-label="关闭">' +
            icon('close', 15) + '</button>' +
        '</div>' +
        '<div class="psp-link">' +
          '<span class="psp-url" data-role="share-url"></span>' +
          '<button type="button" class="psp-btn psp-btn-sm" data-act="share-copy-link">复制链接</button>' +
        '</div>' +
        '<div class="psp-tabs">' +
          '<button type="button" class="psp-tab" data-act="share-mode" data-mode="long" ' +
            'aria-pressed="true">长图</button>' +
          '<button type="button" class="psp-tab" data-act="share-mode" data-mode="card" ' +
            'aria-pressed="false">卡片</button>' +
        '</div>' +
        '<div class="psp-body" data-role="share-body">' +
          '<div class="psp-loading" data-role="share-loading"><i></i>正在生成分享图…</div>' +
          '<img class="psp-img" data-role="share-img" alt="分享图预览" hidden />' +
        '</div>' +
        '<div class="psp-foot">' +
          '<button type="button" class="psp-btn" data-act="share-download">下载 PNG</button>' +
          '<button type="button" class="psp-btn is-primary" data-act="share-copy">复制图片</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(host);
    host.addEventListener('click', onSharePopoverClick);
    // 点面板外部 / Esc / 视口变化时收起或重新贴边
    document.addEventListener('pointerdown', onShareOutsideDown, true);
    document.addEventListener('keydown', onShareKeydown, true);
    window.addEventListener('resize', placeSharePopover);
    window.addEventListener('scroll', placeSharePopover, true);
    // 预览图生成完成后面板会变高：尺寸一变就重新贴边，否则底部会顶出视口
    const layer = host.querySelector('[data-role="share"]');
    if (layer && window.ResizeObserver) {
      new ResizeObserver(() => placeSharePopover()).observe(layer);
    }
    return layer;
  }

  function onSharePopoverClick(e) {
    const btn = e.target.closest && e.target.closest('[data-act]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const act = btn.getAttribute('data-act');
    if (act === 'share-close') closeShareLayer();
    else if (act === 'share-copy-link') copyShareLink();
    else if (act === 'share-mode') switchShareMode(btn.getAttribute('data-mode') || 'long');
    else if (act === 'share-download') downloadShareImage();
    else if (act === 'share-copy') copyShareImage();
  }

  function sharePopoverEl() {
    return document.querySelector('#pco-share-root [data-role="share"]');
  }

  function shareLayerOpen() {
    const el = sharePopoverEl();
    return !!(el && !el.hidden);
  }

  /**
   * 取触发按钮的矩形。
   * 元素会被先冻结成一份快照：从评论「⋯」菜单点「分享为长图」时，菜单在打开面板前就收起了，
   * 之后再量元素只能拿到 0×0，面板就会掉到视口左上角。
   */
  function shareAnchorRectOf(anchor) {
    if (!anchor) return null;
    if (typeof anchor.getBoundingClientRect !== 'function') {
      return anchor.left == null ? null : anchor;
    }
    const r = anchor.getBoundingClientRect();
    if (!r.width && !r.height) return null;
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }

  /** 贴着触发按钮摆放：优先左侧，放不下换右侧，最后夹进视口 */
  function placeSharePopover() {
    const el = sharePopoverEl();
    if (!el || el.hidden) return;
    const w = el.offsetWidth || 336;
    const h = el.offsetHeight || 420;
    // 按钮还在（浮层里的分享按钮）就实时跟随，滚动 / 尺寸变化后再贴一次；
    // 按钮已经收起的场景用打开时的快照
    const live = shareAnchor && shareAnchor.isConnected ? shareAnchorRectOf(shareAnchor) : null;
    const r = live || shareAnchorRect;
    let left = 16;
    let top = 16;
    if (r) {
      left = r.left - w - 10;
      if (left < 12) left = r.right + 10;
      top = r.bottom - h;
      if (top < 12) top = r.top;
    } else {
      left = (window.innerWidth - w) / 2;
      top = Math.max(16, Math.min(140, window.innerHeight - h - 16));
    }
    left = Math.max(12, Math.min(left, window.innerWidth - w - 12));
    top = Math.max(12, Math.min(top, window.innerHeight - h - 12));
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  function onShareOutsideDown(e) {
    if (!shareLayerOpen()) return;
    const el = sharePopoverEl();
    if (el && el.contains(e.target)) return;
    if (shareAnchor && shareAnchor.isConnected && shareAnchor.contains(e.target)) return;
    closeShareLayer();
  }

  function onShareKeydown(e) {
    if (e.key !== 'Escape' || !shareLayerOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    closeShareLayer();
  }

  function closeShareLayer() {
    const el = sharePopoverEl();
    if (!el || el.hidden) return;
    el.classList.remove('is-on');
    el.hidden = true;
    shareAnchor = null;
    shareAnchorRect = null;
    shareSeq++;      // 关掉浮层时，还在生成中的那一张直接作废
    const img = el.querySelector('[data-role="share-img"]');
    if (img) { img.removeAttribute('src'); img.hidden = true; }
    if (shareState && shareState.url) {
      try { URL.revokeObjectURL(shareState.url); } catch (e) { /* noop */ }
    }
    shareState = null;
  }

  /** 分享图文件名：帖子用标题，评论用「#楼层-作者」 */
  function shareFileName(st) {
    const data = (st && st.data) || {};
    const base = st && st.kind === 'comment'
      ? (data.title || '回复') + '-' + (data.author || '')
      : (data.title || '帖子');
    return safeFileName(base) + '-分享图.png';
  }

  /** 打开分享浮层：链接 + 版式切换 + 预览 + 下载 / 复制 */
  function openSharePanel(kind, data, mode, anchor) {
    if (!data) return;
    const el = ensureShareLayer();
    if (!el) return;
    closeRailMenu();
    closeCommentMenu();
    closePops();
    // 触发的按钮可能已经随菜单收起：位置在收起前就被冻结成矩形传进来，
    // 这里再对元素补量一次，量不到也不会退回视口左上角
    shareAnchor = anchor && typeof anchor.contains === 'function' ? anchor : null;
    shareAnchorRect = shareAnchorRectOf(anchor);

    // 重复打开同一份数据时保留已有图片，只同步版式（换过版式则重新生成）
    const same = !!(shareState && shareState.kind === kind && shareState.data === data);
    if (!same) {
      if (shareState && shareState.url) {
        try { URL.revokeObjectURL(shareState.url); } catch (e) { /* noop */ }
      }
      shareState = { kind: kind, mode: mode || 'long', data: data, url: '', blob: null, name: '' };
    }

    const urlEl = el.querySelector('[data-role="share-url"]');
    if (urlEl) urlEl.textContent = data.url || '';
    paintShareTabs(el);
    el.hidden = false;
    placeSharePopover();
    requestAnimationFrame(() => {
      placeSharePopover();
      el.classList.add('is-on');
    });

    if (same && shareState.url && shareState.mode === (mode || 'long')) return;
    shareState.mode = mode || 'long';
    paintShareTabs(el);
    renderSharePanel();
  }

  function paintShareTabs(layer) {
    if (!layer) return;
    const mode = (shareState && shareState.mode) || 'long';
    layer.querySelectorAll('[data-act="share-mode"]').forEach((b) => {
      b.setAttribute('aria-pressed', b.getAttribute('data-mode') === mode ? 'true' : 'false');
    });
  }

  /** 按当前版式生成分享图，塞进面板里的预览位 */
  async function renderSharePanel() {
    const st = shareState;
    if (!st) return;
    const layer = ensureShareLayer();
    if (!layer) return;
    const body = layer.querySelector('[data-role="share-body"]');
    const img = layer.querySelector('[data-role="share-img"]');
    const info = layer.querySelector('[data-role="share-info"]');
    const loading = layer.querySelector('[data-role="share-loading"]');

    if (st.url) {
      try { URL.revokeObjectURL(st.url); } catch (e) { /* noop */ }
      st.url = '';
      st.blob = null;
    }
    img.hidden = true;
    img.removeAttribute('src');
    if (loading) loading.hidden = false;
    if (body) body.classList.add('is-busy');
    if (info) info.textContent = st.mode === 'card' ? '卡片' : '长图';

    const seq = ++shareSeq;
    const label = st.mode === 'card' ? '卡片' : '长图';
    try {
      const canvas = await buildShareCanvas(st.kind, st.mode, st.data);
      if (seq !== shareSeq || st !== shareState) return;   // 期间切了版式 / 关了面板
      const blob = await shareCanvasToBlob(canvas);
      if (!blob) throw new Error('图片编码失败');
      if (seq !== shareSeq || st !== shareState) return;
      st.url = URL.createObjectURL(blob);
      st.blob = blob;
      st.name = shareFileName(st);
      img.src = st.url;
      img.hidden = false;
      if (loading) loading.hidden = true;
      if (body) body.classList.remove('is-busy');
      if (info) {
        info.textContent = label + ' · ' + canvas.width + '×' + canvas.height + ' · ' +
          Math.max(1, Math.round(blob.size / 1024)) + ' KB';
      }
    } catch (err) {
      if (seq !== shareSeq) return;
      if (loading) loading.hidden = true;
      if (body) body.classList.remove('is-busy');
      if (info) info.textContent = label + ' · 生成失败';
      toast('生成分享图失败：' + ((err && err.message) || err), 'err');
    }
  }

  /** 切换长图 / 卡片：同一份数据重新排版，不重新抓内容 */
  function switchShareMode(mode) {
    if (!shareState || !mode || shareState.mode === mode) return;
    shareState.mode = mode;
    paintShareTabs(ensureShareLayer());
    renderSharePanel();
  }

  async function copyShareLink() {
    const url = (shareState && shareState.data && shareState.data.url) || topicUrl();
    if (!url) return;
    const ok = await copyPlainText(url);
    toast(ok ? '分享链接已复制' : '复制失败，请手动复制', ok ? 'ok' : 'err');
  }

  function shareTopicImage(mode, anchor) {
    const data = shareTopicData();
    if (!data) { toast('帖子还没加载完，稍后再试', 'err'); return; }
    openSharePanel('post', data, mode || 'long', anchor);
  }

  function shareCommentImage(post, mode, anchor) {
    const data = shareCommentData(post);
    if (!data) return;
    openSharePanel('comment', data, mode || 'long', anchor);
  }

  /** 评论菜单里的「分享为长图 / 卡片」：先量好按钮位置再收起菜单，面板才能贴着它弹出 */
  function shareCommentFromMenu(actEl, mode) {
    const rect = shareAnchorRectOf(actEl);
    const post = currentMenuPost();
    closeCommentMenu();
    if (post && !post.deleted) shareCommentImage(post, mode, rect);
  }

  function downloadShareImage() {
    if (!shareState || !shareState.url) return;
    const a = document.createElement('a');
    a.href = shareState.url;
    a.download = shareState.name || '分享图.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('分享图已下载');
  }

  async function copyShareImage() {
    if (!shareState || !shareState.blob) return;
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error('unsupported');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': shareState.blob })]);
      toast('分享图已复制到剪贴板');
    } catch (e) {
      toast('复制失败，请点「下载 PNG」保存', 'err');
    }
  }

  // ---------------------------- 原生帖子页入口 ----------------------------

  function nativeTopicId() {
    const m = location.pathname.match(/^\/forum\/post\/([^/?#]+)/);
    return m ? m[1] : '';
  }

  async function fetchNativeJson(url) {
    const res = await fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  async function openNativeTopicShare(anchor) {
    const id = nativeTopicId();
    if (!id) return;
    try {
      const topic = await fetchNativeJson('/api/v1/topics/' + encodeURIComponent(id));
      const data = shareTopicData(topic);
      if (!data) { toast('没有读到帖子内容', 'err'); return; }
      openSharePanel('post', data, 'long', anchor);
    } catch (e) {
      toast('读取帖子失败：' + ((e && e.message) || e), 'err');
    }
  }

  /** 回复列表只有 latest + 游标分页：按需往后翻，最多翻 6 页 */
  async function findNativePost(topicId, postId) {
    const base = '/api/v1/topics/' + encodeURIComponent(topicId) + '/posts?limit=60&sort=latest';
    let cursor = '';
    let posts = [];
    for (let i = 0; i < 6; i++) {
      const page = await fetchNativeJson(base + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      const items = (page && page.items) || [];
      posts = posts.concat(items);
      const hit = items.find((p) => String(p.id) === String(postId));
      if (hit) return { post: hit, posts: posts };
      const next = page && page.pageInfo && page.pageInfo.nextCursor;
      if (!next) break;
      cursor = next;
    }
    return { post: null, posts: posts };
  }

  async function openNativeCommentShare(postId, anchor) {
    const id = nativeTopicId();
    if (!id) return;
    try {
      const topic = await fetchNativeJson('/api/v1/topics/' + encodeURIComponent(id));
      const first = (topic && topic.firstPost) || null;
      let post = first && String(first.id) === String(postId) ? first : null;
      let posts = [];
      if (!post) {
        const found = await findNativePost(id, postId);
        post = found.post;
        posts = found.posts;
      }
      if (!post) { toast('没有找到这条回复', 'err'); return; }
      // 一楼就是帖子正文，按帖子版式出图更合适
      if (Number(post.postNumber) === 1 || post === first) {
        openSharePanel('post', shareTopicData(topic), 'long', anchor);
        return;
      }
      openSharePanel('comment', shareCommentData(post, posts), 'long', anchor);
    } catch (e) {
      toast('读取回复失败：' + ((e && e.message) || e), 'err');
    }
  }

  let nativeShareBound = false;
  let nativeScanTimer = 0;

  /** 在原生评论的操作行里插一个「分享为图片」，与站内按钮同款样式 */
  function injectNativeCommentButtons() {
    if (!nativeTopicId()) return;
    // 每条评论的根节点都带 data-slot="root" + data-post-id；帖子正文外层虽也带，
    // 但它的操作行属于「分享帖子」，用 row.closest 校验能自动跳过
    const holders = document.querySelectorAll('[data-slot="root"][data-post-id]');
    for (let i = 0; i < holders.length; i++) {
      const holder = holders[i];
      const postId = holder.getAttribute('data-post-id');
      if (!postId) continue;
      const more = holder.querySelector('button[aria-label^="更多操作"]');
      if (!more || !more.parentElement) continue;
      const row = more.parentElement;
      if (row.closest('[data-slot="root"]') !== holder) continue;
      if (row.querySelector('[data-pco-share-post]')) continue;
      const reply = Array.prototype.find.call(
        row.querySelectorAll('button'),
        (b) => (b.innerText || '').trim() === '回复'
      );
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = reply
        ? reply.className
        : 'inline-flex items-center gap-1.5 rounded-lg px-2 text-xs text-muted';
      btn.setAttribute('data-pco-share-post', postId);
      btn.textContent = '分享为图片';
      row.insertBefore(btn, more);
    }
  }

  function scheduleNativeScan() {
    if (nativeScanTimer) return;
    nativeScanTimer = setTimeout(() => {
      nativeScanTimer = 0;
      injectNativeCommentButtons();
    }, 260);
  }

  // ---------------------------- 原生「更多」菜单 → 关系图谱 ----------------------------

  const GRAPH_ITEM_ATTR = 'data-pco-graph-item';
  let nativeMenuWatch = 0;
  let nativeGraphFallback = false;

  /** 浮层与原站点共用同一个打开入口；图谱脚本晚于浮层注入时用事件兜底 */
  function openThreadGraph(topicId) {
    const id = String(topicId || (view && view.topic && view.topic.id) || nativeTopicId() || '');
    if (!id) { toast('没有找到帖子', 'err'); return; }
    if (window.PCOGraph && typeof window.PCOGraph.open === 'function') {
      window.PCOGraph.open(id);
      return;
    }
    document.dispatchEvent(new CustomEvent('pco:open-graph', { detail: { topicId: id } }));
  }

  /** 主楼操作行同时有「分享帖子」与「更多操作」，评论行没有，用它区分 */
  function isMainPostMore(btn) {
    const row = btn && btn.parentElement;
    if (!row) return false;
    return !!row.querySelector('button[aria-label="分享帖子"]');
  }

  /** 站点下拉菜单挂在 body 上，取当前真正可见的那一个 */
  function visibleNativeMenu() {
    const list = document.querySelectorAll(
      '[role="menu"], [data-radix-menu-content], [data-slot="dropdown-menu-content"]'
    );
    for (let i = list.length - 1; i >= 0; i--) {
      const menu = list[i];
      if (menu.closest('#pco-root, #pco-share-root, #pcx-root')) continue;
      const r = menu.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return menu;
    }
    return null;
  }

  /** 克隆站点菜单项再换文案，样式与原菜单完全一致 */
  function injectNativeGraphItem() {
    const menu = visibleNativeMenu();
    if (!menu) return false;
    if (menu.querySelector('[' + GRAPH_ITEM_ATTR + ']')) return true;

    const sample = menu.querySelector('[role="menuitem"]');
    let item;
    if (sample) {
      item = sample.cloneNode(true);
      item.removeAttribute('id');
      item.removeAttribute('href');
      item.removeAttribute('data-state');
      item.removeAttribute('data-highlighted');
      item.removeAttribute('aria-controls');
      item.removeAttribute('aria-current');
      item.removeAttribute('aria-disabled');
      item.removeAttribute('data-disabled');
      const svg = item.querySelector('svg');
      item.innerHTML = '';
      if (svg) item.appendChild(svg);
      const label = document.createElement('span');
      label.textContent = '帖子关系图谱';
      item.appendChild(label);
    } else {
      item = document.createElement('div');
      item.textContent = '帖子关系图谱';
      item.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;' +
        'font-size:13px;cursor:pointer;border-radius:6px;';
    }
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.setAttribute(GRAPH_ITEM_ATTR, '1');
    menu.appendChild(item);
    return true;
  }

  /** 原生菜单不是 role="menu" 时，退回到主楼操作行的独立按钮 */
  function ensureNativeGraphButton() {
    if (!nativeTopicId()) return;
    const more = Array.prototype.find.call(
      document.querySelectorAll('button[aria-label^="更多操作"]'),
      isMainPostMore
    );
    if (!more || !more.parentElement) return;
    const row = more.parentElement;
    if (row.querySelector('[data-pco-graph-open]')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = more.className;
    btn.setAttribute('data-pco-graph-open', '1');
    btn.textContent = '关系图谱';
    row.insertBefore(btn, more);
  }

  /** 点「更多操作」后等菜单挂载出来，再追加菜单项 */
  function watchNativeMenu() {
    if (nativeGraphFallback) { ensureNativeGraphButton(); return; }
    if (nativeMenuWatch) clearTimeout(nativeMenuWatch);
    let tries = 0;
    const tick = () => {
      nativeMenuWatch = 0;
      if (injectNativeGraphItem()) return;
      tries += 1;
      if (tries < 14) {
        nativeMenuWatch = setTimeout(tick, 60);
      } else {
        nativeGraphFallback = true;
        ensureNativeGraphButton();
      }
    };
    nativeMenuWatch = setTimeout(tick, 40);
  }

  /** 原生帖子页：接管「分享帖子」按钮 + 评论注入 */
  function initNativeShare() {
    if (nativeShareBound) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', initNativeShare, { once: true });
      return;
    }
    nativeShareBound = true;
    document.addEventListener('click', (e) => {
      if (!nativeTopicId()) return;
      const t = e.target;
      if (!(t && t.closest)) return;
      const mine = t.closest('[data-pco-share-post]');
      if (mine) {
        e.preventDefault();
        e.stopImmediatePropagation();
        openNativeCommentShare(mine.getAttribute('data-pco-share-post'), mine);
        return;
      }
      const nativeShare = t.closest('button[aria-label="分享帖子"]');
      if (nativeShare) {
        e.preventDefault();
        e.stopImmediatePropagation();
        openNativeTopicShare(nativeShare);
        return;
      }
      // 操作行上的图谱按钮（原生菜单注入失败时的兜底入口）
      const graphBtn = t.closest('[data-pco-graph-open]');
      if (graphBtn) {
        e.preventDefault();
        e.stopImmediatePropagation();
        openThreadGraph(nativeTopicId());
        return;
      }
      // 原生下拉菜单里被追加的「帖子关系图谱」
      const graphItem = t.closest('[' + GRAPH_ITEM_ATTR + ']');
      if (graphItem) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const menu = graphItem.closest('[role="menu"]');
        if (menu) {
          // 先让站点菜单自己收起，再打开图谱
          menu.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true
          }));
        }
        openThreadGraph(nativeTopicId());
        return;
      }
      // 主楼的「更多操作」：等原生菜单挂载后追加菜单项
      const moreBtn = t.closest('button[aria-label^="更多操作"]');
      if (moreBtn && isMainPostMore(moreBtn)) watchNativeMenu();
    }, true);
    injectNativeCommentButtons();
    new MutationObserver(scheduleNativeScan).observe(document.body, {
      childList: true, subtree: true
    });
  }

  function openOriginal() {
    if (!view || !view.topic) return;
    window.open('/forum/post/' + encodeURIComponent(view.topic.id), '_blank', 'noopener');
  }

  // ============================ 6.3 发表回复 ============================

  function growComposer(ta) {
    if (!ta) return;
    if (composerEditor) { composerEditor.autoGrow(); return; }
    ta.style.height = 'auto';
    ta.style.height = Math.min(140, Math.max(56, ta.scrollHeight)) + 'px';
  }

  /** 点某一楼的「回复」：把发送目标指向它，输入框提示改为回复 @某人 */
  function startReply(btn) {
    if (!view || !view.topic || !btn) return;
    const no = Number(btn.dataset.no) || 0;
    if (!no) return;
    view.replyTo = { no: no, name: (btn.dataset.name || '').trim() };
    paintReplyTarget();
    const ta = root && root.querySelector('[data-role="composer"]');
    if (ta) {
      if (composerEditor) composerEditor.focusEnd();
      else ta.focus();
    }
  }

  function cancelReply() {
    if (!view) return;
    view.replyTo = null;
    paintReplyTarget();
  }

  /** 同步输入框上方的「回复 @某人」提示条 */
  function paintReplyTarget() {
    if (!root) return;
    const bar = root.querySelector('[data-role="composer-target"]');
    const nameEl = root.querySelector('[data-role="composer-target-name"]');
    const target = view && view.replyTo;
    if (bar) bar.hidden = !target;
    if (nameEl) {
      nameEl.textContent = target ? (target.name ? '@' + target.name : '#' + target.no) : '';
    }
    if (composerFull) fillComposerFullHeader();
  }

  /** 发送按钮 / 输入框的进行中状态 */
  function setSendBusy(busy) {
    if (!root) return;
    const btn = root.querySelector('[data-act="submit"]');
    const box = root.querySelector('.pco-composer-box');
    if (btn) {
      btn.disabled = busy;
      btn.classList.toggle('is-busy', busy);
      btn.textContent = busy ? '发送中' : '回复';
    }
    if (box) box.classList.toggle('is-sending', busy);
  }

  /** 从发布接口的返回值里尽力取出新回复的 id / 楼层号 */
  function createdPostOf(res) {
    if (!res || typeof res !== 'object') return null;
    const post = res.post || (res.item && res.item.post) ||
      (res.submission && res.submission.post) || null;
    const src = post || res;
    const id = src.id || res.postId || '';
    const no = src.postNumber || res.postNumber || '';
    if (!id && !no) return null;
    return {
      id: String(id || ''),
      no: no ? String(no) : '',
      // 响应里带了完整回复时可以直接并进列表，省掉一次整表重拉
      post: post && post.id ? post : null
    };
  }

  /** 从发布响应里取审核状态：不同版本可能放在 status / submission.status / post.status */
  function publishStatusOf(res) {
    if (!res || typeof res !== 'object') return '';
    const raw = res.status ||
      (res.submission && res.submission.status) ||
      (res.post && res.post.status) ||
      (res.item && (res.item.status || (res.item.post && res.item.post.status))) ||
      (res.moderation && res.moderation.status) || '';
    return String(raw).toUpperCase();
  }

  /**
   * 发送成功的连贯动画：把输入的文字收成一个「聊天气泡」——宽度先贴合文字本身，
   * 落到新评论位置时再展开到评论区能给的宽度；头像与昵称在飞行途中一起滑入。
   * 返回 null 表示当前环境不适合做（减弱动效、没有内容、量不到尺寸）。
   */
  function beginSendFlight() {
    if (!root || reducedMotion()) return null;
    const box = root.querySelector('.pco-composer-box');
    const host = composerInput();
    if (!box || !host) return null;
    const editorRect = host.getBoundingClientRect();
    if (!editorRect.width || !editorRect.height) return null;
    const html = host.innerHTML || '';
    if (!html.trim()) return null;

    // 评论正文一栏最多能有多宽：气泡的起始宽度不超过它，展开时就不会反过来变窄
    const inner = activePane() && activePane().innerEl;
    const innerW = inner ? inner.getBoundingClientRect().width : 0;
    const cap = Math.max(160, Math.round(innerW ? innerW - 48 : editorRect.width));

    const ghost = document.createElement('div');
    ghost.className = 'pco-send-ghost is-waiting';
    ghost.innerHTML =
      '<div class="pco-send-ghost-body">' +
        '<div class="pco-send-ghost-gutter"><span class="pco-send-ghost-avatar"></span></div>' +
        '<div class="pco-send-ghost-main">' +
          '<div class="pco-send-ghost-head">' +
            '<span class="pco-send-ghost-name"></span>' +
            '<span class="pco-send-ghost-time"></span>' +
          '</div>' +
          '<div class="pco-composer-box pco-send-ghost-box">' +
            '<div class="pco-editor pco-send-ghost-editor"></div>' +
            '<span class="pco-send-ghost-status"></span>' +
          '</div>' +
        '</div>' +
      '</div>';
    ghost.querySelector('.pco-send-ghost-editor').innerHTML = html;

    // 先离屏按 max-content 量出「文字本身」的宽高，再把气泡摆回输入框里文字的位置
    ghost.style.left = '-99999px';
    ghost.style.top = '0px';
    ghost.style.width = 'max-content';
    ghost.style.maxWidth = cap + 'px';
    // 飞行层必须挂在 #pco-root 下：shell 有 transform + overflow，
    // fixed 元素挂在里面会被当成相对 shell 定位并且被裁掉
    root.appendChild(ghost);
    const natural = ghost.getBoundingClientRect();
    ghost.style.maxWidth = '';
    ghost.style.left = Math.round(editorRect.left) + 'px';
    ghost.style.top = Math.round(editorRect.top) + 'px';
    // +1px 吸收亚像素取整，避免起始宽度差一点又折一行
    ghost.style.width = Math.ceil(natural.width) + 1 + 'px';

    // 真身先藏起来但保留占位，飞行结束后再清空恢复，避免布局在动画中跳动
    box.style.visibility = 'hidden';
    return { ghost: ghost, rect: ghost.getBoundingClientRect(), box: box };
  }

  /** 飞行层右下角的小状态字：审核期间明确告诉用户「还在审核」，通过后自动飞过去 */
  function setFlightStatus(flight, text) {
    if (!flight || !flight.ghost) return;
    const ghost = flight.ghost;
    const el = ghost.querySelector('.pco-send-ghost-status');
    if (!el) return;
    el.textContent = text || '';
    if (!text) return;
    // 气泡宽度是按正文量出来的，可能比状态字还窄：按状态字所需宽度补足，避免被裁
    const need = Math.ceil(el.getBoundingClientRect().width) + 8 * 2 + 11;
    if (need > ghost.getBoundingClientRect().width) ghost.style.width = need + 'px';
  }

  /** 收尾：清掉输入框内容并恢复输入区（此时内容已经交给飞行层） */
  function clearComposerAfterSend(ta) {
    if (composerEditor) composerEditor.clear();
    else if (ta) ta.innerHTML = '';
    if (ta) growComposer(ta);
    if (view) view.replyTo = null;
    paintReplyTarget();
    insertPoint = null;
  }

  /**
   * 把飞行层落到新评论的位置：气泡从「文字宽度」展开到评论区宽度，头像与昵称
   * 同时从左侧滑入，位移只补间 transform，宽度单独补间 width；落点后移除飞行层、
   * 显形目标并短暂高亮。全程同一时刻只有一个可见元素。
   */
  function landSendFlight(flight, target) {
    const restoreBox = () => {
      if (flight && flight.box && flight.box.isConnected) flight.box.style.visibility = '';
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    if (!flight) {
      if (target) flashComment(target);
      return Promise.resolve();
    }

    const ghost = flight.ghost;
    ghost.classList.remove('is-waiting');
    // 开始飞行时把「审核中」小字收掉，别跟着气泡一起飞过去
    setFlightStatus(flight, '');

    // 没落到具体评论（比如进了审核队列）：原地淡出，不做长距离飞行
    if (!target) {
      ghost.style.transition = 'opacity ' + sec(0.18) + ' ease';
      ghost.style.opacity = '0';
      return wait(200 / animSpeed).then(() => {
        if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
        restoreBox();
      });
    }

    const to = target.getBoundingClientRect();
    const from = flight.rect;
    // 目标在飞行期间不能可见，否则会出现「两个元素同时在」
    target.style.visibility = 'hidden';

    // 头像 / 昵称 / 时间直接取自这条新评论，飞行途中就位后与列表里的完全一致
    const avatarNode = target.querySelector('.pco-avatar');
    const nameNode = target.querySelector('.pco-comment-name');
    const timeNode = target.querySelector('.pco-comment-time');
    const gutter = ghost.querySelector('.pco-send-ghost-gutter');
    const avatar = ghost.querySelector('.pco-send-ghost-avatar');
    const head = ghost.querySelector('.pco-send-ghost-head');
    const nameEl = ghost.querySelector('.pco-send-ghost-name');
    const timeEl = ghost.querySelector('.pco-send-ghost-time');
    if (avatar && avatarNode) avatar.appendChild(avatarNode.cloneNode(true));
    if (nameEl && nameNode) nameEl.textContent = nameNode.textContent;
    if (timeEl && timeNode) timeEl.textContent = timeNode.textContent;
    const hasHead = !!(avatarNode || nameNode);

    const ease = 'var(--pco-move)';
    const dur = sec(SEND_FLY_MS / 1000);
    const dx = to.left - from.left;
    const dy = to.top - from.top;

    // 起点：气泡贴合文字宽度、头像栏与昵称行为 0；终点：评论区宽度 + 头像/昵称就位
    ghost.style.transformOrigin = 'top left';
    ghost.style.transform = 'translate(0px, 0px)';
    void ghost.offsetWidth;
    ghost.style.transition =
      'transform ' + dur + ' ' + ease +
      ', width ' + dur + ' ' + ease +
      ', opacity ' + sec(0.16) + ' ease ' + sec(SEND_FLY_MS / 1000 - 0.06);
    ghost.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)';
    ghost.style.width = Math.round(to.width) + 'px';
    ghost.style.opacity = '0';

    // 头像栏从 0 撑开到 30 + 10（与评论里头像 + 间距一致），气泡里的文字随之前移
    if (gutter) {
      gutter.style.transition = 'width ' + dur + ' ' + ease + ' ' + sec(0.06);
      gutter.style.width = hasHead ? '40px' : '0px';
    }
    if (avatar) {
      avatar.style.transition = 'opacity ' + sec(0.26) + ' ease ' + sec(0.1) +
        ', transform ' + dur + ' ' + ease + ' ' + sec(0.06);
      avatar.style.opacity = hasHead ? '1' : '0';
      avatar.style.transform = 'none';
    }
    if (head) {
      head.style.transition = 'height ' + dur + ' ' + ease + ' ' + sec(0.04) +
        ', opacity ' + sec(0.24) + ' ease ' + sec(0.1);
      head.style.height = hasHead ? '19px' : '0px';
      head.style.opacity = hasHead ? '1' : '0';
    }

    return new Promise((resolve) => {
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
        restoreBox();
        if (target.isConnected) {
          target.style.visibility = '';
          flashComment(target);
        }
        resolve();
      };
      ghost.addEventListener('transitionend', (e) => {
        if (e.target === ghost && e.propertyName === 'transform') end();
      });
      setTimeout(end, Math.round(SEND_FLY_MS / animSpeed) + 140);
    });
  }

  /** 按 id 单独拉一条回复；没公开 / 未过审时接口会失败，这里直接当作没找到 */
  async function fetchPostById(postId) {
    if (!postId) return null;
    const signal = current && current.controller && current.controller.signal;
    try {
      const res = await fetchJson('/api/v1/posts/' + encodeURIComponent(postId), signal);
      const post = res && (res.post || (res.item && res.item.post) || res);
      return post && post.id ? post : null;
    } catch (err) {
      return null;
    }
  }

  /** 回复去重键：楼层号优先（同一条回复在不同响应里可能 id 不同） */
  function postKey(post) {
    if (!post) return '';
    if (post.postNumber != null) return 'n' + post.postNumber;
    return post.id ? 'i' + post.id : '';
  }

  /** 归一化文本：用于按内容认领刚发出的那条回复（服务端不回 id 时的兜底） */
  function normalizeText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  /** 把单条（或一批）新回复并进当前列表，已经存在的跳过，并立刻重渲染 */
  function mergePosts(list) {
    if (!view || !view.posts || !list || !list.length) return 0;
    const items = view.posts.items || [];
    const seen = new Set(items.map(postKey));
    let added = 0;
    list.forEach((post) => {
      const key = postKey(post);
      if (!post || !key || seen.has(key)) return;
      seen.add(key);
      items.push(post);
      added += 1;
    });
    if (added) {
      view.posts.items = items;
      applyPosts(view.topic, view.posts);
    }
    return added;
  }

  /** 只补第一页：比整表重拉便宜得多，用于发布后确认新回复是否已经进列表 */
  async function mergeFirstPage(topicId, sort) {
    const signal = current && current.controller && current.controller.signal;
    try {
      const page = await fetchJson(postsUrl(topicId, sort, COMMENT_PAGE), signal);
      if (!root || !view || (current && current.id !== topicId)) return;
      mergePosts((page && page.items) || []);
    } catch (err) {
      // 补页失败不影响定位流程，后面还有整表重拉兜底
    }
  }

  /** 在已渲染的列表里定位并返回元素（找不到时记下待定位，等下一次渲染） */
  function landOnTarget(target) {
    if (!target) return null;
    const no = target.postNumber ? String(target.postNumber) : '';
    const el = locateComment(no, target.id, false);
    if (!el && view) {
      // 这一轮渲染被推迟（含重媒体的开合动画）时，等下次渲染再定位
      view.pendingLocate = { no: no, id: target.id, flash: true };
    }
    return { el: el };
  }

  /**
   * 在当前列表里认领刚发出的那条回复：
   * 先按响应 id / 楼层号，再按内容（只接受发布快照之后新增、正文一致的条目）。
   * 一条都对不上就返回 null，调用方必须按「还没公开」处理，绝不盲取。
   */
  function matchCreatedPost(items, before, created, markdown) {
    const list = items || [];
    if (created && created.id) {
      const hit = list.find((p) => p && String(p.id) === created.id);
      if (hit) return hit;
    }
    if (created && created.no) {
      const hit = list.find((p) => p && String(p.postNumber) === created.no);
      if (hit) return hit;
    }
    const wantText = normalizeText(markdown);
    if (!wantText) return null;
    // 正文里可能带 markdown 语法（**加粗**、`代码`），渲染后的纯文本不含这些符号
    const loose = (str) => normalizeText(str).replace(/[`*_~#>\[\]()!|]/g, '');
    const wantLoose = loose(wantText);
    const fresh = list.filter((p) => {
      if (!p) return false;
      const key = postKey(p);
      if (!key || before.has(key) || before.has(String(p.postNumber))) return false;
      const text = normalizeText(plainText(p.cookedHtml));
      return text === wantText || loose(text) === wantLoose;
    });
    if (!fresh.length) return null;
    // 同内容连发时取楼层号最大的一条（最新那条）
    fresh.sort((a, b) => (Number(b.postNumber) || 0) - (Number(a.postNumber) || 0));
    return fresh[0];
  }

  /**
   * 审核中：飞行层停在输入框上保持加载态，按间隔轮询这条回复是否已经公开；
   * 一旦查到就返回它（由调用方接着播放飞行落位），超时返回 null。
   */
  async function awaitPublicPost(topicId, before, created, markdown) {
    const deadline = Date.now() + REVIEW_WAIT_MS;
    let gap = REVIEW_POLL_MS;
    let round = 0;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, gap));
      if (!root || !view || (current && current.id !== topicId)) return null;
      round += 1;

      if (created && created.id) {
        const post = await fetchPostById(created.id);
        if (post) {
          mergePosts([post]);
          const hit = matchCreatedPost((view.posts && view.posts.items) || [], before, created, markdown);
          if (hit) return landOnTarget(hit);
        }
      }
      // 列表轮询比单条查询贵，隔一轮查一次
      if (round % 2 === 1) {
        await mergeFirstPage(topicId, view.sort);
        if (!root || !view) return null;
        const hit = matchCreatedPost((view.posts && view.posts.items) || [], before, created, markdown);
        if (hit) return landOnTarget(hit);
      }
      // 等待越久查得越稀，避免长时间审核把站点接口刷爆
      gap = Math.min(6000, gap + 500);
    }
    return null;
  }

  /**
   * 发布成功后找到并定位这条新回复。按成本从低到高：
   * 响应自带完整回复 → 按 id 单取 → 补第一页 → 整表重拉 → 半秒后再补第一页。
   * 不能确定是哪条时返回 null，调用方必须按「已提交但未显示」处理。
   */
  async function refreshAndLocate(topicId, before, created, markdown) {
    if (!view) return null;

    const pick = () => matchCreatedPost((view.posts && view.posts.items) || [], before, created, markdown);

    // 1) 响应里带了完整的新回复：并进列表即可，连请求都不用发
    if (created && created.post) {
      mergePosts([created.post]);
      const hit = pick();
      if (hit) return landOnTarget(hit);
    }
    // 2) 只有 id：单独取这一条（未过审时接口会失败，当作还没公开）
    if (created && created.id) {
      const post = await fetchPostById(created.id);
      if (post) {
        mergePosts([post]);
        const hit = pick();
        if (hit) return landOnTarget(hit);
      }
    }
    // 3) 补第一页，把新出现的并进现有列表
    await mergeFirstPage(topicId, view.sort);
    if (!root || !view) return null;
    let hit = pick();
    if (hit) return landOnTarget(hit);

    // 4) 整表重拉一次（站点批量列表可能有写入延迟）
    await loadComments(topicId, view.sort, true);
    if (!root || !view) return null;
    hit = pick();
    if (hit) return landOnTarget(hit);

    // 5) 再给站点半秒
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!root || !view) return null;
    await mergeFirstPage(topicId, view.sort);
    hit = pick();
    return hit ? landOnTarget(hit) : null;
  }

  async function submitComment() {
    if (!view || !view.topic || view.commentBusy) return;
    if (aiBusy) { toast('AI 正在生成，等它写完再发送'); return; }
    const ta = root && root.querySelector('[data-role="composer"]');
    if (!ta) return;

    const markdown = composerEditor
      ? composerEditor.getMarkdown()
      : String(ta.textContent || '').trim();
    if (!markdown) {
      ta.focus();
      toast('先写点内容再发送', 'err');
      return;
    }
    if (markdown.length > 4000) {
      toast('回复最多 4000 字，先精简一下', 'err');
      return;
    }

    const topicId = view.topic.id;
    view.commentBusy = true;
    setSendBusy(true);
    // 发布前记住已有楼层：服务端不回新帖信息时用差集找出这条回复
    const before = new Set(((view.posts && view.posts.items) || [])
      .map((p) => String(p && p.postNumber)));

    let flight = null;
    let published = false;
    try {
      // 与站点回复编辑器一致的请求体：topicId + markdown；未指定楼层时回主楼
      const res = await apiSend('/posts', 'POST', {
        topicId: topicId,
        markdown: markdown,
        replyToPostNumber: (view.replyTo && view.replyTo.no) || 1
      });

      const status = publishStatusOf(res);
      if (/REJECT|FAILED/.test(status)) {
        // 审核没过：保留已输入内容，用户改一改就能再发
        toast('回复未通过审核，换个说法再试试', 'err');
        return;
      }
      published = true;
      // 审核中：这条回复还没公开，但动画不能消失——飞行层停在输入框上继续转圈，
      // 等审核通过（列表里能查到）后再连贯地飞到它自己的位置
      const waiting = /PENDING|REVIEW|MODERAT|FLAG|HOLD/.test(status);

      // 全屏编辑时先收回侧栏，飞行层才有稳定的起点
      if (composerFull) toggleComposerFull(false, true);
      flight = beginSendFlight();
      clearComposerAfterSend(ta);
      if (waiting) setFlightStatus(flight, '审核中…');

      // 发布后要定位这条新回复：先清掉关键词筛选，否则新回复可能被过滤掉
      if (view && view.keyword) {
        view.keyword = '';
        const filter = activePane() && activePane().filterEl;
        if (filter) filter.value = '';
      }

      // 先等列表刷新完再飞：整个等待期飞行层留在输入区，就是「发送中 / 审核中」的样子
      const created = createdPostOf(res);
      let found = null;
      try {
        found = await refreshAndLocate(topicId, before, created, markdown);
        if (!found && waiting) found = await awaitPublicPost(topicId, before, created, markdown);
      } catch (err) {
        // 定位失败不代表没发出去：走下面「已提交但没显示」的收尾，别让飞行层突然消失
        found = null;
      }
      await landSendFlight(flight, found ? found.el : null);
      if (!found) {
        // 评论没进列表：可能还在审核 / 站点还没写进列表，不能报「已发布」
        toast(waiting
          ? '回复仍在审核中，通过后重新打开浮层就能看到'
          : '回复已提交，列表里还没显示（可能还在审核），稍后重新打开浮层看看');
        return;
      }

      if (view && view.topic) {
        view.topic.replyCount = (Number(view.topic.replyCount) || 0) + 1;
        if (countEl) countEl.textContent = fmtCount(view.topic.replyCount);
        paintRail();
      }
      toast(waiting ? '审核通过，回复已发布' : '回复已发布');
    } catch (err) {
      // 已经发出去之后才出错（刷新 / 动画）：不能报「回复失败」，内容也不该退回输入框
      if (published) {
        // 让飞行层按正常收尾淡出，别让它在半途突然消失
        try {
          await landSendFlight(flight, null);
        } catch (e) {
          if (flight && flight.ghost && flight.ghost.parentNode) {
            flight.ghost.parentNode.removeChild(flight.ghost);
          }
          if (flight && flight.box && flight.box.isConnected) flight.box.style.visibility = '';
        }
        toast('回复已发布，列表暂时没刷新出来，重新打开浮层即可看到');
        return;
      }
      let msg = err.message;
      if (err.status === 401) msg = '请先登录后再发表回复';
      else if (err.status === 403) {
        // 优先展示站点返回的具体原因，避免所有 403 都被误判成「账号不能回复」
        const detail = err.data && (err.data.message || err.data.code || err.data.reasonCode);
        if (err.data && err.data.code === 'CROSS_SITE_REQUEST_FORBIDDEN') {
          msg = '请求来源被站点拒绝，请刷新页面后重试';
        } else {
          msg = detail || '当前账号暂时不能回复这个帖子';
        }
      } else if (err.status === 422) msg = '内容未通过校验或审核';
      toast('回复失败：' + msg, 'err');
      // 失败：撤掉飞行层，把输入框原样还回来（内容一直没清，可直接重发）
      if (flight) {
        if (flight.ghost.parentNode) flight.ghost.parentNode.removeChild(flight.ghost);
        if (flight.box && flight.box.isConnected) flight.box.style.visibility = '';
      }
    } finally {
      if (view) view.commentBusy = false;
      setSendBusy(false);
    }
  }

  /** 取评论纯文本，用于关键词筛选 */
  function plainText(html) {
    if (!html) return '';
    const box = document.createElement('div');
    box.innerHTML = html;
    return box.textContent || '';
  }

  /**
   * 回复排序：排序在浮层里做，热度并列时也保持确定顺序。
   * hot 按点赞数从多到少，热度一样时最新的在前；latest / earliest 按楼层号。
   * 同时按 id / 楼层号去重，避免补页或本地补插后同一条回复出现两次。
   */
  function orderComments(items, sort) {
    const seen = new Set();
    const list = [];
    (items || []).forEach((post) => {
      if (!post) return;
      const key = postKey(post);
      if (!key || seen.has(key)) return;
      seen.add(key);
      list.push(post);
    });
    const no = (p) => Number(p.postNumber) || 0;
    const likes = (p) => Number(p.likeCount) || 0;
    if (sort === 'earliest') return list.sort((a, b) => no(a) - no(b));
    if (sort === 'latest') return list.sort((a, b) => no(b) - no(a));
    return list.sort((a, b) => (likes(b) - likes(a)) || (no(b) - no(a)));
  }

  function renderComments(topic, posts, mentionMap, pane) {
    const p = pane || activePane();
    if (!root || !p) return;
    const state = p.view || view;
    if (p.countEl) p.countEl.textContent = fmtCount(topic.replyCount);

    const inner = p.innerEl;
    if (!inner) return;
    // 首屏之后的重渲染（补页、排序、发布）不再重播入场动画，否则整列会闪一下
    const hadContent = inner.children.length > 0;

    if (!posts) {
      if (p.el) p.el.classList.add('is-side-error');
      return;
    }
    if (p.el) {
      p.el.classList.remove('is-side-error');
      p.el.classList.add('is-side-loaded');
    }

    const all = posts.items || [];
    const shown = state && state.showAll ? all : all.slice(0, COMMENT_LIMIT);
    const keyword = state && state.keyword ? state.keyword.toLowerCase() : '';
    const filtered = keyword ? shown.filter((post) => {
      const name = (post.author && post.author.username) || '';
      return name.toLowerCase().indexOf(keyword) !== -1 ||
        plainText(post.cookedHtml).toLowerCase().indexOf(keyword) !== -1;
    }) : shown;
    const items = orderComments(filtered, state ? state.sort : 'hot');

    if (!items.length) {
      inner.innerHTML = '<div class="pco-comments-empty">' +
        (keyword ? '没有匹配「' + esc(state.keyword) + '」的回复' : '还没有回复，来抢沙发吧') +
      '</div>';
      paintCommentsFoot(p);
      return;
    }

    // 按 replyToPostNumber 把回复挂回父楼，正常呈现「评论 - 回复」的层级
    const byNumber = new Map();
    const childrenOf = new Map();
    const roots = [];
    if (!keyword) {
      items.forEach((post) => byNumber.set(Number(post.postNumber), post));
      items.forEach((post) => {
        const parentNo = Number(post.replyToPostNumber) || 1;
        const parent = parentNo > 1 ? byNumber.get(parentNo) : null;
        if (parent && parent !== post) {
          if (!childrenOf.has(parent)) childrenOf.set(parent, []);
          childrenOf.get(parent).push(post);
        } else {
          roots.push(post);
        }
      });
    }

    let seq = 0;
    const rendered = new Set();
    const renderComment = (post, depth) => {
      const a = post.author || {};
      const aHref = profileHref(a);
      const aName = userName(a) || (a.id ? shortMentionId(a.id) : '已删除用户');
      const body = post.deleted
        ? '<p class="pco-empty">这条回复已被删除</p>'
        : (post.cookedHtml || '');
      const parentNo = Number(post.replyToPostNumber) || 1;
      // 父楼被折叠、不在当前列表里时不显示「回复」，避免指错人
      const parent = parentNo > 1 ? byNumber.get(parentNo) : null;
      const replyTo = parent && parent !== post
        ? '<div class="pco-comment-replyto">回复 <span>@' +
            esc(userName(parent.author) || shortMentionId(parent.author && parent.author.id)) +
            '</span></div>'
        : '';
      const liked = !!(post.viewerState && post.viewerState.liked);
      const likeBtn = post.deleted ? '' :
        '<button type="button" class="pco-comment-like' + (liked ? ' is-on' : '') + '"' +
          ' data-act="comment-like" data-id="' + esc(post.id || '') + '"' +
          ' data-no="' + esc(post.postNumber || '') + '"' +
          ' aria-pressed="' + (liked ? 'true' : 'false') + '"' +
          ' title="' + (liked ? '取消点赞' : '点赞') + '">' +
          icon('heart', 12) +
          '<span data-role="comment-like-count">' + esc(fmtCount(post.likeCount)) + '</span>' +
        '</button>';
      const avatarLink = aHref
        ? '<a class="pco-comment-avatar" href="' + esc(aHref) + '"' +
            ' aria-label="打开 ' + esc(aName) + ' 的个人主页">' +
            avatarHtml(a, 'pco-avatar pco-avatar--sm') + '</a>'
        : avatarHtml(a, 'pco-avatar pco-avatar--sm');
      const nameLink = aHref
        ? '<a class="pco-comment-name" href="' + esc(aHref) + '">' + esc(aName) + '</a>'
        : '<span class="pco-comment-name">' + esc(aName) + '</span>';
      return '<article class="pco-comment' + (depth ? ' pco-comment--child' : '') +
          '" style="--i:' + (seq++) + '"' +
          ' data-role="comment" data-id="' + esc(post.id || '') + '"' +
          ' data-no="' + esc(post.postNumber || '') + '">' +
        avatarLink +
        '<div class="pco-comment-main">' +
          '<div class="pco-comment-head">' +
            nameLink +
            badgeHtml(a, true) +
            '<span class="pco-comment-time">' + esc(timeAgo(post.createdAt)) + '</span>' +
          '</div>' +
          replyTo +
          '<div class="pco-md pco-md--sm">' + body + '</div>' +
          '<div class="pco-comment-foot">' +
            likeBtn +
            (post.pinned ? '<span class="pco-comment-pin">置顶</span>' : '') +
            '<span class="pco-comment-no">#' + esc(post.postNumber || '') + '</span>' +
            (post.postNumber
              ? '<button type="button" class="pco-comment-reply" data-act="reply-comment"' +
                  ' data-no="' + esc(post.postNumber) + '"' +
                  ' data-name="' + esc(userName(a) || shortMentionId(a.id)) + '">回复</button>'
              : '') +
            (post.deleted || !post.id ? '' :
              '<button type="button" class="pco-comment-more" data-act="comment-menu"' +
                ' data-id="' + esc(post.id) + '" data-no="' + esc(post.postNumber || '') + '"' +
                ' aria-haspopup="menu" aria-expanded="false" title="更多操作">' +
                icon('more', 14) + '</button>') +
          '</div>' +
        '</div>' +
      '</article>';
    };

    // 最深缩进 3 层：再深的回复并到同一层，免得侧栏被挤窄；rendered 防环
    const renderBranch = (post, depth) => {
      const no = Number(post.postNumber);
      if (rendered.has(no)) return '';
      rendered.add(no);
      const kids = childrenOf.get(post) || [];
      const html = renderComment(post, depth);
      if (!kids.length) return html;
      const nextDepth = Math.min(depth + 1, 3);
      const inner2 = kids.map((kid) => renderBranch(kid, nextDepth)).join('');
      return html + (depth < 3 ? '<div class="pco-comment-children">' + inner2 + '</div>' : inner2);
    };

    // 回复里的视频同样先离屏换成占位层，再连同「查看所有评论」一起搬入
    const holder = document.createElement('div');
    holder.innerHTML = stripMediaSources(
      (keyword ? items : roots).map((post) => renderBranch(post, 0)).join('')
    );

    // 首屏先渲染，底部「正在加载完整评论」由 paintCommentsFoot 统一维护
    prepareVideoFacades(holder);
    teardownMedia(inner);
    if (hadContent) inner.classList.add('pco-quiet');
    inner.innerHTML = '';
    while (holder.firstChild) inner.appendChild(holder.firstChild);
    restoreAudioSources(inner);
    renderMath(inner);

    localizeMentions(inner, mentionMap);
    deferHeavyMedia(inner);
    paintCommentsFoot(p);

    // 发布后的定位如果赶上了这次重渲染，就在这里补上
    if (state && state.pendingLocate) {
      const target = state.pendingLocate;
      state.pendingLocate = null;
      locateComment(target.no, target.id, target.flash, p);
    }
  }

  /** 按楼层号 / id 在当前回复列表里定位 post（浮层只认 view.posts 这一份数据） */
  function findCommentPost(no, id) {
    const items = (view && view.posts && view.posts.items) || [];
    return items.find((p) => p && ((id && p.id === id) ||
      (no && String(p.postNumber) === String(no)))) || null;
  }

  /** 在 DOM 里找某条评论；楼层号优先，id 兜底 */
  function findCommentEl(no, id, pane) {
    const p = pane || activePane();
    const inner = p && p.innerEl;
    if (!inner) return null;
    const nodes = inner.querySelectorAll('[data-role="comment"]');
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (no && node.getAttribute('data-no') === String(no)) return node;
      if (id && node.getAttribute('data-id') === id) return node;
    }
    return null;
  }

  /** 把评论滚到回复区可视范围中间；只动容器 scrollTop，不带动整页 */
  function scrollCommentIntoView(el, pane) {
    const p = pane || activePane();
    const box = p && p.commentsEl;
    if (!box || !el) return;
    const boxRect = box.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta = elRect.top - boxRect.top;
    const top = box.scrollTop + delta - Math.max(12, (box.clientHeight - elRect.height) / 2);
    box.scrollTop = Math.max(0, Math.round(top));
  }

  /** 定位后的短暂强调：只闪背景，不改尺寸，不会推动列表 */
  function flashComment(el) {
    if (!el) return;
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
    setTimeout(() => {
      if (el && el.isConnected) el.classList.remove('is-flash');
    }, LOCATE_FLASH_MS / animSpeed);
  }

  /**
   * 定位到某条评论：展开它所有被折叠的父楼（当前版本楼中楼默认全展开，
   * 这里为后续折叠能力预留），滚动到视野中间，可选短暂高亮。
   * 返回命中的元素，没找到就是 null。
   */
  function locateComment(no, id, flash, pane) {
    const p = pane || activePane();
    const el = findCommentEl(no, id, p);
    if (!el) return null;
    // 祖先里有折叠容器就先展开，避免定位到看不见的地方
    let node = el.parentElement;
    while (node && node !== root) {
      if (node.hidden) node.hidden = false;
      if (node.classList && node.classList.contains('is-collapsed')) {
        node.classList.remove('is-collapsed');
      }
      node = node.parentElement;
    }
    scrollCommentIntoView(el, p);
    if (flash) flashComment(el);
    return el;
  }

  /** 只刷新这一条评论的点赞外观，不重渲染整列，避免计数闪动与入场动画重播 */
  function paintCommentLike(btn, post) {
    if (!btn || !post) return;
    const liked = !!(post.viewerState && post.viewerState.liked);
    btn.classList.toggle('is-on', liked);
    btn.setAttribute('aria-pressed', liked ? 'true' : 'false');
    btn.title = liked ? '取消点赞' : '点赞';
    const num = btn.querySelector('[data-role="comment-like-count"]');
    if (num) num.textContent = fmtCount(post.likeCount);
  }

  /** 评论点赞：先乐观更新，再写回站点；失败（含未登录）回滚并提示 */
  async function toggleCommentLike(btn) {
    if (!view || !btn) return;
    const post = findCommentPost(btn.getAttribute('data-no'), btn.getAttribute('data-id'));
    if (!post || !post.id) return;
    if (!view.commentLikeBusy) view.commentLikeBusy = new Set();
    if (view.commentLikeBusy.has(post.id)) return;

    const prevLiked = !!(post.viewerState && post.viewerState.liked);
    const prevCount = Number(post.likeCount) || 0;
    const next = !prevLiked;

    post.viewerState = post.viewerState || {};
    post.viewerState.liked = next;
    post.likeCount = Math.max(0, prevCount + (next ? 1 : -1));
    paintCommentLike(btn, post);
    view.commentLikeBusy.add(post.id);

    try {
      const res = await apiSend('/posts/' + encodeURIComponent(post.id) + '/like',
        next ? 'PUT' : 'DELETE');
      // 服务端有明确返回值时以它为准（PUT 返回帖子；DELETE 可能只返回本地推算）
      if (res && typeof res === 'object') {
        const serverLiked = typeof res.liked === 'boolean' ? res.liked :
          (res.viewerState && typeof res.viewerState.liked === 'boolean' ? res.viewerState.liked : null);
        if (serverLiked !== null) post.viewerState.liked = serverLiked;
        if (typeof res.likeCount === 'number') post.likeCount = Math.max(0, res.likeCount);
        if (btn.isConnected) paintCommentLike(btn, post);
      }
    } catch (err) {
      post.viewerState.liked = prevLiked;
      post.likeCount = prevCount;
      if (btn.isConnected) paintCommentLike(btn, post);
      let msg = '点赞失败：' + err.message;
      if (err.status === 401) msg = '请先登录后再点赞';
      else if (err.status === 403) msg = '当前账号不能点赞这条回复';
      toast(msg, 'err');
    } finally {
      if (view) view.commentLikeBusy.delete(post.id);
    }
  }

  // ---------------------------- 评论操作菜单 ----------------------------

  /** 菜单当前指向的 post：菜单节点上存了 id / 楼层号，重渲染后仍能找回 */
  function currentMenuPost() {
    const menu = root && root.querySelector('[data-role="comment-menu"]');
    if (!menu || menu.hidden || !view) return null;
    return findCommentPost(menu.dataset.postNo, menu.dataset.postId);
  }

  /** 按站点 ForumPostOverflowActions 的回复项顺序与能力位拼菜单 */
  function commentMenuHtml(post) {
    const caps = post.viewerCapabilities || {};
    const items = [];
    if (caps.canEdit) items.push({ act: 'cm-edit', label: '编辑' });
    if (Number(post.currentRevision) > 1) items.push({ act: 'cm-revisions', label: '历史版本' });
    if (caps.canPin) items.push({ act: 'cm-pin', label: post.pinned ? '取消置顶' : '置顶' });
    // 站点能力位叫 canSelectAnswer；只有这条回复当前被采纳时才出现「取消采纳」
    const canUnselect = caps.canUnselectAnswer === true ||
      (caps.canSelectAnswer === true && !!(post.viewerState && post.viewerState.selectedAnswer));
    if (canUnselect) items.push({ act: 'cm-unselect', label: '取消采纳' });
    // 分享为图片挂在每条评论上：长图保留完整正文，卡片按内容收高（上限 3:4）
    if (!post.deleted) {
      items.push({ act: 'cm-share-long', label: '分享为长图' });
      items.push({ act: 'cm-share-card', label: '分享为卡片' });
    }
    // 举报始终在菜单里：自己的内容 / 当前不可举报时与站点一样展示为不可用
    items.push({
      act: 'cm-report',
      label: caps.canReport === false ? '举报（查看不可用原因）' : '举报',
      disabled: caps.canReport === false,
      title: caps.canReport === false ? '自己的内容或当前不可举报' : ''
    });
    if (caps.canDelete) items.push({ act: 'cm-delete', label: '删除', danger: true });

    return items.map((it) => '<button type="button" role="menuitem" class="pco-menu-item' +
      (it.danger ? ' is-danger' : '') + '" data-act="' + it.act + '"' +
      (it.disabled ? ' disabled aria-disabled="true"' : '') +
      (it.title ? ' title="' + esc(it.title) + '"' : '') + '>' +
      esc(it.label) + '</button>').join('');
  }

  function ensureCommentMenu() {
    let menu = root && root.querySelector('[data-role="comment-menu"]');
    if (menu) return menu;
    menu = document.createElement('div');
    menu.className = 'pco-comment-menu';
    menu.setAttribute('data-role', 'comment-menu');
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    menu.addEventListener('keydown', onCommentMenuKeydown);
    root.appendChild(menu);
    return menu;
  }

  /** 菜单贴着「⋯」按钮展开：右对齐，下面放不下就翻到上方 */
  function placeCommentMenu(btn) {
    const menu = root && root.querySelector('[data-role="comment-menu"]');
    if (!menu || menu.hidden || !btn) return;
    const anchor = btn.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    let left = anchor.right - w;
    left = Math.max(gap, Math.min(left, vw - w - gap));
    let top = anchor.bottom + gap;
    if (top + h > vh - gap) top = Math.max(gap, anchor.top - gap - h);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
  }

  function toggleCommentMenu(btn) {
    if (!root || !view || !btn) return;
    const menu = ensureCommentMenu();
    const post = findCommentPost(btn.getAttribute('data-no'), btn.getAttribute('data-id'));
    if (!post) return;
    if (!menu.hidden && menu.dataset.postId === post.id) {
      closeCommentMenu(true);
      return;
    }
    closeRailMenu();
    closePops();
    menu.dataset.postId = post.id || '';
    menu.dataset.postNo = post.postNumber || '';
    menu._anchor = btn;
    menu.innerHTML = commentMenuHtml(post);
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    placeCommentMenu(btn);
    const first = menu.querySelector('.pco-menu-item:not(:disabled)');
    if (first) first.focus({ preventScroll: true });
  }

  /** 关闭评论菜单；restore 为 true 时把焦点还给入口按钮 */
  function closeCommentMenu(restore) {
    const menu = root && root.querySelector('[data-role="comment-menu"]');
    if (!menu || menu.hidden) return false;
    const anchor = menu._anchor;
    menu.hidden = true;
    menu.dataset.postId = '';
    menu.dataset.postNo = '';
    if (anchor && anchor.isConnected) {
      anchor.setAttribute('aria-expanded', 'false');
      if (restore) anchor.focus({ preventScroll: true });
    }
    return true;
  }

  /** 菜单内键盘导航：上下 / Home / End 在可用项之间移动 */
  function onCommentMenuKeydown(e) {
    const menu = e.currentTarget;
    if (!menu || menu.hidden) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].indexOf(e.key) === -1) return;
    const items = Array.prototype.slice.call(menu.querySelectorAll('.pco-menu-item:not(:disabled)'));
    if (!items.length) return;
    e.preventDefault();
    e.stopPropagation();
    const at = items.indexOf(document.activeElement);
    let next = 0;
    if (e.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % items.length;
    else if (e.key === 'ArrowUp') next = at <= 0 ? items.length - 1 : at - 1;
    else if (e.key === 'End') next = items.length - 1;
    items[next].focus({ preventScroll: true });
  }

  // ---------------------------- 评论操作对话框 ----------------------------

  function dialogHost() {
    return root && root.querySelector('[data-role="comment-dialog"]');
  }

  /** 通用对话框：遮罩 / Esc 关闭，确认按钮带 busy 态，失败保持打开并就地提示 */
  function openCommentDialog(opts) {
    if (!root) return null;
    closeCommentDialog();
    const wrap = document.createElement('div');
    wrap.className = 'pco-dlg';
    wrap.setAttribute('data-role', 'comment-dialog');
    wrap.innerHTML =
      '<div class="pco-dlg-panel" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
        '<div class="pco-dlg-head">' +
          '<h3 class="pco-dlg-title">' + esc(opts.title) + '</h3>' +
          '<button type="button" class="pco-dlg-x" data-act="dlg-close" aria-label="关闭">' + icon('close', 14) + '</button>' +
        '</div>' +
        '<div class="pco-dlg-body">' + (opts.bodyHtml || '') + '</div>' +
        '<div class="pco-dlg-err" data-role="dlg-error" hidden></div>' +
        '<div class="pco-dlg-foot">' +
          '<button type="button" class="pco-dlg-btn" data-act="dlg-cancel">取消</button>' +
          (opts.okText === null ? '' :
            '<button type="button" class="pco-dlg-btn pco-dlg-btn--primary' +
              (opts.danger ? ' is-danger' : '') + '" data-act="dlg-ok">' +
              esc(opts.okText || '确定') + '</button>') +
        '</div>' +
      '</div>';
    wrap._onConfirm = opts.onConfirm || null;
    wrap._restore = document.activeElement;
    root.appendChild(wrap);
    const focusEl = wrap.querySelector('[data-act="dlg-ok"]') ||
      wrap.querySelector('[data-act="dlg-cancel"]');
    if (focusEl) focusEl.focus({ preventScroll: true });
    return wrap;
  }

  function closeCommentDialog(restore) {
    const wrap = dialogHost();
    if (!wrap) return false;
    const back = wrap._restore;
    wrap.remove();
    if (restore && back && back.isConnected) back.focus({ preventScroll: true });
    return true;
  }

  function showDialogError(err) {
    const wrap = dialogHost();
    if (!wrap) return;
    const box = wrap.querySelector('[data-role="dlg-error"]');
    if (!box) return;
    box.hidden = false;
    box.textContent = (err && err.message) || '操作失败，请稍后重试';
  }

  async function runCommentDialog(wrap) {
    if (!wrap || !wrap._onConfirm) return;
    const btn = wrap.querySelector('[data-act="dlg-ok"]');
    const box = wrap.querySelector('[data-role="dlg-error"]');
    if (box) box.hidden = true;
    const label = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.classList.add('is-busy');
      btn.textContent = '处理中…';
    }
    try {
      await wrap._onConfirm();
      if (wrap.isConnected) closeCommentDialog(true);
    } catch (err) {
      if (wrap.isConnected) showDialogError(err);
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.classList.remove('is-busy');
        btn.textContent = label;
      }
    }
  }

  /** 置顶状态只改这一条评论的 badge，避免整列重渲染与入场动画重播 */
  function paintCommentPinned(post) {
    if (!root || !post) return;
    const arts = root.querySelectorAll('[data-role="comment"]');
    for (let i = 0; i < arts.length; i += 1) {
      const art = arts[i];
      if (art.getAttribute('data-id') !== post.id) continue;
      const foot = art.querySelector('.pco-comment-foot');
      if (!foot) return;
      const old = foot.querySelector('.pco-comment-pin');
      if (post.pinned && !old) {
        const badge = document.createElement('span');
        badge.className = 'pco-comment-pin';
        badge.textContent = '置顶';
        const like = foot.querySelector('.pco-comment-like');
        if (like && like.nextSibling) foot.insertBefore(badge, like.nextSibling);
        else foot.insertBefore(badge, foot.firstChild);
      } else if (!post.pinned && old) {
        old.remove();
      }
      return;
    }
  }

  function actionErrorText(err, fallback) {
    if (err && err.status === 401) return '请先登录后再操作';
    return fallback + '：' + ((err && err.message) || '请稍后重试');
  }

  async function toggleCommentPin(post) {
    if (!post) return;
    const next = !post.pinned;
    try {
      await apiSend('/posts/' + encodeURIComponent(post.id) + '/pin', next ? 'PUT' : 'DELETE');
      post.pinned = next;
      paintCommentPinned(post);
      toast(next ? '已置顶' : '已取消置顶');
    } catch (err) {
      toast(actionErrorText(err, next ? '置顶失败' : '取消置顶失败'), 'err');
    }
  }

  async function unselectAnswer(post) {
    if (!post || !view || !view.topic) return;
    try {
      await apiSend('/questions/' + encodeURIComponent(view.topic.id) + '/selected-answer', 'DELETE');
      post.viewerState = post.viewerState || {};
      post.viewerState.selectedAnswer = false;
      toast('已取消采纳');
    } catch (err) {
      toast(actionErrorText(err, '取消采纳失败'), 'err');
    }
  }

  function openDeleteDialog(post) {
    openCommentDialog({
      title: '删除回复',
      bodyHtml: '<p class="pco-dlg-desc">确定删除这条回复吗？</p>',
      okText: '删除',
      danger: true,
      onConfirm: async () => {
        await apiSend('/posts/' + encodeURIComponent(post.id), 'DELETE');
        post.deleted = true;
        if (view && view.topic) {
          view.topic.replyCount = Math.max(0, (Number(view.topic.replyCount) || 0) - 1);
          if (countEl) countEl.textContent = fmtCount(view.topic.replyCount);
          paintRail();
        }
        if (view && view.posts && view.topic) {
          renderComments(view.topic, view.posts, buildMentionMap(view.topic, view.posts));
        }
        toast('回复已删除');
      }
    });
  }

  const REPORT_REASONS = [
    ['SPAM', '垃圾广告或恶意刷屏'],
    ['HARASSMENT', '人身攻击或骚扰'],
    ['PRIVACY', '泄露个人信息'],
    ['OFF_TOPIC', '与当前讨论无关'],
    ['OTHER', '其他需要管理员关注']
  ];

  function reportErrorMessage(err) {
    const code = (err && err.data && (err.data.reasonCode || err.data.code)) || '';
    if (err && err.status === 401) return '请先登录后再举报';
    if (code === 'ACTION_ALREADY_PERFORMED') return '已举报过这条内容';
    if (code === 'REPORT_QUOTA_EXCEEDED') return '今天的举报次数已用完';
    if (code === 'REPORT_COOLDOWN_ACTIVE') return '举报过于频繁，请稍后再试';
    if (code === 'POST_NOT_FOUND') return '这条回复已被删除';
    return '举报失败：' + ((err && err.message) || '请稍后重试');
  }

  function openReportDialog(post) {
    const body = '<p class="pco-dlg-desc">请选择最符合问题的一项。举报会交由管理员审核，不代表内容已经被判定违规。</p>' +
      REPORT_REASONS.map(([code, label], i) =>
        '<label class="pco-dlg-radio"><input type="radio" name="pco-report" value="' + code + '"' +
          (i === 0 ? '' : '') + '><span>' + esc(label) + '</span></label>').join('') +
      '<textarea class="pco-dlg-textarea" data-role="report-detail" maxlength="1000"' +
        ' placeholder="补充说明（选择「其他」时必填，最多 1000 字）"></textarea>';

    openCommentDialog({
      title: '举报回复',
      bodyHtml: body,
      okText: '提交举报',
      onConfirm: async () => {
        const wrap = dialogHost();
        const picked = wrap && wrap.querySelector('input[name="pco-report"]:checked');
        if (!picked) throw new Error('请选择举报原因');
        const code = picked.value;
        const detailEl = wrap.querySelector('[data-role="report-detail"]');
        const detail = detailEl ? detailEl.value.trim() : '';
        if (code === 'OTHER' && !detail) throw new Error('选择「其他」时请补充说明');
        const payload = { targetKind: 'POST', reasonCode: code };
        if (detail) payload.detail = detail.slice(0, 1000);
        try {
          await apiSend('/posts/' + encodeURIComponent(post.id) + '/reports', 'POST', payload);
          toast('已提交管理员审核');
        } catch (err) {
          const e = new Error(reportErrorMessage(err));
          e.data = err && err.data;
          throw e;
        }
      }
    });
  }

  /** 历史版本：只读对话框，字段按站点返回做多名字兜底 */
  function openRevisionsDialog(post) {
    const wrap = openCommentDialog({
      title: '历史版本',
      bodyHtml: '<div class="pco-dlg-loading">正在加载…</div>',
      okText: null
    });
    if (!wrap) return;
    apiSend('/posts/' + encodeURIComponent(post.id) + '/revisions?limit=20', 'GET').then((data) => {
      if (!wrap.isConnected) return;
      const box = wrap.querySelector('.pco-dlg-body');
      if (!box) return;
      const list = (data && (data.items || data.revisions)) || [];
      if (!list.length) {
        box.innerHTML = '<p class="pco-dlg-desc">暂无历史版本</p>';
        return;
      }
      box.innerHTML = '<div class="pco-rev-list">' + list.map((rv, i) => {
        const no = rv.revisionNumber || rv.revision || (list.length - i);
        const who = userName(rv.author) || shortMentionId(rv.author && rv.author.id) || '';
        const when = rv.createdAt ? timeAgo(rv.createdAt) : '';
        const text = plainText(rv.markdown || rv.excerpt || '').slice(0, 120);
        return '<div class="pco-rev">' +
          '<div class="pco-rev-head"><span>第 ' + esc(no) + ' 版</span>' +
            '<span>' + esc([who, when].filter(Boolean).join(' · ')) + '</span></div>' +
          (text ? '<p class="pco-rev-text">' + esc(text) + '</p>' : '') +
        '</div>';
      }).join('') + '</div>';
    }).catch((err) => {
      if (!wrap.isConnected) return;
      const box = wrap.querySelector('.pco-dlg-body');
      if (box) box.innerHTML = '<p class="pco-dlg-desc">' + esc(actionErrorText(err, '历史版本加载失败')) + '</p>';
    });
  }

  function openCommentEdit(post) {
    if (!post || !post.id) return;
    window.open('/forum/editor?type=edit&id=' + encodeURIComponent(post.id), '_blank', 'noopener');
  }

  /** 「加载全部 / 重试」入口：只在自动补页失败、列表还没拉全时出现 */
  function moreCommentsHtml(topic, shown, state) {
    const st = state || view;
    if (!st || st.allLoaded) return '';
    if (!st.allFailed && !st.partial) return '';
    const total = Number(topic.replyCount) || 0;
    if (total <= shown.length && shown.length < COMMENT_LIMIT) return '';
    return '<button type="button" class="pco-comments-more" data-act="all-comments">' +
      '<span>加载全部评论</span>' + icon('chevronRight', 14) + '</button>';
  }

  /** 列表底部状态：加载中占位 / 加载失败后的重试入口，直接增删节点不重渲染整列 */
  function paintCommentsFoot(pane) {
    const p = pane || activePane();
    const inner = p && p.innerEl;
    if (!root || !inner) return;
    const state = p.view || view;
    let foot = inner.querySelector('[data-role="comments-loading"]');
    if (state && state.loadingAll) {
      if (!foot) {
        foot = document.createElement('div');
        foot.className = 'pco-comments-loading';
        foot.setAttribute('data-role', 'comments-loading');
        foot.innerHTML = '<i aria-hidden="true"></i><span>正在加载完整评论…</span>';
        inner.appendChild(foot);
      }
    } else if (foot && foot.parentNode) {
      foot.parentNode.removeChild(foot);
    }

    const retry = inner.querySelector('[data-act="all-comments"]');
    const need = !!(state && !state.loadingAll && !state.allLoaded &&
      (state.allFailed || state.partial));
    if (need && !retry && state.topic) {
      inner.insertAdjacentHTML('beforeend',
        moreCommentsHtml(state.topic, (state.posts && state.posts.items) || [], state));
    } else if (!need && retry) {
      retry.parentNode.removeChild(retry);
    }
  }

  /**
   * 后台补齐剩余分页：首屏数据已经渲染出来，这里只补后面的页。
   * first 为已拿到的首屏数据，复用它省掉一次重复请求。
   */
  async function loadRemaining(topicId, sort, first, paneId) {
    const pane = panes[paneId || focusedPane];
    const state = (pane && pane.view) || view;
    if (!root || !state || state.loadingAll) return;
    const topic = state.topic;
    state.loadingAll = true;
    state.allFailed = false;
    paintCommentsFoot(pane);

    const ctx = (pane && pane.current) || current;
    const signal = ctx && ctx.controller ? ctx.controller.signal : undefined;
    try {
      const posts = await fetchAllPosts(topicId, sort, signal, first);
      if (!ctx || ctx.id !== topicId) return;
      state.showAll = true;
      state.allLoaded = true;
      state.partial = false;
      state.loadingAll = false;
      state.posts = posts;
      putCache(commentCache, topicId + '|' + sort, { posts: posts, at: Date.now(), all: true }, CACHE_MAX_COMMENTS);
      applyPosts(topic, posts, pane && pane.id);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.allFailed = true;
      state.loadingAll = false;
      paintCommentsFoot(pane);
      if (pane === activePane()) toast('评论只加载了一部分，可以点底部的「加载全部评论」重试', 'err');
    }
  }

  /** 「加载全部评论」入口：自动补页失败后手动重试 */
  async function loadAllComments() {
    if (!root || !view || !view.topic || view.loadingAll) return;
    const pane = activePane();
    const btn = pane && pane.innerEl ? pane.innerEl.querySelector('[data-act="all-comments"]') : null;
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span>正在加载…</span>';
    }
    await loadRemaining(view.topic.id, view.sort, null);
  }

  function showError(paneId) {
    if (!root) return;
    const pane = panes[paneId || focusedPane];
    if (pane && pane !== activePane()) {
      // 后台栏的正文没拉到：只在本栏露骨架里的错误态，不惊动整层
      if (pane.el) pane.el.classList.add('is-pane-error');
      return;
    }
    root.classList.add('is-error');
    if (pane && pane.el) pane.el.classList.add('is-side-error');
  }

  // ============================ 7. 关闭 ============================

  function clearTimers() {
    if (routeTimer) { clearInterval(routeTimer); routeTimer = null; }
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (shellFadeTimer) { clearTimeout(shellFadeTimer); shellFadeTimer = null; }
    if (composerAnimTimer) { clearTimeout(composerAnimTimer); composerAnimTimer = null; }
  }

  function cleanup(keepPage) {
    clearTimers();
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    settleTasks = [];
    clearEarlyTasks();
    settleAt = 0;
    deferredMedia = [];
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }

    // 关掉浮层时中止未完成的 AI 生成；已经生成好的内容留在 pcai_cache 里，
    // 下次打开同一帖按同一缓存键直接恢复，不会重新请求
    abortAi();
    aiPanelText = '';
    aiPanelBusy = false;
    if (aiPort) {
      try { aiPort.disconnect(); } catch (e) { /* noop */ }
      aiPort = null;
    }

    view = null;
    composerFull = false;
    composerHome = null;
    composerAnchor = null;
    insertPoint = null;
    openPopName = '';
    if (composerPageOverflow !== null) {
      document.documentElement.style.overflow = composerPageOverflow;
      composerPageOverflow = null;
    }
    if (current && current.controller) {
      try { current.controller.abort(); } catch (e) { /* noop */ }
    }
    if (prefetchController) {
      try { prefetchController.abort(); } catch (e) { /* noop */ }
      prefetchController = null;
    }
    prefetching.clear();
    drag = null;
    pendingBack = false;
    resetOriginCard();
    // 关闭浮层：公式面板挂在 body 上，不跟着这一层走，先手动收起
    if (window.PickScribeMathPanel) window.PickScribeMathPanel.close();
    // 关闭浮层：先暂停并摘掉已注入的媒体，再移除整层
    teardownMedia(root);
    if (root && root.parentNode) root.parentNode.removeChild(root);
    root = null;
    shell = null;
    stage = null;
    contentEl = null;
    countEl = null;
    current = null;
    // 分屏状态整层丢弃，下次打开从单栏开始
    splitOn = false;
    focusedPane = 'a';
    ['a', 'b'].forEach((id) => {
      const pane = panes[id];
      pane.el = null;
      pane.scrollEl = null;
      pane.contentEl = null;
      pane.likeEl = null;
      pane.tocEl = null;
      pane.tocListEl = null;
      pane.sideEl = null;
      pane.countEl = null;
      pane.filterEl = null;
      pane.commentsEl = null;
      pane.innerEl = null;
      pane.tocHeads = [];
      pane.tocActiveIdx = -1;
      pane.tocOn = false;
      pane.sideOn = false;
      pane.current = null;
      pane.view = null;
      pane.draft = '';
    });
    closing = false;
    unlockScroll();
    // 关闭→立刻打开下一张：保留页面当前的缩放，避免背景闪回 1:1 再缩一次
    if (keepPage) pageEl = null;
    else resetPage();
    selectProbe = null;
    // 停靠坞相关的一次性状态：恢复草稿用完即弃，落点与「恢复中」标记随动画结束复位
    pendingRestore = null;
    dockTargetRect = null;
    dockRestoring = false;
    dockLandingEl = null;
    // 动画被中断（例如点了关闭）时也要把藏起来的缩略图放出来，别留下空卡片
    if (dockEl) dockEl.querySelectorAll('.is-shot-hidden').forEach((n) => n.classList.remove('is-shot-hidden'));
    // 收缩落点用的「钉住」状态用完即撤，坞恢复成按 hover 滑出
    if (dockEl) dockEl.classList.remove('is-pinned');
    syncDockVisibility();
    // 通知引导层收尾：移除 Tour / 气泡，不残留任何节点
    guideNotify('overlay-closed');
  }

  function animateClose(fromDrag) {
    if (!root || closing) return;
    if (composerFull) toggleComposerFull(false, true);
    closing = true;
    clearTimers();
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    settleTasks = [];
    clearEarlyTasks();
    settleAt = 0;
    const reduce = reducedMotion();
    const link = current && current.link;

    // —— 先把起止帧和落点一次量完，且必须赶在「改关闭类名 / 清媒体」之前 ——
    // 那些操作会把整层浮层（几千个节点）的样式标脏，之后任何一次测量都要连带整层重算，
    // 松手这一帧就被拖长，动画迟迟起不来（看起来就是卡一下）。
    // 测量本身要临时摘掉页面缩放与卡片自带的变换：此刻脏的只有这两三个元素，重算很便宜。
    const vis = shell ? shell.getBoundingClientRect() : null;
    const stageRect = stage ? stage.getBoundingClientRect() : null;
    // 舞台可能已被拖动位移（translate 是绝对值），还原出未位移的中心
    const cur = stageTranslate();

    let pageTf = '';
    if (pageEl) {
      // 取当前计算值（可能是开合途中的插值），还原时画面才不会跳
      pageTf = window.getComputedStyle(pageEl).transform;
      if (!pageTf || pageTf === 'none') pageTf = '';
      pageEl.style.transition = 'none';
      pageEl.style.transform = '';
    }
    // 最小化：落点由左侧停靠坞的卡片决定；普通关闭仍回到信息流里的原卡片
    let target = dockTargetRect;
    if (!target && link && link.isConnected) {
      const cardEl = link.closest('article') || link;
      // 卡片带着打开动画留下的 translate + scale，直接量会把「放大的卡片」当成落点，
      // 浮层会继续缩到比原卡片还小。先摘掉变换量到真实外框，再原样放回去做回位动画。
      let keepTf = '';
      if (originCard === cardEl) {
        keepTf = cardEl.style.transform;
        cardEl.style.transition = 'none';
        cardEl.style.transform = '';
      }
      const r = cardEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) target = r;
      if (keepTf) {
        cardEl.style.transform = keepTf;
      }
    }

    // —— 关闭位移的两组数值：起点 = 当前这一帧（含拖动中的位移与收缩），终点 = 卡片 ——
    const animOut = !!(stage && shell && vis && stageRect && target && !reduce);
    let dx = 0;
    let dy = 0;
    let s1x = 1;
    let s1y = 1;
    if (animOut) {
      const baseCx = stageRect.left + stageRect.width / 2 - cur.x;
      const baseCy = stageRect.top + stageRect.height / 2 - cur.y;
      dx = (target.left + target.width / 2) - baseCx;
      dy = (target.top + target.height / 2) - baseCy;
      // 拖动时的收缩量：从当前 scale 继续收成卡片大小；终点与打开时的起始比例完全对称
      const s0x = stageRect.width > 0 ? Math.min(1, vis.width / stageRect.width) : 1;
      const s0y = stageRect.height > 0 ? Math.min(1, vis.height / stageRect.height) : 1;
      s1x = stageRect.width > 0 ? Math.min(1, target.width / stageRect.width) : 0.06;
      s1y = stageRect.height > 0 ? Math.min(1, target.height / stageRect.height) : 0.06;

      // 起点钉成当前这一帧的位置与缩放（无过渡）：哪怕开启动画还在跑，
      // 也能从半途的画面原地接管，不会跳一下再反向
      stage.style.transition = 'none';
      shell.style.transition = 'none';
      stage.style.transform = 'translate(' + cur.x + 'px, ' + cur.y + 'px)';
      shell.style.transform = 'scale(' + s0x + ', ' + s0y + ')';
    }

    // 页面缩放写回测得的当前值并算一次，再换过渡回到 1:1：过渡从当前插值位置起跑，
    // 不会因为测量时清空过一次就从 1:1 直接开始（那样背景会瞬跳）。
    // 这次刷新同时也把上面钉住的位移层与面板算进去，接下来写目标值才是从钉住那一帧起跑。
    if (pageEl) {
      pageEl.style.transform = pageTf;
      void pageEl.offsetWidth;
      pageEl.style.transition = 'transform ' + sec(0.44) + ' cubic-bezier(0.32, 0.72, 0.2, 1)';
      pageEl.style.transform = '';
      pageEl.style.filter = '';
      // will-change 留到 cleanup 再清：关闭的 0.44s 页面缩放同样需要合成层
    } else if (animOut) {
      void shell.offsetWidth;
    }

    // —— 以下只写样式，不再读取布局 ——
    // 关闭动画同样只动 transform/opacity：先摘掉落定状态
    root.classList.remove('is-settled');
    root.classList.add('is-animating');
    closeLightbox();
    // 分享图预览跟着浮层一起收掉，避免生成中的图在关闭后才弹出来
    closeShareLayer();
    // 关闭动作一开始就停掉正在播放的媒体，不等整段退出动画结束
    teardownMedia(root);
    // 回弹计时器可能还在跑：立刻摘掉，避免中途换掉位移层的过渡曲线
    root.classList.remove('is-springing');
    // 只有“上滑松手”关闭才保留尺寸过冲；点按钮 / 点空白处属于主动关闭，直接收回到卡片
    root.classList.toggle('is-drag-close', !!fromDrag);

    // —— 遮罩比面板更早退场：浮层一开始收缩，压暗就跟着往下走（0.16s 后起、0.18s 淡完），
    //    不等落位；点击拦截也立刻放开，下一张卡片随时可点 ——
    const bd = root.querySelector('.pco-backdrop');
    if (bd) {
      bd.style.transition = 'opacity ' + sec(0.18) + ' ease ' + sec(0.16);
      bd.style.opacity = '0';
      bd.style.pointerEvents = 'none';
    }
    const fadeBackdrop = () => {
      if (!bd) return;
      bd.style.transition = 'opacity ' + sec(0.14) + ' ease';
      bd.style.opacity = '0';
    };
    const navEl = root.querySelector('.pco-nav');
    if (navEl) {
      navEl.style.transition = 'opacity ' + sec(0.14) + ' ease';
      navEl.style.opacity = '0';
    }
    const grabEl = root.querySelector('.pco-grabber');
    if (grabEl) {
      grabEl.style.transition = 'opacity ' + sec(0.1) + ' ease';
      grabEl.style.opacity = '0';
    }

    // 历史回退改到动画结束之后发，站点重渲染不会再和退出动画抢主线程
    pendingBack = !!(current && current.pushed && history.state && history.state.pco);

    root.classList.remove('is-open');
    root.classList.add('is-closing');

    if (animOut) {
      // —— 收尾动画：先快收尺寸（0.34s）、再滑回卡片（0.5s），两拍错开 ——
      stage.style.transition = '';
      shell.style.transition = '';
      stage.style.transform = 'translate(' + dx + 'px, ' + dy + 'px)';
      shell.style.transform = 'scale(' + s1x + ', ' + s1y + ')';

      // 原始卡片同步回家：从拖动位置随浮层一起移动缩放；
      // 显形压到浮层落位之后（0.5s），两者在同一位置做一次几乎无感的交接
      if (originCard && originCard.isConnected) {
        originCard.style.transition =
          'transform ' + sec(0.5) + ' cubic-bezier(0.3, 0.88, 0.26, 1), opacity ' +
          sec(0.14) + ' ease ' + sec(0.5);
        originCard.style.transform = '';
        originCard.style.opacity = '1';
      }
    } else if (stage && shell && !reduce) {
      resetOriginCard();
      stage.style.transform = 'translateY(10px)';
      shell.style.transform = 'scale(.06)';
    } else {
      resetOriginCard();
    }

    const focusTarget = restoreFocus;
    restoreFocus = null;

    // —— 交接：位移收尾（0.5s）后，面板淡出，由同一位置的原卡片接手 ——
    //    面板不透明地落回卡片，再和卡片做一次位置完全重合的交叉淡化，
    //    这样既不会中途透出原卡片，也不会在容器移除的瞬间“换层”。
    if (animOut) {
      shellFadeTimer = setTimeout(() => {
        shellFadeTimer = null;
        if (!shell) return;
        shell.style.transition = 'opacity ' + sec(0.14) + ' ease';
        shell.style.opacity = '0';
        // 遮罩与面板同一拍淡出：窗口消失的同时背景也回到原样
        fadeBackdrop();
        // 面板正好落在坞卡片上：此刻再把缩略图淡进来，
        // 收缩全程不露缩略图，交接时它才「长」出来
        if (dockLandingEl) dockLandingEl.classList.remove('is-shot-hidden');
      }, Math.round(500 / animSpeed));
    } else {
      // 没有可用的落点（或减弱动效）时不走交接：直接让遮罩随面板退场
      fadeBackdrop();
    }

    closeTimer = setTimeout(() => {
      cleanup();
      // 落点只在这一次动画里有效，用完立刻清掉，避免影响下一次普通关闭
      dockTargetRect = null;
      // 动画结束、浮层销毁后再回退历史：popstate 处理看到 root 已空，直接跳过
      if (pendingBack) {
        pendingBack = false;
        try { history.back(); } catch (e) { /* noop */ }
      }
    }, Math.round(CLOSE_MS / animSpeed));

    // 关闭后把焦点还给原来那张卡片，键盘用户不会「掉出去」
    if (focusTarget && focusTarget.isConnected) {
      setTimeout(() => {
        try { focusTarget.focus({ preventScroll: true }); } catch (e) { /* noop */ }
      }, 0);
    }
  }

  function requestClose(fromDrag) {
    if (!root || closing) return;
    animateClose(fromDrag);
  }

  // ---------- 左侧停靠坞（台前调度） ----------
  /**
   * 最小化 = 收进左缘一列卡片。浮层 DOM 照常销毁（内存占用等于一次关闭），
   * 只留恢复所需的少量状态（帖子 id、滚动位置、回复草稿）；
   * 点卡片再从卡片位置长出浮层，位置与内容都能接上。
   * 坞独立于 #pco-root：浮层销毁后它仍在，路由离开信息流时按需隐藏。
   */

  const DOCK_MAX = 6;            // 坞里最多停几张，超出丢最旧的
  let dockEl = null;             // #pco-dock
  let dockItems = [];            // [{ id, link, title, scrollTop, draft, rect, el }]
  let dockTargetRect = null;     // 最小化动画的一次性落点，animateClose 消费后清空
  let dockRestoring = false;     // 正在从坞恢复：期间坞保持可见，卡片不会先消失
  let dockWatchTimer = null;
  let pendingRestore = null;     // { scrollTop, draft }：打开落定后还原
  let dockLandingEl = null;      // 本次最小化的落点卡片：缩略图等收缩结束再淡入

  function ensureDock() {
    if (dockEl && dockEl.isConnected) return dockEl;
    dockEl = document.createElement('div');
    dockEl.id = 'pco-dock';
    dockEl.hidden = true;
    dockEl.setAttribute('role', 'group');
    dockEl.setAttribute('aria-label', '已最小化的帖子');
    dockEl.addEventListener('click', onDockClick);
    // 卡片放在内层 rail 里：贴边收起时只平移 rail，外层与抓手钉在左缘不动
    const rail = document.createElement('div');
    rail.className = 'pco-dock-rail';
    dockEl.appendChild(rail);
    document.body.appendChild(dockEl);
    return dockEl;
  }

  /** 卡片容器（顺手补建坞，避免首次最小化时拿不到节点） */
  function dockRail() {
    ensureDock();
    const rail = dockEl.querySelector('.pco-dock-rail');
    return rail || dockEl;
  }

  function onDockClick(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const card = t.closest('[data-dock-id]');
    if (!card) return;
    e.preventDefault();
    e.stopPropagation();
    const id = card.getAttribute('data-dock-id');
    if (t.closest('[data-dock-x]')) {
      removeDockItem(id);
      return;
    }
    // 浮层已经开着：坞在这里当窗口切换器用，点哪张就切到哪篇
    if (root && !closing) switchToDockItem(id);
    else restoreDockItem(id);
  }

  // ---------- 窗口缩略图：把真实浮层窗口整体缩小 ----------

  /** 坞卡片尺寸（与 overlay.css 里的 .pco-dock-card 保持一致） */
  const DOCK_CARD_W = 120;
  const DOCK_CARD_H = 76;

  /**
   * 缩略图不是另画的：把浮层那一整层（stage + shell + 正文 + 评论栏）克隆一份，
   * 外层沿用 #pco-root 这个 id，让 overlay.css 里所有 #pco-root ... 规则照常生效，
   * 再整体 transform 缩到卡片大小 —— 看上去就是这张窗口的截图。
   *
   * 为什么克隆而不是截图：tabs.captureVisibleTab 要求 <all_urls> / activeTab 权限，
   * 只声明站点 host 权限会被拒（Either the '<all_urls>' or 'activeTab' permission is required.），
   * 为一张缩略图申请全站权限不值得；而且最小化后真实浮层要销毁，也只能靠克隆。
   */
  function buildDockShot() {
    const shot = document.createElement('div');
    shot.className = 'pco-dock-shot';
    shot.setAttribute('aria-hidden', 'true');

    const stageEl = root && root.querySelector('.pco-stage');
    if (!stageEl) return shot;
    const stageBox = stageEl.getBoundingClientRect();
    const shellEl = root.querySelector('.pco-shell');
    const shellBox = shellEl ? shellEl.getBoundingClientRect() : stageBox;
    // 按浮层窗口的真实尺寸克隆，再等比缩到卡片宽度
    const w = Math.max(240, Math.round(stageBox.width || shellBox.width));
    const h = Math.max(150, Math.round(stageBox.height || shellBox.height));

    // 外层借用 #pco-root 拿到全套样式与 --pco-* 令牌，再把自身压成卡片大小
    const wrap = document.createElement('div');
    wrap.id = 'pco-root';
    wrap.className = root.className
      .replace(/\bis-(animating|closing|springing|dragging)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim() + ' pco-dock-shot-clone';
    wrap.style.cssText =
      'position:absolute;left:0;top:0;width:' + w + 'px;height:' + h + 'px;' +
      'padding:0;display:block;z-index:auto;perspective:none;transition:none;';

    const clone = stageEl.cloneNode(true);
    clone.style.width = w + 'px';
    clone.style.height = h + 'px';
    clone.style.transform = 'none';
    clone.style.transition = 'none';
    // 缩略图只负责「看着像」：交互元素与吃性能的嵌入一律摘掉
    clone.querySelectorAll('iframe,video,audio,script,style,canvas').forEach((n) => n.remove());
    clone.querySelectorAll('[contenteditable]').forEach((n) => n.removeAttribute('contenteditable'));
    clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    // 评论只留前 8 条：长贴整页克隆没必要，也会拖慢最小化
    const comments = clone.querySelectorAll('article.pco-comment');
    for (let i = comments.length - 1; i >= 8; i--) comments[i].remove();

    wrap.appendChild(clone);
    shot.appendChild(wrap);
    shot.style.width = w + 'px';
    shot.style.height = h + 'px';
    // 卡片尺寸（与 CSS 一致）。缩略图按 x / y 分别缩到卡片大小，
    // 这样浮层收缩到头时和它是同一块区域，交叉淡出不会「跳」一下
    const kx = DOCK_CARD_W / w;
    const ky = DOCK_CARD_H / h;
    shot.style.transform = 'scale(' + kx + ', ' + ky + ')';
    return shot;
  }

  /**
   * 切换窗口用的「旧窗口替身」：整窗克隆一份钉在原位置，
   * 之后让它缩进坞卡片，真窗口同时在底层换成新帖内容。
   */
  function beginWindowGhost() {
    if (!root || !stage || reducedMotion()) return null;
    const box = stage.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const shot = buildDockShot();
    shot.classList.add('pco-switch-ghost');
    shot.style.position = 'fixed';
    shot.style.zIndex = '2147483645';
    shot.style.left = Math.round(box.left) + 'px';
    shot.style.top = Math.round(box.top) + 'px';
    // 落点是「左上角位移 + 等比缩小」算出来的，原点必须锁在左上角
    shot.style.transformOrigin = 'top left';
    shot.style.transform = 'none';
    document.body.appendChild(shot);
    return { el: shot, box: box };
  }

  /** 替身缩进坞卡片；落位那一刻把卡片缩略图露出来，视觉上就是「缩进去了」 */
  function flyGhostToCard(ghost, landRect, onDone) {
    const box = ghost.box;
    const sx = landRect.width / box.width;
    const sy = landRect.height / box.height;
    const dx = landRect.left - box.left;
    const dy = landRect.top - box.top;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (ghost.el.isConnected) ghost.el.remove();
      if (onDone) onDone();
    };
    const anim = ghost.el.animate([
      { transform: 'translate3d(0,0,0) scale(1,1)' },
      { transform: 'translate3d(' + dx + 'px,' + dy + 'px,0) scale(' + sx + ',' + sy + ')' }
    ], { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' });
    anim.onfinish = finish;
    anim.oncancel = finish;
    // 兜底：动画被中断（切后台 / 关闭浮层）时也要把替身收干净
    setTimeout(finish, 480);
  }

  /**
   * 新窗口从被点的那张坞卡片长出来：位移 + 等比放大，和最小化收缩完全对称。
   * 只在浮层已经落定时接管，开合途中不抢动画。
   */
  function morphShellFromRect(rect) {
    if (!root || !stage || !shell || !rect || !rect.width || reducedMotion()) return false;
    if (!root.classList.contains('is-settled')) return false;
    const box = stage.getBoundingClientRect();
    if (!box.width || !box.height) return false;
    const sx = Math.min(1, rect.width / box.width);
    const sy = Math.min(1, rect.height / box.height);
    const dx = (rect.left + rect.width / 2) - (box.left + box.width / 2);
    const dy = (rect.top + rect.height / 2) - (box.top + box.height / 2);
    root.classList.add('is-animating');
    stage.style.transition = 'none';
    shell.style.transition = 'none';
    stage.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    shell.style.transform = 'scale(' + sx + ', ' + sy + ')';
    shell.style.opacity = '0.35';
    void shell.offsetWidth;
    const dur = sec(0.36);
    const ease = ' cubic-bezier(0.22, 1, 0.36, 1)';
    stage.style.transition = 'transform ' + dur + ease;
    shell.style.transition = 'transform ' + dur + ease + ', opacity ' + sec(0.18) + ' ease';
    stage.style.transform = '';
    shell.style.transform = '';
    shell.style.opacity = '';
    setTimeout(() => {
      if (!root) return;
      stage.style.transition = '';
      shell.style.transition = '';
      root.classList.remove('is-animating');
    }, 420);
    return true;
  }

  /** 坞卡片的动作文案：浮层开着时是「切换」，关着时是「继续阅读」 */
  function dockActionText() {
    return root ? '点击切换' : '点击继续阅读';
  }

  function refreshDockLabels() {
    const text = dockActionText();
    dockItems.forEach((it) => {
      if (!it.el || !it.el.isConnected) return;
      const span = it.el.querySelector('.pco-dock-label span');
      if (span && span.textContent !== text) span.textContent = text;
      const aria = it.title + '，' + text;
      if (it.el.getAttribute('aria-label') !== aria) it.el.setAttribute('aria-label', aria);
    });
  }

  function makeDockCard(item) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'pco-dock-card';
    card.setAttribute('data-dock-id', item.id);
    card.title = item.title;
    const action = dockActionText();
    card.setAttribute('aria-label', item.title + '，' + action);
    card.innerHTML =
      '<span class="pco-dock-thumb"></span>' +
      '<span class="pco-dock-label"><b>' + esc(item.title) + '</b><span>' + action + '</span></span>' +
      '<span class="pco-dock-x" data-dock-x title="移除">×</span>';
    // 缩略图是「浮层窗口的克隆」，必须在真实浮层被销毁之前做
    const thumb = card.querySelector('.pco-dock-thumb');
    if (thumb) thumb.appendChild(buildDockShot());
    return card;
  }

  /** 坞里现存卡片的当前位置：插入 / 移除后用它做让位补间 */
  function dockCardRects() {
    const map = new Map();
    dockItems.forEach((it) => {
      if (it.el && it.el.isConnected) map.set(it.el, it.el.getBoundingClientRect());
    });
    return map;
  }

  /** 让位 / 归位：把现存卡片从旧位置补间到新位置，避免整列硬跳 */
  function flipDockCards(before) {
    if (!before || !before.size || reducedMotion()) return;
    before.forEach((rect, el) => {
      if (!el.isConnected) return;
      const now = el.getBoundingClientRect();
      const dx = rect.left - now.left;
      const dy = rect.top - now.top;
      if (!dx && !dy) return;
      el.animate([
        { transform: 'translate(' + dx + 'px,' + dy + 'px)' },
        { transform: 'translate(0,0)' }
      ], { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    });
  }

  /**
   * 写入坞并返回条目；返回的 rect 就是最小化动画的落点。
   * pin=true 时把贴边收起的坞先滑出来再量矩形，
   * 否则量到的是收起的坐标（会缩到屏幕外，看着就像缩到左上角）。
   */
  function pushDockItem(snap, pin) {
    ensureDock();
    // 同一帖只留一张：重复最小化时旧卡片直接换掉，避免坞里出现两遍
    removeDockItem(snap.id, true);
    const item = Object.assign({}, snap);
    item.el = makeDockCard(item);
    // 先量到未位移的矩形，再补入场动画（否则落点会带上动画的 translateX）
    item.el.style.animation = 'none';
    const rail = dockRail();
    if (pin) {
      dockEl.classList.add('is-pinned');
      dockEl.hidden = false;
      // 收缩过程是浮层自己在飞向这张卡片，先别把缩略图露出来，
      // 等落位那一刻再淡入（见 animateClose 的交接回调）
      item.el.classList.add('is-shot-hidden');
      // 坞此刻可能正贴边收起（rail 被平移 -100%），过渡途中量到的还是屏幕外坐标，
      // 先临时取消过渡让它一次性到位，量完下一帧再还原
      rail.style.transition = 'none';
    }
    // pin 已经把坞一次性滑到位，这时量的才是卡片真实位置；
    // 插新卡片后其余卡片会上移 / 下移，用这份快照补间回来
    const before = dockCardRects();
    rail.appendChild(item.el);
    void dockEl.offsetWidth;
    item.rect = item.el.getBoundingClientRect();
    if (pin) requestAnimationFrame(() => { rail.style.transition = ''; });
    item.el.style.animation = '';
    // pin 的卡片是浮层收缩的落点：它必须已经老老实实待在终点，
    // 再播入场动画就会和收缩抢视觉，看起来"跳一下"
    if (!pin) {
      item.el.classList.add('is-arriving');
      setTimeout(() => { if (item.el) item.el.classList.remove('is-arriving'); }, 420);
    }
    dockItems.push(item);
    while (dockItems.length > DOCK_MAX) removeDockItem(dockItems[0].id, true);
    // 超限撤卡与让位动画都会改变位置：落点按最终布局重算，
    // 先摘掉这张卡片身上的补间（pin 时它还是隐藏的，摘掉看不出来）
    if (pin && item.el.isConnected) {
      item.el.getAnimations().forEach((a) => { try { a.cancel(); } catch (e) {} });
      item.rect = item.el.getBoundingClientRect();
    }
    flipDockCards(before);
    syncDockVisibility();
    return item;
  }

  function removeDockItem(id, immediate) {
    const idx = dockItems.findIndex((it) => it.id === id);
    if (idx === -1) return;
    const before = dockCardRects();
    const item = dockItems.splice(idx, 1)[0];
    const el = item && item.el;
    if (el && el.isConnected) {
      if (immediate) {
        el.remove();
      } else {
        el.classList.add('is-leaving');
        setTimeout(() => {
          // 淡出期间元素还占着位置，真正摘掉的那一刻其余卡片才会上移：在这里补让位动画
          const rects = dockCardRects();
          el.remove();
          flipDockCards(rects);
        }, 220);
      }
    }
    flipDockCards(before);
    syncDockVisibility();
  }

  /**
   * 坞的显隐：没有卡片或不在信息流时隐藏。
   * 浮层开着时坞不隐藏，而是贴边收起（is-over）当窗口切换器：
   * 悬停 / 键盘聚焦滑出，点哪张就切到哪篇。
   */
  function syncDockVisibility() {
    if (!dockEl) return;
    const has = dockItems.length > 0;
    dockEl.hidden = !overlayEnabled || !dockEnabled || !has || !isFeedPage();
    // 图层固定高于浮层（见 CSS），这里只决定要不要贴边收起：
    // 自动隐藏关闭时坞常驻展开，直接当窗口切换器
    const collapsed = dockAutoHide && !!root && !dockRestoring;
    if (dockEl.classList.contains('is-over') !== collapsed) dockEl.classList.toggle('is-over', collapsed);
    refreshDockLabels();
    if (has && dockEnabled) startDockWatch();
    else stopDockWatch();
  }

  /** 帖子坞总开关：关掉后最小化按钮与坞一起下线，已停靠的卡片留着但不再显示 */
  function syncDockAvailability() {
    if (root) {
      const btn = root.querySelector('[data-act="dock"]');
      if (btn) btn.hidden = !dockEnabled || !overlayEnabled;
    }
    if (!dockEnabled || !overlayEnabled) {
      stopDockWatch();
      if (dockEl) {
        dockEl.hidden = true;
        dockEl.classList.remove('is-over', 'is-pinned');
      }
      return;
    }
    syncDockVisibility();
  }

  function startDockWatch() {
    if (dockWatchTimer) return;
    // 站点是 SPA：离开 / 回到信息流不一定触发可监听的钩子，低频轮询最稳
    dockWatchTimer = setInterval(() => {
      if (!dockItems.length) { stopDockWatch(); return; }
      syncDockVisibility();
    }, 900);
  }

  function stopDockWatch() {
    if (!dockWatchTimer) return;
    clearInterval(dockWatchTimer);
    dockWatchTimer = null;
  }

  /** 当前浮层里可停靠的状态：帖子 id / 链接 / 标题 / 阅读位置 / 回复草稿 */
  function snapshotCurrent() {
    if (!root || !current || !current.id) return null;
    const scrollBox = paneScroll();
    const topic = (view && view.topic) || null;
    const titleEl = contentEl && contentEl.querySelector('.pco-title');
    const title = (topic && topic.title) ||
      (titleEl && String(titleEl.textContent || '').trim()) || '帖子';
    return {
      id: String(current.id),
      link: current.link || null,
      title: title,
      scrollTop: scrollBox ? scrollBox.scrollTop : 0,
      draft: composerMarkdown()
    };
  }

  /** 最小化：快照 → 建卡片（含窗口缩略图） → 复用关闭动画，落点改成卡片 */
  function minimizeOverlay() {
    if (!root || closing || !dockEnabled) return;
    const snap = snapshotCurrent();
    if (!snap) return;
    // pin：先把贴边收起的坞滑出来，才量得到卡片真正的屏幕位置
    const item = pushDockItem(snap, true);
    dockTargetRect = item.rect;
    dockLandingEl = item.el;
    dockRestoring = true;     // 动画期间坞保持可见：那张卡片就是收缩落点
    syncDockVisibility();
    restoreFocus = item.el;   // 关闭后焦点落在坞卡片上，键盘用户不会掉出去
    animateClose();
  }

  function restoreDockItem(id) {
    const item = dockItems.find((it) => it.id === id);
    if (!item) return;
    if (root) return;         // 浮层已经开着，不叠第二个
    const rect = item.el && item.el.isConnected ? item.el.getBoundingClientRect() : item.rect;
    openPost(item.id, item.link, {
      rect,
      restore: { scrollTop: item.scrollTop, draft: item.draft }
    });
    // 坞现在永远在浮层之上：卡片立刻撤下，否则缩略图会压在长出来的窗口上；
    // 落点已经量过，窗口照样从卡片位置展开
    removeDockItem(item.id, true);
  }

  /**
   * 浮层已经开着时点坞卡片：等于切换窗口。
   * 当前这篇收进坞、目标卡片撤下变成主窗口，阅读位置与草稿跟着一起换，
   * 坞里始终保留「刚才在看的那篇」。
   */
  function switchToDockItem(id) {
    const item = dockItems.find((it) => it.id === id);
    if (!item) return;
    // 分屏第一步：坞里点的这张卡片就是第二个页面，直接填进左栏
    if (root && !closing && isSplitWaiting()) {
      const from = item.el && item.el.isConnected ? item.el.getBoundingClientRect() : item.rect;
      if (fillSplitPane(item.id, item.link, from)) {
        removeDockItem(id, true);
        return;
      }
    }
    if (!root || closing) { restoreDockItem(id); return; }
    // 点的是当前这篇：坞里这张就是冗余的，直接丢掉
    if (current && String(current.id) === String(item.id)) {
      removeDockItem(id, true);
      return;
    }
    // 过场期间坞保持展开：新卡片就是收缩的落点，动画结束前不能贴边跑掉
    const keepRestoring = dockRestoring;
    dockRestoring = true;
    const snap = snapshotCurrent();
    // 展开动画的起点：这张卡片马上会被撤下，位置得先量
    const fromRect = item.el && item.el.isConnected ? item.el.getBoundingClientRect() : item.rect;
    // 旧窗口的替身必须在内容换掉之前克隆，之后由它缩进坞里的新卡片
    const ghost = snap ? beginWindowGhost() : null;
    const moving = snap ? pushDockItem(snap, true) : null;
    removeDockItem(id, true);
    // 目标卡撤下后其余卡片会上移，落点要按新位置重算；
    // 新卡片正被让位补间带着 transform，先摘掉动画才量得到最终布局（它此刻还是隐藏的）
    if (moving && moving.el && moving.el.isConnected) {
      moving.el.getAnimations().forEach((a) => { try { a.cancel(); } catch (e) {} });
      moving.rect = moving.el.getBoundingClientRect();
    }
    // switchPost 会清空回复框并把正文滚到顶部，草稿与位置要在它之后补回来
    pendingRestore = { scrollTop: item.scrollTop, draft: item.draft };
    // 内容切换不走左右滑动，整体由窗口收缩 / 展开接管
    switchPost(item.id, 'next', { swap: false });
    const reveal = () => {
      if (moving && moving.el) moving.el.classList.remove('is-shot-hidden');
    };
    if (ghost && moving) flyGhostToCard(ghost, moving.rect, reveal);
    else {
      if (ghost) ghost.el.remove();
      reveal();
    }
    morphShellFromRect(fromRect);
    setTimeout(() => {
      dockRestoring = keepRestoring;
      if (dockEl) dockEl.classList.remove('is-pinned');
      syncDockVisibility();
    }, 460);
  }

  /** 打开落定后还原阅读位置与回复草稿（只对从坞恢复的那一次生效） */
  function consumeRestore() {
    if (!pendingRestore || !root) return;
    const snap = pendingRestore;
    pendingRestore = null;
    whenSettled(() => {
      if (!root) return;
      const box = paneScroll();
      if (box && snap.scrollTop > 0) box.scrollTop = snap.scrollTop;
      if (snap.draft && composerEditor) {
        try { composerEditor.setMarkdown(snap.draft); } catch (e) { /* noop */ }
      }
    });
  }

  // ---------- 拖动横条关闭：跟手 + 二维位移 + 惯性 + iOS 回弹 ----------

  /**
   * 收缩量由拖动距离映射：距离代表力度，甩得越快收缩越狠。
   * 0–140px 是正常力度，最多收 45%；再往上进入高强度，最低收到 38%。
   */
  function dragScaleOf(dy) {
    const d = Math.abs(dy);
    if (d <= 140) return 1 - d / 140 * 0.45;
    return 1 - Math.min(0.62, 0.45 + (d - 140) / 110 * 0.17);
  }

  /** 拖动过程中实时跟手：位移层平移、浮层收缩、遮罩变淡、原始卡片同步跟随 */
  function paintDrag(offsetX, offsetY, velocity) {
    if (!stage || !shell || !root) return;
    // 甩动速度再叠加一段额外收缩，低阻尼、有甩动力度感
    const boost = Math.min(0.08, Math.abs(velocity || 0) * 0.12);
    const scale = Math.max(0.3, dragScaleOf(offsetY) - boost);
    // 位移按缩放比衰减：窗口跟着手指缩，但不会整个被拖跑，收缩始终围绕页面中央
    stage.style.transition = 'none';
    stage.style.transform = 'translate3d(' +
      Math.round(offsetX * scale) + 'px,' + Math.round(offsetY * scale) + 'px,0)';
    shell.style.transition = 'none';
    shell.style.transform = 'scale(' + scale + ')';
    const bd = root.querySelector('.pco-backdrop');
    if (bd) bd.style.opacity = String(Math.max(0.55, 1 - Math.abs(offsetY) / 900));
    const nav = root.querySelector('.pco-nav');
    if (nav) nav.style.opacity = String(Math.max(0, 1 - Math.abs(offsetY) / 260));
    // 投影随容器一起缩放，无需单独处理
    // 原位卡片全程保持隐藏：拖动时不再让它跟着浮层跑，避免背景里出现一张反向移动的卡片
  }

  function onPointerDown(e) {
    if (!root || !stage || closing) return;
    if (!e.target.closest || !e.target.closest('[data-role="grabber"]')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    e.preventDefault();
    // 分屏时每栏各有一根手势条：拖左栏就只关左栏，不做整层位移
    const grabPane = splitOn ? paneOfEl(e.target) : null;
    const isLeftPane = !!grabPane && grabPane === panes.b;
    // 拖动也是逐帧改变 transform：保持合成层，避免每次 pointermove 触发重栅格化
    if (!isLeftPane) root.classList.add('is-animating');
    drag = {
      id: e.pointerId,
      pane: isLeftPane ? 'b' : null,
      x0: e.clientX,
      y0: e.clientY,
      x: e.clientX,
      y: e.clientY,
      t: performance.now(),
      v: 0,
      dx: 0,
      dy: 0
    };
    try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
    if (!isLeftPane) stage.classList.add('is-dragging');
    closeRailMenu();
    closePops();
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const now = performance.now();
    const offsetX = e.clientX - drag.x0;
    const offsetY = e.clientY - drag.y0;
    const dt = Math.max(1, now - drag.t);
    // 更偏重当前帧的速度，甩动时形变立刻跟上，阻尼感更低
    drag.v = drag.v * 0.5 + ((e.clientY - drag.y) / dt) * 0.5;
    drag.x = e.clientX;
    drag.y = e.clientY;
    drag.t = now;
    drag.dx = offsetX;
    drag.dy = offsetY;
    // 左栏的手势条只让左栏跟手：整层不动，松手再决定收起
    if (drag.pane === 'b') {
      const el = panes.b && panes.b.el;
      if (el) {
        const dy = Math.max(-180, Math.min(60, offsetY));
        el.style.transition = 'none';
        el.style.transform = 'translateY(' + dy + 'px)';
        el.style.opacity = String(Math.max(0.2, 1 - Math.abs(dy) / 340));
      }
      return;
    }
    paintDrag(offsetX, offsetY, drag.v);
  }

  function onPointerUp(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const offsetY = drag.dy;
    const velocity = drag.v;
    const grabPane = drag.pane;
    drag = null;
    if (stage) stage.classList.remove('is-dragging');
    if (!root) return;

    // 左栏手势条：拖够了就只收起左栏（回到单栏）；不够则平滑回弹
    if (grabPane === 'b') {
      if (Math.abs(offsetY) > DRAG_CLOSE_DISTANCE || Math.abs(velocity) > DRAG_CLOSE_VELOCITY) {
        dismissLeftPane();
        return;
      }
      const el = panes.b && panes.b.el;
      if (el) {
        el.style.transition = 'transform calc(0.26s * var(--pco-dur)) var(--pco-ease), opacity calc(0.26s * var(--pco-dur)) ease';
        el.style.transform = '';
        el.style.opacity = '';
        setTimeout(() => {
          if (!el) return;
          el.style.transition = '';
          el.style.transform = '';
          el.style.opacity = '';
        }, 300);
      }
      return;
    }

    // 竖向拖够距离，或竖向甩得足够快，就直接关闭；否则弹回原位
    if (Math.abs(offsetY) > DRAG_CLOSE_DISTANCE || Math.abs(velocity) > DRAG_CLOSE_VELOCITY) {
      // 遮罩 / 导航的过渡与不透明度交给 animateClose 接管，
      // 这里绝不能清空内联值——那会让 is-open 的 opacity:1 立刻生效，闪一帧整屏遮罩
      requestClose(true);
      return;
    }

    springBack();
  }

  /** 松手回弹：低阻尼、快速归位，落回原位只留很小的过冲 */
  function springBack() {
    if (!stage || !shell || !root) return;
    root.classList.add('is-springing');
    root.classList.add('is-animating');
    stage.style.transition = '';
    stage.style.transform = '';
    shell.style.transition = '';
    shell.style.transform = '';
    const bd = root.querySelector('.pco-backdrop');
    if (bd) bd.style.opacity = '';
    const nav = root.querySelector('.pco-nav');
    if (nav) nav.style.opacity = '';
    // 原位卡片在拖动时始终隐藏，回弹只需保持隐藏即可
    if (originCard && originCard.isConnected) originCard.style.opacity = '0';
    setTimeout(() => {
      if (!stage || !shell) return;
      stage.style.transition = '';
      stage.style.transform = '';
      shell.style.transition = '';
      if (root) {
        root.classList.remove('is-springing');
        root.classList.remove('is-animating');
      }
    }, 560);
  }

  // ---------- 原位卡片：打开时隐藏，关闭落回后再显示 ----------

  function resetOriginCard() {
    if (originCard) {
      originCard.style.transition = '';
      originCard.style.opacity = '';
      originCard.style.transform = '';
      originCard.style.transformOrigin = '';
      originCard.style.willChange = '';
    }
    originCard = null;
  }

  /** 位移层当前的平移量（拖动或回弹过程中是插值后的实时值） */
  function stageTranslate() {
    if (!stage) return { x: 0, y: 0 };
    const tf = window.getComputedStyle(stage).transform;
    if (!tf || tf === 'none') return { x: 0, y: 0 };
    const m = tf.match(/matrix(?:3d)?\(([^)]+)\)/);
    if (!m) return { x: 0, y: 0 };
    const p = m[1].split(',').map(parseFloat);
    if (p.length >= 16) return { x: p[12] || 0, y: p[13] || 0 };
    return { x: p[4] || 0, y: p[5] || 0 };
  }

  function adoptOriginCard(topicId, atRest) {
    resetOriginCard();
    if (reducedMotion() || !shell) return;
    const link = findFeedLink(topicId) || (current && current.link);
    const card = link && link.closest ? link.closest('article') : null;
    if (!card) return;
    originCard = card;
    card.style.transition = 'none';
    card.style.transform = '';
    card.style.opacity = atRest ? '0' : '';
  }

  // ============================ 8. 事件 ============================

  /**
   * 点卡片空白处时认出这篇帖子的链接：从点击点往上找第一个「只含一个帖子链接」的容器。
   * 不能直接在最近的 article 里取第一个链接——列表容器也常是 article，
   * 那样会把信息流第一篇（很可能正是右栏正在看的那篇）当成点中的那篇。
   */
  function cardPostLink(target) {
    let node = target;
    while (node && node !== document.body) {
      const links = node.querySelectorAll('a[href*="/forum/post/"]');
      if (links.length > 1) return null;      // 已经是列表容器：没落在具体卡片上，不猜
      if (links.length === 1) return links[0];
      node = node.parentElement;
    }
    return null;
  }

  function onDocClick(e) {
    if (!e || e.defaultPrevented) return;
    if (!overlayEnabled) return;   // 未开启时完全交给站点原生跳转
    // 桌面窗口模式：由桌面壳接管站内跳转（新窗口/替换窗口），浮层让位
    if (window.__PCS_DESKTOP__ && window.__PCS_DESKTOP__.enabled) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    if (root && root.contains(target)) return;   // 浮层内部交给 onRootClick
    // 帖子坞卡片是浮层的缩略图克隆，坞自己处理点击（切到 / 恢复那一篇）：
    // 别把它当成信息流卡片，否则会把坞里那一篇又装进左栏
    if (target.closest('#pco-dock')) return;

    // 分屏第一步（等第二个页面）：点页面空白处 = 放弃这次分屏，面板滑回中央；
    // 点卡片则继续往下走，把那一篇填进左边。
    if (isSplitWaiting()) {
      const onCard = target.closest('a[href*="/forum/post/"], article[data-slot="root"]');
      const onControl = target.closest('button, [role="button"], input, textarea, select, summary, nav, header');
      if (!onCard && !onControl) {
        exitSplit();
        return;
      }
    }

    let link = target.closest('a[href]');
    // 有些卡片只有标题是链接；点在封面 / 空白处时，按「最近的单帖容器」认出这篇，
    // 但点赞、收藏等交互控件保持站点原行为。
    if (!link && !target.closest('button, [role="button"], input, textarea, select, summary')) {
      link = cardPostLink(target);
    }
    if (!link) return;
    if (root && root.contains(link)) return;              // 浮层内部链接按站点原行为
    if ((link.getAttribute('target') || '').toLowerCase() === '_blank') return;
    if (link.hasAttribute('download')) return;
    if (!isFeedPage()) return;

    const topicId = postIdOf(link.href);
    if (!topicId) return;

    // 正在选词时不要抢走点击，避免打断复制
    const selection = window.getSelection && window.getSelection();
    if (selection && String(selection).trim()) return;

    e.preventDefault();
    e.stopPropagation();
    // 分屏第一步：这一下点击是用来挑第二个页面的，填进左边而不是新开一层浮层
    if (fillSplitPane(topicId, link)) return;
    openPost(topicId, link);
  }

  function onRootClick(e) {
    if (!root) return;

    // 点浮层其他位置时收起菜单与编辑器弹层
    if (!e.target.closest('[data-role="rail-menu"]') && !e.target.closest('[data-act="more"]')) {
      closeRailMenu();
    }
    if (!e.target.closest('[data-role="comment-menu"]') && !e.target.closest('[data-act="comment-menu"]')) {
      closeCommentMenu();
    }
    if (!e.target.closest('[data-role="tools"], .pco-pop')) closePops();
    // 对话框遮罩：点空白处关闭
    if (e.target.classList && e.target.classList.contains('pco-dlg')) {
      closeCommentDialog(true);
      return;
    }

    // 正文 / 回复里的图片：铺开大图；已展开时点任意位置收起
    const zoomImg = e.target.closest('.pco-md img');
    if (zoomImg && imageZoomOn && !zoomImg.classList.contains('markdown-emoji')) {
      e.preventDefault();
      e.stopPropagation();
      openLightbox(zoomImg);
      return;
    }
    if (e.target.closest('.pco-lightbox')) {
      e.preventDefault();
      closeLightbox();
      return;
    }

    const actEl = e.target.closest('[data-act]');
    if (actEl && root.contains(actEl)) {
      const act = actEl.getAttribute('data-act');

      // 全屏排版工具栏
      if (act.indexOf('ed-') === 0) {
        e.preventDefault();
        runEditorAction(act, actEl);
        return;
      }

      // 点其他按钮时顺手收起「更多」菜单与编辑器弹层
      if (act !== 'more' && act.indexOf('more-') !== 0) closeRailMenu();
      if (act.indexOf('tool-') !== 0 && act.indexOf('emoji') !== 0 &&
          act.indexOf('image-') !== 0 && act.indexOf('ai-') !== 0) closePops();

      if (act === 'close') {
        e.preventDefault();
        // 双击卡片时，第二次点击常落在刚出现的遮罩上（detail >= 2），只忽略这一次，
        // 否则会「一打开就关掉」；单次点击则允许打断开启动画，直接反向收回。
        if (actEl.classList.contains('pco-backdrop') && e.detail > 1) return;
        requestClose();
      } else if (act === 'retry') {
        e.preventDefault();
        // 重试的是点了错误态的那一栏，不是全局的焦点栏
        const pane = paneOfEl(actEl);
        const ctx = pane && pane.current;
        if (!ctx || !ctx.id) return;
        root.classList.remove('is-error');
        if (pane.el) pane.el.classList.remove('is-side-error', 'is-loaded', 'is-pane-error');
        loadTopic(ctx.id, pane.id);
      } else if (act === 'like') {
        e.preventDefault();
        toggleLike();
      } else if (act === 'bookmark') {
        e.preventDefault();
        toggleBookmark();
      } else if (act === 'share') {
        e.preventDefault();
        shareTopicImage('long', actEl);
      } else if (act === 'share-mode') {
        e.preventDefault();
        switchShareMode(actEl.getAttribute('data-mode') || 'long');
      } else if (act === 'share-copy-link') {
        e.preventDefault();
        copyShareLink();
      } else if (act === 'share-close') {
        e.preventDefault();
        closeShareLayer();
      } else if (act === 'share-download') {
        e.preventDefault();
        downloadShareImage();
      } else if (act === 'share-copy') {
        e.preventDefault();
        copyShareImage();
      } else if (act === 'top') {
        e.preventDefault();
        scrollContentTop();
      } else if (act === 'toc') {
        e.preventDefault();
        toggleToc();
      } else if (act === 'toc-jump') {
        e.preventDefault();
        jumpToHeading(Number(actEl.getAttribute('data-idx')));
      } else if (act === 'wide') {
        e.preventDefault();
        toggleWide();
      } else if (act === 'full') {
        e.preventDefault();
        toggleFull();
      } else if (act === 'dock') {
        e.preventDefault();
        minimizeOverlay();
      } else if (act === 'split') {
        e.preventDefault();
        toggleSplit();
      } else if (act === 'split-cancel') {
        e.preventDefault();
        exitSplit();
      } else if (act === 'select') {        e.preventDefault();
        toggleSelect();
      } else if (act === 'more') {
        e.preventDefault();
        toggleRailMenu();
      } else if (act === 'more-detail') {
        e.preventDefault();
        closeRailMenu();
        if (view && view.topic) location.assign('/forum/post/' + encodeURIComponent(view.topic.id));
      } else if (act === 'more-newtab') {
        e.preventDefault();
        closeRailMenu();
        openOriginal();
      } else if (act === 'more-copy') {
        e.preventDefault();
        closeRailMenu();
        sharePost();
      } else if (act === 'more-export') {
        e.preventDefault();
        closeRailMenu();
        exportMarkdown();
      } else if (act === 'more-copy-md') {
        e.preventDefault();
        closeRailMenu();
        copyMarkdown();
      } else if (act === 'more-copy-summary') {
        e.preventDefault();
        closeRailMenu();
        copyShareSummary();
      } else if (act === 'more-graph') {
        e.preventDefault();
        closeRailMenu();
        openThreadGraph(view && view.topic && view.topic.id);
      } else if (act === 'more-mute') {
        e.preventDefault();
        closeRailMenu();
        toggleMuteTopic();
      } else if (act === 'more-guide') {
        e.preventDefault();
        closeRailMenu();
        // 手动重看引导：交给 guide 脚本，忽略已完成步骤立即重播
        if (window.PCOGuide && window.PCOGuide.replay) window.PCOGuide.replay();
      } else if (act === 'all-comments') {
        e.preventDefault();
        loadAllComments();
      } else if (act === 'tool-more') {
        e.preventDefault();
        toggleExtraTools(actEl);
      } else if (act === 'tool-emoji' || act === 'tool-image' || act === 'tool-ai') {
        e.preventDefault();
        togglePop(act.slice(5));
      } else if (act === 'composer-full') {
        e.preventDefault();
        toggleComposerFull();
      } else if (act === 'composer-layout') {
        e.preventDefault();
        cycleTbStyle();
      } else if (act === 'composer-full-exit') {
        e.preventDefault();
        toggleComposerFull(false);
      } else if (act === 'emoji') {
        e.preventDefault();
        if (insertAtCursor(actEl.getAttribute('data-emoji') || '')) closePops();
      } else if (act === 'emoji-col') {
        e.preventDefault();
        selectEmojiCollection(actEl.getAttribute('data-id') || '');
      } else if (act === 'emoji-col-prev') {
        e.preventDefault();
        emojiColPage(-1);
      } else if (act === 'emoji-col-next') {
        e.preventDefault();
        emojiColPage(1);
      } else if (act === 'emoji-prev') {
        e.preventDefault();
        emojiPage(-1);
      } else if (act === 'emoji-next') {
        e.preventDefault();
        emojiPage(1);
      } else if (act === 'emoji-pick') {
        e.preventDefault();
        if (actEl.classList.contains('is-broken')) return;   // 占位格不插入坏图
        pickEmoji(actEl.getAttribute('data-id') || '');
      } else if (act === 'emoji-retry') {
        e.preventDefault();
        emojiPicker.error = '';
        emojiPicker.loaded = false;
        emojiPicker.itemError = '';
        loadEmojiPicker();
      } else if (act === 'image-pick') {
        e.preventDefault();
        imagePicker.selected = actEl.getAttribute('data-id') || '';
        paintImagePicker();
      } else if (act === 'image-more') {
        e.preventDefault();
        loadImageFiles(false);
      } else if (act === 'image-retry') {
        e.preventDefault();
        loadImageFiles(true);
      } else if (act === 'image-refresh') {
        e.preventDefault();
        loadImageFiles(true);
        loadImageStorage();
      } else if (act === 'image-upload') {
        e.preventDefault();
        const fileInput = root.querySelector('[data-role="image-file"]');
        if (fileInput) fileInput.click();
      } else if (act === 'image-cancel') {
        e.preventDefault();
        closePops();
      } else if (act === 'image-confirm') {
        e.preventDefault();
        confirmImage();
      } else if (act === 'fmt-bold') {
        e.preventDefault();
        wrapSelection('**', '**');
      } else if (act === 'fmt-italic') {
        e.preventDefault();
        wrapSelection('*', '*');
      } else if (act === 'fmt-strike') {
        e.preventDefault();
        wrapSelection('~~', '~~');
      } else if (act === 'fmt-underline') {
        e.preventDefault();
        if (composerEditor) composerEditor.exec('underline');
      } else if (act === 'fmt-code') {
        e.preventDefault();
        wrapSelection('`', '`');
      } else if (act === 'fmt-quote') {
        e.preventDefault();
        prefixLine('> ');
      } else if (act === 'fmt-list') {
        e.preventDefault();
        prefixLine('- ');
      } else if (act === 'fmt-task') {
        e.preventDefault();
        if (composerEditor) composerEditor.insertTaskList();
      } else if (act === 'fmt-link') {
        e.preventDefault();
        const url = window.prompt('链接地址：', 'https://');
        if (url) {
          if (!composerEditor || !composerEditor.insertLink(url)) {
            toast('链接地址无效', 'err');
          }
        }
      } else if (act === 'rail-ai') {
        e.preventDefault();
        // 只切换正文里那块面板的显示，不弹浮层
        const panel = aiScopeEl().querySelector('[data-role="ai-panel"]');
        setAiHidden(!!panel && !panel.hidden);
      } else if (act === 'ai-summarize') {
        e.preventDefault();
        if (!aiFeatureOn('summary')) return;
        // 还没配置密钥：让引导层给出「去设置」气泡，同时继续走原有错误提示
        // ollama / custom 走本地或自建地址，不需要密钥，不能误报
        if (!aiConfig.apiKey && aiConfig.provider !== 'ollama' && aiConfig.provider !== 'custom') {
          guideNotify('ai-blocked');
        }
        // 面板可能被开关收起：先确保可见，再开始生成
        if (aiHidden()) setAiHidden(false);
        runAiPanel();
      } else if (act === 'ai-stop') {
        e.preventDefault();
        abortAi();
        aiPanelBusy = false;
        paintAiPanel(false);
        setAiPanelStatus('已停止生成');
      } else if (act === 'ai-copy') {
        e.preventDefault();
        copyAiPanel();
      } else if (act === 'ai-write' || act === 'ai-polish') {
        e.preventDefault();
        if (aiConfig.aiEnabled === false || aiConfig.aiReply === false) return;
        runAi(act === 'ai-polish' ? 'polish' : 'write');
      } else if (act === 'ai-summary') {
        e.preventDefault();
        if (!aiFeatureOn('summary')) return;
        runSummary();
      } else if (act === 'comment-like') {
        e.preventDefault();
        toggleCommentLike(actEl);
      } else if (act === 'comment-menu') {
        e.preventDefault();
        toggleCommentMenu(actEl);
      } else if (act === 'cm-share-long' || act === 'cm-share-card') {
        e.preventDefault();
        shareCommentFromMenu(actEl, act === 'cm-share-card' ? 'card' : 'long');
      } else if (act === 'cm-edit' || act === 'cm-revisions' || act === 'cm-pin' ||
                 act === 'cm-unselect' || act === 'cm-report' || act === 'cm-delete') {
        e.preventDefault();
        const post = currentMenuPost();
        closeCommentMenu();
        if (!post) return;
        if (act === 'cm-edit') openCommentEdit(post);
        else if (act === 'cm-revisions') openRevisionsDialog(post);
        else if (act === 'cm-pin') toggleCommentPin(post);
        else if (act === 'cm-unselect') unselectAnswer(post);
        else if (act === 'cm-report') openReportDialog(post);
        else openDeleteDialog(post);
      } else if (act === 'dlg-close' || act === 'dlg-cancel') {
        e.preventDefault();
        closeCommentDialog(true);
      } else if (act === 'dlg-ok') {
        e.preventDefault();
        runCommentDialog(actEl.closest('[data-role="comment-dialog"]'));
      } else if (act === 'comment') {
        e.preventDefault();
        // 分屏时每栏的回复区都是按需拉出的抽屉：这个按钮只开关焦点栏那一份
        if (splitOn) {
          const pane = activePane();
          if (pane && pane.sideOn) { setSideOpen(false, pane); return; }
          setSideOpen(true, pane);
        }
        focusComposer();
      } else if (act === 'reply-comment') {
        e.preventDefault();
        startReply(actEl);
      } else if (act === 'reply-cancel') {
        e.preventDefault();
        cancelReply();
      } else if (act === 'submit') {
        e.preventDefault();
        submitComment();
      } else if (act === 'sort') {
        e.preventDefault();
        changeSort(actEl);
      } else if (act === 'prev') {
        e.preventDefault();
        goNeighbor(-1);
      } else if (act === 'next') {
        e.preventDefault();
        goNeighbor(1);
      }
      return;
    }

    // 点击遮罩空白处等同关闭
    if (e.target === root.querySelector('.pco-backdrop')) requestClose();
  }

  function onDocKeydown(e) {
    if (!root) return;

    // 左右方向键切换相邻帖子（← 上一个 / → 下一个）。
    // 输入框、弹层、全屏回复、评论对话框内不接管，保证正常编辑与切词不受影响。
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (closing) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const isEditable = (n) => !!(n && n.nodeType === 1 &&
        (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT' || n.isContentEditable));
      if (isEditable(e.target) || isEditable(document.activeElement)) return;
      const t = e.target;
      if (t && t.closest &&
          t.closest('.pco-pop, .pco-lightbox, [data-role="comment-menu"], [data-role="rail-menu"], .pco-composer-full')) {
        return;
      }
      if (dialogHost()) return;
      e.preventDefault();
      e.stopPropagation();
      goNeighbor(e.key === 'ArrowRight' ? 1 : -1);
      return;
    }

    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();   // 不让站点起始页 / 其他模块同时响应 Esc
    // 分享图预览是最后一层浮层：Esc 只关它
    if (shareLayerOpen()) {
      closeShareLayer();
      return;
    }
    // 评论对话框 / 评论菜单最优先：Esc 只收这一层
    if (dialogHost()) {
      closeCommentDialog(true);
      return;
    }
    if (root.querySelector('[data-role="comment-menu"]:not([hidden])')) {
      closeCommentMenu(true);
      return;
    }
    // 大图展开时 Esc 只收起大图，浮层保持打开
    if (root.querySelector('.pco-lightbox')) {
      closeLightbox();
      return;
    }
    // 表情 / 图片 / AI 弹层优先收起
    if (root.querySelector('.pco-pop:not([hidden])')) {
      closePops();
      return;
    }
    // 全屏回复时 Esc 先退回普通回复框
    if (composerFull) {
      toggleComposerFull(false);
      return;
    }
    // 分屏第一步（等第二个页面）：Esc 直接放弃这次分屏，面板滑回中央
    if (isSplitWaiting()) {
      exitSplit();
      return;
    }
    // 全屏时 Esc 先退回窗口态，再按一次才关闭
    if (root.classList.contains('is-full')) {
      toggleFull(false);
      return;
    }
    // 分屏时 Esc 先收起焦点栏的回复抽屉，再退分屏，浮层本身保留
    if (splitOn) {
      const pane = activePane();
      if (pane && pane.sideOn) {
        setSideOpen(false, pane);
        return;
      }
      exitSplit();
      return;
    }
    requestClose();
  }

  function onPopState() {
    if (root && !closing) animateClose();
  }

  /** 操作栏「评论」：把焦点送进回复输入框 */
  function focusComposer() {
    // 分屏时回复框待在焦点栏的抽屉里：抽屉收起时先拉出来，再聚焦
    if (splitOn) {
      const pane = activePane();
      if (pane && !pane.sideOn) setSideOpen(true, pane);
    }
    const ta = root && root.querySelector('[data-role="composer"]');
    if (!ta) return;
    if (composerEditor) {
      composerEditor.focusEnd();
      return;
    }
    ta.focus();
  }

  // ---------------------------- 操作栏「更多」菜单 ----------------------------

  function toggleRailMenu(pane) {
    if (!root) return;
    const p = pane || activePane();
    const scope = p && p.railEl;
    if (!scope) return;
    const menu = scope.querySelector('[data-role="rail-menu"]');
    if (!menu) return;
    const willOpen = menu.hidden;
    // 两栏各有自己的菜单：打开这一栏前先把另一栏的收掉
    closeRailMenu();
    menu.hidden = !willOpen;
    const btn = scope.querySelector('[data-act="more"]');
    if (btn) btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) {
      refreshMuteMenuItem();
      const first = menu.querySelector('.pco-menu-item');
      if (first) first.focus({ preventScroll: true });
    }
  }

  function closeRailMenu(pane) {
    if (!root) return;
    const list = pane ? [pane] : [panes.a, panes.b];
    list.forEach((p) => {
      const scope = p && p.railEl;
      if (!scope) return;
      const menu = scope.querySelector('[data-role="rail-menu"]');
      if (menu && !menu.hidden) menu.hidden = true;
      const btn = scope.querySelector('[data-act="more"]');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  // ---------------------------- 静音当前对话 ----------------------------

  /** 静音列表归一：与后台 / 设置页保持同一结构，按 id 去重并限制条数 */
  function normalizeMuteList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      const id = String((item && typeof item === 'object' ? item.id : item) || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        title: item && typeof item === 'object' && item.title ? String(item.title).slice(0, 120) : '',
        at: item && typeof item === 'object' ? Number(item.at) || 0 : 0
      });
    }
    return out.slice(-200);
  }

  function readNotifyConfig() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(NOTIFY_KEY, (raw) => {
          const saved = raw && raw[NOTIFY_KEY];
          resolve(saved && typeof saved === 'object' ? saved : {});
        });
      } catch (e) {
        resolve({});
      }
    });
  }

  function writeNotifyConfig(cfg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set({ [NOTIFY_KEY]: cfg }, () => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve();
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  /** 「更多」菜单项是「图标 + 文案」两栏结构，改文案要落在文案节点上，不能整体覆盖 textContent */
  function setMenuItemLabel(btn, label) {
    if (!btn) return;
    const el = btn.querySelector('.pco-menu-label');
    if (el) el.textContent = label;
    else btn.textContent = label;
  }

  /** 按当前讨论的静音状态刷新「更多」菜单文案 */
  async function refreshMuteMenuItem() {
    const pane = activePane();
    const topic = pane && pane.view && pane.view.topic;
    const btn = pane && pane.railEl && pane.railEl.querySelector('[data-act="more-mute"]');
    if (!btn) return;
    if (!topic || !topic.id) {
      setMenuItemLabel(btn, '静音对话');
      return;
    }
    const cfg = await readNotifyConfig();
    const muted = normalizeMuteList(cfg.mutedTopics).some((t) => t.id === String(topic.id));
    setMenuItemLabel(btn, muted ? '取消静音对话' : '静音对话');
  }

  /** 静音 / 取消静音当前对话：只停止系统通知推送，不删除讨论与站内未读 */
  async function toggleMuteTopic() {
    const topic = view && view.topic;
    if (!topic || !topic.id) {
      toast('帖子还在加载，请稍后再试', 'err');
      return;
    }
    const id = String(topic.id);
    const cfg = await readNotifyConfig();
    const list = normalizeMuteList(cfg.mutedTopics);
    const at = list.findIndex((t) => t.id === id);
    let muted;
    if (at >= 0) {
      list.splice(at, 1);
      muted = false;
    } else {
      list.push({ id, title: String(topic.title || '').slice(0, 120), at: Date.now() });
      muted = true;
    }
    try {
      await writeNotifyConfig({ ...cfg, mutedTopics: list.slice(-200) });
      const btn = root && root.querySelector('[data-act="more-mute"]');
      setMenuItemLabel(btn, muted ? '取消静音对话' : '静音对话');
      toast(muted ? '已静音该对话，不再推送相关通知' : '已取消静音', 'ok');
    } catch (e) {
      toast('操作失败：' + (e && e.message ? e.message : e), 'err');
    }
  }

  // ---------------------------- 操作栏「AI 助手」开关 ----------------------------

  const AI_HIDDEN_KEY = 'pco_ai_hidden';

  /** 某项 AI 能力是否开启（总开关优先；summary 复用已有的 enabled 键） */
  function aiFeatureOn(name) {
    if (aiConfig.aiEnabled === false) return false;
    if (name === 'summary') return aiConfig.enabled !== false;
    return aiConfig[name] !== false;
  }

  /** AI 面板：分屏时跟随焦点栏，避免把结果写进另一栏 */
  function aiScopeEl() {
    if (splitOn) {
      const pane = activePane();
      if (pane && pane.el) return pane.el;
    }
    return root;
  }

  /** 按设置隐藏 AI 入口；关闭后同时清掉面板内容，避免展示缓存结果 */
  function applyAiAvailability() {
    if (!root) return;
    const summary = aiFeatureOn('summary');
    const reply = aiConfig.aiEnabled !== false && aiConfig.aiReply !== false;
    const show = (sel, on) => {
      root.querySelectorAll(sel).forEach((el) => { el.hidden = !on; });
    };
    show('[data-act="ai-summarize"]', summary);
    show('[data-act="ai-summary"]', summary);
    show('[data-act="rail-ai"]', summary);
    show('[data-act="ai-write"], [data-act="ai-polish"]', reply);
    const tool = root.querySelector('[data-act="tool-ai"]');
    if (tool) tool.hidden = !(summary || reply);
    const pop = root.querySelector('[data-role="ai-pop"]');
    if (pop && !(summary || reply)) pop.hidden = true;
    if (!summary) {
      aiPanelText = '';
      aiPanelBusy = false;
      abortAi();
    }
    syncAiPanelVisibility();
  }

  /** 显示状态持久化：面板回到正文流，切帖 / 重渲染后按上次开关恢复 */
  function aiHidden() {
    try { return localStorage.getItem(AI_HIDDEN_KEY) === '1'; } catch (e) { return false; }
  }

  /**
   * 面板只在「已有总结内容」或「正在生成」时出现；
   * 空态（标题栏、虚线占位、min-height）整块隐藏，不占版面。
   */
  function syncAiPanelVisibility() {
    if (!root) return;
    const panel = aiScopeEl().querySelector('[data-role="ai-panel"]');
    if (!panel) return;
    const hasText = !!String(aiPanelText || '').trim();
    const visible = aiFeatureOn('summary') && !aiHidden() && (hasText || aiPanelBusy);
    panel.hidden = !visible;
    const note = panel.querySelector('[data-role="ai-note"]');
    if (note) note.hidden = !hasText;
    root.querySelectorAll('[data-act="rail-ai"]').forEach((btn) => {
      btn.setAttribute('aria-expanded', visible ? 'true' : 'false');
    });
  }

  function setAiHidden(hidden) {
    try { localStorage.setItem(AI_HIDDEN_KEY, hidden ? '1' : '0'); } catch (e) { /* 隐私模式忽略 */ }
    syncAiPanelVisibility();
  }

  /** 每栏的操作栏各插一枚 AI 按钮，只做显示 / 隐藏，不再弹浮层 */
  function mountRailAi() {
    if (!root) return;
    root.querySelectorAll('.pco-rail').forEach((rail) => {
      if (rail.querySelector('[data-act="rail-ai"]')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pco-rail-btn';
      btn.setAttribute('data-act', 'rail-ai');
      btn.title = 'AI 助手';
      btn.setAttribute('aria-label', 'AI 助手');
      btn.innerHTML = icon('sparkles', 18);
      const more = rail.querySelector('[data-act="more"]');
      if (more) rail.insertBefore(btn, more); else rail.appendChild(btn);
    });
    setAiHidden(aiHidden());
  }

  // ---------------------------- 回复编辑器工具 ----------------------------

  function composerInput() {
    return root && root.querySelector('[data-role="composer"]');
  }

  /** 初始化回复框的所见即所得编辑器（全屏与普通状态共用同一实例） */
  let composerEditor = null;
  function initComposerEditor() {
    const host = composerInput();
    if (!host || !window.PCOEditor) return;
    // 每次打开浮层都是新的 DOM，旧实例只做销毁，不复用
    if (composerEditor) composerEditor.destroy();
    // 清掉模板里可能残留的空白，避免 :empty 占位符失效
    if (!host.textContent.trim() && !host.querySelector('img,table,hr,pre,blockquote')) {
      host.innerHTML = '';
    }
    composerEditor = new window.PCOEditor(host, {
      getMentionName: (id) => {
        const hit = mentionNames.get(id);
        return (hit && hit.name) || shortMentionId(id);
      },
      onChange: () => {
        paintComposerCount();
        if (!composerFull) growComposer(host);
      },
      onRendered: (el) => {
        localizeMentions(el, null);
        if (composerEditor) composerEditor.refreshState();
      }
    });
    bindComposerDrop(host);
  }

  /** 统一取回复框里的 Markdown 内容 */
  function composerMarkdown() {
    return composerEditor ? composerEditor.getMarkdown() : '';
  }

  function toggleExtraTools(btn) {
    if (!root) return;
    const extra = root.querySelector('[data-role="extra-tools"]');
    if (!extra) return;
    extra.hidden = !extra.hidden;
    if (btn) btn.setAttribute('aria-expanded', extra.hidden ? 'false' : 'true');
    // 展开/收起第二行会移动工具条，已打开的弹层跟着重新贴靠
    placePop();
  }

  function closePops() {
    if (!root) return;
    openPopName = '';
    root.querySelectorAll('.pco-pop').forEach((pop) => { pop.hidden = true; });
    ['tool-emoji', 'tool-image', 'tool-ai'].forEach((act) => {
      const btn = root.querySelector('[data-act="' + act + '"]');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  function togglePop(name) {
    if (!root) return;
    const pop = root.querySelector('[data-role="' + name + '-pop"]');
    if (!pop) return;
    const willOpen = pop.hidden;
    closePops();
    pop.hidden = !willOpen;
    const btn = root.querySelector('[data-act="tool-' + name + '"]');
    if (btn) btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (!willOpen) return;
    openPopName = name;
    // 点击工具按钮会让输入框失焦，先记住此时的光标位置
    rememberInsertPoint();
    if (name === 'emoji') {
      // 表情数据先拉：图库常驻条只是附加 UI，它出问题也不能挡住表情本身
      loadEmojiPicker();
      try { ensureEmojiGalleryStrip(); } catch (e) { /* 常驻条异常不影响表情面板 */ }
    } else if (name === 'image') openImagePicker();
    // 先按当前工具条位置落位，异步内容渲染完后再校正一次
    placePop();
  }

  /**
   * 弹层的对齐基准：优先工具条；工具条被收起或还没布局时退到回复框、回复侧栏。
   * 都量不到才返回 null——否则弹层会停在 CSS 的 left/top: 0 上，跑到视口左上角。
   */
  function popAnchorRect(tools) {
    const composer = root.querySelector('.pco-composer');
    // 回复框会跟着焦点栏换抽屉：对齐基准优先跟着它所在的那一份侧栏
    const ownSide = composer && composer.parentNode &&
      composer.parentNode.classList && composer.parentNode.classList.contains('pco-side')
      ? composer.parentNode
      : null;
    const candidates = [tools, root.querySelector('.pco-composer-box'), ownSide, root.querySelector('.pco-side')];
    for (const el of candidates) {
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width || r.height) return r;
    }
    return null;
  }

  /** 弹层挂在 #pco-root 下、position: fixed，按工具条位置贴合视口计算坐标 */
  function placePop() {
    if (!root || !openPopName) return;
    const pop = root.querySelector('[data-role="' + openPopName + '-pop"]');
    const tools = root.querySelector('[data-role="tools"]');
    if (!pop || pop.hidden) return;
    const anchor = popAnchorRect(tools);
    if (!anchor) return;
    const gap = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    // 水平：默认与工具条左对齐（留 8px），右侧放不下就贴视口右侧
    let left = anchor.left + gap;
    left = Math.max(gap, Math.min(left, vw - w - gap));
    // 垂直：优先在工具条上方展开；上方空间不足时翻到下方
    let top = anchor.top - gap - h;
    const above = top >= gap;
    if (!above) top = anchor.bottom + gap;
    top = Math.max(gap, Math.min(top, vh - h - gap));
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
    pop.style.transformOrigin = above ? '0 100%' : '0 0';
  }

  /** 记录回复框当前光标，供表情/图片弹层使用 */
  function rememberInsertPoint() {
    if (composerEditor) composerEditor.saveSelection();
    insertPoint = null;
  }

  /** 在光标处插入内容：表情/图片引用直接渲染为富文本，其余按纯文本插入 */
  function insertAtCursor(text) {
    if (!composerEditor || !text) return false;
    const current = composerMarkdown();
    if (current.length + text.length > 4000) {
      toast('回复内容超过 4000 字限制', 'err');
      return false;
    }
    const emoji = /^!\[emoji:([\w-]+)\]$/.exec(text);
    if (emoji) {
      composerEditor.insertEmoji(emoji[1]);
      return true;
    }
    const imgRef = /^!\[([0-9A-Za-z_-]{8,})\]$/.exec(text);
    if (imgRef) {
      composerEditor.insertImageRef(imgRef[1]);
      return true;
    }
    composerEditor.insertText(text);
    return true;
  }

  /** 普通状态的排版工具：直接对富文本选区生效 */
  function wrapSelection(before, after) {
    if (!composerEditor) return;
    if (before === '**') composerEditor.exec('bold');
    else if (before === '*') composerEditor.exec('italic');
    else if (before === '~~') composerEditor.exec('strikeThrough');
    else if (before === '`') composerEditor.insertInlineCode();
    else if (before === '> ') composerEditor.toggleBlock('blockquote');
    else composerEditor.exec('bold');
  }

  /** 在当前行加前缀：引用/列表改为切换块级格式 */
  function prefixLine(prefix) {
    if (!composerEditor) return;
    if (prefix === '> ') composerEditor.toggleBlock('blockquote');
    else if (prefix === '- ') composerEditor.toggleList(false);
    else if (prefix === '1. ') composerEditor.toggleList(true);
  }

  /**
   * 打开共享公式面板，把结果落进浮层回复编辑器。
   * 面板挂在 body 上，但浮层根节点层级更高（2147483600），所以要单独抬高一层，
   * 否则面板会被浮层盖住、点不到。
   */
  function openComposerMath(display) {
    if (!composerEditor) return;
    const P = window.PickScribeMathPanel;
    if (!P) {
      // 面板模块没加载时退回旧的「直接塞模板」，至少不阻断回复
      if (display) composerEditor.insertBlockMath(); else composerEditor.insertInlineMath();
      return;
    }
    const ok = P.open({
      tex: composerEditor.getSelectedText() || '',
      display: !!display,
      pushHeaders: false,          // 浮层下面是被遮住的站点页面，别去改它的顶栏
      zIndex: 2147483601,
      hint: '点预览里的符号可定位源码 · Tab 跳占位 · Ctrl+Enter 插入',
      onCommit: (tex, d) => composerEditor.insertMath(tex, d)
    });
    if (!ok) {
      if (display) composerEditor.insertBlockMath(); else composerEditor.insertInlineMath();
    }
  }

  /** 全屏工具栏的动作分发 */
  function runEditorAction(act, btn) {
    if (!composerEditor) return true;
    switch (act) {
      case 'ed-undo': composerEditor.undo(); return true;
      case 'ed-redo': composerEditor.redo(); return true;
      case 'ed-h1': composerEditor.toggleHeading(1); return true;
      case 'ed-h2': composerEditor.toggleHeading(2); return true;
      case 'ed-h3': composerEditor.toggleHeading(3); return true;
      case 'ed-h4': composerEditor.toggleHeading(4); return true;
      case 'ed-p': composerEditor.toggleHeading(0); return true;
      case 'ed-align-left': composerEditor.exec('justifyLeft'); return true;
      case 'ed-align-center': composerEditor.exec('justifyCenter'); return true;
      case 'ed-align-right': composerEditor.exec('justifyRight'); return true;
      case 'ed-color': composerEditor.openPalette(btn, 'color'); return true;
      case 'ed-highlight': composerEditor.openPalette(btn, 'highlight'); return true;
      case 'ed-ol': composerEditor.toggleList(true); return true;
      case 'ed-codeblock': composerEditor.insertCodeBlock(); return true;
      case 'ed-table':
        composerEditor.insertTable();
        return true;
      case 'ed-hr': composerEditor.insertHr(); return true;
      case 'ed-math-inline': openComposerMath(false); return true;
      case 'ed-math-block': openComposerMath(true); return true;
      case 'ed-video': {
        const url = window.prompt('粘贴哔哩哔哩播放器地址：', 'https://player.bilibili.com/player.html?bvid=');
        if (url == null) return true;
        if (!composerEditor.insertVideo(url)) {
          toast('只支持 player.bilibili.com 播放器地址', 'err');
        }
        return true;
      }
      case 'ed-clear': composerEditor.clearFormat(); return true;
      case 'ed-find': composerEditor.findReplace(); return true;
      default: return false;
    }
  }

  // ---------------------------- 原生表情合集 ----------------------------

  const EMOJI_PAGE_SIZE = 20;
  const EMOJI_COL_PAGE = 6;
  const emojiPicker = {
    loaded: false,
    loading: false,
    error: '',
    collections: [],
    colPage: 0,
    collection: null,
    page: 1,
    pages: 1,
    items: [],
    itemLoading: false,
    itemError: '',
    reqId: 0
  };
  /** 当前这一页表情图的加载统计：整页都失败时把面板切成「重试」态 */
  let emojiImgTotal = 0;
  let emojiImgFailed = 0;

  /** 站点接口可能返回数组或 {items}，统一取列表 */
  function listOf(data) {
    if (Array.isArray(data)) return data;
    return data && Array.isArray(data.items) ? data.items : [];
  }

  async function loadEmojiPicker() {
    if (!root) return;
    if (emojiPicker.loading) { paintEmojiPicker(); return; }
    if (emojiPicker.loaded && !emojiPicker.error) { paintEmojiPicker(); return; }
    emojiPicker.loading = true;
    emojiPicker.error = '';
    paintEmojiPicker();
    try {
      const all = [];
      let page = 1;
      while (page <= 20) {
        const data = await apiSend('/emoji-collections?page=' + page + '&pageSize=100', 'GET');
        if (!root) return;
        const items = listOf(data);
        items.forEach((item) => { if (item && item.id) all.push(item); });
        const total = Number(data && data.total) || all.length;
        if (!items.length || all.length >= total) break;
        page += 1;
      }
      emojiPicker.collections = all;
      emojiPicker.loaded = true;
      emojiPicker.colPage = 0;
      emojiPicker.collection = all[0] || null;
      emojiPicker.items = [];
      emojiPicker.page = 1;
      emojiPicker.pages = 1;
      if (!all.length) emojiPicker.error = '还没有可用的表情合集';
      if (emojiPicker.collection) await loadEmojiPage(1);
    } catch (err) {
      if (!root) return;
      emojiPicker.error = err && err.status === 401
        ? '登录后可以使用表情合集'
        : '表情合集加载失败，已切换为常用表情';
    } finally {
      emojiPicker.loading = false;
      paintEmojiPicker();
    }
  }

  async function loadEmojiPage(page) {
    const col = emojiPicker.collection;
    if (!col) return;
    const req = ++emojiPicker.reqId;
    emojiPicker.itemLoading = true;
    emojiPicker.itemError = '';
    paintEmojiPicker();
    try {
      const data = await apiSend(
        '/emojis?collectionId=' + encodeURIComponent(col.id) + '&page=' + page,
        'GET'
      );
      if (req !== emojiPicker.reqId || !root) return;
      const items = listOf(data).filter((it) =>
        it && it.id && (!it.state || it.state === 'ACTIVE'));
      emojiPicker.items = items;
      emojiPicker.page = page;
      const total = Number(data && data.total) || items.length;
      const size = Number(data && data.pageSize) || EMOJI_PAGE_SIZE;
      emojiPicker.pages = Math.max(1, Math.ceil(total / Math.max(1, size)));
    } catch (err) {
      if (req !== emojiPicker.reqId || !root) return;
      emojiPicker.items = [];
      emojiPicker.itemError = err && err.status === 401
        ? '登录后可以使用表情'
        : '表情加载失败，请重试';
    } finally {
      if (req === emojiPicker.reqId) {
        emojiPicker.itemLoading = false;
        paintEmojiPicker();
      }
    }
  }

  function selectEmojiCollection(id) {
    const idx = emojiPicker.collections.findIndex((c) => String(c.id) === String(id));
    if (idx < 0) return;
    emojiPicker.collection = emojiPicker.collections[idx];
    emojiPicker.colPage = Math.floor(idx / EMOJI_COL_PAGE);
    emojiPicker.items = [];
    emojiPicker.page = 1;
    emojiPicker.pages = 1;
    loadEmojiPage(1);
  }

  function emojiColPage(dir) {
    const pages = Math.max(1, Math.ceil(emojiPicker.collections.length / EMOJI_COL_PAGE));
    emojiPicker.colPage = Math.max(0, Math.min(pages - 1, emojiPicker.colPage + dir));
    paintEmojiPicker();
  }

  function emojiPage(dir) {
    if (emojiPicker.itemLoading) return;
    const page = emojiPicker.page + dir;
    if (page < 1 || page > emojiPicker.pages) return;
    loadEmojiPage(page);
  }

  function pickEmoji(id) {
    if (!id) return;
    if (insertAtCursor('![emoji:' + id + ']')) closePops();
  }

  /**
   * 表情浮层顶部的「我的图库」常驻条：
   * 数据、常驻清单与设置窗都由 shared/gallery-pins.js 提供，这里只负责挂进面板并处理插入。
   */
  function ensureEmojiGalleryStrip() {
    const G = window.PickScribeGallery;
    const pop = root && root.querySelector('[data-role="emoji-pop"]');
    if (!G || !pop) return;
    let strip = pop.querySelector('.pcgp-strip');
    if (!strip) {
      strip = G.createStrip({
        onPick: (id) => {
          if (insertAtCursor('![' + id + ']')) closePops();
        }
      });
      // 放在表情合集选择器之前，常驻内容优先露出
      const anchor = pop.querySelector('[data-role="emoji-cols"]');
      pop.insertBefore(strip, anchor || null);
    }
    G.refreshStrip(strip);
  }

  /** 表情图片整页都加载失败：保留占位格子，下面给一条重试 */
  function paintEmojiImgError() {
    if (!root) return;
    const pop = root.querySelector('[data-role="emoji-pop"]');
    const stateEl = pop && pop.querySelector('[data-role="emoji-state"]');
    if (!stateEl) return;
    stateEl.hidden = false;
    stateEl.innerHTML = '<span>表情图片加载失败，请重试</span>' +
      '<button type="button" class="pco-emoji-retry" data-act="emoji-retry">重试</button>';
    if (openPopName === 'emoji') placePop();
  }

  /**
   * 单张表情图加载失败：把格子换成占位块，面板不会空出一片。
   * 整页都失败时再补「重试」，让用户能自己恢复。
   */
  function onEmojiImgError(e) {
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.parentNode) return;
    const cell = img.parentNode;
    if (!cell.classList || !cell.classList.contains('pco-emoji-item')) return;
    if (cell.classList.contains('is-broken')) return;
    cell.classList.add('is-broken');
    emojiImgFailed += 1;
    if (emojiImgTotal && emojiImgFailed >= emojiImgTotal) paintEmojiImgError();
  }

  function paintEmojiPicker() {
    if (!root) return;
    const pop = root.querySelector('[data-role="emoji-pop"]');
    if (!pop) return;
    const colsEl = pop.querySelector('[data-role="emoji-cols"]');
    const gridEl = pop.querySelector('[data-role="emoji-grid"]');
    const stateEl = pop.querySelector('[data-role="emoji-state"]');
    const nameEl = pop.querySelector('[data-role="emoji-colname"]');
    const pageEl = pop.querySelector('[data-role="emoji-page"]');
    const prev = pop.querySelector('[data-act="emoji-prev"]');
    const next = pop.querySelector('[data-act="emoji-next"]');
    if (!colsEl || !gridEl || !stateEl) return;
    // 表情图失败不会冒泡，只能在捕获阶段接；绑定一次，之后重绘不用重绑
    if (!gridEl.__pcoImgErr) {
      gridEl.__pcoImgErr = true;
      gridEl.addEventListener('error', onEmojiImgError, true);
    }

    const colPages = Math.max(1, Math.ceil(emojiPicker.collections.length / EMOJI_COL_PAGE));
    emojiPicker.colPage = Math.max(0, Math.min(colPages - 1, emojiPicker.colPage));
    const start = emojiPicker.colPage * EMOJI_COL_PAGE;
    const visible = emojiPicker.collections.slice(start, start + EMOJI_COL_PAGE);
    colsEl.innerHTML = visible.map((col) => {
      const active = emojiPicker.collection &&
        String(emojiPicker.collection.id) === String(col.id);
      const cover = col.coverUrl ? absUrl(col.coverUrl) : '';
      return '<button type="button" class="pco-emoji-col' + (active ? ' is-active' : '') + '" ' +
        'data-act="emoji-col" data-id="' + esc(col.id) + '" ' +
        'title="' + esc(col.name || '表情合集') + '">' +
        (cover
          ? '<img src="' + esc(cover) + '" alt="" decoding="async" />'
          : '<span>' + esc(String(col.name || '表').slice(0, 1)) + '</span>') +
      '</button>';
    }).join('');
    const colPrev = pop.querySelector('[data-act="emoji-col-prev"]');
    const colNext = pop.querySelector('[data-act="emoji-col-next"]');
    if (colPrev) colPrev.disabled = emojiPicker.colPage <= 0;
    if (colNext) colNext.disabled = emojiPicker.colPage >= colPages - 1;
    if (nameEl) nameEl.textContent = emojiPicker.collection ? (emojiPicker.collection.name || '') : '';

    // 每次重绘都重新统计这一页的图片加载结果
    emojiImgTotal = 0;
    emojiImgFailed = 0;

    if (emojiPicker.loading || (emojiPicker.itemLoading && !emojiPicker.items.length)) {
      gridEl.innerHTML = '';
      stateEl.hidden = false;
      stateEl.innerHTML = '<span>正在加载表情…</span>';
    } else if (emojiPicker.error && !emojiPicker.collections.length) {
      // 接口不可用时退回常用 emoji，保证回复框仍能插入表情
      gridEl.innerHTML = EMOJIS.map((e) =>
        '<button type="button" class="pco-emoji" data-act="emoji" data-emoji="' + esc(e) + '">' +
          esc(e) +
        '</button>'
      ).join('');
      stateEl.hidden = false;
      stateEl.innerHTML = '<span>' + esc(emojiPicker.error) + '</span>' +
        '<button type="button" class="pco-emoji-retry" data-act="emoji-retry">重试</button>';
    } else if (emojiPicker.itemError) {
      gridEl.innerHTML = '';
      stateEl.hidden = false;
      stateEl.innerHTML = '<span>' + esc(emojiPicker.itemError) + '</span>' +
        '<button type="button" class="pco-emoji-retry" data-act="emoji-retry">重试</button>';
    } else if (!emojiPicker.items.length) {
      gridEl.innerHTML = '';
      stateEl.hidden = false;
      stateEl.textContent = emojiPicker.collections.length
        ? '这个合集还没有表情'
        : '还没有可用的表情合集';
    } else {
      stateEl.hidden = true;
      stateEl.innerHTML = '';
      gridEl.innerHTML = emojiPicker.items.map((it) => {
        const src = it.imageUrl
          ? absUrl(it.imageUrl)
          : '/api/v1/emojis/' + encodeURIComponent(it.id) + '/image';
        return '<button type="button" class="pco-emoji-item" data-act="emoji-pick" ' +
          'data-id="' + esc(it.id) + '" title="插入表情">' +
          '<img src="' + esc(src) + '" alt="" decoding="async" />' +
        '</button>';
      }).join('');
      emojiImgTotal = emojiPicker.items.length;
    }

    if (pageEl) pageEl.textContent = emojiPicker.page + ' / ' + Math.max(1, emojiPicker.pages);
    if (prev) prev.disabled = emojiPicker.page <= 1 || emojiPicker.itemLoading;
    if (next) next.disabled = emojiPicker.page >= emojiPicker.pages || emojiPicker.itemLoading;
    // 表情数量变化后高度会变，重新贴靠工具条
    if (openPopName === 'emoji') placePop();
  }

  // ---------------------------- 原生个人图盘 ----------------------------

  const imagePicker = {
    loading: false,
    error: '',
    files: [],
    nextCursor: '',
    hasNext: false,
    selected: '',
    quota: null,
    uploading: false,
    uploadPercent: 0,
    uploadError: '',
    reqId: 0,
    policy: null,
    policyAt: 0
  };

  function imageFileId(file) {
    if (!file) return '';
    return file.id || (file.file && file.file.id) || '';
  }

  function imageErrorMessage(err) {
    const status = err && err.status;
    if (status === 401) return '请先登录后使用个人图盘';
    if (status === 403) return '当前账号暂时无法使用个人图盘';
    if (status === 429) return '请求过于频繁，请稍后再试';
    if (status === 404) return '个人图盘接口暂不可用';
    return '个人图盘加载失败，请重试';
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function imageRemaining() {
    const q = imagePicker.quota;
    if (!q) return null;
    const candidates = [
      q.remainingBytes,
      q.remaining,
      q.availableBytes,
      q.storage && q.storage.remainingBytes
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      const n = Number(candidates[i]);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }

  function openImagePicker() {
    const pop = root && root.querySelector('[data-role="image-pop"]');
    if (!pop) return;
    imagePicker.error = '';
    imagePicker.uploadError = '';
    imagePicker.selected = '';
    paintImagePicker();
    loadImageFiles(true);
    loadImageStorage();
  }

  async function loadImageFiles(reset) {
    if (!root || imagePicker.loading) return;
    const req = ++imagePicker.reqId;
    imagePicker.loading = true;
    imagePicker.error = '';
    if (reset) {
      imagePicker.files = [];
      imagePicker.nextCursor = '';
      imagePicker.hasNext = false;
    }
    paintImagePicker();
    try {
      let path = '/files?scope=OWN&state=READY';
      if (!reset && imagePicker.nextCursor) {
        path += '&cursor=' + encodeURIComponent(imagePicker.nextCursor);
      }
      const data = await apiSend(path, 'GET');
      if (req !== imagePicker.reqId || !root) return;
      const seen = new Set(imagePicker.files.map((f) => imageFileId(f)));
      listOf(data).forEach((file) => {
        const id = imageFileId(file);
        if (!id || seen.has(id)) return;
        seen.add(id);
        imagePicker.files.push(file);
      });
      const info = data && data.pageInfo;
      imagePicker.hasNext = !!(info && info.hasNextPage && info.nextCursor);
      imagePicker.nextCursor = (info && info.nextCursor) || '';
    } catch (err) {
      if (req !== imagePicker.reqId || !root) return;
      imagePicker.error = imageErrorMessage(err);
    } finally {
      if (req === imagePicker.reqId) {
        imagePicker.loading = false;
        paintImagePicker();
      }
    }
  }

  async function loadImageStorage() {
    try {
      const data = await apiSend('/file-storage', 'GET');
      if (!root) return;
      imagePicker.quota = data || null;
      paintImagePicker();
    } catch (e) { /* 容量读取失败不影响选择已有图片 */ }
  }

  function paintImagePicker() {
    if (!root) return;
    const pop = root.querySelector('[data-role="image-pop"]');
    if (!pop) return;
    const body = pop.querySelector('[data-role="image-body"]');
    const grid = pop.querySelector('[data-role="image-grid"]');
    const state = pop.querySelector('[data-role="image-state"]');
    const more = pop.querySelector('[data-role="image-more"]');
    const quotaEl = pop.querySelector('[data-role="image-quota"]');
    const uploadBtn = pop.querySelector('[data-act="image-upload"]');
    const confirmBtn = pop.querySelector('[data-act="image-confirm"]');
    if (!grid || !state) return;
    const scrollTop = body ? body.scrollTop : 0;

    grid.innerHTML = imagePicker.files.map((file) => {
      const id = imageFileId(file);
      const active = id && String(id) === String(imagePicker.selected);
      return '<button type="button" class="pco-image-cell' + (active ? ' is-active' : '') + '" ' +
        'data-act="image-pick" data-id="' + esc(id) + '" title="选择这张图片">' +
        '<img src="/api/v1/files/' + encodeURIComponent(id) + '" alt="" loading="lazy" />' +
      '</button>';
    }).join('');
    if (more) more.hidden = !imagePicker.hasNext;

    let stateHtml = '';
    if (imagePicker.uploading) {
      const pct = Math.max(0, Math.min(100, imagePicker.uploadPercent));
      stateHtml = '<span>正在上传 ' + pct + '%</span>' +
        '<span class="pco-image-progress"><i style="width:' + pct + '%"></i></span>';
    } else if (imagePicker.uploadError) {
      stateHtml = '<span class="is-err">' + esc(imagePicker.uploadError) + '</span>';
    } else if (imagePicker.loading && !imagePicker.files.length) {
      stateHtml = '<span>正在加载个人图盘…</span>';
    } else if (imagePicker.error && !imagePicker.files.length) {
      stateHtml = '<span class="is-err">' + esc(imagePicker.error) + '</span>' +
        '<button type="button" class="pco-image-retry" data-act="image-retry">重试</button>';
    } else if (!imagePicker.loading && !imagePicker.files.length) {
      stateHtml = '<span>个人图盘还没有图片，选择本地图片上传吧</span>';
    }
    state.hidden = !stateHtml;
    state.innerHTML = stateHtml;

    const remaining = imageRemaining();
    if (quotaEl) {
      if (Number.isFinite(remaining)) {
        quotaEl.textContent = remaining > 0 ? '剩余 ' + fmtBytes(remaining) : '图盘空间已满';
      } else {
        quotaEl.textContent = '';
      }
    }
    if (uploadBtn) {
      uploadBtn.disabled = imagePicker.uploading ||
        (Number.isFinite(remaining) && remaining <= 0) ||
        (imagePicker.error && imagePicker.error.indexOf('登录') !== -1);
      uploadBtn.textContent = imagePicker.uploading ? '上传中…' : '选择本地图片';
    }
    if (confirmBtn) confirmBtn.disabled = !imagePicker.selected || imagePicker.uploading;
    if (body) body.scrollTop = scrollTop;
    // 图盘内容 / 上传进度会改变面板高度，重新贴靠工具条
    if (openPopName === 'image') placePop();
  }

  function confirmImage() {
    if (!imagePicker.selected) return;
    if (insertAtCursor('![' + imagePicker.selected + ']')) closePops();
  }

  function newIdempotencyKey() {
    let key = '';
    try {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) key = crypto.randomUUID();
    } catch (e) { /* noop */ }
    if (!key) key = 'pco-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    return key;
  }

  async function uploadImage(file) {
    if (!file || imagePicker.uploading) return;
    if (!/^image\//.test(file.type || '')) {
      toast('只能上传图片文件', 'err');
      return;
    }
    const remaining = imageRemaining();
    if (Number.isFinite(remaining) && remaining <= 0) {
      toast('个人图盘空间已满', 'err');
      return;
    }
    let policy = imagePicker.policy;
    if (!policy || Date.now() - imagePicker.policyAt > 60000) {
      try {
        policy = await apiSend('/file-upload-policy', 'GET');
        imagePicker.policy = policy;
        imagePicker.policyAt = Date.now();
      } catch (e) { policy = null; }
    }
    const rule = policy && (policy.policy || policy);
    const isAnimated = /gif|webp|apng/i.test(file.type || '');
    let max = Number(rule && (isAnimated ? rule.animatedMaxBytes : rule.staticMaxBytes));
    if (!Number.isFinite(max) || max <= 0) max = 20 * 1024 * 1024;
    if (file.size > max) {
      toast('图片超过 ' + fmtBytes(max) + ' 限制', 'err');
      return;
    }

    imagePicker.uploading = true;
    imagePicker.uploadPercent = 0;
    imagePicker.uploadError = '';
    paintImagePicker();

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/v1/files');
    xhr.withCredentials = true;
    xhr.timeout = 120000;
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Idempotency-Key', newIdempotencyKey());
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.round((ev.loaded / ev.total) * 100);
      imagePicker.uploadPercent = pct;
      // 只更新进度条，避免每个进度事件都重绘整张图盘
      const state = root && root.querySelector('[data-role="image-state"]');
      const bar = state && state.querySelector('.pco-image-progress i');
      if (bar) bar.style.width = pct + '%';
      const label = state && state.querySelector('span');
      if (label) label.textContent = '正在上传 ' + pct + '%';
    };
    const finishUpload = (ok, data, status) => {
      imagePicker.uploading = false;
      imagePicker.uploadPercent = 0;
      if (!root) return;
      if (ok) {
        imagePicker.uploadError = '';
        const id = data && (data.id || (data.file && data.file.id));
        if (!id) {
          imagePicker.uploadError = '上传失败：服务没有返回图片编号';
          paintImagePicker();
          return;
        }
        imagePicker.selected = id;
        if (insertAtCursor('![' + id + ']')) {
          closePops();
          toast('图片已插入');
        } else {
          imagePicker.uploadError = '图片已上传，但插入失败，请从图盘中选择';
          paintImagePicker();
        }
        loadImageFiles(true);
        loadImageStorage();
        // 新上传的图片要能在「我的图库」设置窗里立刻挑到，清掉共享缓存
        try { if (window.PickScribeGallery) window.PickScribeGallery.invalidate(); } catch (e) { /* noop */ }
        return;
      }
      const msg = (data && (data.message || data.reasonCode || data.code)) ||
        (status ? '上传失败 HTTP ' + status : '上传失败，请检查网络');
      imagePicker.uploadError = msg;
      toast('图片上传失败：' + msg, 'err');
      paintImagePicker();
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText || 'null'); } catch (e) { data = null; }
      finishUpload(xhr.status >= 200 && xhr.status < 300, data, xhr.status);
    };
    xhr.onerror = () => finishUpload(false, null, 0);
    xhr.ontimeout = () => finishUpload(false, null, 0);
    const form = new FormData();
    form.append('ownership', 'PERSONAL');
    form.append('file', file);
    xhr.send(form);
  }

  // ---------------------------- 全屏回复编辑器 ----------------------------

  function composerNode() {
    return root && root.querySelector('.pco-composer');
  }

  function fillComposerFullHeader() {
    if (!root) return;
    const target = root.querySelector('[data-role="cf-target"]');
    const topicEl = root.querySelector('[data-role="cf-topic"]');
    const t = view && view.replyTo;
    if (target) {
      target.textContent = t ? (t.name ? '回复 @' + t.name : '回复 #' + t.no) : '写回复';
    }
    if (topicEl) topicEl.textContent = (view && view.topic && view.topic.title) || '';
  }

  // ---------- 全屏排版工具栏：布局切换 / 字数 / 拖拽上传 ----------
  /** 三种工具栏布局，与帖子编辑页共用同一个存储键：compact → line → groups */
  const TB_KEY = 'pcr_toolbar_style';
  const TB_MODES = ['compact', 'line', 'groups'];
  const TB_NAMES = { compact: '紧凑', line: '分组线', groups: '功能组' };

  function readTbStyle() {
    try {
      const v = localStorage.getItem(TB_KEY);
      return TB_MODES.indexOf(v) > -1 ? v : 'compact';
    } catch (e) { return 'compact'; }
  }

  /** 只切类名、不重建 DOM，与帖子编辑页的工具栏布局行为一致 */
  function applyTbStyle(style, animate) {
    const layer = root && root.querySelector('[data-role="composer-full"]');
    if (!layer) return;
    const s = TB_MODES.indexOf(style) > -1 ? style : 'compact';
    layer.classList.toggle('is-tb-grouped', s !== 'compact');
    layer.classList.toggle('is-tb-labels', s === 'groups');
    const btn = layer.querySelector('[data-act="composer-layout"]');
    if (btn) {
      btn.classList.toggle('is-on', s !== 'compact');
      btn.setAttribute('title', '工具栏布局：' + TB_NAMES[s] + '（点击切换）');
    }
    if (animate) {
      const tb = layer.querySelector('.pco-ed-toolbar');
      if (tb) {
        tb.classList.remove('is-tb-anim');
        void tb.offsetWidth;
        tb.classList.add('is-tb-anim');
      }
    }
  }

  function cycleTbStyle() {
    const next = TB_MODES[(TB_MODES.indexOf(readTbStyle()) + 1) % TB_MODES.length];
    try { localStorage.setItem(TB_KEY, next); } catch (e) { /* noop */ }
    applyTbStyle(next, true);
  }

  /** 全屏头部的字数：按去掉空白后的字符数统计 */
  function paintComposerCount() {
    const el = root && root.querySelector('[data-role="cf-count"]');
    if (!el) return;
    const n = composerMarkdown().replace(/\s+/g, '').length;
    el.textContent = n + ' 字';
  }

  /** 拖拽图片到回复框直接上传，与帖子编辑页一致 */
  function hasImageFiles(dt) {
    if (!dt || !dt.types) return false;
    if (Array.prototype.indexOf.call(dt.types, 'Files') === -1) return false;
    const items = dt.items ? Array.prototype.slice.call(dt.items) : [];
    return items.length
      ? items.some((it) => it.kind === 'file' && /^image\//.test(it.type))
      : true;
  }

  function bindComposerDrop(host) {
    if (!host || host.__pcoDropBound) return;
    host.__pcoDropBound = true;
    const clear = () => host.classList.remove('is-dragover');
    host.addEventListener('dragover', (e) => {
      if (!hasImageFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      host.classList.add('is-dragover');
    });
    host.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && host.contains(e.relatedTarget)) return;
      clear();
    });
    host.addEventListener('drop', (e) => {
      if (!hasImageFiles(e.dataTransfer)) return;
      e.preventDefault();
      clear();
      const files = Array.prototype.slice.call(e.dataTransfer.files || [])
        .filter((f) => /^image\//.test(f.type || ''));
      files.slice(0, 4).forEach((f) => uploadImage(f));
    });
  }

  function toggleComposerFull(force, immediate) {
    if (!root) return;
    const on = force === undefined ? !composerFull : !!force;
    if (on === composerFull) return;
    const node = composerNode();
    const box = root.querySelector('.pco-composer-box');
    const layer = root.querySelector('[data-role="composer-full"]');
    const body = layer && layer.querySelector('[data-role="cf-body"]');
    if (!node || !box || !layer || !body) return;
    if (composerAnimTimer) {
      clearTimeout(composerAnimTimer);
      composerAnimTimer = null;
    }
    const btn = root.querySelector('[data-act="composer-full"]');
    const ta = composerInput();

    if (on) {
      closePops();
      node.style.transition = '';
      node.style.transform = '';
      node.style.transformOrigin = '';
      composerHome = node.parentNode;
      composerAnchor = document.createComment('pco-composer-home');
      if (composerHome) composerHome.insertBefore(composerAnchor, node);
      const first = node.getBoundingClientRect();
      layer.hidden = false;
      layer.style.background = '';
      layer.style.pointerEvents = '';
      body.appendChild(node);
      root.classList.add('is-composer-full');
      box.classList.add('pco-composer-box--full');
      composerFull = true;
      // 锁住页面滚动，避免全屏时背景还在跟着滚
      if (composerPageOverflow === null) {
        composerPageOverflow = document.documentElement.style.overflow || '';
        document.documentElement.style.overflow = 'hidden';
      }
      fillComposerFullHeader();
      applyTbStyle(readTbStyle(), false);
      paintComposerCount();
      if (btn) {
        btn.setAttribute('aria-expanded', 'true');
        btn.setAttribute('title', '退出全屏编辑');
      }
      const last = node.getBoundingClientRect();
      if (!immediate && !reducedMotion() && first.width > 0 && last.width > 0 && last.height > 0) {
        const dx = first.left - last.left;
        const dy = first.top - last.top;
        const sx = first.width / last.width;
        const sy = first.height / last.height;
        node.style.transformOrigin = 'top left';
        node.style.transition = 'none';
        node.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px) scale(' +
          sx.toFixed(3) + ',' + sy.toFixed(3) + ')';
        void node.offsetWidth;
        node.style.transition = 'transform ' + sec(0.38) + ' var(--pco-ease)';
        node.style.transform = '';
        composerAnimTimer = setTimeout(() => {
          composerAnimTimer = null;
          if (!root || !composerFull) return;
          node.style.transition = '';
          node.style.transform = '';
          node.style.transformOrigin = '';
        }, 430 / animSpeed + 40);
      }
      if (ta) {
        if (composerEditor) composerEditor.focusEnd();
        else ta.focus();
      }
      return;
    }

    // 退出全屏：把回复框搬回原位，并从全屏尺寸收回
    const first = node.getBoundingClientRect();
    layer.style.background = 'transparent';
    layer.style.pointerEvents = 'none';
    if (composerHome && composerAnchor && composerAnchor.parentNode === composerHome) {
      composerHome.insertBefore(node, composerAnchor);
    }
    if (composerAnchor && composerAnchor.parentNode) {
      composerAnchor.parentNode.removeChild(composerAnchor);
    }
    composerHome = null;
    composerAnchor = null;
    box.classList.remove('pco-composer-box--full');
    composerFull = false;
    root.classList.remove('is-composer-full');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('title', '全屏编辑');
    }
    if (ta) growComposer(ta);
    const last = node.getBoundingClientRect();
    const finish = () => {
      layer.hidden = true;
      layer.style.background = '';
      layer.style.pointerEvents = '';
      node.style.transition = '';
      node.style.transform = '';
      node.style.transformOrigin = '';
      if (composerPageOverflow !== null) {
        document.documentElement.style.overflow = composerPageOverflow;
        composerPageOverflow = null;
      }
      if (ta) {
        if (composerEditor) composerEditor.focusEnd();
        else ta.focus();
      }
    };
    if (immediate || reducedMotion() || first.width <= 0 || last.width <= 0 || last.height <= 0) {
      finish();
      return;
    }
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    const sx = first.width / last.width;
    const sy = first.height / last.height;
    node.style.transformOrigin = 'top left';
    node.style.transition = 'none';
    node.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px) scale(' +
      sx.toFixed(3) + ',' + sy.toFixed(3) + ')';
    void node.offsetWidth;
    node.style.transition = 'transform ' + sec(0.34) + ' var(--pco-ease)';
    node.style.transform = '';
    composerAnimTimer = setTimeout(() => {
      composerAnimTimer = null;
      if (!root) return;
      finish();
    }, 380 / animSpeed + 40);
  }

  // ---------------------------- AI 助手 ----------------------------

  function loadAiConfig() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.get(['pcai_config'], (raw) => {
        const saved = (raw && raw.pcai_config) || {};
        aiConfig = Object.assign(
          { aiEnabled: true, enabled: true, aiReply: true, provider: 'deepseek', model: 'deepseek-chat', apiKey: '' },
          saved
        );
      });
    } catch (e) { /* 非扩展环境忽略 */ }
  }

  function ensureAiPort() {
    if (aiPort) return aiPort;
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connect) return null;
      aiPort = chrome.runtime.connect({ name: 'pcai' });
    } catch (e) {
      aiPort = null;
      return null;
    }
    aiPort.onMessage.addListener((msg) => {
      const cb = aiPending;
      if (!cb || !msg || msg.id !== cb.id) return;
      if (msg.type === 'chunk') { if (cb.onChunk) cb.onChunk(msg.delta || ''); }
      else if (msg.type === 'done') { aiPending = null; if (cb.onDone) cb.onDone(msg); }
      else if (msg.type === 'error') { aiPending = null; if (cb.onError) cb.onError(msg); }
    });
    aiPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      aiPort = null;
      const cb = aiPending;
      aiPending = null;
      if (cb && cb.onError) cb.onError({ message: 'AI 后台连接已断开，请重试' });
    });
    return aiPort;
  }

  function abortAi() {
    if (aiPending && aiPort) {
      try { aiPort.postMessage({ type: 'abort', id: aiPending.id }); } catch (e) { /* noop */ }
    }
    aiPending = null;
    aiBusy = false;
    if (aiCommitFrame) {
      cancelAnimationFrame(aiCommitFrame);
      aiCommitFrame = 0;
    }
  }

  function setAiStatus(text) {
    const el = root && root.querySelector('[data-role="ai-status"]');
    if (el) el.textContent = text;
  }

  function aiMessages(kind, topic, draft) {
    if (kind === 'polish') {
      return [
        { role: 'system', content: '你是中文写作润色助手。用户会给出回复草稿，你只输出修改后的文本本身：' +
          '不要解释、不要对比、不要加前缀，也不要用代码围栏包裹。保持原意与事实不变，不要添加原文没有的信息；' +
          '保留 @提及、链接、代码与专有名词。' },
        { role: 'user', content: '修改要求：让表达更自然、信息更清楚，保持原有语气。\n\n草稿：\n' +
          draft.slice(0, 4000) }
      ];
    }
    const bodyText = plainText(topic.firstPost && topic.firstPost.cookedHtml).slice(0, 2500);
    return [
      { role: 'system', content: '你是 Pickcat 社区的回帖助手。根据用户给出的帖子标题与正文，写一条可以直接发布的中文回复。' +
        '只输出回复正文本身：不要开场白、解释或总结；不要编造帖子中不存在的事实；' +
        '语气像真实用户，自然、有信息量，不堆砌套话。' },
      { role: 'user', content: '帖子标题：' + (topic.title || '（无标题）') +
        '\n\n帖子正文：\n' + (bodyText || '（正文为空）') }
    ];
  }

  function runAi(kind) {
    if (aiConfig.aiEnabled === false || aiConfig.aiReply === false) return;
    if (!view || !view.topic || aiBusy) return;
    const ta = composerInput();
    if (!ta) return;

    const draft = composerEditor
      ? composerEditor.getMarkdown()
      : String(ta.textContent || '').trim();
    if (kind === 'polish' && !draft) {
      toast('先写几句草稿再润色', 'err');
      ta.focus();
      return;
    }
    if (!aiConfig.apiKey && aiConfig.provider !== 'ollama' && aiConfig.provider !== 'custom') {
      setAiStatus('还没有配置 API Key，请到扩展设置里填写模型与密钥');
      toast('请先在扩展设置里配置 AI 模型与密钥', 'err');
      return;
    }

    const port = ensureAiPort();
    if (!port) {
      setAiStatus('扩展后台不可用，请刷新页面后重试');
      return;
    }

    aiBusy = true;
    setAiStatus('生成中…');
    const id = 'o' + (++aiSeq);
    let acc = '';

    const commit = () => {
      if (!root) return;
      const text = acc.trim();
      if (!text) return;
      // 流式输出按帧合并，避免每个 chunk 都重绘整篇富文本
      if (aiCommitFrame) return;
      aiCommitFrame = requestAnimationFrame(() => {
        aiCommitFrame = 0;
        if (!root) return;
        if (composerEditor) composerEditor.setMarkdown(acc.trim());
        else ta.textContent = acc.trim();
        growComposer(ta);
      });
    };

    const restoreDraft = () => {
      if (composerEditor) composerEditor.setMarkdown(draft);
      else ta.textContent = draft;
      growComposer(ta);
    };

    aiPending = {
      id: id,
      onChunk: (delta) => {
        acc += delta;
        commit();
      },
      onDone: (msg) => {
        aiBusy = false;
        acc = (msg && msg.text) || acc;
        if (!acc.trim()) {
          setAiStatus('模型返回了空内容，请重试或更换模型');
          if (kind === 'polish' && draft) restoreDraft();
        } else {
          commit();
          setAiStatus('已生成，可直接发送或再修改');
          if (composerEditor) composerEditor.focusEnd();
          else ta.focus();
        }
      },
      onError: (err) => {
        aiBusy = false;
        const message = (err && err.message) || '生成失败，请重试';
        setAiStatus(message);
        toast(message, 'err');
        if (kind === 'polish' && draft) restoreDraft();
      }
    };

    try {
      port.postMessage({ type: 'start', id: id, messages: aiMessages(kind, view.topic, draft),
        cacheKey: null, bypass: true });
    } catch (e) {
      aiPending = null;
      aiBusy = false;
      setAiStatus('AI 后台连接失败，请重试');
    }
  }

  // ---------------------------- AI 总结 ----------------------------

  /** 行内 Markdown：代码 / 链接 / 加粗 / 斜体（文本已转义） */
  function mdInline(text) {
    let s = esc(text);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s（(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return s;
  }

  /** 轻量 Markdown 渲染（只用于 AI 总结输出，文本均先转义） */
  function mdRender(md) {
    const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    const stack = [];   // 列表栈：{ tag: 'ul'|'ol', indent }

    const closeLists = (indent) => {
      while (stack.length && stack[stack.length - 1].indent > indent) {
        out.push('</' + stack.pop().tag + '>');
      }
    };
    const closeAll = () => closeLists(-1);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trimEnd();
      if (!line.trim()) { closeAll(); continue; }

      if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { closeAll(); out.push('<hr>'); continue; }

      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        closeAll();
        const lv = Math.min(6, heading[1].length + 2);
        out.push('<h' + lv + '>' + mdInline(heading[2]) + '</h' + lv + '>');
        continue;
      }

      const quote = line.match(/^\s*>\s?(.*)$/);
      if (quote) { closeAll(); out.push('<blockquote>' + mdInline(quote[1]) + '</blockquote>'); continue; }

      const item = line.match(/^([ \t]*)([-*+•]|\d+[.)])\s+(.*)$/);
      if (item) {
        const indent = item[1].replace(/\t/g, '  ').length;
        const tag = /^\d/.test(item[2]) ? 'ol' : 'ul';
        closeLists(indent);
        const top = stack[stack.length - 1];
        if (!top || top.indent < indent || top.tag !== tag) {
          out.push('<' + tag + '>');
          stack.push({ tag: tag, indent: indent });
        }
        out.push('<li>' + mdInline(item[3]) + '</li>');
        continue;
      }

      closeAll();
      out.push('<p>' + mdInline(line) + '</p>');
    }
    closeAll();
    return out.join('');
  }

  // ---------------------------- AI 助手 ----------------------------

  function aiPanelParts() {
    if (!root) return null;
    // 分屏时 AI 面板分属两栏，只操作焦点栏里的那一块
    const scope = aiScopeEl();
    return {
      out: scope.querySelector('[data-role="ai-panel-out"]'),
      status: scope.querySelector('[data-role="ai-panel-status"]'),
      stop: scope.querySelector('[data-act="ai-stop"]'),
      copy: scope.querySelector('[data-act="ai-copy"]')
    };
  }

  function setAiPanelStatus(text) {
    const parts = aiPanelParts();
    if (parts && parts.status) parts.status.textContent = text;
  }

  /** streaming = true 时按纯文本跟流，结束后再用轻量 Markdown 渲染 */
  function paintAiPanel(streaming) {
    const parts = aiPanelParts();
    if (!parts || !parts.out) return;
    if (streaming) parts.out.textContent = aiPanelText;
    else parts.out.innerHTML = aiPanelText ? mdRender(aiPanelText) : '';
    const hasText = !!String(aiPanelText || '').trim();
    parts.out.classList.toggle('is-empty', !hasText);
    // 还没有任何正文时不显示输出区，避免空态虚线框和占位高度
    parts.out.hidden = !hasText;
    if (parts.stop) parts.stop.hidden = !aiPanelBusy;
    if (parts.copy) parts.copy.hidden = aiPanelBusy || !hasText;
    parts.out.scrollTop = parts.out.scrollHeight;
    // 空态整块隐藏；有内容或生成中才占版面
    syncAiPanelVisibility();
  }

  function runAiPanel() {
    if (!aiFeatureOn('summary')) return;
    if (!root || !view || !view.topic || aiBusy) return;

    if (!aiConfig.apiKey && aiConfig.provider !== 'ollama' && aiConfig.provider !== 'custom') {
      setAiPanelStatus('还没有配置 API Key，请到扩展设置里填写模型与密钥');
      toast('请先在扩展设置里配置 AI 模型与密钥', 'err');
      return;
    }
    const port = ensureAiPort();
    if (!port) {
      setAiPanelStatus('扩展后台不可用，请刷新页面后重试');
      return;
    }

    aiPanelText = '';
    aiPanelBusy = true;
    aiBusy = true;
    setAiPanelStatus('正在阅读正文并总结…');
    paintAiPanel(true);

    const id = 'p' + (++aiSeq);
    let acc = '';
    aiPending = {
      id: id,
      onChunk: (delta) => {
        acc += delta;
        aiPanelText = acc;
        paintAiPanel(true);
      },
      onDone: (msg) => {
        aiBusy = false;
        aiPanelBusy = false;
        acc = (msg && msg.text) || acc;
        aiPanelText = acc.trim();
        paintAiPanel(false);
        setAiPanelStatus(aiPanelText
          ? ((msg && msg.cached) ? '已读取缓存总结' : '生成完成')
          : '模型没有返回内容，请重试');
        // 没有内容时面板会整块隐藏，用 toast 兜住这条提示
        if (!aiPanelText) toast('模型没有返回内容，请重试', 'err');
      },
      onError: (msg) => {
        aiBusy = false;
        aiPanelBusy = false;
        paintAiPanel(false);
        const text = (msg && msg.message) || '生成失败，请重试';
        setAiPanelStatus(text);
        if (!aiPanelText) toast(text, 'err');
      }
    };

    try {
      const messages = summaryMessages(view.topic);
      port.postMessage({
        type: 'start',
        id: id,
        messages: messages,
        cacheKey: summaryCacheKey(messages)
      });
    } catch (e) {
      aiPending = null;
      aiBusy = false;
      aiPanelBusy = false;
      paintAiPanel(false);
      setAiPanelStatus('后台连接失败，请重新加载页面后再试');
    }
  }

  function copyAiPanel() {
    if (!aiPanelText) return;
    try {
      navigator.clipboard.writeText(aiPanelText).then(
        () => toast('已复制到剪贴板', 'ok'),
        () => toast('复制失败，请手动选择', 'err')
      );
    } catch (e) {
      toast('复制失败，请手动选择', 'err');
    }
  }

  function aiOut() {
    return root && root.querySelector('[data-role="ai-out"]');
  }

  /** 轻量哈希（djb2）：与 ai/content.js 的缓存键算法一致，浮层与帖子页可共用同一份缓存 */
  function aiHash(str) {
    let h = 5381;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /** 总结缓存：与后台同一个存储键，浮层只读不写，清缓存仍由设置页负责 */
  const AI_CACHE_KEY = 'pcai_cache';

  /**
   * 打开 / 切回帖子时恢复已生成的总结。
   * 读的是后台写入的同一份缓存、同一个键，所以：
   *  - 关闭浮层、切走再切回不会丢内容，也不会重新发模型请求；
   *  - 设置页「清空总结缓存」后自然读不到，回到空态；
   *  - 正文或模型变化时缓存键随之变化，不会误用旧结果；
   *  - AI 总开关 / 帖子总结关闭时直接跳过，既不读缓存也不显示。
   */
  function restoreAiSummary(topic) {
    if (!root || !topic || aiPanelBusy || !aiFeatureOn('summary')) return;
    // 分屏时后台栏的正文在离屏渲染，别把它的总结写进焦点栏的面板
    const focusView = activePane() && activePane().view;
    if (splitOn && view !== focusView) return;
    const key = summaryCacheKey(summaryMessages(topic), topic);
    readCachedSummary(key, (text) => {
      // 异步回来时可能已经切帖 / 关闭浮层，必须再确认一次归属
      if (!root || !view || view.topic !== topic || aiPanelBusy) return;
      if (!text) { syncAiPanelVisibility(); return; }
      aiPanelText = text;
      paintAiPanel(false);
      setAiPanelStatus('已读取缓存总结');
    });
  }

  /** 从 chrome.storage 读取一条总结缓存；失败或关闭时一律当作没有 */
  function readCachedSummary(key, done) {
    if (!key || !aiFeatureOn('summary')) { done(''); return; }
    try {
      chrome.storage.local.get(AI_CACHE_KEY, (raw) => {
        if (chrome.runtime.lastError) { done(''); return; }
        const box = raw && raw[AI_CACHE_KEY];
        const item = box && box[key];
        done(item && item.text ? String(item.text) : '');
      });
    } catch (e) {
      done('');
    }
  }

  /** 总结缓存键：帖子 + 模型 + 实际发出的提示词；正文或模型变化时自动失效 */
  function summaryCacheKey(messages, topic, cfgOpt) {
    const t = topic || (view && view.topic) || null;
    const cfg = cfgOpt || aiConfig || {};
    const model = cfg.model || '';
    const payload = model + '|' + messages.map((m) => m.content).join('\n');
    const postId = (t && t.id) || '';
    return 'sum:' + postId + ':' + aiHash(payload);
  }

  /** 总结用的提示词：与 ai/content.js 的默认模板一致，优先使用设置里自定义的版本 */
  function summaryMessages(topic, cfgOpt) {
    const cfg = cfgOpt || aiConfig || {};
    const body = plainText(topic.firstPost && topic.firstPost.cookedHtml)
      .replace(/\n{3,}/g, '\n\n').trim();
    const content = body.length > SUM_MAX_CHARS
      ? body.slice(0, SUM_MAX_CHARS) + '\n……（正文过长，已截断）'
      : (body || '（正文为空）');

    const tpl = (cfg.userPrompt || '').trim() || SUM_PROMPT;
    const user = tpl
      .replace(/\{\{lang\}\}/g, SUM_LANG[cfg.lang] || '')
      .replace(/\{\{length\}\}/g, SUM_LENGTH[cfg.length] || '')
      .replace(/\{\{title\}\}/g, topic.title || '（无标题）')
      .replace(/\{\{author\}\}/g, (topic.author && topic.author.username) || '未知')
      .replace(/\{\{content\}\}/g, content);

    return [
      { role: 'system', content: (cfg.systemPrompt || '').trim() || SUM_SYSTEM },
      { role: 'user', content: user }
    ];
  }

  // ---------------- 开放接口 v1.0：post.summarize ----------------

  const API_SUMMARY_TIMEOUT = 90000;   // 比 post.context 宽松，后台按长耗时 90 秒处理

  /** 接口调用时实时读取 AI 配置，不依赖页面初始化时的快照 */
  function apiLoadAiConfig() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get('pcai_config', (raw) => {
          void chrome.runtime.lastError;
          const saved = raw && raw.pcai_config;
          resolve(Object.assign(
            { aiEnabled: true, enabled: true, aiReply: true, provider: 'deepseek', model: 'deepseek-chat', apiKey: '' },
            saved || {}
          ));
        });
      } catch (e) {
        resolve(Object.assign({}, aiConfig || {}));
      }
    });
  }

  /** 只读缓存：写入仍由后台在模型返回后统一完成 */
  function apiCachedSummary(key) {
    return new Promise((resolve) => {
      if (!key) { resolve(null); return; }
      try {
        chrome.storage.local.get(AI_CACHE_KEY, (raw) => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          const box = raw && raw[AI_CACHE_KEY];
          const item = box && box[key];
          resolve(item && item.text ? item : null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /**
   * 独立端口调用一次模型：不复用 aiPending，避免和面板里正在流式生成的请求互相覆盖。
   * 超时 / 断开 / 错误都返回明确错误码，避免调用方无限等待。
   */
  function apiAiOnce(messages, cacheKey, timeoutMs) {
    return new Promise((resolve) => {
      let port = null;
      let settled = false;
      const id = 'api' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { if (port) port.disconnect(); } catch (e) { /* 忽略 */ }
        resolve(res);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, code: 'AI_TIMEOUT', message: 'AI 总结超时，请稍后重试' });
      }, timeoutMs);
      try {
        port = chrome.runtime.connect({ name: 'pcai' });
      } catch (e) {
        finish({ ok: false, code: 'NOT_READY', message: '扩展后台不可用' });
        return;
      }
      port.onMessage.addListener((msg) => {
        if (!msg || msg.id !== id) return;
        if (msg.type === 'chunk') return;
        if (msg.type === 'done') {
          const text = String(msg.text || '').trim();
          if (!text) {
            finish({ ok: false, code: 'AI_EMPTY', message: '模型返回了空内容' });
            return;
          }
          finish({ ok: true, text, cached: !!msg.cached, usage: msg.usage || null });
          return;
        }
        if (msg.type === 'error') {
          finish({ ok: false, code: msg.code || 'AI_ERROR', message: msg.message || 'AI 请求失败' });
        }
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finish({ ok: false, code: 'NOT_READY', message: 'AI 后台连接已断开' });
      });
      try {
        port.postMessage({ type: 'start', id, messages, cacheKey, bypass: false });
      } catch (e) {
        finish({ ok: false, code: 'NOT_READY', message: String((e && e.message) || e) });
      }
    });
  }

  /** 对当前帖子做 AI 总结：命中缓存直接返回，未命中才调用模型 */
  async function apiPostSummarize(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    let postId = typeof p.postId === 'string' ? p.postId.trim().slice(0, 128) : '';
    if (!postId) postId = apiPostIdFromLocation();
    if (!postId && view && view.topic && view.topic.id) postId = String(view.topic.id);
    if (!postId && current && current.id) postId = String(current.id);
    if (!postId) {
      return { ok: false, code: 'UNSUPPORTED_CONTEXT', message: '当前页面没有可总结的帖子' };
    }

    const cfg = await apiLoadAiConfig();
    if (cfg.aiEnabled === false) {
      return { ok: false, code: 'AI_DISABLED', message: 'AI 功能已在设置中关闭' };
    }
    if (cfg.enabled === false) {
      return { ok: false, code: 'AI_DISABLED_FEATURE', message: '帖子总结已在设置中关闭' };
    }

    let topic = null;
    try {
      const openTopic = view && view.topic && String(view.topic.id) === String(postId) ? view.topic : null;
      topic = openTopic || await apiFetchTopic(postId);
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/HTTP 404/.test(msg)) {
        return { ok: false, code: 'NOT_FOUND', message: '没有找到该帖子' };
      }
      if (/HTTP 401|HTTP 403/.test(msg)) {
        return { ok: false, code: 'UNAUTHORIZED', message: '没有权限读取该帖子' };
      }
      return { ok: false, code: 'FETCH_FAILED', message: '读取帖子失败：' + msg };
    }
    if (!topic || !topic.id) {
      return { ok: false, code: 'NOT_FOUND', message: '没有找到该帖子' };
    }
    if (!topic.firstPost || !topic.firstPost.cookedHtml) {
      return { ok: false, code: 'EMPTY_POST', message: '该帖子没有可总结的正文' };
    }

    const messages = summaryMessages(topic, cfg);
    const key = summaryCacheKey(messages, topic, cfg);
    const hit = await apiCachedSummary(key);
    if (hit) {
      const text = String(hit.text || '');
      return {
        ok: true,
        code: 'OK',
        data: {
          postId: String(topic.id),
          summary: text,
          cached: true,
          length: text.length,
          model: hit.model || cfg.model || ''
        }
      };
    }

    if (!cfg.apiKey && cfg.provider !== 'ollama' && cfg.provider !== 'custom') {
      return { ok: false, code: 'AI_NOT_CONFIGURED', message: '还没有配置 AI 模型与 API Key' };
    }

    const res = await apiAiOnce(messages, key, API_SUMMARY_TIMEOUT);
    if (!res.ok) return res;
    return {
      ok: true,
      code: 'OK',
      data: {
        postId: String(topic.id),
        summary: res.text,
        cached: !!res.cached,
        length: res.text.length,
        model: cfg.model || ''
      }
    };
  }

  /** 在 AI 面板里流式生成帖子总结，结果只展示、不写入回复框 */
  function runSummary() {
    if (!aiFeatureOn('summary')) return;
    if (!view || !view.topic || aiBusy || !root) return;

    if (!aiConfig.apiKey && aiConfig.provider !== 'ollama' && aiConfig.provider !== 'custom') {
      setAiStatus('还没有配置 API Key，请到扩展设置里填写模型与密钥');
      toast('请先在扩展设置里配置 AI 模型与密钥', 'err');
      return;
    }

    const port = ensureAiPort();
    if (!port) {
      setAiStatus('扩展后台不可用，请刷新页面后重试');
      return;
    }

    const pop = root.querySelector('[data-role="ai-pop"]');
    if (pop) pop.classList.add('is-summary');
    const out = aiOut();
    if (out) {
      out.hidden = false;
      out.innerHTML = '<p class="pco-ai-wait">正在阅读并总结…</p>';
    }

    aiBusy = true;
    setAiStatus('正在总结…');
    const id = 's' + (++aiSeq);
    let acc = '';
    // 同一帖子已经出过结果时，再点一次视为「重新生成」，绕过缓存
    const force = !!(out && out.dataset.donePost === String(view.topic.id));

    const paint = () => {
      if (!out || !root) return;
      out.innerHTML = mdRender(acc) || '<p class="pco-ai-wait">正在阅读并总结…</p>';
    };

    aiPending = {
      id: id,
      onChunk: (delta) => {
        acc += delta;
        paint();
      },
      onDone: (msg) => {
        aiBusy = false;
        acc = (msg && msg.text) || acc;
        if (!acc.trim()) {
          setAiStatus('模型返回了空内容，请重试或更换模型');
        } else {
          paint();
          if (out) out.dataset.donePost = String(view.topic.id);
          setAiStatus((msg && msg.cached) ? '已读取缓存总结' : '总结完成，可再次点击重新生成');
        }
      },
      onError: (err) => {
        aiBusy = false;
        const message = (err && err.message) || '生成失败，请重试';
        setAiStatus(message);
        toast(message, 'err');
      }
    };

    try {
      const messages = summaryMessages(view.topic);
      port.postMessage({ type: 'start', id: id, messages: messages,
        cacheKey: summaryCacheKey(messages), bypass: force });
    } catch (e) {
      aiPending = null;
      aiBusy = false;
      setAiStatus('AI 后台连接失败，请重试');
    }
  }

  /** 切换回复排序：先露出骨架，再按新排序加载 */
  function changeSort(btn) {
    const pane = paneOfEl(btn);
    if (!root || !pane || !pane.view || !pane.view.topic) return;
    const sort = btn.getAttribute('data-sort');
    if (!sort || sort === pane.view.sort) return;
    pane.view.sort = sort;
    paintSorts(pane);
    if (pane.el) pane.el.classList.remove('is-side-loaded', 'is-side-error');
    loadComments(pane.view.topic.id, sort, false, pane.id);
  }

  function onRootInput(e) {
    if (!root) return;
    const el = e.target;
    if (!el || !el.getAttribute) return;
    const role = el.getAttribute('data-role');
    if (role === 'filter') {
      // 筛选按栏各自生效：在哪一栏的抽屉里输入就只过滤那一栏的回复
      const pane = paneOfEl(el);
      const state = pane && pane.view;
      if (!state) return;
      state.keyword = el.value.trim();
      if (state.topic) {
        renderComments(state.topic, state.posts, buildMentionMap(state.topic, state.posts), pane);
      }
    } else if (role === 'composer') {
      insertPoint = null;
      growComposer(el);
    }
  }

  function onRootChange(e) {
    const el = e.target;
    if (!el || !el.getAttribute || el.getAttribute('data-role') !== 'image-file') return;
    const file = el.files && el.files[0];
    el.value = '';
    if (file) uploadImage(file);
  }

  function onRootKeydown(e) {
    if (!root || !view) return;
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    const el = e.target;
    if (el && el.getAttribute && el.getAttribute('data-role') === 'composer') {
      e.preventDefault();
      submitComment();
    }
  }

  /** 工具条按钮不抢输入框焦点，保证「聚焦才显示」不会闪没 */
  function onRootMouseDown(e) {
    if (!root) return;
    const btn = e.target.closest && e.target.closest('.pco-composer-tools button, .pco-pop button');
    if (btn) e.preventDefault();
    // 未开启文本选中时在正文里按下：记下起点，拖动超过阈值再提示
    if (!selectOn && !btn && e.target.closest && e.target.closest('.pco-post-body')) {
      selectProbe = { x: e.clientX, y: e.clientY };
    }
  }

  /** 正文拖选探测：默认 user-select:none 下不会产生 selection，只能靠拖动距离判断 */
  function onRootMouseMoveProbe(e) {
    if (!selectProbe) return;
    if (Math.abs(e.clientX - selectProbe.x) + Math.abs(e.clientY - selectProbe.y) > 8) {
      selectProbe = null;
      guideNotify('select-blocked');
    }
  }

  /** 回复框获得焦点：用于「回复工具条默认关闭」的场景气泡 */
  function onRootFocusIn(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-role="composer"]')) {
      guideNotify('composer-focus', { toolsEnabled: composerToolsEnabled });
    }
  }

  /** 未开启文本选中时禁止拖动图片（含被链接包裹的图片），避免拽出半透明残影 */
  function onRootDragStart(e) {
    if (selectOn || !root) return;
    const t = e.target;
    if (!t || !t.closest) return;
    const a = t.closest('a');
    if (t.closest('img') || (a && a.querySelector('img'))) e.preventDefault();
  }

  function bind() {
    root.addEventListener('click', onRootClick);
    root.addEventListener('change', onRootChange);
    root.addEventListener('dragstart', onRootDragStart);
    root.addEventListener('focusin', onRootFocusIn);
    root.addEventListener('input', onRootInput);
    root.addEventListener('keydown', onRootKeydown);
    root.addEventListener('mousedown', onRootMouseDown);
    root.addEventListener('mousemove', onRootMouseMoveProbe);
    root.addEventListener('pointerdown', onPointerDown);
    // 分屏焦点：捕获阶段先切焦点，随后的点击 / 长按都作用在刚点的那一栏
    root.addEventListener('pointerdown', (e) => {
      if (!splitOn || !e.target || !e.target.closest) return;
      const paneEl = e.target.closest('.pco-main[data-pane]');
      if (!paneEl) return;
      const id = paneEl.getAttribute('data-pane');
      if (id) focusPane(id);
    }, true);
    root.addEventListener('pointermove', onPointerMove);
    root.addEventListener('pointerup', onPointerUp);
    root.addEventListener('pointercancel', onPointerUp);
    // 滚动评论区时菜单会脱离锚点，直接收起
    root.addEventListener('scroll', () => { closeCommentMenu(); }, true);
    bindLikeBottom();
  }

  /* ---------------- 信息流卡片 3D 倾斜 ----------------
   * 悬停时卡片随指针位置轻微俯仰 / 偏航；用 rAF 缓动插值，不写 CSS transition，
   * 这样既不覆盖站点自己的 hover 过渡，也不和浮层开合时写给卡片的 transform 打架。
   * 悬停期间矩形只在进入时量一次：用倾斜后的矩形反推指针比例会自我反馈、越抖越厉害。 */

  const TILT_CARD_SEL = 'article[data-slot="root"]';
  const TILT_MAX_X = 12;            // 俯仰最大角（度）
  const TILT_MAX_Y = 16;            // 偏航最大角（度）
  /** 窄屏（单列）不做倾斜 */
  const TILT_MIN_VW = 900;

  let tiltCard = null;              // 当前正在倾斜的卡片
  let tiltRect = null;              // 进入时量下的未变形矩形
  let tiltRaf = 0;
  let tiltInside = false;           // 指针是否还在卡片上（决定缓动目标）
  const tiltTo = { x: 0, y: 0 };    // 目标角度
  const tiltAt = { x: 0, y: 0 };    // 插值后的当前角度

  function tiltTick() {
    tiltRaf = 0;
    if (!tiltCard) return;
    // 卡片被浮层接管（originCard）或浮层已开：倾斜引擎立刻松手，样式归浮层管
    if (tiltCard === originCard || root) {
      tiltCard = null;
      tiltInside = false;
      return;
    }
    const ease = tiltInside ? 0.24 : 0.16;
    tiltAt.x += (tiltTo.x - tiltAt.x) * ease;
    tiltAt.y += (tiltTo.y - tiltAt.y) * ease;
    if (!tiltInside && Math.abs(tiltAt.x) < 0.03 && Math.abs(tiltAt.y) < 0.03) {
      tiltCard.style.transform = '';
      tiltCard.style.willChange = '';
      tiltCard = null;
      tiltRect = null;
      return;
    }
    // 只做透视 + 旋转，不额外叠阴影：卡片自己的阴影由站点 CSS 负责，倾斜时保持原样
    tiltCard.style.transform =
      'perspective(700px) rotateX(' + tiltAt.x.toFixed(2) + 'deg) rotateY(' + tiltAt.y.toFixed(2) + 'deg)';
    tiltRaf = requestAnimationFrame(tiltTick);
  }

  function tiltSchedule() {
    if (!tiltRaf && tiltCard) tiltRaf = requestAnimationFrame(tiltTick);
  }

  /** 让当前倾斜的卡片缓动回正（不改开关状态） */
  function tiltRelease() {
    if (!tiltCard) return;
    tiltInside = false;
    tiltTo.x = 0;
    tiltTo.y = 0;
    tiltSchedule();
  }

  /** 立刻摘掉指定卡片的倾斜（打开浮层量矩形前调用，保证量到未变形的尺寸） */
  function clearCardTilt(card) {
    if (!card) return;
    if (tiltCard === card) {
      tiltCard = null;
      tiltRect = null;
      tiltInside = false;
      if (tiltRaf) { cancelAnimationFrame(tiltRaf); tiltRaf = 0; }
      tiltAt.x = 0; tiltAt.y = 0; tiltTo.x = 0; tiltTo.y = 0;
    }
    // originCard 的内联样式归浮层开合动画管，这里不碰
    if (card !== originCard) {
      card.style.transform = '';
      card.style.willChange = '';
    }
  }

  function onTiltMove(e) {
    const off = !cardTiltOn || !overlayEnabled || !!root || closing ||
      reducedMotion() || e.pointerType === 'touch' || window.innerWidth < TILT_MIN_VW ||
      document.documentElement.hasAttribute('data-pcw-editing');
    if (off) { tiltRelease(); return; }
    const t = e.target instanceof Element ? e.target : null;
    const card = t && t.closest ? t.closest(TILT_CARD_SEL) : null;
    if (!card || card === originCard) { tiltRelease(); return; }
    if (card !== tiltCard) {
      if (tiltCard) {   // 换卡：旧卡直接复位，不等缓动
        tiltCard.style.transform = '';
        tiltCard.style.willChange = '';
        if (tiltRaf) { cancelAnimationFrame(tiltRaf); tiltRaf = 0; }
      }
      tiltCard = card;
      tiltRect = card.getBoundingClientRect();
      tiltAt.x = 0; tiltAt.y = 0;
      card.style.willChange = 'transform';
    }
    const r = tiltRect;
    if (!r || r.width < 2 || r.height < 2) return;
    const px = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const py = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    tiltTo.x = (0.5 - py) * TILT_MAX_X;
    tiltTo.y = (px - 0.5) * TILT_MAX_Y;
    tiltInside = true;
    tiltSchedule();
  }

  function onTiltOut(e) {
    // 指针离开窗口：pointermove 不再触发，靠这里把卡片放回去
    if (!e.relatedTarget) tiltRelease();
  }

  // ============================ 9. 开关 ============================

  /** 按设置显隐回复框工具条；关闭时整条移除（不占高度） */
  function syncComposerTools() {
    const tools = root && root.querySelector('[data-role="tools"]');
    if (!tools) return;
    tools.hidden = !composerToolsEnabled;
    if (!composerToolsEnabled) {
      if (composerFull) toggleComposerFull(false, true);
      closePops();
    }
  }

  /** 玻璃参数写到根节点：操作栏 / 胶囊 / 提示卡共用这两个变量
   *  浓度直接作为玻璃底色的不透明度（%），默认 55% */
  function applyGlassVars(target) {
    if (!target) return;
    target.style.setProperty('--pco-glass-op', glassOpacity + '%');
    target.style.setProperty('--pco-glass-blur', glassBlur + 'px');
  }

  /** 应用设置：关闭时立即收起已打开的浮层，之后的点击恢复站点跳转 */
  function applyOverlaySetting(cfg) {
    overlayEnabled = !(cfg && cfg.enabled === false);
    composerToolsEnabled = !!(cfg && cfg.composerTools);
    blurOn = !(cfg && cfg.blur === false);
    // 玻璃参数：非法值回落到默认（浓度 55%、模糊 5px）
    const gop = Number(cfg && cfg.glassOpacity);
    const gblur = Number(cfg && cfg.glassBlur);
    glassOpacity = Number.isFinite(gop) ? Math.min(100, Math.max(10, gop)) : 55;
    glassBlur = Number.isFinite(gblur) ? Math.min(40, Math.max(0, gblur)) : 5;
    pageScaleOn = !(cfg && cfg.pageScale === false);
    // 动画速度：0.5–2 倍，非法值回落到标准速度
    const speed = Number(cfg && cfg.animSpeed);
    animSpeed = Number.isFinite(speed) && speed >= 0.5 && speed <= 2 ? speed : 1;
    cardTiltOn = !(cfg && cfg.cardTilt === false);
    openTiltOn = !(cfg && cfg.openTilt === false);
    dockEnabled = !(cfg && cfg.dock === false);
    dockAutoHide = !(cfg && cfg.dockAutoHide === false);
    if (!cardTiltOn && tiltCard) clearCardTilt(tiltCard);

    // 全屏偏好：默认全屏，用户手动退出后沿用他的选择；切帖复用同一个 fullOn，不退回默认
    const wantFull = !(cfg && cfg.fullscreen === false);
    if (wantFull !== fullOn) {
      fullOn = wantFull;
      if (root) {
        root.classList.toggle('is-full', fullOn);
        paintViewControls();
        scheduleNavOffset();
      }
    }

    if (!overlayEnabled && root) {
      cleanup();
      syncDockAvailability();
      return;
    }

    syncComposerTools();
    syncDockAvailability();
    if (root) {
      root.classList.toggle('pco-no-blur', !blurOn);
      root.style.setProperty('--pco-dur', String(1 / animSpeed));
      applyGlassVars(root);
      if (pageScaleOn) pageBackIn();
      else pageBackOut();
    }
  }

  /** 站点外观：点击图片查看大图；关闭时立刻收起已展开的大图 */
  function applyImageZoom(value) {
    imageZoomOn = value !== false && value !== '0';
    if (!imageZoomOn) closeLightbox();
    if (root) root.classList.toggle('pco-no-zoom', !imageZoomOn);
  }

  function loadImageZoom() {
    try {
      chrome.storage.local.get(IMAGE_ZOOM_KEY, (raw) => {
        if (chrome.runtime.lastError) return;
        applyImageZoom(raw && raw[IMAGE_ZOOM_KEY]);
      });
    } catch (e) { /* 扩展上下文失效时保持默认开启 */ }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[IMAGE_ZOOM_KEY]) return;
      applyImageZoom(changes[IMAGE_ZOOM_KEY].newValue);
    });
  } catch (e) { /* noop */ }

  function loadOverlaySetting() {
    try {
      chrome.storage.local.get(SETTINGS_KEY, (raw) => {
        if (chrome.runtime.lastError) return;
        applyOverlaySetting(raw && raw[SETTINGS_KEY]);
      });
    } catch (e) { /* 扩展上下文失效时沿用默认开启 */ }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[SETTINGS_KEY]) return;
      applyOverlaySetting(changes[SETTINGS_KEY].newValue);
    });
  } catch (e) { /* noop */ }

  // AI 开关改动：立即隐藏 / 恢复入口，关闭时中断请求并清掉已生成内容
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.pcai_config) return;
      aiConfig = Object.assign(
        { aiEnabled: true, enabled: true, aiReply: true, provider: 'deepseek', model: 'deepseek-chat', apiKey: '' },
        changes.pcai_config.newValue || {}
      );
      applyAiAvailability();
    });
  } catch (e) { /* noop */ }

  // 开放接口 v1.0：post.context —— 按 postId 或当前打开的帖子返回基础信息
  const POST_CONTEXT_MAX = 100000;  // 正文 Markdown 上限（字符），超出截断并标记
  const POST_CONTEXT_FIELDS = ['id', 'title', 'author', 'createdAt', 'replyCount', 'url', 'body'];

  /** 从当前页面 URL 推断帖子 id（详情页 /forum/post/:id） */
  function apiPostIdFromLocation() {
    try {
      const m = String(location.pathname || '').match(POST_HREF);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) {
      return '';
    }
  }

  /** 优先复用浮层已加载的帖子，避免重复请求 */
  async function apiFetchTopic(topicId) {
    const hit = cache.get(topicId);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.topic;
    const topic = await fetchJson('/api/v1/topics/' + encodeURIComponent(topicId));
    putCache(cache, topicId, { topic: topic, at: Date.now() }, CACHE_MAX_TOPICS);
    return topic;
  }

  /** 帖子正文 HTML → Markdown；转换器不可用时降级为纯文本 */
  function apiPostBodyMarkdown(topic) {
    const html = topic && topic.firstPost && topic.firstPost.cookedHtml;
    if (!html) return '';
    let out = '';
    try {
      const div = document.createElement('div');
      div.innerHTML = String(html);
      div.querySelectorAll('script,style,iframe,link,meta,noscript,svg,canvas,video,audio')
        .forEach((el) => el.remove());
      const convert = window.PCOEditor && typeof window.PCOEditor.htmlToMd === 'function'
        ? window.PCOEditor.htmlToMd : null;
      out = convert ? String(convert(div) || '') : String(div.textContent || '');
    } catch (e) {
      out = '';
    }
    return out.trim();
  }

  /** 只回白名单字段；body 在请求时才包含 */
  function apiShapePost(topic, requested) {
    const first = topic.firstPost || {};
    const author = topic.author || {};
    const wanted = requested && requested.length ? requested : POST_CONTEXT_FIELDS;
    const data = { id: String(topic.id || '') };
    if (wanted.indexOf('title') !== -1) data.title = String(topic.title || '');
    if (wanted.indexOf('author') !== -1) {
      data.author = { id: String(author.id || ''), username: String(author.username || '') };
    }
    if (wanted.indexOf('createdAt') !== -1) data.createdAt = String(topic.createdAt || '');
    if (wanted.indexOf('replyCount') !== -1) data.replyCount = Number(topic.replyCount) || 0;
    if (wanted.indexOf('url') !== -1) data.url = location.origin + '/forum/post/' + encodeURIComponent(data.id);
    if (wanted.indexOf('body') !== -1) {
      const full = apiPostBodyMarkdown(topic);
      data.bodyLength = full.length;
      data.bodyTruncated = full.length > POST_CONTEXT_MAX;
      data.body = data.bodyTruncated ? full.slice(0, POST_CONTEXT_MAX) : full;
      data.floor = Number(first.postNumber) || null;
    }
    return data;
  }

  async function apiPostContext(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    let postId = typeof p.postId === 'string' ? p.postId.trim().slice(0, 128) : '';
    // 未指定 postId 时：详情页取路径 id，信息流页取当前浮层打开的帖子
    if (!postId) postId = apiPostIdFromLocation();
    if (!postId && view && view.topic && view.topic.id) postId = String(view.topic.id);
    if (!postId && current && current.id) postId = String(current.id);
    if (!postId) {
      return { ok: false, code: 'UNSUPPORTED_CONTEXT', message: '当前页面没有可读取的帖子' };
    }

    // 字段白名单：只接受已知字段，避免把内部结构透给第三方
    const requested = Array.isArray(p.fields)
      ? p.fields.filter((f) => typeof f === 'string' && POST_CONTEXT_FIELDS.indexOf(f) !== -1)
      : [];

    try {
      const openTopic = view && view.topic && String(view.topic.id) === String(postId) ? view.topic : null;
      const topic = openTopic || await apiFetchTopic(postId);
      if (!topic || !topic.id) {
        return { ok: false, code: 'NOT_FOUND', message: '没有找到该帖子' };
      }
      return { ok: true, code: 'OK', data: apiShapePost(topic, requested) };
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/HTTP 404/.test(msg)) {
        return { ok: false, code: 'NOT_FOUND', message: '没有找到该帖子' };
      }
      if (/HTTP 401|HTTP 403/.test(msg)) {
        return { ok: false, code: 'UNAUTHORIZED', message: '没有权限读取该帖子' };
      }
      return { ok: false, code: 'INTERNAL', message: '读取帖子失败：' + msg };
    }
  }

  // 开放接口 v1.0：background broker 转发的 post.open / post.context
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.__pcr_api_dispatch !== true) return;
      if (msg.action === 'post.context') {
        apiPostContext(msg.payload).then(sendResponse);
        return true;
      }
      if (msg.action === 'post.summarize') {
        apiPostSummarize(msg.payload).then(sendResponse);
        return true;
      }
      if (msg.action !== 'post.open') return;
      const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      const id = typeof p.postId === 'string' ? p.postId.trim().slice(0, 128) : '';
      sendResponse(openPostById(id));
    });
  } catch (e) { /* 扩展上下文失效时忽略 */ }

  // 只注册一次：捕获阶段先于站点路由与扩展其他模块
  loadOverlaySetting();
  loadImageZoom();
  loadTocPref();
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onDocKeydown, true);
  // 原生帖子详情页：分享帖子 / 分享回复为图片（浮层之外也要能用）
  initNativeShare();
  document.addEventListener('pointerdown', (e) => { lastPointer = { x: e.clientX, y: e.clientY }; }, true);
  document.addEventListener('pointermove', onTiltMove, { passive: true });
  document.addEventListener('pointerout', onTiltOut, { passive: true });
  window.addEventListener('popstate', onPopState);
  // 视口变化时重新计算两侧切换按钮的位置（加宽宽度由 CSS 的 vw 决定）
  window.addEventListener('resize', () => {
    if (!root) return;
    scheduleNavOffset();
    placePop();
    closeCommentMenu();
  });
  // 公式编辑器切到分屏：浮层根节点是 fixed 全屏，body 内边距管不到它，
  // 这里按面板宽度把右边界让出来，正文与回复框才不会被压在面板下面
  window.addEventListener('pcr:math-split', (e) => {
    if (!root) return;
    const d = (e && e.detail) || {};
    root.style.right = d.on && d.width ? d.width + 'px' : '';
  });
})();
