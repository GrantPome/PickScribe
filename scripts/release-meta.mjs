/**
 * 发布元数据脚本（本地 / CI 共用）。
 *
 * 职责：
 * 1. 读取 manifest.json 的版本号，校验发布标签与之一致；
 * 2. 从 CHANGELOG.md 提取该版本的更新内容，写入 dist/release-notes.md；
 * 3. 输出 version 供 GitHub Actions 后续步骤使用。
 *
 * 用法：
 *   RELEASE_TAG=v4.4.0 node scripts/release-meta.mjs
 *   node scripts/release-meta.mjs            # 不校验标签，只看版本与说明
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const manifestPath = path.join(root, 'pickcat-rich-editor-extension', 'manifest.json');

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  console.error('读取 manifest.json 失败：' + err.message);
  process.exit(1);
}

const version = String(manifest.version || '').trim();
if (!/^\d+(?:\.\d+){0,3}$/.test(version)) {
  console.error('manifest.version 不是合法版本号：' + version);
  process.exit(1);
}

// 标签校验：只接受 v<manifest.version> 或 <manifest.version>
const tag = String(process.env.RELEASE_TAG || '').trim();
if (tag) {
  const tagVersion = tag.replace(/^v/i, '');
  if (tagVersion !== version) {
    console.error(`发布标签 ${tag} 与 manifest.version ${version} 不一致，请先修改 manifest.json`);
    process.exit(1);
  }
}

// CHANGELOG 标题里的版本：4.4.0 / 4.3.0 SP6（对应 manifest 4.3.0.6）。
// 标题与版本号统一补成 4 段精确比较，避免 4.5.0 误命中「4.5.0 SP1」的段落。
function versionParts(text) {
  const m = /(\d+(?:\.\d+){1,3})(?:\s*SP(\d+))?/i.exec(String(text || ''));
  if (!m) return null;
  const next = m[1].split('.').map(Number);
  while (next.length < 4) next.push(0);
  if (m[2]) next[3] = Number(m[2]);
  return next;
}

function headingMatches(line, target) {
  const heading = versionParts(line);
  const want = versionParts(target);
  return !!heading && !!want && heading.every((n, i) => n === want[i]);
}

const changelogPath = path.join(root, 'CHANGELOG.md');
let changelog = '';
try {
  changelog = fs.readFileSync(changelogPath, 'utf8');
} catch (err) {
  console.error('读取 CHANGELOG.md 失败：' + err.message);
  process.exit(1);
}

const lines = changelog.split(/\r?\n/);
let body = '';
for (let i = 0; i < lines.length; i += 1) {
  if (!/^##\s+/.test(lines[i])) continue;
  if (!headingMatches(lines[i], version)) continue;

  let end = i + 1;
  while (end < lines.length && !/^##\s+/.test(lines[end])) end += 1;
  body = lines.slice(i + 1, end).join('\n').trim();
  break;
}

if (!body) {
  console.error('CHANGELOG.md 未找到版本 ' + version + ' 的段落');
  process.exit(1);
}

const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const notesPath = path.join(outDir, 'release-notes.md');
fs.writeFileSync(notesPath, `## v${version} 更新内容\n\n${body}\n`, 'utf8');

// GitHub Actions 用 GITHUB_OUTPUT 传递版本号给后续步骤
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
}

console.log('版本：v' + version);
console.log('发行说明：dist/release-notes.md');
