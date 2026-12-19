/* 整本书预合成：在电脑端（8766）把全书句子批量合成为 MP3，
   桌面与安卓端按句子文本匹配本地音频，未命中才走实时合成。 */
window.Prebuilt = (function () {
  function apiBase() {
    const s = window.Settings ? window.Settings.get() : {};
    const url = (s.localAiUrl || 'http://127.0.0.1:8766');
    return String(url).replace(/\/$/, '');
  }
  // 电脑端（Windows WebView2）预合成文件的读取走 exe 自带的 8765 服务：
  // 它永远在、零依赖，只做本地文件传输。8766 只在「下达合成任务」时才需要，
  // 起不起、模型加载快不快都不影响预合成音频的朗读与显示。
  // 手机端仍走 8766 远程读电脑文件（手机连不到电脑的 8765 静态服务）。
  function isDesktopShell() {
    if (window.AndroidTTS) return false;
    return window.__READER_PLATFORM__ === 'win' || !!(window.chrome && window.chrome.webview);
  }
  function fileBase() { return isDesktopShell() ? (window.__prebuiltFileBase || 'http://127.0.0.1:8765') : apiBase(); }

  // 带超时的本地服务请求：手机进朗读面板时会并发查 8766，电脑没开机/不同网段时
  // fetch 没有超时会干等系统级 TCP 超时（实测数秒），表现就是「点进朗读卡一下」。
  // 这里统一 1.5 秒超时，失败快速返回空，让已下载缓存/实时合成照常工作。
  function apiFetch(url, options, timeoutMs) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), Number(timeoutMs) || 1500) : null;
    let p;
    try {
      p = fetch(url, controller ? Object.assign({}, options || {}, { signal: controller.signal }) : (options || {}));
    } catch (e) {
      if (timer) clearTimeout(timer);
      return Promise.reject(e);
    }
    return p.finally(() => { if (timer) clearTimeout(timer); });
  }

  // 状态栏专用的轻量清单：服务端只读 manifest + getsize，几 KB 秒回。
  // 完整 /prebuilt/list 要逐句嗅探 3.9 万个音频的格式（实测 7 秒），
  // 手机端 1.5 秒超时必然拉不到，所以状态显示绝不能依赖它。
  // 桌面端仍走 8765 的清单文件（零依赖 8766，语音服务没起也能显示状态）。
  let summaryInflight = null, summaryAt = 0, summaryCache = null;
  async function summary(bookId) {
    const key = apiBase() + '|' + String(bookId || '');
    const now = Date.now();
    if (summaryCache && summaryCache.key === key && now - summaryAt < 2000) return summaryCache.books;
    if (summaryInflight && summaryInflight.key === key) return summaryInflight.p;
    const p = (async () => {
      try {
        const r = await apiFetch(apiBase() + '/prebuilt/summary?bookId=' +
          encodeURIComponent(bookId || ''), null, 4000);
        if (!r.ok) return null;
        const d = await r.json();
        return (d && d.books) || [];
      } catch (e) { return null; }
    })();
    summaryInflight = { key, p };
    try {
      const books = await p;
      if (books) { summaryCache = { key, books }; summaryAt = Date.now(); }
      return books;
    } finally { if (summaryInflight && summaryInflight.key === key) summaryInflight = null; }
  }

  // 状态栏统一入口：桌面端从 8765 清单文件聚合（语音服务没起也能看状态），
  // 手机端才走 8766 轻量接口。两端都返回 {bookId,voice,total,done,...} 数组。
  async function statusBooks(bookId) {
    if (!isDesktopShell()) {
      const books = await summary(bookId);
      return books || [];
    }
    const all = await loadDesktopManifests();
    if (!all) return [];
    const mine = bookId ? all.filter(x => String(x.manifest.bookId || '') === String(bookId)) : all;
    return mine.map(x => {
      const m = x.manifest;
      const entries = m.entries || {};
      let bytes = 0;
      Object.keys(entries).forEach(h => { bytes += Number(entries[h].size || 0); });
      return {
        bookId: m.bookId, bookName: m.bookName, voice: m.voice,
        total: Number(m.total || 0), done: Object.keys(entries).length,
        createdAt: Number(m.createdAt || 0), updatedAt: Number(m.updatedAt || 0),
        bytes: bytes, entryCount: Object.keys(entries).length,
        missing: Math.max(0, Number(m.total || 0) - Object.keys(entries).length)
      };
    });
  }

  // 电脑端从 exe 自带 8765 读取全部预合成清单原文，一次拉取、短 TTL 缓存。
  // C++ 只做文件传输（不解析 JSON），这里解析后按 bookId/voice 提供等价视图。
  // 旧版 exe 没有 /api/prebuilt/manifests 路由（返回 404）时自动回退 8766：
  // 用户不重启 exe 也能立刻看到下划线；新版 exe 则完全脱离 8766。
  let desktopRevision = 0;
  let desktopManifests = null, desktopAt = 0, desktopInflight = null, desktopRouteOk = true;
  async function loadDesktopManifests() {
    if (!isDesktopShell()) return null;
    const now = Date.now();
    if (desktopManifests && now - desktopAt < 2000) return desktopManifests;
    if (desktopInflight) return desktopInflight;
    const revision = desktopRevision;
    desktopInflight = (async () => {
      try {
        if (desktopRouteOk) {
          const resp = await apiFetch(fileBase() + '/api/prebuilt/manifests');
          if (resp.ok) {
            const data = await resp.json();
            const out = [];
            (data.manifests || []).forEach(item => {
              try {
                const m = JSON.parse(item.text);
                if (m && m.entries) out.push({ path: item.path, manifest: m });
              } catch (e) { /* 跳过坏清单 */ }
            });
            if (revision !== desktopRevision) return null;
            desktopManifests = out;
            desktopAt = Date.now();
            return out;
          }
          // 旧 exe 没有这条路由 → 本次进程内永久回退 8766，避免每处都白拉一次 404。
          if (resp.status === 404) desktopRouteOk = false;
          else return desktopManifests;
        }
        // 回退：用 8766 的 list + manifest-all 拼成等价的 {path, manifest} 结构。
        // 只对确实有音频的书拉清单，避免空书白等一轮网络超时。
        const resp = await apiFetch(apiBase() + '/prebuilt/list');
        if (!resp.ok) return desktopManifests;
        const data = await resp.json();
        const books = ((data && data.books) || []).filter(b => b && b.bookId && Number(b.done || 0) > 0);
        const out = await Promise.all(books.map(async b => {
          try {
            const r = await apiFetch(apiBase() + '/prebuilt/manifest-all?bookId=' +
              encodeURIComponent(b.bookId) + '&voice=' + encodeURIComponent(b.voice || ''));
            if (!r.ok) return null;
            const md = await r.json();
            if (md && md.manifest && md.manifest.entries) return { path: String(b.bookId), manifest: md.manifest };
          } catch (e) { /* ignore */ }
          return null;
        }));
        const valid = out.filter(Boolean);
        if (revision !== desktopRevision) return null;
        desktopManifests = valid;
        desktopAt = Date.now();
        return valid;
      } catch (e) { return desktopManifests; }
      finally { if (revision === desktopRevision) desktopInflight = null; }
    })();
    return desktopInflight;
  }
  function desktopBooks(bookId) {
    if (!desktopManifests) return [];
    return desktopManifests
      .filter(x => !bookId || String(x.manifest.bookId || '') === String(bookId))
      .map(x => x.manifest);
  }

  function norm(text) { return String(text == null ? '' : text).trim(); }
  // 文本「匹配」用的归一化：无条件转简体，与繁简显示开关无关。
  // 预合成清单通常是繁体原文合成的（entries[h].text 存繁体），而「转简体」开启后
  // 朗读单元 text 已是简体；如果匹配不归一，简体文本一句都命中不了清单，
  // 于是明明有下划线（下划线走 adapters.canonForMatch 已归一）却全程走实时合成，
  // 表现为「显示有预合成但朗读很慢」。建索引与查询都走这里，两边都归一到简体。
  // 繁简归一结果缓存：buildIndex 对每句要做 4~6 次 normMatch，几千句就是上万次
  // toSimplified（逐字符字典查找），是进朗读面板/首次命中预合成的主要同步开销。
  // 同一句在索引与查询阶段反复出现，缓存后成本近乎归零。
  const normMatchCache = new Map();
  function normMatch(text) {
    const key = String(text == null ? '' : text);
    const hit = normMatchCache.get(key);
    if (hit !== undefined) return hit;
    let s = norm(key).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim().replace(/…{2,}/g, '…');
    if (window.ZhConvert && window.ZhConvert.toSimplified) {
      try { s = window.ZhConvert.toSimplified(s); } catch (e) { /* ignore */ }
    }
    if (normMatchCache.size > 20000) normMatchCache.clear();
    normMatchCache.set(key, s);
    return s;
  }
  function coreLen(s) { return String(s || '').replace(/\s+/g, '').length; }

  // 文本→hash 映射：manifest 里每条记录自带原文，前端无需自己算 hash
  let textMap = null;
  let textEntries = [];
  let entriesByFirstChar = null;
  let textMapOwner = '';
  let indexedManifest = null;
  let indexedManifestRef = null, indexedVoiceRef = '';
  function compactMatch(s) {
    return String(s || '').replace(/\s+/g, '');
  }
  function addAlias(key, hash) {
    const k = normMatch(key);
    if (!k || textMap[k]) return;
    textMap[k] = hash;
    const compact = compactMatch(k);
    textEntries.push({ text: k, compact: compact, hash: hash });
    if (entriesByFirstChar && compact.length >= 2) {
      const ch = compact[0];
      let bucket = entriesByFirstChar.get(ch);
      if (!bucket) { bucket = []; entriesByFirstChar.set(ch, bucket); }
      bucket.push({ compact: compact, hash: hash });
    }
  }
  function buildIndex(manifest, bookId, voice) {
    const owner = (bookId || '') + '|' + (voice || '');
    // 同一份清单对象 + 同一音色不重复建索引：进面板时 load() 会被多处调用，
    // manifestAll 的 2 秒缓存返回同一对象，这里再挡一层，避免反复全量逐句归一。
    if (manifest && manifest === indexedManifestRef && owner === indexedVoiceRef && textMap) return;
    indexedManifestRef = manifest || null;
    indexedVoiceRef = owner;
    indexedManifest = manifest || null;
    textMap = Object.create(null);
    textEntries = [];
    entriesByFirstChar = new Map();
    hashesResultCache.clear();
    textMapOwner = owner;
    const entries = (manifest && manifest.entries) || {};
    Object.keys(entries).forEach(h => {
      const e = entries[h] || {};
      const raw = norm(e.text);
      const t = normMatch(raw);
      if (!t) return;
      addAlias(raw, h);
      addAlias(t, h);
      // 旧清单常把「|栏目|章节标题|正文」拼成一条，而新分句按 DOM 文本节点拆开。
      // 给每个后缀建别名，短标题不会误命中整段，正文句却能精确对上旧音频。
      const parts = norm(raw).split('|').map(normMatch).filter(Boolean);
      for (let i = 1; i < parts.length; i += 1) {
        const suffix = parts.slice(i).join(' ');
        if (coreLen(suffix) >= 6) addAlias(suffix, h);
      }
      // 新清单带 chapterTitle 时，正文可能只是去掉标题后的后缀。
      const cht = normMatch(e.chapterTitle);
      if (cht && t.indexOf(cht) === 0) {
        const rest = normMatch(t.slice(cht.length));
        if (coreLen(rest) >= 6) addAlias(rest, h);
      }
    });
  }
  // 按文本查 hash；owner 变化时返回 null（调用方会先加载对应清单）
  // 关键：模糊匹配必须限制长度差。旧清单可能有「小标题+整段正文」被拼成一条
  // 超长音频（MOBI/EPUB 用 textContent 取句导致），若不限长度，短标题句和正文
  // 句会同时命中这一条，朗读时整段被读两遍。宁可回退实时合成，也不能错配。
  // 结果缓存：老清单没有 chapter 元数据时，目录徽标/章节表要逐章逐句匹配，
  // 一句 miss 就遍历全部 textEntries（实测 800 章书每次点目录 3000+ 次遍历、
  // 120ms 长任务）。同一句文本在同一份清单下结果恒定，缓存后第二次起近乎零耗时。
  const hashResultCache = new Map();
  const hashesResultCache = new Map();
  let hashResultOwner = '';
  const JOIN_PUNCT_RE = /[。！？!?；;…，,、：:""''“”‘’「」『』《》（）()【】\[\]]/;

  // 兼容旧分句：当新长句单条未命中时，检查它是否由旧清单里连续的 2~12 条短音频拼成。
  // 用首字索引按前缀贪心拼合，允许片段边界存在 1~2 个引号/标点微差，单次耗时 <0.1ms。
  function matchSegmentsInCurrentIndex(text) {
    if (!textMap || !entriesByFirstChar) return null;
    const t = normMatch(text);
    if (!t) return null;
    const cached = hashesResultCache.get(t);
    if (cached !== undefined) return cached;
    const target = compactMatch(t);
    if (target.length < 4) { hashesResultCache.set(t, null); return null; }

    const hashes = [];
    let pos = 0;
    let guard = 0;
    while (pos < target.length && guard < 14) {
      guard += 1;
      // 跳过片段边界处可能多出来的 1~2 个引号/标点（如旧规则把右引号甩到下一句）
      let skipped = 0;
      while (pos < target.length && skipped < 2 && JOIN_PUNCT_RE.test(target[pos])) {
        // 仅当直接匹配不到时才跳过标点
        const b0 = entriesByFirstChar.get(target[pos]);
        let directHit = false;
        if (b0) {
          for (let i = 0; i < b0.length; i++) {
            if (target.startsWith(b0[i].compact, pos)) { directHit = true; break; }
          }
        }
        if (directHit) break;
        pos += 1;
        skipped += 1;
      }
      if (pos >= target.length) break;
      const bucket = entriesByFirstChar.get(target[pos]);
      if (!bucket || !bucket.length) { hashes.length = 0; break; }
      let best = null;
      for (let i = 0; i < bucket.length; i++) {
        const item = bucket[i];
        if (item.compact.length <= target.length - pos && target.startsWith(item.compact, pos)) {
          if (!best || item.compact.length > best.compact.length) best = item;
        }
      }
      // 允许最后一段比目标末尾少/多 1~2 个标点（如省略号归一 …… vs …）
      if (!best) {
        const rem = target.slice(pos);
        const remTrim = rem.replace(/[。！？!?；;…，,、：:""''“”‘’「」『』《》（）()【】\[\]]+$/g, '');
        if (remTrim.length >= 2) {
          for (let i = 0; i < bucket.length; i++) {
            const item = bucket[i];
            const icTrim = item.compact.replace(/[。！？!?；;…，,、：:""''“”‘’「」『』《》（）()【】\[\]]+$/g, '');
            if (icTrim && icTrim === remTrim) { best = { compact: rem, hash: item.hash }; break; }
          }
        }
      }
      if (!best) { hashes.length = 0; break; }
      hashes.push(best.hash);
      pos += best.compact.length;
    }
    // 尾部仅剩标点视为已完整覆盖
    while (pos < target.length && JOIN_PUNCT_RE.test(target[pos])) pos += 1;
    const out = (pos >= target.length && hashes.length >= 2) ? hashes : null;
    if (hashesResultCache.size > 30000) hashesResultCache.clear();
    hashesResultCache.set(t, out);
    return out;
  }

  // 返回命中该句的一组预合成 hash（单条命中返回 [h]，旧短句拼合命中返回 [h1, h2, ...]）。
  function hashesForText(bookId, voice, text) {
    const h = hashForText(bookId, voice, text);
    if (h) return [h];
    const owner = (bookId || '') + '|' + (voice || '');
    if (!textMap || textMapOwner !== owner) return null;
    return matchSegmentsInCurrentIndex(text);
  }

  // 供正文绿线/点读快速判定：在当前已加载的清单索引里，这句是否能直接命中或由多条旧短音频拼合命中。
  function canMatchText(text) {
    if (!textMap) return false;
    const t = normMatch(text);
    if (!t) return false;
    if (textMap[t]) return true;
    return !!matchSegmentsInCurrentIndex(t);
  }
  function hashForText(bookId, voice, text) {
    const owner = (bookId || '') + '|' + (voice || '');
    if (hashResultOwner !== owner) { hashResultCache.clear(); hashResultOwner = owner; }
    if (!textMap || textMapOwner !== owner) return null;
    const t = normMatch(text);
    if (!t) return null;
    const cached = hashResultCache.get(t);
    if (cached !== undefined) return cached;
    let result = null;
    if (textMap[t]) result = textMap[t];
    else {
      const raw = norm(text);
      if (raw !== t && textMap[raw]) result = textMap[raw];
      else {
        const tLen = coreLen(t);
        // 旧清单把标题拼在正文前面：正文句常是整条文本的后缀。
        // 先做后缀精确匹配（前缀不超过 40 字），比模糊包含更安全。
        const tc = String(t).replace(/\s+/g, '');
        if (tc.length >= 8) {
          let suffixHash = null, prefixLen = Infinity;
          for (let i = 0; i < textEntries.length; i += 1) {
            const e = textEntries[i];
            const ec = String(e.text).replace(/\s+/g, '');
            if (!ec.endsWith(tc)) continue;
            const n = ec.length - tc.length;
            if (n <= 40 && n < prefixLen) { prefixLen = n; suffixHash = e.hash; }
          }
          if (suffixHash) result = suffixHash;
        }
        if (!result) {
          let best = null, bestDiff = Infinity;
          for (let i = 0; i < textEntries.length; i++) {
            const e = textEntries[i];
            const eLen = coreLen(e.text);
            if (tLen < 4 || eLen < 4) continue;
            // 若旧条目只是当前长句的一小段子串（eLen < tLen），不能只播这一小段，
            // 仅允许极小差异（<=10%，如标点/空格差），否则交给 hashesForText 做多段完整拼合。
            if (e.text.indexOf(t) >= 0) {
              if (Math.max(tLen, eLen) / Math.min(tLen, eLen) > 1.35) continue;
              const diff = Math.abs(eLen - tLen);
              if (diff < bestDiff) { bestDiff = diff; best = e.hash; }
            } else if (t.indexOf(e.text) >= 0) {
              if (Math.max(tLen, eLen) / Math.min(tLen, eLen) > 1.1) continue;
              const diff = Math.abs(eLen - tLen);
              if (diff < bestDiff) { bestDiff = diff; best = e.hash; }
            }
          }
          result = best;
        }
      }
    }
    if (hashResultCache.size > 30000) hashResultCache.clear();
    hashResultCache.set(t, result);
    return result;
  }

  // 旧清单把「栏目/章名/1.小标题+正文」拼成一条音频：正文句命中这条音频时，
  // 音频里已经把小标题读过了；而 DOM 分句里的小标题本身没音频，会先走系统语音，
  // 听起来就是标题读两遍。这里判断短句是否已被下一句的音频包含，是则跳过它。
  function isCoveredByNext(bookId, voice, text, nextText) {
    if (!textMap || textMapOwner !== (bookId || '') + '|' + (voice || '')) return false;
    // 当前句自己就有独立音频时不去跳过，避免误伤正常句子
    if (hashForText(bookId, voice, text)) return false;
    const h = hashForText(bookId, voice, nextText);
    if (!h || !indexedManifest) return false;
    const e = (indexedManifest.entries || {})[h] || {};
    const full = String(normMatch(e.text)).replace(/\s+/g, '');
    const short = String(normMatch(text)).replace(/\s+/g, '');
    if (!short || short.length > 24 || full.length <= short.length) return false;
    const pos = full.indexOf(short);
    // 标题只能在音频文本前段（前面可能还有栏目/章名），且它后面必须还有正文
    return pos >= 0 && pos <= 40 && pos + short.length < full.length;
  }

  // 电脑上实际合成用的音色可能和设置里的音色不同（例如设置仍是旧的 18，
  // 而清单是 gpt_cn_manbo）。用 /prebuilt/list 探测该书真实音色，避免
  // “明明合成了却拿不到清单/音频”。结果按书缓存，避免每次朗读都请求。
  const detectedVoices = Object.create(null);
  const voiceProbedAt = Object.create(null);
  async function remoteVoice(bookId) {
    if (!bookId) return '';
    if (detectedVoices[bookId]) return detectedVoices[bookId];
    // 探测失败时避免轮询反复请求；10 秒后可重试（服务可能刚启动）
    if (voiceProbedAt[bookId] && Date.now() - voiceProbedAt[bookId] < 10000) return '';
    voiceProbedAt[bookId] = Date.now();
    try {
      const books = await summary(bookId);
      if (!books) return '';
      const matches = books.filter(b => b && String(b.bookId) === String(bookId));
      if (!matches.length) return '';
      matches.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || (b.done || 0) - (a.done || 0));
      const v = matches[0].voice || '';
      if (v) detectedVoices[bookId] = v;
      return v;
    } catch (e) { return ''; }
  }
  function savedVoiceKey(bookId) {
    return 'reader.prebuilt.bookvoice.' + encodeURIComponent(bookId || '');
  }
  function resolvedVoice(bookId, voice) {
    if (detectedVoices[bookId]) return detectedVoices[bookId];
    // 重开 App 后内存缓存丢失，读本机记住的音色，避免查不到电脑上已有的清单。
    try {
      const saved = localStorage.getItem(savedVoiceKey(bookId));
      if (saved) { detectedVoices[bookId] = saved; return saved; }
    } catch (e) { /* ignore */ }
    return voice;
  }
  // 手机远程下达预合成任务后记住电脑实际用的音色：后续查状态/取清单/取音频
  // 都必须用同一个音色 key，否则明明合成了却查不到、也下载不下来。
  function rememberVoice(bookId, voice) {
    if (bookId && voice) {
      detectedVoices[bookId] = voice;
      voiceProbedAt[bookId] = Date.now();
      try { localStorage.setItem(savedVoiceKey(bookId), voice); } catch (e) { /* ignore */ }
    }
  }

  async function fetchManifest(bookId, voice) {
    if (isDesktopShell()) {
      const all = await loadDesktopManifests();
      if (!all) return null;
      const hit = all.find(x => String(x.manifest.bookId || '') === String(bookId || '') &&
        (String(x.manifest.voice || '') === String(voice || '') || voice === '*'));
      return hit ? hit.manifest : null;
    }
    const url = apiBase() + '/prebuilt/manifest?bookId=' + encodeURIComponent(bookId || '') +
      '&voice=' + encodeURIComponent(voice || '');
    try {
      const resp = await apiFetch(url);
      if (!resp.ok) return null;
      const data = await resp.json();
      return data.manifest || null;
    } catch (e) { return null; }
  }
  async function manifest(bookId, voice) {
    let m = await fetchManifest(bookId, voice);
    if (m) return m;
    const rv = await remoteVoice(bookId);
    if (rv && rv !== voice) {
      m = await fetchManifest(bookId, rv);
      if (m) return m;
    }
    return null;
  }

  // 从「单书」清单直接算出 aggregate 需要的磁盘真实统计（hashes/bytes/formats/voices/missing）。
  // 服务端 merged_manifest 已按 getsize>100 过滤掉磁盘上不存在的音频，所以清单里的每条
  // entry 都是真实文件，不需要再拉全库 /prebuilt/list 逐句 sniff 来核对——那是读一本书
  // 却把电脑全部书清单(实测 29 本/1.8MB/9s)都传过来的根源。
  function manifestStats(m, totalHint) {
    const entries = (m && m.entries) || {};
    const hashes = new Set();
    const formats = {};
    const voices = [];
    let bytes = 0;
    Object.keys(entries).forEach(h => {
      const e = entries[h] || {};
      hashes.add(h);
      bytes += Number(e.size || 0);
      const f = String(e.format || (e.file || '').split('.').pop() || 'mp3');
      formats[f] = (formats[f] || 0) + 1;
      const addVoice = v => { if (v && v !== '*' && voices.indexOf(v) < 0) voices.push(v); };
      addVoice(e.voice);
      (Array.isArray(e.voices) ? e.voices : []).forEach(addVoice);
    });
    const total = Math.max(Number(totalHint || 0), Number((m && m.total) || 0), hashes.size);
    return { hashes: hashes, bytes: bytes, formats: formats, voices: voices,
             done: hashes.size, missing: Math.max(0, total - hashes.size) };
  }

  // manifest-all 大清单的超时策略：先看有没有（summary 秒回、几 KB），没有就直接返回，
  // 有则按这本书合成句数动态加时间——固定 1.5s 对上万句(4MB+)必超时，本机实测就要 1.6s。
  // 句数从 summary 的 done 合计取；summary 失败时退回一个保守的固定值，不影响原流程。
  async function manifestAllTimeoutMs(bookId) {
    const FALLBACK = 12000;
    try {
      const books = await summary(bookId);
      const mine = (books || []).filter(b => b && String(b.bookId) === String(bookId));
      if (!mine.length) return -1;  // 电脑上没有这本书 → 不拉大清单，直接判定无预合成
      const done = mine.reduce((n, b) => n + (Number(b.done || 0) || 0), 0);
      return Math.min(120000, Math.max(6000, 4000 + done * 8));
    } catch (e) { return FALLBACK; }
  }

  // 把这本书所有音色的预合成合成一份：换音色后仍能统计/播放已有音频。
  // load()/aggregate()/进面板刷新会连续请求同一份清单，短 TTL 去重（在途请求也复用）。
  let maCache = new Map();
  async function manifestAll(bookId, voice) {
    const key = apiBase() + '|' + String(bookId || '') + '|' + String(voice || '');
    const now = Date.now();
    const hit = maCache.get(key);
    if (hit && now - hit.at < 2000) return hit.p;
    const p = (async () => {
      if (isDesktopShell()) {
        const all = await loadDesktopManifests();
        if (!all) return null;
        const mine = all.filter(x => String(x.manifest.bookId || '') === String(bookId || ''))
          .map(x => x.manifest);
        if (!mine.length) return null;
        if (mine.length === 1) return mine[0];
        // 多音色：直接合并各清单的 entries（同一 hash 的 voices 汇总），
        // 不依赖 8766 的 manifest-all 路由，也不做磁盘二次过滤（清单元文字段已够用）。
        const merged = { bookId: String(bookId || ''), bookName: mine[0].bookName || '',
                         voice: '*', entries: {}, chapters: [], total: 0 };
        const chMap = Object.create(null);
        mine.forEach(m => {
          (m.chapters || []).forEach(c => {
            if (!c || c.index === undefined) return;
            const cur = chMap[c.index] || (chMap[c.index] = { index: c.index, title: '', total: 0 });
            if (c.title && !cur.title) cur.title = c.title;
            cur.total = Math.max(cur.total, Number(c.total || 0));
          });
          Object.keys(m.entries || {}).forEach(h => {
            const e = m.entries[h] || {};
            const v = String(m.voice || '');
            if (merged.entries[h]) {
              const vs = merged.entries[h].voices || [];
              if (v && vs.indexOf(v) < 0) vs.push(v);
              merged.entries[h].voices = vs;
              return;
            }
            const item = Object.assign({}, e);
            item.voice = v;
            item.voices = v ? [v] : [];
            merged.entries[h] = item;
          });
        });
        merged.chapters = Object.keys(chMap).map(k => chMap[k]).sort((a, b) => a.index - b.index);
        merged.total = merged.done = Object.keys(merged.entries).length;
        return merged;
      }
      const url = apiBase() + '/prebuilt/manifest-all?bookId=' + encodeURIComponent(bookId || '') +
        '&voice=' + encodeURIComponent(voice || '');
      try {
        // 先探有没有再决定要不要拉大清单、给多少时间：见 manifestAllTimeoutMs。
        const timeoutMs = await manifestAllTimeoutMs(bookId);
        if (timeoutMs < 0) return null;
        const resp = await apiFetch(url, null, timeoutMs);
        if (!resp.ok) return null;
        const data = await resp.json();
        return data.manifest || null;
      } catch (e) { return null; }
    })();
    maCache.set(key, { at: now, p });
    // 只保留最近几本书的缓存，避免长期占用
    if (maCache.size > 8) maCache.delete(maCache.keys().next().value);
    return p;
  }

  // 从按音色分册清单（旧服务也支持）自行拼一份「跨音色合并 manifest」，
  // 每个 hash 的 voices 数组列出所有合成过它的音色。仅在 manifest-all 路由
  // 不可用（旧服务端进程）或返回的清单缺 voices 时启用，保证章节表不依赖新路由。
  async function buildMergedManifest(bookId, books, preferredVoice) {
    const merged = { bookId: String(bookId || ''), bookName: '', voice: preferredVoice || '*',
                     entries: {}, chapters: [], total: 0, done: 0 };
    const chapterMap = Object.create(null);
    for (const b of books) {
      const voice = String((b && b.voice) || '');
      if (!merged.bookName && b && b.bookName) merged.bookName = String(b.bookName);
      const m = await fetchManifest(bookId, voice);
      if (!m || !m.entries) continue;
      for (const c of (m.chapters || [])) {
        if (c && c.index !== undefined) {
          const idx = Number(c.index);
          const cur = chapterMap[idx] || (chapterMap[idx] = { index: idx, title: '', total: 0 });
          if (c.title && !cur.title) cur.title = String(c.title);
          cur.total = Math.max(cur.total, Number(c.total || 0));
        }
      }
      const realHashes = new Set(b.hashes || []);
      // summary 兜底探测没有 hashes（它只给句数）；此时清单自身已是服务端按磁盘真实过滤过的，
      // 不再用空 realHashes 把全部条目误杀。有 hashes 时仍按真实文件严格过滤。
      const useRealHashes = realHashes.size > 0;
      for (const h of Object.keys(m.entries)) {
        if (useRealHashes && !realHashes.has(h)) continue; // 只统计磁盘真实存在的音频
        const e = m.entries[h] || {};
        if (merged.entries[h]) {
          const vs = merged.entries[h].voices;
          if (voice && vs.indexOf(voice) < 0) vs.push(voice);
          if (voice === preferredVoice) merged.entries[h].voice = voice;
          continue;
        }
        const item = Object.assign({}, e);
        item.voice = voice;
        item.voices = voice ? [voice] : [];
        if (voice === preferredVoice) item.voice = voice;
        merged.entries[h] = item;
      }
    }
    merged.chapters = Object.keys(chapterMap).map(k => chapterMap[k])
      .sort((a, b) => a.index - b.index);
    merged.total = Math.max(merged.total, Object.keys(merged.entries).length);
    merged.done = Object.keys(merged.entries).length;
    return merged;
  }

  // 磁盘真实文件的跨音色汇总，供电脑端状态栏/章节表显示「所有音色合计」。
  // 进朗读面板时此处会被连续调用（绿线 + 章节状态 + 进度），800ms 内复用结果，
  // 避免重复拉取/重复归并同一份清单——这是首次点进朗读卡顿的主因之一。
  let aggCache = null, aggAt = 0, aggInflight = null;
  // 章节数量优先取服务端核对过文件的清单。离线时保留桌面文件服务回退。
  async function chapterInventory(bookId, voice) {
    try {
      const response = await apiFetch(apiBase() + '/prebuilt/manifest-all?bookId=' +
        encodeURIComponent(bookId) + '&voice=' + encodeURIComponent(voice || ''),
        { cache: 'no-store' }, isDesktopShell() ? 6000 : 9000);
      if (response.ok) {
        const result = await response.json();
        // 删除最后一条后，服务端返回的空清单也是有效结果，不能回退到旧统计。
        const manifest = result.ok && result.manifest === null
          ? { bookId, entries: {}, chapters: [] } : result.manifest;
        if (manifest && manifest.entries) return { manifest, ...manifestStats(manifest), verified: true };
      }
    } catch (_) { /* 断网时使用本机清单 */ }
    return aggregate(bookId, voice);
  }
  async function aggregate(bookId, preferredVoice) {
    const key = apiBase() + '|' + String(bookId || '') + '|' + String(preferredVoice || '');
    const now = Date.now();
    if (aggInflight && aggInflight.key === key) return aggInflight.p;
    if (aggCache && aggCache.key === key && now - aggAt < 2000) return aggCache.value;
    const task = (async () => {
    // 只读当前这一本书的清单（manifest-all 本身已按 bookId 过滤、跨音色合并、按磁盘真实文件过滤）。
    // 旧实现并行拉 /prebuilt/list 全库清单（实测 29 本/1.8MB/9s）只为拿这本书的
    // hashes/bytes/formats/voices——这些字段清单 entries 里全有，manifestStats 直接算，
    // 不再让"读一本书"把电脑里所有书的音频清单都传过来。
    let manifest = await manifestAll(bookId, preferredVoice).catch(() => null);
    let stats = manifestStats(manifest);
    // 旧服务进程没有 /prebuilt/manifest-all 路由（返回 null），或清单缺 voices 字段时，
    // 退回按音色逐份取单书清单自行合并（只请求这本书，绝不碰全库 list）。
    const hasVoices = manifest && Object.keys(manifest.entries || {})
      .some(h => (manifest.entries[h].voices || []).length > 0);
    if (!hasVoices) {
      try {
        const books = await summary(bookId);
        const mine = (books || []).filter(b => b && String(b.bookId) === String(bookId || ''));
        if (mine.length) {
          const merged = await buildMergedManifest(bookId, mine, preferredVoice);
          if (merged && Object.keys(merged.entries || {}).length) {
            manifest = merged;
            stats = manifestStats(merged);
          }
        }
      } catch (e) { /* ignore */ }
    }
    return {
      manifest: manifest, hashes: stats.hashes, bytes: stats.bytes, formats: stats.formats,
      voices: stats.voices, missing: stats.missing, done: stats.done, books: []
    };
    })();
    aggInflight = { key, p: task };
    try {
      const value = await task;
      if (aggInflight && aggInflight.p === task) { aggCache = { key, value }; aggAt = Date.now(); }
      return value;
    } finally {
      if (aggInflight && aggInflight.p === task) aggInflight = null;
    }
  }

  // 当前实际用于预合成的音色：手机端可能是本机缓存里的音色，
  // 与设置里后来改成的安卓系统音色不同；朗读必须按这个音色取音频。
  let activeVoice = '';
  let activeSource = '';
  function loadedVoice() { return activeVoice; }
  function loadedSource() { return activeSource; }

  function isMobile() {
    return !!window.AndroidTTS || !!(window.Settings && window.Settings.isMobile && window.Settings.isMobile());
  }

  // 本机已下载的音频用的是哪个音色（取最近下载的一条）
  async function localVoice(bookId) {
    if (!window.BookStore || !BookStore.listPrebuilt) return '';
    try {
      const list = await BookStore.listPrebuilt((bookId || '') + '|');
      let best = null;
      (list || []).forEach(item => {
        if (!item || !item.key) return;
        const parts = item.key.split('|');
        if (parts[0] !== (bookId || '') || !parts[1]) return;
        if (!best || (item.downloadedAt || 0) >= (best.t || 0)) {
          best = { v: parts[1], t: item.downloadedAt || 0 };
        }
      });
      return best ? best.v : '';
    } catch (e) { return ''; }
  }

  // 用本机缓存条目拼出一份等价清单，断网/电脑关机时也能命中并播放。
  // voice='*' 时合并这本书所有音色的缓存：手机端统一用它，电脑换了诗歌剧
  // 音色、或本机下载过多个音色，都不会因为当前音色不匹配而“显示没了”。
  async function localManifest(bookId, voice) {
    if (!window.BookStore || !BookStore.listPrebuilt) return null;
    try {
      const prefix = voice === '*' ? localBookPrefix(bookId) : localPrefix(bookId, voice);
      const list = await BookStore.listPrebuilt(prefix);
      if (!list || !list.length) return null;
      const entries = Object.create(null);
      (list || []).forEach(item => {
        if (!item || !item.hash) return;
        // 记下每条音频的真实音色：取文件时按 bookId|真实音色|hash 精确命中，
        // 不再退化成全表 find（切章首句卡的根因之一）。
        entries[item.hash] = {
          text: norm(item.text), duration: item.duration || 0,
          size: item.size || 0, file: 'local',
          voice: item.voice || '', voices: item.voice ? [item.voice] : []
        };
        // 建 hash → 存储 key 索引，供 voice='*' 时单条命中（无需全表扫）
        if (item.key) localHashKey.set((bookId || '') + '|' + item.hash, item.key);
      });
      return { bookId: bookId, voice: voice === '*' ? '*' : voice, entries: entries,
               source: 'local', total: Object.keys(entries).length };
    } catch (e) { return null; }
  }

  // 加载清单并建立文本索引。
  // 手机端优先本机已下载的音频：清单、hash、播放都用本机缓存的音色，
  // 不再因为连不上电脑或设置里音色变成安卓音色而错过本地 MP3。
  async function load(bookId, voice) {
    if (isMobile()) {
      // 手机端合并这本书所有已下载音色的缓存：电脑改用诗歌剧音色再预合成、
      // 或本机下载过多个音色，都能继续命中，不再被某一次 remembered voice 锁死。
      const lv = await localVoice(bookId);
      const localAll = await localManifest(bookId, '*');
      if (localAll && Object.keys(localAll.entries || {}).length) {
        activeVoice = '*';
        activeSource = 'local-all';
        buildIndex(localAll, bookId, '*');
        return localAll;
      }
      if (lv) {
        const local = await localManifest(bookId, lv);
        if (local) {
          activeVoice = lv;
          activeSource = 'local';
          buildIndex(local, bookId, lv);
          return local;
        }
      }
    }
    // 任意音色有预合成就直接用：合并清单的 voice='*'，取音频时服务端按 hash
    // 全局兜底，不再因为当前设置换了音色就错过已经做好的 MP3。
    let all = await manifestAll(bookId, voice);
    // 旧服务进程没有 /prebuilt/manifest-all 路由（返回 404），或返回的清单没带
    // voices 字段时，必须和章节表 aggregate() 一样用「list + 逐音色清单」自行合并。
    // 否则当前音色没合成过就会直接走实时合成，听到的仍是当前音色，
    // 而章节表却能列出别的音色——正是用户看到的「表里能看、读的时候不认」。
    const hasVoices = all && Object.keys(all.entries || {})
      .some(h => (all.entries[h].voices || []).length > 0);
    if (!hasVoices) {
      // 旧服务进程没有 manifest-all 时，只按「这本书」的音色逐份取清单合并；
      // 不再拉全库 /prebuilt/list（读一本却传全部书清单的根源）。
      try {
        const books = await summary(bookId);
        const mine = (books || []).filter(b => b && String(b.bookId) === String(bookId || ''));
        if (mine.length) {
          const merged = await buildMergedManifest(bookId, mine, voice);
          if (merged && Object.keys(merged.entries || {}).length) all = merged;
        }
      } catch (e) { /* ignore */ }
    }
    if (all && Object.keys(all.entries || {}).length) {
      activeVoice = '*';
      activeSource = 'remote-all';
      buildIndex(all, bookId, '*');
      return all;
    }
    const m = await manifest(bookId, voice);
    // 清单里带真实音色；用它做索引 owner 和后续取音频的 key
    const useVoice = (m && m.voice) || resolvedVoice(bookId, voice);
    activeVoice = useVoice;
    activeSource = m ? 'remote' : '';
    buildIndex(m, bookId, useVoice);
    return m;
  }

  const statusProbeAt = Object.create(null);

  // 管理器同款兜底：按书查正在跑的任务（/prebuilt/jobs，枚举所有音色），
  // 绕开按音色 status 的 key 错配与 30 秒枚举节流。管理器能看到任务在走、
  // 状态栏进度却卡住，就是这里只有按音色查一条路造成的。
  async function activeJobByBook(bookId) {

    try {
      const r = await apiFetch(apiBase() + '/prebuilt/jobs', { cache: 'no-store' }, 1500);
      if (!r.ok) return null;
      const d = await r.json();
      const list = (d && d.jobs) || [];
      const mine = list.filter(j => j && String(j.bookId) === String(bookId || '') &&
        (j.state === 'running' || j.state === 'cancelling'));
      if (!mine.length) return null;
      mine.sort((a, b) =>
        (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) ||
        (Number(b.done) || 0) - (Number(a.done) || 0));
      return mine[0];
    } catch (e) { return null; }
  }
  async function status(bookId, voice, strict) {
    const idle = { state: 'idle', total: 0, done: 0, errors: 0 };
    const useVoice = resolvedVoice(bookId, voice);
    const ask = async (v) => {
      const r = await apiFetch(apiBase() + '/prebuilt/status?bookId=' + encodeURIComponent(bookId || '') +
        '&voice=' + encodeURIComponent(v || ''));
      return r.ok ? await r.json() : null;
    };
    try {
      const st = await ask(useVoice);
      if (!st && strict) throw new Error('无法读取合成任务');
      if (st && (st.state === 'running' || st.state === 'cancelling')) return st;
      // 管理器同款兜底：音色错配/枚举节流把按音色查询查成 idle 时，任务可能还在跑。
      // 读 jobs 找到本书活跃任务就直接返回它的进度，状态栏跟管理器一起走，不再卡住。
      const liveJob = await activeJobByBook(bookId);
      if (liveJob) {
        if (liveJob.voice) rememberVoice(bookId, liveJob.voice);
        return liveJob;
      }
      if (st && st.state !== 'idle') return st;
      // 当前音色查不到任务时，不能只依赖 detectedVoices 的旧缓存（它可能记着别的书/旧音色），
      // 否则任务明明在跑却查成 idle，前端退回用「当前朗读队列」当分母显示 782/782 100%。
      // 直接从服务端书目里枚举这本书的所有音色，优先取正在跑的，其次取已合成最多的。
      // 枚举音色要拉 /prebuilt/list（手机端实测 5.8 秒），不能每次轮询都做：
      // 30 秒节流一次，且找到真实音色后记住，下次 resolvedVoice 直接用它查，不再枚举。
      const now = Date.now();
      if (statusProbeAt[bookId] && now - statusProbeAt[bookId] < 30000) return st || idle;
      statusProbeAt[bookId] = now;
      let books = [];
      try {
        const all = await summary(bookId);
        books = (all || []).filter(b => b && String(b.bookId) === String(bookId || ''));
      } catch (e) { /* ignore */ }
      for (const b of books) {
        if (!b.voice || b.voice === useVoice) continue;
        const r = await ask(b.voice);
        if (r && (r.state === 'running' || r.state === 'cancelling' || r.state === 'cancelled')) {
          rememberVoice(bookId, b.voice);
          return r;
        }
      }
      let best = '', bestDone = -1;
      for (const b of books) {
        if (!b.voice || b.voice === useVoice) continue;
        if ((b.done || 0) > bestDone) { bestDone = b.done || 0; best = b.voice; }
      }
      if (best) {
        const r = await ask(best);
        if (r && r.state !== 'idle') {
          rememberVoice(bookId, best);
          return r;
        }
      }
      return st || idle;
    } catch (e) { if (strict) throw e; return { ...idle, unavailable: true }; }
  }

  function audioUrl(bookId, voice, hash) {
    // 新旧 exe 都可能开着：只有确认 8765 清单路由可用时才走 8765 音频，
    // 否则退回 8766，避免音频 404 触发「AI 语音不可用，已切换系统语音」。
    if (isDesktopShell() && desktopRouteOk) {
      // 8765 只按 hash 全局找文件，无需 bookId/voice，彻底不依赖 8766。
      return fileBase() + '/api/prebuilt/audio?hash=' + encodeURIComponent(hash || '');
    }
    return apiBase() + '/prebuilt/audio?bookId=' + encodeURIComponent(bookId || '') +
      '&voice=' + encodeURIComponent(voice || '') + '&hash=' + encodeURIComponent(hash || '');
  }

  // 后端按磁盘真实文件统计的列表：done/bytes/hashes/formats 都只算确实存在的音频。
  // 手机和电脑统一用它显示，清单残留或换扩展名都不会让数字失真。
  // 同一时刻多处（aggregate/remoteVoice/status/进面板刷新）都会调 list，
  // 复用 800ms 内的在途/已完成请求，避免每处都拉一次 200KB 全量清单。
  let listInflight = null, listAt = 0, listCache = null, listOwner = '';
  async function list() {
    const now = Date.now();
    const owner = apiBase();
    if (listOwner !== owner) { listInflight = null; listCache = null; listOwner = owner; }
    if (listInflight) return listInflight;
    if (listCache && now - listAt < 2000) return listCache;
    listInflight = (async () => {
      if (isDesktopShell()) {
        const all = await loadDesktopManifests();
        if (!all) return [];
        // 清单里的 entries 即磁盘真实条目（由合成端写入），统计口径与 8766 一致。
        return all.map(x => {
          const m = x.manifest;
          const entries = m.entries || {};
          const hashes = Object.keys(entries);
          let bytes = 0;
          const formats = {};
          hashes.forEach(h => {
            const e = entries[h] || {};
            bytes += Number(e.size || 0);
            const f = String(e.format || (e.file || '').split('.').pop() || 'mp3');
            formats[f] = (formats[f] || 0) + 1;
          });
          return {
            bookId: m.bookId, bookName: m.bookName, voice: m.voice,
            total: m.total || hashes.length, done: hashes.length,
            createdAt: m.createdAt || 0, updatedAt: m.updatedAt || 0,
            bytes: bytes, hashes: hashes, entryCount: hashes.length,
            missing: Math.max(0, Number(m.total || hashes.length) - hashes.length),
            formats: formats, rate: m.rate || 100, chapters: m.chapters || []
          };
        });
      }
      try {
        // 完整清单要逐句嗅探格式（实测 7 秒），下载/章节表需要它，放宽到 12 秒；
        // 状态栏不走这里，走上面的 /prebuilt/summary。
        const resp = await apiFetch(apiBase() + '/prebuilt/list', null, 12000);
        if (!resp.ok) return [];
        const data = await resp.json();
        return (data && data.books) || [];
      } catch (e) { return []; }
    })();
    try {
      const out = await listInflight;
      listCache = out; listAt = Date.now();
      return out;
    } finally {
      listInflight = null;
    }
  }

  // 魔数嗅探 Blob 的真实格式并修正 MIME。旧音频可能回退成 .bin/.wav，
  // WebView 对 application/octet-stream 的 Blob URL 可能静默不播，重包成
  // 正确 MIME 后两端都能播放；不改动音频字节本身。
  async function fixBlobType(blob) {
    if (!blob || blob.size < 4) return { blob: blob, format: 'bin' };
    let head = null;
    try {
      head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    } catch (e) {
      try {
        head = new Uint8Array(await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.onerror = reject;
          r.readAsArrayBuffer(blob.slice(0, 16));
        }));
      } catch (e2) { return { blob: blob, format: 'bin' }; }
    }
    let fmt = 'bin';
    if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
        head[8] === 0x57 && head[9] === 0x41 && head[10] === 0x56 && head[11] === 0x45) fmt = 'wav';
    else if ((head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) ||
             (head[0] === 0xFF && (head[1] & 0xE0) === 0xE0)) fmt = 'mp3';
    else if (head[0] === 0x4F && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) fmt = 'ogg';
    else if (head[0] === 0x66 && head[1] === 0x4C && head[2] === 0x61 && head[3] === 0x43) fmt = 'flac';
    const mime = { wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', flac: 'audio/flac' }[fmt] ||
                 'application/octet-stream';
    if (blob.type === mime) return { blob: blob, format: fmt };
    try { return { blob: new Blob([blob], { type: mime }), format: fmt }; }
    catch (e) { return { blob: blob, format: fmt }; }
  }

  function formatLabel(formats) {
    const f = formats || {};
    const keys = Object.keys(f).filter(k => Number(f[k]) > 0);
    if (!keys.length) return '';
    return keys.map(k => (k === 'bin' ? '其他格式' : String(k).toUpperCase()) + ' ' + f[k]).join(' / ');
  }

  // 触发整本书预合成：units 为 {text} 数组或纯字符串数组，workers 为并行路数(1~4)
  // persist=true 用于手机远程下达：电脑端跳过看门狗，手机锁屏后仍继续合成。
  // force=true 表示覆盖重做所选章节；默认 false 只补做还没合成的句子。
  async function start(bookId, bookName, voice, rate, units, workers, persist, force, priority) {
    const resp = await fetch(apiBase() + '/prebuilt/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookId: bookId, bookName: bookName, voice: voice, rate: rate, units: units,
        workers: Number(workers) || 2, persist: !!persist, force: !!force, priority: !!priority
      })
    });
    if (!resp.ok) {
      let msg = 'HTTP ' + resp.status;
      try { const e = await resp.json(); msg = e.error || msg; } catch (_) {}
      throw new Error(msg);
    }
    return await resp.json();
  }

  async function cancel(bookId, voice) {
    try {
      await fetch(apiBase() + '/prebuilt/cancel', {
        method: 'POST', headers: { 'X-Book-Id': bookId || '', 'X-Voice': voice || '' }
      });
    } catch (e) { /* ignore */ }
  }

  // 页面关闭/切后台时用 sendBeacon 通知服务端停止，避免任务在后台继续跑。
  function cancelBeacon(bookId, voice) {
    if (!bookId) return;
    const url = apiBase() + '/prebuilt/cancel';
    const body = JSON.stringify({ bookId: bookId, voice: voice || '' });
    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon(url, blob)) return;
      }
    } catch (e) { /* ignore */ }
    // 兜底：GET 也能取消，图片请求在页面卸载时仍可发出
    try {
      const img = new Image();
      img.src = url + '?bookId=' + encodeURIComponent(bookId) + '&voice=' + encodeURIComponent(voice || '');
    } catch (e) { /* ignore */ }
  }

  // 本机下载缓存的 key：书 + 音色 + hash
  function localKey(bookId, voice, hash) {
    return (bookId || '') + '|' + (voice || '') + '|' + (hash || '');
  }
  function localPrefix(bookId, voice) {
    return (bookId || '') + '|' + (voice || '') + '|';
  }
  // 整本书所有音色共用这个前缀，手机端统一按它扫描本机缓存，
  // 不再被某一次 remembered voice 锁死。
  function localBookPrefix(bookId) {
    return (bookId || '') + '|';
  }
  // listPrebuilt 读的是轻量元数据表 prebuiltMeta（故意不存 blob），
  // 所以「本机是否已有这句」只能看有没有这条元数据，不能看 item.blob——
  // 真机上 item.blob 恒为 undefined，旧判定会让每次下载都从头重下。
  function isCached(item) { return !!(item && item.hash); }
  // 本机这份音频对应的「电脑端版本」。
  // 新版缓存记了 remoteAt（电脑写入时间），直接用它；升级前下载的老缓存没有这个字段，
  // 就回退用 downloadedAt（本机下载时刻）——老缓存是在电脑音频写入之后才下的，
  // 若当成版本 0 会让整本书每句都被判成「电脑更新了」，一按下载就全本重下。
  // 电脑后面真换音色重做时 at 会更新（晚于 downloadedAt），仍能正确触发替换。
  function cachedRemoteAt(item) {
    if (!item) return 0;
    const r = Number(item.remoteAt || 0);
    return r > 0 ? r : Number(item.downloadedAt || 0);
  }

  // 本次会话内的 Blob URL 缓存：同一句反复点朗读不再重复下载/解码，
  // 避免"已预合成但点开仍要等一下"的短暂延迟。切书/换音色时清空。
  const blobUrlCache = new Map();
  // 本机音频 hash → 实际存储 key（bookId|voice|hash）。拼本地清单时顺手建好，
  // 取音频按 hash 直接查到 key 单条读；不再每次 getAll 全表 find（切章首句卡点）。
  const localHashKey = new Map();
  function clearAudioCache() {
    blobUrlCache.forEach(url => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } });
    blobUrlCache.clear();
  }

  // 读取预合成音频为 Blob URL（便于 Audio 播放，规避跨域细节）。
  // 优先读本机已下载缓存（手机离线可播），其次会话内缓存，最后去电脑 8766 取。
  async function fetchAudioBlob(bookId, voice, hash) {
    // 与 load() 保持一致：本机缓存里的音色优先，避免用安卓音色 key 找不到音频。
    // 若调用方明确带上了合并清单里的真实音色，优先用它取文件——旧服务进程
    // 可能还没有 voice='*' 的 hash 全局兜底，用真实音色 key 才能取到那句音频。
    const useVoice = (voice && voice !== '*') ? voice : (activeVoice || voice);
    let cacheKey = localKey(bookId, useVoice, hash);
    let hit = blobUrlCache.get(cacheKey);
    // voice='*' 时真实存储 key 藏在索引里，直接查到，不再遍历整个缓存。
    const realKey = localHashKey.get((bookId || '') + '|' + hash);
    if (!hit && realKey) hit = blobUrlCache.get(realKey);
    if (hit) return hit;
    if (window.BookStore && window.BookStore.getPrebuilt) {
      try {
        // 优先按索引里的真实 key 单条读；没有索引才按当前音色 key 试。
        const readKey = realKey || cacheKey;
        let cached = await BookStore.getPrebuilt(readKey);
        if (cached && cached.blob) {
          const url = URL.createObjectURL(cached.blob);
          blobUrlCache.set(readKey, url);
          if (realKey) localHashKey.set((bookId || '') + '|' + hash, realKey);
          return url;
        }
      } catch (e) { /* 读缓存失败则回源 */ }
    }
    // voice='*' 时服务端 audio_path 按 hash 全局兜底，不受当前音色影响。
    let resp = await fetch(audioUrl(bookId, useVoice, hash)).catch(() => null);
    // 桌面端旧 exe 的 8765 音频路由只认「文件名正好等于 hash」，
    // 而清单里的音频多是「第N句_<hash>.mp3」，按 hash 会 404——明明有预合成
    // 却读不出来，朗读降级实时合成（切音色后听起来就是「用了新音色」）。
    // 新 exe 已修好匹配；这里再兜一层：8765 取不到就回退 8766（带真实音色）。
    if ((!resp || !resp.ok) && isDesktopShell()) {
      const realVoice = audioVoiceForHash(bookId, useVoice, hash);
      const fb = apiBase() + '/prebuilt/audio?bookId=' + encodeURIComponent(bookId || '') +
        '&voice=' + encodeURIComponent(realVoice || '') + '&hash=' + encodeURIComponent(hash || '');
      resp = await apiFetch(fb).catch(() => null);
    }
    if (!resp || !resp.ok) throw new Error('预合成音频读取失败');
    const fixed = await fixBlobType(await resp.blob());
    const url = URL.createObjectURL(fixed.blob);
    blobUrlCache.set(realKey || cacheKey, url);
    return url;
  }

  // 合并清单里某 hash 的真实合成音色（用于 8766 回退取文件）。
  // 合并清单 entries[h].voices 或 voice 记着是用哪个音色合的，优先取第一个。
  // 同一句被多个音色存过时选哪一份：优先用设置里当前选中的音色
  //（实时合成存进去的音色也进 voices 数组、照常参与），没有就取清单里最早那条。
  // '*' 是合并清单的占位值，不算真实音色。
  function pickVoice(entry) {
    const vs = ((entry && entry.voices) || ((entry && entry.voice) ? [entry.voice] : []) || [])
      .filter(v => v && v !== '*');
    let setting = '';
    try { setting = String((window.Settings && Settings.get && Settings.get().ttsVoice) || ''); } catch (e) { /* ignore */ }
    if (setting && vs.indexOf(setting) >= 0) return setting;
    if (vs.length) return vs[0];
    return setting;
  }
  function audioVoiceForHash(bookId, voice, hash) {
    try {
      const m = indexedManifest;
      const e = (m && m.entries && m.entries[hash]) || null;
      if (!e) return voice && voice !== '*' ? voice : '';
      const vs = (e.voices || (e.voice ? [e.voice] : [])).filter(v => v && v !== '*');
      if (vs.length) return pickVoice(e) || vs[0];
      return voice && voice !== '*' ? voice : '';
    } catch (e) { return voice && voice !== '*' ? voice : ''; }
  }

  // 清单条目 size 之和 = 这本书在电脑上占用的预合成存储空间
  function manifestBytes(manifest) {
    const entries = (manifest && manifest.entries) || {};
    let bytes = 0;
    Object.keys(entries).forEach(h => {
      const e = entries[h] || {};
      bytes += Number(e.size || 0);
    });
    return bytes;
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  // 本机已下载音频的条数 / 字节数 / hash 集合（手机端算本机占用和章节状态）
  async function localInfo(bookId, voice) {
    const empty = { count: 0, bytes: 0, hashes: new Set(), formats: {} };
    if (!window.BookStore || !BookStore.listPrebuilt) return empty;
    try {
      const list = await BookStore.listPrebuilt(voice === '*' ? localBookPrefix(bookId) : localPrefix(bookId, voice)) || [];
      // 同一句可能同时留有老 key(书|音色|hash) 和新 key(书|*|hash)：
      // 按 hash 去重，条数/字节/格式都只算每个 hash 一份，否则「已下载 2/1 句」会超 100%。
      const byHash = new Map();
      list.forEach(item => {
        if (!isCached(item)) return;
        const prev = byHash.get(item.hash);
        if (!prev || Number(item.downloadedAt || 0) >= Number(prev.downloadedAt || 0)) byHash.set(item.hash, item);
      });
      let bytes = 0;
      const formats = {};
      byHash.forEach(item => {
        bytes += Number(item.size || 0);
        // 旧缓存条目没有 format 字段时，从已存的 Blob MIME 反推，避免误显示成「其他格式」
        let f = item.format || '';
        if (!f && item.mime) {
          const byMime = { 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/flac': 'flac' };
          f = byMime[item.mime] || '';
        }
        f = f || 'bin';
        formats[f] = (formats[f] || 0) + 1;
      });
      return { count: byHash.size, bytes: bytes, hashes: new Set(byHash.keys()), formats: formats };
    } catch (e) { return empty; }
  }

  // 本机已下载的音频数量（当前书 + 音色）
  async function localCount(bookId, voice) {
    const info = await localInfo(bookId, voice);
    return info.count;
  }

  // 删除某本书的所有本机预合成缓存，并清掉与它相关的内存/持久化索引。
  // 不传 voice 时按 bookId 前缀一次清掉这本书的全部音色，避免换音色后留下残余音频。
  function invalidateManifests() {
    desktopRevision++;
    desktopManifests = desktopInflight = null;
    maCache.clear();
    aggCache = aggInflight = null;
  }
  function forgetBook(bookId) {
    if (!bookId) return;
    invalidateManifests();
    delete detectedVoices[bookId];
    delete voiceProbedAt[bookId];
    const ownerPrefix = (bookId || '') + '|';
    if (textMapOwner && textMapOwner.indexOf(ownerPrefix) === 0) {
      textMap = null;
      textEntries = [];
      textMapOwner = '';
      indexedManifest = null;
    }
    blobUrlCache.forEach((url, key) => {
      if (key.indexOf(ownerPrefix) === 0) {
        try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
        blobUrlCache.delete(key);
      }
    });
    try {
      const meta = readAutoMeta();
      let changed = false;
      Object.keys(meta).forEach(k => {
        if (k.indexOf(ownerPrefix) === 0) { delete meta[k]; changed = true; }
      });
      if (changed) writeAutoMeta(meta);
    } catch (e) { /* ignore */ }
    try {
      localStorage.removeItem(savedVoiceKey(bookId));
      const prefix = savedVoiceKey(bookId);
      Object.keys(localStorage).forEach(k => {
        if (k !== prefix && k.indexOf(prefix) === 0) localStorage.removeItem(k);
      });
    } catch (e) { /* ignore */ }
  }

  function excludedHashes(bookId) {
    return new Set(JSON.parse(localStorage.getItem('reader.pb.exclude.' + bookId) || '[]'));
  }
  const deleting = new Map(), deletionVersions = new Map();
  function deleteVersion(id) { return deletionVersions.get(id) || 0; }
  function deleteStatus(id) { return deleting.get(id) || ''; }
  const deletionCounts = new Map();
  function deleteCounts(id) { return deletionCounts.get(id); }
  function reportDelete(id, text, counts) {
    if (text && deleting.get(id) === text) return;
    if (text) deleting.set(id, text);
    else deleting.delete(id);
    if (counts) deletionCounts.set(id, counts);
    else deletionCounts.delete(id);
    window.dispatchEvent(new CustomEvent('reader-audio-delete', { detail: { id, text, counts } }));
  }
  function reportCounts(id, done, total) {
    if (!deleting.has(id) || !Number.isSafeInteger(total) || total <= 0 ||
        !Number.isSafeInteger(done) || done < 0 || done > total) return;
    const remaining = total - done;
    const percent = Math.floor(done * 100 / total);
    reportDelete(id, '正在删除离线语音，剩余 ' + remaining + ' / ' + total + ' 条（' + percent + '%）',
      { remaining, total, percent });
  }
  async function showDeleteComplete(id, total) {
    if (!deleting.has(id) || !Number.isSafeInteger(total) || total <= 0) return;
    reportDelete(id, '已删除 ' + total + ' 条离线语音（100%）',
      { remaining: 0, total, percent: 100, finished: true });
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  async function requestDeletion(id, route, body) {
    let active = true, timer;
    const poll = async () => {
      try {
        const response = await apiFetch(apiBase() + '/prebuilt/delete-progress?bookId=' +
          encodeURIComponent(id), { cache: 'no-store' }, 1500);
        if (response.status === 404) return;
        const progress = await response.json();
        if (!active) return;
        if (progress.stage === 'deleting') reportCounts(id, progress.done, progress.total);
        if (progress.stage === 'scanning') reportDelete(id, progress.total
          ? '正在统计，已找到 ' + progress.total + ' 条语音' : '正在统计待删除的语音…');
        if (progress.stage === 'stopping') reportDelete(id, '正在等待本书合成停止…');
      } catch (_) { /* 查询失败不影响删除请求 */ }
      if (active) timer = setTimeout(poll, 160);
    };
    if (deleting.has(id)) timer = setTimeout(poll, 60);
    try {
      return await fetch(apiBase() + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } finally {
      active = false;
      clearTimeout(timer);
    }
  }
  async function beginDelete(id) {
    if (!id || deleting.has(id)) return false;
    deletionVersions.set(id, deleteVersion(id) + 1);
    reportDelete(id, '正在删除离线语音，先停止本书任务…');
    // 先取消，按章核对共用句子的期间也不再合成。手机离线仍允许清本机。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await fetch(apiBase() + '/prebuilt/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookId: id }), signal: controller.signal
      });
      if (!res.ok) throw new Error('取消失败');
    } catch (e) {
      if (window.AndroidTTS && window.toast) window.toast('未能确认电脑任务已停止，继续清理手机语音');
    } finally { clearTimeout(timer); }
    reportDelete(id, '正在删除离线语音…');
    return true;
  }
  function endDelete(id) {
    invalidateManifests();
    reportDelete(id, '');
  }
  async function deleteLocalRows(id, rows) {
    const keys = rows.map(r => r.key).filter(Boolean);
    let removed = 0;
    reportCounts(id, 0, keys.length);
    for (let i = 0; i < keys.length; i += 500) {
      removed += await BookStore.deletePrebuilt(keys.slice(i, i + 500));
      reportCounts(id, removed, keys.length);
    }
    await showDeleteComplete(id, removed);
    return removed;
  }

  async function removeChapter(bookId, chapter, texts, shared, mobile) {
    let deleted = 0;
    if (mobile) {
      const wanted = new Set(texts), keep = new Set(shared);
      const rows = await BookStore.listPrebuilt(localBookPrefix(bookId));
      const hits = rows.filter(e => wanted.has(e.text) && !keep.has(e.text));
      const excluded = excludedHashes(bookId);
      hits.forEach(e => excluded.add(e.hash));
      localStorage.setItem('reader.pb.exclude.' + bookId, JSON.stringify(Array.from(excluded)));
      deleted = await deleteLocalRows(bookId, hits);
    } else {
      // 独立路由，旧服务不支持时绝不回退到整书删除。
      const resp = await requestDeletion(bookId, '/prebuilt/delete-chapter', {
        bookId, chapter: chapter.length === 1 ? chapter[0] : chapter, texts, shared
      });
      if (resp.status === 404) throw new Error('请重启电脑语音服务后再按章删除');
      const result = await resp.json();
      if (!resp.ok && result.error === '请选择一个章节' && chapter.length > 1)
        throw new Error('当前语音服务仅支持单章删除，请重启语音服务后重试');
      if (!resp.ok || !result.ok) throw new Error(result.error || '删除失败');
      deleted = result.deleted;
      await showDeleteComplete(bookId, result.audioDeleted);
    }
    forgetBook(bookId);
    return deleted;
  }

  async function removeLocal(bookId) {
    if (!bookId) return { removed: 0, bytes: 0 };
    const list = await BookStore.listPrebuilt(bookId + '|') || [];
    const bytes = list.reduce((sum, item) => sum + Number(item.size || 0), 0);
    const removed = await deleteLocalRows(bookId, list);
    forgetBook(bookId);
    markUserDeleted(bookId); // 记住是用户主动删的：后台自动下载不得把这本书的音频补回来
    return { removed, bytes };
  }

  // 删除电脑上这本书的全部预合成音频；不传 voice 时删除所有音色。
  // 删除书籍时由桌面端调用，手机端只清理本机缓存，避免误删电脑书库里的书。
  async function removeRemote(bookId, voice) {
    if (!bookId) return { removed: 0 };
    const resp = await requestDeletion(bookId, '/prebuilt/delete', { bookId, voice: voice || '' });
    if (!resp.ok) {
      let msg = 'HTTP ' + resp.status;
      try { const e = await resp.json(); msg = e.error || msg; } catch (_) {}
      throw new Error(msg);
    }
    const result = await resp.json();
    forgetBook(bookId);
    if (!result.ok) throw new Error(result.error || (result.errors || []).join('；') || '部分语音删除失败');
    await showDeleteComplete(bookId, result.audioDeleted);
    return result;
  }

  // 本机已下载音频对应的句子原文（手机端用于在正文划出可用句子）
  async function localTexts(bookId, voice) {
    if (!window.BookStore || !BookStore.listPrebuilt) return [];
    try {
      const list = await BookStore.listPrebuilt(voice === '*' ? localBookPrefix(bookId) : localPrefix(bookId, voice));
      const seen = new Set();
      const out = [];
      (list || []).forEach(item => {
        if (!isCached(item) || seen.has(item.hash)) return;
        seen.add(item.hash);
        const t = norm(item.text);
        if (t) out.push(t);
      });
      return out;
    } catch (e) { return []; }
  }

  // 下载取消开关：手动「取消下载」和后台自动下载共用一个，
  // 点一下就停在当前句，已经下好的保留。每次开始下载前 reset。
  let downloadCancelled = false;
  function resetDownloadCancel() { downloadCancelled = false; }
  function cancelDownload() { downloadCancelled = true; }

  // 把当前书在电脑上已合成好的音频下载到本机；每项 {hash,text,at,voice,voices}。
  // onProgress(done, total) 用于界面显示进度；返回 {downloaded, skipped, failed, total, cancelled}。
  async function downloadLocal(bookId, voice, entries, onProgress, automatic) {
    const version = deleteVersion(bookId);
    const interrupted = () => deleting.has(bookId) || version !== deleteVersion(bookId);
    if (interrupted() || (automatic && isUserDeleted(bookId)))
      return { downloaded: 0, replaced: 0, skipped: 0, failed: 0, cancelled: true };
    if (!automatic) localStorage.removeItem('reader.pb.exclude.' + bookId);
    clearUserDeleted(bookId); // 用户主动下载（含手动点下载）即撤销删除标记，恢复自动下载
    if (!window.BookStore || !BookStore.putPrebuilt) throw new Error('本机不支持离线音频缓存');
    const list = Array.isArray(entries) ? entries : [];
    let downloaded = 0, skipped = 0, failed = 0, replaced = 0, cancelled = false;
    // 一次扫描建索引：本机缓存统一按「书|*|hash」存，但老版本自动下载
    // 存过「书|音色|hash」，这里一起认，避免换 key 后同一句重复下载。
    const cachedByHash = new Map();
    const oldKeysByHash = new Map();
    try {
      const cached = await BookStore.listPrebuilt(localBookPrefix(bookId)) || [];
      cached.forEach(item => {
        if (!isCached(item)) return;
        const prev = cachedByHash.get(item.hash);
        if (!prev || Number(item.downloadedAt || 0) >= Number(prev.downloadedAt || 0)) cachedByHash.set(item.hash, item);
        const arr = oldKeysByHash.get(item.hash) || [];
        if (item.key) arr.push(item.key);
        oldKeysByHash.set(item.hash, arr);
      });
    } catch (e) { /* 读不到时就当本机没有 */ }
    for (let i = 0; i < list.length; i++) {
      if (downloadCancelled || interrupted()) { cancelled = true; break; }
      const item = list[i] || {};
      const h = item.hash;
      if (!h) continue;
      // 统一 key：手动/自动下载都存「书|*|hash」，同一本同一句只有一份。
      const key = localKey(bookId, '*', h);
      try {
        const old = cachedByHash.get(h);
        const remoteAt = Number(item.at || 0);
        const oldAt = cachedRemoteAt(old);
        // 本机已有且版本和电脑「最后那条」一致才跳过；电脑更新过就覆盖替换。
        // remoteAt=0（老清单没时间戳）时按老行为跳过，避免每次都重下。
        if (isCached(old) && (!remoteAt || oldAt >= remoteAt)) {
          skipped += 1;
          if (onProgress) onProgress(i + 1, list.length);
          continue;
        }
        // 取文件必须用这条音频的真实音色：合并清单里同一本书混了多个音色，
        // 旧 8766 不支持 voice='*' 全局兜底，直接拿 '*' 请求会全部 404。
        // 服务端 manifest-all 已把 voices 按写入时间从新到旧排好，先试即最新。
        const voices = [];
        const addVoice = v => { if (v && voices.indexOf(v) < 0) voices.push(v); };
        addVoice(item.voice);
        (item.voices || []).forEach(addVoice);
        if (voice && voice !== '*') addVoice(voice);
        if (voice === '*') addVoice('*');
        let resp = null;
        for (const v of voices) {
          try {
            const r = await fetch(audioUrl(bookId, v, h));
            if (r && r.ok) { resp = r; break; }
          } catch (e) { /* 试下一个音色 */ }
        }
        if (!resp) throw new Error('音频接口没有返回可用文件');
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const fixed = await fixBlobType(await resp.blob());
        if (!fixed.blob || fixed.blob.size < 100) throw new Error('音频为空');
        const saved = {
          key: key, bookId: bookId, voice: '*', hash: h,
          text: item.text || '', size: fixed.blob.size, blob: fixed.blob,
          format: fixed.format, mime: fixed.blob.type, downloadedAt: Date.now(),
          remoteAt: remoteAt, remoteVoice: item.voice || ''
        };
        if (interrupted() || downloadCancelled) { cancelled = true; break; }
        await BookStore.putPrebuilt(saved);
        // 同一句的老 key（书|音色|hash）一并删掉，从根上消除「一句两份」，
        // 否则本机条数会按条目数虚高、甚至出现「已下载 2/1 句」。
        const stale = (oldKeysByHash.get(h) || []).filter(k => k && k !== key);
        if (stale.length && BookStore.deletePrebuilt) {
          try { await BookStore.deletePrebuilt(stale); } catch (e2) { /* 删不掉也不影响播放 */ }
        }
        cachedByHash.set(h, saved);
        oldKeysByHash.set(h, [key]);
        downloaded += 1;
        if (isCached(old)) replaced += 1;
      } catch (e) {
        failed += 1;
        logDownloadError(h, e);
      }
      if (onProgress) onProgress(i + 1, list.length);
    }
    return { downloaded, skipped, failed, replaced, total: list.length, cancelled };
  }
  function logDownloadError(h, e) {
    try { console.warn('预合成音频下载失败 ' + h, e); } catch (_) {}
  }

  // ---- 手机端自动下载：电脑端有新预合成就增量拉到本机 ----
  const AUTO_KEY = 'reader.prebuilt.autoDownload';
  const AUTO_META = 'reader.prebuilt.autoMeta';   // 每本已同步到的 hash 水位（辅助跳过）
  const USER_DELETED_KEY = 'reader.prebuilt.userDeleted'; // 用户手动删过本机离线语音的书：自动下载跳过，避免删了又被补回
  let autoRunning = false;

  function readUserDeleted() {
    try { const a = JSON.parse(localStorage.getItem(USER_DELETED_KEY) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function markUserDeleted(bookId) {
    if (!bookId) return;
    try { const a = readUserDeleted(); if (a.indexOf(bookId) < 0) { a.push(bookId); localStorage.setItem(USER_DELETED_KEY, JSON.stringify(a)); } }
    catch (e) { /* ignore */ }
  }
  function clearUserDeleted(bookId) {
    if (!bookId) return;
    try { const a = readUserDeleted().filter(x => x !== bookId); localStorage.setItem(USER_DELETED_KEY, JSON.stringify(a)); }
    catch (e) { /* ignore */ }
  }
  function isUserDeleted(bookId) { return readUserDeleted().indexOf(bookId) >= 0; }

  function autoEnabled() {
    return isMobile() && localStorage.getItem(AUTO_KEY) !== '0';
  }
  function setAutoEnabled(on) {
    try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
  }
  function readAutoMeta() {
    try { return JSON.parse(localStorage.getItem(AUTO_META) || '{}') || {}; } catch (e) { return {}; }
  }
  function writeAutoMeta(obj) {
    try { localStorage.setItem(AUTO_META, JSON.stringify(obj)); } catch (e) { /* ignore */ }
  }

  // 列出本机书架已有书：id -> 书名。自动下载只覆盖这些书（避免把电脑全部书的音频都拉下来），
  // 通知里的书名也优先取这里的名字，保证和书架显示一致。
  async function localBookMap() {
    if (!window.BookStore || !BookStore.listBooks) return new Map();
    try { return new Map((await BookStore.listBooks()).filter(b => b && b.id).map(b => [b.id, String(b.name || '')])); }
    catch (e) { return new Map(); }
  }

  // 通知里只显示简短书名：本机书架有名字就用它；否则把「书名 -- 作者 -- 年份 -- 出版社 -- 哈希 -- 站点」
  // 这种 Anna's Archive 文件名砍到首段，别把整串原始文件名端出来。
  function briefBookName(bookId, rawName, localMap) {
    const localName = localMap && localMap.get(bookId);
    // 书架上的名字已经是探测过的干净名，直接首段截取即可，不再跑 cleanName
    // （它会把「大败局(Ⅰ+II 修订版 共2册)」里的「修订版」括号当广告尾巴删掉）。
    if (localName) return String(localName).split(/\s+--\s+/)[0].trim() || String(localName);
    let s = String(rawName || '').trim().split(/\s+--\s+/)[0].trim();
    if (window.BookTitle && BookTitle.cleanName) s = BookTitle.cleanName(s);
    return s || '新书';
  }

  // 扫描电脑端预合成，本机没这本书就先拉书（限量），再把新增音频增量下载到本机。
  // perBookLimit 限制每本每轮下载多少句；newBookLimit 限制每轮拉几本新书，避免一次占满流量。
  // 返回 {scanned, books, downloaded, replaced, failed, bytes, newBooks}。
  async function autoDownload(perBookLimit, newBookLimit, onNotice) {
    if (autoRunning || !autoEnabled()) return { scanned: 0, books: 0, downloaded: 0, replaced: 0, failed: 0, bytes: 0, newBooks: 0, cancelled: false };
    autoRunning = true;
    resetDownloadCancel();
    const notice = typeof onNotice === 'function' ? onNotice : () => {};
    const limit = Math.max(1, Number(perBookLimit) || 40);
    const bookCap = Math.max(0, Number(newBookLimit) === 0 ? 0 : (Number(newBookLimit) || 2));
    const out = { scanned: 0, books: 0, downloaded: 0, replaced: 0, failed: 0, bytes: 0, newBooks: 0, cancelled: false };
    let noticeStarted = false;
    const seenBooks = new Set();
    try {
      const resp = await fetch(apiBase() + '/prebuilt/list');
      if (!resp.ok) return out;
      const data = await resp.json();
      const remote = (data && data.books) || [];
      out.scanned = remote.length;
      const localMap = await localBookMap();
      const mine = new Set(localMap.keys());
      const meta = readAutoMeta();
      let metaChanged = false;

      // 电脑书库清单：用于把本机没有、但有预合成的书拉下来
      let remoteBooks = [];
      if (bookCap > 0 && window.Sync && Sync.listRemote) {
        try { remoteBooks = await Sync.listRemote(); } catch (e) { remoteBooks = []; }
      }
      const remoteById = new Map();
      remoteBooks.forEach(x => { if (x && x.id) remoteById.set(x.id, x); });

      for (const b of remote) {
        if (downloadCancelled) { out.cancelled = true; break; }
        if (!b || !b.bookId || seenBooks.has(b.bookId)) continue;
        if (isUserDeleted(b.bookId)) continue; // 用户手动删过本书的离线语音：不再自动下载补回
        seenBooks.add(b.bookId);
        const version = deleteVersion(b.bookId);
        if (deleting.has(b.bookId)) continue;
        const voice = b.voice || '';
        const hashes = Array.isArray(b.hashes) ? b.hashes : [];
        if (!hashes.length) continue;

        // 本机没有这本书：若电脑书库里有，且还没超过限量，就先下载书本体
        if (!mine.has(b.bookId)) {
          const rb = remoteById.get(b.bookId);
          if (!rb || out.newBooks >= bookCap) continue;
          try {
            if (window.Sync && Sync.downloadBook) {
              notice('book', { name: briefBookName(b.bookId, rb.name || b.bookName, localMap) });
              const saved = await Sync.downloadBook(rb);
              if (saved && saved.id) { mine.add(b.bookId); out.newBooks += 1; }
            }
          } catch (e) { /* 拉书失败则跳过这本书的音频 */ continue; }
        }

        // 缓存统一按整本书扫描（历史上有「书|音色|hash」的旧 key，也一并认）
        const have = new Map();
        try {
          const cached = await BookStore.listPrebuilt(localBookPrefix(b.bookId)) || [];
          cached.forEach(item => { if (item && item.hash) have.set(item.hash, item); });
        } catch (e) { /* 读不到当本机没有 */ }

        // 合并清单取每句时间最新的那条（含 at 和按新到旧排好的 voices），
        // 本机版本比它旧就补下并覆盖，不再"有 hash 就永远跳过"。
        let remoteEntries = {};
        try {
          const m = await manifestAll(b.bookId, voice);
          remoteEntries = (m && m.entries) || {};
        } catch (e) { /* 清单取不到时照常下载，只是不带原文/音色 */ }

        const excluded = excludedHashes(b.bookId);
        const pending = hashes.filter(h => h && !excluded.has(h)).filter(h => {
          const e = remoteEntries[h] || {};
          const at = Number(e.at || 0);
          const old = have.get(h);
          return !(isCached(old) && (!at || cachedRemoteAt(old) >= at));
        }).slice(0, limit);
        if (!pending.length) continue;
        if (downloadCancelled) { out.cancelled = true; break; }
        if (!noticeStarted) {
          noticeStarted = true;
          notice('start', { count: pending.length, name: briefBookName(b.bookId, b.bookName, localMap) });
        }
        out.books += 1;
        const entries = pending.map(h => {
          const e = remoteEntries[h] || {};
          const voices = Array.isArray(e.voices) ? e.voices.slice() : [];
          if (e.voice && voices.indexOf(e.voice) < 0) voices.unshift(e.voice);
          return { hash: h, text: e.text || '', at: Number(e.at || 0),
                   voice: voices[0] || '', voices: voices };
        });
        if (version !== deleteVersion(b.bookId)) continue;
        const r = await downloadLocal(b.bookId, '*', entries, null, true);
        out.downloaded += r.downloaded;
        out.replaced += r.replaced || 0;
        out.failed += r.failed;
        if (r.cancelled) { out.cancelled = true; break; }
        const newSaved = await localInfo(b.bookId, '*');
        out.bytes += newSaved.bytes;
        // 记录已同步水位（完成的 hash 数），下次只比差集，不重复下载
        const mk = b.bookId + '|*';
        if (!meta[mk] || meta[mk] !== newSaved.count) { meta[mk] = newSaved.count; metaChanged = true; }
      }
      if (metaChanged) writeAutoMeta(meta);
      notice('done', out);
      return out;
    } catch (e) {
      return out;
    } finally {
      autoRunning = false;
    }
  }

  // 当前书在电脑上已合成、但本机还没下载（或本机版本比电脑旧）的条目
  async function pendingLocal(bookId, voice, manifest) {
    const entries = (manifest && manifest.entries) || {};
    const have = new Map();
    if (window.BookStore && BookStore.listPrebuilt) {
      try {
        const cached = await BookStore.listPrebuilt(localBookPrefix(bookId));
        (cached || []).forEach(item => { if (item && item.hash) have.set(item.hash, item); });
      } catch (e) { /* ignore */ }
    }
    const out = [];
    Object.keys(entries).forEach(h => {
      const e = entries[h] || {};
      const at = Number(e.at || 0);
      const old = have.get(h);
      // 本机已有且和电脑「最后那条」版本一致才跳过；电脑更新过就重新下载替换。
      if (isCached(old) && (!at || cachedRemoteAt(old) >= at)) return;
      // 合并清单 voice='*' 时也必须带真实音色，下载接口按它取文件。
      // 服务端已按写入时间把 voices 排成"最新在前"，首位就是最后出现的那条。
      const voices = Array.isArray(e.voices) ? e.voices.slice() : [];
      if (e.voice && voices.indexOf(e.voice) < 0) voices.unshift(e.voice);
      out.push({ hash: h, text: e.text || '', duration: e.duration || 0, at: at,
        voices: voices, voice: voices[0] || '' });
    });
    return out;
  }

  return {
    norm, manifest, manifestAll, aggregate, list, summary, statusBooks, load, hashForText, hashesForText, canMatchText, isCoveredByNext, status, audioUrl, start, cancel, cancelBeacon,
    fetchAudioBlob, clearAudioCache, apiBase, localKey, localPrefix, localBookPrefix, localCount, localTexts, downloadLocal, pendingLocal,
    beginDelete, endDelete, deleteStatus, deleteVersion, deleteCounts,
    chapterInventory, invalidateManifests, removeLocal, removeRemote, removeChapter, normMatch, markUserDeleted, clearUserDeleted, isUserDeleted,
    manifestBytes, formatBytes, formatLabel, fixBlobType, localInfo,
    autoDownload, autoEnabled, setAutoEnabled, cancelDownload, resetDownloadCancel,
    remoteVoice, rememberVoice, resolvedVoice,
    loadedVoice, loadedSource, localVoice, localManifest, pickVoice
  };
})();
