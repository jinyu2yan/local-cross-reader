/* 阅读历史：退出、同步、每日自动记录，均可在两端同步 */
window.ReadingHistory = (function () {
  const KEY = 'reader.history.v1';
  const MAX_ITEMS = 500;
  const touchAt = Object.create(null);  // 每本书独立节流，朗读中只更新同一条历史的时间/位置

  // 同一本书合并为一条（保留最近一次），兼容历史版本里每天多条的旧数据。
  function mergeByBook(items) {
    const map = new Map();
    items.forEach(item => {
      if (!item) return;
      const key = item.bookId != null ? String(item.bookId) : (item.id || '');
      const prev = map.get(key);
      if (!prev || (item.time || 0) >= (prev.time || 0)) {
        map.set(key, Object.assign({}, item, {
          count: Math.max(item.count || 1, prev ? (prev.count || 1) : 1)
        }));
      } else {
        prev.count = Math.max(prev.count || 1, item.count || 1);
      }
    });
    return Array.from(map.values());
  }

  function all() {
    try {
      const parsed = JSON.parse(localStorage.getItem(KEY) || '[]');
      return Array.isArray(parsed) ? mergeByBook(parsed) : [];
    } catch (e) {
      return [];
    }
  }

  function save(items) {
    const trimmed = items.slice(-MAX_ITEMS);
    localStorage.setItem(KEY, JSON.stringify(trimmed));
    return trimmed;
  }

  function dateKey(date) {
    const d = date || new Date();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + month + '-' + day;
  }

  // 同一本书只保留一条历史记录：更新为最近一次的位置与时间，
  // 累计出现次数 count，不再按退出/同步/每日分别堆多条。
  function record(bookId, bookName, location, source, label) {
    const items = all();
    const now = new Date();
    const idx = items.findIndex(item => item && item.bookId === bookId);
    if (idx >= 0) {
      const prev = items[idx];
      const item = Object.assign({}, prev, {
        bookName: bookName || prev.bookName,
        time: now.getTime(),
        dateKey: dateKey(now),
        source: source || prev.source || 'manual',
        label: label || prev.label || '',
        location: location || prev.location || {},
        count: (prev.count || 1) + 1
      });
      items[idx] = item;
      save(items);
      return item;
    }
    const item = {
      id: 'h' + now.getTime() + Math.random().toString(16).slice(2, 6),
      bookId,
      bookName,
      time: now.getTime(),
      dateKey: dateKey(now),
      source: source || 'manual',
      label: label || '',
      location: location || {},
      count: 1
    };
    items.push(item);
    save(items);
    return item;
  }

  // 朗读中刷新「正在读」历史：只更新时间和位置，不增加 count，
  // 避免每读一句就算一次阅读。minGap 默认 10 秒，防止频繁写 localStorage。
  function touch(bookId, bookName, location, source, label, minGap) {
    if (!bookId) return null;
    const now = Date.now();
    const gap = Math.max(0, Number(minGap) || 10000);
    if (touchAt[bookId] && now - touchAt[bookId] < gap) return null;
    touchAt[bookId] = now;
    const items = all();
    const idx = items.findIndex(item => item && item.bookId === bookId);
    if (idx >= 0) {
      const prev = items[idx];
      items[idx] = Object.assign({}, prev, {
        bookName: bookName || prev.bookName,
        time: now,
        dateKey: dateKey(new Date(now)),
        source: source || prev.source || 'tts',
        label: label || prev.label || '',
        location: location || prev.location || {}
      });
    } else {
      items.push({
        id: 'h' + now + Math.random().toString(16).slice(2, 6),
        bookId,
        bookName: bookName || '',
        time: now,
        dateKey: dateKey(new Date(now)),
        source: source || 'tts',
        label: label || '',
        location: location || {},
        count: 1
      });
    }
    save(items);
    return items[idx >= 0 ? idx : items.length - 1];
  }

  function lastForBook(bookId, source) {
    const matches = all().filter(item => item.bookId === bookId && (!source || item.source === source));
    return matches.length ? matches[matches.length - 1] : null;
  }

  function hasDaily(bookId, day) {
    return all().some(item => item.bookId === bookId && item.source === 'daily' && item.dateKey === (day || dateKey()));
  }

  function clear() {
    localStorage.removeItem(KEY);
  }

  function exportAll() {
    return all();
  }

  function importAll(items) {
    if (!Array.isArray(items)) return;
    const merged = all().slice();
    const byId = new Map(merged.map(item => [item.id, item]));
    items.forEach(item => {
      if (!item || !item.id) return;
      const prev = byId.get(item.id);
      if (!prev || (item.time || 0) >= (prev.time || 0)) {
        byId.set(item.id, Object.assign({}, prev || {}, item, {
          count: Math.max(item.count || 1, prev ? (prev.count || 1) : 1)
        }));
      } else {
        prev.count = Math.max(prev.count || 1, item.count || 1);
      }
    });
    const list = Array.from(byId.values());
    list.sort((a, b) => (a.time || 0) - (b.time || 0));
    save(mergeByBook(list));
  }

  return { all, record, touch, lastForBook, hasDaily, clear, exportAll, importAll, dateKey };
})();
