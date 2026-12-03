/* 朗读引擎：本地 AI 自然语音(sherpa-onnx) / Windows SAPI / Android TTS / 浏览器语音 / 自定义接口 */
window.TTS = (function () {
  let units = [];
  let index = 0;
  let playing = false;
  let paused = false;
  let currentId = 0;
  // 播放代次：stop/重新 play 时递增，作废上一次 play 里还在异步等预合成清单的回调。
  // 否则「停止后马上又点开始」时，两次 play 的回调都会 speakCurrent，抢同一个游标，
  // 前一次的 id 随即被后一次盖掉、回调全被忽略，表现为卡住不动、不知道读哪句。
  let playGeneration = 0;
  let currentUtterance = null;
  let currentAudio = null;
  // 命中旧断句音频时，该音频已读掉同一旧整句拆出的多个新短句；
  // 播完后要跳过的句数（下一句开始时消费）。
  let legacySkip = 0;
  // 实际发声通道。engine() 返回的是"配置的引擎"，AI 失败回退后两者会不一致，
  // 暂停/恢复必须按真正发声的通道来操作，否则点暂停会只对空的 HTML Audio 生效。
  let activeChannel = null;
  let info = {};
  let cachedVoices = [];
  let localAiReady = false;
  let localAiChecked = false;
  let localAiRetryTimer = null;
  let lastDiagError = '';
  let lastRetryLogAt = 0;

  // 预合成音频播放加速：独立于合成语速，改这个不会重做音频，只改 HTMLAudio.playbackRate。
  function playbackRateValue() {
    const v = Number((Settings.get() || {}).playbackRate || 100);
    return Math.max(0.5, Math.min(8, v / 100));
  }
  function applyPlaybackRate() {
    if (!currentAudio) return;
    try { currentAudio.playbackRate = playbackRateValue(); } catch (e) { /* 某些 WebView 不支持时忽略 */ }
  }

  // 诊断日志：记录每一步的实际结果，用户可一键复制发回排查
  const diagLog = [];
  function diag(level, msg) {
    const now = new Date();
    const stamp = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0') + ' ' + String(now.getHours()).padStart(2, '0') + ':' +
      String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0');
    const line = '[' + stamp + '][' + level + '] ' + msg;
    diagLog.push(line);
    if (diagLog.length > 300) diagLog.shift();
    if (level === 'ERR') lastDiagError = msg;
    try { console.log('[TTS] ' + line); } catch (e) { /* ignore */ }
  }
  function errText(err) {
    if (!err) return '未知错误';
    return (err.name || 'Error') + ': ' + (err && err.message ? err.message : String(err));
  }
  async function responseDetail(resp) {
    let body = '';
    try { body = (await resp.text()).slice(0, 500); } catch (e) { body = '<读取响应失败: ' + errText(e) + '>'; }
    return 'HTTP ' + resp.status + ' ' + (resp.statusText || '') + ' 响应=' + body;
  }

  const callbacks = {
    onStart: () => {},
    onEnd: () => {},
    onChapterBoundary: () => {},
    onFinish: () => {},
    onStatus: () => {},
    onError: () => {},
    onNotice: () => {},
    // 当前句播放进度（0~1）。仅音频渠道有可靠进度；用于长句跨页时按字数比例提前翻页。
    onProgress: () => {}
  };

  function isWebViewWin() {
    return !!(window.chrome && window.chrome.webview && window.__READER_PLATFORM__ === 'win');
  }

  function localAiBase() {
    const mobile = Settings.isMobile && Settings.isMobile();
    const fallback = mobile ? Settings.mobileBase() : 'http://127.0.0.1:8766';
    let url = Settings.get().localAiUrl || '';
    // 手机上残留的 127.0.0.1 指向手机自己，自动改回默认电脑地址。
    if (mobile && /^https?:\/\/127\.0\.0\.1(?::\d+)?\/?$/i.test(url)) url = '';
    return (url || fallback).replace(/\/$/, '');
  }

  function engine() {
    // 手机端不连服务器做实时合成：引擎恒为安卓系统语音。
    // 预合成命中时在 speakCurrent 里单独优先处理，不受这里影响。
    if (window.AndroidTTS || (Settings.isMobile && Settings.isMobile())) return 'android';
    const selected = Settings.get().ttsEngine;
    if (selected === 'auto') {
      // 探测未完成时先按 AI 处理：speakWithLocalAi 会等待探测结果再决定用 AI 还是回退。
      // 否则页面刚打开时的一点朗读会直接落到系统语音，之后再也不会尝试 AI。
      if (localAiReady || !localAiChecked) return 'local-ai';
      if (isWebViewWin()) return 'windows';
      if (window.AndroidTTS) return 'android';
      return 'system';
    }
    if (selected === 'local-ai') return 'local-ai';
    if (selected === 'windows' && isWebViewWin()) return 'windows';
    if (selected === 'android' && window.AndroidTTS) return 'android';
    if (selected === 'ai' && Settings.get().aiUrl) return 'ai';
    return 'system';
  }

  // 探测本地 AI 语音服务是否可用。
  // 服务加载模型需要约 2-3 秒，页面刚打开时往往还没就绪，因此失败后启动后台定时重试。
  function checkLocalAi() {
    const url = localAiBase() + '/health';
    return fetch(url, { method: 'GET' })
      .then(resp => {
        if (!resp.ok) return responseDetail(resp).then(d => { throw new Error(d); });
        return resp.json().then(data => {
          localAiReady = !!(data && data.ok);
          localAiChecked = true;
          diag('INFO', '探测 ' + url + ' 成功: ' + JSON.stringify(data).slice(0, 300));
          if (localAiReady && engine() === 'local-ai') requestVoices();
          if (localAiReady) { stopLocalAiRetry(); prewarm(); }
          else startLocalAiRetry();
          return localAiReady;
        });
      })
      .catch(err => {
        localAiReady = false;
        localAiChecked = true;
        diag('ERR', '探测 ' + url + ' 失败: ' + errText(err));
        startLocalAiRetry();
        return false;
      });
  }

  // 后台每 2 秒重试一次探测，直到服务就绪（服务可能在阅读器之后才启动）。
  function startLocalAiRetry() {
    if (localAiRetryTimer) return;
    localAiRetryTimer = setInterval(() => {
      if (localAiReady) { stopLocalAiRetry(); return; }
      fetch(localAiBase() + '/health', { method: 'GET' })
        .then(resp => { if (!resp.ok) throw new Error('status'); return resp.json(); })
        .then(data => {
          if (data && data.ok) {
            localAiReady = true;
            stopLocalAiRetry();
            if (engine() === 'local-ai') requestVoices();
            diag('INFO', '后台重试探测成功，AI 自然语音已就绪');
            callbacks.onStatus('AI 自然语音已就绪');
            prewarm();
            if (window.readerVoicesUpdated) window.readerVoicesUpdated();
          }
        })
        .catch(err => {
          // 重试期间避免刷屏，每分钟最多记一条
          if (Date.now() - lastRetryLogAt > 60000) {
            lastRetryLogAt = Date.now();
            diag('ERR', '后台重试探测失败: ' + errText(err));
          }
        });
    }, 2000);
  }

  function stopLocalAiRetry() {
    if (localAiRetryTimer) { clearInterval(localAiRetryTimer); localAiRetryTimer = null; }
  }

  function postNative(message) {
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.postMessage(message);
    }
  }

  function nextId() {
    currentId += 1;
    return String(currentId);
  }

  function finish(statusText) {
    playing = false;
    paused = false;
    callbacks.onStatus(statusText || '已完成');
    callbacks.onFinish(info);
  }

  function chunkDone(id) {
    if (!playing || id !== String(currentId)) return;
    const cur = units[index];
    if (cur) callbacks.onEnd(cur, index);
    // 命中旧整句音频时，这段音频一次读掉了同一旧整句拆出的多个新短句。
    // 把仍在同组内的后续短句一并标为已读并跳过，避免重复朗读。
    let skip = legacySkip;
    legacySkip = 0;
    if (skip > 0 && cur) {
      let actual = 0;
      for (let k = 1; k <= skip && index + k < units.length; k += 1) {
        const covered = units[index + k];
        if (!covered || covered.chapter !== cur.chapter ||
            !cur.legacyGroup || covered.legacyGroup !== cur.legacyGroup) break;
        callbacks.onEnd(covered, index + k);
        actual += 1;
      }
      skip = actual;
    }
    index += 1 + skip;
    if (index >= units.length) {
      finish();
      return;
    }
    const nextUnit = units[index];
    // 勾选「只朗读当前一章」时，本章最后一句读完就停：不触发跨章切章，
    // 也不让上层 autoContinue 接下一章。游标停在下一章首句，再点朗读从下一章开始。
    if (cur && nextUnit && cur.chapter !== nextUnit.chapter &&
        Settings.get && Settings.get().onlyCurrentChapter) {
      diag('INFO', '已按「只朗读当前一章」在第 ' + cur.chapter + ' 章末尾停止');
      clearAudioCache();  // 释放可能已预取的下一章音频，避免后台还占着解码资源
      finish('本章已读完（已停止）');
      return;
    }
    // 朗读队列预载了下一章：到章边界先让前端切章并定位，再继续读下一句。
    // 下一章音频此时已在预合成队列里，切章无需等待接口。
    if (cur && nextUnit && cur.chapter !== nextUnit.chapter) {
      diag('INFO', '朗读跨章：第 ' + cur.chapter + ' 章 → 第 ' + nextUnit.chapter + ' 章（下一章音频已提前缓存）');
      Promise.resolve()
        .then(() => callbacks.onChapterBoundary(nextUnit.chapter, index,
          nextUnit.localIndex !== undefined ? nextUnit.localIndex : 0))
        .catch(err => diag('ERR', '跨章切换失败: ' + errText(err)))
        .then(() => {
          if (playing && id === String(currentId) && !paused) speakCurrent();
        });
      return;
    }
    if (!paused) speakCurrent();
  }

  function speakWithSystem(unit, id) {
    if (!('speechSynthesis' in window)) {
      callbacks.onError('当前环境不支持本地语音');
      stop();
      return;
    }
    activeChannel = 'system';
    const settings = Settings.get();
    const utterance = new SpeechSynthesisUtterance(unit.text);
    const all = window.speechSynthesis.getVoices();
    const chosen = all.find(v => v.name === settings.ttsVoice || v.voiceURI === settings.ttsVoice);
    if (chosen) utterance.voice = chosen;
    utterance.lang = chosen ? chosen.lang : 'zh-CN';
    utterance.rate = Math.max(0.1, Math.min(10, settings.rate / 100));
    utterance.pitch = Math.max(0, Math.min(2, settings.pitch / 100));
    utterance.onend = () => chunkDone(id);
    utterance.onerror = () => chunkDone(id);
    currentUtterance = utterance;
    window.speechSynthesis.speak(utterance);
  }

  function speakWithWindows(unit, id) {
    activeChannel = 'windows';
    const settings = Settings.get();
    postNative({
      type: 'tts-speak',
      id,
      text: unit.text,
      voice: settings.ttsVoice,
      rate: settings.rate,
      pitch: settings.pitch
    });
  }

  function speakWithAndroid(unit, id) {
    activeChannel = 'android';
    const settings = Settings.get();
    try {
      window.AndroidTTS.speak(unit.text, id, settings.ttsVoice, settings.rate, settings.pitch);
    } catch (e) {
      callbacks.onError('安卓朗读调用失败：' + e.message);
      stop();
    }
  }

  // 预合成缓冲：播放当前句时后台连续合成后面几句，句间无需等待接口返回
  const audioCache = new Map();
  // 实时朗读向前预合成 5 句（共 6 句在手），缓存再留几句余量。
  // 本地 AI 合成一句要几百毫秒，只预取 2 句时网络/服务稍慢就会在句间卡住；
  // 6 句约几 MB 音频，内存代价很小，足够跨过一次服务抖动。
  const PREFETCH_AHEAD = 5;
  const AUDIO_CACHE_KEEP = PREFETCH_AHEAD + 4;

  // 整本书预合成：当前书/音色的 manifest，命中则直接播本地 MP3，不再实时合成
  let prebuiltManifest = null;
  let prebuiltKey = '';
  let prebuiltLoading = null;
  const prebuiltFailed = new Set();   // 读取失败的 hash，本次会话内不再重试
  function currentPrebuiltKey() {
    const s = Settings.get();
    // 预合成音频已把语速/语调写进文件，清单与当前播放设置无关；
    // key 里不能带 rate，否则调语速会反复重载清单。
    // 音色用设置值（与 refreshPrebuilt 加载时一致），loadedVoice 只用于算 hash。
    // 同时带上 Prebuilt 当前实际索引的音色（手机端合并后是 '*'），
    // 电脑新增诗歌剧音色时 key 会变化，配合强制刷新能立刻看到新音频。
    const pv = (window.Prebuilt && Prebuilt.loadedVoice && Prebuilt.loadedVoice()) || '';
    return (info.bookId || '') + '|' + (Settings.get().ttsVoice || '') + '|' + pv;
  }
  // 预合成实际使用的音色：手机端以本机已下载缓存为准，
  // 不能拿设置里的安卓音色去找电脑端 GPT 音色合成的 MP3。
  function prebuiltVoice() {
    return (window.Prebuilt && Prebuilt.loadedVoice && Prebuilt.loadedVoice()) ||
      Settings.get().ttsVoice;
  }
  // 按当前朗读文本查预合成音频（清单自带原文，前端只做文本匹配）。
  // 断句规则升级后新短句可能没有独立音频，此时回退到它所属的「旧整句」
  // （unit.legacyText）——旧清单里的音频就是按那套断句生成的，仍能命中。
  function prebuiltHashFor(text, legacyText) {
    if (!window.Prebuilt || !info.bookId) return null;
    const h = Prebuilt.hashForText(info.bookId, prebuiltVoice(), text);
    if (h) return h;
    if (legacyText && legacyText !== text) {
      return Prebuilt.hashForText(info.bookId, prebuiltVoice(), legacyText);
    }
    return null;
  }
  function hasPrebuilt(text, legacyText) {
    const h = prebuiltHashFor(text, legacyText);
    return !!(h && !prebuiltFailed.has(h) && prebuiltManifest &&
      (prebuiltManifest.entries || {})[h]);
  }
  // 新短句是否靠 legacyText 才命中（自身无独立音频）——命中旧整句音频时
  // 这段音频已经把同一整句拆出的其它短句一起读了，播完要跳过它们。
  function isLegacyHit(unit) {
    const text = unit && unit.text, legacyText = unit && unit.legacyText;
    if (!legacyText || legacyText === text) return false;
    if (!window.Prebuilt || !info.bookId) return false;
    return !Prebuilt.hashForText(info.bookId, prebuiltVoice(), text) &&
      !!Prebuilt.hashForText(info.bookId, prebuiltVoice(), legacyText);
  }
  // 预合成音频是已生成好的本地 MP3，默认只要有就优先播放：
  // 不比对当前语速/语调设置，也不受引擎选择影响（文件里的声音是固定的）。
  // 用户若在朗读设置勾选「已有预合成也用当前新音色朗读」，则忽略预合成、
  // 走实时合成按当前音色重新生成，便于试听换音色效果。
  function prefersPrebuilt() {
    return !(Settings.get().forceFreshVoice === true);
  }
  // 加载/刷新预合成清单；切书、切音色、合成完成后调用
  function refreshPrebuilt(force) {
    if (!window.Prebuilt || !info.bookId) return Promise.resolve(null);
    const s = Settings.get();
    const key = currentPrebuiltKey();
    if (!force && key === prebuiltKey && prebuiltManifest) return Promise.resolve(prebuiltManifest);
    prebuiltKey = key;
    if (prebuiltLoading) return prebuiltLoading;
    prebuiltLoading = Prebuilt.load(info.bookId, s.ttsVoice)
      .then(m => {
        prebuiltManifest = m || null;
        if (m) diag('INFO', '已加载整本书预合成清单：' + Object.keys(m.entries || {}).length + ' 句（直接播放本地 MP3）');
        return prebuiltManifest;
      })
      .catch(() => { prebuiltManifest = null; return null; })
      .finally(() => { prebuiltLoading = null; });
    return prebuiltLoading;
  }

  function audioCacheKey(i) {
    const s = Settings.get();
    // 跨章队列里不同章的句索引可能相同，缓存键必须带章节，避免串音
    const u = units[i];
    const chapter = u && u.chapter !== undefined ? u.chapter :
      (info.chapter !== undefined ? info.chapter : '');
    return i + '|' + chapter + '|' + s.ttsEngine + '|' + s.ttsVoice + '|' +
      s.rate + '|' + s.pitch + '|' + (s.forceFreshVoice ? 'fresh' : 'pb') + '|' + localAiBase();
  }

  function releaseAudioEntry(entry) {
    if (!entry) return;
    try { if (entry.controller) entry.controller.abort(); } catch (e) { /* ignore */ }
    try {
      if (entry.audio) {
        entry.audio.onended = null;
        entry.audio.onerror = null;
        entry.audio.pause();
        entry.audio.src = '';
        if (entry.audio.load) entry.audio.load();
      }
    } catch (e) { /* ignore */ }
  }

  function clearAudioCache() {
    audioCache.forEach(entry => releaseAudioEntry(entry));
    audioCache.clear();
  }

  function pruneAudioCache() {
    try {
      const keys = Array.from(audioCache.keys());
      if (keys.length <= AUDIO_CACHE_KEEP) return;
      keys.forEach(key => {
        const n = parseInt(key.split('|')[0], 10);
        if (n < index - 1 || n > index + AUDIO_CACHE_KEEP) {
          const entry = audioCache.get(key);
          releaseAudioEntry(entry);
          audioCache.delete(key);
        }
      });
    } catch (e) { /* ignore */ }
  }

  function prepareAudio(i) {
    const unit = units[i];
    if (!unit) return Promise.reject(new Error('没有可朗读的内容'));
    const key = audioCacheKey(i);
    const existing = audioCache.get(key);
    if (existing) return existing.promise;

    const settings = Settings.get();
    const payload = { text: unit.text, voice: settings.ttsVoice, rate: settings.rate, pitch: settings.pitch };
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const entry = { controller: controller, audio: null, prebuilt: false };
    // 整本书预合成命中：直接读取本地 MP3，跳过实时合成。
    // 关键：不再用 engine() 判定——AI 探测失败回退到系统语音时 engine() 不是
    // local-ai，但本地 MP3 依旧存在，仍应优先播放，无需 AI 服务参与。
    const usePrebuilt = hasPrebuilt(unit.text, unit.legacyText) && prefersPrebuilt();
    if (usePrebuilt) {
      const h = prebuiltHashFor(unit.text, unit.legacyText);
      // 合并清单的这句可能由任意音色合成，优先用清单里记的真实音色取文件；
      // 只有清单没记音色时才回退到 '*'（服务端按 hash 全局兜底）。
      const pe = (prebuiltManifest.entries || {})[h] || {};
      const realVoices = (pe.voices || (pe.voice ? [pe.voice] : [])).filter(v => v && v !== '*');
      entry.promise = Prebuilt.fetchAudioBlob(info.bookId, realVoices[0] || prebuiltVoice(), h)
        .then(blobUrl => {
          const audio = new Audio(blobUrl);
          audio.preload = 'auto';
          try { audio.load(); } catch (e) { /* ignore */ }
          entry.audio = audio;
          entry.src = blobUrl;
          entry.prebuilt = true;
          entry.duration = (prebuiltManifest.entries[h] || {}).duration;
          pruneAudioCache();
          diag('INFO', '第 ' + i + ' 句命中整本书预合成音频，直接播放本地 MP3');
          return entry;
        })
        .catch(err => {
          if (audioCache.get(key) === entry) audioCache.delete(key);
          releaseAudioEntry(entry);
          diag('WARN', '预合成音频读取失败，回退实时合成: ' + errText(err));
          prebuiltFailed.add(h);
          return prepareAudio(i);
        });
      audioCache.set(key, entry);
      return entry.promise;
    }
    entry.promise = fetch(localAiBase() + '/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    })
      .then(resp => {
        if (!resp.ok) return responseDetail(resp).then(d => { throw new Error(d); });
        return resp.json();
      })
      .then(data => {
        let src = data.audioUrl || '';
        if (!src && data.audio) {
          // GPT-SoVITS 可能返回 mp3，按服务端给出的真实 MIME 播放
          const mime = data.mime || 'audio/wav';
          src = 'data:' + mime + ';base64,' + String(data.audio).replace(/^data:[^;]+;base64,/, '');
        }
        if (!src) throw new Error('接口未返回音频，响应=' + JSON.stringify(data).slice(0, 300));
        // 提前创建并 load Audio，让浏览器边播放当前句边解码下一句
        const audio = new Audio(src);
        audio.preload = 'auto';
        try { audio.load(); } catch (e) { /* ignore */ }
        entry.audio = audio;
        entry.src = src;
        entry.duration = data.duration;
        pruneAudioCache();
        return entry;
      })
      .catch(err => {
        if (audioCache.get(key) === entry) audioCache.delete(key);
        releaseAudioEntry(entry);
        throw err;
      });
    audioCache.set(key, entry);
    return entry.promise;
  }

  // 连续预取后两句：当前句合成请求发出后立刻按 下一句 → 下下句 的顺序后台合成，
  // 不等当前句播放，句间无需等待接口返回。
  function prefetchNext() {
    if (engine() !== 'local-ai' || !localAiReady) return;
    const onlyCurrent = !!(Settings.get && Settings.get().onlyCurrentChapter);
    const cur = units[index];
    for (let step = 1; step <= PREFETCH_AHEAD; step += 1) {
      const next = index + step;
      if (next >= units.length) break;
      // 只读当前章时不提前合成下一章，省算力也避免读到章外
      if (onlyCurrent && cur && units[next] && cur.chapter !== undefined &&
          units[next].chapter !== undefined && cur.chapter !== units[next].chapter) break;
      if (audioCache.has(audioCacheKey(next))) continue;
      prepareAudio(next).then(() => {
        diag('INFO', '已预合成第 ' + next + ' 句（提前 ' + step + ' 句），可无缝衔接');
      }).catch(err => {
        diag('WARN', '预合成第 ' + next + ' 句失败: ' + errText(err));
      });
    }
  }

  // 首句预热：打开书籍/恢复位置、或 AI 服务就绪后，按 当前句 → 下一句 → 下下句
  // 顺序提前合成三句。这样点“开始朗读”时第一句直接命中缓存，不必现等模型合成。
  function prewarm(startIndex) {
    if (playing || engine() !== 'local-ai' || !localAiReady || !units.length) return;
    const base = (typeof startIndex === 'number') ? startIndex : index;
    // 当前句优先，再依次下一句、下下句
    const order = [base];
    const onlyCurrent = !!(Settings.get && Settings.get().onlyCurrentChapter);
    const baseUnit = units[base];
    for (let step = 1; step <= PREFETCH_AHEAD; step += 1) {
      if (base + step >= units.length) break;
      if (onlyCurrent && baseUnit && units[base + step] && baseUnit.chapter !== undefined &&
          units[base + step].chapter !== undefined && baseUnit.chapter !== units[base + step].chapter) break;
      order.push(base + step);
    }
    order.forEach((n, pos) => {
      if (audioCache.has(audioCacheKey(n))) return;
      prepareAudio(n).then(() => {
        diag('INFO', '预热第 ' + n + ' 句完成（顺序 ' + (pos + 1) + '/' + order.length + '）');
      }).catch(err => {
        diag('WARN', '预热第 ' + n + ' 句失败: ' + errText(err));
      });
    });
  }

  // 切换音色时丢弃旧音色的预合成；当前正在播放的句子不中断，下一句立即按新音色重新渲染。
  function clearUpcomingAudio() {
    audioCache.forEach((entry, key) => {
      const n = parseInt(String(key).split('|')[0], 10);
      const isCurrentAudio = !!currentAudio && entry.audio === currentAudio;
      if (n > index && !isCurrentAudio) {
        releaseAudioEntry(entry);
        audioCache.delete(key);
      }
    });
  }

  function voiceChanged() {
    clearUpcomingAudio();
    prebuiltFailed.clear();
    refreshPrebuilt(true);
    if (!playing) return;
    if (engine() !== 'local-ai' || !localAiReady) return;
    diag('INFO', '音色切换为 ' + Settings.get().ttsVoice + '，已丢弃旧预合成并按新音色渲染下一句');
    prefetchNext();
  }

  function playPreparedAudio(entry, id) {
    const audio = entry.audio;
    activeChannel = engine() === 'ai' ? 'ai' : 'local-ai';
    currentAudio = audio;
    audio.onended = () => chunkDone(id);
    // 播放进度：按页模式下长句跨两页时，让正文按字数比例提前翻到下一页。
    // 用真实音频时间比，倍速播放同样准确；时长未知时不报。
    audio.ontimeupdate = () => {
      if (!playing || paused || id !== String(currentId)) return;
      const d = audio.duration;
      if (!d || !isFinite(d) || d <= 0) return;
      const ratio = Math.max(0, Math.min(1, audio.currentTime / d));
      callbacks.onProgress(ratio);
    };
    audio.onerror = () => {
      const mediaError = audio.error ? ('code=' + audio.error.code + ' ' + (audio.error.message || '')) : '未知媒体错误';
      const msg = 'AI 音频播放失败：' + mediaError + ' src=' + String(entry.src || '').slice(0, 120);
      diag('ERR', msg);
      callbacks.onError(msg);
      stop();
    };
    try { audio.currentTime = 0; } catch (e) { /* ignore */ }
    applyPlaybackRate();
    const p = audio.play();
    if (!p || !p.catch) return Promise.resolve();
    return p.catch(err => { throw new Error('调用音频播放失败: ' + errText(err)); });
  }

  function speakWithLocalAi(unit, id) {
    const settings = Settings.get();
    if (!localAiReady) {
      // 服务可能还在加载模型，先探测一次；就绪则用 AI，否则回退
      return checkLocalAi().then(ok => {
        if (!playing || id !== String(currentId)) return;
        if (ok && engine() === 'local-ai') speakWithLocalAi(unit, id);
        else fallbackWithNotice(unit, id);
      });
    }
    const currentIndex = index;
    diag('INFO', '请求本地 AI 合成第 ' + currentIndex + ' 句 voice=' + settings.ttsVoice +
      ' rate=' + settings.rate + ' pitch=' + settings.pitch + ' 文本长度=' + String(unit.text || '').length);
    // 当前句合成请求已发出（最高优先级），立刻按 下一句 → 下下句 顺序预取，
    // 不等当前句播放。当前句合成完即播，句间无需等待接口。
    if (playing && id === String(currentId)) prefetchNext();
    prepareAudio(currentIndex)
      .then(entry => {
        if (!playing || id !== String(currentId)) return;
        // 暂停期间合成才完成：音频已进缓存，先不要播放，恢复时再从缓存取出播放。
        if (paused) {
          diag('INFO', '第 ' + currentIndex + ' 句在暂停期间合成完成，已缓存，恢复后播放');
          return;
        }
        diag('INFO', '第 ' + currentIndex + ' 句音频就绪，来源=' +
          (entry.src.indexOf('data:') === 0 ? 'base64' : 'URL') +
          ' 时长=' + (entry.duration || '未知') +
          (audioCache.has(audioCacheKey(currentIndex)) ? '（已预合成）' : ''));
        return playPreparedAudio(entry, id);
      })
      .catch(err => {
        // 本地服务调用失败，回退到系统语音（提示语在 fallbackWithNotice 中给出）
        localAiReady = false;
        diag('ERR', '本地 AI 合成失败: ' + errText(err));
        if (!playing || id !== String(currentId)) return;
        fallbackWithNotice(unit, id, errText(err));
      });
  }

  // 把错误详情压成一行短文本：HTTP 错误响应体常是 WAV/二进制，原样带出来
  // 会挤爆状态栏和弹窗。这里去掉换行、控制字符与超长内容，只留可阅读的前缀。
  function briefReason(reason) {
    let s = String(reason == null ? '' : reason)
      .replace(/响应=(b'?|")[^\s]*/g, ' ')      // 去掉响应体（常是 WAV/二进制转储）
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\\x[0-9a-fA-F]{2}/g, '')       // 去掉 \x00 这类字节转义
      .replace(/[\u0000-\u001f\u007f]/g, '')   // 去掉真实控制字符
      .replace(/[^\x20-\x7e\u4e00-\u9fff，。：；、（）]/g, '') // 只留中英文可读字符
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length > 80) s = s.slice(0, 80) + '…';
    return s;
  }

  function fallbackWithNotice(unit, id, reason) {
    // 状态栏只放极简文案，长错误进右上角消息记录，避免把 badge 撑得换七八行
    const short = 'AI 语音不可用，已切换系统语音';
    const detail = briefReason(reason);
    diag('WARN', short + (detail ? '：' + detail : '') + (reason ? '｜完整错误：' + String(reason) : ''));
    callbacks.onStatus('已切换系统语音');
    if (typeof callbacks.onNotice === 'function') {
      callbacks.onNotice('朗读时：' + short + (detail ? '（' + detail + '）' : '') + '，详情见右上角消息记录');
    }
    speakWithFallback(unit, id);
  }

  function speakWithFallback(unit, id) {
    if (isWebViewWin()) speakWithWindows(unit, id);
    else if (window.AndroidTTS) speakWithAndroid(unit, id);
    else speakWithSystem(unit, id);
  }

  function speakWithAI(unit, id) {
    const settings = Settings.get();
    const headers = { 'Content-Type': 'application/json' };
    if (settings.aiKey) headers['Authorization'] = 'Bearer ' + settings.aiKey;
    fetch(settings.aiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: unit.text,
        voice: settings.ttsVoice,
        rate: settings.rate,
        pitch: settings.pitch
      })
    })
      .then(resp => resp.json())
      .then(data => {
        if (!playing || id !== String(currentId)) return;
        let src = data.audioUrl || '';
        if (!src && data.audio) {
          src = 'data:audio/mpeg;base64,' + String(data.audio).replace(/^data:[^;]+;base64,/, '');
        }
        if (!src) throw new Error('接口未返回 audioUrl 或 audio');
        const audio = new Audio(src);
        audio.playbackRate = playbackRateValue();
        currentAudio = audio;
        audio.onended = () => chunkDone(id);
        audio.onerror = () => { callbacks.onError('音频播放失败'); stop(); };
        return audio.play();
      })
      .catch(err => {
        callbacks.onError('AI 语音接口失败：' + err.message);
        stop();
      });
  }

  function speakCurrent(silent) {
    if (!playing || index >= units.length) {
      if (playing) finish();
      return;
    }
    const unit = units[index];
    const id = nextId();
    if (!silent) callbacks.onStart(unit, index);
    // 旧清单把「1.小标题」拼进正文音频：标题句本身没音频，但下一句的音频已经读过它。
    // 直接推进队列，不再用系统语音单独读一遍，避免同一标题响两次。
    if (window.Prebuilt && Prebuilt.isCoveredByNext && info.bookId && index + 1 < units.length) {
      const nextUnit = units[index + 1];
      if (nextUnit && nextUnit.chapter === unit.chapter &&
          Prebuilt.isCoveredByNext(info.bookId, prebuiltVoice(), unit.text, nextUnit.text)) {
        diag('INFO', '第 ' + index + ' 句「' + unit.text + '」已包含在下一句预合成音频里，跳过避免重复朗读');
        chunkDone(id);
        return;
      }
    }
    // 预合成音频是本地文件，优先于任何引擎分流（包括系统/SAPI 回退）。
    // 这样即使 AI 服务未就绪或设置回退到系统语音，也能直接播已合好的 MP3。
    if (hasPrebuilt(unit.text, unit.legacyText) && prefersPrebuilt()) {
      const currentIndex = index;
      // 命中旧整句音频（新断句后自身没有独立音频）：它一次读完了同组多个短句，
      // 播完要跳过这些短句，否则同一段会被重复朗读。
      legacySkip = 0;
      if (isLegacyHit(unit)) {
        let n = 0;
        for (let k = index + 1; k < units.length; k += 1) {
          const next = units[k];
          if (!next || next.chapter !== unit.chapter ||
              !unit.legacyGroup || next.legacyGroup !== unit.legacyGroup) break;
          n += 1;
        }
        legacySkip = n;
        if (n) diag('INFO', '第 ' + index + ' 句用旧断句音频（原文整句），播完跳过后续 ' + n + ' 个拆出的短句');
      }
      prepareAudio(currentIndex)
        .then(entry => {
          if (!playing || id !== String(currentId)) return;
          if (paused) return; // 暂停期间只缓存，恢复时从缓存播放
          diag('INFO', '第 ' + currentIndex + ' 句命中整本书预合成，优先播放本地 MP3（不经 AI 服务）');
          return playPreparedAudio(entry, id);
        })
        .catch(err => {
          diag('WARN', '预合成音频读取失败，回退实时合成: ' + errText(err));
          if (!playing || id !== String(currentId)) return;
          speakWithFallback(unit, id);
        });
      return;
    }
    const mode = engine();
    if (mode === 'local-ai') speakWithLocalAi(unit, id);
    else if (mode === 'windows') speakWithWindows(unit, id);
    else if (mode === 'android') speakWithAndroid(unit, id);
    else if (mode === 'ai') speakWithAI(unit, id);
    else speakWithSystem(unit, id);
  }

  function setUnits(newUnits, extraInfo) {
    stop();
    const prevBook = info.bookId;
    const prevVoice = Settings.get().ttsVoice;
    units = Array.isArray(newUnits) ? newUnits : [];
    info = extraInfo || {};
    index = 0;
    prebuiltFailed.clear();
    // 切书 / 切音色时释放旧音频 URL，避免串音与内存堆积
    if (window.Prebuilt && Prebuilt.clearAudioCache &&
        (info.bookId !== prevBook || Settings.get().ttsVoice !== prevVoice)) {
      Prebuilt.clearAudioCache();
    }
    refreshPrebuilt();
  }

  function play() {
    if (!units.length) {
      callbacks.onError('请先打开一本书');
      return;
    }
    if (playing && !paused) return;
    if (paused) {
      paused = false;
      resumeEngine();
      callbacks.onStatus('朗读中');
      return;
    }
    playing = true;
    paused = false;
    const gen = ++playGeneration;
    callbacks.onStatus('朗读中');
    // 先等预合成清单加载完再决定首句来源，避免清单还没到就走了实时合成。
    // 清单请求失败也不阻塞（refreshPrebuilt 内部已兜底返回 null）。
    Promise.resolve(refreshPrebuilt()).then(() => {
      if (gen !== playGeneration || !playing || paused) return;
      speakCurrent();
    });
  }

  function pauseEngine() {
    // 用实际发声通道，而不是配置的引擎：AI 失败回退到 SAPI/系统语音后，
    // engine() 仍可能是 local-ai，按它操作会漏掉真正在说话的原生通道。
    const mode = activeChannel || engine();
    if (mode === 'windows') postNative({ type: 'tts-pause' });
    else if (mode === 'android' && window.AndroidTTS) window.AndroidTTS.pause();
    else if (mode === 'system' && 'speechSynthesis' in window) window.speechSynthesis.pause();
    else if (currentAudio) currentAudio.pause();
  }

  function resumeEngine() {
    const mode = activeChannel || engine();
    if (mode === 'windows') postNative({ type: 'tts-resume' });
    else if (mode === 'android' && window.AndroidTTS) window.AndroidTTS.resume();
    else if (mode === 'system' && 'speechSynthesis' in window) window.speechSynthesis.resume();
    else if (currentAudio) currentAudio.play().catch(() => {});
  }

  function pause() {
    if (!playing || paused) return;
    paused = true;
    pauseEngine();
    callbacks.onStatus('已暂停');
  }

  function resume() {
    if (!playing || !paused) return;
    // 恢复也作废旧 play 的 pending 回调，避免它和恢复朗读各读一句抢游标。
    playGeneration += 1;
    paused = false;
    const mode = activeChannel || engine();
    if (mode === 'android') {
      // 安卓 WebView 的 pause 无法可靠恢复，重新合成当前句
      speakCurrent(true);
    } else if ((mode === 'local-ai' || mode === 'ai') && !currentAudio) {
      // 暂停期间音频可能刚合成完但没播放（currentAudio 为空）。
      // 重新走 speakCurrent 会命中缓存，立刻从该句继续，不会卡住。
      speakCurrent(true);
    } else {
      resumeEngine();
    }
    callbacks.onStatus('朗读中');
  }

  function stop() {
    playing = false;
    paused = false;
    // 播放代次 +1：让上一次 play 里还在等预合成清单的回调作废，
    // 避免紧接着又点开始时两次回调一起 speakCurrent 抢游标。
    playGeneration += 1;
    // 递增 id 作废旧请求：任何在途的异步合成/播放回调都会被忽略
    currentId += 1;
    // 清掉预合成缓冲，避免停止后台还在合成，也避免下次播放用到旧音频
    clearAudioCache();
    // 无条件停掉所有通道，避免引擎状态不一致时漏停
    if (window.chrome && window.chrome.webview) postNative({ type: 'tts-stop' });
    if (window.AndroidTTS && window.AndroidTTS.stop) {
      try { window.AndroidTTS.stop(); } catch (e) { /* ignore */ }
    }
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    }
    if (currentAudio) {
      try {
        currentAudio.onended = null;
        currentAudio.onerror = null;
        currentAudio.pause();
        currentAudio.src = '';
        currentAudio.load && currentAudio.load();
      } catch (e) { /* ignore */ }
      currentAudio = null;
    }
    currentUtterance = null;
    activeChannel = null;
    callbacks.onStatus('已停止');
  }

  function jumpTo(targetIndex) {
    stop();
    index = Math.max(0, Math.min(targetIndex, units.length - 1));
    play();
  }

  // 只移动朗读游标，不开始播放：用于打开书籍后恢复到上次朗读到的句子
  function seek(targetIndex) {
    if (playing || !units.length) return;
    index = Math.max(0, Math.min(targetIndex, units.length - 1));
    prewarm(index);
  }

  function requestVoices() {
    const mode = engine();
    if (mode === 'local-ai') {
      const url = localAiBase() + '/voices';
      fetch(url)
        .then(resp => {
          if (!resp.ok) return responseDetail(resp).then(d => { throw new Error(d); });
          return resp.json();
        })
        .then(list => {
          cachedVoices = (Array.isArray(list) ? list : []).map(v => ({ id: String(v.id), name: v.name }));
          diag('INFO', '获取音色 ' + url + ' 成功，共 ' + cachedVoices.length + ' 个');
          if (window.readerVoicesUpdated) window.readerVoicesUpdated();
        })
        .catch(err => { cachedVoices = []; diag('ERR', '获取音色 ' + url + ' 失败: ' + errText(err)); });
    } else if (mode === 'windows') {
      postNative({ type: 'tts-list-voices' });
    } else if (mode === 'android' && window.AndroidTTS && window.AndroidTTS.listVoices) {
      try {
        const raw = window.AndroidTTS.listVoices();
        const parsed = JSON.parse(raw);
        cachedVoices = parsed.map(v => ({ id: v.id || v.name, name: v.name || v.id }));
      } catch (e) { cachedVoices = []; }
    } else if ('speechSynthesis' in window) {
      cachedVoices = window.speechSynthesis.getVoices().map(v => ({ id: v.name, name: v.name }));
    }
    return cachedVoices;
  }

  function installNativeListeners() {
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.addEventListener('message', event => {
        const data = event.data || {};
        if (data.type === 'tts-done') chunkDone(data.id);
        if (data.type === 'tts-voices') {
          cachedVoices = (data.voices || []).map(v => ({ id: v.id, name: v.name }));
        }
      });
    }
    // 设置里的「测试系统语音」用独立 id，播完不要推进朗读队列
    window.readerTtsDone = id => {
      if (String(id).indexOf('ttstest-') === 0) return;
      chunkDone(String(id));
    };
    window.readerTtsVoices = json => {
      try {
        cachedVoices = JSON.parse(json).map(v => ({ id: v.id || v.name, name: v.name || v.id }));
      } catch (e) { /* ignore */ }
    };
    if ('speechSynthesis' in window) {
      window.speechSynthesis.onvoiceschanged = () => {
        if (engine() === 'system') requestVoices();
      };
    }
  }

  // 一键诊断：依次探测服务、音色、合成一句测试音频，返回可复制的报告
  function runDiagnostics() {
    diag('INFO', '===== 用户手动触发诊断 =====');
    const s = Settings.get();
    const base = localAiBase();
    const lines = [
      '===== AI 语音诊断报告 =====',
      '时间：' + new Date().toLocaleString(),
      '页面地址：' + location.href,
      '用户代理：' + navigator.userAgent,
      '平台标记：__READER_PLATFORM__=' + (window.__READER_PLATFORM__ || '(无)') +
        ' / WebView2=' + !!(window.chrome && window.chrome.webview) + ' / AndroidTTS=' + !!window.AndroidTTS,
      '设置：ttsEngine=' + s.ttsEngine + ' / ttsVoice=' + s.ttsVoice +
        ' / rate=' + s.rate + ' / pitch=' + s.pitch,
      '本地服务地址：' + base,
      '当前实际引擎：' + engine() + ' / ready=' + localAiReady + ' / checked=' + localAiChecked,
      '最近错误：' + (lastDiagError || '(无)'),
      ''
    ];
    function probe(path, options, label) {
      const url = base + path;
      const t0 = Date.now();
      return fetch(url, options)
        .then(resp => resp.text().then(body => {
          lines.push('[' + label + '] ' + url + ' → HTTP ' + resp.status + ' ' + (resp.statusText || '') +
            ' 响应=' + body.slice(0, 500) + ' (' + (Date.now() - t0) + 'ms)');
          if (!resp.ok) return null;
          try { return JSON.parse(body); }
          catch (e) { lines.push('[' + label + '] JSON 解析失败: ' + errText(e)); return null; }
        }))
        .then(data => {
          if (label === 'health') lines.push('[health] 解析结果 ok=' + (data && data.ok) +
            ' 引擎=' + ((data && data.engine) || '-') + ' 模型=' + ((data && data.model) || '-'));
          if (label === 'voices') lines.push('[voices] 数量=' + (Array.isArray(data) ? data.length : '非数组') +
            ' 前3个=' + JSON.stringify(Array.isArray(data) ? data.slice(0, 3) : data).slice(0, 300));
          if (label === 'tts') lines.push('[tts] 返回字段=' + (data ? Object.keys(data).join(',') : '(无)') +
            ' format=' + ((data && data.format) || '-') + ' duration=' + ((data && data.duration) || '-'));
          return data;
        })
        .catch(err => {
          const msg = '[' + label + '] ' + url + ' 请求异常: ' + errText(err) + ' (' + (Date.now() - t0) + 'ms)';
          lines.push(msg);
          diag('ERR', msg);
          return null;
        });
    }
    return probe('/health', { method: 'GET' }, 'health')
      .then(() => probe('/voices', { method: 'GET' }, 'voices'))
      .then(() => probe('/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '你好，这是语音测试。', voice: s.ttsVoice, rate: s.rate, pitch: s.pitch })
      }, 'tts'))
      .then(() => {
        lines.push('');
        lines.push('----- 运行日志（最近 80 条）-----');
        lines.push.apply(lines, diagLog.slice(-80));
        const report = lines.join('\n');
        diag('INFO', '诊断完成，报告 ' + report.length + ' 字符');
        return report;
      });
  }

  function getLog() {
    return diagLog.slice(-120).join('\n') || '(暂无日志)';
  }

  return {
    installNativeListeners,
    setUnits,
    setCallbacks: obj => Object.assign(callbacks, obj),
    refreshPrebuilt, hasPrebuilt: text => hasPrebuilt(text), clearAudioCache,
    play, pause, resume, stop, jumpTo, seek, prewarm,
    requestVoices, voiceChanged,
    setPlaybackRate(value) {
      Settings.set('playbackRate', Math.max(50, Math.min(800, Number(value) || 100)));
      applyPlaybackRate();
    },
    getVoices: () => cachedVoices,
    checkLocalAi,
    localAiReady: () => localAiReady,
    runDiagnostics,
    getLog,
    state: () => ({ playing, paused, index, total: units.length, engine: engine() }),
    // 按「当前分句」口径统计朗读队列里有多少句已有预合成音频（跨音色、含旧分句回退）。
    // 返回 {covered, total}；total 为当前已装载的朗读单元数。用于状态显示，
    // 避免直接拿磁盘所有音色/历史分句的音频并集当分子导致「1767/702」这种错乱数字。
    prebuiltCoverage() {
      let covered = 0;
      for (const u of (units || [])) {
        if (hasPrebuilt(u.text, u.legacyText)) covered++;
      }
      return { covered: covered, total: (units || []).length, ready: !!prebuiltManifest };
    }
  };
})();
