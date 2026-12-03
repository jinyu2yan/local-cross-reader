/* 书签与阅读进度，按书籍 id 保存在本地；同步时按 id / 时间合并 */
window.Bookmarks = (function () {
  const BM_PREFIX = 'reader.bookmarks.';
  const PG_PREFIX = 'reader.progress.';
  const DEL_PREFIX = 'reader.bookmarks.deleted.';

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 存储空间不足时忽略 */ }
  }

  function deleted(bookId) {
    const raw = readJson(DEL_PREFIX + bookId, []);
    return Array.isArray(raw) ? raw : [];
  }

  function isDeleted(bookId, id) {
    return deleted(bookId).some(item => item && (item.id === id || item === id));
  }

  function list(bookId) {
    const raw = readJson(BM_PREFIX + bookId, []);
    const items = Array.isArray(raw) ? raw : [];
    return items.filter(item => item && !isDeleted(bookId, item.id));
  }

  function add(bookId, bookmark) {
    const items = list(bookId);
    const now = Date.now();
    const item = Object.assign({ id: 'bm' + now, createdAt: now, updatedAt: now }, bookmark);
    items.push(item);
    writeJson(BM_PREFIX + bookId, items);
    return items;
  }

  function remove(bookId, bookmarkId) {
    const tombstones = deleted(bookId);
    const existing = tombstones.find(item => item && (item.id === bookmarkId || item === bookmarkId));
    if (!existing) tombstones.push({ id: bookmarkId, at: Date.now() });
    else if (existing && typeof existing === 'object') existing.at = Date.now();
    writeJson(DEL_PREFIX + bookId, tombstones);
    const items = list(bookId);
    writeJson(BM_PREFIX + bookId, items);
    return items;
  }

  function getProgress(bookId) {
    return readJson(PG_PREFIX + bookId, null);
  }

  function setProgress(bookId, location) {
    writeJson(PG_PREFIX + bookId, Object.assign({ updatedAt: Date.now() }, location));
  }

  function stamp(item) {
    return Number((item && (item.updatedAt || item.createdAt || item.time || item.at)) || 0);
  }

  function mergeById(local, remote) {
    const map = new Map();
    (Array.isArray(local) ? local : []).forEach(item => {
      if (item && item.id) map.set(item.id, item);
    });
    (Array.isArray(remote) ? remote : []).forEach(item => {
      if (!item || !item.id) return;
      const prev = map.get(item.id);
      if (!prev || stamp(item) >= stamp(prev)) map.set(item.id, item);
    });
    return Array.from(map.values()).sort((a, b) => stamp(a) - stamp(b));
  }

  function mergeTombstones(local, remote) {
    return mergeById(local, remote);
  }

  function exportAll() {
    const result = { bookmarks: {}, progress: {}, deleted: {} };
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key.startsWith(BM_PREFIX)) result.bookmarks[key.slice(BM_PREFIX.length)] = readJson(key, []);
      if (key.startsWith(PG_PREFIX)) result.progress[key.slice(PG_PREFIX.length)] = readJson(key, null);
      if (key.startsWith(DEL_PREFIX)) result.deleted[key.slice(DEL_PREFIX.length)] = readJson(key, []);
    }
    return result;
  }

  function importAll(data) {
    if (!data) return;
    Object.keys(data.bookmarks || {}).forEach(id => {
      const localDeleted = deleted(id);
      const remoteDeleted = (data.deleted && data.deleted[id]) || [];
      const allDeleted = mergeTombstones(localDeleted, remoteDeleted);
      writeJson(DEL_PREFIX + id, allDeleted);
      const merged = mergeById(readJson(BM_PREFIX + id, []), data.bookmarks[id]).filter(
        item => !allDeleted.some(d => d && (d.id === item.id || d === item.id))
      );
      writeJson(BM_PREFIX + id, merged);
    });
    Object.keys(data.deleted || {}).forEach(id => {
      if (data.bookmarks && Object.prototype.hasOwnProperty.call(data.bookmarks, id)) return;
      writeJson(DEL_PREFIX + id, mergeTombstones(deleted(id), data.deleted[id]));
      writeJson(BM_PREFIX + id, list(id));
    });
    Object.keys(data.progress || {}).forEach(id => {
      const local = getProgress(id);
      const remote = data.progress[id];
      if (!local || stamp(remote) >= stamp(local)) writeJson(PG_PREFIX + id, remote);
    });
  }

  return { list, add, remove, getProgress, setProgress, exportAll, importAll };
})();
