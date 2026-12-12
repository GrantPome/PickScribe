/**
 * 设置页逻辑：读取 / 保存配置、测试连接、缓存与配置导入导出。
 * 依赖 shared/constants.js 的预设与默认值，以及 background/llm-client.js 的请求能力。
 */
import {
  PROVIDERS, getProvider, LENGTHS, LANGS, TRIGGERS,
  DEFAULT_CONFIG, DEFAULT_USER_PROMPT, DEFAULT_SYSTEM_PROMPT,
  NOTIFY_CONFIG_KEY, NOTIFY_DEFAULTS, NOTIFY_INTERVALS, NOTIFY_TYPE_GROUPS,
  GUIDE_VERSION, GUIDE_KEYS, STORAGE_KEYS, UPDATE_CONFIG_KEY
} from '../shared/constants.js';
import { getConfig, setConfig, clearCache, exportAll, importAll, getUsageStats, clearUsageStats } from '../shared/storage.js';
import { buildSettingsBackup, parseSettingsBackup, applySettingsBackup } from '../shared/backup.js';
import { parseMaxExport, applyMaxMigration, MAX_EXPORT_SCRIPT } from '../shared/max-migrate.js';
import { chat, estimateTokens, estimateMessagesTokens } from '../background/llm-client.js';
import { isNewer } from '../shared/version.js';

const $ = (id) => document.getElementById(id);

// ============================ 初始化 ============================

function originOf(url) {
  try { return new URL(url).origin; } catch (_) { return ''; }
}

function fillSelect(el, items, value) {
  el.innerHTML = items.map((it) => '<option value="' + it.id + '">' + it.name + '</option>').join('');
  el.value = value;
}

function initSelects() {
  fillSelect($('provider'), PROVIDERS, DEFAULT_CONFIG.provider);
  fillSelect($('lang'), LANGS, DEFAULT_CONFIG.lang);
  fillSelect($('length'), LENGTHS, DEFAULT_CONFIG.length);
  fillSelect($('trigger'), TRIGGERS, DEFAULT_CONFIG.trigger);
}

/** 切换服务商时，带出默认 Base URL 与候选模型 */
function applyProvider(id, keepBaseUrl) {
  const p = getProvider(id);
  const isCustom = id === 'custom';
  if (!keepBaseUrl) $('baseUrl').value = isCustom ? ($('baseUrl').value || '') : p.baseUrl;

  $('model-list').innerHTML = (p.models || []).map((m) => '<option value="' + m + '"></option>').join('');
  if (!keepBaseUrl && p.models && p.models.length && !$('model').value) $('model').value = p.models[0];

  $('provider-note').textContent = p.note || '';
  $('apiKey').placeholder = p.keyless ? '本地服务无需密钥' : 'sk-...';
  $('key-help').innerHTML = p.keyUrl
    ? '获取密钥：<a href="' + p.keyUrl + '" target="_blank" rel="noopener">' + p.keyUrl + '</a>'
    : (p.keyless ? '本地 Ollama 无需 API Key，但需要先在本机运行 ollama serve。' : '');
}

async function load() {
  const c = { ...DEFAULT_CONFIG, ...(await getConfig()) };
  initSelects();
  $('provider').value = c.provider;
  applyProvider(c.provider, true);
  $('baseUrl').value = c.baseUrl || getProvider(c.provider).baseUrl;
  $('apiKey').value = c.apiKey || '';
  $('model').value = c.model || '';
  $('temperature').value = c.temperature;
  $('maxTokens').value = c.maxTokens;
  $('systemPrompt').value = c.systemPrompt || '';
  $('userPrompt').value = c.userPrompt || '';
  $('lang').value = c.lang;
  $('length').value = c.length;
  $('trigger').value = c.trigger;
  $('minChars').value = c.minChars;
  $('stream').checked = !!c.stream;
  $('enabled').checked = c.enabled !== false;
  $('aiEnabled').checked = c.aiEnabled !== false;
  $('aiAuto').checked = c.aiAuto !== false;
  $('aiChat').checked = c.aiChat !== false;
  $('aiReply').checked = c.aiReply !== false;
  $('aiFormat').checked = c.aiFormat !== false;
  $('aiWriter').checked = c.aiWriter !== false;
  $('aiModerate').checked = c.aiModerate !== false;
  syncAiSwitches();
}

/** 总开关关闭时，所有分项置灰且不可操作 */
function syncAiSwitches() {
  const on = $('aiEnabled').checked;
  $('aiSubSwitches').classList.toggle('is-off', !on);
  $('aiSubSwitches').querySelectorAll('input').forEach((el) => { el.disabled = !on; });
  // 「AI 内容预警」已移到屏蔽管理分区，跟着总开关一起置灰
  const blockAi = $('blockAiSwitches');
  if (blockAi) {
    blockAi.classList.toggle('is-off', !on);
    blockAi.querySelectorAll('input').forEach((el) => { el.disabled = !on; });
  }
}

// ============================ 读写表单 ============================

function readForm() {
  return {
    provider: $('provider').value,
    baseUrl: $('baseUrl').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    temperature: Number($('temperature').value),
    maxTokens: Number($('maxTokens').value),
    systemPrompt: $('systemPrompt').value.trim(),
    userPrompt: $('userPrompt').value.trim(),
    lang: $('lang').value,
    length: $('length').value,
    trigger: $('trigger').value,
    minChars: Number($('minChars').value) || 0,
    stream: $('stream').checked,
    enabled: $('enabled').checked,
    aiEnabled: $('aiEnabled').checked,
    aiAuto: $('aiAuto').checked,
    aiChat: $('aiChat').checked,
    aiReply: $('aiReply').checked,
    aiFormat: $('aiFormat').checked,
    aiWriter: $('aiWriter').checked,
    aiModerate: $('aiModerate').checked
  };
}

/**
 * 申请接口域名的访问权限。
 * manifest 只声明了可选权限（optional_host_permissions），
 * 首次保存 / 测试时点按钮授权，之后不再弹窗。
 * 注意：必须在用户点击的同步栈里调用，否则会丢失手势导致授权失败。
 */
function ensureOrigin(baseUrl) {
  const origin = originOf(baseUrl);
  if (!origin) return Promise.resolve(true);
  return chrome.permissions.request({ origins: [origin + '/*'] });
}

function setStatus(text, kind) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
}

// ============================ Token 用量统计 ============================

const fmtInt = (n) => Number(n || 0).toLocaleString('zh-CN');

async function renderUsage() {
  const s = await getUsageStats();
  $('usagePrompt').textContent = fmtInt(s.prompt);
  $('usageCompletion').textContent = fmtInt(s.completion);
  $('usageTotal').textContent = fmtInt(s.total);
  $('usageCalls').textContent = fmtInt(s.calls);

  const models = Object.keys(s.models || {});
  $('usageModels').textContent = models.length
    ? '按模型：' + models.map((m) => m + ' ' + fmtInt(s.models[m].total)).join(' · ')
    : '';

  $('usageNote').textContent = s.updated
    ? '最近更新于 ' + new Date(s.updated).toLocaleString('zh-CN')
    : '还没有调用记录。';
}

// ============================ 测试连接 ============================

function sampleMessages(c) {
  return [
    { role: 'system', content: c.systemPrompt || DEFAULT_SYSTEM_PROMPT },
    { role: 'user', content: '请用一句话回复：连接正常。' }
  ];
}

// ============================ 事件绑定 ============================

/** AI 配置改动后自动保存（顶栏保存按钮已移除） */
const aiSection = $('sec-ai');
let aiSaveTimer = null;
function scheduleAiSave() {
  clearTimeout(aiSaveTimer);
  aiSaveTimer = setTimeout(async () => {
    try {
      await setConfig(readForm());
      setStatus('已保存', 'ok');
    } catch (e) {
      setStatus('保存失败：' + (e && e.message ? e.message : e), 'err');
    }
  }, 400);
}
aiSection.addEventListener('input', scheduleAiSave);
aiSection.addEventListener('change', scheduleAiSave);

$('provider').addEventListener('change', (e) => {
  applyProvider(e.target.value, false);
});

$('aiEnabled').addEventListener('change', syncAiSwitches);
// 「AI 内容预警」已移到屏蔽管理分区，单独绑定自动保存
$('aiModerate').addEventListener('change', scheduleAiSave);

$('toggleKey').addEventListener('click', () => {
  const el = $('apiKey');
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  $('toggleKey').textContent = show ? '隐藏' : '显示';
});

async function testConnection(btn) {
  const values = readForm();
  const granted = await ensureOrigin(values.baseUrl);
  if (!granted) {
    setStatus('未获得该接口域名的访问权限', 'err');
    return;
  }
  if (btn) btn.disabled = true;
  setStatus('正在测试连接…');
  try {
    let usage = null;
    const messages = sampleMessages(values);
    const text = await chat({
      baseUrl: values.baseUrl,
      apiKey: values.apiKey,
      model: values.model,
      messages,
      temperature: 0.2,
      maxTokens: 64,
      onUsage: (u) => { usage = u; }
    });
    // 服务商没返回 usage 时按字符估算，保证设置页也能看到大约的消耗
    const tokenText = usage
      ? ' · 本次 ↑' + usage.prompt + ' ↓' + usage.completion + '（共 ' + usage.total + ' Tokens）'
      : ' · 本次 ≈' + (estimateMessagesTokens(messages) + estimateTokens(text)) + ' Tokens（估算）';
    setStatus('连接成功：' + String(text).trim().slice(0, 40) + tokenText, 'ok');
  } catch (e) {
    setStatus('连接失败：' + (e && e.message ? e.message : e), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

$('clearUsage').addEventListener('click', async () => {
  await clearUsageStats();
  await renderUsage();
  setStatus('已清空用量统计', 'ok');
});

$('clearCache').addEventListener('click', async () => {
  const n = await clearCache();
  setStatus('已清空 ' + n + ' 条缓存', 'ok');
});

// 重新开始新手引导：整份记录清空，回到「刚装完」的状态。
// 设置页没有站点 DOM，不能在这里播放；写入后由站点页的 guide.js 通过 storage 变更即时感知，
// 回到信息流就会重新显示欢迎卡，之后展开帖子再走完整 Tour；气泡记录也一并清空。
$('replayGuide').addEventListener('click', async () => {
  const now = Date.now();
  await chrome.storage.local.set({
    [GUIDE_KEYS.state]: {
      v: GUIDE_VERSION,
      state: 'pending',      // 等同首装：等待欢迎卡
      done: [],              // 清空已看步骤
      welcomeDone: false,    // 欢迎卡重新出现
      welcomeVer: '',        // 清空「已完成的欢迎流程版本」，下次打开站点重播
      skipped: false,
      skippedAt: 0,
      replay: false,
      resetAt: now,          // 站点页据此区分「外部重置」与自身写入
      updatedAt: now
    },
    [GUIDE_KEYS.hints]: {}   // 清空 4 条气泡的展示记录
  });
  setStatus('已重置：回到站点信息流会重新显示欢迎卡，气泡也会重新出现', 'ok');
});

$('exportBtn').addEventListener('click', async () => {
  const data = await exportAll();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pickscribe-ai-config.json';
  a.click();
  URL.revokeObjectURL(url);
  setStatus('已导出配置', 'ok');
});

$('importBtn').addEventListener('click', () => $('importFile').click());

$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    await importAll(data);
    await load();
    setStatus('已导入配置', 'ok');
  } catch (err) {
    setStatus('导入失败：文件格式不正确', 'err');
  }
  e.target.value = '';
});

// ============================ 启动 ============================

load().then(renderUsage).catch((e) => setStatus('读取配置失败：' + e.message, 'err'));

// 统计随后台调用实时更新（设置页开着时也能看到数字变化）
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.pcai_usage) renderUsage().catch(() => {});
  });
} catch (e) { /* 非扩展环境忽略 */ }

// 提示：用户在模板里删空了会用默认模板
$('userPrompt').placeholder = DEFAULT_USER_PROMPT;

// ============================ 帖子浮窗设置（即时生效） ============================

/**
 * 帖子浮窗开关（键 pco_config）：与 overlay/content.js 的定义保持同步。
 * 默认开启，只有用户显式关闭后才不再拦截信息流里的帖子点击；
 * 模糊与背景缩放默认开启，保存时保留配置里的其他字段。
 */
const OVERLAY_KEY = 'pco_config';
const OVERLAY_DEFAULTS = { enabled: true, composerTools: false, blur: true, pageScale: true, animSpeed: 1, cardTilt: true, openTilt: true, fullscreen: true, dock: true, dockAutoHide: true, glassOpacity: 55, glassBlur: 5 };

/** 浮层玻璃参数：浓度 10–100（%），模糊 0–40（px） */
function clampGlassOpacity(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(10, Math.round(n))) : 55;
}

function clampGlassBlur(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(40, Math.max(0, Math.round(n))) : 5;
}

let overlayCfg = { ...OVERLAY_DEFAULTS };

function normalizeOverlay(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {};
  // 动画速度：限定在 0.5–2 倍之间，非法值回落到标准速度
  const speed = Number(c.animSpeed);
  return {
    enabled: c.enabled !== false,
    composerTools: !!c.composerTools,
    blur: c.blur !== false,
    pageScale: c.pageScale !== false,
    animSpeed: Number.isFinite(speed) && speed >= 0.5 && speed <= 2 ? speed : 1,
    cardTilt: c.cardTilt !== false,
    openTilt: c.openTilt !== false,
    // 浮层默认全屏，用户手动退出后由浮层写回 false；这里只负责保留，避免保存设置时丢掉
    fullscreen: c.fullscreen !== false,
    // 帖子坞默认开启；自动隐藏 = 浮层打开时贴边收起，悬停滑出
    dock: c.dock !== false,
    dockAutoHide: c.dockAutoHide !== false,
    glassOpacity: clampGlassOpacity(c.glassOpacity),
    glassBlur: clampGlassBlur(c.glassBlur)
  };
}

function paintOverlay() {
  $('overlayEnabled').checked = overlayCfg.enabled;
  $('overlayComposerTools').checked = overlayCfg.composerTools;
  $('overlayDock').checked = overlayCfg.dock;
  $('overlayDockAutoHide').checked = overlayCfg.dockAutoHide;
  $('overlayBlur').checked = overlayCfg.blur;
  $('overlayPageScale').checked = overlayCfg.pageScale;
  $('overlayAnimSpeed').value = String(overlayCfg.animSpeed);
  $('overlayCardTilt').checked = overlayCfg.cardTilt;
  $('overlayOpenTilt').checked = overlayCfg.openTilt;
  $('overlayGlassOpacity').value = String(overlayCfg.glassOpacity);
  $('overlayGlassOpacityValue').textContent = overlayCfg.glassOpacity + '%';
  $('overlayGlassBlur').value = String(overlayCfg.glassBlur);
  $('overlayGlassBlurValue').textContent = overlayCfg.glassBlur + 'px';
  // 其余开关依附于浮窗本身，未启用时置灰，避免误以为已经生效
  $('overlayComposerTools').disabled = !overlayCfg.enabled;
  $('overlayDock').disabled = !overlayCfg.enabled;
  // 「自动隐藏」依附于帖子坞：坞关了就没有收不收起这回事
  $('overlayDockAutoHide').disabled = !overlayCfg.enabled || !overlayCfg.dock;
  $('overlayBlur').disabled = !overlayCfg.enabled;
  $('overlayPageScale').disabled = !overlayCfg.enabled;
  $('overlayAnimSpeed').disabled = !overlayCfg.enabled;
  $('overlayCardTilt').disabled = !overlayCfg.enabled;
  $('overlayOpenTilt').disabled = !overlayCfg.enabled;
}

async function saveOverlay(patch, message) {
  overlayCfg = { ...overlayCfg, ...patch };
  paintOverlay();
  await chrome.storage.local.set({ [OVERLAY_KEY]: overlayCfg });
  if (message) setStatus(message, 'ok');
}

async function loadOverlaySetting() {
  const raw = await chrome.storage.local.get(OVERLAY_KEY);
  overlayCfg = { ...OVERLAY_DEFAULTS, ...normalizeOverlay(raw[OVERLAY_KEY]) };
  paintOverlay();
}

$('overlayEnabled').addEventListener('change', (e) => {
  saveOverlay(
    { enabled: e.target.checked },
    e.target.checked ? '已开启帖子浮窗' : '已关闭帖子浮窗，点击帖子恢复站点跳转'
  );
});

$('overlayComposerTools').addEventListener('change', (e) => {
  saveOverlay(
    { composerTools: e.target.checked },
    e.target.checked ? '已开启回复框工具条，聚焦输入框时展开' : '已隐藏回复框工具条'
  );
});

$('overlayDock').addEventListener('change', (e) => {
  saveOverlay(
    { dock: e.target.checked },
    e.target.checked ? '已开启帖子坞，最小化后停在左缘' : '已关闭帖子坞，最小化按钮一并隐藏'
  );
});

