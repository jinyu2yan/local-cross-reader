(function () {
  // 启动后 EPUB 恢复锚点的重排窗口：这十几秒里浏览器会先把 scrollTop 清 0，
  // 此时同步进来的远端进度若被当成真实操作，会把假 0 写成最后位置。
  // 窗口外一律按「最后真实操作时间」判断谁赢，不再额外偏袒本机。
  const appBootAt = Date.now();
  // 版本号与 android/app/build.gradle 保持一致，通用设置末尾直接显示。
  const APP_VERSION = { code: 350, name: '3.240' };
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));

  let currentBook = null;   // { id, name, type, size, data }
  let adapter = null;
  // 预合成章节表/进度/绿线会各自遍历全书取朗读单元（EPUB 每章要解析多个 spine
  // 文件，实测进面板时调用 135 次）。同书同章的结果在此复用，换书清空。
  let chapterUnitsCache = new Map();
  function getChapterUnits(index) {
    if (!adapter || !adapter.getUnitsForChapter) return Promise.resolve([]);
    const key = String((currentBook && currentBook.id) || '') + '|' + index;
    if (chapterUnitsCache.has(key)) return chapterUnitsCache.get(key);
    let p;
    try { p = Promise.resolve(adapter.getUnitsForChapter(index)); }
    catch (e) { p = Promise.resolve([]); }
    p = p.catch(() => []);
    chapterUnitsCache.set(key, p);
    return p;
  }
  window.readerConfirm = function (message, heading = '确认删除', action = '删除', titles = []) {
    const dialog = $('#reader-confirm');
    if (dialog.open) return Promise.resolve(false);
    $('#confirm-heading').textContent = heading;
    $('#confirm-message').textContent = message;
    $('#confirm-accept').textContent = action;
    const list = $('#confirm-chapters');
    list.textContent = '';
    list.hidden = !titles.length;
    titles.forEach(title => {
      const li = document.createElement('li');
      li.textContent = title;
      list.appendChild(li);
    });
    dialog.returnValue = '';
    return new Promise(resolve => {
      dialog.onclose = () => resolve(dialog.returnValue === 'yes');
      dialog.onkeydown = event => event.stopPropagation();
      $('#confirm-cancel').onclick = () => dialog.close();
      $('#confirm-accept').onclick = () => dialog.close('yes');
      dialog.showModal();
      list.scrollTop = 0;
    });
  };
  let currentUnits = [];    // 当前章节的朗读单元，供书内搜索定位
  let ttsQueue = null;      // 朗读队列：当前章 + 下一章（勾选只读当前章时仅当前章）
  let autoContinue = true;  // 读完自动进入下一章
  let lastTocChapter = -1;
  let saveTimer = null;
  let savePauseTimer = null;
  let syncTimer = null;
  let syncing = false;
  let autoSyncTimer = null;
  let hotSyncUntil = 0;        // 检测到远端推进后，高频同步持续到这个时间
  let autoSyncPaused = false;  // 仅用户翻页时暂缓拉取；朗读进度写入不暂停同步
  // 自动跟随远端进度：只有本机「停手」一段时间才跟随，正在翻页/朗读时不打断。
  // 两端都按这条规则走，谁最后真实动过就以谁为准，静置的一端自动跟过去。
  const REMOTE_FOLLOW_IDLE_MS = 10000;
  let lastLocalActionAt = Date.now();
  let followingRemote = false;
  let remotePrebuiltActive = false;  // 手机远程让电脑合成的任务：切后台不取消，回来自动下载
  let remotePrebuiltBookId = '';     // 远程任务归属的书：切到别的书后进度仍按这本书查
  let remotePrebuiltBookName = '';
  let localPrebuiltBackground = false; // 电脑本机发起的预合成也常驻：最小化/切后台只停轮询，不取消任务
  let prebuiltVoicesCache = null;    // 从电脑 /prebuilt/config 读到的音色/模型列表

  // 本次打开后的所有提示集中进右上角信息栏，不再弹浮层打断阅读。
  const infoMessages = [];
  let infoUnread = 0;

  // ---- 消息屏蔽：规则保存在本机，并通过 /api/state 在电脑和手机间同步 ----
  // scope='reason'：同一类别下原因签名完全相同的提示才屏蔽（同一个 bug 才不提示）；
  // scope='category'：该类别下的所有提示都屏蔽。
  const INFO_BLOCK_KEY = 'reader.infoBlocks.v2';
  const INFO_BLOCK_DEL_KEY = 'reader.infoBlocks.deleted.v1';
  let infoBlocks = [];
  let infoBlockDeletes = [];
  function readLocalJson(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
    catch (e) { return fallback; }
  }
  // 带超时的 fetch：网络不通时必定在 timeoutMs 内返回，不会让按钮一直没反应。
  async function fetchWithTimeout(url, timeoutMs, options) {
    const opts = Object.assign({}, options || {});
    let controller = null;
    let timer = null;
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs || 8000);
    }
    try {
      return await fetch(url, opts);
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('连接超时（' + Math.round((timeoutMs || 8000) / 1000) + ' 秒）');
      throw new Error((e && e.message) || String(e));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  // 用「范围 + 类别 + 原因」做稳定标识：两端独立添加同一规则不会重复，
  // 旧规则没有 id 也能直接参与同步，不需要数据迁移。
  function blockId(b) {
    return String((b && b.scope) || '') + '|' + String((b && b.category) || '') + '|' +
      String(b && b.scope === 'reason' ? (b.reason || '') : '');
  }
  function validBlock(b) { return !!(b && (b.scope === 'reason' || b.scope === 'category')); }
  function applyInfoDeletes() {
    infoBlocks = infoBlocks.filter(b =>
      !infoBlockDeletes.some(d => d.id === blockId(b) && Number(d.at || 0) >= Number(b.at || 0)));
  }
  function markInfoBlockDeleted(b) {
    const id = blockId(b);
    const found = infoBlockDeletes.find(d => d.id === id);
    if (found) found.at = Date.now();
    else infoBlockDeletes.push({ id, at: Date.now() });
  }
  function saveInfoBlocks() {
    try {
      localStorage.setItem(INFO_BLOCK_KEY, JSON.stringify(infoBlocks));
      localStorage.setItem(INFO_BLOCK_DEL_KEY, JSON.stringify(infoBlockDeletes));
    } catch (e) { /* ignore */ }
  }
  (function loadInfoBlocks() {
    const raw = readLocalJson(INFO_BLOCK_KEY, []);
    infoBlocks = (Array.isArray(raw) ? raw : []).filter(validBlock);
    const dels = readLocalJson(INFO_BLOCK_DEL_KEY, []);
    infoBlockDeletes = (Array.isArray(dels) ? dels : []).filter(d => d && d.id);
    applyInfoDeletes();
  })();

  // 同步接口：规则按稳定标识合并（同标识取较新），解除用墓碑传播，
  // 否则一端解除后另一端下次上传又会把规则带回来。
  window.InfoBlocks = {
    exportAll() {
      return { blocks: infoBlocks.slice(), deleted: infoBlockDeletes.slice() };
    },
    importAll(data) {
      if (!data) return false;
      const before = JSON.stringify(infoBlocks.map(blockId).sort());
      const delMap = new Map();
      infoBlockDeletes.concat(Array.isArray(data.deleted) ? data.deleted : []).forEach(d => {
        if (!d || !d.id) return;
        const prev = delMap.get(d.id);
        if (!prev || Number(d.at || 0) >= Number(prev.at || 0)) delMap.set(d.id, { id: d.id, at: Number(d.at || 0) });
      });
      infoBlockDeletes = Array.from(delMap.values());
      const map = new Map();
      infoBlocks.concat(Array.isArray(data.blocks) ? data.blocks : []).forEach(b => {
        if (!validBlock(b)) return;
        const id = blockId(b);
        const prev = map.get(id);
        if (!prev || Number(b.at || 0) >= Number(prev.at || 0)) map.set(id, b);
      });
      infoBlocks = Array.from(map.values());
      applyInfoDeletes();
      saveInfoBlocks();
      return JSON.stringify(infoBlocks.map(blockId).sort()) !== before;
    }
  };
  window.readerInfoBlocksImported = () => renderBlocksView();

  // 按关键词把提示归入固定类别，用于「屏蔽此类」和原因签名比对。
  // 顺序：越具体的类别放前面，命中即返回。
  const INFO_CATEGORIES = [
    ['prebuilt', '预合成', /预合成|合成音频|合成任务|覆盖重做|补做未合成|合成音色/],
    ['tts', '朗读语音', /朗读|语音|引擎|播放|暂停|继续朗读|语速|音调|音色|系统语音|TTS/i],
    ['sync', '同步', /同步|拉取|上传|进度与书签|电脑地址|局域网|连接电脑|连接失败|电脑 IP/],
    ['download', '下载', /下载|离线音频/],
    ['bookmark', '书签历史', /书签|历史记录|阅读历史/],
    ['connect', '连接测试', /测试并应用|测试失败|未获取到局域网地址|请先确保电脑端|防火墙/],
    ['copy', '复制', /复制|剪贴板/],
    ['book', '书架书籍', /导入|书架|书籍|本地书籍|打开一本书|选章|提取到/],
    ['settings', '设置', /设置|默认值|恢复默认|窗口已贴合|地址已应用/],
    ['other', '其它', /.*/]
  ];
  function infoCategory(text) {
    const t = String(text || '');
    for (const [id, name, re] of INFO_CATEGORIES) {
      if (re.test(t)) return { id, name };
    }
    return { id: 'other', name: '其它' };
  }

  // 原因签名：抹掉书名/数量/IP/时间等易变部分，保留错误码和关键描述，
  // 这样「同一个 bug」才会被识别为同一原因，换个错误仍是不同原因照常提示。
  function infoReason(text) {
    let s = String(text || '');
    // 先保护 HTTP 状态码，避免被后面的数字归一化抹掉
    s = s.replace(/HTTP\s+(\d{3})/gi, (m, code) => 'HTTP\u0001' + code + '\u0001');
    s = s.replace(/《[^》]*》/g, '《》')
         .replace(/「[^」]*」/g, '「」')
         .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '[IP]')
         .replace(/\d+\s*(句|章|个|条|本|页|次|秒|%|B|KB|MB|GB)/gi, '#$1')
         .replace(/\b\d+\b/g, '#')
         .replace(/HTTP\u0001(\d{3})\u0001/gi, 'HTTP $1');
    return s.replace(/\s+/g, ' ').trim();
  }

  function isInfoBlocked(category, reason) {
    return infoBlocks.some(b =>
      (b.scope === 'category' && b.category === category.id) ||
      (b.scope === 'reason' && b.category === category.id && b.reason === reason)
    );
  }
  function addInfoBlock(scope, category, reason, sample) {
    if (infoBlocks.some(b => b.scope === scope && b.category === category.id &&
        (scope === 'category' || b.reason === reason))) return false;
    infoBlocks.push({ scope, category: category.id, categoryName: category.name,
                      reason: scope === 'reason' ? reason : '', sample: String(sample || '').slice(0, 160),
                      at: Date.now() });
    saveInfoBlocks();
    renderBlocksView();
    schedulePushState();
    return true;
  }
  function removeInfoBlock(index) {
    if (index < 0 || index >= infoBlocks.length) return;
    markInfoBlockDeleted(infoBlocks[index]);
    infoBlocks.splice(index, 1);
    saveInfoBlocks();
    renderBlocksView();
    schedulePushState();
  }

  function infoTime(date) {
    return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function renderInfoCenter() {
    const list = $('#info-list');
    if (!list) return;
    list.innerHTML = '';
    // 最新的消息排在最上面（旧逻辑正序遍历，越往下时间越晚，要往下翻才看到新消息）
    [...infoMessages].reverse().forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'info-item' + (item.error ? ' error' : '');
      const meta = document.createElement('div');
      meta.className = 'info-meta';
      const time = document.createElement('span');
      time.textContent = item.time;
      const actions = document.createElement('span');
      actions.className = 'info-item-actions';
      const copy = document.createElement('button');
      copy.className = 'item-action';
      copy.textContent = '复制';
      copy.title = '复制这一条';
      copy.onclick = async event => {
        event.stopPropagation();
        await copyToClipboard(item.text, true);
        copy.textContent = '已复制';
        setTimeout(() => { copy.textContent = '复制'; }, 1200);
      };
      const block = document.createElement('button');
      block.className = 'item-action';
      block.textContent = '屏蔽';
      block.title = '不再接收这类提示';
      block.onclick = event => {
        event.stopPropagation();
        const opened = row.querySelector('.info-block-menu');
        if (opened) { opened.remove(); return; }
        row.querySelectorAll('.info-block-menu').forEach(m => m.remove());
        const menu = document.createElement('div');
        menu.className = 'info-block-menu';
        const mk = (label, title, fn) => {
          const b = document.createElement('button');
          b.className = 'mini-btn';
          b.textContent = label;
          b.title = title;
          b.onclick = ev => {
            ev.stopPropagation();
            if (fn()) toastQuiet('已屏蔽：' + item.category.name + (b.dataset.scope === 'reason' ? ' · 相同原因' : ' · 整类') + '（可在屏蔽管理里解除）');
            menu.remove();
          };
          return b;
        };
        const reasonBtn = mk('相同原因', '只屏蔽原因完全相同的提示（同一个 bug 才不提示）', () =>
          addInfoBlock('reason', item.category, item.reason, item.text));
        reasonBtn.dataset.scope = 'reason';
        const catBtn = mk('此类全部', '屏蔽「' + item.category.name + '」类别下的所有提示', () =>
          addInfoBlock('category', item.category, '', item.text));
        catBtn.dataset.scope = 'category';
        menu.appendChild(reasonBtn);
        menu.appendChild(catBtn);
        const hint = document.createElement('span');
        hint.className = 'info-block-hint';
        hint.textContent = '原因：' + (item.reason.length > 22 ? item.reason.slice(0, 22) + '…' : item.reason);
        menu.appendChild(hint);
        row.appendChild(menu);
      };
      actions.appendChild(copy);
      actions.appendChild(block);
      meta.appendChild(time);
      meta.appendChild(actions);
      const text = document.createElement('div');
      text.className = 'info-text';
      text.textContent = item.text;
      row.appendChild(meta);
      row.appendChild(text);
      list.appendChild(row);
    });
    const empty = $('#info-empty');
    if (empty) empty.classList.toggle('hidden', infoMessages.length > 0 || !$('#info-blocks-view').classList.contains('hidden'));
    const dot = $('#btn-info .info-dot');
    if (dot) dot.hidden = infoUnread === 0;
    renderBlocksView();
  }

  function renderBlocksView() {
    const list = $('#info-blocks-list');
    if (!list) return;
    list.innerHTML = '';
    infoBlocks.forEach((b, index) => {
      const row = document.createElement('div');
      row.className = 'info-block-item';
      const label = document.createElement('div');
      label.className = 'info-block-label';
      const scope = b.scope === 'reason' ? '相同原因' : '整类';
      label.textContent = '[' + scope + '] ' + (b.categoryName || b.category || '其它') +
        (b.scope === 'reason' && b.reason ? ' · ' + b.reason : '');
      const sample = document.createElement('div');
      sample.className = 'info-block-sample';
      sample.textContent = b.sample || '（示例不可用）';
      const unblock = document.createElement('button');
      unblock.className = 'item-action danger';
      unblock.textContent = '解除';
      unblock.onclick = () => { removeInfoBlock(index); toastQuiet('已解除一条屏蔽规则'); };
      row.appendChild(label);
      row.appendChild(sample);
      row.appendChild(unblock);
      list.appendChild(row);
    });
    const empty = $('#blocks-empty');
    if (empty) empty.classList.toggle('hidden', infoBlocks.length > 0);
    const clearAll = $('#btn-blocks-clear-all');
    if (clearAll) clearAll.disabled = infoBlocks.length === 0;
  }

  // 屏蔽操作自身的回执：直接记一条普通消息，但不受屏蔽规则影响，
  // 否则屏蔽完看不到反馈；仍然走信息栏，不弹窗。
  function toastQuiet(message) {
    const text = String(message == null ? '' : message);
    if (!text) return;
    infoMessages.push({ time: infoTime(new Date()), text, error: false,
                        category: { id: '__system', name: '屏蔽设置' }, reason: text });
    if (infoMessages.length > 200) infoMessages.shift();
    infoUnread += 1;
    renderInfoCenter();
  }

  function showBlocksView(on) {
    const view = $('#info-blocks-view');
    const list = $('#info-list');
    const empty = $('#info-empty');
    if (!view) return;
    view.classList.toggle('hidden', !on);
    if (list) list.classList.toggle('hidden', on);
    if (empty) empty.classList.toggle('hidden', on || infoMessages.length > 0);
    const head = $('#info-center .info-head > span:first-child');
    if (head) head.textContent = on ? '屏蔽管理' : '消息记录';
    if (on) renderBlocksView();
  }

  // 屏幕中央短暂浮层：复制这类即时回执直接弹在屏幕上，几秒后自动消失，
  // 不写进右上角消息记录（消息记录只保留真正需要留档的提示）。
  let screenToastTimer = null;
  function screenToast(message, ms) {
    const text = String(message == null ? '' : message);
    if (!text) return;
    let el = document.getElementById('screen-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'screen-toast';
      el.className = 'screen-toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add('show');
    if (screenToastTimer) clearTimeout(screenToastTimer);
    screenToastTimer = setTimeout(() => { el.classList.remove('show'); }, ms || 1600);
  }

  function toast(message) {
    const text = String(message == null ? '' : message);
    if (!text) return;
    // 去重：同一条提示短时间内重复出现（如自动下载被两次同步各触发一次）只留一条，
    // 避免信息中心刷屏。错误提示不去重，便于看出失败次数。
    const last = infoMessages[infoMessages.length - 1];
    if (last && last.text === text && !/失败|错误|不可用|error|failed/i.test(text) &&
        Date.now() - (last.at || 0) < 30000) return;
    const category = infoCategory(text);
    const reason = infoReason(text);
    if (isInfoBlocked(category, reason)) return;
    const isError = /失败|错误|不可用|error|failed/i.test(text);
    infoMessages.push({ time: infoTime(new Date()), at: Date.now(), text, error: isError, category, reason });
    if (infoMessages.length > 200) infoMessages.shift();
    infoUnread += 1;
    renderInfoCenter();
  }

  // ---- 语音模型下载器（软件内嵌界面，仅 Windows 壳可用）----
  function showModelManager() {
    const ov = $('#model-manager-overlay');
    if (!ov) return;
    ov.classList.remove('hidden');
  }
  function hideModelManager() {
    const ov = $('#model-manager-overlay');
    if (!ov) return;
    ov.classList.add('hidden');
    // 关闭时把 iframe 指向空白，避免本地 9897 服务被关后留下错误页。
    const frame = $('#mm-frame');
    if (frame) frame.src = 'about:blank';
  }
  function handleModelManagerMessage(data) {
    if (!data || !data.type) return false;
    const offer = $('#runtime-offer');
    if (data.type === 'runtime-needed' || data.type === 'runtime-error') {
      const error = data.type === 'runtime-error';
      const running = !error && data.percent >= 0;
      offer.hidden = false;
      $('#mm-hint').hidden = $('#mm-frame').hidden = true;
      const btn = $('#runtime-start'), meter = $('#runtime-progress');
      btn.disabled = running;
      meter.hidden = !running;
      meter.value = running ? data.percent : 0;
      btn.textContent = running ? (data.percent === 100 ? '正在校验并安装…' : '正在下载 · ' + data.percent + '%') : (error ? '重新安装' : '下载并安装 · 38.3 MB');
      const errors = ['','无法从 GitHub 下载，重试可续传。','文件校验失败，请移走不完整的压缩包并重新下载。','解压或检查失败，请确认磁盘空间、目录权限或尝试手动安装。','发现不完整的 runtime_portable 文件夹。为保留原文件，请换新目录安装。'];
      $('#runtime-note').textContent = error ? errors[data.code] : running ? '可以关闭此面板，安装时请保持阅读器运行。' : '';
      return true;
    }
    if (data.type === 'model-manager-ready' || data.type === 'model-manager-error') {
      offer.hidden = true;
      $('#mm-hint').hidden = $('#mm-frame').hidden = false;
    }
    if (data.type === 'model-manager-ready') {
      const frame = $('#mm-frame');
      const hint = $('#mm-hint');
      const status = $('#model-manager-status');
      if (frame) frame.src = 'http://127.0.0.1:9897/?t=' + Date.now();
      if (hint) { hint.textContent = '通用组件已安装。只用手机同步可直接关闭。下载音色后，重开阅读器即可选择。'; hint.classList.remove('error'); }
      if (status) status.textContent = '运行中';
      return true;
    }
    if (data.type === 'model-manager-error') {
      const hint = $('#mm-hint');
      const status = $('#model-manager-status');
      if (hint) { hint.textContent = '模型下载服务启动失败：' + (data.message || '未知原因') + '。可双击「模型下载」里的「打开下载管理器.bat」重试。'; hint.classList.add('error'); }
      if (status) status.textContent = '启动失败';
      toast('模型下载服务启动失败：' + (data.message || '未知原因'));
      return true;
    }
    return false;
  }

  function bindInfoCenter() {
    const btn = $('#btn-info');
    const panel = $('#info-center');
    if (!btn || !panel) return;
    const close = () => { panel.classList.add('hidden'); showBlocksView(false); };
    // 暴露给 ui-bridge 的统一浮窗关闭函数（点外面/EPUB iframe 内点击都要能收起消息框）
    window.readerCloseInfoCenter = close;
    btn.onclick = event => {
      event.stopPropagation();
      const willShow = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willShow);
      if (willShow) { infoUnread = 0; showBlocksView(false); renderInfoCenter(); }
    };
    panel.addEventListener('click', event => event.stopPropagation());
    document.addEventListener('click', close);
    const closeBtn = $('#btn-info-close');
    if (closeBtn) closeBtn.onclick = close;
    const clearBtn = $('#btn-info-clear');
    if (clearBtn) clearBtn.onclick = () => {
      infoMessages.length = 0;
      infoUnread = 0;
      showBlocksView(false);
      renderInfoCenter();
    };
    const copyAllBtn = $('#btn-info-copy-all');
    if (copyAllBtn) copyAllBtn.onclick = async () => {
      const all = infoMessages.map(m => '[' + m.time + '] ' + m.text).join('\n');
      if (!all) return;
      await copyToClipboard(all, true);
      copyAllBtn.textContent = '已复制';
      setTimeout(() => { copyAllBtn.textContent = '全部复制'; }, 1200);
    };
    const blocksBtn = $('#btn-info-blocks');
    if (blocksBtn) blocksBtn.onclick = () => showBlocksView(true);
    const backBtn = $('#btn-blocks-back');
    if (backBtn) backBtn.onclick = () => showBlocksView(false);
    const clearAllBtn = $('#btn-blocks-clear-all');
    if (clearAllBtn) clearAllBtn.onclick = async () => {
      if (!infoBlocks.length) return;
      if (!await window.readerConfirm('解除全部 ' + infoBlocks.length + ' 条屏蔽规则？', '解除全部屏蔽', '解除')) return;
      const n = infoBlocks.length;
      infoBlocks.forEach(markInfoBlockDeleted);
      infoBlocks.length = 0;
      saveInfoBlocks();
      renderBlocksView();
      schedulePushState();
      toastQuiet('已解除全部 ' + n + ' 条屏蔽规则');
    };
  }

  function formatSize(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function fileType(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (ext === 'markdown') return 'md';
    if (ext === 'htm') return 'html';
    return ['txt', 'epub', 'pdf', 'mobi', 'azw3', 'md', 'html', 'docx'].includes(ext) ? ext : 'txt';
  }

  function uid() {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('b' + Date.now() + Math.random().toString(16).slice(2));
  }

  // ---- 记住上次退出时的界面，下次打开自动恢复（手机/电脑通用） ----
  const UI_STATE_KEY = 'reader.uiState.v1';
  let uiReady = false;  // 启动恢复阶段不写回，避免默认界面覆盖保存的状态
  function saveUiState() {
    if (!uiReady) return;
    try {
      localStorage.setItem(UI_STATE_KEY, JSON.stringify({
        mobileView: document.body.dataset.mobileView || 'panel',
        panel: document.body.dataset.panel || 'library',
        sidebarHidden: document.body.classList.contains('sidebar-hidden')
      }));
    } catch (e) { /* ignore */ }
  }
  function restoreUiState() {
    try {
      const st = JSON.parse(localStorage.getItem(UI_STATE_KEY) || 'null');
      if (!st || typeof st !== 'object') return false;
      if (isMobileUi()) {
        if (st.mobileView === 'reader') mobileShow('reader');
        else mobileShow(st.panel || 'library');
      } else {
        showPanel(st.panel || 'library');
        // toggleSidebar 的参数是「是否显示」，而存的是「是否隐藏」，必须取反，
        // 否则上次收起侧栏后，下次打开反而展开（记忆一直是反的）。
        toggleSidebar(!st.sidebarHidden);
      }
      return true;
    } catch (e) { return false; }
  }

  // 顶部按钮栏空间不够时只留图标，绝不把文字挤到第二行。
  function updateToolbarCompact() {
    const bar = $('#toolbar');
    if (!bar) return;
    document.body.classList.remove('toolbar-compact');
    if (bar.scrollWidth > bar.clientWidth + 1) document.body.classList.add('toolbar-compact');
  }

  // AI 面板「举牌子」布局：顶部控制区高度实时量给下方折叠块标题做吸顶基准（--ai-top-h）。
  // 展开块内容按自身高度完整撑开、由面板整体滚动承载，不再按剩余高度平分限高。
  function updateAiTopHeight() {
    const top = $('.ai-sticky-top');
    if (!top) return;
    const h = top.getBoundingClientRect().height;
    if (h > 0) document.documentElement.style.setProperty('--ai-top-h', Math.round(h) + 'px');
  }
  // 顶部控制区高度会随「当前句详情」展开、活动条文字换行而变化；
  // 只在 toggle 时量一次会漏掉这些异步变化，吸顶标题停在旧位置就会压住展开内容。
  // 用 ResizeObserver 实时同步，保证 --ai-top-h 永远等于顶部实际高度。
  let aiTopObserver = null;
  function watchAiTopHeight() {
    const top = $('.ai-sticky-top');
    if (!top) return;
    updateAiTopHeight();
    if (aiTopObserver || !window.ResizeObserver) return;
    aiTopObserver = new ResizeObserver(() => updateAiTopHeight());
    aiTopObserver.observe(top);
  }

  // 主题变化后，让正文里书籍自带的深色文字重新按新主题判断：
  // EPUB 由 adapter.applyTheme() 内部处理，TXT/MOBI 渲染在主文档，这里兜底重算。
  // 语音标记显隐的唯一入口：只由「朗读/面板状态」决定，写在 body 的 data-marks 上。
  // 与标记颜色/透明度（纯样式）彻底分开——改色不会调用本函数，黄标就不会被弄没。
  // - 桌面：进 AI 朗读面板=on，离开=off
  // - 手机：朗读中/从朗读回正文(voiceMarks=1)=on，退出朗读(ttsExited=1)=off
  function syncMarksVisibility() {
    if (!document.body) return;
    const prev = document.body.dataset.marks;
    const ttsPlaying = !!(window.TTS && TTS.state && TTS.state().playing);
    let visible;
    if (document.body.dataset.ttsExited === '1') visible = false;
    else if (ttsPlaying) visible = true;
    else if (document.body.dataset.mobileView) visible = document.body.dataset.voiceMarks === '1';
    else visible = document.body.dataset.panel === 'ai';
    document.body.dataset.marks = visible ? 'on' : 'off';
    // EPUB 正文在 iframe 里，同步根属性；applyTheme 也会抄一次，这里补即时生效。
    try {
      if (adapter && adapter.contentDocument) {
        const d = adapter.contentDocument();
        if (d && d.documentElement) d.documentElement.dataset.marks = visible ? 'on' : 'off';
      }
    } catch (e) { /* ignore */ }
    // 从隐藏切回显示时，立即按持久化记录重画已读黄标（开书时 marks=off 会跳过首屏绘制）
    if (visible && prev !== 'on' && adapter) {
      try {
        if (adapter.syncPanelState) adapter.syncPanelState();
        else if (adapter.refreshReadMarks) adapter.refreshReadMarks();
      } catch (e) { /* ignore */ }
    }
  }
  window.readerSyncMarksVisibility = syncMarksVisibility;
  window.readerToggleCopyFloat = toggleCopyFloat;

  function applyThemeToContent() {
    if (adapter && adapter.applyTheme) adapter.applyTheme();
    const content = $('#content');
    if (content && window.ReadAdapters && ReadAdapters.liftDarkText) {
      // EPUB 的正文在 iframe 里，applyTheme 已处理；主文档这层对 TXT/MOBI 生效。
      if (!content.querySelector('iframe')) ReadAdapters.liftDarkText(content);
    }
  }

  // 阅读设置已移到右上角「Aa」悬浮窗：旧的 showPanel('settings') 调用
  // （侧栏残留入口/手机「更多」/上次界面恢复）统一改为弹出这个悬浮窗。
  function toggleLookFloat(force) {
    const box = $('#look-float');
    if (!box) return;
    const show = force === undefined ? box.classList.contains('hidden') : !!force;
    box.classList.toggle('hidden', !show);
    const btn = $('#btn-look');
    if (btn) btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    if (show) toggleCopyFloat(false); // 与复制菜单互斥
  }

  // 右上角「⧉ 复制」浮层：点按钮弹出，让用户选复制本屏还是本章。
  function toggleCopyFloat(force) {
    const box = $('#copy-float');
    if (!box) return;
    const show = force === undefined ? box.classList.contains('hidden') : !!force;
    if (show) {
      // 弹出菜单时留底选区：右键会保留选区，但点菜单项可能让选区失效，先克隆 Range 与朗读索引。
      try {
        const doc = (adapter && adapter.contentDocument && adapter.contentDocument()) || document;
        const sel = doc.getSelection ? doc.getSelection() : null;
        window.__copyMenuRange = (sel && !sel.isCollapsed && sel.rangeCount) ? sel.getRangeAt(0).cloneRange() : null;
        window.__copyMenuSelInfo = null;
        try { window.__copyMenuSelInfo = adapter && adapter.findSelectionIndex && adapter.findSelectionIndex(); } catch (e) { /* ignore */ }
      } catch (e) { window.__copyMenuRange = null; window.__copyMenuSelInfo = null; }
    }
    box.classList.toggle('hidden', !show);
    const btn = $('#btn-copy');
    if (btn) btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    if (show) toggleLookFloat(false); // 两个浮层互斥，避免叠在一起
  }

  function showPanel(name) {
    if (name === 'settings') { toggleLookFloat(true); return; }
    // 语音标记（预合成下划线 + 已读黄标）：进朗读面板就打开，朗读中点「阅读」回正文
    // 保留显示；退出朗读时由 clearReadingHighlights(full) 清掉。桌面端不看这个标志。
    if (name === 'ai') {
      document.body.dataset.voiceMarks = '1';
      document.body.dataset.ttsExited = '';
    }
    document.body.dataset.panel = name;
    syncMarksVisibility();
    $$('.tab').forEach(tab => tab.classList.toggle('active', tab.dataset.panel === name));
    $$('.panel').forEach(panel => panel.classList.toggle('active', panel.dataset.panel === name));
    if (name === 'ai') requestAnimationFrame(updateAiTopHeight);
    if (name === 'ai') { refreshVoices(); refreshPrebuiltStatus(); refreshPrebuiltDoneMarks(); refreshPrebuiltChapterView(true); }
    if (name === 'sync') {
      // 进同步面板就主动探测一次电脑连接并更新徽标：不依赖后台同步循环，
      // 更不需要先打开同一本书。用户原来以为「两端都打开同一本才能连上」，
      // 其实就是徽标一直停在「未连接」造成的误会——书库/下载本来就与当前书无关。
      if (Sync && Sync.ping) {
        Promise.resolve(Sync.ping()).then(ok => {
          const badge = $('#sync-status');
          if (badge && ok) badge.textContent = '已连接';
        }).catch(() => {});
      }
      refreshRemoteList();
    }
    if (name === 'library') syncLibraryOnDemand(); // 进书架当场按需同步一次（低频，节流）
    if (name === 'bookmarks') renderBookmarks();
    if (name === 'history') renderHistory();
    if (name === 'toc') renderToc();
    // EPUB 高亮在 iframe 内，切页后需重注入样式以同步"已读标记仅在朗读页显示"
    // TXT/MOBI/PDF 无 syncPanelState，切进听书面板时补调 refreshReadMarks 重套已读黄标
    if (adapter && adapter.syncPanelState) adapter.syncPanelState();
    else if (name === 'ai' && adapter && adapter.refreshReadMarks) adapter.refreshReadMarks();
    saveUiState();
  }

  function toggleSidebar(force) {
    const hidden = force === undefined ? !document.body.classList.contains('sidebar-hidden') : !force;
    document.body.classList.toggle('sidebar-hidden', hidden);
    saveUiState();
  }

  // ---- 手机端底部导航：书架/目录/阅读/朗读 + 更多 ----
  function isMobileUi() {
    // 和 CSS 的手机布局条件保持一致：横屏宽度变宽、高度变矮时仍走手机 UI，
    // 否则底部导航和手机专用按钮会整块消失。
    if (window.AndroidTTS) return true;
    return !!(window.matchMedia && (window.matchMedia('(max-width: 760px)').matches ||
      window.matchMedia('(max-height: 520px)').matches));
  }
  // 手机端已离开朗读面板（含切回正文）：后台整本书扫描应立刻让路，别在正文里继续占主线程。
  function leftAiPanel() {
    return isMobileUi() && (document.body.dataset.mobileView === 'reader' || document.body.dataset.panel !== 'ai');
  }
  function updateBottomNav(name) {
    const nav = $('#bottom-nav');
    if (!nav) return;
    const moreTargets = ['bookmarks', 'history', 'settings', 'sync'];
    const active = moreTargets.indexOf(name) >= 0 ? 'more' : name;
    Array.prototype.forEach.call(nav.querySelectorAll('button[data-panel]'), btn => {
      btn.classList.toggle('active', btn.getAttribute('data-panel') === active);
    });
    const more = $('#nav-more');
    if (more) more.classList.toggle('active', active === 'more');
  }
  // 朗读按钮：开始/暂停合并为一个切换键，按当前状态高亮；停止单独一个。
  function setTtsButtons(mode) {
    // 明确停止后下次点朗读仍从第一句开始；只有「跳到最后已读」这类
    // 主动指定当前句的动作才会重新设置 pendingTtsStartIndex。
    if (mode === 'stop') { pendingTtsStartIndex = -1; releaseBoost(); }
    const toggle = $('#tts-playpause');
    if (toggle) {
      // UI规范：图标走 SVG symbol，文字单独放 .js-ttslabel，避免 emoji 撑高按钮
      const label = mode === 'play' ? '暂停' : (mode === 'pause' ? '继续朗读' : '开始朗读');
      const lab = toggle.querySelector('.js-ttslabel');
      if (lab && lab.textContent !== label) lab.textContent = label;
      const use = toggle.querySelector('.js-playico use');
      if (use) use.setAttribute('href', mode === 'play' ? '#i-pause' : '#i-play');
      toggle.classList.toggle('active', mode === 'play' || mode === 'pause');
    }
    const stop = $('#tts-stop');
    if (stop) stop.classList.toggle('active', mode === 'stop');
    // 手机倍速窗里的小播放键跟着主按钮状态切换图标
    const mini = $('#speed-float-play');
    if (mini) {
      const use = mini.querySelector('.js-playico use');
      if (use) use.setAttribute('href', mode === 'play' ? '#i-pause' : '#i-play');
      mini.title = mode === 'play' ? '暂停' : '播放';
    }
    const mobile = $('#btn-mobile-play');
    if (mobile) {
      const use = mobile.querySelector('.js-playico use');
      if (use) use.setAttribute('href', mode === 'play' ? '#i-pause' : '#i-play');
      mobile.title = mode === 'play' ? '暂停朗读' : (mode === 'pause' ? '继续朗读' : '开始朗读');
      mobile.classList.toggle('active', mode === 'play' || mode === 'pause');
    }
    // 安卓：把朗读状态同步到系统媒体会话，通知栏/锁屏/耳机按键才能控制播放暂停。
    // 这里覆盖开始、暂停、继续、停止所有路径（它们最终都会更新朗读按钮状态）。
    if (window.AndroidMedia && window.AndroidMedia.update) {
      try {
        window.AndroidMedia.update(mode, (currentBook && currentBook.name) || '本地阅读器');
      } catch (e) { /* ignore */ }
    }
    refreshStepButtons();
  }

  // ===== AI 面板当前活动提示条 =====
  // 收起朗读控制标签时也能看到「现在在干什么」：朗读显示加载引擎/正在读哪句，
  // 后台预合成显示 N/M 句。两件事可以同时发生，状态栏把两段并列写出来：
  // 前半是前台朗读（实时合成 / 读预合成），后半是后台预合成进度，互不遮挡。
  let ttsActivity = { state: 'idle', text: '' };      // 前台朗读态，来自 TTS.onStatus
  let pbActivity = { state: 'idle', text: '', detail: '' }; // 后台预合成态，来自 setPrebuiltStatus
  let aiActivity = { source: '', state: 'idle', text: '就绪', detail: '' }; // 合成后的最终显示
  let ttsCurrentText = '';
  let ttsCache = { ready: 0, nextText: '', synthText: '' }; // 缓存池真实状态（已备好/下一句/在途）
  let ttsCurIndex = 0, ttsCurTotal = 0;
  let ttsCurLocal = -1;  // 当前句在本章内的序号（0 起），状态栏有空位时显示「第 N/M 句」
  let ttsCurLocalTotal = -1; // 本章总句数，配合 ttsCurLocal 显示「第 N/M 句」
  let ttsCurChapter = -1; // 当前句所在章，供「当前句之后设为未读」定位
  // 「跳到最后已读」/开书恢复：正文已把某句画成当前句，这个游标决定下次点
  // 「继续朗读」从哪句起读。-1 表示按原行为从第一句开始。
  let pendingTtsStartIndex = -1;

  // 把「前台朗读」和「后台预合成」两段拼成一条状态栏文案。
  // 主 highlight（圆点颜色/忙碌态）取前台朗读优先，朗读空闲时才用后台态。
  function renderAiActivity() {
    const bar = $('#ai-activity-bar');
    const txt = $('#ai-activity-text');
    const detail = $('#ai-current-detail');
    if (!bar || !txt) return;
    // 前台在朗读/加载/出错或暂停时都占一段；只有明确的停止/完成/空闲才退让，
    // 避免暂停时顶上状态条错显示成「就绪」、与下方展开详情「朗读已暂停」矛盾。
    const ttsPausedTop = /暂停/.test(ttsActivity.text || '');
    const ttsOn = (ttsActivity.state !== 'idle' && !!ttsActivity.text) || ttsPausedTop;
    const parts = [];
    // 状态栏窄条只放来源/进度，不写句序；「本章第 N/M 句」放展开详情里（见下方 bigLines）。
    if (ttsOn) parts.push(ttsPausedTop ? '朗读已暂停' : ttsActivity.text);
    if (pbActivity.text) parts.push(pbActivity.text);
    const baseText = parts.length ? parts.join(' ｜ ') : '就绪';
    const state = (ttsActivity.state !== 'idle' && !!ttsActivity.text) ? ttsActivity.state
      : (pbActivity.state !== 'idle' ? pbActivity.state : 'idle');
    aiActivity = {
      source: ttsOn ? 'tts' : (pbActivity.text ? 'prebuilt' : ''),
      state: state,
      text: baseText,
      detail: pbActivity.detail
    };
    // 状态栏只留最精简的来源/进度；句序等详细信息放展开详情里，窄条不塞长文案。
    txt.textContent = baseText;
    txt.title = baseText;
    bar.classList.remove('is-busy', 'is-speaking', 'is-error', 'is-idle');
    bar.classList.add('is-' + (state || 'idle'));
    if (detail) {
      const countEl = detail.querySelector('#ai-detail-count');
      const sentenceEl = detail.querySelector('#ai-detail-sentence');
      // 大字两行放一块：第一行「正在预合成」完整进度，第二行「正在朗读」来源。
      // 状态栏窄只写百分比，这里给出服务端算好的 N/M 句和百分比。
      // pbActivity.detail 是 setPrebuiltStatus 存下的完整文案（如「正在预合成：123 / 5906 句（2%）」）。
      const pbFull = (pbActivity.state !== 'idle' && (pbActivity.detail || pbActivity.text))
        ? (pbActivity.detail || pbActivity.text) : '';
      // 暂停也算朗读态：朗读缓存还在，暂停时那一行的「已缓存 N 句」不能丢；
      // 只有明确的「已停止/就绪/空」才算真的没在朗读。
      const ttsLive = ttsActivity.state !== 'idle' && !!ttsActivity.text;
      const ttsPaused = /暂停/.test(ttsActivity.text || '');
      const ttsOn = ttsLive || ttsPaused;
      const readMode = (window.TTS && TTS.readMode) ? TTS.readMode() : 'realtime';
      const isPrebuiltRead = readMode === 'prebuilt';
      const bigLines = [];
      const pbLoading = /正在加载/.test(pbFull);
      if (pbFull) bigLines.push('正在预合成：' + pbFull.replace(/^正在预合成[:：]\s*/, ''));
      if (ttsOn) {
        let ttsLine;
        const ttsLoading = !ttsPaused && (ttsActivity.state === 'busy' || /加载/.test(ttsActivity.text));
        if (ttsPaused) ttsLine = '朗读已暂停';
        else if (ttsLoading) ttsLine = ttsActivity.text;
        else ttsLine = '正在朗读 · ' + (isPrebuiltRead ? '离线语音' : '实时合成');
        // 详情空间够：补上当前章节第几句（状态栏窄条只放精简来源，这里写全）。
        if (ttsCurLocal >= 0) {
          ttsLine += ttsCurLocalTotal > ttsCurLocal + 1
            ? '（本章第 ' + (ttsCurLocal + 1) + '/' + ttsCurLocalTotal + ' 句）'
            : '（本章第 ' + (ttsCurLocal + 1) + ' 句）';
        }
        // 前台与后台都在等同一个引擎/音色加载时，不重复刷两行加载提示
        if (!(pbFull && pbLoading && ttsLoading)) bigLines.push(ttsLine);
      }
      const countText = bigLines.length ? bigLines.join('\n') : '就绪';
      if (countEl) countEl.textContent = countText;
      // 小字按「片段数组」增量拼装：以后加新状态只 push 一段，不重写整段逻辑。
      // 绝不在这里重复写后台预合成——大字第一行已写，暂停时上下重复就是噪音。
      // 统计口径按缓存池每句的真实来源分类，不再拿当前一句的 readMode 一刀切：
      // 整段实时朗读里，那些从已存预合成读出的句照样计入「已读取」。
      const sentParts = [];
      const c = ttsCache || {};
      const readReady = Number(c.readReady), realtimeReady = Number(c.realtimeReady);
      const hasSplit = Number.isFinite(readReady) && Number.isFinite(realtimeReady) && (readReady + realtimeReady) > 0;
      if (hasSplit) {
        const bits = [];
        if (readReady > 0) bits.push('已读取 ' + readReady + ' 句');
        if (realtimeReady > 0) bits.push('已缓存 ' + realtimeReady + ' 句');
        sentParts.push(bits.join('、'));
      } else {
        // 兼容旧口径（未带分类字段的调用方 / 还没备货）：沿用当前句来源。
        sentParts.push((isPrebuiltRead ? '已读取 ' : '已缓存 ') + (c.ready || 0) + ' 句');
      }
      // 音色分布：只要缓存池里有句子就展示（预合成读取与实时合成各自用什么音色）。
      const segs = c.voiceSegments || [];
      if (segs.length) sentParts.push('音色：' + segs.map(x => (x.count || 0) + '句' + voiceShort(x.voice)).join('、'));
      // 正在合成哪句：有在途实时合成就展示，慢读时如实反映跟不上。
      const synth = String(c.synthText || '').trim();
      if (synth) sentParts.push('正在合成：' + synth);
      const sentText = ttsOn ? sentParts.join(' · ') : '';
      if (sentenceEl) {
        sentenceEl.style.display = sentText ? '' : 'none';
        sentenceEl.textContent = sentText;
      }
      detail.title = countText + (sentText ? '\n' + sentText : '');
    }
  }

  // 朗读侧状态：来自 TTS.onStatus。文案见 tts.js。
  function setTtsActivity(status) {
    const s = String(status || '');
    const st = (window.TTS && TTS.state) ? TTS.state() : {};
    ttsCurTotal = st.total || ttsCurTotal;
    let state = 'idle', text = s;
    const isPaused = /暂停/.test(s);
    // 非朗读且非暂停态（停止/完成/出错/加载）清掉章内句序；暂停时保留句序供详情框展示。
    if (s.indexOf('朗读中') !== 0 && !isPaused) ttsCurLocal = -1;
    if (/出错|失败|错误/.test(s)) state = 'error';
    else if (/加载|重试|切换系统语音/.test(s)) state = 'busy';
    else if (isPaused) {
      state = 'idle';
      text = '朗读已暂停';
    } else if (s.indexOf('朗读中') === 0) {
      state = 'speaking';
      // 优先以文案与 TTS.readMode() 双重判定来源，避免恢复朗读时误写成「实时合成」。
      const isPrebuilt = /离线语音|预合成/.test(s) || (window.TTS && TTS.readMode && TTS.readMode() === 'prebuilt');
      text = isPrebuilt ? '朗读中 · 离线语音' : '朗读中 · 实时合成';
    }
    ttsActivity = { state, text };
    renderAiActivity();
  }

  // 停播后清掉正文里的朗读痕迹。默认只清蓝色当前句（保留已读黄）；
  // 手机端点「阅读」退出朗读模式时传 full=true，连已读黄和预合成绿线一起清掉。
  function clearReadingHighlights(full) {
    // 手机退出朗读模式（full）：打开抑制开关，让 adapters 的 MutationObserver/轮询
    // 不再把已读黄标、预合成绿线重套回来——否则清掉后隔一会又冒出来。
    if (full && document.body) {
      document.body.dataset.ttsExited = '1';
      // 退出朗读：语音标记（下划线+黄标）一并关掉，后续正文页不再做整章匹配。
      document.body.dataset.voiceMarks = '';
    }
    syncMarksVisibility();
    // 退出朗读时一并撤掉临时留白，正文回到真实高度（滚轮纯原生）
    if (window.readerFollowReset) window.readerFollowReset();
    try {
      const roots = [document];
      if (adapter && adapter.contentDocument) {
        const doc = adapter.contentDocument();
        if (doc) roots.push(doc);
      }
      roots.forEach(root => {
        if (!root.querySelectorAll) return;
        root.querySelectorAll('.tts-unit.active').forEach(el => el.classList.remove('active'));
        if (full) {
          root.querySelectorAll('.tts-unit.read').forEach(el => el.classList.remove('read'));
          root.querySelectorAll('.tts-unit.pb-done').forEach(el => el.classList.remove('pb-done'));
        }
      });
    } catch (e) { /* ignore */ }
    const bar = $('#tts-progress-bar');
    if (bar) bar.style.width = '0%';
    setTtsActivity('已停止');
    setTtsButtons('stop');
  }
  // 电脑端听书面板「退出朗读状态」入口：和手机再点一次「阅读」走同一套——停播 + 清掉朗读痕迹。
  window.readerExitReadMode = () => {
    if (window.TTS && TTS.stop) TTS.stop();
    clearReadingHighlights(true);
    toast('已退出朗读状态');
  };
  function mobileShow(name) {
    // 设置走右上角悬浮窗，不切到侧栏面板（否则手机端变成空白面板页）
    if (name === 'settings') { toggleLookFloat(true); return; }
    document.body.dataset.mobileView = name === 'reader' ? 'reader' : 'panel';
    // 切回正文时必须把面板状态也从 ai 摘掉：adapters 的 marksVisible()、章节进度
    // 扫描都只看 dataset.panel，留着 ai 会让预合成绿线匹配与全书遍历在正文里继续跑。
    if (name === 'reader') {
      document.body.dataset.panel = 'reader';
      syncMarksVisibility();  // voiceMarks=1 时回正文仍显示标记；退出朗读(ttsExited)则关
      // 从朗读回正文且语音标记仍开着：重套一次标记（EPUB 的 iframe 需要重注入样式，
      // 否则切回后绿线/黄标不出现）。未进过朗读（voiceMarks 空）则不碰，避免开销。
      if (document.body.dataset.voiceMarks === '1') {
        // 只按已缓存的归一化清单重套 class，不在切页瞬间重新算几千句。
        try { if (window.ReadAdapters && ReadAdapters.reapplyPrebuiltDone) ReadAdapters.reapplyPrebuiltDone(); } catch (e) { /* ignore */ }
        if (adapter && adapter.syncPanelState) {
          try { adapter.syncPanelState(); } catch (e) { /* ignore */ }
        }
      }
      toggleSidebar(false);
      // 真机点书走 mobileShow 进阅读页（不经过 ui-bridge.setView），这里补上 chrome 显示；
      // 已在朗读则保持沉浸（朗读开始由 ui-bridge 边沿触发收起）。
      document.body.classList.toggle('chrome-on', !document.body.classList.contains('tts-active'));
    }
    else { showPanel(name); toggleSidebar(true); }
    updateBottomNav(name);
    saveUiState();
  }
  function bindMobileNav() {
    const nav = $('#bottom-nav');
    if (!nav) return;
    const sheet = $('#more-sheet');
    Array.prototype.forEach.call(nav.querySelectorAll('button[data-panel]'), btn => {
      btn.onclick = () => {
        if (sheet) sheet.classList.add('hidden');
        const name = btn.getAttribute('data-panel');
        // 已经在阅读页再点一次「阅读」：退出朗读状态（停播 + 清掉朗读划出的蓝/黄/绿线）
        if (name === 'reader' && document.body.dataset.mobileView === 'reader') {
          if (window.TTS && TTS.stop) TTS.stop();
          clearReadingHighlights(true);
          toast('已退出朗读状态');
          return;
        }
        mobileShow(name);
      };
    });
    const more = $('#nav-more');
    if (more) more.onclick = () => { if (sheet) sheet.classList.toggle('hidden'); };
    if (sheet) Array.prototype.forEach.call(sheet.querySelectorAll('button[data-panel]'), btn => {
      btn.onclick = () => {
        sheet.classList.add('hidden');
        mobileShow(btn.getAttribute('data-panel'));
      };
    });
  }

  // 右上角「更多」菜单：电脑和手机共用。被收进菜单的搜索/贴合按钮仍留在顶栏、
  // 保留原事件绑定，只是 CSS 隐藏；菜单项点一下就转调对应按钮的 click。
  function bindTopMore() {
    const btn = $('#btn-topmore');
    const menu = $('#topmore-menu');
    if (!btn || !menu) return;
    const close = () => menu.classList.add('hidden');
    btn.onclick = e => {
      e.stopPropagation();
      const sheet = $('#more-sheet'); if (sheet) sheet.classList.add('hidden');
      menu.classList.toggle('hidden');
    };
    menu.addEventListener('click', e => e.stopPropagation());
    document.addEventListener('click', close);

    const jump = $('#menu-jump-read');
    if (jump) jump.onclick = () => { close(); jumpToLastRead(); };
    const search = $('#menu-search');
    if (search) search.onclick = () => {
      close();
      const orig = $('#btn-search'); if (orig) orig.click();
      // 电脑端搜索面板可能被更靠前的面板盖住，确保它在正文上方可见。
      const bar = $('#search-bar'); if (bar) bar.classList.remove('hidden');
    };
    // 贴合窗口只在 Windows 壳里有意义：和顶栏原按钮一样按平台显示。
    const fit = $('#menu-fit-window');
    const isWinShell = window.__READER_PLATFORM__ === 'win' ||
      !!(window.chrome && window.chrome.webview);
    if (fit && isWinShell) {
      fit.classList.add('win-visible');
      fit.onclick = () => { close(); const orig = $('#btn-fit-window'); if (orig) orig.click(); };
    }
  }

  // 手机端「一键更新」：两个来源——GitHub Releases（公网，随时可用）与电脑 8766（局域网）。
  // 版本号统一用整数 versionCode 比较；安装统一走原生桥接 downloadAndInstallApk(url)。
  // 全过程在专用更新界面里展示，不再走信息栏。
  const GITHUB_RELEASES_API = 'https://api.github.com/repos/jinyu2yan/local-cross-reader/releases/latest';

  // 解析 GitHub Release：从 tag_name / body 里取 versionCode，从 assets 里取 APK 下载地址。
  // 发布脚本约定 tag 形如 v3.14-code122，body 第一行写 versionCode: 122。
  function parseGithubRelease(release) {
    const tag = String(release && release.tag_name || '');
    const body = String(release && release.body || '');
    let code = 0;
    const m = tag.match(/code(\d+)/i) || body.match(/versionCode\s*[:：]?\s*(\d+)/i);
    if (m) code = parseInt(m[1], 10);
    const vm = tag.match(/v?(\d+\.\d+(?:\.\d+)?)/);
    const name = vm ? vm[1] : tag;
    const assets = (release && release.assets) || [];
    const apk = assets.find(a => /\.apk$/i.test(String(a.name || '')));
    return {
      code: code, name: name,
      url: apk ? apk.browser_download_url : '',
      size: apk ? apk.size : 0, tag: tag
    };
  }

  function bindAppUpdate() {
    const btn = $('#btn-app-update');
    // 只有真正的安卓 App（有桥接）才有意义；普通浏览器里隐藏。
    if (!btn || !window.AndroidTTS || !window.AndroidTTS.appVersion) {
      if (btn) btn.style.display = 'none';
      return;
    }
    const sheet = $('#more-sheet');
    const dialog = $('#update-dialog');
    const elLocal = $('#update-local'), elRemote = $('#update-remote');
    const elStatus = $('#update-status'), elDetail = $('#update-detail');
    const checkBtn = $('#update-check'), installBtn = $('#update-install');
    const valGithub = $('#update-src-github-val'), valPc = $('#update-src-pc-val');
    const progressWrap = $('#update-progress'), progressFill = $('#update-progress-fill'), progressText = $('#update-progress-text');
    let remoteInfo = null;
    let downloading = false;   // 下载中锁定来源，后续检测结果不再改按钮目标
    let currentBestKey = null; // 当前被打 ✓ 的来源

    // 原生下载进度回调：(pct, loadedBytes, totalBytes)，pct<0 表示服务器没给总长度（chunked）。
    window.readerApkDownloadProgress = (pct, loaded, total) => {
      if (!progressWrap) return;
      progressWrap.classList.remove('hidden');
      const p = Math.max(0, Math.min(100, Number(pct) || 0));
      if (progressFill) progressFill.style.width = p + '%';
      if (progressText) {
        const mb = n => (Number(n) > 0 ? (Number(n) / 1048576).toFixed(1) + ' MB' : '');
        progressText.textContent = total > 0
          ? p + '% · ' + mb(loaded) + ' / ' + mb(total)
          : (mb(loaded) ? mb(loaded) + ' 已下载' : '正在下载…');
      }
    };

    function setStatus(text, kind) {
      if (!elStatus) return;
      elStatus.textContent = text;
      elStatus.className = 'update-status' + (kind ? ' ' + kind : '');
    }
    function setDetail(text) {
      if (!elDetail) return;
      if (!text) { elDetail.textContent = ''; elDetail.classList.add('hidden'); return; }
      elDetail.textContent = text;
      elDetail.classList.remove('hidden');
    }
    function openDialog() {
      if (sheet) sheet.classList.add('hidden');
      if (dialog) dialog.classList.remove('hidden');
    }
    function closeDialog() { if (dialog) dialog.classList.add('hidden'); }
    function setVal(el, text, kind) {
      if (!el) return;
      el.textContent = text;
      el.className = 'update-source-val' + (kind ? ' ' + kind : '');
    }
    function label(remote) {
      return (remote.sourceName || remote.source) + (remote.name ? ' ' + remote.name : '') + '（' + remote.code + '）';
    }

    // 检测 GitHub Releases：返回 {code,name,url,source,sourceName} 或抛错。
    async function detectGithub() {
      const resp = await fetchWithTimeout(GITHUB_RELEASES_API, 12000, {
        cache: 'no-store', headers: { 'Accept': 'application/vnd.github+json' }
      });
      if (resp.status === 404) throw new Error('仓库还没有发布版本');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const release = await resp.json();
      const r = parseGithubRelease(release);
      if (!r.url) throw new Error('Release 未附带 APK');
      if (!r.code) throw new Error('Release 未标注版本号');
      return { code: r.code, name: r.name, url: r.url, source: 'github', sourceName: 'GitHub', size: r.size };
    }

    // 检测电脑 8766：返回同上结构或抛错。
    async function detectPc() {
      const host = (Sync.base() || '').replace(/\/+$/, '');
      if (!host) throw new Error('未设置电脑地址');
      const resp = await fetchWithTimeout(host + '/app-version', 8000, { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const info = await resp.json();
      if (!info.ok || !info.versionCode) throw new Error('电脑没有可安装 APK');
      return { code: info.versionCode, name: info.versionName || '', url: host + '/app.apk',
        source: 'pc', sourceName: '电脑', size: info.size || 0 };
    }

    // 两源竞速：谁先返回「有更新」就立刻放行下载按钮，不让慢的那个源（尤其电脑 8 秒超时）拖住。
    // 后返回的源只做补充：版本更高就升级推荐（下载未开始时），失败只更新它自己那行。
    function checkAll(local) {
      setStatus('正在检测 GitHub 与电脑…', 'busy');
      setVal(valGithub, '检测中…'); setVal(valPc, '检测中…');
      const seen = { github: null, pc: null };
      let done = 0;

      function showInstall(remote, key) {
        if (downloading) return; // 已在下载，锁定来源不被改
        if (remoteInfo && remoteInfo.code >= remote.code) return; // 已有更高/相等版本，不回退
        // 清掉旧来源的 ✓ 标记
        if (currentBestKey && currentBestKey !== key) {
          const old = seen[currentBestKey];
          if (old) setVal(currentBestKey === 'github' ? valGithub : valPc, label(old));
        }
        currentBestKey = key;
        remoteInfo = remote;
        setVal(key === 'github' ? valGithub : valPc, label(remote) + ' ✓', 'best');
        if (elRemote) { elRemote.textContent = String(remote.code); elRemote.classList.add('new'); }
        setStatus('发现新版本 ' + (remote.name ? 'v' + remote.name + '（' + remote.code + '）' : remote.code) + '，可以更新。');
        setDetail('来源：' + label(remote) + '。点「下载并安装」后自动下载 APK 并拉起系统安装器。');
        if (installBtn) { installBtn.classList.remove('hidden'); installBtn.disabled = false; installBtn.textContent = '下载并安装'; }
      }

      function oneDone(key, success, remote, err) {
        const el = key === 'github' ? valGithub : valPc;
        if (success) {
          seen[key] = remote;
          // 已达标的候选立刻放行；未达标的正常显示版本，等另一源补充判定。
          setVal(el, label(remote), remote.code > local ? '' : '');
          if (remote.url && remote.code > local) showInstall(remote, key);
        } else {
          setVal(el, '不可用（' + ((err && err.message) || err) + '）', 'fail');
        }
        done++;
        if (done < 2) return;
        // 两源都已返回：若一直没有可更新候选，给出最终结论。
        if (remoteInfo) return;
        const all = [seen.github, seen.pc].filter(Boolean);
        if (all.length) {
          const best = all.sort((a, b) => b.code - a.code)[0];
          setVal(best.source === 'github' ? valGithub : valPc, label(best), 'best');
          if (elRemote) { elRemote.textContent = String(best.code); elRemote.classList.remove('new'); }
          if (best.url && best.code === local) {
            // 同版本号安卓原生支持覆盖安装且保留全部数据：放开「重新下载安装」方便重装最新同版包
            remoteInfo = best;
            setStatus('当前已是最新版本（' + (best.name ? 'v' + best.name + ' / ' : '') + best.code + '）。');
            setDetail('来源：' + label(best) + '。同版本可直接点「重新下载安装」覆盖重装，不会丢书架和记录。');
            if (installBtn) { installBtn.classList.remove('hidden'); installBtn.disabled = false; installBtn.textContent = '重新下载安装'; }
          } else {
            setStatus('本机版本（' + local + '）高于可用源（' + best.code + '）。');
            setDetail('安卓系统不支持低版本覆盖高版本，请先导出更高版本号的 APK 后再更新。');
          }
        } else {
          if (elRemote) elRemote.textContent = '—';
          setStatus('暂时无法获取版本信息。', 'error');
          setDetail('GitHub 与电脑都连不上：GitHub 需能访问外网，电脑需开机并连同一 Wi-Fi。可稍后点「重新检查」。');
        }
      }

      detectGithub().then(r => oneDone('github', true, r), e => oneDone('github', false, null, e));
      detectPc().then(r => oneDone('pc', true, r), e => oneDone('pc', false, null, e));
    }

    async function checkUpdate() {
      remoteInfo = null; currentBestKey = null; downloading = false;
      resetProgress();
      if (installBtn) installBtn.classList.add('hidden');
      if (checkBtn) { checkBtn.disabled = true; checkBtn.textContent = '检查中…'; }
      if (elRemote) { elRemote.textContent = '…'; elRemote.classList.remove('new'); }
      setDetail('');
      try {
        const local = window.AndroidTTS.appVersion();
        if (elLocal) elLocal.textContent = String(local);
        await checkAll(local);
      } catch (e) {
        setStatus('检查失败：' + ((e && e.message) || e), 'error');
        setDetail('请稍后点「重新检查」重试。');
      } finally {
        if (checkBtn) { checkBtn.disabled = false; checkBtn.textContent = '重新检查'; }
      }
    }

    btn.onclick = () => { openDialog(); checkUpdate(); };
    if (checkBtn) checkBtn.onclick = () => checkUpdate();
    const closeBtn = $('#update-close'), dismissBtn = $('#update-dismiss');
    if (closeBtn) closeBtn.onclick = closeDialog;
    if (dismissBtn) dismissBtn.onclick = closeDialog;
    if (dialog) dialog.onclick = e => { if (e.target === dialog) closeDialog(); };

    function resetProgress() {
      if (progressWrap) progressWrap.classList.add('hidden');
      if (progressFill) progressFill.style.width = '0%';
      if (progressText) progressText.textContent = '准备下载…';
    }
    if (installBtn) installBtn.onclick = () => {
      if (!remoteInfo || !remoteInfo.url) return;
      downloading = true;
      installBtn.disabled = true;
      installBtn.textContent = '下载中…';
      setStatus('正在从' + (remoteInfo.sourceName || remoteInfo.source) + '下载新版 APK…', 'busy');
      setDetail('');
      if (progressWrap) progressWrap.classList.remove('hidden');
      if (progressFill) progressFill.style.width = '0%';
      if (progressText) progressText.textContent = '正在连接…';
      window.AndroidTTS.downloadAndInstallApk(remoteInfo.url);
    };
    // 安卓桥接下载完成后的回调
    window.readerApkUpdateResult = (success, message) => {
      downloading = false;
      resetProgress();
      if (installBtn) { installBtn.disabled = false; installBtn.textContent = '重试安装'; }
      setStatus(message || (success ? '已开始安装，按屏幕提示完成即可。' : '更新失败。'), success ? '' : 'error');
      if (!success) setDetail('可点「重试安装」再试一次，或点「重新检查」重新选择来源。');
    };
  }

  // 改名统一走这里：写库、刷新顶栏、同步电脑端书名。不动书 id，进度与预合成不受影响。
  async function applyBookName(book, name, silent) {
    name = String(name || '').trim();
    if (!name || name === book.name) return false;
    book.name = name;
    await BookStore.putBook(book);
    if (currentBook && currentBook.id === book.id) {
      currentBook.name = name;
      const titleEl = $('#book-title');
      if (titleEl) titleEl.textContent = name;
    }
    // 书名是同步字段（/api/meta 的 name），必须补一次，否则另一端仍显示旧名。
    const sent = await Sync.postMeta(book);
    if (!sent) Sync.queuePendingMeta(book); // 离线时先记着，联网后补写
    if (!silent) toast('书名已改为《' + name + '》');
    return true;
  }

  // 同步来的显示名：只改 name，不写回名牌、不动 id / 书文件 / 阅读数据。
  async function applyRemoteBookName(id, name) {
    name = String(name || '').trim();
    if (!id || !name) return false;
    const book = await BookStore.getBook(id);
    if (!book || book.name === name) return false;
    if (Sync.hasPendingMeta && Sync.hasPendingMeta(id)) return false; // 本地离线改名还没写上去
    book.name = name;
    await BookStore.putBook(book);
    if (currentBook && currentBook.id === id) {
      currentBook.name = name;
      const titleEl = $('#book-title');
      if (titleEl) titleEl.textContent = name;
    }
    if (document.body.dataset.panel === 'library') renderLibrary();
    return true;
  }
  window.readerApplyRemoteBookName = applyRemoteBookName;

  async function renderLibrary() {
    let books = (await BookStore.listBooks()).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const search = $('#book-search');
    const keyword = search ? search.value.trim().toLowerCase() : '';
    if (keyword) books = books.filter(book => String(book.name || '').toLowerCase().indexOf(keyword) >= 0);
    const list = $('#book-list');
    list.innerHTML = '';
    if (!books.length) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = keyword ? '没有找到匹配的书籍。' : '书架是空的，点击「导入书籍」添加 TXT / EPUB / PDF。';
      list.appendChild(hint);
      return;
    }
    books.forEach(book => {
      const item = document.createElement('div');
      item.className = 'list-item' + (currentBook && currentBook.id === book.id ? ' active' : '');
      item.dataset.bookId = book.id; // B UI bridge maps cards back to legacy items by id
      item.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
      item.querySelector('.item-title').textContent = book.name;
      item.querySelector('.item-sub').textContent = book.type.toUpperCase() + ' · ' + formatSize(book.size);
      const detect = document.createElement('button');
      detect.className = 'item-action';
      detect.textContent = '探测';
      detect.title = '从书内元数据或文件名重新识别书名（已导入的书也能用）';
      detect.onclick = async event => {
        event.stopPropagation();
        if (!window.BookTitle) return;
        detect.disabled = true;
        const oldText = detect.textContent;
        detect.textContent = '探测中…';
        try {
          const r = await BookTitle.detect(book);
          const changed = await applyBookName(book, r.name, true);
          toast(changed ? ('书名已改为《' + r.name + '》（来源：' + r.source + '）')
                        : ('书名未变化（来源：' + r.source + '）'));
          if (changed) renderLibrary();
        } catch (e) {
          toast('探测失败：' + (e && e.message ? e.message : e));
        } finally {
          detect.disabled = false;
          detect.textContent = oldText;
        }
      };
      item.appendChild(detect);

      const rename = document.createElement('button');
      rename.className = 'item-action';
      rename.textContent = '改名';
      rename.title = '手工修改书名（兜底）';
      rename.onclick = event => {
        event.stopPropagation();
        const titleEl = item.querySelector('.item-title');
        const input = document.createElement('input');
        input.className = 'book-title-input';
        input.type = 'text';
        input.value = book.name;
        titleEl.replaceWith(input);
        input.focus(); input.select();
        let settled = false;
        const finish = async save => {
          if (settled) return;
          settled = true;
          const value = save ? input.value.trim() : '';
          if (input.parentNode) input.replaceWith(titleEl);
          titleEl.textContent = book.name;
          if (!save || !value || value === book.name) return;
          if (await applyBookName(book, value, true)) renderLibrary();
        };
        input.onclick = e => e.stopPropagation();
        input.onkeydown = e => {
          e.stopPropagation();
          if (e.key === 'Enter') { e.preventDefault(); finish(true); }
          else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        };
        input.onblur = () => finish(true);
      };
      item.appendChild(rename);

      const remove = document.createElement('button');
      remove.className = 'item-action danger';
      remove.textContent = '删除';
      remove.onclick = async event => {
        event.stopPropagation();
        const desktop = !isMobileUi();
        const fmtTag = book.type ? ('（' + String(book.type).toUpperCase() + ' 版）') : '';
        const msg = desktop
          ? '确定从书架删除《' + book.name + '》' + fmtTag + '？\n仅删除这一版本的本机与电脑离线语音，同名其它格式（如 EPUB / PDF）不受影响。'
          : '确定从书架删除《' + book.name + '》' + fmtTag + '？\n仅删除本机这一版本的离线语音，电脑上的书和同名其它格式均不受影响。';
        if (!await window.readerConfirm(msg)) return;
        stopPrebuiltPoll();
        if (currentBook && currentBook.id === book.id) closeBook();
        await BookStore.deleteBook(book.id);
        if (window.Prebuilt && Prebuilt.removeLocal) {
          try { await Prebuilt.removeLocal(book.id); } catch (e) { /* 音频清理失败不阻塞删书 */ }
        }
        // 桌面端的「书架」就是电脑本体，删书时把电脑书库原文件与预合成一起清掉，
        // 避免手机同步列表里残留电脑上已经删掉的书；手机只是本机副本，不删电脑原书。
        if (desktop && window.Sync && Sync.deleteRemoteBook) {
          try { await Sync.deleteRemoteBook(book.id); } catch (e) { /* 服务端清理失败不阻塞删书 */ }
        }
        if (desktop && window.Prebuilt && Prebuilt.removeRemote) {
          try { await Prebuilt.removeRemote(book.id); }
          catch (e) { toast('电脑预合成清理失败：' + (e && e.message ? e.message : e)); }
        }
        if (window.ReadMarks) ReadMarks.clearBook(book.id);
        try {
          if (localStorage.getItem('reader.lastBookId') === book.id) localStorage.removeItem('reader.lastBookId');
        } catch (e) { /* ignore */ }
        renderLibrary();
      };
      item.appendChild(remove);
      item.onclick = () => openBook(book.id);
      list.appendChild(item);
    });
  }

  async function importOneBook(file) {
    const type = fileType(file.name);
    const data = await file.arrayBuffer();
    // 导入即探测：优先书内元数据，其次正文首行/文件名清洗；失败就沿用文件名。
    let name = file.name;
    try {
      if (window.BookTitle) {
        const r = await BookTitle.detect({ name: file.name, type, data });
        if (r && r.name) name = r.name;
      }
    } catch (e) { /* 探测失败不挡导入 */ }
    const book = { id: uid(), name, type, size: file.size, addedAt: Date.now(), data };
    await BookStore.putBook(book);
    return book;
  }

  let importingBooks = false;
  async function importFiles(files, skipped = 0) {
    if (importingBooks) { screenToast('正在导入上一批书籍，请稍后再试'); return; }
    importingBooks = true;
    let firstId = null, imported = 0, failed = 0;
    try {
      for (const file of files) {
        screenToast('正在导入 ' + (imported + failed + 1) + ' / ' + files.length + ' 本…', 10000);
        let book;
        try { book = await importOneBook(file); }
        catch (error) {
          failed++;
          toast('导入失败：' + file.name + ' · ' + error.message);
          continue;
        }
        imported++;
        if (!firstId) firstId = book.id;
        try { await Sync.uploadBook(book); }
        catch (_) { Promise.resolve(Sync.postMeta(book)).catch(() => {}); }
      }
      let message = '已导入 ' + imported + ' 本书';
      if (skipped) message += '，跳过 ' + skipped + ' 个不支持的项目';
      if (failed) message += '，失败 ' + failed + ' 本';
      if (firstId) {
        await renderLibrary();
        try { await openBook(firstId); }
        catch (_) { message += '，第一本暂时无法打开'; }
      }
      toast(message);
      screenToast(message, 2600);
    } catch (error) {
      screenToast('已导入 ' + imported + ' 本，刷新书架失败：' + error.message, 3600);
    } finally { importingBooks = false; }
  }

  function bindBookDrop() {
    if (window.AndroidTTS) return;
    const input = $('#file-input');
    const extensions = new Set(input.accept.toLowerCase().split(',').map(x => x.trim()).filter(x => x.startsWith('.')));
    const hint = document.createElement('div');
    hint.id = 'book-drop-hint';
    hint.hidden = true;
    hint.innerHTML = '<div><svg class="g"><use href="#g-import"/></svg><strong>松开即可导入书籍</strong><span>可一次拖入多本</span></div>';
    document.body.appendChild(hint);
    const bound = new WeakSet();
    let hideTimer;
    let internalDrag = false;
    function hide() {
      clearTimeout(hideTimer);
      hint.hidden = true;
    }
    function clearDrag() {
      internalDrag = false;
      hide();
    }
    function isLibraryView() {
      const ds = document.body && document.body.dataset;
      if (!ds) return false;
      if (ds.view) return ds.view === 'library';
      return ds.panel === 'library' && ds.mobileView !== 'reader';
    }
    function handle(event) {
      const transfer = event.dataTransfer;
      if (!transfer || !Array.from(transfer.types || []).includes('Files')) return;
      // 忽略从应用内部发起的拖拽（如拖动正文图片、书架封面、选中文本/链接等）
      if (internalDrag) {
        if (event.type === 'drop') clearDrag();
        else hide();
        return;
      }
      // 阻止 WebView 直接打开外部本地文件，避免拖放导致阅读器页面被替换。
      event.preventDefault();
      event.stopPropagation();
      // 仅在书架视图允许拖入导入；阅读中或其他页面直接拦截并不提示导入。
      if (!isLibraryView()) {
        hide();
        if (event.type !== 'drop') transfer.dropEffect = 'none';
        return;
      }
      if (event.type === 'drop') {
        clearDrag();
        const files = Array.from(transfer.files);
        const books = files.filter(file => {
          const dot = file.name.lastIndexOf('.');
          return dot >= 0 && extensions.has(file.name.slice(dot).toLowerCase());
        });
        if (!books.length) {
          screenToast('请拖入 TXT、EPUB、PDF、MOBI、AZW3、Markdown、HTML 或 DOCX 文件', 3500);
          return;
        }
        importFiles(books, files.length - books.length);
        return;
      }
      transfer.dropEffect = importingBooks ? 'none' : 'copy';
      hint.hidden = importingBooks;
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, 900);
    }
    // EPUB 的正文在独立文档里，拖放事件不会冒泡到主窗口；同时记录内部 dragstart 屏蔽拖图误触发。
    window.readerBindBookDrop = doc => {
      if (!doc || bound.has(doc)) return;
      bound.add(doc);
      doc.addEventListener('dragstart', () => { internalDrag = true; hide(); }, true);
      for (const name of ['dragenter', 'dragover', 'drop']) doc.addEventListener(name, handle, true);
      doc.addEventListener('dragleave', event => {
        if (!event.relatedTarget && !hint.hidden) {
          clearTimeout(hideTimer);
          hideTimer = setTimeout(hide, 120);
        }
      }, true);
      doc.addEventListener('dragend', clearDrag, true);
    };
    window.readerBindBookDrop(document);
    window.addEventListener('blur', clearDrag);
  }

  function closeBook() {
    if (adapter) adapter.destroy();
    adapter = null;
    currentBook = null;
    currentUnits = [];
    TTS.stop();
    TTS.setUnits([]);
    const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '0%';
    $('#content').innerHTML = '';
    $('#content').className = '';
    // TXT/MOBI 分页会把 column-width/width/height/transform 写成内联样式；
    // 关书时不清掉，下一本书（尤其 EPUB）会被旧的多列样式切成窄条。
    $('#content').style.cssText = '';
    $('#empty-state').classList.remove('hidden');
    $('#book-title').textContent = '未打开书籍';
    $('#location-label').textContent = '打开一本书开始阅读';
    $('#toc-list').innerHTML = '';
    $('#bookmark-list').innerHTML = '';
    $('#footer-left').textContent = '';
    $('#footer-right').textContent = '';
  }

  const LAST_BOOK_KEY = 'reader.lastBookId';
  // EPUB 滚动模式恢复位置的窗口期：iframe 会被 epub.js 反复重排，scrollTop 先被
  // 清成 0 再恢复，期间任何进度写入都可能把刚存好的真实位置覆盖掉（重开跳章首）。
  let restoringGuardUntil = 0;

  async function openBook(id, opts) {
    const book = opts?.loadedBook?.id === id ? opts.loadedBook : await BookStore.getBook(id);
    if (!book) {
      toast('本地书籍不存在');
      return;
    }
    // 记住最后打开的书，下次启动时自动续开
    try { localStorage.setItem(LAST_BOOK_KEY, id); } catch (e) { /* ignore */ }
    TTS.stop();
    releaseLookAnchor();
    if (adapter) adapter.destroy();
    chapterUnitsCache.clear();
    currentBook = book;
    adapter = ReadAdapters.create(book, book.data);
    await adapter.init();
    // 先套用这本书、当前模式的独立外观设置，再让适配器按它排版
    applyBookLook();
    adapter.setMode(Settings.get().mode);
    $('#empty-state').classList.add('hidden');
    const content = $('#content');
    content.className = '';
    // 切书必须清掉上一本留下的内联样式：TXT/MOBI 的 column-width、固定宽高、
    // transform 若残留，EPUB 的 .epub-container 会被旧的多列布局切成一条条窄栏，
    // 看起来就是正文只显示几个字、像被切页。
    content.style.cssText = '';
    $('#book-title').textContent = book.name;
    // 手机端必须先切到阅读页，再 mount/排版。以前在书架面板里（#reader=display:none）
    // 创建 epub.js rendition，viewport 高宽是 0，iframe 会定成 0×0；切回阅读页后
    // 正文一直空白，必须点下一章触发 display 才出现。
    if (isMobileUi()) {
      mobileShow('reader');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    adapter.mount(content);
    renderToc();
    renderBookmarks();
    // 先恢复位置再同步朗读单元：EPUB/TXT 恢复章节时会重绘正文并重建单元
    const saved = Bookmarks.getProgress(book.id);
    if (saved) {
      restoringGuardUntil = Date.now() + 5400;
      await adapter.restoreLocation(saved);
      // 窗口期内任何中间态都不落盘。适配器内部已改为持续锚点校正直到首屏重排结束，
      // 这里只负责在最后写一次正式进度；中途被重排冲出来的 0 绝不写回。
      setTimeout(() => {
        restoringGuardUntil = 0;
        if (!currentBook || currentBook.id !== book.id || !adapter || adapter.type !== 'epub' ||
            Settings.get().mode !== 'scroll') return;
        try {
          const loc = adapter.getLocationSync();
          if (!loc.scrollTop && saved.scrollTop > 0) {
            Bookmarks.setProgress(book.id, Object.assign({}, saved, { updatedAt: Date.now() }));
          } else {
            Bookmarks.setProgress(book.id, loc);
          }
        } catch (e) { /* ignore */ }
      }, 5400);
    }
    await refreshTtsUnits();
    // 阅读进度恢复到章内句子：上次 AI 朗读到哪一句，就定位到哪一句
    const last = window.ReadMarks && ReadMarks.getLast(book.id);
    if (last && adapter.chapterIndex === last.chapter) {
      if (adapter.highlight) {
        try { await adapter.highlight(last.index, true, last.text); } catch (e) { /* ignore */ }
      }
      setTtsResumeUnit(last.index, last.text);
    }
    updateLocation();
    if (!(opts && opts.skipLibraryRender)) {
      await renderLibrary();
    } else {
      Array.prototype.forEach.call(document.querySelectorAll('#book-list .list-item[data-book-id]'), el => {
        el.classList.toggle('active', el.dataset.bookId === book.id);
      });
    }
    refreshPrebuiltDoneMarks();
    // 手机端点书后直接进入阅读视图；桌面端保持当前侧栏面板，不强制跳到目录
    if (isMobileUi()) mobileShow('reader');
  }

  async function refreshTtsUnits() {
    if (!adapter) return;
    pendingTtsStartIndex = -1; // 换章/换书重建队列后，旧的待起读句不再有效
    const units = await adapter.getUnits();
    currentUnits = units || [];
    // 朗读队列默认带上下一章，切章无需等待；勾选「仅朗读本页」时只装当前章，
    // 既不预合成下一章，也不会在读完时自动接下去。
    const all = (units || []).map(u => Object.assign({}, u, {
      localIndex: u.index,
      chapter: u.chapter !== undefined ? u.chapter : adapter.chapterIndex
    }));
    let hasNext = false;
    if (!Settings.get().onlyCurrentChapter &&
        adapter.chapterIndex + 1 < adapter.chapters.length && adapter.getUnitsForChapter) {
      try {
        const next = await adapter.getUnitsForChapter(adapter.chapterIndex + 1);
        if (next && next.length) {
          next.forEach(u => all.push(Object.assign({}, u, {
            index: all.length,
            localIndex: u.index,
            chapter: adapter.chapterIndex + 1
          })));
          hasNext = true;
        }
      } catch (e) { /* 下一章预取失败不影响当前朗读 */ }
    }
    ttsQueue = { startChapter: adapter.chapterIndex, hasNext: hasNext };
    TTS.setUnits(all, {
      bookId: currentBook && currentBook.id,
      name: currentBook && currentBook.name,
      chapter: adapter.chapterIndex
    });
    if (Settings.get().onlyCurrentChapter) applyTtsPageScope(0).catch(() => {});
    // 预合成清单提前后台加载：手机首次点朗读时清单若还没到，play() 里会
    // 干等 1.6 秒（本机 IndexedDB + 电脑网络探测）才发第一句，感觉像卡住。
    // 这里在准备朗读队列时就先加载，等用户点播放清单多半已就绪，首句立即出声。
    if (TTS.refreshPrebuilt) { try { TTS.refreshPrebuilt(); } catch (e) {} }
    const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '0%';
    refreshStepButtons();
  }

  // 目录高亮跟随当前章节：只切换 active，不重建列表（滚动阅读会频繁调用）
  function syncTocActive() {
    if (!adapter || adapter.chapterIndex === lastTocChapter) return;
    lastTocChapter = adapter.chapterIndex;
    const items = $$('#toc-list .list-item');
    items.forEach((el, i) => {
      el.classList.toggle('active', i === adapter.chapterIndex);
      const badge = el.querySelector('.cur-badge');
      if (badge) badge.hidden = i !== adapter.chapterIndex;
    });
    // 预合成章节选择列表也同步「当前章」标记（两处共用同一个当前章索引）
    const picks = $$('#chapter-pick-list .chapter-pick-item');
    picks.forEach((el, i) => {
      const isCur = i === adapter.chapterIndex;
      el.classList.toggle('is-current', isCur);
      const badge = el.querySelector('.cur-badge');
      if (badge) badge.hidden = !isCur;
    });
    const active = items[adapter.chapterIndex];
    if (active && active.hidden) {
      const pAttr = active.getAttribute('data-toc-parent');
      if (pAttr !== null && pAttr !== '') {
        tocExpandedRoots.add(Number(pAttr));
        applyTocCollapse();
      }
    }
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  // 上一页/下一页统一入口：页到头自动切章，朗读停止并重建含下一章的队列
  // 只在跨章异步切换期间防重入；普通翻页完全不加等待，滚轮可以连续快速翻页。
  let chapterTurning = false;
  async function turnPage(dir) {
    if (!adapter || chapterTurning) return;
    const hasNextChapter = adapter.chapterIndex + 1 < adapter.chapters.length;
    const hasPrevChapter = adapter.chapterIndex > 0;
    const atEnd = adapter.isAtEnd && adapter.isAtEnd();
    const atStart = adapter.isAtStart && adapter.isAtStart();
    // EPUB 滚动模式：上一页/下一页按「物理页（一个 XHTML spine 文件）」推进，
    // 一次按钮翻一个物理页；物理页内的多个屏幕交给滚轮/触摸滑动，按钮不再逐屏挪。
    // rendition.next/prev 跨到相邻物理页，syncChapter 按 spine 顺序归章：
    // 同章后续页沿用本章章号，翻到下一章的目录页才更新章号。
    // 两个方向都把落点归到目标物理页顶端（第一个字在页顶）。
    if (Settings.get().mode !== 'page' && currentBook && currentBook.type === 'epub' &&
        adapter.advanceSection) {
      chapterTurning = true;
      try {
        // 按钮只跨物理页，不再先走 scrollByPages 在页内挪一屏；
        // 页内多屏由滚轮/滑动负责，避免「点了下一页却还在这一页」。
        let moved = false;
        try { moved = await adapter.advanceSection(dir); } catch (e) { moved = false; }
        // epub.js 跨页后可能停在页底或保留旧滚动位置；两个方向都显式归到页顶，
        // 双 rAF 补位防止异步渲染把归零冲掉。
        if (moved && adapter.scrollToSectionStart) {
          try { adapter.scrollToSectionStart(); } catch (e) { /* ignore */ }
        }
        if (moved) {
          TTS.stop();
          updateLocation();
          // 朗读单元重建放到后台，不阻塞翻页响应（EPUB 遍历 iframe 较慢）。
          Promise.resolve(refreshTtsUnits()).catch(() => {});
        }
      } finally { chapterTurning = false; }
      return;
    }
    // 其它格式滚动模式：目录项常只指向一章的标题页，正文在无目录项的后续 spine 文件里。
    // 跨页必须按物理 spine 推进（rendition.next/prev），不能按目录章跳，否则标题页
    // 一滚到底就跳到下一章、把整段正文跳过（用户描述「滚着滚着跳章、往上滚回上一章」）。
    if (Settings.get().mode !== 'page' && adapter.advanceSection &&
        ((dir > 0 && atEnd) || (dir < 0 && atStart))) {
      chapterTurning = true;
      try {
        const moved = await adapter.advanceSection(dir);
        if (moved) {
          TTS.stop();
          updateLocation();
          // 朗读单元重建放到后台，不阻塞翻页响应（EPUB 重建 iframe 遍历较慢，
          // await 它会让滚轮跨页后明显卡一下）。
          Promise.resolve(refreshTtsUnits()).catch(() => {});
        }
      } finally { chapterTurning = false; }
      return;
    }
    if (dir > 0 && hasNextChapter && atEnd) {
      chapterTurning = true;
      try {
        await adapter.goToChapter(adapter.chapterIndex + 1);
        TTS.stop();
        await refreshTtsUnits();
        updateLocation();
      } finally { chapterTurning = false; }
      return;
    }
    if (dir < 0 && hasPrevChapter && atStart) {
      chapterTurning = true;
      try {
        await adapter.goToChapter(adapter.chapterIndex - 1);
        if (adapter.goToChapterEnd) await adapter.goToChapterEnd(adapter.chapterIndex);
        TTS.stop();
        await refreshTtsUnits();
        updateLocation();
      } finally { chapterTurning = false; }
      return;
    }
    if (dir > 0) adapter.nextPage(); else adapter.prevPage();
    updateLocation();
  }

  // 手机按页模式左右滑：左滑下一页、右滑上一页。
  // 只在正文区生效；纵向手势、滚动模式、长按选字都保持原样。
  // EPUB 正文在 iframe 里，touch 事件不冒泡到父页面，adapters.js 里的 iframe 文档会通过下面两个入口复用同一套翻页。
  window.readerCanSwipeTurn = () => isMobileUi() && !!adapter && Settings.get().mode === 'page';
  window.readerSwipeTurn = dir => turnPage(dir);
  function bindSwipeTurn(element) {
    if (!element) return;
    let sx = 0, sy = 0, st = 0, lx = 0, ly = 0, active = false;
    const canTurn = () => isMobileUi() && !!adapter && Settings.get().mode === 'page';
    element.addEventListener('touchstart', event => {
      if (!canTurn() || event.touches.length !== 1) { active = false; return; }
      const t = event.touches[0];
      sx = lx = t.clientX; sy = ly = t.clientY; st = Date.now(); active = true;
    }, { passive: true });
    element.addEventListener('touchmove', event => {
      if (!active || event.touches.length !== 1) return;
      const t = event.touches[0];
      lx = t.clientX; ly = t.clientY;
      // 横向滑动时拦住浏览器手势；纵向仍交给阅读器/滚动模式。
      const dx = Math.abs(lx - sx), dy = Math.abs(ly - sy);
      if (canTurn() && dx > 10 && dx > dy && event.cancelable) event.preventDefault();
    }, { passive: false });
    element.addEventListener('touchend', event => {
      if (!active) return;
      active = false;
      if (!canTurn()) return;
      const t = event.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Date.now() - st > 900) return;
      if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
      turnPage(dx < 0 ? 1 : -1);
    }, { passive: true });
    element.addEventListener('touchcancel', () => { active = false; }, { passive: true });
  }

  // Chromium 可能按首次横移锁轴。只接管横向起手和滚动容器外的留白，
  // 普通纵滑仍用原生惯性。iframe 的事件不会冒泡，需在其文档上单独绑定。
  window.readerBindScrollGesture = bindMarginScrollForward;
  let scrollGestureFrame = 0;
  function bindMarginScrollForward(element) {
    if (!element) return;
    const doc = element.ownerDocument || element;
    let tracking = false, sc = null, lastY = 0, lastT = 0, vel = 0;
    let startX, startY, startedAt, manual, outside;
    const stopInertia = () => {
      if (scrollGestureFrame) cancelAnimationFrame(scrollGestureFrame);
      scrollGestureFrame = 0;
    };
    const selected = () => {
      const selection = doc.getSelection();
      return selection && !selection.isCollapsed;
    };
    element.addEventListener('touchstart', event => {
      stopInertia();
      tracking = manual = false;
      if (!isMobileUi() || !adapter || Settings.get().mode !== 'scroll' ||
          event.touches.length !== 1 || selected()) return;
      if (event.target.closest && event.target.closest('button,input,select,textarea,[contenteditable=true]')) return;
      const state = adapter._scrollState ? adapter._scrollState() : null;
      sc = state && state.max > 0 ? state.el : document.getElementById('viewport');
      if (!sc || sc.scrollHeight <= sc.clientHeight) return;
      outside = doc === document && !sc.contains(event.target) && !event.target.closest('.epub-container');
      tracking = true;
      // iframe 随外层滚动，使用屏幕坐标避免重复扣除已滚动距离。
      startX = event.touches[0].screenX;
      startY = lastY = event.touches[0].screenY;
      startedAt = lastT = Date.now();
      vel = 0;
    }, { passive: true });
    element.addEventListener('touchmove', event => {
      if (!tracking) return;
      if (event.touches.length !== 1 || Settings.get().mode !== 'scroll' || selected()) {
        tracking = false;
        return;
      }
      const t = event.touches[0], y = t.screenY, now = Date.now();
      if (!manual) {
        const dx = Math.abs(t.screenX - startX), dy = Math.abs(y - startY);
        if (now - startedAt > 400 || (!outside && dx <= dy) || !event.cancelable) {
          tracking = false;
          return;
        }
        manual = true;
      }
      if (event.cancelable) event.preventDefault();
      const dy = y - lastY, dt = Math.max(1, now - lastT);
      sc.scrollTop -= dy;
      vel = vel * 0.6 + (dy / dt) * 0.4;
      lastY = y; lastT = now;
    }, { passive: false });
    const finish = () => {
      if (!tracking || !sc) { tracking = false; return; }
      tracking = false;
      const target = sc;
      if (Date.now() - lastT > 80 || Math.abs(vel) < 0.15) return;
      let v = vel * 16; // px / 帧
      const step = () => {
        if (Settings.get().mode !== 'scroll' || !target.isConnected || Math.abs(v) < 0.4) { scrollGestureFrame = 0; return; }
        const before = target.scrollTop;
        target.scrollTop = before - v;
        if (target.scrollTop === before) { scrollGestureFrame = 0; return; }
        v *= 0.95;
        scrollGestureFrame = requestAnimationFrame(step);
      };
      scrollGestureFrame = requestAnimationFrame(step);
    };
    element.addEventListener('touchend', finish, { passive: true });
    element.addEventListener('touchcancel', () => { tracking = false; stopInertia(); }, { passive: true });
  }

  // 只刷新页码/位置显示，不触发进度保存。
  // 朗读逐句换页时用它：highlight() 在按页模式下会 goToPage 改变 this.page，
  // 但保存由 onEnd 负责，逐句调 updateLocation 会反复打断自动同步暂停计时。
  function renderLocation() {
    if (!adapter) return;
    // 位置栏只显示「第几章」（PDF 按页当章），不再显示冗长章节名；
    // 名著章节名往往几十个字，会把翻页栏挤压换行。
    const isPdf = !!(currentBook && currentBook.type === 'pdf');
    const label = isPdf
      ? '第 ' + (adapter.chapterIndex + 1) + ' 页'
      : '第 ' + (adapter.chapterIndex + 1) + ' 章';
    // 页码口径按模式统一：滚动=全书页数，翻页=当前章页数（见各适配器 getPageView）。
    const pv = (adapter.getPageView && adapter.getPageView()) ||
      { current: adapter.getCurrentPage(), total: adapter.getPageCount(), scope: 'book' };
    const pageText = pv.current + '/' + pv.total + ' 页' + (pv.scope === 'chapter' ? '（本章）' : '');
    $('#location-label').textContent = label + ' · ' + pageText;
    $('#footer-left').textContent = label;
    $('#footer-right').textContent = Settings.get().mode === 'page'
      ? '第 ' + pageText
      : '滚动阅读 · ' + pageText + ' / 共 ' + adapter.chapters.length + (isPdf ? ' 页' : ' 章');
    syncTocActive();
    updateCustomScrollbar();
  }
  // EPUB 的 epub.js 翻页是异步的，渲染完成后由适配器回调这里只刷新显示，
  // 不动进度保存/自动同步计时。
  window.readerRenderLocation = renderLocation;

  // EPUB 滚动的真实容器是 .epub-container 或 iframe 文档，#viewport 根本收不到 scroll，
  // 以前滚动时进度不写，只有关书那一下才存（且锚点算错），重开就回章首。
  // 适配器在这两种容器上把滚动转发到这里。
  window.readerOnScroll = () => {
    updateCustomScrollbar(true);
    if (!adapter || Settings.get().mode !== 'scroll') return;
    // 用户真的在滚（不是程序恢复）才算本机活动、解除保护。
    if (!adapter._settingScroll) restoringGuardUntil = 0;
    if (adapter.rememberScroll) adapter.rememberScroll();
    updateLocation();
  };

  // 桌面自绘滚动条：EPUB 真正滚动的可能是 .epub-container 或 iframe 文档，
  // TXT 是 #viewport，统一从适配器的 _scrollState() 取当前滚动容器。
  const sb = $('#custom-scrollbar');
  const sbThumb = sb && sb.querySelector('.thumb');
  let sbDragging = false, sbStartY = 0, sbStartTop = 0;
  let sbFadeTimer = null;  // 手机端滚动条停手后淡出；拖动期间不淡出

  function scrollStateForBar() {
    if (!adapter) return null;
    if (adapter._scrollState) {
      const s = adapter._scrollState();
      if (s && s.el && s.max > 1) return s;
    }
    const vp = $('#viewport');
    if (vp && vp.scrollHeight - vp.clientHeight > 1) {
      return {
        el: vp, top: vp.scrollTop || 0,
        max: vp.scrollHeight - vp.clientHeight,
        client: vp.clientHeight || 0, scrollHeight: vp.scrollHeight || 0
      };
    }
    return null;
  }

  function updateCustomScrollbar(fromScroll) {
    if (!sb || !sbThumb) return;
    const mobile = isMobileUi();
    const s = scrollStateForBar();
    if (!s || s.max <= 1 || !s.client || !s.scrollHeight) {
      sb.classList.remove('visible', 'dragging');
      return;
    }
    const track = Math.max(1, (sb.clientHeight || 0) - 4);
    const minThumb = mobile ? 44 : 28;
    const thumbH = Math.max(minThumb, Math.min(track, Math.round(track * s.client / s.scrollHeight)));
    const maxTop = Math.max(0, track - thumbH);
    const ratio = Math.max(0, Math.min(1, s.top / s.max));
    sbThumb.style.height = thumbH + 'px';
    sbThumb.style.transform = 'translateY(' + Math.round(ratio * maxTop) + 'px)';
    // 手机端：只有真的在滚动(fromScroll)或拖动时才显形，并重置淡出计时；
    // renderLocation 等被动刷新只更新滑块位置、不动 visible（否则紧接着滚动事件
    // 调的 updateLocation→renderLocation 会把刚显示的滚动条立刻清掉）。
    // 桌面端沿用原来的常显（CSS 里只有手机才设 opacity:0 过渡）。
    if (mobile) {
      if (fromScroll || sbDragging) {
        sb.classList.add('visible');
        clearTimeout(sbFadeTimer);
        if (!sbDragging) {
          sbFadeTimer = setTimeout(() => {
            if (!sbDragging) sb.classList.remove('visible');
          }, 2600);
        }
      }
      // 被动刷新：不碰 visible 类，淡出只由上面的计时器负责。
    } else {
      sb.classList.add('visible');
    }
  }

  function scrollToBarRatio(ratio, s) {
    if (!s || !s.el) return;
    const top = Math.max(0, Math.min(s.max, Math.round(ratio * s.max)));
    try { s.el.scrollTo({ top, left: s.el.scrollLeft || 0, behavior: 'auto' }); }
    catch (e) { s.el.scrollTop = top; }
    updateCustomScrollbar(true);
  }

  function barRatioFromEvent(e, s) {
    const rect = sb.getBoundingClientRect();
    const thumbH = sbThumb.offsetHeight || 28;
    const track = Math.max(1, rect.height - 4);
    const y = e.clientY - rect.top - 2 - thumbH / 2;
    return Math.max(0, Math.min(1, y / Math.max(1, track - thumbH)));
  }

  if (sb && sbThumb) {
    sb.addEventListener('pointerdown', e => {
      const s = scrollStateForBar();
      if (!s) return;
      sbDragging = true;
      sb.classList.add('dragging', 'visible');
      clearTimeout(sbFadeTimer);
      try { sb.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (e.target !== sbThumb) scrollToBarRatio(barRatioFromEvent(e, s), s);
      sbStartY = e.clientY;
      sbStartTop = (scrollStateForBar() || s).top;
      e.preventDefault();
      e.stopPropagation();
    });
    sb.addEventListener('pointermove', e => {
      if (!sbDragging) return;
      const s = scrollStateForBar();
      if (!s) return;
      const rect = sb.getBoundingClientRect();
      const thumbH = sbThumb.offsetHeight || 28;
      const track = Math.max(1, rect.height - 4);
      const delta = (e.clientY - sbStartY) / Math.max(1, track - thumbH);
      scrollToBarRatio((sbStartTop + delta * s.max) / s.max, s);
      e.preventDefault();
      e.stopPropagation();
    });
    const endDrag = e => {
      if (!sbDragging) return;
      sbDragging = false;
      sb.classList.remove('dragging');
      try { sb.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      // 手机端拖完松手后重新开始倒计时淡出，别让停留时的 visible 一直挂着。
      if (isMobileUi()) {
        clearTimeout(sbFadeTimer);
        sbFadeTimer = setTimeout(() => sb.classList.remove('visible'), 2600);
      }
    };
    sb.addEventListener('pointerup', endDrag);
    sb.addEventListener('pointercancel', endDrag);
    sb.addEventListener('click', e => e.stopPropagation());
  }

  // 把「当前句」真正落到朗读游标上：正文高亮和 TTS.index 必须指同一句。
  // 否则跳到最后已读后画面是那句，点「继续朗读」却从本章第一句重新开始。
  function setTtsResumeUnit(localIndex, text) {
    if (!window.TTS) return -1;
    const st = TTS.state ? TTS.state() : {};
    const norm = s => {
      let str = String(s || '');
      if (window.ZhConvert && ZhConvert.toSimplified) str = ZhConvert.toSimplified(str);
      return str.replace(/\s+/g, '').trim();
    };
    const targetIndex = Number(localIndex) || 0;
    const targetText = norm(text);
    const curCh = adapter ? adapter.chapterIndex : -1;
    let unit = null, found = -1;
    const units = currentUnits || [];
    // 朗读队列 = 当前章 + 下一章，只匹配当前章内的句子，重复句选离 targetIndex 最近的
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u) continue;
      if (u.chapter !== undefined && curCh >= 0 && u.chapter !== curCh) continue;
      const li = u.localIndex !== undefined ? u.localIndex : u.index;
      if (Number(li) === targetIndex && (!targetText || norm(u.text) === targetText)) {
        unit = u; found = i; break;
      }
    }
    if (found < 0 && targetText) {
      let bestDist = Infinity;
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (!u) continue;
        if (u.chapter !== undefined && curCh >= 0 && u.chapter !== curCh) continue;
        if (norm(u.text) === targetText) {
          const li = u.localIndex !== undefined ? u.localIndex : u.index;
          const d = Math.abs(Number(li) - targetIndex);
          if (d < bestDist) { bestDist = d; unit = u; found = i; }
        }
      }
    }
    const global = found >= 0 ? found : Math.max(0, Math.min(targetIndex, (st.total || targetIndex + 1) - 1));
    pendingTtsStartIndex = global;
    if (TTS.seek) TTS.seek(global);
    ttsCurIndex = global;
    ttsCurTotal = st.total || 0;
    ttsCurLocal = unit && Number.isFinite(unit.localIndex) ? unit.localIndex : targetIndex;
    ttsCurLocalTotal = unit && Number.isFinite(unit.localTotal) ? unit.localTotal : -1;
    ttsCurChapter = unit && Number.isFinite(unit.chapter) ? unit.chapter : (adapter ? adapter.chapterIndex : -1);
    ttsCurrentText = unit && unit.text ? unit.text : (text || '');
    refreshStepButtons();
    return global;
  }

  // 跳到当前章「最后一句已读」的位置。已读按「章 → 章内句索引」存（见 readmarks.js），
  // 取本章已读里句索引最大的那条，按文本精确落到正文（EPUB 可能跨多个物理页，先翻到
  // 那一页再高亮）。翻页模式按整章算、不看当前物理页内的页数；滚动模式滚到那句。
  async function jumpToLastRead() {
    if (!currentBook || !adapter) { toast('请先打开一本书'); return; }
    const chapter = adapter.chapterIndex;
    const marks = (window.ReadMarks && ReadMarks.getChapter(currentBook.id, chapter)) || [];
    if (!marks.length) { toast('本章还没有已读的句子'); return; }
    // getChapter 按存的顺序返回，不保证有序；按 index 取最大的才是「最后读到的」。
    let target = marks[0];
    for (const m of marks) {
      if ((Number(m.index) || 0) > (Number(target.index) || 0)) target = m;
    }
    const index = Number(target.index) || 0;
    const text = String(target.text || '');
    // 从当前章朗读单元查出 sectionHref，供 EPUB 多 spine 章一步翻到目标物理页
    let sectionHref = '';
    const cu = currentUnits || [];
    const curUnit = cu.find(u => u && (u.chapter === undefined || u.chapter === chapter) &&
      Number(u.localIndex !== undefined ? u.localIndex : u.index) === index);
    if (curUnit && curUnit.sectionHref) sectionHref = curUnit.sectionHref;
    if (adapter.ensureUnitVisible) {
      try { await adapter.ensureUnitVisible({ localIndex: index, index, text, chapter, sectionHref }); }
      catch (e) { /* 翻页失败也要继续尝试高亮 */ }
    }
    if (adapter.highlight) {
      try { await adapter.highlight(index, false, text); } catch (e) { /* ignore */ }
    }
    // 显示已经是当前句的样子，就把朗读游标一并停到这句；下次点
    // 「继续朗读」从这句起读，而不是回到本章第一句。
    const st = TTS.state ? TTS.state() : {};
    if (st.playing) {
      const wasPaused = !!st.paused;
      TTS.stop();
      setTtsButtons(wasPaused ? 'pause' : 'stop');
    }
    setTtsResumeUnit(index, text);
    updateLocation();
    toast('已跳到本章最后已读位置');
  }

  function updateLocation() {
    if (!adapter) return;
    renderLocation();
    scheduleSave();
  }

  // fromTts=true 表示只是朗读完一句写进度：不能暂停后台同步，
  // 否则连续朗读时每句都把暂停状态续上 2 秒，手机永远等不到电脑的更新。
  // 只有用户真实翻页/朗读才算「本机活动」。同步合并、位置恢复、锚点校正
  // 引起的 scheduleSave 不能暂停同步，否则静置的一端永远等不到自动跟随。
  function markUserAction() { lastLocalActionAt = Date.now(); }

  function scheduleSave(fromTts) {
    // 只有用户刚翻页/交互才暂停后台同步 2 秒（防拉取打断眼前阅读）。
    // 同步合并、位置恢复引起的保存不暂停，否则 savePauseTimer 被反复重置，
    // autoSyncPaused 长期为 true，后台同步和自动跟随全部停摆。
    const userJustActed = Date.now() - lastLocalActionAt < 800;
    if (!fromTts && userJustActed) {
      autoSyncPaused = true;
      clearTimeout(savePauseTimer);
      // 恢复定时器必须在这里就排好，不能等 saveTimer 里再排：打开书的重排保护期
      // 或 adapter 为空时 saveTimer 会提前 return，autoSyncPaused 就永远卡在 true，
      // 后台同步和自动跟随全部停摆（手机动了电脑不跟）。
      savePauseTimer = setTimeout(() => {
        savePauseTimer = null;
        autoSyncPaused = false;
        backgroundSync();
      }, 2000);
    } else if (fromTts && saveTimer) {
      // 用户翻页的保存已在路上，它 500ms 后会读取最新位置，朗读进度交给它一起写。
      return;
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      if (!currentBook || !adapter) return;
      if (Date.now() < restoringGuardUntil && adapter.type === 'epub' &&
          Settings.get().mode === 'scroll') return;
      const location = await adapter.getLocation();
      // EPUB 打开/重排过程中 iframe 会先把滚动清成 0，恢复还没跟上时若恰好写一次
      // 进度，就会把刚存好的真实位置覆盖掉，重开跳章首。滚动时记住的上一个有效
      // 位置更可信，用它修正这种「假归零」。
      if (adapter.type === 'epub' && Settings.get().mode === 'scroll' &&
          !location.scrollTop && adapter._lastGood && adapter._lastGood.scrollTop > 0 &&
          adapter._lastGood.chapter === location.chapter &&
          Date.now() - adapter._lastGood.at < 5000) {
        location.scrollTop = adapter._lastGood.scrollTop;
        location.ratio = adapter._lastGood.ratio;
        if (adapter._lastGood.anchor) location.anchor = adapter._lastGood.anchor;
      }
      // 只有「用户真实翻页/滚动」产生的位置才推进 actAt；跟随远端、朗读推进、
      // resize 重排引起的保存保留原 actAt，避免静置端被当成最后操作者。
      const realAction = !fromTts && (Date.now() - lastLocalActionAt < 1200);
      Bookmarks.setProgress(currentBook.id, location, realAction ? Date.now() : null);
      schedulePushState();
    }, 500);
  }

  // ---- 每本书独立外观设置：按页/滚动两套字号行距等，随书同步 ----
  const LOOK_KEYS = ['size', 'line', 'autoLine', 'lineMultiplier', 'para', 'margin', 'font'];

  function refreshLookUI() {
    const s = Settings.get();
    LOOK_KEYS.forEach(key => {
      const el = $('#set-' + key);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = !!s[key];
      else el.value = s[key];
      const lab = $('#set-' + key + '-val');
      if (lab) lab.textContent = s[key];
    });
    const setFont = $('#set-font');
    if (setFont) setFont.value = s.font || 'system';
    document.body.dataset.font = s.font || 'system';
    refreshLineControl();
  }

  function refreshLineControl() {
    const s = Settings.get();
    const auto = !!s.autoLine;
    const value = auto ? Settings.lineRatio(s) : s.line;
    const label = auto ? value.toFixed(2) + '×' : String(value);
    $('#set-auto-line').checked = auto;
    for (const id of ['#set-line', '#ln']) {
      const slider = $(id);
      if (!slider) continue;
      slider.min = auto ? '1' : '14';
      slider.max = auto ? '3' : '100';
      slider.step = auto ? '0.05' : '1';
      slider.value = value;
      slider.setAttribute('aria-valuetext', auto ? value + ' 倍字号' : value + ' 像素');
      slider.style.setProperty('--fill', (value - slider.min) / (slider.max - slider.min) * 100 + '%');
    }
    for (const id of ['#set-line-val', '#ln-o']) if ($(id)) $(id).textContent = label;
    for (const id of ['#auto-line-btn', '#lf-auto-line-btn']) {
      const btn = $(id);
      if (!btn) continue;
      btn.classList.toggle('active', auto);
      btn.setAttribute('aria-pressed', String(auto));
    }
  }

  function applyBookLook() {
    if (!currentBook || !window.BookSettings) return;
    BookSettings.apply(currentBook.id, Settings.get().mode);
    Settings.apply();
    refreshLookUI();
  }

  // 外观参数被改动：写入当前书的当前模式（未开书时只改全局默认）
  function recordLookChange(key, value) {
    if (LOOK_KEYS.indexOf(key) < 0) return;
    if (currentBook && window.BookSettings) {
      BookSettings.set(currentBook.id, Settings.get().mode, key, value);
    }
  }

  // 布局变化（调字号/行距/边距）时保持阅读位置。以前只存「整章滚动比例」，
  // 按新高度反算像素；字号变大时句子在文档里的位置并非按同一比例缩放（封面、
  // 标题、固定 padding 都不跟着变），每调一步偏一点，连续调节就越偏越远。
  // 改为句子锚点：锁定「视口顶部那句」，重排后按文本把同一句拉回原位。
  let lookAnchorSnap = null;
  let lookAnchorTimer = 0;
  // 只在「松手」（change）或切书/切模式时解锁。早期用 1200ms 无事件自动解锁，
  // 慢速拖动每步 1.5s 就会过期重抓，把已偏的位置当新基准，越调越偏——已实测复现。
  function releaseLookAnchor() {
    lookAnchorSnap = null;
    clearTimeout(lookAnchorTimer);
  }
  function captureScrollPos() {
    if (!adapter || Settings.get().mode !== 'scroll') return null;
    if (lookAnchorSnap) return lookAnchorSnap;
    try { lookAnchorSnap = adapter.captureAnchorSnapshot ? adapter.captureAnchorSnapshot() : null; }
    catch (e) { return null; }
    // 兜底解锁：滑块没发 change 也不会永久锁死（如键盘改值、程序设置）。
    clearTimeout(lookAnchorTimer);
    lookAnchorTimer = setTimeout(() => { lookAnchorSnap = null; }, 10000);
    return lookAnchorSnap;
  }
  function restoreScrollPos(snap) {
    if (!snap || !adapter) return;
    if (adapter.restoreAnchorSnapshot) adapter.restoreAnchorSnapshot(snap);
  }

  // 远端同步过来的本书设置：重新套用并刷新控件
  window.readerApplyBookSettings = () => {
    if (!currentBook) return;
    applyBookLook();
    if (adapter && adapter.applyLayout) adapter.applyLayout();
  };

  // 本地有改动后合并上传；防抖避免翻页时频繁写 state.json。
  // 走 light 档只推进度/书签等小字段；已读标记由后台 15 秒全量档兜底推送，
  // 避免朗读时每条进度都带 734KB 的 readmarks。
  function schedulePushState() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      if (!Sync.base() && location.protocol === 'file:') return;
      Sync.pushState({ light: true }).catch(() => {});
    }, 1200);
  }

  // 启动时做一次「先拉取合并、再回写」：两端都改过也不会互相清空。
  async function autoSync() {
    if (syncing) return;
    if (!Sync.base() && location.protocol === 'file:') return;
    syncing = true;
    try {
      await Sync.migrateLegacyIds();
      await Sync.flushPendingMeta();
      // 启动同步以本机正在读的书为准：只补别的书/书签/历史，不覆盖刚恢复的
      // 位置、字号、模式（电脑端 state.json 时间戳可能比手机新，内容却更旧）。
      await Sync.pullState({ localFirst: true });
      await Sync.pushState();
      await Sync.syncDisplayNames();
      // 启动时把本机有、电脑书库里没有的书补传，手机才能看到电脑上以前导入的书。
      await Sync.syncBooksToServer();
      await renderLibrary();
      renderBookmarks();
      applyRemoteReadMarks();
      if (document.body.dataset.panel === 'history') renderHistory();
    } catch (e) {
      // 未连接电脑时静默跳过，不影响离线阅读。
    } finally {
      syncing = false;
    }
  }

  // 手机端手动「立即同步」：只同步状态（进度/书签/已读标记/显示名/离线改名），
  // 不上传/下载书文件、不下载预合成音频——文件传输另有专门按钮，别在这里混进来。
  // 与后台同步共用 syncing 锁，避免撞车；不受「自动同步」开关影响（手动就是手动）。
  async function manualSync() {
    if (syncing) { toast('正在同步中，请稍候'); return; }
    if (!Sync.base() && location.protocol === 'file:') { toast('尚未连接电脑，请先在「连接设置」填电脑地址'); return; }
    syncing = true;
    const btn = $('#btn-sync-now');
    const oldLabel = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '同步中…'; }
    try {
      const ok = await Sync.syncNow(false, false); // 全量状态同步，不传文件
      if (ok) {
        const advances = Sync.takeRemoteAdvances ? Sync.takeRemoteAdvances() : [];
        if (advances.length) followRemoteProgress(advances);
        await renderLibrary();
        renderBookmarks();
        applyRemoteReadMarks();
        if (document.body.dataset.panel === 'history') renderHistory();
        const badge = $('#sync-status');
        if (badge) badge.textContent = '已连接';
        toast('同步完成：进度、书签、已读标记已与电脑对齐');
      } else {
        toast('同步失败：请确认电脑已运行、地址正确且在同一 Wi-Fi');
      }
    } catch (e) {
      toast('同步失败：' + ((e && e.message) || e));
    } finally {
      syncing = false;
      if (btn) { btn.disabled = false; btn.textContent = oldLabel || '立即同步'; }
    }
  }

  // 点到书架面板时当场单独同步一次（低频按需，不进后台高频循环）。
  // 只同步状态，不传文件；带 5 秒节流，避免来回切面板反复触发。
  let lastLibrarySyncAt = 0;
  function syncLibraryOnDemand() {
    const now = Date.now();
    if (now - lastLibrarySyncAt < 5000) return;
    if (syncing) return;
    if (!Sync.base() && location.protocol === 'file:') return;
    lastLibrarySyncAt = now;
    syncing = true;
    Promise.resolve()
      .then(() => Sync.syncNow(false, false, true)) // 全量状态 + 维护活（书名/离线改名/显示名）
      .then(ok => {
        if (!ok) return;
        renderLibrary();
        applyRemoteReadMarks();
      })
      .catch(() => {})
      .finally(() => { syncing = false; });
  }

  function recordNow(source, label, fromUnload) {
    if (!currentBook || !adapter || !adapter.getLocationSync) return;
    // EPUB 滚动模式页面卸载时布局已经开始拆除，.epub-container 会被浏览器先把
    // scrollTop 归零；此时读到的位置是假的，写回去必然把滚动时刚保存好的真实进度
    // 覆盖掉。滚动过程中已实时存过，卸载时只记历史、绝不覆盖进度。
    if ((fromUnload || Date.now() < restoringGuardUntil) &&
        adapter.type === 'epub' && Settings.get().mode === 'scroll') {
      const location = Bookmarks.getProgress(currentBook.id) || adapter.getLocationSync();
      if (window.ReadingHistory) {
        ReadingHistory.record(currentBook.id, currentBook.name, location, source, label);
      }
      schedulePushState();
      return;
    }
    const location = adapter.getLocationSync();
    Bookmarks.setProgress(currentBook.id, location);
    ReadingHistory.record(currentBook.id, currentBook.name, location, source, label);
    schedulePushState();
    if (document.body.dataset.panel === 'history') renderHistory();
  }

  // 自动下载预合成的轻量提示：有新内容时才说一句，没有就完全静默。
  function autoDlNotice(stage, info) {
    if (stage === 'book') {
      toast('正在从电脑下载《' + ((info && info.name) || '新书') + '》…');
    } else if (stage === 'start') {
      // 带书名 + 本次句数：书名让人看清是哪本（用户要求保留），句数说明这是后台增量补，
      // 和「手动整本下载」的几千句队列不是一回事。重复刷屏由 toast 的同文本去重挡住。
      toast('正在从电脑下载离线语音《' + ((info && info.name) || '未知书籍') + '》' +
        (info && info.count ? '（本次 ' + info.count + ' 句）' : '') + '…');
    } else if (stage === 'done' && info) {
      const bits = [];
      if (info.newBooks) bits.push('新增 ' + info.newBooks + ' 本书');
      if (info.downloaded) bits.push('已下载 ' + info.downloaded + ' 句音频');
      if (info.failed) bits.push('另有 ' + info.failed + ' 句待下次续传');
      if (bits.length) toast('自动下载：' + bits.join('，'));
    }
  }

  // 拉取到远端已读标记后，只给当前可见正文补黄色荧光笔，不跳页、不改当前句子。
  function applyRemoteReadMarks() {
    if (!currentBook || !adapter || !adapter.refreshReadMarks) return;
    try { adapter.refreshReadMarks(); } catch (e) { /* 单页渲染失败不影响同步 */ }
  }

  // 跨端「是否读在同一处」的唯一判据。滚动模式下手机和电脑宽度不同，
  // scrollTop 像素、ratio、全书页码都会随宽度变化，绝不拿来比较；
  // 只有章节 + 句子锚点（句子序号/文本）是跨端一致的。
  function sameReadingSpot(here, remote) {
    if (!here || !remote) return false;
    if ((here.chapter || 0) !== (remote.chapter || 0)) return false;
    const a = here.anchor, b = remote.anchor;
    if (a && b) {
      if (a.text && b.text && a.text === b.text) return true;
      if (typeof a.index === 'number' && typeof b.index === 'number' &&
          Math.abs(a.index - b.index) <= 2) return true;
      return false;
    }
    // 没有句子锚点（PDF 按页、旧进度）：退回页码/像素，仅作兼容兜底。
    if (typeof remote.scrollTop === 'number' && typeof here.scrollTop === 'number')
      return Math.abs((here.scrollTop || 0) - (remote.scrollTop || 0)) < 40;
    return (here.page || 0) === (remote.page || 0);
  }

  // 自动跟随远端进度：谁最后真实动过就以谁为准，静置的一端自己跟过去。
  // 本机刚翻过页或还在朗读时不跳，免得读到一半被拉走；不额外偏袒手机或电脑。
  async function followRemoteProgress(list) {
    if (!currentBook || !adapter || followingRemote || !list || !list.length) return;
    const adv = list.slice().sort((a, b) => b.at - a.at)
      .find(x => x.bookId === currentBook.id);
    if (!adv) return;
    // 眼前正文已在远端那一句就不用跳（避免每次同步都重排一次、也避免来回跳）。
    const here = adapter.getLocationSync ? adapter.getLocationSync() : null;
    if (here && sameReadingSpot(here, adv.location)) return;
    if (TTS.state && TTS.state().playing) return;
    if (Date.now() - lastLocalActionAt < REMOTE_FOLLOW_IDLE_MS) return;
    if (Date.now() < restoringGuardUntil) return;
    followingRemote = true;
    // 跨端恢复要求「第一行是同一句」：把锚点句的顶部对齐到视口顶部，
    // 而不是沿用对方捕获时记录的像素偏移（宽度不同，像素偏移毫无意义）。
    const target = Object.assign({}, adv.location || {});
    if (target.anchor) target.anchor = Object.assign({}, target.anchor, { offset: 0, alignTop: true });
    target.alignTop = true;
    try {
      await adapter.restoreLocation(target);
      renderLocation();
      // 这里刻意不写进度、也不推进 actAt：合并时已保留远端的位置和 actAt。
      // 若此刻写一次，静置端会被当成「最后操作者」，把另一端拖回来。
    } catch (e) { /* 跟随失败不影响当前阅读 */ }
    finally { followingRemote = false; }
  }

  // ---- 后台自动同步：定时悄悄合并两端进度/书签，无需手动点按钮 ----
  // 只在连接可用、页面可见、且最近没有翻页动作时执行；朗读时同样同步，
  // 但只刷新标记和列表，不在朗读过程中跳位置。
  // light=增量档（小字段）、maintenance=低频维护档（迁移/改名/显示名/自动下载）。
  async function backgroundSync(light, maintenance) {
    if (autoSyncPaused || syncing) return;
    if (Settings.get().autoSync === false) return;
    if (!Sync.base() && location.protocol === 'file:') return;
    syncing = true;
    try {
      const ok = await Sync.syncNow(true, !!light, maintenance === true); // quiet：不改主题/字号/上次打开的书
      // takeRemoteAdvances 必须在 syncNow 之后调用（advance 是 pull 阶段记录的）。
      const advances = Sync.takeRemoteAdvances ? Sync.takeRemoteAdvances() : [];
      // 只有真检测到对端推进才短暂提速，让连续翻页/朗读跟上；静止后很快退回低频。
      // 不再「只要同步成功就续期 60 秒」——那会让 333ms 永久化，是手机端一直很累的元凶。
      if (advances.length) {
        hotSyncUntil = Date.now() + HOT_SYNC_MS;
        followRemoteProgress(advances);
      }
      if (ok) {
        // 黄标数据只在全量档随 pull 下来；增量档没拉 readmarks，不重画。
        // 且用签名去重：数据没变就别一遍遍刷 DOM（用户反馈的卡顿主因）。
        if (!light) {
          const sig = readMarksSig();
          if (sig !== lastReadMarksSig) {
            lastReadMarksSig = sig;
            applyRemoteReadMarks();
          }
        }
        if (document.body.dataset.panel === 'bookmarks') renderBookmarks();
        if (document.body.dataset.panel === 'history') renderHistory();
        const badge = $('#sync-status');
        if (badge && badge.textContent === '未连接') badge.textContent = '已连接';
        // 自动音频下载挪到低频维护档：不再每轮扫清单（原来 333ms 一轮也在扫）。
        if (maintenance && window.Prebuilt && Prebuilt.autoEnabled) {
          Prebuilt.autoDownload(40, 2, autoDlNotice).then(r => {
            if (r && (r.downloaded > 0 || r.newBooks > 0)) {
              if (r.newBooks > 0) renderLibrary();
              if (document.body.dataset.panel === 'ai') {
                refreshPrebuiltDoneMarks();
                refreshPrebuiltChapterView(true);
              }
            }
          }).catch(() => {});
        }
      }
    } catch (e) { /* 离线时静默跳过，不影响阅读 */ }
    finally { syncing = false; }
  }

  // 当前书已读标记的轻量签名：内容真变了才重画黄标。
  function readMarksSig() {
    try {
      if (!currentBook || !window.ReadMarks) return '';
      const cur = ReadMarks.exportAll()[currentBook.id];
      if (!cur) return '';
      const s = JSON.stringify({ m: cur.marks, c: cur.cutoff, u: cur.updatedAt });
      let h = 0;
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
      return s.length + ':' + h;
    } catch (e) { return 'err'; }
  }

  // 同步分三层，按变更频率分层，别让所有状态每轮都全量跑：
  //  增量档：高频，只传进度/书签小字段（约 20KB），不刷黄标、不跑维护活。
  //  全量档：每 FULL_SYNC_MS 一次，含已读标记等大字段，按签名去重刷黄标。
  //  维护档：每 MAINT_SYNC_MS 一次，做旧 id 迁移/离线改名/显示名同步/自动下载。
  const HOT_SYNC_MS = 8 * 1000;         // 检测到对端推进后的短暂提速窗口（原为无脑 60 秒续期）
  const FULL_SYNC_MS = 15 * 1000;
  const MAINT_SYNC_MS = 8 * 60 * 1000;  // 低频维护 8 分钟
  let lastFullSyncAt = 0;
  let lastMaintSyncAt = 0;
  let lastReadMarksSig = '';
  function autoSyncInterval() {
    const now = Date.now();
    if (now < hotSyncUntil) return 500;
    if (now - appBootAt < 60 * 1000) return 1000;
    return 5000;
  }
  function startAutoSyncLoop() {
    if (autoSyncTimer) clearTimeout(autoSyncTimer);
    const tick = async () => {
      const startedAt = Date.now();
      const now = Date.now();
      // 维护档优先级最高（8 分钟一次，顺带把全量 readmarks 也推了）。
      const maint = (now - lastMaintSyncAt >= MAINT_SYNC_MS) || !lastMaintSyncAt;
      // 距上次全量超过 15 秒就跑全量档（推 readmarks），否则走增量档。
      const full = maint || (now - lastFullSyncAt >= FULL_SYNC_MS) || !lastFullSyncAt;
      await backgroundSync(!full, maint);
      if (maint) lastMaintSyncAt = Date.now();
      if (full) lastFullSyncAt = Date.now();
      // 从本轮开始计时扣掉同步本身耗时，增量档才能真正跑得动。
      const wait = Math.max(0, autoSyncInterval() - (Date.now() - startedAt));
      autoSyncTimer = setTimeout(tick, wait);
    };
    autoSyncTimer = setTimeout(tick, autoSyncInterval());
  }

  function renderHistory() {
    const list = $('#history-list');
    list.innerHTML = '';
    const items = ReadingHistory.all().slice().sort((a, b) => (b.time || 0) - (a.time || 0));
    if (!items.length) {
      list.innerHTML = '<div class="hint">暂无历史记录。退出书籍、朗读、每周自动存档时都会记录，电脑与手机各自留档。</div>';
      return;
    }
    // 电脑与手机各记各的档，手机上也能看到电脑读到哪：每条标明来源设备和周档。
    const sourceNames = { tts: 'AI朗读', exit: '退出时', sync: '同步时', daily: '自动存档', weekly: '自动存档', manual: '手动' };
    const fmtRangeTime = (start, end) => {
      const d1 = new Date(start || end), d2 = new Date(end || start);
      const pad = n => String(n).padStart(2, '0');
      const head = (d1.getMonth() + 1) + '/' + d1.getDate() + ' ' + pad(d1.getHours()) + ':' + pad(d1.getMinutes());
      const mins = Math.round(((end || start) - (start || end)) / 60000);
      if (mins >= 1) {
        return head + '–' + pad(d2.getHours()) + ':' + pad(d2.getMinutes()) + '（' + mins + ' 分钟）';
      }
      return head;
    };
    items.forEach(item => {
      const row = document.createElement('div');
      row.className = 'list-item';
      row.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
      row.querySelector('.item-title').textContent = item.bookName || '未知书籍';
      const minCh = Number.isFinite(Number(item.minChapter)) ? Number(item.minChapter) : null;
      const maxCh = Number.isFinite(Number(item.maxChapter)) ? Number(item.maxChapter) : null;
      let chapter = '';
      if (minCh !== null && maxCh !== null && minCh !== maxCh) {
        chapter = '第 ' + (minCh + 1) + ' 章 → 第 ' + (maxCh + 1) + ' 章';
      } else if (item.location && item.location.chapter !== undefined) {
        chapter = '第 ' + (item.location.chapter + 1) + ' 章';
      }
      const pStart = item.startLocation && item.startLocation.page;
      const pEnd = item.location && item.location.page;
      const page = (pStart && pEnd && pStart !== pEnd && minCh === maxCh)
        ? ('第 ' + pStart + '→' + pEnd + ' 页')
        : (pEnd ? '第 ' + pEnd + ' 页' : '');
      const dev = (ReadingHistory.deviceName && ReadingHistory.deviceName(item.device)) || '电脑';
      const timeStr = fmtRangeTime(item.startTime || item.time, item.time);
      row.querySelector('.item-sub').textContent =
        dev + ' · ' + (sourceNames[item.source] || item.source) + ' · ' +
        timeStr + ' · ' + [chapter, page].filter(Boolean).join(' / ');
      row.onclick = async () => {
        let id = item.bookId;
        let book = await BookStore.getBook(id);
        if (!book && id && id.startsWith('remote_')) {
          book = await BookStore.getBook(id.slice(7));
          if (book) id = book.id;
        }
        if (!book) { toast('这本书已不在书架中'); return; }
        await openBook(id);
        await adapter.restoreLocation(item.location || {});
        updateLocation();
        toast('已回到历史记录位置');
      };
      list.appendChild(row);
    });
  }

  // 目录 DOM 缓存：同一本书、章节数没变就不再重建上千个节点（手机上很卡），
  // 只刷当前章高亮与语音徽标；换书/章节结构变化时才真正重建。
  let tocRenderedKey = '';
  const tocExpandedRoots = new Set();
  let tocExpandedBookId = '';

  function applyTocCollapse() {
    const list = $('#toc-list');
    if (!list) return;
    Array.prototype.forEach.call(list.children, item => {
      const pAttr = item.getAttribute('data-toc-parent');
      if (pAttr !== null && pAttr !== '') {
        item.hidden = !tocExpandedRoots.has(Number(pAttr));
      } else if (item.classList.contains('toc-has-children')) {
        const idx = Number(item.getAttribute('data-ch'));
        const expanded = tocExpandedRoots.has(idx);
        item.classList.toggle('is-expanded', expanded);
        const btn = item.querySelector('.toc-toggle');
        if (btn) {
          btn.textContent = expanded ? '▾' : '▸';
          btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        }
      }
    });
  }

  function renderToc() {
    const key = currentBook ? (currentBook.id + ':' + (adapter ? adapter.chapters.length : 0)) : '';
    if (key && key === tocRenderedKey) {
      syncTocActive();
      refreshTocPrebuilt();
      return;
    }
    renderChapterPicker();
    const list = $('#toc-list');
    list.innerHTML = '';
    tocRenderedKey = key;
    if (!adapter) {
      list.innerHTML = '<div class="hint">打开书籍后显示目录。</div>';
      $('#toc-count').textContent = '';
      return;
    }
    const bookId = currentBook ? currentBook.id : '';
    if (bookId !== tocExpandedBookId) {
      tocExpandedRoots.clear();
      tocExpandedBookId = bookId;
    }
    const hasTree = adapter.chapters.some(c => c && c.level > 0);
    const rootHasChildren = new Set();
    if (hasTree) {
      adapter.chapters.forEach(c => {
        if (c && typeof c.tocParent === 'number' && c.tocParent >= 0) rootHasChildren.add(c.tocParent);
      });
      if (tocExpandedRoots.size === 0 && adapter.chapters.length) {
        const cur = adapter.chapters[adapter.chapterIndex];
        const curRoot = (cur && typeof cur.tocParent === 'number' && cur.tocParent >= 0)
          ? cur.tocParent
          : (rootHasChildren.has(adapter.chapterIndex) ? adapter.chapterIndex : -1);
        if (curRoot >= 0) tocExpandedRoots.add(curRoot);
        else if (rootHasChildren.size) tocExpandedRoots.add(rootHasChildren.values().next().value);
      }
    }
    $('#toc-count').textContent = adapter.chapters.length + ' 章';
    adapter.chapters.forEach((chapter, index) => {
      const item = document.createElement('div');
      const isCur = index === adapter.chapterIndex;
      const lv = hasTree ? Math.min(2, Math.max(0, chapter.level || 0)) : 0;
      const isGroup = hasTree && lv === 0 && rootHasChildren.has(index);
      item.className = 'list-item' + (isCur ? ' active' : '') +
        (hasTree ? (' toc-lv-' + lv) : '') +
        (isGroup ? ' toc-has-children' : '');
      item.setAttribute('data-ch', String(index));
      if (hasTree && typeof chapter.tocParent === 'number' && chapter.tocParent >= 0) {
        item.setAttribute('data-toc-parent', String(chapter.tocParent));
      }
      const toggleHtml = isGroup
        ? '<button type="button" class="toc-toggle" aria-label="展开或收起" aria-expanded="false">▸</button>'
        : '';
      item.innerHTML = toggleHtml + '<span class="item-index">' + (index + 1) +
        '</span><div class="item-main"><div class="item-title"></div></div>' +
        '<span class="pb-toc-badge" hidden></span>' +
        '<span class="cur-badge"' + (isCur ? '' : ' hidden') + '>当前</span>';
      item.querySelector('.item-title').textContent = chapter.title;
      if (isGroup) {
        const btn = item.querySelector('.toc-toggle');
        if (btn) {
          btn.onclick = (e) => {
            e.stopPropagation();
            if (tocExpandedRoots.has(index)) tocExpandedRoots.delete(index);
            else tocExpandedRoots.add(index);
            applyTocCollapse();
          };
        }
      }
      item.onclick = async () => {
        await adapter.goToChapter(index);
        TTS.stop();
        clearReadingHighlights();
        await refreshTtsUnits();
        updateLocation();
        renderToc();
        if (isMobileUi()) mobileShow('reader'); // 选完章节收起半屏目录，直接回到正文
      };
      list.appendChild(item);
    });
    if (hasTree) applyTocCollapse();
    lastTocChapter = adapter.chapterIndex;
    // 目录里直接标出哪些章节已有预合成语音（电脑已合成 / 手机已下载）
    refreshTocPrebuilt();
  }

  // 目录项上的预合成标记：电脑和手机都显示，不看当前音色（按整本书所有音色合计）。
  let tocPrebuiltState = null;
  function applyTocPrebuiltBadges() {
    const list = $('#toc-list');
    if (!list || !tocPrebuiltState || !currentBook || tocPrebuiltState.bookId !== currentBook.id) return;
    Array.prototype.forEach.call(list.children, item => {
      const i = Number(item.getAttribute('data-ch'));
      if (!Number.isFinite(i)) return;
      const st = tocPrebuiltState.byCh[i] || { remote: 0, local: 0 };
      const badge = item.querySelector('.pb-toc-badge');
      if (!badge) return;
      const mobile = isMobileUi();
      // 电脑上只有远端合成算数；手机上远端未下载时也要能看到「电脑有、本机未下载」。
      const has = mobile ? (st.remote || st.local) : st.remote;
      if (!has) { badge.hidden = true; badge.textContent = ''; return; }
      badge.hidden = false;
      badge.textContent = mobile
        ? (st.local ? (st.remote ? '已下载' : '本机') : '电脑有')
        : '有语音';
      badge.classList.toggle('is-local', !!st.local && !!st.remote);
    });
  }

  let tocPrebuiltScanning = false;
  async function refreshTocPrebuilt() {
    if (!currentBook || !window.Prebuilt || tocPrebuiltScanning) return;
    tocPrebuiltScanning = true;
    try {
    const bookId = currentBook.id;
    const mobile = isMobileUi();
    const s = Settings.get();
    let agg = null;
    try { agg = await Prebuilt.aggregate(bookId, s.ttsVoice); } catch (e) { /* ignore */ }
    if (document.body.dataset.mobileView === 'reader') return;
    let manifest = (agg && agg.manifest) || null;
    if (!manifest) {
      try { manifest = await Prebuilt.manifestAll(bookId, s.ttsVoice); } catch (e) { /* ignore */ }
    }
    if (!manifest && mobile) {
      try { manifest = await Prebuilt.load(bookId, '*'); } catch (e) { /* ignore */ }
    }
    if (document.body.dataset.mobileView === 'reader') return;
    const local = mobile ? await Prebuilt.localInfo(bookId, '*') : null;
    if (document.body.dataset.mobileView === 'reader') return;
    const realHashes = agg && agg.hashes.size ? agg.hashes : null;
    const entries = (manifest && manifest.entries) || {};
    // 目录每次点开都重复算同样一遍章节徽标：书/音色/真实音频数/本机下载数没变就直接用上次结果。
    const sig = [bookId, s.ttsVoice, agg ? agg.done : 0, agg ? agg.bytes : 0,
      local ? local.count : 0, Object.keys(entries).length].join('|');
    if (tocPrebuiltState && tocPrebuiltState.bookId === bookId && tocPrebuiltState.sig === sig && tocPrebuiltState.byCh) {
      applyTocPrebuiltBadges();
      return;
    }
    const byCh = Object.create(null);
    Object.keys(entries).forEach(h => {
      if (realHashes && !realHashes.has(h)) return;
      const e = entries[h] || {};
      if (e.chapter === undefined || e.chapter === null) return;
      const ch = Number(e.chapter) || 0;
      if (!byCh[ch]) byCh[ch] = { remote: 0, local: 0 };
      byCh[ch].remote++;
      if (local && local.hashes && local.hashes.has(h)) byCh[ch].local++;
    });
    // 老清单没有 chapter 元数据时，逐章匹配文本 hash（和预合成章节表同一套口径）
    if (!Object.keys(byCh).length && adapter && adapter.getUnitsForChapter) {
      const chapters = adapter.chapters || [];
      let scanTick = 0;
      for (let i = 0; i < chapters.length; i++) {
        if (document.body.dataset.mobileView === 'reader') return; // 旧清单回退扫描不跟着进正文页
        // 老清单第一次点目录仍要逐章匹配：每 25 章让出主线程，避免整段上千次匹配变成一个长任务
        if (++scanTick % 25 === 0) await new Promise(r => setTimeout(r, 0));
        let units = [];
        try { units = await getChapterUnits(i) || []; } catch (e) { units = []; }
        if (document.body.dataset.mobileView === 'reader') return;
        // 目录徽标只关心「本章有没有语音」，不必把每章每句都 hash 一遍：
        // 命中后立刻跳到下一章。手机上还要区分「电脑有 / 已下载」，
        // 所以有本机音频时才继续找一条本机命中，两者都确定就停。
        const needLocal = !!(mobile && local && local.hashes && local.hashes.size);
        for (const u of units) {
          const t = (u && u.text ? u.text : (typeof u === 'string' ? u : '')) || '';
          if (!t.trim()) continue;
          const h = Prebuilt.hashForText(bookId, (manifest && manifest.voice) || s.ttsVoice, t);
          if (!h || (realHashes && !realHashes.has(h))) continue;
          if (!byCh[i]) byCh[i] = { remote: 0, local: 0 };
          byCh[i].remote++;
          if (local && local.hashes && local.hashes.has(h)) byCh[i].local++;
          if (!needLocal || byCh[i].local) break;
        }
      }
    }
    tocPrebuiltState = { bookId, sig, byCh };
    applyTocPrebuiltBadges();
    } finally {
      tocPrebuiltScanning = false;
    }
  }

  function renderBookmarks() {
    const list = $('#bookmark-list');
    list.innerHTML = '';
    if (!currentBook) {
      list.innerHTML = '<div class="hint">打开书籍后可以添加书签。</div>';
      return;
    }
    const items = Bookmarks.list(currentBook.id);
    if (!items.length) {
      list.innerHTML = '<div class="hint">还没有书签，点击上方「添加」记录当前位置。</div>';
      return;
    }
    items.forEach(bookmark => {
      const item = document.createElement('div');
      item.className = 'list-item';
      item.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
      item.querySelector('.item-title').textContent = bookmark.label || '书签';
      item.querySelector('.item-sub').textContent = new Date(bookmark.createdAt).toLocaleString();
      const remove = document.createElement('button');
      remove.className = 'item-action';
      remove.textContent = '删除';
      remove.onclick = event => {
        event.stopPropagation();
        Bookmarks.remove(currentBook.id, bookmark.id);
        schedulePushState();
        renderBookmarks();
      };
      item.appendChild(remove);
      item.onclick = async () => {
        await adapter.restoreLocation(bookmark.location);
        updateLocation();
        toast('已跳转到书签位置');
      };
      list.appendChild(item);
    });
  }

  async function addBookmark() {
    if (!currentBook || !adapter) {
      toast('请先打开一本书');
      return;
    }
    const location = await adapter.getLocation();
    const chapter = adapter.chapters[adapter.chapterIndex];
    Bookmarks.add(currentBook.id, {
      label: (chapter ? chapter.title : '书签') + ' · ' + adapter.getCurrentPage() + ' 页',
      location
    });
    renderBookmarks();
    schedulePushState();
    toast('书签已添加');
  }

  async function copyToClipboard(text, silent, floatText) {
    if (!text || !text.trim()) {
      if (!silent) screenToast('当前没有可复制的内容');
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.readOnly = true;
      try {
        textarea.focus({ preventScroll: true });
        textarea.select();
        textarea.setSelectionRange(0, text.length);
        if (!document.execCommand('copy')) throw new Error('copy denied');
      } catch (_) {
        if (!silent) screenToast('复制失败，请检查剪贴板权限后重试');
        return false;
      } finally {
        textarea.remove();
      }
    }
    if (!silent) {
      // 复制本屏/本章：屏幕浮层提示，几秒后消失，不写进消息记录
      if (typeof floatText === 'string' && floatText) screenToast(floatText);
      else toast('已复制到剪贴板');
    }
    return true;
  }

  // 音色按团分组：MyGO!!!!! → Ave Mujica → 无刺有刺 → 其他。
  // 排序只按 id 归属，不依赖服务端 /voices 的返回顺序；组内维持服务端原顺序。
  // 未在名单里的音色（以后新增）一律归到「其他」，不会丢。
  const VOICE_GROUPS = [
    { name: 'MyGO!!!!!', ids: ['gpt_tomori_v2pp', 'gpt_ano_v2pp', 'gpt_soyo', 'gpt_soyo_clip', 'gpt_ran'] },
    { name: 'Ave Mujica', ids: ['gpt_xiangzi', 'gpt_kuro_xiangzi', 'gpt_uhika', 'gpt_mutsumi', 'gpt_mortis', 'gpt_nyamu_angry', 'gpt_nyamu_cute', 'gpt_umiri'] },
    { name: '无刺有刺', ids: ['gpt_nina', 'gpt_rupa', 'gpt_tomo', 'gpt_mmk', 'gpt_486', 'gpt_hina'] },
    { name: '其他音色', ids: [] }
  ];
  const VOICE_GROUP_OF = new Map();
  VOICE_GROUPS.forEach((g, gi) => g.ids.forEach(id => VOICE_GROUP_OF.set(id, gi)));
  const OTHER_GROUP = VOICE_GROUPS.length - 1;
  function voiceGroupIndex(id) {
    const gi = VOICE_GROUP_OF.get(id);
    return gi == null ? OTHER_GROUP : gi;
  }
  function sortGroupedVoices(voices) {
    return voices.map((v, i) => ({ v, i })).sort((a, b) => {
      const ga = voiceGroupIndex(a.v && a.v.id), gb = voiceGroupIndex(b.v && b.v.id);
      return ga !== gb ? ga - gb : a.i - b.i;
    }).map(x => x.v);
  }

  // 音色下拉：原生 <select> 的弹出层行数由系统按屏幕算，CSS 控制不了（选项多时会撑满屏）。
  // 这里保留原生 select 存值、change 事件照常派发，只在外面套一个「点开最多 10 行、再多内部滚动」的浮层。
  let voiceMenuEl = null;
  let voiceMenuOwner = null;
  window.readerCloseVoiceMenu = closeVoiceMenu;
  function closeVoiceMenu() {
    if (voiceMenuEl) { voiceMenuEl.remove(); voiceMenuEl = null; }
    voiceMenuOwner = null;
    document.querySelectorAll('select.is-open').forEach(el => el.classList.remove('is-open'));
  }
  function enhanceVoiceSelect(select) {
    if (!select || select.dataset.voiceEnhanced) return;
    select.dataset.voiceEnhanced = '1';
    // 拦掉原生弹出的每一步，改为打开自定义浮层
    const stopNative = e => { e.preventDefault(); e.stopPropagation(); };
    select.addEventListener('mousedown', stopNative);
    select.addEventListener('pointerdown', stopNative);
    // 触摸：preventDefault 会取消后续 click，因此在这里直接打开浮层，不能只等 click。
    let touchedAt = 0;
    select.addEventListener('touchstart', e => { stopNative(e); touchedAt = Date.now(); openVoiceMenu(select); }, { passive: false });
    select.addEventListener('click', e => {
      stopNative(e);
      if (Date.now() - touchedAt < 800) return; // 触摸已打开过，别马上又关掉
      openVoiceMenu(select);
    });
    // 键盘也走浮层，不弹原生列表
    try { select.tabIndex = -1; } catch (e) { /* ignore */ }

    function openVoiceMenu(sel) {
      // 再点同一下拉就收起（toggle），不再关了又立刻重开。
      if (voiceMenuEl && voiceMenuOwner === sel) { closeVoiceMenu(); return; }
      closeVoiceMenu();
      const opts = Array.from(sel.options);
      if (!opts.length) return;
      sel.classList.add('is-open');
      const menu = document.createElement('div');
      menu.className = 'voice-menu';
      const r = sel.getBoundingClientRect();
      let rows = 0, lastGroup = -1;
      opts.forEach(opt => {
        // 选项上的 data-group 由 populateVoices/loadPrebuiltConfig 写入；老页面没写就按「其他」兜底。
        // data-group=-1 是「系统默认 / 跟随朗读音色」这类特殊项，始终排最前且不占分组标题。
        const raw = opt.dataset.group;
        // 只有音色下拉的选项带 data-group 才显示分组标题；普通下拉（并行路数/引擎/语速）
        // 没有分组，照常渲染每个选项，别被分组逻辑整条跳过导致浮层是空的。
        const gi = raw == null || raw === '' ? -99 : Number(raw);
        if (gi >= 0 && gi !== lastGroup) {
          lastGroup = gi;
          const title = document.createElement('div');
          title.className = 'voice-menu-group';
          title.textContent = VOICE_GROUPS[gi] ? VOICE_GROUPS[gi].name : '其他音色';
          menu.appendChild(title);
          rows++;
        }
        const item = document.createElement('div');
        item.className = 'voice-menu-item' + (opt.value === sel.value ? ' selected' : '');
        item.textContent = opt.textContent;
        item.title = opt.textContent;
        item.addEventListener('click', e => {
          e.stopPropagation();
          sel.value = opt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          closeVoiceMenu();
        });
        menu.appendChild(item);
        rows++;
      });
      // 点浮层内部（选项以外）不算「外面」，别误关。
      menu.addEventListener('click', e => e.stopPropagation());
      document.body.appendChild(menu);
      voiceMenuEl = menu;
      voiceMenuOwner = sel;
      // 最多显示 10 行；越界时向上弹，避免超出屏幕
      const itemH = 34, maxRows = 10, pad = 6;
      const h = Math.min(rows, maxRows) * itemH + pad * 2;
      let top = r.bottom + 2;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 2);
      menu.style.maxHeight = (maxRows * itemH + pad * 2) + 'px';
      menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8)) + 'px';
      menu.style.top = top + 'px';
      menu.style.minWidth = Math.max(r.width, 160) + 'px';
      const cur = menu.querySelector('.selected');
      if (cur) menu.scrollTop = Math.max(0, cur.offsetTop - menu.clientHeight / 2);
    }
  }
  document.addEventListener('click', closeVoiceMenu);
  // 兜底：click 可能被下拉/面板 stopPropagation，pointerdown 捕获阶段照样关。
  document.addEventListener('pointerdown', e => {
    if (!voiceMenuEl) return;
    if (e.target.closest && (e.target.closest('.voice-menu') || e.target.closest('select.is-open'))) return;
    closeVoiceMenu();
  }, true);
  window.addEventListener('resize', closeVoiceMenu);

  function populateVoices() {
    const select = $('#set-tts-voice');
    const voices = TTS.getVoices();
    const currentValue = Settings.get().ttsVoice;
    select.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = '系统默认';
    auto.dataset.group = '-1';
    select.appendChild(auto);
    sortGroupedVoices(voices).forEach(voice => {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.name;
      option.dataset.group = String(voiceGroupIndex(voice.id));
      select.appendChild(option);
    });
    select.value = voices.some(v => v.id === currentValue) ? currentValue : '';
  }

  function refreshVoices() {
    TTS.requestVoices();
    populateVoices();
    setTimeout(populateVoices, 350);
  }

  let androidTtsResumeAfterTest = false;

  function androidTtsStatus() {
    if (!window.AndroidTTS || !window.AndroidTTS.status) return null;
    try { return JSON.parse(window.AndroidTTS.status()) || {}; } catch (e) { return null; }
  }

  // 原生 TTS 初始化是异步的：测试按钮要等它就绪，而不是点一次就报“还在初始化”。
  function waitAndroidTts(timeoutMs, done) {
    const started = Date.now();
    const check = () => {
      const st = androidTtsStatus() || {};
      if (st.ready) return done(st, null);
      if (st.state === 'error') return done(st, st.error || '系统语音初始化失败');
      if (Date.now() - started >= timeoutMs) {
        return done(st, '系统语音一直未就绪，请到系统设置检查文字转语音引擎');
      }
      setTimeout(check, 200);
    };
    check();
  }

  // 原生回调：初始化完成/失败时更新音色并给出可操作的提示。
  // 系统语音实际合成不同语速/音调的音频比较后，把不支持的滑块灰掉并写明原因。
  function applyTtsCapabilities(cap) {
    if (!cap || cap.checked === undefined) return;
    const rows = [
      { key: 'rate', el: '#set-rate', row: '#row-set-rate', hint: '#set-rate-cap', label: '语速' },
      { key: 'pitch', el: '#set-pitch', row: '#row-set-pitch', hint: '#set-pitch-cap', label: '音调' }
    ];
    rows.forEach(r => {
      const el = $(r.el), row = $(r.row), hint = $(r.hint);
      const ok = cap[r.key] !== false;
      if (el) el.disabled = !ok;
      if (row) row.classList.toggle('cap-disabled', !ok);
      if (hint) {
        hint.textContent = ok
          ? (cap.method === 'audio-compare' ? '已检测：支持此调节' : '')
          : '当前系统语音引擎不支持' + r.label + '调节，已灰掉';
        hint.classList.toggle('cap-ok', ok && !!hint.textContent);
      }
    });
  }
  const CAP_KEY = 'reader.android.tts.cap';
  function savedCap() {
    try {
      const v = JSON.parse(localStorage.getItem(CAP_KEY) || 'null');
      return v && v.checked ? v : null;
    } catch (e) { return null; }
  }
  window.readerTtsCapabilities = json => {
    let cap = null;
    try { cap = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { return; }
    if (!cap || cap.checked === undefined) return;
    // 检测结果记在本地，下次打开直接用，不再重复合成比较。
    try { localStorage.setItem(CAP_KEY, JSON.stringify(cap)); } catch (e) {}
    applyTtsCapabilities(cap);
    if (pendingCapTest) { pendingCapTest = false; playAndroidTest(cap); }
  };

  window.readerAndroidTtsReady = () => {
    if (window.TTS && TTS.requestVoices) TTS.requestVoices();
    // 不在这里自动检测：只有用户点「测试系统语音」时才做一次客观比较。
  };
  window.readerAndroidTtsError = message => {
    toast(message || '系统语音初始化失败');
  };
  let androidTestQueue = [];
  window.readerAndroidTestDone = () => {
    // 对比测试：第一句用当前设置，第二句故意用快语速/高音调，让用户直接听差异。
    if (androidTestQueue.length) {
      const next = androidTestQueue.shift();
      try {
        window.AndroidTTS.speak(next.text, 'ttstest-' + Date.now(), '', next.rate, next.pitch);
      } catch (e) {
        androidTestQueue = [];
      }
      return;
    }
    if (!androidTtsResumeAfterTest) return;
    androidTtsResumeAfterTest = false;
    setTimeout(() => {
      TTS.resume();
      toast('已继续朗读');
    }, 120);
  };

  let pendingCapTest = false;
  function playAndroidTest(cap) {
    const ttsState = TTS.state ? TTS.state() : {};
    const resumeAfterTest = !!(ttsState.playing && !ttsState.paused);
    // 系统 TTS 同时只能播一路：正在朗读时先暂停，测试音结束后自动续读。
    if (resumeAfterTest) {
      androidTtsResumeAfterTest = true;
      TTS.pause();
    }
    const s = Settings.get();
    androidTestQueue = [];
    // 两项都确认可调时，紧接着播一句夸张参数，用户一听就知道有没有生效。
    if (cap && cap.rate !== false && cap.pitch !== false) {
      androidTestQueue.push({ text: '现在是较快的语速和较高的音调。', rate: 160, pitch: 140 });
    }
    try {
      window.AndroidTTS.speak('系统语音测试，一二三。', 'ttstest-' + Date.now(), '',
        Number(s.rate) || 100, Number(s.pitch) || 100);
      toast(androidTestQueue.length
        ? '先用当前设置播放，再播一句快语速高音调，对比听差异'
        : '正在播放系统语音测试…');
    } catch (e) {
      androidTestQueue = [];
      androidTtsResumeAfterTest = false;
      if (resumeAfterTest) TTS.resume();
      toast('测试失败：' + e.message);
    }
  }

  // 音频播放加速：桌面 AI 面板、手机 AI 面板和正文悬浮窗共用同一个设置，改一边三边同步。
  let releaseBoost = () => {};
  function bindPlaybackRate() {
    const inputs = [$('#playback-rate'), $('#mobile-playback-rate'), $('#float-playback-rate')].filter(Boolean);
    const labels = [$('#playback-rate-val'), $('#mobile-playback-rate-val'), $('#float-playback-rate-val')].filter(Boolean);
    const box = $('#speed-float');
    const btn = $('#btn-speed');
    const fmt = v => {
      const n = Number(v) / 100;
      return (Number.isInteger(n) ? n.toFixed(1) : n.toFixed(2).replace(/0$/, '')) + 'x';
    };
    // 播放加速滑块：中点=1x，左端到 0.5x、右端到 3x，左右各自按对数分布。
    // 滑块位置 0~100 → p∈[-1,1]：p<0 用 2^p（0.5→1），p>0 用 3^p（1→3）。
    // 这样 1x 在正中间，慢速段和快速段的相对变化率对称，两端刚好 0.5x / 3x。
    // 键盘/滚轮仍可到 8x，超出范围时滑块停在端点、只有数字标签继续变大。
    const sliderToRate = pos => {
      const p = Math.max(-1, Math.min(1, (Number(pos) - 50) / 50));
      return Math.round((p < 0 ? Math.pow(2, p) : Math.pow(3, p)) * 100);
    };
    const rateToSlider = v => {
      const r = Math.max(50, Math.min(300, Number(v) || 100)) / 100;
      const p = r < 1 ? Math.log(r) / Math.LN2 : Math.log(r) / Math.log(3);
      return Math.round(50 + 50 * p);
    };
    // Windows 放大镜跟随键盘焦点：点/滚/右键倍速滑块时浏览器会把焦点给 range，
    // 放大镜就跳到播放加速区、挡住正文。这里让三个滑块始终不留焦点：
    // 不进 Tab 序列，且一旦被聚焦就立刻 blur 掉，鼠标停在哪就继续看哪。
    // 不能用「把焦点还给 #content」：#content 是普通 div、不可聚焦，focus() 是
    // 空操作，焦点仍留在滑块上，放大镜就跟着跳——这是之前时好时坏的根因。
    inputs.forEach(el => {
      if (!el) return;
      // 不进 Tab 序列；鼠标点击的焦点由全局 mousedown 事前拦截（见下方焦点治理），
      // 键盘/程序触发的偶发焦点由全局 focusin 兜底 blur。
      el.tabIndex = -1;
    });
    const miniRate = $('#mini-rate');
    const showMiniRate = v => {
      const label = fmt(v).replace('x', '×');
      $('#mini-rate-val').textContent = label;
      miniRate.setAttribute('aria-valuetext', label);
    };
    let previewing = false;
    const render = v => {
      if (!previewing) {
        miniRate.value = rateToSlider(v);
        showMiniRate(v);
      }
      inputs.forEach(el => { if (el) el.value = rateToSlider(v); });
      labels.forEach(el => { el.textContent = fmt(v); });
    };
    // 统一倍速入口：clamp 50~800（0.5x~8x），同步三处 UI / TTS / 设置持久化。
    // 滚轮、键盘（a/s/d/g/r）都走这里可到 8x；手动拖滑块在 input 事件里另限到 3x。
    const setRate = v => {
      releaseBoost();
      const raw = Number(v);
      const n = Math.max(50, Math.min(800, Math.round(Number.isFinite(raw) ? raw : 100)));
      render(n);
      if (window.TTS && TTS.setPlaybackRate) TTS.setPlaybackRate(n);
      else Settings.set('playbackRate', n);
      schedulePushState();
      return n;
    };
    const previewMiniRate = () => {
      releaseBoost();
      previewing = true;
      const rate = sliderToRate(miniRate.value);
      showMiniRate(rate);
      window.TTS?.previewPlaybackRate?.(rate);
    };
    const cancelMiniRate = () => {
      previewing = false;
      window.TTS?.previewPlaybackRate?.(null);
      render(Settings.get().playbackRate || 100);
    };
    miniRate.addEventListener('input', previewMiniRate);
    miniRate.addEventListener('change', () => {
      previewing = false;
      setRate(sliderToRate(miniRate.value));
    });
    // WebView 原生 range 可能把偏纵向的移动交给页面。只接管触屏，
    // 鼠标、键盘和辅助技术继续使用原生 input/change。
    let drag = null;
    const previewTouch = x => {
      const { left, width } = miniRate.getBoundingClientRect();
      if (!width) return;
      miniRate.value = Math.round(100 * (x - left) / width);
      previewMiniRate();
    };
    miniRate.addEventListener('touchstart', e => {
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    miniRate.addEventListener('contextmenu', e => {
      if (drag || e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    miniRate.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'touch' || !e.isPrimary || drag) return;
      e.preventDefault();
      miniRate.setPointerCapture(e.pointerId);
      const touch = drag = { id: e.pointerId, x: e.clientX, y: e.clientY, reset: false };
      previewTouch(e.clientX);
      touch.timer = setTimeout(() => {
        if (drag !== touch) return;
        touch.reset = true;
        previewing = false;
        setRate(100);
        screenToast('已恢复到 1×', 1200);
      }, 430);
    });
    miniRate.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id || drag.reset) return;
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) >= 6) clearTimeout(drag.timer);
      previewTouch(e.clientX);
    });
    const finishTouch = e => {
      if (!drag && e.type === 'pointercancel' && previewing) cancelMiniRate();
      if (!drag || e.pointerId !== drag.id) return;
      const touch = drag;
      drag = null;
      clearTimeout(touch.timer);
      if (touch.reset) return;
      const commit = e.type === 'pointerup';
      if (commit) previewTouch(e.clientX);
      previewing = false;
      if (commit) setRate(sliderToRate(miniRate.value));
      else cancelMiniRate();
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type =>
      miniRate.addEventListener(type, finishTouch));
    // 临时加速只覆盖播放器，不经过保存/同步入口。
    const boost = $('#mini-boost');
    const boostFactor = $('#mini-boost-factor');
    let heldBy = null;
    let swipe = null;
    const locked = Symbol('locked');
    const hint = $('#boost-hint');
    let hintDelay, hintEnd;
    const clearHint = () => {
      clearTimeout(hintDelay);
      clearTimeout(hintEnd);
      if (hint) {
        hint.hidden = true;
        hint.classList.remove('halfway');
      }
    };
    const showBoostLock = active => {
      clearHint();
      boost.classList.toggle('boost-locked', active);
      boost.setAttribute('aria-label', active ? '临时加速已锁定，点按解除' : boost.dataset.holdLabel);
    };
    releaseBoost = () => {
      if (heldBy === null) return;
      heldBy = null;
      swipe = null;
      showBoostLock(false);
      boost.setAttribute('aria-pressed', 'false');
      window.TTS?.previewPlaybackRate?.(null);
      render(Settings.get().playbackRate || 100);
    };
    const holdBoost = owner => {
      if (heldBy !== null || drag || previewing) return;
      heldBy = owner;
      const rate = Math.min(800, (Settings.get().playbackRate || 100) * Number(boostFactor.querySelector('input:checked').value));
      boost.setAttribute('aria-pressed', 'true');
      window.TTS?.previewPlaybackRate?.(rate);
      showMiniRate(rate);
    };
    boost.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      if (heldBy === locked) { releaseBoost(); return; }
      if (heldBy !== null || drag || previewing) return;
      boost.setPointerCapture(e.pointerId);
      holdBoost(e.pointerId);
      if (e.pointerType === 'touch') {
        const view = window.visualViewport;
        const height = view?.height || window.innerHeight;
        const top = view?.offsetTop || 0;
        const rect = boost.getBoundingClientRect();
        // 保留原锁定区，指引独立于命中范围。
        const distance = Math.max(76, Math.min(130, height / 4, e.clientY - top - 88));
        const line = Math.max(top + 88, e.clientY - distance) + 18;
        swipe = { x: rect.left + rect.width / 2, y: e.clientY, line, reached: false };
        if (hint) {
          hint.style.left = swipe.x + 'px';
          hint.style.top = Math.min(rect.top - 12, line - 10) + 'px';
          hintDelay = setTimeout(() => {
            hint.hidden = false;
            hintEnd = setTimeout(clearHint, 630);
          }, 180);
        }
      }
    });
    const checkBoostSwipe = e => {
      if (!swipe || heldBy !== e.pointerId) return;
      const aligned = Math.abs(e.clientX - swipe.x) <= 110;
      const inZone = e.clientY <= swipe.line && aligned;
      const halfway = aligned && swipe.y - e.clientY >= (swipe.y - swipe.line) / 2;
      if (inZone || !aligned || (!halfway && hint?.classList.contains('halfway'))) {
        clearHint();
      } else if (halfway && hint) {
        clearTimeout(hintDelay);
        clearTimeout(hintEnd);
        hint.classList.add('halfway');
        hint.hidden = false;
      }
      if (inZone !== swipe.reached) {
        swipe.reached = inZone;
        boost.classList.toggle('boost-locked', inZone);
        if (inZone && navigator.vibrate) {
          try { navigator.vibrate(15); } catch (_) { /* ignore */ }
        }
      }
    };
    boost.addEventListener('pointermove', checkBoostSwipe);
    boost.addEventListener('pointerup', e => {
      if (heldBy !== e.pointerId) return;
      checkBoostSwipe(e);
      if (!swipe?.reached) { releaseBoost(); return; }
      // 仅在松手且处于锁定区内时真正锁定，松手前滑回可反悔。
      heldBy = locked;
      swipe = null;
      showBoostLock(true);
    });
    ['pointercancel', 'lostpointercapture'].forEach(type =>
      boost.addEventListener(type, e => {
        if (heldBy === e.pointerId) releaseBoost();
      }));
    boost.addEventListener('click', e => {
      if (heldBy === locked && e.detail === 0 && !e.pointerType) releaseBoost();
    });
    boostFactor.addEventListener('change', releaseBoost);
    boost.addEventListener('contextmenu', e => e.preventDefault());
    boost.addEventListener('keydown', e => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      if (e.repeat) return;
      if (heldBy === locked) releaseBoost();
      else holdBoost(e.key);
    });
    boost.addEventListener('keyup', e => {
      if (heldBy === e.key) releaseBoost();
    });
    boost.addEventListener('blur', () => {
      if (heldBy !== locked) releaseBoost();
    });
    const stopMiniGesture = () => {
      releaseBoost();
      if (drag) finishTouch({ type: 'pointercancel', pointerId: drag.id });
      else if (previewing) cancelMiniRate();
    };
    window.addEventListener('blur', () => {
      // 点击 EPUB 正文时焦点进入子文档，阅读器窗口仍处于前台。
      if (heldBy === locked && document.hasFocus() && document.activeElement?.matches('#content iframe')) return;
      stopMiniGesture();
    });
    window.addEventListener('pagehide', stopMiniGesture);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopMiniGesture();
    });
    const miniPanel = $('#mini');
    // 仅在展开转收起时结束当前手势。延迟隐藏展开区不能打断主行的新按压。
    let wasExpanded = miniPanel.classList.contains('expanded');
    const miniObserver = new MutationObserver(() => {
      const expanded = miniPanel.classList.contains('expanded');
      if (miniPanel.hidden || boost.hidden || !miniPanel.classList.contains('mini-visible') ||
          (wasExpanded && !expanded && heldBy !== locked)) stopMiniGesture();
      wasExpanded = expanded;
    });
    for (const node of [miniPanel, boost]) {
      miniObserver.observe(node, { attributeFilter: ['class', 'hidden'] });
    }
    window.readerSetRate = setRate;
    window.readerAdjustRate = delta => setRate((Settings.get().playbackRate || 100) + delta);
    // 手机媒体键「下一首/上一首」调倍速（每次 0.1x）：复用统一入口，
    // 并在屏幕中央短暂显示当前倍速——锁屏/耳机操作时看不到倍速面板，需要即时反馈。
    window.readerAdjustRateFromMedia = delta => {
      const n = setRate((Settings.get().playbackRate || 100) + Number(delta || 0));
      screenToast('倍速 ' + fmt(n));
    };
    // r 键：当前倍速与 1 倍互换，记住最近一次非 1 倍值，再按 r 恢复到那个值。
    let lastNonOne = 200;
    window.readerRateKey = key => {
      const cur = Number(Settings.get().playbackRate) || 100;
      if (key === 'a') setRate(cur - 100);        // 减 1 倍
      else if (key === 's') setRate(cur - 20);    // 减 0.2 倍
      else if (key === 'd') setRate(cur + 20);    // 加 0.2 倍
      else if (key === 'g') setRate(cur + 100);   // 加 1 倍
      else if (key === 'r') {
        if (cur === 100) setRate(lastNonOne || 200);
        else { lastNonOne = cur; setRate(100); }
      }
    };
    // 手机调速窗默认收起，挂在右上角「⏩」下方，不挡正文；
    // 顶部「⏩」和 × 都能随时展开/收起，状态不写 localStorage。
    render(Settings.get().playbackRate || 100);
    inputs.forEach(el => el.addEventListener('input', () => {
      // 滑块按对数映射到 0.5x~3x；键盘 a/s/d/g/r 与滚轮才允许突破到 8x，
      // 突破时滑块停在端点、只有数字变化（rateToSlider 里已 clamp 到 0~100）。
      setRate(sliderToRate(el.value));
    }));
    // 电脑右键、手机双击都让倍速回到 1x（滑块正中间）。
    inputs.forEach(el => {
      el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); setRate(100); });
      el.addEventListener('dblclick', e => { e.preventDefault(); setRate(100); });
    });
    // 播放加速整个框内右键都能回到 1x，不必非得点在细滑块条上。
    [box].concat(Array.prototype.slice.call(document.querySelectorAll('.speed-control')))
      .filter(Boolean).forEach(el => el.addEventListener('contextmenu', e => {
        e.preventDefault(); setRate(100);
      }));
    // 「播放加速」那一栏内滚轮上下滚即可加速/减速：上滚加速、下滚减速，每格 0.1x。
    // 防误触：悬浮调速窗直接生效；页面里的 .speed-control 仅在页面滚动后 350ms 冷却期内
    // 放行给页面继续滚动，停下来即自动解锁，不长期锁定（避免已经在栏上却突然调不了）。
    const wheelTargets = [box].concat(Array.prototype.slice.call(document.querySelectorAll('.speed-control'))).filter(Boolean);
    let lastPageScrollAt = 0;
    document.addEventListener('scroll', () => {
      lastPageScrollAt = Date.now();
    }, { capture: true, passive: true });
    wheelTargets.forEach(el => {
      const isFloat = el === box;
      el.addEventListener('wheel', e => {
        if (e.ctrlKey) return;
        if (!isFloat && (Date.now() - lastPageScrollAt) < 350) return;
        e.preventDefault();
        window.readerAdjustRate(e.deltaY < 0 ? 10 : -10);
        // 滚轮调倍速别把焦点留在倍速控件上：桌面上放大镜会跟着跳到倍速区、
        // 手机返回后按钮/滑块被画出焦点框。输入框不受影响。
        if (window.readerClearStrayFocus) window.readerClearStrayFocus();
      }, { passive: false });
    });
    if (btn && box) btn.onclick = () => {
      const sheet = $('#more-sheet');
      if (sheet) sheet.classList.add('hidden');
      // 从朗读/书架等面板点倍速时先回到正文，否则悬浮窗被面板盖住看不到。
      if (document.body.dataset.mobileView !== 'reader') mobileShow('reader');
      box.classList.toggle('hidden');
      btn.setAttribute('aria-pressed', box.classList.contains('hidden') ? 'false' : 'true');
    };
    const miniPlay = $('#speed-float-play');
    if (miniPlay) miniPlay.onclick = () => { toggleTtsPlayPause(); };
    const close = $('#speed-float-close');
    if (close && box) close.onclick = () => {
      box.classList.add('hidden');
      if (btn) btn.setAttribute('aria-pressed', 'false');
    };

    // 倍速控制台可拖动：按住浮窗任意非功能区域都能拖到屏幕任意位置，位置记到本地，下次打开还原。
    // 播放/关闭按钮和倍速滑块是交互控件，按下它们时不启动拖动，避免误操作；其余
    // （标题、数值、留白、边框）都能拖。
    const POS_KEY = 'reader.speedFloatPos';
    const clampPos = (x, y) => {
      const w = box.offsetWidth || 230, h = box.offsetHeight || 90;
      return {
        x: Math.max(0, Math.min(x, Math.max(0, window.innerWidth - w - 4))),
        y: Math.max(0, Math.min(y, Math.max(0, window.innerHeight - h - 4)))
      };
    };
    const applyPos = p => {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
      const q = clampPos(p.x, p.y);
      box.style.left = q.x + 'px';
      box.style.top = q.y + 'px';
      box.style.right = 'auto';
    };
    // 启动时还原上次位置（隐藏时也能设内联样式，显示后立即生效）
    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (saved) applyPos(saved);
    } catch (e) { /* ignore */ }

    if (box) {
      let dragging = false, dx = 0, dy = 0, pid = null;
      box.addEventListener('pointerdown', e => {
        if (e.button !== undefined && e.button !== 0) return;
        // 交互控件（播放/关闭按钮、倍速滑块）保持原功能，不当把手。
        // 注意用 closest 覆盖按钮/滑块内部的子元素（如图标、滑块轨道）。
        if (e.target && e.target.closest && e.target.closest('button, input, select, textarea, a')) return;
        const r = box.getBoundingClientRect();
        dragging = true;
        pid = e.pointerId;
        dx = e.clientX - r.left;
        dy = e.clientY - r.top;
        box.classList.add('dragging');
        try { box.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        e.preventDefault();
      });
      box.addEventListener('pointermove', e => {
        if (!dragging) return;
        applyPos({ x: e.clientX - dx, y: e.clientY - dy });
      });
      const endDrag = e => {
        if (!dragging) return;
        dragging = false;
        box.classList.remove('dragging');
        try { if (pid != null) box.releasePointerCapture(pid); } catch (err) { /* ignore */ }
        pid = null;
        try { localStorage.setItem(POS_KEY, JSON.stringify({ x: box.offsetLeft, y: box.offsetTop })); }
        catch (err) { /* ignore */ }
      };
      box.addEventListener('pointerup', endDrag);
      box.addEventListener('pointercancel', endDrag);
    }
    // 窗口尺寸变化后把控制台拉回可见范围（例如转横屏）
    window.addEventListener('resize', () => {
      if (!box.classList.contains('hidden')) applyPos({ x: box.offsetLeft, y: box.offsetTop });
    });

    window.addEventListener('reader-settings-applied', () => {
      render(Settings.get().playbackRate || 100);
      // 远端同步/重置后，取色器显示值跟最新设置走（定义与否由 window 钩子兜底）。
      try { if (window.readerSyncMarkInputs) window.readerSyncMarkInputs(); } catch (e) { /* ignore */ }
      try { applyThemeToContent(); } catch (e) { /* ignore */ }
    });
  }

  function bindSettings() {
    const settings = Settings.get();
    const bindings = [
      ['theme', '#set-theme'], ['font', '#set-font'], ['mode', '#set-mode'],
      ['txtEncoding', '#set-txt-encoding'],
      ['ttsEngine', '#set-tts-engine'], ['ttsVoice', '#set-tts-voice'],
      ['localAiUrl', '#set-local-ai-url'],
      ['aiUrl', '#set-ai-url'], ['aiKey', '#set-ai-key']
    ];
    // 标记色：留空=跟随当前主题配套色，取色器选色即单独覆盖；切主题回到该主题配套色。
    // 「自定义」按钮把当前显示的配色（跟随主题时就是主题色）固化为自定义起点，之后可各自再改。
    const readColorEl = $('#set-read-mark-color');
    const activeColorEl = $('#set-active-mark-color');
    const pbColorEl = $('#set-pb-mark-color');
    const customBtn = $('#btn-mark-color-custom');
    const readAlphaEl = $('#set-read-alpha');
    const readAlphaVal = $('#set-read-alpha-val');
    // 从当前 CSS 变量取配套色，让取色器在「跟随主题」时显示真实的主题色。
    const markRgb = (cssVar, fallback) => {
      const c = getComputedStyle(document.body).getPropertyValue(cssVar).trim();
      const m = c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? '#' + [m[1],m[2],m[3]].map(x => (+x).toString(16).padStart(2,'0')).join('') : fallback;
    };
    // 从 --read-mark 读取当前透明度（0~1），用于「自定义」沿用当前浓度及滑块回显。
    const markAlpha = () => {
      const c = getComputedStyle(document.body).getPropertyValue('--read-mark').trim();
      const m = c.match(/rgba?\(\d+,\s*\d+,\s*\d+,\s*([\d.]+)/);
      return m ? Number(m[1]) : 0.3;
    };
    const syncMarkInputs = () => {
      const s = Settings.get();
      if (readColorEl) readColorEl.value = s.readMarkColor || markRgb('--read-mark', '#ffd53b');
      if (activeColorEl) activeColorEl.value = s.activeMarkColor || markRgb('--active-mark', '#5a96ff');
      if (pbColorEl) pbColorEl.value = s.pbMarkColor || markRgb('--pb-mark', '#34c794');
      const a = s.readMarkAlpha;
      const pct = Math.round((a == null ? markAlpha() : Number(a)) * 100);
      if (readAlphaEl) readAlphaEl.value = String(pct);
      if (readAlphaVal) readAlphaVal.textContent = pct + '%';
      const customized = !!(s.readMarkColor || s.activeMarkColor || s.pbMarkColor || a != null);
      if (customBtn) customBtn.classList.toggle('is-active', customized);
      const ms = s.markStyle || 'classic';
      $$('#mark-preset-grid .mark-preset-btn').forEach(btn => {
        const on = btn.dataset.markStyle === ms;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    };
    const applyMark = (key, val) => {
      Settings.set(key, val);
      Settings.apply();          // TXT/MOBI 主文档变量
      applyThemeToContent();     // EPUB iframe 重新注入
      schedulePushState();       // 双端同步
    };
    // 「自定义」：沿用当前显示的三种颜色（含透明度）固化为自定义值，之后可各自修改。
    const useCustomMarks = () => {
      Settings.set('readMarkColor', markRgb('--read-mark', '#ffd53b'));
      Settings.set('activeMarkColor', markRgb('--active-mark', '#5a96ff'));
      Settings.set('pbMarkColor', markRgb('--pb-mark', '#34c794'));
      Settings.set('readMarkAlpha', Number(markAlpha().toFixed(2)));
      Settings.apply();
      applyThemeToContent();
      schedulePushState();
      syncMarkInputs();
      toast('已沿用当前配色，可各自修改三种颜色');
    };
    if (customBtn) customBtn.addEventListener('click', useCustomMarks);
    if (readColorEl) readColorEl.addEventListener('input', () => applyMark('readMarkColor', readColorEl.value));
    if (activeColorEl) activeColorEl.addEventListener('input', () => applyMark('activeMarkColor', activeColorEl.value));
    if (pbColorEl) pbColorEl.addEventListener('input', () => applyMark('pbMarkColor', pbColorEl.value));
    if (readAlphaEl) readAlphaEl.addEventListener('input', () => {
      applyMark('readMarkAlpha', Number(readAlphaEl.value) / 100);
      syncMarkInputs();
    });
    $$('#mark-preset-grid .mark-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        applyMark('markStyle', btn.dataset.markStyle || 'classic');
        syncMarkInputs();
      });
    });
    syncMarkInputs();
    window.readerSyncMarkInputs = syncMarkInputs;
    const autoSyncEl = $('#set-auto-sync');
    if (autoSyncEl) {
      autoSyncEl.checked = Settings.get().autoSync !== false;
      autoSyncEl.addEventListener('change', () => {
        Settings.set('autoSync', autoSyncEl.checked);
        schedulePushState();
        if (autoSyncEl.checked) backgroundSync();
      });
    }
    const autoDlEl = $('#set-auto-download');
    if (autoDlEl && window.Prebuilt && Prebuilt.autoEnabled) {
      autoDlEl.checked = Prebuilt.autoEnabled();
      autoDlEl.addEventListener('change', () => {
        Prebuilt.setAutoEnabled(autoDlEl.checked);
        if (autoDlEl.checked && window.Prebuilt.autoDownload) Prebuilt.autoDownload(40, 2, autoDlNotice).catch(() => {});
      });
    }
    // 手机端「不熄屏」：只在本机保存，勾选后立刻交给原生设置窗口标志；启动时套用一次。
    const keepAwakeEl = $('#set-keep-awake');
    function applyKeepAwake(on) {
      try { if (window.ReaderScreen && ReaderScreen.setKeepAwake) ReaderScreen.setKeepAwake(!!on); } catch (e) { /* ignore */ }
    }
    if (keepAwakeEl) {
      keepAwakeEl.checked = settings.keepAwake === true;
      keepAwakeEl.addEventListener('change', () => {
        Settings.set('keepAwake', keepAwakeEl.checked);
        applyKeepAwake(keepAwakeEl.checked);
        toast(keepAwakeEl.checked ? '已开启：屏幕保持常亮' : '已关闭：屏幕按系统设置自动熄灭');
      });
      window.addEventListener('reader-settings-applied', () => {
        keepAwakeEl.checked = Settings.get().keepAwake === true;
        applyKeepAwake(keepAwakeEl.checked);
      });
    }
    applyKeepAwake(settings.keepAwake === true);

    // 语音面板里的「仅朗读本页」勾选框：手机与电脑都显示，朗读中切换也即时生效。
    const onlyChapterEl = $('#set-only-chapter');
    if (onlyChapterEl) {
      onlyChapterEl.checked = settings.onlyCurrentChapter === true;
      onlyChapterEl.addEventListener('change', () => {
        Settings.set('onlyCurrentChapter', onlyChapterEl.checked);
        schedulePushState();
        // 朗读中当场按当前屏幕重算停止位置；未朗读时重建队列，连下一章都不预取。
        if (onlyChapterEl.checked) applyTtsPageScope().catch(() => {});
        else if (TTS.setScopeEnd) TTS.setScopeEnd(-1);
        if (adapter && !(TTS.state && TTS.state().playing)) refreshTtsUnits();
        toast(onlyChapterEl.checked ? '已开启：读完本页自动停止' : '已关闭：读完自动继续');
      });
      window.addEventListener('reader-settings-applied', () => {
        onlyChapterEl.checked = Settings.get().onlyCurrentChapter === true;
      });
    }
    // 已有预合成也用新音色朗读：勾选后先继续播已有语音，后台用当前音色从窗口末尾慢慢替换。
    const freshVoiceEl = $('#set-force-fresh-voice');
    if (freshVoiceEl) {
      freshVoiceEl.checked = settings.forceFreshVoice === true;
      freshVoiceEl.addEventListener('change', () => {
        Settings.set('forceFreshVoice', freshVoiceEl.checked);
        schedulePushState();
        if (window.TTS && TTS.forceFreshVoiceChanged) TTS.forceFreshVoiceChanged();
        else if (window.TTS && TTS.clearAudioCache) TTS.clearAudioCache();
        toast(freshVoiceEl.checked
          ? '已开启：已有语音照常播放，后台用当前音色从后往前平滑替换'
          : '已关闭：有离线语音的句子优先播放离线语音');
      });
      window.addEventListener('reader-settings-applied', () => {
        freshVoiceEl.checked = Settings.get().forceFreshVoice === true;
      });
    }
    // 空闲自动释放显存（仅 Windows）：勾选即实时推给 8766，服务端同时写配置文件，
    // 下次启动仍按这次的选择执行。手机端不显示这个开关（面板 win-only）。
    const autoVramEl = $('#set-auto-release-vram');
    if (autoVramEl) {
      autoVramEl.checked = settings.autoReleaseGpt !== false;
      const policyBase = (settings.localAiUrl || 'http://127.0.0.1:8766').replace(/\/+$/, '');
      // 服务端配置文件是权威：打开设置时读回当前策略，避免显示和实际行为打架。
      fetch(policyBase + '/gpt/policy', { method: 'GET' })
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(d => {
          if (d && typeof d.autoRelease === 'boolean') {
            autoVramEl.checked = d.autoRelease;
            Settings.set('autoReleaseGpt', d.autoRelease);
          }
        }).catch(() => { /* 服务未启动时保留本机设置 */ });
      autoVramEl.addEventListener('change', () => {
        Settings.set('autoReleaseGpt', autoVramEl.checked);
        fetch(policyBase + '/gpt/policy', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoRelease: autoVramEl.checked })
        }).then(r => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          toast(autoVramEl.checked ? '已开启：空闲 10 分钟自动释放显存' : '已关闭：音色常驻，随时可继续合成');
        }).catch(() => {
          toast('已记下设置，语音服务恢复后自动生效');
        });
      });
    }
    // 正文繁体转简体：双端通用，改完重新打开书籍生效。
    const simplifiedEl = $('#set-simplified');
    if (simplifiedEl) {
      simplifiedEl.checked = settings.simplifiedChinese === true;
      simplifiedEl.addEventListener('change', () => {
        Settings.set('simplifiedChinese', simplifiedEl.checked);
        schedulePushState();
        toast(simplifiedEl.checked ? '已开启：正文将显示为简体，重新打开当前书籍生效' : '已关闭：重新打开当前书籍恢复原文');
      });
      window.addEventListener('reader-settings-applied', () => {
        simplifiedEl.checked = Settings.get().simplifiedChinese === true;
      });
    }
    // 优先用本地记住的检测结果；没有再用原生本次会话的状态。
    const stCap = androidTtsStatus() || {};
    const capStatus = savedCap() || (stCap.capChecked
      ? { checked: true, rate: stCap.rate, pitch: stCap.pitch, method: stCap.capMethod }
      : null);
    if (capStatus) applyTtsCapabilities(capStatus);
    bindings.forEach(([key, selector]) => {
      const el = $(selector);
      el.value = settings[key] || '';
      el.addEventListener('change', async () => {
        if (LOOK_KEYS.indexOf(key) >= 0) {
          Settings.set(key, el.value);
          recordLookChange(key, el.value);
        } else {
          Settings.set(key, el.value);
        }
        schedulePushState();
        if (key === 'mode' && adapter) {
          // 切换按页/滚动时保留当前位置：记下当前可见的句子，切完再定位回这句。
          let keepIndex = null;
          try {
            const visible = String(await adapter.getVisibleText() || '').trim();
            if (visible && currentUnits && currentUnits.length) {
              const hit = currentUnits.findIndex(u => visible.indexOf(String(u.text || '').trim()) >= 0);
              if (hit >= 0) keepIndex = hit;
            }
          } catch (e) { /* ignore */ }
          const keepChapter = adapter.chapterIndex;
          await adapter.setMode(el.value);
          // 新模式有自己的一套字号行距，重新套用本书在该模式下的设置
          applyBookLook();
          adapter.applyLayout && adapter.applyLayout();
          await adapter.goToChapter(keepChapter);
          if (keepIndex != null && adapter.highlight) {
            try { await adapter.highlight(keepIndex, true); } catch (e) { /* ignore */ }
          }
          await refreshTtsUnits();
          updateLocation();
          renderToc();
        }
        if (key === 'ttsEngine') {
          refreshVoices();
          if (el.value === 'local-ai' && window.chrome && window.chrome.webview) {
            fetch('http://127.0.0.1:8766/health').then(r => r.json()).then(d => {
              if (d.voiceAvailable === false && el.value === 'local-ai') $('#btn-model-manager').click();
            }).catch(() => { if (el.value === 'local-ai') $('#btn-model-manager').click(); });
          }
        }
        if (key === 'ttsVoice') {
          // 每种音色记住自己的朗读语速：切回来就恢复上次设过的值。
          const remembered = Settings.getVoiceRate(el.value);
          if (remembered != null) {
            Settings.set('rate', remembered);
            const rateEl = $('#set-rate');
            if (rateEl) { rateEl.value = remembered; const lab = $('#set-rate-val'); if (lab) lab.textContent = String(remembered); }
            schedulePushState();
          }
          TTS.voiceChanged();
        }
        if (key === 'localAiUrl') {
          TTS.checkLocalAi().then(ok => {
            toast(ok ? 'AI 自然语音已连接' : '未连接到本地 AI 语音服务');
            refreshVoices();
          });
        }
        if (key === 'theme') {
          // 标记色是独立的一套：用户没自定义时取色器显示当前主题配套色，一旦自定义过就固定保留，
          // 切主题不再清掉覆盖色（否则自定义色换过去又换回来）。这里只重注入 iframe 样式并回显控件。
          Settings.apply();
          applyThemeToContent();
          syncMarkInputs();
          schedulePushState();
        }
        if (key === 'font') recordLookChange('font', el.value);
        if (key === 'txtEncoding') {
          toast(el.value ? '已设为「' + el.options[el.selectedIndex].text + '」，重新打开该 TXT 生效' : '已恢复自动识别，重新打开该 TXT 生效');
        }
      });
    });

    // 手机上朗读恒走安卓原生 TTS：把引擎选项收敛成一项，避免选了却没变化的困惑。
    if (isMobileUi()) {
      const engineSel = $('#set-tts-engine');
      if (engineSel) {
        engineSel.innerHTML = '<option value="android">系统语音（安卓自带，推荐）</option>';
        engineSel.value = 'android';
      }
    }
    // 当前句之后设为未读：优先用鼠标框选的句子（不必先朗读），
    // 没有选区才退回朗读句/正文高亮句/上次朗读记录。
    const unreadBtn = $('#btn-unread-after');
    if (unreadBtn) {
      // 点按钮时别让浏览器把正文里框选的文字清掉，否则读不到选区锚点。
      unreadBtn.addEventListener('mousedown', e => e.preventDefault());
      unreadBtn.onclick = () => {
        if (!currentBook) { toastQuiet('请先打开一本书'); return; }
        if (!window.ReadMarks || !ReadMarks.clearAfter) { toastQuiet('当前版本不支持该操作'); return; }
        let chapter = -1, index = -1, from = '朗读';
        // 1) 鼠标选区（页内 data-tts 序号，EPUB 需换算成整章序号）
        let sel = null;
        try { sel = adapter && adapter.findSelectionIndex && adapter.findSelectionIndex(); } catch (e) { /* ignore */ }
        // 切面板/触摸会把真实选区清掉，此时用框选时缓存的锚点（1 分钟内、同一章）。
        let anchor = null;
        if (!(sel && sel.index >= 0)) {
          const a = window.readerSelectionAnchor;
          if (a && a.index >= 0 && adapter && a.chapter === adapter.chapterIndex && Date.now() - a.time < 60000) {
            anchor = a;
          }
        }
        if ((sel && sel.index >= 0) || anchor) {
          const use = (sel && sel.index >= 0) ? sel : anchor;
          chapter = adapter.chapterIndex;
          index = adapter.globalUnitIndex ? adapter.globalUnitIndex(use.index, use.text) : use.index;
          from = '选中位置';
        } else {
          const st = (window.TTS && TTS.state) ? TTS.state() : null;
          if (st && st.playing && ttsCurChapter >= 0 && ttsCurLocal >= 0) {
            chapter = ttsCurChapter; index = ttsCurLocal; from = '朗读';
          } else {
            const roots = [document];
            if (adapter && adapter.contentDocument) {
              try { const d = adapter.contentDocument(); if (d) roots.push(d); } catch (e) { /* ignore */ }
            }
            for (const root of roots) {
              const active = root.querySelector && root.querySelector('.tts-unit.active[data-tts]');
              if (active) { index = Number(active.getAttribute('data-tts')); break; }
            }
            if (index >= 0 && adapter) {
              chapter = adapter.chapterIndex; from = '高亮句';
            } else {
              const last = ReadMarks.getLast(currentBook.id);
              if (last && Number.isFinite(last.chapter) && Number.isFinite(last.index)) {
                chapter = last.chapter; index = last.index; from = '上次朗读句';
              } else if (adapter) {
                chapter = adapter.chapterIndex; index = 0; from = '本章开头';
              }
            }
          }
        }
        if (chapter < 0 || index < 0) { toastQuiet('先框选一句文字或开始朗读，再点这个按钮'); return; }
        // 清「这句之后」：锚点本身仍保留已读，从下一句起全部未读。
        const cleared = ReadMarks.clearAfter(currentBook.id, chapter, index + 1);
        // 清正文里的框选，免得黄标清了选区还留着。
        try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch (e) { /* ignore */ }
        if (adapter && adapter.refreshReadMarks) {
          try { adapter.refreshReadMarks(); } catch (e) { /* ignore */ }
        }
        // 已读标记只在全量档同步，改完立刻推一次全量，手机/电脑同步生效。
        if (window.Sync) Sync.pushState().catch(() => {});
        markUserAction();
        toastQuiet('已从' + from + '之后设为未读（' + cleared + ' 句），两部设备同步生效');
      };
    }
    const testTtsBtn = $('#btn-test-android-tts');
    if (testTtsBtn) testTtsBtn.onclick = () => {
      if (!window.AndroidTTS || !window.AndroidTTS.status) { toast('当前不是安卓 App 环境'); return; }
      const st0 = androidTtsStatus() || {};
      if (st0.state === 'error') {
        toast('正在重新初始化系统语音…');
        if (window.AndroidTTS.retryInit) window.AndroidTTS.retryInit();
      } else if (!st0.ready) {
        toast('正在等待系统语音就绪…');
      }
      waitAndroidTts(8000, (st, error) => {
        if (error) { toast(error); return; }
        if (!st.chinese) { toast('手机缺中文语音包：设置 → 语言和输入 → 文字转语音 里安装中文数据'); return; }
        const cap = savedCap() || (st.capChecked
          ? { checked: true, rate: st.rate, pitch: st.pitch, method: st.capMethod }
          : null);
        if (cap) {
          applyTtsCapabilities(cap);
          playAndroidTest(cap);
          return;
        }
        // 没记住结果：点测试时才做一次客观检测，完成后自动继续播放测试音。
        pendingCapTest = true;
        toast('正在检测系统语音是否支持语速/音调…');
        try {
          window.AndroidTTS.checkCapabilities();
        } catch (e) {
          pendingCapTest = false;
          playAndroidTest(null);
        }
        setTimeout(() => {
          if (!pendingCapTest) return;
          pendingCapTest = false;
          playAndroidTest({ checked: true, rate: true, pitch: true, method: 'timeout' });
        }, 8000);
      });
    };

    const ranges = [
      ['size', '#set-size', '#set-size-val'],
      ['line', '#set-line', '#set-line-val'],
      ['para', '#set-para', '#set-para-val'],
      ['margin', '#set-margin', '#set-margin-val'],
      ['rate', '#set-rate', '#set-rate-val'],
      ['pitch', '#set-pitch', '#set-pitch-val']
    ];
    ranges.forEach(([key, selector, labelSelector]) => {
      const el = $(selector);
      el.value = settings[key];
      const updateLabel = () => { $(labelSelector).textContent = el.value; };
      updateLabel();
      el.addEventListener('input', () => {
        updateLabel();
        if (key === 'line' && Settings.get().autoLine) {
          Settings.set('lineMultiplier', Number(el.value));
          recordLookChange('lineMultiplier', Settings.lineRatio());
          refreshLineControl();
        } else {
          Settings.set(key, Number(el.value));
          recordLookChange(key, Number(el.value));
        }
        if (key === 'rate') Settings.setVoiceRate(Settings.get().ttsVoice, Number(el.value));
        schedulePushState();
        // 拖动中只更新数值与 CSS 变量（TXT 能实时看到），不销毁重建 EPUB iframe。
        // 对行距/段间距只做原地样式刷新（applyTheme），边拖就能实时看到变化且绝不闪屏；
        // EPUB 几何重排统一放到下面 change（松手）时一次性完成。
        if ((key === 'line' || key === 'para') && adapter && adapter.applyTheme) {
          try { adapter.applyTheme(); } catch (e) { /* ignore */ }
        }
      });
      // 拖动松手后再强制重排一次：字号/行距/边距变化必须让 EPUB 按新几何重新分页，
      // 否则部分书的 computed line-height 恰好不变，rendition 不重建导致文字裁切/溢出。
      // 放在 change（松手）而不是 input（拖动中），避免拖动过程反复重建卡顿。
      if (['size', 'line', 'para', 'margin'].includes(key)) {
        el.addEventListener('change', () => {
          if (!adapter || !adapter.applyLayout) return;
          const snap = captureScrollPos();
          // 把锁定的锚点直接传给重建，避免 applyLayout 内部在重排未稳时重抓，
          // 留下固定偏差；重建后 restoreScrollPos 再兜一层持续校正。
          Promise.resolve(adapter.applyLayout(true, snap && snap.anchor)).then(() => restoreScrollPos(snap)).catch(() => {});
          // 松手后解锁锚点：下一次新的调节要重新抓当前位置。
          // 必须等 change 的强制重建 + 锚点恢复循环跑完（约 1.2s）再清；
          // 清早了会在重排未稳时重抓，留下固定偏差。
          setTimeout(releaseLookAnchor, 1200);
        });
      }
    });

    refreshLineControl();
    window.addEventListener('reader-settings-applied', refreshLineControl);
    // 用户切换开关时，同时更新新书默认值。打开旧书不会覆盖全局偏好。
    const autoLineEl = $('#set-auto-line');
    if (autoLineEl) {
      autoLineEl.checked = !!Settings.get().autoLine;
      autoLineEl.addEventListener('change', () => {
        const on = !!autoLineEl.checked;
        Settings.set('autoLineDefault', on);
        Settings.set('autoLine', on);
        recordLookChange('autoLine', on);
        refreshLineControl();
        if (adapter && adapter.applyLayout) {
          const snap = captureScrollPos();
          Promise.resolve(adapter.applyLayout(true, snap && snap.anchor)).then(() => restoreScrollPos(snap)).catch(() => {});
          setTimeout(releaseLookAnchor, 1200);
        }
        schedulePushState();
        try { window.dispatchEvent(new CustomEvent('reader-settings-applied')); } catch (e) { /* ignore */ }
      });
    }

    bindPlaybackRate();

    $('#btn-reset-settings').onclick = () => {
      // 同时清掉当前书、当前模式的独立外观设置，否则下次开书又变回去
      if (currentBook && window.BookSettings) BookSettings.clear(currentBook.id, Settings.get().mode);
      const fresh = Settings.reset();
      Object.keys(fresh).forEach(key => {
        const el = $('#set-' + key.replace(/[A-Z]/g, m => '-' + m.toLowerCase()));
        if (el) el.value = fresh[key];
      });
      $$('#settings .val').forEach(el => { el.textContent = ''; });
      const autoSyncEl = $('#set-auto-sync'); if (autoSyncEl) autoSyncEl.checked = fresh.autoSync !== false;
      const onlyChapterEl = $('#set-only-chapter'); if (onlyChapterEl) onlyChapterEl.checked = fresh.onlyCurrentChapter === true;
      if (adapter) { adapter.setMode(fresh.mode); adapter.applyLayout && adapter.applyLayout(); }
      if (window.TTS && TTS.setPlaybackRate) TTS.setPlaybackRate(fresh.playbackRate || 100);
      try { syncMarkInputs(); } catch (e) { /* ignore */ }
      try { window.dispatchEvent(new CustomEvent('reader-settings-applied')); } catch (e) { /* ignore */ }
      refreshVoices();
      schedulePushState();
      toast('已恢复默认设置');
    };
  }

  function bindSync() {
    // 显示归一化后的地址：旧设置里的局域网 8765 会自动显示为 8766。
    $('#sync-address').value = Sync.base() || Settings.get().syncAddress || '';
    $('#sync-address').addEventListener('change', event => {
      Settings.set('syncAddress', event.target.value.trim());
    });

    // 手机端手动同步：只推拉状态，不传书/音频文件（文件传输有独立的「下载桌面书籍」）。
    const syncNowBtn = $('#btn-sync-now');
    if (syncNowBtn) syncNowBtn.onclick = () => manualSync();

    // 手机端只需填一次电脑 IP：朗读(8766)与同步(经 8766 代理)同时生效
    const hostInput = $('#set-pc-host');
    const normalizeHost = value => {
      let v = String(value || '').trim();
      if (!v) return '';
      if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
      try { return new URL(v).hostname; }
      catch (e) { return v.replace(/^https?:\/\//i, '').split(/[:/]/)[0]; }
    };
    const applyHost = async host => {
      const base = 'http://' + host + ':8766';
      // 带超时的探测：连不上时 8 秒内必定给出结果，不会一直挂着没反应。
      let response;
      try {
        response = await fetchWithTimeout(base + '/pc-info', 8000, { cache: 'no-store' });
      } catch (e) { throw new Error((e && e.message) || String(e)); }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      await response.json();
      Settings.set('pcHost', host);
      Settings.set('localAiUrl', base);
      Settings.set('syncAddress', base);
      if (hostInput) hostInput.value = host;
      $('#sync-address').value = base;
      const aiInput = $('#set-local-ai-url');
      if (aiInput) aiInput.value = base;
      $('#sync-status').textContent = '已连接';
      if (window.readerVoicesUpdated) window.readerVoicesUpdated();
      if (TTS.checkLocalAi) TTS.checkLocalAi();
      autoSync();
    };
    if (hostInput) {
      hostInput.value = Settings.get().pcHost || (Settings.isMobile() ? Settings.defaultHost() : '');
      hostInput.addEventListener('change', () => {
        const host = normalizeHost(hostInput.value);
        Settings.set('pcHost', host);
        if (host) {
          applyHost(host).then(() => toast('电脑地址已应用')).catch(() => toast('连接失败，请点「测试并应用」重试'));
        }
      });
    }
    const hostTestBtn = $('#btn-pc-host-test');
    if (hostTestBtn) hostTestBtn.onclick = async () => {
      const host = normalizeHost(hostInput ? hostInput.value : '');
      if (!host) { toast('请填写电脑 IP，例如 192.168.1.10'); return; }
      const oldLabel = hostTestBtn.textContent;
      hostTestBtn.disabled = true;
      hostTestBtn.textContent = '连接中…';
      try {
        await applyHost(host);
        toast('已连接电脑，朗读与同步已设置');
        refreshRemoteList();
      } catch (e) {
        toast('连接失败：' + ((e && e.message) || e) + '（确认电脑阅读器已运行、同一 Wi-Fi、防火墙放行 8766）');
      } finally {
        hostTestBtn.disabled = false;
        hostTestBtn.textContent = oldLabel;
      }
    };
    const infoBtn = $('#btn-sync-info');
    if (infoBtn) infoBtn.onclick = async () => {
      try {
        const current = await Sync.info();
        const address = (current.addresses || [])[0];
        if (!address) { toast('未获取到局域网地址'); return; }
        // 这个地址是给手机填的，一律用 8766 代理口；电脑本机同步走同源，不用填。
        const url = 'http://' + address + ':8766';
        const input = $('#sync-address');
        if (input) input.value = url;
        toast('把 ' + url + ' 填到手机的「电脑地址」即可');
      } catch (e) {
        toast('请先确保电脑端正在运行');
      }
    };
    const copyBtn = $('#btn-sync-copy');
    if (copyBtn) copyBtn.onclick = async () => {
      const input = $('#sync-address');
      const url = input && input.value.trim();
      if (!url) { toast('请先点「获取地址」'); return; }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(url);
        } else {
          const ta = document.createElement('textarea');
          ta.value = url;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        toast('已复制 ' + url);
      } catch (e) { toast('复制失败，请手动选中输入框里的地址'); }
    };
    const pullBooksBtn = $('#btn-sync-pull-books');
    if (pullBooksBtn) pullBooksBtn.onclick = async () => {
      const btn = pullBooksBtn;
      if (btn) { btn.disabled = true; btn.textContent = '正在下载…'; }
      toast('正在从电脑下载书籍到本机…');
      try {
        recordNow('sync', '同步下载书籍时');
        await Sync.migrateLegacyIds();
        const result = await Sync.syncBooksFromServer();
        const count = Number(result && result.count) || 0;
        const errors = (result && result.errors) || [];
        const search = $('#book-search');
        if (search) search.value = '';
        await autoSync();
        await renderLibrary();
        // 手机端留在同步面板，方便继续下载/打开；电脑端仍切到书架。
        if (!isMobileUi()) showPanel('library');
        const total = (await BookStore.listBooks()).length;
        if (errors.length) {
          toast('下载 ' + count + ' 本，失败 ' + errors.length + ' 本：' + errors.slice(0, 3).join('；') + '（书架现有 ' + total + ' 本）');
        } else {
          toast(count ? ('已下载 ' + count + ' 本书，已放入书架（现有 ' + total + ' 本）') : '书架已是最新，没有新书');
        }
        refreshRemoteList();
      } catch (e) {
        toast('下载失败：' + e.message);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '下载桌面书籍'; }
      }
    };
  }

  // ---- 预合成章节范围选择：点选 / 鼠标拖动连选 / 全选 ----
  // 音色简称：固定几个常用音色用 2~3 字，其它音色按显示名/ID 取前 3 字。
  const VOICE_SHORT = {
    gpt_dafeiyu: '大肥鱼', gpt_cn_manbo: '曼波', gpt_bili_yunxi: '云希',
    gpt_wushi: '巫师', gpt_qihai: '七海', gpt_xingtong: '星瞳', gpt_shijuju: '诗歌剧', gpt_xiangzi: '祥子', gpt_uhika: '初华', manbo: '曼波',
    gpt_ano_v2pp: '爱音', gpt_kuro_xiangzi: '黑祥', gpt_mortis: '墨提斯', gpt_mutsumi: '若叶睦',
    gpt_nina: '仁菜', gpt_nyamu_angry: '喵梦', gpt_nyamu_cute: '乖猫', gpt_ran: '乐奈',
    // gpt_486 不能让默认逻辑取 id 尾数，否则预合成章节列表里显示成「486 12」看不清
    gpt_486: '安和昴',
    gpt_soyo: '素世', gpt_soyo_clip: '素世夹', gpt_tomori_v2pp: '高松灯', gpt_umiri: '海铃',
    default: '默认', system: '系统', local: '本地', android: '安卓'
  };
  function voiceShort(id, name) {
    const key = String(id || '');
    if (VOICE_SHORT[key]) return VOICE_SHORT[key];
    // 没映射过的新音色别把 gpt_xxx 截成「gpt」，优先用显示名，其次去掉 gpt_ 前缀。
    let label = String(name || '');
    if (!label || label === key || label.indexOf('gpt_') === 0) {
      label = key.indexOf('gpt_') === 0 ? key.slice(4) : key;
    }
    label = label.split(/[·\s（(]/)[0] || '';
    return (label || '未知').slice(0, 3);
  }
  function voiceName(id) {
    if (prebuiltVoicesCache && prebuiltVoicesCache.length) {
      const v = prebuiltVoicesCache.find(x => String(x && x.id) === String(id));
      if (v && v.name) return String(v.name);
    }
    return VOICE_SHORT[String(id || '')] || String(id || '未知音色');
  }

  let selectedChapters = null; // null=整本书；Set=选中的章索引
  function updateChapterPick() {
    const del = $('#btn-delete-chapter-audio');
    if (del) del.textContent = selectedChapters && selectedChapters.size
      ? '删除所选章节语音（' + selectedChapters.size + ' 章）' : '删除所选章节语音';
    const summary = $('#chapter-pick-summary');
    const list = $('#chapter-pick-list');
    const total = (adapter && adapter.chapters) ? adapter.chapters.length : 0;
    if (summary) {
      if (!selectedChapters) summary.textContent = '未选择章节（默认整本书）';
      else if (!selectedChapters.size) summary.textContent = '已清空（未选任何章节）';
      else summary.textContent = '已选 ' + selectedChapters.size + ' / ' + total + ' 章';
    }
    if (list) Array.prototype.forEach.call(list.children, item => {
      const i = Number(item.getAttribute('data-ch'));
      item.classList.toggle('picked', !selectedChapters || selectedChapters.has(i));
    });
  }
  let progressRequest = 0, chapterViewRequest = 0;
  function unitVariants(u) {
    return typeof u === 'string' ? [u] : [u.text, u.rawText, u.legacyText].filter(Boolean);
  }
  async function refreshChapterProgress(status) {
    const list = $('#chapter-pick-list');
    if (!list || !adapter || !currentBook || !window.Prebuilt || leftAiPanel()) return;
    const id = currentBook.id, seq = ++progressRequest;
    const stale = () => seq !== progressRequest || !currentBook || currentBook.id !== id || leftAiPanel();
    try {
      const st = status || await Prebuilt.status(id, Settings.get().ttsVoice);
      if (stale()) return;
      if (st.unavailable) return;
      const active = st.state === 'running' || st.state === 'cancelling';
      let index = active && st.currentChapter != null ? Number(st.currentChapter) : -1;
      if (active && index < 0 && st.currentText) {
        const key = Prebuilt.normMatch(st.currentText);
        for (let i = 0; i < adapter.chapters.length; i++) {
          const units = await getChapterUnits(i);
          if (stale()) return;
          if ((units || []).some(u => u && unitVariants(u).some(t => Prebuilt.normMatch(t) === key))) {
            index = i;
            break;
          }
        }
      }
      Array.from(list.children).forEach(item =>
        item.classList.toggle('pb-doing', Number(item.dataset.ch) === index));
    } catch (e) { /* 临时断开时保留上次状态 */ }
  }
  let chapterSelectionBook = '';
  function renderChapterPicker() {
    const owner = currentBook ? currentBook.id : '';
    if (owner !== chapterSelectionBook) {
      selectedChapters = null;
      $('#chapter-delete-result').textContent = '';
    }
    chapterSelectionBook = owner;
    const list = $('#chapter-pick-list');
    if (!list) return;
    list.innerHTML = '';
    const chapters = (adapter && adapter.chapters) || [];
    if (!chapters.length) {
      list.innerHTML = '<div class="hint">打开书籍后可选择章节。</div>';
      updateChapterPick();
      return;
    }
    chapters.forEach((ch, i) => {
      const item = document.createElement('div');
      item.className = 'chapter-pick-item';
      item.setAttribute('data-ch', String(i));
      // 独立的勾选框：已合成章节能显示状态色，选中与否另看这个框，两者不再互相遮住
      const check = document.createElement('span');
      check.className = 'ch-check';
      item.appendChild(check);
      const isCur = i === (adapter ? adapter.chapterIndex : -1);
      if (isCur) item.classList.add('is-current');
      const name = document.createElement('span');
      name.className = 'ch-name';
      name.textContent = (i + 1) + '. ' + (ch && ch.title ? ch.title : '第 ' + (i + 1) + ' 章');
      item.appendChild(name);
      const badge = document.createElement('span');
      badge.className = 'cur-badge';
      badge.textContent = '当前';
      badge.hidden = !isCur;
      item.appendChild(badge);
      // 第二行：本章预合成由哪些音色组成
      const voices = document.createElement('div');
      voices.className = 'pb-voices';
      item.appendChild(voices);
      // 勾选与“已合成状态”共用一行，不再单独开第二个滚动列表
      const detail = document.createElement('span');
      detail.className = 'pb-detail';
      detail.textContent = '核对中…';
      item.insertBefore(detail, voices);
      list.appendChild(item);
    });
    // 换书后去掉超出范围的旧选择
    if (selectedChapters) {
      Array.from(selectedChapters).forEach(i => { if (i >= chapters.length) selectedChapters.delete(i); });
    }
    updateChapterPick();
  }
  function bindChapterPicker() {
    const list = $('#chapter-pick-list');
    if (!list) return;
    // 单击切换单章选中；不再支持按住拖动连续多选（滚动列表时极易误选，难以控制）。
    list.addEventListener('click', event => {
      const item = event.target && event.target.closest ? event.target.closest('.chapter-pick-item') : null;
      if (!item) return;
      if (!selectedChapters) selectedChapters = new Set();
      const i = Number(item.getAttribute('data-ch'));
      if (selectedChapters.has(i)) selectedChapters.delete(i); else selectedChapters.add(i);
      updateChapterPick();
    });
    // 将当前正在阅读的章节平滑滚动到离线语音章节列表视野中央（只滚列表自身，不拖外层面板）
    function scrollChapterPickerToCurrent(opts) {
      const o = opts || {};
      const list = $('#chapter-pick-list');
      if (!list) return false;
      const idx = adapter ? (adapter.chapterIndex || 0) : -1;
      const curItem = (idx >= 0 && list.querySelector('.chapter-pick-item[data-ch="' + idx + '"]'))
        || list.querySelector('.chapter-pick-item.is-current');
      if (!curItem) return false;
      const cRect = list.getBoundingClientRect();
      const iRect = curItem.getBoundingClientRect();
      if (!cRect.height || !iRect.height) return false;
      const targetTop = list.scrollTop + (iRect.top - cRect.top) - (cRect.height - iRect.height) / 2;
      const maxTop = Math.max(0, list.scrollHeight - list.clientHeight);
      const top = Math.max(0, Math.min(maxTop, targetTop));
      if (o.smooth && list.scrollTo) list.scrollTo({ top, behavior: 'smooth' });
      else list.scrollTop = top;
      if (o.flash) {
        curItem.classList.remove('locate-flash');
        void curItem.offsetWidth;
        curItem.classList.add('locate-flash');
        clearTimeout(curItem._flashTimer);
        curItem._flashTimer = setTimeout(() => curItem.classList.remove('locate-flash'), 1250);
      }
      return true;
    }
    window.readerScrollPrebuiltCurrent = scrollChapterPickerToCurrent;
    const locateBtn = $('#btn-chapter-locate');
    if (locateBtn) locateBtn.onclick = () => {
      if (!currentBook || !adapter) { toast('请先打开一本书'); return; }
      if (!scrollChapterPickerToCurrent({ smooth: true, flash: true })) {
        toast('未找到当前章节');
      }
    };
    const allBtn = $('#btn-chapter-all');
    if (allBtn) allBtn.onclick = () => {
      const n = (adapter && adapter.chapters) ? adapter.chapters.length : 0;
      selectedChapters = new Set(Array.from({ length: n }, (_, i) => i));
      updateChapterPick();
    };
    const noneBtn = $('#btn-chapter-none');
    if (noneBtn) noneBtn.onclick = () => {
      // 空 Set = 真清空；null 才是“未选=整本书”，不能用 null 否则看起来像全选
      selectedChapters = new Set();
      updateChapterPick();
    };
    // 从当前正在读的章节开始（含当前章）一直选到末尾，之前章节不选
    const fromCurBtn = $('#btn-chapter-fromcur');
    if (fromCurBtn) fromCurBtn.onclick = () => {
      const chapters = (adapter && adapter.chapters) || [];
      const from = adapter ? Math.max(0, Math.min(adapter.chapterIndex || 0, chapters.length - 1)) : 0;
      selectedChapters = new Set();
      for (let i = from; i < chapters.length; i++) selectedChapters.add(i);
      updateChapterPick();
    };
  }

  // ---- 整本书预合成：电脑 GPU 批量转 MP3，桌面/手机按文本命中本地音频 ----
  // 把"已预合成（电脑）/已下载（手机）"的句子在正文划出青色下划线。
  // 电脑端展开预合成面板或轮询进度时刷新；手机端进入朗读面板时刷新。
  async function refreshPrebuiltDoneMarks() {
    if (!currentBook || !window.ReadAdapters || !ReadAdapters.setPrebuiltDone) return;
    const voice = Settings.get().ttsVoice;
    // 清单异步读取慢，setPrebuiltDone 只刷「调用那一刻」的 iframe；EPUB 位置恢复/
    // 简体重建随后会换掉文档，把刚加的 .pb-done 冲掉——表现是「刚进来没绿线，
    // 切一次面板回来才有」（切面板的 syncPanelState 用 contentDocument 重套才生效）。
    // 这里在清单就绪后主动重套到当前最终文档，并延迟几次兜住重建时序。
    const bookId = currentBook.id;
    const reapply = () => {
      if (!currentBook || currentBook.id !== bookId || !adapter) return;
      if (adapter.refreshPrebuiltMarks) {
        try { adapter.refreshPrebuiltMarks(); } catch (e) { /* ignore */ }
      }
    };
    let applied = false;
    try {
      // 手机和电脑统一按整本书所有音色合计的真实文件划线，
      // 电脑换成诗歌剧音色再预合成，手机上也不会突然一条都不显示了。
      let agg = null;
      try { agg = await Prebuilt.aggregate(currentBook.id, voice); } catch (e) { /* ignore */ }
      // 手机切回正文后不整页扫描：清单归一化只做一次缓存，是否套 class 交给
      // reapplyPrebuiltDone；进朗读后异步清单才回来时也不会「标记忽隐忽现」。
      const inReader = document.body.dataset.mobileView === 'reader';
      const applyList = list => {
        ReadAdapters.setPrebuiltDone(list, inReader);
        if (inReader && document.body.dataset.voiceMarks === '1') {
          try { ReadAdapters.reapplyPrebuiltDone(); } catch (e) { /* ignore */ }
        }
        applied = true;
      };
      if (agg && agg.manifest && Object.keys(agg.manifest.entries || {}).length) {
        const entries = agg.manifest.entries || {};
        const real = agg.hashes && agg.hashes.size ? agg.hashes : null;
        applyList(Object.keys(entries)
          .filter(h => !real || real.has(h))
          .map(h => (entries[h] || {}).text).filter(Boolean));
      } else if (isMobileUi()) {
        // 连不上电脑时用本机已下载的全部音色兜底
        applyList(await Prebuilt.localTexts(currentBook.id, '*'));
      }
    } catch (e) { /* ignore */ }
    if (applied) {
      reapply();
      // 位置恢复的 display(cfi) / 简体 replaceChild 可能在清单返回后才换文档，
      // 几个延迟点重套，确保最终稳定文档上一定有绿线。
      [180, 600, 1500, 2600].forEach(ms => setTimeout(reapply, ms));
    }
  }

  // 预合成章节状态视图：哪些章节在电脑已合成、哪些已下载到本机，以及占用容量。
  // 电脑和手机共用同一套只读列表；清单带章节字段时直接统计，旧清单回退到文本匹配。
  let lastChapterViewAt = 0, chapterPendingBook = null;
  async function refreshPrebuiltChapterView(force) {
    const box = $('#prebuilt-storage');
    if (currentBook && Prebuilt.deleteStatus(currentBook.id)) {
      if (box) box.textContent = Prebuilt.deleteStatus(currentBook.id);
      return;
    }
    // 与章节选择共用同一个列表，只更新右侧状态文字，不重建 DOM（否则勾选会丢）
    const list = $('#chapter-pick-list');
    if (!currentBook || (!box && !list)) return;
    const now = Date.now();
    if (!force && (chapterPendingBook === currentBook || now - lastChapterViewAt < 1500)) return; // 轮询时避免反复遍历章节
    lastChapterViewAt = now;
    const seq = ++chapterViewRequest, book = currentBook, source = adapter;
    chapterPendingBook = book;
    try { await paintChapterInventory(book, source, seq, box, list); }
    finally { if (seq === chapterViewRequest) chapterPendingBook = null; }
  }
  async function paintChapterInventory(book, source, seq, box, list) {
    const stale = () => seq !== chapterViewRequest || currentBook !== book || adapter !== source || leftAiPanel();
    const s = Settings.get();
    const mobile = !!window.AndroidTTS || (window.__READER_PLATFORM__ !== 'win' &&
      !(window.chrome && window.chrome.webview) && isMobileUi());
    // 手机和电脑都按整本书所有音色合计显示，不再锁定某一次记住的音色。
    let agg = null;
    try { agg = await Prebuilt.chapterInventory(book.id, s.ttsVoice); } catch (e) { /* ignore */ }
    if (stale()) return; // 已切回正文，停止清单统计
    let manifest = (agg && agg.manifest) || null;
    if (!manifest) {
      try { manifest = await Prebuilt.manifestAll(book.id, s.ttsVoice); } catch (e) { /* ignore */ }
    }
    const local = mobile ? await Prebuilt.localInfo(book.id, '*')
                         : { count: 0, bytes: 0, hashes: new Set(), formats: {} };
    if (stale()) return;
    if (!manifest && mobile) {
      try { manifest = await Prebuilt.load(book.id, '*'); } catch (e) { /* ignore */ }
    }
    if (stale()) return;

    // 手机和电脑统一按服务端「磁盘真实文件」统计显示：清单残留、回退成 wav/bin、
    // 音色换过，都能显示实际能播的音频，不再直接数清单条目。
    let realBook = null;
    let realHashes = null;
    if (agg) {
      realBook = { done: agg.done, bytes: agg.bytes, formats: agg.formats, missing: agg.missing };
      realHashes = agg.hashes.size ? agg.hashes : null;
    }

    if (!manifest && !mobile && list && list.querySelector('.has-remote')) {
      if (box) box.textContent = '暂时无法核对语音清单，保留上次统计';
      return;
    }
    const localOnly = manifest && manifest.source === 'local';
    const entries = (!localOnly && manifest && manifest.entries) || {};
    const hashes = Object.keys(entries);
    if (box) {
      const bits = [];
      if (realBook && manifest && !localOnly) {
        const fl = Prebuilt.formatLabel(realBook.formats);
        const voicesPart = (agg && agg.voices.length > 1)
          ? '（合计 ' + agg.voices.length + ' 种音色）' : '';
        bits.push('电脑已合成 ' + realBook.done + ' 句' + voicesPart + ' · ' +
                  Prebuilt.formatBytes(realBook.bytes) + (fl ? '（' + fl + '）' : ''));
        if (realBook.missing) bits.push('清单待合成 ' + realBook.missing + ' 句（尚未生成音频）');
      } else if (hashes.length) {
        // 电脑暂时连不上时用清单兜底，并标明不是实时统计
        bits.push('电脑已合成 ' + hashes.length + ' 句 · ' +
                  Prebuilt.formatBytes(Prebuilt.manifestBytes(manifest)) + '（本机记录）');
      }
      if (mobile) {
        const lf = Prebuilt.formatLabel(local.formats);
        bits.push('本机已下载 ' + local.count + ' 句 · ' + Prebuilt.formatBytes(local.bytes) +
                  (lf ? '（' + lf + '）' : ''));
      }
      box.textContent = bits.length ? bits.join(' ｜ ') : '这本书还没有离线语音（电脑端可先预合成）';
    }
    if (!list) return;
    const chapters = (adapter && adapter.chapters) || [];
    if (!chapters.length) return;

    const metaByIndex = Object.create(null);
    (((manifest && manifest.chapters) || [])).forEach(c => {
      if (c && c.index !== undefined) metaByIndex[Number(c.index)] = c;
    });
    const remoteByCh = Object.create(null);
    const localByCh = Object.create(null);
    // 按章 × 音色统计真实音频：一行小字就能列出本章由哪些音色组成
    const voiceByCh = Object.create(null);
    const pending = new Map();
    const counted = new Map();
    function countEntry(i, h, e) {
      if (!counted.has(i)) counted.set(i, new Set());
      if (counted.get(i).has(h)) return;
      counted.get(i).add(h);
      if (local.hashes.has(h)) localByCh[i] = (localByCh[i] || 0) + 1;
      if (!e) return;
      remoteByCh[i] = (remoteByCh[i] || 0) + 1;
      const voices = e.voices && e.voices.length ? e.voices : [e.voice || manifest.voice || s.ttsVoice];
      const counts = voiceByCh[i] || (voiceByCh[i] = Object.create(null));
      voices.forEach(v => { if (v) counts[v] = (counts[v] || 0) + 1; });
    }
    function defer(h, text) {
      if (!text) return;
      const key = Prebuilt.normMatch(text);
      if (!pending.has(key)) pending.set(key, new Set());
      pending.get(key).add(h);
    }
    hashes.forEach(h => {
      const e = entries[h];
      if (realHashes && !realHashes.has(h)) return;
      if (e.chapter != null && chapters[Number(e.chapter)]) countEntry(Number(e.chapter), h, e);
      defer(h, e.text);
    });
    if (mobile && local.count) {
      const rows = await BookStore.listPrebuilt(Prebuilt.localBookPrefix(book.id));
      if (stale()) return;
      rows.forEach(row => { if (!entries[row.hash]) defer(row.hash, row.text); });
    }
    if (pending.size && adapter.getUnitsForChapter) {
      for (let i = 0; i < chapters.length; i++) {
        const units = await getChapterUnits(i);
        if (stale()) return;
        (units || []).forEach(u => u && unitVariants(u).forEach(t => {
          const matches = pending.get(Prebuilt.normMatch(t));
          if (matches) matches.forEach(h => countEntry(i, h, entries[h]));
        }));
      }
    }
    const tocByCh = Object.create(null);
    chapters.forEach((ch, i) => { tocByCh[i] = { remote: remoteByCh[i] || 0, local: localByCh[i] || 0 }; });
    // 与 refreshTocPrebuilt 用同一套签名，避免刚从朗读面板回来点目录又全量扫一遍
    const tocSig = [currentBook.id, s.ttsVoice, realBook ? realBook.done : 0,
      realBook ? realBook.bytes : 0, local ? local.count : 0, hashes.length].join('|');
    tocPrebuiltState = { bookId: currentBook.id, sig: tocSig, byCh: tocByCh };
    applyTocPrebuiltBadges();

    chapters.forEach((ch, i) => {
      const item = list.children[i];
      if (!item || Number(item.getAttribute('data-ch')) !== i) return;
      const total = metaByIndex[i] ? (metaByIndex[i].total || 0) : 0;
      const r = remoteByCh[i] || 0;
      const l = localByCh[i] || 0;
      let detail = item.querySelector('.pb-detail');
      if (!detail) {
        detail = document.createElement('span');
        detail.className = 'pb-detail';
        item.appendChild(detail);
      }
      // 标题旁显示可用句数，下一行列音色构成。
      const vmap = voiceByCh[i] || {};
      const vparts = Object.keys(vmap)
        .sort((a, b) => vmap[b] - vmap[a])
        .map(v => voiceShort(v, voiceName(v)) + ' ' + vmap[v]);
      const vline = item.querySelector('.pb-voices');
      if (vline) vline.textContent = vparts.length ? vparts.join('、') : '';
      const remote = localOnly || !manifest ? '—' : r + ' 句' + (agg && agg.verified ? '' : '（清单）');
      detail.textContent = mobile ? '电脑 ' + remote + ' · 本机 ' + l + ' 句' : '离线 ' + remote;
      detail.title = '按可用句子去重，共用语音计入每个可用章节' +
        (agg && agg.verified ? '' : '（电脑数量暂按本机清单）');
      item.classList.toggle('has-remote', r > 0);
      item.classList.toggle('has-local', l > 0);
      item.classList.toggle('pb-done', !!total && r >= total);
      item.classList.toggle('pb-part', r > 0 && (!total || r < total));
    });
  }
  let prebuiltPollTimer = null;
  let lastPrebuiltAggSig = '';   // 汇总音频变化时强制刷新朗读清单（手机也会跟着更新）
  let prebuiltDownloading = false; // 手动下载整本书音频进行中：此时别让状态刷新覆盖下载进度数字（口径不同会往回跳）
  window.addEventListener('reader-audio-delete', ({ detail: { id, text, counts } }) => {
    if (!currentBook || currentBook.id !== id) return;
    ++chapterViewRequest;
    chapterPendingBook = null;
    ++statusRequest;
    const box = $('#prebuilt-storage');
    if (box) box.textContent = text || '正在核对剩余离线语音…';
    if (text) {
      setPrebuiltStatus(text, counts ? counts.percent : 0, 'deleting');
    } else {
      setPrebuiltStatus('正在核对剩余离线语音…', 0);
      refreshPrebuiltChapterView(true);
      refreshPrebuiltStatusInner(++statusRequest).catch(() => {});
      refreshPrebuiltDoneMarks();
    }
  });
  function setPrebuiltStatus(text, percent, realState) {
    if (currentBook && Prebuilt.deleteStatus(currentBook.id) && realState !== 'deleting') return;
    const el = $('#prebuilt-status');
    if (el && text) el.textContent = text;
    const bar = $('#prebuilt-progress-bar');
    if (bar) bar.style.width = Math.max(0, Math.min(100, percent || 0)) + '%';
    // 折叠时也能看到进度
    const mini = $('#prebuilt-mini-status');
    if (mini) {
      const p = Math.max(0, Math.min(100, percent || 0));
      mini.textContent = realState === 'deleting' ? ('删除中' + (percent ? ' ' + percent + '%' : '')) : realState === 'running' ? '合成中 ' + Math.round(p) + '%'
        : realState === 'cancelling' ? '取消中'
        : /失败/.test(text) ? '失败'
        : (/正在加载/.test(text) ? '加载中'
          : (p >= 100 ? '已完成' : (p > 0 ? Math.round(p) + '%' : '')));
      // 徽标只写状态不写含义，鼠标悬停/长按给出解释（「已完成」= 音频齐了，手机能直接播）
      mini.title = mini.textContent === '已完成' ? '本书离线语音已生成完毕：手机端可直接下载播放 MP3，不用电脑实时合成'
        : mini.textContent === '失败' ? '预合成失败：点开「离线语音」查看原因'
          : mini.textContent === '加载中' ? '正在读取本书离线语音状态…'
            : mini.textContent ? '预合成进度：' + mini.textContent : '离线语音状态';
    }
    // 活动提示条：后台预合成和前台朗读并列写进状态栏，朗读不再遮住预合成。
    // 只在真有任务在跑（running/loading/cancelling）时写进度数字；任务结束（done/取消/未预合成）
    // 立刻清掉预合成段，不再常驻「预合成 N/M 句」让人误以为还在跑。
    let pbText = '', pbState = 'idle';
    const running = realState === 'running' || realState === 'cancelling' || realState === 'loading';
    // 状态栏窄：后台只写一个百分比，加载中写「加载中」，不写 N/M 句（展开详情看完整进度）。
    if (running && /正在加载(语音引擎|音色)/.test(text)) { pbText = '后台预合成 加载中'; pbState = 'busy'; }
    else if (running) {
      // 百分比直接用服务端算好的 percent，不从文案里正则抠数字：
      // 文案被失败/取消/补做等信息改写时正则会漏匹配，数字就卡在旧值不刷新。
      const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
      // 光写整数百分比，在大书（上万句）下每涨 1% 要几分钟，看着像卡住。
      // 补上当前句数，数字一直在跳，用户一眼能看出在推进。
      const m = /(\d+)\s*\/\s*(\d+)/.exec(text || '');
      pbText = m ? ('后台预合成 ' + m[1] + '/' + m[2] + ' 句') : ('后台预合成 ' + pct + '%');
      pbState = 'busy';
    }
    // 「已预合成 N/M 句 / 已取消 / 未预合成」都是结束态，不写进度文案。
    if (realState === 'deleting') { pbText = '离线语音删除中'; pbState = 'busy'; }
    pbActivity = { state: pbState, text: pbText, detail: pbText ? text : '' };
    renderAiActivity();
  }
  let prebuiltRefreshInflight = null; // 防重入：上一轮还没回来就复用在途 Promise，避免堆积多个慢查询
  function refreshPrebuiltStatus() {
    if (currentBook && Prebuilt.deleteStatus(currentBook.id)) return Promise.resolve();
    // 单个接口卡住（服务假死/网络半开）曾让状态栏数字永久停在旧值。
    // 用超时包住整个刷新：卡住最多 2.5 秒就放行下一轮，进度不会因一次卡顿停更。
    if (prebuiltRefreshInflight) return prebuiltRefreshInflight;
    const inner = refreshPrebuiltStatusInner(++statusRequest);
    let timer;
    const guard = new Promise(resolve => { timer = setTimeout(resolve, 2500); });
    prebuiltRefreshInflight = Promise.race([inner, guard]).finally(() => {
      clearTimeout(timer);
      prebuiltRefreshInflight = null;
    });
    return prebuiltRefreshInflight;
  }
  let statusRequest = 0;
  async function refreshPrebuiltStatusInner(seq) {
    const book = currentBook;
    const stale = () => seq !== statusRequest || book !== currentBook;
    // 手动下载整本书音频时，状态栏数字由 onProgress 独占（分母=本次待下载数）。
    // 此时若被状态刷新覆盖成分母=全书总数的口径，数字会突然变小/往回跳。
    // 下载期间只刷新章节列表等后台数据，不碰状态栏文字与百分比。
    if (prebuiltDownloading) {
      refreshChapterProgress();
      return;
    }
    if (!currentBook) { setPrebuiltStatus('请先打开一本书。', 0); return; }
    const s = Settings.get();
    try {
      // 状态栏只读轻量清单（几 KB、秒回），不再等完整 hashes 清单：
      // 完整 /prebuilt/list 要逐句嗅探 3.9 万个音频的格式（实测 7 秒），手机 1.5 秒必超时。
      // 章节表/下载仍走 aggregate 的完整清单，不受这里影响。
      const sbooks = await Prebuilt.statusBooks(currentBook.id).catch(() => null);
      if (stale()) return;
      const st = await Prebuilt.status(book.id, s.ttsVoice);
      if (stale()) return;
      refreshChapterProgress(st);
      const mine = (sbooks || []).filter(b => b && String(b.bookId) === String(currentBook.id));
      const aggDone = mine.reduce((n, b) => n + (Number(b.done) || 0), 0);
      const voices = [];
      mine.forEach(b => { if (b.voice && voices.indexOf(b.voice) < 0) voices.push(b.voice); });
      const voiceNote = voices.length > 1
        ? '（合计 ' + voices.length + ' 种音色，任意一种有音频都会直接播放）' : '';
      // 电脑端刚用另一个音色预合成完，手机下次刷新状态就重新加载朗读清单，
      // 不再停留在旧的单一音色索引上导致“手机这边显示没了”。
      // 轻量清单没有 hashes，用「条数 + 音色列表」当签名，增减音频同样会触发重载。
      const sig = book.id + ':' + aggDone + ':' + voices.slice().sort().join(',');
      if (sig !== lastPrebuiltAggSig) {
        lastPrebuiltAggSig = sig;
        if (window.TTS && TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        // 新增/删除音频后目录里的语音标记跟着更新
        refreshTocPrebuilt();
      }
      if (st.engineLoading) {
        // 专属音色在加载就说清楚是哪个音色；通用底座加载才说「引擎」。
        // 免得看着 0/N 的进度以为卡死。
        const loadMsg = st.loadingVoice
          ? '正在加载音色「' + st.loadingVoice + '」…（首次约 20 秒，之后自动开始预合成）'
          : '正在加载语音引擎…（首次加载约 20 秒，之后自动开始预合成）';
        setPrebuiltStatus(loadMsg, 0, 'loading');
      } else if (st.state === 'running' || st.state === 'cancelling') {
        const pct = st.total ? Math.round(st.done / st.total * 100) : 0;
        // 失败原因（lastError）直接显示出来：主批次结束后会自动串行补做一次，
        // 仍失败的才留到下次点开始，避免用户看到「失败 N 句」误以为数据丢了。
        const errPart = st.errors
          ? '，' + st.errors + ' 句失败' +
            (st.lastError ? '（' + String(st.lastError).slice(0, 80) + '）'
              : '（跑完会自动补做一次，仍失败才留到下次）')
          : '';
        // 覆盖重做时服务端边合成边删旧音色副本，把已清理数直接显示出来，
        // 免得用户看着旧音色还在以为没删（其实正在逐句清）。
        const cleanPart = Number(st.otherCleaned) > 0
          ? '，已清理 ' + st.otherCleaned + ' 句旧音色副本' : '';
        setPrebuiltStatus('正在预合成：' + st.done + ' / ' + st.total + ' 句（' + pct + '%）' + errPart + cleanPart, pct, st.state);
      } else if (st.state === 'cancelled') {
        // 取消只停后续任务，已合成音频仍完整保留在磁盘上。
        const saved = st.savedCount != null ? st.savedCount : st.done;
        setPrebuiltStatus('已取消：本次新增 ' + st.done + ' 句，电脑已保留 ' + saved + ' 句可继续朗读；再点开始会从断处续跑。', st.total ? Math.round(st.done / st.total * 100) : 0, 'cancelled');
      } else if (st.state === 'done' || aggDone) {
        // 分母必须是「全书当前分句总数」，绝不能用当前已装载的朗读队列长度：
        // 队列常只含本次打开的章节（曾因此显示 782/782 100%「将直接播放本地音频」）。
        // 服务端 st.total 最权威；job 丢失（服务重启）时退回清单里的 total。
        const booksTotal = mine.reduce((mx, b) => Math.max(mx, Number(b && b.total) || 0), 0);
        const total = Number(st.total) || booksTotal;
        // 分子优先服务端当前分句统计；查不到任务时用磁盘真实音频数兜底。
        let done = Number(st.done) || 0;
        if (!done && aggDone) done = Math.min(aggDone, total || Infinity);
        if (total && done > total) done = total;
        const diskNote = aggDone && aggDone > done
          ? '（磁盘累计 ' + aggDone + ' 条音频，含历史分句/其它音色）' : '';
        if (isMobileUi()) {
          // 手机端显示电脑所有音色合计 + 本机所有已下载音频，不再只盯一个音色
          let local = 0;
          try { local = await Prebuilt.localCount(currentBook.id, '*'); } catch (e) { local = 0; }
          if (stale()) return;
          const pct = total ? Math.round(Math.min(local, total) / total * 100) : 100;
          const errMobile = st.errors ? '；已自动补做一次仍有 ' + st.errors + ' 句失败' : '';
          setPrebuiltStatus('电脑已合成 ' + done + ' / ' + (total || done) + ' 句' + voiceNote + diskNote + '，本机已下载 ' + local + ' 句' +
            errMobile + '。点「下载当前书的离线语音」可离线朗读。', pct, st.state || 'done');
        } else {
          const errDone = st.errors
            ? '（已自动补做一次，仍有 ' + st.errors + ' 句失败，可稍后再点开始补做）' : '';
          const remain = total ? Math.max(0, total - done) : 0;
          // 进度条按真实比例画：不在完成时永远给 100%。任务被服务重启/关窗口打断后
          // done<total，必须让用户看出还差多少、并明确可续跑，否则看着像"只弄了几十句"。
          const pctDone = total ? Math.min(100, Math.round(done * 100 / total)) : 100;
          const tail = remain > 0
            ? '，还有 ' + remain + ' 句未合成，点「开始预合成」会从断处续跑'
            : '。朗读将直接播放本地音频。';
          setPrebuiltStatus('离线语音已生成 ' + done + ' / ' + (total || done) + ' 句' + voiceNote + diskNote + errDone + tail, pctDone, st.state || 'done');
        }
      } else {
        if (st.unavailable) {
          const local = isMobileUi() ? await Prebuilt.localCount(book.id, '*').catch(() => 0) : 0;
          if (stale()) return;
          setPrebuiltStatus((local ? '本机已下载 ' + local + ' 句。' : '') + '暂时无法查询电脑合成进度。', 0);
          return;
        }
        setPrebuiltStatus('还没有离线语音。预合成后朗读会直接播放本地音频，无需实时等待，手机端连接本机 8766 也能使用。', 0);
      }
    } catch (e) {
      if (stale()) return;
      // 单次查询失败只更新预合成面板文字，别走 setPrebuiltStatus 把状态栏的进度段清掉：
      // 否则网络一抖，正在跑的后台进度就从状态栏消失，看起来像「不刷新」。
      const el = $('#prebuilt-status');
      if (el) el.textContent = '未连接本地 AI 服务（8766），无法查询离线语音状态。';
    }
    if (stale()) return;
    // 制作中每完成一句就多划一句；已完成后展开面板也能显示所有已合成句子
    if (document.body.dataset.panel === 'ai') {
      refreshPrebuiltDoneMarks();
      refreshPrebuiltChapterView();
    }
  }
  function stopPrebuiltPoll() {
    if (prebuiltPollTimer) { clearInterval(prebuiltPollTimer); prebuiltPollTimer = null; }
  }
  // 关闭/离开页面时通知服务端停止预合成（后端还有 20 秒看门狗兜底）
  // 收集所选章节的朗读单元（桌面端预合成与手机远程预合成共用）
  async function collectPrebuiltUnits(indices, onProgress) {
    const book = currentBook, version = Prebuilt.deleteVersion(book.id);
    const chapters = (adapter && adapter.chapters) || [];
    const texts = [];
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      let units = [];
      if (adapter && adapter.getUnitsForChapter) {
        try { units = await getChapterUnits(i) || []; } catch (e) { units = []; }
      }
      if (book !== currentBook || Prebuilt.deleteStatus(book.id) || version !== Prebuilt.deleteVersion(book.id)) return [];
      const ch = chapters[i] || {};
      const chTitle = ch.title ? ch.title : '第 ' + (i + 1) + ' 章';
      units.forEach(u => {
        // 开简体模式时用原文（繁体）合成：繁转简会改变部分字的字形/读音
        // （如「乾坤」），原文合成效果更好。朗读匹配走 normMatch 归一化，
        // 清单存原文、朗读用简体文本都能命中，不影响下划线与播放。
        const raw = u && u.rawText;
        const t = (raw ? raw : (u && u.text ? u.text : (typeof u === 'string' ? u : ''))) || '';
        if (t.trim()) texts.push({ text: t.trim(), chapter: i, chapterTitle: chTitle });
      });
      if (onProgress) onProgress(k, indices.length);
    }
    return texts;
  }

  const PB_PARAM_VOICE = 'reader.prebuilt.param.voice';
  const PB_PARAM_RATE = 'reader.prebuilt.param.rate';
  // 预合成语速也按音色分别记住，切音色时恢复到该音色上次用的值。
  function pbRatesMap() {
    try { return JSON.parse(localStorage.getItem('reader.prebuilt.param.rates') || '{}') || {}; } catch (e) { return {}; }
  }
  function pbRateForVoice(voice) {
    const m = pbRatesMap(); const v = voice || '';
    return Object.prototype.hasOwnProperty.call(m, v) ? String(m[v]) : '';
  }
  function rememberPbRate(voice, rate) {
    const m = pbRatesMap(); m[voice || ''] = String(rate);
    try { localStorage.setItem('reader.prebuilt.param.rates', JSON.stringify(m)); } catch (e) { /* ignore */ }
  }

  // 从电脑读取真实预合成参数：音色/模型、采样率、并行路数上限、语速范围。
  // 手机远程和电脑本地用同一份选项，不再靠手机本地朗读设置猜音色。
  async function loadPrebuiltConfig() {
    const sel = $('#prebuilt-voice');
    const note = $('#prebuilt-config-note');
    let cfg = null;
    try {
      const resp = await fetch(Prebuilt.apiBase() + '/prebuilt/config');
      if (resp.ok) cfg = await resp.json();
    } catch (e) { /* ignore */ }
    if (!cfg || !Array.isArray(cfg.voices)) {
      try {
        const list = await (await fetch(Prebuilt.apiBase() + '/voices')).json();
        cfg = { voices: Array.isArray(list) ? list : [], workers: {}, rate: {} };
      } catch (e) { cfg = { voices: [], workers: {}, rate: {} }; }
    }
    const voices = cfg.voices || [];
    prebuiltVoicesCache = voices;
    if (sel) {
      let saved = '';
      try { saved = localStorage.getItem(PB_PARAM_VOICE) || ''; } catch (e) { /* ignore */ }
      sel.innerHTML = '';
      const follow = document.createElement('option');
      follow.value = '';
      follow.textContent = '跟随朗读音色（不指定）';
      follow.dataset.group = '-1';
      sel.appendChild(follow);
      sortGroupedVoices(voices).forEach(v => {
        const opt = document.createElement('option');
        opt.value = String(v.id == null ? '' : v.id);
        opt.textContent = String(v.name || v.id || '');
        opt.dataset.group = String(voiceGroupIndex(v.id));
        sel.appendChild(opt);
      });
      if (!voices.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '电脑未返回音色，将用朗读音色';
        sel.appendChild(opt);
      }
      sel.value = voices.some(v => String(v.id) === String(saved)) ? saved : '';
    }
    const rateSel = $('#prebuilt-rate');
    if (rateSel) {
      let savedRate = pbRateForVoice(sel && sel.value ? sel.value : Settings.get().ttsVoice);
      if (!savedRate) { try { savedRate = localStorage.getItem(PB_PARAM_RATE) || ''; } catch (e) { /* ignore */ } }
      const hasRate = savedRate && Array.from(rateSel.options).some(o => o.value === savedRate);
      rateSel.value = hasRate ? savedRate : '100';
    }
    if (note) {
      const bits = [];
      if (cfg.model) bits.push('模型 ' + cfg.model);
      if (cfg.sampleRate) bits.push(cfg.sampleRate + ' Hz');
      if (cfg.workers && cfg.workers.max) bits.push('并行最多 ' + cfg.workers.max + ' 路');
      if (cfg.gptReady === true) bits.push('GPT 已就绪');
      else if (cfg.gptReady === false) bits.push('GPT 未启动');
      note.textContent = bits.length ? bits.join(' · ') : '电脑配置读取失败，请确认语音服务在运行';
    }
  }

  // 读取预合成参数：
  // 电脑本机不再重复选音色/语速，直接跟随朗读设置；并行路数仍可调。
  // 手机远程控制电脑时才用面板上选的参数（选项由电脑实时返回）。
  // Windows 窄窗口仍是电脑本机，安卓平板横屏仍走电脑远程任务。
  function remoteSynthesis() {
    return !!window.AndroidTTS || (window.__READER_PLATFORM__ !== 'win' &&
      !window.chrome?.webview && isMobileUi());
  }
  function prebuiltParams() {
    const s = Settings.get();
    const wSel = $('#prebuilt-workers');
    if (!remoteSynthesis()) {
      return {
        voice: s.ttsVoice || '',
        rate: Number(s.rate) || 100,
        workers: Number((wSel && wSel.value) || 4)
      };
    }
    const vSel = $('#prebuilt-voice');
    const rSel = $('#prebuilt-rate');
    return {
      voice: (vSel && vSel.value) || '',
      rate: Number((rSel && rSel.value) || s.rate || 100),
      workers: Number((wSel && wSel.value) || 4)
    };
  }

  // 手机远程发起时确认电脑实际用的音色：优先该书已有清单的音色，
  // 否则校验设置音色在电脑音色表里是否存在，避免旧值 18 让合成直接失败。
  async function resolveRemoteVoice(bookId, fallback) {
    let voice = '';
    try { voice = await Prebuilt.remoteVoice(bookId) || ''; } catch (e) { voice = ''; }
    if (voice) return voice;
    voice = fallback || 'gpt_cn_manbo';
    try {
      const resp = await fetch(Prebuilt.apiBase() + '/voices');
      const list = await resp.json();
      if (Array.isArray(list) && list.length && !list.some(v => String(v.id) === String(voice))) {
        const gpt = list.find(v => String(v.id).indexOf('gpt_') === 0);
        if (gpt) voice = gpt.id;
      }
    } catch (e) { /* 离线时按设置音色提交，由电脑端返回错误提示 */ }
    return voice;
  }

  function stopPrebuiltOnLeave() {
    if (!prebuiltPollTimer || !currentBook) return;
    if (remotePrebuiltActive || localPrebuiltBackground) {
      // 电脑本机任务也常驻：最小化/切后台只停轮询，服务端继续合成，回来再看进度。
      stopPrebuiltPoll();
      return;
    }
    const s = Settings.get();
    if (window.Prebuilt && Prebuilt.cancelBeacon) Prebuilt.cancelBeacon(currentBook.id, s.ttsVoice);
    stopPrebuiltPoll();
  }
  function startPrebuiltPoll(remote, taskBookId, taskBookName) {
    if (remote) remotePrebuiltActive = true;
    else localPrebuiltBackground = true;
    // 任务归属的书必须钉住：手机看 A 书时让电脑合成 B 书，切回 A 之后
    // 轮询不能再拿 currentBook 去查状态，否则进度变成 A 的，提示文本来回跳。
    const pollBookId = taskBookId || (currentBook && currentBook.id) || '';
    const pollBookName = taskBookName || (currentBook && currentBook.name) || '这本书';
    const bookTag = '《' + String(pollBookName).slice(0, 12) + '》';
    stopPrebuiltPoll();
    let autoDownloaded = false;
    let failStreak = 0;  // 连续查询失败次数：单次网络抖动不该让进度数字永久卡住
    prebuiltPollTimer = setInterval(async () => {
      const note = remote ? $('#remote-prebuilt-status') : null;
      // 状态栏刷新与任务状态检查解耦：以前这里先 await 一次 refreshPrebuiltStatus()
      // （内部串行读清单/状态，任一接口慢或抖动就拖住整轮），一旦它卡住，进度数字
      // 就永久停在旧值——表现就是「服务端一直在涨，界面纹丝不动」。
      // 现在先查任务状态决定轮询去留，再独立刷新状态栏；刷新失败只跳过本轮，
      // 不影响下一次，也不再让一次抖动终结进度显示。
      const s = Settings.get();
      try {
        const st = await Prebuilt.status(pollBookId, s.ttsVoice, true);
        failStreak = 0;
        if (st.state === 'running' || st.state === 'cancelling') {
          // 每轮先把最新进度写进状态栏，失败不影响轮询继续。
          try { await refreshPrebuiltStatus(); } catch (e) { /* 本轮跳过，下一轮照常刷 */ }
          // 手机远程时把“电脑工作到哪了”持续写在状态栏，而不是只弹一下就消失
          if (remote && note) {
            const done = Number(st.done || 0);
            const total = Number(st.total || 0);
            const pct = total ? Math.round(done * 100 / total) : 0;
            const cur = String(st.currentText || '').trim();
            note.textContent = bookTag + (st.state === 'cancelling' ? ' 电脑正在取消：'
              : ' 电脑正在合成：') + done + '/' + (total || '?') + ' 句（' + pct + '%）' +
              (cur ? ' · 当前：' + cur.slice(0, 20) : '');
          }
          return;
        }
        stopPrebuiltPoll();
        if (!remote) localPrebuiltBackground = false;
        Prebuilt.invalidateManifests();
        if (currentBook && currentBook.id === pollBookId) {
          if (!TTS.state().playing && !TTS.state().paused) {
            TTS.clearAudioCache();
            Prebuilt.clearAudioCache();
          }
          refreshChapterProgress(st);
          refreshPrebuiltStatus();
          refreshPrebuiltChapterView(true);
        }
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        if (remote && st.state === 'done' && !autoDownloaded) {
          autoDownloaded = true;
          remotePrebuiltActive = false;
          if (note) note.textContent = bookTag + ' 电脑已合成完成，正在把音频下载到手机…';
          toast('电脑上的离线语音已生成完毕，正在自动下载到手机…');
          try {
            const r = await Prebuilt.autoDownload(40, 0, autoDlNotice);
            if (note) note.textContent = bookTag + ' 电脑已合成完成，本次新增/更新 ' + ((r && r.downloaded) || 0) + ' 句' +
              ((r && r.replaced) ? '（替换 ' + r.replaced + ' 句）' : '') + '。';
            refreshPrebuiltDoneMarks();
            refreshPrebuiltChapterView(true);
          } catch (e) {
            if (note) note.textContent = bookTag + ' 自动下载失败，可点「下载当前书的离线语音」重试';
          }
        } else if (remote) {
          remotePrebuiltActive = false;
          if (note && st.state === 'cancelled') note.textContent = bookTag + ' 电脑上的任务已取消，本次新增 ' + (st.done || 0) + ' 句；已合成的音频仍保留，可继续下载或续跑。';
          else if (note) note.textContent = bookTag + ' 电脑上没有正在进行的任务（状态：' + (st.state || 'idle') + '）。';
        }
      } catch (e) {
        // 单次查询失败（服务重启/网络抖动）跳过这一轮，下一轮继续刷新；
        // 只有连续 5 次都失败才认定真的断了，避免进度数字卡在旧值不动。
        failStreak++;
        if (failStreak < 5) return;
        stopPrebuiltPoll();
        if (!remote) localPrebuiltBackground = false;
        if (remote) {
          remotePrebuiltActive = false;
          if (note) note.textContent = bookTag + ' 连不上电脑了，进度不再刷新；恢复后可重新发起。';
        }
      }
    }, 3000);
  }
  function bindPrebuilt() {
    bindChapterPicker();
    renderChapterPicker();
    // 电脑本机音色/语速跟随朗读设置，不必读取参数面板；手机远程才需要填充选项。
    const remote = remoteSynthesis();
    $('#slot-prebuilt').classList.toggle('remote-synthesis', remote);
    if (remote) { bindRemotePrebuilt(); loadPrebuiltConfig(); }
    const voiceSel = $('#prebuilt-voice');
    if (voiceSel) voiceSel.addEventListener('change', () => {
      try { localStorage.setItem(PB_PARAM_VOICE, voiceSel.value || ''); } catch (e) { /* ignore */ }
      if (currentBook && voiceSel.value) Prebuilt.rememberVoice(currentBook.id, voiceSel.value);
      // 切音色时恢复该音色上次用过的合成语速
      const savedRate = pbRateForVoice(voiceSel.value || Settings.get().ttsVoice);
      if (rateSel && savedRate && Array.from(rateSel.options).some(o => o.value === savedRate)) rateSel.value = savedRate;
    });
    const rateSel = $('#prebuilt-rate');
    if (rateSel) rateSel.addEventListener('change', () => {
      try { localStorage.setItem(PB_PARAM_RATE, rateSel.value || ''); } catch (e) { /* ignore */ }
      rememberPbRate((voiceSel && voiceSel.value) || Settings.get().ttsVoice, rateSel.value);
    });
    const refreshCfg = $('#btn-prebuilt-refresh-config');
    if (refreshCfg) refreshCfg.onclick = () => {
      toast('正在重新读取电脑参数…');
      loadPrebuiltConfig();
    };
    const details = $('#prebuilt-details');
    setInterval(() => {
      const fold = $('#offline-fold') || details;
      if (!document.hidden && currentBook && fold && fold.open && fold.getClientRects().length &&
          !prebuiltPollTimer && !prebuiltDownloading) refreshPrebuiltStatus();
    }, 4000);
    if (details) {
      // 记住展开/折叠状态，默认展开（保持原来的使用习惯）。
      details.open = localStorage.getItem('reader.prebuilt.open') !== '0';
      details.addEventListener('toggle', () => {
        try { localStorage.setItem('reader.prebuilt.open', details.open ? '1' : '0'); } catch (e) { /* ignore */ }
        // 展开时把已合成句子在正文划出来，并将当前章滚动到列表视野内（折叠时无需刷新）
        if (details.open) {
          refreshPrebuiltStatus();
          refreshPrebuiltDoneMarks();
          refreshPrebuiltChapterView(true);
          requestAnimationFrame(() => { if (window.readerScrollPrebuiltCurrent) window.readerScrollPrebuiltCurrent(); });
        }
      });
    }
    // 两个按钮直接对应两种模式：补做未合成 / 覆盖重做，不再用下拉框选模式。
    const startPrebuilt = async force => {
      if (!currentBook || !adapter) { toast('请先打开一本书'); return; }
      const s = Settings.get();
      if (s.ttsEngine !== 'local-ai' && s.ttsEngine !== 'auto') {
        toast('预合成需要 AI 自然语音引擎，请先在朗读设置里选择 AI 引擎');
        return;
      }
      const chapters = adapter.chapters || [];
      const indices = selectedChapters
        ? Array.from(selectedChapters).sort((a, b) => a - b)
        : chapters.map((_, i) => i);
      if (!indices.length) { toast('请先选择章节，或点「全选」'); return; }
      const target = currentBook;
      if (Prebuilt.deleteStatus(target.id)) { toast('本书离线语音正在删除中'); return; }
      const version = Prebuilt.deleteVersion(target.id);
      if (force && !await window.readerConfirm('《' + target.name + '》所选章节将使用当前合成参数重新生成，同音色也会重做。新音频成功后替换对应旧音频。', '覆盖重做 ' + indices.length + ' 章？', '覆盖重做')) return;
      if (target !== currentBook) return;
      // 用户明确只勾了部分章节时，这些句子要插到当前运行队列前面，
      // 否则点第 20 章会被整本书队列挡在后面，看起来像"只做了一小段"。
      const priority = !!(selectedChapters && selectedChapters.size && selectedChapters.size < chapters.length);
      setPrebuiltStatus('正在收集章节句子…', 0);
      try {
        // 带上章节信息：服务端写进 manifest，手机端下载时能看出哪些章节有音频
        const texts = await collectPrebuiltUnits(indices, (k, total) => {
          if (k % 10 === 0) setPrebuiltStatus('正在收集句子… 第 ' + (k + 1) + ' / ' + total + ' 章', 0);
        });
        if (version !== Prebuilt.deleteVersion(target.id)) return;
        if (!texts.length) { toast('没能提取到可朗读的句子'); return; }
        setPrebuiltStatus('已收集 ' + texts.length + ' 句，正在提交到电脑端批量合成…', 0);
        const p = prebuiltParams();
        const voice = p.voice || s.ttsVoice;
        // GPT 音色首次使用需要加载模型：提交前就把提示打出来，别让用户对着 0/N 干等。
        const es = window.TTS && TTS.engineState ? TTS.engineState() : {};
        let voiceReady = null;
        if (es.gptVoiceReady && Object.prototype.hasOwnProperty.call(es.gptVoiceReady, voice)) {
          voiceReady = !!es.gptVoiceReady[voice];
        } else {
          voiceReady = (['gpt_shijuju', 'gpt_xiangzi', 'gpt_uhika'].indexOf(voice) >= 0)
            ? es.gptV4Ready : es.gptReady;
        }
        if (String(voice || '').indexOf('gpt_') === 0 && !voiceReady) {
          // 专属端口音色说「加载音色 + 音色名」，通用底座才说「加载引擎」。
          const dedicated = es.gptVoicePorts
            ? Object.prototype.hasOwnProperty.call(es.gptVoicePorts, voice)
            : (['gpt_shijuju', 'gpt_xiangzi', 'gpt_uhika'].indexOf(voice) >= 0);
          const shownName = (es.gptVoiceNames && es.gptVoiceNames[voice]) || voiceName(voice);
          const loadMsg = dedicated
            ? '正在加载音色「' + shownName + '」…（首次约 20 秒，之后自动开始预合成）'
            : '正在加载语音引擎…（首次加载约 20 秒，之后自动开始预合成）';
          setPrebuiltStatus(loadMsg, 0);
        }
        if (target !== currentBook || version !== Prebuilt.deleteVersion(target.id)) return;
        const r = await Prebuilt.start(currentBook.id, currentBook.name, voice, p.rate, texts, p.workers, true, force, priority);
        Prebuilt.rememberVoice(currentBook.id, voice);
        if (r.started) {
          const reused = Number(r.reused) || 0;
          if (!force && reused > 0) {
            toast('已有 ' + reused + ' 句合成过，本次只补做 ' + (Number(r.pending) || (r.total - reused)) + ' 句；如需用新音色全部重做请点「覆盖重做」');
          } else {
            toast('已开始' + (force ? '覆盖重做' : '补做未合成') + ' ' + r.total + ' 句（' + p.rate + '%、' + p.workers + ' 路），可继续阅读');
          }
          startPrebuiltPoll();
        } else if (Number(r.appended) > 0) {
          // 运行中又勾选了新章节：服务端已把新句子并入同一队列，继续轮询同一任务即可。
          toast(r.priority
            ? ('已把 ' + r.appended + ' 句优先加入队列，接下来先合成你勾选的章节')
            : ('已把 ' + r.appended + ' 句新勾选内容加入当前预合成队列，接着合成'));
          startPrebuiltPoll();
        } else {
          toast('预合成正在进行中');
          startPrebuiltPoll();
        }
      } catch (e) {
        toast('预合成启动失败：' + (e && e.message ? e.message : e));
        setPrebuiltStatus('预合成启动失败：' + (e && e.message ? e.message : e), 0);
      }
    };
    const startBtn = $('#btn-prebuilt-start');
    if (!remote && startBtn) startBtn.onclick = () => startPrebuilt(false);
    const overwriteBtn = $('#btn-prebuilt-overwrite');
    if (!remote && overwriteBtn) overwriteBtn.onclick = () => startPrebuilt(true);
    const cancelBtn = $('#btn-prebuilt-cancel');
    if (!remote && cancelBtn) cancelBtn.onclick = async () => {
      if (!currentBook) return;
      const s = Settings.get();
      // 先查有没有真正在跑的任务：状态条亮着不代表服务端在合成（可能是 done 残留）。
      // 没任务时明确告知，不发空取消请求，避免"点了没反应"的错觉。
      let active = false;
      try {
        const st = await Prebuilt.status(currentBook.id, s.ttsVoice);
        active = st && (st.state === 'running' || st.state === 'cancelling' || st.engineLoading);
        if (!active && st) {
          // 当前音色查不到在跑的，再扫一眼这本书其它音色有没有在跑。
          const base = (s.localAiUrl || 'http://127.0.0.1:8766').replace(/\/+$/, '');
          const r = await fetch(base + '/prebuilt/jobs', { cache: 'no-store' });
          const data = r.ok ? await r.json() : null;
          active = !!(data && (data.jobs || []).some(j =>
            j && String(j.bookId) === String(currentBook.id) &&
            (j.state === 'running' || j.state === 'cancelling')));
        }
      } catch (e) { /* 服务连不上就按 status 结果走，不再默认当成有任务 */ }
      if (!active) {
        toast('当前没有在跑的预合成任务，无需取消');
        refreshPrebuiltStatus();
        return;
      }
      // 按书取消全部音色：用户点「取消」时未必记得当初选的是哪个音色，
      // 只取消 s.ttsVoice 会漏掉真正在跑的另一个音色（实测新旧两个音色一起合成）。
      await Prebuilt.cancel(currentBook.id, '');
      toast('已取消本书所有音色的预合成');
      refreshPrebuiltStatus();
    };
    const refreshBtn = $('#btn-prebuilt-refresh');
    if (refreshBtn) refreshBtn.onclick = async () => {
      Prebuilt.invalidateManifests();
      refreshPrebuiltChapterView(true);
      await refreshPrebuiltStatus();
      if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
    };
    // 手机端：只下载「当前这本书」在电脑上已合成好的音频到本机，离线可播。
    const downloadBtn = $('#btn-prebuilt-download');
    const downloadCancelBtn = $('#btn-prebuilt-download-cancel');
    if (downloadCancelBtn) downloadCancelBtn.onclick = () => {
      if (Prebuilt.cancelDownload) Prebuilt.cancelDownload();
      downloadCancelBtn.disabled = true;
      setPrebuiltStatus('正在取消下载，已下好的会保留…');
    };
    if (downloadBtn) downloadBtn.onclick = async () => {
      if (!currentBook) { toast('请先打开一本书'); return; }
      const downloadingBook = currentBook;
      if (Prebuilt.deleteStatus(currentBook.id)) return;
      const downloadVersion = Prebuilt.deleteVersion(currentBook.id);
      if (Prebuilt.resetDownloadCancel) Prebuilt.resetDownloadCancel();
      if (downloadCancelBtn) { downloadCancelBtn.disabled = false; }
      const s = Settings.get();
      setPrebuiltStatus('正在读取电脑上的预合成清单…', 0);
      let manifest;
      try {
        // 下载整本书所有音色的预合成音频（含电脑刚用诗歌剧音色做好的），
        // 不再只下载当前设置音色那一份。
        // 关键：manifestAll 在手机端只有 1.5s 超时，而大书（上万句/几 MB）的
        // /prebuilt/manifest-all 本机实测就要 1.6s+，手机加网络必超时返回 null；
        // 旧兜底 manifest() 又会优先用「记住的旧音色」按 bookId|voice 精确取清单，
        // 电脑换音色重做后旧音色清单已不存在 → 404 → 误报「电脑上还没有预合成」。
        // 状态栏显示"有"走的是 /summary（4s 超时+缓存），所以才会矛盾。
        // 改走 aggregate()：list(12s) + 逐音色清单合并，带磁盘真实音色与 hash，
        // 不依赖会超时的 manifest-all，也不被旧音色记忆带偏。
        const agg = await Prebuilt.aggregate(currentBook.id, s.ttsVoice);
        manifest = agg && agg.manifest;
        if (!manifest || !Object.keys(manifest.entries || {}).length) {
          manifest = await Prebuilt.manifestAll(currentBook.id, s.ttsVoice);
        }
      } catch (e) {
        toast('连接电脑失败：' + (e && e.message ? e.message : e));
        setPrebuiltStatus('连接电脑失败，请确认电脑阅读器正在运行。', 0);
        return;
      }
      if (!manifest || !(manifest.entries && Object.keys(manifest.entries).length)) {
        toast('这本书在电脑上还没有离线语音');
        setPrebuiltStatus('这本书在电脑上还没有离线语音。请在电脑端先预合成这本书。', 0);
        return;
      }
      // 合并清单的 voice='*'：音频按 hash 全局取，本机也按整本书统一缓存，
      // 换音色后依然能播；旧单音色清单回退时才用清单里的真实音色。
      const useVoice = manifest.voice === '*' ? '*' : (manifest.voice || s.ttsVoice);
      let pending;
      try {
        pending = await Prebuilt.pendingLocal(currentBook.id, useVoice, manifest);
      } catch (e) { pending = []; }
      if (!pending.length) {
        const total = Object.keys(manifest.entries).length;
        setPrebuiltStatus('本机已下载全部 ' + total + ' 句离线语音，可离线朗读。', 100);
        toast('当前书的离线语音已是最新');
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        return;
      }
      if (currentBook !== downloadingBook || downloadVersion !== Prebuilt.deleteVersion(currentBook.id)) return;
      downloadBtn.disabled = true;
      prebuiltDownloading = true; // 下载期间状态栏由进度独占，避免被状态刷新换成另一套分母导致数字回退
      setPrebuiltStatus('正在下载 ' + pending.length + ' 句离线语音到本机…', 0);
      try {
        const result = await Prebuilt.downloadLocal(currentBook.id, useVoice, pending, (done, total) => {
          setPrebuiltStatus('正在下载离线语音 ' + done + ' / ' + total + ' 句…', total ? Math.round(done / total * 100) : 0);
        });
        if (currentBook !== downloadingBook || downloadVersion !== Prebuilt.deleteVersion(currentBook.id)) return;
        const cached = await Prebuilt.localCount(currentBook.id, useVoice);
        const total = Object.keys(manifest.entries).length;
        if (result.cancelled) {
          setPrebuiltStatus('已取消下载，先前下好的 ' + cached + ' / ' + total + ' 句保留在本机，可离线朗读。', total ? Math.round(cached / total * 100) : 100);
          toast('已取消下载，已下好的保留');
        } else {
          setPrebuiltStatus('本机已下载 ' + cached + ' / ' + total + ' 句，可离线朗读。' +
            (result.failed ? '（失败 ' + result.failed + ' 句）' : ''), total ? Math.round(cached / total * 100) : 100);
          toast('已下载 ' + result.downloaded + ' 句离线语音' +
            (result.replaced ? '（替换更新 ' + result.replaced + ' 句）' : '') +
            (result.failed ? '，失败 ' + result.failed + ' 句' : ''));
        }
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        refreshPrebuiltDoneMarks();
        refreshPrebuiltChapterView(true);
        refreshTocPrebuilt();
      } catch (e) {
        toast('下载失败：' + (e && e.message ? e.message : e));
      } finally {
        prebuiltDownloading = false; // 下载结束（成功/失败/取消）后恢复状态刷新
        if (downloadVersion !== Prebuilt.deleteVersion(downloadingBook.id)) refreshPrebuiltStatus();
        downloadBtn.disabled = false;
        if (downloadCancelBtn) downloadCancelBtn.disabled = true;
      }
    };
    // 手机端：清掉当前书已下载到本机的预合成音频，释放空间；
    // 电脑上的预合成保留，之后还能重新下载。
    const chapterDelete = $('#btn-delete-chapter-audio');
    if (chapterDelete) chapterDelete.onclick = async () => {
      if (!currentBook || !adapter || !selectedChapters || !selectedChapters.size) {
        toast('请先勾选要删除语音的章节');
        return;
      }

      const book = currentBook, source = adapter;
      const mobile = !!window.AndroidTTS || (window.__READER_PLATFORM__ !== 'win' &&
        !(window.chrome && window.chrome.webview) && isMobileUi());
      const chapters = source.chapters;
      const indices = Array.from(selectedChapters).sort((a, b) => a - b);
      if (indices.some(i => !chapters[i])) return;
      const selected = new Set(indices);
      const titles = indices.map(i => (i + 1) + '. ' + (chapters[i].title || '未命名章节'));
      const scope = mobile ? '仅删除手机本机的下载，电脑上的语音会保留。' : '删除电脑上所选章节的所有音色。';
      const count = indices.length + ' 章';
      const ok = await window.readerConfirm('《' + book.name + '》\n' + scope + '\n将停止本书正在进行的任务。' +
        '书籍、阅读记录和未选章节共用的语音会保留。', '删除 ' + count + '离线语音？', '删除 ' + count, titles);
      if (!ok || book !== currentBook || source !== adapter) return;
      const resultLine = $('#chapter-delete-result');
      if (!await Prebuilt.beginDelete(book.id)) return;
      resultLine.textContent = '正在删除，核对共用语音…';
      chapterDelete.disabled = true;
      try {
        if (book !== currentBook || source !== adapter) return;
        const texts = new Set(), shared = new Set();
        for (const j of indices.concat(Array.from(chapters.keys()).filter(j => !selected.has(j)))) {
          const units = await getChapterUnits(j);
          if (book !== currentBook || source !== adapter) return;
          (units || []).forEach(u => u && unitVariants(u).forEach(t => {
            const text = t.trim();
            if (selected.has(j)) texts.add(text);
            else if (texts.has(text)) shared.add(text);
          }));
        }
        const n = await Prebuilt.removeChapter(book.id, indices, Array.from(texts), Array.from(shared), mobile);
        if (book !== currentBook) return;
        resultLine.textContent = count + ' · 已删除 ' + n + ' 条，保留共用语音';
        toast(resultLine.textContent);
        if (TTS.clearAudioCache) TTS.clearAudioCache();
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
      } catch (e) {
        if (book === currentBook) {
          resultLine.textContent = '删除或刷新失败：' + e.message;
          toast(resultLine.textContent);
        }
      }
      finally { Prebuilt.endDelete(book.id); chapterDelete.disabled = false; }
    };
    const deleteBtn = $('#btn-prebuilt-delete');
    if (deleteBtn) deleteBtn.onclick = async () => {
      if (!currentBook) { toast('请先打开一本书'); return; }
      const targetBook = currentBook;
      let localStat = { count: 0, bytes: 0 };
      try { if (Prebuilt.localInfo) localStat = await Prebuilt.localInfo(currentBook.id, '*'); } catch (e) { /* ignore */ }
      if (targetBook !== currentBook) return;
      const sz = Prebuilt.formatBytes ? Prebuilt.formatBytes(localStat.bytes || 0) : '0 B';
      const tip = localStat.count
        ? ('《' + currentBook.name + '》已下载到手机 ' + localStat.count + ' 句离线语音（约 ' + sz + '），确定删除？\n会停止本书下载，并尝试停止电脑合成。电脑上的语音会保留。')
        : ('《' + currentBook.name + '》本机没有离线语音，无需删除。');
      if (!localStat.count && !prebuiltDownloading) { toast(tip); return; }
      if (!await window.readerConfirm(localStat.count ? tip : '停止下载并清理本书离线语音？', '删除整本书的本机语音？') || targetBook !== currentBook) return;
      if (!await Prebuilt.beginDelete(targetBook.id)) return;
      deleteBtn.disabled = true;
      try {
        const r = await Prebuilt.removeLocal(targetBook.id);
        if (TTS.clearAudioCache) TTS.clearAudioCache();
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        const delMsg = r.removed ? ('已从本机删除离线语音 ' + r.removed + ' 句（' + Prebuilt.formatBytes(r.bytes) + '），电脑上的仍保留')
                        : '这本书没有本机离线语音';
        toast(delMsg);
      } catch (e) {
        toast('删除失败：' + (e && e.message ? e.message : e));
      } finally {
        Prebuilt.endDelete(targetBook.id);
        deleteBtn.disabled = false;
      }
    };
    // 电脑端：删除当前书在电脑上的全部预合成音频（所有音色），书本身保留。
    // 删完自动刷新状态/正文标记，可随时用「补做未合成」重新生成。
    const deleteDesktopBtn = $('#btn-prebuilt-delete-desktop');
    if (deleteDesktopBtn) deleteDesktopBtn.onclick = async () => {
      if (!currentBook) { toast('请先打开一本书'); return; }
      const targetBook = currentBook;
      if (!await window.readerConfirm('删除《' + currentBook.name + '》在电脑上的全部离线语音（含所有音色）？\n会停止本书的合成任务，书本身会保留。', '删除整本书的电脑语音？') || targetBook !== currentBook) return;
      if (!await Prebuilt.beginDelete(targetBook.id)) return;
      deleteDesktopBtn.disabled = true;
      try {
        const r = await Prebuilt.removeRemote(targetBook.id);
        if (TTS.clearAudioCache) TTS.clearAudioCache();
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        const deleted = r && Number(r.deleted) ? r.deleted : 0;
        toast(deleted ? ('已删除电脑上这本书的离线语音 ' + deleted + ' 个音色' +
                (r.bytes ? '（释放 ' + Prebuilt.formatBytes(r.bytes) + '）' : '')) : '这本书在电脑上没有离线语音');
      } catch (e) {
        toast('删除失败：' + (e && e.message ? e.message : e));
      } finally {
        Prebuilt.endDelete(targetBook.id);
        deleteDesktopBtn.disabled = false;
      }
    };
    refreshPrebuiltStatus();
  }

  // AI 面板折叠块做成手风琴：展开一个自动合上其它。
  // 标题固定在内容上方（举牌子），面板本身不滚动，只需在展开状态变化后
  // 重算内容区高度，让展开块的内容始终在可视区内独立滚动。
  function bindAiAccordion() {
    const panel = document.querySelector('.panel[data-panel="ai"]');
    if (!panel) return;
    watchAiTopHeight();
    // 朗读控制标签不参与手风琴：点开后不自动合上，也不合掉别的块，用户要能一直看着控制区。
    // 它单独记忆展开状态；只有「预合成 / 朗读设置」两块仍互斥。
    const control = panel.querySelector('#tts-control-fold');
    const blocks = Array.prototype.slice.call(panel.querySelectorAll('details'))
      .filter(d => d !== control);
    if (control) {
      // 朗读控制标签独立于状态条：用它自己的 summary 开合，点开不自动合上、记忆状态。
      try { control.open = localStorage.getItem('reader.ttsControl.open') === '1'; } catch (e) { /* ignore */ }
      control.addEventListener('toggle', () => {
        try { localStorage.setItem('reader.ttsControl.open', control.open ? '1' : '0'); } catch (e) { /* ignore */ }
        requestAnimationFrame(updateAiTopHeight);
      });
    }
    // 点状态条 = 展开/收起紧跟在它自己下面的当前句详情框（不再是朗读控制标签）。
    // 详情框只跟随状态条位置，全文完整显示；展开状态单独记忆。
    const bar = $('#ai-activity-bar');
    const detail = $('#ai-current-detail');
    if (bar && detail) {
      let detailOpen = false;
      try { detailOpen = localStorage.getItem('reader.aiDetail.open') === '1'; } catch (e) { /* ignore */ }
      const setDetailOpen = (v) => {
        detail.classList.toggle('is-open', v);
        bar.classList.toggle('is-expanded', v);
        requestAnimationFrame(updateAiTopHeight);
      };
      setDetailOpen(detailOpen);
      bar.onclick = () => {
        detailOpen = !detail.classList.contains('is-open');
        try { localStorage.setItem('reader.aiDetail.open', detailOpen ? '1' : '0'); } catch (e) { /* ignore */ }
        setDetailOpen(detailOpen);
      };
    }
    renderAiActivity();
    if (blocks.length < 2) return;
    blocks.forEach(d => {
      d.addEventListener('toggle', () => {
        if (!d.open) return;
        blocks.forEach(other => { if (other !== d && other.open) other.open = false; });
        requestAnimationFrame(updateAiTopHeight);
      });
    });
  }

  function bindRemotePrebuilt() {
    const startBtn = $('#btn-prebuilt-start');
    const cancelBtn = $('#btn-prebuilt-cancel');
    const overwriteBtn = $('#btn-prebuilt-overwrite');
    startBtn.textContent = '电脑补做未合成';
    overwriteBtn.textContent = '电脑覆盖重做';
    cancelBtn.textContent = '取消电脑任务';
    const submit = async force => {
      if (!currentBook || !adapter) { toast('请先在书架打开这本书'); return; }
      if (!Sync.base() && location.protocol === 'file:') { toast('请先在同步面板填电脑地址'); return; }
      const target = currentBook, source = adapter;
      if (Prebuilt.deleteStatus(target.id)) { toast('本书离线语音正在删除中'); return; }
      const version = Prebuilt.deleteVersion(target.id);
      const changed = () => target !== currentBook || source !== adapter || version !== Prebuilt.deleteVersion(target.id);
      const chapters = source.chapters || [];
      const indices = selectedChapters
        ? Array.from(selectedChapters).sort((a, b) => a - b)
        : chapters.map((_, i) => i);
      if (!indices.length) { toast('请先选择章节，或点「全选」'); return; }
      const priority = indices.length < chapters.length;
      const p = prebuiltParams();
      const voice = p.voice || await resolveRemoteVoice(target.id, Settings.get().ttsVoice);
      if (changed()) return;
      if (force) {
        const name = voiceName(voice);
        const titles = indices.map(i => (i + 1) + '. ' + (chapters[i]?.title || '未命名章节'));
        const ok = await window.readerConfirm('电脑将用「' + name + '」、语速 ' + p.rate +
          '% 重新合成《' + target.name + '》所选章节。同音色也会重做，成功后替换电脑上的对应音频。',
          '覆盖重做 ' + indices.length + ' 章？', '覆盖重做', titles);
        if (!ok || changed()) return;
      }
      const note = $('#remote-prebuilt-status');
      if (note) note.textContent = '正在从本书收集句子…';
      let texts;
      try {
        texts = await collectPrebuiltUnits(indices, (k, total) => {
          if (k % 10 === 0 && note) note.textContent = '正在收集句子… ' + (k + 1) + ' / ' + total + ' 章';
        });
      } catch (e) { toast('收集句子失败：' + (e && e.message ? e.message : e)); return; }
      if (changed()) return;
      if (!texts.length) { toast('没能从这本书提取到可朗读的句子'); return; }
      if (note) note.textContent = '正在提交 ' + texts.length + ' 句到电脑（' + voice + '、语速 ' + p.rate + '%、' + p.workers + ' 路）…';
      setPrebuiltStatus('正在提交到电脑批量合成…', 0);
      try {
        const r = await Prebuilt.start(target.id, target.name, voice, p.rate, texts, p.workers, true, force, priority);
        Prebuilt.rememberVoice(target.id, voice);
        remotePrebuiltActive = true;
        remotePrebuiltBookId = target.id;
        remotePrebuiltBookName = target.name;
        if (note) note.textContent = '《' + String(target.name).slice(0, 12) + '》 电脑已收到任务（共 ' + (r.total || texts.length) + ' 句），正在准备合成…可以锁屏离开。';
        toast(r.started ? ('电脑已收到并开始预合成 ' + r.total + ' 句') : '电脑已收到：这本书正在合成中');
        startPrebuiltPoll(true, remotePrebuiltBookId, remotePrebuiltBookName);
      } catch (e) {
        const msg = (e && e.message ? e.message : String(e));
        if (note) note.textContent = '电脑没收到任务：' + msg + '（请确认电脑阅读器正在运行、地址正确）';
        toast('远程预合成失败：' + msg);
        setPrebuiltStatus('远程预合成提交失败：' + msg, 0);
      }
    };
    const run = async force => {
      if (startBtn.disabled || overwriteBtn.disabled) return;
      startBtn.disabled = overwriteBtn.disabled = true;
      try { await submit(force); }
      finally { startBtn.disabled = overwriteBtn.disabled = false; }
    };
    startBtn.onclick = () => run(false);
    overwriteBtn.onclick = () => run(true);
    if (cancelBtn) cancelBtn.onclick = async () => {
      if (!currentBook) return;
      const s = Settings.get();
      const voice = Prebuilt.resolvedVoice(currentBook.id, s.ttsVoice);
      await Prebuilt.cancel(currentBook.id, voice);
      remotePrebuiltActive = false;
      stopPrebuiltPoll();
      toast('已通知电脑取消预合成');
      const note = $('#remote-prebuilt-status');
      if (note) note.textContent = '已取消电脑上的预合成任务。';
      refreshPrebuiltStatus();
    };
  }

  let remoteFilterState = { keyword: '', status: 'all', folder: '__all__' };

  async function refreshRemoteList() {
    const list = $('#remote-list');
    list.innerHTML = '<div class="hint">正在获取桌面书库…</div>';
    try {
      const [remote, localBooks] = await Promise.all([Sync.listRemote(), BookStore.listBooks()]);
      const localIds = new Set(localBooks.map(book => book.id));
      const desktop = !isMobileUi();
      list.innerHTML = '';
      if (!remote.length) {
        list.innerHTML = '<div class="hint">桌面书库为空。请在电脑端点「上传全部书籍」，或重启电脑端阅读器自动补传。</div>';
        return;
      }

      // 桌面端检测「书架已删除但书库目录残留」的幽灵书，提供一键清理
      if (desktop) {
        const ghosts = remote.filter(item => !localIds.has(item.id));
        if (ghosts.length) {
          const warn = document.createElement('div');
          warn.className = 'remote-ghost-bar';
          warn.innerHTML = '<span>发现 ' + ghosts.length + ' 本书架里已没有的残留文件（手机下载页会看到它们）</span>';
          const cleanBtn = document.createElement('button');
          cleanBtn.className = 'mini-btn danger';
          cleanBtn.textContent = '一键清理残留';
          cleanBtn.onclick = async () => {
            if (!await window.readerConfirm('确定清理电脑书库里的 ' + ghosts.length + ' 本残留书？\n仅清理电脑书架里已经不存在的文件，当前书架里的书不受影响。')) return;
            cleanBtn.disabled = true;
            cleanBtn.textContent = '清理中…';
            let ok = 0;
            for (const g of ghosts) {
              try {
                await Sync.deleteRemoteBook(g.id);
                if (window.Prebuilt && Prebuilt.removeRemote) {
                  try { await Prebuilt.removeRemote(g.id); } catch (_) {}
                }
                ok += 1;
              } catch (_) {}
            }
            toast('已清理 ' + ok + ' 本残留书籍');
            refreshRemoteList();
          };
          warn.appendChild(cleanBtn);
          list.appendChild(warn);
        }
      }

      // 顶部搜索与筛选栏（解决手机端下载列表平铺难找的问题）
      const toolbar = document.createElement('div');
      toolbar.className = 'remote-toolbar';
      const searchInp = document.createElement('input');
      searchInp.type = 'search';
      searchInp.className = 'search-input remote-search';
      searchInp.placeholder = '搜索桌面书库…';
      searchInp.value = remoteFilterState.keyword;
      toolbar.appendChild(searchInp);

      const filterRow = document.createElement('div');
      filterRow.className = 'remote-filter-row';
      const statusOpts = [
        { v: 'all', label: '全部(' + remote.length + ')' },
        { v: 'pending', label: '未下载(' + remote.filter(r => !localIds.has(r.id)).length + ')' },
        { v: 'done', label: '已在书架(' + remote.filter(r => localIds.has(r.id)).length + ')' }
      ];
      statusOpts.forEach(opt => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mini-btn remote-chip' + (remoteFilterState.status === opt.v ? ' active' : '');
        b.textContent = opt.label;
        b.onclick = () => {
          remoteFilterState.status = opt.v;
          renderRemoteItems();
        };
        filterRow.appendChild(b);
      });

      const folders = window.ShelfFolders ? ShelfFolders.list() : [];
      if (folders.length) {
        const fSel = document.createElement('select');
        fSel.className = 'remote-folder-select';
        const oAll = document.createElement('option'); oAll.value = '__all__'; oAll.textContent = '全部分组'; fSel.appendChild(oAll);
        const oNone = document.createElement('option'); oNone.value = '__none__'; oNone.textContent = '未分组'; fSel.appendChild(oNone);
        folders.forEach(f => {
          const o = document.createElement('option'); o.value = f.id; o.textContent = '📁 ' + f.name; fSel.appendChild(o);
        });
        fSel.value = (remoteFilterState.folder === '__all__' || remoteFilterState.folder === '__none__' || folders.some(f => f.id === remoteFilterState.folder))
          ? remoteFilterState.folder : '__all__';
        fSel.onchange = () => { remoteFilterState.folder = fSel.value; renderRemoteItems(); };
        filterRow.appendChild(fSel);
      }
      toolbar.appendChild(filterRow);
      list.appendChild(toolbar);

      const itemsWrap = document.createElement('div');
      itemsWrap.className = 'remote-items-wrap';
      list.appendChild(itemsWrap);

      function renderRemoteItems() {
        filterRow.querySelectorAll('.remote-chip').forEach((btn, i) => {
          btn.classList.toggle('active', statusOpts[i].v === remoteFilterState.status);
        });
        const kw = remoteFilterState.keyword.trim().toLowerCase();
        const filtered = remote.filter(item => {
          const downloaded = localIds.has(item.id);
          if (remoteFilterState.status === 'pending' && downloaded) return false;
          if (remoteFilterState.status === 'done' && !downloaded) return false;
          if (kw && String(item.name || '').toLowerCase().indexOf(kw) < 0) return false;
          if (window.ShelfFolders && remoteFilterState.folder !== '__all__') {
            const fid = ShelfFolders.getBookFolder(item.id);
            if (remoteFilterState.folder === '__none__' && fid) return false;
            if (remoteFilterState.folder !== '__none__' && fid !== remoteFilterState.folder) return false;
          }
          return true;
        });
        itemsWrap.innerHTML = '';
        if (!filtered.length) {
          itemsWrap.innerHTML = '<div class="hint">当前筛选条件下没有书籍。</div>';
          return;
        }
        filtered.forEach(item => {
          const downloaded = localIds.has(item.id);
          const fid = window.ShelfFolders ? ShelfFolders.getBookFolder(item.id) : '';
          const folderObj = fid && window.ShelfFolders ? ShelfFolders.getById(fid) : null;
          const row = document.createElement('div');
          row.className = 'list-item';
          row.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
          row.querySelector('.item-title').textContent = item.name;
          row.querySelector('.item-sub').textContent =
            String(item.type || '').toUpperCase() + ' · ' + formatSize(item.size) +
            (folderObj ? (' · 📁 ' + folderObj.name) : '') +
            (downloaded ? ' · 已在书架' : '');
          const button = document.createElement('button');
          button.className = 'item-action';
          button.textContent = downloaded ? '打开' : '下载';
          button.onclick = async event => {
            event.stopPropagation();
            if (!downloaded) {
              button.disabled = true;
              button.textContent = '下载中…';
              toast('正在下载《' + item.name + '》到本机…');
            }
            try {
              if (!downloaded) {
                await Sync.downloadBook(item);
                const saved = await BookStore.getBook(item.id);
                if (!saved || saved.id !== item.id || !saved.data) {
                  throw new Error('书已下载但没能写入本地书架');
                }
                const search = $('#book-search');
                if (search) search.value = '';
                await renderLibrary();
                if (!isMobileUi()) showPanel('library');
                const total = (await BookStore.listBooks()).length;
                toast('已下载《' + item.name + '》并放入书架（书架现有 ' + total + ' 本）');
                refreshRemoteList();
              } else {
                await openBook(item.id);
              }
            } catch (e) {
              toast('操作失败：' + e.message);
              if (!downloaded) { button.disabled = false; button.textContent = '下载'; }
            }
          };
          const remove = document.createElement('button');
          remove.className = 'item-action danger';
          remove.textContent = '删除';
          remove.onclick = async event => {
            event.stopPropagation();
            if (!await window.readerConfirm('从电脑书库删除《' + item.name + '》？\n电脑上的预合成会一起删除，本机已下载的书架副本会保留。')) return;
            try {
              await Sync.deleteRemoteBook(item.id);
              if (window.Prebuilt && Prebuilt.removeRemote) {
                try { await Prebuilt.removeRemote(item.id); }
                catch (e) { toast('电脑预合成清理失败：' + (e && e.message ? e.message : e)); }
              }
              await refreshRemoteList();
              toast('已从电脑书库删除《' + item.name + '》');
            } catch (e) { toast('删除失败：' + e.message); }
          };
          row.appendChild(button);
          row.appendChild(remove);
          itemsWrap.appendChild(row);
        });
      }

      searchInp.addEventListener('input', () => {
        remoteFilterState.keyword = searchInp.value;
        renderRemoteItems();
      });
      renderRemoteItems();
    } catch (e) {
      list.innerHTML = '<div class="hint">未连接到桌面端，请填写地址并测试连接。</div>';
    }
  }

  // 「仅朗读本页」：按当前屏幕可见句子算出朗读队列里的结束下标。
  // 可见文本走各格式自己的口径（TXT/EPUB/PDF 分别处理滚动与分页），
  // 只认整句都落在屏幕里的单元；屏幕边缘被截断的半句不算，避免提前停。
  async function applyTtsPageScope(fromIndex) {
    if (!window.TTS || !TTS.setScopeEnd) return;
    if (!Settings.get().onlyCurrentChapter) { TTS.setScopeEnd(-1); return; }
    const st = TTS.state();
    const total = st.total || 0;
    if (!total || !adapter || !adapter.getVisibleText) { TTS.setScopeEnd(-1); return; }
    let visible = '';
    try { visible = await adapter.getVisibleText(); } catch (e) { visible = ''; }
    const norm = s => String(s || '').replace(/\s+/g, '');
    const vis = norm(visible);
    const base = Math.max(0, fromIndex == null ? st.index : fromIndex);
    let end = -1;
    const cap = Math.min(total, currentUnits ? currentUnits.length : total);
    for (let i = base; i < cap; i += 1) {
      const u = currentUnits[i];
      const text = norm(u && u.text);
      if (!text) continue;
      if (vis.indexOf(text) >= 0) end = i;
      else if (end >= 0) break;
    }
    // 若屏幕可见文本没匹配到任何句子（例如 EPUB iframe 刚切页未稳定），绝不夹成 scopeEnd=base（会变成每读 1 句就停！）
    TTS.setScopeEnd(end >= base ? end : -1);
  }

  // 播放/暂停切换：朗读中→暂停，暂停中→继续，未朗读→从选区或当前句开始。
  // 按钮点击与空格键共用，避免两处状态判定不一致。
  async function toggleTtsPlayPause() {
    const st = TTS.state();
    if (st.playing && !st.paused) { setTtsButtons('pause'); TTS.pause(); return; }
    if (st.playing && st.paused) { setTtsButtons('play'); TTS.resume(); return; }
    setTtsButtons('play');
    // 主朗读按钮和空格键一律从当前位置/书开头读，绝不自动跟随选区，避免误触。
    // 只有明确点正文上方「▶ 从这里朗读」浮标才会从选中位置开始。
    // 默认仍从当前章第一句起读；只有「跳到最后已读」/开书恢复主动设过当前句时，
    // 才从那句继续，和正文高亮的那句保持一致。
    const startIndex = pendingTtsStartIndex >= 0 ? pendingTtsStartIndex : 0;
    pendingTtsStartIndex = -1;
    if (TTS.seek) TTS.seek(startIndex);
    if (adapter && adapter.highlight && currentUnits && currentUnits.length) {
      const u = currentUnits[startIndex] || null;
      const local = u ? (u.localIndex !== undefined ? u.localIndex : u.index) : startIndex;
      try { await adapter.highlight(local, false, u ? u.text : undefined); } catch (e) { /* ignore */ }
    }
    await applyTtsPageScope(startIndex);
    TTS.play();
  }

  // 朗读面板「上一句 / 下一句」：在队列里移动一句并直接从那句朗读。
  // EPUB 一章跨多页时 by sentence 定位会自动翻到对应页（见 ensureUnitVisible）。
  function stepTts(dir) {
    const st = TTS.state();
    const total = st.total || 0;
    if (!total) { toast('请先打开一本书'); return; }
    const base = st.index || 0;
    const target = Math.max(0, Math.min(total - 1, base + dir));
    if (target === base) { toast(dir < 0 ? '已经是第一句' : '已经是最后一句'); return; }
    setTtsButtons('play');
    TTS.jumpTo(target);
    refreshStepButtons();
  }

  function refreshStepButtons() {
    const st = TTS.state && TTS.state();
    const total = (st && st.total) || 0;
    const idx = (st && st.index) || 0;
    const prev = $('#tts-prev'), next = $('#tts-next');
    if (prev) prev.disabled = !total || idx <= 0;
    if (next) next.disabled = !total || idx >= total - 1;
  }

  function bindTts() {
    let ttsFollowSeq = 0;
    TTS.installNativeListeners();
    TTS.setCallbacks({
      onStart(unit, index) {
        markUserAction(); // 正在朗读算本机活动，跟随要等停下来
        const total = TTS.state().total || 1;
        // 活动提示条：记录当前朗读句，展开标签即可看到具体文本
        ttsCurIndex = index; ttsCurTotal = total;
        // 章内句序（朗读队列跨章时 index 是全书序号，localIndex 才是本章第几句）
        ttsCurLocal = unit && Number.isFinite(unit.localIndex) ? unit.localIndex : -1;
        ttsCurLocalTotal = unit && Number.isFinite(unit.localTotal) ? unit.localTotal : -1;
        ttsCurChapter = unit && Number.isFinite(unit.chapter) ? unit.chapter
          : (adapter ? adapter.chapterIndex : -1);
        ttsCurrentText = unit && unit.text ? unit.text : '';
        // 每读一句主动同步一次缓存池：命中缓存的句子不会重新入队，
        // 光靠 onSynthQueue 会漏掉「消费掉一句、备货数减一」的变化。
        if (window.TTS && TTS.cacheStatus) {
          ttsCache = TTS.cacheStatus();
          renderAiActivity();
        }
        setTtsButtons('play');
        const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = Math.round((index / total) * 100) + '%';
        if (adapter && adapter.highlight) {
          const seq = ++ttsFollowSeq;
          const isStale = () => seq !== ttsFollowSeq || !TTS.state().playing;
          const local = unit.localIndex !== undefined ? unit.localIndex : unit.index;
          const targetChapter = Number.isFinite(unit.chapter) ? unit.chapter : adapter.chapterIndex;
          (async () => {
            try {
              let jumpedView = false;
              // 1. 若用户手动切到了别的章，先平稳切回语音正在读的那一章
              if (adapter.chapterIndex !== targetChapter && adapter.goToChapter) {
                await adapter.goToChapter(targetChapter);
                if (isStale()) return;
                if (adapter.refreshReadMarks) { try { adapter.refreshReadMarks(); } catch (e) {} }
                jumpedView = true;
              }
              // 2. EPUB 若不在目标物理页，一步直达目标物理页（不再逐页步进乱飞）
              if (adapter.ensureUnitVisible) {
                const switched = await adapter.ensureUnitVisible(unit, isStale);
                if (isStale()) return;
                if (switched) jumpedView = true;
              }
              // 3. 跨章/跨页时传 instant=true 重建基准，确保平稳落到当前句
              await adapter.highlight(local, jumpedView, unit.text);
              if (isStale()) return;
              renderLocation();
              syncTocActive();
            } catch (e) { /* ignore */ }
          })();
        } else {
          syncTocActive();
        }
      },
      // 当前句播放进度：按页模式下长句跨两页时，读到「进入下一页的那个字」就提前翻页，
      // 不必等整句读完再翻。进度来自音频播放时间比，倍速时同样准确；无进度渠道不触发。
      onProgress(ratio) {
        if (!adapter || Settings.get().mode !== 'page') return;
        // EPUB 的页是 iframe 横向滚动，和 TXT 的 locations 页码体系不同，
        // 走专用 progressPage（按朗读进度滚动 .epub-container）。
        if (typeof adapter.progressPage === 'function') { adapter.progressPage(ratio); return; }
        if (typeof adapter.pageForRatio !== 'function') return;
        const target = adapter.pageForRatio(ratio);
        if (target == null) return;
        const advance = adapter.pageAdvance || 1;
        const cur = Math.floor((adapter.page || 0) / advance) * advance;
        if (target > cur && target <= adapter.pageCount - 1 && !chapterTurning) {
          adapter.goToPage(target);
          renderLocation();
        }
      },
      onEnd(unit, index) {
        const local = unit.localIndex !== undefined ? unit.localIndex : unit.index;
        // 读完的句子直接在正文上用荧光笔标记，不再占用左侧列表
        if (adapter && adapter.markRead) adapter.markRead(local, unit.text);
        // 持久化：下次打开同一本书、同一章时恢复已读高亮与句级进度
        if (currentBook && window.ReadMarks) {
          const chapter = (unit.chapter !== undefined) ? unit.chapter : (adapter ? adapter.chapterIndex : 0);
          ReadMarks.mark(currentBook.id, chapter, local, unit.text);
          scheduleSave(true);
          // 朗读中每 10 秒刷新一条历史（不增加次数），手机同步后马上能看到“AI朗读中”。
          const loc = adapter && adapter.getLocationSync ? adapter.getLocationSync() : {};
          if (window.ReadingHistory && ReadingHistory.touch(currentBook.id, currentBook.name, loc, 'tts', 'AI朗读中', 10000)) {
            if (document.body.dataset.panel === 'history') renderHistory();
          }
        }
      },
      // 队列读到章边界：切章并定位到章内对应句，目录高亮同步；下一章音频已在缓存中
      onChapterBoundary: async (chapter, globalIndex, localIndex) => {
        if (!adapter) return;
        if (adapter.chapterIndex !== chapter) {
          await adapter.goToChapter(chapter);
          // 跨章时上一章末句/本章首句的 onEnd 可能在 DOM 切换前触发，markRead 打空。
          // 切章完成后按持久化记录重套一遍荧光，保证下一章第一句也能标为已读。
          if (adapter.refreshReadMarks) {
            try { adapter.refreshReadMarks(); } catch (e) { /* ignore */ }
          }
          // 不在这里额外 highlight：紧接着 speakCurrent()→onStart 会用
          // highlight(local, false, unit.text) 定位新章第一句（见 onStart），
          // 和「点下一页/重新点一句读第一句」走完全相同的一条路径。
          // 之前这里多一次 highlight(localIndex, true) 会先把章节锚点/大框
          // 设成新章的，导致 onStart 那次被当成「同章连续朗读」走相对跟随，
          // 承接上一章尾部的偏移，看着像上一页尾部没解开。
          updateLocation();
        }
      },
      // 缓存池/合成队列变化：把真实备货状态交给详情框显示
      onSynthQueue(info) {
        ttsCache = info && typeof info === 'object'
          ? info
          : { ready: 0, nextText: '', synthText: String(info || '') };
        renderAiActivity();
      },
      onStatus(status) {
        if (status === '已停止') releaseBoost();
        // 活动提示条：朗读状态（含加载引擎/正在读第几句）汇总后显示
        setTtsActivity(status);
        // 末尾抬升只在朗读期间存在：停止/暂停/读完立即清零，回到原生滚动。
        const speaking = String(status).indexOf('朗读中') === 0;
        if (!speaking && window.readerFollowReset) window.readerFollowReset();
        // 朗读停止/暂停后撤掉 epub.js 归零保护窗，避免挡住换章、切书时正常的回到章首。
        if (/停止|暂停/.test(String(status))) window.__ttsFollowUntil = 0;
        // 重新开始朗读：解除「退出朗读模式」时设的标记抑制，已读/预合成标记恢复正常显示。
        if (String(status).indexOf('朗读中') === 0 && document.body) {
          document.body.dataset.ttsExited = '';
          document.body.dataset.voiceMarks = '1';
        }
        syncMarksVisibility();
        // 单一数据源：播放按钮/图标/悬浮条/媒体会话统一以 TTS.state() 的真实播放状态为准，
        // 彻底避免切章、翻页、关书、换书等只调 TTS.stop() 时图标仍卡在「暂停/朗读中」。
        const ttsState = TTS.state ? TTS.state() : null;
        if (ttsState) {
          const nextMode = !ttsState.playing ? 'stop' : (ttsState.paused ? 'pause' : 'play');
          const toggleEl = $('#tts-playpause');
          const curIsStop = toggleEl && !toggleEl.classList.contains('active');
          if (nextMode !== 'stop' || !curIsStop || status === '已停止' || status === '已完成') {
            setTtsButtons(nextMode);
          }
        } else {
          if (status === '已暂停') setTtsButtons('pause');
          else if (status === '已停止' || status === '已完成') setTtsButtons('stop');
          else if (String(status).indexOf('朗读中') === 0) setTtsButtons('play');
        }
      },
      // 非致命提示（如 AI 语音失败改用系统语音）弹窗告知，不塞进状态栏挤乱 UI
      onNotice(message) {
        toast(message);
      },
      onFinish() {
        // 勾选「仅朗读本页」：不管队列里有没有后面的句子，读完当前页就停。
        if (Settings.get().onlyCurrentChapter) {
          setTtsActivity('本页已读完');
          const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '100%';
          setTtsButtons('stop');
          toast('当前页已读完，已按设置停止');
          return;
        }
        // 队列只预载到下一章；读完若还有后续章节，自动跳过空章继续构建队列接着读
        if (autoContinue && adapter && adapter.chapterIndex + 1 < adapter.chapters.length) {
          (async () => {
            let nextCh = adapter.chapterIndex + 1;
            while (nextCh < adapter.chapters.length) {
              await adapter.goToChapter(nextCh);
              await refreshTtsUnits();
              updateLocation();
              if (TTS.state().total > 0) {
                TTS.play();
                return;
              }
              nextCh += 1;
            }
            setTtsActivity('已完成');
            const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '100%';
            setTtsButtons('stop');
            toast('朗读完成');
          })().catch(err => {
            toast('继续朗读失败：' + (err && err.message ? err.message : err));
            setTtsButtons('stop');
          });
          return;
        }
        setTtsActivity('已完成');
        const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '100%';
        setTtsButtons('stop');
        toast('朗读完成');
      },
      onError(message) {
        toast(message);
        setTtsActivity('出错');
        setTtsButtons('stop');
      }
    });

    // 缓存最近一次选区位置：桌面端只给「▶ 从这里朗读」浮标用，
    // 主朗读按钮/空格键不会读取它，避免误触跳到选中的句子。
    const selectionBtn = $('#selection-read-btn');
    let cachedSelectionIndex = -1;
    let cachedSelectionTime = 0;

    function hideSelectionButton() {
      if (selectionBtn) selectionBtn.style.display = 'none';
    }

    function clearCurrentSelection() {
      try {
        const doc = adapter && adapter.contentDocument && adapter.contentDocument();
        if (doc && doc.getSelection) doc.getSelection().removeAllRanges();
      } catch (e) { /* ignore */ }
      try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch (e) { /* ignore */ }
    }

    // 从最近选中的文字开始；没有有效选区时返回 false，由调用方正常播放。
    // 只有明确点「▶ 从这里朗读」浮标（fromButton=true）才允许桌面端起读。
    // 优先用缓存，因为点击按钮时浏览器可能已经清空了真实选区。
    async function startFromSelection(fromButton) {
      if (!isMobileUi() && !fromButton) return false;
      let index = -1;
      if (cachedSelectionIndex >= 0 && Date.now() - cachedSelectionTime < 60000) {
        index = cachedSelectionIndex;
      } else {
        let info = null;
        try { info = adapter && adapter.findSelectionIndex && adapter.findSelectionIndex(); } catch (e) { /* ignore */ }
        if (info && info.index >= 0) index = info.index;
      }
      cachedSelectionIndex = -1;
      hideSelectionButton();
      if (index < 0) return false;
      // 选区给的是页内 data-tts 序号，映射要在刷新整章队列之后做（见 startFromUnitIndex）。
      let text = '';
      try {
        const d = adapter && adapter.contentDocument && adapter.contentDocument();
        if (d && info && window.ReadAdapters && ReadAdapters.getUnitText) {
          text = ReadAdapters.getUnitText(d, info.index);
        } else {
          const unit = d && info && d.querySelector('.tts-unit[data-tts="' + info.index + '"]');
          text = unit ? unit.textContent : '';
        }
      } catch (e) { /* ignore */ }
      return startFromUnitIndex(index, '已从选中位置开始朗读', { index, text });
    }

    // 复制菜单的「从这里朗读」：用弹出菜单时缓存的选区索引起读，不依赖浮标是否出现。
    window.readerCopyMenuReadHere = async info => {
      if (!info || info.index < 0) return false;
      return startFromUnitIndex(info.index, '已从选中位置开始朗读', { index: info.index, text: info.text || '' });
    };

    // 按正文句子索引开始朗读。EPUB 换章后朗读单元会重建，先同步一次再跳，
    // 否则会出现“从选中处点朗读却从头开始”。
    async function startFromUnitIndex(target, message, localInfo) {
      try { await refreshTtsUnits(); } catch (e) { /* ignore */ }
      // EPUB 一章跨多个 spine 文件时，data-tts 是页内序号；必须等整章队列刷新后
      // 再按当前页起点/文本换算成整章序号，否则刚翻页时会落到前面几页。
      if (localInfo && adapter && adapter.globalUnitIndex) {
        target = adapter.globalUnitIndex(localInfo.index, localInfo.text);
      }
      const total = (TTS.state && TTS.state().total) || 0;
      if (!total || target >= total) return false;
      clearCurrentSelection();
      hideSelectionButton();
      // 点另一句起读：让新句以自己当前的屏幕位置立跟随基准，
      // 别被当成上一句的连续朗读拉到旧句位置。
      if (window.readerTtsRebase) window.readerTtsRebase();
      await applyTtsPageScope(target);
      TTS.jumpTo(target);
      toast(message || '已从该句开始朗读');
      return true;
    }

    // 文本选中后显示「▶ 从这里朗读」浮标（仅桌面 AI 朗读面板内）。
    // 只有点这个浮标才会从选区开始；点主朗读按钮/空格键不会读取选区缓存。
    // 手机端不显示浮标，但仍缓存位置（顶部朗读按钮可用；点句子另有直接起读）。
    window.readerOnSelection = () => {
      setTimeout(() => {
        if (!selectionBtn) return;
        // 无条件缓存最近一次框选锚点（页内 data-tts 序号 + 文本 + 章），供
        // 「选中句之后设为未读」在选区被切面板/触摸清掉后仍能定位。
        // 这里不依赖当前是不是 AI 面板：用户常在「阅读」态框选后再切去点按钮。
        let anchorInfo = null;
        try { anchorInfo = adapter && adapter.findSelectionIndex && adapter.findSelectionIndex(); } catch (e) { /* ignore */ }
        if (anchorInfo && anchorInfo.index >= 0) {
          window.readerSelectionAnchor = {
            index: anchorInfo.index,
            text: anchorInfo.text || '',
            chapter: adapter ? adapter.chapterIndex : -1,
            time: Date.now()
          };
        }
        if (isMobileUi()) {
          let m = null;
          try { m = adapter && adapter.findSelectionIndex && adapter.findSelectionIndex(); } catch (e) { /* ignore */ }
          if (m && m.index >= 0) { cachedSelectionIndex = m.index; cachedSelectionTime = Date.now(); }
          return;
        }
        const panel = document.querySelector('.panel[data-panel="ai"]');
        if (!panel || !panel.classList.contains('active')) {
          cachedSelectionIndex = -1;
          hideSelectionButton();
          return;
        }
        let info = null;
        try { info = adapter && adapter.findSelectionIndex && adapter.findSelectionIndex(); } catch (e) { /* ignore */ }
        if (info && info.index >= 0 && info.rect && info.rect.width > 0) {
          cachedSelectionIndex = info.index;
          cachedSelectionTime = Date.now();
          // 先显示再量真实宽度（按钮宽度随文字/字号变化，硬编码会越界）
          selectionBtn.style.display = 'block';
          const bw = selectionBtn.offsetWidth || 120;
          const bh = selectionBtn.offsetHeight || 30;
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const center = info.rect.left + Math.min(info.rect.width, vw) / 2;
          const left = Math.max(8, Math.min(vw - bw - 8, center - bw / 2));
          let top = info.rect.top - bh - 8;
          if (top < 8) top = info.rect.top + (info.rect.height || 0) + 8;
          top = Math.max(8, Math.min(vh - bh - 8, top));
          selectionBtn.style.left = left + 'px';
          selectionBtn.style.top = top + 'px';
        } else {
          hideSelectionButton();
        }
      }, 40);
    };
    document.addEventListener('mouseup', window.readerOnSelection);
    document.addEventListener('touchend', window.readerOnSelection);

    if (selectionBtn) {
      // 阻止 mousedown 默认行为，避免点击按钮时选区先被清掉
      selectionBtn.addEventListener('mousedown', e => e.preventDefault());
      selectionBtn.onclick = () => {
        startFromSelection(true).catch(() => {});
      };
      // 点浮标以外任何地方就收起它（不清选区，保留起读能力）。
      document.addEventListener('mousedown', e => {
        if (selectionBtn.style.display === 'none') return;
        if (e.target === selectionBtn || selectionBtn.contains(e.target)) return;
        hideSelectionButton();
      }, true);
      document.addEventListener('touchstart', e => {
        if (selectionBtn.style.display === 'none') return;
        if (e.target === selectionBtn || selectionBtn.contains(e.target)) return;
        hideSelectionButton();
      }, true);
    }

    // 记录主文档触摸拖动时间，防止拖动带下划线的句子后松手误触点句起读把页面拉回
    (function trackMainTouchDrag() {
      let sx = 0, sy = 0;
      document.addEventListener('touchstart', e => {
        if (e.touches && e.touches.length === 1) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }
      }, { passive: true, capture: true });
      document.addEventListener('touchmove', e => {
        if (!e.touches || e.touches.length !== 1) return;
        if (Math.abs(e.touches[0].clientX - sx) > 10 || Math.abs(e.touches[0].clientY - sy) > 10) {
          window.__readerLastTouchDragAt = Date.now();
        }
      }, { passive: true, capture: true });
    })();

    // 手机端没有键盘/右键，点正文里的句子就能从那句开始朗读。
    // 正文句子都带 data-tts 索引；抽屉侧栏里的按钮不作处理。
    window.readerOnUnitTap = event => {
      if (!isMobileUi()) return;
      // 刚发生过触摸拖动（如在带下划线的句子上滑动翻页/滚动）：绝不误触发点句起读
      if (Date.now() - (window.__readerLastTouchDragAt || 0) < 400) return;
      // 点「阅读」退出朗读后不再因点句子重新起读；只有显式朗读按钮/选区浮标能开始。
      if (document.body && document.body.dataset.ttsExited === '1') return;
      const el = event.target && event.target.closest ? event.target.closest('.tts-unit[data-tts]') : null;
      if (!el) return;
      const localIndex = Number(el.getAttribute('data-tts'));
      if (!Number.isFinite(localIndex)) return;
      const unitRoot = el.ownerDocument || document;
      const fullUnitText = (window.ReadAdapters && ReadAdapters.getUnitText)
        ? (ReadAdapters.getUnitText(unitRoot, localIndex) || el.textContent)
        : el.textContent;
      // 点读只认带下划线（已预合成/已下载、有本地音频）的句子，和绿线严格绑定：
      // 没下划线的句子点了会走慢速实时合成，用户要的是「有音频的才点得动」。
      // 用文本集合判断而不是 DOM class：正文页 panel=reader 会把 pb-done 类移除，
      // 但集合保留着（见 setPrebuiltDone），点读照常能识别哪句有音频。
      if (window.ReadAdapters && ReadAdapters.hasPrebuiltText &&
          !ReadAdapters.hasPrebuiltText(fullUnitText)) return;
      // 手机端已去掉选区浮动框：点句子就从该句朗读（startFromUnitIndex 会清掉选区）。
      // 不再因为「选区未收起」而跳过，否则用户选一段文字后点句子会没反应。
      event.preventDefault();
      // 点句子就从该句朗读，留在当前正文/目录界面，不再跳到 AI 朗读面板。
      // 页内序号交给 startFromUnitIndex，等整章队列刷新后再换算成朗读队列序号。
      startFromUnitIndex(localIndex, '已从该句开始朗读', {
        index: localIndex, text: fullUnitText
      }).catch(() => {});
    };
    const contentRoot = document.getElementById('content');
    if (contentRoot) contentRoot.addEventListener('click', window.readerOnUnitTap);
    // 手机目录是半屏覆盖层：点右侧正文只收起目录，不翻页、不点句起读。
    // 用捕获阶段拦住，免得同一次点击又落到 readerOnUnitTap 开始朗读。
    const readerRoot = document.getElementById('reader');
    if (readerRoot) readerRoot.addEventListener('click', event => {
      if (!isMobileUi()) return;
      if (document.body.dataset.mobileView !== 'panel' || document.body.dataset.panel !== 'toc') return;
      if (!event.target || !event.target.closest || !event.target.closest('#content')) return;
      mobileShow('reader');
      event.preventDefault();
      event.stopPropagation();
    }, true);

    // 顶部与 AI 面板的朗读按钮同样优先从选区开始。
    // 不要拦截 mousedown：WebView2 下可能连带吞掉 click，导致点了没反应。
    $('#tts-playpause').onclick = () => toggleTtsPlayPause();
    const prevUnitBtn = $('#tts-prev'), nextUnitBtn = $('#tts-next');
    if (prevUnitBtn) prevUnitBtn.onclick = () => stepTts(-1);
    if (nextUnitBtn) nextUnitBtn.onclick = () => stepTts(1);
    refreshStepButtons();
    const mobilePlay = $('#btn-mobile-play');
    if (mobilePlay) mobilePlay.onclick = () => toggleTtsPlayPause();
    $('#tts-stop').onclick = () => { setTtsButtons('stop'); TTS.stop(); };
    // 焦点是否落在「真正要打空格字」的控件上：文本框、文本域、可编辑区。
    // checkbox / radio / range 滑块 / select 下拉 / button 按空格不会输入字符，
    // 焦点停在它们上面照样要能切播放暂停，不能一并让开。
    // 暴露给 EPUB iframe 的键盘桥接复用，保证正文与主文档判定一致。
    const isTypingTarget = el => {
      if (!el) return false;
      try {
        if (el.isContentEditable || (el.closest && el.closest('[contenteditable="true"]'))) return true;
        const tag = String(el.tagName || '').toUpperCase();
        if (tag === 'TEXTAREA') return true;
        if (tag !== 'INPUT') return false;
        const type = String(el.type || 'text').toLowerCase();
        return ['text','search','url','tel','email','password','number',
                'date','time','datetime-local','month','week'].indexOf(type) >= 0;
      } catch (err) { return false; }
    };
    window.readerIsTypingTarget = isTypingTarget;
    // 清掉「残留焦点」：切走再切回、Alt+Tab、滚轮调倍速后，浏览器/WebView 会把焦点
    // 留在上次点的按钮或倍速滑块上。桌面上这会让空格键落到控件上、手机按钮被画出
    // 焦点框、Windows 放大镜跟着焦点跳到倍速区。只清非输入控件，正在打字的输入框
    // 不动（否则会打断输入）。
    window.readerClearStrayFocus = () => {
      try {
        const a = document.activeElement;
        if (!a || a === document.body || a === document.documentElement) return;
        // 唯一豁免：正在打字的输入框/可编辑区（blur 会打断输入）。
        // EPUB 正文 iframe 以前也豁免，理由是保住正文空格桥接；现已用真实键盘事件验证：
        // blur iframe 后焦点回 body，空格/倍速走主文档 keydown 监听照样响应，桥接那条路不再需要。
        // 保留 iframe 焦点只会让 Windows 放大镜一直盯着正文区、阅读时把画面吸过去，所以不再豁免。
        if (isTypingTarget(a)) return;
        if (typeof a.blur === 'function') a.blur();
      } catch (err) { /* ignore */ }
    };
    // Windows 放大镜开「跟随键盘焦点」时，任何元素一被点中、一拿到焦点就把视口吸过去挡住正文。
    // 旧做法是「focusin 后再 blur」（事后补救）：实测 focus 与 blur 虽在同一毫秒，focusin 事件
    // 仍照常触发，放大镜跟着那一下就跳了，所以 always 慢半拍。
    // 新做法（根因）：mousedown 捕获阶段直接 preventDefault，让按钮/滑块/iframe/下拉压根拿不到
    // 焦点，focusin 一次都不发，放大镜无从跟随。只有真正打字用的输入框/可编辑区放行。
    // range 滑块的原生拖动依赖 mousedown 默认行为，禁掉后拖不动，故这里手动接管拖动：
    // 按鼠标 x 在轨道上的位置算值并派发 input，和原生拖动效果一致（已用真实鼠标事件验证）。
    let manualRangeDrag = null;
    document.addEventListener('mousedown', event => {
      const el = event.target;
      // 悬浮倍速条依赖原生 change 在松手时提交，手动拖动只派发 input。
      if (el && el.id === 'mini-rate') return;
      if (!el || el === document.body || el === document.documentElement) return;
      // 关键：event.target 常常是按钮内部的 span/svg 图标（顶栏倍速的 ⏩、悬浮窗的播放图标等）。
      // 只按 target 自己的 tagName 判断，会把这些图标放行，焦点仍落到最近的 button 上，
      // Windows 放大镜就跟着跳过去——这正是「点图标就跳、点按钮本体不跳」这种时好时坏的根因。
      // 取这次点击真正会把焦点给到的控件（最近的 focusable 祖先）来判断。
      let ctl = el;
      if (typeof el.closest === 'function') {
        try { ctl = el.closest('button, iframe, select, input, label, a') || el; } catch (err) { /* ignore */ }
      }
      if (isTypingTarget(ctl)) return; // 打字输入框放行，否则打断输入
      const tag = String(ctl.tagName || '').toUpperCase();
      // 只有「会被浏览器聚焦、从而吸引放大镜」的控件才需要拦；正文普通元素照常。
      const focusable = tag === 'BUTTON' || tag === 'IFRAME' || tag === 'SELECT' ||
        (tag === 'INPUT' && !isTypingTarget(ctl)) || tag === 'LABEL' || tag === 'A';
      if (!focusable) return;
      event.preventDefault(); // 事前阻止聚焦：focusin 不再触发
      // 手动接管 range 拖动
      if (tag === 'INPUT' && String(ctl.type || '').toLowerCase() === 'range') {
        const rect = ctl.getBoundingClientRect();
        const min = Number(ctl.min) || 0, max = Number(ctl.max) || 100, step = Number(ctl.step) || 1;
        const setFromX = clientX => {
          let p = rect.width ? (clientX - rect.left) / rect.width : 0;
          p = Math.max(0, Math.min(1, p));
          let v = min + p * (max - min);
          v = Math.round(v / step) * step;
          if (String(ctl.value) !== String(v)) {
            ctl.value = String(v);
            ctl.dispatchEvent(new Event('input', { bubbles: true }));
          }
        };
        setFromX(event.clientX);
        manualRangeDrag = setFromX;
      }
    }, true);
    document.addEventListener('mousemove', event => {
      if (manualRangeDrag) manualRangeDrag(event.clientX);
    }, true);
    document.addEventListener('mouseup', () => { manualRangeDrag = null; }, true);
    document.addEventListener('dragend', () => { manualRangeDrag = null; }, true);
    // 兜底：键盘 Tab / 程序 focus() 仍可能让控件拿到焦点（mousedown 拦不到），
    // 这里事后 blur 一次；正常鼠标路径上面已经不发 focusin，这条基本不触发。
    document.addEventListener('focusin', event => {
      const el = event.target;
      if (el && el.closest && el.closest('#mini')) return;
      if (!el || el === document.body || el === document.documentElement) return;
      if (isTypingTarget(el)) return;
      try { if (typeof el.blur === 'function') el.blur(); } catch (err) { /* ignore */ }
    }, true);
    // 空格键切换播放/暂停（正文阅读页与 AI 朗读页都可用）；只有焦点在真正要打字
    // 的地方（输入框/可编辑区）时才让开，按钮、标签、链接、复选框、滑块、下拉一律放行。
    // 原因：书架/标签/设置里全是 button/checkbox/select，点完焦点就留在这些控件上；
    // 原来把它们连同输入框一起排除后，从别的面板切回来焦点停在控件上，空格就没反应。
    // EPUB 正文渲染在 iframe 内，焦点一旦进入正文，keydown 只落在 iframe 文档、
    // 不会冒泡到主文档。把同一套切换逻辑暴露给 iframe 的 keydown 桥接调用。
    window.readerToggleTtsPlayPause = () => toggleTtsPlayPause();
    // 手机/电脑从后台切回前台时，自动清掉按钮等非输入控件上残留的焦点框，防止安卓 WebView 恢复焦点画框或引起画面跳动
    const clearStaleControlFocus = () => {
      try {
        const a = document.activeElement;
        if (a && a !== document.body && a !== document.documentElement && !isTypingTarget(a) && typeof a.blur === 'function') {
          a.blur();
        }
      } catch (e) { /* ignore */ }
    };
    window.addEventListener('focus', clearStaleControlFocus);
    window.addEventListener('pageshow', clearStaleControlFocus);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') clearStaleControlFocus();
    });
    // 朗读快捷键（阅读页/侧栏通用）：空格=播放暂停，a/s/d/g=倍速 -1/-0.2/+0.2/+1，
    // r=当前倍速与 1 倍互换；焦点在要打字的地方时不拦截。
    document.addEventListener('keydown', event => {
      if (event.target.closest && event.target.closest('#mini')) return;
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
      const t = event.target;
      // 只给「真正要打空格字」的地方让开：文本框、文本域、可编辑区。
      // checkbox / radio / range 滑块 / select 下拉 / button 虽然也是表单控件，
      // 但按空格不会输入字符，焦点停在它们上面照样要能切播放暂停；
      // preventDefault 同时挡掉它们的默认行为（勾选、展开下拉、拖滑块）。
      if (isTypingTarget(t)) return;
      const k = String(event.key || '').toLowerCase();
      if (event.code === 'Space' || event.key === ' ') {
        event.preventDefault();
        window.readerToggleTtsPlayPause();
      } else if (k === 'a' || k === 's' || k === 'd' || k === 'g' || k === 'r') {
        event.preventDefault();
        if (window.readerRateKey) window.readerRateKey(k);
      }
    }, true);
  }

  function bindReader() {
    $('#btn-sidebar').onclick = () => toggleSidebar();
    // 右上角「Aa」：弹出/收起阅读设置悬浮窗，边调边看正文效果。
    const lookBtn = $('#btn-look');
    if (lookBtn) lookBtn.onclick = () => {
      const sheet = $('#more-sheet'); if (sheet) sheet.classList.add('hidden');
      toggleLookFloat();
    };
    const lookClose = $('#btn-look-close');
    if (lookClose) lookClose.onclick = () => toggleLookFloat(false);
    $$('.tab').forEach(tab => tab.onclick = () => showPanel(tab.dataset.panel));
    $('#btn-import-2').onclick = () => $('#file-input').click();
    const bookSearch = $('#book-search');
    if (bookSearch) bookSearch.addEventListener('input', () => renderLibrary());

    let searchTimer = null;
    let searchSeq = 0;
    // 搜索范围：book=全书，chapter=当前整章（不是当前一页/一屏）。两端共用同一个搜索面板。
    let searchScope = 'book';
    const searchCanon = s => (window.ZhConvert ? ZhConvert.toSimplified(String(s || '')) : String(s || '')).toLowerCase();
    const searchSnippet = (text, p, raw) => text.slice(Math.max(0, p - 18), p + raw.length + 30);
    async function runInBookSearch() {
      const input = $('#inbook-search');
      const box = $('#search-results');
      if (!input || !box) return;
      box.innerHTML = '';
      const raw = input.value.trim();
      const kw = raw.toLowerCase();
      if (!kw) { box.textContent = '输入关键词后显示搜索结果。'; return; }
      if (!currentBook) { box.textContent = '请先打开一本书。'; return; }
      box.textContent = '正在搜索…';
      const seqNow = ++searchSeq;
      const kwN = searchCanon(kw);
      let results = [];

      if (searchScope === 'chapter') {
        // 本章：只在当前章已载入的朗读单元里找，命中全部列出（不受当前翻页/滚动位置影响）。
        currentUnits.forEach((unit, i) => {
          const text = String((unit && unit.text) || '');
          const p = searchCanon(text).indexOf(kwN);
          if (p >= 0) results.push({ index: i, label: '', text: searchSnippet(text, p, raw) });
        });
      } else {
        // 本书：EPUB 用适配器自带的全书遍历；其余格式逐章取朗读单元，带上章号便于跳转。
        if (adapter && adapter.searchAll) {
          try { results = (await adapter.searchAll(raw)) || []; } catch (e) { results = []; }
        }
        if (seqNow !== searchSeq) return;
        if (!results.length && adapter && adapter.getUnitsForChapter && adapter.chapters) {
          const chapters = adapter.chapters;
          for (let ci = 0; ci < chapters.length && results.length < 100; ci++) {
            if (seqNow !== searchSeq) return;
            const ch = chapters[ci];
            const label = (ch && (ch.label || ch.title)) || ('第 ' + (ci + 1) + ' 章');
            let units = [];
            try { units = (await getChapterUnits(ci)) || []; } catch (e) { units = []; }
            for (let ui = 0; ui < units.length; ui++) {
              const text = String((units[ui] && units[ui].text) || '');
              const p = searchCanon(text).indexOf(kwN);
              if (p >= 0) {
                results.push({ chapter: ci, label: label, text: searchSnippet(text, p, raw) });
                if (results.length >= 100) break;
              }
            }
          }
        }
      }
      if (seqNow !== searchSeq) return;
      box.innerHTML = '';
      if (!results.length) { box.textContent = '没有找到「' + raw + '」。'; return; }
      results.slice(0, 100).forEach(r => {
        const item = document.createElement('div');
        item.className = 'search-item';
        const snippet = String(r.text || '');
        item.textContent = (r.label ? r.label + '：' : '') + (snippet.length > 72 ? snippet.slice(0, 72) + '…' : snippet);
        item.onclick = async () => {
          if (r.chapter !== undefined && adapter && adapter.goToChapter) {
            await adapter.goToChapter(r.chapter);
            await refreshTtsUnits();
            const idx = currentUnits.findIndex(u => searchCanon(u && u.text).includes(kwN));
            if (idx >= 0 && adapter.highlight) await adapter.highlight(idx);
          } else if (adapter && adapter.highlight && r.index !== undefined) {
            await adapter.highlight(r.index);
          }
          $('#search-bar').classList.add('hidden');
        };
        box.appendChild(item);
      });
    }
    const scopeSeg = $('#search-scope');
    if (scopeSeg) scopeSeg.addEventListener('click', e => {
      const btn = e.target.closest('button[data-v]');
      if (!btn) return;
      scopeSeg.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
      searchScope = btn.dataset.v === 'chapter' ? 'chapter' : 'book';
      const inp = $('#inbook-search');
      if (inp && inp.value.trim()) runInBookSearch();
      else if (inp) { const box = $('#search-results'); if (box) box.textContent = '输入关键词后显示搜索结果。'; }
      if (inp) inp.focus();
    });

    const searchBtn = $('#btn-search');
    if (searchBtn) searchBtn.onclick = () => {
      const bar = $('#search-bar');
      bar.classList.toggle('hidden');
      if (!bar.classList.contains('hidden')) {
        $('#inbook-search').focus();
        runInBookSearch();
      }
    };
    const inbookSearch = $('#inbook-search');
    if (inbookSearch) inbookSearch.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runInBookSearch(), 250);
    });
    const searchClose = $('#search-close');
    if (searchClose) searchClose.onclick = () => $('#search-bar').classList.add('hidden');
    bindBookDrop();
    $('#file-input').addEventListener('change', async event => {
      const files = Array.from(event.target.files || []);
      if (files.length) await importFiles(files);
      event.target.value = '';
    });

    $('#btn-prev-chapter').onclick = async () => {
      if (!adapter || adapter.chapterIndex <= 0) return;
      await adapter.goToChapter(adapter.chapterIndex - 1);
      TTS.stop(); await refreshTtsUnits(); updateLocation();
    };
    $('#btn-next-chapter').onclick = async () => {
      if (!adapter || adapter.chapterIndex + 1 >= adapter.chapters.length) return;
      await adapter.goToChapter(adapter.chapterIndex + 1);
      TTS.stop(); await refreshTtsUnits(); updateLocation();
    };
    $('#btn-prev-page').onclick = () => { turnPage(-1); };
    $('#btn-next-page').onclick = () => { turnPage(1); };

    // 滚轮翻页：按页模式一次滚轮翻一页；滚动模式照 Koodo Reader 的做法，
    // 只在已经滚到章首/章末时跨章，章内滚动保持原生（EPUB 由 iframe 桥接）。
    let wheelCrossAt = 0;
    const wheelTurn = dir => {
      const now = Date.now();
      // 只做极短防抖（惯性连滚时避免同一瞬间重复触发），不再长时间节流，
      // 否则滚到章末跨页后要等几百毫秒才能再翻，手感像「翻完卡住」。
      if (now - wheelCrossAt < 80) return;
      wheelCrossAt = now;
      turnPage(dir);
    };
    window.readerWheelTurn = wheelTurn;
    $('#viewport').addEventListener('wheel', event => {
      if (!adapter) return;
      // 触控板横向滑动/缩放手势不翻页
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const dy = event.deltaY;
      if (!dy) return;
      if (Settings.get().mode === 'page') {
        event.preventDefault();
        // 滚轮翻页不做时间节流：每次滚动立即翻页，连续滚动无需等待
        turnPage(dy > 0 ? 1 : -1);
        return;
      }
      // 滚动模式章内滚轮一律交给浏览器原生，滚到正文顶/底自然停住，不切章也不拦。
      // 原「章末留白门禁」已整套移除：留白现在只在朗读期间注入，非朗读时没有留白区可进。
      // 换章只能用「上一章/下一章」按钮或目录点击。
      return;
    }, { passive: false });

    // 手机手指左右滑翻页（EPUB 由 epub.js 自己处理 iframe 内的触摸）
    bindSwipeTurn($('#viewport'));
    // 滚动模式下，左右留白（没有文字的地方）也要能拖动滚动
    bindMarginScrollForward($('#viewport'));

    async function doCopyVisible() {
      if (!adapter) { toast('请先打开一本书'); return; }
      await copyToClipboard(await adapter.getVisibleText(), false, '已复制本屏');
    }
    async function doCopyChapter(fullChapter = false) {
      if (!adapter) { screenToast('请先打开一本书'); return false; }
      try {
        const text = await adapter.getChapterText(fullChapter);
        return await copyToClipboard(text, false, '已复制本章内容');
      } catch (_) {
        screenToast('读取本章失败，请稍后重试');
        return false;
      }
    }
    window.readerCopyChapter = doCopyChapter;
    // 取当前选区：优先用弹出菜单时留底的 Range，EPUB 正文在 iframe 里。
    function currentCopySelection() {
      const doc = (adapter && adapter.contentDocument && adapter.contentDocument()) || document;
      const range = window.__copyMenuRange || null;
      const sel = doc.getSelection ? doc.getSelection() : null;
      const live = (sel && !sel.isCollapsed && sel.rangeCount) ? sel.getRangeAt(0) : null;
      const r = range || live;
      const text = r ? String(r.toString() || '').trim() : '';
      return { doc: doc, range: r, text: text };
    }
    async function doCopySelection() {
      const s = currentCopySelection();
      if (!s.text) { toast('请先选中要复制的文字'); return; }
      await copyToClipboard(s.text, false, '已复制选中的字');
    }
    async function doCopyParagraph() {
      const s = currentCopySelection();
      const doc = s.doc;
      const blockOf = (node, rootDoc) => {
        const d = rootDoc || doc;
        let el = node && node.nodeType === 3 ? node.parentElement : node;
        while (el && el !== d.body && el !== d.documentElement) {
          const tag = (el.tagName || '').toUpperCase();
          if (/^(P|LI|H[1-6]|BLOCKQUOTE)$/.test(tag) && (el.textContent || '').trim()) return el;
          // DIV 仅当它是叶子段落（不含子块级段落且非主内容容器）时才当作段落，避免误抓整章容器造成卡顿
          if (tag === 'DIV' && el.id !== 'content' && el.id !== 'viewport' &&
              !el.classList.contains('epub-container') && !el.classList.contains('txt-page') &&
              !el.querySelector('p,li,h1,h2,h3,h4,h5,h6,blockquote,div') &&
              (el.textContent || '').trim()) return el;
          el = el.parentElement;
        }
        return null;
      };
      if (!s.text || !s.range) {
        // 补充兜底：没有拖动选中文字时，复制「正在朗读那一句」所在的整段；有选区仍走原逻辑。
        let active = null;
        const docs = [doc, document];
        try {
          const frames = document.querySelectorAll('iframe');
          for (let i = 0; i < frames.length; i++) {
            let fd = null;
            try { fd = frames[i].contentDocument; } catch (e) { /* ignore */ }
            if (fd && docs.indexOf(fd) < 0) docs.push(fd);
          }
        } catch (e) { /* ignore */ }
        for (const d of docs) {
          active = d && d.querySelector ? d.querySelector('.tts-unit.active[data-tts]') : null;
          if (active) break;
        }
        if (!active) { toast('请先选中要复制的文字'); return; }
        const block = blockOf(active, active.ownerDocument);
        await copyToClipboard((block ? block.textContent : active.textContent || '').trim(), false, '已复制所在段落整段');
        return;
      }
      const range = s.range;
      const start = blockOf(range.startContainer);
      const end = blockOf(range.endContainer);
      let paras = [];
      if (start && end && start !== end) {
        // 先按节点索引切片，只读取选区内的段落文本，避免对整章上千段做全量 textContent 扫描。
        const all = Array.from(doc.querySelectorAll('p,li,h1,h2,h3,h4,h5,h6,blockquote'));
        const i = all.indexOf(start), j = all.indexOf(end);
        if (i >= 0 && j >= 0) {
          paras = all.slice(Math.min(i, j), Math.max(i, j) + 1)
            .map(b => (b.textContent || '').trim())
            .filter(Boolean);
        }
      }
      if (!paras.length) paras = [start ? (start.textContent || '').trim() : s.text];
      await copyToClipboard(paras.join('\n\n'), false, '已复制所在段落整段');
    }
    async function doReadHere() {
      const info = window.__copyMenuSelInfo;
      if (!info || info.index < 0) { toast('请先选中要朗读的文字'); return; }
      toggleCopyFloat(false);
      try { await window.readerCopyMenuReadHere(info); } catch (e) { /* ignore */ }
    }
    // 复制按钮：单击直接复制本章；手机悬浮窗另提供复制本章。
    const copyBtn = $('#btn-copy');
    if (copyBtn) {
      copyBtn.onclick = () => {
        const sheet = $('#more-sheet'); if (sheet) sheet.classList.add('hidden');
        if (isMobileUi()) { toggleCopyFloat(true); return; }
        doCopyChapter();
      };
      copyBtn.addEventListener('contextmenu', e => {
        if (isMobileUi()) return;
        e.preventDefault();
        const sheet = $('#more-sheet'); if (sheet) sheet.classList.add('hidden');
        toggleCopyFloat(true);
      });
    }
    const copyClose = $('#btn-copy-close');
    if (copyClose) copyClose.onclick = () => toggleCopyFloat(false);
    const menuChapter = $('#copy-menu-chapter');
    if (menuChapter) menuChapter.onclick = async () => {
      menuChapter.disabled = true;
      try { if (await doCopyChapter(true)) toggleCopyFloat(false); }
      finally { menuChapter.disabled = false; }
    };
    const menuVisible = $('#copy-menu-visible');
    if (menuVisible) menuVisible.onclick = async () => { toggleCopyFloat(false); await doCopyVisible(); };
    const menuParagraph = $('#copy-menu-paragraph');
    if (menuParagraph) menuParagraph.onclick = async () => { toggleCopyFloat(false); await doCopyParagraph(); };

    $('#btn-add-bookmark').onclick = addBookmark;
    $('#btn-clear-history').onclick = async () => {
      if (!await window.readerConfirm('确定清空所有阅读历史？', '清空阅读历史', '清空')) return;
      ReadingHistory.clear();
      renderHistory();
      toast('阅读历史已清空');
    };
    // Windows 窗口贴合：只给 WebView2 壳显示，点一下让窗口上贴屏幕、下贴任务栏、宽 60%。
    const fitBtn = $('#btn-fit-window');
    const isWinShell = window.__READER_PLATFORM__ === 'win' ||
      !!(window.chrome && window.chrome.webview);
    if (fitBtn) {
      if (isWinShell) {
        fitBtn.classList.add('win-visible');
        fitBtn.onclick = () => {
          if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage({ type: 'window-fit' });
            toast('窗口已贴合：上贴屏幕、下贴任务栏、宽 60%');
          }
        };
      }
    }

    // 语音模型下载器入口（仅 Windows 壳）：点一下由原生壳拉起本地 9897 服务并在软件内弹出完整下载管理器。
    const mmEntry = $('#model-manager-entry');
    const mmBtn = $('#btn-model-manager');
    if (mmEntry && mmBtn && isWinShell) {
      mmEntry.classList.add('win-visible');
      mmBtn.onclick = () => {
        showModelManager();
        if (window.chrome && window.chrome.webview) {
          window.chrome.webview.postMessage({ type: 'open-model-manager' });
        }
      };
      $('#components-open').onclick = () => mmBtn.click();
      $('#runtime-start').onclick = () => {
        handleModelManagerMessage({ type: 'runtime-needed', percent: 0 });
        window.chrome.webview.postMessage({ type: 'install-runtime' });
      };
      const mmClose = $('#mm-close');
      if (mmClose) mmClose.onclick = hideModelManager;
    }

    // 服务管理器入口（仅 Windows 壳）：独立窗口查看服务状态与预合成任务。
    const smEntry = $('#service-manager-entry');
    const smBtn = $('#btn-service-manager');
    if (smEntry && smBtn && isWinShell) {
      smEntry.classList.add('win-visible');
      smBtn.onclick = () => {
        if (window.chrome && window.chrome.webview) {
          window.chrome.webview.postMessage({ type: 'open-manager' });
        }
      };
    }

    // 通用设置里的显存开关：win-only 默认 display:none，必须显式加 win-visible
    // 才会在 Windows 壳里显示（手机端保持隐藏）。
    if (isWinShell) {
      const vramToggle = $('#set-auto-release-vram');
      const vramLabel = vramToggle && vramToggle.closest('.win-only');
      if (vramLabel) vramLabel.classList.add('win-visible');
      const generalPanel = document.querySelector('.panel[data-panel="general"]');
      if (generalPanel) {
        generalPanel.querySelectorAll('.hint.win-only').forEach(el => el.classList.add('win-visible'));
      }
    }

    // 通用设置倒数第二项：版本号（重启按钮仍固定最后）。
    const versionLine = $('#app-version-line');
    if (versionLine) versionLine.textContent = '版本 ' + APP_VERSION.name + '（' + APP_VERSION.code + '）';

    // 通用设置最后一项：重启应用。双端都走原生重启，网页预览退回刷新页面。
    const restartBtn = $('#btn-restart-app');
    if (restartBtn) restartBtn.onclick = () => {
      restartBtn.disabled = true;
      screenToast('正在重启阅读器…', 3000);
      if (window.AndroidTTS && typeof AndroidTTS.restartApp === 'function') {
        AndroidTTS.restartApp();
      } else if (isWinShell && window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage({ type: 'restart-app' });
      } else {
        location.reload();
      }
    };

    $('#viewport').addEventListener('scroll', () => {
      updateCustomScrollbar(true);
      if (adapter && adapter._settingScroll) return;
      if (adapter && Settings.get().mode === 'scroll') updateLocation();
    }, { passive: true });

    // 拖动窗口边缘改宽度时，浏览器每帧都发 resize；原来每帧都重排整本书并滚回锚点，
    // 视觉上来回跳、闪得厉害。改为：拖动期间冻结正文（保持开始时的显示，哪怕被裁切），
    // 只有停止拖动（resize 静默一段时间=松手）后才真正重排一次。
    let winResizeTimer = null;
    let resizeUnfreezeTimer = null;
    window.__readerResizing = false;
    const relayoutAfterResize = () => {
      if (!adapter) return;
      if (adapter.handleResize) adapter.handleResize();
      else if (adapter.applyLayout) {
        const snap = captureScrollPos();
        adapter.applyLayout();
        restoreScrollPos(snap);
      }
      updateLocation();
      updateAiTopHeight();
      updateToolbarCompact();
      updateCustomScrollbar();
      // 重排本身会让 ResizeObserver 再报一次尺寸变化。冻结标记不能立刻清掉，
      // 否则那次回调会再触发一遍重排，把刚恢复的位置又拉回章首。延迟到
      // 适配器锚点保护期（约 1.5 秒）结束后才解冻。
      clearTimeout(resizeUnfreezeTimer);
      resizeUnfreezeTimer = setTimeout(() => { window.__readerResizing = false; }, 1600);
    };
    window.addEventListener('resize', () => {
      // 宽屏↔手机宽度的结构性切换必须立即做，否则侧栏/正文会同时显示。
      const mobile = isMobileUi();
      if (mobile && !document.body.dataset.mobileView) {
        mobileShow(currentBook ? 'reader' : 'library');
      } else if (!mobile && document.body.dataset.mobileView) {
        delete document.body.dataset.mobileView;
        document.body.classList.remove('sidebar-hidden');
      }
      // 正文重排延后到松手后（拖动期间冻结）。连点 resize 不断重置定时器。
      // 600ms：慢速拖动每步可能隔 300~500ms，220ms 会被误判成松手，
      // 导致拖动途中每步都重排一次、位置反复被拉扯（表现为跳回章首）。
      window.__readerResizing = true;
      clearTimeout(resizeUnfreezeTimer);
      clearTimeout(winResizeTimer);
      winResizeTimer = setTimeout(relayoutAfterResize, 600);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        // 关页面/切后台都会先走这里；EPUB 滚动模式此时布局已在拆、读到的是假 0，
        // 交给滚动时的实时保存即可，别用假位置覆盖。
        recordNow('exit', '切换到后台时', true);
        try { saveUiState(); } catch (e) {}
        stopPrebuiltOnLeave();
        // 切到别的 App 后 WebView 会节流后台异步取音（IndexedDB/网络），
        // 预取窗口播完就停在句末。趁此刻 JS 还活跃把后续音频批量读进内存，
        // 后台朗读只走内存命中，不再依赖被冻结的取音。
        try { if (window.TTS && TTS.prepareForBackground) TTS.prepareForBackground(); } catch (e) {}
      } else {
        // 切回前台：清掉离开前残留在按钮/滑块上的焦点，避免手机按钮被画焦点框、
        // 桌面 Alt+Tab 回来空格落在控件上没反应。正在打字的输入框不动。
        if (window.readerClearStrayFocus) window.readerClearStrayFocus();
        // 切回前台：立即把电脑端的最新进度合并过来（用户往往就是这时想续读）
        backgroundSync();
        // 合成任务在电脑上继续跑，回来接着看进度；远程任务完成会自动下载音频。
        if (currentBook && (remotePrebuiltActive || localPrebuiltBackground))
          startPrebuiltPoll(remotePrebuiltActive, remotePrebuiltBookId, remotePrebuiltBookName);
        if (currentBook && !ReadingHistory.hasWeekly(currentBook.id)) recordNow('weekly', '每周存档');
      }
    });
    // 关闭时把当前界面状态（侧栏是否展开、停在哪个面板）一起存下：
    // 之前只在手动切换时保存，若开着侧栏直接关窗，重开可能读到旧的「已收起」状态。
    const saveStateOnLeave = () => { try { saveUiState(); } catch (e) {} ZhConvert && ZhConvert.flushNow && ZhConvert.flushNow(); };
    window.addEventListener('pagehide', () => { recordNow('exit', '退出时', true); saveStateOnLeave(); stopPrebuiltOnLeave(); });
    window.addEventListener('beforeunload', () => { recordNow('exit', '关闭时', true); saveStateOnLeave(); stopPrebuiltOnLeave(); });
    // Alt+Tab 切回窗口：桌面浏览器大多只触发 window focus，不触发 visibilitychange。
    // 焦点若还挂在离开前的按钮/倍速滑块上，空格会落在控件上没反应、手机上留焦点框。
    // 延时一帧，等浏览器恢复焦点的默认行为走完再清，避免清早了被重新聚焦。
    window.addEventListener('focus', () => {
      requestAnimationFrame(() => { if (window.readerClearStrayFocus) window.readerClearStrayFocus(); });
    });

    setInterval(() => {
      if (currentBook && !ReadingHistory.hasWeekly(currentBook.id)) recordNow('weekly', '每周存档');
    }, 60000);

    // 只在用户真实交互（点按/滚轮/触摸/按键）时标记「本机活动」，供自动跟随
    // 判断静置。程序性滚动/同步重排不算活动，否则静置一端永远等不到跟随。
    ['pointerdown', 'wheel', 'touchstart', 'keydown'].forEach(type => {
      document.addEventListener(type, () => { markUserAction(); }, { passive: true, capture: true });
    });
    // EPUB 正文在 iframe 里，iframe 内的交互不冒泡到主 document。
    // 暴露给适配器，由它给每个 iframe 文档挂同样监听并转发，否则用户在正文里
    // 滚动/翻页这种有效操作不会推进 actAt，另一端同步时会当成"非新操作"拒绝跟随。
    window.readerMarkUserAction = markUserAction;

    // 同步模块要知道「本机正在读哪本书」，仅在启动恢复窗口内保护它。
    window.readerCurrentBookId = () => currentBook && currentBook.id;
    window.readerStartupGuard = () => Date.now() - appBootAt < 12000;
    // 测试钩子：驱动预合成状态栏，验证「下载中不被状态刷新覆盖导致数字回退」。
    window.readerTestPbStatus = {
      set: (t, p, s) => setPrebuiltStatus(t, p, s),
      refresh: () => refreshPrebuiltStatus(),
      startPoll: (remote, id, name) => startPrebuiltPoll(remote, id, name),
      stopPoll: () => stopPrebuiltPoll(),
      beginDownload: () => { prebuiltDownloading = true; },
      endDownload: () => { prebuiltDownloading = false; }
    };
    window.readerTestHighlight = (i) => { if (adapter && adapter.highlight) return adapter.highlight(i, true); };
    // 测试钩子：直接驱动朗读态/后台预合成态，验证 AI 面板详情区的进度文案。
    window.readerTestManualSync = () => manualSync();
    window.readerTestLibrarySync = () => syncLibraryOnDemand();
    window.readerTestSyncLayers = { full: FULL_SYNC_MS, maint: MAINT_SYNC_MS, hot: HOT_SYNC_MS };
    window.readerTestAiActivity = (ttsStatus, pbText, pbPercent, pbState, cacheOverride) => {
      if (cacheOverride && typeof cacheOverride === 'object') ttsCache = Object.assign({}, ttsCache, cacheOverride);
      if (ttsStatus != null) setTtsActivity(ttsStatus);
      if (pbText != null) setPrebuiltStatus(pbText, pbPercent, pbState);
      return {
        count: (document.querySelector('#ai-detail-count') || {}).textContent,
        sentence: (document.querySelector('#ai-detail-sentence') || {}).textContent
      };
    };
    window.readerTestScrollPages = (dir) => {
      if (!adapter || !adapter.scrollByPages || !adapter._scrollState) return null;
      const snap = () => { const s = adapter._scrollState(); return { top: Math.round(s.top), max: Math.round(s.max), client: Math.round(s.client) }; };
      const before = snap();
      const moved = adapter.scrollByPages(dir);
      return { before, moved, after: snap() };
    };
    window.readerTestReadMarks = () => { if (adapter && adapter.refreshReadMarks) return adapter.refreshReadMarks(); };
    // 安卓 onPause 走这里：除了记阅读进度，必须同时记下当前界面，
    // 否则在运行界面切后台时 WebView 若不触发 visibilitychange，重开就回书架。
    window.readerSaveUiState = () => { try { saveUiState(); } catch (e) {} };
    window.readerRecordExit = () => {
      recordNow('exit', '安卓切到后台时');
      window.readerSaveUiState();
    };
    window.readerDailyCheck = () => {
      if (currentBook && !ReadingHistory.hasWeekly(currentBook.id)) recordNow('weekly', '每周存档');
    };
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.addEventListener('message', event => {
        if (event.data && event.data.type === 'app-exit') { recordNow('exit', '关闭窗口时', true); saveStateOnLeave(); }
        handleModelManagerMessage(event.data);
      });
    }
    updateToolbarCompact();
  }

  async function init() {
    Settings.load();
    Settings.apply();
    // 已读黄标已迁移到 IndexedDB 按书分存，开书和首次同步前先加载完成
    try { if (window.ReadMarks && ReadMarks.ready) await ReadMarks.ready(); } catch (e) { /* ignore */ }
    syncMarksVisibility();  // 初始化标记显隐真相源（改色不会重算，只有状态变化才更新）
    // 繁简转换结果从本地保存载入（不阻塞启动）：重启后正文/朗读/匹配的繁简转换
    // 直接读已保存的结果，不用重新逐字转换。新结果由 zhconv 自动批量写回本地。
    try { if (window.ZhConvert && ZhConvert.loadSaved) ZhConvert.loadSaved(); } catch (e) { /* ignore */ }
    bindReader();
    bindSettings();
    // 手机上原生 <select> 弹层出不来：全部下拉框统一走自定义浮层。
    // 全量扫描而不是写死清单，以后新增的下拉栏自动覆盖，不会再漏掉拉不出来。
    document.querySelectorAll('select').forEach(sel => enhanceVoiceSelect(sel));
    bindTts();
    bindSync();
    bindPrebuilt();

    bindAiAccordion();
    bindMobileNav();
    bindTopMore();
    bindAppUpdate();
    bindInfoCenter();
    window.readerVoicesUpdated = () => { populateVoices(); refreshPrebuiltStatus(); };
    // 手机端不连服务器做实时 AI 语音：移除需要服务器的引擎选项，只留本地/系统语音。
    // 预合成音频是本地文件，命中后照常优先播放（见 tts.js prefersPrebuilt）。
    if (isMobileUi()) {
      const engineSel = $('#set-tts-engine');
      if (engineSel) {
        Array.prototype.slice.call(engineSel.options).forEach(opt => {
          if (['local-ai', 'ai', 'windows', 'auto'].indexOf(opt.value) >= 0) opt.remove();
        });
        if (!engineSel.value) engineSel.value = 'android';
      }
    }
    refreshVoices();
    // 手机端不连服务器做实时 AI 语音：朗读只用本地下载的预合成音频 + 安卓系统语音，
    // 因此不做 /health 探测（避免无意义的连接与提示）。桌面端照常探测。
    if (!isMobileUi()) TTS.checkLocalAi().then(ok => { if (ok) refreshVoices(); });
    await renderLibrary();
    renderToc();
    renderBookmarks();
    updateLocation();
    // 启动时自动打开上次阅读的书籍（含章节内句级位置恢复）
    try {
      const lastId = localStorage.getItem(LAST_BOOK_KEY);
      if (lastId) {
        const book = await BookStore.getBook(lastId);
        if (book) {
          await openBook(lastId, { skipLibraryRender: true, loadedBook: book });
          if (isMobileUi()) mobileShow('reader'); else showPanel('library');
        }
      }
    } catch (e) { /* ignore */ }
    if (isMobileUi() && !document.body.dataset.mobileView) mobileShow('library');
    // 恢复上次退出时所在的界面（手机：阅读页/书架/朗读/设置等面板；电脑：侧栏当前面板）。
    // 放在书籍恢复之后，避免打开上次书时默认切到 library 覆盖这里的恢复结果。
    restoreUiState();
    uiReady = true;
    // 启动后台同步：先合并远端，再把合并结果回写，避免两端互相覆盖。
    autoSync();
    startAutoSyncLoop();
  }

  init();
})();
