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

  // 滚动模式朗读跟句 = 游戏摄像机式的视线跟随，TXT / EPUB 共用这一套：
  //   · 连续朗读时视线只往下走：句子离顶部还不到预留线（视口高 15%）时视口不滚，
  //     让句子自己往下走；过了预留线才按句子文档位移滚动，把视线钉在它现在的屏幕高度。
  //     所以顶部距离是自然走出来的，不是每次都带回一个固定点；手动滚过的偏移照旧保留。
  //   · 换章 / 首次起读 / 进度恢复：落点继承上一句稳定后的屏幕高度（prevRel），视线不跳；
  //     没有可继承的值时用预留线兜底。顶部留白由调用点按继承高度预先撑开，
  //     否则新章第一句在文档最顶端、继承高度比它靠下时会夹到 0、贴页顶。
  //   · 句子冒出屏幕外（手动滚过头）：从哪边出去就从哪边回来——上方出去拉回顶部预留线，
  //     下方出去拉回底部预留线。没有这层兜底时，出屏句子会按位移滚动永远卡在屏外回不来。
  function followSentenceScroll(ctx) {
    const s = ctx.s || { top: 0, max: 0, client: 0 };
    const pad = ctx.lift || 0; // 当前已加的「大框」padding-bottom
    // s.max 已含 padding；扣掉它才是正文的物理最大滚动位置。
    const physMax = Math.max(0, s.max - pad);
    const absTop = s.top + ctx.rel;
    // absTop 是句子在滚动内容坐标系里的真实文档坐标：scrollTop + 相对视口位置。
    // 大框只往容器底部追加可滚空间，不会顶动已有正文，这里绝不能再减 pad。
    const cleanAbsTop = absTop;
    const client = s.client || 0;
    const h = Math.min(ctx.elHeight || 0, client); // 句子高度，封顶到视口避免长句误判出屏
    // 顶部预留线：句子离顶部不到它时先不滚，让句子自己走出来；冒出上方也拉回到它。
    const reserve = client * 0.15;
    // 继承的视线高度 = 上一句稳定后的屏幕位置（离顶部距离），先打 8 折再封顶视口一半：
    // 完全照搬会把上一句的位置一路传下去、越翻越靠下；打折后视线略微上移，
    // 上限 50% 保证新句不会落到屏幕下半部。首次朗读无继承值时用预留线兜底。
    const inherited = Number.isFinite(ctx.prevRel) ? ctx.prevRel : -1;
    const aim = inherited >= 0 ? Math.min(inherited * 0.8, client * 0.5) : reserve;

    const continuous = !ctx.instant && !ctx.rebase && ctx.chapter === ctx.prevChapter &&
      Number.isFinite(ctx.prevTop) && client > 0;
    let wantScroll;
    let effAbsTop = cleanAbsTop; // 撑顶部留白后的句子文档坐标（返回值也用它，供下一句继承）
    if (ctx.rebase) {
      // 换句起读（点另一句朗读）：不滚动视口、不带回，直接以新句现在的屏幕位置立基准。
      // 否则 prevTop 还是上一句坐标，会被当成连续朗读按位移把新句拉到上一句的位置。
      wantScroll = s.top;
    } else if (!continuous) {
      // 换章 / 首次起读 / 进度恢复：落到继承的视线高度 aim。
      // 新章第一句在文档最顶端，cleanAbsTop 往往小于 aim，滚动量会被夹到 0、句子贴页顶。
      // 撑一段顶部留白把正文整体下移 (aim-cleanAbsTop)，句子靠留白落到 aim，视线不跳。
      // 关键：必须同步补偿文档坐标，否则返回的 rel/docTop 是撑留白前的旧值，下一句继承就偏。
      if (cleanAbsTop < aim - 1 && ctx.setHead) {
        const addHead = aim - cleanAbsTop;
        ctx.setHead((ctx.head || 0) + addHead);
        effAbsTop = cleanAbsTop + addHead;
      }
      wantScroll = effAbsTop - aim;
    } else if (ctx.rel < 0 || ctx.rel > client - h) {
      // 句子已被用户手动滑出屏幕外（上方或下方）：统一平稳拉回到稳定视线高度 aim，避免手机滚动模式乱跳。
      if (cleanAbsTop < aim - 1 && ctx.setHead) {
        const addHead = aim - cleanAbsTop;
        ctx.setHead((ctx.head || 0) + addHead);
        effAbsTop = cleanAbsTop + addHead;
      }
      wantScroll = effAbsTop - aim;
    } else if (ctx.rel < reserve) {
      // 还在顶部预留区内：视口不滚，让句子自己往下走，走到预留线再开始跟随。
      wantScroll = s.top;
    } else {
      // 已过预留线：按句子文档位移滚视口，当前句留在它现在的屏幕位置（视线不动）。
      wantScroll = s.top + (cleanAbsTop - ctx.prevTop);
    }

    // 「大框」：底部留白不仅要让句子停在视线高度，还要够把它手动拉到「屏幕最顶」。
    // 原来只按 wantScroll（句子落在 aim≈视口15%）补 pad，最后一行拉到 max 时只能到
    // rel≈aim，想往上顶却顶不上去——就是「下面余量不够、被往下顶」的根因。
    // 改为按句子文档坐标 absTop 补：pad >= absTop - physMax 才能让该句滚到 rel=0。
    // 「正正好好」就是 absTop-physMax，再多给一丢丢余量（半行、封顶 20px）兜底，别太多。
    // 句子还没贴到物理底（over<=0）时原本就能拉到顶，一点都不加，别让开头凭空多留白。
    // 只增不减；want 仍按 wantScroll 取，所以朗读落点不变，只是可滚范围变大。
    const over = effAbsTop - physMax;
    const reachTop = over > 0 ? over + Math.max(8, Math.min(h * 0.5, 20)) : 0;
    const need = Math.max(wantScroll - physMax, reachTop);
    const newPad = Math.max(pad, need);
    if (ctx.setLift && Math.abs(newPad - pad) > 1) ctx.setLift(newPad);
    // padding 撑大后 s.max 会同步增大，设滚动位置时用新的 max。
    const want = Math.max(0, Math.min(s.max + (newPad - pad), wantScroll));
    if (Math.abs(s.top - want) > 1) ctx.setTop(want);
    // 本句最终稳定在屏幕上的位置（离顶部距离），传给下一句继承视线高度。
    // 换章撑了留白时用 effAbsTop（含留白），否则下一句继承到的坐标会对不上。
    return {
      docTop: effAbsTop, rel: effAbsTop - want,
      chapter: ctx.chapter, anchored: true
    };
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
  // 文本匹配用的繁简归一：切面板/切章时 setPrebuiltDone 会对清单几千句 + 正文
  // 每句反复调用，toSimplified 是逐字符字典查找（CPU profile 实测占切换耗时大头，
  // 单次 ~120ms 长任务的主因）。同样输入结果恒定，缓存后这些重复计算近乎归零。
  // 与 prebuilt.js 的 normMatch 缓存同理；上限防止长期读过本书后无限增长。
  const canonCache = new Map();
  function canonForMatch(text) {
    const key = String(text == null ? '' : text);
    const hit = canonCache.get(key);
    if (hit !== undefined) return hit;
    const out = window.ZhConvert ? window.ZhConvert.toSimplified(key) : key;
    if (canonCache.size > 30000) canonCache.clear();
    canonCache.set(key, out);
    return out;
  }

  // 纯切句：对已规整空白的文本按标点切分，不做繁简转换。
  // splitSentences 用它分别切简体与原文，两套规则完全一致，逐句对齐。
  function splitSentencesPlain(source) {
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

  function splitSentences(text) {
    const rawSource = String(text == null ? '' : text);
    const source = simplifyText(text).replace(/\s+/g, ' ').trim();
    const result = splitSentencesPlain(source);
    // 开简体模式且文本确实变化时，同步切一遍原文，逐句挂到 raw 数组。
    // 繁转简是逐字替换，不改变标点/长度，两套切句结果索引一一对应。
    // 预合成取 raw[i] 合成，避免「乾坤」这类字被转简后读音/字形变化。
    if (rawSource !== simplifyText(rawSource)) {
      const raw = splitSentencesPlain(rawSource.replace(/\s+/g, ' ').trim());
      if (raw.length === result.length) result.raw = raw;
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

  // 朗读跟句的「末尾抬升」= 用户的「大框」思路：
  // 只给原生滚动容器（TXT #viewport / EPUB .epub-container）动态加 padding-bottom，
  // 让大框比正文小框多出一段可滚空间，最后几句就能继续顶到起读位置。
  // 关键：EPUB 撑的是 host，不是 iframe body —— host 加 padding 不会被 epub.js 重排吞掉，
  // iframe 高度保持不变，滚轮全程原生，也不存在两层容器 max 打架。
  window.__readerFollowLift = 0;
  window.readerFollowLift = function (px) {
    const v = Math.max(0, Math.round(px || 0));
    window.__readerFollowLift = v;
    const content = document.querySelector('#content');
    // 用 .epub-container 是否存在判断 EPUB（不依赖 #content 的 class，按页/滚动都可能变）。
    const host = content && content.querySelector('.epub-container');
    if (host) {
      // EPUB：host 在文档流里，padding-bottom 能真正撑开它的滚动高度。
      host.style.paddingBottom = v ? v + 'px' : '';
    } else if (content) {
      // TXT/MOBI：滚动容器是 #viewport，正文 #content 是 absolute inset:0，
      // 给 #viewport 加 padding 不会改变它的 scrollHeight（实测完全不变），
      // 句子就滚不到起读点、一路贴底漂移。必须给正文尾部追加撑高。
      // 用 ::after 伪元素 + CSS 变量：render() 重建 innerHTML 时伪元素仍在，
      // 不会像真 DOM 节点那样被清掉。
      content.style.setProperty('--lift-h', v ? v + 'px' : '0px');
    }
  };

  // 朗读跟句的「起读留白」= 末尾抬升的对称版本：
  // 开头几句的文档坐标还小于 aim，滚动被夹在 0，句子只能贴视口顶部、每句爬一个行高。
  // 给滚动容器顶部补一段空白，第一句就能落到 aim，整章从第一句起固定在起读线。
  // 只在朗读期间存在：停止/暂停/换章/切模式时清零，正文回到真实高度，滚轮全程原生。
  window.__readerFollowHead = 0;
  window.readerFollowHead = function (px) {
    const v = Math.max(0, Math.round(px || 0));
    window.__readerFollowHead = v;
    const content = document.querySelector('#content');
    const host = content && content.querySelector('.epub-container');
    if (host) {
      // EPUB：host 加 padding-top，和 lift 的 padding-bottom 对称，不被 epub.js 重排吞掉。
      host.style.paddingTop = v ? v + 'px' : '';
    } else if (content) {
      // TXT/MOBI：正文 ::before + CSS 变量真正撑开顶部（同 lift 的 ::after）。
      content.style.setProperty('--head-h', v ? v + 'px' : '0px');
    }
  };
  // 朗读结束/换章/切模式时统一撤掉顶部留白与底部大框，正文回到真实高度。
  window.readerFollowReset = function () {
    if (window.readerFollowLift) window.readerFollowLift(0);
    if (window.readerFollowHead) window.readerFollowHead(0);
    window.__readerHeadAim = null; // 基线一并清掉，下次起读才会重新撑开顶部留白
  };
  // 点另一句起读：下一次 highlight 用它把新句当前屏幕位置立为新基准，不拉到旧句位置。一次性。
  window.readerTtsRebase = function () { window.__readerTtsRebase = true; };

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
      const sentences = splitSentences(p);
      sentences.forEach((sentence, si) => {
        units.push({ text: sentence, rawText: sentences.raw && sentences.raw[si],
          index: units.length, localIndex: units.length, chapter: chapter });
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
      const sentences = splitSentences(node.nodeValue);
      sentences.forEach((sentence, si) => {
        units.push({ text: sentence, rawText: sentences.raw && sentences.raw[si],
          index: units.length, localIndex: units.length, chapter: chapter });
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

  // 记住「当前正在朗读的那一句」文本：正文重绘（applyLayout/renderPage/换章）会清掉
  // active，异步高亮或 iframe 重建时又可能没及时套回来，看着像句子还没读完蓝色就没了。
  // 重绘后按文本重套即可恢复，不依赖易错位的章内索引。
  let activeSpeechText = '';
  let activeSpeechIndex = -1;
  function clearHighlights(root) {
    if (!root) return;
    root.querySelectorAll('.tts-unit.active').forEach(el => el.classList.remove('active'));
  }
  // 在一个（可能是新建的）根节点里把当前朗读句重新标蓝。
  function restoreActiveHighlight(root) {
    if (!root || !activeSpeechText) return;
    const el = findUnitByText(root, activeSpeechIndex >= 0 ? activeSpeechIndex : null, activeSpeechText);
    if (el) el.classList.add('active');
  }

  // 朗读队列的文本可能来自未转简体的原始文档（next 章预取），而正文 DOM 在
  // 开启「转简体」后是简体；两边按原文比对会失败，高亮/已读标记落到上一句。
  // canon 统一走 canonForMatch（无条件转简体，与显示开关无关），繁简写法不再影响定位。
  // 人名中间的点可能是 ·、•、・ 等不同写法，朗读队列和正文一旦写法不同，
  // 同一句会被判成两句，蓝色先跳到前面一句再跳回来，看着像闪一下。
  const canonFind = s => canonForMatch(String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
    .replace(/[·•・‧⋅]/g, '·').replace(/[‐-―]/g, '-');

  // 为当前正文根节点建一次「文本 → 句子元素」索引，供 applyStoredReadMarks
  // 恢复几百上千条已读时复用。原来每条已读都把整页句子扫一遍找文本，
  // 一章读了几百句就是 几百×几百 次 canon 比较，切章/切面板时明显卡顿；
  // 建一次索引后每条已读 O(1) 命中。索引只活一次重绘，不跨文档缓存，
  // 简繁切换/翻页换了 DOM 就失效重建，不会标到旧句子上。
  function buildFindIndex(root) {
    const all = Array.prototype.slice.call(root.querySelectorAll('.tts-unit[data-tts]'));
    const canonOf = new Array(all.length);
    const byText = new Map();
    for (let i = 0; i < all.length; i++) {
      const k = canonFind(all[i].textContent);
      canonOf[i] = k;
      if (k && !byText.has(k)) byText.set(k, []);
      if (k) byText.get(k).push(i);
    }
    return { root, all, canonOf, byText, byIndex: null };
  }

  // 用“当前朗读的文本”定位正文句子。
  // 朗读队列的章内索引与正文 data-tts 一旦错位，蓝色就会落到上一句；
  // 文本匹配可纠正这类偏移，保证蓝色高亮落在正在读的那一句。
  // idx 可选：传入 buildFindIndex 的结果则用预建索引 O(1) 命中；不传则逐句扫描
  // （朗读单句等高亮等低频路径仍走原样，避免为一条记录付建索引的代价）。
  function findUnitByText(root, index, text, idx) {
    if (!root) return null;
    // 明确传入负数（如 globalToLocalIndex 判出不在当前 spine 页）直接返回 null，绝不误匹配当前页的重复句
    if (typeof index === 'number' && Number.isFinite(index) && index < 0) return null;
    const hasRef = typeof index === 'number' && Number.isFinite(index) && index >= 0;
    const ref = hasRef ? index : 0;
    const canon = canonFind;
    const target = canon(text);
    if (idx && idx.root === root) {
      const all = idx.all, canonOf = idx.canonOf, byText = idx.byText;
      const byIndex = hasRef ? all[ref] : null;
      if (byIndex && (!target || canonOf[ref] === target)) return byIndex;
      if (target) {
        const lo = Math.max(0, ref - 3), hi = Math.min(all.length, ref + 4);
        let nearBest = null, nearDist = Infinity;
        for (let i = lo; i < hi; i++) {
          if (canonOf[i] === target) {
            const dist = Math.abs(i - ref);
            if (dist < nearDist) { nearBest = all[i]; nearDist = dist; }
          }
        }
        if (nearBest) return nearBest;
        // 全局精确匹配；重复文本时选离当前索引最近的
        const hits = byText.get(target);
        if (hits && hits.length) {
          let best = null, bestDist = Infinity;
          for (let k = 0; k < hits.length; k++) {
            const dist = Math.abs(hits[k] - ref);
            if (dist < bestDist) { best = all[hits[k]]; bestDist = dist; }
          }
          if (best) return best;
        }
        // 包含关系只作 PDF 文字层被切碎时的兜底，且限定在索引邻域并取最近
        let subBest = null, subDist = Infinity;
        for (let i = lo; i < hi; i++) {
          const t = canonOf[i];
          if (t && (t.indexOf(target) >= 0 || target.indexOf(t) >= 0)) {
            const dist = Math.abs(i - ref);
            if (dist < subDist) { subBest = all[i]; subDist = dist; }
          }
        }
        return subBest;
      }
      return byIndex || null;
    }
    const all = root.querySelectorAll('.tts-unit[data-tts]');
    const byIndex = hasRef ? root.querySelector('.tts-unit[data-tts="' + ref + '"]') : null;
    if (byIndex && (!target || canon(byIndex.textContent) === target)) return byIndex;
    if (target) {
      const lo = Math.max(0, ref - 3), hi = Math.min(all.length, ref + 4);
      let nearBest = null, nearDist = Infinity;
      for (let i = lo; i < hi; i++) {
        if (canon(all[i].textContent) === target) {
          const dist = Math.abs(i - ref);
          if (dist < nearDist) { nearBest = all[i]; nearDist = dist; }
        }
      }
      if (nearBest) return nearBest;
      let best = null, bestDist = Infinity;
      for (let i = 0; i < all.length; i++) {
        if (canon(all[i].textContent) === target) {
          const dist = Math.abs(i - ref);
          if (dist < bestDist) { best = all[i]; bestDist = dist; }
        }
      }
      if (best) return best;
      let subBest = null, subDist = Infinity;
      for (let i = lo; i < hi; i++) {
        const t = canon(all[i].textContent);
        if (t && (t.indexOf(target) >= 0 || target.indexOf(t) >= 0)) {
          const dist = Math.abs(i - ref);
          if (dist < subDist) { subBest = all[i]; subDist = dist; }
        }
      }
      return subBest;
    }
    return byIndex;
  }

  // 判断某句是否"有下划线"（已预合成/已下载）。手机正文页 panel=reader 时
  // pb-done 类会被移除、CSS 也会隐藏绿线，所以不能只看 DOM class，按文本集合判断。
  // 点句朗读、已读黄标都用它，保证「有下划线 ⇔ 能点读 ⇔ 划黄」三者严格关联。
  function hasPrebuiltText(text) {
    if (!prebuiltDoneTexts || !prebuiltDoneTexts.length) return false;
    const t = normPb(text);
    if (!t) return false;
    if (prebuiltDoneTexts.indexOf(t) >= 0) return true;
    // 与 applyPrebuiltDone 同一个包含兜底，覆盖清单把标题拼在正文前面的老格式。
    if (prebuiltDoneTexts.length < 600) {
      for (let i = 0; i < prebuiltDoneTexts.length; i++) {
        const x = prebuiltDoneTexts[i];
        if (x.indexOf(t) >= 0 || (t.length >= 10 && t.indexOf(x) >= 0)) return true;
      }
    }
    return false;
  }
  function markUnitRead(root, index, text, idx) {
    if (!root || index < 0) return;
    // 读完的句子变纯黄：清掉它自己的蓝色，不再全局清蓝，
    // 避免把正在读的下一句的蓝色一起抹掉导致蓝点留在上一句。
    const el = findUnitByText(root, index, text, idx);
    if (!el) return;
    // 已读黄标只看「这句读没读过」，不依赖预合成清单。
    // 以前这里要求「有下划线才划黄」，但整本书预合成清单是异步加载的：
    // 朗读时清单还没回来 → 黄标正常画出；换句时清单加载完 → 重绘发现这句
    // 不在清单里就把黄标抹掉，表现为「标完过一会/读下一句就消失」。
    // 音频有没有预合成是「能否点读」的事（app.js 点句门槛），跟是否已读无关。
    el.classList.add('read');
    // 蓝色当前句保留到下一句 onStart 真正高亮时再换走：
    // 一句读完到下一句开始之间有间隔，提前清蓝会看着像还没读完就没了。
    // activeSpeechText 也继续留着，重绘时才能把这句蓝恢复回来。
  }

  // 预合成/已下载句子的标记：按文本集合给正文句子加 .pb-done 类。
  // 与已读黄、朗读蓝互不干扰（独立类），翻页/切章后由渲染流程重新调用。
  let prebuiltDoneTexts = [];
  function normPb(s) {
    // 与 findUnitByText 一致：预合成清单可能是繁体原文，正文在「转简体」下是简体，
    // 不归一化就会整批匹配失败，切繁简后预合成下划线全丢。
    return canonForMatch(String(s == null ? '' : s).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim());
  }
  // 语音标记（预合成下划线 + 已读黄标）的可见性——只读 body 的 data-marks。
  // data-marks 是显隐的唯一真相源，由 app.js 在「朗读/面板状态变化」时写入：
  // 桌面进 AI 面板=on、离开=off；手机朗读中/回正文=on、退出朗读=off。
  // 关键：改颜色/透明度这类纯样式动作不写 data-marks，也就不会改变黄标显隐。
  // 这样「样式」与「是否显示标记」彻底分开，改色不再把黄标弄没。
  function marksVisible() {
    if (!document.body) return false;
    return document.body.dataset.marks === 'on';
  }
  function applyPrebuiltDone(root, texts) {
    if (!root) return;
    if (!marksVisible()) {
      root.querySelectorAll('.tts-unit.pb-done').forEach(el => el.classList.remove('pb-done'));
      return;
    }
    if (!texts && !(prebuiltDoneTexts && prebuiltDoneTexts.length)) return;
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
  function prebuiltRoots() {
    const roots = [];
    const main = document.getElementById('content');
    if (main) roots.push(main);
    if (main) Array.prototype.forEach.call(main.querySelectorAll('iframe'), f => {
      try { if (f.contentDocument) roots.push(f.contentDocument); } catch (e) { /* ignore */ }
    });
    return roots;
  }
  // 清单在后台读到时先归一化缓存，不碰 DOM：手机从朗读回正文的卡顿大头就是
  // 在切页瞬间同步归一化几千句。缓存好后 reapplyPrebuiltDone 只按缓存重套 class。
  function setPrebuiltDone(texts, background) {
    prebuiltDoneTexts = (texts || []).map(normPb).filter(Boolean);
    if (background) return;
    const roots = prebuiltRoots();
    // 非朗读面板不显示绿线，但保留缓存集合——点句朗读和已读黄标都靠它。
    if (!marksVisible()) {
      roots.forEach(r => Array.prototype.forEach.call(
        r.querySelectorAll('.tts-unit.pb-done'), el => el.classList.remove('pb-done')));
      return;
    }
    roots.forEach(r => applyPrebuiltDone(r));
  }
  function reapplyPrebuiltDone() {
    if (!marksVisible() || !prebuiltDoneTexts.length) return;
    prebuiltRoots().forEach(r => applyPrebuiltDone(r));
  }

  // 打开书籍或切换章节后，按持久化记录恢复已读荧光笔
  function applyStoredReadMarks(meta, root, chapter, toLocal) {
    if (!window.ReadMarks || !meta || !meta.id || !root) return;
    // 先清掉旧黄标再按当前标记重画：清除「之后设为未读」后当前页要立刻生效，
    // 不能等翻页重绘才消失（旧逻辑只加不清，删掉的标记仍留在 DOM 上）。
    root.querySelectorAll('.tts-unit.read').forEach(el => el.classList.remove('read'));
    if (!marksVisible()) return;
    const indices = window.ReadMarks.getChapter(meta.id, chapter);
    // 建一次索引供本轮所有已读复用：不传 toLocal 的 TXT/PDF 也走索引，
    // 文本匹配规则与逐句扫描完全一致（见 buildFindIndex/findUnitByText）。
    const idx = buildFindIndex(root);
    let hit = 0;
    indices.forEach(rec => {
      // 兼容旧格式（纯数字 index）与新格式（{index, text}）
      if (typeof rec === 'number') {
        markUnitRead(root, toLocal ? toLocal(rec) : rec, undefined, idx); hit++;
      } else if (rec && typeof rec.index === 'number') {
        const local = toLocal ? toLocal(rec.index, rec.text) : rec.index;
        markUnitRead(root, local, rec.text, idx); hit++;
      }
    });
    // 章节号兜底：已读按「章节号」存，书重新解析/目录变化/旧记录章节对不上时，
    // getChapter(当前章) 会落空，整批黄标消失（而预合成按文本匹配所以还在）。
    // 当前章一条都没命中、但全书有已读记录时，按全书文本再匹配一次正文句子。
    // 用精确 canon 匹配（同 findUnitByText），不会误标相邻句。
    if (!hit && window.ReadMarks.getAllTexts) {
      const allTexts = window.ReadMarks.getAllTexts(meta.id);
      if (allTexts.length) {
        const norm = s => canonForMatch(String(s == null ? '' : s).replace(/\s+/g, ' ').trim());
        // 兜底只在「章节号对不上」时按文本找回黄标。短句、以及在不同章反复
        // 出现的句子无法区分是不是真读过，一律不参与：否则另一章的已读会被
        // 误套到本章没读过的句子上，还会被同步并集扩散、清不掉。
        // 只有足够长且在全书已读记录里只出现一次的文本才可信。
        const counts = new Map();
        allTexts.forEach(t => {
          const n = norm(t);
          if (n.length >= 16) counts.set(n, (counts.get(n) || 0) + 1);
        });
        const wanted = new Set();
        counts.forEach((c, n) => { if (c === 1) wanted.add(n); });
        if (wanted.size) {
          const units = root.querySelectorAll('.tts-unit[data-tts]');
          units.forEach(el => {
            // 已读黄标只看文本是否在已读记录里，不要求这句有预合成下划线；
            // 否则清单异步加载回来后重绘会把实时读过、没音频的句子黄标抹掉。
            if (wanted.has(norm(el.textContent))) {
              el.classList.add('read');
            }
          });
        }
      }
    }
  }

  /* ---------------- TXT ---------------- */
  // 固定书页几何：页高按固定行数、页宽按固定长宽比算出，与窗口大小无关。
  // 这样同一本书在同一套字号设置下，电脑和手机切出的页完全一样；
  // 窗口宽度只决定一屏放一页还是两页，不改变分页结果。
  const PAGE_LINES = 26;        // 每页固定行数
  const PAGE_ASPECT = 0.74;     // 页宽 / 页高
  // 滚动模式的虚拟页：TXT 没有 EPUB 那样的物理分页，按固定字数切页，
  // 保证总页数与「从头按下一页到底」的次数一致（和 EPUB 同一口径）。
  const SCROLL_CHARS_PER_PAGE = 1000;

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
      // 滚动虚拟页缓存：字数分页数、每页在滚动容器里的落点；布局变化时重建。
      this._virtualCounts = null;
      this._virtualAnchors = null;
      this._virtualForced = null;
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

    // 滚动虚拟页：只有 TXT 按字数切虚拟页；MOBI 暂沿用「一章一页」。
    _useVirtualPages() { return this.type === 'txt'; }
    _visibleChars(text) { return String(text || '').replace(/\s/g, '').length; }

    _recomputeVirtualCounts() {
      this._virtualCounts = (this.chapters || []).map(ch =>
        Math.max(1, Math.ceil(this._visibleChars(ch && ch.text) / SCROLL_CHARS_PER_PAGE)));
      this._virtualAnchors = null;
      this._virtualForced = null;
    }

    _virtualChapterCount(index) {
      if (!this._virtualCounts) this._recomputeVirtualCounts();
      return (this._virtualCounts && this._virtualCounts[index]) || 1;
    }

    _virtualChapterBase(index) {
      if (!this._virtualCounts) this._recomputeVirtualCounts();
      let base = 0;
      for (let i = 0; i < index && this._virtualCounts; i++) base += this._virtualCounts[i] || 1;
      return base;
    }

    // 每个虚拟页在滚动容器里的落点（scrollTop）：按正文单元的字符位置插值，
    // 「下一页」每次正好跨一个虚拟页并落在该页第一行，和 EPUB 物理页同一手感。
    _virtualPageAnchors() {
      if (this._virtualAnchors) return this._virtualAnchors;
      const vp = this.viewport;
      const container = this.container;
      const count = this._virtualChapterCount(this.chapterIndex);
      if (!vp || !container || count <= 1) {
        this._virtualAnchors = [0];
        return this._virtualAnchors;
      }
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
      const units = Array.from(container.querySelectorAll('.tts-unit'));
      const vpTop = vp.getBoundingClientRect().top;
      const now = vp.scrollTop;
      const positions = units.map(el => {
        const r = el.getBoundingClientRect();
        return Math.max(0, r.top - vpTop + now);
      });
      const anchors = [0];
      let ui = 0, before = 0;
      for (let p = 1; p < count; p++) {
        const target = p * SCROLL_CHARS_PER_PAGE;
        while (ui < units.length && before + this._visibleChars(units[ui].textContent) <= target) {
          before += this._visibleChars(units[ui].textContent);
          ui++;
        }
        let y = maxScroll;
        if (ui < units.length) {
          const len = Math.max(1, this._visibleChars(units[ui].textContent));
          const frac = Math.max(0, Math.min(0.95, (target - before) / len));
          const top = positions[ui] || 0;
          const next = (ui + 1 < positions.length && positions[ui + 1] > top)
            ? positions[ui + 1] : top + 24;
          y = top + frac * (next - top);
        }
        anchors.push(Math.max(0, Math.min(maxScroll, Math.round(y))));
      }
      // 最后一个虚拟页落到本章底部，页码才能走到 total/total。
      anchors[count - 1] = maxScroll;
      for (let i = 1; i < anchors.length; i++) {
        if (anchors[i] <= anchors[i - 1] && anchors[i - 1] < maxScroll) {
          anchors[i] = Math.min(maxScroll, anchors[i - 1] + 1);
        }
      }
      this._virtualAnchors = anchors;
      return anchors;
    }

    _virtualLocalPage() {
      const count = this._virtualChapterCount(this.chapterIndex);
      const anchors = this._virtualPageAnchors();
      const vp = this.viewport;
      if (!vp || !anchors.length) return 0;
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
      if (maxScroll <= 2) return this._virtualForced == null ? 0 : Math.min(count - 1, this._virtualForced);
      const st = vp.scrollTop;
      let idx = 0;
      for (let i = anchors.length - 1; i >= 0; i--) {
        if (st + 2 >= anchors[i]) { idx = i; break; }
      }
      return Math.min(count - 1, idx);
    }

    _virtualTurnTo(index) {
      const vp = this.viewport;
      if (!vp) return;
      const anchors = this._virtualPageAnchors();
      const target = Math.max(0, Math.min(anchors.length - 1, index));
      this._virtualForced = target;
      vp.scrollTo({ top: anchors[target], behavior: 'auto' });
      setTimeout(() => { if (this._virtualForced === target) this._virtualForced = null; }, 200);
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
      if (this._useVirtualPages()) this._recomputeVirtualCounts();
      const chapter = this.chapters[this.chapterIndex];
      const paragraphs = chapter.text.split(/\r?\n+/).map(p => p.trim()).filter(Boolean);
      let html = '<h2>' + escapeHtml(chapter.title) + '</h2>';
      this.units = [];
      this._followDocTop = null; // 换了正文，旧句的文档坐标失效；下一句回固定起读位置
      paragraphs.forEach(paragraph => {
        html += '<p>';
        const start = this.units.length;
        const sentences = splitSentences(paragraph);
        sentences.forEach((sentence, si) => {
          const index = this.units.length;
          this.units.push({ text: sentence, rawText: sentences.raw && sentences.raw[si],
            index, chapter: this.chapterIndex });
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
      restoreActiveHighlight(this.container);
    }

    applyLayout() {
      if (!this.container) return;
      // 字号/窗口/模式变化会改变正文坐标，虚拟页落点必须重算。
      if (this._useVirtualPages()) { this._virtualAnchors = null; this._virtualForced = null; }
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
      restoreActiveHighlight(this.container);
    }

    setMode(mode) {
      this.mode = mode;
      this._followDocTop = null; // 翻页/滚动切换后布局坐标完全不同
      if (window.readerFollowReset) window.readerFollowReset(); // 大框 padding 按模式重算
      this.applyLayout();
    }

    async goToChapter(index) {
      this.chapterIndex = Math.max(0, Math.min(index, this.chapters.length - 1));
      this.page = 0;
      if (window.readerFollowReset) window.readerFollowReset(); // 换章清掉上一章撑出的大框
      // 用户要求（所有格式）：点目录/切章一律从本章开头读，不按章记住上次读到哪。
      // 滚动模式切章必须先把 viewport 拉回顶部——否则 render() 换了正文但 scrollTop
      // 仍是上一章的值，点进旧章就直接落在旧位置（MOBI 复现：第2章滚到 1189，
      // 切走再点回来还是 1189）。整本书的续读位置只在退出时统一记录、重开时恢复。
      if (this.mode !== 'page' && this.viewport) this.viewport.scrollTop = 0;
      this.render();
    }

    nextPage() {
      if (this.mode === 'page') { this.goToPage(this.page + this.pageAdvance); return; }
      if (this._useVirtualPages()) {
        this._virtualTurnTo(this._virtualLocalPage() + 1);
        return;
      }
      const vp = this.viewport;
      if (!vp) return;
      const client = Math.max(80, vp.clientHeight || 400);
      const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
      const target = Math.min(max, (Math.floor(vp.scrollTop / client + 1e-6) + 1) * client);
      if (target > vp.scrollTop + 2) vp.scrollTo({ top: target, behavior: 'smooth' });
    }
    prevPage() {
      if (this.mode === 'page') { this.goToPage(this.page - this.pageAdvance); return; }
      if (this._useVirtualPages()) {
        this._virtualTurnTo(this._virtualLocalPage() - 1);
        return;
      }
      const vp = this.viewport;
      if (!vp) return;
      const client = Math.max(80, vp.clientHeight || 400);
      // 上一页直接回到前一屏最上面，不是先退到当前屏顶部。
      const target = Math.max(0, (Math.floor(vp.scrollTop / client + 1e-6) - 1) * client);
      if (target < vp.scrollTop - 2) vp.scrollTo({ top: target, behavior: 'smooth' });
    }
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
    getPageCount() { return this.mode === 'scroll' ? this._scrollPageCount() : this.pageCount; }
    getCurrentPage() { return this.mode === 'scroll' ? this._scrollCurrentPage() : this.page + 1; }

    // 滚动模式：TXT 每 1000 个可见字算一虚拟页，总页数=各章虚拟页数之和，
    // 当前页=前面各章累计页数 + 本章当前虚拟页；MOBI 保持一章一页。
    _scrollPageCount() {
      if (!this._useVirtualPages()) return Math.max(1, (this.chapters || []).length);
      if (!this._virtualCounts) this._recomputeVirtualCounts();
      return Math.max(1, (this._virtualCounts || []).reduce((a, b) => a + b, 0));
    }
    _scrollCurrentPage() {
      if (!this._useVirtualPages()) return Math.max(1, Math.min(this._scrollPageCount(), this.chapterIndex + 1));
      return Math.max(1, Math.min(this._scrollPageCount(),
        this._virtualChapterBase(this.chapterIndex) + this._virtualLocalPage() + 1));
    }

    // 统一页码视图：滚动=全书口径（TXT 虚拟页 / MOBI 章节），翻页=当前章口径。
    getPageView() {
      if (this.mode === 'page') {
        return { current: Math.max(1, this.page + 1), total: Math.max(1, this.pageCount), scope: 'chapter' };
      }
      return { current: this._scrollCurrentPage(), total: this._scrollPageCount(), scope: 'book' };
    }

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
      if (!el) return true;
      // TXT 到最后一个虚拟页（落点=本章底部）才算到头，保证一次按键只加一页。
      if (this._useVirtualPages()) {
        const count = this._virtualChapterCount(this.chapterIndex);
        return this._virtualLocalPage() >= count - 1 && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
      }
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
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
      activeSpeechText = text || el.textContent || '';
      activeSpeechIndex = Number(el.dataset.tts);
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
        // 朗读跟句一律瞬时定位：smooth 动画在连续换句时会落后一到两屏，
        // 当前句就停在固定滞后位置而不是起读行；恢复位置也用 auto 更稳。
        const vp = this.viewport;
        if (vp && vp.clientHeight > 0) {
          const vr = vp.getBoundingClientRect(), er = el.getBoundingClientRect();
          const top = Math.max(0, Math.min(Math.max(0, vp.scrollHeight - vp.clientHeight), vp.scrollTop || 0));
          const rebase = !!window.__readerTtsRebase;
          window.__readerTtsRebase = false;
          const next = followSentenceScroll({
            s: { top, max: Math.max(0, vp.scrollHeight - vp.clientHeight), client: vp.clientHeight },
            rel: er.top - vr.top, elHeight: er.height,
            lift: window.__readerFollowLift || 0, head: window.__readerFollowHead || 0,
            prevTop: this._followDocTop, prevRel: this._followRel, prevChapter: this._followChapter,
            chapter: this.chapterIndex, instant, rebase,
            setTop: t => {
              this._settingScroll = true;
              clearTimeout(this._settingScrollTimer);
              try { vp.scrollTo({ top: t, behavior: 'auto' }); }
              catch (e) { vp.scrollTop = t; }
              this._settingScrollTimer = setTimeout(() => { this._settingScroll = false; }, 120);
            },
            setLift: v => window.readerFollowLift(v),
            setHead: v => window.readerFollowHead(v)
          });
          this._followDocTop = next.anchored ? next.docTop : null;
          this._followRel = next.rel;
          this._followChapter = next.chapter;
        } else {
          el.scrollIntoView({ block: 'center', behavior: instant ? 'auto' : 'smooth' });
        }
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
      const loc = { chapter: this.chapterIndex, page: this.page, scrollTop: this.viewport ? this.viewport.scrollTop : 0 };
      // 滚动模式给跨端跟随留句子锚点：像素 scrollTop 在两端宽度不同时对不上，
      // 只靠它会跳到对方那一页的末尾。优先用当前蓝句，没在朗读就找视口顶上第一句。
      if (this.mode === 'scroll' && this.viewport && this.container) {
        const vr = this.viewport.getBoundingClientRect();
        let el = this.container.querySelector('.tts-unit.active');
        if (!el) {
          const units = this.container.querySelectorAll('.tts-unit[data-tts]');
          for (const u of units) {
            if (u.getBoundingClientRect().bottom > vr.top + 2) { el = u; break; }
          }
        }
        if (el) {
          const er = el.getBoundingClientRect();
          loc.anchor = {
            text: String(el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
            index: Number(el.dataset.tts) || 0,
            offset: Math.round(er.top - vr.top)
          };
        }
      }
      return loc;
    }

    async getLocation() {
      return this.getLocationSync();
    }

    async restoreLocation(location) {
      if (!location) return;
      if (window.readerFollowReset) window.readerFollowReset();
      this._followDocTop = null;
      this.chapterIndex = Math.max(0, Math.min(location.chapter || 0, this.chapters.length - 1));
      this.render();
      if (this.mode === 'page') { this.goToPage(location.page || 0); return; }
      let top = location.scrollTop || 0;
      // 跨端跟随要求「第一行同一句」：按句子文本把锚点句顶到视口顶部，
      // 不再直接用对方宽度的 scrollTop，避免落到下一页末尾那一段。
      if (location.alignTop && location.anchor && this.container) {
        const el = findUnitByText(this.container, location.anchor.index, location.anchor.text);
        if (el) top = Math.max(0, Math.round(el.offsetTop));
      }
      this.viewport.scrollTop = top;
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
      const spineItems = (this.book.spine && this.book.spine.spineItems) || [];
      this._spineHrefs = spineItems.map(s => normalizeEpubHref(s.href || ''));
      // 递归拍平嵌套目录（subitems），且 href 统一去掉 ../ 前缀以对齐 spine
      const flatToc = [];
      const walkToc = list => {
        (list || []).forEach(ch => {
          if (!ch) return;
          const c = Object.assign({}, ch);
          if (c.href) c.href = normalizeEpubHref(c.href);
          if (!c.title) c.title = (c.label || '').trim();
          if (c.href || c.title) flatToc.push(c);
          if (Array.isArray(c.subitems) && c.subitems.length) walkToc(c.subitems);
        });
      };
      walkToc(this.book.navigation && this.book.navigation.toc);
      this.chapters = flatToc;
      // 很多 EPUB 的 nav.xhtml/toc.ncx 目录为空（如 <ol/>），但 spine 里有完整章节文件。
      // 参考 Koodo Reader：目录为空时自动按 spine 逐节生成目录并提取 <title>/<h1>/<h2>，
      // 跳过纯空导航页，彻底避免整本书只剩 1 个「正文」章节导致无法切章/卡在第一页。
      if (!this.chapters.length && spineItems.length) {
        const built = [];
        for (let i = 0; i < spineItems.length; i++) {
          const item = spineItems[i];
          const href = normalizeEpubHref(item.href || '');
          let title = '';
          let hasContent = true;
          try {
            const raw = this.book.archive && this.book.archive.getText
              ? await this.book.archive.getText('/' + (item.canonical || item.href || '').replace(/^\/+/, ''))
              : '';
            if (raw) {
              const mH = raw.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i);
              const mT = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
              const pick = (mH && mH[1]) || (mT && mT[1]) || '';
              title = pick.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
              // 纯 nav.xhtml 且几乎无正文时跳过（避免第一页停在空目录页）
              const bodyOnly = raw.replace(/[\s\S]*?<body[^>]*>/i, '').replace(/<\/body>[\s\S]*/i, '').replace(/<[^>]+>/g, '').replace(/\s+/g, '');
              if (/(^|\/)nav\.xhtml$/i.test(href) && spineItems.length > 1 && bodyOnly.length < 40) {
                hasContent = false;
              }
            }
          } catch (e) { /* ignore */ }
          if (!hasContent) continue;
          const label = title || ('第 ' + (built.length + 1) + ' 节');
          built.push({ label, title: label, href });
        }
        this.chapters = built;
      }
      if (!this.chapters.length) this.chapters = [{ label: '正文', title: '正文', href: this._spineHrefs[0] || undefined }];
      // 目录项常只指向一章的第一个 XHTML，后续页在 spine 里没有对应目录项
      // （例如正文每章跨 2 个文件）。建立 href→spine 索引，预合成时把本章
      // 跨的所有文件都取上，否则朗读/预合成只能拿到每章第一页。
      this._chapterSpine = this.chapters.map(ch => {
        const h = normalizeEpubHref(ch.href || '').split('#')[0];
        return this._spineIndexOfHref ? this._spineIndexOfHref(h) : this._spineHrefs.indexOf(h);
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
          // 按 CFI 里的 spine 序号统计每个 spine 占多少个 location（=该 spine 多少页），
          // 供翻页模式显示「本章第几页/共几页」。location CFI 形如 /6/N[...]，N=spine*2+2。
          try { this._computeChapterPages(); } catch (e) { /* ignore */ }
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
            // 拖动窗口边缘期间冻结：window.resize 的防抖会在松手后统一重排一次。
            // 这里若也跟着每帧重排，正文会反复跳、闪得厉害。
            if (window.__readerResizing) return;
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
        this._syncScrollIframeSize();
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
        // epub.js 的 scrolled 模式每次 setLayout 都会 window.scrollTo(0,0) 把 iframe 文档
        // 冲回顶部。朗读跟句时这会把刚滚到目标句的位置弹回章首（用户说的"跳变再跳回"）。
        // 这里给 iframe 的 window.scrollTo 加一层保护：朗读跟句保护窗内，epub.js 那次
        // 归零（目标 0,0 且当前已滚离顶部）直接忽略；其余情况照常执行。
        try {
          const win = frame.contentWindow;
          if (win && !win.__readerScrollToGuarded) {
            win.__readerScrollToGuarded = true;
            const orig = win.scrollTo.bind(win);
            win.scrollTo = function (a, b) {
              const top = (a && typeof a === 'object') ? a.top : b;
              const left = (a && typeof a === 'object') ? a.left : a;
              const de = win.document && (win.document.scrollingElement || win.document.documentElement);
              if (Date.now() < (window.__ttsFollowUntil || 0) && top === 0 && (!left || left === 0) && de && de.scrollTop > 2) {
                return; // 朗读跟句保护窗内，忽略 epub.js 的归零
              }
              return orig(a, b);
            };
          }
        } catch (e) { /* ignore */ }
        try {
          const doc = frame.contentDocument;
          // iframe 内的用户交互（滚动/触摸/点按）不冒泡到主 document，
          // 而 actAt 只在 markUserAction 被调用时才推进。不转发的话，
          // 用户在 EPUB 正文里翻页这种有效操作不会推进 actAt，
          // 另一端后台同步就当成"非新操作"拒绝跟随——即"有效操作同步不到对端"。
          if (doc && !doc.__readerActBound) {
            doc.__readerActBound = true;
            ['pointerdown', 'wheel', 'touchstart', 'keydown'].forEach(type => {
              try { doc.addEventListener(type, () => { try { window.readerMarkUserAction && window.readerMarkUserAction(); } catch (e) {} }, { passive: true, capture: true }); }
              catch (e) { /* ignore */ }
            });
          }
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
                  'img,svg,table,pre,video,canvas{max-width:100%!important;height:auto!important;}' +
                  // 不用任何物理留白/::after：那会撑高 body，被 epub.js 重排吞掉并让
                  // 滚动容器在 iframe 文档和 host 间漂移，最后几句反而顶不上去。
                  // 末尾抬升改用对 body 的 transform 平移（readerFollowLift），不进文档高度。
                  ''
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
                // 滚动模式章内滚轮一律交给浏览器原生：不 preventDefault、不手动 scrollTop。
                // 原来的「章末留白门禁」已整套移除——留白现在只在朗读期间注入，非朗读时
                // 文档高度就是正文真实高度，滚到正文末尾自然停住，没有留白区可进也无需拦截。
                // 门禁曾按 max 最大的 iframe 文档算 contentEnd，与实际滚动的 host 不一致，
                // 短章 contentEnd=0 会把整章第一下滚轮就拦死，怎么打补丁都不稳。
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
          // Windows 放大镜跟随键盘焦点：点 EPUB 正文会让焦点进 iframe 内部文档，
          // 主文档的 focusin 委托抓不到 iframe 内部的焦点转移。在 iframe 文档里也挂一个，
          // 元素一拿到焦点就同步 blur（打字用的输入框/可编辑区除外，避免打断输入）。
          // 正文高亮/朗读定位靠 class 与 scroll，不依赖焦点；空格/倍速由下面的 keydown 桥接
          // 兜底，焦点回 body 后走主文档监听，两条路都通（真实键盘事件已验证）。
          if (doc && doc.documentElement && !doc.documentElement.dataset.focusHook) {
            doc.documentElement.dataset.focusHook = '1';
            doc.addEventListener('focusin', e => {
              const el = e.target;
              if (!el || el === doc.body || el === doc.documentElement) return;
              const typing = window.readerIsTypingTarget;
              if (typing ? typing(el) : (el && el.closest && el.closest('textarea, [contenteditable="true"]'))) return;
              try { if (typeof el.blur === 'function') el.blur(); } catch (err) { /* ignore */ }
            }, true);
          }
          // 关键补充：点 EPUB 正文时，焦点常常落在 <iframe> 元素本身（不是它内部的文档元素），
          // 这时 focusin 既不冒泡到主 document、内部文档的 focusin 也抓不到——主文档的
          // focusin 委托与上面的内部钩子都会漏掉，iframe 一直持有焦点，Windows 放大镜就
          // 跟着盯住正文当前句。这里直接给 iframe 元素挂 focus，一被聚焦就同步 blur 掉，
          // 焦点回 body（朗读/空格走主文档 keydown 桥接，不依赖 iframe 焦点）。
          // dataset 标记在新 iframe 上天然不存在，换章重建后会自动重新挂。
          try {
            if (frame && !frame.dataset.iframeFocusGuard) {
              frame.dataset.iframeFocusGuard = '1';
              frame.addEventListener('focus', () => {
                try { if (typeof frame.blur === 'function') frame.blur(); } catch (err) { /* ignore */ }
              });
            }
          } catch (err) { /* ignore */ }
          // iframe 内的键盘事件同样不冒泡到主文档：焦点在 EPUB 正文时，空格控制
          // 朗读播放/暂停、a/s/d/g/r 调倍速。桥接到 app.js 暴露的同一套逻辑，
          // 保证侧栏/正文行为一致。
          if (doc && doc.documentElement && !doc.documentElement.dataset.spaceHook) {
            doc.documentElement.dataset.spaceHook = '1';
            doc.addEventListener('keydown', e => {
              if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
              const t = e.target;
              // 与主文档一致：只有真正要打字的地方才让开；按钮/复选框/滑块/下拉上
              // 按空格也切朗读（preventDefault 会挡掉控件自身的默认行为）。
              const typing = window.readerIsTypingTarget;
              if (typing ? typing(t) : (t && t.closest && t.closest('textarea, [contenteditable="true"]'))) return;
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
      // 把主文档的标记显隐真相同步到 iframe 根，供上面固定的 data-marks 规则使用。
      // 只是复制属性值，不含任何判定——改色/透明度时主文档 data-marks 没变，这里照抄即可。
      try {
        if (doc.documentElement) {
          doc.documentElement.dataset.marks =
            (document.body && document.body.dataset.marks === 'on') ? 'on' : 'off';
          doc.documentElement.dataset.markStyle =
            (document.body && document.body.dataset.markStyle) || 'classic';
        }
      } catch (e) { /* ignore */ }
      // 标记色与 styles.css 的 --read-mark/--pb-mark/--active-mark/--active-line 一一对应：
      // EPUB 正文在 iframe 里读不到主文档变量，这里内置一份同样的值，避免两处颜色对不上。
      const themes = {
        dark: { bg: '#14161a', text: '#ffffff', link: '#8ab4f8', track: '#1a1d22', thumb: '#4a525e',
          readMark: 'rgba(255,213,59,.22)', pbMark: 'rgba(52,199,148,.9)', activeMark: 'rgba(90,150,255,.32)', activeLine: 'rgba(90,150,255,.85)' },
        light: { bg: '#ffffff', text: '#22262c', link: '#0b57d0', track: '#f0f1f3', thumb: '#c4c9d1',
          readMark: 'rgba(250,193,42,.36)', pbMark: 'rgba(13,148,110,.9)', activeMark: 'rgba(37,99,235,.18)', activeLine: 'rgba(37,99,235,.8)' },
        sepia: { bg: '#f4ecd8', text: '#4a3f2f', link: '#8a5a2b', track: '#eaddc0', thumb: '#c8b48c',
          readMark: 'rgba(214,158,46,.3)', pbMark: 'rgba(74,124,76,.9)', activeMark: 'rgba(154,107,47,.18)', activeLine: 'rgba(154,107,47,.85)' },
        ink: { bg: '#1b2430', text: '#e8edf4', link: '#7db1f5', track: '#1b2430', thumb: '#4b5c70',
          readMark: 'rgba(245,205,90,.24)', pbMark: 'rgba(72,207,160,.92)', activeMark: 'rgba(125,177,245,.3)', activeLine: 'rgba(125,177,245,.88)' },
        paper: { bg: '#fbfaf6', text: '#2b2b29', link: '#3a6ea5', track: '#f2f1eb', thumb: '#c6c2b6',
          readMark: 'rgba(240,190,55,.34)', pbMark: 'rgba(24,138,100,.9)', activeMark: 'rgba(58,110,165,.17)', activeLine: 'rgba(58,110,165,.8)' },
        night: { bg: '#000000', text: '#e6e6e6', link: '#79a6ff', track: '#0d0d0f', thumb: '#3a3d45',
          readMark: 'rgba(240,200,70,.26)', pbMark: 'rgba(60,205,155,.95)', activeMark: 'rgba(121,166,255,.32)', activeLine: 'rgba(121,166,255,.9)' }
      };
      const settings = Settings.get();
      // 克隆一份再改，避免把用户自定义色写回 themes 常量表、污染其它主题。
      const t = Object.assign({}, themes[settings.theme] || themes.dark);
      // 已读/预合成/朗读三色各自独立、固定，优先于主题默认。
      try {
        const custom = window.Settings && Settings.markColors ? Settings.markColors() : null;
        if (custom && custom.readMark) t.readMark = custom.readMark;
        if (custom && custom.pbMark) t.pbMark = custom.pbMark;
        if (custom && custom.activeMark) t.activeMark = custom.activeMark;
        if (custom && custom.activeLine) t.activeLine = custom.activeLine;
      } catch (e) { /* 老版本 Settings 没有 markColors，忽略 */ }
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
      const ms = settings.markStyle || 'classic';
      let markCss = '';
      if (ms === 'underline') {
        markCss =
          '.tts-unit.read{background:none!important;border-radius:0!important;text-decoration:underline!important;text-decoration-color:' + t.readMark + '!important;text-decoration-thickness:2px!important;text-underline-offset:4px!important;}' +
          '.tts-unit.pb-done{box-shadow:none!important;border-bottom:1.5px dotted ' + t.pbMark + '!important;border-radius:0!important;}' +
          '.tts-unit.active,.tts-unit.read.active,.tts-unit.pb-done.active{background:' + t.activeMark + '!important;border-radius:4px!important;border-bottom:none!important;text-decoration:none!important;box-shadow:inset 0 -2px 0 ' + t.activeLine + '!important;}';
      } else if (ms === 'tint') {
        markCss =
          '.tts-unit.read{background:color-mix(in srgb,' + t.readMark + ' 45%,transparent)!important;border-radius:4px!important;padding:1px 0!important;-webkit-box-decoration-break:clone;box-decoration-break:clone;}' +
          '.tts-unit.pb-done{box-shadow:inset 0 -1.5px 0 color-mix(in srgb,' + t.pbMark + ' 72%,transparent)!important;border-radius:3px!important;}' +
          '.tts-unit.active,.tts-unit.read.active,.tts-unit.pb-done.active{background:' + t.activeMark + '!important;border-radius:5px!important;padding:1px 2px!important;box-shadow:0 0 0 1.5px color-mix(in srgb,' + t.activeLine + ' 60%,transparent)!important;}';
      } else if (ms === 'ink') {
        markCss =
          '.tts-unit.read{background:none!important;opacity:.62!important;}' +
          '.tts-unit.pb-done{box-shadow:none!important;border-bottom:1px dashed color-mix(in srgb,' + t.pbMark + ' 65%,transparent)!important;}' +
          '.tts-unit.active,.tts-unit.read.active,.tts-unit.pb-done.active{opacity:1!important;background:' + t.activeMark + '!important;border-radius:4px!important;border-bottom:none!important;box-shadow:inset 3px 0 0 ' + t.activeLine + '!important;padding-left:3px!important;}';
      } else if (ms === 'clean') {
        markCss =
          '.tts-unit.read:not(.active){background:none!important;}' +
          '.tts-unit.pb-done:not(.active){box-shadow:none!important;}' +
          '.tts-unit.active,.tts-unit.read.active,.tts-unit.pb-done.active{background:' + t.activeMark + '!important;border-radius:4px!important;box-shadow:inset 0 -2px 0 ' + t.activeLine + '!important;}';
      } else {
        markCss =
          '.tts-unit.active,.tts-unit.read.active{background:' + t.activeMark + '!important;border-radius:3px!important;box-shadow:0 0 0 1px ' + t.activeLine + '!important;}' +
          '.tts-unit.read{background:linear-gradient(transparent 46%,' + t.readMark + ' 62%)!important;border-radius:3px!important;-webkit-box-decoration-break:clone;box-decoration-break:clone;}' +
          '.tts-unit.pb-done{box-shadow:inset 0 -2px 0 ' + t.pbMark + '!important;border-radius:2px!important;}' +
          '.tts-unit.pb-done.active{background:' + t.activeMark + '!important;box-shadow:0 0 0 1px ' + t.activeLine + ',inset 0 -2px 0 ' + t.pbMark + '!important;}';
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
        markCss +
        'html[data-marks="off"] .tts-unit.read:not(.active){background:none!important;text-decoration:none!important;opacity:1!important;}' +
        'html[data-marks="off"] .tts-unit.pb-done:not(.active){box-shadow:none!important;border-bottom:none!important;}';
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
        sentences.forEach((sentence, si) => {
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
          this.units.push({ text: sentence, rawText: sentences.raw && sentences.raw[si],
            index: this.units.length, chapter: this.chapterIndex });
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
      applyStoredReadMarks(this.meta, doc, this.chapterIndex, (i, t) => this.globalToLocalIndex(i, t));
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
          applyStoredReadMarks(self.meta, d, self.chapterIndex, (i, t) => self.globalToLocalIndex(i, t));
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
            applyStoredReadMarks(self.meta, doc, self.chapterIndex, (i, t) => self.globalToLocalIndex(i, t));
            applyPrebuiltDone(doc);
            self._watchReadMarks(doc);
          } catch (e) { /* ignore */ }
          return;
        }
        setTimeout(tryApply, 100);
      };
      tryApply();
    }

    // 任意 href → spine 序号。目录 href 和 spine href 的 OPF 前缀常不同，
    // 精确匹配失败时按路径尾部双向比对（和 _chapterForHref 原来一套规则）。
    _spineIndexOfHref(href) {
      const base = normalizeEpubHref(href || '').split('#')[0];
      if (!base || !this._spineHrefs) return -1;
      let si = this._spineHrefs.indexOf(base);
      if (si < 0) si = this._spineHrefs.findIndex(h => h === base || h.endsWith('/' + base) || base.endsWith('/' + h));
      return si;
    }

    // 把任意 spine href 映射到所属目录章节号。目录项往往只指向一章的第一个
    // XHTML，章内后续页（例如「导论」的 story_2-14）在目录里没有入口：用精确
    // href 匹配会 found=-1，syncChapter 就不改章节号，而恢复位置过程中一次
    // 过渡态的 cover 渲染又把章节号写成 0，于是已读/预合成按 chapter=0 找不到
    // 记录——表现就是「章节第二页重开后已读黄标和绿线都没有」。
    // 用 spine 顺序归章：本章起点 ≤ 该页 < 下一章起点，章内任意页都能归到正确章。
    _chapterForHref(href) {
      if (!this._spineHrefs || !this._chapterSpine) return -1;
      const si = this._spineIndexOfHref(href);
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
      this._followDocTop = null; // 翻页/滚动切换后 iframe 布局坐标完全不同
      if (window.readerFollowReset) window.readerFollowReset(); // 重建 rendition 会换 host，清掉旧 padding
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
        const norm = u => (u.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
        const refIdx = (Number.isFinite(anchor.index) && anchor.index >= 0) ? anchor.index : 0;
        const pickClosest = pred => {
          let best = null, bestDist = Infinity;
          for (let i = 0; i < units.length; i++) {
            if (pred(units[i])) {
              const d = Math.abs(i - refIdx);
              if (d < bestDist) { best = units[i]; bestDist = d; }
            }
          }
          return best;
        };
        let target = pickClosest(u => norm(u) === anchor.text);
        if (!target && anchor.text) {
          const want = canonForMatch(anchor.text);
          target = pickClosest(u => canonForMatch(norm(u)) === want);
        }
        if (!target) {
          // 冷启动 display(cfi) 偶发落到书开头：此刻 DOM 里根本没有锚点句，
          // 若盲用 units[anchor.index] 会命中「当前页同号、内容完全不同」的句子
          // （实测把开头「各方赞誉」拉到目标 offset，进度被钉死章首）。
          // 只有 index 那句归一化后与锚点文本一致才允许兜底（纯简繁/空白差异）；
          // 否则返回 false，交给上层用保存的 scrollTop/ratio 顶住真实位置。
          if (anchor.index >= 0 && units[anchor.index]) {
            const byIdx = units[anchor.index];
            if (!anchor.text || canonForMatch(norm(byIdx)) === canonForMatch(anchor.text)) target = byIdx;
          }
        }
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
            // 跨端跟随（alignTop）只认句子锚点：对方的 scrollTop/ratio 是另一套
            // 宽度的像素，套过来必然第一行差好几行。找不到锚点宁可不动，
            // 也不要用错误像素把位置拉偏。
            if (!handled && location.alignTop) {
              stableSince = 0;
              lastTop = null;
              requestAnimationFrame(tick);
              return;
            }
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
        this._syncScrollIframeSize();
        // 见上：没重建也要把被 epub.js 重排冲掉的位置按锚点拉回来。
        if (scroll && anchor) this._restoreAnchor(anchor);
      }
    }

    // 滚动模式下拖动页边距或缩放窗口时，epub.js 给 .epub-view / iframe 写死的像素宽高不会立刻
    // 跟随净内容区变化，导致右侧切字或底部截断。实时同步宽度 100% 并按文档真实高度撑开 iframe。
    _syncScrollIframeSize() {
      if (this.destroyed || this.mode === 'page' || !this.container) return;
      const views = this.container.querySelectorAll('.epub-view');
      views.forEach(view => {
        view.style.width = '100%';
        const iframe = view.querySelector('iframe');
        if (!iframe) return;
        iframe.style.width = '100%';
        try {
          const doc = iframe.contentDocument;
          if (!doc || !doc.body) return;
          const h = Math.max(doc.body.scrollHeight || 0, doc.documentElement ? doc.documentElement.scrollHeight : 0);
          if (h > 40) {
            iframe.style.height = h + 'px';
            view.style.height = h + 'px';
          }
        } catch (e) { /* ignore */ }
      });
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
      this._followDocTop = null; // 换章后旧文档坐标失效
      window.__ttsFollowUntil = 0; // 换章要允许 epub.js 正常归零到新章开头
      if (window.readerFollowReset) window.readerFollowReset(); // 换章清掉上一章撑出的大框
      const href = this.chapters[this.chapterIndex].href;
      await this.safeDisplayHref(href);
      // 用户要求（所有格式）：点目录/切章从本章开头读，不按章记住位置。
      // epub.js display 新 spine 通常会回到章首，但滚动容器的 scrollTop 有时会残留，
      // 这里显式归零（restoreLocation 走 display(cfi) 不经此处，整本书续读位置不受影响）。
      if (this.mode === 'scroll') {
        const s = this._scrollState();
        if (s && s.el) this._setScrollProgrammatic(s.el, 0);
      }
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
    // 滚动模式「下一页」：一次走完整一屏，并按整屏边界对齐。
    // 旧实现用「一屏减 50px」+ Math.round，既留下 50px 重复行，又可能只挪半屏，
    // 用户描述为「没有走到下一整页」。返回 false 表示本章剩下的内容不足半屏，
    // 由上层直接跨到下一章（用户要求「只有一页就去下一章」）。
    scrollByPages(dir) {
      const s = this._scrollState();
      if (!s.el || s.max <= 2) return false;
      const client = Math.max(80, s.client || 400);
      // 上一页直接跳到前一页的最上沿；已经在这一屏的顶端才跨到相邻物理页/章。
      // 下一页不足半屏才跨章。EPUB 章首有固有 padding，top<=16 视为已在页顶。
      if (dir < 0 && s.top <= 16) return false;
      if (dir > 0 && s.max - s.top < client * 0.5) return false;
      const target = dir > 0
        ? Math.min(s.max, (Math.floor(s.top / client + 1e-6) + 1) * client)
        : Math.max(0, (Math.floor(s.top / client + 1e-6) - 1) * client);
      this._setScrollTop(s.el, target);
      return true;
    }
    // 跨到相邻物理页后 epub.js 默认停在页底或保留旧滚动位置，
    // 看着像「点上一页没回到开头」。两个方向都归到页顶：先整体归零，
    // 再按本页第一个文本单元校正，让第一个字真正贴在页顶（页内固有 padding
    // 不算“开头”）。双 rAF 补位防止 epub.js 的异步渲染把归零冲掉。
    scrollToSectionStart() {
      const align = () => {
        const s = this._scrollState();
        if (!s || !s.el) return;
        const doc = this.contentDocument();
        const units = doc && doc.body
          ? Array.prototype.slice.call(doc.querySelectorAll('.tts-unit')) : [];
        if (!units.length) {
          if (s.top > 1) this._setScrollProgrammatic(s.el, 0);
          return;
        }
        const first = units[0];
        const inIframe = s.el === doc.scrollingElement || s.el === doc.documentElement || s.el === doc.body;
        let unitTop;
        if (inIframe) {
          unitTop = first.getBoundingClientRect().top;
        } else {
          const frame = this.container && this.container.querySelector('iframe');
          if (!frame) {
            if (s.top > 1) this._setScrollProgrammatic(s.el, 0);
            return;
          }
          unitTop = frame.getBoundingClientRect().top - s.el.getBoundingClientRect().top +
            first.getBoundingClientRect().top;
        }
        // 幂等：已经对齐就不再写滚动，避免和用户紧接着的滚轮/滑动抢位置。
        const target = Math.max(0, Math.min(s.max, s.el.scrollTop + unitTop));
        if (Math.abs(target - s.el.scrollTop) > 1) this._setScrollProgrammatic(s.el, target);
      };
      align();
      requestAnimationFrame(() => requestAnimationFrame(align));
    }
    async nextPage() {
      if (this.mode !== 'page') { this.scrollByPages(1); return; }
      const before = this._physicalPageIndex();
      const beforeLoc = this.rendition && this.rendition.currentLocation && this.rendition.currentLocation();
      const beforeCfi = beforeLoc && beforeLoc.start && beforeLoc.start.cfi;
      try {
        await Promise.race([this.rendition.next(), new Promise(r => setTimeout(r, 1500))]);
      } catch (e) { /* ignore */ }
      const afterLoc = this.rendition && this.rendition.currentLocation && this.rendition.currentLocation();
      const afterCfi = afterLoc && afterLoc.start && afterLoc.start.cfi;
      // 某些 EPUB 的首节（如空 nav.xhtml / 封面）上 rendition.next() 会原地不动，兜底直接切到下一个 spine
      if (beforeCfi === afterCfi && this._spineHrefs && before + 1 < this._spineHrefs.length) {
        try { await this.safeDisplayHref(this._spineHrefs[before + 1]); } catch (e) { /* ignore */ }
      }
    }
    async prevPage() {
      if (this.mode !== 'page') { this.scrollByPages(-1); return; }
      const before = this._physicalPageIndex();
      const beforeLoc = this.rendition && this.rendition.currentLocation && this.rendition.currentLocation();
      const beforeCfi = beforeLoc && beforeLoc.start && beforeLoc.start.cfi;
      try {
        await Promise.race([this.rendition.prev(), new Promise(r => setTimeout(r, 1500))]);
      } catch (e) { /* ignore */ }
      const afterLoc = this.rendition && this.rendition.currentLocation && this.rendition.currentLocation();
      const afterCfi = afterLoc && afterLoc.start && afterLoc.start.cfi;
      if (beforeCfi === afterCfi && this._spineHrefs && before - 1 >= 0) {
        try { await this.safeDisplayHref(this._spineHrefs[before - 1]); } catch (e) { /* ignore */ }
      }
    }
    // 滚动模式跨物理 spine 页推进。目录章可能只指向一个极短标题页（例如「第一阶段」），
    // 正文在无目录项的后续 spine 文件里；按目录章跳会把正文整个跳过。这里按 rendition
    // 物理页推进，rendered 回调里的 syncChapter 会按真实 href 同步章节号：无目录项的
    // 正文页沿用上一章号，到下一个有目录项的标题页才更新，从而实现「本章内连续滚动」。
    async advanceSection(dir) {
      if (!this.rendition) return false;
      if (window.readerFollowReset) window.readerFollowReset();
      this._followDocTop = null;
      const beforeIdx = this._physicalPageIndex();
      try {
        const nav = dir > 0 ? this.rendition.next() : this.rendition.prev();
        // epub.js 的 next/prev 在个别 spine 文件（空白页/封面/空nav）上可能原地不动或不 resolve。
        await Promise.race([
          nav,
          new Promise(resolve => setTimeout(() => resolve(null), 2000))
        ]);
      } catch (e) { /* fallback below */ }
      // 若 rendition.next/prev 原地卡死未前进，直接按 spine 索引直达下一物理页
      const targetIdx = beforeIdx + (dir > 0 ? 1 : -1);
      if (this._physicalPageIndex() === beforeIdx && this._spineHrefs &&
          targetIdx >= 0 && targetIdx < this._spineHrefs.length) {
        try {
          await Promise.race([
            this.safeDisplayHref(this._spineHrefs[targetIdx]),
            new Promise(resolve => setTimeout(() => resolve(null), 2500))
          ]);
        } catch (e) { return false; }
      }
      try { this.syncChapter(); } catch (e) { /* ignore */ }
      return this._physicalPageIndex() !== beforeIdx;
    }
    // 滚动模式的「页」= 一个 XHTML spine 物理文件。按钮「下一页」一次跨一个 spine，
    // 所以总页数就是 spine 数、当前页就是当前 spine 序号：从头按到底的次数与总页数严格对应。
    // 一个章没有额外物理页时，该章只占一个 spine，自然退化成「几个章就是几页」。
    _physicalPageCount() {
      return Math.max(1, (this._spineHrefs && this._spineHrefs.length) ||
        ((this.book && this.book.spine && this.book.spine.spineItems) || []).length);
    }
    _physicalPageIndex() {
      // 刚翻页瞬间缓存的 currentHref 可能还是上一页，优先实时读 rendition。
      let href = '';
      if (this.rendition && this.rendition.currentLocation) {
        try {
          const loc = this.rendition.currentLocation();
          href = loc && loc.start && loc.start.href;
        } catch (e) { /* ignore */ }
      }
      if (!href) href = this.currentHref;
      let sp = this._spineIndexOfHref(href);
      if (sp < 0 && this._chapterSpine && this._chapterSpine.length) {
        const alt = this._chapterSpine[this.chapterIndex];
        if (typeof alt === 'number' && alt >= 0) sp = alt;
      }
      return Math.max(0, Math.min(this._physicalPageCount() - 1, sp < 0 ? 0 : sp));
    }
    getPageCount() { return this.mode === 'scroll' ? this._physicalPageCount() : this.pageCount; }
    getCurrentPage() {
      if (this.mode === 'scroll') return this._physicalPageIndex() + 1;
      return this.page + 1;
    }

    // 按 CFI 统计每个 spine 占的 location 数，换算成每一章的 [全局起始页, 页数]。
    // location CFI 形如 epubcfi(/6/N[...])，N = spine 序号*2 + 4。
    _computeChapterPages() {
      const raw = (this.book.locations && this.book.locations._locations) || [];
      const counts = Object.create(null);
      raw.forEach(c => {
        const m = String(c).match(/\/6\/(\d+)/);
        if (!m) return;
        const sp = Math.floor((parseInt(m[1], 10) - 4) / 2);
        if (sp >= 0) counts[sp] = (counts[sp] || 0) + 1;
      });
      // 先算出每个 spine 的全局起始 location（累计前面的页数）
      const spineStart = Object.create(null);
      let acc = 0;
      const maxSpine = ((this.book.spine && this.book.spine.spineItems.length) || 0);
      for (let s = 0; s < maxSpine; s++) {
        spineStart[s] = acc;
        acc += counts[s] || 0;
      }
      // 滚动模式也要用同一把尺子：保存每个 spine 的 location 起点和页数，
      // 不能把「像素屏数」加到 location 起点上（会越滚越靠后，跨章再倒退）。
      this._spineLocCounts = counts;
      this._spineLocStarts = spineStart;
      this._spineLocMax = maxSpine;
      // 章节 → spine → 页区间（一章可跨多个 spine）
      this._chapterPages = (this.chapters || []).map((ch, i) => {
        const sp = this._chapterSpine ? this._chapterSpine[i] : -1;
        const start = sp >= 0 ? (spineStart[sp] || 0) : 0;
        let pages = 0;
        // 本章覆盖从该 spine 到下一章 spine 之前的所有 spine
        let nextSp = maxSpine;
        for (let j = i + 1; j < (this.chapters || []).length; j++) {
          const ns = this._chapterSpine ? this._chapterSpine[j] : -1;
          if (ns > sp) { nextSp = ns; break; }
        }
        for (let s = sp; s < nextSp && s < maxSpine; s++) pages += counts[s] || 0;
        return { start: start, pages: Math.max(1, pages) };
      });
    }

    // 统一页码视图：滚动=全书口径，翻页=当前章口径。
    getPageView() {
      const globalCur = Math.max(1, this.getCurrentPage());
      const globalTotal = Math.max(1, this.getPageCount());
      if (this.mode === 'page' && this._chapterPages && this._chapterPages.length) {
        const cp = this._chapterPages[this.chapterIndex];
        if (cp) {
          const g = this.page; // 0-based 全局 location
          const inChapter = Math.max(1, Math.min(cp.pages, g - cp.start + 1));
          return { current: inChapter, total: cp.pages, scope: 'chapter' };
        }
      }
      return { current: globalCur, total: globalTotal, scope: 'book' };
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

    // 朗读到属于别的 spine 页的句子时，一步直达那一页（不再逐页翻 8 次造成手机乱飞）。
    // 返回 true 表示发生了物理页切换，false 表示已在当前页或无需切换。
    async ensureUnitVisible(unit, isStale) {
      if (!unit) return false;
      const idx = (unit.localIndex !== undefined ? unit.localIndex : unit.index);
      let want = unit.sectionHref ? normalizeEpubHref(unit.sectionHref).split('#')[0] : '';
      // 若调用方未传 sectionHref（如跳到最后已读），从 _chapterUnits 反查最接近 idx 的同文句所在页
      if (!want && this._chapterUnits && this._chapterUnits.length) {
        const cu = this._chapterUnits;
        const target = canonFind(unit.text);
        if (cu[idx] && cu[idx].sectionHref && (!target || canonFind(cu[idx].text) === target)) {
          want = normalizeEpubHref(cu[idx].sectionHref).split('#')[0];
        } else if (target) {
          let bestHref = '', bestDist = Infinity;
          for (let i = 0; i < cu.length; i++) {
            if (cu[i] && cu[i].sectionHref && canonFind(cu[i].text) === target) {
              const d = Math.abs(i - (Number.isFinite(idx) ? idx : 0));
              if (d < bestDist) { bestDist = d; bestHref = cu[i].sectionHref; }
            }
          }
          if (bestHref) want = normalizeEpubHref(bestHref).split('#')[0];
        }
      }
      const doc = this.contentDocument();
      const loc = this.rendition && this.rendition.currentLocation();
      const cur = normalizeEpubHref((loc && loc.start && loc.start.href) || '').split('#')[0];
      const ci = this._spineIndexOfHref ? this._spineIndexOfHref(cur) : (this._spineHrefs ? this._spineHrefs.indexOf(cur) : -1);
      const wi = want ? (this._spineIndexOfHref ? this._spineIndexOfHref(want) : (this._spineHrefs ? this._spineHrefs.indexOf(want) : -1)) : -1;
      // 已经在目标物理页且能找到句子，无需切换
      const localCheck = this.globalToLocalIndex ? this.globalToLocalIndex(idx, unit.text) : idx;
      if ((wi < 0 || wi === ci) && doc && localCheck >= 0 && findUnitByText(doc, localCheck, unit.text)) return false;
      if (wi < 0 || !this._spineHrefs || !this._spineHrefs[wi]) return false;
      if (isStale && isStale()) return false;
      // 一步直达目标 spine 页，并清掉旧页的大框与锚点循环
      if (window.readerFollowReset) window.readerFollowReset();
      this._followDocTop = null;
      this._resizeLoopOn = false;
      if (this._anchorGen) this._anchorGen++;
      this._anchorUntil = 0;
      window.__ttsFollowUntil = 0;
      const targetHref = this._spineHrefs[wi];
      try {
        await Promise.race([
          this.safeDisplayHref(targetHref),
          new Promise(resolve => setTimeout(resolve, 2500))
        ]);
      } catch (e) { return false; }
      if (isStale && isStale()) return false;
      try { this.syncChapter(); } catch (e) { /* ignore */ }
      try { this.prepareContent(); } catch (e) { /* ignore */ }
      // 等待 iframe 文档就绪（最多 5 帧）
      for (let i = 0; i < 5; i++) {
        if (isStale && isStale()) return false;
        const d2 = this.contentDocument();
        const l2 = this.globalToLocalIndex ? this.globalToLocalIndex(idx, unit.text) : idx;
        if (d2 && l2 >= 0 && findUnitByText(d2, l2, unit.text)) break;
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      return true;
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
      // 定位只认「位置」，不靠文本反查：两句一模一样时，按文本找会把第二页那句
      // 认成第一页那句（点它却从前面那句读起）。朗读队列本就是按正文 DOM 顺序搭的，
      // 当前页只是它的一段，因此用「当前页 data-tts 的序号 + 本页在整章的起点」定位即可。
      // base 拿不到（翻页瞬间 href 没刷新）时，才退回连续文本序列对齐，绝不全局按单句文本找。
      if (base >= 0) {
        return Math.max(0, Math.min(base + localIndex, units.length - 1));
      }
      // href 没拿到：用当前页 DOM 的整段句子序列去队列里找唯一对齐位置。
      // 是「整段顺序」而非「单句文本」，重复句也能分清哪一页。
      try {
        const doc = this.contentDocument();
        if (doc && doc.body) {
          const domTexts = Array.prototype.slice.call(doc.querySelectorAll('.tts-unit[data-tts]'))
            .map(e => canon(e.textContent)).filter(Boolean);
          if (domTexts.length) {
            let found = -1;
            for (let s = 0; s + domTexts.length <= units.length; s++) {
              let ok = true;
              for (let k = 0; k < domTexts.length; k++) {
                if (canon(units[s + k].text) !== domTexts[k]) { ok = false; break; }
              }
              if (ok) { found = s; break; }
            }
            if (found >= 0) return Math.max(0, Math.min(found + localIndex, units.length - 1));
          }
        }
      } catch (e) { /* ignore */ }
      // 最后才用页内序号兜底；比按文本全局找更可预测（宁可差在同页，也不跳到别的页）。
      return Math.max(0, Math.min(localIndex, units.length - 1));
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
      // 必须先将整章序号换算成当前 spine 页内序号，否则多 spine 章里重复句会闪到后面同文句！
      const local = this.globalToLocalIndex ? this.globalToLocalIndex(index, text) : index;
      if (typeof local === 'number' && local < 0) return;
      const el = findUnitByText(doc, local, text);
      if (!el) return;
      el.classList.add('active');
      activeSpeechText = text || el.textContent || '';
      activeSpeechIndex = Number(el.dataset.tts);
      this._crossPages = null;
      this._epubBasePage = null;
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
          const marks = measureSentencePages(el, doc.body, pageW);
          // 关键：measureSentencePages 的页号基准是「逐字符 rect 减 padding」，和上面
          // highlight 用的「offsetLeft / 页宽」差一页（实测大量句子 prog 页 = hi 页 -1）。
          // progressPage 若直接用 marks 的绝对页号，会把刚 highlight 定位好的画面拉回
          // 上一页，下一句又拉回来 —— 朗读照常走、画面却来回乱翻。把分界页统一平移到
          // highlight 认定的 targetPage 基准：本句起读页 = targetPage，跨页分界按相对
          // 偏移叠加，两套算法从此说的是同一页。
          this._epubBasePage = targetPage;
          if (marks && marks.length) {
            const first = marks[0].page;
            this._crossPages = marks.map(m => ({ page: targetPage + (m.page - first), fromRatio: m.fromRatio }));
          } else {
            this._crossPages = null;
          }
        }
      } else {
        // 朗读定位要一步到位，绝不能用 el.scrollIntoView：
        // 句子在 iframe 内，iframe 自身文档、外层 .epub-container、甚至整页都可能是
        // 可滚动祖先，scrollIntoView 会连带滚多层，看着像来回跳。
        // 这里只滚真正承载滚动的那一个容器。句子已在视口内时按相邻两句的位移相对滚，
        // 保留用户手动调出来的屏幕位置；不在视口内才带回上方约 1/4 的起读位置。
        // 终止可能残留的恢复/重排锚点循环，防止与朗读跟句互抢 scrollTop
        this._resizeLoopOn = false;
        if (this._anchorGen) this._anchorGen++;
        this._anchorUntil = 0;
        const s = this._scrollState();
        if (s && s.el && s.max > 2) {
          const frames = this.container ? Array.from(this.container.querySelectorAll('iframe')) : [];
          const frame = frames.find(f => { try { return f.contentDocument === doc; } catch (e) { return false; } }) || frames[0] || null;
          const fd = frame ? frame.contentDocument : null;
          const de = fd && (fd.scrollingElement || fd.documentElement);
          const elRect = el.getBoundingClientRect();
          let rel, scale = 1; // 句子当前在滚动容器视口里的纵向位置
          if (de && s.el === de) {
            rel = elRect.top; // iframe 文档自己滚：rect 已是它的视口坐标
          } else {
            const hostRect = s.el.getBoundingClientRect();
            const frameRect = frame ? frame.getBoundingClientRect() : hostRect;
            scale = (de && frameRect.height) ? frameRect.height / (de.clientHeight || 1) : 1;
            rel = frameRect.top + elRect.top * scale - hostRect.top;
          }
          // iframe 换了（跨 spine 页 / 简繁重建）时旧文档坐标失效，必须回固定位置重来
          if (this._followDoc !== doc) { this._followDocTop = null; this._followDoc = doc; }
          const rebase = !!window.__readerTtsRebase;
          window.__readerTtsRebase = false;
          const next = followSentenceScroll({
            s, rel, elHeight: elRect.height * scale,
            lift: window.__readerFollowLift || 0, head: window.__readerFollowHead || 0,
            prevTop: this._followDocTop, prevRel: this._followRel, prevChapter: this._followChapter,
            chapter: this.chapterIndex, instant, rebase,
            setTop: t => {
              // 跟句滚动前开启保护窗 + 程序化滚动标记，避免触发 readerOnScroll 反写进度
              window.__ttsFollowUntil = Date.now() + 2500;
              this._settingScroll = true;
              clearTimeout(this._followScrollTimer);
              this._setScrollTop(s.el, t);
              this._followScrollTimer = setTimeout(() => { this._settingScroll = false; }, 120);
            },
            setLift: v => window.readerFollowLift(v),
            setHead: v => window.readerFollowHead(v)
          });
          this._followDocTop = next.anchored ? next.docTop : null;
          this._followRel = next.rel;
          this._followChapter = next.chapter;
        }
        // s.max <= 2 时说明短页无需滚动，绝不调用 el.scrollIntoView 以免触发多层祖先容器乱跳。
      }
    }

    // 朗读队列用「整章序号」(0..N)，正文 DOM 的 data-tts 是「当前 spine 页内序号」。
    // 一章跨多个 XHTML 时两者差一个 base（如当前页首句其实是整章第 955 句）。
    // 标黄必须先把整章序号换算成页内序号，否则 findUnitByText 会把黄标贴到当前页
    // 同号的另一句上（用户看到「没读的地方冒黄标、读过的反而没标」）。
    markRead(index, text) {
      const doc = this.contentDocument();
      const local = this.globalToLocalIndex ? this.globalToLocalIndex(index, text) : index;
      markUnitRead(doc, local, text);
    }

    // 整章序号 → 当前页 data-tts 序号：用当前页 DOM 首句文本在整章队列里定位 base。
    // 文本对不上（当前页还没渲染/简繁差异）时返回原值，交给 findUnitByText 的文本匹配兜底。
    // 性能：applyStoredReadMarks 会对「每一条已读记录」调用本方法，一章几百句时
    // 若每次都线性扫整章 units 找文本(base 又扫一遍)，就是 几百×几千 次 canon 比较，
    // 切章/切面板/后台同步重绘黄标时表现为明显卡顿。按 units 数组引用缓存 canon→序号
    // 映射、按当前 iframe 文档缓存 base：units/doc 不变时两条换算都降为 O(1)。
    globalToLocalIndex(globalIndex, text) {
      if (!Number.isFinite(globalIndex)) return globalIndex;
      const doc = this.contentDocument();
      if (!doc) return globalIndex;
      const units = (this._chapterUnits && this._chapterUnits.length) ? this._chapterUnits : (this.units || []);
      if (!units.length) return globalIndex;
      // 按文本记录整章内「全部」出现位置（数组），重复句按离 globalIndex 最近选取，绝不永远跳首个！
      if (!this._gilCache || this._gilCache.units !== units) {
        const byText = new Map();
        for (let i = 0; i < units.length; i++) {
          const k = canonFind(units[i].text);
          if (!k) continue;
          if (!byText.has(k)) byText.set(k, []);
          byText.get(k).push(i);
        }
        this._gilCache = { units, doc: null, base: -1, pageLen: 0, byText };
      }
      const cache = this._gilCache;
      if (cache.doc !== doc) {
        let base = -1, pageLen = 0;
        // 优先用当前 spine href 在 _chapterUnits 里精确找本页起始 base 与长度
        const loc = this.rendition && this.rendition.currentLocation && this.rendition.currentLocation();
        const curHref = normalizeEpubHref((loc && loc.start && loc.start.href) || this.currentHref || '').split('#')[0];
        const hrefMatch = (a, b) => !!a && !!b && (a === b || a.endsWith('/' + b) || b.endsWith('/' + a));
        if (curHref) {
          for (let i = 0; i < units.length; i++) {
            const uh = normalizeEpubHref((units[i] && units[i].sectionHref) || '').split('#')[0];
            if (hrefMatch(uh, curHref)) {
              if (base < 0) base = i;
              pageLen++;
            } else if (base >= 0) {
              break;
            }
          }
        }
        if (base < 0) {
          const first = doc.querySelector('.tts-unit[data-tts="0"]');
          const t = first ? canonFind(first.textContent) : '';
          const arr = t && cache.byText.get(t);
          base = (arr && arr.length) ? arr[0] : -1;
          pageLen = doc.querySelectorAll('.tts-unit[data-tts]').length;
        }
        cache.base = base;
        cache.pageLen = pageLen;
        cache.doc = doc;
      }
      if (cache.base < 0) return globalIndex;
      const target = canonFind(text);
      let gIdx = globalIndex;
      if (units[globalIndex] && (!target || canonFind(units[globalIndex].text) === target)) {
        gIdx = globalIndex;
      } else if (target && cache.byText.has(target)) {
        const hits = cache.byText.get(target);
        let best = hits[0], bestDist = Infinity;
        for (let k = 0; k < hits.length; k++) {
          const d = Math.abs(hits[k] - globalIndex);
          if (d < bestDist) { bestDist = d; best = hits[k]; }
        }
        gIdx = best;
      }
      const local = gIdx - cache.base;
      // 不在当前 spine 页范围内时明确返回 -1（绝不夹成 0，避免误标/误高亮当前页的重复句）
      if (local < 0 || (cache.pageLen > 0 && local >= cache.pageLen)) return -1;
      return local;
    }

    // 当前页 data-tts=0 那句对应整章队列里的序号（base）。
    _currentPageBase() {
      const doc = this.contentDocument();
      if (!doc) return -1;
      const first = doc.querySelector('.tts-unit[data-tts="0"]');
      if (!first) return -1;
      const canon = s => canonForMatch(String(s == null ? '' : s).replace(/\s+/g, ' ').trim());
      const t = canon(first.textContent);
      if (!t) return -1;
      const units = (this._chapterUnits && this._chapterUnits.length) ? this._chapterUnits : (this.units || []);
      for (let i = 0; i < units.length; i++) {
        if (canon(units[i].text) === t) return i;
      }
      return -1;
    }

    // EPUB 的「页」是 .epub-container 的横向 scrollLeft（一页宽 = clientWidth），
    // 与 TXT 的 locations 全局页码体系不同，所以不走 pageForRatio/goToPage，
    // 由 app.js 的 onProgress 优先调用本方法：按朗读进度把 host 滚到句子跨到的页。
    progressPage(ratio) {
      if (this.mode !== 'page' || !this._crossPages || !this._epubHost || !this._epubPageW) return;
      const marks = this._crossPages;
      // 基准页以 highlight 定位为准，分界页只会 >= 基准；绝不往回翻，
      // 否则播放进度会把 highlight 刚定位好的画面拉回上一页，来回乱跳。
      const base = (this._epubBasePage != null ? this._epubBasePage : marks[0].page);
      let target = base;
      for (const m of marks) if (ratio >= m.fromRatio && m.page > target) target = m.page;
      if (target < base) target = base;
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
    refreshReadMarks() { applyStoredReadMarks(this.meta, this.contentDocument(), this.chapterIndex, (i, t) => this.globalToLocalIndex(i, t)); }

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
        applyStoredReadMarks(this.meta, doc, this.chapterIndex, (i, t) => this.globalToLocalIndex(i, t));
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
      if (window.readerFollowReset) window.readerFollowReset();
      this._followDocTop = null;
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
        const sentences = splitSentences(text);
        this.units = sentences.map((sentence, index) => ({
          text: sentence, rawText: sentences.raw && sentences.raw[index],
          index, chapter: number - 1, page: number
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
      const vp = this.viewport;
      if (vp && vp.scrollTop > 20) {
        const client = Math.max(80, vp.clientHeight || 400);
        const target = Math.max(0, (Math.floor(vp.scrollTop / client + 1e-6) - 1) * client);
        vp.scrollTo({ top: target, behavior: 'smooth' });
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
    // PDF 没有「章」概念（每页即一章），两种模式都显示当前页/全书页数。
    getPageView() {
      return { current: Math.max(1, this.getCurrentPage()), total: Math.max(1, this.pageCount), scope: 'book' };
    }

    async ensureAllUnits() {
      if (this.allUnits) return this.allUnits;
      const result = [];
      for (let n = 1; n <= this.pageCount; n++) {
        const page = await this.pdf.getPage(n);
        const content = await page.getTextContent();
        const text = pdfTextInReadingOrder(content);
        const start = result.length;
        const sentences = splitSentences(text);
        sentences.forEach((sentence, si) => {
          result.push({ text: sentence, rawText: sentences.raw && sentences.raw[si],
            index: result.length, chapter: n - 1, page: n });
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
        if (holder) holder.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
      // PDF 没有统一的 highlight 清蓝入口：读完的句子不再自己清 active，
      // 这里换句时统一清掉旧蓝，避免整章句子越读越蓝。
      clearHighlights(this.container);
      // PDF 的文字层按当前朗读文本定位，避免索引错位划到上一句
      const el = findUnitByText(this.container, index, text);
      if (el) { el.classList.add('active'); activeSpeechText = text || el.textContent || ''; }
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

    // MOBI 的封面页/章内多页口径还没定，先保持原来的「一章一页」，
    // 不能让 TXT 的字数虚拟分页顺带改到 MOBI。
    _useVirtualPages() { return false; }
    _scrollPageCount() { return Math.max(1, (this.chapters || []).length); }
    _scrollCurrentPage() { return Math.max(1, Math.min(this._scrollPageCount(), this.chapterIndex + 1)); }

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
        sentences.forEach((sentence, si) => {
          const span = document.createElement('span');
          span.className = 'tts-unit';
          span.setAttribute('data-tts', String(this.units.length));
          span.textContent = sentence;
          this.units.push({ text: sentence, rawText: sentences.raw && sentences.raw[si],
            index: this.units.length, chapter: this.chapterIndex });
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
    setPrebuiltDone, reapplyPrebuiltDone, applyPrebuiltDone, hasPrebuiltText, liftDarkText, measureSentencePages,
    followSentenceScroll, // 诊断钩子：朗读跟句定位的唯一入口，测试可直接喂状态验证落点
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
