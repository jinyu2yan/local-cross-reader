/* 整本书预合成：在电脑端（8766）把全书句子批量合成为 MP3，
   桌面与安卓端按句子文本匹配本地音频，未命中才走实时合成。 */
window.Prebuilt = (function () {
  function apiBase() {
    const s = window.Settings ? window.Settings.get() : {};
    const url = (s.localAiUrl || 'http://127.0.0.1:8766');
    return String(url).replace(/\/$/, '');
  }

  function norm(text) { return String(text == null ? '' : text).trim(); }
  // 文本「匹配」用的归一化：无条件转简体，与繁简显示开关无关。
  // 预合成清单通常是繁体原文合成的（entries[h].text 存繁体），而「转简体」开启后
  // 朗读单元 text 已是简体；如果匹配不归一，简体文本一句都命中不了清单，
  // 于是明明有下划线（下划线走 adapters.canonForMatch 已归一）却全程走实时合成，
  // 表现为「显示有预合成但朗读很慢」。建索引与查询都走这里，两边都归一到简体。
  function normMatch(text) {
    let s = norm(text).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim();
    if (window.ZhConvert && window.ZhConvert.toSimplified) {
      try { s = window.ZhConvert.toSimplified(s); } catch (e) { /* ignore */ }
    }
    return s;
  }
  function coreLen(s) { return String(s || '').replace(/\s+/g, '').length; }

  // 文本→hash 映射：manifest 里每条记录自带原文，前端无需自己算 hash
  let textMap = null;
  let textEntries = [];
  let textMapOwner = '';
  let indexedManifest = null;
  function addAlias(key, hash) {
    const k = normMatch(key);
    if (!k || textMap[k]) return;
    textMap[k] = hash;
    textEntries.push({ text: k, hash: hash });
  }
  function buildIndex(manifest, bookId, voice) {
    indexedManifest = manifest || null;
    textMap = Object.create(null);
    textEntries = [];
    textMapOwner = (bookId || '') + '|' + (voice || '');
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
  function hashForText(bookId, voice, text) {
    if (!textMap || textMapOwner !== (bookId || '') + '|' + (voice || '')) return null;
    const t = normMatch(text);
    if (!t) return null;
    if (textMap[t]) return textMap[t];
    const raw = norm(text);
    if (raw !== t && textMap[raw]) return textMap[raw];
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
      if (suffixHash) return suffixHash;
    }
    let best = null, bestDiff = Infinity;
    for (let i = 0; i < textEntries.length; i++) {
      const e = textEntries[i];
      const eLen = coreLen(e.text);
      if (tLen < 4 || eLen < 4) continue;
      // 长度相差超过 35% 视为不同句，避免小标题命中整段合并音频
      if (Math.max(tLen, eLen) / Math.min(tLen, eLen) > 1.35) continue;
      if (e.text.indexOf(t) >= 0 || t.indexOf(e.text) >= 0) {
        const diff = Math.abs(eLen - tLen);
        if (diff < bestDiff) { bestDiff = diff; best = e.hash; }
      }
    }
    return best;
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
      const resp = await fetch(apiBase() + '/prebuilt/list');
      if (!resp.ok) return '';
      const data = await resp.json();
      const matches = (data.books || []).filter(b => b && String(b.bookId) === String(bookId));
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
    const url = apiBase() + '/prebuilt/manifest?bookId=' + encodeURIComponent(bookId || '') +
      '&voice=' + encodeURIComponent(voice || '');
    try {
      const resp = await fetch(url);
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

  // 把这本书所有音色的预合成合成一份：换音色后仍能统计/播放已有音频。
  async function manifestAll(bookId, voice) {
    const url = apiBase() + '/prebuilt/manifest-all?bookId=' + encodeURIComponent(bookId || '') +
      '&voice=' + encodeURIComponent(voice || '');
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const data = await resp.json();
      return data.manifest || null;
    } catch (e) { return null; }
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
      for (const h of Object.keys(m.entries)) {
        if (!realHashes.has(h)) continue; // 只统计磁盘真实存在的音频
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
  async function aggregate(bookId, preferredVoice) {
    const [m, books] = await Promise.all([
      manifestAll(bookId, preferredVoice),
      list().catch(() => [])
    ]);
    const mine = (books || []).filter(b => b && String(b.bookId) === String(bookId || ''));
    const hashes = new Set();
    const formats = {};
    let bytes = 0;
    let missing = 0;
    const voices = [];
    mine.forEach(b => {
      if (b.voice && voices.indexOf(b.voice) < 0) voices.push(b.voice);
      (b.hashes || []).forEach(h => hashes.add(h));
      bytes += Number(b.bytes || 0);
      missing += Number(b.missing || 0);
      Object.keys(b.formats || {}).forEach(k => {
        formats[k] = (formats[k] || 0) + Number(b.formats[k] || 0);
      });
    });
    // 旧服务端没有 /prebuilt/manifest-all 路由，或返回的清单没有 voices 字段时，
    // 用每音色清单自行合并，确保 chapters 表能列出全部音色（不只看当前音色）。
    let manifest = m;
    const hasVoices = manifest && Object.keys(manifest.entries || {})
      .some(h => (manifest.entries[h].voices || []).length > 0);
    if (!hasVoices && mine.length) {
      try { manifest = await buildMergedManifest(bookId, mine, preferredVoice); } catch (e) { /* ignore */ }
    }
    return {
      manifest: manifest, hashes: hashes, bytes: bytes, formats: formats,
      voices: voices, missing: missing, done: hashes.size, books: mine
    };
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
        entries[item.hash] = {
          text: norm(item.text), duration: item.duration || 0,
          size: item.size || 0, file: 'local'
        };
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
      try {
        const books = await list();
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

  async function status(bookId, voice) {
    const idle = { state: 'idle', total: 0, done: 0, errors: 0 };
    const useVoice = resolvedVoice(bookId, voice);
    const url = apiBase() + '/prebuilt/status?bookId=' + encodeURIComponent(bookId || '') +
      '&voice=' + encodeURIComponent(useVoice || '');
    try {
      const resp = await fetch(url);
      if (!resp.ok) return idle;
      const st = await resp.json();
      // 用设置里的音色查不到时，探测电脑上真实的合成音色再查一次
      if ((!st || st.state === 'idle') && !detectedVoices[bookId]) {
        const rv = await remoteVoice(bookId);
        if (rv && rv !== useVoice) {
          const retry = await fetch(apiBase() + '/prebuilt/status?bookId=' + encodeURIComponent(bookId) +
            '&voice=' + encodeURIComponent(rv));
          if (retry.ok) return await retry.json();
        }
      }
      return st;
    } catch (e) { return idle; }
  }

  function audioUrl(bookId, voice, hash) {
    return apiBase() + '/prebuilt/audio?bookId=' + encodeURIComponent(bookId || '') +
      '&voice=' + encodeURIComponent(voice || '') + '&hash=' + encodeURIComponent(hash || '');
  }

  // 后端按磁盘真实文件统计的列表：done/bytes/hashes/formats 都只算确实存在的音频。
  // 手机和电脑统一用它显示，清单残留或换扩展名都不会让数字失真。
  async function list() {
    try {
      const resp = await fetch(apiBase() + '/prebuilt/list');
      if (!resp.ok) return [];
      const data = await resp.json();
      return (data && data.books) || [];
    } catch (e) { return []; }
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
  async function start(bookId, bookName, voice, rate, units, workers, persist, force) {
    const resp = await fetch(apiBase() + '/prebuilt/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookId: bookId, bookName: bookName, voice: voice, rate: rate, units: units,
        workers: Number(workers) || 2, persist: !!persist, force: !!force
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

  // 本次会话内的 Blob URL 缓存：同一句反复点朗读不再重复下载/解码，
  // 避免"已预合成但点开仍要等一下"的短暂延迟。切书/换音色时清空。
  const blobUrlCache = new Map();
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
    if (!hit && useVoice === '*') {
      // 本机可能按真实音色存过（自动下载）或按 * 存过（手动下载），按 hash 全局找一次
      for (const [k, v] of blobUrlCache) {
        if (k.indexOf(localBookPrefix(bookId)) === 0 && k.lastIndexOf('|' + hash) === k.length - hash.length - 1) {
          hit = v; cacheKey = k; break;
        }
      }
    }
    if (hit) return hit;
    if (window.BookStore && window.BookStore.getPrebuilt) {
      try {
        let cached = await BookStore.getPrebuilt(cacheKey);
        if ((!cached || !cached.blob) && useVoice === '*' && BookStore.listPrebuilt) {
          const all = await BookStore.listPrebuilt(localBookPrefix(bookId)) || [];
          const found = all.find(item => item && item.hash === hash && item.key);
          if (found) cached = await BookStore.getPrebuilt(found.key);
        }
        if (cached && cached.blob) {
          const url = URL.createObjectURL(cached.blob);
          blobUrlCache.set(cacheKey, url);
          return url;
        }
      } catch (e) { /* 读缓存失败则回源 */ }
    }
    // voice='*' 时服务端 audio_path 按 hash 全局兜底，不受当前音色影响。
    const resp = await fetch(audioUrl(bookId, useVoice, hash));
    if (!resp.ok) throw new Error('预合成音频读取失败');
    const fixed = await fixBlobType(await resp.blob());
    const url = URL.createObjectURL(fixed.blob);
    blobUrlCache.set(cacheKey, url);
    return url;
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
      let bytes = 0;
      const hashes = new Set();
      const formats = {};
      list.forEach(item => {
        if (!item || !item.hash) return;
        bytes += Number(item.size || 0);
        hashes.add(item.hash);
        // 旧缓存条目没有 format 字段时，从已存的 Blob MIME 反推，避免误显示成「其他格式」
        let f = item.format || '';
        if (!f && item.blob && item.blob.type) {
          const byMime = { 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/flac': 'flac' };
          f = byMime[item.blob.type] || '';
        }
        f = f || 'bin';
        formats[f] = (formats[f] || 0) + 1;
      });
      return { count: list.length, bytes: bytes, hashes: hashes, formats: formats };
    } catch (e) { return empty; }
  }

  // 本机已下载的音频数量（当前书 + 音色）
  async function localCount(bookId, voice) {
    if (!window.BookStore || !BookStore.listPrebuilt) return 0;
    try {
      const list = await BookStore.listPrebuilt(voice === '*' ? localBookPrefix(bookId) : localPrefix(bookId, voice));
      return (list || []).length;
    } catch (e) { return 0; }
  }

  // 删除某本书的所有本机预合成缓存，并清掉与它相关的内存/持久化索引。
  // 不传 voice 时按 bookId 前缀一次清掉这本书的全部音色，避免换音色后留下残余音频。
  function forgetBook(bookId) {
    if (!bookId) return;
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

  async function removeLocal(bookId) {
    if (!bookId) return { removed: 0, bytes: 0 };
    let list = [];
    if (window.BookStore && BookStore.listPrebuilt) {
      try { list = await BookStore.listPrebuilt((bookId || '') + '|') || []; } catch (e) { list = []; }
    }
    const bytes = list.reduce((sum, item) => sum + Number(item && item.size ? item.size : 0), 0);
    if (window.BookStore && BookStore.clearPrebuilt) {
      await BookStore.clearPrebuilt((bookId || '') + '|');
    }
    forgetBook(bookId);
    return { removed: list.length, bytes: bytes };
  }

  // 删除电脑上这本书的全部预合成音频；不传 voice 时删除所有音色。
  // 删除书籍时由桌面端调用，手机端只清理本机缓存，避免误删电脑书库里的书。
  async function removeRemote(bookId, voice) {
    if (!bookId) return { removed: 0 };
    const resp = await fetch(apiBase() + '/prebuilt/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookId: bookId, voice: voice || '' })
    });
    if (!resp.ok) {
      let msg = 'HTTP ' + resp.status;
      try { const e = await resp.json(); msg = e.error || msg; } catch (_) {}
      throw new Error(msg);
    }
    forgetBook(bookId);
    return await resp.json();
  }

  // 本机已下载音频对应的句子原文（手机端用于在正文划出可用句子）
  async function localTexts(bookId, voice) {
    if (!window.BookStore || !BookStore.listPrebuilt) return [];
    try {
      const list = await BookStore.listPrebuilt(voice === '*' ? localBookPrefix(bookId) : localPrefix(bookId, voice));
      return (list || []).map(item => norm(item && item.text)).filter(Boolean);
    } catch (e) { return []; }
  }

  // 把当前书在电脑上已合成好的音频下载到本机；每项 {hash,text}。
  // onProgress(done, total) 用于界面显示进度；返回 {downloaded, skipped, failed}。
  async function downloadLocal(bookId, voice, entries, onProgress) {
    if (!window.BookStore || !BookStore.putPrebuilt) throw new Error('本机不支持离线音频缓存');
    const list = Array.isArray(entries) ? entries : [];
    let downloaded = 0, skipped = 0, failed = 0;
    for (let i = 0; i < list.length; i++) {
      const item = list[i] || {};
      const h = item.hash;
      if (!h) continue;
      const key = localKey(bookId, voice, h);
      try {
        const old = await BookStore.getPrebuilt(key);
        if (old && old.blob) { skipped += 1; if (onProgress) onProgress(i + 1, list.length); continue; }
        const resp = await fetch(audioUrl(bookId, voice, h));
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const fixed = await fixBlobType(await resp.blob());
        if (!fixed.blob || fixed.blob.size < 100) throw new Error('音频为空');
        await BookStore.putPrebuilt({
          key: key, bookId: bookId, voice: voice, hash: h,
          text: item.text || '', size: fixed.blob.size, blob: fixed.blob,
          format: fixed.format, mime: fixed.blob.type, downloadedAt: Date.now()
        });
        downloaded += 1;
      } catch (e) {
        failed += 1;
        logDownloadError(h, e);
      }
      if (onProgress) onProgress(i + 1, list.length);
    }
    return { downloaded, skipped, failed, total: list.length };
  }
  function logDownloadError(h, e) {
    try { console.warn('预合成音频下载失败 ' + h, e); } catch (_) {}
  }

  // ---- 手机端自动下载：电脑端有新预合成就增量拉到本机 ----
  const AUTO_KEY = 'reader.prebuilt.autoDownload';
  const AUTO_META = 'reader.prebuilt.autoMeta';   // 每本已同步到的 hash 水位（辅助跳过）
  let autoRunning = false;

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

  // 列出本机书架已有书的 id（自动下载只覆盖这些书，避免把电脑全部书的音频都拉下来）
  async function localBookIds() {
    if (!window.BookStore || !BookStore.listBooks) return new Set();
    try { return new Set((await BookStore.listBooks()).map(b => b && b.id).filter(Boolean)); }
    catch (e) { return new Set(); }
  }

  // 扫描电脑端预合成，本机没这本书就先拉书（限量），再把新增音频增量下载到本机。
  // perBookLimit 限制每本每轮下载多少句；newBookLimit 限制每轮拉几本新书，避免一次占满流量。
  // 返回 {scanned, books, downloaded, failed, bytes, newBooks}。
  async function autoDownload(perBookLimit, newBookLimit, onNotice) {
    if (autoRunning || !autoEnabled()) return { scanned: 0, books: 0, downloaded: 0, failed: 0, bytes: 0, newBooks: 0 };
    autoRunning = true;
    const notice = typeof onNotice === 'function' ? onNotice : () => {};
    const limit = Math.max(1, Number(perBookLimit) || 40);
    const bookCap = Math.max(0, Number(newBookLimit) === 0 ? 0 : (Number(newBookLimit) || 2));
    const out = { scanned: 0, books: 0, downloaded: 0, failed: 0, bytes: 0, newBooks: 0 };
    let noticeStarted = false;
    try {
      const resp = await fetch(apiBase() + '/prebuilt/list');
      if (!resp.ok) return out;
      const data = await resp.json();
      const remote = (data && data.books) || [];
      out.scanned = remote.length;
      const mine = await localBookIds();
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
        if (!b || !b.bookId) continue;
        const voice = b.voice || '';
        const hashes = Array.isArray(b.hashes) ? b.hashes : [];
        if (!hashes.length) continue;

        // 本机没有这本书：若电脑书库里有，且还没超过限量，就先下载书本体
        if (!mine.has(b.bookId)) {
          const rb = remoteById.get(b.bookId);
          if (!rb || out.newBooks >= bookCap) continue;
          try {
            if (window.Sync && Sync.downloadBook) {
              notice('book', { name: rb.name || b.bookName || '' });
              const saved = await Sync.downloadBook(rb);
              if (saved && saved.id) { mine.add(b.bookId); out.newBooks += 1; }
            }
          } catch (e) { /* 拉书失败则跳过这本书的音频 */ continue; }
        }

        const prefix = localPrefix(b.bookId, voice);
        let have = new Set();
        try {
          const cached = await BookStore.listPrebuilt(prefix) || [];
          cached.forEach(item => have.add(item && item.hash));
        } catch (e) { have = new Set(); }

        // 用清单补齐每句的原文，供本机划出已下载的句子（下载 URL 只需 hash）
        let textByHash = {};
        try {
          const m = await manifest(b.bookId, voice);
          const entries = (m && m.entries) || {};
          hashes.forEach(h => { textByHash[h] = (entries[h] || {}).text || ''; });
        } catch (e) { /* 清单取不到时照常下载，只是不带原文 */ }

        const pending = hashes.filter(h => h && !have.has(h)).slice(0, limit);
        if (!pending.length) continue;
        if (!noticeStarted) {
          noticeStarted = true;
          notice('start', { count: pending.length, name: b.bookName || '' });
        }
        out.books += 1;
        const entries = pending.map(h => ({ hash: h, text: textByHash[h] || '' }));
        const r = await downloadLocal(b.bookId, voice, entries, null);
        out.downloaded += r.downloaded;
        out.failed += r.failed;
        const newSaved = await localInfo(b.bookId, voice);
        out.bytes += newSaved.bytes;
        // 记录已同步水位（完成的 hash 数），下次只比差集，不重复下载
        const mk = b.bookId + '|' + voice;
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

  // 当前书在电脑上已合成、但本机还没下载的条目
  async function pendingLocal(bookId, voice, manifest) {
    const entries = (manifest && manifest.entries) || {};
    const have = new Set();
    if (window.BookStore && BookStore.listPrebuilt) {
      try {
        const cached = await BookStore.listPrebuilt(voice === '*' ? localBookPrefix(bookId) : localPrefix(bookId, voice));
        (cached || []).forEach(item => have.add(item && item.hash));
      } catch (e) { /* ignore */ }
    }
    const out = [];
    Object.keys(entries).forEach(h => {
      if (!have.has(h)) out.push({ hash: h, text: (entries[h] || {}).text || '', duration: (entries[h] || {}).duration || 0 });
    });
    return out;
  }

  return {
    norm, manifest, manifestAll, aggregate, list, load, hashForText, isCoveredByNext, status, audioUrl, start, cancel, cancelBeacon,
    fetchAudioBlob, clearAudioCache, apiBase, localKey, localPrefix, localBookPrefix, localCount, localTexts, downloadLocal, pendingLocal,
    removeLocal, removeRemote,
    manifestBytes, formatBytes, formatLabel, fixBlobType, localInfo,
    autoDownload, autoEnabled, setAutoEnabled,
    remoteVoice, rememberVoice, resolvedVoice,
    loadedVoice, loadedSource, localVoice, localManifest
  };
})();
