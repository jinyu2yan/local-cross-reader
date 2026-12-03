/* 每本书独立的外观设置：按页 / 滚动 两套字号、行距、段距、边距、字体。
   未单独设置过的书沿用全局默认；改动后写入本书，并随 state 在电脑/手机间同步。 */
window.BookSettings = (function () {
  const KEY = 'reader.booksettings.v1';
  // 外观参数：按书 + 按模式分开保存
  const LOOK_KEYS = ['size', 'line', 'para', 'margin', 'font'];
  const MODES = ['page', 'scroll'];

  let data = {};

  function load() {
    try { data = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; }
    catch (e) { data = {}; }
    return data;
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch (e) { /* ignore */ }
  }

  function book(bookId) {
    const id = String(bookId || '');
    if (!data[id]) data[id] = {};
    return data[id];
  }

  function bucket(bookId, mode) {
    const b = book(bookId);
    const m = MODES.indexOf(mode) >= 0 ? mode : 'page';
    if (!b[m]) b[m] = {};
    return b[m];
  }

  // 只改 Settings 的当前值并刷新界面，不更新时间戳、不触发同步。
  function setLocal(key, value) {
    if (window.Settings && Settings.setLocal) Settings.setLocal(key, value);
  }

  // 把这本书这个模式的外观参数应用到全局 Settings（供 CSS 变量和控件读取）。
  function apply(bookId, mode) {
    const src = bucket(bookId, mode);
    LOOK_KEYS.forEach(key => {
      if (src[key] !== undefined && src[key] !== null) setLocal(key, src[key]);
    });
  }

  // 用户改动外观参数：写入当前书当前模式。
  function set(bookId, mode, key, value) {
    if (LOOK_KEYS.indexOf(key) < 0) return;
    const b = bucket(bookId, mode);
    b[key] = value;
    b.updatedAt = Date.now();
    save();
  }

  function get(bookId, mode) {
    const b = book(bookId);
    const m = MODES.indexOf(mode) >= 0 ? mode : 'page';
    return b[m] || {};
  }

  function has(bookId, mode) {
    const g = get(bookId, mode);
    return LOOK_KEYS.some(k => g[k] !== undefined);
  }

  // 恢复默认：删掉这本书这个模式的独立设置，回落全局默认值。
  function clear(bookId, mode) {
    const b = book(bookId);
    const m = MODES.indexOf(mode) >= 0 ? mode : 'page';
    delete b[m];
    save();
  }

  function exportAll() { return data; }

  // 远端较新的书/模式覆盖本地；逐本逐模式按 updatedAt 合并，互不影响。
  function importAll(obj) {
    if (!obj || typeof obj !== 'object') return false;
    let changed = false;
    Object.keys(obj).forEach(id => {
      const remoteBook = obj[id];
      if (!remoteBook || typeof remoteBook !== 'object') return;
      const localBook = data[id];
      if (!localBook) { data[id] = remoteBook; changed = true; return; }
      MODES.forEach(mode => {
        const r = remoteBook[mode];
        if (!r || typeof r !== 'object') return;
        const l = localBook[mode];
        if (!l || Number(r.updatedAt || 0) > Number(l.updatedAt || 0)) {
          localBook[mode] = r;
          changed = true;
        }
      });
    });
    if (changed) save();
    return changed;
  }

  function updatedAt() {
    let latest = 0;
    Object.keys(data).forEach(id => {
      MODES.forEach(mode => {
        const t = Number((data[id][mode] || {}).updatedAt || 0);
        if (t > latest) latest = t;
      });
    });
    return latest;
  }

  load();
  return {
    load, save, apply, set, get, has, clear, exportAll, importAll, updatedAt,
    LOOK_KEYS, MODES
  };
})();
