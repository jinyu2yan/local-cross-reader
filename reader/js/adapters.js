/* 三种书籍格式的阅读适配器：TXT / EPUB / PDF */
(function () {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      new URL('vendor/pdf.worker.min.js', document.baseURI).href;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
  }

  // 1x1 透明 GIF：MOBI 图片解析失败时用它占位，避免留下破图图标或空白塌陷。
  const TRANSPARENT_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  // 从 data URL 头部读光栅图尺寸（PNG/GIF/BMP/WebP/JPEG），在图片解码前
  // 预置 width/height 与 aspect-ratio，避免加载完成后版面跳动/把文字挤走。
  // 参考 TidePage epub.rs::image_size 的思路，但用纯 JS 实现，双端可用。
  function imageSizeFromDataUrl(dataUrl) {
    try {
      const comma = String(dataUrl).indexOf(',');
      if (comma < 0) return null;
      const meta = String(dataUrl).slice(0, comma);
      const raw = String(dataUrl).slice(comma + 1);
      let bytes;
      if (/;base64/i.test(meta)) {
        const bin = atob(raw);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(raw));
      }
      if (bytes.length < 10) return null;
      // PNG: IHDR 宽高在偏移 16..23（大端）
      if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
        return { w: (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19],
                 h: (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23] };
      }
      // GIF: 宽高在 6..9（小端）
      if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
        return { w: bytes[6] | (bytes[7] << 8), h: bytes[8] | (bytes[9] << 8) };
      }
      // BMP: 宽高在 18..25（小端）
      if (bytes[0] === 0x42 && bytes[1] === 0x4D) {
        return { w: bytes[18] | (bytes[19] << 8) | (bytes[20] << 16) | (bytes[21] << 24),
                 h: bytes[22] | (bytes[23] << 8) | (bytes[24] << 16) | (bytes[25] << 24) };
      }
      // WebP: RIFF....WEBP，VP8X(宽高 24..29 小端+1)/VP8 /VP8L
      if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
          bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        const fmt = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
        if (fmt === 'VP8X') {
          return { w: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)),
                   h: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
        }
        if (fmt === 'VP8 ') {
          return { w: bytes[26] | (bytes[27] << 8), h: bytes[28] | (bytes[29] << 8) };
        }
      }
      // JPEG: 扫描 SOF0/1/2 段取宽高（大端）
      if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
        let i = 2;
        while (i + 9 < bytes.length) {
          if (bytes[i] !== 0xFF) { i++; continue; }
          const marker = bytes[i + 1];
          if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2) {
            return { h: (bytes[i + 5] << 8) | bytes[i + 6], w: (bytes[i + 7] << 8) | bytes[i + 8] };
          }
          if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
          const len = (bytes[i + 2] << 8) | bytes[i + 3];
          if (!len) break;
          i += 2 + len;
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function presizeImage(img, dataUrl) {
    if (!img || img.dataset.sized) return;
    const size = imageSizeFromDataUrl(dataUrl);
    if (!size || !size.w || !size.h) return;
    img.dataset.sized = '1';
    img.setAttribute('width', String(size.w));
    img.setAttribute('height', String(size.h));
    try { img.style.setProperty('aspect-ratio', size.w + ' / ' + size.h); } catch (e) { /* 老 WebView 不支持则忽略 */ }
  }

  // blob URL 转 data URL：安卓 WebView 在 file:// 下会拦截文档/iframe 内的 blob 图片，
  // data URL 不受影响。EPUB 与 MOBI 的图片修复共用。
  function blobToDataUrl(url) {
    return new Promise((resolve, reject) => {
      try {
        fetch(url).then(r => r.blob()).then(blob => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        }).catch(reject);
      } catch (e) { reject(e); }
    });
  }

  // 有些 EPUB（如远流的繁体书）NCX 目录里写的是 ../Text/xxx.xhtml，
  // 而 spine 的 href 是 Text/xxx.xhtml。epub.js 直接用目录 href 去 spine 找
  // section，找不到就抛 "No Section Found"，整本书白屏打不开。
  // 这里去掉开头的 ../ / ./ 让两者对上；#锚点保留，翻页定位仍可用。
  function normalizeEpubHref(href) {
    if (!href) return href;
    const m = String(href).match(/^([^#]*)(\#.*)?$/);
    if (!m) return href;
    return String(m[1]).replace(/^(?:\.\.\/|\.\/)+/, '') + (m[2] || '');
  }

  // 朗读长句跨两页时，测出「第几个字进入下一页」，供播放进度按比例提前翻页。
  // CSS 多列布局下每个字符有独立屏幕位置；把屏幕 x 换回布局坐标后，
  // 页号 = (x - 左内边距) / 列步进。返回 [{page, fromRatio}]（fromRatio 为该页在本句中的起始比例），
  // 整句都在一页时返回 null。
  function measureSentencePages(el, container, pageStep) {
    const doc = el && el.ownerDocument;
    if (!el || !container || !doc || !doc.createRange || !pageStep) return null;
    const win = doc.defaultView;
    if (!win || !win.getComputedStyle) return null;
    const padLeft = parseFloat(win.getComputedStyle(container).paddingLeft) || 0;
    const containerRect = container.getBoundingClientRect();
    const layoutW = container.offsetWidth || 0;
    if (!layoutW || !containerRect.width) return null;
    const scale = containerRect.width / layoutW; // transform: scale 后的缩放比
    const total = Array.from(el.textContent || '').length;
    if (!total) return null;

    // 收集该句下所有文本节点及其在整句中的字符偏移，供 Range 定位第 n 个字符。
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, null, false);
    const nodes = [];
    let node, acc = 0;
    while ((node = walker.nextNode())) {
      const len = Array.from(node.nodeValue || '').length;
      nodes.push({ node: node, start: acc, len: len });
      acc += len;
    }
    if (!nodes.length) return null;

    // 第 n 个字符所在页（绝对列号）；换算掉 scale 后用布局坐标算。
    const pageAt = n => {
      let seg = null;
      for (const s of nodes) {
        if (n >= s.start && n < s.start + s.len) { seg = s; break; }
      }
      if (!seg) seg = nodes[nodes.length - 1];
      let rect;
      try {
        const r = doc.createRange();
        const off = Math.max(0, n - seg.start);
        r.setStart(seg.node, off);
        r.setEnd(seg.node, Math.min(seg.node.nodeValue.length, off + 1));
        rect = r.getBoundingClientRect();
      } catch (e) { return null; }
      if (!rect || (!rect.width && !rect.height)) return null;
      const xLayout = (rect.left - containerRect.left) / scale;
      return Math.max(0, Math.floor((xLayout - padLeft) / pageStep));
    };

    // 逐字符采样（最多约 80 点）。列边界处字符测量会偶发跳到相邻列，
    // 先用前后邻居做中值滤波消掉单点噪声，再找真实的页号跳变点。
    const stepN = Math.max(1, Math.floor(total / 80));
    const raw = [];
    for (let i = 0; i < total; i += stepN) {
      const p = pageAt(i);
      if (p != null) raw.push({ ratio: i / total, page: p });
    }
    if (raw.length < 2) return null;
    const smooth = raw.map((s, i) => {
      const a = raw[Math.max(0, i - 1)].page, b = s.page, c = raw[Math.min(raw.length - 1, i + 1)].page;
      // 三取二众数：邻居中任一与当前相同，或两邻居相同，都取共识值，滤掉孤立跳点。
      if (a === b || b === c) return b;
      if (a === c) return a;
      return b;
    });
    const marks = [];
    let prevPage = null;
    for (let i = 0; i < raw.length; i++) {
      const p = smooth[i];
      if (p == null) continue;
      if (prevPage == null) {
        marks.push({ page: p, fromRatio: 0 });
        prevPage = p;
      } else if (p !== prevPage) {
        marks.push({ page: p, fromRatio: raw[i].ratio });
        prevPage = p;
      }
    }
    return marks.length > 1 ? marks : null;
  }

  // 深色主题下把正文里书籍自带 CSS 预设的深色文字提亮：
  // 有些书的标题/小字写了 color:#000 或 color:#333，主题样式只设了
  // html,body 的 color，这些元素仍显示深色，在深色背景上几乎看不见。
  // 内容归一化（参考 TidePage contentNormalize.ts）：只给元素加语义 class、
  // 不改文字与节点顺序，因此不影响朗读分句、选区/划线与搜索偏移。
  // 同时剥掉老书里 <font face/size/color> 的硬编码，让阅读主题真正生效。
  function normalizeContent(root) {
    if (!root || !root.querySelectorAll) return;
    // 1) 老式 <font> 标签：删掉硬编码属性（保留标签与文字，节点顺序不变）
    Array.prototype.forEach.call(root.querySelectorAll('font[face],font[size],font[color]'), el => {
      el.removeAttribute('face');
      el.removeAttribute('size');
      el.removeAttribute('color');
    });
    // 2) 语义 class：标题 / 首段 / 图注 / 脚注 / 强调
    Array.prototype.forEach.call(root.querySelectorAll('h1,h2,h3,h4,h5,h6'), el => {
      el.classList.add('rd-heading');
    });
    // 每个章节容器的第一个非空 <p> 作为首段（供将来首字下沉等样式用）
    const containers = [root];
    if (root.querySelectorAll) {
      Array.prototype.forEach.call(root.querySelectorAll('[data-chapter-root],article,section'), c => containers.push(c));
    }
    containers.forEach(c => {
      if (!c.querySelectorAll) return;
      const first = Array.prototype.find.call(c.querySelectorAll('p'), p => (p.textContent || '').trim());
      if (first && !first.dataset.leadDone) { first.classList.add('rd-lead'); first.dataset.leadDone = '1'; }
    });
    Array.prototype.forEach.call(root.querySelectorAll('figcaption,.caption,figcaption p'), el => el.classList.add('rd-caption'));
    Array.prototype.forEach.call(root.querySelectorAll('.footnote,[id^="fn"],.note-ref,a[href^="#fn"]'), el => el.classList.add('rd-footnote'));
    // 可选：把正文文本节点里的繁体字转成简体（显示层，不改分章/缓存/朗读单元文本源）。
    // 标题/章节名等由 app.js 单独渲染，不在这里处理。
    const wantSimplified = !!(window.Settings && Settings.get && Settings.get().simplifiedChinese && window.ZhConvert);
    if (wantSimplified && !root.dataset.simplified) {
      const view = (root.ownerDocument && root.ownerDocument.defaultView) || window;
      const walker = view.document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
      const texts = [];
      let n;
      while ((n = walker.nextNode())) texts.push(n);
      texts.forEach(node => {
        const src = node.nodeValue || '';
        if (!/[\u4e00-\u9fff]/.test(src)) return; // 无汉字跳过，避免动到空白节点
        const out = simplifyText(src);
        if (out !== src) node.nodeValue = out;
      });
      root.dataset.simplified = '1';
    }
    root.dataset.normalized = '1';
  }

  // 把 rgb/rgba 字符串解析成 {r,g,b,a}；无法解析返回 null。
  function parseCssColor(value) {
    if (!value) return null;
    const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+\s*([\d.]+))?/.exec(value);
    if (!m) return null;
    return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a: m[4] != null ? parseFloat(m[4]) : 1 };
  }
  // 相对亮度（sRGB 简化，0=黑 1=白）。
  function relLum(c) { return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255; }

  // 深色主题下修正正文文字色：核心宗旨是「文字与它实际所在的背景要有对比度」。
  // 以前把所有深色字一律提亮成白色，遇到书里自带白色/浅色背景块（内联 background
  // 或书籍 CSS 的 .box/.highlight 等）就变成白底白字看不见。现在按元素最近的
  // 有效背景亮度决定：背景暗→浅字，背景亮→深字。切回浅色/护眼主题时还原 inline 色。
  function liftDarkText(root) {
    if (!root || !root.querySelectorAll) return;
    const dark = !!(window.Settings && Settings.get && Settings.get().theme === 'dark');
    // 先还原上一次写过的 inline 颜色，保证来回切换主题不残留。
    const touched = root.querySelectorAll('[data-lifted-text]');
    Array.prototype.forEach.call(touched, el => {
      const orig = el.getAttribute('data-lifted-color') || '';
      const prio = el.getAttribute('data-lifted-prio') || '';
      if (orig) el.style.setProperty('color', orig, prio);
      else el.style.removeProperty('color');
      el.removeAttribute('data-lifted-text');
      el.removeAttribute('data-lifted-color');
      el.removeAttribute('data-lifted-prio');
    });
    if (!dark) return;
    const view = (root.ownerDocument && root.ownerDocument.defaultView) || window;
    // 向上找最近的有效背景（alpha 足够大），算它叠在主题底色上的实际亮度。
    // 主题 body 背景本身就是暗色，所以默认得到暗背景→浅字，和以前一致。
    const themeBg = parseCssColor(safeGetComputed(view, root, 'backgroundColor')) || { r: 20, g: 20, b: 24, a: 1 };
    const baseLum = relLum(themeBg);
    const nodes = root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,div,span,li,td,th,blockquote,pre,figcaption,cite,em,strong,small,big,b,i,u,a');
    Array.prototype.forEach.call(nodes, el => {
      // 朗读高亮/已读/预合成下划线靠背景或阴影，不动它们的文字色逻辑；
      // 但 tts-unit 里若有预设深色仍要处理，因此不整体排除。
      let color;
      try { color = view.getComputedStyle(el).color; } catch (e) { return; }
      const fg = parseCssColor(color);
      if (!fg) return;
      const fgLum = relLum(fg);
      // 找到元素实际所在的背景亮度（自身或最近祖先的不透明背景）。
      let bgLum = baseLum;
      let cur = el;
      while (cur && cur !== root.parentNode) {
        const c = parseCssColor(safeGetComputed(view, cur, 'backgroundColor'));
        if (c && c.a >= 0.5) {
          // 半透明背景按 alpha 叠到底色上近似；不透明直接用。
          bgLum = c.a >= 0.99 ? relLum(c) : relLum(c) * c.a + baseLum * (1 - c.a);
          break;
        }
        cur = cur.parentElement;
      }
      // 亮底配深字、暗底配浅字：判断当前字色与背景是否对比不足。
      const wantDarkText = bgLum >= 0.5;
      const curIsDark = fgLum < 0.42;
      const curIsLight = fgLum >= 0.58;
      // 亮底上的深字、暗底上的浅字都已合适，无需改。
      if ((wantDarkText && curIsDark) || (!wantDarkText && curIsLight)) return;
      // 保存原始 inline 颜色与优先级，切主题时还原。
      el.setAttribute('data-lifted-color', el.style.getPropertyValue('color'));
      el.setAttribute('data-lifted-prio', el.style.getPropertyPriority('color'));
      el.style.setProperty('color', wantDarkText ? '#16181d' : '#f2f4f8', 'important');
      el.setAttribute('data-lifted-text', '1');
    });
  }

  function safeGetComputed(view, el, prop) {
    try {
      const cs = view.getComputedStyle(el);
      // getPropertyValue 只接受 kebab-case（如 background-color），传 camelCase
      // （backgroundColor）会静默返回空串。曾因此让 liftDarkText 读不到书的浅色
      // 背景，把浅底上的深蓝字误判成暗底深字而提亮成白字。这里兼容两种写法。
      let v = cs.getPropertyValue(prop);
      if (!v && /[A-Z]/.test(prop)) {
        v = cs.getPropertyValue(prop.replace(/([A-Z])/g, '-$1').toLowerCase());
      }
      return v;
    } catch (e) { return ''; }
  }

  // 把「孤立的极短符号节点」并入相邻文字节点，避免它单独成一个朗读单元。
  // 典型例子：EPUB 里 "A<sup>+</sup>" 的 "+" 是独立文本节点，逐节点切分时会
  // 单独成句——顺序虽对，但这一句只有 "+"：TTS 分开读、语气割裂，预合成清单里
  // 又因它是相邻句的子串而被跳过（其他句都有音频，唯独它没有）。
  // 合并后 "A+" 落进同一句，朗读和预合成都正常，且生成单元与正文高亮两处共用
  // 这个函数，单元序列天然一致。只合并无任何文字的符号，绝不误并正常词组。
  const TINY_SYMBOL_RE = /^[\s+\-–—·•°™®©∼~×÷=≠≤≥±]+$/;
  function mergeIsolatedSymbols(nodes) {
    const kept = [];
    nodes.forEach(node => {
      const text = String(node.nodeValue || '');
      const isTiny = text.length <= 2 && TINY_SYMBOL_RE.test(text);
      if (isTiny && kept.length) {
        // 并入前一个节点末尾（保留顺序）
        const prev = kept[kept.length - 1];
        prev.nodeValue = String(prev.nodeValue || '') + text;
        try { if (node.parentNode) node.parentNode.removeChild(node); } catch (e) { /* ignore */ }
      } else if (isTiny && !kept.length) {
        // 开头就是孤立符号：先留着，等下一个正常节点并入它
        kept.push(node);
      } else {
        // 正常节点：若队首留着的是孤立符号，把它并到本节点前面（保持顺序）
        if (kept.length === 1 && TINY_SYMBOL_RE.test(String(kept[0].nodeValue || '')) && kept[0] !== node) {
          const head = kept[0];
          node.nodeValue = String(head.nodeValue || '') + String(node.nodeValue || '');
          try { if (head.parentNode) head.parentNode.removeChild(head); } catch (e) { /* ignore */ }
          kept.shift();
        }
        kept.push(node);
      }
    });
    return kept;
  }

  // 在当前选区中定位对应的朗读单元（data-tts 序号），供“从选中处朗读”使用。
  function findSelectionUnit(doc) {
    const view = doc && doc.defaultView ? doc.defaultView : window;
    const sel = (doc && doc.getSelection) ? doc.getSelection() : window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode) return null;
    let node = sel.anchorNode;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || !node.closest) return null;
    const unit = node.closest('.tts-unit[data-tts]');
    if (!unit) return null;
    const index = Number(unit.getAttribute('data-tts'));
    if (!Number.isFinite(index)) return null;
    let rect = null;
    try { rect = sel.getRangeAt(0).getBoundingClientRect(); } catch (e) { /* ignore */ }
    return { index, rect, view, text: (unit.textContent || '').trim() };
  }

  // 按设置把繁体文本转成简体。所有文本派生路径（显示、朗读单元、legacy 匹配、
  // 预合成清单）都经由 splitSentences/splitSentencesLegacy，统一在这里转换，
  // 保证显示与朗读/预合成的文本序列一致。转换幂等：已是简体的文本不会再变。
  function simplifyText(text) {
    if (window.ZhConvert && window.Settings && Settings.get && Settings.get().simplifiedChinese) {
      return window.ZhConvert.toSimplified(String(text || ''));
    }
    return String(text || '');
  }

  // 仅供「文本匹配」用（已读荧光、预合成清单、朗读高亮定位）：无条件转简体，
  // 与「转简体」显示开关无关。历史 ReadMarks 存的是朗读当时的文本——简体模式下
  // 存简体，切回繁体后显示开关关了，若匹配也跟着用开关判断，简体记录就对不上
  // 恢复成繁体的正文，已读划线整批丢失。匹配必须永远归一到同一写法才稳定。
  function canonForMatch(text) {
    return window.ZhConvert ? window.ZhConvert.toSimplified(String(text || '')) : String(text || '');
  }

  function splitSentences(text) {
    let source = simplifyText(text).replace(/\s+/g, ' ').trim();
    if (!source) return [];
    // 连续的省略号算一个标点，避免被切成多句
    source = source.replace(/…{2,}/g, '…');
    const parts = source.match(/[^。！？!?；;…]+[。！？!?；;…]+|[^。！？!?；;…]+$/g) || [source];
    // 有些书标点用得不准：一整段只有逗号却没有句号，朗读会拖得很长。
    // 对这种「强标点切完后仍然很长」的段落，再在逗号/顿号处补断点。
    const coreLength = s => s.replace(/[。！？!?；;…\s]/g, '').length;
    const COMMA_SPLIT_MIN = 36;   // 超过这个长度才考虑按逗号断
    const COMMA_PIECE_MIN = 12;   // 逗号切出的片段太短就攒着，避免碎句
    const pieces = [];
    parts.map(p => p.trim()).filter(Boolean).forEach(part => {
      if (coreLength(part) < COMMA_SPLIT_MIN) { pieces.push(part); return; }
      const subs = part.match(/[^，,、]+[，,、]?|[^，,、]+$/g) || [part];
      let buf = '';
      subs.forEach(sub => {
        buf += sub;
        if (coreLength(buf) >= COMMA_PIECE_MIN) {
          pieces.push(buf.trim());
          buf = '';
        }
      });
      if (buf.trim()) pieces.push(buf.trim());
    });
    // 合并过短片段，避免"嗯。""好的。"这类碎句逐句合成导致语气生硬
    const result = [];
    let buffer = '';
    pieces.forEach(piece => {
      if (coreLength(piece) >= 8) {
        // 长句独立成句；之前攒下的短句单独成句或并入上一句
        if (buffer) {
          if (result.length) result[result.length - 1] += buffer;
          else result.push(buffer);
          buffer = '';
        }
        result.push(piece);
      } else {
        buffer += piece;
        if (coreLength(buffer) >= 8) {
          result.push(buffer);
          buffer = '';
        }
      }
    });
    if (buffer) {
      if (result.length) result[result.length - 1] += buffer;
      else result.push(buffer);
    }
    return result;
  }

  // 旧断句规则（只在句号/问号/叹号/分号/省略号处断，不在逗号处断）。
  // 用于给新短句标注「旧整句」，这样断句规则升级后，之前预合成的音频仍能命中。
  function splitSentencesLegacy(text) {
    const source = simplifyText(text).replace(/\s+/g, ' ').trim().replace(/…{2,}/g, '…');
    if (!source) return [];
    const parts = source.match(/[^。！？!?；;…]+[。！？!?；;…]+|[^。！？!?；;…]+$/g) || [source];
    const coreLength = s => s.replace(/[。！？!?；;…\s]/g, '').length;
    const result = [];
    let buffer = '';
    parts.map(p => p.trim()).filter(Boolean).forEach(piece => {
      if (coreLength(piece) >= 8) {
        if (buffer) { if (result.length) result[result.length - 1] += buffer; else result.push(buffer); buffer = ''; }
        result.push(piece);
      } else {
        buffer += piece;
        if (coreLength(buffer) >= 8) { result.push(buffer); buffer = ''; }
      }
    });
    if (buffer) { if (result.length) result[result.length - 1] += buffer; else result.push(buffer); }
    return result;
  }

  // 给一组朗读单元标注 legacyText：按旧规则把同一段文本重切，
  // 再把每个新短句映射到它所属的旧整句。用「去掉标点后的字符位置」对齐——
  // 新旧断句只改变断点，正文字符序列完全一致，所以累积字数能对上。
  // units 是 [{text,...}]，同一段（paragraph / 文本节点）传一组。
  let legacyGroupSeq = 0;
  function tagLegacyUnits(units, sourceText) {
    if (!units.length || !sourceText) return;
    const legacy = splitSentencesLegacy(sourceText);
    if (!legacy.length) return;
    const core = s => String(s || '').replace(/[。！？!?；;…，,、\s]/g, '');
    const legacyEnds = [];
    let acc = 0;
    legacy.forEach(l => { acc += core(l).length; legacyEnds.push(acc); });
    // 每组一个唯一 id：即便两段正文文字相同，也不会被当成同一整句而误跳过
    legacyGroupSeq += 1;
    const groupId = 'lg' + legacyGroupSeq;
    acc = 0;
    units.forEach(u => {
      acc += core(u.text).length;
      let j = 0;
      while (j < legacyEnds.length - 1 && acc > legacyEnds[j]) j += 1;
      u.legacyText = legacy[j];
      u.legacyGroup = groupId + '-' + j;
    });
  }

  // 简繁高频对照字：GB18030 与 Big5 都能把对方的字节「零替换符」解出来，
  // 但解错时出来的是冷僻繁体/简体错字。用这组高频字的命中率打分来区分简繁，
  // 比只看 U+FFFD 数量可靠（参考 TidePage 的 cjk_common_score 思路）。
  const SIMPLE_TRAD_PAIRS = [
    ['这', '這'], ['们', '們'], ['国', '國'], ['书', '書'], ['发', '發'], ['会', '會'],
    ['时', '時'], ['说', '說'], ['对', '對'], ['办', '辦'], ['卫', '衛'], ['处', '處'],
    ['过', '過'], ['东', '東'], ['车', '車'], ['马', '馬'], ['鸟', '鳥'], ['门', '門'],
    ['问', '問'], ['间', '間'], ['关', '關'], ['经', '經'], ['给', '給'], ['级', '級'],
    ['约', '約'], ['纸', '紙'], ['线', '線'], ['练', '練'], ['织', '織'], ['续', '續'],
    ['绝', '絕'], ['华', '華'], ['丰', '豐'], ['汉', '漢'], ['亿', '億'], ['无', '無'],
    ['电', '電'], ['样', '樣'], ['条', '條'], ['头', '頭'], ['长', '長'], ['点', '點'],
    ['为', '為'], ['从', '從'], ['众', '眾'], ['传', '傳'], ['体', '體'], ['业', '業']
  ];
  const SIMPLE_RE = new RegExp('[' + SIMPLE_TRAD_PAIRS.map(p => p[0]).join('') + ']', 'g');
  const TRAD_RE = new RegExp('[' + SIMPLE_TRAD_PAIRS.map(p => p[1]).join('') + ']', 'g');

  function cjkScore(text) {
    const sample = String(text || '').slice(0, 65536);
    return {
      simple: (sample.match(SIMPLE_RE) || []).length,
      trad: (sample.match(TRAD_RE) || []).length
    };
  }

  function replacementRatio(text) {
    if (!text) return 0;
    const n = Math.min(text.length, 65536);
    let bad = 0;
    for (let i = 0; i < n; i++) if (text.charCodeAt(i) === 0xFFFD) bad++;
    return bad / n;
  }

  function decodeWith(encoding, bytes) {
    try { return new TextDecoder(encoding).decode(bytes); }
    catch (e) { return new TextDecoder('utf-8').decode(bytes); }
  }

  // 无 BOM 的 UTF-16：UTF-8 严格解码已失败时才走到这里。
  // 判据不是「NUL 占比」（中文码元两位都非 0，会漏判），而是：按 16 位码元
  // 解读后，绝大多数落在合法 UTF-16 码元上、且解码出来的 U+FFFD 与控制字符
  // 极少。分别按 LE/BE 试解，取更干净的一端。
  function detectUtf16NoBom(bytes) {
    const sample = bytes.subarray(0, Math.min(bytes.length, 65536));
    if (sample.length < 4 || (sample.length & 1)) return null;
    let zerosLow = 0, zerosHigh = 0, chars = 0;
    const half = Math.floor(sample.length / 2);
    for (let i = 0; i < half; i++) {
      const lo = sample[i * 2], hi = sample[i * 2 + 1];
      if (lo === 0) zerosLow++;
      if (hi === 0) zerosHigh++;
      chars++;
    }
    // 纯英文 UTF-16 有大量 NUL；中文 UTF-16 则靠下面的解码质量判定。
    // 只要有一侧 NUL 明显偏多，就是强烈的 UTF-16 信号。
    const lowRatio = zerosLow / chars, highRatio = zerosHigh / chars;
    let best = null, bestBad = Infinity;
    for (const enc of ['utf-16le', 'utf-16be']) {
      // 用 DataView 逐码元统计，避免整本解码代价
      const view = new DataView(sample.buffer, sample.byteOffset, sample.length);
      let bad = 0, ctrl = 0;
      for (let i = 0; i < half; i++) {
        const c = view.getUint16(i * 2, enc === 'utf-16le');
        if (c >= 0xD800 && c <= 0xDFFF) { bad++; continue; }
        if (c >= 0xFFFE) { bad++; continue; }
        if (c < 32 && c !== 9 && c !== 10 && c !== 13) ctrl++;
      }
      const score = bad / chars + ctrl / chars;
      if (score < bestBad) { bestBad = score; best = enc; }
    }
    if (bestBad > 0.12 && lowRatio < 0.10 && highRatio < 0.10) return null;
    return best;
  }

  // 采样 512KB 判 GB18030 / Big5：简繁高频字命中率高者胜，两者都不像中文时
  // 取替换符少者。整本只解码一次，避免大文件反复解码拖慢首屏。
  function pickCjkEncoding(sample) {
    const gb = decodeWith('gb18030', sample);
    const big = decodeWith('big5', sample);
    const g = cjkScore(gb), b = cjkScore(big);
    if (g.simple + g.trad < 6 && b.simple + b.trad < 6) {
      return replacementRatio(gb) <= replacementRatio(big) ? 'gb18030' : 'big5';
    }
    return (b.trad > g.simple * 1.5 && b.trad >= 8) ? 'big5' : 'gb18030';
  }

  function decodeText(buffer) {
    const bytes = new Uint8Array(buffer);
    if (!bytes.length) return '';
    // 手动强制编码（设置里选，识别不准时兜底）；无效则继续自动识别。
    let forced = '';
    try { forced = (window.Settings && Settings.get().txtEncoding) || ''; } catch (e) { /* ignore */ }
    if (forced) {
      try { return new TextDecoder(forced).decode(bytes); } catch (e) { /* fall through */ }
    }
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return decodeWith('utf-16le', bytes);
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return decodeWith('utf-16be', bytes);
    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return decodeWith('utf-8', bytes);
    // 严格 UTF-8 优先：合法 UTF-8 一定是 UTF-8，不能被后面的 UTF-16 猜测抢走。
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { /* 非 UTF-8 */ }
    // UTF-8 失败后才试无 BOM 的 UTF-16。短样本（<64B）可能是截断的 GBK，
    // 此时 UTF-16 猜测容易误命中，直接交给下面的 CJK 判别。
    let u16 = null;
    if (bytes.length >= 64) u16 = detectUtf16NoBom(bytes);
    if (u16) {
      const text = decodeWith(u16, bytes);
      if (replacementRatio(text) <= 0.01) return text;
    }
    const sample = bytes.subarray(0, Math.min(bytes.length, 524288));
    const encoding = pickCjkEncoding(sample);
    let text = decodeWith(encoding, bytes);
    // U+FFFD 超 1% 才回退三候选择优，避免正常书白做几次整本解码。
    if (replacementRatio(text) > 0.01) {
      let best = text, bestBad = replacementRatio(text);
      for (const cand of ['gb18030', 'big5', 'gbk']) {
        if (cand === encoding) continue;
        const alt = decodeWith(cand, bytes);
        const bad = replacementRatio(alt);
        if (bad < bestBad) { best = alt; bestBad = bad; }
      }
      text = best;
    }
    return text;
  }

  // A2: 超长章沿段落边界切成不超过 5 万字符的虚拟子章，避免一次 innerHTML
  // + CSS 多列同步布局把首屏卡死。切点优先落在换行，保证子章首尾相接不丢字。
  // 解析规则版本：decodeText/splitChapters 的语义变更时递增，令旧缓存自动失效。
  const PARSE_RULES_VER = 1;

  const MAX_CHAPTER_CHARS = 50000;
  function capText(text, cap) {
    if (text.length <= cap) return [text];
    const parts = [];
    let start = 0;
    while (start < text.length) {
      if (text.length - start <= cap) { parts.push(text.slice(start)); break; }
      const end = start + cap;
      const minEnd = start + Math.floor(cap * 0.5);
      let cut = text.lastIndexOf('\n', end);
      if (cut < minEnd) cut = end;
      parts.push(text.slice(start, cut));
      start = cut + (text[cut] === '\n' ? 1 : 0);
    }
    return parts.filter(p => p.length);
  }

  function splitChapters(text) {
    const lines = text.split(/\r?\n/);
    // 章节标记必须独占整行（^\s* 允许全角空格居中标题），否则正文里
    // 「仅仅是第一篇…」这类句子会被误判成目录项。
    const heading = /^\s*(?:第[一二三四五六七八九十百千万零〇\d]+[章节回卷篇部集][^\n]*|楔子|序言|前言|引子|番外[^\n]*|尾声|后记|Chapter\s+\d+[^\n]*|CHAPTER\s+\d+[^\n]*)\s*$/;
    const chapters = [];
    let current = { title: '开篇', lines: [] };
    let matched = false;
    lines.forEach(line => {
      if (heading.test(line)) {
        if (matched || current.lines.length) chapters.push(current);
        current = { title: line.trim(), lines: [] };
        matched = true;
      } else {
        current.lines.push(line);
      }
    });
    if (current.lines.length || !chapters.length) chapters.push(current);
    const base = chapters.map(ch => ({ title: ch.title, text: ch.lines.join('\n').trim() }));
    if (base.length === 1) base[0].title = '全文';
    const result = [];
    for (const ch of base) {
      if (ch.text.length <= MAX_CHAPTER_CHARS) { result.push(ch); continue; }
      const parts = capText(ch.text, MAX_CHAPTER_CHARS);
      parts.forEach((part, i) => result.push({
        title: ch.title + ' (' + (i + 1) + '/' + parts.length + ')',
        text: part
      }));
    }
    return result.length ? result : base;
  }

  // 从纯文本生成朗读单元，供"提前缓存下一章"使用（不改变当前渲染视图）
  function unitsFromText(text, chapter) {
    const units = [];
    String(text || '').split(/\r?\n+/).forEach(paragraph => {
      const p = paragraph.trim();
      if (!p) return;
      const start = units.length;
      splitSentences(p).forEach(sentence => {
        units.push({ text: sentence, index: units.length, localIndex: units.length, chapter: chapter });
      });
      tagLegacyUnits(units.slice(start), p);
    });
    return units;
  }

  // 从 DOM 逐个文本节点生成朗读单元。关键：不能用 textContent 把整章拼成
  // 一个字符串——那样「10.小节标题」这类短标题会和后面正文连成一句，
  // 预合成清单里就出现「标题+整段正文」的合并条目，朗读时正文句与小标题
  // 都命中同一条音频，整段被读两遍。按文本节点切分与正文渲染 prepareUnits
  // 完全一致，标题自带边界，不会粘连。
  function unitsFromDoc(doc, chapter) {
    const units = [];
    if (!doc || !doc.body || !doc.createTreeWalker) return units;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent || /^(script|style)$/i.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    mergeIsolatedSymbols(nodes).forEach(node => {
      const start = units.length;
      splitSentences(node.nodeValue).forEach(sentence => {
        units.push({ text: sentence, index: units.length, localIndex: units.length, chapter: chapter });
      });
      tagLegacyUnits(units.slice(start), node.nodeValue);
    });
    return units;
  }

  // PDF 的 getTextContent().items 按「内容流绘制顺序」返回，不保证阅读顺序：
  // 居中的小标题（尤其后绘制的一行小字）常排在整页正文之后，直接拼接会让
  // 朗读先读下面的正文、再回头读标题。这里按视觉位置重排：PDF 坐标 y 向上，
  // 所以 y 降序（从上到下）；同一行按 x 升序（从左到右）。
  // 行容差取字高的一部分，避免同一行里不同字号/上下标造成基线微差被拆成两行。
  function pdfTextInReadingOrder(content) {
    const items = (content && content.items) || [];
    if (!items.length) return '';
    const pos = it => {
      const t = it && it.transform;
      return {
        x: t && Number.isFinite(t[4]) ? t[4] : 0,
        y: t && Number.isFinite(t[5]) ? t[5] : 0,
        h: Number.isFinite(it && it.height) ? it.height : 0
      };
    };
    const sorted = items.slice().sort((a, b) => {
      const pa = pos(a), pb = pos(b);
      const tol = Math.max(1.5, Math.min(pa.h || 0, pb.h || 0) * 0.4);
      if (Math.abs(pa.y - pb.y) > tol) return pb.y - pa.y;
      return pa.x - pb.x;
    });
    return sorted.map(it => String((it && it.str) || '')).join(' ');
  }

  function clearHighlights(root) {
    if (!root) return;
    root.querySelectorAll('.tts-unit.active').forEach(el => el.classList.remove('active'));
  }

  // 用“当前朗读的文本”定位正文句子。
  // 朗读队列的章内索引与正文 data-tts 一旦错位，蓝色就会落到上一句；
  // 文本匹配可纠正这类偏移，保证蓝色高亮落在正在读的那一句。
  function findUnitByText(root, index, text) {
    if (!root) return null;
    const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    // 朗读队列的文本可能来自未转简体的原始文档（next 章预取），而正文 DOM 在
    // 开启「转简体」后是简体；两边按原文比对会失败，高亮/已读标记落到上一句。
    // canon 统一走 canonForMatch（无条件转简体，与显示开关无关），繁简写法不再影响定位。
    // 人名中间的点可能是 ·、•、・ 等不同写法，朗读队列和正文一旦写法不同，
    // 同一句会被判成两句，蓝色先跳到前面一句再跳回来，看着像闪一下。
    const canon = s => canonForMatch(norm(s)).replace(/[·•・‧⋅]/g, '·').replace(/[‐-―]/g, '-');
    const target = canon(text);
    const all = root.querySelectorAll('.tts-unit[data-tts]');
    const byIndex = root.querySelector('.tts-unit[data-tts="' + index + '"]');
    if (byIndex && (!target || canon(byIndex.textContent) === target)) return byIndex;
    if (target) {
      // 先在当前索引附近找，轻微错位时只在邻近几句里纠正，不整本乱跳
      const lo = Math.max(0, index - 3), hi = Math.min(all.length, index + 4);
      for (let i = lo; i < hi; i++) {
        if (canon(all[i].textContent) === target) return all[i];
      }
      // 再全局精确匹配；重复文本时选离当前索引最近的
      let best = null, bestDist = Infinity;
      for (let i = 0; i < all.length; i++) {
        if (canon(all[i].textContent) === target) {
          const dist = Math.abs(i - index);
          if (dist < bestDist) { best = all[i]; bestDist = dist; }
        }
      }
      if (best) return best;
      // 包含关系只作 PDF 文字层被切碎时的兜底，且限定在索引邻域：
      // 全局包含匹配会让短句命中前面那句，高亮闪一下。
      for (let i = lo; i < hi; i++) {
        const t = canon(all[i].textContent);
        if (t && (t.indexOf(target) >= 0 || target.indexOf(t) >= 0)) return all[i];
      }
    }
    return byIndex;
  }

  function markUnitRead(root, index, text) {
    if (!root || index < 0) return;
    // 读完的句子变纯黄：清掉它自己的蓝色，不再全局清蓝，
    // 避免把正在读的下一句的蓝色一起抹掉导致蓝点留在上一句。
    const el = findUnitByText(root, index, text);
    if (el) { el.classList.add('read'); el.classList.remove('active'); }
  }

  // 预合成/已下载句子的标记：按文本集合给正文句子加 .pb-done 类。
  // 与已读黄、朗读蓝互不干扰（独立类），翻页/切章后由渲染流程重新调用。
  let prebuiltDoneTexts = [];
  function normPb(s) {
    // 与 findUnitByText 一致：预合成清单可能是繁体原文，正文在「转简体」下是简体，
    // 不归一化就会整批匹配失败，切繁简后预合成下划线全丢。
    return canonForMatch(String(s == null ? '' : s).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim());
  }
  // 已读黄标/预合成绿线只在 AI 朗读面板显示：其他面板正文保持干净，
  // 并且直接跳过整章句子的归一化+包含匹配。手机首屏曾因反复做这些计算而卡顿。
  function marksVisible() {
    return !document.body || document.body.dataset.panel === 'ai';
  }
  function applyPrebuiltDone(root, texts) {
    if (!root) return;
    if (!marksVisible()) {
      root.querySelectorAll('.tts-unit.pb-done').forEach(el => el.classList.remove('pb-done'));
      return;
    }
    // 清单在 setPrebuiltDone 里已归一化过，这里直接复用；只有显式传 texts 时才重算。
    const list = texts ? texts.map(normPb).filter(Boolean) : (prebuiltDoneTexts || []);
    const exact = new Set(list);
    root.querySelectorAll('.tts-unit[data-tts]').forEach(el => {
      const t = normPb(el.textContent);
      let hit = exact.has(t);
      // 清单里有把标题/多句拼成一条的情况：正文单句按包含关系也算已合成
      if (!hit && t && list.length && list.length < 600) {
        for (let i = 0; i < list.length; i++) {
          if (list[i].indexOf(t) >= 0 || (t.length >= 10 && t.indexOf(list[i]) >= 0)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) el.classList.add('pb-done');
      else el.classList.remove('pb-done');
    });
  }
  function setPrebuiltDone(texts) {
    prebuiltDoneTexts = (texts || []).map(normPb).filter(Boolean);
    // 立即刷新当前可见正文（TXT/PDF 在主文档，EPUB 在 iframe）
    const roots = [];
    const main = document.getElementById('content');
    if (main) roots.push(main);
    if (main) Array.prototype.forEach.call(main.querySelectorAll('iframe'), f => {
      // contentDocument 是 iframe DOM 元素的属性，不是函数。曾误写成 f.contentDocument()，
      // TypeError 被 catch 吞掉，EPUB 的 iframe 文档从未进入 roots —— 首次打开时
      // setPrebuiltDone 刷不到 iframe 里的句子，预合成下划线要切章重绘才出现。
      try { if (f.contentDocument) roots.push(f.contentDocument); } catch (e) { /* ignore */ }
    });
    roots.forEach(r => applyPrebuiltDone(r));
  }

  // 打开书籍或切换章节后，按持久化记录恢复已读荧光笔
  function applyStoredReadMarks(meta, root, chapter) {
    if (!window.ReadMarks || !meta || !meta.id || !root) return;
    if (!marksVisible()) {
      root.querySelectorAll('.tts-unit.read').forEach(el => el.classList.remove('read'));
      return;
    }
    const indices = window.ReadMarks.getChapter(meta.id, chapter);
    let hit = 0;
    indices.forEach(rec => {
      // 兼容旧格式（纯数字 index）与新格式（{index, text}）
      if (typeof rec === 'number') { markUnitRead(root, rec); hit++; }
      else if (rec && typeof rec.index === 'number') { markUnitRead(root, rec.index, rec.text); hit++; }
    });
    // 章节号兜底：已读按「章节号」存，书重新解析/目录变化/旧记录章节对不上时，
    // getChapter(当前章) 会落空，整批黄标消失（而预合成按文本匹配所以还在）。
    // 当前章一条都没命中、但全书有已读记录时，按全书文本再匹配一次正文句子。
    // 用精确 canon 匹配（同 findUnitByText），不会误标相邻句。
    if (!hit && window.ReadMarks.getAllTexts) {
      const allTexts = window.ReadMarks.getAllTexts(meta.id);
      if (allTexts.length) {
        const norm = s => canonForMatch(String(s == null ? '' : s).replace(/\s+/g, ' ').trim());
        const wanted = new Set(allTexts.map(norm).filter(Boolean));
        const units = root.querySelectorAll('.tts-unit[data-tts]');
        units.forEach(el => {
          if (wanted.has(norm(el.textContent))) { el.classList.add('read'); el.classList.remove('active'); }
        });
      }
    }
  }

  /* ---------------- TXT ---------------- */
  // 固定书页几何：页高按固定行数、页宽按固定长宽比算出，与窗口大小无关。
  // 这样同一本书在同一套字号设置下，电脑和手机切出的页完全一样；
  // 窗口宽度只决定一屏放一页还是两页，不改变分页结果。
  const PAGE_LINES = 26;        // 每页固定行数
  const PAGE_ASPECT = 0.74;     // 页宽 / 页高

  class TxtBook {
    constructor(meta, buffer) {
      this.meta = meta;
      this.type = 'txt';
      this.buffer = buffer;
      // 编码识别+分章移到 init()：先异步查解析缓存，命中就省掉大文本重解析。
      // MobiBook 继承本类但重写了 init，且不使用 this.text，不受影响。
      this.text = '';
      this.chapters = [];
      this.chapterIndex = 0;
      this.page = 0;
      this.pageCount = 1;
      this.units = [];
      this.mode = 'page';
      this.colWidth = 0;
      this.pagesPerView = 1;
      this.pageAdvance = 1;
    }

    // 解析缓存：key 含 规则版本 + 书ID + 文件大小，规则变更/文件替换自动失效。
    // 任何读取/结构校验失败都删缓存重解析，绝不把坏缓存当真。
    async init() {
      const meta = this.meta || {};
      const key = ['txt', PARSE_RULES_VER, meta.id || '', meta.size || 0].join('|');
      let cached = null;
      try { if (window.BookStore && BookStore.getParseCache) cached = await BookStore.getParseCache(key); } catch (e) { cached = null; }
      if (cached && typeof cached.text === 'string' && Array.isArray(cached.chapters) && cached.chapters.length) {
        this.text = cached.text;
        this.chapters = cached.chapters;
        this._parseCached = true;
        return;
      }
      // 未命中：同步解析一次，然后异步写缓存（不阻塞首屏渲染）。
      this.text = decodeText(this.buffer);
      this.chapters = splitChapters(this.text);
      if (cached) { try { BookStore.deleteParseCache(key); } catch (e) { /* ignore */ } }
      if (window.BookStore && BookStore.putParseCache) {
        Promise.resolve(BookStore.putParseCache({
          key, type: 'txt', rules: PARSE_RULES_VER,
          size: meta.size || 0, at: Date.now(),
          text: this.text, chapters: this.chapters
        })).catch(() => {});
      }
    }

    mount(container) {
      this.container = container;
      this.viewport = container.parentElement;
      // 视口左右遮罩：多列后续列会溢出到视口右侧，缩放后可能露出半截相邻页。
      // 遮罩盖住当前页组以外的部分，保证左右边缘干净、每页完整。
      this._ensureMasks();
      this.render();
    }

    _ensureMasks() {
      if (!this.viewport || this._masks) return;
      const left = document.createElement('div');
      left.className = 'page-mask page-mask-left';
      const right = document.createElement('div');
      right.className = 'page-mask page-mask-right';
      this.viewport.appendChild(left);
      this.viewport.appendChild(right);
      this._masks = { left, right };
    }

    _setMasks(show, leftW, rightW) {
      if (!this._masks) return;
      this._masks.left.style.width = show ? Math.max(0, leftW) + 'px' : '0';
      this._masks.right.style.width = show ? Math.max(0, rightW) + 'px' : '0';
    }

    render() {
      const chapter = this.chapters[this.chapterIndex];
      const paragraphs = chapter.text.split(/\r?\n+/).map(p => p.trim()).filter(Boolean);
      let html = '<h2>' + escapeHtml(chapter.title) + '</h2>';
      this.units = [];
      paragraphs.forEach(paragraph => {
        html += '<p>';
        const start = this.units.length;
        splitSentences(paragraph).forEach(sentence => {
          const index = this.units.length;
          this.units.push({ text: sentence, index, chapter: this.chapterIndex });
          html += '<span class="tts-unit" data-tts="' + index + '">' + escapeHtml(sentence) + '</span>';
        });
        tagLegacyUnits(this.units.slice(start), paragraph);
        html += '</p>';
      });
      if (!paragraphs.length) html += '<p>（本章暂无正文）</p>';
      this.container.innerHTML = html;
      normalizeContent(this.container);
      liftDarkText(this.container);
      this.applyLayout();
      applyStoredReadMarks(this.meta, this.container, this.chapterIndex);
      applyPrebuiltDone(this.container);
    }

    applyLayout() {
      if (!this.container) return;
      if (this.mode === 'page') {
        this.viewport.style.overflowY = 'hidden';
        this.container.classList.add('page-mode');
        const style = getComputedStyle(this.container);
        const padLeft = parseFloat(style.paddingLeft) || 0;
        const padTop = parseFloat(style.paddingTop) || 0;
        const padBottom = parseFloat(style.paddingBottom) || 0;
        const padRight = parseFloat(style.paddingRight) || 0;
        const padding = padLeft + padRight;
        const gap = parseFloat(style.columnGap) || 0;
        // 固定页尺寸：页高 = 固定行数 × 行高；页宽 = 页高 × 固定长宽比。
        // 只用字号/行距算，不看视口宽高，所以拉伸窗口不会重新分页。
        const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 18) * 1.7;
        const pageHeight = Math.max(240, Math.round(lineHeight * PAGE_LINES));
        const colWidth = Math.max(140, Math.round(pageHeight * PAGE_ASPECT - padding));
        this.colWidth = colWidth;
        this.pageStep = colWidth + gap;
        this.container.style.columnWidth = colWidth + 'px';
        // 列高和容器宽都写死：CSS 多列会按容器宽度重新算实际列宽，
        // 若容器宽跟着视口变，分页结果也会变（同一本书宽屏 67 页、窄屏 74 页）。
        // 固定成单页宽后，所有列稳定溢出到右侧，翻页只是平移，分页与窗口无关。
        this.container.style.height = (pageHeight + padTop + padBottom) + 'px';
        this.container.style.width = (colWidth + padLeft + padRight) + 'px';
        this.container.style.bottom = 'auto';
        this.container.style.right = 'auto';

        // 可用视口宽决定一屏放几页（最多两页），不改变每页本身的尺寸。
        const viewW = this.viewport.clientWidth || 800;
        const viewH = this.viewport.clientHeight || 600;
        // 一组 n 页的真实占宽：n 个列宽 + (n-1) 个列间距（页内 padding 不计入，
        // 因为 page 列的内容左边缘已含 padLeft，再加 padding 会让遮罩右边界偏右，
        // 把下一页露出一截被裁掉）。
        const boxWidthFor = n => colWidth * n + gap * (n - 1);
        const perView = viewW >= boxWidthFor(2) + 16 ? 2 : 1;
        // 缩放同时受高度和宽度约束：视口再窄也要让整组页完整显示，
        // 不能只按高度缩放（那样宽屏放两页、窄屏仍按同样比例就会左右切边）。
        // 不设 0.5 下限，否则视口不够宽时一定会切页。
        const boxH = pageHeight + padTop + padBottom;
        const boxW = boxWidthFor(perView);
        const scale = Math.min(1, (viewH - 8) / boxH, (viewW - 8) / boxW);
        this.pagesPerView = perView;
        this.pageAdvance = perView;
        this.pageScale = Math.max(0.15, scale);
        this.pageBoxWidth = boxW;
        this.pageBoxHeight = boxH;

        const totalColumns = Math.max(1,
          Math.round((this.container.scrollWidth - padLeft + gap) / this.pageStep));
        this.pageCount = Math.max(1, totalColumns);
        this.page = Math.min(this.page, this.pageCount - 1);
        this.goToPage(this.page);
      } else {
        this._setMasks(false, 0, 0);
        this.viewport.style.overflowY = 'auto';
        this.container.classList.remove('page-mode');
        this.container.style.columnWidth = 'auto';
        this.container.style.transform = 'none';
        this.container.style.height = '';
        this.container.style.width = '';
        this.container.style.bottom = '';
        this.container.style.right = '';
        this.pagesPerView = 1;
        this.pageAdvance = 1;
        this.pageScale = 1;
        this.pageCount = 1;
        this.page = 0;
      }
      clearHighlights(this.container);
    }

    setMode(mode) {
      this.mode = mode;
      this.applyLayout();
    }

    async goToChapter(index) {
      this.chapterIndex = Math.max(0, Math.min(index, this.chapters.length - 1));
      this.page = 0;
      this.render();
    }

    nextPage() { if (this.mode === 'page') this.goToPage(this.page + this.pageAdvance); else this.scrollBy(0.85); }
    prevPage() { if (this.mode === 'page') this.goToPage(this.page - this.pageAdvance); else this.scrollBy(-0.85); }
    scrollBy(ratio) {
      if (!this.viewport) return;
      this.viewport.scrollBy({ top: this.viewport.clientHeight * ratio, behavior: 'smooth' });
    }
    goToPage(index) {
      if (!this.container || !this.colWidth) return;
      // 一屏两页时页码必须落在偶数起始列，否则两页会跨错章的边界。
      const advance = this.pageAdvance || 1;
      let p = Math.max(0, Math.min(Math.round(index), this.pageCount - 1));
      p = Math.floor(p / advance) * advance;
      this.page = p;
      const style = getComputedStyle(this.container);
      const padLeft = parseFloat(style.paddingLeft) || 0;
      const scale = this.pageScale || 1;
      const maxPage = Math.floor((this.pageCount - 1) / advance) * advance;
      // 末屏不足两页时按实际列数居中，不空出半屏。
      const cols = Math.min(advance, this.pageCount - this.page);
      const gap = parseFloat(style.columnGap) || 0;
      // 与本屏实际列数一致的真实占宽（与 applyLayout 的 boxWidthFor 同一公式，不含页内 padding）
      const boxW = this.colWidth * cols + gap * (cols - 1);
      const viewW = this.viewport.clientWidth || boxW;
      const center = Math.max(0, (viewW - boxW * scale) / 2);
      // 平移到第 page 列的左边缘：左页边距 + page 个「列宽+间距」，再乘缩放。
      const x = center - (padLeft + this.page * (this.pageStep || this.colWidth)) * scale;
      const viewH = this.viewport.clientHeight || 0;
      const cy = viewH && this.pageBoxHeight ? Math.max(0, (viewH - this.pageBoxHeight * scale) / 2) : 0;
      this.container.style.transform = 'translate(' + x + 'px,' + cy + 'px) scale(' + scale + ')';
      // 页组左右边界之外的区域盖住：页组从 center 开始，宽 boxW*scale
      const groupLeft = center;
      const groupRight = center + boxW * scale;
      this._setMasks(true, groupLeft, Math.max(0, viewW - groupRight));
      this._maxPage = maxPage;
    }
    getPageCount() { return this.pageCount; }
    getCurrentPage() { return this.page + 1; }

    async getUnits() { return this.units; }

    findSelectionIndex() {
      return findSelectionUnit(document);
    }

    async getVisibleText() {
      if (!this.container) return '';
      const rect = this.viewport.getBoundingClientRect();
      return Array.from(this.container.querySelectorAll('.tts-unit'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.bottom > rect.top && r.top < rect.bottom;
        })
        .map(el => el.textContent).join('');
    }

    async getChapterText() {
      return this.chapters[this.chapterIndex].text;
    }

    // 不改变当前视图，预取指定章节的朗读单元（用于跨章提前缓存）
    async getUnitsForChapter(index) {
      const ch = this.chapters[index];
      return ch ? unitsFromText(ch.text, index) : [];
    }

    isAtEnd() {
      if (this.mode === 'page') return this.page >= (this._maxPage != null ? this._maxPage : this.pageCount - 1);
      const el = this.viewport;
      return !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    }

    isAtStart() {
      if (this.mode === 'page') return this.page <= 0;
      return !this.viewport || this.viewport.scrollTop <= 2;
    }

    async goToChapterEnd(index) {
      await this.goToChapter(index);
      if (this.mode === 'page') this.goToPage(this.pageCount - 1);
      else if (this.viewport) this.viewport.scrollTop = this.viewport.scrollHeight;
    }

    async highlight(index, instant, text) {
      if (!this.container) return;
      clearHighlights(this.container);
      const el = findUnitByText(this.container, index, text);
      if (!el) return;
      el.classList.add('active');
      this._crossPages = null; // 每句重算：本句跨页分界（按播放进度提前翻页用）
      if (this.mode === 'page') {
        const style = getComputedStyle(this.container);
        const padding = parseFloat(style.paddingLeft) || 0;
        const step = this.pageStep || this.colWidth + (parseFloat(style.columnGap) || 0);
        const targetPage = Math.floor(Math.max(0, el.offsetLeft - padding) / step);
        // 对齐到当前一屏的起始列（双页时一次翻两页）
        const advance = this.pageAdvance || 1;
        const aligned = Math.floor(targetPage / advance) * advance;
        if (aligned !== this.page) this.goToPage(aligned);
        // 长句跨多页时记录分界：播放到「进入下一页的字符比例」就提前翻页。
        this._crossPages = measureSentencePages(el, this.container, step);
        this._crossFromPage = targetPage;
        this._crossBase = this.page;
      } else {
        // 打开书籍恢复位置时用 instant，避免 smooth 动画与滚动位置恢复互相覆盖
        el.scrollIntoView({ block: 'center', behavior: instant ? 'auto' : 'smooth' });
      }
    }

    // 播放进度 ratio(0~1) 对应应显示的页；未跨页/不适用返回 null。
    // marks 里页号可能因字符测量噪声回跳，取「已越过分界中的最大页」保证单调、不倒翻。
    pageForRatio(ratio) {
      const marks = this._crossPages;
      if (!marks || this.mode !== 'page') return null;
      let target = marks[0].page;
      for (const m of marks) {
        if (ratio >= m.fromRatio && m.page > target) target = m.page;
      }
      const advance = this.pageAdvance || 1;
      return Math.floor(target / advance) * advance;
    }

    markRead(index, text) { markUnitRead(this.container, index, text); }

    // 后台同步拉到电脑端新已读标记后，只重放黄标，不改滚动位置/页码。
    refreshReadMarks() { applyStoredReadMarks(this.meta, this.container, this.chapterIndex); }

    getLocationSync() {
      return { chapter: this.chapterIndex, page: this.page, scrollTop: this.viewport ? this.viewport.scrollTop : 0 };
    }

    async getLocation() {
      return this.getLocationSync();
    }

    async restoreLocation(location) {
      if (!location) return;
      this.chapterIndex = Math.max(0, Math.min(location.chapter || 0, this.chapters.length - 1));
      this.render();
      if (this.mode === 'page') this.goToPage(location.page || 0);
      else this.viewport.scrollTop = location.scrollTop || 0;
    }

    destroy() { this.container = null; this.viewport = null; }
  }

  /* ---------------- EPUB ---------------- */
  class EpubBook {
    constructor(meta, buffer) {
      this.meta = meta;
      this.type = 'epub';
      this.buffer = buffer;
      this.mode = 'page';
      this.chapterIndex = 0;
      this.units = [];
      this.page = 0;
      this.pageCount = 1;
    }

    async init() {
      // 不使用 replacements:'base64'：它会把整本书的图片在打开时全部内联成 data URL，
      // 带大图/多图的 EPUB 会因此卡在 book.ready 打不开。改用默认 blob URL，图片由
      // unlockIframes()（移除 sandbox）+ repairImages()（zip 内图片兜底）保证显示。
      this.book = window.ePub(this.buffer);
      await this.book.ready;
      // 目录 href 统一去掉 ../ 前缀，和 spine href 对齐（否则 display() 找不到 section）
      this.chapters = ((this.book.navigation && this.book.navigation.toc) || []).map(ch => {
        const c = Object.assign({}, ch);
        if (c.href) c.href = normalizeEpubHref(c.href);
        // app.js 统一读 chapter.title；EPUB 目录项只有 label，少了它顶栏会显示 undefined。
        if (!c.title) c.title = c.label || '';
        return c;
      });
      if (!this.chapters.length) this.chapters = [{ label: '正文', title: '正文', href: undefined }];
      // 目录项常只指向一章的第一个 XHTML，后续页在 spine 里没有对应目录项
      // （例如正文每章跨 2 个文件）。建立 href→spine 索引，预合成时把本章
      // 跨的所有文件都取上，否则朗读/预合成只能拿到每章第一页。
      this._spineHrefs = ((this.book.spine && this.book.spine.spineItems) || []).map(s => normalizeEpubHref(s.href || ''));
      this._chapterSpine = this.chapters.map(ch => {
        const h = normalizeEpubHref(ch.href || '').split('#')[0];
        return this._spineHrefs.indexOf(h);
      });
      // 先用章节数作为页数，让打开立刻可用；locations 遍历整本书很慢，放后台生成。
      this.pageCount = Math.max(1, this.chapters.length);
      this._locationsReady = false;
      setTimeout(() => {
        if (this.destroyed || !this.book || !this.book.locations) return;
        this.book.locations.generate(1200).then(() => {
          if (this.destroyed) return;
          this.pageCount = Math.max(1, this.book.locations.length());
          this._locationsReady = true;
          // 打开时先用章节数占位，真实页数要等 locations 生成完；生成后重算并重刷显示，
          // 否则顶栏会一直停在「1/章数」，看着像页码判定错了。
          try { this.syncChapter(); } catch (e) { /* ignore */ }
          try { if (window.readerRenderLocation) window.readerRenderLocation(); } catch (e) { /* ignore */ }
        }).catch(() => {});
      }, 0);
    }

    mount(container) {
      this.container = container;
      this.viewport = container.parentElement;
      this.rebuildRendition();
      // 首屏 rendered 回调时 viewport 可能还没布局（clientWidth=0），fitScale 会按
      // 默认 800×600 算出错误缩放、把页面推到一边看着像裁切。视口尺寸就绪后重算。
      if (typeof ResizeObserver !== 'undefined' && this.viewport) {
        try {
          this._fitObserver = new ResizeObserver(() => {
            if (!this.viewport || !this.viewport.clientWidth) return;
            // 统一走 handleResize：和 window.resize 防抖合并成一次，
            // 两处各做一遍捕获/恢复会互相冲掉，第二次把位置钉回章首。
            this.handleResize();
          });
          this._fitObserver.observe(this.viewport);
        } catch (e) { /* ignore */ }
      }
      setTimeout(() => {
        if (this.destroyed || this._rebuilding) return;
        this._rebuilding = true;
        try { this.applyLayout(); } finally { this._rebuilding = false; }
      }, 200);
    }

    // 目录 href 就算归一化后仍对不上 spine，也回退到第一页，绝不白屏。
    safeDisplayHref(href) {
      const items = (this.book.spine && this.book.spine.spineItems) || [];
      const hrefs = new Set(items.map(s => s.href));
      let h = href ? normalizeEpubHref(href) : '';
      if (h && !hrefs.has(String(h).split('#')[0])) h = '';
      if (!h && items.length) h = items[0].href;
      return this.rendition.display(h || undefined);
    }

    // 固定页尺寸：和 TXT/MOBI 同一套算法（页高=固定行数×行距，页宽=页高×固定比例），
    // 只由字号行距决定。epub.js 用固定像素宽高分页后，窗口变化只改外层缩放，不再重排。
    fixedPageSize() {
      const style = getComputedStyle(this.container);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 18) * 1.7;
      const pageH = Math.max(240, Math.round(lineHeight * PAGE_LINES));
      const colW = Math.max(140, Math.round(pageH * PAGE_ASPECT - padX));
      return { pageH, colW };
    }

    // 把固定尺寸的整组页缩放居中到视口里（窗口只影响显示比例，不影响分页）。
    // 滚动模式走原生滚动，不套 transform，否则内容高度被压缩、看起来像被裁。
    fitScale() {
      if (this.mode !== 'page') return;
      if (!this.container || !this.viewport) return;
      const host = this.container.querySelector('.epub-container');
      if (!host) return;
      // 用 host 的真实渲染宽高，不用缓存的 _fixedW/_fixedH：
      // rendered 事件里缓存值可能是上一次布局（单/双页切换前）的旧值，
      // 用它算缩放会把页面推到一边、看着像被裁。
      const boxW = host.offsetWidth || this._fixedW || 1;
      const boxH = host.offsetHeight || this._fixedH || 1;
      // 可用区要扣掉 #content 的页面内边距：否则按含 padding 的视口宽算缩放，
      // 页面会比真正可用区还宽，右侧文字被裁掉。
      const cs = getComputedStyle(this.container);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const vw = (this.viewport.clientWidth || 0) - padX;
      const vh = (this.viewport.clientHeight || 0) - padY;
      // 视口还没布局时别用假尺寸算（会把页推到一边看着像裁切），等 ResizeObserver 重算。
      if (!vw || !vh) return;
      const scale = Math.min(1, (vw - 8) / boxW, (vh - 8) / boxH);
      const x = Math.max(0, (vw - boxW * scale) / 2);
      const y = Math.max(0, (vh - boxH * scale) / 2);
      host.style.transformOrigin = '0 0';
      host.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + Math.max(0.15, scale) + ')';
    }

    rebuildRendition() {
      if (this.rendition) {
        try { this.rendition.destroy(); } catch (e) { /* ignore */ }
      }
      this.container.innerHTML = '';
      if (this.viewport) this.viewport.style.overflowY = this.mode === 'page' ? 'hidden' : 'auto';
      const m = this.fixedPageSize();
      // 双页总宽 = 两页 + 中缝（epub.js 默认 gap≈页宽/6，取整避免小数）。
      const gap = Math.round(m.colW / 6);
      const spreadW = m.colW * 2 + gap;
      const viewW = (this.viewport && this.viewport.clientWidth) || spreadW;
      const scroll = this.mode !== 'page';
      // 按页模式：固定页几何，视口够宽才双页（手机窄屏单页，字不会被缩到极小）。
      // 滚动模式：宽高都用 100% 铺满视口、随宽度重排，绝不用固定 colW——
      // 否则手机视口（430px）比 colW+padding（约 483px）窄会横向裁一截，
      // 且封面 iframe 会塌成 22px 空白、要翻页才显示。
      const twoUp = !scroll && viewW >= spreadW;
      this._fixedW = scroll ? '100%' : (twoUp ? spreadW : m.colW);
      this._fixedH = scroll ? '100%' : m.pageH;
      this._spread = twoUp;
      this.rendition = this.book.renderTo(this.container, {
        width: this._fixedW,
        height: this._fixedH,
        manager: 'default',
        spread: twoUp ? 'auto' : 'none',
        minSpreadWidth: twoUp ? Math.round(spreadW * 0.8) : spreadW + 1,
        allowScriptedContent: true
      });
      this.rendition.flow(scroll ? 'scrolled' : 'paginated');
      this.rendition.on('rendered', () => {
        // 每次 epub.js 重建 iframe 后都要重新套缩放，否则新 iframe 按固定像素宽
        // 直接溢出视口，看起来像左右被裁切。延迟一帧等布局定稿后再按真实宽高居中。
        this.fitScale();
        requestAnimationFrame(() => this.fitScale());
        this.unlockIframes();
        const loc = this.rendition.currentLocation && this.rendition.currentLocation();
        this.currentHref = (loc && loc.start && loc.start.href) || '';
        setTimeout(() => this.prepareContent(), 30);
        // iframe 可能在这次 rendered 之后才真正换好；单次重套会打在旧文档上，
        // 表现为「刚进去已读黄标没有，切章回来才有」。轮询到分句真正出现再套。
        setTimeout(() => this._ensureReadMarksApplied(), 60);
        this.syncChapter();
        // 滚动模式下真正滚动的是 .epub-container（在 #content 内），#viewport 自身不滚动，
        // 原来的 #viewport scroll 监听收不到，页码会一直停在同一页。给真正的滚动容器补上监听。
        const host = this.container && this.container.querySelector('.epub-container');
        if (host && !host.dataset.readerScrollBound) {
          host.dataset.readerScrollBound = '1';
          host.addEventListener('scroll', () => {
            // 拖窗口/重排期间 epub.js 会把 scrollTop 清成 0/7px。这里抓住假归零
            // 立刻拉回，比在 resize 事件里抢时机可靠——重排发生在 resize 之后，
            // 在 resize 里设的位置随后又被冲掉，只有 scroll 这一刻才看得到真凶。
            // 必须在 _settingScroll 判断之前：锚点恢复自己会用 _setScrollProgrammatic
            // 置位该标记，不能让它挡住下一次拖动步的假归零拦截。
            if (this._guardResizeWipe()) return;
            if (this._settingScroll) return;
            // 用户主动滚动：立刻终止重排期的锚点校正循环，别跟人手抢位置。
            this._resizeLoopOn = false;
            if (Date.now() >= (this._resizeGuardUntil || 0) &&
                this._anchorGen && Date.now() < this._anchorUntil) this._anchorGen++;
            try {
              if (window.readerOnScroll) window.readerOnScroll();
              else if (window.readerRenderLocation) window.readerRenderLocation();
            } catch (e) { /* ignore */ }
          }, { passive: true });
        }
        // 少数 EPUB 由 iframe 文档自己滚（本书滚的是外层 host，但别的书不一定）。
        // 只监听 #viewport 会漏掉这两种容器，滚动过程中进度一直不写，重开就回章首。
        const frame = this.container && this.container.querySelector('iframe');
        if (frame && !frame.dataset.readerScrollBound) {
          frame.dataset.readerScrollBound = '1';
          try {
            const fd = frame.contentDocument;
            if (fd) fd.addEventListener('scroll', () => {
              if (this._guardResizeWipe()) return;
              if (this._settingScroll) return;
              this._resizeLoopOn = false; // 用户主动滚动，终止重排期校正循环
              if (Date.now() >= (this._resizeGuardUntil || 0) &&
                  this._anchorGen && Date.now() < this._anchorUntil) this._anchorGen++;
              try { if (window.readerOnScroll) window.readerOnScroll(); } catch (e) { /* ignore */ }
            }, { passive: true });
          } catch (e) { /* ignore */ }
        }
        // epub.js 的 rendered 事件在翻页之后才到，顶栏章节/页码必须在这里再刷一次，
        // 否则会慢一拍（显示上一章的名字）。
        try { if (window.readerRenderLocation) window.readerRenderLocation(); } catch (e) { /* ignore */ }
      });
      const href = this.chapters[this.chapterIndex] && this.chapters[this.chapterIndex].href;
      return this.safeDisplayHref(href);
    }

    // 移除 epub.js 默认加的 sandbox，否则 WebView 里图片等资源容易被拦截
    unlockIframes() {
      const frames = this.container ? this.container.querySelectorAll('iframe') : [];
      frames.forEach(frame => {
        try { frame.removeAttribute('sandbox'); } catch (e) { /* ignore */ }
        try {
          const doc = frame.contentDocument;
          if (doc && doc.head && !doc.getElementById('reader-no-scrollbar')) {
            const style = doc.createElement('style');
            style.id = 'reader-no-scrollbar';
            // 1) 隐藏滚动条；2) 清掉 epub.js 按 viewport 注入的多余横向 padding，
            //    页边距统一由外层 #content 的 --reader-margin 控制，避免双重边距/框框；
            // 3) 纯 SVG 封面页 height="100%" 在滚动流里算不出高度、iframe 塌成 22px 空白，
            //    给 body>svg 一个按视口宽度撑满的最小高度，让首屏就能看到封面。
            style.textContent = 'html,body{scrollbar-width:none!important;-ms-overflow-style:none!important;}' +
              '::-webkit-scrollbar{width:0!important;height:0!important;display:none!important;}' +
              // epub.js 会给 iframe body 注入上下各 20px padding（左右已被外层 --reader-margin
              // 接管）。不清掉的话 EPUB 上下边距 = 外层 48 + 内层 20 = 68px，比 TXT/MOBI
              // 多出 40px，同样页边距设置下三格式排版对不齐。全部清零，边距只由外层统一控制。
              'body{padding:0!important;margin:0!important;}' +
              // 关键：滚动模式下 iframe 宽度就是容器可用宽度，正文必须在这个宽度内排版。
              // 有些书的 CSS 给了固定宽度/负边距/不换行的长英文或 URL，渲染后超出 iframe 右边界，
              // 被外层裁掉半个字。这里在渲染前就约束：所有元素不超父宽、长串强制换行、图片等比缩放，
              // 让内容「在规定宽度内生成」而不是生成后再裁（用户明确要求）。
              // 只在滚动模式注入：按页模式依赖 epub.js 的固定列布局，强加 max-width 会破坏分页。
              (this.mode !== 'page'
                ? 'body{overflow-x:hidden!important;}' +
                  'body *{max-width:100%!important;box-sizing:border-box!important;}' +
                  'body,body *{overflow-wrap:break-word!important;word-wrap:break-word!important;}' +
                  'img,svg,table,pre,video,canvas{max-width:100%!important;height:auto!important;}'
                : '') +
              'body>svg{display:block;width:100%!important;height:auto!important;min-height:60vh;}';
            doc.head.appendChild(style);
          }
          // iframe 内的滚轮不会冒泡到父页面：按页模式桥接成翻页，滚动模式转给真正的滚动容器
          if (doc && doc.documentElement && !doc.documentElement.dataset.wheelHook) {
            doc.documentElement.dataset.wheelHook = '1';
            doc.addEventListener('wheel', e => {
              if (!window.readerWheelTurn) return;
              if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
              const dy = e.deltaY;
              if (!dy) return;
              if (this.mode !== 'page') {
                // Koodo Reader 的 scrollChapter 做法：章内滚动完全交给浏览器原生，
                // 不 preventDefault、也不手动 scrollTop —— 原生才有完整的惯性与顺滑手感。
                // 只在贴住章末(dy>0)/章首(dy<0)时才拦下这一下滚轮去切章，
                // 切章走带节流的 wheelTurn，惯性尾段不会连跳多章。
                const s = this._scrollState();
                const atNextEdge = s.max <= 2 || s.top >= s.max - 2;
                const atPrevEdge = s.max <= 2 || s.top <= 2;
                if ((dy > 0 && atNextEdge) || (dy < 0 && atPrevEdge)) {
                  // 用户要求：滚到当前章的顶/底就停住，不因为继续滚动而自动跳到下一章/下一页。
                  // 换章交给目录或翻页按钮（翻页按钮仍走 turnPage→advanceSection），滚轮只管本章滚动。
                  e.preventDefault();
                }
                // 章内：不拦截，让 .epub-container 原生滚动；页码由它自己的 scroll 监听刷新。
                return;
              }
              e.preventDefault();
              // 不做时间节流：EPUB iframe 内连续滚动也立即连续翻页
              window.readerWheelTurn(dy > 0 ? 1 : -1);
            }, { passive: false });
          }
          // iframe 内的选区事件不会冒泡到父页面，主动通知父页面更新“从这里朗读”按钮
          if (doc && doc.documentElement && !doc.documentElement.dataset.selectionHook) {
            doc.documentElement.dataset.selectionHook = '1';
            doc.addEventListener('mouseup', () => {
              try { if (window.readerOnSelection) window.readerOnSelection(); } catch (e) { /* ignore */ }
            });
          }
          // iframe 内的键盘事件同样不冒泡到主文档：焦点在 EPUB 正文时，空格控制
          // 朗读播放/暂停、a/s/d/g/r 调倍速。桥接到 app.js 暴露的同一套逻辑，
          // 保证侧栏/正文行为一致。
          if (doc && doc.documentElement && !doc.documentElement.dataset.spaceHook) {
            doc.documentElement.dataset.spaceHook = '1';
            doc.addEventListener('keydown', e => {
              if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
              const t = e.target;
              if (t && t.closest && t.closest('input, textarea, select, button, summary, a, [contenteditable="true"]')) return;
              const k = String(e.key || '').toLowerCase();
              if (e.code === 'Space' || e.key === ' ') {
                e.preventDefault();
                try { if (window.readerToggleTtsPlayPause) window.readerToggleTtsPlayPause(); } catch (err) { /* ignore */ }
              } else if (k === 'a' || k === 's' || k === 'd' || k === 'g' || k === 'r') {
                e.preventDefault();
                try { if (window.readerRateKey) window.readerRateKey(k); } catch (err) { /* ignore */ }
              }
            });
          }
        } catch (e) { /* ignore */ }
      });
    }

    contentDocument() {
      const contents = this.rendition && this.rendition.getContents();
      return contents && contents[0] && contents[0].document;
    }

    // 记录章节内每个元素相对正文的字号比例，供改字号时按比例缩放（保留标题/小字差异）
    captureFontRatios(doc) {
      if (!doc.body || doc.body.dataset.fontRatiosReady === '1') return;
      const view = doc.defaultView || window;
      let base = 16;
      try { base = parseFloat(view.getComputedStyle(doc.body).fontSize) || 16; } catch (e) { /* ignore */ }
      const selector = 'p,h1,h2,h3,h4,h5,h6,div,span,li,td,th,blockquote,pre,figcaption,cite,em,strong,small';
      doc.querySelectorAll(selector).forEach(el => {
        try {
          const size = parseFloat(view.getComputedStyle(el).fontSize) || base;
          const ratio = Math.max(0.4, Math.min(4, size / base));
          el.dataset.origRatio = String(Math.round(ratio * 1000) / 1000);
        } catch (e) { /* ignore */ }
      });
      doc.body.dataset.fontRatiosReady = '1';
    }

    applyTheme() {
      const doc = this.contentDocument();
      if (!doc || !doc.head) return;
      const themes = {
        dark: { bg: '#14161a', text: '#ffffff', link: '#8ab4f8', track: '#1a1d22', thumb: '#4a525e' },
        light: { bg: '#ffffff', text: '#22262c', link: '#0b57d0', track: '#f0f1f3', thumb: '#c4c9d1' },
        sepia: { bg: '#f4ecd8', text: '#4a3f2f', link: '#8a5a2b', track: '#eaddc0', thumb: '#c8b48c' }
      };
      const settings = Settings.get();
      const t = themes[settings.theme] || themes.dark;
      const fontMap = {
        system: '-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
        serif: '"SimSun","Songti SC",Georgia,serif',
        sans: '"Microsoft YaHei","PingFang SC",Arial,sans-serif',
        kai: 'KaiTi,STKaiti,"Kaiti SC",serif'
      };
      const fontFamily = fontMap[settings.font] || fontMap.system;
      const fontSize = Number(settings.size) || 18;
      const lineHeight = (Number(settings.line) || 30) / fontSize;
      // 必须在注入自己的样式前记录原始比例，否则读到的已是缩放后的字号
      this.captureFontRatios(doc);
      let style = doc.getElementById('reader-theme-style');
      if (!style) {
        style = doc.createElement('style');
        style.id = 'reader-theme-style';
        doc.head.appendChild(style);
      }
      // 只统一字体与行距，不再把所有元素 font-size 设成 inherit，
      // 否则标题、注释、小字会被抹平成同一个大小。
      style.textContent =
        'html,body{background:' + t.bg + '!important;color:' + t.text + '!important;' +
          'font-family:' + fontFamily + '!important;font-size:' + fontSize + 'px!important;' +
          'line-height:' + lineHeight.toFixed(2) + '!important;}' +
        'p,div,span,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,pre,figcaption,cite,em,strong,small{' +
          'font-family:inherit!important;line-height:inherit!important;}' +
        'html body a,html body a:link,html body a:visited,html body a:hover{' +
          'color:' + t.link + '!important;text-decoration:underline!important;}' +
        'html body a *{color:inherit!important;}' +
        // 书内 CSS 常用 body{background:#fff/bg-image} 或 *{box-shadow}，
        // 会把阅读主题的背景盖掉或给正文加框；统一压掉，背景/边框由阅读器控制。
        'html,body{background-image:none!important;box-shadow:none!important;text-shadow:none!important;}' +
        'p,div,li,td,th,blockquote,pre{background-image:none!important;}' +
        'font[face],font[size],font[color]{font-family:inherit!important;font-size:inherit!important;color:inherit!important;}' +
        '::-webkit-scrollbar{width:0!important;height:0!important;display:none!important;}' +
        '::-webkit-scrollbar-track{background:transparent!important;}' +
        '::-webkit-scrollbar-thumb{background:transparent!important;border:0!important;}' +
        '* {scrollbar-width:none!important;-ms-overflow-style:none!important;}' +
        '.tts-unit.active,.tts-unit.read.active{background:rgba(90,150,255,.32)!important;border-radius:3px!important;box-shadow:0 0 0 1px rgba(90,150,255,.85)!important;}' +
        '.tts-unit.read{background:linear-gradient(transparent 52%,rgba(255,213,59,.45) 52%)!important;border-radius:2px!important;}' +
        '.tts-unit.pb-done{box-shadow:inset 0 -2px 0 rgba(16,185,129,.85)!important;border-radius:2px!important;}' +
        '.tts-unit.pb-done.active{background:rgba(90,150,255,.32)!important;box-shadow:0 0 0 1px rgba(90,150,255,.85),inset 0 -2px 0 rgba(16,185,129,.85)!important;}' +
        (document.body && document.body.dataset.panel !== 'ai'
          // 非朗读面板：黄标、预合成绿线都不显示，正文保持干净。
          // applyPrebuiltDone/applyStoredReadMarks 已不再给非 AI 面板加 class，
          // 这里再清 box-shadow 兜底，防止切面板瞬间残留的绿线闪一下。
          // 朗读高亮(.active)的蓝框不受影响。
          ? '.tts-unit.read:not(.active){background:none!important;}' +
            '.tts-unit.pb-done:not(.active){box-shadow:none!important;}'
          : '');
      // 书籍自带 CSS 常用 .chapter a{color:#000!important} 等高优先级规则，
      // 会压过上面注入的 a{...}!important。直接给每个链接写 inline !important
      // （CSS 中优先级最高），并让链接内子元素继承，确保各主题下都能正确着色。
      doc.querySelectorAll('a').forEach(a => {
        a.style.setProperty('color', t.link, 'important');
        a.querySelectorAll('*').forEach(child => {
          child.style.setProperty('color', 'inherit', 'important');
        });
      });
      // 按比例应用字号：正文=设置字号，标题=原比例×设置字号
      doc.querySelectorAll('[data-orig-ratio]').forEach(el => {
        const ratio = parseFloat(el.dataset.origRatio) || 1;
        el.style.setProperty('font-size', (fontSize * ratio).toFixed(2) + 'px', 'important');
      });
      // 内容归一化（只加语义 class、剥离 <font> 硬编码，不动文字顺序）
      normalizeContent(doc.body);
      // 深色主题下把书籍自带 CSS 的深色标题/小字提亮
      liftDarkText(doc.body);
    }

    // 把 epub.js 生成的 blob 图片转成 data URL：安卓 WebView 在 file:// 下会拦截
    // iframe 内的 blob 图片（naturalWidth=0），data URL 则不受影响。
    // blob URL 无法反查 zip 路径、epub.js 也不写 data-orig-src，所以直接 fetch blob
    // 读成 Blob 再转 data URL，与 MOBI 的处理方式一致，不依赖 currentHref。
    repairImages() {
      const doc = this.contentDocument();
      if (!doc) return;
      // 1) <img src="blob:..."> → data URL（安卓 WebView file:// 下 blob 被拦截）
      const imgs = Array.from(doc.querySelectorAll('img'));
      imgs.forEach(img => {
        const src = img.getAttribute('src') || '';
        if (!src || /^data:/i.test(src) || /^https?:/i.test(src)) return;
        if (!/^blob:/i.test(src)) return;
        blobToDataUrl(src).then(dataUrl => {
          if (dataUrl && !this.destroyed && img.getAttribute('src') === src) {
            img.setAttribute('src', dataUrl);
            presizeImage(img, dataUrl);
          }
        }).catch(() => {});
      });
      // 2) SVG <image xlink:href="blob:...">：repairImages 旧版只处理 <img>，
      //    纯 SVG 封面/插图里的 <image> 在安卓 WebView 里同样加载失败。
      const svgImages = Array.from(doc.querySelectorAll('image'));
      svgImages.forEach(img => {
        const href = img.getAttribute('xlink:href') || img.getAttribute('href') || '';
        if (!/^blob:/i.test(href)) return;
        blobToDataUrl(href).then(dataUrl => {
          if (dataUrl && !this.destroyed) {
            img.setAttribute('xlink:href', dataUrl);
            img.setAttribute('href', dataUrl);
          }
        }).catch(() => {});
      });
      // 3) 已经是 data URL 的 <img> 也预置尺寸（打开时不跳动）
      imgs.forEach(img => {
        const src = img.getAttribute('src') || '';
        if (/^data:image\//i.test(src) && !img.dataset.sized) presizeImage(img, src);
      });
    }

    prepareContent() {
      const doc = this.contentDocument();
      if (!doc || !doc.body) return;
      this.applyTheme();
      this.repairImages();
      if (doc.body.dataset.ttsReady === '1') return;
      this.units = [];
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent || /^(script|style)$/i.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      mergeIsolatedSymbols(nodes).forEach(node => {
        const sentences = splitSentences(node.nodeValue);
        if (!sentences.length) return;
        const fragment = doc.createDocumentFragment();
        // 若文本位于超链接内，新建的 tts-unit span 必须继承链接颜色，
        // 否则书籍 CSS 的 "a span{color:#000!important}" 会把链接文字压成黑色。
        const parent = node.parentNode;
        const inLink = parent && parent.closest && parent.closest('a');
        const unitStart = this.units.length;
        sentences.forEach(sentence => {
          const span = doc.createElement('span');
          span.className = 'tts-unit';
          span.setAttribute('data-tts', String(this.units.length));
          span.textContent = sentence;
          if (inLink) span.style.setProperty('color', 'inherit', 'important');
          // index 必须与 data-tts 完全一致（push 前 length=0 → index=0）。
          // 曾用 length-1 导致 unit.index 比 data-tts 小 1：文本匹配命中时靠
          // findUnitByText 兜底掩盖，一旦繁简切换/异体字让文本匹配失败，就退回
          // byIndex 定位到上一句，表现为「标这句却读上一句」。TXT 的路径本来就是
          // index=length，这里对齐它。
          this.units.push({ text: sentence, index: this.units.length, chapter: this.chapterIndex });
          fragment.appendChild(span);
        });
        tagLegacyUnits(this.units.slice(unitStart), node.nodeValue);
        node.parentNode.replaceChild(fragment, node);
      });
      doc.body.dataset.ttsReady = '1';
      // 手机端：iframe 内点击句子也能直接从该句朗读（事件不冒泡到父页面）
      const docRoot = doc && doc.documentElement;
      if (docRoot && !docRoot.dataset.unitTapHook) {
        docRoot.dataset.unitTapHook = '1';
        doc.addEventListener('click', event => {
          try { if (window.readerOnUnitTap) window.readerOnUnitTap(event); } catch (e) { /* ignore */ }
        });
      }
      applyStoredReadMarks(this.meta, doc, this.chapterIndex);
      applyPrebuiltDone(doc);
      // 首次打开时 iframe 才注入 tts-unit，简体显示转换又要 replaceChild 重建节点，
      // 固定延迟赶不上大书/慢设备，表现为「刚进去已读黄标没有，切章回来才有」。
      // 观察 DOM 变化，幂等重套已读和预合成标记，几秒后自动断线。
      this._watchReadMarks(doc);
    }

    _watchReadMarks(doc) {
      if (!doc || !doc.body || typeof MutationObserver === 'undefined') return;
      // 旧 iframe 的观察器还挂着时，新 iframe 会因为「已有 _markObs」被守卫挡住，
      // 简繁替换文本节点后不再重套已读黄标——表现为首次打开没有、切章回来才有。
      // 文档换了就先断开旧的，给新文档重新挂；同一文档重复调用直接跳过。
      if (this._markObs && this._markObsDoc === doc) return;
      if (this._markObs) {
        try { this._markObs.disconnect(); } catch (e) { /* ignore */ }
        this._markObs = null;
        this._markObsDoc = null;
      }
      const self = this;
      let last = 0;
      const obs = new MutationObserver(() => {
        if (self.destroyed || self.mode === 'page') return;
        const now = Date.now();
        if (now - last < 100) return;
        last = now;
        try {
          const d = self.contentDocument();
          if (!d) return;
          applyStoredReadMarks(self.meta, d, self.chapterIndex);
          applyPrebuiltDone(d);
        } catch (e) { /* ignore */ }
      });
      try { obs.observe(doc.body, { childList: true, subtree: true }); } catch (e) { return; }
      this._markObs = obs;
      this._markObsDoc = doc;
      setTimeout(() => {
        try { obs.disconnect(); } catch (e) { /* ignore */ }
        if (self._markObs === obs) { self._markObs = null; self._markObsDoc = null; }
      }, 6000);
    }

    // rendered 回调里 iframe 未必已经换好，分句也可能还没注入。轮询到真正出现
    // 再重套已读/预合成标记，避免「首次打开没有、切章回来才有」。
    _ensureReadMarksApplied() {
      const self = this;
      let tries = 0;
      const tryApply = () => {
        if (self.destroyed || tries++ > 40) return;
        const doc = self.contentDocument();
        if (doc && doc.body && doc.body.querySelector('.tts-unit')) {
          try {
            applyStoredReadMarks(self.meta, doc, self.chapterIndex);
            applyPrebuiltDone(doc);
            self._watchReadMarks(doc);
          } catch (e) { /* ignore */ }
          return;
        }
        setTimeout(tryApply, 100);
      };
      tryApply();
    }

    // 把任意 spine href 映射到所属目录章节号。目录项往往只指向一章的第一个
    // XHTML，章内后续页（例如「导论」的 story_2-14）在目录里没有入口：用精确
    // href 匹配会 found=-1，syncChapter 就不改章节号，而恢复位置过程中一次
    // 过渡态的 cover 渲染又把章节号写成 0，于是已读/预合成按 chapter=0 找不到
    // 记录——表现就是「章节第二页重开后已读黄标和绿线都没有」。
    // 用 spine 顺序归章：本章起点 ≤ 该页 < 下一章起点，章内任意页都能归到正确章。
    _chapterForHref(href) {
      const base = normalizeEpubHref(href || '').split('#')[0];
      if (!base || !this._spineHrefs || !this._chapterSpine) return -1;
      let si = this._spineHrefs.indexOf(base);
      if (si < 0) si = this._spineHrefs.findIndex(h => h === base || h.endsWith('/' + base) || base.endsWith('/' + h));
      if (si < 0) return -1;
      // 找最后一个起点 ≤ si 的目录章
      let found = -1;
      for (let j = 0; j < this._chapterSpine.length; j++) {
        const s = this._chapterSpine[j];
        if (s >= 0 && s <= si) found = j; else if (s > si) break;
      }
      return found;
    }

    syncChapter() {
      const location = this.rendition && this.rendition.currentLocation();
      if (!location || !location.start) return;
      const href = normalizeEpubHref(location.start.href);
      const base = href ? href.split('#')[0] : '';
      // 优先按 spine 顺序归章（覆盖目录里没有入口的章内后续页）
      let found = this._chapterForHref(base);
      if (found < 0 && base) {
        // 目录 href 和 spine href 的 OPF 前缀可能不同（Text/x.xhtml vs OEBPS/Text/x.xhtml），
        // 只做单向 indexOf 会漏配，章节号就一直停在前一章。双向按路径尾部比对。
        found = this.chapters.findIndex(ch => {
          const c = normalizeEpubHref(ch.href);
          if (!c) return false;
          const b = c.split('#')[0];
          return b === base || b.endsWith('/' + base) || base.endsWith('/' + b);
        });
      }
      // 恢复位置保护期内，忽略比目标章靠前的过渡态渲染（恢复时 epub.js 会先
      // 闪一下 cover/封面，它归到第 0 章；若让它改章节号，刚恢复的 chapter=12
      // 就被冲成 0，导致已读/预合成按章查不到——「章节第二页重开没标记」）。
      if (Date.now() < (this._restoreChapterUntil || 0) && found >= 0 &&
          found < (this._restoreChapterTarget || 0)) return;
      if (found >= 0) {
        if (found !== this.chapterIndex) this._chapterUnits = null;
        this.chapterIndex = found;
      }
    try {
      if (this.book.locations && location.start.cfi && this.book.locations.locationFromCfi) {
        // 当前 epub.js 的 locations 没有 locationToPage，只有 locationFromCfi
        // （返回 _locations 数组里的 0-based 下标）。误用不存在的方法会抛异常被
        // 吞掉，页码就一直停在 1，看着像「翻页页码不更新」。
        const loc = this.book.locations.locationFromCfi(location.start.cfi);
        if (typeof loc === 'number' && loc >= 0) {
          this.page = Math.min(loc, Math.max(0, this.pageCount - 1));
        }
      }
    } catch (e) { /* ignore */ }
      // 滚动模式的页码按「本章起始全局页 + 章内滚动页数」显示，
      // 必须在章节渲染（syncChapter）时记下起点，章内滚动不再改它。
      if (this.mode !== 'page') this._scrollBasePage = this.page;
    }

    setMode(mode) {
      if (mode === this.mode) return Promise.resolve();
      this.mode = mode;
      // 尚未挂载时只记录模式，mount() 会按最新 mode 构建 rendition
      if (!this.container) return Promise.resolve();
      return this.rebuildRendition();
    }

    // 字号变化要重建固定页几何；纯窗口缩放只重新套显示缩放，绝不能让 epub.js
    // 按新视口重排（那会导致页宽跟着窗口变，且缩放后切换模式出现裁切）。
    // force=true（外观参数变化）：即使 wantW/wantH 字符串相同也强制重建——
    // 某些书的 line/size 比值让 computed line-height 恰好不变，若按字符串判断
    // 就不重建，iframe 内字号变了但分页几何没变，文字溢出/裁切。重建后恢复位置。
    // 滚动模式下重建 rendition 会把滚动位置清零、跳回章节开头。记录重建前的
    // 章内滚动比例，重建后按新高度还原；布局变化（调字号/拖窗口宽度）时停在当前处。
    _captureScrollRatio() {
      if (this.mode === 'page') return null;
      try {
        const s = this._scrollState();
        if (!s || !s.el || s.max <= 0) return null;
        return s.top / s.max;
      } catch (e) { return null; }
    }
    _restoreScrollRatio(ratio) {
      if (ratio == null || this.mode === 'page' || this.destroyed) return;
      const apply = () => {
        if (this.destroyed) return;
        try {
          const s = this._scrollState();
          if (s && s.el && s.max > 0) this._setScrollTop(s.el, Math.round(ratio * s.max));
        } catch (e) { /* ignore */ }
      };
      requestAnimationFrame(() => { if (!this.destroyed) setTimeout(apply, 40); });
    }

    // 改窗口宽度时 epub.js 会自己重排：外层 viewport 可能不再滚动、真正的滚动容器
    // 换成 iframe 内部，按滚动比例恢复会落到章首。改用「视口顶部可见句子」做锚点，
    // 重排后按 index（文本兜底）找回同一句并对齐到原位置，容器换了也不影响。
    _captureAnchor() {
      if (this.mode === 'page') return null;
      try {
        const doc = this.contentDocument();
        if (!doc) return null;
        const units = Array.prototype.slice.call(doc.querySelectorAll('.tts-unit'));
        if (!units.length) return null;
        const s = this._scrollState();
        if (!s || !s.el) return null;
        // 记录当时真正滚动的容器：改宽度后容器可能从外层 host 换成 iframe 内部，
        // 恢复时必须滚回同一个容器，否则 delta 坐标系不一致、恢复落到章首。
        let scope = 'iframe';
        try {
          const host = this.container && this.container.querySelector('.epub-container');
          if (host && s.el === host) scope = 'host';
          else if (this.viewport && s.el === this.viewport) scope = 'viewport';
          else if (doc.body && s.el === doc.body) scope = 'body';
          else if (doc.scrollingElement && s.el === doc.scrollingElement) scope = 'iframe';
        } catch (e) { /* ignore */ }
        const inFrame = (scope === 'iframe' || scope === 'body');
        // 关键：iframe 内元素的 getBoundingClientRect() 是 iframe 坐标系，
        // 外层 host 的 rect 是主文档坐标系。以前直接相减，滚动外层 host 时
        // iframe 内 rect 恒定不变 → 每次都捕获同一句（章首标题），重开就跳章首。
        // 统一换算：外层滚动时加上 iframe 在主文档中的偏移；iframe 自己滚时视口顶为 0。
        const frame = this.container && this.container.querySelector('iframe');
        const frameRect = frame && !inFrame ? frame.getBoundingClientRect() : null;
        const top = inFrame ? 0 : s.el.getBoundingClientRect().top;
        let best = null, bd = Infinity, offset = 0;
        for (const u of units) {
          const r = u.getBoundingClientRect();
          const absTop = frameRect ? frameRect.top + r.top : r.top;
          const d = Math.abs(absTop - top);
          if (d < bd) { bd = d; best = u; offset = absTop - top; }
        }
        if (!best) return null;
        return {
          index: units.indexOf(best),
          text: (best.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
          offset: Math.max(-40, Math.min(120, Math.round(offset))),
          scope,
          // 整章滚动比例：锚点匹配失败（换宽度/简体重排）时仍能停在章内同一段，
          // 绝不能回退成 0（那会把位置钉在章首）。
          ratio: s.max > 0 ? s.top / s.max : null,
          scrollTop: Math.round(s.top)
        };
      } catch (e) { return null; }
    }

    // 同步把锚点句子对齐回视口顶部。纯操作、不含代次逻辑：_restoreAnchor 的
    // 延迟校正和拖窗口时的假归零拦截都复用它。句子（index/text）是重排中唯一
    // 稳定的参照，像素比例会随 max 每一步变化而忽大忽小。
    _applyAnchorSync(anchor) {
      try {
        const doc = this.contentDocument();
        if (!doc || !doc.body) return false;
        const units = Array.prototype.slice.call(doc.querySelectorAll('.tts-unit'));
        if (!units.length) return false;
        // 优先按文本：简体重排会插入/删掉句子，index 对应的已不是原来那句，
        // 用 index 优先会把「另一句」拉到 offset，看着像位置越偏越远。
        // 文本是唯一稳定的身份；只有文本找不到（书被换掉）才退回 index。
        const target = units.find(u => (u.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80) === anchor.text) ||
          (anchor.index >= 0 && units[anchor.index]);
        if (!target) return false;
        // 只操作真正的滚动容器。以前把 iframe 文档、外层 host、viewport 三层
        // 全改一遍，重排未定稿时三份 delta 会叠加，拖窗口时位置忽大忽小。
        const s = this._scrollState();
        if (!s || !s.el || s.max <= 0) return false;
        const wantTop = anchor.offset || 0;
        const inIframe = s.el === doc.scrollingElement || s.el === doc.documentElement || s.el === doc.body;
        let targetInView;
        if (inIframe) {
          targetInView = target.getBoundingClientRect().top;
        } else {
          // 滚动容器在主文档（host / viewport），target 在 iframe 里：
          // iframe 在主文档的偏移 + target 在 iframe 内的偏移 = target 在容器坐标系的位置。
          const frame = this.container && this.container.querySelector('iframe');
          if (!frame) return false;
          targetInView = frame.getBoundingClientRect().top - s.el.getBoundingClientRect().top +
            target.getBoundingClientRect().top;
        }
        // scrollTop + (当前可视位置 - 目标位置) = 目标在容器里的绝对滚动位置。
        // 这是幂等的：重复调用算出的新 top 相同，不会像 delta 累加那样越滚越远。
        const newTop = Math.max(0, Math.min(s.max, s.el.scrollTop + targetInView - wantTop));
        if (Math.abs(s.el.scrollTop - newTop) > 1) this._setScrollProgrammatic(s.el, newTop);
        return true;
      } catch (e) { return false; }
    }

    _restoreAnchor(anchor) {
      if (!anchor || this.mode === 'page' || this.destroyed) return;
      const gen = (this._anchorGen || 0) + 1;
      this._anchorGen = gen;
      this._anchorUntil = Date.now() + 1900;
      const apply = () => {
        if (this.destroyed || this._anchorGen !== gen) return false;
        return this._applyAnchorSync(anchor);
      };
      // epub.js 重排/换 iframe 会把滚动清到章首，而且发生时机不固定（首次渲染、resize、
      // 字体加载都可能各来一次）。以前「成功一次就 done」会在重排之前恢复完，随后被冲掉；
      // 改成多次幂等校正，最后一次落在重排全部结束之后。用户主动滚动会让代次失效，
      // 不会把人硬拉回来。
      [100, 320, 650, 1100, 1700].forEach(ms => {
        setTimeout(() => { if (!this.destroyed && this._anchorGen === gen) apply(); }, ms);
      });
    }

    // 冷启动恢复专用：epub.js 首屏会反复重排（封面→正文→简体/字体加载→布局定稿），
    // 每次都可能把滚动清回章首。固定几个延迟点只是打地鼠，最后一次补位之后仍会再冲一次。
    // 改成每帧幂等校正：锚点句子优先，找不到时用保存的像素/比例顶住；位置连续稳定
    // 一段时间且不在重排保护期才停。用户主动滚动会在 scroll 事件里递增代次，立即退出。
    _startRestoreAnchorLoop(anchor, location, duration) {
      if (this.destroyed || this.mode !== 'scroll') return;
      const gen = (this._anchorGen || 0) + 1;
      this._anchorGen = gen;
      const life = duration || 5200;
      this._anchorUntil = Date.now() + life;
      const started = Date.now();
      let stableSince = 0;
      let lastTop = null;
      const tick = () => {
        if (this.destroyed || this._anchorGen !== gen) return;
        if (Date.now() - started > life) {
          this._anchorUntil = 0;
          return;
        }
        try {
          const s = this._scrollState();
          if (s && s.el && s.max > 0) {
            let handled = false;
            if (anchor) handled = this._applyAnchorSync(anchor);
            if (!handled && typeof location.scrollTop === 'number' && location.scrollTop <= s.max) {
              const want = Math.round(location.scrollTop);
              if (Math.abs(s.el.scrollTop - want) > 1) this._setScrollProgrammatic(s.el, want);
              handled = true;
            } else if (!handled && location.ratio != null) {
              const want = Math.round(location.ratio * s.max);
              if (Math.abs(s.el.scrollTop - want) > 1) this._setScrollProgrammatic(s.el, want);
              handled = true;
            }
            const top = s.el.scrollTop;
            if (handled && lastTop !== null && Math.abs(top - lastTop) <= 1) {
              if (!stableSince) stableSince = Date.now();
            } else {
              stableSince = 0;
            }
            lastTop = top;
            if (stableSince && Date.now() - stableSince > 900 &&
                Date.now() >= (this._resizeGuardUntil || 0)) {
              this._anchorUntil = 0;
              return;
            }
          } else {
            stableSince = 0;
            lastTop = null;
          }
        } catch (e) { /* ignore */ }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    // 供 app.js 在调字号/行距/边距时抓「句子锚点快照」。连续调节必须锁定第一次
    // 抓到的锚点，中途重抓会把已经偏掉的位置当成新基准，越调越远。
    captureAnchorSnapshot() {
      if (this.mode !== 'scroll') return null;
      const anchor = this._captureAnchor();
      const s = this._scrollState();
      return {
        anchor,
        scrollTop: s ? Math.round(s.top) : null,
        ratio: s && s.max > 0 ? s.top / s.max : null
      };
    }

    // 用锁定的快照持续校正回同一句，直到重排稳定。duration 短于冷启动，
    // 因为调字号只重排一两次；新的调节会递增代次让上一轮循环退出。
    restoreAnchorSnapshot(snap) {
      if (!snap || this.destroyed || this.mode !== 'scroll') return;
      this._startRestoreAnchorLoop(snap.anchor, snap, 2600);
    }

    async applyLayout(force, anchorOverride) {
      this.applyTheme();
      const m = this.fixedPageSize();
      const gap = Math.round(m.colW / 6);
      const spreadW = m.colW * 2 + gap;
      const viewW = (this.viewport && this.viewport.clientWidth) || spreadW;
      const scroll = this.mode !== 'page';
      const twoUp = !scroll && viewW >= spreadW;
      // 按页：固定页几何，字号/行距变了或单双页该切换了才重建；滚动：宽高 100% 铺满。
      const wantW = scroll ? '100%' : (twoUp ? spreadW : m.colW);
      const wantH = scroll ? '100%' : m.pageH;
      const needRebuild = force || (wantW !== this._fixedW || wantH !== this._fixedH);
      const ratio = needRebuild ? this._captureScrollRatio() : null;
      // 滚动模式即使 rendition 没重建，epub.js 也会因 100% 尺寸自行重排 iframe，
      // 滚动容器可能从 host 换成 iframe 内部、位置归章首。所以每次都要先记锚点。
      // 窗口 resize 时浏览器先把滚动清成 0 才发事件，调用方会把滚动前记住的锚点传进来。
      // 锚点恢复保护期内不要重抓：字号/行距变化时 applyLayout 紧跟 input 触发，
      // 此刻重排未完成，_captureAnchor 抓到的是临时位置（如 37px），当成目标
      // 后锚点句就停在错误位置、调回原字号也回不去。沿用 _lastGood 里锁定的锚点。
      const anchor = scroll
        ? (arguments.length > 1 ? anchorOverride
          : (this._lastGood && this._lastGood.anchor
            ? this._lastGood.anchor
            : this._captureAnchor()))
        : null;
      if (force) {
        // 记录当前位置（cfi 优先，退而用章节），重建后回到同一处，避免跳回开头。
        let cfi = null;
        try { const loc = this.rendition && this.rendition.currentLocation(); cfi = loc && loc.start && loc.start.cfi; } catch (e) { /* ignore */ }
        const ch = this.chapterIndex;
        this.rebuildRendition();
        try {
          if (cfi) await this.rendition.display(cfi);
          else await this.safeDisplayHref(this.chapters[ch] && this.chapters[ch].href);
        } catch (e) { /* ignore */ }
        this.syncChapter();
        // 字号/行距/边距的松手重建走持续校正（和冷启动同款），不靠 5 个固定延迟点：
        // 大字号回退到小字号时重排更慢，固定点会漏掉最后一次，留下固定偏差。
        if (anchor) this._startRestoreAnchorLoop(anchor, { scrollTop: this._lastGood && this._lastGood.scrollTop, ratio }, 2600);
        else this._restoreScrollRatio(ratio);
        try { if (window.readerRenderLocation) window.readerRenderLocation(); } catch (e) { /* ignore */ }
      } else if (wantW !== this._fixedW || wantH !== this._fixedH) {
        this.rebuildRendition();
        if (anchor) this._restoreAnchor(anchor);
        else this._restoreScrollRatio(ratio);
      } else {
        this.fitScale();
        // 见上：没重建也要把被 epub.js 重排冲掉的位置按锚点拉回来。
        if (scroll && anchor) this._restoreAnchor(anchor);
      }
    }

    // 窗口宽度变化统一入口：window.resize 和 ResizeObserver 会对同一次变化各报一次，
    // 两处各自捕获/恢复会互相冲掉（第二次往往把位置钉在章首）。这里防抖合并成一次。
    handleResize() {
      if (this.destroyed || !this.container) return;
      // 连续 resize 期间冻结 _lastGood：浏览器/epub.js 每次重排前的假归零不能覆盖真位置。
      this._resizeGuardUntil = Date.now() + 1500;
      // epub.js 的重排在 resize 事件之后才发生，任何「在 resize 里设一次位置」的做法
      // 都会被随后的重排冲掉。改用一个 rAF 循环，在整个保护期内持续把锚点句子拉回
      // 视口顶部——重排什么时候冲，下一帧就补回来。锚点恢复是幂等的，重复调用安全。
      if (this.mode === 'scroll') this._startResizeAnchorLoop();
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => {
        if (this.destroyed || this._rebuilding) return;
        // 浏览器在发 resize 之前就已经把滚动容器清成 0，此时再捕获锚点只会拿到章首。
        // 用滚动过程中记住的上一个有效位置顶上去。
        const s = this._scrollState();
        const good = this._lastGood;
        // 不一定是精确 0：连续拖窗口时 epub.js 会先冲到 7px 这类极小值，
        // 只要比上次有效位置掉了一大截就按假归零处理，用旧锚点恢复。
        const wiped = this.mode === 'scroll' && s && good &&
          good.scrollTop > 2 && good.chapter === this.chapterIndex &&
          (s.top <= 2 || s.top < good.scrollTop * 0.35) &&
          (Date.now() - good.at < 30000);
        // 连续调节全程锁定同一锚点：保护期内 _lastGood 冻结，其中途不重抓。
        // 以前 wiped=false 时会用「已经偏掉」的当前位置重抓锚点，每拖一步偏一点，
        // 累积起来越偏越远。只有确实没有可用锚点时才现场抓一次。
        const anchor = wiped ? good.anchor
          : (good && good.chapter === this.chapterIndex && good.anchor)
            ? good.anchor
            : (this.mode === 'scroll' ? this._captureAnchor() : undefined);
        this._rebuilding = true;
        try {
          this.applyLayout(false, anchor);
          this.fitScale();
          if (wiped) {
            if (anchor) this._restoreAnchor(anchor);
            else this._restoreScrollRatio(good.ratio);
          }
        } finally { this._rebuilding = false; }
      }, 90);
    }

    // 拖动窗口时 epub.js 会反复重排并把滚动清成章首，重排在 resize 事件之后才发生。
    // 用一个 rAF 循环在保护期内持续把锚点句子拉回，重排何时冲、下一帧就补回。
    // _applyAnchorSync 是幂等的，每帧调用不会越滚越远；保护期结束自动停。
    _startResizeAnchorLoop() {
      if (this._resizeLoopOn) return;
      this._resizeLoopOn = true;
      const tick = () => {
        if (this.destroyed || !this._resizeLoopOn) return;
        if (Date.now() >= (this._resizeGuardUntil || 0)) {
          this._resizeLoopOn = false;
          return;
        }
        const good = this._lastGood;
        if (good && good.chapter === this.chapterIndex && good.anchor) {
          this._applyAnchorSync(good.anchor);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    // 拖窗口/重排保护期内，epub.js 会把真实滚动容器清成 0/7px 这类章首假位置。
    // 在 scroll 事件里当场识别并拉回，比在 resize 事件里抢时机可靠。
    // 返回 true 表示这次是假归零、已处理，调用方不要再当用户滚动处理。
    _guardResizeWipe() {
      if (this.mode !== 'scroll' || Date.now() >= (this._resizeGuardUntil || 0)) return false;
      const good = this._lastGood;
      if (!good || good.chapter !== this.chapterIndex || !(good.scrollTop > 2)) return false;
      const s = this._scrollState();
      if (!s || !s.el || s.max <= 0) return false;
      if (s.top <= 2 || s.top < good.scrollTop * 0.35) {
        // 优先按句子锚点恢复：重排中 max 一直变，像素比例会忽大忽小；句子是稳定的。
        if (good.anchor && this._applyAnchorSync(good.anchor)) return true;
        const want = typeof good.ratio === 'number' ? Math.round(good.ratio * s.max) : Math.round(good.scrollTop);
        this._setScrollProgrammatic(s.el, Math.max(0, Math.min(s.max, want)));
        return true;
      }
      return false;
    }

    // 滚动过程中记住最后一个有效位置（不依赖 500ms 的进度保存），
    // 供 resize / 重排把滚动清零后恢复。程序自己设置滚动时不记。
    rememberScroll(force) {
      if ((!force && this._settingScroll) || this.mode !== 'scroll') return;
      // 连续拖窗口时，epub.js 每次重排都会先把滚动冲成极小值；保护期内
      // 任何值（用户假滚动、恢复动作自己的强制记账）都不允许覆盖最后有效位置，
      // 否则下一次 resize 会拿章首锚点恢复，拖动全程卡在最前面。
      if (Date.now() < (this._resizeGuardUntil || 0) && this._lastGood) return;
      const s = this._scrollState();
      if (!s || !s.el || s.max <= 0 || s.top <= 2) return;
      // 程序自己恢复位置后的记账（force=true）绝不能重抓锚点：重排中「此刻贴
      // 顶那句」一直在变，重抓等于把锚点悄悄换成另一句。连续调字号/宽度时
      // 锚点一句句漂移，调回原字号也回不去——这正是「越偏越远」的真正成因。
      // 只有用户主动滚动（force=false）才代表换了阅读位置，需要重抓锚点。
      const keepAnchor = force && this._lastGood &&
        this._lastGood.chapter === this.chapterIndex && this._lastGood.anchor;
      this._lastGood = {
        scrollTop: s.top,
        ratio: s.top / s.max,
        anchor: keepAnchor ? this._lastGood.anchor : this._captureAnchor(),
        chapter: this.chapterIndex,
        at: Date.now()
      };
    }

    async goToChapter(index) {
      this.chapterIndex = Math.max(0, Math.min(index, this.chapters.length - 1));
      const href = this.chapters[this.chapterIndex].href;
      await this.safeDisplayHref(href);
    }

    // 滚动模式参考 Koodo Reader：整章撑满 iframe，由外层 .epub-container 承载滚动；
    // 翻页一次走「一屏减 50px」的整页距离，到章首/章末才跨章。
    // 少数 EPUB 的 iframe 内部自己滚动，这里按真实可滚动距离挑选容器，避免误判到章末。
    _scrollState() {
      let best = null;
      const consider = (el, prefer) => {
        if (!el || typeof el.scrollTop !== 'number') return;
        const max = Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0));
        const item = {
          el,
          max,
          top: Math.max(0, Math.min(max, el.scrollTop || 0)),
          client: el.clientHeight || 0,
          scrollHeight: el.scrollHeight || 0,
          prefer: !!prefer
        };
        if (!best || item.max > best.max || (item.max === best.max && item.prefer && !best.prefer)) best = item;
      };
      const host = this.container ? this.container.querySelector('.epub-container') : null;
      const doc = this.contentDocument();
      const de = doc && (doc.scrollingElement || doc.documentElement);
      consider(host, true);
      consider(de, false);
      consider(doc && doc.body, false);
      consider(this.viewport, false);
      if (!best) best = { el: host || de || this.viewport, max: 0, top: 0, client: 0, scrollHeight: 0, prefer: false };
      return best;
    }
    _scrollPageInfo() {
      const s = this._scrollState();
      if (!s.el) return null;
      const step = Math.max(80, (s.client || 400) - 50);
      const total = Math.max(1, Math.floor((s.scrollHeight || s.client || 0) / step));
      const page = Math.min(total, Math.floor(s.top / step) + 1);
      return { page, total, step, state: s };
    }
    _setScrollTop(el, top) {
      if (!el) return;
      try { el.scrollTo({ top, left: el.scrollLeft || 0, behavior: 'auto' }); }
      catch (e) { el.scrollTop = top; }
    }
    // 程序恢复位置而设置的滚动，不要被当成用户滚动：用户滚动会取消后续锚点校正、
    // 也会触发进度保存，恢复过程中不该写回中间态。
    _setScrollProgrammatic(el, top) {
      if (!el) return;
      this._settingScroll = true;
      this._setScrollTop(el, top);
      // 这次恢复发生在重排保护期内吗？保护期内 epub.js 会紧接着把滚动冲回章首，
      // 120ms 后读到的顶可能是假 0，绝不能记成 _lastGood。
      const inResizeGuard = Date.now() < (this._resizeGuardUntil || 0);
      const self = this;
      setTimeout(() => {
        self._settingScroll = false;
        // 恢复出来的位置也是有效位置，记下来供后面的 resize 兜底；
        // 但重排保护期内的值可能是假 0，直接跳过，让 _lastGood 保持拖动前的真实位置。
        if (self.mode === 'scroll' && !inResizeGuard) self.rememberScroll(true);
      }, 120);
    }
    scrollByPages(dir) {
      const s = this._scrollState();
      if (!s.el || s.max <= 2) return false;
      const step = Math.max(80, (s.client || 400) - 50);
      const currentPage = Math.round(s.top / step);
      const target = Math.min(s.max, Math.max(0, (currentPage + dir) * step));
      this._setScrollTop(s.el, target);
      return true;
    }
    nextPage() {
      if (this.mode !== 'page') { this.scrollByPages(1); return; }
      this.rendition.next();
    }
    prevPage() {
      if (this.mode !== 'page') { this.scrollByPages(-1); return; }
      this.rendition.prev();
    }
    // 滚动模式跨物理 spine 页推进。目录章可能只指向一个极短标题页（例如「第一阶段」），
    // 正文在无目录项的后续 spine 文件里；按目录章跳会把正文整个跳过。这里按 rendition
    // 物理页推进，rendered 回调里的 syncChapter 会按真实 href 同步章节号：无目录项的
    // 正文页沿用上一章号，到下一个有目录项的标题页才更新，从而实现「本章内连续滚动」。
    async advanceSection(dir) {
      if (!this.rendition) return false;
      try {
        const nav = dir > 0 ? this.rendition.next() : this.rendition.prev();
        // epub.js 的 next/prev 在个别 spine 文件（空白页/封面）上可能一直不 resolve。
        // 上游 turnPage 用 chapterTurning 防重入，一次卡住后所有后续翻页/切章全部失效，
        // 表现就是「点上下章没反应」。加超时兜底，保证锁一定释放。
        await Promise.race([
          nav,
          new Promise(resolve => setTimeout(() => resolve(null), 2500))
        ]);
      } catch (e) { return false; }
      try { this.syncChapter(); } catch (e) { /* ignore */ }
      return true;
    }
    getPageCount() { return this.pageCount; }
    getCurrentPage() {
      if (this.mode !== 'page') {
        const info = this._scrollPageInfo();
        if (info) return Math.max(1, (this._scrollBasePage != null ? this._scrollBasePage : this.page) + info.page);
      }
      return this.page + 1;
    }

    async getUnits() {
      // 打开书籍时 iframe 可能尚未渲染完成，此时 contentDocument() 为空，
      // prepareContent() 会直接跳过，导致朗读单元为空、点朗读提示“请先打开一本书”。
      for (let i = 0; i < 60; i++) {
        const doc = this.contentDocument();
        if (doc && doc.body) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      this.prepareContent();
      // 目录里的「一章」在这个 EPUB 里跨多个 spine 文件（story_2-1、-2、-3…）。
      // 以前只读当前 iframe，朗读队列里没有本章后续页的句子：读完第一页末句就停住
      // 或直接跳下一个目录章，用户手动点下一页后才又能读。这里把整章所有页都装进
      // 队列，读到别页的句子时由 ensureUnitVisible 自动翻页。
      try {
        const all = await this.getUnitsForChapter(this.chapterIndex);
        if (all && all.length) this.units = all;
      } catch (e) { /* 取整章失败时退回当前 iframe 的句子 */ }
      return this.units;
    }

    // 朗读到属于别的 spine 页的句子时，自动把 rendition 翻到那一页。
    // 用户反馈「朗读到一章第二页不会自动翻，手动点下一页才行」就是缺这一步。
    async ensureUnitVisible(unit) {
      if (!unit) return false;
      const idx = (unit.localIndex !== undefined ? unit.localIndex : unit.index);
      const doc = this.contentDocument();
      if (doc && findUnitByText(doc, idx, unit.text)) return true;
      const want = unit.sectionHref ? normalizeEpubHref(unit.sectionHref).split('#')[0] : '';
      if (!want || !this._spineHrefs) return false;
      for (let guard = 0; guard < 8; guard++) {
        const loc = this.rendition && this.rendition.currentLocation();
        const cur = normalizeEpubHref((loc && loc.start && loc.start.href) || '').split('#')[0];
        const ci = this._spineHrefs.indexOf(cur), wi = this._spineHrefs.indexOf(want);
        if (ci < 0 || wi < 0 || ci === wi) break;
        const moved = await this.advanceSection(wi > ci ? 1 : -1);
        if (!moved) return false;
        await new Promise(resolve => setTimeout(resolve, 120));
        const d2 = this.contentDocument();
        if (d2 && findUnitByText(d2, idx, unit.text)) return true;
      }
      return false;
    }

    // DOM 里的 data-tts 是「当前 spine 文件内的序号」，而朗读队列是「整章序号」
    // （一章常跨多个 spine 文件）。直接拿 DOM 序号 TTS.jumpTo 会落到前面几页，
    // 表现为「点这句却从两三句前/后面开始读」。先按当前 href 找到本章队列的起点，
    // 再用文本精确校正，返回真正的队列序号。
    globalUnitIndex(localIndex, text) {
      const units = (this._chapterUnits && this._chapterUnits.length) ? this._chapterUnits : (this.units || []);
      if (!units.length || !Number.isFinite(localIndex)) return localIndex;
      // 当前页 href 用 realtime currentLocation，缓存的 currentHref 在刚翻页瞬间可能还是上一页。
      let href = this.currentHref || '';
      try {
        const loc = this.rendition && this.rendition.currentLocation && this.rendition.currentLocation();
        if (loc && loc.start && loc.start.href) href = loc.start.href;
      } catch (e) { /* ignore */ }
      href = normalizeEpubHref(href || '').split('#')[0];
      // 目录 href 与 spine href 的 OPF 前缀可能不同（Text/x.xhtml vs OEBPS/Text/x.xhtml），
      // 和 syncChapter 一样做双向尾部比对，否则会误判成"找不到当前页"回到页内序号。
      const hrefMatch = (a, b) => !!a && !!b && (a === b || a.endsWith('/' + b) || b.endsWith('/' + a));
      let base = -1;
      if (href) {
        for (let i = 0; i < units.length; i++) {
          const h = normalizeEpubHref(units[i].sectionHref || '').split('#')[0];
          if (hrefMatch(h, href)) { base = i; break; }
        }
      }
      const canon = s => canonForMatch(String(s == null ? '' : s).replace(/\s+/g, ' ').trim());
      const target = canon(text);
      const guess = base >= 0 ? base + localIndex : localIndex;
      // 先按文本在整章队列里精确找，重复文本选离页内序号推测最近的；
      // 找不到再退回「当前页起点 + 页内序号」。这样即使翻页瞬间 href 没刷新也不会错位。
      if (target) {
        let best = -1, bestDist = Infinity;
        for (let i = 0; i < units.length; i++) {
          if (canon(units[i].text) !== target) continue;
          const d = Math.abs(i - guess);
          if (d < bestDist) { best = i; bestDist = d; }
        }
        if (best >= 0) return best;
      }
      return Math.max(0, Math.min(guess, units.length - 1));
    }

    findSelectionIndex() {
      const doc = this.contentDocument();
      const info = findSelectionUnit(doc || document);
      // iframe 内的坐标要换算到主视口，浮动按钮才能贴在选中文字旁边。
      // fitScale 给 .epub-container 加了 transform:translate(x,y) scale(s)，
      // iframe 的 boundingRect 是缩放后的，而选区 rect 是 iframe 内未缩放坐标，
      // 必须乘上实际 scale 再加上偏移，否则调过字号（scale≠1）后按钮飞到旁边。
      if (info && info.rect && doc && doc !== document) {
        const frame = this.container && this.container.querySelector('iframe');
        if (frame) {
          const fr = frame.getBoundingClientRect();
          const layoutW = frame.offsetWidth || frame.clientWidth || 0;
          const layoutH = frame.offsetHeight || frame.clientHeight || 0;
          const sx = layoutW ? fr.width / layoutW : 1;
          const sy = layoutH ? fr.height / layoutH : 1;
          const L = info.rect.left * sx + fr.left;
          const T = info.rect.top * sy + fr.top;
          info.rect = {
            left: L,
            top: T,
            width: info.rect.width * sx,
            height: info.rect.height * sy,
            bottom: T + info.rect.height * sy
          };
        }
      }
      return info;
    }

    async getVisibleText() {
      const doc = this.contentDocument();
      if (!doc || !doc.body) return '';
      const units = Array.from(doc.querySelectorAll('.tts-unit'));
      // 没有分句标记（尚未 prepareContent）时退回整篇，至少能复制出内容
      if (!units.length) return doc.body.innerText || '';

      const push = (el, out) => { const t = (el.textContent || '').trim(); if (t) out.push(t); };
      if (this.mode === 'page') {
        // 分页：epub.js 把整章横向铺成 columns，靠外层 .epub-container 的 scrollLeft 翻页。
        // 只取落在当前页宽内的句子。
        const host = this.container && this.container.querySelector('.epub-container');
        const pageW = host ? host.clientWidth : 0;
        const left = host ? (host.scrollLeft || 0) : 0;
        const out = [];
        for (const el of units) {
          const x = Math.max(0, el.offsetLeft || 0);
          const w = el.offsetWidth || 0;
          if (pageW > 0 && (x + w <= left || x >= left + pageW)) continue;
          push(el, out);
        }
        return out.join('');
      }

      // 滚动：和朗读定位同一套坐标换算，判断句子是否落在滚动容器视口内。
      const s = this._scrollState();
      const frame = this.container && this.container.querySelector('iframe');
      const fd = frame ? frame.contentDocument : null;
      const de = fd && (fd.scrollingElement || fd.documentElement);
      const viewH = s ? s.client : (de ? de.clientHeight : 0);
      const hostRect = s && s.el ? s.el.getBoundingClientRect() : null;
      const frameRect = frame ? frame.getBoundingClientRect() : hostRect;
      const scale = (de && frameRect && frameRect.height) ? frameRect.height / (de.clientHeight || 1) : 1;
      const out = [];
      for (const el of units) {
        const r = el.getBoundingClientRect();
        let top, bottom;
        if (de && s && s.el === de) {
          top = r.top; bottom = r.bottom;                 // iframe 文档自己滚：rect 即视口坐标
        } else if (hostRect && frameRect) {
          top = frameRect.top + r.top * scale - hostRect.top;
          bottom = frameRect.top + r.bottom * scale - hostRect.top;
        } else {
          top = r.top; bottom = r.bottom;
        }
        if (bottom > 0 && top < viewH) push(el, out);
      }
      return out.join('');
    }

    async getChapterText() {
      const doc = this.contentDocument();
      return doc && doc.body ? doc.body.innerText : '';
    }

    async getUnitsForChapter(index) {
      const ch = this.chapters[index];
      if (!ch || !this.book) return [];
      try {
        // 一章可能跨多个 spine 文件而目录只有一个入口：从本章的 spine 位置
        // 一直取到下一章入口之前，保证整章文字（含后续页）都进入预合成。
        let hrefs = [];
        const si = this._chapterSpine ? this._chapterSpine[index] : -1;
        if (si >= 0) {
          let next = this._spineHrefs.length;
          for (let j = index + 1; j < this._chapterSpine.length; j++) {
            if (this._chapterSpine[j] > si) { next = this._chapterSpine[j]; break; }
          }
          for (let s = si; s < Math.min(next, this._spineHrefs.length); s++) {
            hrefs.push(this._spineHrefs[s].split('#')[0]);
          }
        } else if (ch.href) {
          hrefs.push(normalizeEpubHref(ch.href).split('#')[0]);
        }
        if (!hrefs.length) return [];
        const units = [];
        for (const href of hrefs) {
          try {
            const loaded = await this.book.load(href);
            const doc = (loaded && loaded.body) ? loaded :
              new DOMParser().parseFromString(String(loaded), 'application/xhtml+xml');
            // 记下这句属于哪一页（spine 文件）：朗读读到别页的句子时要靠它自动翻页。
            unitsFromDoc(doc, index).forEach(u => { u.sectionHref = href; units.push(u); });
          } catch (e) { /* 单个 spine 文件失败不影响本章其余页 */ }
        }
        units.forEach((u, k) => { u.index = k; u.localIndex = k; });
        // 缓存整章队列：prepareContent() 在每次 rendered 后会把 this.units 重置成
        // 当前 spine 文件的页内句子，刚翻页马上点句子时会拿页内序号去跳整章队列，
        // 造成「点这句却从前两三句开始读」。映射一律以这份完整队列为准。
        // 只缓存当前章；预取下一章时别把缓存冲成下一章的句子。
        if (index === this.chapterIndex) this._chapterUnits = units;
        return units;
      } catch (e) {
        return [];
      }
    }

    isAtEnd() {
      if (this.mode === 'page') return this.getCurrentPage() >= this.getPageCount();
      const s = this._scrollState();
      return !s.el || s.max <= 2 || s.top >= s.max - 2;
    }

    isAtStart() {
      if (this.mode === 'page') return this.getCurrentPage() <= 1;
      const s = this._scrollState();
      return !s.el || s.max <= 2 || s.top <= 2;
    }

    async goToChapterEnd(index) {
      // EPUB 的 epub.js 只提供按章/按页定位，定位到章首即可继续向前阅读
      await this.goToChapter(index);
    }

    async highlight(index, instant, text) {
      const doc = this.contentDocument();
      if (!doc) return;
      clearHighlights(doc);
      const el = findUnitByText(doc, index, text);
      if (!el) return;
      el.classList.add('active');
      this._crossPages = null;
      if (this.mode === 'page') {
        // epub.js 分页是把整章塞进 iframe、用 CSS columns 横向分栏，翻页靠外层
        // .epub-container 的 scrollLeft 按「一页宽」步进。scrollIntoView 只能纵向对齐，
        // 会把句子滚到视口正中（双页时正好是中缝），焦点夹在两页之间还横向乱移。
        // 改成按句子 offsetLeft 算出它在第几页，直接把 host.scrollLeft 对齐到该页起点，
        // 焦点就落在句子所在的那一页，不再夹缝。
        const host = this.container && this.container.querySelector('.epub-container');
        if (host && host.clientWidth > 0) {
          const pageW = host.clientWidth;
          const x = Math.max(0, el.offsetLeft || 0);
          const targetPage = Math.floor(x / pageW);
          const targetLeft = targetPage * pageW;
          if (Math.abs((host.scrollLeft || 0) - targetLeft) > 2) {
            try { host.scrollTo({ left: targetLeft, top: host.scrollTop || 0, behavior: 'auto' }); }
            catch (e) { host.scrollLeft = targetLeft; }
          }
          // 朗读长句跨页：测出句子在第几列/从哪个字进入下一页，播放按比例提前翻页。
          this._epubHost = host;
          this._epubPageW = pageW;
          this._crossPages = measureSentencePages(el, doc.body, pageW);
        }
      } else {
        // 朗读定位要一步到位，绝不能用 el.scrollIntoView：
        // 句子在 iframe 内，iframe 自身文档、外层 .epub-container、甚至整页都可能是
        // 可滚动祖先，scrollIntoView 会连带滚多层，且 block:'center' 把上方句子推到
        // 屏幕中间（先往下走），随后的布局修正又拉回来（再往上回来），看着像来回跳。
        // 这里只滚真正承载滚动的那一个容器，并把句子对齐到视口上方约 1/4 的起读位置。
        const s = this._scrollState();
        if (s && s.el && s.max > 2) {
          const frame = this.container && this.container.querySelector('iframe');
          const fd = frame ? frame.contentDocument : null;
          const de = fd && (fd.scrollingElement || fd.documentElement);
          const elRect = el.getBoundingClientRect();
          let rel; // 句子当前在滚动容器视口里的纵向位置
          if (de && s.el === de) {
            rel = elRect.top; // iframe 文档自己滚：rect 已是它的视口坐标
          } else {
            const hostRect = s.el.getBoundingClientRect();
            const frameRect = frame ? frame.getBoundingClientRect() : hostRect;
            const scale = (de && frameRect.height) ? frameRect.height / (de.clientHeight || 1) : 1;
            rel = frameRect.top + elRect.top * scale - hostRect.top;
          }
          const aim = Math.max(24, Math.min(s.client * 0.28, s.client - 60));
          const want = Math.max(0, Math.min(s.max, s.top + rel - aim));
          if (Math.abs(s.top - want) > 2) this._setScrollTop(s.el, want);
        } else {
          el.scrollIntoView({ block: 'start', behavior: 'auto' });
        }
      }
    }

    markRead(index, text) { markUnitRead(this.contentDocument(), index, text); }

    // EPUB 的「页」是 .epub-container 的横向 scrollLeft（一页宽 = clientWidth），
    // 与 TXT 的 locations 全局页码体系不同，所以不走 pageForRatio/goToPage，
    // 由 app.js 的 onProgress 优先调用本方法：按朗读进度把 host 滚到句子跨到的页。
    progressPage(ratio) {
      if (this.mode !== 'page' || !this._crossPages || !this._epubHost || !this._epubPageW) return;
      const marks = this._crossPages;
      let target = marks[0].page;
      for (const m of marks) if (ratio >= m.fromRatio && m.page > target) target = m.page;
      const host = this._epubHost;
      const want = Math.max(0, target * this._epubPageW);
      if (Math.abs((host.scrollLeft || 0) - want) > 2) {
        try { host.scrollTo({ left: want, top: host.scrollTop || 0, behavior: 'auto' }); }
        catch (e) { host.scrollLeft = want; }
      }
    }

    // EPUB 不用全局页码体系做进度翻页，返回 null 让 app.js 走 progressPage。
    pageForRatio() { return null; }

    // 后台同步后只重放黄标，不重渲染章节、不改 iframe 滚动位置。
    refreshReadMarks() { applyStoredReadMarks(this.meta, this.contentDocument(), this.chapterIndex); }

    // 预合成清单是异步读取的：setPrebuiltDone 只刷「调用那一刻」的 iframe，
    // 之后 EPUB 位置恢复/简体重建会换掉文档，把刚加的 .pb-done 冲掉。
    // 清单就绪后由 app 层调这个方法，重套到当前最终 iframe 文档。
    refreshPrebuiltMarks() { applyPrebuiltDone(this.contentDocument()); }

    // 切换侧栏面板后重注入主题样式，让"已读黄色只在朗读页显示"在 iframe 内生效。
    // 同时主动重套一次标记：切到 AI 面板时若首屏异步还没把 .read/.pb-done 套上，
    // 不重套就会出现「刚进 AI 面板看不到黄标/绿线，切章后才出现」。
    syncPanelState() {
      const doc = this.contentDocument();
      if (!doc) return;
      this.applyTheme();
      try {
        applyStoredReadMarks(this.meta, doc, this.chapterIndex);
        applyPrebuiltDone(doc);
      } catch (e) { /* ignore */ }
    }

    // 全书搜索：遍历 spine 加载各章节文本，返回章节号与上下文片段
    async searchAll(query) {
      const rawQ = String(query || '').toLowerCase();
      // EPUB 的 spine 是原始文档（通常是繁体），但开了「转简体」后用户输入的是简体关键词。
      // 匹配时把查询词和正文都无条件归一到简体，繁体/简体输入都能命中；
      // 片段仍从原文截取，保证不开简体时看到的上下文还是原书写法。
      const normQ = canonForMatch(rawQ);
      if (!rawQ || !this.book) return [];
      const results = [];
      const spine = (this.book.spine && this.book.spine.spineItems) || [];
      const chapters = this.chapters || [];
      for (let i = 0; i < spine.length && results.length < 100; i++) {
        try {
          const loaded = await this.book.load(spine[i].href);
          const doc = (loaded && loaded.body) ? loaded :
            new DOMParser().parseFromString(String(loaded), 'application/xhtml+xml');
          const text = ((doc.body && doc.body.textContent) || '').replace(/\s+/g, ' ').trim();
          const normText = canonForMatch(text);
          let p = text.toLowerCase().indexOf(rawQ);
          let usedQ = rawQ;
          // 原文没直接命中就试归一化匹配：用户输简体（normQ===rawQ）而正文是繁体时，
          // 恰恰需要把正文也转成简体才能对上，所以这里不能加 normQ!==rawQ 的限制。
          if (p < 0 && normQ) { p = normText.indexOf(normQ); usedQ = normQ; }
          if (p < 0) continue;
          results.push({
            chapter: i,
            label: (chapters[i] && chapters[i].label) || ('第 ' + (i + 1) + ' 章'),
            text: text.slice(Math.max(0, p - 18), p + usedQ.length + 30)
          });
        } catch (e) { /* 忽略无法加载的章节 */ }
      }
      return results;
    }

    getLocationSync() {
      const loc = this.rendition && this.rendition.currentLocation();
      const out = { chapter: this.chapterIndex, cfi: loc && loc.start ? loc.start.cfi : null, page: this.page };
      // 滚动模式：cfi 只到「当前页开头」，记录不到章内滚动到的具体句子。
      // 同时存三层：scrollTop（同宽度时最精确）、比例（宽度变了兜底）、句子锚点（重排后精确对齐）。
      // 只看锚点不够：以前锚点捕获坐标算错，恒定落在章首标题，重开就跳章首。
      if (this.mode === 'scroll') {
        const s = this._scrollState();
        if (s && s.el) {
          out.scrollTop = Math.round(s.top);
          out.ratio = s.max > 0 ? s.top / s.max : null;
        }
        out.viewportW = this.viewport ? this.viewport.clientWidth : 0;
        const anchor = this._captureAnchor();
        if (anchor) out.anchor = anchor;
      }
      return out;
    }

    async getLocation() {
      return this.getLocationSync();
    }

    async restoreLocation(location) {
      if (!location) return;
      const nextChapter = Math.max(0, Math.min(location.chapter || 0, this.chapters.length - 1));
      if (nextChapter !== this.chapterIndex) this._chapterUnits = null;
      this.chapterIndex = nextChapter;
      // 恢复窗口：display 过程中 epub.js 会先渲染封面/过渡页，syncChapter 若在这时
      // 把章节号改成更小的值（如 0），已读/预合成就会按错章查找而整批不显示。
      this._restoreChapterUntil = Date.now() + 5200;
      this._restoreChapterTarget = nextChapter;
      // 先按 cfi/章定位到段，再回到章内具体位置。
      if (location.cfi) await this.rendition.display(location.cfi);
      else await this.goToChapter(this.chapterIndex);
      // 定位完成后，用最终落点强制校正章节号（章内后续页不在目录里，靠 spine 归章）。
      this.syncChapter();
      if (this.mode !== 'scroll') {
        setTimeout(() => { this._restoreChapterUntil = 0; this._restoreChapterTarget = -1; }, 2600);
        return;
      }
      // 冷启动首屏会多次重排并清滚动（封面→正文→简体重排→布局定稿），
      // 90/380/800ms 这种固定补位会漏掉最后一次。改为持续锚点校正，位置稳定后才停。
      this._startRestoreAnchorLoop(location.anchor, location);
      setTimeout(() => { this._restoreChapterUntil = 0; this._restoreChapterTarget = -1; }, 5200);
    }

    destroy() {
      this.destroyed = true;
      if (this._fitObserver) {
        try { this._fitObserver.disconnect(); } catch (e) { /* ignore */ }
        this._fitObserver = null;
      }
      if (this.rendition) {
        try { this.rendition.destroy(); } catch (e) { /* ignore */ }
      }
    }
  }

  /* ---------------- PDF ---------------- */
  class PdfBook {
    constructor(meta, buffer) {
      this.meta = meta;
      this.type = 'pdf';
      this.buffer = buffer;
      this.mode = 'page';
      this.page = 1;
      this.units = [];
      this.allUnits = null;
      this.holders = {};
      this.observer = null;
      this.scale = 1.25;
    }

    async init() {
      const data = new Uint8Array(this.buffer.slice(0));
      try {
        this.pdf = await window.pdfjsLib.getDocument({ data }).promise;
      } catch (e) {
        // 某些安卓 WebView 不允许加载独立 worker，退回主线程解析
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = '';
        this.pdf = await window.pdfjsLib.getDocument({ data }).promise;
      }
      this.pageCount = this.pdf.numPages;
      this.chapters = Array.from({ length: this.pageCount }, (_, i) => ({ title: '第 ' + (i + 1) + ' 页' }));
    }

    mount(container) {
      this.container = container;
      this.viewport = container.parentElement;
      this.applyLayout();
    }

    applyLayout() {
      if (!this.container) return;
      this.container.className = this.mode === 'page' ? 'pdf-page' : 'pdf-scroll';
      this.container.innerHTML = '';
      this.holders = {};
      if (this.observer) { this.observer.disconnect(); this.observer = null; }
      this.viewport.style.overflowY = 'auto';
      if (this.mode === 'page') {
        this.renderPage(this.page, this.container);
      } else {
        const fragment = document.createDocumentFragment();
        for (let n = 1; n <= this.pageCount; n++) {
          const holder = document.createElement('div');
          holder.className = 'pdf-holder';
          holder.dataset.page = String(n);
          holder.style.minHeight = '320px';
          this.holders[n] = holder;
          fragment.appendChild(holder);
        }
        this.container.appendChild(fragment);
        this.observer = new IntersectionObserver(entries => {
          entries.forEach(entry => {
            if (!entry.isIntersecting) return;
            const n = Number(entry.target.dataset.page);
            if (!entry.target.dataset.rendered) {
              entry.target.dataset.rendered = '1';
              this.renderPage(n, entry.target);
            }
          });
        }, { root: this.viewport, rootMargin: '500px' });
        Object.values(this.holders).forEach(holder => this.observer.observe(holder));
      }
    }

    async renderPage(number, target) {
      if (!this.pdf || number < 1 || number > this.pageCount) return;
      const page = await this.pdf.getPage(number);
      const viewport = page.getViewport({ scale: this.scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.maxWidth = '100%';
      canvas.style.height = 'auto';
      const context = canvas.getContext('2d');
      await page.render({ canvasContext: context, viewport }).promise;
      target.innerHTML = '';
      target.appendChild(canvas);
      if (number === this.page && this.mode === 'page') {
        const content = await page.getTextContent();
        // 按视觉位置拼文本：居中小标题即使最后绘制，也会回到正文对应位置，
        // 朗读顺序严格「从上到下、从左到右」，不会先读下面再回头读标题。
        const text = pdfTextInReadingOrder(content);
        this.pageText = text;
        this.units = splitSentences(text).map((sentence, index) => ({
          text: sentence, index, chapter: number - 1, page: number
        }));
        tagLegacyUnits(this.units, text);
        applyPrebuiltDone(target);
      }
    }

    setMode(mode) {
      if (mode === this.mode) return;
      this.mode = mode;
      this.applyLayout();
    }

    async goToChapter(index) {
      const page = index + 1;
      if (this.mode === 'page') {
        this.page = page;
        this.renderPage(page, this.container);
      } else {
        const holder = this.holders[page];
        if (holder) holder.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    nextPage() {
      if (this.page < this.pageCount) this.goToChapter(this.page);
      else if (this.viewport) this.viewport.scrollBy({ top: this.viewport.clientHeight * 0.85, behavior: 'smooth' });
    }

    prevPage() {
      if (this.viewport && this.viewport.scrollTop > 20) {
        this.viewport.scrollBy({ top: -this.viewport.clientHeight * 0.85, behavior: 'smooth' });
      } else if (this.page > 1) {
        this.goToChapter(this.page - 2);
      }
    }

    getPageCount() { return this.pageCount; }
    getCurrentPage() {
      if (this.mode === 'page') return this.page;
      let best = this.page;
      const rect = this.viewport.getBoundingClientRect();
      Object.keys(this.holders).forEach(key => {
        const r = this.holders[key].getBoundingClientRect();
        if (r.top <= rect.top + 80 && r.bottom > rect.top + 80) best = Number(key);
      });
      return best;
    }

    async ensureAllUnits() {
      if (this.allUnits) return this.allUnits;
      const result = [];
      for (let n = 1; n <= this.pageCount; n++) {
        const page = await this.pdf.getPage(n);
        const content = await page.getTextContent();
        const text = pdfTextInReadingOrder(content);
        const start = result.length;
        splitSentences(text).forEach(sentence => {
          result.push({ text: sentence, index: result.length, chapter: n - 1, page: n });
        });
        tagLegacyUnits(result.slice(start), text);
      }
      this.allUnits = result;
      return result;
    }

    async getUnits() {
      if (this.mode === 'page') return this.units;
      return this.ensureAllUnits();
    }

    findSelectionIndex() {
      const info = findSelectionUnit(document);
      if (info) return info;
      // PDF 的文字层没有 tts-unit 标记，用选中文本匹配朗读单元
      const sel = window.getSelection();
      const text = sel && sel.toString().replace(/\s+/g, ' ').trim();
      if (text && this.units && this.units.length) {
        const needle = text.slice(0, 24);
        const idx = this.units.findIndex(u => u.text && u.text.replace(/\s+/g, ' ').includes(needle));
        if (idx >= 0) {
          let rect = null;
          try { rect = sel.getRangeAt(0).getBoundingClientRect(); } catch (e) { /* ignore */ }
          return { index: idx, rect };
        }
      }
      return null;
    }

    async getVisibleText() {
      if (this.mode === 'page') return this.pageText || '';
      const units = await this.ensureAllUnits();
      const rect = this.viewport.getBoundingClientRect();
      return units.filter(unit => {
        const holder = this.holders[unit.page];
        if (!holder) return false;
        const r = holder.getBoundingClientRect();
        return r.bottom > rect.top && r.top < rect.bottom;
      }).map(unit => unit.text).join('');
    }

    async getChapterText() {
      if (this.mode === 'page') return this.pageText || '';
      const units = await this.ensureAllUnits();
      return units.map(unit => unit.text).join('');
    }

    async getUnitsForChapter(index) {
      if (!this.pdf) return [];
      try {
        const page = await this.pdf.getPage(index + 1);
        const tc = await page.getTextContent();
        return unitsFromText(pdfTextInReadingOrder(tc), index);
      } catch (e) {
        return [];
      }
    }

    isAtEnd() {
      if (this.mode === 'page') return this.page >= this.pageCount;
      const el = this.viewport;
      return !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    }

    isAtStart() {
      if (this.mode === 'page') return this.page <= 1;
      return !this.viewport || this.viewport.scrollTop <= 2;
    }

    async goToChapterEnd(index) {
      await this.goToChapter(index);
    }

    async highlight(index, instant, text) {
      // 先清掉全文所有蓝色，再把 active 放到真正正在读的一句
      clearHighlights(this.container);
      if (this.mode === 'page') {
        const unit = this.units[index];
        if (unit && unit.page && unit.page !== this.page) {
          this.page = unit.page;
          await this.renderPage(this.page, this.container);
        }
      } else {
        const units = await this.ensureAllUnits();
        const unit = units[index];
        const holder = unit && this.holders[unit.page];
        if (holder) holder.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      // PDF 的文字层按当前朗读文本定位，避免索引错位划到上一句
      const el = findUnitByText(this.container, index, text);
      if (el) el.classList.add('active');
    }

    // PDF 每句绑定单个渲染页，不跨页，无需按播放进度翻页。
    pageForRatio() { return null; }

    markRead(index, text) { markUnitRead(this.container, index, text); }

    // 后台同步拉到电脑端新已读标记后，只重放黄标，不改滚动位置/页码。
    refreshReadMarks() { applyStoredReadMarks(this.meta, this.container, this.chapterIndex); }

    getLocationSync() {
      const page = this.getCurrentPage();
      return { page, chapter: Math.max(0, page - 1) };
    }

    async getLocation() {
      return this.getLocationSync();
    }

    async restoreLocation(location) {
      if (!location) return;
      const page = Math.max(1, Math.min(location.page || 1, this.pageCount));
      this.page = page;
      this.applyLayout();
      if (this.mode === 'scroll' && this.holders[page]) {
        this.holders[page].scrollIntoView();
      }
    }

    destroy() {
      if (this.observer) this.observer.disconnect();
      this.observer = null;
      this.container = null;
      this.viewport = null;
    }
  }

  /* ---------------- MOBI / AZW3 ---------------- */
  // 复用 TXT 的分页与滚动逻辑，章节内容由纯前端 mobi-parser 解析
  class MobiBook extends TxtBook {
    constructor(meta, buffer) {
      super(meta, buffer);
      this.type = 'mobi';
      this.buffer = buffer;
      this.mobi = null;
      this.chapters = [];
    }

    async init() {
      // 用普通 script 加载的 bundle（window.MobiParser），而不是动态 import .mjs：
      // 安卓 WebView / 直接双击 HTML 走 file:// 协议，动态模块 import 会被 CORS 拦截。
      const mod = window.MobiParser;
      if (!mod || typeof mod.initMobiFile !== 'function') {
        throw new Error('MOBI 解析组件未加载，请检查 js/vendor/mobi-bundle.js');
      }
      // mobi-parser 只接受 Uint8Array 或 File/Blob（内部调 toArrayBuffer）；
      // app.js 传来的是裸 ArrayBuffer，直接传会报 "file.arrayBuffer is not a function"。
      let input = this.buffer;
      if (input instanceof ArrayBuffer) input = new Uint8Array(input);
      this.mobi = await mod.initMobiFile(input, './images');
      // getSpine() 返回章节对象数组 [{id, text, start, end, size}]，不是 id 数组。
      // loadChapter(id) 内部用 parseInt(id)，传对象会得到 NaN 并返回空内容。
      const spine = this.mobi.getSpine() || [];
      const toc = this.mobi.getToc() || [];
      // 有些 MOBI（如《投资中最简单的事》）在每章正文前放一整页插图，
      // 这段 spine 没有任何文字、只有一个 <img>。旧逻辑按「有文字」过滤，
      // 把这些封面式插图全丢掉了，别的阅读器能看到、我们这边看不到。
      // 现在把它们挂到后面第一个有文字的章节上作为前置插图：目录不增加
      // 空白章节，正文开头却能正常显示那张图。
      const usable = spine.filter(ch => ch && ch.text && (/\S/.test(ch.text.replace(/<[^>]*>/g, '')) || /<img\b/i.test(ch.text)));
      const pendingImages = [];
      this.chapters = [];
      usable.forEach((ch, i) => {
        const plain = ch.text.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
        if (!plain) { pendingImages.push(ch.id); return; }
        this.chapters.push({
          title: (toc[i] && toc[i].label) || ch.title || ('第 ' + (this.chapters.length + 1) + ' 节'),
          id: ch.id,
          html: ch.text,
          prefixIds: pendingImages.slice()
        });
        pendingImages.length = 0;
      });
      if (!this.chapters.length && spine.length) {
        this.chapters = [{ title: '正文', id: spine[0].id, html: spine[0].text, prefixIds: pendingImages.slice() }];
      } else if (pendingImages.length) {
        this.chapters[this.chapters.length - 1].prefixIds.push(...pendingImages);
      }
      this.chapterIndex = 0;
    }

    loadChapterHtml(chapter) {
      if (!chapter) return '';
      // 必须用 loadChapter()：它内部调用 replace() 把 <img recindex="00012"> 换成
      // 带 src 的 blob URL。getSpine() 自带的 chapter.html 是未处理的原文，
      // 图片只有 recindex 没有 src，直接渲染会全是空白图（用户反馈的手机图片不显示）。
      let html = '';
      try {
        const r = this.mobi && this.mobi.loadChapter(chapter.id);
        // loadChapter 返回 {html} 对象（Kf8/Mobi 均是），部分老版本直接返回字符串
        html = (r && typeof r === 'object' && r.html) ? String(r.html) : (typeof r === 'string' ? r : '');
      } catch (e) { html = ''; }
      if (!html) html = chapter.html || '';
      return html;
    }

    render() {
      if (!this.container || !this.mobi) return;
      const chapter = this.chapters[this.chapterIndex];
      // 先把本章前面的纯图片章节渲染出来，再接正文，插图就在章首。
      // 整页插图单独包一层：按页模式下它不能撑满整列贴到中缝，
      // 否则两页并排时图片会和旁边的正文混在一起。CSS 给它按页边距留白。
      const prefixHtml = (chapter.prefixIds || []).map(id => this.loadChapterHtml({ id })).join('');
      const prefix = prefixHtml ? '<div class="mobi-prefix">' + prefixHtml + '</div>' : '';
      const html = prefix + this.loadChapterHtml(chapter);
      this.container.innerHTML = '<h2>' + escapeHtml(chapter.title) + '</h2><div class="mobi-body">' + (html || '<p>（本章无内容）</p>') + '</div>';
      normalizeContent(this.container);
      liftDarkText(this.container);
      this.repairImages();
      this.prepareUnits();
      this.applyLayout();
      applyStoredReadMarks(this.meta, this.container, this.chapterIndex);
    }

    // MOBI 图片由 mobi-parser 生成 blob URL；安卓 WebView 在 file:// 下会拦截
    // iframe/文档内的 blob 图片，导致空白。这里把 blob URL 读成 Blob 再转 data URL
    // 重写 src，彻底绕开拦截。转换异步完成，不影响正文渲染与朗读。
    repairImages() {
      const body = this.container && this.container.querySelector('.mobi-body');
      if (!body) return;
      const imgs = Array.from(body.querySelectorAll('img'));
      imgs.forEach(img => {
        let src = img.getAttribute('src') || '';
        // 仍带 recindex / kindle:embed 但没 src（老缓存或解析器没替换）：
        // 按多种索引形式回退查 resourceCache，尽量把图找回来。
        if (!src && this.mobi) {
          const rec = img.getAttribute('recindex') || img.getAttribute('mediarecindex') || '';
          const cache = this.mobi.resourceCache;
          const variants = [];
          if (rec) {
            // 去前导零、原值、带属性写法（mobi-parser 的 key 可能是整段匹配串）
            variants.push(rec.replace(/^0+/, '') || '0', rec,
                          'recindex="' + rec + '"', "recindex='" + rec + "'");
          }
          // KF8 的 kindle:embed:0001（16 进制资源号）
          const embed = /kindle:embed:([0-9a-f]+)/i.exec(src || img.getAttribute('data-src') || '');
          if (embed) {
            const n = parseInt(embed[1], 16);
            if (Number.isFinite(n)) {
              variants.push(String(n), String(n - 1), embed[0]);
            }
          }
          // 数字文件名 1.jpg / 0000.jpg（0 基 / 1 基都试）
          const fileNum = /(?:^|\/)0*(\d+)\.(?:jpg|jpeg|png|gif)$/i.exec(img.getAttribute('data-src') || '');
          if (fileNum) {
            const n = Number(fileNum[1]);
            variants.push(String(n), String(Math.max(0, n - 1)));
          }
          if (cache) {
            for (const v of variants) { if (cache.has(v)) { src = cache.get(v) || ''; break; } }
          }
          if (src) img.setAttribute('src', src);
        }
        if (!src || /^data:/i.test(src) || /^https?:/i.test(src)) {
          if (src && /^data:image\//i.test(src)) presizeImage(img, src);
          return;
        }
        if (!/^blob:/i.test(src)) return;
        blobToDataUrl(src).then(dataUrl => {
          if (dataUrl && !this.destroyed && img.getAttribute('src') === src) {
            img.setAttribute('src', dataUrl);
            presizeImage(img, dataUrl);
          }
        }).catch(() => {
          // 转换失败也别留空白/破图图标，塞一个透明 1x1 GIF 占位。
          if (!this.destroyed && img.getAttribute('src') === src) {
            img.setAttribute('src', TRANSPARENT_GIF);
            img.setAttribute('data-img-missing', '1');
          }
        });
      });
      // 完全没有 src 且解析不到资源的图片，同样塞透明占位（不留破图图标）。
      imgs.forEach(img => {
        if (img.getAttribute('data-img-missing')) return;
        const src = img.getAttribute('src') || '';
        if (!src && this.mobi) img.setAttribute('src', TRANSPARENT_GIF);
      });
    }

    prepareUnits() {
      this.units = [];
      const body = this.container.querySelector('.mobi-body');
      if (!body) return;
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent || /^(script|style)$/i.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      mergeIsolatedSymbols(nodes).forEach(node => {
        const sentences = splitSentences(node.nodeValue);
        if (!sentences.length) return;
        const frag = document.createDocumentFragment();
        const unitStart = this.units.length;
        sentences.forEach(sentence => {
          const span = document.createElement('span');
          span.className = 'tts-unit';
          span.setAttribute('data-tts', String(this.units.length));
          span.textContent = sentence;
          this.units.push({ text: sentence, index: this.units.length, chapter: this.chapterIndex });
          frag.appendChild(span);
        });
        tagLegacyUnits(this.units.slice(unitStart), node.nodeValue);
        node.parentNode.replaceChild(frag, node);
      });
      applyPrebuiltDone(this.container);
    }

    async getChapterText() {
      const html = this.loadChapterHtml(this.chapters[this.chapterIndex]);
      if (!html) return '';
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return (doc.body && doc.body.textContent) || '';
    }

    async getUnitsForChapter(index) {
      const html = this.loadChapterHtml(this.chapters[index]);
      if (!html) return [];
      try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return unitsFromDoc(doc, index);
      } catch (e) {
        return [];
      }
    }

    destroy() {
      if (this.mobi) {
        try { this.mobi.destroy(); } catch (e) { /* ignore */ }
        this.mobi = null;
      }
      super.destroy();
    }
  }

  window.ReadAdapters = {
    TxtBook, EpubBook, PdfBook, MobiBook,
    setPrebuiltDone, applyPrebuiltDone, liftDarkText, measureSentencePages,
    decodeText, splitChapters, normalizeEpubHref, blobToDataUrl,
    imageSizeFromDataUrl, normalizeContent,
    create(meta, buffer) {
      const type = (meta.type || '').toLowerCase();
      if (type === 'epub') return new EpubBook(meta, buffer);
      if (type === 'pdf') return new PdfBook(meta, buffer);
      if (type === 'mobi' || type === 'azw3') return new MobiBook(meta, buffer);
      return new TxtBook(meta, buffer);
    }
  };
})();
