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
        ? savedHost : (Settings.defaultHost && Settings.defaultHost()) || '';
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

  // 与 Bookmarks.stamp 保持一致：仲裁只认 actAt（真实操作时间），
  // updatedAt 是程序性写盘时间，不能用来判定谁最后操作。
  function stamp(item) {
    return Number((item && (item.actAt != null ? item.actAt :
      (item.updatedAt || item.createdAt || item.time || item.at))) || 0);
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

  // 后台合并时发现「远端当前书的位置比本机新」，先记下来交给 app 决定要不要跟随。
  // 这里只记录、不跳页：是否正读到一半由 app 判断。手动拉取不自动跟随。
  let remoteAdvances = [];
  function takeRemoteAdvances() {
    const list = remoteAdvances;
    remoteAdvances = [];
    return list;
  }
  function progressKey(p) {
    if (!p) return '';
    return JSON.stringify([
      p.chapter, p.page, p.cfi, p.href, p.scrollTop,
      Math.round(Number(p.ratio || 0) * 1000)
    ]);
  }

  async function pullState(opts) {
    opts = opts || {};
    // light：高频档只读小字段（不含 734KB 的 readmarks），避免每轮传 2MB。
    const data = await request(opts.light ? '/api/state?light=1' : '/api/state');
    if (data.state) {
      let state = data.state;
      // 判断谁赢只看「最后一次真实操作的时间」，同步心跳本身不算操作。
      // 唯一的例外是刚打开书的恢复窗口：EPUB 重排期间 scrollTop 会被浏览器先清 0，
      // 这十几秒内写出的进度是假的，不能让远端假快照把它冲掉。窗口过后一律按
      // 操作时间比较——电脑静置只发心跳不会冒充新操作，手机后动就该听手机；
      // 反过来手机静置、电脑后动，也会被正确应用。
      const protectCurrent = !!(opts.localFirst && window.readerStartupGuard && window.readerStartupGuard());
      let protectId = null;
      if (protectCurrent) {
        try {
          protectId = (window.readerCurrentBookId && window.readerCurrentBookId()) ||
            localStorage.getItem(LAST_BOOK_KEY) || null;
        } catch (e) { /* ignore */ }
      }
      if (protectId) {
        const clone = Object.assign({}, state);
        ['progress', 'bookSettings', 'readmarks'].forEach(key => {
          if (state[key] && typeof state[key] === 'object') {
            clone[key] = Object.assign({}, state[key]);
            delete clone[key][protectId];
          }
        });
        // 历史按「书+设备+周」分档，两端各存各的、不会互相覆盖，
        // 启动保护期不再过滤远端同书的历史：否则电脑上看不到手机的档、手机上也看不到电脑的。
        state = clone;
      }
      // 自动同步里记录远端「当前书」的位置；合并本身照旧按 updatedAt 取新。
      // 不在这里比较「远端是否比本地新」：pull 合并后本地就等于远端，下次同步
      // 再比就相等、不再记录，视图若还没跟随就永远错过了。交给 app 端拿
      // 远端位置和「眼前正文的实际位置」比，决定是否跟随。
      if (opts.quiet && !protectCurrent && window.readerCurrentBookId) {
        const curId = window.readerCurrentBookId();
        const remote = curId && state.progress && state.progress[curId];
        // 只有远端的「最后真实操作时间」比本机更新，才算真正的推进、值得跟随。
        // 否则对端一次程序性回写（跟随/朗读/resize 只改位置、actAt 仍是旧的）
        // 也会被当成新推进，把本机刚操作过的位置拉回到对端旧位置。
        // 注意必须在 importAll（下方）之前取本地进度——合并后本地就等于远端，
        // 那时再比永远相等，就失去了「谁最后操作」的判据。
        const local = curId && window.Bookmarks ? window.Bookmarks.getProgress(curId) : null;
        const localAt = stamp(local);
        if (remote && stamp(remote) > localAt) {
          remoteAdvances.push({ bookId: curId, location: remote, at: stamp(remote) });
        }
      }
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
        if (blocksChanged && !opts.quiet && !opts.localFirst && window.readerInfoBlocksImported) window.readerInfoBlocksImported();
      }
      // 每本书的独立外观设置（按页/滚动分开）随 state 同步，逐本按时间戳合并。
      if (state.bookSettings && window.BookSettings) {
        if (state.bookSettings.__folders__ && state.bookSettings.__folders__.page && window.ShelfFolders) {
          const fc = ShelfFolders.importAll(state.bookSettings.__folders__.page.data);
          if (fc && typeof window.readerFoldersChanged === 'function') window.readerFoldersChanged();
        }
        if (state.bookSettings.__stats__ && state.bookSettings.__stats__.page && window.ReadingStats) {
          ReadingStats.importAll(state.bookSettings.__stats__.page.data);
        }
        const changed = BookSettings.importAll(state.bookSettings);
        // 启动/后台同步时只合并数据，不重排正文（刚恢复的滚动锚点会被重排冲掉）。
        if (changed && !protectCurrent && !opts.quiet && window.readerApplyBookSettings) window.readerApplyBookSettings();
      }
      // 自定义封面随全量 state 同步到手机/电脑，按书取最新时间戳。
      if (state.bookCovers && window.BookCovers) {
        try { BookCovers.importAll(state.bookCovers); } catch (e) { /* ignore */ }
      }
      // 后台定时同步跳过会让眼前界面跳变的项目；启动时同样跳过，保证先按本机
      // 的位置/排版把书打开。只有用户手动拉取才全量应用远端设置和上次打开的书。
      if (!opts.quiet && !opts.localFirst) {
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

  // 服务端 PUT /api/state 已改为按字段合并（进度按 actAt、书签/已读按书取新、
  // 历史按 id 去重），两端并发推不会再互相覆盖，故不再需要「推前再拉一次」的
  // 前端对齐——那次额外 GET 每轮多传 734KB，正是高频档跑不动的主因。
  async function pushState(opts) {
    opts = opts || {};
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
      history: window.ReadingHistory ? ReadingHistory.exportAll() : [],
      bookSettings: (function () {
        const bs = Object.assign({}, window.BookSettings ? BookSettings.exportAll() : {});
        if (window.ShelfFolders) {
          const fd = ShelfFolders.exportAll();
          bs.__folders__ = { page: { data: fd, updatedAt: fd.updatedAt || 0 } };
        }
        if (window.ReadingStats) {
          const st = ReadingStats.exportAll();
          bs.__stats__ = { page: { data: st, updatedAt: st.updatedAt || 0 } };
        }
        return bs;
      })(),
      bookSettingsUpdatedAt: window.BookSettings ? BookSettings.updatedAt() : 0,
      infoBlocks: window.InfoBlocks ? window.InfoBlocks.exportAll() : { blocks: [], deleted: [] },
      lastBookId,
      booksMeta: {}
    };
    // 高频 light 档只推小字段；readmarks 与 bookCovers 留给全量档，避免高频大流量。
    if (!opts.light) {
      payload.readmarks = window.ReadMarks ? ReadMarks.exportAll() : {};
      payload.bookCovers = window.BookCovers ? BookCovers.exportAll() : {};
    }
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
  // maintenance=false：纯增量档，跳过一切低频维护活（旧 id 迁移/离线改名补写/显示名同步），
  //   只做拉取+回推，供 333ms~15s 的高频/中频循环调用。
  // maintenance=true（默认）：全量档，手动同步和启动同步用，维护活照常做。
  async function syncNow(quiet, light, maintenance) {
    if (autoBusy) return false;
    if (!base() && location.protocol === 'file:') return false;
    autoBusy = true;
    try {
      const doMaint = maintenance !== false;
      // 维护活（迁移/改名/显示名）只走低频全量档，高频档一律跳过，
      // 避免每轮都发 listRemote / 逐本 postMeta 这些又慢又没必要的请求。
      if (doMaint && !light) {
        await migrateLegacyIds();
        await flushPendingMeta();
      }
      await pullState({ quiet: !!quiet, light: !!light });
      if (doMaint && !light) await syncDisplayNames();
      await pushState({ light: !!light });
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

  // 写的是「显示名」：只改服务端名牌，不动 id、磁盘文件和阅读数据。
  async function postMeta(book) {
    try {
      await request('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: book.id, name: book.name, type: book.type, size: book.size })
      });
      return true;
    } catch (e) { return false; }
  }

  const PENDING_META_KEY = 'reader.pendingMeta.v1';

  function readPendingMeta() {
    try { return JSON.parse(localStorage.getItem(PENDING_META_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }

  function writePendingMeta(value) {
    try { localStorage.setItem(PENDING_META_KEY, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }

  function hasPendingMeta(id) {
    return !!(readPendingMeta()[id]);
  }

  function queuePendingMeta(book) {
    const pending = readPendingMeta();
    pending[book.id] = { name: book.name, type: book.type, size: book.size };
    writePendingMeta(pending);
  }

  // 离线改的名字先记着，联网后先把自己的显示名写上名牌，再读对端的。
  async function flushPendingMeta() {
    const pending = readPendingMeta();
    const ids = Object.keys(pending);
    if (!ids.length) return 0;
    const books = await BookStore.listBooks();
    const byId = new Map(books.map(book => [book.id, book]));
    let done = 0;
    for (const id of ids) {
      const book = byId.get(id);
      if (!book) { delete pending[id]; continue; }
      const payload = Object.assign({}, book, {
        name: pending[id] && pending[id].name ? pending[id].name : book.name
      });
      if (await postMeta(payload)) { delete pending[id]; done += 1; }
    }
    writePendingMeta(pending);
    return done;
  }

  // 公共名牌：按 id 把服务端显示名套到本地，只改 name，不写回、不碰书文件。
  async function syncDisplayNames() {
    if (typeof window.readerApplyRemoteBookName !== 'function') return 0;
    let remote = [];
    try { remote = await listRemote(); } catch (e) { return 0; }
    const local = await BookStore.listBooks();
    const byId = new Map(local.map(book => [book.id, book]));
    let changed = 0;
    for (const item of remote) {
      if (!item || !item.id || !item.name) continue;
      const book = byId.get(item.id);
      if (!book || book.name === item.name) continue;
      if (await window.readerApplyRemoteBookName(item.id, item.name)) changed += 1;
    }
    return changed;
  }

  return {
    base, ping, info: ping, listRemote, uploadBook, uploadAll,
    downloadBook, deleteRemoteBook, migrateLegacyIds, pullState, pushState, postMeta, syncNow,
    syncBooksToServer, syncBooksFromServer, replaceLegacyRefs, takeRemoteAdvances,
    flushPendingMeta, syncDisplayNames, queuePendingMeta, hasPendingMeta
  };
})();
