#!/usr/bin/env node
/**
 * 生成「PickScribe 安装包下载」MOSS 作品。
 *
 * 职责：
 * 1. 找到当前 manifest 版本对应的安装包 ZIP（本地 releases/，缺失时从 GitHub Release 下载）；
 * 2. 复制到 moss-download/assets，并清理旧版本安装包（供多文件开发预览）；
 * 3. 生成 assets/release.json（版本、大小、SHA-256、当前版本更新要点）；
 * 4. 把样式、脚本、图标、安装包和元数据全部内联，产出 MOSS 可上传的单文件 HTML。
 *
 * 用法：
 *   node scripts/build-moss-download.mjs
 *   node scripts/build-moss-download.mjs --source ./releases/pickcat-rich-editor-extension-4.5.0.1.zip
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(root, "pickcat-rich-editor-extension");
const workDir = path.join(root, "moss-download");
const assetDir = path.join(workDir, "assets");
const releasesDir = path.join(root, "releases");
const distDir = path.join(root, "dist");
const auditScript = path.join(root, ".trae", "skills", "moss-work-builder", "scripts", "audit_artifact.mjs");
const REPO = "GrantPome/PickScribe";
const MAX_SINGLE_FILE_BYTES = 30 * 1024 ** 2;

function parseArgs(argv) {
  let source = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source" && argv[i + 1]) {
      source = argv[++i];
    } else if (arg.startsWith("--source=")) {
      source = arg.slice("--source=".length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { source };
}

function readVersion() {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));
  const version = String(manifest.version || "").trim();
  if (!/^\d+(?:\.\d+){0,3}$/.test(version)) throw new Error(`manifest.version 不合法：${version}`);
  return version;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function downloadReleaseZip(version, target) {
  const url = `https://github.com/${REPO}/releases/download/v${version}/pickcat-rich-editor-extension-${version}.zip`;
  console.log(`本地没有 v${version} 安装包，正在从 GitHub 下载：\n  ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}。可手动下载后通过 --source 指定路径。`);

  const total = Number(response.headers.get("content-length") || 0);
  const chunks = [];
  let received = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      chunks.push(chunk);
      received += chunk.length;
      if (total > 0) {
        process.stdout.write(`\r  已下载 ${formatBytes(received)} / ${formatBytes(total)}   `);
      }
    }
    process.stdout.write("\n");
  } else {
    chunks.push(Buffer.from(await response.arrayBuffer()));
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const buffer = Buffer.concat(chunks);
  if (buffer.length < 4 || buffer.toString("latin1", 0, 2) !== "PK") {
    throw new Error("下载到的文件不是有效 ZIP");
  }
  fs.writeFileSync(target, buffer);
  return buffer;
}

function resolveSourceZip(version, sourceArg) {
  if (sourceArg) {
    const resolved = path.resolve(root, sourceArg);
    if (!fs.existsSync(resolved)) throw new Error(`指定的安装包不存在：${resolved}`);
    return resolved;
  }
  const local = path.join(releasesDir, `pickcat-rich-editor-extension-${version}.zip`);
  return fs.existsSync(local) ? local : null;
}

/** 版本号统一补成 4 段：4.5.0 / 4.5.0 SP1 / 4.5.0.1 都能精确比较 */
function versionParts(text) {
  const m = /(\d+(?:\.\d+){1,3})(?:\s*SP(\d+))?/i.exec(String(text || ""));
  if (!m) return null;
  const next = m[1].split(".").map(Number);
  while (next.length < 4) next.push(0);
  if (m[2]) next[3] = Number(m[2]);
  return next;
}

/** 标题是否对应该版本：4.5.0 不能误命中「4.5.0 SP1」的段落 */
function headingMatches(line, target) {
  const heading = versionParts(line);
  const want = versionParts(target);
  return !!heading && !!want && heading.every((n, i) => n === want[i]);
}

