/**
 * 从 PICKCAT Plus Pro Max 迁移设置到 PickScribe。
 *
 * 约定：
 *   1. MAX 由 PickScribe 融合而来，两者共用 pcai_ / pco_ / pcr_ / pcs_ / pcw_ 前缀的存储键，
 *      同名键结构一致，迁移只做键名对齐，不改写值结构；
 *   2. 浏览器不允许扩展读取其他扩展的 chrome.storage，所以迁移只接受 JSON 文本：
 *      - MAX「导出配置」：{ version, config, cache }（只含 AI 配置）
 *      - MAX「导出外观布局」：{ format: 'pickcat-plus-theme', appearance: {...} }
 *      - MAX 设置页控制台脚本导出的完整存储：{ format: 'pickscribe-max-migrate', storage: {...} }
 *      - PickScribe 自己的设置备份：{ type: 'pickscribe-settings', settings: {...} }
 *   3. 只收 PickScribe 真正有对应功能的键；MAX 独有项（外观皮肤、Dock、全站圆角、八维雷达等）
 *      一律跳过，并在预览里说明跳过了什么。
 */

/** 完整导出信封标识 */
export const MAX_MIGRATE_FORMAT = 'pickscribe-max-migrate';

/** 迁移分组：预览时按组勾选，写入时按组取键 */
export const MIGRATE_GROUPS = [
  {
    id: 'ai',
    label: 'AI 与服务商',
    note: '服务商、Base URL、密钥、模型、提示词与输出参数',
    keys: ['pcai_config']
  },
  {
    id: 'overlay',
    label: '帖子浮层与刷帖体验',
    note: '浮层模糊、背景缩放、动画速度、宽窄与目录记忆',
    keys: ['pco_config']
  },
  {
    id: 'notify',
    label: '站内通知',
    note: '检查间隔、站点开关与通知类型筛选',
    keys: ['pco_notify']
  },
  {
    id: 'appearance',
    label: '站点外观',
    note: '字体来源与自定义字体描述符、图片大图、3D 工牌、设置页主题',
    keys: [
      'pcr_harmony_font',
      'pcr_font_mode',
      'pcr_custom_font',
      'pcr_image_zoom',
      'pcr_badge_menu',
      'pcr_badge_swing_sound',
      'pco_theme'
    ]
  },
  {
    id: 'layout',
    label: '布局与栏位',
    note: '信息流列表 / 网格、富文本工具栏布局、右侧小组件',
    keys: ['pcr_feed_layout', 'pcr_toolbar_style', 'pcw_board']
  },
  {
    id: 'misc',
    label: '搜索与联动',
    note: '搜索页美化与吸顶、PICKCAT Plus 联动、开放接口能力开关',
    keys: ['pcs_settings', 'pcr_plus_link', 'pcr_api_perms']
  }
];

/** MAX 独有、PickScribe 没有对应功能的键：仅用于预览里的跳过说明 */
const MAX_ONLY_LABELS = {
  pcr_g2_radius: '全站圆角',
  pcr_g2_radius_size: '圆角尺寸',
  pcr_level_radar8: '八维等级雷达',
  pcr_home: '起始页磁贴',
  pcs_zoom_transition: '搜索缩放过渡',
  pcr_aero_ui: '类 Windows 7 外观',
  pcr_luma_skin: '墨染江湖外观',
  pcr_luma_cursor: '鼠标球',
  pcr_luma_cursor_follow: '鼠标球跟随',
  pcr_badge_streak: '工牌小鱼干挂件',
  pco_ai_hidden: 'AI 面板收起状态',
  pco_toc_open: '文章目录展开状态',
  pcai_collapsed: 'AI 面板收起状态',
  pcai_wide: 'AI 面板宽度'
};

/** 控制台脚本：在 MAX 设置页运行，把完整存储复制到剪贴板 */
export const MAX_EXPORT_SCRIPT = `chrome.storage.local.get(null).then((all) => {
  const out = {
    format: 'pickscribe-max-migrate',
    version: 1,
    app: 'PICKCAT Plus Pro Max',
    exportedAt: new Date().toISOString(),
    storage: all
  };
  const text = JSON.stringify(out, null, 2);
  navigator.clipboard.writeText(text)
    .then(() => console.log('已复制到剪贴板，回到 PickScribe 设置页粘贴即可'))
    .catch(() => console.log(text));
  return text;
});`;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const ALL_KEYS = MIGRATE_GROUPS.reduce((acc, g) => acc.concat(g.keys), []);

