/* 通用书名探测：只读文件自带信息 + 保守的文件名清洗，不使用 LLM。
   优先级：内嵌元数据 > TXT 首行 > 清洗后的文件名 > 原文件名。
   后续要接 LLM 时，只在 detect() 返回 filename 兜底后追加一层即可。 */
window.BookTitle = (function () {
  const SITE_RE = /(?:www\.)?[\w-]+\.(?:com|cn|net|org|info|cc|me|tv|top|xyz|club)/i;
  const NOISE_WORDS = '下载|最新|网址|论坛|电子书|小说|整理|制作|上传|资源|完结|全本|精校|校对|修订|全集|终版|免费|阅读|txt|epub|pdf|mobi|azw3|md|html|htm|docx';
  const BAD_TITLES = /^(?:untitled|untitled\s*document|无标题|未命名|书名|book|document|新建文档|新建文本文档|读书|正文|正文\.txt|封面|版权|目录|简介|内容简介|序言|前言|楔子|序章|第一章|第一章.*)$/i;

  function decodeEntities(s) {
    const box = document.createElement('div');
    box.innerHTML = String(s || '').replace(/<[^>]*>/g, '');
    return (box.textContent || '').trim();
  }

  function cleanName(name) {
    let s = String(name || '').replace(/\.[a-z0-9]{1,5}$/i, '').trim();
    // 书名号包起来的直接取里面
    const quoted = /^[《【\[]\s*(.+?)\s*[》】\]]$/.exec(s);
    if (quoted) s = quoted[1].trim();
    // 站点前缀 / 后缀：[www.xxx.com]书名、书名 - www.xxx.com
    s = s.replace(new RegExp('^[\\[【(（]?\\s*' + SITE_RE.source + '\\s*[\\]】)）]?\\s*[-—_·:：]?\\s*', 'i'), '');
    s = s.replace(new RegExp('\\s*[-—_·:：]\\s*' + SITE_RE.source + '\\s*$', 'i'), '');
    // 括号里的站点/广告尾巴
    s = s.replace(new RegExp('[[\\[【(（][^\\]】)）]{0,40}?(?:' + NOISE_WORDS + ')[^\\]】)）]{0,40}[\\]】)）]', 'gi'), '');
    // 干净的状态标记
    s = s.replace(/[（(](?:全本|完结|精校|校对|修订|全集|终版)[）)]/gi, '');
    // 尾巴上挂着的「- 下载 / - 完结 / - txt」这类单词
    s = s.replace(new RegExp('[\\s\\-—_·:：]+(?:' + NOISE_WORDS + ')+\\s*$', 'i'), '');
    s = s.replace(/^\s*《\s*(.+?)\s*》\s*$/, '$1');
    s = s.replace(/^\s*[\-—_·.\s]+|[\-—_·.\s]+$/g, '');
    return s.trim();
  }

  function valid(s) {
    if (!s) return false;
    s = String(s).trim();
    if (s.length < 2 || s.length > 60) return false;
    if (SITE_RE.test(s)) return false;
    if (BAD_TITLES.test(s)) return false;
    // 纯数字、纯标点、或只有一两个拉丁字母都不像书名
    if (/^[\d\s\-—_·.,:;!?！，。；：？、]+$/.test(s)) return false;
    if (/^[a-z]{1,2}$/i.test(s)) return false;
    // 句子结尾不可能是书名
    if (/[。！？；，,.!?;:：]$/.test(s)) return false;
    return true;
  }

  const normForMatch = s => String(s || '').toLowerCase().replace(/[\s\u3000\-—_·:：.,，。!！?？;；()（）\[\]【】《》]/g, '');

  // 文件名里原样出现、或字符集高度重合的候选更可信；只在明显高于其他候选时才改写优先级。
  function filenameMatchScore(candidate, rawName) {
    const c = normForMatch(candidate), f = normForMatch(rawName);
    if (!c || !f) return 0;
    if (f.includes(c)) return 2;
    const chars = [...new Set(c)];
    if (chars.length >= 2) {
      const hit = chars.filter(ch => f.includes(ch)).length / chars.length;
      if (hit >= 0.8) return 1;
    }
    return 0;
  }

  // Anna's Archive 等站点常见「书名 -- 作者 -- 年份 -- 出版社 -- 哈希 -- 站点」。
  // 只有整名清洗后仍不像书名时才取首段，避免误伤标题里本来就带 - 的书。
  function fromFilename(rawName) {
    const base = String(rawName || '').replace(/\.[a-z0-9]{1,5}$/i, '');
    const direct = cleanName(base);
    if (valid(direct)) return direct;
    const parts = base.split(/\s+[-—]{1,2}\s+/).map(cleanName).filter(Boolean);
    if (parts.length >= 2) {
      const first = parts[0];
      const rest = parts.slice(1).join(' ');
      if (valid(first) && first.length <= 40 && normForMatch(base).startsWith(normForMatch(first)) &&
          (parts.length >= 3 || /\d{4}|[0-9a-f]{8,}|www\.|archive|download|出版社|著|译/i.test(rest))) {
        return first;
      }
    }
    return direct;
  }

  // ---- EPUB：从 OPF 的 dc:title 直接读，不用 epub.js 整本解析 ----
  async function fromEpub(buffer) {
    if (!window.JSZip) return '';
    try {
      const zip = await JSZip.loadAsync(buffer);
      let opfPath = '';
      const container = zip.file('META-INF/container.xml');
      if (container) {
        const xml = await container.async('string');
        const m = /<rootfile[^>]*full-path=["']([^"']+)["']/i.exec(xml);
        if (m) opfPath = m[1];
      }
      if (!opfPath) {
        const found = Object.keys(zip.files).find(k => /\.opf$/i.test(k));
        if (found) opfPath = found;
      }
      if (!opfPath) return '';
      const opf = zip.file(opfPath);
      if (!opf) return '';
      const xml = await opf.async('string');
      const all = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/gi;
      let m;
      while ((m = all.exec(xml))) {
        const t = decodeEntities(m[1]);
        if (valid(t)) return t;
      }
    } catch (e) { /* 解析失败走下一层 */ }
    return '';
  }

  // ---- PDF：pdf.js 自带的文档信息 Title ----
  async function fromPdf(buffer) {
    if (!window.pdfjsLib) return '';
    let doc = null;
    const data = new Uint8Array(buffer.slice(0));
    try {
      doc = await window.pdfjsLib.getDocument({ data }).promise;
    } catch (e) {
      const old = window.pdfjsLib.GlobalWorkerOptions.workerSrc;
      try {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = '';
        doc = await window.pdfjsLib.getDocument({ data: new Uint8Array(buffer.slice(0)) }).promise;
      } catch (e2) { return ''; }
      finally { window.pdfjsLib.GlobalWorkerOptions.workerSrc = old; }
    }
    try {
      const info = await doc.getMetadata();
      const t = info && info.info && info.info.Title;
      return valid(t) ? cleanName(t) : '';
    } catch (e) { return ''; }
    finally { try { if (doc && doc.destroy) doc.destroy(); } catch (e) {} }
  }

  // ---- MOBI/AZW3：直接从 EXTH 记录读 title，不跑 mobi-parser，省资源 ----
  function fromMobi(buffer, rawName) {
    try {
      const dv = new DataView(buffer);
      if (dv.byteLength < 100) return '';
      const records = dv.getUint16(76, false);
      // PDB 记录表里第 0 条的真实偏移不一定紧接表尾，优先按它读，读不到再退回推导值。
      const listed = dv.getUint32(78, false);
      const fallback = 78 + records * 8;
      const rec0 = (listed >= 78 && listed + 24 <= dv.byteLength) ? listed : fallback;
      if (rec0 + 24 > dv.byteLength) return '';
      if (dv.getUint32(rec0 + 16, false) !== 0x4d4f4249) return ''; // MOBI
      const headerLen = dv.getUint32(rec0 + 20, false);
      const exth = rec0 + 16 + headerLen;
      if (exth + 12 > dv.byteLength || dv.getUint32(exth, false) !== 0x45585448) return ''; // EXTH
      const exthLen = dv.getUint32(exth + 4, false);
      const count = dv.getUint32(exth + 8, false);
      const end = Math.min(dv.byteLength, exth + exthLen);
      let p = exth + 12;
      let best = '', bestRank = -1;
      for (let i = 0; i < count && p + 8 <= end; i++) {
        const type = dv.getUint32(p, false);
        const len = dv.getUint32(p + 4, false);
        if (len < 8) break;
        if (type === 105 || type === 503) {
          const bytes = new Uint8Array(buffer, p + 8, Math.max(0, Math.min(end, p + len) - (p + 8)));
          const s = new TextDecoder('utf-8').decode(bytes).replace(/\0+$/, '').trim();
          if (valid(s)) {
            const title = cleanName(s);
            if (valid(title)) {
              // 503 通常是真书名、105 可能是丛编名；只有文件名原样命中时才反转这个优先级。
              const rank = (filenameMatchScore(title, rawName) === 2 ? 10 : 0) + (type === 503 ? 1 : 0);
              if (rank > bestRank) { best = title; bestRank = rank; }
            }
          }
        }
        p += len;
      }
      return best;
    } catch (e) { return ''; }
  }

  // ---- TXT：只解前 64KB，取第一个像标题的非空行 ----
  function fromTxt(buffer) {
    try {
      if (!window.ReadAdapters || !ReadAdapters.decodeText) return '';
      const head = buffer.slice(0, Math.min(buffer.byteLength, 65536));
      const text = ReadAdapters.decodeText(head);
      const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 20);
      const badLine = /^(?:第[一二三四五六七八九十百千零\d]+[章节回卷部篇集]|chapter\s*\d+|序章|楔子|前言|序言|目录|简介|内容简介|作者|正文|正文txt)/i;
      for (const raw of lines) {
        const s = cleanName(raw);
        if (!valid(s) || badLine.test(s)) continue;
        if (s.length > 40) continue;
        if (/[的了吗呢吧啊，。！？；：]/.test(s) && /[，。！？；：]$/.test(raw)) continue;
        return s;
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  async function detect(book) {
    const type = String((book && book.type) || '').toLowerCase();
    const rawName = String((book && book.name) || '');
    const data = book && book.data;
    let name = '';
    let source = '';
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      const buffer = ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;
      if (type === 'epub') { name = await fromEpub(buffer); source = name ? 'epub 元数据' : ''; }
      if (!name && type === 'pdf') { name = await fromPdf(buffer); source = name ? 'PDF 元数据' : ''; }
      if (!name && (type === 'mobi' || type === 'azw3')) { name = fromMobi(buffer, rawName); source = name ? 'MOBI 元数据' : ''; }
      if (!name && type === 'md' && window.ReadAdapters && ReadAdapters.decodeText) {
        try {
          const text = ReadAdapters.decodeText(buffer.slice(0, Math.min(buffer.byteLength, 8192)));
          const m = text.match(/^\s*#\s+(.+?)\s*#*$/m);
          if (m && valid(m[1].trim())) { name = m[1].trim(); source = 'Markdown 标题'; }
        } catch (e) { /* ignore */ }
      }
      if (!name && (type === 'html' || type === 'htm') && window.ReadAdapters && ReadAdapters.decodeText) {
        try {
          const text = ReadAdapters.decodeText(buffer.slice(0, Math.min(buffer.byteLength, 16384)));
          const m = text.match(/<title[^>]*>([^<]+)<\/title>/i);
          if (m && valid(m[1].trim())) { name = m[1].trim(); source = 'HTML 标题'; }
        } catch (e) { /* ignore */ }
      }
      if (!name && type === 'docx' && window.JSZip) {
        try {
          const zip = await window.JSZip.loadAsync(buffer);
          const core = zip.file('docProps/core.xml');
          if (core) {
            const xml = await core.async('text');
            const m = xml.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/i);
            if (m && valid(m[1].trim())) { name = m[1].trim(); source = 'Word 属性'; }
          }
        } catch (e) { /* ignore */ }
      }
      if (!name && type === 'txt') { name = fromTxt(buffer); source = name ? '正文首行' : ''; }
    }
    if (!name) {
      name = fromFilename(rawName);
      source = name && name !== rawName.replace(/\.[a-z0-9]{1,5}$/i, '') ? '文件名清洗' : '原文件名';
    }
    if (!valid(name)) name = rawName.replace(/\.[a-z0-9]{1,5}$/i, '').trim() || rawName;
    return { name, source };
  }

  return { detect, cleanName, valid };
})();
