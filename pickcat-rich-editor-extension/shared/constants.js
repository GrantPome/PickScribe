/**
 * 共享常量：服务商预设、默认提示词、选择器、默认配置。
 * 供 background / options / popup 以 ES module 方式导入；
 * 内容脚本（ai/content.js）为经典脚本，不导入本文件，仅按配置值工作。
 */

// ============================ 1. 服务商预设 ============================
// 全部走 OpenAI 兼容协议（/chat/completions），仅 baseUrl / 模型名不同。
// keyless：本地服务无需 API Key（如 Ollama）。
export const PROVIDERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek 深度求索',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    note: '按量计费、价格极低，国内直连稳定',
    keyUrl: 'https://platform.deepseek.com/api_keys'
  },
  {
    id: 'doubao',
    name: '豆包 · 火山方舟',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    models: ['doubao-seed-1-6-250615', 'doubao-1-5-pro-32k-250115'],
    note: '新用户赠送免费额度；部分模型需填写控制台里的「接入点 ID」',
    keyUrl: 'https://console.volcengine.com/ark'
  },
  {
    id: 'qwen',
    name: '通义千问 · 阿里云百炼',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-turbo', 'qwen-plus', 'qwen-max'],
    note: '百炼平台新用户有免费额度',
    keyUrl: 'https://bailian.console.aliyun.com/'
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: ['kimi-k2-0711-preview', 'moonshot-v1-8k'],
    note: '长上下文见长',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys'
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'],
    note: 'glm-4-flash 为免费模型',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-V3', 'THUDM/glm-4-9b-chat'],
    note: '提供多款免费模型（模型名需带组织前缀）',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: ['deepseek/deepseek-chat-v3-0324:free', 'meta-llama/llama-3.3-70b-instruct:free'],
    note: '带 :free 后缀的模型免费（有速率限制）',
    keyUrl: 'https://openrouter.ai/keys'
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    baseUrl: 'http://localhost:11434/v1',
    models: ['qwen2.5:7b', 'llama3.2'],
    note: '本地运行、无需 API Key；需先 ollama serve',
    keyless: true
  },
  {
    id: 'custom',
    name: '自定义（OpenAI 兼容）',
    baseUrl: '',
    models: [],
    note: '填写任意兼容 /chat/completions 的 Base URL'
  }
];

/** 按 id 取预设 */
export function getProvider(id) {
  return PROVIDERS.find((p) => p.id === id) || PROVIDERS[0];
}

// ============================ 2. 默认提示词与选项 ============================

/** 默认用户提示词模板，{{xxx}} 为占位符，由内容脚本替换 */
export const DEFAULT_USER_PROMPT =
  '请阅读下面的帖子，提炼它的核心信息，并直接用 Markdown 排版输出。{{lang}}{{length}}\n\n标题：{{title}}\n\n正文：\n{{content}}';

/** 默认系统提示词（留空则用这句） */
export const DEFAULT_SYSTEM_PROMPT =
  '你是一个严谨的阅读助手。只依据用户提供的帖子内容作答，不要编造原文没有的信息。'
  + '所有回答都必须用 Markdown 排版：可用小标题（##）、要点列表（-）、**加粗**关键词；不要输出 HTML 或整段无格式纯文本。';

/** 输出长度 → 提示语句 */
export const LENGTH_HINTS = {
  short: '控制在 3 行以内，只给结论。',
  medium: '用 5-8 条要点分点说明，重点突出。',
  long: '用不超过 12 条要点分点说明，可加小标题分节。'
};

/** 输出语言 → 提示语句 */
export const LANG_HINTS = {
  auto: '',
  zh: '请使用简体中文输出。',
  en: 'Please respond in English.'
};

/** 触发方式 */
export const TRIGGERS = [
  { id: 'manual', name: '手动点击「总结」' },
  { id: 'auto', name: '打开帖子即自动总结' }
];

export const LENGTHS = [
  { id: 'short', name: '短（结论式）' },
  { id: 'medium', name: '中（5-8 条要点）' },
  { id: 'long', name: '长（分节要点）' }
];