function parseChangelog(version) {
  const changelogPath = path.join(root, "CHANGELOG.md");
  if (!fs.existsSync(changelogPath)) return { title: "", blocks: [] };
  const lines = fs.readFileSync(changelogPath, "utf8").split(/\r?\n/);

  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^##\s+/.test(lines[i])) continue;
    if (headingMatches(lines[i], version)) {
      start = i;
      break;
    }
  }
  if (start === -1) return { title: "", blocks: [] };

  const title = lines[start].replace(/^##\s+/, "").trim();
  const blocks = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (/^##\s+/.test(line)) break;
    if (!line || /^-{3,}$/.test(line)) continue;

    if (/^####\s+/.test(line)) {
      blocks.push({ type: "h4", text: line.replace(/^####\s+/, "") });
    } else if (/^###\s+/.test(line)) {
      blocks.push({ type: "h3", text: line.replace(/^###\s+/, "") });
    } else if (/^[-*]\s+/.test(line)) {
      blocks.push({ type: "li", text: line.replace(/^[-*]\s+/, "") });
    } else {
      blocks.push({ type: "p", text: line.replace(/^>\s?/, "") });
    }
    if (blocks.length >= 120) break;
  }
  return { title, blocks };
}

function cleanupOldAssets(keepName) {
  if (!fs.existsSync(assetDir)) return;
  for (const name of fs.readdirSync(assetDir)) {
    if (name.toLowerCase().endsWith(".zip") && name !== keepName) {
      fs.rmSync(path.join(assetDir, name), { force: true });
    }
  }
}

function inlineAndAudit(outputHtml, releaseMeta, base64) {
  if (!fs.existsSync(auditScript)) {
    throw new Error(
      "未找到 .trae/skills/moss-work-builder/scripts/audit_artifact.mjs，请先安装 moss-work-builder Skill。",
    );
  }

  const indexPath = path.join(workDir, "index.html");
  const cssPath = path.join(workDir, "styles.css");
  const jsPath = path.join(workDir, "app.js");
  const iconPath = path.join(assetDir, "icon128.png");

  let html = fs.readFileSync(indexPath, "utf8");
  const css = fs.readFileSync(cssPath, "utf8");
  const js = fs.readFileSync(jsPath, "utf8");

  // 样式与脚本内联，图标转 data URI，安装包与元数据放进非执行数据块
  html = html.replace(
    '<link rel="stylesheet" href="./styles.css">',
    `<style>\n${css}\n</style>`,
  );
  html = html.replace(
    '<script type="module" src="./app.js"></script>',
    `<script type="module">\n${js}\n</script>`,
  );
  if (fs.existsSync(iconPath)) {
    const dataUri = `data:image/png;base64,${fs.readFileSync(iconPath).toString("base64")}`;
    html = html.replace('src="./assets/icon128.png"', `src="${dataUri}"`);
  }

  const metaJson = JSON.stringify(releaseMeta).replace(/</g, "\\u003c");
  html = html.replace(
    "</body>",
    `  <script type="application/json" id="release-meta">${metaJson}</script>\n` +
      `  <script type="text/plain" id="package-base64">${base64}</script>\n</body>`,
  );

  const bytes = Buffer.byteLength(html);
  if (bytes > MAX_SINGLE_FILE_BYTES) {
    throw new Error(
      `单文件 HTML 为 ${formatBytes(bytes)}，超过 MOSS 单文件 30 MiB 上限，无法内嵌当前安装包。`,
    );
  }

  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(outputHtml, html, "utf8");

  const result = spawnSync(
    process.execPath,
    [auditScript, outputHtml, "--permissions=fileExport"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`结构检查失败：\n${result.stdout || ""}${result.stderr || ""}`);
  }
  return JSON.parse(result.stdout);
}

async function main() {
  const { source } = parseArgs(process.argv.slice(2));
  const version = readVersion();
  const zipName = `pickcat-rich-editor-extension-${version}.zip`;
  let sourceZip = resolveSourceZip(version, source);
  if (!sourceZip) {
    sourceZip = path.join(releasesDir, zipName);
    await downloadReleaseZip(version, sourceZip);
  }

  const buffer = fs.readFileSync(sourceZip);
  if (buffer.length < 4 || buffer.toString("latin1", 0, 2) !== "PK") {
    throw new Error(`不是有效 ZIP：${sourceZip}`);
  }

  fs.mkdirSync(assetDir, { recursive: true });
  const targetZip = path.join(assetDir, zipName);
  if (path.resolve(sourceZip) !== path.resolve(targetZip)) {
    fs.copyFileSync(sourceZip, targetZip);
  }
  cleanupOldAssets(zipName);

  const iconSource = path.join(extensionDir, "icons", "icon128.png");
  if (fs.existsSync(iconSource)) {
    fs.copyFileSync(iconSource, path.join(assetDir, "icon128.png"));
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const { title, blocks } = parseChangelog(version);
  const releaseMeta = {
    version,
    title,
    file: zipName,
    size: buffer.length,
    sha256,
    builtAt: new Date().toISOString(),
    changelog: blocks,
  };
  fs.writeFileSync(path.join(assetDir, "release.json"), `${JSON.stringify(releaseMeta, null, 2)}\n`, "utf8");

  const outputHtml = path.join(distDir, `moss-download-${version}.html`);
  fs.mkdirSync(distDir, { recursive: true });
  for (const name of fs.readdirSync(distDir)) {
    if (/^moss-download-.*\.zip$/i.test(name)) {
      fs.rmSync(path.join(distDir, name), { force: true });
    }
  }
  const report = inlineAndAudit(outputHtml, releaseMeta, buffer.toString("base64"));
  const outputBytes = fs.statSync(outputHtml).size;

  console.log("");
  console.log(`MOSS 单文件作品已生成：${path.relative(root, outputHtml)}`);
  console.log(`  作品版本：v${version}`);
  console.log(`  单文件大小：${formatBytes(outputBytes)}（上限 30 MiB）`);
  console.log(`  内嵌安装包：${zipName}（${formatBytes(buffer.length)}）`);
  console.log(`  SHA-256：${sha256}`);
  console.log(`  上传权限：${report.permissionsToDeclare.join(", ") || "无"}`);
  console.log(`  更新要点：${title || "未找到对应 CHANGELOG 段落"}（${blocks.length} 条）`);
}

main().catch((error) => {
  console.error(`构建失败：${error.message}`);
  process.exitCode = 1;
});