$('overlayDockAutoHide').addEventListener('change', (e) => {
  saveOverlay(
    { dockAutoHide: e.target.checked },
    e.target.checked ? '浮层打开时帖子坞自动贴边收起' : '帖子坞常驻展开，当窗口切换器用'
  );
});

$('overlayBlur').addEventListener('change', (e) => {
  saveOverlay({ blur: e.target.checked }, e.target.checked ? '已开启遮罩模糊效果' : '已关闭遮罩模糊效果');
});

// 玻璃不透明度 / 模糊：拖动时实时回显，松手保存
$('overlayGlassOpacity').addEventListener('input', (e) => {
  $('overlayGlassOpacityValue').textContent = clampGlassOpacity(e.target.value) + '%';
});
$('overlayGlassOpacity').addEventListener('change', (e) => {
  const value = clampGlassOpacity(e.target.value);
  saveOverlay({ glassOpacity: value }, '浮层玻璃浓度已调整为 ' + value + '%');
});
$('overlayGlassBlur').addEventListener('input', (e) => {
  $('overlayGlassBlurValue').textContent = clampGlassBlur(e.target.value) + 'px';
});
$('overlayGlassBlur').addEventListener('change', (e) => {
  const value = clampGlassBlur(e.target.value);
  saveOverlay({ glassBlur: value }, '浮层玻璃模糊已调整为 ' + value + 'px');
});

$('overlayPageScale').addEventListener('change', (e) => {
  saveOverlay({ pageScale: e.target.checked }, e.target.checked ? '已开启背景缩放效果' : '已关闭背景缩放效果');
});

$('overlayAnimSpeed').addEventListener('change', (e) => {
  const speed = Number(e.target.value);
  saveOverlay(
    { animSpeed: Number.isFinite(speed) ? speed : 1 },
    '动画速度已调整为 ' + (Number.isFinite(speed) ? speed : 1) + '×'
  );
});

$('overlayCardTilt').addEventListener('change', (e) => {
  saveOverlay({ cardTilt: e.target.checked }, e.target.checked ? '已开启信息流卡片 3D 倾斜' : '已关闭信息流卡片 3D 倾斜');
});

$('overlayOpenTilt').addEventListener('change', (e) => {
  saveOverlay({ openTilt: e.target.checked }, e.target.checked ? '已开启打开动画 3D 倾斜回正' : '已关闭打开动画 3D 倾斜回正');
});

loadOverlaySetting().catch((e) => setStatus('读取帖子浮窗设置失败：' + e.message, 'err'));

// ============================ 搜索页设置（改动即时生效） ============================

/**
 * 搜索页设置（键 pcs_settings）：与 search/content.js 的定义保持同步。
 * 默认全部开启，任何一项改动内容脚本都会通过 storage 监听即时应用。
 */
const SEARCH_SETTINGS_KEY = 'pcs_settings';
const SEARCH_HISTORY_KEY = 'pcs_history';
const SEARCH_DEFAULTS = { enabled: true, sticky: true, history: true, historyLimit: 8 };

let searchCfg = { ...SEARCH_DEFAULTS };
let searchHistory = [];

function normalizeSearch(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {};
  return {
    enabled: c.enabled !== false,
    sticky: c.sticky !== false,
    history: c.history !== false,
    historyLimit: Math.min(20, Math.max(1, Number(c.historyLimit) || SEARCH_DEFAULTS.historyLimit))
  };
}

function paintSearch() {
  $('searchEnabled').checked = searchCfg.enabled;
  $('searchSticky').checked = searchCfg.sticky;
  $('searchHistory').checked = searchCfg.history;
  $('searchHistoryLimit').value = searchCfg.historyLimit;
  $('searchHistoryLimit').disabled = !searchCfg.history;
  $('searchHistoryNote').textContent = searchHistory.length
    ? '已记录 ' + searchHistory.length + ' 条搜索词。'
    : '还没有搜索记录。';
}

async function saveSearch() {
  await chrome.storage.local.set({ [SEARCH_SETTINGS_KEY]: searchCfg });
  await saveSearchHistory();
  setStatus('搜索页设置已保存', 'ok');
}

async function saveSearchHistory() {
  await chrome.storage.local.set({ [SEARCH_HISTORY_KEY]: searchHistory });
}

function bindSearchSwitch(id, key) {
  $(id).addEventListener('change', async (e) => {
    searchCfg[key] = e.target.checked;
    paintSearch();
    await saveSearch();
  });
}

bindSearchSwitch('searchEnabled', 'enabled');
bindSearchSwitch('searchSticky', 'sticky');
bindSearchSwitch('searchHistory', 'history');

$('searchHistoryLimit').addEventListener('change', async (e) => {
  searchCfg.historyLimit = Math.min(20, Math.max(1, Number(e.target.value) || SEARCH_DEFAULTS.historyLimit));
  searchHistory = searchHistory.slice(0, searchCfg.historyLimit);
  paintSearch();
  await saveSearch();
});

$('searchClearHistory').addEventListener('click', async () => {
  searchHistory = [];
  await chrome.storage.local.remove(SEARCH_HISTORY_KEY);
  paintSearch();
  setStatus('已清除搜索记录', 'ok');
});

async function loadSearch() {
  const raw = await chrome.storage.local.get([SEARCH_SETTINGS_KEY, SEARCH_HISTORY_KEY]);
  searchCfg = normalizeSearch(raw[SEARCH_SETTINGS_KEY]);
  searchHistory = Array.isArray(raw[SEARCH_HISTORY_KEY]) ? raw[SEARCH_HISTORY_KEY] : [];
  paintSearch();
}

loadSearch().catch((e) => setStatus('读取搜索页设置失败：' + e.message, 'err'));

// 搜索页开着时新产生记录，设置页里的计数同步刷新
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[SEARCH_HISTORY_KEY]) {
      const next = changes[SEARCH_HISTORY_KEY].newValue;
      searchHistory = Array.isArray(next) ? next : [];
      paintSearch();
    }
  });
} catch (e) { /* 非扩展环境忽略 */ }

// ============================ 右侧小组件设置（布局在站点内编辑） ============================

/** 键 pcw_board：与 widgets/content.js 的定义保持同步 */
const WIDGETS_BOARD_KEY = 'pcw_board';

let widgetsBoard = widgetsDefault();

function widgetsDefault() {
  return {
    v: 1,
    enabled: true,
    items: [{
      id: 'countdown-default',
      type: 'countdown',
      span: { w: 2, h: 2 },
      settings: { items: [] }
    }]
  };
}

/** 保留内容脚本写入的组件字段，只补齐设置页需要的顶层字段 */
function normalizeWidgets(raw) {
  const src = raw && typeof raw === 'object' ? raw : null;
  if (!src) return widgetsDefault();
  return {
    ...src,
    v: 1,
    enabled: src.enabled !== false,
    items: Array.isArray(src.items) ? src.items : widgetsDefault().items
  };
}

function paintWidgets() {
  if (!widgetsBoard) return;
  $('widgetsEnabled').checked = widgetsBoard.enabled;
  const n = widgetsBoard.items.length;
  $('widgetsNote').textContent = n
    ? '当前 ' + n + ' 个小组件，可在信息流页右栏「自定义」调整。'
    : '暂无小组件，可在信息流页右栏「自定义」添加。';
}

async function saveWidgets() {
  await chrome.storage.local.set({ [WIDGETS_BOARD_KEY]: widgetsBoard });
}

$('widgetsEnabled').addEventListener('change', async (e) => {
  widgetsBoard.enabled = e.target.checked;
  paintWidgets();
  await saveWidgets();
  setStatus(e.target.checked ? '已显示右侧小组件' : '已隐藏右侧小组件', 'ok');
});

$('widgetsReset').addEventListener('click', async () => {
  widgetsBoard = widgetsDefault();
  paintWidgets();
  await saveWidgets();
  setStatus('已恢复默认小组件布局', 'ok');
});

(async () => {
  try {
    const raw = await chrome.storage.local.get(WIDGETS_BOARD_KEY);
    widgetsBoard = normalizeWidgets(raw[WIDGETS_BOARD_KEY]);
    paintWidgets();
  } catch (e) {
    widgetsBoard = widgetsDefault();
    paintWidgets();
    setStatus('读取小组件布局失败：' + e.message, 'err');
  }
})();

// 站点里调整布局后，设置页的组件数量同步刷新
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[WIDGETS_BOARD_KEY]) {
      widgetsBoard = normalizeWidgets(changes[WIDGETS_BOARD_KEY].newValue);
      paintWidgets();
    }
  });
} catch (e) { /* 非扩展环境忽略 */ }

// ============================ 站内通知设置（改动即时生效） ============================

/** 键 pco_notify：与 background/notifications.js 的读取保持同步 */
let notifyCfg = null;

/** 类型分组 id → 设置页复选框 id（reply → notifyTypeReply） */
function notifyTypeFieldId(groupId) {
  return 'notifyType' + groupId.charAt(0).toUpperCase() + groupId.slice(1);
}

/** 关键词输入框 → 数组：换行 / 逗号 / 顿号 / 分号分隔 */
function parseKeywordList(text) {
  return String(text || '')
    .split(/[\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
}

/** 指定人名单 → 数组：同样支持换行 / 逗号 / 顿号 / 分号分隔 */
function parseActorList(text) {
  return String(text || '')
    .split(/[\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100);
}

/** 已静音对话：标题 + 取消按钮，用 DOM 构建避免标题里的特殊字符被当作 HTML */
function paintMutedTopics() {
  const host = $('mutedTopicsList');
  if (!host) return;
  host.textContent = '';
  const list = Array.isArray(notifyCfg.mutedTopics) ? notifyCfg.mutedTopics : [];
  if (!list.length) {
    const empty = document.createElement('p');
    empty.className = 'note';
    empty.textContent = '还没有静音任何对话。';
    host.appendChild(empty);
    return;
  }
  list.slice().reverse().forEach((topic) => {
    const row = document.createElement('div');
    row.className = 'notify-muted-row';

    const title = document.createElement('span');
    title.className = 'notify-muted-title';
    title.textContent = topic.title || ('对话 ' + topic.id);
    title.title = topic.title || topic.id;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn sm';
    btn.textContent = '取消静音';
    btn.addEventListener('click', () => { unmuteTopic(topic.id); });

    row.appendChild(title);
    row.appendChild(btn);
    host.appendChild(row);
  });
}

/** 取消某条对话的静音：仅从静音列表移除，不影响站点讨论与未读 */
async function unmuteTopic(id) {
  notifyCfg.mutedTopics = (notifyCfg.mutedTopics || [])
    .filter((topic) => String(topic && topic.id) !== String(id));
  await saveNotify();
  paintMutedTopics();
}

function paintNotify() {
  $('notifyEnabled').checked = notifyCfg.enabled;
  $('notifyInterval').value = String(notifyCfg.intervalMinutes);
  $('notifyPickcat').checked = notifyCfg.hosts.pickcat !== false;
  $('notifyCdsq').checked = notifyCfg.hosts.cdsq !== false;
  NOTIFY_TYPE_GROUPS.forEach((g) => {
    const el = $(notifyTypeFieldId(g.id));
    if (el) el.checked = notifyCfg.types[g.id] !== false;
  });
  const kwEl = $('notifyKeywords');
  if (kwEl) kwEl.value = (notifyCfg.keywords || []).join('\n');
  $('notifyOnlyMention').checked = notifyCfg.onlyMention === true;
  $('notifyBlockWater').checked = notifyCfg.blockWater === true;
  const actorEl = $('notifyAllowActors');
  if (actorEl) actorEl.value = (notifyCfg.allowActors || []).join('\n');
  paintMutedTopics();
}

async function saveNotify() {
  await chrome.storage.local.set({ [NOTIFY_CONFIG_KEY]: notifyCfg });
  setStatus('站内通知设置已保存', 'ok');
}

$('notifyEnabled').addEventListener('change', (e) => {
  notifyCfg.enabled = e.target.checked;
  saveNotify();
});

$('notifyInterval').addEventListener('change', (e) => {
  notifyCfg.intervalMinutes = Number(e.target.value) || NOTIFY_DEFAULTS.intervalMinutes;
  saveNotify();
});

$('notifyPickcat').addEventListener('change', (e) => {
  notifyCfg.hosts = { ...notifyCfg.hosts, pickcat: e.target.checked };
  saveNotify();
});

$('notifyCdsq').addEventListener('change', (e) => {
  notifyCfg.hosts = { ...notifyCfg.hosts, cdsq: e.target.checked };
  saveNotify();
});

NOTIFY_TYPE_GROUPS.forEach((g) => {
  const el = $(notifyTypeFieldId(g.id));
  if (!el) return;
  el.addEventListener('change', (e) => {
    notifyCfg.types = { ...notifyCfg.types, [g.id]: e.target.checked };
    saveNotify();
  });
});

$('notifyKeywords').addEventListener('change', (e) => {
  notifyCfg.keywords = parseKeywordList(e.target.value);
  saveNotify();
});

$('notifyOnlyMention').addEventListener('change', (e) => {
  notifyCfg.onlyMention = e.target.checked;
  saveNotify();
});

$('notifyBlockWater').addEventListener('change', (e) => {
  notifyCfg.blockWater = e.target.checked;
  saveNotify();
});

$('notifyAllowActors').addEventListener('change', (e) => {
  notifyCfg.allowActors = parseActorList(e.target.value);
  saveNotify();
});

$('notifyTest').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'notify-test' }, () => void chrome.runtime.lastError);
  setStatus('已请求发送测试通知，若没弹出请检查系统通知权限', 'ok');
});

async function loadNotify() {
  fillSelect($('notifyInterval'), NOTIFY_INTERVALS, String(NOTIFY_DEFAULTS.intervalMinutes));
  const raw = await chrome.storage.local.get(NOTIFY_CONFIG_KEY);
  const saved = raw[NOTIFY_CONFIG_KEY] || {};
  notifyCfg = {
    ...NOTIFY_DEFAULTS,
    ...saved,
    hosts: { ...NOTIFY_DEFAULTS.hosts, ...(saved.hosts || {}) },
    types: { ...NOTIFY_DEFAULTS.types, ...(saved.types || {}) },
    keywords: Array.isArray(saved.keywords) ? saved.keywords : [],
    allowActors: Array.isArray(saved.allowActors) ? saved.allowActors.map(String).filter(Boolean) : [],
    onlyMention: saved.onlyMention === true,
    blockWater: saved.blockWater === true,
    mutedTopics: Array.isArray(saved.mutedTopics)
      ? saved.mutedTopics.map((t) => (t && typeof t === 'object'
        ? { id: String(t.id || ''), title: String(t.title || ''), at: Number(t.at) || 0 }
        : { id: String(t || ''), title: '', at: 0 }
      )).filter((t) => t.id)
      : []
  };
  paintNotify();
}

loadNotify().catch((e) => setStatus('读取站内通知设置失败：' + e.message, 'err'));

// ============================ 屏蔽管理：信息流屏蔽规则 ============================

/** 与 feed/content.js 的 FILTER_KEY 保持一致 */
const FEED_FILTER_KEY = 'pcf_filter';
let feedFilterCfg = { keywords: [], authors: [], lowQuality: false };

/** 读取并回填信息流屏蔽规则（关键词 / 作者 / 隐藏低质量） */
function paintFeedFilter(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  feedFilterCfg = {
    keywords: Array.isArray(c.keywords) ? c.keywords.map(String).filter(Boolean).slice(0, 100) : [],
    authors: Array.isArray(c.authors) ? c.authors.map(String).filter(Boolean).slice(0, 100) : [],
    lowQuality: c.lowQuality === true
  };
  const kw = $('pcfFilterKeywords');
  const au = $('pcfFilterAuthors');
  const low = $('pcfFilterLowQuality');
  if (kw) kw.value = feedFilterCfg.keywords.join('\n');
  if (au) au.value = feedFilterCfg.authors.join('\n');
  if (low) low.checked = feedFilterCfg.lowQuality;
}

async function loadFeedFilter() {
  const raw = await chrome.storage.local.get(FEED_FILTER_KEY);
  paintFeedFilter(raw[FEED_FILTER_KEY]);
}

async function saveFeedFilter() {
  const next = {
    keywords: parseKeywordList($('pcfFilterKeywords').value),
    authors: parseActorList($('pcfFilterAuthors').value),
    lowQuality: $('pcfFilterLowQuality').checked
  };
  feedFilterCfg = next;
  try {
    await chrome.storage.local.set({ [FEED_FILTER_KEY]: next });
    setStatus('已保存屏蔽规则', 'ok');
  } catch (e) {
    setStatus('保存屏蔽规则失败：' + e.message, 'err');
  }
}

