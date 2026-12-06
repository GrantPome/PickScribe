/**
 * 自动更新：版本检测与提示（批次 1-2）。
 *
 * 版本号唯一来源：Pickcat 社区固定帖子的正文（只写版本号，例如 v4.4.0）。
 * - 接口 GET /api/v1/topics/{id} 公开可读，manifest 已声明站点域名权限，无需额外授权；
 * - 本模块只负责「发现新版本 + 系统通知」，更新日志与安装包仍由 GitHub Releases 提供；
 * - 站点失败或正文格式不对时不打扰用户，记录错误并按 12h / 24h 退避重试。
 */
import {
  UPDATE_TOPIC_ID,
  UPDATE_HOSTS,
  UPDATE_TITLE_HINT,
  UPDATE_STATE_KEY,
  UPDATE_CONFIG_KEY,
  UPDATE_DEFAULTS,
  UPDATE_ALARM
} from '../shared/constants.js';
import { extractVersion, isNewer } from '../shared/version.js';
import { showUpdateAvailable } from './notifications.js';

const RETRY_BASE_MINUTES = 12 * 60;   // 首次失败后 12 小时再试
const RETRY_MAX_MINUTES = 24 * 60;    // 最多退避到 24 小时
const FIRST_DELAY_MINUTES = 2;        // 安装 / 启动后 2 分钟做首次检查

/** 同一时间只跑一个检查，避免闹钟与手动点击并发 */
let running = null;

// ============================ 配置与状态 ============================

/** 读取更新配置，非法间隔回落到默认 6 小时 */
async function getConfig() {
  const raw = await chrome.storage.local.get(UPDATE_CONFIG_KEY);
  const c = raw[UPDATE_CONFIG_KEY] || {};
  const hours = Number(c.intervalHours);
  return {
    autoCheck: c.autoCheck !== false,
    intervalHours: Number.isFinite(hours) && hours >= 1 && hours <= 168
      ? hours
      : UPDATE_DEFAULTS.intervalHours
  };
}

/** 读取检查状态，字段全部做类型兜底，避免历史脏数据导致逻辑异常 */
async function getState() {
  const raw = await chrome.storage.local.get(UPDATE_STATE_KEY);
  const s = raw[UPDATE_STATE_KEY] || {};
  return {
    lastCheck: Number(s.lastCheck) || 0,
    lastError: typeof s.lastError === 'string' ? s.lastError : '',
    latestVersion: typeof s.latestVersion === 'string' ? s.latestVersion : '',
    latestAt: Number(s.latestAt) || 0,
    notifiedVersion: typeof s.notifiedVersion === 'string' ? s.notifiedVersion : '',
    failCount: Number(s.failCount) || 0,
    nextRetryAt: Number(s.nextRetryAt) || 0,
    sourceHost: typeof s.sourceHost === 'string' ? s.sourceHost : ''
  };
}

function setState(state) {
  return chrome.storage.local.set({ [UPDATE_STATE_KEY]: state });
}

// ============================ 版本帖拉取 ============================

/** 把 fetch 异常 / HTTP 状态归一到错误码，便于设置页展示 */
function toErrorCode(err) {
  const msg = String((err && err.message) || err || '');
  if (/^(not_found|title_mismatch|empty_body|bad_format|network|http_\d+)$/.test(msg)) return msg;
  return 'network';
}

/**
 * 拉取版本帖正文。
 * 只信任两个站点、固定帖子 id 与标题特征，防止配置被改后拉到任意内容。
 */
async function fetchTopicText(host) {
  const url = host + '/api/v1/topics/' + encodeURIComponent(UPDATE_TOPIC_ID);
  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store'
    });
  } catch (_) {
    throw new Error('network');
  }

  if (!res.ok) throw new Error(res.status === 404 ? 'not_found' : 'http_' + res.status);

  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw new Error('network');
  }

  // 标题做二次校验：帖子被删改或换成别的内容时直接拒绝
  const title = String((data && data.title) || '');
  if (title && title.toLowerCase().indexOf(UPDATE_TITLE_HINT.toLowerCase()) === -1) {
    throw new Error('title_mismatch');
  }

  const post = (data && data.firstPost) || {};
  let text = String(post.plainText || '').trim();
  if (!text && post.cookedHtml) {
    text = String(post.cookedHtml).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (!text) throw new Error('empty_body');
  return text;
}

// ============================ 核心检查 ============================

/** 记录一次失败：写入错误与下次重试时间（12h 起，24h 封顶） */
async function recordFailure(state, now, code) {
  const failCount = state.failCount + 1;
  const waitMinutes = Math.min(RETRY_MAX_MINUTES, RETRY_BASE_MINUTES * failCount);
  const next = Object.assign({}, state, {
    lastCheck: now,
    lastError: code,
    failCount,
    nextRetryAt: now + waitMinutes * 60 * 1000
  });
  await setState(next);
  return next;
}

