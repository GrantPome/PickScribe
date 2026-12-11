/**
 * 版本号工具：解析、比较、从文本中提取。
 *
 * Chrome 扩展版本最多 4 段数字（每段 0~65535），项目的 SP 发布也沿用 4 段
 * （如 4.3.0.5），因此比较前统一补齐到 4 段，避免 4.4 与 4.4.0.0 被判成不同版本。
 */

const MAX_SEGMENTS = 4;
const MAX_PART = 65535;

/**
 * 严格解析版本号字符串。
 * @param {unknown} input
 * @returns {number[]|null} 补齐后的 4 段数字；非法返回 null
 */
export function parseVersion(input) {
  const s = String(input == null ? '' : input).trim();
  if (!/^\d+(?:\.\d+){0,3}$/.test(s)) return null;

  const parts = s.split('.').map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0 || n > MAX_PART)) return null;

  while (parts.length < MAX_SEGMENTS) parts.push(0);
  return parts;
}

/**
 * 比较两个版本号。
 * @returns {number|null} a>b 返回 1，相等 0，a<b 返回 -1；任一非法返回 null
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;

  for (let i = 0; i < MAX_SEGMENTS; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/**
 * candidate 是否比 current 新。任一版本非法时按「不是新版本」处理，
 * 避免脏数据触发错误的更新提示。
 */
export function isNewer(candidate, current) {
  return compareVersions(candidate, current) === 1;
}

// 匹配独立出现的版本号：可选前缀 v，最多 4 段；
// 前后不能紧邻数字或点，避免把 2026.12.06.1 这类长串截成子串。
// 单独捕获 v 前缀：带 v 的一定是版本号，不带的还要再排除日期。
const VERSION_RE = /(^|[^\d.])(v)?(\d+\.\d+(?:\.\d+){0,3})(?![\d.])/gi;

/** 无 v 前缀且首段像年份（1900–2100）时按日期处理，如 2026.12.06 */
function looksLikeDate(version) {
  const first = Number(version.split('.')[0]);
  return first >= 1900 && first <= 2100;
}

/**
 * 从一段文本里提取第一个合法版本号（不含前缀 v）。
 * 版本帖正文可能夹带「发布于 2026.12.06」这类日期，未带 v 前缀的日期串要跳过，
 * 否则会被当成远高于当前版本的新版本号，触发错误的更新提示。
 * @returns {string} 未找到或非法时返回空串
 */
export function extractVersion(text) {
  const re = new RegExp(VERSION_RE.source, 'gi');
  let m;
  while ((m = re.exec(String(text == null ? '' : text))) !== null) {
    const version = m[3];
    if (!parseVersion(version)) continue;
    if (!m[2] && looksLikeDate(version)) continue;
    return version;
  }
  return '';
}