export const LANGS = [
  { id: 'auto', name: '跟随原文' },
  { id: 'zh', name: '简体中文' },
  { id: 'en', name: 'English' }
];

// ============================ 3. 站点选择器（集中管理 + 多级降级） ============================
export const SELECTORS = {
  // 帖子详情页根节点
  article: 'article.relative',
  // 头像 + 操作头行（站点未用 <hr>，分隔线其实是它的 border-bottom）
  header: 'div[aria-label="作者与帖子操作"]',
  // 正文
  body: '.markdown-body',
  // 评论输入框（本版本不使用，预留给后续插件）
  replyInput: 'textarea.reply-composer-input'
};

// ============================ 4. 默认配置 ============================
export const DEFAULT_CONFIG = {
  aiEnabled: true,           // AI 功能总开关：关闭后隐藏所有 AI 入口且不发请求
  enabled: true,             // 帖子总结（详情页面板 + 浮层「总结本帖」）
  aiAuto: true,              // 自动总结（仅在 trigger 为 auto 时生效）
  aiChat: true,              // 总结面板内的「提问」标签
  aiReply: true,             // AI 回帖助手（站内回复框 + 浮层写回复 / 润色）
  aiFormat: true,            // AI 排版（编辑器整理整篇正文）
  aiWriter: true,            // AI 写作助手（编辑器写作助手窗口）
  aiModerate: true,          // AI 内容预警（信息流与评论区标记引战 / 刷屏 / 低质，模糊遮罩不自动隐藏）
  provider: 'deepseek',      // 服务商预设 id
  baseUrl: '',               // 自定义 Base URL（预设为空时用预设值）
  apiKey: '',
  model: 'deepseek-chat',
  temperature: 0.3,
  maxTokens: 1200,
  systemPrompt: '',          // 留空用 DEFAULT_SYSTEM_PROMPT
  userPrompt: '',            // 留空用 DEFAULT_USER_PROMPT
  lang: 'auto',
  length: 'medium',
  trigger: 'manual',
  // 自动总结的最小字数门槛：本地统计正文去掉空白后的字符数，低于此值直接跳过（过滤水贴 / 空帖），0 表示不限制
  minChars: 100,
  stream: true
};

// ============================ 6. 站内通知（系统通知推送） ============================
// 后台按固定间隔轮询站点 /api/v1/notification-summary，发现新未读时弹 chrome.notifications。

export const NOTIFY_CONFIG_KEY = 'pco_notify';
export const NOTIFY_STATE_KEY = 'pco_notify_state';

export const NOTIFY_DEFAULTS = {
  enabled: false,
  intervalMinutes: 2,
  hosts: { pickcat: true, cdsq: true },
  // 通知类型开关：关掉的类型只累计站内未读，不再弹系统通知
  types: { reply: true, mention: true, like: true, follow: true, system: true },
  // 关注关键词：标题或作者命中时无视类型筛选，始终提醒
  keywords: [],
  // 只接收这些用户的回复 / 评论；空数组表示不限
  allowActors: [],
  // 只接收带 @ 的提醒：开启后仅放行「提及我」与系统通知
  onlyMention: false,
  // 屏蔽水回复：内容极短、纯表情或「顶 / 支持」等低信息量回复不弹通知
  blockWater: false,
  // 静音的对话：{ id: 主题 id, title: 标题, at: 静音时间 }，仅停止系统通知推送
  mutedTopics: []
};

/** 通知类型分组：把站点事件归到设置页的五个开关 */
export const NOTIFY_TYPE_GROUPS = [
  { id: 'reply', name: '回复与评论', types: ['REPLY_CREATED', 'WORK_COMMENT_CREATED', 'WORK_COMMENT_REPLY_CREATED'] },
  { id: 'mention', name: '提及我', types: ['USER_MENTIONED', 'WORK_COMMENT_MENTIONED'] },
  { id: 'like', name: '点赞', types: ['POST_LIKED', 'WORK_LIKED', 'WORK_COMMENT_LIKED'] },
  { id: 'follow', name: '新关注', types: ['USER_FOLLOWED'] },
  { id: 'system', name: '系统与管理', types: ['TOPIC_EVENT', 'LEVEL_CERTIFICATION', 'MANAGEMENT_ACTION'] }
];

