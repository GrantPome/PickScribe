/**
 * PickScribe 安装包下载页
 *
 *  MOSS 沙箱约定：
 * 1. 本机持久化只走 window.game 的异步存档接口，写入 resolve 后才提示「已保存」；
 * 2. 文件导出只走 window.game.exportFiles，不使用 <a download>；
 * 3. 页面不访问外网，安装包与元数据都随作品打包。
 */

const STORAGE_KEYS = {
  theme: "pickscribe.download.theme.v1",
  last: "pickscribe.download.last.v1",
};

/** 多文件版资源目录；单文件版不会用到这些路径。 */
const ASSET_DIR = "./assets/";

const els = {
  versionBadge: document.getElementById("version-badge"),
  metaVersion: document.getElementById("meta-version"),
  metaSize: document.getElementById("meta-size"),
  metaSizeBytes: document.getElementById("meta-size-bytes"),
  metaFile: document.getElementById("meta-file"),
  metaSha: document.getElementById("meta-sha"),
  stepFileName: document.getElementById("step-file-name"),
  downloadButton: document.getElementById("download-button"),
  progress: document.getElementById("progress"),
  progressBar: document.getElementById("progress-bar"),
  downloadStatus: document.getElementById("download-status"),
  lastDownload: document.getElementById("last-download"),
  saveStatus: document.getElementById("save-status"),
  themeToggle: document.getElementById("theme-toggle"),
  themeLabel: document.getElementById("theme-label"),
  changelog: document.getElementById("changelog"),
  changelogVersion: document.getElementById("changelog-version"),
  confirm: document.getElementById("confirm"),
  confirmDesc: document.getElementById("confirm-desc"),
  confirmOk: document.getElementById("confirm-ok"),
  confirmCancel: document.getElementById("confirm-cancel"),
};

const state = {
  release: null,
  busy: false,
  storageReady: false,
  storageAvailable: false,
  savedTheme: null,
};

/** 取宿主 API。module 作用域内不声明同名全局，避免与 MOSS 注入的 window.game 冲突。 */
function hostApi() {
  return typeof window !== "undefined" ? window.game : undefined;
}

function hasStorageApi() {
  const api = hostApi();
  return Boolean(
    api &&
      typeof api.storageGet === "function" &&
      typeof api.storageSet === "function" &&
      typeof api.storageDelete === "function",
  );
}

/* ---------------------------- 主题 ---------------------------- */

/** 默认浅色；深色只由用户主动切换或已保存的偏好决定。 */
function currentTheme() {
  const attr = document.documentElement.dataset.theme;
  return attr === "dark" ? "dark" : "light";
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const isDark = theme === "dark";
  els.themeLabel.textContent = isDark ? "深色" : "浅色";
  els.themeToggle.setAttribute("aria-label", isDark ? "切换到浅色模式" : "切换到深色模式");
  els.themeToggle.setAttribute("aria-pressed", String(isDark));
}

function setSaveStatus(text) {
  els.saveStatus.textContent = text || "";
}

/** 串行写入，避免并发触发宿主写队列上限。 */
let writeChain = Promise.resolve();
function queueWrite(task) {
  const next = writeChain.then(task);
  writeChain = next.catch(() => {});
  return next;
}

async function saveTheme(theme) {
  return queueWrite(() => hostApi().storageSet({ key: STORAGE_KEYS.theme, value: theme }));
}

async function onToggleTheme() {
  if (!state.storageReady || els.themeToggle.disabled) return;

  const next = currentTheme() === "dark" ? "light" : "dark";
  applyTheme(next);

  if (!state.storageAvailable) {
    setSaveStatus("本机存档不可用，主题仅本次会话生效");
    return;
  }

  els.themeToggle.disabled = true;
  setSaveStatus("正在保存主题…");
  try {
    await saveTheme(next);
    state.savedTheme = next;
    setSaveStatus("主题偏好已保存");
  } catch {
    setSaveStatus("主题未保存，仅本次会话生效");
  } finally {
    els.themeToggle.disabled = false;
  }
}

function renderLastDownload(raw) {
  if (!raw) {
    els.lastDownload.hidden = true;
    return;
  }
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record.version !== "string") throw new Error("invalid");
    const when = record.at ? new Date(record.at) : null;
    const timeText =
      when && !Number.isNaN(when.getTime())
        ? new Intl.DateTimeFormat("zh-CN", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          }).format(when)
        : "";
    els.lastDownload.textContent = `上次下载：v${record.version}${timeText ? ` · ${timeText}` : ""}`;
    els.lastDownload.hidden = false;
  } catch {
    els.lastDownload.hidden = true;
  }
}

async function initStorage() {
  applyTheme(currentTheme());

  if (!hasStorageApi()) {
    state.storageReady = true;
    state.storageAvailable = false;
    els.themeToggle.disabled = false;
    setSaveStatus("本机存档不可用，主题仅本次会话生效");
    return;
  }

  state.storageAvailable = true;
  try {
    const [themeRaw, lastRaw] = await Promise.all([
      hostApi().storageGet({ key: STORAGE_KEYS.theme }),
      hostApi().storageGet({ key: STORAGE_KEYS.last }),
    ]);

    if (themeRaw === "dark" || themeRaw === "light") {
      state.savedTheme = themeRaw;
      applyTheme(themeRaw);
    }
    renderLastDownload(lastRaw);
  } catch {
    state.storageAvailable = false;
    setSaveStatus("本机存档读取失败，主题仅本次会话生效");
  } finally {
    state.storageReady = true;
    els.themeToggle.disabled = false;
  }
}