async function doCheck(options) {
  const manual = !!options.manual;
  const notify = options.notify !== false;
  const cfg = await getConfig();
  const state = await getState();
  const now = Date.now();
  const current = chrome.runtime.getManifest().version;

  // 自动检查关闭 / 退避期内：直接跳过，不产生网络请求
  if (!manual && !cfg.autoCheck) {
    return { ok: false, skipped: true, reason: 'disabled', current, state };
  }
  if (!manual && state.nextRetryAt && now < state.nextRetryAt) {
    return { ok: false, skipped: true, reason: 'backoff', retryAt: state.nextRetryAt, current, state };
  }

  // 依次尝试主站与旧域名
  let text = '';
  let sourceHost = '';
  let error = '';
  for (const host of UPDATE_HOSTS) {
    try {
      text = await fetchTopicText(host);
      sourceHost = host;
      break;
    } catch (err) {
      error = toErrorCode(err);
    }
  }

  if (!text) {
    const next = await recordFailure(state, now, error || 'network');
    return { ok: false, error: next.lastError, current, lastCheck: now, state: next };
  }

  const latest = extractVersion(text);
  if (!latest) {
    const next = await recordFailure(state, now, 'bad_format');
    return { ok: false, error: 'bad_format', current, lastCheck: now, state: next };
  }

  const hasUpdate = isNewer(latest, current);
  const next = {
    lastCheck: now,
    lastError: '',
    latestVersion: latest,
    // 同一版本只记录第一次发现的时间，供设置页展示「发现于」
    latestAt: state.latestVersion === latest && state.latestAt ? state.latestAt : now,
    notifiedVersion: state.notifiedVersion,
    failCount: 0,
    nextRetryAt: 0,
    sourceHost
  };

  // 每个版本只弹一次通知；手动检查由设置页直接展示结果，默认不再弹
  const shouldNotify = hasUpdate && notify && state.notifiedVersion !== latest;
  if (shouldNotify) next.notifiedVersion = latest;

  await setState(next);

  if (shouldNotify) {
    try {
      await showUpdateAvailable(latest, current);
    } catch (_) { /* 系统通知被禁用时忽略，设置页仍能看到新版本 */ }
  }

  return {
    ok: true,
    current,
    latest,
    hasUpdate,
    lastCheck: now,
    sourceHost,
    notified: shouldNotify,
    state: next
  };
}

/**
 * 检查更新（自动 / 手动共用）。
 * @param {{manual?: boolean, notify?: boolean}} options
 */
export function checkForUpdate(options = {}) {
  if (running) return running;
  running = doCheck(options)
    .catch((err) => ({ ok: false, error: toErrorCode(err), message: String((err && err.message) || err) }))
    .finally(() => { running = null; });
  return running;
}

// ============================ 调度 ============================

/** 重排闹钟（安装 / 升级 / 启动 / 配置变更时调用） */
async function applySchedule() {
  try {
    const cfg = await getConfig();
    await chrome.alarms.clear(UPDATE_ALARM);
    if (!cfg.autoCheck) return;
    chrome.alarms.create(UPDATE_ALARM, {
      periodInMinutes: Math.max(1, Math.round(cfg.intervalHours * 60)),
      delayInMinutes: FIRST_DELAY_MINUTES
    });
  } catch (_) { /* 闹钟不可用时不影响手动检查 */ }
}

/**
 * Service Worker 每次唤醒都会重新执行模块，这里只在闹钟缺失时补建，
 * 避免频繁重置延迟导致检查永远不触发。
 */
async function ensureAlarm() {
  try {
    const cfg = await getConfig();
    if (!cfg.autoCheck) {
      await chrome.alarms.clear(UPDATE_ALARM);
      return;
    }
    const existing = await chrome.alarms.get(UPDATE_ALARM);
    if (!existing) {
      chrome.alarms.create(UPDATE_ALARM, {
        periodInMinutes: Math.max(1, Math.round(cfg.intervalHours * 60)),
        delayInMinutes: FIRST_DELAY_MINUTES
      });
    }
  } catch (_) { /* 忽略 */ }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === UPDATE_ALARM) checkForUpdate({});
});

chrome.runtime.onInstalled.addListener(() => { applySchedule(); });
chrome.runtime.onStartup.addListener(() => { applySchedule(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[UPDATE_CONFIG_KEY]) applySchedule();
});

// ============================ 对外消息（设置页） ============================

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;

  if (msg.type === 'pco-update:check') {
    checkForUpdate({ manual: true, notify: msg.notify === true })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: 'network', message: String((err && err.message) || err) }));
    return true;
  }

  if (msg.type === 'pco-update:state') {
    Promise.all([getState(), getConfig()])
      .then(([state, config]) => sendResponse({
        ok: true,
        current: chrome.runtime.getManifest().version,
        state,
        config
      }))
      .catch((err) => sendResponse({ ok: false, message: String((err && err.message) || err) }));
    return true;
  }

  return undefined;
});

/** Service Worker 启动时调用：确保闹钟存在（不立即发请求） */
export function startUpdater() {
  ensureAlarm();
}
