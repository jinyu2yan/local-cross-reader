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
  // 「仅朗读本页」的队列结束下标（由界面按当前可见句子算出）；-1 表示不限制。
  let scopeEnd = -1;
  // 实际发声通道。engine() 返回的是"配置的引擎"，AI 失败回退后两者会不一致，
  // 暂停/恢复必须按真正发声的通道来操作，否则点暂停会只对空的 HTML Audio 生效。
  let activeChannel = null;
  // 当前句走的是整本书预合成（本地 MP3）还是实时合成，给状态栏/详情框区分文案。
  let readMode = 'realtime';
  function speakingStatusText() {
    return readMode === 'prebuilt' ? '朗读中 · 离线语音' : '朗读中';
  }
  let info = {};
  let cachedVoices = [];
  let localAiReady = false;
  let localAiChecked = false;
  let localAiHealth = null;
  let localAiRetryTimer = null;
  let enginePollTimer = null;
  // 本次加载由切音色引起：状态栏显示「正在加载音色」，和普通引擎加载区分。
  let loadingVoiceLabel = false;
  let lastDiagError = '';
  let lastRetryLogAt = 0;

  // 预合成音频播放加速：独立于合成语速，改这个不会重做音频，只改 HTMLAudio.playbackRate。
  let previewRate = null;
  function playbackRateValue() {
    if (previewRate != null) return previewRate / 100;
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
    // 实时合成队列变化：队首就是「正在缓存/正在合成」的那一句，给 AI 面板详情框显示。
    onSynthQueue: () => {},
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
      // 勾选「强制用当前音色」时预合成被跳过，必须等本地 AI 服务就绪。
      // 若此时 health 探测失败过一次就回退 windows 系统语音，电脑没中文语音包
      // 时表现为「既没加载提示、又完全没声音」。继续按 local-ai 走等待合成。
      if (Settings.get().forceFreshVoice === true) return 'local-ai';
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

  // 所有 AI 音色都走 GPT-SoVITS（零样本公共池 / v2pp 专属端口），按需拉起。
  // 前端据此显示「正在加载语音引擎…」，也避免预热时误加载模型。
  function isGptVoice(voice) {
    return String(voice || '').indexOf('gpt_') === 0;
  }
  function engineReadyFor(voice) {
    if (!isGptVoice(voice)) return !!localAiReady;
    const h = localAiHealth || {};
    // 服务端按音色逐个查专属端口，优先用这份精确状态：
    // 任何一个 v4 端口在监听都不代表「当前音色已加载」，新导入的 v2pp 音色也不在老名单里。
    const exact = h.gptVoiceReady;
    if (exact && Object.prototype.hasOwnProperty.call(exact, voice)) return !!exact[voice];
    // 老服务端没有该字段时用旧名单兜底。
    const dedicated = ['gpt_shijuju', 'gpt_xiangzi', 'gpt_uhika'];
    return dedicated.indexOf(voice) >= 0 ? !!h.gptV4Ready : !!h.gptReady;
  }

  // 模型未就绪时先把状态栏改成加载提示；合成请求在服务端会等待模型加载完成。
  // 加载期间每 2 秒问一次 /health，就绪后再恢复「朗读中」。
  // 点朗读时确认要用 GPT 音色但模型还没就绪：打一个轻量预热请求让服务端
  // 立即后台拉起模型，和朗读页准备/清单读取并行，缩短首句的加载等待。
  function warmGptVoice(voice) {
    if (!isGptVoice(voice) || engineReadyFor(voice)) return;
    fetch(localAiBase() + '/gpt/warm', {
      method: 'POST', headers: { 'X-Voice': voice }
    }).catch(function () { /* 预热失败不影响后续正常合成 */ });
  }

  function loadingLabelFor(voice) {
    const h = localAiHealth || {};
    const dedicated = h.gptVoicePorts
      ? Object.prototype.hasOwnProperty.call(h.gptVoicePorts, voice)
      : (['gpt_shijuju', 'gpt_xiangzi', 'gpt_uhika'].indexOf(voice) >= 0);
    if (dedicated || loadingVoiceLabel) {
      let name = (h.gptVoiceNames && h.gptVoiceNames[voice]) || '';
      if (!name && Array.isArray(cachedVoices)) {
        const hit = cachedVoices.find(v => v && v.id === voice);
        if (hit && hit.name) name = hit.name;
      }
      return name ? ('正在加载音色「' + name + '」…') : '正在加载音色…';
    }
    return '正在加载语音引擎…';
  }

  function notifyEngineLoading(voice) {
    if (!isGptVoice(voice) || engineReadyFor(voice)) return;
    warmGptVoice(voice);
    callbacks.onStatus(loadingLabelFor(voice));
    if (enginePollTimer) return;
    enginePollTimer = setInterval(() => {
      fetch(localAiBase() + '/health', { method: 'GET' })
        .then(resp => { if (!resp.ok) throw new Error('health'); return resp.json(); })
        .then(h => {
          localAiHealth = h;
          if (engineReadyFor(voice) || !playing) {
            clearInterval(enginePollTimer);
            enginePollTimer = null;
            loadingVoiceLabel = false;
            if (playing && !paused) callbacks.onStatus(speakingStatusText());
          }
        })
        .catch(() => { /* 服务短暂不可用不影响朗读重试 */ });
    }, 2000);
  }

  // 探测本地 AI 语音服务是否可用。
  // 服务加载模型需要约 2-3 秒，页面刚打开时往往还没就绪，因此失败后启动后台定时重试。
  function checkLocalAi() {
    const url = localAiBase() + '/health';
    return fetch(url, { method: 'GET' })
      .then(resp => {
        if (!resp.ok) return responseDetail(resp).then(d => { throw new Error(d); });
        return resp.json().then(data => {
          localAiReady = !!(data && data.ok && data.voiceAvailable !== false);
          localAiChecked = true;
          localAiHealth = data;
          diag('INFO', '探测 ' + url + ' 成功: ' + JSON.stringify(data).slice(0, 300));
          if (localAiReady && engine() === 'local-ai') requestVoices();
          if (localAiReady) stopLocalAiRetry();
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
            localAiHealth = data;
            stopLocalAiRetry();
            if (engine() === 'local-ai') requestVoices();
            diag('INFO', '后台重试探测成功，AI 自然语音已就绪');
            callbacks.onStatus('AI 自然语音已就绪');
            if (playing && !paused) prefetchNext();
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

  function chunkDone(id, markRead) {
    if (!playing || id !== String(currentId)) return;
    const cur = units[index];
    // 只有真正读出声音的那一句才标已读。失败重试、系统语音出错、
    // 标题句被下一句音频覆盖这类「跳过」只推进游标，不划黄标。
    if (markRead !== false && cur) {
      try { callbacks.onEnd(cur, index); }
      catch (e) { diag('ERR', 'onEnd 回调异常（已忽略并继续下一句）: ' + errText(e)); }
    }
    // 命中旧整句音频时，这段音频一次读掉了同一旧整句拆出的多个新短句。
    // 只推进游标跳过这些短句，不再逐句标已读：一段旧音频可能横跨好几页，
    // 画面是跳过去的、用户没跟着读，逐句标黄就成了「明明没读却说读过」，
    // 还会被同步并集带去另一端、清都清不掉。真正读过的是当前这一句，只标它。
    let skip = legacySkip;
    legacySkip = 0;
    if (skip > 0 && cur) {
      let actual = 0;
      for (let k = 1; k <= skip && index + k < units.length; k += 1) {
        const covered = units[index + k];
        if (!covered || covered.chapter !== cur.chapter ||
            !cur.legacyGroup || covered.legacyGroup !== cur.legacyGroup) break;
        actual += 1;
      }
      skip = actual;
    }
    index += 1 + skip;
    // 勾选「只朗读当前页」：当前这一屏的最后一句读完就停，不让画面跑到下一页。
    if (scopeEnd >= 0 && index > scopeEnd) {
      clearAudioCache();
      finish('本页已读完（已停止）');
      return;
    }
    if (index >= units.length) {
      finish();
      return;
    }
    const nextUnit = units[index];
    // 勾选「只朗读当前一章」时，本章最后一句读完就停：不触发跨章切章，
    // 也不让上层 autoContinue 接下一章。游标停在下一章首句，再点朗读从下一章开始。
    if (cur && nextUnit && cur.chapter !== nextUnit.chapter &&
        Settings.get && Settings.get().onlyCurrentChapter) {
      diag('INFO', '已按「只朗读当前页」在第 ' + cur.chapter + ' 章末尾停止');
      clearAudioCache();  // 释放可能已预取的下一章音频，避免后台还占着解码资源
      finish('本章已读完（已停止）');
      return;
    }
    // 朗读队列预载了下一章：到章边界先让前端切章并定位，再继续读下一句。
    // 下一章音频此时已在预合成队列里，切章无需等待接口。
    if (cur && nextUnit && cur.chapter !== nextUnit.chapter) {
      diag('INFO', '朗读跨章：第 ' + cur.chapter + ' 章 → 第 ' + nextUnit.chapter + ' 章（下一章音频已提前缓存）');
      const boundaryTask = Promise.resolve().then(() =>
        callbacks.onChapterBoundary(nextUnit.chapter, index,
          nextUnit.localIndex !== undefined ? nextUnit.localIndex : 0)
      );
      const timeoutTask = new Promise(resolve => setTimeout(() => {
        diag('WARN', '跨章页面切换超时（8s），继续朗读第 ' + nextUnit.chapter + ' 章');
        resolve();
      }, 8000));
      Promise.race([boundaryTask, timeoutTask])
        .catch(err => diag('ERR', '跨章切换失败: ' + errText(err)))
        .then(() => {
          if (playing && id === String(currentId) && !paused) speakCurrent();
        });
      return;
    }
    if (!paused) speakCurrent();
  }

  // 朗读时剥离行内裸露的注释标号（如 ①、[1]、〔注2〕），只作用于实际发声文本，
  // 不改 unit.text 原文，从而保证旧预合成音频缓存与已读标记 100% 无损兼容。
  function speakableText(text) {
    let s = String(text || '');
    if (!s) return '';
    // 1. 圆圈/带圈注释数字（①-⑳、⑴-⒇、❶-❿）
    s = s.replace(/[\u2460-\u2473\u2474-\u2487\u2776-\u277F]/g, '');
    // 2. 明确的「注+数字」方括号/六角括号标记（如 【注1】、[注12]、〔注3〕）
    s = s.replace(/[\[【〔]\s*注\s*\d{1,3}\s*[\]】〕]/g, '');
    // 3. 紧跟在中文或中文标点后的 1~3 位数字方括号角标（如 道理[1]；绝不动 4 位年份 [2024]）
    s = s.replace(/([\u4e00-\u9fff，。！？；：、”’》）】])(?:\[\d{1,3}\]|〔\d{1,3}〕)/g, '$1');
    return s.replace(/\s+/g, ' ').trim();
  }

  function speakWithSystem(unit, id) {
    if (!('speechSynthesis' in window)) {
      callbacks.onError('当前环境不支持本地语音');
      stop();
      return;
    }
    activeChannel = 'system';
    const settings = Settings.get();
    const spoken = speakableText(unit.text);
    const utterance = new SpeechSynthesisUtterance(spoken || unit.text);
    const all = window.speechSynthesis.getVoices();
    const chosen = all.find(v => v.name === settings.ttsVoice || v.voiceURI === settings.ttsVoice);
    if (chosen) utterance.voice = chosen;
    utterance.lang = chosen ? chosen.lang : 'zh-CN';
    utterance.rate = Math.max(0.1, Math.min(10, settings.rate / 100));
    utterance.pitch = Math.max(0, Math.min(2, settings.pitch / 100));
    utterance.onend = () => chunkDone(id);
    utterance.onerror = () => chunkDone(id, false);
    currentUtterance = utterance;
    window.speechSynthesis.speak(utterance);
  }

  function speakWithWindows(unit, id) {
    activeChannel = 'windows';
    const settings = Settings.get();
    postNative({
      type: 'tts-speak',
      id,
      text: speakableText(unit.text) || unit.text,
      voice: settings.ttsVoice,
      rate: settings.rate,
      pitch: settings.pitch
    });
  }

  function speakWithAndroid(unit, id) {
    activeChannel = 'android';
    const settings = Settings.get();
    try {
      window.AndroidTTS.speak(speakableText(unit.text) || unit.text, id, settings.ttsVoice, settings.rate, settings.pitch);
    } catch (e) {
      callbacks.onError('安卓朗读调用失败：' + e.message);
      stop();
    }
  }

  // 预合成缓冲：播放当前句时后台连续合成后面几句，句间无需等待接口返回
  const audioCache = new Map();
  // 旧音色/已有离线语音的兜底缓存（按「句索引|章节」存放，不占用当前新音色的 audioCacheKey）：
  // 覆盖模式或切音色期间，先播这里的已有音频保证零中断，同时后台用新音色从窗口末尾往前替换。
  const fallbackAudioCache = new Map();
  // 覆盖模式动态锚点：指向当前预取窗口的「最后一条」，合成完一条后往回推进；
  // 若朗读进度越过了锚点，则重新瞄准当前窗口的最后一条。
  let coverAnchor = -1;
  let coverPumpRunning = false;
  let coverPumpGen = 0;
  // 实时合成串行队列：朗读有严格先后，服务端虽已串行，但前端一次性并行发
  // 当前句+后几句时，请求到达顺序可能颠倒（后句先到就被先合成）。这里把所有
  // 实时合成请求排成一条链，先请求者先合成，当前句永远在其预取句之前。
  let synthChain = Promise.resolve();
  // 清缓存/换音色时把链上还在排队的旧预取任务一次性作废，
  // 否则新点的当前句会被排到十几句旧任务后面，表现为「后面的在合成、当前句不读」。
  let synthGeneration = 0;
  // 排队等待实时合成的句子文本快照（队首=正在合成，其后=依次排队）。
  // 只用于给服务管理器显示「当前 + 接下来几句」，不参与合成逻辑。
  const synthQueue = [];
  // 每句（按朗读 id 隔离）的合成失败重试次数：偶发失败重试一次，仍失败就跳过继续。
  const synthRetryCounts = new Map();
  // 每条实时合成请求的唯一 ID：发给服务端，再用它查 /live/status 精准判定这句到底怎么了。
  let synthReqSeq = 0;
  // 缓存池真实状态：已备好可播的连续句数 + 即将读的下一句全文 + 在途合成队首。
  // 详情框用它显示「已缓存 N 句 / 下一句」，慢读时稳定、倍速时如实反映跟不上。
  function cacheStatus() {
    let ready = 0, nextText = '';
    // 按缓存池里每句的真实来源分类计数：prebuilt=true 是「从已存预合成读出」，
    // 否则是「实时合成已缓存」。详情框据此写「已读取 X 句 / 已缓存 Y 句」，
    // 不再拿当前一句的 readMode 一刀切（那样整段实时朗读时看不到夹杂的已读取句）。
    let readReady = 0, realtimeReady = 0;
    // 按朗读顺序统计已缓存音频各自用的音色：连续相同合并成一段，换音色另起一段，
    // 换回来也照实再写一段（不按音色名全局去重）。只覆盖已缓存的连续句，当前句不算。
    const voiceSegments = [];
    for (let k = index + 1; k < units.length && ready < PREFETCH_MAX_AHEAD + 4; k++) {
      const freshEntry = audioCache.get(audioCacheKey(k));
      const fbEntry = fallbackAudioCache.get(fallbackCacheKey(k));
      const entry = (freshEntry && freshEntry.audio) ? freshEntry : ((fbEntry && fbEntry.audio) ? fbEntry : null);
      if (!entry || !entry.audio) break;
      ready++;
      if (entry.prebuilt) readReady++; else realtimeReady++;
      if (!nextText) nextText = String((units[k] && units[k].text) || '');
      // 音色按这条缓存「真正取音频时记下的 voiceUsed」，不再拿当前设置音色倒推：
      // 切到新音色后旧音色的缓存句还在照常读，倒推会把它们全算成新音色
      //（用户看到的「换巫师读两句，详情却显示全部都是巫师、实际后面还在读大飞鱼」）。
      let v = '';
      if (entry.voiceUsed) {
        v = entry.voiceUsed;
      } else if (entry.prebuilt) {
        const u = units[k];
        const h = prebuiltHashFor(u.text, u.legacyText);
        const pe = (prebuiltManifest && prebuiltManifest.entries || {})[h] || {};
        v = (window.Prebuilt && Prebuilt.pickVoice && Prebuilt.pickVoice(pe)) || prebuiltVoice();
      } else {
        const st = Settings.get();
        v = st && st.ttsVoice;
      }
      v = String(v || '未知');
      const last = voiceSegments[voiceSegments.length - 1];
      if (last && last.voice === v) last.count++;
      else voiceSegments.push({ voice: v, count: 1 });
    }
    return {
      ready: ready,
      readReady: readReady,
      realtimeReady: realtimeReady,
      nextText: nextText,
      synthText: synthQueue.length ? synthQueue[0].text : '',
      voiceSegments: voiceSegments
    };
  }
  function reportSynthQueue() {
    // 缓存池/队列变化都通知面板刷新详情框（合成完成出队、入队、清池都会走到这里）。
    try { callbacks.onSynthQueue(cacheStatus()); } catch (e) { /* ignore */ }
    try {
      fetch(localAiBase() + '/live/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queue: synthQueue.slice(0, 4).map(function (x) { return String(x.text || '').slice(0, 120); })
        })
      }).catch(function () { /* 管理器没开或服务未起都不影响朗读 */ });
    } catch (e) { /* ignore */ }
  }
  function enqueueSynth(job, text, keep, unitIndex) {
    // 存完整句：详情框要显示全文不截断；只在给管理器的队列快照里截断。
    const item = { text: String(text || '') };
    const gen = synthGeneration;
    synthQueue.push(item);
    const run = function () {
      // 当前句的合成不能因为切音色/清池而作废，否则朗读直接停住；
      // 只有旧音色的预取任务才在换音色时丢弃。
      if (!keep && gen !== synthGeneration) return Promise.resolve();
      // 覆盖模式从后往前合成：若轮到这句时朗读已经到达或越过它（用户没等它、继续读了），
      // 这句就判为过期，直接跳过不合成，把算力让给还在前方的句子。
      // 只跳过预取任务（!keep）；当前句 keep=true 永不跳过，保证朗读不中断。
      if (!keep && Number.isInteger(unitIndex) && unitIndex <= index) {
        return Promise.resolve();
      }
      reportSynthQueue();  // 轮到这句时队首就是「正在合成」，先报一次
      return job();
    };
    const result = synthChain.then(run, run);
    // 链上任何一环失败都不能阻断后续句（各自 .catch 已处理）。
    synthChain = result.catch(() => {});
    const done = function () {
      const at = synthQueue.indexOf(item);
      if (at >= 0) synthQueue.splice(at, 1);
      reportSynthQueue();
    };
    result.then(done, done);
    return result;
  }
  function clearSynthQueue() {
    if (!synthQueue.length) return;
    synthQueue.length = 0;
    reportSynthQueue();
  }
  // 实时朗读向前预合成的句数：至少 10 句；若这 10 句累计不足 250 个中文等效字，
  // 继续往下加，直到累计到 250 字为止。短句多的书才不会句间卡住。
  const PREFETCH_MIN_AHEAD = 10;    // 至少 10 句
  const PREFETCH_MAX_AHEAD = 250;   // 兜底：每句至少 1 字时最多 250 句，够 250 字就停
  const PREFETCH_TARGET_CHARS = 250; // 累计 250 个中文等效字（每个字符按 1 字计）
  let audioCacheKeep = PREFETCH_MIN_AHEAD + 4;  // 随实际预取数放宽，别提前清掉

  // 从 fromIndex 之后要预取几句：先满 10 句，再看累计字数是否到 250。
  function prefetchAheadCount(fromIndex) {
    let chars = 0, n = 0;
    for (let i = fromIndex + 1; i < units.length && n < PREFETCH_MAX_AHEAD; i++) {
      chars += String((units[i] && units[i].text) || '').length;
      n++;
      if (chars >= PREFETCH_TARGET_CHARS && n >= PREFETCH_MIN_AHEAD) break;
    }
    return Math.max(PREFETCH_MIN_AHEAD, Math.min(PREFETCH_MAX_AHEAD, n || PREFETCH_MIN_AHEAD));
  }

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
  // 兼容旧分句：优先单条匹配当前句 → 再尝试多段旧短音频完整拼合 → 最后才回退旧整句 legacyText。
  function prebuiltHashesFor(text, legacyText) {
    if (!window.Prebuilt || !info.bookId) return null;
    const voice = prebuiltVoice();
    const direct = Prebuilt.hashForText(info.bookId, voice, text);
    if (direct) return [direct];
    if (Prebuilt.hashesForText) {
      const multi = Prebuilt.hashesForText(info.bookId, voice, text);
      if (multi && multi.length) return multi;
    }
    if (legacyText && legacyText !== text) {
      const leg = Prebuilt.hashForText(info.bookId, voice, legacyText);
      if (leg) return [leg];
    }
    return null;
  }
  function hasPrebuilt(text, legacyText) {
    const hashes = prebuiltHashesFor(text, legacyText);
    if (!hashes || !hashes.length || !prebuiltManifest || !prebuiltManifest.entries) return false;
    const entries = prebuiltManifest.entries;
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      if (!h || prebuiltFailed.has(h) || !entries[h]) return false;
    }
    return true;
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
  // 「覆盖模式」：电脑端（本地 AI 实时合成）书里已有预合成音频，又勾了
  // 「强制用当前音色实时朗读」，也就是已有语音继续照常读，后台用新音色从窗口
  // 最后一条慢慢往回替换；被朗读越过就重新找新的最后一条。手机端不走实时合成。
  function isCoverMode() {
    const s = Settings.get();
    return s.forceFreshVoice === true && engine() === 'local-ai' &&
      !!prebuiltManifest && Object.keys(prebuiltManifest.entries || {}).length > 0;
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
        if (m) {
          diag('INFO', '已加载整本书预合成清单：' + Object.keys(m.entries || {}).length + ' 句（直接播放本地 MP3）');
        }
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

  function fallbackCacheKey(i) {
    const u = units[i];
    const chapter = u && u.chapter !== undefined ? u.chapter :
      (info.chapter !== undefined ? info.chapter : '');
    return i + '|' + chapter;
  }

  function releaseFallbackAt(i) {
    const fk = fallbackCacheKey(i);
    const old = fallbackAudioCache.get(fk);
    if (!old) return;
    fallbackAudioCache.delete(fk);
    const isPlayingNow = !!currentAudio && (old.audio === currentAudio ||
      (Array.isArray(old.audios) && old.audios.indexOf(currentAudio) >= 0));
    if (!isPlayingNow) releaseAudioEntry(old);
  }

  function isFreshReadyOrPending(i) {
    const entry = audioCache.get(audioCacheKey(i));
    return !!(entry && !entry.legacyVoice);
  }

  function releaseAudioEntry(entry) {
    if (!entry) return;
    try { if (entry.controller) entry.controller.abort(); } catch (e) { /* ignore */ }
    const list = (entry.audios && entry.audios.length) ? entry.audios : (entry.audio ? [entry.audio] : []);
    list.forEach(a => {
      try {
        a.onended = null;
        a.onerror = null;
        a.ontimeupdate = null;
        a.pause();
        a.src = '';
        if (a.load) a.load();
      } catch (e) { /* ignore */ }
    });
  }

  function clearAudioCache() {
    synthGeneration += 1;
    coverAnchor = -1;
    coverPumpRunning = false;
    coverPumpGen += 1;
    synthChain = Promise.resolve();  // 旧任务即使还在跑也不再挡住新入队的当前句
    audioCache.forEach(entry => releaseAudioEntry(entry));
    audioCache.clear();
    fallbackAudioCache.forEach(entry => releaseAudioEntry(entry));
    fallbackAudioCache.clear();
    clearSynthQueue();
  }

  function pruneAudioCache() {
    try {
      const keys = Array.from(audioCache.keys());
      if (keys.length > audioCacheKeep) {
        keys.forEach(key => {
          const n = parseInt(key.split('|')[0], 10);
          if (n < index - 1 || n > index + audioCacheKeep) {
            const entry = audioCache.get(key);
            releaseAudioEntry(entry);
            audioCache.delete(key);
          }
        });
      }
      if (fallbackAudioCache.size > 0) {
        Array.from(fallbackAudioCache.keys()).forEach(fk => {
          const n = parseInt(fk.split('|')[0], 10);
          if (n < index - 1 || n > index + audioCacheKeep) {
            const entry = fallbackAudioCache.get(fk);
            const isPlayingNow = !!currentAudio && entry && (entry.audio === currentAudio ||
              (Array.isArray(entry.audios) && entry.audios.indexOf(currentAudio) >= 0));
            if (!isPlayingNow) {
              releaseAudioEntry(entry);
              fallbackAudioCache.delete(fk);
            }
          }
        });
      }
    } catch (e) { /* ignore */ }
  }

  // 覆盖模式下读取「已有离线预合成音频」到兜底缓存（不占用新音色的 audioCacheKey），
  // 让朗读先无缝播完已有音频，后台新音色合成好后再自动替换掉它。
  function prepareFallbackPrebuilt(i, warmOnly) {
    const unit = units[i];
    if (!unit || !hasPrebuilt(unit.text, unit.legacyText)) {
      return Promise.reject(new Error('无可用离线语音'));
    }
    const fk = fallbackCacheKey(i);
    const existing = fallbackAudioCache.get(fk);
    if (existing) return existing.promise || Promise.resolve(existing);
    const hashes = prebuiltHashesFor(unit.text, unit.legacyText) || [];
    const pickVoice = (window.Prebuilt && Prebuilt.pickVoice) || null;
    const resolveVoice = h => {
      const pe = (prebuiltManifest.entries || {})[h] || {};
      return (pickVoice && pickVoice(pe)) ||
        ((pe.voices || (pe.voice ? [pe.voice] : [])).filter(v => v && v !== '*')[0]) || prebuiltVoice();
    };
    const firstVoice = hashes.length ? resolveVoice(hashes[0]) : prebuiltVoice();
    const entry = { controller: null, audio: null, prebuilt: true, legacyVoice: true, voiceUsed: firstVoice };
    entry.promise = Promise.all(hashes.map(h => Prebuilt.fetchAudioBlob(info.bookId, resolveVoice(h), h)))
      .then(blobUrls => {
        const audios = blobUrls.map(blobUrl => {
          const a = new Audio(blobUrl);
          a.preload = 'auto';
          try { a.load(); } catch (e) { /* ignore */ }
          return a;
        });
        entry.audios = audios;
        entry.audio = audios[0];
        entry.src = blobUrls[0];
        let totalDur = 0;
        hashes.forEach(h => {
          const d = Number((prebuiltManifest.entries[h] || {}).duration) || 0;
          totalDur += d;
        });
        entry.duration = totalDur || undefined;
        pruneAudioCache();
        reportSynthQueue();
        return entry;
      })
      .catch(err => {
        if (fallbackAudioCache.get(fk) === entry) fallbackAudioCache.delete(fk);
        releaseAudioEntry(entry);
        if (!warmOnly) hashes.forEach(h => prebuiltFailed.add(h));
        throw err;
      });
    fallbackAudioCache.set(fk, entry);
    return entry.promise;
  }

  function prepareAudio(i, warmOnly, allowLegacy) {
    const unit = units[i];
    if (!unit) return Promise.reject(new Error('没有可朗读的内容'));
    const key = audioCacheKey(i);
    const existing = audioCache.get(key);
    if (existing) return existing.promise;
    // 切音色/覆盖模式下，旧音色的已缓存句只作兜底：新音色还在合成时先读旧的，
    // 但预取路径不认它们，所以会按当前音色把窗口逐步替换掉。
    if (allowLegacy) {
      const fb = fallbackAudioCache.get(fallbackCacheKey(i));
      if (fb && fb.audio) return Promise.resolve(fb);
      let legacy = null;
      audioCache.forEach((entry, k) => {
        if (legacy || !entry.legacyVoice || !entry.audio) return;
        if (parseInt(String(k).split('|')[0], 10) === i) legacy = entry;
      });
      if (legacy) return Promise.resolve(legacy);
    }

    const settings = Settings.get();
    const spoken = speakableText(unit.text) || unit.text;
    const payload = { text: spoken, voice: settings.ttsVoice, rate: settings.rate, pitch: settings.pitch };
    // 点朗读后，当前句和为连续播放预取的句子都可保存到本书离线库。
    if (playing && info.bookId && !window.Prebuilt?.deleteStatus?.(info.bookId)) {
      payload.bookId = info.bookId;
      payload.bookName = info.name || '';
      payload.prebuiltText = unit.text;
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const entry = { controller: controller, audio: null, prebuilt: false };
    // 整本书预合成命中：直接读取本地 MP3，跳过实时合成。
    // 关键：不再用 engine() 判定——AI 探测失败回退到系统语音时 engine() 不是
    // local-ai，但本地 MP3 依旧存在，仍应优先播放，无需 AI 服务参与。
    const usePrebuilt = hasPrebuilt(unit.text, unit.legacyText) && prefersPrebuilt();
    if (usePrebuilt) {
      const hashes = prebuiltHashesFor(unit.text, unit.legacyText) || [];
      const pickVoice = (window.Prebuilt && Prebuilt.pickVoice) || null;
      const resolveVoice = h => {
        const pe = (prebuiltManifest.entries || {})[h] || {};
        return (pickVoice && pickVoice(pe)) ||
          ((pe.voices || (pe.voice ? [pe.voice] : [])).filter(v => v && v !== '*')[0]) || prebuiltVoice();
      };
      const firstVoice = hashes.length ? resolveVoice(hashes[0]) : prebuiltVoice();
      entry.voiceUsed = firstVoice;
      entry.promise = Promise.all(hashes.map(h => Prebuilt.fetchAudioBlob(info.bookId, resolveVoice(h), h)))
        .then(blobUrls => {
          const audios = blobUrls.map(blobUrl => {
            const a = new Audio(blobUrl);
            a.preload = 'auto';
            try { a.load(); } catch (e) { /* ignore */ }
            return a;
          });
          entry.audios = audios;
          entry.audio = audios[0];
          entry.src = blobUrls[0];
          entry.prebuilt = true;
          let totalDur = 0;
          hashes.forEach(h => {
            const d = Number((prebuiltManifest.entries[h] || {}).duration) || 0;
            totalDur += d;
          });
          entry.duration = totalDur || undefined;
          pruneAudioCache();
          diag('INFO', '第 ' + i + ' 句预合成音频已就绪（本地 MP3' +
            (audios.length > 1 ? ('，旧分句 ' + audios.length + ' 段无缝拼接') : '') + '，缓存待播）');
          return entry;
        })
        .catch(err => {
          if (audioCache.get(key) === entry) audioCache.delete(key);
          releaseAudioEntry(entry);
          // 预热阶段（清单刚到手、还没点朗读）失败很常见：此刻 8766 可能没起、
          // 本机音频还没下载。此时若把 hash 加进 prebuiltFailed，这句本次会话
          // 再也不会走预合成，只能落到手机系统语音（不认 GPT 音色名就彻底没声）。
          // 预热失败只静默放弃，点真正朗读时还会重试。
          if (warmOnly) {
            diag('INFO', '预热预合成音频暂不可用，点朗读时重试: ' + errText(err));
            return Promise.reject(err);
          }
          diag('WARN', '预合成音频读取失败，回退实时合成: ' + errText(err));
          hashes.forEach(h => prebuiltFailed.add(h));
          return prepareAudio(i);
        });
      audioCache.set(key, entry);
      return entry.promise;
    }
    // 判定策略：不靠「等了多少秒」猜失败，而是用 requestId 查服务端真实状态。
    // 发出请求后 1.5 秒起按间隔查 /live/status：
    //   - 这句在服务端 activeReqId/queuedReqIds → 正在做/排队 → 继续等（冷启动慢也不误判）
    //   - 这句在 doneReqIds → 服务端已完成、只是响应还在回传 → 继续等
    //   - 这句在 failedReqIds，或四种状态都没有它 → 失败/没接到/被跳过 → 立即中止本请求重试
    // 另留一个很长的兜底超时，仅当连状态都查不到、服务端整体卡死时才最终放弃。
    const WATCH_GRACE_MS = (typeof window !== 'undefined' && window.__synthWatchDelay) || 4000;
    const WATCH_EVERY_MS = (typeof window !== 'undefined' && window.__synthWatchEvery) || 1500;
    const HARD_TIMEOUT_MS = (typeof window !== 'undefined' && window.__synthTimeoutMs) || 120000;
    const requestId = 'r' + (++synthReqSeq) + '_' + i;
    payload.requestId = requestId;
    let hardTimer = null;
    let watchTimer = null;
    let watchStopped = false;
    let synthLost = false;
    let watchMissCount = 0;
    let fetchAbortCtrl = null;   // 本次 /tts 请求的中止器，watch 判定失败时用它中断
    const doFetch = () => {
      if (controller && controller.signal.aborted) throw new Error('已取消');
      // 兜底超时与「停止朗读」controller 并联：任一触发都中断本次请求。
      let signal = controller ? controller.signal : undefined;
      if (typeof AbortController !== 'undefined') {
        fetchAbortCtrl = new AbortController();
        const abortCtrl = fetchAbortCtrl;
        hardTimer = setTimeout(() => {
          diag('WARN', '第 ' + i + ' 句兜底超时（' + Math.round(HARD_TIMEOUT_MS / 1000) +
            ' 秒仍无明确状态），放弃');
          synthLost = true;
          abortCtrl.abort();
        }, HARD_TIMEOUT_MS);
        if (controller && typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
          signal = AbortSignal.any([controller.signal, abortCtrl.signal]);
        } else if (controller) {
          if (controller.signal.aborted) abortCtrl.abort();
          else controller.signal.addEventListener('abort', () => abortCtrl.abort(), { once: true });
          signal = abortCtrl.signal;
        } else {
          signal = abortCtrl.signal;
        }
      }
      const stopWatch = () => {
        watchStopped = true;
        if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      };
      // 按服务端状态判定这句的结局。查询失败不据此下结论，下次再查。
      const watch = () => {
        if (watchStopped) return;
        fetch(localAiBase() + '/live/status', { method: 'GET' })
          .then(resp => { if (!resp.ok) throw new Error('status'); return resp.json(); })
          .then(st => {
            if (watchStopped || !st) return;
            const done = st.doneReqIds || [];
            const failed = st.failedReqIds || [];
            const queued = st.queuedReqIds || [];
            const active = st.activeReqId || '';
            if (done.indexOf(requestId) >= 0 || active === requestId || queued.indexOf(requestId) >= 0) {
              // 正在合成 / 排队 / 服务端已完成只是响应在回传——都继续等，不误判
              watchMissCount = 0;
              watchTimer = setTimeout(watch, WATCH_EVERY_MS);
              return;
            }
            const explicitFail = failed.indexOf(requestId) >= 0;
            if (!explicitFail && ++watchMissCount < 2) {
              // 偶发排队/预检延迟：连续两次未见再判失败，避免误杀正在回传的响应（WinError 10053）
              watchTimer = setTimeout(watch, WATCH_EVERY_MS);
              return;
            }
            // 既不在完成/在做/排队，服务端还明确报了失败或连续两次查无此单
            diag('WARN', '第 ' + i + ' 句按服务端状态判定为失败/未接到（reqId=' + requestId +
              '，state=' + (st.state || '?') + '），中止本请求重试');
            synthLost = true;
            try { if (fetchAbortCtrl) fetchAbortCtrl.abort(); } catch (e) { /* ignore */ }
          })
          .catch(() => { if (!watchStopped) watchTimer = setTimeout(watch, WATCH_EVERY_MS); });
      };
      watchTimer = setTimeout(watch, WATCH_GRACE_MS);
      return fetch(localAiBase() + '/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: signal
      })
        .then(resp => {
          if (!resp.ok) return responseDetail(resp).then(d => { throw new Error(d); });
          return resp.json();
        })
        .then(data => {
          stopWatch();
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
          // 实时合成这条用的是 payload 里提交的设置音色，记下来给详情按真实来源显示。
          entry.voiceUsed = payload.voice || settings.ttsVoice;
          // 新音色已合成就绪，释放同句旧兜底缓存（若非正在播的那条），完成平滑替换。
          releaseFallbackAt(i);
          pruneAudioCache();
          if (data.prebuiltSaved && payload.bookId === info.bookId) {
            refreshPrebuilt(true).catch(() => {});
          }
          return entry;
        })
        .catch(err => {
          stopWatch();
          if (audioCache.get(key) === entry) audioCache.delete(key);
          releaseAudioEntry(entry);
          if (synthLost) {
            const e = new Error('合成失败（服务端状态判定）');
            e.synthTimeout = true;
            throw e;
          }
          throw err;
        });
    };
    // 切音色/清池时排队任务被作废会 resolve(undefined)，这里仍交回 entry，
    // 避免调用方把 undefined 当音频对象用（正在合成当前句时切音色也会走到）。
    // 传 i：覆盖模式下从后往前合成，队列据此跳过已被朗读越过的句子。
    entry.promise = enqueueSynth(doFetch, unit.text, !!allowLegacy, i).then(res => {
      if (!res || !res.audio) {
        if (audioCache.get(key) === entry) audioCache.delete(key);
        throw new Error('合成任务已取消');
      }
      return res;
    });
    audioCache.set(key, entry);
    return entry.promise;
  }

  // 这句是否有可直接播放的预合成音频。手机端引擎是 android，但预合成音频
  // 与引擎无关，照样可以提前取到缓存里。
  function canPrefetchAudio(i) {
    const u = units[i];
    return !!(u && prefersPrebuilt() && hasPrebuilt(u.text, u.legacyText));
  }

  // 覆盖模式：计算当前朗读位置前方的合法预取窗口 [start, end]
  function coverWindowBounds() {
    const onlyCurrent = !!(Settings.get && Settings.get().onlyCurrentChapter);
    const cur = units[index];
    const ahead = prefetchAheadCount(index);
    audioCacheKeep = Math.max(audioCacheKeep, ahead + 4);
    let winEnd = index;
    for (let step = 1; step <= ahead; step += 1) {
      const next = index + step;
      if (next >= units.length) break;
      if (scopeEnd >= 0 && next > scopeEnd) break;
      if (onlyCurrent && cur && units[next] && cur.chapter !== undefined &&
          units[next].chapter !== undefined && cur.chapter !== units[next].chapter) break;
      winEnd = next;
    }
    return { start: index + 1, end: winEnd };
  }

  // 覆盖模式动态选点：
  // 1) 还没定锚点、或锚点已被朗读越过（coverAnchor <= index）→ 把锚点重新定在当前窗口最后一条；
  // 2) 从锚点往回扫到 index+1，优先找还没用新音色合成的那条（从后往前慢慢替换）；
  // 3) 若 index+1..coverAnchor 已全部换成新音色（已成功接轨），再顺延往后补新进窗口的句子。
  function pickNextCoverTarget() {
    const win = coverWindowBounds();
    if (win.end < win.start) return -1;
    if (coverAnchor <= index || coverAnchor > win.end) {
      coverAnchor = win.end;
    }
    for (let i = coverAnchor; i >= win.start; i -= 1) {
      if (!isFreshReadyOrPending(i)) return i;
    }
    for (let i = coverAnchor + 1; i <= win.end; i += 1) {
      if (!isFreshReadyOrPending(i)) {
        coverAnchor = i;
        return i;
      }
    }
    return -1;
  }

  // 覆盖模式单步动态泵：每次只挑当前最该用新音色合成的那一条，
  // 合成完毕后再根据此刻最新的朗读进度重新选点，避免静态排队过期。
  function pumpCoverSynth() {
    if (!playing || !isCoverMode()) {
      coverPumpRunning = false;
      return;
    }
    if (!(engine() === 'local-ai' && localAiReady)) {
      coverPumpRunning = false;
      return;
    }
    if (coverPumpRunning) return;
    const target = pickNextCoverTarget();
    if (target < 0) return;
    coverPumpRunning = true;
    const myGen = coverPumpGen;
    diag('INFO', '覆盖模式：后台用新音色合成第 ' + target + ' 句（当前朗读第 ' + index + ' 句，锚点 ' + coverAnchor + '）');
    prepareAudio(target, true)
      .then(() => {
        diag('INFO', '覆盖模式：第 ' + target + ' 句新音色已就绪并替换缓存');
      })
      .catch(err => {
        diag('WARN', '覆盖模式：第 ' + target + ' 句新音色合成失败: ' + errText(err));
      })
      .finally(() => {
        if (myGen !== coverPumpGen) return;
        coverPumpRunning = false;
        if (playing && isCoverMode()) {
          // 稍微让出事件循环，再根据最新朗读位置挑下一条
          setTimeout(pumpCoverSynth, 0);
        }
      });
  }

  // 连续预取后几句：当前句开始播放后就按 下一句 → 下下句 的顺序后台备好音频，
  // 不等当前句播完，句间无需等待接口/IndexedDB 读取。
  function prefetchNext() {
    if (!playing || paused) return;
    // 覆盖模式（电脑端已有预合成 + 强制用当前音色）：
    // 1) 下一两句还没换上新音色但有离线语音的，提前预读到本地兜底缓存，保证句间 0 停顿；
    // 2) 新音色通过单步动态泵从窗口最后一条慢慢往回替换，被越过就重新瞄准最后一条。
    if (isCoverMode()) {
      const win = coverWindowBounds();
      for (let i = win.start; i <= Math.min(win.end, index + 2); i += 1) {
        if (!isFreshReadyOrPending(i) && units[i] && hasPrebuilt(units[i].text, units[i].legacyText)) {
          prepareFallbackPrebuilt(i, true).catch(() => {});
        }
      }
      pumpCoverSynth();
      return;
    }
    // 本地 AI 可以预取实时合成；其它引擎（手机）只预取预合成音频。
    const aiOkay = engine() === 'local-ai' && localAiReady;
    const pbOkay = prefersPrebuilt() && !!prebuiltManifest;
    if (!aiOkay && !pbOkay) return;
    const onlyCurrent = !!(Settings.get && Settings.get().onlyCurrentChapter);
    const cur = units[index];
    const ahead = prefetchAheadCount(index);
    audioCacheKeep = Math.max(audioCacheKeep, ahead + 4);
    for (let step = 1; step <= ahead; step += 1) {
      const next = index + step;
      if (next >= units.length) break;
      // 只读当前页时不提前合成页外句子，省算力也避免读到页外
      if (scopeEnd >= 0 && next > scopeEnd) break;
      if (onlyCurrent && cur && units[next] && cur.chapter !== undefined &&
          units[next].chapter !== undefined && cur.chapter !== units[next].chapter) break;
      if (audioCache.has(audioCacheKey(next))) continue;
      // 手机端绝不因预取触发实时 AI 合成，只取已经存在的本地 MP3。
      if (!aiOkay && !canPrefetchAudio(next)) continue;
      // 预取后句同样是非当前句：网络抖动导致失败不该永久把它打成系统语音，
      // 轮到它真正朗读时还会重试预合成。
      prepareAudio(next, true).then(() => {
        diag('INFO', (canPrefetchAudio(next) ? '已预取预合成音频' : '已预合成') +
          '第 ' + next + ' 句（提前 ' + step + ' 句），可无缝衔接');
      }).catch(err => {
        diag('WARN', '预取第 ' + next + ' 句失败: ' + errText(err));
      });
    }
  }

  // 切到别的 App 时（页面 hidden）趁 JS 还活跃，小批量预取几句作兜底。
  // 主力是原生前台服务：进程保持前台，读完一句现取下一句不会被冻结；
  // 这里只留一小段缓冲，应付个别机型前台服务被限制、后台 JS 仍被节流的瞬间。
  // 不再一次堆 200 句进内存——那会白占内存，和「别为达目的把性能搞炸」相悖。
  function prepareForBackground() {
    if (!playing || paused || !units.length) return 0;
    const BG_AHEAD = 16; // 前台服务打底，这里只备十几句兜底，不无限堆内存
    audioCacheKeep = Math.max(audioCacheKeep, BG_AHEAD + 4);
    let queued = 0;
    for (let step = 1; step <= BG_AHEAD; step += 1) {
      const n = index + step;
      if (n >= units.length) break;
      if (scopeEnd >= 0 && n > scopeEnd) break;
      if (audioCache.has(audioCacheKey(n))) continue;
      if (!canPrefetchAudio(n)) continue;
      prepareAudio(n, true).catch(() => {});
      queued += 1;
    }
    if (queued) diag('INFO', '切后台预取 ' + queued + ' 句音频进内存，避免后台取音卡住');
    return queued;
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

  // 把已缓存的「当前句 + 后几句」迁移保留，保证播放不中断：
  // - toFallback=true（覆盖模式/切换强制音色）：移入 fallbackAudioCache，不占用新音色 key，
  //   让旧音频继续照常播完，同时后台新音色从窗口末尾慢慢往回替换；
  // - toFallback=false（普通实时朗读切音色）：过户到新 key，旧句读完后从缓存缺口补新音色。
  function carryOverCachedTail(toFallback) {
    if (!playing) { clearUpcomingAudio(); return 0; }
    const moving = [];
    const aborting = [];
    audioCache.forEach((entry, key) => {
      const n = parseInt(String(key).split('|')[0], 10);
      if (!isNaN(n) && n >= index && entry.audio) {
        moving.push({ n: n, entry: entry, key: key });
      } else if (!entry.audio && (isNaN(n) || n > index || !!currentAudio)) {
        // 还在后台排队的旧音色未完成预取任务：直接中止释放，避免挡住新音色合成队列
        aborting.push({ key: key, entry: entry });
      }
    });
    aborting.forEach(a => {
      audioCache.delete(a.key);
      releaseAudioEntry(a.entry);
    });
    moving.forEach(m => {
      audioCache.delete(m.key);
      m.entry.legacyVoice = true;
      if (toFallback) {
        const fk = fallbackCacheKey(m.n);
        if (!fallbackAudioCache.has(fk)) {
          fallbackAudioCache.set(fk, m.entry);
        }
      } else {
        audioCache.set(audioCacheKey(m.n), m.entry);
      }
    });
    return moving.length;
  }

  // 切换「已有离线语音也用当前新音色朗读」开关：
  // 朗读中绝不中断当前正在播的音频，把已缓存音频转作兜底继续读，后台按新模式平滑接管。
  function forceFreshVoiceChanged() {
    if (!playing) {
      clearAudioCache();
      return;
    }
    const cover = isCoverMode();
    const carried = carryOverCachedTail(cover);
    // 作废旧模式下尚未发出的排队合成任务，并重置覆盖锚点
    synthGeneration += 1;
    synthChain = Promise.resolve();
    coverAnchor = -1;
    coverPumpRunning = false;
    coverPumpGen += 1;
    const nextVoice = Settings.get().ttsVoice;
    if (cover) {
      warmGptVoice(nextVoice);
      diag('INFO', '已开启覆盖模式：保留 ' + carried + ' 句已有缓存继续朗读，后台用 ' + nextVoice + ' 从窗口末尾往回替换');
    } else {
      diag('INFO', '已关闭覆盖模式：保留 ' + carried + ' 句已有缓存继续朗读，后续优先使用离线语音');
    }
    reportSynthQueue();
    prefetchNext();
  }

  function voiceChanged() {
    const cover = isCoverMode();
    const carried = carryOverCachedTail(cover);
    prebuiltFailed.clear();
    refreshPrebuilt(true);
    if (!playing) return;
    if (cover) {
      // 覆盖模式下换音色：作废旧音色未执行的队列，重置锚点从窗口最后一条重新往回替换
      synthGeneration += 1;
      synthChain = Promise.resolve();
      coverAnchor = -1;
      coverPumpRunning = false;
      coverPumpGen += 1;
    }
    if (carried > 0 && typeof callbacks.onNotice === 'function') {
      callbacks.onNotice(cover
        ? '已有语音继续朗读，后台用新音色从后往前平滑替换'
        : '已缓存的 ' + carried + ' 句按原音色读完，新音色从缓存缺口开始');
    }
    // 新音色的模型在尾巴播放期间后台加载，接上时不空等。
    // 切音色引起的加载单独显示「正在加载音色」，和普通引擎加载区分。
    const nextVoice = Settings.get().ttsVoice;
    if (playing && isGptVoice(nextVoice) && !engineReadyFor(nextVoice)) {
      loadingVoiceLabel = true;
      notifyEngineLoading(nextVoice);
    } else {
      warmGptVoice(nextVoice);
    }
    // 手机端没有实时合成，但切音色后仍要把新音色的预合成音频提前备好。
    if (!cover && (engine() !== 'local-ai' || !localAiReady) &&
        (!prefersPrebuilt() || !prebuiltManifest)) return;
    diag('INFO', '音色切换为 ' + Settings.get().ttsVoice + '，已缓存的 ' + carried + ' 句继续读完' +
      (cover ? '，覆盖模式从窗口末尾往回替换' : '，缺口按新音色补'));
    reportSynthQueue();
    prefetchNext();
  }

  let audioWatchTimer = null;
  function clearAudioWatch() {
    if (audioWatchTimer) { clearInterval(audioWatchTimer); audioWatchTimer = null; }
  }

  function recoverOrSkip(unit, currentIndex, id, reason, retryFn) {
    clearAudioWatch();
    if (!playing || id !== String(currentId)) return;
    const key = audioCacheKey(currentIndex);
    const bad = audioCache.get(key);
    if (bad) {
      audioCache.delete(key);
      try { releaseAudioEntry(bad); } catch (e) { /* ignore */ }
    }
    const retryKey = currentIndex + '|' + id;
    const tried = synthRetryCounts.get(retryKey) || 0;
    if (tried < 1 && typeof retryFn === 'function') {
      synthRetryCounts.set(retryKey, tried + 1);
      diag('WARN', '第 ' + currentIndex + ' 句' + reason + '，重试一次');
      callbacks.onStatus('正在重试本句…');
      setTimeout(() => {
        if (playing && id === String(currentId) && !paused) retryFn();
      }, 250);
      return;
    }
    synthRetryCounts.delete(retryKey);
    diag('WARN', '第 ' + currentIndex + ' 句重试后仍失败（' + reason + '），跳过继续下一句');
    if (typeof callbacks.onNotice === 'function') {
      callbacks.onNotice('一句朗读失败已跳过：' + briefReason((unit && unit.text) || '').slice(0, 40));
    }
    chunkDone(id, false);
  }

  function playPreparedAudio(entry, id, onPlaybackFail) {
    clearAudioWatch();
    const list = (entry && entry.audios && entry.audios.length)
      ? entry.audios
      : (entry && entry.audio ? [entry.audio] : []);
    if (!list.length || list.some(a => !a || a.error)) {
      return Promise.reject(new Error('音频对象无效或加载失败'));
    }
    activeChannel = engine() === 'ai' ? 'ai' : 'local-ai';
    let segIdx = 0;

    const handleFail = msg => {
      clearAudioWatch();
      if (!playing || id !== String(currentId)) return;
      diag('ERR', msg);
      if (typeof onPlaybackFail === 'function') {
        onPlaybackFail(new Error(msg));
      } else {
        recoverOrSkip(units[index], index, id, msg, () => speakCurrent(true));
      }
    };

    const startSegment = k => {
      clearAudioWatch();
      segIdx = k;
      const audio = list[k];
      currentAudio = audio;
      const startedAt = Date.now();
      let lastTime = -1;
      let lastAdvanceAt = startedAt;
      const finishSegment = () => {
        clearAudioWatch();
        if (!playing || id !== String(currentId)) return;
        if (segIdx + 1 < list.length) {
          startSegment(segIdx + 1).catch(err => handleFail('拼接段播放失败：' + errText(err)));
        } else {
          chunkDone(id);
        }
      };
      audio.onended = finishSegment;
      audio.ontimeupdate = () => {
        if (!playing || paused || id !== String(currentId)) return;
        if (audio.currentTime !== lastTime) {
          lastTime = audio.currentTime;
          lastAdvanceAt = Date.now();
        }
        const d = audio.duration;
        if (!d || !isFinite(d) || d <= 0) return;
        const segRatio = Math.max(0, Math.min(1, audio.currentTime / d));
        const ratio = list.length > 1 ? ((segIdx + segRatio) / list.length) : segRatio;
        callbacks.onProgress(ratio);
      };
      audio.onerror = () => {
        const mediaError = audio.error ? ('code=' + audio.error.code + ' ' + (audio.error.message || '')) : '未知媒体错误';
        handleFail('AI 音频播放失败：' + mediaError);
      };
      // 播放卡死看门狗：捕获 Chromium/WebView2 丢失 onended 或 currentTime 长时间停滞，彻底解决读着读着静默停住
      audioWatchTimer = setInterval(() => {
        if (!playing || id !== String(currentId) || currentAudio !== audio) {
          clearAudioWatch();
          return;
        }
        if (paused) { lastAdvanceAt = Date.now(); return; }
        if (audio.ended) {
          diag('WARN', '音频已播完但丢失 ended 事件，自动推进下一句');
          finishSegment();
          return;
        }
        if (audio.currentTime !== lastTime) {
          lastTime = audio.currentTime;
          lastAdvanceAt = Date.now();
          return;
        }
        const stalledMs = Date.now() - lastAdvanceAt;
        const d = audio.duration;
        const rate = Math.max(0.25, playbackRateValue());
        const maxTotalMs = (isFinite(d) && d > 0) ? Math.max(15000, (d / rate) * 1000 + 8000) : 90000;
        if (stalledMs > 12000 || (Date.now() - startedAt) > maxTotalMs) {
          try { audio.pause(); } catch (e) { /* ignore */ }
          handleFail('音频播放停滞超时（' + Math.round(stalledMs / 1000) + 's）');
        }
      }, 1000);
      try { audio.currentTime = 0; } catch (e) { /* ignore */ }
      applyPlaybackRate();
      const p = audio.play();
      if (!p || !p.catch) return Promise.resolve();
      return p.catch(err => {
        clearAudioWatch();
        throw new Error('调用音频播放失败: ' + errText(err));
      });
    };

    return startSegment(0);
  }

  function speakWithLocalAi(unit, id) {
    const settings = Settings.get();
    // 预合成音频是本地文件（电脑端走 exe 自带 8765），不依赖 8766 合成服务。
    // 命中预合成时即使 8766 没起/模型没加载，也照常播放，绝不降级到系统语音。
    const prebuiltHit = hasPrebuilt(unit.text, unit.legacyText) && prefersPrebuilt();
    // 无论是否命中预合成，只要当前音色是 GPT 且模型没就绪，就尽早触发后台加载。
    warmGptVoice(settings.ttsVoice);
    if (!localAiReady && !prebuiltHit) {
      // 没有预合成兜底（尤其勾选了「强制用当前音色」），8766 可能正在启动。
      // 先显示加载提示，再等服务就绪后合成；只有服务确实起不来才回退系统语音。
      // 直接回退会既没提示、又在没中文语音包的电脑上完全没声音。
      notifyEngineLoading(settings.ttsVoice);
      if (!localAiChecked) {
        // 第一次还没探测过：立刻探测一次，成功就重试本句。
        return checkLocalAi().then(ok => {
          if (!playing || id !== String(currentId)) return;
          if (ok) speakWithLocalAi(unit, id);
          else waitForLocalAiThenSpeak(unit, id);
        });
      }
      // 已经探测过且失败：后台重试定时器在跑，这里也等它就绪，不再静默回退。
      return waitForLocalAiThenSpeak(unit, id, window.__readerAiWaitMs);
    }
    // 预合成命中不经过合成引擎；只有真的要走 GPT 模型且模型未就绪时才提示加载。
    if (!prebuiltHit) notifyEngineLoading(settings.ttsVoice);
    const currentIndex = index;
    diag('INFO', '请求本地 AI 合成第 ' + currentIndex + ' 句 voice=' + settings.ttsVoice +
      ' rate=' + settings.rate + ' pitch=' + settings.pitch + ' 文本长度=' + String(unit.text || '').length);
    // 当前句必须最先入合成队列（enqueueSynth 先入先合成），否则预取句会
    // 抢在当前句前面合成，表现为「点了这句却先合成后面几句」。
    // 先把当前句入队，再按 下一句 → 下下句 顺序预取。
    const currentPromise = prepareAudio(currentIndex, false, true);
    if (playing && id === String(currentId)) prefetchNext();
    currentPromise
      .then(entry => {
        if (!playing || id !== String(currentId)) return;
        if (!entry || !entry.audio) throw new Error('音频未就绪');
        if (paused) {
          diag('INFO', '第 ' + currentIndex + ' 句在暂停期间合成完成，已缓存，恢复后播放');
          return;
        }
        diag('INFO', '第 ' + currentIndex + ' 句音频就绪，来源=' +
          (String(entry.src || '').indexOf('data:') === 0 ? 'base64' : 'URL') +
          ' 时长=' + (entry.duration || '未知') +
          (audioCache.has(audioCacheKey(currentIndex)) ? '（已预合成）' : ''));
        return playPreparedAudio(entry, id, err => {
          recoverOrSkip(unit, currentIndex, id, errText(err), () => speakWithLocalAi(units[currentIndex], id));
        });
      })
      .catch(err => {
        const reason = (err && err.synthTimeout) ? '合成超时' : errText(err);
        recoverOrSkip(unit, currentIndex, id, reason, () => speakWithLocalAi(units[currentIndex], id));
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

  // 8766 还没起来时不要静默回退：等服务就绪后重讲本句。
  // 超时（默认 90 秒，覆盖 GPT 冷启动）后才回退系统语音，避免永久卡住。
  let aiWaitTimer = null;
  function waitForLocalAiThenSpeak(unit, id, deadlineMs) {
    const deadline = Date.now() + (deadlineMs || 90000);
    const tick = () => {
      if (!playing || id !== String(currentId)) return;
      if (localAiReady) {
        clearInterval(aiWaitTimer); aiWaitTimer = null;
        speakWithLocalAi(unit, id);
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(aiWaitTimer); aiWaitTimer = null;
        fallbackWithNotice(unit, id, '本地语音服务启动超时');
        return;
      }
      checkLocalAi();
    };
    clearInterval(aiWaitTimer);
    aiWaitTimer = setInterval(tick, 2000);
    tick();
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
        text: speakableText(unit.text) || unit.text,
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
        return playPreparedAudio({ audio: new Audio(src), src: src }, id);
      })
      .catch(err => {
        recoverOrSkip(unit, index, id, 'AI 语音接口失败：' + errText(err), () => speakWithAI(unit, id));
      });
  }

  function speakCurrent(silent) {
    if (!playing || index >= units.length) {
      if (playing) finish();
      return;
    }
    const unit = units[index];
    const id = nextId();
    // 提前跳过空句/纯空白句/纯注释标号句，防止发给 /tts 400 或突兀念出注释数字
    const cleanText = speakableText(unit && unit.text).replace(/[\s\u200b-\u200d\ufeff]+/g, '');
    if (!unit || !cleanText) {
      diag('INFO', '第 ' + index + ' 句为空白或纯注释标号，自动跳过');
      setTimeout(() => chunkDone(id, false), 0);
      return;
    }
    if (!silent) callbacks.onStart(unit, index);
    // 旧清单把「1.小标题」拼进正文音频：标题句本身没音频，但下一句的音频已经读过它。
    // 直接推进队列，不再用系统语音单独读一遍，避免同一标题响两次。
    if (window.Prebuilt && Prebuilt.isCoveredByNext && info.bookId && index + 1 < units.length) {
      const nextUnit = units[index + 1];
      if (nextUnit && nextUnit.chapter === unit.chapter &&
          Prebuilt.isCoveredByNext(info.bookId, prebuiltVoice(), unit.text, nextUnit.text)) {
        diag('INFO', '第 ' + index + ' 句「' + unit.text + '」已包含在下一句预合成音频里，跳过避免重复朗读');
        chunkDone(id, false);
        return;
      }
    }
    // 覆盖模式（电脑端已有离线语音 + 勾选强制用当前音色）：
    // 若当前句的新音色尚未合成就绪，但已有旧缓存或离线预合成音频，
    // 绝不中断停等！直接播已有音频，同时后台用新音色从窗口末尾慢慢往回替换。
    if (isCoverMode()) {
      const currentIndex = index;
      const freshEntry = audioCache.get(audioCacheKey(currentIndex));
      const hasFreshReady = !!(freshEntry && freshEntry.audio && !freshEntry.legacyVoice);
      const fbEntry = fallbackAudioCache.get(fallbackCacheKey(currentIndex));
      const hasFbReady = !!(fbEntry && fbEntry.audio);
      if (!hasFreshReady && (hasFbReady || hasPrebuilt(unit.text, unit.legacyText))) {
        legacySkip = 0;
        if (!hasFbReady && isLegacyHit(unit)) {
          let n = 0;
          for (let k = index + 1; k < units.length; k += 1) {
            const next = units[k];
            if (!next || next.chapter !== unit.chapter ||
                !unit.legacyGroup || next.legacyGroup !== unit.legacyGroup) break;
            n += 1;
          }
          legacySkip = n;
        }
        // 尽早后台预热新音色模型，并启动覆盖模式从窗口末尾往回替换
        warmGptVoice(Settings.get().ttsVoice);
        const fbPromise = hasFbReady ? Promise.resolve(fbEntry) : prepareFallbackPrebuilt(currentIndex, false);
        if (playing && id === String(currentId)) prefetchNext();
        fbPromise
          .then(entry => {
            if (!playing || id !== String(currentId)) return;
            if (!entry || !entry.audio) throw new Error('已有语音音频无效');
            if (paused) return;
            diag('INFO', '覆盖模式：第 ' + currentIndex + ' 句新音色尚未就绪，先播已有音频（不停顿）');
            readMode = entry.prebuilt ? 'prebuilt' : 'realtime';
            if (callbacks.onStatus) callbacks.onStatus(entry.prebuilt ? '朗读中 · 离线语音' : '朗读中');
            return playPreparedAudio(entry, id, err => {
              releaseFallbackAt(currentIndex);
              speakWithLocalAi(units[currentIndex], id);
            });
          })
          .catch(err => {
            diag('WARN', '覆盖模式：已有音频读取失败，回退实时合成: ' + errText(err));
            if (!playing || id !== String(currentId)) return;
            speakWithLocalAi(unit, id);
          });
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
      // 当前句先入队，后几句再预取：预取绝不能抢在当前句前面被合成/读取，
      // 否则点朗读时先备后几句、当前句最后才轮到。
      const currentPromise = prepareAudio(currentIndex, false, true);
      if (playing && id === String(currentId)) prefetchNext();
      currentPromise
        .then(entry => {
          if (!playing || id !== String(currentId)) return;
          if (!entry || !entry.audio) throw new Error('离线语音音频无效');
          if (paused) return; // 暂停期间只缓存，恢复时从缓存播放
          diag('INFO', '第 ' + currentIndex + ' 句命中整本书离线语音，优先播放本地 MP3（不经 AI 服务）');
          readMode = 'prebuilt';
          if (callbacks.onStatus) callbacks.onStatus('朗读中 · 离线语音');
          return playPreparedAudio(entry, id, err => {
            if (window.Prebuilt && Prebuilt.hashForText && info.bookId) {
              const h = Prebuilt.hashForText(info.bookId, prebuiltVoice(), unit.text);
              if (h) prebuiltFailed.add(h);
            }
            if (engine() === 'local-ai') {
              speakWithLocalAi(units[currentIndex], id);
            } else {
              recoverOrSkip(unit, currentIndex, id, errText(err), () => speakCurrent(true));
            }
          });
        })
        .catch(err => {
          diag('WARN', '离线语音读取失败，尝试实时合成或恢复: ' + errText(err));
          if (!playing || id !== String(currentId)) return;
          if (window.Prebuilt && Prebuilt.hashForText && info.bookId) {
            const h = Prebuilt.hashForText(info.bookId, prebuiltVoice(), unit.text);
            if (h) prebuiltFailed.add(h);
          }
          if (engine() === 'local-ai') {
            speakWithLocalAi(unit, id);
          } else {
            recoverOrSkip(unit, currentIndex, id, errText(err), () => speakCurrent(true));
          }
        });
      return;
    }
    // 未命中预合成：这句是实时合成/系统语音，状态别残留上一句的「预合成」。
    readMode = 'realtime';
    if (callbacks.onStatus) callbacks.onStatus('朗读中');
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
    // 每句带上「本章总句数」：状态栏要显示「本章第 N/M 句」，不能每次都回问适配器。
    const chapterCounts = Object.create(null);
    units.forEach(u => {
      if (!u) return;
      const ch = u.chapter;
      if (ch !== undefined && ch !== null) chapterCounts[ch] = (chapterCounts[ch] || 0) + 1;
    });
    units.forEach(u => { if (u) u.localTotal = chapterCounts[u.chapter] || 0; });
    info = extraInfo || {};
    index = 0;
    scopeEnd = -1;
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
      callbacks.onStatus(speakingStatusText());
      return;
    }
    playing = true;
    paused = false;
    const gen = ++playGeneration;
    const u0 = units[index];
    if (u0 && hasPrebuilt(u0.text, u0.legacyText) && prefersPrebuilt()) {
      readMode = 'prebuilt';
    }
    callbacks.onStatus(speakingStatusText());
    // 首句立即发声，不等清单：手机首次朗读时清单要走本机 IndexedDB + 电脑网络
    // 探测（实测 1.6 秒），干等会让人以为卡住。清单在 prepareTts 时已提前后台
    // 加载；这里若已就绪 prebuiltManifest 就有值，speakCurrent 直接命中本地 MP3。
    // 若这一刻还没就绪，也照常发声（系统语音/实时），不让首句被 I/O 拖住。
    speakCurrent();
    // 清单若仍在加载，后台补完即可（refreshPrebuilt 内部会写入 prebuiltManifest）；
    // 不重新发起首句，避免系统语音通道已经开口后又叠加一次预合成导致读两遍。
    // 命中预合成的后续句会自动改用本地 MP3。
    if (!prebuiltManifest && typeof refreshPrebuilt === 'function') {
      Promise.resolve(refreshPrebuilt()).catch(() => {});
    }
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
    else if (currentAudio) currentAudio.play().catch(() => { if (playing && !paused) speakCurrent(true); });
  }

  function pause() {
    if (!playing || paused) return;
    paused = true;
    clearAudioWatch();
    pauseEngine();
    callbacks.onStatus('已暂停');
  }

  function resume() {
    if (!playing || !paused) return;
    // 恢复也作废旧 play 的 pending 回调，避免它和恢复朗读各读一句抢游标。
    playGeneration += 1;
    paused = false;
    callbacks.onStatus(speakingStatusText());
    const mode = activeChannel || engine();
    if (mode === 'android') {
      speakCurrent(true);
    } else if ((mode === 'local-ai' || mode === 'ai') && (!currentAudio || currentAudio.ended || currentAudio.error || !currentAudio.src)) {
      speakCurrent(true);
    } else {
      resumeEngine();
    }
    // 恢复朗读时立即重报当前句：暂停/恢复不走 onStart，正文高亮和详情框会停在上一句，
    // 要等下一句才刷新。这里补一次 UI 同步（只更新高亮/进度，不重复触发播放）。
    if (units[index]) {
      try { callbacks.onStart(units[index], index); } catch (e) { /* ignore */ }
    }
  }

  function stop() {
    playing = false;
    paused = false;
    clearAudioWatch();
    if (enginePollTimer) { clearInterval(enginePollTimer); enginePollTimer = null; }
    if (aiWaitTimer) { clearInterval(aiWaitTimer); aiWaitTimer = null; }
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
    play, pause, resume, stop, jumpTo, seek, prepareForBackground,
    // 「仅朗读本页」：由界面按当前可见句子设置朗读队列的结束下标，-1 取消限制。
    setScopeEnd(n) { scopeEnd = Number.isFinite(n) ? n : -1; },
    requestVoices, voiceChanged, forceFreshVoiceChanged,
    // 悬浮条拖动时只更新播放器，新句开始时也沿用临时倍速。
    previewPlaybackRate(value) {
      if (previewRate === value) return;
      previewRate = value;
      applyPlaybackRate();
    },
    setPlaybackRate(value) {
      previewRate = null;
      Settings.set('playbackRate', Math.max(50, Math.min(800, Number(value) || 100)));
      applyPlaybackRate();
    },
    getVoices: () => cachedVoices,
    checkLocalAi,
    localAiReady: () => localAiReady,
    // 缓存池真实状态（已就绪句数/下一句/在途队首），给 AI 面板详情框显示。
    cacheStatus: () => cacheStatus(),
    // 当前句走预合成还是实时合成，给面板区分「已读取 / 已缓存」文案。
    readMode: () => readMode,
    // 供预合成面板判断模型是否已就绪（只读，不触发加载）
    engineState: () => ({
      gptReady: !!(localAiHealth && localAiHealth.gptReady),
      gptV4Ready: !!(localAiHealth && localAiHealth.gptV4Ready),
      gptVoiceReady: (localAiHealth && localAiHealth.gptVoiceReady) || {},
      gptLoading: !!(localAiHealth && localAiHealth.gptLoading),
      // 音色显示名与专属端口映射：让预合成提交前能区分「加载音色」与「加载引擎」
      gptVoiceNames: (localAiHealth && localAiHealth.gptVoiceNames) || {},
      gptVoicePorts: (localAiHealth && localAiHealth.gptVoicePorts) || {},
      gptLoadingVoices: (localAiHealth && localAiHealth.gptLoadingVoices) || []
    }),
    runDiagnostics,
    getLog,
    state: () => ({ playing, paused, index, total: units.length, scopeEnd, engine: engine() }),
    getPrebuiltState: () => ({
      hasManifest: !!prebuiltManifest,
      entries: prebuiltManifest ? Object.keys(prebuiltManifest.entries || {}).length : 0,
      voice: prebuiltManifest && prebuiltManifest.voice,
      key: prebuiltKey,
      failedCount: prebuiltFailed.size,
      prebuiltVoice: prebuiltVoice()
    }),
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