$('pcfFilterKeywords').addEventListener('change', saveFeedFilter);
$('pcfFilterAuthors').addEventListener('change', saveFeedFilter);
$('pcfFilterLowQuality').addEventListener('change', saveFeedFilter);
loadFeedFilter().catch((e) => setStatus('读取屏蔽规则失败：' + e.message, 'err'));

// ============================ 站点外观：字体（即时生效） ============================

/** 键 pcr_harmony_font：与 content.js 的 FONT_KEY 保持一致，控制整站字体替换 */
const HARMONY_FONT_KEY = 'pcr_harmony_font';
/** 键 pcr_font_mode：'harmony' 内置鸿蒙 | 'custom' 用户上传 */
const FONT_MODE_KEY = 'pcr_font_mode';
/** 键 pcr_custom_font：{ faces:[{ id, name, size, weight }] }，字体字节存在扩展域 IndexedDB */
const FONT_CUSTOM_KEY = 'pcr_custom_font';
/** 键 pcr_image_zoom：与 overlay/content.js 的 IMAGE_ZOOM_KEY 保持一致，控制点击图片查看大图 */
const IMAGE_ZOOM_KEY = 'pcr_image_zoom';
/** 键 pcr_hero_home：与 hero/content.js 的 HERO_KEY 保持一致，控制首页首屏 Hero 大搜索（默认开启） */
const HOME_HERO_KEY = 'pcr_hero_home';
/** 键 pcr_hero_brand：与 hero/content.js 的 BRAND_KEY 保持一致，控制搜索框上方的品牌内容 */
const HOME_HERO_BRAND_KEY = 'pcr_hero_brand';
/** 系统预设文本：自定义文本留空时使用 */
const HOME_HERO_BRAND_PRESET = '善用搜索功能';

/** 品牌配置归一：非法值回退到 LOGO 模式 */
function normalizeHeroBrand(value) {
  const src = value && typeof value === 'object' ? value : {};
  const mode = src.mode === 'custom' || src.mode === 'preset' ? src.mode : 'logo';
  const text = typeof src.text === 'string' ? src.text.trim().slice(0, 24) : '';
  return { mode, text };
}

/** 读取表单里的品牌配置，保存前统一清洗 */
function heroBrandState() {
  return {
    mode: $('heroBrandMode').value,
    text: $('heroBrandText').value.trim().slice(0, 24)
  };
}

/** 只有自定义文本需要显示输入框 */
function syncHeroBrandUi() {
  $('heroBrandTextRow').hidden = $('heroBrandMode').value !== 'custom';
}
/** 键 pcr_plus_link：与 content.js 的 PLUS_LINK_KEY 保持一致，控制是否响应 PICKCAT Plus 的唤起指令 */
const PLUS_LINK_KEY = 'pcr_plus_link';
/** 键 pcr_badge_menu：与 api/badge.js 的 ENABLED_KEY 保持一致，控制头像菜单是否使用 3D 工牌（默认关闭） */
const BADGE_MENU_KEY = 'pcr_badge_menu';
/** 键 pcr_badge_swing_sound：与 shared/swing-sound.js 保持一致，控制工牌甩动音效（默认关闭） */
const BADGE_SOUND_KEY = 'pcr_badge_swing_sound';
/** 键 pcr_topbar_mode：旧版全局状态，仅用于迁移到每项独立状态 */
const TOPBAR_MODE_KEY = 'pcr_topbar_mode';
/** 键 pcr_topbar_item_modes：论坛 / 作品 / 搜索 / 创作各自的显示状态 */
const TOPBAR_ITEM_MODE_KEY = 'pcr_topbar_item_modes';
const TOPBAR_MODES = ['both', 'text', 'icon'];
const TOPBAR_ITEM_MODE_DEFAULTS = { forum: 'icon', works: 'icon', search: 'both', create: 'both' };
/** 键 pcr_topbar_layout：与 topbar/content.js 保持一致，控制论坛 / 作品 / 搜索 / 创作的左右中位置 */
const TOPBAR_LAYOUT_KEY = 'pcr_topbar_layout';
/** 键 pcr_topbar_glass：组件毛玻璃，opacity 为背景不透明度（%），blur 为背景模糊（px） */
const TOPBAR_GLASS_KEY = 'pcr_topbar_glass';
const TOPBAR_GLASS_DEFAULTS = { opacity: 35, blur: 5 };
const TOPBAR_GLASS_LIMITS = { opacity: [0, 100], blur: [0, 40] };
/** 键 pcr_topbar_shade：组件上缘内阴影，opacity 为最深不透明度（%），blur 为渐变结束位置（%） */
const TOPBAR_SHADE_KEY = 'pcr_topbar_shade';
const TOPBAR_SHADE_DEFAULTS = { opacity: 6, blur: 46 };
const TOPBAR_SHADE_LIMITS = { opacity: [0, 10], blur: [10, 80] };
/** 键 pcr_topbar_bottombar：帖子详情页底部操作栏使用顶栏同款毛玻璃分组，默认开启 */
const TOPBAR_BOTTOMBAR_KEY = 'pcr_topbar_bottombar';
/** 键 pcr_topbar_material：组件材质，glass = 质感通透，flat = 扁平 */
const TOPBAR_MATERIAL_KEY = 'pcr_topbar_material';
const TOPBAR_MATERIAL_DEFAULT = 'glass';
const TOPBAR_DEFAULTS_MARKER_KEY = 'pcr_topbar_defaults_v2';
const TOPBAR_ZONES = ['left', 'center', 'right'];
const TOPBAR_LAYOUT_DEFAULTS = { forum: 'center', works: 'center', search: 'center', create: 'center' };
/** 上一版出厂默认：创作靠右，仅用于一次性迁移 */
const TOPBAR_LEGACY_DEFAULT_LAYOUT = { forum: 'center', works: 'center', search: 'center', create: 'right' };
const TOPBAR_ITEMS = [
  { key: 'forum', label: '论坛', posId: 'topbarPosForum', modeId: 'topbarModeForum' },
  { key: 'works', label: '作品', posId: 'topbarPosWorks', modeId: 'topbarModeWorks' },
  { key: 'search', label: '搜索', posId: 'topbarPosSearch', modeId: 'topbarModeSearch' },
  { key: 'create', label: '创作', posId: 'topbarPosCreate', modeId: 'topbarModeCreate' }
];

/** 与 content.js / shared/font-host.js 保持一致的字体库位置 */
const FONT_DB = 'pcr_fonts';
const FONT_STORE = 'files';
const FONT_MAX_BYTES = 20 * 1024 * 1024;
const FONT_EXTS = ['woff2', 'woff', 'ttf', 'otf'];
/** 字重选项：最后一个对应可变字体（声明的是一段区间） */
const FONT_WEIGHT_OPTIONS = [
  ['100', '100 Thin'],
  ['300', '300 Light'],
  ['400', '400 Regular'],
  ['500', '500 Medium'],
  ['600', '600 SemiBold'],
  ['700', '700 Bold'],
  ['800', '800 ExtraBold'],
  ['900', '900 Black'],
  ['100 900', '可变 100–900']
];

/** 已保存的字重（描述符）；字节在 IndexedDB */
let savedFaces = [];
/** 本次刚选中、尚未保存的文件（带 Blob，只在内存里） */
let pendingFaces = [];

function fontDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FONT_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FONT_STORE)) db.createObjectStore(FONT_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function fontPut(id, rec) {
  const db = await fontDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readwrite');
    tx.objectStore(FONT_STORE).put(rec, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function fontDelete(ids) {
  if (!ids.length) return;
  const db = await fontDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FONT_STORE, 'readwrite');
    const store = tx.objectStore(FONT_STORE);
    ids.forEach((id) => store.delete(id));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const fmtFontSize = (bytes) => (bytes / 1048576).toFixed(1) + ' MB';

/** 把描述符写回 storage：有字重就是 custom 模式，没有就退回鸿蒙 */
async function persistCustomFont() {
  const faces = savedFaces.map((f) => ({ id: f.id, name: f.name, size: f.size, weight: f.weight }));
  await chrome.storage.local.set({
    [FONT_CUSTOM_KEY]: faces.length ? { faces } : null,
    [FONT_MODE_KEY]: faces.length ? 'custom' : 'harmony',
    [HARMONY_FONT_KEY]: true
  });
  $('appearanceHarmonyFont').checked = true;
  $('fontModeHarmony').checked = !faces.length;
  $('fontModeCustom').checked = faces.length > 0;
  syncFontUi();
}

/** 自定义字体区的显隐与禁用状态 */
function syncFontUi() {
  const custom = $('fontModeCustom').checked;
  const on = $('appearanceHarmonyFont').checked;
  $('customFontBox').hidden = !custom;
  $('fontModeRow').classList.toggle('is-off', !on);
  $('fontModeRow').querySelectorAll('input').forEach((el) => { el.disabled = !on; });
  $('pickFontFiles').disabled = !on;
  $('applyCustomFont').disabled = !on || !pendingFaces.length;
  $('clearCustomFont').disabled = !on;
  $('clearCustomFont').hidden = !savedFaces.length;
}

/** 列表：已保存的在前，待保存的在后 */
function renderFontFaces() {
  const box = $('fontFaceList');
  box.textContent = '';
  const rows = savedFaces.map((f) => ({ ...f, pending: false }))
    .concat(pendingFaces.map((f) => ({ ...f, pending: true })));

  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'note';
    empty.textContent = '还没有上传字体文件。';
    box.appendChild(empty);
  }

  rows.forEach((f) => {
    const row = document.createElement('div');
    row.className = 'font-face';

    const name = document.createElement('span');
    name.className = 'font-face-name';
    name.textContent = f.name;
    name.title = f.name;

    const size = document.createElement('span');
    size.className = 'font-face-size';
    size.textContent = fmtFontSize(f.size) + (f.pending ? ' · 待保存' : '');

    const sel = document.createElement('select');
    FONT_WEIGHT_OPTIONS.forEach(([value, label]) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      if (value === f.weight) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', () => {
      const list = f.pending ? pendingFaces : savedFaces;
      const item = list.find((x) => x.id === f.id);
      if (item) item.weight = sel.value;
      if (!f.pending) persistCustomFont().catch(() => {});
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn danger';
    del.textContent = '移除';
    del.addEventListener('click', () => removeFontFace(f.id, f.pending));

    row.appendChild(name);
    row.appendChild(size);
    row.appendChild(sel);
    row.appendChild(del);
    box.appendChild(row);
  });

  syncFontUi();
}

async function removeFontFace(id, pending) {
  if (pending) {
    pendingFaces = pendingFaces.filter((f) => f.id !== id);
    renderFontFaces();
    return;
  }
  savedFaces = savedFaces.filter((f) => f.id !== id);
  try { await fontDelete([id]); } catch (e) { /* 库里没有也不影响描述符 */ }
  if (!savedFaces.length) {
    $('fontModeHarmony').checked = true;
    await chrome.storage.local.set({ [FONT_CUSTOM_KEY]: null, [FONT_MODE_KEY]: 'harmony' });
  } else {
    await persistCustomFont();
  }
  renderFontFaces();
  setStatus('已移除字体文件', 'ok');
}

/** 归一化每项显示状态；缺失项回退 fallback（默认 both，或旧版全局状态） */
function normalizeTopbarItemModes(raw, fallback) {
  const base = fallback && typeof fallback === 'object' ? fallback : TOPBAR_ITEM_MODE_DEFAULTS;
  const next = {};
  TOPBAR_ITEMS.forEach(({ key }) => {
    const value = raw && typeof raw === 'object' ? raw[key] : null;
    const fb = TOPBAR_MODES.indexOf(base[key]) === -1 ? TOPBAR_ITEM_MODE_DEFAULTS[key] : base[key];
    next[key] = TOPBAR_MODES.indexOf(value) === -1 ? fb : value;
  });
  return next;
}

function syncTopbarItemModes(value) {
  const next = normalizeTopbarItemModes(value, topbarItemModesFallback);
  TOPBAR_ITEMS.forEach(({ key, modeId }) => {
    const el = $(modeId);
    if (el) el.value = next[key];
  });
}

/** 旧版全局状态 → 四项统一状态 */
function topbarModesFromLegacy(mode) {
  const value = TOPBAR_MODES.indexOf(mode) === -1 ? 'both' : mode;
  return { forum: value, works: value, search: value, create: value };
}

/** 归一化顶栏位置配置，缺失或非法值回退默认（四项均居中） */
function normalizeTopbarLayout(raw) {
  const next = { ...TOPBAR_LAYOUT_DEFAULTS };
  if (raw && typeof raw === 'object') {
    TOPBAR_ITEMS.forEach(({ key }) => {
      if (TOPBAR_ZONES.indexOf(raw[key]) !== -1) next[key] = raw[key];
    });
  }
  return next;
}

function syncTopbarLayout(value) {
  const next = normalizeTopbarLayout(value);
  TOPBAR_ITEMS.forEach(({ key, posId }) => {
    const el = $(posId);
    if (el) el.value = next[key];
  });
}

function clampTopbarShadeNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeTopbarShade(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    opacity: clampTopbarShadeNumber(
      src.opacity, TOPBAR_SHADE_LIMITS.opacity[0], TOPBAR_SHADE_LIMITS.opacity[1], TOPBAR_SHADE_DEFAULTS.opacity
    ),
    blur: clampTopbarShadeNumber(
      src.blur, TOPBAR_SHADE_LIMITS.blur[0], TOPBAR_SHADE_LIMITS.blur[1], TOPBAR_SHADE_DEFAULTS.blur
    )
  };
}

function normalizeTopbarGlass(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    opacity: clampTopbarShadeNumber(
      src.opacity, TOPBAR_GLASS_LIMITS.opacity[0], TOPBAR_GLASS_LIMITS.opacity[1], TOPBAR_GLASS_DEFAULTS.opacity
    ),
    blur: clampTopbarShadeNumber(
      src.blur, TOPBAR_GLASS_LIMITS.blur[0], TOPBAR_GLASS_LIMITS.blur[1], TOPBAR_GLASS_DEFAULTS.blur
    )
  };
}

/** 顶栏组件材质：接受 glass / glass-flat / flat，异常值回落到当前默认 */
function normalizeTopbarMaterial(raw) {
  if (raw === 'flat') return 'flat';
  if (raw === 'glass-flat') return 'glass-flat';
  return TOPBAR_MATERIAL_DEFAULT;
}

/** 同步材质卡片、根类名与滑杆可用状态 */
function applyTopbarMaterial() {
  const flat = topbarMaterial === 'flat';
  const root = document.documentElement;
  root.classList.toggle('pcn-flat', flat);
  root.classList.toggle('pcn-glass-flat', topbarMaterial === 'glass-flat');

  const picker = $('topbarMaterialPicker');
  if (picker) {
    picker.querySelectorAll('.material-card').forEach((card) => {
      const active = card.dataset.material === topbarMaterial;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  // 扁平模式不消费透明度/模糊参数，直接禁用整组滑杆，避免误解
  const shadeBox = document.querySelector('.tbp-shade');
  if (shadeBox) {
    shadeBox.classList.toggle('is-off', flat);
    shadeBox.querySelectorAll('input, button').forEach((el) => {
      el.disabled = flat;
    });
  }
}

/** 同步毛玻璃滑杆与预览变量，拖动时即时反映 */
function applyTopbarGlass() {
  // 写到根节点：设置页顶栏的搜索框与主题按钮跟随「顶栏组件」设置
  const root = document.documentElement;
  root.style.setProperty('--pcn-glass-alpha', String(topbarGlass.opacity / 100));
  root.style.setProperty('--pcn-glass-blur', topbarGlass.blur + 'px');
  const box = $('topbarPreview');
  if (box) {
    box.style.setProperty('--tbp-glass-alpha', String(topbarGlass.opacity / 100));
    box.style.setProperty('--tbp-glass-blur', topbarGlass.blur + 'px');
  }
  const opacityInput = $('topbarGlassOpacity');
  const blurInput = $('topbarGlassBlur');
  if (opacityInput) opacityInput.value = String(topbarGlass.opacity);
  if (blurInput) blurInput.value = String(topbarGlass.blur);
  const opacityValue = $('topbarGlassOpacityValue');
  const blurValue = $('topbarGlassBlurValue');
  if (opacityValue) opacityValue.textContent = topbarGlass.opacity + '%';
  if (blurValue) blurValue.textContent = topbarGlass.blur + 'px';
}

/** 同步滑杆数值、标签与预览用的 CSS 变量，拖动时即时反映 */
function applyTopbarShade() {
  // 上缘内阴影同样落到根节点，搜索框与主题按钮共用
  const root = document.documentElement;
  root.style.setProperty('--pcn-shade-opacity', String(topbarShade.opacity / 100));
  root.style.setProperty('--pcn-shade-fade', topbarShade.blur + '%');
  const box = $('topbarPreview');
  if (box) {
    box.style.setProperty('--tbp-shade-opacity', String(topbarShade.opacity / 100));
    box.style.setProperty('--tbp-shade-fade', topbarShade.blur + '%');
  }
  const opacityInput = $('topbarShadeOpacity');
  const blurInput = $('topbarShadeBlur');
  if (opacityInput) opacityInput.value = String(topbarShade.opacity);
  if (blurInput) blurInput.value = String(topbarShade.blur);
  const opacityValue = $('topbarShadeOpacityValue');
  const blurValue = $('topbarShadeBlurValue');
  if (opacityValue) opacityValue.textContent = topbarShade.opacity + '%';
  if (blurValue) blurValue.textContent = topbarShade.blur + '%';
}

/** 当前手动修改的顶栏配置，避免每次 change 都重新读 storage */
let topbarLayout = { ...TOPBAR_LAYOUT_DEFAULTS };
let topbarGlass = { ...TOPBAR_GLASS_DEFAULTS };
let topbarShade = { ...TOPBAR_SHADE_DEFAULTS };
let topbarMaterial = TOPBAR_MATERIAL_DEFAULT;
let topbarItemModes = { ...TOPBAR_ITEM_MODE_DEFAULTS };
let topbarItemModesFallback = { ...TOPBAR_ITEM_MODE_DEFAULTS };
/** 预览状态：normal = 滚动后（LOGO 显示），hero = 首屏（LOGO 隐藏，左侧组件贴最左） */
let topbarPreviewView = 'normal';

/** 预览用小图标 */
const TBP_ICONS = {
  forum: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.8-.9L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5Z"/></svg>',
  works: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  search: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  plus: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  theme: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z"/></svg>'
};

function previewItem(key, label, mode) {
  let inner = '';
  if (key === 'forum' || key === 'works') {
    inner = '<span class="tbp-ico">' + TBP_ICONS[key] + '</span><span class="tbp-text">' + label + '</span>';
  } else if (key === 'search') {
    if (mode === 'both') {
      inner = '<span class="tbp-search-box"><span class="tbp-text">搜索帖子、用户和作品</span>'
        + '<span class="tbp-ico">' + TBP_ICONS.search + '</span></span>';
    } else {
      inner = '<span class="tbp-ico">' + TBP_ICONS.search + '</span><span class="tbp-text">搜索</span>';
    }
  } else if (key === 'create') {
    inner = '<span class="tbp-ico">' + TBP_ICONS.plus + '</span><span class="tbp-text">创作</span>';
  }
  return '<span class="tbp-item tbp-' + key + ' is-' + mode + '">' + inner + '</span>';
}

/** 实时预览：把当前下拉框选择映射成顶栏示意，首屏视图会演示左侧组件贴最左 */
function renderTopbarPreview() {
  const box = $('topbarPreview');
  if (!box) return;
  box.classList.toggle('is-hero', topbarPreviewView === 'hero');
  document.querySelectorAll('#topbarPreviewTabs button').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === topbarPreviewView);
  });

  const zones = { left: [], center: [], right: [] };
  TOPBAR_ITEMS.forEach(({ key, label }) => {
    const zone = TOPBAR_ZONES.indexOf(topbarLayout[key]) === -1 ? 'left' : topbarLayout[key];
    zones[zone].push(previewItem(key, label, topbarItemModes[key] || 'both'));
  });

  box.innerHTML = '<div class="tbp-bar">'
    + '<span class="tbp-logo">PICKCAT</span>'
    + '<span class="tbp-zone tbp-zone-left">' + zones.left.join('') + '</span>'
    + '<span class="tbp-zone tbp-zone-center">' + zones.center.join('') + '</span>'
    + '<span class="tbp-zone tbp-zone-right">' + zones.right.join('') + '</span>'
    + '<span class="tbp-actions">'
    + '<span class="tbp-icon-btn">' + TBP_ICONS.theme + '</span>'
    + '<span class="tbp-login">登录</span>'
    + '<span class="tbp-register">注册</span>'
    + '</span>'
    + '</div>';
}

async function loadAppearance() {
  const raw = await chrome.storage.local.get([
    HARMONY_FONT_KEY, IMAGE_ZOOM_KEY, FONT_MODE_KEY, FONT_CUSTOM_KEY, HOME_HERO_KEY,
    HOME_HERO_BRAND_KEY, BADGE_MENU_KEY,
    BADGE_SOUND_KEY, TOPBAR_MODE_KEY,
    TOPBAR_ITEM_MODE_KEY, TOPBAR_LAYOUT_KEY, TOPBAR_GLASS_KEY, TOPBAR_SHADE_KEY, TOPBAR_DEFAULTS_MARKER_KEY,
    TOPBAR_BOTTOMBAR_KEY, TOPBAR_MATERIAL_KEY
  ]);

  // 旧版全局状态显式存在时才作为缺省值，否则使用新版每项默认
  const legacyExplicit = Object.prototype.hasOwnProperty.call(raw, TOPBAR_MODE_KEY);
  topbarItemModesFallback = legacyExplicit
    ? topbarModesFromLegacy(raw[TOPBAR_MODE_KEY])
    : { ...TOPBAR_ITEM_MODE_DEFAULTS };
  topbarItemModes = normalizeTopbarItemModes(raw[TOPBAR_ITEM_MODE_KEY], topbarItemModesFallback);
  syncTopbarItemModes(topbarItemModes);

  // 旧版出厂默认（创作靠右）一次性迁移到四项居中；只迁移完全等于旧默认的值
  let migratedLayout = null;
  const savedLayout = raw[TOPBAR_LAYOUT_KEY];
  if (!raw[TOPBAR_DEFAULTS_MARKER_KEY] && savedLayout && typeof savedLayout === 'object'
    && TOPBAR_ITEMS.every(({ key }) => savedLayout[key] === TOPBAR_LEGACY_DEFAULT_LAYOUT[key])) {
    migratedLayout = { ...TOPBAR_LAYOUT_DEFAULTS };
  }
  topbarLayout = migratedLayout || normalizeTopbarLayout(savedLayout);
  syncTopbarLayout(topbarLayout);
  topbarGlass = normalizeTopbarGlass(raw[TOPBAR_GLASS_KEY]);
  applyTopbarGlass();
  topbarShade = normalizeTopbarShade(raw[TOPBAR_SHADE_KEY]);
  applyTopbarShade();
  topbarMaterial = normalizeTopbarMaterial(raw[TOPBAR_MATERIAL_KEY]);
  applyTopbarMaterial();
  $('topbarPostBottombar').checked = raw[TOPBAR_BOTTOMBAR_KEY] !== false;

  if (migratedLayout || !raw[TOPBAR_DEFAULTS_MARKER_KEY]) {
    const patch = { [TOPBAR_DEFAULTS_MARKER_KEY]: true };
    if (migratedLayout) patch[TOPBAR_LAYOUT_KEY] = migratedLayout;
    try { await chrome.storage.local.set(patch); } catch (e) { /* 写入失败不影响本次显示 */ }
  }
  renderTopbarPreview();
  $('appearanceHarmonyFont').checked = raw[HARMONY_FONT_KEY] !== false && raw[HARMONY_FONT_KEY] !== '0';
  $('appearanceImageZoom').checked = raw[IMAGE_ZOOM_KEY] !== false && raw[IMAGE_ZOOM_KEY] !== '0';
  $('appearanceHomeHero').checked = raw[HOME_HERO_KEY] !== false && raw[HOME_HERO_KEY] !== '0';
  const heroBrand = normalizeHeroBrand(raw[HOME_HERO_BRAND_KEY]);
  $('heroBrandMode').value = heroBrand.mode;
  $('heroBrandText').value = heroBrand.text;
  syncHeroBrandUi();
  $('appearanceBadgeMenu').checked = raw[BADGE_MENU_KEY] === true;
  $('appearanceBadgeSound').checked = raw[BADGE_SOUND_KEY] === true;

  const spec = raw[FONT_CUSTOM_KEY];
  savedFaces = (spec && Array.isArray(spec.faces) ? spec.faces : []).map((f) => ({
    id: f.id,
    name: f.name || '未命名字体',
    size: Number(f.size) || 0,
    weight: f.weight || '400'
  }));
  const mode = raw[FONT_MODE_KEY] === 'custom' ? 'custom' : 'harmony';
  $('fontModeHarmony').checked = mode !== 'custom';
  $('fontModeCustom').checked = mode === 'custom';
  renderFontFaces();
}

$('appearanceHarmonyFont').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [HARMONY_FONT_KEY]: e.target.checked });
  syncFontUi();
  setStatus(e.target.checked ? '已启用整站字体替换' : '已恢复站点原字体', 'ok');
});