function hasMigratableKey(obj) {
  return ALL_KEYS.some((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

/** 把各种导出形态还原成「存储键 → 值」的原始对象 */
function resolveSource(data) {
  if (data.format === MAX_MIGRATE_FORMAT && isPlainObject(data.storage)) {
    return { source: 'MAX 完整设置', app: data.app, exportedAt: data.exportedAt, raw: data.storage };
  }
  if (data.type === 'pickscribe-settings' && isPlainObject(data.settings)) {
    return { source: 'PickScribe 设置备份', app: data.app, exportedAt: data.exportedAt, raw: data.settings };
  }
  if (isPlainObject(data.appearance)) {
    return { source: 'MAX 外观布局', app: data.app, exportedAt: data.exportedAt, raw: data.appearance };
  }
  if (isPlainObject(data.storage)) {
    return { source: 'MAX 存储转储', app: data.app, exportedAt: data.exportedAt, raw: data.storage };
  }
  if (isPlainObject(data.config)) {
    // MAX「导出配置」：{ version: 1, config: pcai_config, cache }，缓存不进迁移
    return { source: 'MAX AI 配置', app: data.app, exportedAt: data.exportedAt, raw: { pcai_config: data.config } };
  }
  if (hasMigratableKey(data)) {
    return { source: '设置键清单', app: data.app, exportedAt: data.exportedAt, raw: data };
  }
  return null;
}

/** 被跳过的 MAX 专属键转成可读摘要 */
function summarizeSkipped(raw, migrated) {
  const names = [];
  Object.keys(raw).forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(migrated, key)) return;
    if (/^pickcat/.test(key)) {
      if (names.indexOf('PICKCAT Plus 外观与 Dock') < 0) names.push('PICKCAT Plus 外观与 Dock');
      return;
    }
    const label = MAX_ONLY_LABELS[key];
    if (label && names.indexOf(label) < 0) names.push(label);
  });
  return names;
}

/**
 * 解析导出文本，返回可迁移方案。
 * 无法识别或没有可迁移项时抛出带中文说明的错误，供界面直接展示。
 */
export function parseMaxExport(text) {
  let data;
  try {
    data = JSON.parse(String(text || '').trim());
  } catch (e) {
    throw new Error('不是有效的 JSON 文本');
  }
  if (!isPlainObject(data)) throw new Error('导出内容不是对象结构');

  const resolved = resolveSource(data);
  if (!resolved) {
    throw new Error('无法识别这份 JSON：请用 MAX 导出的文件，或在 MAX 设置页运行下方脚本后粘贴');
  }

  const settings = {};
  const raw = resolved.raw;
  MIGRATE_GROUPS.forEach((group) => {
    group.keys.forEach((key) => {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) return;
      const value = raw[key];
      // null 在 MAX 外观包里表示「跟随默认」，空对象等同于没设置
      if (value === undefined || value === null) return;
      if (isPlainObject(value) && !Object.keys(value).length) return;
      settings[key] = value;
    });
  });

  const groups = MIGRATE_GROUPS
    .map((group) => ({
      id: group.id,
      label: group.label,
      note: group.note,
      keys: group.keys.filter((key) => Object.prototype.hasOwnProperty.call(settings, key))
    }))
    .filter((group) => group.keys.length);

  if (!groups.length) {
    throw new Error('这份导出里没有 PickScribe 支持的设置项');
  }

  const warnings = [];
  if (Object.prototype.hasOwnProperty.call(settings, 'pcr_custom_font')) {
    warnings.push('自定义字体文件存在扩展本地数据库，不随迁移导入，迁移后需在「站点外观」重新上传');
  }

  return {
    source: resolved.source,
    app: resolved.app || '',
    exportedAt: resolved.exportedAt || '',
    settings,
    groups,
    skipped: summarizeSkipped(raw, settings),
    warnings
  };
}

/**
 * 按勾选的分组写入设置。
 * 同名键两边都是对象时做一层合并，避免 MAX 的旧结构把 PickScribe 新增字段抹掉；
 * 其余情况直接覆盖。
 */
export async function applyMaxMigration(settings, groupIds) {
  const ids = Array.isArray(groupIds) ? groupIds : [];
  const keys = MIGRATE_GROUPS
    .filter((group) => ids.indexOf(group.id) >= 0)
    .reduce((acc, group) => acc.concat(group.keys), [])
    .filter((key) => Object.prototype.hasOwnProperty.call(settings || {}, key));

  if (!keys.length) return 0;

  const current = await chrome.storage.local.get(keys);
  const patch = {};
  keys.forEach((key) => {
    const oldValue = current[key];
    const newValue = settings[key];
    patch[key] = isPlainObject(oldValue) && isPlainObject(newValue)
      ? { ...oldValue, ...newValue }
      : newValue;
  });

  await chrome.storage.local.set(patch);
  return keys.length;
}