/* ---------------------------- 安装包信息 ---------------------------- */

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function setStatus(text, tone) {
  els.downloadStatus.textContent = text;
  if (tone) els.downloadStatus.dataset.tone = tone;
  else delete els.downloadStatus.dataset.tone;
}

function setProgress(ratio) {
  const percent = Math.max(0, Math.min(1, ratio));
  els.progress.hidden = false;
  els.progressBar.style.width = `${(percent * 100).toFixed(1)}%`;
}

function resetProgress() {
  els.progress.hidden = true;
  els.progressBar.style.width = "0%";
}

function updateDownloadAvailability() {
  const hasExport = typeof hostApi()?.exportFiles === "function";
  els.downloadButton.disabled = !state.release || !hasExport || state.busy;
  return hasExport;
}

function renderRelease(release) {
  state.release = release;
  els.versionBadge.textContent = `v${release.version}`;
  els.metaVersion.textContent = `v${release.version}`;
  els.metaSize.textContent = formatBytes(release.size);
  els.metaSizeBytes.textContent = `${formatBytes(release.size)}（${release.size.toLocaleString("zh-CN")} 字节）`;
  els.metaFile.textContent = release.file;
  els.metaSha.textContent = release.sha256;
  els.stepFileName.textContent = release.file;
  els.changelogVersion.textContent = `v${release.version}`;
  renderChangelog(release);
  const hasExport = updateDownloadAvailability();
  if (hasExport) {
    setStatus("安装包信息已就绪，点击上方按钮开始下载。");
  } else {
    setStatus("正在等待播放器提供文件导出…");
  }
}

/** 宿主可能稍后才挂载 exportFiles，这里短暂轮询，挂载后自动恢复按钮。 */
function watchExportAvailability() {
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    const wasDisabled = els.downloadButton.disabled;
    const hasExport = updateDownloadAvailability();
    if (hasExport && state.release && wasDisabled && !state.busy) {
      setStatus("安装包信息已就绪，点击上方按钮开始下载。");
    }
    if (hasExport || tries >= 10) clearInterval(timer);
  }, 500);
}

function appendInline(parent, text) {
  const cleaned = String(text)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
  const parts = cleaned.split(/(\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = part.slice(2, -2);
      parent.append(strong);
    } else {
      parent.append(document.createTextNode(part));
    }
  }
}

function renderChangelog(release) {
  const container = els.changelog;
  container.replaceChildren();

  const blocks = Array.isArray(release.changelog) ? release.changelog : [];
  if (!blocks.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "该版本暂无更新说明。";
    container.append(empty);
    return;
  }

  let list = null;
  for (const block of blocks) {
    if (!block || !block.text) continue;
    if (block.type === "li") {
      if (!list) {
        list = document.createElement("ul");
        container.append(list);
      }
      const item = document.createElement("li");
      appendInline(item, block.text);
      list.append(item);
      continue;
    }

    list = null;
    const tag = block.type === "h3" ? "h3" : block.type === "h4" ? "h4" : "p";
    const node = document.createElement(tag);
    appendInline(node, block.text);
    container.append(node);
  }
}

/** 单文件版把元数据内嵌为 JSON 数据块；多文件版则读取 assets/release.json。 */
function readEmbeddedRelease() {
  const node = document.getElementById("release-meta");
  if (!node) return null;
  try {
    return JSON.parse(node.textContent);
  } catch {
    return null;
  }
}

/** 单文件版把安装包以 Base64 内嵌；多文件版返回空字符串。 */
function readEmbeddedPackage() {
  const node = document.getElementById("package-base64");
  if (!node) return "";
  return node.textContent.replace(/\s+/g, "");
}

async function loadRelease() {
  els.downloadButton.disabled = true;
  resetProgress();
  setStatus("正在读取安装包信息…");
  try {
    let release = readEmbeddedRelease();
    if (!release) {
      const response = await fetch(ASSET_DIR + "release.json");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      release = await response.json();
    }
    if (
      !release ||
      typeof release.version !== "string" ||
      typeof release.file !== "string" ||
      !Number.isFinite(release.size) ||
      typeof release.sha256 !== "string"
    ) {
      throw new Error("元数据格式不正确");
    }
    renderRelease(release);
  } catch (error) {
    state.release = null;
    els.versionBadge.textContent = "读取失败";
    els.metaVersion.textContent = "—";
    els.metaSize.textContent = "—";
    els.metaSizeBytes.textContent = "—";
    els.metaFile.textContent = "—";
    els.metaSha.textContent = "—";
    els.stepFileName.textContent = "安装包";
    els.changelog.replaceChildren();
    const tip = document.createElement("p");
    tip.className = "muted";
    tip.textContent = "未找到安装包元数据，请先运行构建脚本生成 assets/release.json。";
    els.changelog.append(tip);
    setStatus(`读取安装包信息失败：${error.message}`, "error");
    updateDownloadAvailability();
  }
}

