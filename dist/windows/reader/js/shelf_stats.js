/* 书架文件夹分组（ShelfFolders）与阅读时长统计（ReadingStats）。
   数据持久化在 localStorage，并通过 sync.js 随 state.bookSettings 的保留键双端自动同步，
   不破坏旧版本或原生后端字段结构。 */
(function () {
  // ==================== 1. 书架文件夹分组 ====================
  window.ShelfFolders = (function () {
    const KEY = 'reader.folders.v1';
    let state = {
      folders: [],        // [{ id, name, createdAt, updatedAt }]
      bookFolder: {},     // { [bookId]: { folderId, updatedAt } }
      deletedFolders: {}, // { [folderId]: deletedAt }
      updatedAt: 0
    };

    function load() {
      try {
        const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
        if (raw && typeof raw === 'object') {
          state = {
            folders: Array.isArray(raw.folders) ? raw.folders.filter(f => f && f.id && f.name) : [],
            bookFolder: (raw.bookFolder && typeof raw.bookFolder === 'object') ? raw.bookFolder : {},
            deletedFolders: (raw.deletedFolders && typeof raw.deletedFolders === 'object') ? raw.deletedFolders : {},
            updatedAt: Number(raw.updatedAt || 0) || 0
          };
        }
      } catch (e) { /* ignore */ }
      return state;
    }

    function save() {
      state.updatedAt = Date.now();
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
      try {
        if (typeof window.readerFoldersChanged === 'function') window.readerFoldersChanged();
      } catch (e) { /* ignore */ }
    }

    function list() {
      return state.folders.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    }

    function getById(id) {
      return state.folders.find(f => f.id === id) || null;
    }

    function create(name) {
      const clean = String(name || '').trim().slice(0, 32);
      if (!clean) return null;
      const existing = state.folders.find(f => f.name === clean);
      if (existing) return existing;
      const now = Date.now();
      const folder = {
        id: 'f_' + now.toString(36) + Math.random().toString(36).slice(2, 6),
        name: clean,
        createdAt: now,
        updatedAt: now
      };
      state.folders.push(folder);
      delete state.deletedFolders[folder.id];
      save();
      return folder;
    }

    function rename(id, name) {
      const clean = String(name || '').trim().slice(0, 32);
      const f = getById(id);
      if (!f || !clean || f.name === clean) return false;
      f.name = clean;
      f.updatedAt = Date.now();
      save();
      return true;
    }

    function remove(id) {
      const idx = state.folders.findIndex(f => f.id === id);
      if (idx < 0) return false;
      const now = Date.now();
      state.folders.splice(idx, 1);
      state.deletedFolders[id] = now;
      // 属于该文件夹的书移回「未分组」
      Object.keys(state.bookFolder).forEach(bid => {
        const entry = state.bookFolder[bid];
        if (entry && entry.folderId === id) {
          state.bookFolder[bid] = { folderId: '', updatedAt: now };
        }
      });
      save();
      return true;
    }

    function getBookFolder(bookId) {
      if (!bookId) return '';
      const entry = state.bookFolder[String(bookId)];
      if (!entry || !entry.folderId) return '';
      return getById(entry.folderId) ? entry.folderId : '';
    }

    function setBookFolder(bookId, folderId) {
      if (!bookId) return false;
      const bid = String(bookId);
      const fid = folderId && getById(folderId) ? String(folderId) : '';
      const cur = state.bookFolder[bid] ? state.bookFolder[bid].folderId : '';
      if (cur === fid) return false;
      state.bookFolder[bid] = { folderId: fid, updatedAt: Date.now() };
      save();
      return true;
    }

    function countByFolder(bookIds) {
      const counts = { __all__: 0, __none__: 0 };
      state.folders.forEach(f => { counts[f.id] = 0; });
      (bookIds || []).forEach(bid => {
        counts.__all__ += 1;
        const fid = getBookFolder(bid);
        if (fid && counts[fid] !== undefined) counts[fid] += 1;
        else counts.__none__ += 1;
      });
      return counts;
    }

    function exportAll() {
      return {
        folders: state.folders.slice(),
        bookFolder: Object.assign({}, state.bookFolder),
        deletedFolders: Object.assign({}, state.deletedFolders),
        updatedAt: state.updatedAt || 0
      };
    }

    function importAll(remote) {
      if (!remote || typeof remote !== 'object') return false;
      let changed = false;
      // 1. 合并删除墓碑
      const del = Object.assign({}, state.deletedFolders);
      if (remote.deletedFolders && typeof remote.deletedFolders === 'object') {
        Object.keys(remote.deletedFolders).forEach(fid => {
          const rt = Number(remote.deletedFolders[fid] || 0);
          if (rt > Number(del[fid] || 0)) {
            del[fid] = rt;
            changed = true;
          }
        });
      }
      // 2. 合并文件夹列表（按 id 取较新，且尊重更新的删除墓碑）
      const byId = new Map();
      state.folders.forEach(f => byId.set(f.id, Object.assign({}, f)));
      (Array.isArray(remote.folders) ? remote.folders : []).forEach(rf => {
        if (!rf || !rf.id || !rf.name) return;
        const delAt = Number(del[rf.id] || 0);
        const rUp = Number(rf.updatedAt || rf.createdAt || 0);
        if (delAt >= rUp) return;
        const prev = byId.get(rf.id);
        if (!prev || rUp > Number(prev.updatedAt || prev.createdAt || 0)) {
          byId.set(rf.id, {
            id: String(rf.id),
            name: String(rf.name).slice(0, 32),
            createdAt: Number(rf.createdAt || rUp) || Date.now(),
            updatedAt: rUp || Date.now()
          });
          changed = true;
        }
      });
      // 移除被远端较新墓碑删除的本地文件夹
      Array.from(byId.keys()).forEach(fid => {
        const f = byId.get(fid);
        const fUp = Number(f.updatedAt || f.createdAt || 0);
        if (Number(del[fid] || 0) >= fUp) {
          byId.delete(fid);
          changed = true;
        }
      });
      // 3. 合并书籍归属（按每本书 updatedAt 取较新）
      const bf = Object.assign({}, state.bookFolder);
      if (remote.bookFolder && typeof remote.bookFolder === 'object') {
        Object.keys(remote.bookFolder).forEach(bid => {
          const r = remote.bookFolder[bid];
          if (!r || typeof r !== 'object') return;
          const l = bf[bid];
          if (!l || Number(r.updatedAt || 0) > Number(l.updatedAt || 0)) {
            bf[bid] = { folderId: String(r.folderId || ''), updatedAt: Number(r.updatedAt || 0) };
            changed = true;
          }
        });
      }
      if (changed) {
        state = {
          folders: Array.from(byId.values()),
          bookFolder: bf,
          deletedFolders: del,
          updatedAt: Math.max(state.updatedAt || 0, Number(remote.updatedAt || 0))
        };
        try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
      }
      return changed;
    }

    load();
    return {
      list, getById, create, rename, remove,
      getBookFolder, setBookFolder, countByFolder,
      exportAll, importAll
    };
  })();

  // ==================== 2. 阅读时长统计 ====================
  window.ReadingStats = (function () {
    const KEY = 'reader.stats.v1';
    const MAX_DAYS = 180;
    let state = {
      daily: {},      // { 'YYYY-MM-DD': seconds }
      books: {},      // { [bookId]: { seconds, name, lastAt } }
      updatedAt: 0
    };
    let lastTickMs = 0;
    let lastSaveMs = 0;

    function dateKey(ts) {
      const d = ts ? new Date(ts) : new Date();
      return d.getFullYear() + '-' +
        String(d.getMonth() + 1).padStart(2, '0') + '-' +
        String(d.getDate()).padStart(2, '0');
    }

    function load() {
      try {
        const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
        if (raw && typeof raw === 'object') {
          state = {
            daily: (raw.daily && typeof raw.daily === 'object') ? raw.daily : {},
            books: (raw.books && typeof raw.books === 'object') ? raw.books : {},
            updatedAt: Number(raw.updatedAt || 0) || 0
          };
        }
      } catch (e) { /* ignore */ }
      return state;
    }

    function pruneDays() {
      const keys = Object.keys(state.daily).sort();
      if (keys.length > MAX_DAYS) {
        keys.slice(0, keys.length - MAX_DAYS).forEach(k => { delete state.daily[k]; });
      }
    }

    function save(force) {
      const now = Date.now();
      if (!force && now - lastSaveMs < 15000) return;
      lastSaveMs = now;
      pruneDays();
      state.updatedAt = now;
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
    }

    function addSeconds(bookId, bookName, sec) {
      const s = Math.max(0, Math.min(120, Math.round(Number(sec) || 0)));
      if (!s || !bookId) return;
      const day = dateKey();
      state.daily[day] = (Number(state.daily[day]) || 0) + s;
      const bid = String(bookId);
      const prev = state.books[bid] || { seconds: 0, name: '', lastAt: 0 };
      state.books[bid] = {
        seconds: (Number(prev.seconds) || 0) + s,
        name: bookName || prev.name || '',
        lastAt: Date.now()
      };
      save(false);
    }

    // 定时采样：窗口可见且正在看书，或正在听书（哪怕切后台）时累计时长。
    function startTracker() {
      if (window.__readerStatsTimer) return;
      lastTickMs = Date.now();
      window.__readerStatsTimer = setInterval(() => {
        const now = Date.now();
        const deltaSec = Math.round((now - lastTickMs) / 1000);
        lastTickMs = now;
        if (deltaSec <= 0 || deltaSec > 65) return;
        const bid = window.readerCurrentBookId ? window.readerCurrentBookId() : null;
        if (!bid) return;
        const ttsPlaying = !!(window.TTS && TTS.state && TTS.state().playing);
        const inReader = document.body && document.body.dataset.view === 'reader';
        const visible = document.visibilityState === 'visible';
        if ((visible && inReader) || ttsPlaying) {
          const titleEl = document.getElementById('rt-book') || document.getElementById('book-title');
          const name = titleEl ? (titleEl.textContent || '').trim() : '';
          addSeconds(bid, name, deltaSec);
        }
      }, 10000);
      window.addEventListener('beforeunload', () => save(true));
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') save(true);
        else lastTickMs = Date.now();
      });
    }

    function formatDuration(sec) {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      if (s < 60) return s > 0 ? (s + ' 秒') : '0 分钟';
      const mins = Math.round(s / 60);
      if (mins < 60) return mins + ' 分钟';
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      return m > 0 ? (h + ' 小时 ' + m + ' 分') : (h + ' 小时');
    }

    function summary(bookList) {
      const now = new Date();
      const todayKey = dateKey(now.getTime());
      const todaySec = Number(state.daily[todayKey]) || 0;

      // 近 7 天柱状图数据
      const weekDays = [];
      let weekSec = 0;
      const weekNames = ['日', '一', '二', '三', '四', '五', '六'];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const k = dateKey(d.getTime());
        const sec = Number(state.daily[k]) || 0;
        weekSec += sec;
        weekDays.push({
          key: k,
          label: i === 0 ? '今天' : ('周' + weekNames[d.getDay()]),
          seconds: sec
        });
      }

      // 累计时长、活跃天数、连续阅读天数
      let totalSec = 0;
      let activeDays = 0;
      Object.keys(state.daily).forEach(k => {
        const v = Number(state.daily[k]) || 0;
        if (v > 0) {
          totalSec += v;
          activeDays += 1;
        }
      });

      let streak = 0;
      for (let i = 0; i < 365; i++) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const k = dateKey(d.getTime());
        if ((Number(state.daily[k]) || 0) > 0) streak += 1;
        else if (i > 0) break;
      }

      // 书籍时长排行（优先用书架最新书名）
      const nameMap = new Map();
      (bookList || []).forEach(b => { if (b && b.id) nameMap.set(String(b.id), b.name || ''); });
      const topBooks = Object.keys(state.books)
        .map(bid => {
          const rec = state.books[bid] || {};
          return {
            id: bid,
            name: nameMap.get(bid) || rec.name || '未命名书籍',
            seconds: Number(rec.seconds) || 0,
            lastAt: Number(rec.lastAt) || 0
          };
        })
        .filter(b => b.seconds > 0)
        .sort((a, b) => b.seconds - a.seconds)
        .slice(0, 10);

      return {
        todaySec,
        weekSec,
        totalSec,
        activeDays,
        streak,
        weekDays,
        topBooks
      };
    }

    function exportAll() {
      pruneDays();
      return {
        daily: Object.assign({}, state.daily),
        books: Object.assign({}, state.books),
        updatedAt: state.updatedAt || 0
      };
    }

    function importAll(remote) {
      if (!remote || typeof remote !== 'object') return false;
      let changed = false;
      if (remote.daily && typeof remote.daily === 'object') {
        Object.keys(remote.daily).forEach(k => {
          const rv = Number(remote.daily[k]) || 0;
          const lv = Number(state.daily[k]) || 0;
          if (rv > lv) {
            state.daily[k] = rv;
            changed = true;
          }
        });
      }
      if (remote.books && typeof remote.books === 'object') {
        Object.keys(remote.books).forEach(bid => {
          const r = remote.books[bid];
          if (!r || typeof r !== 'object') return;
          const l = state.books[bid];
          const rSec = Number(r.seconds) || 0;
          const lSec = Number(l && l.seconds) || 0;
          if (!l || rSec > lSec) {
            state.books[bid] = {
              seconds: Math.max(rSec, lSec),
              name: r.name || (l && l.name) || '',
              lastAt: Math.max(Number(r.lastAt) || 0, Number(l && l.lastAt) || 0)
            };
            changed = true;
          }
        });
      }
      if (changed) {
        pruneDays();
        state.updatedAt = Math.max(state.updatedAt || 0, Number(remote.updatedAt || 0));
        try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
      }
      return changed;
    }

    function clear() {
      state = { daily: {}, books: {}, updatedAt: Date.now() };
      try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
    }

    load();
    if (typeof document !== 'undefined') startTracker();

    return {
      addSeconds, summary, formatDuration, exportAll, importAll, clear
    };
  })();
})();
