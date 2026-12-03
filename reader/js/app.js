(function () {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));

  let currentBook = null;   // { id, name, type, size, data }
  let adapter = null;
  let currentUnits = [];    // 当前章节的朗读单元，供书内搜索定位
  let ttsQueue = null;      // 朗读队列：当前章 + 下一章（勾选只读当前章时仅当前章）
  let autoContinue = true;  // 读完自动进入下一章
  let lastTocChapter = -1;
  let saveTimer = null;
  let savePauseTimer = null;
  let syncTimer = null;
  let syncing = false;
  let autoSyncTimer = null;
  let autoSyncPaused = false;  // 仅用户翻页时暂缓拉取；朗读进度写入不暂停同步
  let remotePrebuiltActive = false;  // 手机远程让电脑合成的任务：切后台不取消，回来自动下载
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
    const category = infoCategory(text);
    const reason = infoReason(text);
    if (isInfoBlocked(category, reason)) return;
    const isError = /失败|错误|不可用|error|failed/i.test(text);
    infoMessages.push({ time: infoTime(new Date()), text, error: isError, category, reason });
    if (infoMessages.length > 200) infoMessages.shift();
    infoUnread += 1;
    renderInfoCenter();
  }

  function bindInfoCenter() {
    const btn = $('#btn-info');
    const panel = $('#info-center');
    if (!btn || !panel) return;
    const close = () => { panel.classList.add('hidden'); showBlocksView(false); };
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
    if (clearAllBtn) clearAllBtn.onclick = () => {
      if (!infoBlocks.length) return;
      if (!window.confirm('解除全部 ' + infoBlocks.length + ' 条屏蔽规则？')) return;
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
    return ['txt', 'epub', 'pdf', 'mobi', 'azw3'].includes(ext) ? ext : 'txt';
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

  // AI 面板「举牌子」布局：标题固定在内容上方，内容区 .details-body 自己滚动。
  // 按面板实际高度算出内容区上限，保证展开块永远在可视区内、不会把底部挤出面板，
  // 也不会让内容从标题底下钻过去。手机/电脑控制行数不同，需实时量。
  function updateAiTopHeight() {
    const top = $('.ai-sticky-top');
    const panel = $('.panel[data-panel="ai"]');
    if (!top || !panel) return;
    const h = top.getBoundingClientRect().height;
    if (h > 0) document.documentElement.style.setProperty('--ai-top-h', Math.round(h) + 'px');
    const panelH = panel.clientHeight;
    if (!panelH) return;
    // 预留：面板内边距 + 控制区 + 两个标题 + 分隔间距
    const details = $$('.panel[data-panel="ai"] details');
    let reserved = h + 46;
    details.forEach(d => { reserved += d.querySelector(':scope > summary')?.getBoundingClientRect().height || 32; });
    const openCount = Math.max(1, details.filter(d => d.open).length);
    const bodyH = Math.max(120, Math.floor((panelH - reserved) / openCount));
    document.documentElement.style.setProperty('--ai-body-h', bodyH + 'px');
  }

  // 主题变化后，让正文里书籍自带的深色文字重新按新主题判断：
  // EPUB 由 adapter.applyTheme() 内部处理，TXT/MOBI 渲染在主文档，这里兜底重算。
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
    box.classList.toggle('hidden', !show);
    const btn = $('#btn-copy');
    if (btn) btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    if (show) toggleLookFloat(false); // 两个浮层互斥，避免叠在一起
  }

  function showPanel(name) {
    if (name === 'settings') { toggleLookFloat(true); return; }
    document.body.dataset.panel = name;
    $$('.tab').forEach(tab => tab.classList.toggle('active', tab.dataset.panel === name));
    $$('.panel').forEach(panel => panel.classList.toggle('active', panel.dataset.panel === name));
    if (name === 'ai') requestAnimationFrame(updateAiTopHeight);
    if (name === 'ai') { refreshVoices(); refreshChapterProgress(); refreshPrebuiltDoneMarks(); refreshPrebuiltChapterView(true); }
    if (name === 'sync') refreshRemoteList();
    if (name === 'bookmarks') renderBookmarks();
    if (name === 'history') renderHistory();
    if (name === 'toc') renderToc();
    // EPUB 高亮在 iframe 内，切页后需重注入样式以同步"已读标记仅在朗读页显示"
    if (adapter && adapter.syncPanelState) adapter.syncPanelState();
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
    const toggle = $('#tts-playpause');
    if (toggle) {
      const label = mode === 'play' ? '⏸ 暂停' : (mode === 'pause' ? '▶ 继续朗读' : '▶ 开始朗读');
      if (toggle.textContent !== label) toggle.textContent = label;
      toggle.classList.toggle('active', mode === 'play' || mode === 'pause');
    }
    const stop = $('#tts-stop');
    if (stop) stop.classList.toggle('active', mode === 'stop');
    // 手机倍速窗里的小播放键跟着主按钮状态切换图标
    const mini = $('#speed-float-play');
    if (mini) {
      mini.textContent = mode === 'play' ? '⏸' : '▶';
      mini.title = mode === 'play' ? '暂停' : '播放';
    }
    const mobile = $('#btn-mobile-play');
    if (mobile) {
      mobile.querySelector('.tool-ico').textContent = mode === 'play' ? '⏸' : '▶';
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

  // 停播后清掉正文里的朗读痕迹。默认只清蓝色当前句（保留已读黄）；
  // 手机端点「阅读」退出朗读模式时传 full=true，连已读黄和预合成绿线一起清掉。
  function clearReadingHighlights(full) {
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
    const status = $('#tts-status');
    if (status) status.textContent = '已停止';
    setTtsButtons('stop');
  }
  function mobileShow(name) {
    // 设置走右上角悬浮窗，不切到侧栏面板（否则手机端变成空白面板页）
    if (name === 'settings') { toggleLookFloat(true); return; }
    document.body.dataset.mobileView = name === 'reader' ? 'reader' : 'panel';
    if (name === 'reader') toggleSidebar(false);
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

  // 手机端「一键更新」：直接连电脑 8766 拉取 APK 版本，落后就下载并安装，
  // 不用 adb 配对码、不用手输 IP、不用数据线。地址沿用同步用的电脑地址。
  // 全过程在专用更新界面里展示，不再走信息栏。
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
    let remoteInfo = null;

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

    async function checkUpdate() {
      remoteInfo = null;
      if (installBtn) installBtn.classList.add('hidden');
      if (checkBtn) { checkBtn.disabled = true; checkBtn.textContent = '检查中…'; }
      if (elRemote) elRemote.textContent = '…';
      setStatus('正在连接电脑读取版本…', 'busy');
      setDetail('');
      try {
        const local = window.AndroidTTS.appVersion();
        if (elLocal) elLocal.textContent = String(local);
        const host = (Sync.base() || '').replace(/\/+$/, '');
        if (!host) throw new Error('没有电脑地址，请先在「同步」里设置电脑 IP');
        const resp = await fetchWithTimeout(host + '/app-version', 8000, { cache: 'no-store' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const info = await resp.json();
        if (!info.ok) throw new Error('电脑上没有可安装的 APK');
        if (elRemote) elRemote.textContent = String(info.versionCode || '—');
        if (!info.versionCode) { setStatus('电脑端未报告版本号，无法判断是否更新。', 'error'); return; }
        if (info.versionCode <= local) {
          setStatus('已是最新版本，无需更新。');
          setDetail('本机与电脑版本一致（' + info.versionCode + '）。');
          return;
        }
        remoteInfo = { host: host, info: info };
        if (elRemote) elRemote.classList.add('new');
        setStatus('发现新版本，可以更新。');
        setDetail('电脑版本 ' + (info.versionName ? info.versionName + '（' : '（') + info.versionCode + '）比本机新。点「下载并安装」后会自动下载 APK 并拉起系统安装器。');
        if (installBtn) { installBtn.classList.remove('hidden'); installBtn.disabled = false; installBtn.textContent = '下载并安装'; }
      } catch (e) {
        setStatus('检查失败：' + ((e && e.message) || e), 'error');
        setDetail('请确认电脑阅读器已运行、手机与电脑在同一 Wi-Fi，且防火墙放行 8766 端口。');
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

    if (installBtn) installBtn.onclick = () => {
      if (!remoteInfo) return;
      installBtn.disabled = true;
      installBtn.textContent = '下载中…';
      setStatus('正在下载新版 APK，请稍候…', 'busy');
      setDetail('');
      window.AndroidTTS.downloadAndInstallApk(remoteInfo.host + '/app.apk');
    };
    // 安卓桥接下载完成后的回调
    window.readerApkUpdateResult = (success, message) => {
      if (installBtn) { installBtn.disabled = false; installBtn.textContent = '重试安装'; }
      setStatus(message || (success ? '已开始安装，按屏幕提示完成即可。' : '更新失败。'), success ? '' : 'error');
      if (!success) setDetail('可点「重试安装」再试一次，或确认电脑仍在运行、同一 Wi-Fi。');
    };
  }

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
      item.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
      item.querySelector('.item-title').textContent = book.name;
      item.querySelector('.item-sub').textContent = book.type.toUpperCase() + ' · ' + formatSize(book.size);
      const remove = document.createElement('button');
      remove.className = 'item-action';
      remove.textContent = '删除';
      remove.onclick = async event => {
        event.stopPropagation();
        const desktop = !isMobileUi();
        const msg = desktop
          ? '确定从书架删除《' + book.name + '》？本机音频和电脑上的预合成会一起删除。'
          : '确定从书架删除《' + book.name + '》？本机下载的预合成音频会一起删除，电脑上的书和预合成保留。';
        if (!window.confirm(msg)) return;
        stopPrebuiltPoll();
        if (currentBook && currentBook.id === book.id) closeBook();
        await BookStore.deleteBook(book.id);
        if (window.Prebuilt && Prebuilt.removeLocal) {
          try { await Prebuilt.removeLocal(book.id); } catch (e) { /* 音频清理失败不阻塞删书 */ }
        }
        // 桌面端的「书架」就是电脑本体，删书时把电脑上的预合成也清掉；
        // 手机只是本机副本，不能因为删副本就删掉电脑端原书与预合成。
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

  async function importFiles(files) {
    let firstId = null;
    for (const file of files) {
      const type = fileType(file.name);
      const data = await file.arrayBuffer();
      const book = { id: uid(), name: file.name, type, size: file.size, addedAt: Date.now(), data };
      await BookStore.putBook(book);
      if (!firstId) firstId = book.id;
      // 新导入的书立刻上传到书库；失败时至少同步元数据，不阻塞本地阅读。
      try { await Sync.uploadBook(book); } catch (e) { Sync.postMeta(book); }
    }
    await renderLibrary();
    if (firstId) await openBook(firstId);
    toast('已导入 ' + files.length + ' 本书');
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

  async function openBook(id) {
    const book = await BookStore.getBook(id);
    if (!book) {
      toast('本地书籍不存在');
      return;
    }
    // 记住最后打开的书，下次启动时自动续开
    try { localStorage.setItem(LAST_BOOK_KEY, id); } catch (e) { /* ignore */ }
    TTS.stop();
    releaseLookAnchor();
    if (adapter) adapter.destroy();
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
    adapter.mount(content);
    $('#book-title').textContent = book.name;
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
    if (last && adapter.chapterIndex === last.chapter && adapter.highlight) {
      try { await adapter.highlight(last.index, true); } catch (e) { /* ignore */ }
      if (TTS.seek) TTS.seek(last.index);
    }
    updateLocation();
    await renderLibrary();
    refreshPrebuiltDoneMarks();
    // 手机端点书后直接进入阅读视图；桌面端保持当前侧栏面板，不强制跳到目录
    if (isMobileUi()) mobileShow('reader');
  }

  async function refreshTtsUnits() {
    if (!adapter) return;
    const units = await adapter.getUnits();
    currentUnits = units || [];
    // 朗读队列默认带上下一章，切章无需等待；勾选「只朗读当前一章」时只装当前章，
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
    // 翻页/切章后提前缓存当前句与后两句，点朗读或句间衔接无需等接口
    if (TTS.prewarm) TTS.prewarm();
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
    // EPUB 滚动模式：目录项常只指向一章的标题页，正文在无目录项的后续 spine 文件里。
    // 跨页必须按物理 spine 推进（rendition.next/prev），不能按目录章跳，否则标题页
    // 一滚到底就跳到下一章、把整段正文跳过（用户描述「滚着滚着跳章、往上滚回上一章」）。
    // syncChapter 会按真实 href 同步章号：正文页沿用当前章号，遇到下一个有目录项的
    // 标题页才更新，实现「本章内连续滚动」。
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
    $('#location-label').textContent = label + ' · ' + adapter.getCurrentPage() + '/' + adapter.getPageCount() + ' 页';
    $('#footer-left').textContent = label;
    $('#footer-right').textContent = Settings.get().mode === 'page'
      ? '第 ' + adapter.getCurrentPage() + ' / ' + adapter.getPageCount() + ' 页'
      : '滚动阅读 · ' + label + ' / 共 ' + adapter.chapters.length + (isPdf ? ' 页' : ' 章');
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
    updateCustomScrollbar();
    if (!adapter || Settings.get().mode !== 'scroll') return;
    // 用户真的在滚（不是程序恢复）就立刻解除保护，让实时保存生效。
    if (!adapter._settingScroll) restoringGuardUntil = 0;
    if (adapter.rememberScroll) adapter.rememberScroll();
    updateLocation();
  };

  // 桌面自绘滚动条：EPUB 真正滚动的可能是 .epub-container 或 iframe 文档，
  // TXT 是 #viewport，统一从适配器的 _scrollState() 取当前滚动容器。
  const sb = $('#custom-scrollbar');
  const sbThumb = sb && sb.querySelector('.thumb');
  let sbDragging = false, sbStartY = 0, sbStartTop = 0;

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

  function updateCustomScrollbar() {
    if (!sb || !sbThumb) return;
    if (isMobileUi()) { sb.classList.remove('visible', 'dragging'); return; }
    const s = scrollStateForBar();
    if (!s || s.max <= 1 || !s.client || !s.scrollHeight) {
      sb.classList.remove('visible', 'dragging');
      return;
    }
    const track = Math.max(1, (sb.clientHeight || 0) - 4);
    const thumbH = Math.max(28, Math.min(track, Math.round(track * s.client / s.scrollHeight)));
    const maxTop = Math.max(0, track - thumbH);
    const ratio = Math.max(0, Math.min(1, s.top / s.max));
    sbThumb.style.height = thumbH + 'px';
    sbThumb.style.transform = 'translateY(' + Math.round(ratio * maxTop) + 'px)';
    sb.classList.add('visible');
  }

  function scrollToBarRatio(ratio, s) {
    if (!s || !s.el) return;
    const top = Math.max(0, Math.min(s.max, Math.round(ratio * s.max)));
    try { s.el.scrollTo({ top, left: s.el.scrollLeft || 0, behavior: 'auto' }); }
    catch (e) { s.el.scrollTop = top; }
    updateCustomScrollbar();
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
      sb.classList.add('dragging');
      try { sb.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (e.target !== sbThumb) scrollToBarRatio(barRatioFromEvent(e, s), s);
      sbStartY = e.clientY;
      sbStartTop = (scrollStateForBar() || s).top;
      e.preventDefault();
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
    });
    const endDrag = e => {
      if (!sbDragging) return;
      sbDragging = false;
      sb.classList.remove('dragging');
      try { sb.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    sb.addEventListener('pointerup', endDrag);
    sb.addEventListener('pointercancel', endDrag);
  }

  function updateLocation() {
    if (!adapter) return;
    renderLocation();
    scheduleSave();
  }

  // fromTts=true 表示只是朗读完一句写进度：不能暂停后台同步，
  // 否则连续朗读时每句都把暂停状态续上 2 秒，手机永远等不到电脑的更新。
  function scheduleSave(fromTts) {
    if (!fromTts) {
      autoSyncPaused = true;
      clearTimeout(savePauseTimer);
    } else if (saveTimer) {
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
      Bookmarks.setProgress(currentBook.id, location);
      schedulePushState();
      if (!fromTts) {
        // 翻页停稳 2 秒后恢复后台同步，并立即做一次合并。
        savePauseTimer = setTimeout(() => {
          autoSyncPaused = false;
          savePauseTimer = null;
          backgroundSync();
        }, 2000);
      }
    }, 500);
  }

  // ---- 每本书独立外观设置：按页/滚动两套字号行距等，随书同步 ----
  const LOOK_KEYS = ['size', 'line', 'para', 'margin', 'font'];

  function refreshLookUI() {
    const s = Settings.get();
    LOOK_KEYS.forEach(key => {
      const el = $('#set-' + key);
      if (!el) return;
      el.value = s[key];
      const lab = $('#set-' + key + '-val');
      if (lab) lab.textContent = s[key];
    });
    const setFont = $('#set-font');
    if (setFont) setFont.value = s.font || 'system';
    document.body.dataset.font = s.font || 'system';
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
  function schedulePushState() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      if (!Sync.base() && location.protocol === 'file:') return;
      Sync.pushState().catch(() => {});
    }, 1200);
  }

  // 启动时做一次「先拉取合并、再回写」：两端都改过也不会互相清空。
  async function autoSync() {
    if (syncing) return;
    if (!Sync.base() && location.protocol === 'file:') return;
    syncing = true;
    try {
      await Sync.migrateLegacyIds();
      await Sync.pullState();
      await Sync.pushState();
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
      toast('正在从电脑下载预合成音频' + (info && info.name ? '（' + info.name + '）' : '') + '…');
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

  // ---- 后台自动同步：定时悄悄合并两端进度/书签，无需手动点按钮 ----
  // 只在连接可用、页面可见、且最近没有翻页动作时执行；朗读时同样同步，
  // 但只刷新标记和列表，不把当前阅读位置带回远端，避免正在读的句子跳走。
  async function backgroundSync() {
    if (autoSyncPaused || syncing) return;
    if (Settings.get().autoSync === false) return;
    if (!Sync.base() && location.protocol === 'file:') return;
    syncing = true;
    try {
      const ok = await Sync.syncNow(true); // quiet：不改主题/字号/上次打开的书
      if (ok) {
        // 只更新列表和已读黄标，不动当前阅读视图的位置
        applyRemoteReadMarks();
        if (document.body.dataset.panel === 'bookmarks') renderBookmarks();
        if (document.body.dataset.panel === 'history') renderHistory();
        const badge = $('#sync-status');
        if (badge && badge.textContent === '未连接') badge.textContent = '已连接';
        // 手机端：电脑有新预合成就自动增量下载到本机（限量、只下本机已有的书）
        if (window.Prebuilt && Prebuilt.autoEnabled) {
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

  function startAutoSyncLoop() {
    if (autoSyncTimer) clearInterval(autoSyncTimer);
    // 5 秒一次：朗读时电脑每句都会即时上传，手机这里尽快把已读标记/历史拉过来。
    // 翻页后已有 1.2 秒的即时上传，且翻页后 2 秒内不会拉取，不会打断眼前阅读。
    autoSyncTimer = setInterval(backgroundSync, 5000);
  }

  function renderHistory() {
    const list = $('#history-list');
    list.innerHTML = '';
    const items = ReadingHistory.all().slice().sort((a, b) => (b.time || 0) - (a.time || 0));
    if (!items.length) {
      list.innerHTML = '<div class="hint">暂无历史记录。退出书籍、同步或连续阅读满一天时会自动记录。</div>';
      return;
    }
    const sourceNames = { exit: '退出时', sync: '同步时', daily: '每日记录', manual: '手动' };
    items.forEach(item => {
      const row = document.createElement('div');
      row.className = 'list-item';
      row.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
      row.querySelector('.item-title').textContent = item.bookName || '未知书籍';
      const page = item.location && item.location.page ? '第 ' + item.location.page + ' 页' : '';
      const chapter = item.location && item.location.chapter !== undefined ? '第 ' + (item.location.chapter + 1) + ' 章' : '';
      const times = item.count > 1 ? ' · 读过 ' + item.count + ' 次' : '';
      row.querySelector('.item-sub').textContent =
        (sourceNames[item.source] || item.source) + ' · ' +
        new Date(item.time).toLocaleString() + times + ' · ' + [chapter, page].filter(Boolean).join(' / ');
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

  function renderToc() {
    renderChapterPicker();
    const list = $('#toc-list');
    list.innerHTML = '';
    if (!adapter) {
      list.innerHTML = '<div class="hint">打开书籍后显示目录。</div>';
      $('#toc-count').textContent = '';
      return;
    }
    $('#toc-count').textContent = adapter.chapters.length + ' 章';
    adapter.chapters.forEach((chapter, index) => {
      const item = document.createElement('div');
      const isCur = index === adapter.chapterIndex;
      item.className = 'list-item' + (isCur ? ' active' : '');
      item.setAttribute('data-ch', String(index));
      item.innerHTML = '<span class="item-index">' + (index + 1) +
        '</span><div class="item-main"><div class="item-title"></div></div>' +
        '<span class="pb-toc-badge" hidden></span>' +
        '<span class="cur-badge"' + (isCur ? '' : ' hidden') + '>当前</span>';
      item.querySelector('.item-title').textContent = chapter.title;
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

  async function refreshTocPrebuilt() {
    if (!currentBook || !window.Prebuilt) return;
    const bookId = currentBook.id;
    const mobile = isMobileUi();
    const s = Settings.get();
    let agg = null;
    try { agg = await Prebuilt.aggregate(bookId, s.ttsVoice); } catch (e) { /* ignore */ }
    let manifest = (agg && agg.manifest) || null;
    if (!manifest) {
      try { manifest = await Prebuilt.manifestAll(bookId, s.ttsVoice); } catch (e) { /* ignore */ }
    }
    if (!manifest && mobile) {
      try { manifest = await Prebuilt.load(bookId, '*'); } catch (e) { /* ignore */ }
    }
    const local = mobile ? await Prebuilt.localInfo(bookId, '*') : null;
    const realHashes = agg && agg.hashes.size ? agg.hashes : null;
    const entries = (manifest && manifest.entries) || {};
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
      for (let i = 0; i < chapters.length; i++) {
        let units = [];
        try { units = await adapter.getUnitsForChapter(i) || []; } catch (e) { units = []; }
        units.forEach(u => {
          const t = (u && u.text ? u.text : (typeof u === 'string' ? u : '')) || '';
          if (!t.trim()) return;
          const h = Prebuilt.hashForText(bookId, (manifest && manifest.voice) || s.ttsVoice, t);
          if (!h || (realHashes && !realHashes.has(h))) return;
          if (!byCh[i]) byCh[i] = { remote: 0, local: 0 };
          byCh[i].remote++;
          if (local && local.hashes && local.hashes.has(h)) byCh[i].local++;
        });
      }
    }
    tocPrebuiltState = { bookId, byCh };
    applyTocPrebuiltBadges();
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
      if (!silent) toast('当前没有可复制的内容');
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
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
    if (!silent) {
      // 复制本屏/本章：屏幕浮层提示，几秒后消失，不写进消息记录
      if (typeof floatText === 'string' && floatText) screenToast(floatText);
      else toast('已复制到剪贴板');
    }
    return true;
  }

  function populateVoices() {
    const select = $('#set-tts-voice');
    const voices = TTS.getVoices();
    const currentValue = Settings.get().ttsVoice;
    select.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = '系统默认';
    select.appendChild(auto);
    voices.forEach(voice => {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.name;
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
  function bindPlaybackRate() {
    const inputs = [$('#playback-rate'), $('#mobile-playback-rate'), $('#float-playback-rate')].filter(Boolean);
    const labels = [$('#playback-rate-val'), $('#mobile-playback-rate-val'), $('#float-playback-rate-val')].filter(Boolean);
    const box = $('#speed-float');
    const btn = $('#btn-speed');
    const fmt = v => {
      const n = Number(v) / 100;
      return (Number.isInteger(n) ? n.toFixed(1) : n.toFixed(2).replace(/0$/, '')) + 'x';
    };
    // 滑块本身永远只表示 0.5x~3x（拖到最右就是 3x，刻度长、好精细控制）；
    // 键盘/滚轮能继续加到 8x，这时滑块停在最右端不动、只有数字标签继续变大。
    const render = v => {
      inputs.forEach(el => { if (el) el.value = Math.min(300, v); });
      labels.forEach(el => { el.textContent = fmt(v); });
    };
    // 统一倍速入口：clamp 50~800（0.5x~8x），同步三处 UI / TTS / 设置持久化。
    // 滚轮、键盘（a/s/d/g/r）都走这里可到 8x；手动拖滑块在 input 事件里另限到 3x。
    const setRate = v => {
      const raw = Number(v);
      const n = Math.max(50, Math.min(800, Math.round(Number.isFinite(raw) ? raw : 100)));
      render(n);
      Settings.set('playbackRate', n);
      if (window.TTS && TTS.setPlaybackRate) TTS.setPlaybackRate(n);
      schedulePushState();
      return n;
    };
    window.readerSetRate = setRate;
    window.readerAdjustRate = delta => setRate((Settings.get().playbackRate || 100) + delta);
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
      // 手动拖滑块最高只到 3x（最右端）；键盘 a/s/d/g/r 与滚轮才允许突破到 8x，
      // 突破时滑块仍停在最右端、只有数字变化（render 里已把滑块 value 限到 300）。
      setRate(Math.min(300, Number(el.value) || 100));
    }));
    // 「播放加速」那一栏内滚轮上下滚即可加速/减速：上滚加速、下滚减速，每格 0.1x。
    // 悬浮调速窗与 AI 面板/手机面板的倍速行都绑定，避免不同入口行为不一致。
    const wheelTargets = [box].concat(Array.prototype.slice.call(document.querySelectorAll('.speed-control'))).filter(Boolean);
    wheelTargets.forEach(el => el.addEventListener('wheel', e => {
      if (e.ctrlKey) return;
      e.preventDefault();
      window.readerAdjustRate(e.deltaY < 0 ? 10 : -10);
    }, { passive: false }));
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

    window.addEventListener('reader-settings-applied', () => render(Settings.get().playbackRate || 100));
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
    // 语音面板里的「只朗读当前一章」勾选框：手机与电脑都显示，朗读中切换也即时生效。
    const onlyChapterEl = $('#set-only-chapter');
    if (onlyChapterEl) {
      onlyChapterEl.checked = settings.onlyCurrentChapter === true;
      onlyChapterEl.addEventListener('change', () => {
        Settings.set('onlyCurrentChapter', onlyChapterEl.checked);
        schedulePushState();
        // 朗读中只改设置，由 TTS 章边界拦住；未朗读时重建队列，连下一章都不预取。
        if (adapter && !(TTS.state && TTS.state().playing)) refreshTtsUnits();
        toast(onlyChapterEl.checked ? '已开启：读完本章自动停止' : '已关闭：读完自动继续下一章');
      });
      window.addEventListener('reader-settings-applied', () => {
        onlyChapterEl.checked = Settings.get().onlyCurrentChapter === true;
      });
    }
    // 已有预合成也用新音色朗读：勾选后忽略预合成、走实时合成；切换即清音频缓存生效。
    const freshVoiceEl = $('#set-force-fresh-voice');
    if (freshVoiceEl) {
      freshVoiceEl.checked = settings.forceFreshVoice === true;
      freshVoiceEl.addEventListener('change', () => {
        Settings.set('forceFreshVoice', freshVoiceEl.checked);
        schedulePushState();
        if (window.TTS && TTS.clearAudioCache) TTS.clearAudioCache();
        toast(freshVoiceEl.checked
          ? '已开启：朗读忽略预合成，改用当前新音色实时合成'
          : '已关闭：有预合成的句子优先播放预合成音频');
      });
      window.addEventListener('reader-settings-applied', () => {
        freshVoiceEl.checked = Settings.get().forceFreshVoice === true;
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
        if (key === 'ttsEngine') refreshVoices();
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
        if (key === 'theme') applyThemeToContent();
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
        Settings.set(key, Number(el.value));
        recordLookChange(key, Number(el.value));
        if (key === 'rate') Settings.setVoiceRate(Settings.get().ttsVoice, Number(el.value));
        schedulePushState();
        if (['size', 'line', 'para', 'margin'].includes(key) && adapter && adapter.applyLayout) {
          const snap = captureScrollPos();
          adapter.applyLayout();
          restoreScrollPos(snap);
        }
      });
      // 拖动松手后再强制重排一次：字号/行距/边距变化必须让 EPUB 按新几何重新分页，
      // 否则部分书的 computed line-height 恰好不变，rendition 不重建导致文字裁切/溢出。
      // 放在 change（松手）而不是 input（拖动中），避免拖动过程反复重建卡顿。
      if (['size', 'line', 'margin'].includes(key)) {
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
    $('#btn-sync-test').onclick = async () => {
      Settings.set('syncAddress', $('#sync-address').value.trim());
      const btn = $('#btn-sync-test');
      const status = $('#sync-status');
      const oldLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = '连接中…';
      status.textContent = '连接中…';
      try {
        const info = await Sync.ping();
        status.textContent = '已连接';
        toast('连接成功：' + (info.addresses || []).join(', '));
        refreshRemoteList();
      } catch (e) {
        status.textContent = '未连接';
        toast('连接失败：' + ((e && e.message) || e) + '（确认电脑已运行、同一 Wi-Fi、防火墙放行 8766）');
      } finally {
        btn.disabled = false;
        btn.textContent = oldLabel;
      }
    };
    $('#btn-sync-info').onclick = async () => {
      try {
        const current = await Sync.info();
        const address = (current.addresses || [])[0];
        if (!address) { toast('未获取到局域网地址'); return; }
        // 电脑本机走同源/127.0.0.1:8765；手机和局域网设备必须走 8766 代理。
        const url = isMobileUi()
          ? 'http://' + address + ':8766'
          : 'http://127.0.0.1:8765';
        $('#sync-address').value = url;
        Settings.set('syncAddress', url);
        toast('已填入电脑地址：' + url);
      } catch (e) {
        toast('请先确保电脑端正在运行');
      }
    };
    $('#btn-sync-pull-state').onclick = async () => {
      try {
        recordNow('sync', '同步拉取时');
        await Sync.pullState();
        await renderLibrary();
        toast('进度与书签已拉取（已按本地更新合并）');
        renderBookmarks();
      }
      catch (e) { toast('拉取失败：' + e.message); }
    };
    $('#btn-sync-push-state').onclick = async () => {
      try {
        recordNow('sync', '同步上传时');
        await Sync.pushState();
        toast('进度与书签已上传');
      }
      catch (e) { toast('上传失败：' + e.message); }
    };
    $('#btn-sync-pull-books').onclick = async () => {
      const btn = $('#btn-sync-pull-books');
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
    $('#btn-sync-push-books').onclick = async () => {
      try {
        recordNow('sync', '同步上传书籍时');
        const count = await Sync.uploadAll();
        toast('已上传 ' + count + ' 本书');
        refreshRemoteList();
      } catch (e) { toast('上传失败：' + e.message); }
    };
  }

  // ---- 预合成章节范围选择：点选 / 鼠标拖动连选 / 全选 ----
  // 音色简称：固定几个常用音色用 2~3 字，其它音色按显示名/ID 取前 3 字。
  const VOICE_SHORT = {
    gpt_dafeiyu: '大肥鱼', gpt_cn_manbo: '曼波', gpt_bili_yunxi: '云希',
    gpt_wushi: '巫师', gpt_shijuju: '诗歌剧', manbo: '曼波',
    default: '默认', system: '系统', local: '本地', android: '安卓'
  };
  function voiceShort(id, name) {
    const key = String(id || '');
    if (VOICE_SHORT[key]) return VOICE_SHORT[key];
    const label = String(name || key || '').split(/[·\s（(]/)[0];
    return (label || key || '未知').slice(0, 3);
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
  let chapterTextsCache = null;
  let lastPickerBookId = '';
  async function refreshChapterProgress() {
    const list = $('#chapter-pick-list');
    if (!list || !adapter || !currentBook || !window.Prebuilt) return;
    if (document.body.dataset.panel !== 'ai') return; // 只在预合成界面刷新，避免全书遍历开销
    const s = Settings.get();
    try { await Prebuilt.load(currentBook.id, s.ttsVoice); } catch (e) { /* ignore */ }
    const st = await Prebuilt.status(currentBook.id, s.ttsVoice);
    const chapters = adapter.chapters || [];
    if (!chapterTextsCache || lastPickerBookId !== currentBook.id || chapterTextsCache.length !== chapters.length) {
      chapterTextsCache = new Array(chapters.length);
      lastPickerBookId = currentBook.id;
    }
    const indices = selectedChapters ? Array.from(selectedChapters) : chapters.map((_, i) => i);
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      if (chapterTextsCache[i]) continue;
      let units = [];
      if (adapter.getUnitsForChapter) {
        try { units = await adapter.getUnitsForChapter(i) || []; } catch (e) { units = []; }
      }
      chapterTextsCache[i] = units.map(u => {
        const t = (u && u.text) ? u.text : (typeof u === 'string' ? u : '');
        return String(t).trim();
      }).filter(Boolean);
    }
    const currentText = String(st.currentText || '').trim();
    Array.prototype.forEach.call(list.children, item => {
      const i = Number(item.getAttribute('data-ch'));
      const texts = chapterTextsCache[i] || [];
      // 完成/部分完成由 refreshPrebuiltChapterView 按真实清单写到同一列表，
      // 这里只标当前正在合成的章节，避免两个来源互相覆盖徽标。
      item.classList.remove('pb-doing');
      if (currentText && texts.indexOf(currentText) >= 0) item.classList.add('pb-doing');
    });
  }
  function renderChapterPicker() {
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
      item.appendChild(detail);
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
    let drag = null;
    const itemAt = (x, y) => {
      const el = document.elementFromPoint(x, y);
      return el && el.closest ? el.closest('.chapter-pick-item') : null;
    };
    const applyRange = (a, b, on) => {
      if (!selectedChapters) selectedChapters = new Set();
      const lo = Math.min(a, b), hi = Math.max(a, b);
      for (let i = lo; i <= hi; i++) {
        if (on) selectedChapters.add(i); else selectedChapters.delete(i);
      }
      updateChapterPick();
    };
    list.addEventListener('pointerdown', event => {
      const item = event.target && event.target.closest ? event.target.closest('.chapter-pick-item') : null;
      if (!item) return;
      event.preventDefault();
      const i = Number(item.getAttribute('data-ch'));
      const on = !(selectedChapters && selectedChapters.has(i));
      drag = { last: i, on, mouse: event.pointerType === 'mouse' };
      applyRange(i, i, on);
      if (drag.mouse && list.setPointerCapture) {
        try { list.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
      }
    });
    list.addEventListener('pointermove', event => {
      if (!drag || !drag.mouse) return;
      const item = itemAt(event.clientX, event.clientY);
      if (!item || !list.contains(item)) return;
      const i = Number(item.getAttribute('data-ch'));
      if (i === drag.last) return;
      applyRange(drag.last, i, drag.on);
      drag.last = i;
    });
    const endDrag = () => { drag = null; };
    document.addEventListener('pointerup', endDrag);
    document.addEventListener('pointercancel', endDrag);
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
      if (agg && agg.manifest && Object.keys(agg.manifest.entries || {}).length) {
        const entries = agg.manifest.entries || {};
        const real = agg.hashes && agg.hashes.size ? agg.hashes : null;
        ReadAdapters.setPrebuiltDone(Object.keys(entries)
          .filter(h => !real || real.has(h))
          .map(h => (entries[h] || {}).text).filter(Boolean));
        applied = true;
      } else if (isMobileUi()) {
        // 连不上电脑时用本机已下载的全部音色兜底
        const list = await Prebuilt.localTexts(currentBook.id, '*');
        ReadAdapters.setPrebuiltDone(list);
        applied = true;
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
  let lastChapterViewAt = 0;
  function textInSet(set, text) {
    const n = String(text == null ? '' : text).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim();
    if (!n) return false;
    if (set.has(n)) return true;
    let found = false;
    set.forEach(x => { if (x.indexOf(n) >= 0 || (n.length >= 10 && n.indexOf(x) >= 0)) found = true; });
    return found;
  }
  async function refreshPrebuiltChapterView(force) {
    const box = $('#prebuilt-storage');
    // 与章节选择共用同一个列表，只更新右侧状态文字，不重建 DOM（否则勾选会丢）
    const list = $('#chapter-pick-list');
    if (!currentBook || (!box && !list)) return;
    const now = Date.now();
    if (!force && now - lastChapterViewAt < 1500) return; // 轮询时避免反复遍历章节
    lastChapterViewAt = now;
    const s = Settings.get();
    const mobile = isMobileUi();
    // 手机和电脑都按整本书所有音色合计显示，不再锁定某一次记住的音色。
    let agg = null;
    try { agg = await Prebuilt.aggregate(currentBook.id, s.ttsVoice); } catch (e) { /* ignore */ }
    let manifest = (agg && agg.manifest) || null;
    if (!manifest) {
      try { manifest = await Prebuilt.manifestAll(currentBook.id, s.ttsVoice); } catch (e) { /* ignore */ }
    }
    const local = mobile ? await Prebuilt.localInfo(currentBook.id, '*')
                         : { count: 0, bytes: 0, hashes: new Set(), formats: {} };
    if (!manifest && mobile) {
      try { manifest = await Prebuilt.load(currentBook.id, '*'); } catch (e) { /* ignore */ }
    }

    // 手机和电脑统一按服务端「磁盘真实文件」统计显示：清单残留、回退成 wav/bin、
    // 音色换过，都能显示实际能播的音频，不再直接数清单条目。
    let realBook = null;
    let realHashes = null;
    if (agg) {
      realBook = { done: agg.done, bytes: agg.bytes, formats: agg.formats, missing: agg.missing };
      realHashes = agg.hashes.size ? agg.hashes : null;
    }

    const entries = (manifest && manifest.entries) || {};
    const hashes = Object.keys(entries);
    if (box) {
      const bits = [];
      if (realBook) {
        const fl = Prebuilt.formatLabel(realBook.formats);
        const voicesPart = (agg && agg.voices.length > 1)
          ? '（合计 ' + agg.voices.length + ' 种音色）' : '';
        bits.push('电脑已合成 ' + realBook.done + ' 句' + voicesPart + ' · ' +
                  Prebuilt.formatBytes(realBook.bytes) + (fl ? '（' + fl + '）' : ''));
        if (realBook.missing) bits.push('清单残留 ' + realBook.missing + ' 句（无音频，不计入）');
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
      box.textContent = bits.length ? bits.join(' ｜ ') : '这本书还没有预合成音频（电脑端可先预合成）';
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
    let hasMeta = false;
    // 章节状态同样只数真实存在的音频（hash 来自 /prebuilt/list 的真实扫描）
    const statHashes = realHashes ? Array.from(realHashes).filter(h => entries[h]) : hashes;
    statHashes.forEach(h => {
      const e = entries[h] || {};
      if (e.chapter !== undefined && e.chapter !== null) {
        hasMeta = true;
        const ch = Number(e.chapter) || 0;
        remoteByCh[ch] = (remoteByCh[ch] || 0) + 1;
        if (local.hashes.has(h)) localByCh[ch] = (localByCh[ch] || 0) + 1;
        // 同一句可能合成了多个音色：服务端 entry.voices 列出全部，逐个数进去
        const vs = Array.isArray(e.voices) && e.voices.length
          ? e.voices : [String(e.voice || '')];
        if (!voiceByCh[ch]) voiceByCh[ch] = Object.create(null);
        vs.forEach(v => {
          if (!v) return;
          voiceByCh[ch][v] = (voiceByCh[ch][v] || 0) + 1;
        });
      }
    });
    if (!hasMeta && adapter.getUnitsForChapter) {
      let localTexts = new Set();
      if (mobile && local.count) {
        try {
          const ts = await Prebuilt.localTexts(currentBook.id, '*');
          localTexts = new Set((ts || []).map(t => Prebuilt.normMatch(t)).filter(Boolean));
        } catch (e) { /* ignore */ }
      }
      for (let i = 0; i < chapters.length; i++) {
        let units = [];
        try { units = await adapter.getUnitsForChapter(i) || []; } catch (e) { units = []; }
        units.forEach(u => {
          const t = (u && u.text ? u.text : (typeof u === 'string' ? u : '')) || '';
          if (!t.trim()) return;
          const h = Prebuilt.hashForText(currentBook.id, (manifest && manifest.voice) || s.ttsVoice, t);
          if (h && (!realHashes || realHashes.has(h))) {
            remoteByCh[i] = (remoteByCh[i] || 0) + 1;
            if (local.hashes.has(h)) localByCh[i] = (localByCh[i] || 0) + 1;
            const v = String((manifest && manifest.voice) || s.ttsVoice || '');
            if (!voiceByCh[i]) voiceByCh[i] = Object.create(null);
            voiceByCh[i][v] = (voiceByCh[i][v] || 0) + 1;
          } else if (localTexts.size && textInSet(localTexts, t)) {
            localByCh[i] = (localByCh[i] || 0) + 1;
          }
        });
      }
    }
    // 用同一份真实音频统计同步目录徽标，切到目录时不用再全书遍历一遍
    const tocByCh = Object.create(null);
    chapters.forEach((ch, i) => { tocByCh[i] = { remote: remoteByCh[i] || 0, local: localByCh[i] || 0 }; });
    tocPrebuiltState = { bookId: currentBook.id, byCh: tocByCh };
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
      // 标题右侧原来显示「电脑 x/y」，改为在标题下第二行列音色构成
      const vmap = voiceByCh[i] || {};
      const vparts = Object.keys(vmap)
        .sort((a, b) => vmap[b] - vmap[a])
        .map(v => voiceShort(v, voiceName(v)) + ' ' + vmap[v]);
      const vline = item.querySelector('.pb-voices');
      if (vline) vline.textContent = vparts.length ? vparts.join('、') : '';
      const bits = [];
      if (mobile && l) bits.push('本机 ' + l);
      detail.textContent = bits.join(' · ');
      item.classList.toggle('has-remote', r > 0);
      item.classList.toggle('has-local', l > 0);
      item.classList.toggle('pb-done', !!total && r >= total);
      item.classList.toggle('pb-part', r > 0 && (!total || r < total));
    });
  }
  let prebuiltPollTimer = null;
  let lastPrebuiltAggSig = '';   // 汇总音频变化时强制刷新朗读清单（手机也会跟着更新）
  function setPrebuiltStatus(text, percent) {
    const el = $('#prebuilt-status');
    if (el && text) el.textContent = text;
    const bar = $('#prebuilt-progress-bar');
    if (bar) bar.style.width = Math.max(0, Math.min(100, percent || 0)) + '%';
    // 折叠时也能看到进度
    const mini = $('#prebuilt-mini-status');
    if (mini) {
      const p = Math.max(0, Math.min(100, percent || 0));
      mini.textContent = /失败/.test(text) ? '失败'
        : (p >= 100 ? '已完成' : (p > 0 ? Math.round(p) + '%' : ''));
    }
  }
  async function refreshPrebuiltStatus() {
    if (!currentBook) { setPrebuiltStatus('请先打开一本书。', 0); return; }
    const s = Settings.get();
    try {
      // 手机和电脑都统计所有音色合计，换音色/诗歌剧音色新增后仍能显示已有音频。
      const agg = await Prebuilt.aggregate(currentBook.id, s.ttsVoice).catch(() => null);
      const st = await Prebuilt.status(currentBook.id, s.ttsVoice);
      const aggDone = agg && agg.done ? agg.done : 0;
      const voiceNote = agg && agg.voices.length > 1
        ? '（合计 ' + agg.voices.length + ' 种音色，任意一种有音频都会直接播放）' : '';
      // 电脑端刚用另一个音色预合成完，手机下次刷新状态就重新加载朗读清单，
      // 不再停留在旧的单一音色索引上导致“手机这边显示没了”。
      const sig = aggDone + ':' + (agg ? Array.from(agg.hashes).sort().join(',') : '');
      if (sig !== lastPrebuiltAggSig) {
        lastPrebuiltAggSig = sig;
        if (window.TTS && TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        // 新增/删除音频后目录里的语音标记跟着更新
        refreshTocPrebuilt();
      }
      if (st.state === 'running' || st.state === 'cancelling') {
        const pct = st.total ? Math.round(st.done / st.total * 100) : 0;
        // 失败原因（lastError）直接显示出来：主批次结束后会自动串行补做一次，
        // 仍失败的才留到下次点开始，避免用户看到「失败 N 句」误以为数据丢了。
        const errPart = st.errors
          ? '，' + st.errors + ' 句失败' +
            (st.lastError ? '（' + String(st.lastError).slice(0, 80) + '）'
              : '（跑完会自动补做一次，仍失败才留到下次）')
          : '';
        setPrebuiltStatus('正在预合成：' + st.done + ' / ' + st.total + ' 句（' + pct + '%）' + errPart, pct);
      } else if (st.state === 'cancelled') {
        // 取消只停后续任务，已合成音频仍完整保留在磁盘上。
        const saved = st.savedCount != null ? st.savedCount : st.done;
        setPrebuiltStatus('已取消：本次新增 ' + st.done + ' 句，电脑已保留 ' + saved + ' 句可继续朗读；再点开始会从断处续跑。', st.total ? Math.round(st.done / st.total * 100) : 0);
      } else if (st.state === 'done' || aggDone) {
        // 分子/分母必须同为「当前分句」口径，否则会出现「已预合成 1767/702」这种
        // 分子超分母的错乱数字：aggDone 是磁盘上所有音色、所有历史分句音频的并集，
        // 旧的断点/分句音频一直累积；st.total/st.done 才是当前这套分句的句数与合成数。
        // 优先用服务端的当前分句统计；job 丢失（服务重启）时用前端朗读队列覆盖率兜底。
        const total = st.total || 0;
        let done = Math.min(st.done || 0, total || Infinity);
        let covReady = false;
        if ((!total || !st.done) && window.TTS && TTS.prebuiltCoverage) {
          const cov = TTS.prebuiltCoverage();
          if (cov.ready && cov.total) {
            done = Math.min(cov.covered, cov.total);
            covReady = true;
          }
        }
        // 磁盘累计音频数（含历史分句/多音色）只作补充说明，绝不当分子。
        const diskNote = aggDone && aggDone > done
          ? '（磁盘累计 ' + aggDone + ' 条音频，含历史分句/其它音色）' : '';
        if (isMobileUi()) {
          // 手机端显示电脑所有音色合计 + 本机所有已下载音频，不再只盯一个音色
          let local = 0;
          try { local = await Prebuilt.localCount(currentBook.id, '*'); } catch (e) { local = 0; }
          const pct = total ? Math.round(Math.min(local, total) / total * 100) : 100;
          const errMobile = st.errors ? '；已自动补做一次仍有 ' + st.errors + ' 句失败' : '';
          setPrebuiltStatus('电脑已合成 ' + done + ' / ' + (total || done) + ' 句' + voiceNote + diskNote + '，本机已下载 ' + local + ' 句' +
            errMobile + '。点「下载当前书的预合成音频」可离线朗读。', pct);
        } else {
          const errDone = st.errors
            ? '（已自动补做一次，仍有 ' + st.errors + ' 句失败，可稍后再点开始补做）' : '';
          setPrebuiltStatus('已预合成 ' + done + ' / ' + (total || done) + ' 句' + voiceNote + diskNote + errDone +
            '。朗读将直接播放本地音频。', 100);
        }
      } else {
        setPrebuiltStatus('未预合成。预合成后朗读会直接播放本地音频，无需实时等待，手机端连接本机 8766 也能使用。', 0);
      }
    } catch (e) {
      setPrebuiltStatus('未连接本地 AI 服务（8766），无法查询预合成状态。', 0);
    }
    refreshChapterProgress();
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
    const chapters = (adapter && adapter.chapters) || [];
    const texts = [];
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      let units = [];
      if (adapter && adapter.getUnitsForChapter) {
        try { units = await adapter.getUnitsForChapter(i) || []; } catch (e) { units = []; }
      }
      const ch = chapters[i] || {};
      const chTitle = ch.title ? ch.title : '第 ' + (i + 1) + ' 章';
      units.forEach(u => {
        const t = (u && u.text ? u.text : (typeof u === 'string' ? u : '')) || '';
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
      sel.appendChild(follow);
      voices.forEach(v => {
        const opt = document.createElement('option');
        opt.value = String(v.id == null ? '' : v.id);
        opt.textContent = String(v.name || v.id || '');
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
  function prebuiltParams() {
    const s = Settings.get();
    const wSel = $('#prebuilt-workers');
    if (!isMobileUi()) {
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
    if (remotePrebuiltActive) {
      // 任务在电脑上跑，手机切后台/锁屏不该打断；只停轮询，回来再续上看进度。
      stopPrebuiltPoll();
      return;
    }
    const s = Settings.get();
    if (window.Prebuilt && Prebuilt.cancelBeacon) Prebuilt.cancelBeacon(currentBook.id, s.ttsVoice);
    stopPrebuiltPoll();
  }
  function startPrebuiltPoll(remote) {
    if (remote) remotePrebuiltActive = true;
    stopPrebuiltPoll();
    let autoDownloaded = false;
    prebuiltPollTimer = setInterval(async () => {
      const note = remote ? $('#remote-prebuilt-status') : null;
      await refreshPrebuiltStatus();
      const s = Settings.get();
      try {
        const st = await Prebuilt.status(currentBook ? currentBook.id : '', s.ttsVoice);
        if (st.state === 'running' || st.state === 'cancelling') {
          // 手机远程时把“电脑工作到哪了”持续写在状态栏，而不是只弹一下就消失
          if (remote && note) {
            const done = Number(st.done || 0);
            const total = Number(st.total || 0);
            const pct = total ? Math.round(done * 100 / total) : 0;
            const cur = String(st.currentText || '').trim();
            note.textContent = (st.state === 'cancelling' ? '电脑正在取消：'
              : '电脑已收到，正在合成：') + done + '/' + (total || '?') + ' 句（' + pct + '%）' +
              (cur ? ' · 当前：' + cur.slice(0, 20) : '');
          }
          return;
        }
        stopPrebuiltPoll();
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        if (remote && st.state === 'done' && !autoDownloaded) {
          autoDownloaded = true;
          remotePrebuiltActive = false;
          if (note) note.textContent = '电脑已合成完成，正在把音频下载到手机…';
          toast('电脑预合成完成，正在自动下载音频到手机…');
          try {
            const r = await Prebuilt.autoDownload(40, 0, autoDlNotice);
            if (note) note.textContent = '电脑已合成完成，本次新增下载 ' + ((r && r.downloaded) || 0) + ' 句。';
            refreshPrebuiltDoneMarks();
            refreshPrebuiltChapterView(true);
          } catch (e) {
            if (note) note.textContent = '自动下载失败，可点「下载当前书的预合成音频」重试';
          }
        } else if (remote) {
          remotePrebuiltActive = false;
          if (note && st.state === 'cancelled') note.textContent = '电脑上的任务已取消，本次新增 ' + (st.done || 0) + ' 句；已合成的音频仍保留，可继续下载或续跑。';
          else if (note) note.textContent = '电脑上没有正在进行的任务（状态：' + (st.state || 'idle') + '）。';
        }
      } catch (e) {
        stopPrebuiltPoll();
        if (remote) {
          remotePrebuiltActive = false;
          if (note) note.textContent = '连不上电脑了，进度不再刷新；恢复后可重新发起。';
        }
      }
    }, 3000);
  }
  function bindPrebuilt() {
    bindChapterPicker();
    renderChapterPicker();
    // 电脑本机音色/语速跟随朗读设置，不必读取参数面板；手机远程才需要填充选项。
    if (isMobileUi()) loadPrebuiltConfig();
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
    if (details) {
      // 记住展开/折叠状态，默认展开（保持原来的使用习惯）。
      details.open = localStorage.getItem('reader.prebuilt.open') !== '0';
      details.addEventListener('toggle', () => {
        try { localStorage.setItem('reader.prebuilt.open', details.open ? '1' : '0'); } catch (e) { /* ignore */ }
        // 展开时把已合成句子在正文划出来（折叠时无需刷新）
        if (details.open) { refreshPrebuiltDoneMarks(); refreshPrebuiltChapterView(true); }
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
      setPrebuiltStatus('正在收集章节句子…', 0);
      try {
        // 带上章节信息：服务端写进 manifest，手机端下载时能看出哪些章节有音频
        const texts = await collectPrebuiltUnits(indices, (k, total) => {
          if (k % 10 === 0) setPrebuiltStatus('正在收集句子… 第 ' + (k + 1) + ' / ' + total + ' 章', 0);
        });
        if (!texts.length) { toast('没能提取到可朗读的句子'); return; }
        setPrebuiltStatus('已收集 ' + texts.length + ' 句，正在提交到电脑端批量合成…', 0);
        const p = prebuiltParams();
        const voice = p.voice || s.ttsVoice;
        const r = await Prebuilt.start(currentBook.id, currentBook.name, voice, p.rate, texts, p.workers, false, force);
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
          toast('已把 ' + r.appended + ' 句新勾选内容加入当前预合成队列，接着合成');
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
    if (startBtn) startBtn.onclick = () => startPrebuilt(false);
    const overwriteBtn = $('#btn-prebuilt-overwrite');
    if (overwriteBtn) overwriteBtn.onclick = () => startPrebuilt(true);
    const cancelBtn = $('#btn-prebuilt-cancel');
    if (cancelBtn) cancelBtn.onclick = async () => {
      if (!currentBook) return;
      const s = Settings.get();
      await Prebuilt.cancel(currentBook.id, s.ttsVoice);
      toast('已请求取消预合成');
      refreshPrebuiltStatus();
    };
    const refreshBtn = $('#btn-prebuilt-refresh');
    if (refreshBtn) refreshBtn.onclick = async () => {
      await refreshPrebuiltStatus();
      if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
    };
    // 手机端：只下载「当前这本书」在电脑上已合成好的音频到本机，离线可播。
    const downloadBtn = $('#btn-prebuilt-download');
    if (downloadBtn) downloadBtn.onclick = async () => {
      if (!currentBook) { toast('请先打开一本书'); return; }
      const s = Settings.get();
      setPrebuiltStatus('正在读取电脑上的预合成清单…', 0);
      let manifest;
      try {
        // 下载整本书所有音色的预合成音频（含电脑刚用诗歌剧音色做好的），
        // 不再只下载当前设置音色那一份。
        manifest = await Prebuilt.manifestAll(currentBook.id, s.ttsVoice);
        if (!manifest || !Object.keys(manifest.entries || {}).length) {
          manifest = await Prebuilt.manifest(currentBook.id, s.ttsVoice);
        }
      } catch (e) {
        toast('连接电脑失败：' + (e && e.message ? e.message : e));
        setPrebuiltStatus('连接电脑失败，请确认电脑阅读器正在运行。', 0);
        return;
      }
      if (!manifest || !(manifest.entries && Object.keys(manifest.entries).length)) {
        toast('这本书在电脑上还没有预合成音频');
        setPrebuiltStatus('这本书在电脑上还没有预合成。请在电脑端先预合成这本书。', 0);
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
        setPrebuiltStatus('本机已下载全部 ' + total + ' 句预合成音频，可离线朗读。', 100);
        toast('当前书的预合成音频已是最新');
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        return;
      }
      downloadBtn.disabled = true;
      setPrebuiltStatus('正在下载 ' + pending.length + ' 句预合成音频到本机…', 0);
      try {
        const result = await Prebuilt.downloadLocal(currentBook.id, useVoice, pending, (done, total) => {
          setPrebuiltStatus('正在下载预合成音频 ' + done + ' / ' + total + ' 句…', total ? Math.round(done / total * 100) : 0);
        });
        const cached = await Prebuilt.localCount(currentBook.id, useVoice);
        const total = Object.keys(manifest.entries).length;
        setPrebuiltStatus('本机已下载 ' + cached + ' / ' + total + ' 句，可离线朗读。' +
          (result.failed ? '（失败 ' + result.failed + ' 句）' : ''), total ? Math.round(cached / total * 100) : 100);
        toast('已下载 ' + result.downloaded + ' 句预合成音频' + (result.failed ? '，失败 ' + result.failed + ' 句' : ''));
        if (TTS.refreshPrebuilt) TTS.refreshPrebuilt(true);
        refreshPrebuiltDoneMarks();
        refreshPrebuiltChapterView(true);
        refreshTocPrebuilt();
      } catch (e) {
        toast('下载失败：' + (e && e.message ? e.message : e));
      } finally {
        downloadBtn.disabled = false;
      }
    };
    // 手机端：清掉当前书已下载到本机的预合成音频，释放空间；
    // 电脑上的预合成保留，之后还能重新下载。
    const deleteBtn = $('#btn-prebuilt-delete');
    if (deleteBtn) deleteBtn.onclick = async () => {
      if (!currentBook) { toast('请先打开一本书'); return; }
      if (!window.confirm('删除《' + currentBook.name + '》已下载到手机的预合成音频？\n电脑上的预合成会保留，之后可重新下载。')) return;
      deleteBtn.disabled = true;
      setPrebuiltStatus('正在删除本机预合成音频…', 0);
      try {
        const r = await Prebuilt.removeLocal(currentBook.id);
        if (TTS.clearAudioCache) TTS.clearAudioCache();
        if (TTS.refreshPrebuilt) await TTS.refreshPrebuilt(true);
        toast(r.removed ? ('已删除本机预合成音频 ' + r.removed + ' 句（' + Prebuilt.formatBytes(r.bytes) + '）')
                        : '这本书没有本机预合成音频');
        refreshPrebuiltDoneMarks();
        refreshPrebuiltChapterView(true);
        setPrebuiltStatus(r.removed ? '已删除本机预合成音频，可重新下载。' : '本机没有预合成音频。', 0);
      } catch (e) {
        toast('删除失败：' + (e && e.message ? e.message : e));
      } finally {
        deleteBtn.disabled = false;
      }
    };
    // 电脑端：删除当前书在电脑上的全部预合成音频（所有音色），书本身保留。
    // 删完自动刷新状态/正文标记，可随时用「补做未合成」重新生成。
    const deleteDesktopBtn = $('#btn-prebuilt-delete-desktop');
    if (deleteDesktopBtn) deleteDesktopBtn.onclick = async () => {
      if (!currentBook) { toast('请先打开一本书'); return; }
      if (!window.confirm('删除《' + currentBook.name + '》在电脑上的全部预合成音频（含所有音色）？\n书本身会保留，之后可重新预合成。')) return;
      deleteDesktopBtn.disabled = true;
      setPrebuiltStatus('正在删除电脑上这本书的预合成音频…', 0);
      try {
        const r = await Prebuilt.removeRemote(currentBook.id);
        if (TTS.clearAudioCache) TTS.clearAudioCache();
        if (TTS.refreshPrebuilt) await TTS.refreshPrebuilt(true);
        const deleted = r && Number(r.deleted) ? r.deleted : 0;
        if (r && r.ok === false && r.errors && r.errors.length) {
          toast('预合成删除部分失败：' + r.errors.join('；'));
        } else {
          toast(deleted ? ('已删除电脑上这本书的预合成音频 ' + deleted + ' 个音色' +
                (r.bytes ? '（释放 ' + Prebuilt.formatBytes(r.bytes) + '）' : '')) : '这本书在电脑上没有预合成音频');
        }
        refreshPrebuiltDoneMarks();
        refreshPrebuiltChapterView(true);
        setPrebuiltStatus(deleted ? '这本书在电脑上的预合成已删除，可重新预合成。' : '这本书在电脑上没有预合成音频。', 0);
      } catch (e) {
        setPrebuiltStatus('删除失败：' + (e && e.message ? e.message : e), 0);
        toast('删除失败：' + (e && e.message ? e.message : e));
      } finally {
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
    const blocks = Array.prototype.slice.call(panel.querySelectorAll('details'));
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
    const startBtn = $('#btn-prebuilt-remote-start');
    const cancelBtn = $('#btn-prebuilt-remote-cancel');
    if (startBtn) startBtn.onclick = async () => {
      if (!currentBook || !adapter) { toast('请先在书架打开这本书'); return; }
      if (!Sync.base() && location.protocol === 'file:') { toast('请先在同步面板填电脑地址'); return; }
      const chapters = adapter.chapters || [];
      const indices = selectedChapters
        ? Array.from(selectedChapters).sort((a, b) => a - b)
        : chapters.map((_, i) => i);
      if (!indices.length) { toast('请先选择章节，或点「全选」'); return; }
      const note = $('#remote-prebuilt-status');
      if (note) note.textContent = '正在从本书收集句子…';
      let texts;
      try {
        texts = await collectPrebuiltUnits(indices, (k, total) => {
          if (k % 10 === 0 && note) note.textContent = '正在收集句子… ' + (k + 1) + ' / ' + total + ' 章';
        });
      } catch (e) { toast('收集句子失败：' + (e && e.message ? e.message : e)); return; }
      if (!texts.length) { toast('没能从这本书提取到可朗读的句子'); return; }
      const s = Settings.get();
      const p = prebuiltParams();
      // 下拉选了具体音色就用它；保持“跟随朗读音色”时仍走原来的清单探测逻辑。
      const voice = p.voice || await resolveRemoteVoice(currentBook.id, s.ttsVoice);
      if (note) note.textContent = '正在提交 ' + texts.length + ' 句到电脑（' + voice + '、语速 ' + p.rate + '%、' + p.workers + ' 路）…';
      setPrebuiltStatus('正在提交到电脑批量合成…', 0);
      try {
        const r = await Prebuilt.start(currentBook.id, currentBook.name, voice, p.rate, texts, p.workers, true);
        Prebuilt.rememberVoice(currentBook.id, voice);
        remotePrebuiltActive = true;
        if (note) note.textContent = '电脑已收到任务（共 ' + (r.total || texts.length) + ' 句），正在准备合成…可以锁屏离开。';
        toast(r.started ? ('电脑已收到并开始预合成 ' + r.total + ' 句') : '电脑已收到：这本书正在合成中');
        startPrebuiltPoll(true);
      } catch (e) {
        const msg = (e && e.message ? e.message : String(e));
        if (note) note.textContent = '电脑没收到任务：' + msg + '（请确认电脑阅读器正在运行、地址正确）';
        toast('远程预合成失败：' + msg);
        setPrebuiltStatus('远程预合成提交失败：' + msg, 0);
      }
    };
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

  async function refreshRemoteList() {
    const list = $('#remote-list');
    list.innerHTML = '<div class="hint">正在获取桌面书库…</div>';
    try {
      const [remote, localBooks] = await Promise.all([Sync.listRemote(), BookStore.listBooks()]);
      const localIds = new Set(localBooks.map(book => book.id));
      list.innerHTML = '';
      if (!remote.length) {
        list.innerHTML = '<div class="hint">桌面书库为空。请在电脑端点「上传全部书籍」，或重启电脑端阅读器自动补传。</div>';
        return;
      }
      remote.forEach(item => {
        const downloaded = localIds.has(item.id);
        const row = document.createElement('div');
        row.className = 'list-item';
        row.innerHTML = '<div class="item-main"><div class="item-title"></div><div class="item-sub"></div></div>';
        row.querySelector('.item-title').textContent = item.name;
        row.querySelector('.item-sub').textContent =
          String(item.type || '').toUpperCase() + ' · ' + formatSize(item.size) + (downloaded ? ' · 已在书架' : '');
        const button = document.createElement('button');
        button.className = 'item-action';
        button.textContent = downloaded ? '打开' : '下载';
        button.onclick = async event => {
          event.stopPropagation();
          if (!downloaded) {
            // 下载开始就给可见反馈：按钮转入「下载中」，并在信息栏记一条。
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
              // 手机端下载后留在同步面板，方便一次连续下载多本；电脑端仍切到书架。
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
          if (!window.confirm('从电脑书库删除《' + item.name + '》？\n电脑上的预合成会一起删除，本机已下载的书架副本会保留。')) return;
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
        list.appendChild(row);
      });
    } catch (e) {
      list.innerHTML = '<div class="hint">未连接到桌面端，请填写地址并测试连接。</div>';
    }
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
    // 停止后重新点「开始朗读」：把游标归零，从当前书/当前章第一句重新开始，
    // 否则会停在上次读完的位置继续，看起来像"焦点没回到开头"。
    if (TTS.seek) TTS.seek(0);
    if (adapter && adapter.highlight && currentUnits && currentUnits.length) {
      try { await adapter.highlight(0, false, currentUnits[0].text); } catch (e) { /* ignore */ }
    }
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
    TTS.installNativeListeners();
    TTS.setCallbacks({
      onStart(unit, index) {
        const total = TTS.state().total || 1;
        setTtsButtons('play');
        const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = Math.round((index / total) * 100) + '%';
        if (adapter && adapter.highlight) {
          // 跨章队列的 index 是全书索引，正文 DOM 用的是章内索引
          const local = unit.localIndex !== undefined ? unit.localIndex : unit.index;
          // 带上当前朗读文本：正文按文本定位，避免章内索引错位划到上一句。
          // EPUB 一章常跨多个 spine 文件，朗读到下一页的句子时先自动翻到那页，
          // 再高亮（以前只高亮当前 iframe，找不到就停在上一页，看着像朗读不会翻页）。
          const task = adapter.ensureUnitVisible
            ? Promise.resolve(adapter.ensureUnitVisible(unit)).then(() => adapter.highlight(local, false, unit.text))
            : adapter.highlight(local, false, unit.text);
          Promise.resolve(task).then(() => renderLocation()).catch(() => {});
        }
        syncTocActive();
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
          if (adapter.highlight) {
            try { await adapter.highlight(localIndex, true); } catch (e) { /* ignore */ }
          }
          updateLocation();
        }
      },
      onStatus(status) {
        $('#tts-status').textContent = status;
        if (status === '已暂停') setTtsButtons('pause');
        else if (status === '朗读中') setTtsButtons('play');
      },
      // 非致命提示（如 AI 语音失败改用系统语音）弹窗告知，不塞进状态栏挤乱 UI
      onNotice(message) {
        toast(message);
      },
      onFinish() {
        // 勾选「只朗读当前一章」：不管队列里有没有下一章，读完本章就停。
        if (Settings.get().onlyCurrentChapter) {
          $('#tts-status').textContent = '本章已读完';
          const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '100%';
          setTtsButtons('stop');
          toast('当前章节已读完，已按设置停止');
          return;
        }
        // 队列只预载到下一章；读完若还有后续章节，继续构建队列接着读
        if (autoContinue && adapter && adapter.chapterIndex + 1 < adapter.chapters.length) {
          (async () => {
            await adapter.goToChapter(adapter.chapterIndex + 1);
            await refreshTtsUnits();
            updateLocation();
            TTS.play();
          })().catch(err => toast('继续朗读失败：' + (err && err.message ? err.message : err)));
          return;
        }
        $('#tts-status').textContent = '已完成';
        const _pb = $('#tts-progress-bar'); if (_pb) _pb.style.width = '100%';
        setTtsButtons('stop');
        toast('朗读完成');
      },
      onError(message) {
        toast(message);
        $('#tts-status').textContent = '出错';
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
        const unit = d && info && d.querySelector('.tts-unit[data-tts="' + info.index + '"]');
        text = unit ? unit.textContent : '';
      } catch (e) { /* ignore */ }
      return startFromUnitIndex(index, '已从选中位置开始朗读', { index, text });
    }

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
    }

    // 手机端没有键盘/右键，点正文里的句子就能从那句开始朗读。
    // 正文句子都带 data-tts 索引；抽屉侧栏里的按钮不作处理。
    window.readerOnUnitTap = event => {
      if (!isMobileUi()) return;
      const el = event.target && event.target.closest ? event.target.closest('.tts-unit[data-tts]') : null;
      if (!el) return;
      // 手机端已去掉选区浮动框：点句子就从该句朗读（startFromUnitIndex 会清掉选区）。
      // 不再因为「选区未收起」而跳过，否则用户选一段文字后点句子会没反应。
      const localIndex = Number(el.getAttribute('data-tts'));
      if (!Number.isFinite(localIndex)) return;
      event.preventDefault();
      // 点句子就从该句朗读，留在当前正文/目录界面，不再跳到 AI 朗读面板。
      // 页内序号交给 startFromUnitIndex，等整章队列刷新后再换算成朗读队列序号。
      startFromUnitIndex(localIndex, '已从该句开始朗读', {
        index: localIndex, text: el.textContent
      }).catch(() => {});
    };
    const contentRoot = document.getElementById('content');
    if (contentRoot) contentRoot.addEventListener('click', window.readerOnUnitTap);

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
    // 空格键切换播放/暂停（正文阅读页与 AI 朗读页都可用）；焦点在输入控件、
    // 按钮或可编辑区域时不拦截，避免抢掉它们自己的空格行为。
    // EPUB 正文渲染在 iframe 内，焦点一旦进入正文，keydown 只落在 iframe 文档、
    // 不会冒泡到主文档，导致空格控制朗读失效（只有焦点回到侧栏等主文档区域才有效）。
    // 把同一套切换逻辑暴露给 iframe 的 keydown 桥接调用，保证焦点在正文/侧栏都能用。
    window.readerToggleTtsPlayPause = () => toggleTtsPlayPause();
    // 朗读快捷键（阅读页/侧栏通用）：空格=播放暂停，a/s/d/g=倍速 -1/-0.2/+0.2/+1，
    // r=当前倍速与 1 倍互换；焦点在输入控件等元素时不拦截。
    document.addEventListener('keydown', event => {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
      const t = event.target;
      if (t && t.closest && t.closest('input, textarea, select, button, summary, a, [contenteditable="true"]')) return;
      const k = String(event.key || '').toLowerCase();
      if (event.code === 'Space' || event.key === ' ') {
        event.preventDefault();
        window.readerToggleTtsPlayPause();
      } else if (k === 'a' || k === 's' || k === 'd' || k === 'g' || k === 'r') {
        event.preventDefault();
        if (window.readerRateKey) window.readerRateKey(k);
      }
    });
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

      // EPUB 等支持全书搜索的适配器遍历所有章节；其余退回当前已载入内容
      let results = [];
      if (adapter && adapter.searchAll) {
        try { results = (await adapter.searchAll(raw)) || []; } catch (e) { results = []; }
      }
      if (seqNow !== searchSeq) return;
      if (!results.length) {
        // 开简体时朗读单元已是简体、用户可能输繁体关键词；两边都无条件归一到简体再匹配。
        const canon = s => (window.ZhConvert ? ZhConvert.toSimplified(String(s || '')) : String(s || '')).toLowerCase();
        const kwN = canon(kw);
        currentUnits.forEach((unit, i) => {
          const text = String((unit && unit.text) || '');
          const p = canon(text).indexOf(kwN);
          if (p >= 0) results.push({ index: i, label: '', text: text.slice(Math.max(0, p - 18), p + raw.length + 30) });
        });
      }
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
            const canon = s => (window.ZhConvert ? ZhConvert.toSimplified(String(s || '')) : String(s || '')).toLowerCase();
            const kwN = canon(kw);
            const idx = currentUnits.findIndex(u => canon(u && u.text).includes(kwN));
            if (idx >= 0 && adapter.highlight) await adapter.highlight(idx);
          } else if (adapter && adapter.highlight && r.index !== undefined) {
            await adapter.highlight(r.index);
          }
          $('#search-bar').classList.add('hidden');
        };
        box.appendChild(item);
      });
    }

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
      const atNext = adapter.isAtEnd && adapter.isAtEnd();
      const atPrev = adapter.isAtStart && adapter.isAtStart();
      if ((dy > 0 && atNext) || (dy < 0 && atPrev)) {
        event.preventDefault();
        // EPUB 滚动模式：滚到当前内容顶/底就停住，不自动跳到下一章/下一页。
        // 想继续看后面内容请点「下一页/上一页」按钮或走目录（仍走 advanceSection）。
        if (adapter.advanceSection) return;
        wheelTurn(dy > 0 ? 1 : -1);
      }
    }, { passive: false });

    // 手机手指左右滑翻页（EPUB 由 epub.js 自己处理 iframe 内的触摸）
    bindSwipeTurn($('#viewport'));

    async function doCopyVisible() {
      if (!adapter) { toast('请先打开一本书'); return; }
      await copyToClipboard(await adapter.getVisibleText(), false, '已复制本屏');
    }
    async function doCopyChapter() {
      if (!adapter) { toast('请先打开一本书'); return; }
      await copyToClipboard(await adapter.getChapterText(), false, '已复制本章内容');
    }
    // 右上角复制菜单：点按钮弹出选择，选完执行并收起。
    const copyBtn = $('#btn-copy');
    if (copyBtn) copyBtn.onclick = () => {
      const sheet = $('#more-sheet'); if (sheet) sheet.classList.add('hidden');
      toggleCopyFloat();
    };
    const copyClose = $('#btn-copy-close');
    if (copyClose) copyClose.onclick = () => toggleCopyFloat(false);
    const menuVisible = $('#copy-menu-visible');
    if (menuVisible) menuVisible.onclick = async () => { await doCopyVisible(); toggleCopyFloat(false); };
    const menuChapter = $('#copy-menu-chapter');
    if (menuChapter) menuChapter.onclick = async () => { await doCopyChapter(); toggleCopyFloat(false); };

    $('#btn-add-bookmark').onclick = addBookmark;
    $('#btn-clear-history').onclick = () => {
      if (!window.confirm('确定清空所有阅读历史？')) return;
      ReadingHistory.clear();
      renderHistory();
      toast('阅读历史已清空');
    };
    // Windows 窗口贴合：只给 WebView2 壳显示，点一下让窗口上贴屏幕、下贴任务栏、宽 66%。
    const fitBtn = $('#btn-fit-window');
    if (fitBtn) {
      const isWin = window.__READER_PLATFORM__ === 'win' ||
        !!(window.chrome && window.chrome.webview);
      if (isWin) {
        fitBtn.classList.add('win-visible');
        fitBtn.onclick = () => {
          if (window.chrome && window.chrome.webview) {
            window.chrome.webview.postMessage({ type: 'window-fit' });
            toast('窗口已贴合：上贴屏幕、下贴任务栏、宽 66%');
          }
        };
      }
    }

    $('#viewport').addEventListener('scroll', () => {
      updateCustomScrollbar();
      if (adapter && Settings.get().mode === 'scroll') updateLocation();
    }, { passive: true });

    window.addEventListener('resize', () => {
      // 宽屏缩到手机宽度时补上视图标记：手机 CSS 靠 data-mobile-view 隐藏侧栏，
      // 缺了它侧栏和正文会同时显示，正文被挤窄、看起来像左右被裁切。
      const mobile = isMobileUi();
      if (mobile && !document.body.dataset.mobileView) {
        mobileShow(currentBook ? 'reader' : 'library');
      } else if (!mobile && document.body.dataset.mobileView) {
        delete document.body.dataset.mobileView;
        // 手机阅读视图会把侧栏收起，回到宽屏时直接清掉标记，避免状态恢复逻辑把它又藏起来。
        document.body.classList.remove('sidebar-hidden');
      }
      if (adapter) {
        if (adapter.handleResize) {
          // EPUB 自己处理：和它的 ResizeObserver 防抖合并，避免两次恢复互相冲掉。
          adapter.handleResize();
        } else if (adapter.applyLayout) {
          // 其它格式继续用滚动比例恢复。
          const snap = captureScrollPos();
          adapter.applyLayout();
          restoreScrollPos(snap);
        }
        updateLocation();
      }
      updateAiTopHeight();
      updateToolbarCompact();
      updateCustomScrollbar();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        // 关页面/切后台都会先走这里；EPUB 滚动模式此时布局已在拆、读到的是假 0，
        // 交给滚动时的实时保存即可，别用假位置覆盖。
        recordNow('exit', '切换到后台时', true);
        stopPrebuiltOnLeave();
      } else {
        // 切回前台：立即把电脑端的最新进度合并过来（用户往往就是这时想续读）
        backgroundSync();
        // 远程合成任务在电脑上继续跑，回来接着看进度；完成会自动下载音频。
        if (remotePrebuiltActive && currentBook) startPrebuiltPoll(true);
        if (currentBook && !ReadingHistory.hasDaily(currentBook.id)) recordNow('daily', '每日记录');
      }
    });
    window.addEventListener('pagehide', () => { recordNow('exit', '退出时', true); stopPrebuiltOnLeave(); });
    window.addEventListener('beforeunload', () => { recordNow('exit', '关闭时', true); stopPrebuiltOnLeave(); });

    setInterval(() => {
      if (currentBook && !ReadingHistory.hasDaily(currentBook.id)) recordNow('daily', '每日记录');
    }, 60000);

    window.readerRecordExit = () => recordNow('exit', '安卓切到后台时');
    window.readerDailyCheck = () => {
      if (currentBook && !ReadingHistory.hasDaily(currentBook.id)) recordNow('daily', '每日记录');
    };
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.addEventListener('message', event => {
        if (event.data && event.data.type === 'app-exit') recordNow('exit', '关闭窗口时', true);
      });
    }
    updateToolbarCompact();
  }

  async function init() {
    Settings.load();
    Settings.apply();
    bindReader();
    bindSettings();
    bindTts();
    bindSync();
    bindPrebuilt();
    bindRemotePrebuilt();
    bindAiAccordion();
    bindMobileNav();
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
          await openBook(lastId);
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
