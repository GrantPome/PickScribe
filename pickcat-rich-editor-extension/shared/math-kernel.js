/**
 * PickScribe 公式内核（自研，非第三方编辑器）
 *
 * 为什么自研：
 *   1. 站点只做 TeX→HTML 单向渲染，KaTeX 产物里没有任何源码位置信息（实测：0 个 position/index 属性），
 *      所以「渲染结果 ↔ 源码位置」只能自己建。
 *   2. 最终提交的仍然是 `$...$` / `$$...$$`，TeX 必须是唯一真源；
 *      引入 MathLive 这类富文本公式内核会多出一棵可编辑语法树，与 Markdown 双向同步打架。
 *
 * 本文件提供四件事：
 *   tokenize / parse     —— 把 TeX 解析成带源码区间（start/end）的语法树
 *   renderTo             —— 用站点同款 KaTeX 渲染，失败时降级为原文
 *   align                —— 把语法树节点与 KaTeX 输出的 DOM 逐项对齐（顺序 + 文本双重校验）
 *   pointToOffset        —— 公式预览里的一次点击 → 源码偏移（供「点哪改哪」使用）
 *
 * 设计约束：不改站点渲染结果、不往 DOM 里塞自定义属性到站点正文，只在编辑器自己的预览区里使用。
 */
