/* 本地书籍库：IndexedDB 保存原始文件，离线可用 */
window.BookStore = (function () {
  const DB_NAME = 'local-reader';
  // v7：新增 fonts 仓库——按需下载的阅读字体（宋体/楷体）二进制缓存，离线可用且不占安装包体积。
  // v6：新增 readMarks 仓库——按 bookId 每本书独立存储已读黄标，彻底脱离 5MB localStorage 上限且单书增量写入。
  // v5：新增 prebuiltMeta 轻量仓库——只存文本/hash/大小，不含音频 blob。
  // 手机列清单/算占用/查 hash 只读它，不再 getAll 把上万条 MP3 blob 一起反序列化（实测 11500 句要 926ms）。
  // v4：新增 zhConv 仓库——繁简转换结果持久化保存到本机，重启软件不用重算。
  const VERSION = 7;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        const oldVersion = ev.oldVersion || 0;
        if (!db.objectStoreNames.contains('books')) {
          db.createObjectStore('books', { keyPath: 'id' });
        }
        // 手机端从电脑下载的本机预合成音频：key 为 bookId|voice|hash，离线可读。
        if (!db.objectStoreNames.contains('prebuilt')) {
          db.createObjectStore('prebuilt', { keyPath: 'key' });
        }
        // 轻量元数据：与音频 blob 分离，列清单时只读它，避免把整本书 MP3 一次性读进内存。
        // key 与 prebuilt 一致；升级时把旧 prebuilt 里的元数据回填一次（见下方 oldVersion 处理）。
        if (!db.objectStoreNames.contains('prebuiltMeta')) {
          db.createObjectStore('prebuiltMeta', { keyPath: 'key' });
        }
        // 解析结果缓存（TXT 解码+分章）：key 含书ID/大小/规则版本，重开大书不重复解析。
        if (!db.objectStoreNames.contains('parseCache')) {
          db.createObjectStore('parseCache', { keyPath: 'key' });
        }
        // 繁简转换结果：key=繁体原文，value=简体。持久化保存，重启软件仍可直接读取。
        if (!db.objectStoreNames.contains('zhConv')) {
          db.createObjectStore('zhConv', { keyPath: 'k' });
        }
        // 已读黄标：按 bookId 每本书单独一条记录，避免 localStorage 5MB 爆额与整库重写卡顿。
        if (!db.objectStoreNames.contains('readMarks')) {
          db.createObjectStore('readMarks', { keyPath: 'bookId' });
        }
        // 按需下载的阅读字体包：key=id ('kai' | 'serif')，存储二进制 ArrayBuffer 供离线直接注入 FontFace。
        if (!db.objectStoreNames.contains('fonts')) {
          db.createObjectStore('fonts', { keyPath: 'id' });
        }
        // v4→v5：把旧音频库里每条的元数据回填到轻量表（一次性，旧数据才需要）。
        // 只取文本类字段，绝不把 blob 搬过去。
        if (oldVersion < 5 && oldVersion > 0 && db.objectStoreNames.contains('prebuilt')) {
          const tx = ev.target.transaction;
          const oldStore = tx.objectStore('prebuilt');
          const metaStore = tx.objectStore('prebuiltMeta');
          const cursorReq = oldStore.openCursor();
          cursorReq.onsuccess = () => {
            const cur = cursorReq.result;
            if (!cur) return;
            const it = cur.value || {};
            metaStore.put({
              key: it.key, bookId: it.bookId, voice: it.voice, hash: it.hash,
              text: it.text, size: it.size, duration: it.duration,
              format: it.format, mime: it.mime, downloadedAt: it.downloadedAt
            });
            cur.continue();
          };
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function run(mode, action, storeName) {
    return open().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(storeName || 'books', mode);
      const store = tx.objectStore(storeName || 'books');
      let result;
      try {
        result = action(store);
      } catch (err) {
        reject(err);
        return;
      }
      // 关键：get() 查无结果时 request.result 是 undefined。
      // 旧写法会把整个 IDBRequest 对象当成结果 resolve 出去，对象恒为 truthy，
      // 于是「书不存在」被误判为「书已存在」，手机下载没写库却提示成功。
      tx.oncomplete = () => {
        if (result && typeof result === 'object' && 'result' in result) {
          resolve(result.result === undefined ? null : result.result);
        } else {
          resolve(result);
        }
      };
      tx.onerror = () => reject(tx.error || new Error('书架数据库操作失败'));
      tx.onabort = () => reject(tx.error || new Error('书架数据库事务被中止'));
    }));
  }

  return {
    putBook(book) {
      return run('readwrite', store => store.put(book));
    },
    getBook(id) {
      // IndexedDB 的 get() 遇到 undefined/null/空串会抛
      // "No key or key range specified"，这里统一当成「书不存在」。
      if (id === undefined || id === null || id === '') return Promise.resolve(null);
      return run('readonly', store => store.get(id));
    },
    deleteBook(id) {
      return run('readwrite', store => store.delete(id));
    },
    listBooks() {
      return run('readonly', store => store.getAll());
    },
    clear() {
      return run('readwrite', store => store.clear());
    },
    // ---- 本机预合成音频（手机从电脑下载） ----
    // 音频 blob 存 prebuilt，元数据存 prebuiltMeta。两表在同一事务里一起写。
    putPrebuilt(item) {
      return open().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(['prebuilt', 'prebuiltMeta'], 'readwrite');
        tx.objectStore('prebuilt').put(item);
        tx.objectStore('prebuiltMeta').put({
          key: item.key, bookId: item.bookId, voice: item.voice, hash: item.hash,
          text: item.text, size: item.size, duration: item.duration,
          format: item.format, mime: item.mime, downloadedAt: item.downloadedAt,
          // 版本比对用：轻量表不存 blob，但必须记住这条音频对应的电脑端写入时间，
          // 否则下载端读不到 remoteAt，换音色重做后会一直认为本机是最新版。
          remoteAt: item.remoteAt, remoteVoice: item.remoteVoice
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('预合成写入失败'));
        tx.onabort = () => reject(tx.error || new Error('预合成写入中止'));
      }));
    },
    getPrebuilt(key) {
      if (!key) return Promise.resolve(null);
      return run('readonly', store => store.get(key), 'prebuilt');
    },
    // 只读轻量表：不再反序列化音频 blob（11500 句从 926ms 降到几十 ms）。
    // 带前缀时用 key 范围查询，让数据库只返回这本书的记录，不再 getAll+JS 全量 filter。
    listPrebuilt(prefix) {
      if (!prefix) return run('readonly', store => store.getAll(), 'prebuiltMeta');
      return run('readonly', store => {
        const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
        return store.getAll(range);
      }, 'prebuiltMeta');
    },
    // 按 key 精确删掉几条（替换下载时清同句老 key：音频表和轻量元数据表一起删）。
    deletePrebuilt(keys) {
      const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
      if (!list.length) return Promise.resolve(0);
      return open().then(db => new Promise((resolve, reject) => {
        const tx = db.transaction(['prebuilt', 'prebuiltMeta'], 'readwrite');
        const a = tx.objectStore('prebuilt'), b = tx.objectStore('prebuiltMeta');
        list.forEach(k => { a.delete(k); b.delete(k); });
        tx.oncomplete = () => resolve(list.length);
        tx.onerror = () => reject(tx.error || new Error('预合成删除失败'));
        tx.onabort = () => reject(tx.error || new Error('预合成删除中止'));
      }));
    },
    clearPrebuilt(prefix) {
      const meta = () => run('readwrite', store => store.clear(), 'prebuiltMeta');
      if (!prefix) return Promise.all([
        run('readwrite', store => store.clear(), 'prebuilt'), meta()
      ]);
      return this.listPrebuilt(prefix).then(list => {
        const keys = (list || []).map(it => it && it.key).filter(Boolean);
        return open().then(db => new Promise((resolve, reject) => {
          const tx = db.transaction(['prebuilt', 'prebuiltMeta'], 'readwrite');
          const a = tx.objectStore('prebuilt'), b = tx.objectStore('prebuiltMeta');
          keys.forEach(k => { a.delete(k); b.delete(k); });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('预合成清理失败'));
          tx.onabort = () => reject(tx.error || new Error('预合成清理中止'));
        }));
      });
    },
    estimatePrebuiltBytes(prefix) {
      return this.listPrebuilt(prefix).then(list =>
        (list || []).reduce((sum, item) => sum + (item && item.size ? item.size : 0), 0));
    },
    // ---- 解析结果缓存（TXT 解码+分章） ----
    getParseCache(key) {
      if (!key) return Promise.resolve(null);
      return run('readonly', store => store.get(key), 'parseCache');
    },
    putParseCache(item) {
      if (!item || !item.key) return Promise.resolve();
      return run('readwrite', store => store.put(item), 'parseCache');
    },
    deleteParseCache(key) {
      if (!key) return Promise.resolve();
      return run('readwrite', store => store.delete(key), 'parseCache');
    },
    clearParseCache() {
      return run('readwrite', store => store.clear(), 'parseCache');
    },
    // ---- 繁简转换结果（本地持久化，重启不丢） ----
    // 一次性取全部已保存的转换；量级为「读过的书里出现过的句子」，通常几万条。
    getAllZhConv() {
      return run('readonly', store => store.getAll(), 'zhConv').then(list => list || []);
    },
    // 批量写入新转换的句子：一次事务写完，避免每句都开事务拖慢朗读。
    putZhConvBatch(pairs) {
      if (!pairs || !pairs.length) return Promise.resolve();
      return run('readwrite', store => {
        pairs.forEach(p => store.put({ k: p.k, v: p.v }));
      }, 'zhConv').catch(() => {});
    },
    // ---- 已读黄标（按 bookId 每本书独立记录） ----
    getAllReadMarks() {
      return run('readonly', store => store.getAll(), 'readMarks').then(list => list || []);
    },
    putReadMarks(bookId, rec) {
      if (!bookId || !rec) return Promise.resolve();
      return run('readwrite', store => store.put(Object.assign({ bookId }, rec)), 'readMarks');
    },
    deleteReadMarks(bookId) {
      if (!bookId) return Promise.resolve();
      return run('readwrite', store => store.delete(bookId), 'readMarks');
    },
    clearReadMarks() {
      return run('readwrite', store => store.clear(), 'readMarks');
    },
    // ---- 按需下载的阅读字体包 ----
    getFont(id) {
      if (!id) return Promise.resolve(null);
      return run('readonly', store => store.get(id), 'fonts');
    },
    putFont(item) {
      if (!item || !item.id) return Promise.resolve();
      return run('readwrite', store => store.put(item), 'fonts');
    },
    deleteFont(id) {
      if (!id) return Promise.resolve();
      return run('readwrite', store => store.delete(id), 'fonts');
    },
    listFonts() {
      return run('readonly', store => store.getAll(), 'fonts').then(list => list || []);
    }
  };
})();