/* ---------------------------- 下载流程 ---------------------------- */

function askConfirm(release) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    els.confirmDesc.textContent = `${release.file}（${formatBytes(release.size)}）已通过大小与 SHA-256 校验，将交给播放器保存。`;
    els.confirm.hidden = false;
    document.body.style.overflow = "hidden";
    els.confirmOk.focus();

    const cleanup = () => {
      els.confirm.hidden = true;
      document.body.style.overflow = "";
      els.confirmOk.removeEventListener("click", onOk);
      els.confirmCancel.removeEventListener("click", onCancel);
      els.confirm.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      if (previousFocus && typeof previousFocus.focus === "function") previousFocus.focus();
    };

    const finish = (value) => {
      cleanup();
      resolve(value);
    };

    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (event) => {
      if (event.target === els.confirm) finish(false);
    };
    const onKey = (event) => {
      if (event.key === "Escape") finish(false);
    };

    els.confirmOk.addEventListener("click", onOk);
    els.confirmCancel.addEventListener("click", onCancel);
    els.confirm.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
  });
}

async function sha256Hex(buffer) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error("当前环境不支持 SHA-256 校验");
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function readZipBlob(response, total) {
  if (!response.body || typeof response.body.getReader !== "function") {
    return response.blob();
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (total > 0) {
      setProgress(received / total);
      setStatus(`正在下载安装包… ${Math.min(100, Math.round((received / total) * 100))}%`);
    }
  }
  return new Blob(chunks, { type: "application/zip" });
}

/** 分块解码内嵌 Base64，避免一次性阻塞主线程，同时给出解码进度。 */
async function decodeEmbeddedPackage(base64, total) {
  const CHUNK = 1024 * 1024; // 1 MiB，必须能被 4 整除
  const parts = [];
  let done = 0;
  for (let offset = 0; offset < base64.length; offset += CHUNK) {
    const binary = atob(base64.slice(offset, offset + CHUNK));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    parts.push(bytes);
    done += bytes.length;
    if (total > 0) {
      const percent = Math.min(100, Math.round((done / total) * 100));
      setProgress(done / total);
      setStatus(`正在解压内嵌安装包… ${percent}%`);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return new Blob(parts, { type: "application/zip" });
}

async function saveLastDownload(release) {
  if (!state.storageAvailable) return false;
  const payload = JSON.stringify({
    version: release.version,
    size: release.size,
    at: new Date().toISOString(),
  });
  try {
    await queueWrite(() => hostApi().storageSet({ key: STORAGE_KEYS.last, value: payload }));
    renderLastDownload(payload);
    return true;
  } catch {
    return false;
  }
}

async function onDownload() {
  const release = state.release;
  if (!release || state.busy) return;

  const exportFiles = hostApi()?.exportFiles;
  if (typeof exportFiles !== "function") {
    setStatus("当前播放器未提供文件导出，请在 MOSS 中播放本作品。", "error");
    return;
  }

  state.busy = true;
  els.downloadButton.disabled = true;
  resetProgress();
  setProgress(0);

  try {
    setStatus("正在读取安装包…");
    let blob;
    const embedded = readEmbeddedPackage();
    if (embedded) {
      blob = await decodeEmbeddedPackage(embedded, release.size);
    } else {
      const response = await fetch(ASSET_DIR + encodeURIComponent(release.file));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      blob = await readZipBlob(response, release.size);
    }
    if (blob.size !== release.size) {
      throw new Error(`文件大小不一致（应为 ${release.size} 字节，实际 ${blob.size} 字节）`);
    }
    setProgress(1);

    setStatus("正在校验 SHA-256…");
    const buffer = await blob.arrayBuffer();
    const actual = await sha256Hex(buffer);
    if (actual.toLowerCase() !== release.sha256.toLowerCase()) {
      throw new Error("SHA-256 校验失败，安装包可能不完整");
    }

    const confirmed = await askConfirm(release);
    if (!confirmed) {
      setStatus("已取消保存。");
      return;
    }

    setStatus("正在请求播放器保存…");
    const file = new File([blob], release.file, { type: "application/zip" });
    const result = await exportFiles({ files: [file] });

    if (result && result.status === "downloadRequested") {
      setStatus("已提交下载请求，请在播放器面板中确认保存。", "success");
      const saved = await saveLastDownload(release);
      if (saved) setSaveStatus("下载记录已保存");
    } else {
      setStatus("已取消保存。");
    }
  } catch (error) {
    resetProgress();
    setStatus(`下载失败：${error.message}`, "error");
  } finally {
    state.busy = false;
    updateDownloadAvailability();
  }
}

/* ---------------------------- 启动 ---------------------------- */

els.themeToggle.addEventListener("click", onToggleTheme);
els.downloadButton.addEventListener("click", onDownload);

applyTheme(currentTheme());
loadRelease();
initStorage();
watchExportAvailability();