// 首屏大搜索：hero/content.js 监听存储变更后即时启停首页 Hero
$('appearanceHomeHero').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [HOME_HERO_KEY]: e.target.checked });
  setStatus(e.target.checked ? '已启用首屏大搜索' : '已关闭首屏大搜索，首页恢复原始布局', 'ok');
});

// 首屏品牌：LOGO / 自定义文本 / 系统预设文本，保存后由 hero/content.js 即时重建
$('heroBrandMode').addEventListener('change', async () => {
  syncHeroBrandUi();
  const brand = heroBrandState();
  await chrome.storage.local.set({ [HOME_HERO_BRAND_KEY]: brand });
  const label = brand.mode === 'logo' ? 'LOGO' : (brand.mode === 'preset' ? '预设文本' : '自定义文本');
  setStatus('搜索框上方内容已切换为' + label, 'ok');
});

$('heroBrandText').addEventListener('change', async () => {
  const brand = heroBrandState();
  await chrome.storage.local.set({ [HOME_HERO_BRAND_KEY]: brand });
  setStatus(brand.text ? '首屏自定义文本已保存' : '自定义文本为空，将使用预设 ' + HOME_HERO_BRAND_PRESET, 'ok');
});

// 顶栏组件：论坛 / 作品 / 搜索 / 创作分别设置显示状态与左右中位置
TOPBAR_ITEMS.forEach(({ key, posId, modeId }) => {
  $(modeId).addEventListener('change', async (e) => {
    topbarItemModes = { ...topbarItemModes, [key]: e.target.value };
    renderTopbarPreview();
    await chrome.storage.local.set({ [TOPBAR_ITEM_MODE_KEY]: topbarItemModes });
    setStatus('顶栏组件状态已更新', 'ok');
  });

  $(posId).addEventListener('change', async (e) => {
    topbarLayout = { ...topbarLayout, [key]: e.target.value };
    renderTopbarPreview();
    await chrome.storage.local.set({ [TOPBAR_LAYOUT_KEY]: topbarLayout });
    setStatus('顶栏组件位置已更新', 'ok');
  });
});

// 顶栏组件毛玻璃：拖动即时预览，短暂防抖后写入存储
let topbarGlassSaveTimer = 0;
function saveTopbarGlassSoon() {
  clearTimeout(topbarGlassSaveTimer);
  topbarGlassSaveTimer = setTimeout(async () => {
    try {
      await chrome.storage.local.set({ [TOPBAR_GLASS_KEY]: topbarGlass });
      setStatus('顶栏组件透明度与模糊度已更新', 'ok');
    } catch (e) {
      setStatus('顶栏组件效果保存失败', 'err');
    }
  }, 120);
}

$('topbarGlassOpacity').addEventListener('input', (e) => {
  topbarGlass = { ...topbarGlass, opacity: normalizeTopbarGlass({ ...topbarGlass, opacity: e.target.value }).opacity };
  applyTopbarGlass();
  saveTopbarGlassSoon();
});

$('topbarGlassBlur').addEventListener('input', (e) => {
  topbarGlass = { ...topbarGlass, blur: normalizeTopbarGlass({ ...topbarGlass, blur: e.target.value }).blur };
  applyTopbarGlass();
  saveTopbarGlassSoon();
});

// 顶栏组件上缘内阴影：拖动即时预览，短暂防抖后写入存储，站点页同步生效
let topbarShadeSaveTimer = 0;
function saveTopbarShadeSoon() {
  clearTimeout(topbarShadeSaveTimer);
  topbarShadeSaveTimer = setTimeout(async () => {
    try {
      await chrome.storage.local.set({ [TOPBAR_SHADE_KEY]: topbarShade });
      setStatus('顶栏内阴影已更新', 'ok');
    } catch (e) {
      setStatus('顶栏内阴影保存失败', 'err');
    }
  }, 120);
}

$('topbarShadeOpacity').addEventListener('input', (e) => {
  topbarShade = { ...topbarShade, opacity: normalizeTopbarShade({ ...topbarShade, opacity: e.target.value }).opacity };
  applyTopbarShade();
  saveTopbarShadeSoon();
});

$('topbarShadeBlur').addEventListener('input', (e) => {
  topbarShade = { ...topbarShade, blur: normalizeTopbarShade({ ...topbarShade, blur: e.target.value }).blur };
  applyTopbarShade();
  saveTopbarShadeSoon();
});

// 恢复默认：只重置透明度 / 模糊度 / 内阴影，不改布局与显示方式
$('topbarShadeReset').addEventListener('click', async () => {
  clearTimeout(topbarGlassSaveTimer);
  clearTimeout(topbarShadeSaveTimer);
  topbarGlass = { ...TOPBAR_GLASS_DEFAULTS };
  topbarShade = { ...TOPBAR_SHADE_DEFAULTS };
  applyTopbarGlass();
  applyTopbarShade();
  try {
    await chrome.storage.local.set({
      [TOPBAR_GLASS_KEY]: topbarGlass,
      [TOPBAR_SHADE_KEY]: topbarShade
    });
    setStatus('顶栏组件效果已恢复默认', 'ok');
  } catch (e) {
    setStatus('恢复默认失败', 'err');
  }
});

// 预览切换：滚动后 / 首屏
document.querySelectorAll('#topbarPreviewTabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    topbarPreviewView = btn.dataset.view === 'hero' ? 'hero' : 'normal';
    renderTopbarPreview();
  });
});

// 帖子底部操作栏：顶栏同款毛玻璃分组，切换后站点即时生效
$('topbarPostBottombar').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [TOPBAR_BOTTOMBAR_KEY]: e.target.checked });
  setStatus(e.target.checked ? '已启用帖子底部操作栏样式' : '已恢复帖子底部原生样式', 'ok');
});

// 组件材质卡片：点击后立即切换预览与站点顶栏
$('topbarMaterialPicker').addEventListener('click', async (e) => {
  const card = e.target.closest('.material-card');
  if (!card) return;
  const next = normalizeTopbarMaterial(card.dataset.material);
  if (next === topbarMaterial) return;
  topbarMaterial = next;
  applyTopbarMaterial();
  await chrome.storage.local.set({ [TOPBAR_MATERIAL_KEY]: topbarMaterial });
  setStatus(next === 'flat' ? '已切换为扁平材质'
    : next === 'glass-flat' ? '已切换为扁平通透材质' : '已切换为质感通透材质', 'ok');
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[HOME_HERO_KEY]) {
    const v = changes[HOME_HERO_KEY].newValue;
    $('appearanceHomeHero').checked = v !== false && v !== '0';
  }
  if (changes[HOME_HERO_BRAND_KEY]) {
    const brand = normalizeHeroBrand(changes[HOME_HERO_BRAND_KEY].newValue);
    $('heroBrandMode').value = brand.mode;
    $('heroBrandText').value = brand.text;
    syncHeroBrandUi();
  }
  if (changes[TOPBAR_MODE_KEY]) {
    // 旧版全局状态变化时，四项一起回退到该状态
    topbarItemModesFallback = topbarModesFromLegacy(changes[TOPBAR_MODE_KEY].newValue);
    topbarItemModes = normalizeTopbarItemModes(null, topbarItemModesFallback);
    syncTopbarItemModes(topbarItemModes);
    renderTopbarPreview();
  }
  if (changes[TOPBAR_ITEM_MODE_KEY]) {
    topbarItemModes = normalizeTopbarItemModes(changes[TOPBAR_ITEM_MODE_KEY].newValue, topbarItemModesFallback);
    syncTopbarItemModes(topbarItemModes);
    renderTopbarPreview();
  }
  if (changes[TOPBAR_LAYOUT_KEY]) {
    topbarLayout = normalizeTopbarLayout(changes[TOPBAR_LAYOUT_KEY].newValue);
    syncTopbarLayout(topbarLayout);
    renderTopbarPreview();
  }
  if (changes[TOPBAR_GLASS_KEY]) {
    topbarGlass = normalizeTopbarGlass(changes[TOPBAR_GLASS_KEY].newValue);
    applyTopbarGlass();
  }
  if (changes[TOPBAR_SHADE_KEY]) {
    topbarShade = normalizeTopbarShade(changes[TOPBAR_SHADE_KEY].newValue);
    applyTopbarShade();
  }
  if (changes[TOPBAR_MATERIAL_KEY]) {
    topbarMaterial = normalizeTopbarMaterial(changes[TOPBAR_MATERIAL_KEY].newValue);
    applyTopbarMaterial();
  }
});

