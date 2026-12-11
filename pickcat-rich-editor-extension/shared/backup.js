/**
 * 设置备份与恢复（全部设置项）。
 *
 * 约定：
 *   1. 只备份「设置」类存储键，不包含草稿、模板、搜索记录、AI 缓存与用量、引导进度等运行数据；
 *   2. 自定义字体只备份描述符（pcr_custom_font），字体文件本身在 IndexedDB，体积大且不跨设备；
 *   3. 内容脚本 guide/guide.js 为经典脚本，无法 import，恢复用的键清单与校验规则
 *      需与它内部的 RESTORE_KEYS 保持同步。
 */

/** 备份文件标识：恢复时据此拒绝无关的 JSON */
export const BACKUP_TYPE = 'pickscribe-settings';
/** 备份格式版本：结构变化时才 +1 */
export const BACKUP_VERSION = 1;

/**
 * 参与备份的设置键。
 * 均为设置页 / 站点里可调整的选项，读写方式与原模块一致，恢复时整值覆盖。
 */
export const BACKUP_KEYS = [
  'pcai_config',            // AI 功能开关、服务商、密钥、提示词与输出参数
  'pco_config',             // 帖子浮窗、毛玻璃、动画速度等刷帖体验
  'pcr_feed_layout',        // 信息流列表 / 网格布局
  'pcw_board',              // 右侧小组件的开关与排序
  'pcs_settings',           // 搜索页美化、吸顶与搜索记录设置
  'pco_notify',             // 站内通知的间隔、站点与类型
  'pco_update_config',      // 自动检查更新
  'pco_theme',              // 设置页主题
  'pco_settings_simple',    // 设置页简易模式
  'pcr_harmony_font',       // 整站字体增强开关
  'pcr_font_mode',          // 字体来源（内置鸿蒙 / 自定义）
  'pcr_custom_font',        // 自定义字体描述符（字体文件不写入备份）
  'pcr_image_zoom',         // 点击图片查看大图
  'pcr_hero_home',          // 首页首屏大搜索
  'pcr_hero_brand',         // 首屏品牌文案
  'pcr_topbar_item_modes',  // 顶栏各组件的图标 / 文本形态
  'pcr_topbar_layout',      // 顶栏组件左右中位置
  'pcr_topbar_glass',       // 顶栏毛玻璃参数
  'pcr_topbar_shade',       // 顶栏上缘内阴影参数
  'pcr_topbar_bottombar',   // 帖子详情页底部操作栏毛玻璃
  'pcr_topbar_material',    // 顶栏组件材质（扁平 / 质感通透）
  'pcr_plus_link',          // PICKCAT Plus 联动
  'pcr_badge_menu',         // 头像菜单 3D 工牌
  'pcr_badge_swing_sound',  // 工牌甩动音效
  'pcr_api_perms',          // 开放接口能力开关
  'pcr_toolbar_style',      // 富文本编辑器工具栏布局
  'pcr_creation_links'      // 创作页自定义链接
];

/** 只保留键清单里的设置项，忽略来路不明的字段 */
function pickSettings(settings) {
  const out = {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return out;
  BACKUP_KEYS.forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(settings, key)) out[key] = settings[key];
  });
  return out;
}

/** 生成备份对象（带标识、版本与导出时间） */
export async function buildSettingsBackup() {
  const raw = await chrome.storage.local.get(BACKUP_KEYS);
  return {
    type: BACKUP_TYPE,
    version: BACKUP_VERSION,
    app: 'PickScribe',
    manifestVersion: chrome.runtime.getManifest().version,
    exportedAt: new Date().toISOString(),
    settings: pickSettings(raw)
  };
}

/**
 * 解析备份文件文本，返回可写入的设置对象。
 * 格式不对或没有可恢复项时抛出带中文说明的错误，供界面直接展示。
 */
export function parseSettingsBackup(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch (e) {
    throw new Error('备份文件不是有效的 JSON');
  }
  if (!data || typeof data !== 'object' || data.type !== BACKUP_TYPE) {
    throw new Error('不是 PickScribe 设置备份文件');
  }
  if (Number(data.version) > BACKUP_VERSION) {
    throw new Error('备份来自更高版本的插件，请先升级后再恢复');
  }
  const settings = pickSettings(data.settings);
  if (!Object.keys(settings).length) {
    throw new Error('备份里没有可恢复的设置项');
  }
  return settings;
}

/** 整值覆盖写入设置项（引导与设置页共用同一份 chrome.storage.local） */
export async function applySettingsBackup(settings) {
  const patch = pickSettings(settings);
  if (!Object.keys(patch).length) return 0;
  await chrome.storage.local.set(patch);
  return Object.keys(patch).length;
}