(function () {
  'use strict';

  if (window.PickScribeMath) return;

  // ============================ 1. 命令分类 ============================

  /** 取一个参数的命令（\text 系列读原文，其余按公式解析） */
  const ONE_ARG = new Set([
    'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathbb', 'mathcal', 'mathfrak', 'boldsymbol',
    'overline', 'underline', 'hat', 'widehat', 'bar', 'vec', 'tilde', 'widetilde', 'dot', 'ddot',
    'breve', 'check', 'acute', 'grave', 'boxed', 'cancel', 'mathop', 'mathrel', 'mathbin', 'mathord',
    'mathopen', 'mathclose', 'mathpunct', 'phantom', 'hphantom', 'vphantom', 'mathstrut', 'fbox',
    'underbrace', 'overbrace', 'stackrel'
  ]);

  /** 取两个参数的命令 */
  const TWO_ARG = new Set([
    'frac', 'dfrac', 'tfrac', 'cfrac', 'binom', 'dbinom', 'tbinom',
    'overset', 'underset', 'textcolor', 'colorbox', 'raisebox', 'rule'
  ]);

  /** 读原文（不按公式解析）的命令 */
  const RAW_ARG = new Set([
    'text', 'textrm', 'textbf', 'textit', 'textsf', 'texttt', 'mbox', 'hbox', 'operatorname'
  ]);

  /** 只影响间距/样式的命令：不产生独立字形，对齐时直接跳过 */
  const IGNORED = new Set([
    'displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle', 'limits', 'nolimits',
    'notag', 'nonumber', 'left.', 'mathstrut'
  ]);

  /** 间距命令 */
  const SPACING = new Set([
    ',', ';', ':', '!', ' ', 'quad', 'qquad', 'enspace', 'thinspace', 'medspace',
    'thickspace', 'negthinspace', 'hfill', 'hspace', 'vspace', 'kern'
  ]);

  // ============================ 2. 词法分析 ============================

  /**
   * 切分为 token，并保留每个 token 在源码中的 [s, e) 区间。
   * 类型：cmd（\命令）、char（单字符）、open/close（花括号）、script（^ _）、
   *       bracket（[ ]）、align（&）、space（空白）
   */
  function tokenize(tex) {
    const src = String(tex == null ? '' : tex);
    const out = [];
    let i = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') {
        if (src[i + 1] === '\\') {
          out.push({ t: 'cmd', v: '\\', s: i, e: i + 2 });
          i += 2;
          continue;
        }
        const rest = src.slice(i + 1);
        const m = rest.match(/^[A-Za-z]+/);
        if (m) {
          out.push({ t: 'cmd', v: m[0], s: i, e: i + 1 + m[0].length });
          i += 1 + m[0].length;
          continue;
        }
        if (i + 1 >= src.length) {
          out.push({ t: 'char', v: '\\', s: i, e: i + 1 });
          i += 1;
          continue;
        }
        out.push({ t: 'cmd', v: src[i + 1], s: i, e: i + 2 });
        i += 2;
        continue;
      }
      if (c === '{') { out.push({ t: 'open', v: c, s: i, e: i + 1 }); i++; continue; }
      if (c === '}') { out.push({ t: 'close', v: c, s: i, e: i + 1 }); i++; continue; }
      if (c === '^' || c === '_') { out.push({ t: 'script', v: c, s: i, e: i + 1 }); i++; continue; }
      if (c === '&') { out.push({ t: 'align', v: c, s: i, e: i + 1 }); i++; continue; }
      if (c === '[' || c === ']') { out.push({ t: 'bracket', v: c, s: i, e: i + 1 }); i++; continue; }
      if (/\s/.test(c)) { out.push({ t: 'space', v: c, s: i, e: i + 1 }); i++; continue; }
      out.push({ t: 'char', v: c, s: i, e: i + 1 });
      i++;
    }
    return out;
  }

  // ============================ 3. 语法分析 ============================

  /**
   * 解析 TeX 为语法树。每个节点都带 start/end（源码区间）。
   * 解析是「尽力而为」的：遇到不认识的写法当作单个原子保留，绝不抛异常。
   */
  function parse(tex) {
    const src = String(tex == null ? '' : tex);
    const toks = tokenize(src);
    let i = 0;

    const at = () => toks[i];
    const node = (o) => Object.assign({ start: 0, end: 0 }, o);

    /** 读到配对的花括号内容（原文，不解析）；返回 { text, start, end } */
    function readRawGroup() {
      if (!at() || at().t !== 'open') return null;
      const start = at().s;
      i++;
      let depth = 1;
      let text = '';
      let last = start + 1;
      while (i < toks.length) {
        const t = toks[i];
        if (t.t === 'open') depth++;
        else if (t.t === 'close') {
          depth--;
          if (depth === 0) {
            i++;
            return { text, start, end: t.e };
          }
        }
        if (depth > 0) {
          text += src.slice(t.s, t.e);
          last = t.e;
        }
        i++;
      }
      return { text, start, end: last };
    }

    /** 读一个参数：花括号 → 组；否则单个单元 */
    function readArg() {
      const t = at();
      if (!t) return null;
      if (t.t === 'open') return parseGroup();
      if (t.t === 'script') return null;
      return parseUnit();
    }

    function parseGroup() {
      const open = at();
      i++;
      const children = parseExpr('close');
      const end = i > 0 ? toks[i - 1].e : open.e;
      return node({ type: 'group', start: open.s, end, children, tex: src.slice(open.s, end) });
    }

    /** 解析一个「单元」：原子 / 组 / 命令；不处理上下标 */
    function parseUnit() {
      const t = at();
      if (!t) return null;

      if (t.t === 'open') return parseGroup();
      if (t.t === 'close') { i++; return null; }
      if (t.t === 'align') { i++; return node({ type: 'atom', kind: 'char', name: '&', start: t.s, end: t.e, tex: '&', leaf: true }); }
      if (t.t === 'bracket') { i++; return node({ type: 'atom', kind: 'char', name: t.v, start: t.s, end: t.e, tex: t.v, leaf: true }); }
      if (t.t === 'char') { i++; return node({ type: 'atom', kind: 'char', name: t.v, start: t.s, end: t.e, tex: t.v, leaf: true }); }

      // 命令
      const name = t.v;
      i++;

      if (RAW_ARG.has(name)) {
        const g = readRawGroup();
        const end = g ? g.end : t.e;
        return node({ type: 'text', text: g ? g.text : '', start: t.s, end, tex: src.slice(t.s, end), leaf: true });
      }

      if (name === 'sqrt') {
        // \sqrt[n]{x}
        let index = null;
        if (at() && at().t === 'bracket') {
          const bs = at().s;
          i++;
          const inner = [];
          while (at() && !(at().t === 'bracket' && at().v === ']')) {
            const u = parseUnit();
            if (u) inner.push(u);
          }
          const be = at() ? at().e : bs;
          if (at()) i++;
          index = node({ type: 'group', start: bs, end: be, children: inner, tex: src.slice(bs, be) });
        }
        const body = readArg();
        const end = body ? body.end : t.e;
        const kids = [];
        if (index) kids.push(index);
        if (body) kids.push(body);
        return node({ type: 'sqrt', start: t.s, end, children: kids, tex: src.slice(t.s, end) });
      }

      if (name === 'left') {
        // \left( ... \right)
        const openTok = at();
        const delimOpen = openTok
          ? node({ type: 'atom', kind: 'char', name: openTok.v, start: openTok.s, end: openTok.e, tex: src.slice(openTok.s, openTok.e), leaf: true })
          : null;
        if (openTok) i++;
        const children = parseExpr('right');
        let delimClose = null;
        let end = children.length ? children[children.length - 1].end : t.e;
        if (at() && at().t === 'cmd' && at().v === 'right') {
          i++;
          const closeTok = at();
          if (closeTok && closeTok.t !== 'open' && closeTok.t !== 'close') {
            delimClose = node({ type: 'atom', kind: 'char', name: closeTok.v, start: closeTok.s, end: closeTok.e, tex: src.slice(closeTok.s, closeTok.e), leaf: true });
            end = closeTok.e;
            i++;
          }
        }
        const kids = [];
        if (delimOpen) kids.push(delimOpen);
        kids.push(...children);
        if (delimClose) kids.push(delimClose);
        return node({ type: 'delim', start: t.s, end, children: kids, tex: src.slice(t.s, end) });
      }

      if (name === 'begin') {
        const envName = readRawGroup();
        const env = envName ? envName.text.trim() : '';
        // 扫到配对的 \end{env}，整体作为一个不可细分单元（环境内部排版由 KaTeX 决定，逐 token 对齐没有意义）
        let depth = 1;
        let end = envName ? envName.end : t.e;
        while (i < toks.length) {
          const tk = toks[i];
          if (tk.t === 'cmd' && tk.v === 'begin') depth++;
          if (tk.t === 'cmd' && tk.v === 'end') {
            depth--;
            if (depth === 0) {
              i++;
              const g = readRawGroup();
              end = g ? g.end : tk.e;
              break;
            }
          }
          end = tk.e;
          i++;
        }
        return node({ type: 'env', env, start: t.s, end, tex: src.slice(t.s, end), leaf: true });
      }

      if (name === 'end') {
        readRawGroup();
        return null;
      }

      if (SPACING.has(name)) {
        const g = (name === 'hspace' || name === 'vspace' || name === 'kern') ? readRawGroup() : null;
        return node({ type: 'space', start: t.s, end: g ? g.end : t.e, tex: src.slice(t.s, g ? g.end : t.e), leaf: false });
      }

      if (IGNORED.has(name)) {
        return node({ type: 'ignore', start: t.s, end: t.e, tex: src.slice(t.s, t.e), leaf: false });
      }

      if (TWO_ARG.has(name)) {
        const a1 = readArg();
        const a2 = readArg();
        const end = (a2 || a1) ? (a2 || a1).end : t.e;
        const kids = [];
        if (a1) kids.push(a1);
        if (a2) kids.push(a2);
        return node({
          type: (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') ? 'frac' : 'cmd2',
          name,
          start: t.s,
          end,
          children: kids,
          num: kids[0] || null,
          den: kids[1] || null,
          tex: src.slice(t.s, end)
        });
      }

      if (ONE_ARG.has(name)) {
        const arg = readArg();
        const end = arg ? arg.end : t.e;
        return node({ type: 'cmd1', name, start: t.s, end, children: arg ? [arg] : [], tex: src.slice(t.s, end) });
      }

      // 普通原子命令：\alpha \sum \le \frac 之外的都按原子处理
      return node({ type: 'atom', kind: 'cmd', name, start: t.s, end: t.e, tex: src.slice(t.s, t.e), leaf: true });
    }

    /** 解析表达式，直到 stop（'close' 或 'right'） */
    function parseExpr(stop) {
      const nodes = [];
      while (i < toks.length) {
        const t = toks[i];
        if (t.t === 'close') {
          if (stop === 'close') i++;
          else i++;
          break;
        }
        if (t.t === 'cmd' && stop === 'right' && t.v === 'right') break;
        if (t.t === 'cmd' && stop === 'env' && t.v === 'end') break;
        if (t.t === 'space') { i++; continue; }
        if (t.t === 'script') {
          // 孤立的上下标：把参数本身当作节点
          i++;
          const arg = readArg();
          if (arg) nodes.push(arg);
          continue;
        }
        const unit = parseUnit();
        if (!unit) {
          if (i < toks.length) { i++; continue; }
          break;
        }
        nodes.push(attachScripts(unit));
      }
      return nodes;
    }

    /** 给单元挂上 ^ / _ 上下标 */
    function attachScripts(base) {
      let n = base;
      while (i < toks.length && toks[i].t === 'script') {
        const tok = toks[i];
        i++;
        const arg = readArg();
        const isSup = tok.v === '^';
        const end = arg ? arg.end : tok.e;
        n = node({
          type: 'supsub',
          start: n.start,
          end,
          base: n,
          sup: isSup ? arg : null,
          sub: isSup ? null : arg,
          tex: src.slice(n.start, end)
        });
      }
      return n;
    }

    const children = parseExpr(null);
    return {
      type: 'root',
      start: 0,
      end: src.length,
      children,
      tex: src
    };
  }

  // ============================ 4. 渲染 ============================

  const RENDER_OPTIONS = { throwOnError: false, strict: false, trust: false, output: 'html' };

  /**
   * 渲染到目标节点。
   * 返回 { ok, error }；KaTeX 未就绪或语法错误时降级为等宽原文，不影响编辑。
   */
  function renderTo(el, tex, opts) {
    if (!el) return { ok: false };
    const display = !!(opts && opts.display);
    const katex = window.katex;
    el.textContent = '';
    el.removeAttribute('data-math-error');
    el.removeAttribute('data-math-invalid');
    el.removeAttribute('title');

    if (!katex || typeof katex.render !== 'function') {
      el.textContent = tex;
      el.setAttribute('data-math-error', 'no-katex');
      return { ok: false, error: 'KaTeX 未加载' };
    }

    const options = Object.assign({}, RENDER_OPTIONS, {
      displayMode: display,
      output: (opts && opts.output) || RENDER_OPTIONS.output
    });

    try {
      katex.render(tex, el, options);
      // throwOnError:false 时语法错误不会抛异常，而是渲染出一个 .katex-error（红色内联提示）。
      // 这里把它识别出来上报，调用方才能提示「这条公式写法有问题」，同时保留局部渲染。
      const bad = el.querySelector ? el.querySelector('.katex-error') : null;
      if (bad) {
        const msg = bad.getAttribute('title') || '公式语法错误';
        el.setAttribute('data-math-invalid', '1');
        el.setAttribute('title', msg);
        return { ok: false, invalid: true, error: msg };
      }
      return { ok: true };
    } catch (err) {
      el.textContent = tex;
      el.setAttribute('data-math-error', 'parse');
      el.setAttribute('title', err && err.message ? err.message : '公式语法错误');
      return { ok: false, error: err && err.message ? err.message : '公式语法错误' };
    }
  }

  /** 只返回 HTML 字符串（符号面板按钮用），失败返回空串 */
  function renderHtml(tex, display) {
    const katex = window.katex;
    if (!katex || typeof katex.renderToString !== 'function') return '';
    try {
      return katex.renderToString(tex, Object.assign({}, RENDER_OPTIONS, { displayMode: !!display }));
    } catch (e) {
      return '';
    }
  }

  // ============================ 4.1 渲染统一层 ============================

  /**
   * 为什么需要统一层：
   *   同一个 TeX 在三个地方出现——编辑器富文本、浮层正文、审查预览。
   *   如果各自写一遍「取 TeX → KaTeX → 降级」，就会出现三种排版、三种错误提示，
   *   而且 KaTeX 渲染后 textContent 会被污染（MathML 注解 + 可视层叠加），
   *   谁忘了用 data-tex 谁就把公式写坏。
   *
   * 统一层的约定：
   *   - 只在元素上读写 data-tex，绝不用渲染后的 textContent 当源码；
   *   - 失败一律降级为原文 + data-math-error，不抛异常、不吞掉整段正文；
   *   - 排版规则集中在下面的 SHARED_CSS 里，行内不换行、块级可横向滚动。
   */

  const SHARED_CSS = [
    // 行内公式过长时在自己的盒子里横向滚动，窄容器（浮层、手机宽度）里不会把正文撑破
    '.pcs-math-inline{display:inline-block;max-width:100%;vertical-align:middle;overflow-x:auto;overflow-y:hidden;}',
    '.pcs-math-inline .katex{white-space:nowrap;}',
    '.pcs-math-inline::-webkit-scrollbar{height:4px;}',
    '.pcs-math-block{display:block;max-width:100%;overflow-x:auto;overflow-y:hidden;padding:.15em 0;}',
    '.pcs-math-block .katex-display{margin:.45em 0;}',
    '.pcs-math-block::-webkit-scrollbar{height:6px;}',
    '.pcs-math-block::-webkit-scrollbar-thumb{background:rgba(120,120,120,.35);border-radius:var(--ps-r-pill);}',
    '.pcs-math-raw{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-all;}',
    '.pcs-math-inline[data-math-error],.pcs-math-block[data-math-error]{color:#e5484d;}',
    /* 暗色：文字颜色一律继承宿主，只调滚动条与错误色的对比度（错误红在深底上偏暗） */
    '@media (prefers-color-scheme:dark){',
    '.pcs-math-inline::-webkit-scrollbar-thumb,.pcs-math-block::-webkit-scrollbar-thumb{background:rgba(200,200,200,.3);}',
    '.pcs-math-inline[data-math-error],.pcs-math-block[data-math-error]{color:#ff6b6b;}',
    '}',
    'html[data-theme="dark"] .pcs-math-inline[data-math-error],html[data-theme="dark"] .pcs-math-block[data-math-error],',
    'html.dark .pcs-math-inline[data-math-error],html.dark .pcs-math-block[data-math-error]{color:#ff6b6b;}',
    'html[data-theme="dark"] .pcs-math-inline::-webkit-scrollbar-thumb,html[data-theme="dark"] .pcs-math-block::-webkit-scrollbar-thumb{background:rgba(200,200,200,.3);}'
  ].join('\n');

  let stylesInjected = false;

  /** 每个 frame 只注入一次共享排版样式 */
  function injectStyles() {
    if (stylesInjected || typeof document === 'undefined' || !document.head) return;
    stylesInjected = true;
    if (document.getElementById('pcs-math-style')) return;
    const style = document.createElement('style');
    style.id = 'pcs-math-style';
    style.textContent = SHARED_CSS;
    document.head.appendChild(style);
  }

  /**
   * 取元素上的 TeX 原文。
   * 优先级：data-tex（渲染后依然可靠）> textContent（只有未渲染时才是原文）
   */
  function mathTexOf(el) {
    if (!el) return '';
    const attr = el.getAttribute('data-tex');
    if (attr != null) return attr;
    return (el.textContent || '').trim();
  }

  /**
   * 批量渲染一个容器内所有未渲染的公式。
   * 编辑器、浮层、审查预览都走这里，保证行为与观感一致。
   *
   * opts.selector     公式元素选择器（默认 '.math'，即站点输出）
   * opts.markAttr     渲染标记属性（避免重复渲染）
   * opts.output       KaTeX 输出模式：'html'（编辑器，轻量）/ 'htmlAndMathml'（浮层，保留可复制的 TeX 注解）
   * opts.displayByClass  true 时按 .pcr-math-block 类判断块级，否则按 DIV 标签
   * opts.onError      单个公式失败后的回调（可选）
   * 返回本次实际渲染的数量
   */
  function renderScope(root, opts) {
    if (!root || !root.querySelectorAll) return 0;
    const o = opts || {};
    const selector = o.selector || '.math';
    const markAttr = o.markAttr || 'data-pcs-math';
    const nodes = [];
    if (root.nodeType === 1 && root.matches && root.matches(selector) && !root.hasAttribute(markAttr)) {
      nodes.push(root);
    }
    Array.prototype.push.apply(nodes, root.querySelectorAll(selector + ':not([' + markAttr + '])'));
    if (!nodes.length) return 0;
    injectStyles();

    let count = 0;
    nodes.forEach((el) => {
      el.setAttribute(markAttr, '');
      // 已经是 KaTeX 产物就跳过，避免二次渲染把结构冲掉
      if (el.querySelector && el.querySelector('.katex')) return;
      const tex = mathTexOf(el);
      if (!tex) return;
      const display = o.displayByClass
        ? (el.classList && el.classList.contains('pcr-math-block'))
        : (el.tagName === 'DIV');
      el.setAttribute('data-tex', tex);
      if (el.classList) el.classList.add(display ? 'pcs-math-block' : 'pcs-math-inline');
      // 调用方在这里补自己的标记（编辑器要设 contenteditable、浮层要加自己的类）
      if (typeof o.before === 'function') o.before(el, display);
      const res = renderTo(el, tex, { display, output: o.output });
      if (!res.ok) {
        // 语法错误保留 KaTeX 的局部红色提示；只有彻底渲染不出来才降级成原文
        if (!res.invalid && el.classList) el.classList.add('pcs-math-raw');
        if (typeof o.onError === 'function') o.onError(el, res.error, !!res.invalid);
      }
      count++;
    });
    return count;
  }

  // ============================ 5. 语法树 → 渲染单元序列 ============================

  /**
   * 生成「按 KaTeX 输出顺序」的墨迹单元列表。
   * 关键实测结论（见开发记录）：
   *   - 分数：KaTeX 先输出分母、再输出分子；
   *   - 上下标：先底数，再下标，再上标；
   *   - 重复/间距类命令不产生带字形的单元。
   */
  function inkUnits(ast) {
    const out = [];
    (function walk(n) {
      if (!n) return;
      switch (n.type) {
        case 'root':
        case 'group':
        case 'delim':
        case 'cmd1':
        case 'cmd2':
          (n.children || []).forEach(walk);
          break;
        case 'supsub':
          walk(n.base);
          walk(n.sub);
          walk(n.sup);
          break;
        case 'frac':
          walk(n.den);
          walk(n.num);
          break;
        case 'sqrt':
          (n.children || []).forEach(walk);
          break;
        case 'text':
          out.push({ node: n, text: n.text || '' });
          break;
        case 'env':
          // 环境（aligned / cases / matrix）内部是表格排版，逐 token 顺序与源码顺序不一致；
          // 渲染层同样把整张表当成一个单元（见 domInk），这里保持一一对应
          out.push({ node: n, text: '' });
          break;
        default:
          if (n.leaf) out.push({ node: n, text: n.kind === 'char' ? n.name : '' });
      }
    })(ast);
    return out;
  }

  // ============================ 6. 渲染结果 → 墨迹单元序列 ============================

  /** KaTeX 内部的结构件，不承载字形，对齐时必须剔除；vlist 系列是容器，必须继续向下走 */
  const STRUCTURAL = /(^|\s)(pstrut|vlist-s|frac-line|delimsizing|sqrt-sign|sqrt-line|hide-tail|mspace|nulldelimiter|strut)(\s|$)/;

  function domInk(rootEl) {
    const out = [];
    if (!rootEl) return out;
    const walk = (n) => {
      if (!n || n.nodeType !== 1) return;
      const cls = n.getAttribute ? (n.getAttribute('class') || '') : '';
      if (cls.indexOf('katex-mathml') !== -1) return;
      // 表格环境（aligned / cases / matrix）整体当一个单元，不进去逐格对齐
      if (/(^|\s)mtable(\s|$)/.test(cls)) {
        out.push({ el: n, text: '', env: true });
        return;
      }
      if (STRUCTURAL.test(cls)) return;
      const kids = n.children;
      if (!kids || !kids.length) {
        const t = (n.textContent || '').replace(/\u200b/g, '').trim();
        if (t) out.push({ el: n, text: t });
        return;
      }
      for (let k = 0; k < kids.length; k++) walk(kids[k]);
    };
    // 只看可视层（.katex-html），跳过 MathML 层
    const html = rootEl.querySelector ? (rootEl.querySelector('.katex-html') || rootEl) : rootEl;
    const kids = html.children || [];
    for (let k = 0; k < kids.length; k++) walk(kids[k]);
    return out;
  }

  // ============================ 7. 对齐 ============================

  /** 文本校验：空字符串表示「通配」（命令类节点无法预知渲染出的字形） */
  function textMatches(expect, actual) {
    if (!expect) return true;
    if (!actual) return false;
    const e = String(expect).trim();
    const a = String(actual).trim();
    if (!e) return true;
    if (!a) return false;
    if (a.indexOf(e[0]) !== -1) return true;
    if (e.indexOf(a[0]) !== -1) return true;
    return false;
  }

  /**
   * 把语法树与 KaTeX 渲染结果逐项对齐。
   * 返回：
   *   pairs       [{ node, el }]      节点 → 渲染元素的映射
   *   confidence  0~1                 对齐可信度（低时前端应关闭「点哪改哪」）
   *   byNode      Map(node → el)
   */
  function align(ast, rootEl) {
    const astUnits = inkUnits(ast);
    const domUnits = domInk(rootEl);
    const pairs = [];
    let ai = 0;
    let di = 0;

    while (ai < astUnits.length && di < domUnits.length) {
      const a = astUnits[ai];
      const d = domUnits[di];
      if (textMatches(a.text, d.text)) {
        pairs.push({ node: a.node, el: d.el });
        ai++;
        di++;
        continue;
      }
      // 当前渲染单元与下一个语法单元匹配 → 说明渲染层多出一个元素（装饰、定界符等）
      if (ai + 1 < astUnits.length && textMatches(astUnits[ai + 1].text, d.text)) {
        di++;
        continue;
      }
      // 当前语法单元在渲染层没有独立元素（空组等）→ 跳过它
      if (di + 1 < domUnits.length && textMatches(a.text, domUnits[di + 1].text)) {
        ai++;
        continue;
      }
      // 无法判定时按位置兜底，保证后续还能继续对齐
      pairs.push({ node: a.node, el: d.el });
      ai++;
      di++;
    }

    const byNode = new Map();
    pairs.forEach((p) => byNode.set(p.node, p.el));

    const denom = Math.max(astUnits.length, domUnits.length, 1);
    const confidence = pairs.length / denom;

    return { pairs, byNode, confidence, astUnits, domUnits };
  }

  /** 取节点在页面上的矩形：优先用自身映射，其次用子节点矩形的并集 */
  function rectOf(aligned, node) {
    if (!aligned || !node) return null;
    const own = aligned.byNode.get(node);
    if (own && own.isConnected) {
      const r = own.getBoundingClientRect();
      if (r.width || r.height) return r;
    }
    let box = null;
    (function walk(n) {
      if (!n) return;
      const el = aligned.byNode.get(n);
      if (el && el.isConnected) {
        const r = el.getBoundingClientRect();
        if (r.width || r.height) {
          if (!box) box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
          else {
            box.left = Math.min(box.left, r.left);
            box.top = Math.min(box.top, r.top);
            box.right = Math.max(box.right, r.right);
            box.bottom = Math.max(box.bottom, r.bottom);
          }
        }
        return;
      }
      const kids = n.children || (n.base ? [n.base] : []);
      kids.forEach(walk);
      if (n.num) walk(n.num);
      if (n.den) walk(n.den);
      if (n.sup) walk(n.sup);
      if (n.sub) walk(n.sub);
    })(node);
    return box;
  }

  /**
   * 预览区一次点击 → 源码偏移。
   * 命中某个墨迹单元后按左右半区决定落在该片段前还是后，做出「光标感」。
   */
  function pointToOffset(aligned, x, y) {
    if (!aligned || !aligned.pairs.length) return null;
    let best = null;
    aligned.pairs.forEach((p) => {
      const el = p.el;
      if (!el || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      const dx = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0);
      const dy = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      const dist = dx * dx + dy * dy;
      if (!best || dist < best.dist) best = { dist, node: p.node, rect: r };
    });
    if (!best) return null;
    const n = best.node;
    const mid = best.rect.left + best.rect.width / 2;
    return {
      node: n,
      offset: x > mid ? n.end : n.start,
      start: n.start,
      end: n.end,
      rect: best.rect
    };
  }

  // ============================ 8. 符号 / 模板面板 ============================

  /** 每个条目：show 用于按钮里的排版预览，ins 是真正插入的片段（{} 为可跳转占位） */
  const PALETTE = [
    {
      key: 'common',
      label: '常用',
      items: [
        { show: '\\frac{a}{b}', ins: '\\frac{}{}' },
        { show: '\\sqrt{x}', ins: '\\sqrt{}' },
        { show: 'x^{2}', ins: '^{}' },
        { show: 'x_{i}', ins: '_{}' },
        { show: '\\pm', ins: '\\pm' },
        { show: '\\mp', ins: '\\mp' },
        { show: '\\times', ins: '\\times' },
        { show: '\\div', ins: '\\div' },
        { show: '\\cdot', ins: '\\cdot' },
        { show: '\\infty', ins: '\\infty' },
        { show: '\\neq', ins: '\\neq' },
        { show: '\\approx', ins: '\\approx' }
      ]
    },
    {
      key: 'greek',
      label: '希腊',
      items: [
        { show: '\\alpha', ins: '\\alpha' }, { show: '\\beta', ins: '\\beta' },
        { show: '\\gamma', ins: '\\gamma' }, { show: '\\delta', ins: '\\delta' },
        { show: '\\varepsilon', ins: '\\varepsilon' }, { show: '\\theta', ins: '\\theta' },
        { show: '\\lambda', ins: '\\lambda' }, { show: '\\mu', ins: '\\mu' },
        { show: '\\pi', ins: '\\pi' }, { show: '\\sigma', ins: '\\sigma' },
        { show: '\\varphi', ins: '\\varphi' }, { show: '\\omega', ins: '\\omega' },
        { show: '\\Delta', ins: '\\Delta' }, { show: '\\Sigma', ins: '\\Sigma' },
        { show: '\\Omega', ins: '\\Omega' }, { show: '\\Gamma', ins: '\\Gamma' }
      ]
    },
    {
      key: 'op',
      label: '运算',
      items: [
        { show: '\\sum_{i=1}^{n}', ins: '\\sum_{i=1}^{n}' },
        { show: '\\prod', ins: '\\prod' },
        { show: '\\int_{a}^{b}', ins: '\\int_{a}^{b}' },
        { show: '\\iint', ins: '\\iint' },
        { show: '\\oint', ins: '\\oint' },
        { show: '\\lim_{x \\to 0}', ins: '\\lim_{x \\to 0}' },
        { show: '\\partial', ins: '\\partial' },
        { show: '\\nabla', ins: '\\nabla' },
        { show: '\\frac{\\partial y}{\\partial x}', ins: '\\frac{\\partial y}{\\partial x}' },
        { show: '\\log', ins: '\\log' },
        { show: '\\ln', ins: '\\ln' },
        { show: '\\exp', ins: '\\exp' }
      ]
    },
    {
      key: 'rel',
      label: '关系',
      items: [
        { show: '=', ins: '=' }, { show: '\\neq', ins: '\\neq' },
        { show: '<', ins: '<' }, { show: '>', ins: '>' },
        { show: '\\le', ins: '\\le' }, { show: '\\ge', ins: '\\ge' },
        { show: '\\equiv', ins: '\\equiv' }, { show: '\\propto', ins: '\\propto' },
        { show: '\\in', ins: '\\in' }, { show: '\\notin', ins: '\\notin' },
        { show: '\\subseteq', ins: '\\subseteq' }, { show: '\\cup', ins: '\\cup' },
        { show: '\\cap', ins: '\\cap' }, { show: '\\varnothing', ins: '\\varnothing' },
        { show: '\\perp', ins: '\\perp' }, { show: '\\parallel', ins: '\\parallel' }
      ]
    },
    {
      key: 'arrow',
      label: '箭头',
      items: [
        { show: '\\to', ins: '\\to' }, { show: '\\rightarrow', ins: '\\rightarrow' },
        { show: '\\leftarrow', ins: '\\leftarrow' }, { show: '\\leftrightarrow', ins: '\\leftrightarrow' },
        { show: '\\Rightarrow', ins: '\\Rightarrow' }, { show: '\\Leftarrow', ins: '\\Leftarrow' },
        { show: '\\Leftrightarrow', ins: '\\Leftrightarrow' }, { show: '\\mapsto', ins: '\\mapsto' },
        { show: '\\uparrow', ins: '\\uparrow' }, { show: '\\downarrow', ins: '\\downarrow' },
        { show: '\\Longrightarrow', ins: '\\Longrightarrow' }, { show: '\\longrightarrow', ins: '\\longrightarrow' }
      ]
    },
    {
      key: 'struct',
      label: '结构',
      items: [
        { show: '\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}', ins: '\\begin{pmatrix}\n  a & b \\\\\n  c & d\n\\end{pmatrix}' },
        { show: '\\begin{cases}x&x>0\\\\0&x\\le 0\\end{cases}', ins: '\\begin{cases}\n  x & x > 0 \\\\\n  0 & x \\le 0\n\\end{cases}' },
        { show: '\\begin{aligned}a&=b\\\\c&=d\\end{aligned}', ins: '\\begin{aligned}\n  a &= b \\\\\n  c &= d\n\\end{aligned}' },
        { show: '\\left( x \\right)', ins: '\\left( \\right)' },
        { show: '\\left[ x \\right]', ins: '\\left[ \\right]' },
        { show: '\\left| x \\right|', ins: '\\left| \\right|' },
        { show: '\\overline{x}', ins: '\\overline{}' },
        { show: '\\underline{x}', ins: '\\underline{}' },
        { show: '\\vec{v}', ins: '\\vec{}' },
        { show: '\\hat{x}', ins: '\\hat{}' },
        { show: '\\binom{n}{k}', ins: '\\binom{}{}' },
        { show: '\\boxed{x}', ins: '\\boxed{}' }
      ]
    },
    {
      key: 'func',
      label: '函数',
      items: [
        { show: '\\sin', ins: '\\sin' }, { show: '\\cos', ins: '\\cos' },
        { show: '\\tan', ins: '\\tan' }, { show: '\\cot', ins: '\\cot' },
        { show: '\\arcsin', ins: '\\arcsin' }, { show: '\\arctan', ins: '\\arctan' },
        { show: '\\log_{a} b', ins: '\\log_{a} b' }, { show: '\\ln x', ins: '\\ln x' },
        { show: '\\max', ins: '\\max' }, { show: '\\min', ins: '\\min' },
        { show: '\\det', ins: '\\det' }, { show: '\\gcd', ins: '\\gcd' }
      ]
    },
    {
      key: 'adv',
      label: '高级',
      items: [
        { show: '\\mathbb{R}', ins: '\\mathbb{R}' },
        { show: '\\mathcal{L}', ins: '\\mathcal{L}' },
        { show: '\\text{文字}', ins: '\\text{}' },
        { show: '\\textcolor{red}{x}', ins: '\\textcolor{red}{}' },
        { show: '\\forall', ins: '\\forall' },
        { show: '\\exists', ins: '\\exists' },
        { show: '\\therefore', ins: '\\therefore' },
        { show: '\\because', ins: '\\because' },
        { show: '\\not=', ins: '\\not=' },
        { show: '\\overbrace{x}^{n}', ins: '\\overbrace{}^{}' },
        { show: '\\underbrace{x}_{n}', ins: '\\underbrace{}_{}' },
        { show: '\\displaystyle', ins: '\\displaystyle ' }
      ]
    }
  ];

  // ============================ 9. 对外接口 ============================

  window.PickScribeMath = {
    version: '1.1.0',
    tokenize,
    parse,
    renderTo,
    renderHtml,
    renderScope,
    injectStyles,
    mathTexOf,
    align,
    rectOf,
    pointToOffset,
    inkUnits,
    domInk,
    PALETTE
  };
})();