$('fontModeHarmony').addEventListener('change', async () => {
  if (!$('fontModeHarmony').checked) return;
  await chrome.storage.local.set({ [FONT_MODE_KEY]: 'harmony' });
  syncFontUi();
  setStatus('已切换为鸿蒙字体', 'ok');
});

$('fontModeCustom').addEventListener('change', async () => {
  if (!$('fontModeCustom').checked) return;
  await chrome.storage.local.set({ [FONT_MODE_KEY]: 'custom' });
  syncFontUi();
  setStatus(savedFaces.length ? '已切换为自定义字体' : '请先选择字体文件并保存', savedFaces.length ? 'ok' : '');
});

$('pickFontFiles').addEventListener('click', () => $('fontFiles').click());

$('fontFiles').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  const skipped = [];
  files.forEach((file) => {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!FONT_EXTS.includes(ext)) { skipped.push(file.name + '（格式不支持）'); return; }
    if (file.size > FONT_MAX_BYTES) { skipped.push(file.name + '（超过 20 MB）'); return; }
    pendingFaces.push({
      id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      name: file.name,
      size: file.size,
      weight: '400',
      blob: file
    });
  });
  renderFontFaces();
  if (skipped.length) setStatus('已跳过：' + skipped.join('、'), 'err');
  else if (files.length) setStatus('已选择 ' + files.length + ' 个文件，点「保存并应用」生效', '');
});

$('applyCustomFont').addEventListener('click', async () => {
  if (!pendingFaces.length) return;
  try {
    for (const f of pendingFaces) {
      await fontPut(f.id, { blob: f.blob, name: f.name, size: f.size });
    }
    savedFaces = savedFaces.concat(pendingFaces.map(({ blob, ...meta }) => meta));
    pendingFaces = [];
    await persistCustomFont();
    renderFontFaces();
    setStatus('自定义字体已保存并应用', 'ok');
  } catch (err) {
    setStatus('保存字体失败：' + err.message, 'err');
  }
});

$('clearCustomFont').addEventListener('click', async () => {
  const ids = savedFaces.map((f) => f.id);
  savedFaces = [];
  pendingFaces = [];
  try { await fontDelete(ids); } catch (e) { /* noop */ }
  await chrome.storage.local.set({ [FONT_CUSTOM_KEY]: null, [FONT_MODE_KEY]: 'harmony' });
  $('fontModeHarmony').checked = true;
  renderFontFaces();
  setStatus('已移除自定义字体，恢复鸿蒙字体', 'ok');
});

$('appearanceImageZoom').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [IMAGE_ZOOM_KEY]: e.target.checked });
  setStatus(e.target.checked ? '已开启点击图片查看大图' : '已关闭点击图片查看大图', 'ok');
});

$('appearanceBadgeMenu').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [BADGE_MENU_KEY]: e.target.checked });
  setStatus(e.target.checked ? '头像菜单已切换为 3D 工牌' : '已恢复站点原生头像菜单', 'ok');
});

$('appearanceBadgeSound').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [BADGE_SOUND_KEY]: e.target.checked });
  setStatus(e.target.checked ? '已开启工牌甩动音效' : '已关闭工牌甩动音效', 'ok');
});

loadAppearance().catch((e) => setStatus('读取站点外观设置失败：' + e.message, 'err'));

// ============================ 关于：显示实际版本号 ============================

$('aboutVersion').textContent = 'v' + chrome.runtime.getManifest().version;

// ============================ 更新中心 ============================
// 版本号由后台从社区版本帖检测；更新内容与安装包来自 GitHub Release。
// 下载时才会申请 GitHub 域名权限（manifest 中 https://*/* 已声明为可选权限）。

const UPDATE_MSG_CHECK = 'pco-update:check';
const UPDATE_MSG_STATE = 'pco-update:state';
const UPDATE_REPO = 'GrantPome/PickScribe';
const UPDATE_RELEASE_TAG = 'https://github.com/' + UPDATE_REPO + '/releases/tag/v';
const UPDATE_PERM_SCOPE = {
  origins: ['https://api.github.com/*', 'https://github.com/*', 'https://*.githubusercontent.com/*']
};

const UPDATE_ERROR_TEXT = {
  network: '无法连接版本服务器',
  not_found: '版本帖不存在或已被删除',
  title_mismatch: '版本帖标题校验失败，已拒绝使用',
  empty_body: '版本帖正文为空',
  bad_format: '版本帖里没有找到合法版本号',
  no_background: '后台未响应，请重新加载扩展'
};

let updateLatestVersion = '';
let updateReleaseCache = { version: '', info: null };
let updateDownloading = false;
let updateNotesLoading = false;
let updateNotesVersion = '';

function updateErrorText(code) {
  if (!code) return '检查失败';
  if (UPDATE_ERROR_TEXT[code]) return UPDATE_ERROR_TEXT[code];
  const http = /^http_(\d+)$/.exec(code);
  return http ? '版本接口返回 HTTP ' + http[1] : '检查失败（' + code + '）';
}

function fmtUpdateTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
    });
  } catch (_) { return '—'; }
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
  return v + ' B';
}

function setUpdateStatus(text, kind) {
  const el = $('updateStatus');
  el.textContent = text || '';
  el.className = 'note update-status' + (kind ? ' ' + kind : '');
}

/** 给后台发消息；带超时与 lastError 处理，避免按钮卡死或未捕获异常 */
function sendUpdateMessage(msg, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'no_background', message: '后台响应超时' }), timeoutMs);
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          finish({ ok: false, error: 'no_background', message: chrome.runtime.lastError.message });
          return;
        }
        finish(res || { ok: false });
      });
    } catch (err) {
      clearTimeout(timer);
      finish({ ok: false, error: 'no_background', message: String((err && err.message) || err) });
    }
  });
}

async function readUpdateConfig() {
  try {
    const raw = await chrome.storage.local.get(UPDATE_CONFIG_KEY);
    return raw[UPDATE_CONFIG_KEY] || {};
  } catch (_) {
    return {};
  }
}

/** 根据后台状态渲染面板；只有严格高于当前版本才展示下载入口 */
function renderUpdatePanel(payload) {
  const current = payload.current || chrome.runtime.getManifest().version;
  const state = payload.state || {};
  const config = payload.config || {};

  $('updateCurrent').textContent = 'v' + current;
  $('updateAutoCheck').checked = config.autoCheck !== false;
  $('updateLatest').textContent = state.latestVersion ? 'v' + state.latestVersion : '—';
  $('updateLastCheck').textContent = fmtUpdateTime(state.lastCheck);

  const hasUpdate = !!state.latestVersion && isNewer(state.latestVersion, current);
  updateLatestVersion = hasUpdate ? state.latestVersion : '';
  $('updateDownload').hidden = !hasUpdate;
  $('updateNotesBtn').hidden = !hasUpdate;
  if (hasUpdate) {
    $('updateReleaseLink').href = UPDATE_RELEASE_TAG + encodeURIComponent(state.latestVersion);
  } else {
    // 没有新版本时收起旧的更新内容，避免残留上一次的信息
    $('updateNotesWrap').hidden = true;
    $('updateNotes').innerHTML = '';
    updateNotesVersion = '';
  }

  if (hasUpdate) {
    setUpdateStatus('发现新版本 v' + state.latestVersion + '，正在尝试加载更新内容…');
    maybeAutoLoadNotes();
  } else if (state.lastError) {
    const retry = state.nextRetryAt ? '，将于 ' + fmtUpdateTime(state.nextRetryAt) + ' 自动重试' : '';
    setUpdateStatus(updateErrorText(state.lastError) + retry, 'err');
  } else if (state.lastCheck) {
    setUpdateStatus('已是最新版本');
  } else {
    setUpdateStatus('尚未检查，点击「检查更新」');
  }
}

async function refreshUpdatePanel() {
  const res = await sendUpdateMessage({ type: UPDATE_MSG_STATE });
  if (!res.ok) {
    setUpdateStatus(updateErrorText(res.error || 'no_background'), 'err');
    return;
  }
  renderUpdatePanel(res);
}

async function checkUpdateManually() {
  const btn = $('updateCheck');
  if (btn.disabled) return;
  btn.disabled = true;
  setUpdateStatus('正在检查…');
  try {
    const res = await sendUpdateMessage({ type: UPDATE_MSG_CHECK, notify: true });
    if (!res.ok && res.error) {
      setUpdateStatus(updateErrorText(res.error), 'err');
      return;
    }
    await refreshUpdatePanel();
    if (res.ok && !res.hasUpdate) setUpdateStatus('已是最新版本');
  } finally {
    btn.disabled = false;
  }
}

/** 申请 GitHub 访问权限（必须在点击事件里直接调用，保证用户手势有效） */
function ensureUpdatePermission() {
  try {
    return chrome.permissions.request(UPDATE_PERM_SCOPE);
  } catch (_) {
    return Promise.resolve(false);
  }
}

/** 只查询是否已授权；自动加载更新内容时用，不会触发权限弹窗 */
async function hasUpdatePermission() {
  try {
    return await chrome.permissions.contains(UPDATE_PERM_SCOPE);
  } catch (_) {
    return false;
  }
}

function releasePageUrl(version) {
  return UPDATE_RELEASE_TAG + encodeURIComponent(version);
}

/** 读取 Release 信息（更新说明 + 资产列表），单个版本内缓存 */
async function fetchReleaseInfo(version) {
  if (updateReleaseCache.version === version && updateReleaseCache.info) return updateReleaseCache.info;

  const tags = ['v' + version, version];
  let notFound = false;
  for (const tag of tags) {
    const url = 'https://api.github.com/repos/' + UPDATE_REPO + '/releases/tags/' + encodeURIComponent(tag);
    const res = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store'
    });
    if (res.status === 404) { notFound = true; continue; }
    if (!res.ok) throw new Error('GitHub 接口返回 HTTP ' + res.status);
    const info = await res.json();
    updateReleaseCache = { version, info };
    return info;
  }
  throw new Error(notFound ? 'GitHub 上还没有该版本的 Release' : '读取 Release 失败');
}

function pickZipAsset(info) {
  const list = Array.isArray(info && info.assets) ? info.assets : [];
  return list.find((a) => /\.zip$/i.test(String((a && a.name) || ''))) || null;
}

function pickChecksumAsset(info) {
  const list = Array.isArray(info && info.assets) ? info.assets : [];
  return list.find((a) => /sha256/i.test(String((a && a.name) || ''))) || null;
}

function setUpdateProgress(ratio, text, kind) {
  $('updateProgressWrap').hidden = false;
  const pct = Math.max(0, Math.min(100, Math.round((Number(ratio) || 0) * 100)));
  $('updateProgressBar').style.width = pct + '%';
  $('updateProgressText').textContent = text || '';
  $('updateProgressText').className = 'note update-progress-text' + (kind ? ' ' + kind : '');
}

/** 用 Blob 链接触发保存，避免新增 downloads 权限 */
function saveZipBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'PickScribe.zip';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * 极简 Markdown 渲染，仅用于 GitHub Release 说明。
 * 安全策略：先整体做 HTML 转义，再解析有限的 Markdown 语法；
 * 链接只允许 http(s) / mailto，远程内容不会被当作 HTML 执行。
 * 支持：标题、加粗、斜体、删除线、行内代码、代码块、无序/有序列表、引用、分割线、链接。
 */