/** 参与轮询的站点（与 manifest host_permissions 对应） */
export const NOTIFY_HOSTS = [
  { id: 'pickcat', origin: 'https://pickcat.dao3.fun', label: 'Pickcat 社区（pickcat.dao3.fun）' },
  { id: 'cdsq', origin: 'https://cdsq.dao3.fun', label: 'CDSQ 社区（cdsq.dao3.fun）' }
];

/** 轮询间隔候选（分钟） */
export const NOTIFY_INTERVALS = [
  { id: '1', name: '每 1 分钟（较耗电）' },
  { id: '2', name: '每 2 分钟' },
  { id: '3', name: '每 3 分钟' },
  { id: '5', name: '每 5 分钟' },
  { id: '10', name: '每 10 分钟' },
  { id: '15', name: '每 15 分钟' }
];

/** 通知类型的兜底文案 */
export const NOTIFY_TYPE_LABELS = {
  REPLY_CREATED: '收到新回复',
  WORK_COMMENT_CREATED: '作品收到新评论',
  WORK_COMMENT_REPLY_CREATED: '评论收到新回复',
  USER_MENTIONED: '有人提到了你',
  WORK_COMMENT_MENTIONED: '有人提到了你',
  POST_LIKED: '帖子收到点赞',
  WORK_LIKED: '作品收到点赞',
  WORK_COMMENT_LIKED: '评论收到点赞',
  TOPIC_EVENT: '系统通知',
  USER_FOLLOWED: '收到新关注',
  LEVEL_CERTIFICATION: '等级认证更新',
  MANAGEMENT_ACTION: '管理操作通知'
};

// ============================ 5. 存储键与缓存 ============================
export const STORAGE_KEYS = {
  config: 'pcai_config',
  cache: 'pcai_cache',
  usage: 'pcai_usage'
};

// ============================ 7. 新手引导 ============================
// 引导内容版本：只有引导步骤增删时才 +1，与扩展版本号解耦（小版本升级不重播）。
// 内容脚本 guide/guide.js 为经典脚本，无法 import，这里的值需与它保持一致（当前 2）。
export const GUIDE_VERSION = 2;

export const GUIDE_KEYS = {
  state: 'pco_guide',        // 整体 + 步骤级：state / done[] / welcomeDone / replay
  hints: 'pco_guide_hints'   // 气泡级：每个 id 的展示次数与时间
};

/** 缓存上限（条），超出按最早写入淘汰 */
export const CACHE_LIMIT = 60;

// ============================ 8. 自动更新（版本检测） ============================
// 版本号唯一来源：社区固定帖子的正文（只写版本号，例如 v4.4.0）。
// 该接口公开可读，且两个站点域名已在 manifest host_permissions 中，检测无需额外授权。
// 更新日志与安装包仍由 GitHub Releases 提供，这里只负责「发现新版本」。

export const UPDATE_TOPIC_ID = '01a24909-5150-7632-8cec-bdb4672129f5';

/** 主站优先，失败自动回退旧域名（两个站点共享同一帖子） */
export const UPDATE_HOSTS = [
  'https://pickcat.dao3.fun',
  'https://cdsq.dao3.fun'
];

/** 帖子标题必须包含该字符串，防止帖子被替换成无关内容后误判版本 */
export const UPDATE_TITLE_HINT = 'PickScribe';

export const UPDATE_STATE_KEY = 'pco_update_state';
export const UPDATE_CONFIG_KEY = 'pco_update_config';
export const UPDATE_ALARM = 'pco-update-check';

export const UPDATE_DEFAULTS = {
  autoCheck: true,
  intervalHours: 6
};
