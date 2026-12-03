/* 本地书籍库：IndexedDB 保存原始文件，离线可用 */
window.BookStore = (function () {
  const DB_NAME = 'local-reader';
  const VERSION = 3;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('books')) {
          db.createObjectStore('books', { keyPath: 'id' });
        }
        // 手机端从电脑下载的本机预合成音频：key 为 bookId|voice|hash，离线可读。
        if (!db.objectStoreNames.contains('prebuilt')) {
          db.createObjectStore('prebuilt', { keyPath: 'key' });
        }
        // 解析结果缓存（TXT 解码+分章）：key 含书ID/大小/规则版本，重开大书不重复解析。
        if (!db.objectStoreNames.contains('parseCache')) {
          db.createObjectStore('parseCache', { keyPath: 'key' });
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
    putPrebuilt(item) {
      return run('readwrite', store => store.put(item), 'prebuilt');
    },
    getPrebuilt(key) {
      if (!key) return Promise.resolve(null);
      return run('readonly', store => store.get(key), 'prebuilt');
    },
    listPrebuilt(prefix) {
      return run('readonly', store => store.getAll(), 'prebuilt').then(list => {
        if (!prefix) return list;
        return (list || []).filter(item => item && item.key && item.key.indexOf(prefix) === 0);
      });
    },
    clearPrebuilt(prefix) {
      if (!prefix) return run('readwrite', store => store.clear(), 'prebuilt');
      return this.listPrebuilt(prefix).then(list => {
        const tx = run('readwrite', store => {
          (list || []).forEach(item => store.delete(item.key));
        }, 'prebuilt');
        return tx;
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
    }
  };
})();
