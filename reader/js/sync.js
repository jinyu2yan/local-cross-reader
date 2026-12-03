/* 桌面 C++ 服务与安卓端之间的书籍 / 进度 / 书签 / 历史 / 设置同步 */
window.Sync = (function () {
  const LAST_BOOK_KEY = 'reader.lastBookId';
  const DEVICE_KEYS = ['syncAddress', 'pcHost', 'localAiUrl'];

  function base() {
    // 电脑端的页面就由本机 8765 服务提供，永远同源直连；
    // 即使设置里曾经填过局域网地址/8766，也不能把上传带到代理上（会被 CORS 预检拦住）。
    if (window.__READER_PLATFORM__ === 'win' && /^https?:$/.test(location.protocol)) return '';
    let address = (Settings.get().syncAddress || '').trim().replace(/\/+$/, '');
    if (address) {
      // 8765 是桌面程序本机专用口；手机/局域网一律改走 8766 反向代理。
      // 旧版本「获取地址」会把 8765 写进手机设置，导致 POST 预检失败。
      try {
        const u = new URL(address);
        if (u.port === '8765' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
          u.port = '8766';
          address = u.toString().replace(/\/+$/, '');
        }
      } catch (e) { /* 地址格式异常时保持原样，由 fetch 报错 */ }
    }
    // 手机上如果没填地址（或误填 127.0.0.1，那指向手机自己），用已保存的电脑 IP 兜底。
    if (location.protocol === 'file:' &&
        (!address || /^https?:\/\/127\.0\.0\.1(?::\d+)?\/?$/i.test(address))) {
      const savedHost = (Settings.get().pcHost || '').trim().replace(/^https?:\/\//i, '').split(/[:/]/)[0];
      const host = savedHost && savedHost !== '127.0.0.1' && savedHost !== 'localhost'
        ? savedHost : (Settings.defaultHost && Settings.defaultHost()) || '192.168.2.8';
      if (host) return 'http://' + host + ':8766';
    }
    if (!address && /^https?:$/.test(location.protocol)) return '';
    return address;
  }

  // 统一请求：带超时，避免网络不通时 fetch 一直挂着、界面毫无反应。
  // 默认 8 秒；下载整本书等长请求可显式传入更大 timeout。
  async function request(path, options) {
    options = options || {};
    const url = base() + path;
    const timeoutMs = options.timeout || 8000;
    const opts = Object.assign({}, options);
    delete opts.timeout;
    let controller = null;
    let timer = null;
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    let response;
    try {
      response = await fetch(url, opts);
    } catch (e) {
      if (e && e.name === 'AbortError') {
        throw new Error('连接超时（' + Math.round(timeoutMs / 1000) + ' 秒），检查电脑是否运行、同一 Wi-Fi、防火墙');
      }
      throw new Error('无法连接 ' + url + '：' + ((e && e.message) || e));
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!response.ok) throw new Error('请求失败：' + response.status);
    return response.json();
  }

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }

  function stamp(item) {
    return Number((item && (item.updatedAt || item.createdAt || item.time || item.at)) || 0);
  }

  // 旧版本下载的书本地 id 是 remote_<服务器id>，现在统一用服务器 id，
  // 否则两端进度/书签的 key 不一致，怎么同步都对不上。
  function replaceLegacyRefs(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    const bmOld = 'reader.bookmarks.' + oldId;
    const bmNew = 'reader.bookmarks.' + newId;
    const pgOld = 'reader.progress.' + oldId;
    const pgNew = 'reader.progress.' + newId;
    const delOld = 'reader.bookmarks.deleted.' + oldId;
    const delNew = 'reader.bookmarks.deleted.' + newId;

    const mergeList = (a, b) => {
      const map = new Map();
      (Array.isArray(a) ? a : []).forEach(x => { if (x && x.id) map.set(x.id, x); });
      (Array.isArray(b) ? b : []).forEach(x => {
        if (!x || !x.id) return;
        const prev = map.get(x.id);
        if (!prev || stamp(x) >= stamp(prev)) map.set(x.id, x);
      });
      return Array.from(map.values());
    };

    if (localStorage.getItem(bmOld)) {
      writeJson(bmNew, mergeList(readJson(bmNew, []), readJson(bmOld, [])));
      localStorage.removeItem(bmOld);
    }
    if (localStorage.getItem(delOld)) {
      writeJson(delNew, mergeList(readJson(delNew, []), readJson(delOld, [])));
      localStorage.removeItem(delOld);
    }
    if (localStorage.getItem(pgOld)) {
      const a = readJson(pgNew, null);
      const b = readJson(pgOld, null);
      if (!a || stamp(b) >= stamp(a)) writeJson(pgNew, b);
      localStorage.removeItem(pgOld);
    }

    const rmKey = 'reader.readmarks.v1';
    const rm = readJson(rmKey, null);
    if (rm && rm[oldId]) {
      const target = rm[newId] || { marks: {}, texts: {}, last: null, updatedAt: 0 };
      Object.keys(rm[oldId].marks || {}).forEach(ch => {
        target.marks[ch] = Array.from(new Set(
          (Array.isArray(target.marks[ch]) ? target.marks[ch] : []).concat(rm[oldId].marks[ch] || [])
        ));
      });
      Object.keys(rm[oldId].texts || {}).forEach(ch => {
        target.texts[ch] = Object.assign({}, target.texts[ch] || {}, rm[oldId].texts[ch] || {});
      });
      const a = target.last;
      const b = rm[oldId].last;
      target.last = (!a || (b && (b.time || 0) >= (a.time || 0))) ? b : a;
      target.updatedAt = Math.max(stamp(target), stamp(rm[oldId]));
      rm[newId] = target;
      delete rm[oldId];
      writeJson(rmKey, rm);
    }

    const hKey = 'reader.history.v1';
    const history = readJson(hKey, []);
    if (Array.isArray(history) && history.some(item => item && item.bookId === oldId)) {
      history.forEach(item => { if (item && item.bookId === oldId) item.bookId = newId; });
      writeJson(hKey, history);
    }
    if (localStorage.getItem(LAST_BOOK_KEY) === oldId) {
      try { localStorage.setItem(LAST_BOOK_KEY, newId); } catch (e) { /* ignore */ }
    }
  }

  async function ping() {
    return request('/api/info');
  }

  async function listRemote() {
    const data = await request('/api/library');
    return data.books || [];
  }

  async function uploadBook(book) {
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-Book-Id': book.id,
      'X-File-Name': encodeURIComponent(book.name || 'book.txt'),
      'X-File-Type': book.type || 'txt'
    };
    return request('/api/book', { method: 'POST', headers, body: book.data });
  }

  async function uploadAll() {
    const books = await BookStore.listBooks();
    let count = 0;
    for (const book of books) {
      await uploadBook(book);
      count += 1;
    }
    return count;
  }

  // 把历史遗留的 remote_<id> 迁回服务器 id，避免一本书在两端有两套进度。
  async function migrateLegacyIds() {
    let remote = [];
    try { remote = await listRemote(); } catch (e) { return 0; }
    let count = 0;
    for (const item of remote) {
      const oldId = 'remote_' + item.id;
      const old = await BookStore.getBook(oldId);
      if (!old) continue;
      replaceLegacyRefs(oldId, item.id);
      const canonical = await BookStore.getBook(item.id);
      if (!canonical) {
        old.id = item.id;
        await BookStore.putBook(old);
      }
      await BookStore.deleteBook(oldId);
      count += 1;
    }
    return count;
  }

  async function downloadBook(remote) {
    const id = remote.id;
    let book = await BookStore.getBook(id);
    if (book) return book;
    const oldId = 'remote_' + id;
    const legacy = await BookStore.getBook(oldId);
    if (legacy) {
      replaceLegacyRefs(oldId, id);
      legacy.id = id;
      await BookStore.putBook(legacy);
      await BookStore.deleteBook(oldId);
      return legacy;
    }
    const url = base() + '/api/book/' + encodeURIComponent(id);
    const response = await fetch(url);
    if (!response.ok) throw new Error('下载失败：' + response.status);
    const data = await response.arrayBuffer();
    book = {
      id,
      name: remote.name,
      type: remote.type || 'txt',
      size: remote.size || data.byteLength,
      addedAt: Date.now(),
      data
    };
    await BookStore.putBook(book);
    return book;
  }

  async function pullState(opts) {
    opts = opts || {};
    const data = await request('/api/state');
    if (data.state) {
      const state = data.state;
      Bookmarks.importAll({
        bookmarks: state.bookmarks || {},
        progress: state.progress || {},
        deleted: state.deleted || {}
      });
      if (window.ReadMarks && state.readmarks) ReadMarks.importAll(state.readmarks);
      if (window.ReadingHistory && state.history) ReadingHistory.importAll(state.history);
      // 消息屏蔽规则双端同步：同标识取较新，解除的墓碑一并合并，
      // 后台静默同步也要应用（否则另一端的屏蔽在本次会话里不生效）。
      if (state.infoBlocks && window.InfoBlocks) {
        const blocksChanged = window.InfoBlocks.importAll(state.infoBlocks);
        if (blocksChanged && !opts.quiet && window.readerInfoBlocksImported) window.readerInfoBlocksImported();
      }
      // 每本书的独立外观设置（按页/滚动分开）随 state 同步，逐本按时间戳合并。
      if (state.bookSettings && window.BookSettings) {
        const changed = BookSettings.importAll(state.bookSettings);
        if (changed && !opts.quiet && window.readerApplyBookSettings) window.readerApplyBookSettings();
      }
      // 后台定时同步时跳过「主题/字号/上次打开的书」这类会让眼前界面跳变的项目；
      // 手动拉取和启动时同步仍然全部应用。
      if (!opts.quiet) {
        if (state.settings && Object.keys(state.settings).length) {
          Settings.applyRemote(state.settings, state.settingsUpdatedAt);
        }
        // lastBookId 只在本机确实有这本书时才生效，避免远端记录指向不存在的书。
        if (state.lastBookId) {
          const book = await BookStore.getBook(state.lastBookId);
          if (book) {
            try { localStorage.setItem(LAST_BOOK_KEY, state.lastBookId); } catch (e) { /* ignore */ }
          }
        }
      }
    }
    return data.state;
  }

  // 推前紧贴一次对齐：服务端 PUT /api/state 是整份覆盖（C++ 直接写文件），
  // 若两端各自持有对方没有的已读增量，后推的一端会用偏旧快照把先推的增量冲掉。
  // 推之前先取服务端最新 readmarks，用 importAll（并集）并进本地再推，
  // 把「拉→推」竞态窗口从 5 秒定时压到一次网络往返；即便仍被覆盖，
  // 本地记录只增不减，下一轮同步会自动补回，最终收敛到并集。
  async function mergeRemoteReadmarks() {
    try {
      const data = await request('/api/state');
      if (data && data.state && data.state.readmarks && window.ReadMarks) {
        ReadMarks.importAll(data.state.readmarks);
      }
    } catch (e) { /* 离线或请求失败不阻断本地推送 */ }
  }

  async function pushState() {
    await mergeRemoteReadmarks();
    const local = Bookmarks.exportAll();
    let lastBookId = null;
    try { lastBookId = localStorage.getItem(LAST_BOOK_KEY); } catch (e) { /* ignore */ }
    const payload = {
      version: 2,
      settings: Settings.shareable ? Settings.shareable() : Settings.get(),
      settingsUpdatedAt: Settings.updatedAt ? Settings.updatedAt() : 0,
      bookmarks: local.bookmarks,
      progress: local.progress,
      deleted: local.deleted,
      readmarks: window.ReadMarks ? ReadMarks.exportAll() : {},
      history: window.ReadingHistory ? ReadingHistory.exportAll() : [],
      bookSettings: window.BookSettings ? BookSettings.exportAll() : {},
      bookSettingsUpdatedAt: window.BookSettings ? BookSettings.updatedAt() : 0,
      infoBlocks: window.InfoBlocks ? window.InfoBlocks.exportAll() : { blocks: [], deleted: [] },
      lastBookId,
      booksMeta: {}
    };
    return request('/api/state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  }

  // 把本机有、电脑书库里没有的书补传上去。
  // 桌面端以前导入的书只在 IndexedDB 里，没进 library/books，手机就永远看不到。
  async function syncBooksToServer() {
    if (!base() && location.protocol === 'file:') return 0;
    let remote = [];
    try { remote = await listRemote(); } catch (e) { return 0; }
    const ids = new Set(remote.map(item => item.id));
    const local = await BookStore.listBooks();
    let count = 0;
    for (const book of local) {
      if (ids.has(book.id)) continue;
      try {
        await uploadBook(book);
        ids.add(book.id);
        count += 1;
      } catch (e) { /* 单本失败不影响其它书 */ }
    }
    return count;
  }

  // 把电脑书库里本机没有的书下载下来（启动时也可选调用）。
  // 单本失败不能静默吞掉，否则用户只会看到「已是最新」，根本不知道书没下来。
  async function syncBooksFromServer() {
    const remote = await listRemote();
    const localIds = new Set((await BookStore.listBooks()).map(book => book.id));
    let count = 0;
    const errors = [];
    for (const item of remote) {
      if (localIds.has(item.id)) continue;
      try {
        await downloadBook(item);
        const saved = await BookStore.getBook(item.id);
        if (!saved || saved.id !== item.id || !saved.data) {
          throw new Error('下载后未能写入本地书架');
        }
        localIds.add(item.id);
        count += 1;
      } catch (e) {
        errors.push((item.name || item.id || '未知书籍') + '：' + (e && e.message ? e.message : String(e)));
      }
    }
    return { count, errors, total: remote.length };
  }

  // 自动同步：先拉取远端合并回本地，再把合并后的结果回写，保证两端进度一致。
  // 全程静默（不弹 toast、不刷 UI），由调用方决定是否刷新界面。
  let autoBusy = false;
  async function syncNow(quiet) {
    if (autoBusy) return false;
    if (!base() && location.protocol === 'file:') return false;
    autoBusy = true;
    try {
      await migrateLegacyIds();
      await pullState(quiet ? { quiet: true } : null);
      await pushState();
      return true;
    } catch (e) {
      return false;
    } finally {
      autoBusy = false;
    }
  }

  async function deleteRemoteBook(id) {
    return request('/api/book/' + encodeURIComponent(id), { method: 'DELETE' });
  }

  async function postMeta(book) {
    try {
      await request('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: book.id, name: book.name, type: book.type, size: book.size })
      });
    } catch (e) { /* 元数据同步失败不影响阅读 */ }
  }

  return {
    base, ping, info: ping, listRemote, uploadBook, uploadAll,
    downloadBook, deleteRemoteBook, migrateLegacyIds, pullState, pushState, postMeta, syncNow,
    syncBooksToServer, syncBooksFromServer, replaceLegacyRefs
  };
})();