function renderReleaseNotes(markdown) {
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

  function inline(raw) {
    const codes = [];
    // 行内代码先摘出，避免内部的星号 / 下划线被当成格式
    let s = esc(raw).replace(/`([^`]+)`/g, (_, code) => {
      codes.push(code);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });

    s = s.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/gi,
      (_, text, url) => '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + text + '</a>'
    );
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => '<code>' + codes[Number(i)] + '</code>');
    return s;
  }

  const lines = String(markdown || '').split(/\r?\n/);
  const out = [];
  let list = '';        // 'ul' | 'ol'
  let para = [];
  let codeBuf = null;   // 正在收集的代码块

  const flushPara = () => {
    if (!para.length) return;
    out.push('<p>' + para.map(inline).join('<br>') + '</p>');
    para = [];
  };
  const closeList = () => {
    if (!list) return;
    out.push('</' + list + '>');
    list = '';
  };

  for (const line of lines) {
    // 代码块内原样保留，只做转义
    if (codeBuf) {
      if (/^```/.test(line)) {
        out.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>');
        codeBuf = null;
      } else {
        codeBuf.push(line);
      }
      continue;
    }

    if (/^```/.test(line)) {
      flushPara();
      closeList();
      codeBuf = [];
      continue;
    }

    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      closeList();
      const level = Math.min(6, heading[1].length + 1);   // ## → h3，### → h4
      out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
      continue;
    }

    if (/^(\*{3,}|-{3,}|_{3,})$/.test(line.trim())) {
      flushPara();
      closeList();
      out.push('<hr>');
      continue;
    }

    if (/^>\s?/.test(line)) {
      flushPara();
      closeList();
      out.push('<blockquote>' + inline(line.replace(/^>\s?/, '')) + '</blockquote>');
      continue;
    }

    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const want = ul ? 'ul' : 'ol';
      if (list !== want) {
        closeList();
        out.push('<' + want + '>');
        list = want;
      }
      out.push('<li>' + inline((ul || ol)[1]) + '</li>');
      continue;
    }

    closeList();
    para.push(line);
  }

  if (codeBuf) out.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>');
  flushPara();
  closeList();
  return out.join('\n');
}

/**
 * 加载 Release 更新内容。
 * @param {boolean} interactive 用户点击时为 true：允许弹权限请求；
 *                              自动加载为 false：只在已授权时静默读取。
 */
async function loadUpdateNotes(interactive) {
  const version = updateLatestVersion;
  if (!version || updateNotesLoading) return;
  // 自动加载不重复请求；手动点击允许重新渲染并刷新状态
  if (!interactive && updateNotesVersion === version && !$('updateNotesWrap').hidden) return;

  if (interactive) {
    if (!(await ensureUpdatePermission())) {
      setUpdateStatus('未授权访问 GitHub，已在浏览器中打开 Release 页面', 'err');
      window.open(releasePageUrl(version), '_blank', 'noopener');
      return;
    }
  } else if (!(await hasUpdatePermission())) {
    // 未授权时保持静默，等用户点「查看更新内容」再申请
    setUpdateStatus('发现新版本 v' + version + '，可查看更新内容或直接下载');
    return;
  }

  updateNotesLoading = true;
  const btn = $('updateNotesBtn');
  if (interactive) {
    btn.disabled = true;
    setUpdateStatus('正在读取更新内容…');
  }

  try {
    const info = await fetchReleaseInfo(version);
    if (version !== updateLatestVersion) return;   // 期间发现了别的版本，丢弃本次结果
    const body = String(info.body || '').trim() || '该版本未填写更新说明。';
    const cut = body.length > 12000 ? body.slice(0, 12000) + '\n\n…' : body;
    $('updateNotes').innerHTML = renderReleaseNotes(cut);
    $('updateReleaseLink').href = info.html_url || releasePageUrl(version);
    $('updateNotesWrap').hidden = false;
    updateNotesVersion = version;
    setUpdateStatus('发现新版本 v' + version + '，更新内容已加载');
  } catch (err) {
    // 自动加载失败不刷错误，用户仍可点按钮重试；手动加载才提示
    if (interactive) {
      setUpdateStatus('读取更新内容失败：' + String((err && err.message) || err), 'err');
    } else {
      setUpdateStatus('发现新版本 v' + version + '，可查看更新内容或直接下载');
    }
  } finally {
    updateNotesLoading = false;
    if (interactive) btn.disabled = false;
  }
}

/** 发现新版本时自动尝试加载更新内容（已授权才发请求） */
function maybeAutoLoadNotes() {
  if (!updateLatestVersion || updateNotesLoading) return;
  if (updateNotesVersion === updateLatestVersion && !$('updateNotesWrap').hidden) return;
  loadUpdateNotes(false).catch(() => {});
}

async function downloadUpdate() {
  if (!updateLatestVersion || updateDownloading) return;
  const version = updateLatestVersion;
  const btn = $('updateDownload');
  updateDownloading = true;
  btn.disabled = true;
  setUpdateStatus('正在准备下载 v' + version + '…');
  try {
    if (!(await ensureUpdatePermission())) {
      throw new Error('未授权访问 GitHub，无法下载');
    }

    const info = await fetchReleaseInfo(version);
    const asset = pickZipAsset(info);
    if (!asset) throw new Error('该 Release 没有 zip 安装包，请到 GitHub 手动下载');

    // 若 Release 附带 sha256 文件则下载后比对（发布流水线会生成）
    let expectedHash = '';
    const checksumAsset = pickChecksumAsset(info);
    if (checksumAsset && checksumAsset.browser_download_url) {
      try {
        const text = await (await fetch(checksumAsset.browser_download_url, { cache: 'no-store' })).text();
        const m = /[a-f0-9]{64}/i.exec(text);
        expectedHash = m ? m[0].toLowerCase() : '';
      } catch (_) { /* 校验文件读取失败时不阻断下载 */ }
    }

    setUpdateProgress(0, '开始下载…');
    const res = await fetch(asset.browser_download_url, { cache: 'no-store' });
    if (!res.ok) throw new Error('下载失败（HTTP ' + res.status + '）');

    const total = Number(res.headers.get('content-length')) || Number(asset.size) || 0;
    const chunks = [];
    let received = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      setUpdateProgress(
        total ? received / total : 0,
        total ? fmtBytes(received) + ' / ' + fmtBytes(total) : fmtBytes(received)
      );
    }
    const blob = new Blob(chunks, { type: 'application/zip' });

    // 基础校验：zip 本地文件头固定为 PK\x03\x04
    const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
    if (!isZip) throw new Error('下载内容不是有效的 zip 文件');

    if (expectedHash) {
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      if (hash !== expectedHash) throw new Error('安装包校验失败（SHA-256 不一致）');
      setUpdateProgress(1, '校验通过，正在保存…', 'ok');
    } else {
      setUpdateProgress(1, '已完成基础校验，正在保存…（该版本未提供 SHA-256）', 'ok');
    }

    saveZipBlob(blob, asset.name || ('PickScribe-' + version + '.zip'));
    $('updateGuide').hidden = false;
    $('updateReleaseLink').href = info.html_url || releasePageUrl(version);
    setUpdateStatus('v' + version + ' 已下载，请按下方步骤覆盖安装后重载', 'ok');
  } catch (err) {
    const msg = String((err && err.message) || err);
    setUpdateProgress(0, msg, 'err');
    setUpdateStatus('下载失败：' + msg, 'err');
  } finally {
    updateDownloading = false;
    btn.disabled = false;
  }
}

$('updateCheck').addEventListener('click', checkUpdateManually);
$('updateNotesBtn').addEventListener('click', () => loadUpdateNotes(true));
$('updateDownload').addEventListener('click', downloadUpdate);

$('updateAutoCheck').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  const cfg = await readUpdateConfig();
  await chrome.storage.local.set({
    [UPDATE_CONFIG_KEY]: Object.assign({}, cfg, { autoCheck: enabled })
  });
  setStatus(enabled ? '已开启自动检查更新' : '已关闭自动检查更新', 'ok');
});

$('updateOpenExtensions').addEventListener('click', () => {
  try {
    chrome.tabs.create({ url: 'chrome://extensions/' }, () => {
      if (chrome.runtime.lastError) {
        setUpdateStatus('无法自动打开，请手动在地址栏访问 chrome://extensions', 'err');
      }
    });
  } catch (_) {
    setUpdateStatus('无法自动打开，请手动在地址栏访问 chrome://extensions', 'err');
  }
});

$('updateReload').addEventListener('click', () => {
  setUpdateStatus('正在重载扩展…');
  setTimeout(() => {
    try { chrome.runtime.reload(); } catch (_) { /* 重载失败时保持页面 */ }
  }, 200);
});

// 首次渲染（后台状态可能在 SW 冷启动时稍有延迟，失败会在面板上提示）
refreshUpdatePanel().catch(() => {});

// ============================ 设置备份（全部设置项） ============================

/** 备份文件名：本地时间，方便区分多次导出 */
function backupFileName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return 'pickscribe-settings-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate())
    + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
}

$('backupExport').addEventListener('click', async () => {
  try {
    const data = await buildSettingsBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = backupFileName();
    a.click();
    URL.revokeObjectURL(url);
    setStatus('已导出全部设置', 'ok');
  } catch (e) {
    setStatus('导出备份失败：' + (e && e.message ? e.message : e), 'err');
  }
});

$('backupImport').addEventListener('click', () => $('backupFile').click());

$('backupFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    // 先校验文件再确认，避免用户对着坏文件点「确定」后才发现恢复不了
    const settings = parseSettingsBackup(await file.text());
    if (!confirm('恢复将覆盖当前所有设置，确定继续吗？')) return;
    const n = await applySettingsBackup(settings);
    setStatus('已恢复 ' + n + ' 项设置，正在刷新界面…', 'ok');
    setTimeout(() => location.reload(), 600);
  } catch (err) {
    setStatus('恢复失败：' + (err && err.message ? err.message : err), 'err');
  }
});

// ============================ 从 MAX 迁移 ============================

/** 当前解析出的迁移方案：null 表示还没有可预览的内容 */
let migratePlan = null;

function clearMigrate() {
  migratePlan = null;
  $('migrateGroups').innerHTML = '';
  $('migratePreview').hidden = true;
  $('migrateSource').textContent = '';
  $('migrateSkipped').textContent = '';
  $('migratePasteWrap').hidden = true;
  $('migratePasteText').value = '';
  $('migrateApply').disabled = false;
}

function fmtMigrateTime(iso) {
  const n = Date.parse(String(iso || ''));
  return Number.isFinite(n) ? new Date(n).toLocaleString('zh-CN') : '';
}

function renderMigratePlan(plan) {
  migratePlan = plan;

  $('migrateCount').textContent = String(plan.groups.reduce((acc, g) => acc + g.keys.length, 0));

  const meta = ['来源：' + plan.source];
  const when = fmtMigrateTime(plan.exportedAt);
  if (when) meta.push('导出于 ' + when);
  $('migrateSource').textContent = meta.join(' · ');

  const wrap = $('migrateGroups');
  wrap.innerHTML = '';
  plan.groups.forEach((group) => {
    const label = document.createElement('label');
    label.className = 'field switch-row migrate-group';

    const text = document.createElement('span');
    text.textContent = group.label;
    const note = document.createElement('em');
    note.textContent = group.note + ' · ' + group.keys.length + ' 项';
    text.appendChild(note);

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.value = group.id;
    box.setAttribute('aria-label', group.label);

    label.appendChild(text);
    label.appendChild(box);
    wrap.appendChild(label);
  });

  const skipped = plan.skipped.length
    ? '已跳过 ' + plan.skipped.length + ' 类 MAX 专属设置：' + plan.skipped.join('、') + '（PickScribe 没有对应功能）'
    : '';
  $('migrateSkipped').textContent = [skipped].concat(plan.warnings).filter(Boolean).join('；');

  $('migratePasteWrap').hidden = true;
  $('migratePreview').hidden = false;
  $('migrateApply').disabled = false;
}

$('migrateScript').textContent = MAX_EXPORT_SCRIPT;

$('migratePick').addEventListener('click', () => $('migrateFile').click());

$('migratePasteToggle').addEventListener('click', () => {
  const wrap = $('migratePasteWrap');
  wrap.hidden = !wrap.hidden;
  if (!wrap.hidden) $('migratePasteText').focus();
});

$('migrateCopyScript').addEventListener('click', (e) => copyApiText(MAX_EXPORT_SCRIPT, e.currentTarget));

$('migrateFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    renderMigratePlan(parseMaxExport(await file.text()));
    setStatus('已解析导出内容，请确认要迁移的类别', 'ok');
  } catch (err) {
    clearMigrate();
    setStatus('解析失败：' + (err && err.message ? err.message : err), 'err');
  }
});

$('migratePasteParse').addEventListener('click', () => {
  try {
    renderMigratePlan(parseMaxExport($('migratePasteText').value));
    setStatus('已解析导出内容，请确认要迁移的类别', 'ok');
  } catch (err) {
    setStatus('解析失败：' + (err && err.message ? err.message : err), 'err');
  }
});

$('migratePasteCancel').addEventListener('click', () => {
  $('migratePasteWrap').hidden = true;
  $('migratePasteText').value = '';
});

$('migrateCancel').addEventListener('click', () => {
  clearMigrate();
  setStatus('已取消迁移', '');
});

$('migrateApply').addEventListener('click', async () => {
  if (!migratePlan) return;
  const ids = Array.from($('migrateGroups').querySelectorAll('input[type="checkbox"]'))
    .filter((box) => box.checked)
    .map((box) => box.value);
  if (!ids.length) {
    setStatus('请至少勾选一类要迁移的设置', 'err');
    return;
  }
  const btn = $('migrateApply');
  btn.disabled = true;
  try {
    const n = await applyMaxMigration(migratePlan.settings, ids);
    setStatus('已从 MAX 迁移 ' + n + ' 项设置，正在刷新界面…', 'ok');
    setTimeout(() => location.reload(), 700);
  } catch (err) {
    btn.disabled = false;
    setStatus('迁移失败：' + (err && err.message ? err.message : err), 'err');
  }
});

// ============================ PICKCAT Plus 联动 ============================

/** 默认开启：读不到设置时按允许处理，与 content.js 的判定保持一致 */
(async () => {
  const raw = await chrome.storage.local.get([PLUS_LINK_KEY]);
  $('plusLinkEnabled').checked = raw[PLUS_LINK_KEY] !== false;
})().catch((e) => setStatus('读取联动设置失败：' + e.message, 'err'));

$('plusLinkEnabled').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [PLUS_LINK_KEY]: e.target.checked });
  setStatus(e.target.checked ? '已允许 PICKCAT Plus 唤起写作助手' : '已禁止 PICKCAT Plus 唤起写作助手', 'ok');
});

// ============================ 开放接口 v1.0 ============================

const API_PERMS_KEY = 'pcr_api_perms';
const API_PERMS_DEFAULT = { readPost: true, readEditor: true, writeEditor: false, aiQuota: false };
const API_PERM_INPUTS = {
  apiReadPost: 'readPost',
  apiReadEditor: 'readEditor',
  apiWriteEditor: 'writeEditor',
  apiAiQuota: 'aiQuota'
};
const API_SITE_PATTERNS = ['https://pickcat.dao3.fun/*', 'https://cdsq.dao3.fun/*'];

// 控制台自检命令：发 ping / state，打印能力与四项权限，并暴露 pcrTest 供手动调用动作
const API_SELFTEST_COMMAND = `(() => {
  const S = 'pickcat-client', V = 1, H = location.origin;
  const send = (action, payload = {}, wait) => new Promise((resolve, reject) => {
    const id = 'st-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const timer = setTimeout(() => reject(new Error(action + ' 超时')), wait || 3000);
    const onMsg = (e) => {
      if (e.origin !== H || e.source !== window) return;
      const d = e.data;
      if (!d || d.source !== 'pickscribe' || !d.payload || d.payload.replyTo !== id) return;
      clearTimeout(timer);
      window.removeEventListener('message', onMsg);
      resolve(d.payload);
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ source: S, v: V, id, action, payload, ts: Date.now() }, H);
  });
  // 数据动作首次调用要先等用户确认，超时放宽到 65 秒
  window.pcrTest = {
    ping: () => send('ping'),
    state: () => send('state'),
    aiOpen: (prompt) => send('ai.open', { mode: 'writer', prompt: prompt || '' }),
    postOpen: (postId) => send('post.open', { postId }),
    readPost: (postId, fields) => send('post.context',
      Object.assign({}, postId ? { postId: postId } : {}, Array.isArray(fields) ? { fields: fields } : {}), 65000),
    readEditor: (format) => send('editor.read', { format: format === 'text' ? 'text' : 'markdown' }, 65000)
  };
  console.log('%cPickScribe 开放接口自检', 'font-weight:bold;color:#fa322d');
  Promise.all([pcrTest.ping(), pcrTest.state()]).then(([ping, state]) => {
    console.log('版本', ping.data.version, '协议', ping.data.protocol);
    console.log('页面', state.data.page);
    console.log('可用动作', (ping.data.actions || []).join(', ') || '无');
    console.table(ping.data.perms);
    const enabled = Object.keys(ping.data.perms || {}).filter((k) => ping.data.perms[k]);
    console.log('已开启能力', enabled.join(', ') || '无');
    console.log('手动测试：编辑页 await pcrTest.aiOpen("整理成大纲")；信息流页 await pcrTest.postOpen("帖子ID")');
    console.log('数据读取：await pcrTest.readPost() / await pcrTest.readEditor()（首次会弹确认窗）');
  }).catch((e) => console.error('自检失败：', e));
})();`;

function readApiPermInputs() {
  const out = {};
  Object.keys(API_PERM_INPUTS).forEach((id) => {
    const el = $(id);
    out[API_PERM_INPUTS[id]] = !!(el && el.checked);
  });
  return out;
}

function writeApiPermInputs(perms) {
  const p = Object.assign({}, API_PERMS_DEFAULT, perms || {});
  Object.keys(API_PERM_INPUTS).forEach((id) => {
    const el = $(id);
    if (el) el.checked = !!p[API_PERM_INPUTS[id]];
  });
}

async function loadApiPerms() {
  try {
    const raw = await chrome.storage.local.get({ [API_PERMS_KEY]: API_PERMS_DEFAULT });
    writeApiPermInputs(raw[API_PERMS_KEY]);
  } catch (e) {
    writeApiPermInputs(API_PERMS_DEFAULT);
  }
}

function setApiField(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function refreshApiStatus() {
  setApiField('apiStatusScript', '检测中…');
  setApiField('apiStatusPage', '—');
  setApiField('apiStatusActions', '—');
  setApiField('apiStatusPerms', '—');
  setApiField('apiStatusHint', '正在查找 Pickcat 站点页面…');

  try {
    chrome.tabs.query({ url: API_SITE_PATTERNS }, (tabs) => {
      if (chrome.runtime.lastError) {
        setApiField('apiStatusScript', '无法查询标签页');
        setApiField('apiStatusHint', chrome.runtime.lastError.message || '');
        return;
      }
      const list = tabs || [];
      const tab = list.filter((t) => t.active)[0]
        || list.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      if (!tab) {
        setApiField('apiStatusScript', '未打开站点页面');
        setApiField('apiStatusHint', '请先在 Pickcat 站点打开任意页面，再回来刷新。');
        return;
      }

      chrome.tabs.sendMessage(tab.id, { __pcr_api_status: true }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          setApiField('apiStatusScript', '内容脚本未就绪');
          setApiField('apiStatusHint', '刷新站点页面后再试：' + (chrome.runtime.lastError ? chrome.runtime.lastError.message : '无响应'));
          return;
        }
        const page = res.page || {};
        const perms = res.perms || {};
        setApiField('apiStatusScript', '已就绪');
        setApiField('apiStatusPage', (page.type || '—') + (page.postId ? ' · ' + page.postId : ''));
        setApiField('apiStatusProtocol', 'v' + ((res.protocol && res.protocol.v) || 1));
        setApiField('apiStatusActions', (res.actions || []).join(' / ') || '—');
        setApiField('apiStatusPerms', [
          perms.readPost ? '读正文 ✓' : '读正文 ✕',
          perms.readEditor ? '读编辑器 ✓' : '读编辑器 ✕',
          perms.writeEditor ? '写编辑器 ✓' : '写编辑器 ✕',
          perms.aiQuota ? 'AI 额度 ✓' : 'AI 额度 ✕'
        ].join(' · '));
        setApiField('apiStatusHint', '页面：' + (page.href || tab.url || '—'));
      });
    });
  } catch (e) {
    setApiField('apiStatusScript', '检测失败');
    setApiField('apiStatusHint', e.message || String(e));
  }
}

async function copyApiText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = old; }, 1200);
  } catch (e) {
    setStatus('复制失败，请手动选择文本', 'err');
  }
}

const API_EXT_ID = (() => {
  try { return chrome.runtime.id; } catch (e) { return ''; }
})();

// ---------------------------- 已授权扩展 ----------------------------

const API_GRANTS_KEY = 'pcr_api_grants';
const API_GRANT_PERM_LABELS = {
  readPost: '读取帖子正文',
  readEditor: '读取编辑器内容',
  writeEditor: '写入编辑器',
  aiQuota: '消耗 AI 额度'
};

function fmtGrantTime(ts) {
  const n = Number(ts);
  return n ? new Date(n).toLocaleString('zh-CN') : '—';
}

function emptyGrants() {
  return { v: 1, clients: {} };
}

function normalizeGrants(raw) {
  if (!raw || typeof raw !== 'object' || !raw.clients || typeof raw.clients !== 'object') {
    return emptyGrants();
  }
  return raw;
}

function grantClientName(key, rec) {
  const id = rec && rec.identity && typeof rec.identity.extensionId === 'string' ? rec.identity.extensionId : '';
  const name = rec && rec.identity && typeof rec.identity.name === 'string' ? rec.identity.name : '';
  return { id, name: name || id || key };
}

function buildGrantCard(clientKey, rec) {
  const card = document.createElement('div');
  card.className = 'api-grant';

  const head = document.createElement('div');
  head.className = 'api-grant-head';

  const info = document.createElement('div');
  info.className = 'api-grant-info';
  const who = grantClientName(clientKey, rec);
  const nameEl = document.createElement('strong');
  nameEl.textContent = who.name;
  info.appendChild(nameEl);
  const idEl = document.createElement('span');
  idEl.className = 'api-grant-id';
  idEl.textContent = who.id ? 'ID: ' + who.id : 'ID: 未提供';
  info.appendChild(idEl);
  head.appendChild(info);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn danger sm';
  delBtn.textContent = '删除记录';
  delBtn.addEventListener('click', () => {
    mutateGrants((g) => {
      delete g.clients[clientKey];
    });
  });
  head.appendChild(delBtn);
  card.appendChild(head);

  const meta = document.createElement('p');
  meta.className = 'api-grant-meta';
  const mode = rec && rec.identity && rec.identity.mode === 'l1' ? 'L1 自述身份' : '未校验身份';
  meta.textContent = mode + ' · 首次 ' + fmtGrantTime(rec && rec.firstSeenAt)
    + ' · 最近 ' + fmtGrantTime(rec && rec.lastSeenAt);
  card.appendChild(meta);

  const permKeys = rec && rec.perms && typeof rec.perms === 'object' ? Object.keys(rec.perms) : [];
  if (!permKeys.length) {
    const empty = document.createElement('p');
    empty.className = 'note';
    empty.textContent = '没有权限记录。';
    card.appendChild(empty);
    return card;
  }

  const list = document.createElement('ul');
  list.className = 'api-perm-list';
  permKeys.sort().forEach((perm) => {
    const st = rec.perms[perm] || {};
    const granted = st.state === 'granted';
    const li = document.createElement('li');
    li.className = 'api-perm-row';

    const infoEl = document.createElement('div');
    infoEl.className = 'api-perm-info';
    const label = document.createElement('strong');
    label.textContent = API_GRANT_PERM_LABELS[perm] || perm;
    infoEl.appendChild(label);
    const state = document.createElement('span');
    state.className = 'api-perm-state ' + (granted ? 'is-granted' : 'is-denied');
    state.textContent = (granted ? '已允许' : '已拒绝') + ' · ' + fmtGrantTime(st.at);
    infoEl.appendChild(state);
    li.appendChild(infoEl);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn sm';
    btn.textContent = granted ? '撤销' : '恢复询问';
    btn.addEventListener('click', () => {
      mutateGrants((g) => {
        const target = g.clients && g.clients[clientKey];
        if (!target || !target.perms) return;
        delete target.perms[perm];
        if (!Object.keys(target.perms).length) delete g.clients[clientKey];
      });
    });
    li.appendChild(btn);
    list.appendChild(li);
  });
  card.appendChild(list);
  return card;
}

function renderApiGrants(raw) {
  const box = $('apiGrants');
  if (!box) return;
  const grants = normalizeGrants(raw);
  box.textContent = '';
  const entries = Object.keys(grants.clients).map((key) => ({
    key,
    rec: grants.clients[key]
  })).filter((it) => it.rec && typeof it.rec === 'object');
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'api-grants-empty';
    empty.textContent = '还没有第三方扩展请求过数据权限。';
    box.appendChild(empty);
    return;
  }
  entries.sort((a, b) => (b.rec.lastSeenAt || 0) - (a.rec.lastSeenAt || 0));
  entries.forEach((it) => box.appendChild(buildGrantCard(it.key, it.rec)));
}

function loadApiGrants() {
  try {
    chrome.storage.local.get({ [API_GRANTS_KEY]: emptyGrants() }, (raw) => {
      if (chrome.runtime.lastError) {
        renderApiGrants(emptyGrants());
        return;
      }
      renderApiGrants(raw && raw[API_GRANTS_KEY]);
    });
  } catch (e) {
    renderApiGrants(emptyGrants());
  }
}

function mutateGrants(mutator) {
  try {
    chrome.storage.local.get({ [API_GRANTS_KEY]: emptyGrants() }, (raw) => {
      const grants = normalizeGrants(raw && raw[API_GRANTS_KEY]);
      mutator(grants);
      grants.updatedAt = Date.now();
      chrome.storage.local.set({ [API_GRANTS_KEY]: grants }, () => {
        if (chrome.runtime.lastError) {
          setStatus('更新授权记录失败：' + chrome.runtime.lastError.message, 'err');
          return;
        }
        renderApiGrants(grants);
        setStatus('已更新授权记录', 'ok');
      });
    });
  } catch (e) {
    setStatus('更新授权记录失败：' + e.message, 'err');
  }
}

// 单行开关用复选框实现，补上 switch 语义；多选组仍是普通复选框
document.querySelectorAll('.switch-row > input[type="checkbox"]').forEach((el) => {
  el.setAttribute('role', 'switch');
});

loadApiGrants();

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[API_GRANTS_KEY]) {
      renderApiGrants(changes[API_GRANTS_KEY].newValue);
    }
  });
} catch (e) { /* 非扩展环境忽略 */ }

loadApiPerms();
Object.keys(API_PERM_INPUTS).forEach((id) => {
  const el = $(id);
  if (!el) return;
  el.addEventListener('change', async () => {
    try {
      await chrome.storage.local.set({ [API_PERMS_KEY]: readApiPermInputs() });
      setStatus('已保存开放接口权限', 'ok');
      refreshApiStatus();
    } catch (e) {
      setStatus('保存开放接口权限失败：' + e.message, 'err');
    }
  });
});

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[API_PERMS_KEY]) {
      writeApiPermInputs(changes[API_PERMS_KEY].newValue);
    }
  });
} catch (e) { /* 非扩展环境忽略 */ }

setApiField('apiStatusId', API_EXT_ID || '—');
$('apiSnippet').textContent = API_SELFTEST_COMMAND;
$('apiRefresh').addEventListener('click', refreshApiStatus);
$('apiCopyId').addEventListener('click', () => {
  if (API_EXT_ID) copyApiText(API_EXT_ID, $('apiCopyId'));
});
$('apiCopyTest').addEventListener('click', () => copyApiText(API_SELFTEST_COMMAND, $('apiCopyTest')));

// 打开设置页时自动探测一次；站点标签页可能在另一个窗口，按最近访问排序兜底
refreshApiStatus();

// ============================ 分区路由：单页模式与「单页路由」开关 ============================
// 开启时一次只显示一个设置分区，入口收敛到左侧导航；
// 关闭时恢复旧版布局：所有分区纵向铺开，导航按滚动位置高亮。

(function sectionRouter() {
  const cards = Array.from(document.querySelectorAll('.main .card'));
  if (!cards.length) return;

  const links = Array.from(document.querySelectorAll('.nav-item'));
  const DEFAULT_ID = 'sec-overview';
  const ALIAS = { update: 'sec-update' };   // 兼容旧通知里的 #update
  const PAGED_KEY = 'pco_settings_paged';
  const SPY_LINE = 90;                      // 分区标题越过这条线即视为当前分区
  const pagedToggle = $('settingsPaged');

  let pagedOn = true;   // 先按开启渲染，读到存储后再校正
  let activeId = '';
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let enterTimer = 0;
  let leaveTimer = 0;

  function clearCardAnim(card) {
    card.classList.remove('is-entering', 'is-leaving');
  }

  function idOf(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    const id = ALIAS[raw] || raw;
    return cards.some((c) => c.id === id) ? id : DEFAULT_ID;
  }

  function setActiveNav(id) {
    links.forEach((a) => {
      const on = a.getAttribute('href') === '#' + id;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
  }

  /**
   * 切换分区。
   * scroll：切换后回到顶部；hash：同步地址栏（搜索跳转时也复用）；
   * animate：旧页缩小淡出，新页自下而上滑入。
   */
  function show(id, opts) {
    const options = Object.assign({ scroll: true, hash: true, animate: true }, opts || {});
    const target = cards.find((c) => c.id === id);
    if (!target) return;

    const prev = cards.find((c) => c.classList.contains('is-active'));
    activeId = id;

    if (options.animate && pagedOn && !reduceMotion && prev && prev !== target) {
      // 旧页脱离文档流缩小淡出，新页留在正常流里从下方滑入，两者同时进行
      clearTimeout(enterTimer);
      clearTimeout(leaveTimer);
      cards.forEach(clearCardAnim);
      prev.classList.add('is-leaving');
      prev.classList.remove('is-active');
      target.classList.add('is-active', 'is-entering');
      leaveTimer = setTimeout(() => prev.classList.remove('is-leaving'), 240);
      enterTimer = setTimeout(() => target.classList.remove('is-entering'), 480);
    } else {
      cards.forEach((c) => {
        c.classList.toggle('is-active', c === target);
        clearCardAnim(c);
      });
    }

    setActiveNav(id);

    if (options.hash && location.hash !== '#' + id) {
      history.pushState(null, '', '#' + id);
    }
    // 分区切换时直接回到顶部，避免被 CSS 的 smooth 滚动拖成长动画
    if (options.scroll) window.scrollTo({ top: 0, behavior: 'instant' });
  }

  /** 关闭单页后的旧版高亮：按滚动位置判断当前分区 */
  function updateSpy() {
    if (pagedOn) return;
    const items = links
      .map((a) => ({ a, sec: document.querySelector(a.getAttribute('href')) }))
      .filter((it) => it.sec);
    if (!items.length) return;

    let cur = items[0];
    items.forEach((it) => { if (it.sec.getBoundingClientRect().top <= SPY_LINE) cur = it; });

    // 末尾分区较短时滚到底也越不过判定线，直接高亮最后一项
    const doc = document.documentElement;
    const scrollable = doc.scrollHeight - window.innerHeight > 120;
    const atBottom = window.innerHeight + window.scrollY >= doc.scrollHeight - 2;
    if (scrollable && atBottom) cur = items[items.length - 1];

    setActiveNav(cur.sec.id);
  }

  /** 应用「单页路由」开关：开启只显示当前分区，关闭恢复滚动布局 */
  function applyMode(on) {
    pagedOn = !!on;
    if (pagedToggle) pagedToggle.checked = pagedOn;
    document.documentElement.classList.toggle('is-paged', pagedOn);
    // 供 theme-init.js 下次打开时同步首屏，避免布局闪一下
    try { window.localStorage.setItem(PAGED_KEY, pagedOn ? '1' : '0'); } catch (_) { /* 忽略 */ }

    if (pagedOn) {
      show(idOf(location.hash), { hash: false });
      if (location.hash && idOf(location.hash) === 'sec-update') {
        requestAnimationFrame(() => {
          const el = $('update');
          if (el) el.scrollIntoView({ block: 'start' });
        });
      }
      return;
    }

    // 旧版布局：移除单页状态，让所有分区重新铺开
    clearTimeout(enterTimer);
    clearTimeout(leaveTimer);
    cards.forEach((c) => {
      c.classList.remove('is-active');
      clearCardAnim(c);
    });
    requestAnimationFrame(() => {
      const target = location.hash ? document.querySelector(location.hash) : null;
      if (target) target.scrollIntoView({ block: 'start' });
      else window.scrollTo({ top: 0, behavior: 'instant' });
      updateSpy();
    });
  }

  // 供设置搜索等其它脚本跳转使用；关闭单页时保持普通滚动定位
  window.pcNavigateSection = (id, opts) => {
    if (pagedOn) show(id, opts);
  };

  // 侧栏导航与正文内的 #sec-* 链接：单页模式走路由，关闭时保留原生锚点跳转
  document.addEventListener('click', (e) => {
    if (!pagedOn) return;
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    const raw = a.getAttribute('href').replace(/^#/, '');
    const id = ALIAS[raw] || raw;
    if (!cards.some((c) => c.id === id)) return;
    e.preventDefault();
    if (id === activeId) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    show(id, { hash: true });
  });

  // 浏览器前进 / 后退、直接改 hash
  const syncFromHash = () => {
    if (!pagedOn) { updateSpy(); return; }
    show(idOf(location.hash), { hash: false });
  };
  window.addEventListener('popstate', syncFromHash);
  window.addEventListener('hashchange', syncFromHash);
  window.addEventListener('scroll', updateSpy, { passive: true });
  window.addEventListener('resize', updateSpy);

  // 首次进入：按 hash 打开对应分区，没有 hash 时打开总览
  show(idOf(location.hash), { hash: false, scroll: false });
  updateSpy();

  // 读取开关状态（默认开启）
  try {
    chrome.storage.local.get(PAGED_KEY).then((raw) => {
      applyMode(raw && raw[PAGED_KEY] !== false);
    }).catch(() => applyMode(true));
  } catch (_) {
    applyMode(true);
  }

  if (pagedToggle) {
    pagedToggle.addEventListener('change', () => {
      applyMode(pagedToggle.checked);
      try { chrome.storage.local.set({ [PAGED_KEY]: pagedToggle.checked }); } catch (_) { /* 忽略 */ }
    });
  }
})();

// ============================ 顶栏设置搜索 ============================

(function settingsSearch() {
  const input = $('settingsSearch');
  const clearBtn = $('settingsSearchClear');
  const panel = $('settingsSearchResults');
  if (!input || !panel) return;

  // 索引正文中的设置项，附带所属分区与分组，便于结果定位
  const entries = [];
  document.querySelectorAll('.main .card').forEach((sec) => {
    const h2 = sec.querySelector('.card-head h2');
    const secTitle = h2 ? h2.textContent.trim() : '';
    let sub = '';

    sec.querySelectorAll('h3.sub-head, label.field, .row').forEach((el) => {
      if (el.matches('h3.sub-head')) { sub = el.textContent.trim(); return; }

      let title = '';
      if (el.matches('label.field')) {
        const span = el.querySelector(':scope > span');
        title = (span ? span.textContent : el.textContent).trim();
      } else {
        const rowLabel = el.querySelector('.row-label');
        if (!rowLabel) return;
        title = rowLabel.textContent.trim();
      }
      if (!title) return;

      entries.push({
        el,
        label: title,
        meta: [secTitle, sub].filter(Boolean).join(' · '),
        text: (title + ' ' + secTitle + ' ' + sub).toLowerCase()
      });
    });
  });

  let results = [];

  function closePanel() {
    panel.hidden = true;
    panel.innerHTML = '';
  }

  function jump(entry) {
    closePanel();
    // 结果可能位于未显示的分区：先切到该分区，再定位到设置项
    const card = entry.el.closest('.card');
    if (card && card.id && window.pcNavigateSection) {
      window.pcNavigateSection(card.id, { scroll: false });
    }
    requestAnimationFrame(() => {
      entry.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      entry.el.classList.remove('search-hit');
      void entry.el.offsetWidth;  // 强制重排，重复定位时也能重放高亮
      entry.el.classList.add('search-hit');
      setTimeout(() => entry.el.classList.remove('search-hit'), 1900);
    });
  }

  function clear() {
    input.value = '';
    render('');
    input.focus();
  }

  function render(raw) {
    const q = raw.trim().toLowerCase();
    results = [];
    panel.innerHTML = '';
    clearBtn.hidden = !q;
    if (!q) { panel.hidden = true; return; }

    const words = q.split(/\s+/).filter(Boolean);
    results = entries.filter((e) => words.every((w) => e.text.includes(w))).slice(0, 20);

    if (!results.length) {
      const empty = document.createElement('p');
      empty.className = 'topbar-search-empty';
      empty.textContent = '没有找到相关设置';
      panel.appendChild(empty);
    } else {
      results.forEach((entry) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'topbar-search-result';
        btn.setAttribute('role', 'option');

        const title = document.createElement('span');
        title.className = 'topbar-search-result-title';
        title.textContent = entry.label;
        btn.appendChild(title);

        if (entry.meta) {
          const meta = document.createElement('span');
          meta.className = 'topbar-search-result-meta';
          meta.textContent = entry.meta;
          btn.appendChild(meta);
        }

        btn.addEventListener('click', () => jump(entry));
        panel.appendChild(btn);
      });
    }
    panel.hidden = false;
  }

  input.addEventListener('input', () => render(input.value));
  input.addEventListener('focus', () => { if (input.value.trim()) render(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); clear(); }
    else if (e.key === 'Enter' && results.length) { e.preventDefault(); jump(results[0]); }
    else if (e.key === 'ArrowDown' && results.length) {
      const first = panel.querySelector('.topbar-search-result');
      if (first) { e.preventDefault(); first.focus(); }
    }
  });

  panel.addEventListener('keydown', (e) => {
    const items = Array.from(panel.querySelectorAll('.topbar-search-result'));
    const i = items.indexOf(document.activeElement);
    if (!items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); (items[i + 1] || items[0]).focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); (items[i - 1] || items[items.length - 1]).focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); clear(); }
  });

  clearBtn.addEventListener('click', clear);
})();

// ============================ 主题切换（跟随系统 / 亮色 / 暗色） ============================

/** 与 theme-init.js 保持同一个 key */
const THEME_KEY = 'pco_theme';
const THEME_MODES = ['system', 'light', 'dark'];
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
let themeMode = 'system';

function resolvedTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return themeMedia.matches ? 'dark' : 'light';
}

/** 把当前模式映射到 <html data-theme>，并同步菜单勾选态 */
function paintTheme() {
  document.documentElement.dataset.theme = resolvedTheme(themeMode);
  document.querySelectorAll('#themeMenu [data-theme]').forEach((btn) => {
    const on = btn.dataset.theme === themeMode;
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-checked', String(on));
  });
}

function setTheme(mode, persist) {
  themeMode = THEME_MODES.includes(mode) ? mode : 'system';
  paintTheme();
  if (persist) chrome.storage.local.set({ [THEME_KEY]: themeMode });
}

const themeBtn = $('themeBtn');
const themeMenu = $('themeMenu');

function toggleThemeMenu(show) {
  const next = show === undefined ? themeMenu.hidden : show;
  themeMenu.hidden = !next;
  themeBtn.setAttribute('aria-expanded', String(next));
}

themeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleThemeMenu(themeMenu.hidden);
});

themeMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-theme]');
  if (!btn) return;
  setTheme(btn.dataset.theme, true);
  toggleThemeMenu(false);
  themeBtn.focus();
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.theme')) toggleThemeMenu(false);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !themeMenu.hidden) {
    toggleThemeMenu(false);
    themeBtn.focus();
  }
});

// 跟随系统时，系统主题变化要即时反映
themeMedia.addEventListener('change', () => {
  if (themeMode === 'system') paintTheme();
});

chrome.storage.local.get(THEME_KEY).then((raw) => {
  setTheme((raw && raw[THEME_KEY]) || 'system', false);
}).catch(() => setTheme('system', false));

// ============================ 简易模式 ============================
// 只影响设置页的说明文字显隐，不读写任何功能配置；默认开启。

const SIMPLE_KEY = 'pco_settings_simple';
const simpleToggle = $('settingsSimple');

function applySimpleMode(on) {
  document.documentElement.classList.toggle('is-simple', on);
  if (simpleToggle) simpleToggle.checked = on;
}

try {
  chrome.storage.local.get(SIMPLE_KEY).then((raw) => {
    applySimpleMode(raw && raw[SIMPLE_KEY] !== false);
  }).catch(() => applySimpleMode(true));
} catch (e) {
  /* 本地预览环境没有 chrome API，保持默认简易模式 */
  applySimpleMode(true);
}

if (simpleToggle) {
  simpleToggle.addEventListener('change', (e) => {
    const on = e.target.checked;
    applySimpleMode(on);
    try {
      chrome.storage.local.set({ [SIMPLE_KEY]: on });
    } catch (err) {
      /* 预览环境忽略写入失败 */
    }
  });
}

// ============================ 总览：一站式状态面板 ============================
// 说明：总览不新增任何存储键，全部读写上面各分区已在用的键；
// 开关改动直接复用各分区的归一化函数与内存配置，保证两处界面状态一致。

/** 各模块开关后的提示语 [开启, 关闭] */
const OV_STATUS_TEXT = {
  overlay: ['已开启帖子浮窗预览', '已关闭帖子浮窗预览'],
  widgets: ['已显示右侧小组件', '已隐藏右侧小组件'],
  search: ['已启用搜索页美化', '已关闭搜索页美化'],
  notify: ['已开启系统通知推送', '已关闭系统通知推送'],
  ai: ['已开启 AI 功能', '已关闭 AI 功能']
};

/** 可一键开关的模块（开放接口没有总开关，单独展示授权数量） */
const OV_MODULES = ['overlay', 'widgets', 'search', 'notify', 'ai'];

/** 站内通知配置归一化：口径与 loadNotify / background 保持一致 */
function ovNormalizeNotify(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  return {
    ...NOTIFY_DEFAULTS,
    ...s,
    hosts: { ...NOTIFY_DEFAULTS.hosts, ...(s.hosts || {}) },
    types: { ...NOTIFY_DEFAULTS.types, ...(s.types || {}) },
    keywords: Array.isArray(s.keywords) ? s.keywords : [],
    allowActors: Array.isArray(s.allowActors) ? s.allowActors : [],
    onlyMention: s.onlyMention === true,
    blockWater: s.blockWater === true,
    mutedTopics: Array.isArray(s.mutedTopics) ? s.mutedTopics : []
  };
}

function ovSetToggle(mod, on) {
  const el = document.querySelector('[data-ov="' + mod + '"]');
  if (el) el.checked = !!on;
}

function ovSetDesc(mod, text) {
  const el = document.querySelector('[data-ov-desc="' + mod + '"]');
  if (el) el.textContent = text;
}

/** 总览开关 → 写入对应存储键，并同步详情分区与内存配置 */
async function ovApply(mod, on) {
  try {
    if (mod === 'overlay') {
      const raw = await chrome.storage.local.get(OVERLAY_KEY);
      overlayCfg = { ...normalizeOverlay(raw[OVERLAY_KEY]), enabled: on };
      paintOverlay();
      await chrome.storage.local.set({ [OVERLAY_KEY]: overlayCfg });
    } else if (mod === 'widgets') {
      const raw = await chrome.storage.local.get(WIDGETS_BOARD_KEY);
      widgetsBoard = { ...normalizeWidgets(raw[WIDGETS_BOARD_KEY]), enabled: on };
      paintWidgets();
      await chrome.storage.local.set({ [WIDGETS_BOARD_KEY]: widgetsBoard });
    } else if (mod === 'search') {
      const raw = await chrome.storage.local.get(SEARCH_SETTINGS_KEY);
      searchCfg = { ...normalizeSearch(raw[SEARCH_SETTINGS_KEY]), enabled: on };
      paintSearch();
      await chrome.storage.local.set({ [SEARCH_SETTINGS_KEY]: searchCfg });
    } else if (mod === 'notify') {
      const raw = await chrome.storage.local.get(NOTIFY_CONFIG_KEY);
      notifyCfg = { ...ovNormalizeNotify(raw[NOTIFY_CONFIG_KEY]), enabled: on };
      paintNotify();
      await chrome.storage.local.set({ [NOTIFY_CONFIG_KEY]: notifyCfg });
    } else if (mod === 'ai') {
      // AI 配置走整体保存，避免与设置页的脏标记逻辑冲突
      await setConfig({ ...(await getConfig()), aiEnabled: on });
      $('aiEnabled').checked = on;
      syncAiSwitches();
    }

    const tip = OV_STATUS_TEXT[mod];
    if (tip) setStatus(on ? tip[0] : tip[1], 'ok');
    await renderOverview();
  } catch (e) {
    setStatus('保存失败：' + (e && e.message ? e.message : e), 'err');
    await renderOverview();
  }
}

/** 读取全部相关键，刷新总览上的状态、文案与数据 */
async function renderOverview() {
  if (!$('ovSummary')) return;

  const raw = await chrome.storage.local.get([
    HARMONY_FONT_KEY, FONT_MODE_KEY, FONT_CUSTOM_KEY, IMAGE_ZOOM_KEY, BADGE_MENU_KEY,
    OVERLAY_KEY, WIDGETS_BOARD_KEY, SEARCH_SETTINGS_KEY,
    NOTIFY_CONFIG_KEY, API_PERMS_KEY, API_GRANTS_KEY,
    STORAGE_KEYS.config, STORAGE_KEYS.usage, STORAGE_KEYS.cache
  ]);

  const faceCount = raw[FONT_CUSTOM_KEY] && Array.isArray(raw[FONT_CUSTOM_KEY].faces)
    ? raw[FONT_CUSTOM_KEY].faces.length
    : 0;

  const overlay = normalizeOverlay(raw[OVERLAY_KEY]);
  const widgets = normalizeWidgets(raw[WIDGETS_BOARD_KEY]);
  const search = normalizeSearch(raw[SEARCH_SETTINGS_KEY]);
  const notify = ovNormalizeNotify(raw[NOTIFY_CONFIG_KEY]);
  const ai = { ...DEFAULT_CONFIG, ...(raw[STORAGE_KEYS.config] || {}) };
  const usage = raw[STORAGE_KEYS.usage] || {};
  const cacheCount = Object.keys(raw[STORAGE_KEYS.cache] || {}).length;
  const grants = normalizeGrants(raw[API_GRANTS_KEY]);
  const grantCount = Object.keys(grants.clients || {}).length;
  const perms = { ...API_PERMS_DEFAULT, ...(raw[API_PERMS_KEY] || {}) };

  // 模块开关
  ovSetToggle('overlay', overlay.enabled);
  ovSetToggle('widgets', widgets.enabled);
  ovSetToggle('search', search.enabled);
  ovSetToggle('notify', notify.enabled);
  ovSetToggle('ai', ai.aiEnabled !== false);

  // 每个模块的一句话现状
  ovSetDesc('overlay', '回复框工具条' + (overlay.composerTools ? '开' : '关')
    + ' · 帖子坞' + (overlay.dock ? '开' : '关')
    + ' · 毛玻璃' + (overlay.blur ? '开' : '关')
    + ' · 背景缩放' + (overlay.pageScale ? '开' : '关'));

  ovSetDesc('widgets', widgets.items.length
    ? '当前 ' + widgets.items.length + ' 个小组件'
    : '还没有添加小组件');

  ovSetDesc('search', '吸顶' + (search.sticky ? '开' : '关')
    + ' · 记录' + (search.history ? '开' : '关')
    + '（最多 ' + search.historyLimit + ' 条）');

  const hostCount = (notify.hosts.pickcat !== false ? 1 : 0) + (notify.hosts.cdsq !== false ? 1 : 0);
  ovSetDesc('notify', '每 ' + notify.intervalMinutes + ' 分钟 · 监听 ' + hostCount + ' 个站点');

  const aiSub = ['enabled', 'aiAuto', 'aiChat', 'aiReply', 'aiFormat', 'aiWriter', 'aiModerate']
    .filter((k) => ai[k] !== false).length;
  ovSetDesc('ai', getProvider(ai.provider).name + ' · ' + (ai.model || '未填模型')
    + ' · 子功能 ' + aiSub + '/7');

  ovSetDesc('api', '读取帖子' + (perms.readPost ? '开' : '关')
    + ' · 读取编辑器' + (perms.readEditor ? '开' : '关')
    + ' · 写入编辑器' + (perms.writeEditor ? '开' : '关')
    + ' · AI 额度' + (perms.aiQuota ? '开' : '关'));

  const apiState = $('ovApiState');
  if (apiState) {
    apiState.textContent = grantCount
      ? '已授权 ' + grantCount + ' 个第三方扩展'
      : '还没有第三方扩展获得授权';
  }

  // 顶部汇总
  const onCount = OV_MODULES.filter((m) => {
    if (m === 'overlay') return overlay.enabled;
    if (m === 'widgets') return widgets.enabled;
    if (m === 'search') return search.enabled;
    if (m === 'notify') return notify.enabled;
    return ai.aiEnabled !== false;
  }).length;
  $('ovSummary').textContent = '已启用 ' + onCount + '/' + OV_MODULES.length + ' 个功能模块'
    + ' · ' + (grantCount ? grantCount + ' 个第三方扩展已授权' : '暂无第三方授权');

  // 数据与用量
  $('ovTokens').textContent = fmtInt(usage.total);
  $('ovCalls').textContent = fmtInt(usage.calls);
  $('ovCache').textContent = fmtInt(cacheCount);
  $('ovGrants').textContent = fmtInt(grantCount);
  $('ovDataNote').textContent = faceCount ? '自定义字体 ' + faceCount + ' 个' : '';
  $('ovVersion').textContent = 'v' + chrome.runtime.getManifest().version;
}

(function bindOverview() {
  if (!$('ovSummary')) return;

  // 总览开关
  document.querySelectorAll('[data-ov]').forEach((el) => {
    el.addEventListener('change', (e) => ovApply(el.dataset.ov, e.target.checked));
  });

  // 快捷操作：全部复用已有按钮逻辑，避免重复实现
  $('ovOpenSite').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://pickcat.dao3.fun/' });
  });
  $('ovTest').addEventListener('click', () => testConnection($('ovTest')));
  $('ovReplayGuide').addEventListener('click', () => $('replayGuide').click());
  $('ovClearCache').addEventListener('click', () => $('clearCache').click());
  $('ovClearUsage').addEventListener('click', () => $('clearUsage').click());

  renderOverview().catch((e) => setStatus('读取总览失败：' + e.message, 'err'));

  // 任一相关键变化（设置页自身或站点内改动）都刷新总览
  const ovKeys = new Set([
    HARMONY_FONT_KEY, FONT_MODE_KEY, FONT_CUSTOM_KEY, IMAGE_ZOOM_KEY, BADGE_MENU_KEY,
    OVERLAY_KEY, WIDGETS_BOARD_KEY, SEARCH_SETTINGS_KEY,
    NOTIFY_CONFIG_KEY, API_PERMS_KEY, API_GRANTS_KEY,
    STORAGE_KEYS.config, STORAGE_KEYS.usage, STORAGE_KEYS.cache
  ]);
  let ovTimer = 0;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!Object.keys(changes).some((k) => ovKeys.has(k))) return;
    clearTimeout(ovTimer);
    ovTimer = setTimeout(() => renderOverview().catch(() => {}), 80);
  });
})();

/* 设置页玻璃组件高光跟随指针：把指针相对组件的百分比位置写入 --glass-glow-x / y */
(() => {
  const GLASS_SELECTOR = [
    '.theme-btn',
    '.topbar-search input.topbar-search-input',
    '.topbar-preview .tbp-forum',
    '.topbar-preview .tbp-works',
    '.topbar-preview .tbp-search.is-icon',
    '.topbar-preview .tbp-search.is-text',
    '.topbar-preview .tbp-search-box',
    '.topbar-preview .tbp-create'
  ].join(',');

  const SPREAD_MS = 300; // 与 CSS 中 --glass-spread 的过渡时长保持一致
  let raf = 0;
  let pending = null;
  let pressedEl = null;
  let pressAt = 0;
  let reformTimer = 0;

  function flush() {
    raf = 0;
    const p = pending;
    pending = null;
    if (!p || !p.el.isConnected) return;
    p.el.style.setProperty('--glass-glow-x', p.x.toFixed(2) + '%');
    p.el.style.setProperty('--glass-glow-y', p.y.toFixed(2) + '%');
  }

  function track(e) {
    const el = e.target instanceof Element ? e.target.closest(GLASS_SELECTOR) : null;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pending = {
      el,
      x: ((e.clientX - rect.left) / rect.width) * 100,
      y: ((e.clientY - rect.top) / rect.height) * 100
    };
    if (!raf) raf = requestAnimationFrame(flush);
  }

  /* 按下后锁住扩散终点：松手时过渡不回滚，光影继续向外扩散到结束 */
  function lockDiffuse(el) {
    el.style.setProperty('--glass-glow', '0');
    el.style.setProperty('--glass-spread', '170%');
  }

  function clearLock(el) {
    el.style.removeProperty('--glass-glow');
    el.style.removeProperty('--glass-spread');
  }

  /* 扩散走完后：先关过渡把范围瞬间收回指针中心（此时高光为 0，看不见），
     再恢复过渡，让高光从中心重新放大回未点击状态 */
  function reform(el) {
    reformTimer = 0;
    if (!el.isConnected || !el.matches(':hover')) {
      if (el.isConnected) clearLock(el);
      return;
    }
    const prevTransition = el.style.transition;
    el.style.transition = 'none';
    el.style.setProperty('--glass-glow', '0');
    el.style.setProperty('--glass-spread', '5%');
    void el.offsetWidth; // 让归位在无过渡状态下立即生效
    el.style.transition = prevTransition;
    el.style.removeProperty('--glass-glow');
    el.style.removeProperty('--glass-spread');
  }

  function onDown(e) {
    const el = e.target instanceof Element ? e.target.closest(GLASS_SELECTOR) : null;
    if (!el) return;
    clearTimeout(reformTimer);
    reformTimer = 0;
    if (pressedEl && pressedEl !== el) clearLock(pressedEl);
    pressedEl = el;
    pressAt = performance.now();
    lockDiffuse(el);
  }

  function onUp() {
    const el = pressedEl;
    pressedEl = null;
    if (!el) return;
    const remain = Math.max(0, SPREAD_MS - (performance.now() - pressAt));
    lockDiffuse(el);
    clearTimeout(reformTimer);
    reformTimer = setTimeout(() => reform(el), remain + 20);
  }

  document.addEventListener('pointerover', track, { passive: true, capture: true });
  document.addEventListener('pointermove', track, { passive: true, capture: true });
  document.addEventListener('pointerdown', onDown, { passive: true, capture: true });
  document.addEventListener('pointerup', onUp, { passive: true, capture: true });
  document.addEventListener('pointercancel', onUp, { passive: true, capture: true });
})();
