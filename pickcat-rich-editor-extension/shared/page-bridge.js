/**
 * 页面主世界（MAIN world）请求桥。
 *
 * 站点会对改状态的请求校验 Origin，扩展 content script 发出的请求来源是
 * chrome-extension://，会被站点以 403 CROSS_SITE_REQUEST_FORBIDDEN 拒绝；
 * 发帖 / 回复还需要先完成站点的「提交准备」（工作量证明 + 密封信封）。
 *
 * 这里在页面自己的 JS 环境里执行 fetch / 提交准备，Origin 与 Cookie 都与站点原生请求一致。
 * 只通过 window.postMessage 与 content script 通信，不读取扩展权限。
 */
(function () {
  'use strict';
  if (window.__PCO_PAGE_BRIDGE__) return;
  window.__PCO_PAGE_BRIDGE__ = true;

  var API = '/api/v1';
  var SESSION_KEY = 'pickcat-session-notice';
  var WORK_PURPOSE = 'community-work';
  var textEncoder = new TextEncoder();

  // ---------------------------- 通用工具 ----------------------------

  function b64url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
  }

  /** 站点把当前会话标识缓存在 localStorage，写请求可以带上它做会话一致性校验 */
  function readSessionRef() {
    try {
      var raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return '';
      var data = JSON.parse(raw);
      if (!data || typeof data.sessionRef !== 'string' || !data.sessionRef) return '';
      if (data.state === 'logged-out') return '';
      return data.sessionRef;
    } catch (e) {
      return '';
    }
  }

  function buildHeaders(extra) {
    var headers = new Headers();
    headers.set('Accept', 'application/json');
    if (extra) {
      Object.keys(extra).forEach(function (name) {
        if (extra[name] !== undefined && extra[name] !== null) headers.set(name, extra[name]);
      });
    }
    var ref = readSessionRef();
    if (ref && !headers.has('X-Expected-Session-Ref')) headers.set('X-Expected-Session-Ref', ref);
    return headers;
  }

  /** 在页面上下文发起请求，返回原始状态码与文本，交给 content script 统一解析 */
  async function rawFetch(path, method, headers, body, options) {
    var opts = options || {};
    var h = buildHeaders(headers);
    var payload;
    if (body !== undefined && body !== null) {
      h.set('Content-Type', 'application/json');
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    var res = await fetch(path, {
      method: method,
      credentials: 'include',
      headers: h,
      body: payload,
      redirect: 'error',
      cache: opts.noStore ? 'no-store' : 'default'
    });
    var text = await res.text();
    return { status: res.status, text: text };
  }

  // ---------------------------- 提交准备：密封信封 ----------------------------

  async function getWorkContext() {
    var res = await rawFetch(API + '/client-request-context?purpose=' + encodeURIComponent(WORK_PURPOSE),
      'GET', null, undefined, { noStore: true });
    if (res.status >= 400) throw new Error('获取提交准备失败（HTTP ' + res.status + '）');
    var data = null;
    try { data = res.text ? JSON.parse(res.text) : null; } catch (e) { data = null; }
    if (!data || !data.challenge || !data.publicKey) throw new Error('提交准备上下文无效');
    return data;
  }

  /** 用指定上下文把请求描述封装成站点可解开的 JWE（RSA-OAEP-256 + A256GCM） */
  async function sealEnvelope(payload, ctx) {
    var context = ctx || await getWorkContext();
    var header = { alg: 'RSA-OAEP-256', enc: 'A256GCM', kid: context.publicKey.kid };
    var protectedB64 = b64url(textEncoder.encode(JSON.stringify(header)));

    var key = await crypto.subtle.importKey(
      'jwk', context.publicKey,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false, ['encrypt']
    );
    var envelope = Object.assign({ challenge: context.challenge }, payload);
    var cek = crypto.getRandomValues(new Uint8Array(32));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
    var sealed = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv, additionalData: textEncoder.encode(protectedB64), tagLength: 128 },
      aesKey,
      textEncoder.encode(JSON.stringify(envelope))
    ));
    var ciphertext = sealed.slice(0, sealed.length - 16);
    var tag = sealed.slice(sealed.length - 16);
    var encryptedKey = new Uint8Array(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, cek));

    return [
      protectedB64,
      b64url(encryptedKey),
      b64url(iv),
      b64url(ciphertext),
      b64url(tag)
    ].join('.');
  }

  // ---------------------------- 提交准备：工作量证明 ----------------------------

  var workerUrlPromise = null;

  /** 从页面已加载的站点脚本里找出当前的 work-solver worker 地址（文件名带构建哈希） */
  function findWorkerUrl() {
    if (workerUrlPromise) return workerUrlPromise;
    workerUrlPromise = (async function () {
      var loaded = performance.getEntriesByType('resource')
        .map(function (item) { return item.name; })
        .filter(function (name) { return /work-solver\.worker-[^/]+\.js$/u.test(name); });
      if (loaded.length) return loaded[0];

      var candidates = [];
      document.querySelectorAll('link[rel="modulepreload"], script[src]').forEach(function (el) {
        var url = el.href || el.src;
        if (url && /\/_nuxt\/[^/]+\.js$/u.test(url)) candidates.push(url);
      });
      // 提交逻辑所在的脚本体积最小、且一定引用了 worker，优先找它
      candidates.sort(function (a, b) {
        return (a.indexOf('/kJ-') >= 0 ? -1 : 0) - (b.indexOf('/kJ-') >= 0 ? -1 : 0);
      });
      var limit = Math.min(candidates.length, 24);
      for (var i = 0; i < limit; i += 1) {
        try {
          var res = await fetch(candidates[i], { credentials: 'include' });
          if (!res.ok) continue;
          var text = await res.text();
          var match = /work-solver\.worker-[A-Za-z0-9_-]+\.js/u.exec(text);
          if (match) return new URL(match[0], candidates[i]).href;
        } catch (e) { /* 单个脚本失败继续找下一个 */ }
      }
      throw new Error('无法找到提交准备脚本，请刷新页面后重试');
    })();
    return workerUrlPromise;
  }

  /** 用站点自己的 worker 解工作量证明，返回 answers */
  async function solveWork(ticket, budgetMs) {
    var workerUrl = await findWorkerUrl();
    return new Promise(function (resolve, reject) {
      var worker;
      try {
        worker = new Worker(workerUrl, { type: 'module' });
      } catch (e) {
        reject(new Error('提交准备启动失败，请刷新页面后重试'));
        return;
      }
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        worker.terminate();
        reject(new Error('提交准备超时，请重试'));
      }, Math.max(1000, budgetMs));

      worker.onmessage = function (event) {
        var data = event && event.data;
        if (!data || done) return;
        if (data.type === 'progress') return;
        if (data.type === 'complete') {
          done = true;
          clearTimeout(timer);
          worker.terminate();
          if (!Array.isArray(data.answers) || data.answers.length !== 8) {
            reject(new Error('提交准备返回无效结果'));
            return;
          }
          resolve(data.answers);
          return;
        }
        if (data.type === 'error') {
          done = true;
          clearTimeout(timer);
          worker.terminate();
          reject(new Error(data.message || data.code || '提交准备失败，请重试'));
        }
      };
      worker.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.terminate();
        reject(new Error('提交准备通信失败，请重试'));
      };
      worker.postMessage({ ticket: ticket, remainingMs: budgetMs });
    });
  }

  /**
   * 按站点顺序准备一次提交：
   * 1. 取上下文并把「动作 + 请求」密封后发到 /work-challenges；
   * 2. 若返回挑战则解工作量证明；
   * 3. 再取一次上下文，把挑战回执密封成真正请求要带的 X-PickCat-Work 头。
   */
  async function prepareWork(descriptor) {
    var startedAt = performance.now();
    var firstCtx = await getWorkContext();
    var sealed = await sealEnvelope({
      method: 'POST',
      path: '/work-challenges',
      idempotencyKey: descriptor.idempotencyKey,
      input: descriptor
    }, firstCtx);
    var res = await rawFetch(API + '/work-challenges', 'POST',
      { 'Idempotency-Key': descriptor.idempotencyKey }, { payload: sealed });
    if (res.status >= 400) {
      var err = new Error('提交准备失败（HTTP ' + res.status + '）');
      err.status = res.status;
      err.text = res.text;
      throw err;
    }
    var result = null;
    try { result = res.text ? JSON.parse(res.text) : null; } catch (e) { result = null; }
    if (!result || !result.kind) throw new Error('提交准备返回无效结果');
    if (result.kind === 'receipt') throw new Error('站点返回了旧的提交回执，请重新发送');

    var proof = '';
    if (result.kind === 'challenge') {
      var challenge = result.challenge || {};
      if (!challenge.ticket) throw new Error('提交准备返回无效挑战');
      var budget = Math.min(300000, Number(challenge.expiresAtMs) - Number(result.serverTimeMs)) -
        (performance.now() - startedAt);
      if (!Number.isFinite(budget) || budget <= 0) throw new Error('提交准备已过期，请重试');
      var answers = await solveWork(challenge.ticket, budget);
      proof = b64url(textEncoder.encode(JSON.stringify({ ticket: challenge.ticket, answers: answers })));
    }

    var secondCtx = await getWorkContext();
    return sealEnvelope({
      method: 'POST',
      path: '/posts',
      idempotencyKey: descriptor.idempotencyKey,
      input: proof ? { proof: proof } : {}
    }, secondCtx);
  }

  /** 发布回复：先做提交准备，再带上 X-PickCat-Work 发送正文 */
  async function postReply(body, idempotencyKey) {
    var descriptor = { action: 'REPLY_CREATE', request: body, idempotencyKey: idempotencyKey };
    var work = await prepareWork(descriptor);
    return rawFetch(API + '/posts', 'POST', {
      'Idempotency-Key': idempotencyKey,
      'X-PickCat-Work': work
    }, body);
  }

  // ---------------------------- 与 content script 通信 ----------------------------

  window.addEventListener('message', async function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.__pco_bridge !== 'request' || typeof data.id !== 'string') return;

    function reply(payload) {
      window.postMessage(Object.assign({ __pco_bridge: 'result', id: data.id, token: data.token }, payload),
        location.origin);
    }

    try {
      if (data.action === 'fetch') {
        reply(await rawFetch(data.path, data.method, data.headers, data.body));
      } else if (data.action === 'post-reply') {
        reply(await postReply(data.body, data.idempotencyKey));
      } else {
        reply({ error: '未知的页面桥操作' });
      }
    } catch (err) {
      reply({
        error: (err && (err.message || String(err))) || '请求失败',
        status: (err && err.status) || 0,
        text: (err && err.text) || ''
      });
    }
  });

})();
