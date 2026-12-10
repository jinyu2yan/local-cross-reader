/* 阅读历史：按「连续阅读会话」合并同类项（30 分钟内同书同设备且同章/相邻章合并为一条，
   记录起止章节范围与起止时间段），并自动只保留最近 30 天的记录，既全面又不臃肿。 */
window.ReadingHistory = (function () {
  const KEY = 'reader.history.v1';
  const MAX_ITEMS = 200;
  const MERGE_WINDOW_MS = 30 * 60 * 1000;   // 30 分钟内的连续阅读合并为同一条
  const RETENTION_MS = 30 * 24 * 3600 * 1000; // 只保留最近 30 天
  const touchAt = Object.create(null);      // 每本书独立节流，朗读中定时刷新当前会话

  function device() {
    try { return (typeof window !== 'undefined' && window.AndroidTTS) ? 'mobile' : 'pc'; }
    catch (e) { return 'pc'; }
  }
  const DEVICE_NAMES = { pc: '电脑', mobile: '手机' };
  function deviceName(d) { return DEVICE_NAMES[d || 'pc'] || '旧记录'; }

  function weekKey(date) {
    const d = date ? new Date(date) : new Date();
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function dateKey(date) {
    const d = date || new Date();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + month + '-' + day;
  }

  function locChapter(loc) {
    return (loc && Number.isFinite(Number(loc.chapter))) ? Number(loc.chapter) : null;
  }

  function normalizeItem(item) {
    if (!item) return null;
    const t = Number(item.time || item.startTime || 0) || Date.now();
    const st = Number(item.startTime || t) || t;
    const endLoc = item.location || {};
    const startLoc = item.startLocation || endLoc;
    const c1 = locChapter(startLoc);
    const c2 = locChapter(endLoc);
    let minCh = Number.isFinite(Number(item.minChapter)) ? Number(item.minChapter) : null;
    let maxCh = Number.isFinite(Number(item.maxChapter)) ? Number(item.maxChapter) : null;
    [c1, c2].forEach(c => {
      if (c === null) return;
      if (minCh === null || c < minCh) minCh = c;
      if (maxCh === null || c > maxCh) maxCh = c;
    });
    return Object.assign({}, item, {
      device: item.device || 'pc',
      startTime: Math.min(st, t),
      time: Math.max(st, t),
      startLocation: startLoc,
      location: endLoc,
      minChapter: minCh,
      maxChapter: maxCh,
      count: Math.max(1, Number(item.count) || 1)
    });
  }

  function canMergeSession(prev, next) {
    if (!prev || !next) return false;
    if (String(prev.bookId) !== String(next.bookId)) return false;
    if ((prev.device || 'pc') !== (next.device || 'pc')) return false;
    const gap = (next.startTime || next.time || 0) - (prev.time || 0);
    if (gap > MERGE_WINDOW_MS || gap < -MERGE_WINDOW_MS) return false;
    // 章节连续性：同章或相邻章才合并，大跨度跳转保留为独立记录
    if (prev.minChapter !== null && next.minChapter !== null) {
      const overlap = next.maxChapter >= prev.minChapter - 1 && next.minChapter <= prev.maxChapter + 1;
      if (!overlap) return false;
    }
    return true;
  }

  function mergeTwo(a, b) {
    const earlier = (a.startTime <= b.startTime) ? a : b;
    const later = (a.time >= b.time) ? a : b;
    const mins = [a.minChapter, b.minChapter].filter(x => x !== null && Number.isFinite(x));
    const maxs = [a.maxChapter, b.maxChapter].filter(x => x !== null && Number.isFinite(x));
    return Object.assign({}, later, {
      id: earlier.id || later.id,
      bookName: later.bookName || earlier.bookName,
      startTime: Math.min(a.startTime, b.startTime),
      time: Math.max(a.time, b.time),
      startLocation: earlier.startLocation || earlier.location || {},
      location: later.location || {},
      minChapter: mins.length ? Math.min.apply(null, mins) : null,
      maxChapter: maxs.length ? Math.max.apply(null, maxs) : null,
      count: Math.max(a.count || 1, b.count || 1)
    });
  }

  function compact(items) {
    const now = Date.now();
    const cutoff = now - RETENTION_MS;
    const clean = [];
    (items || []).forEach(raw => {
      const it = normalizeItem(raw);
      if (!it || (it.time || 0) < cutoff) return;
      clean.push(it);
    });
    clean.sort((a, b) => (a.startTime || a.time || 0) - (b.startTime || b.time || 0));
    const out = [];
    for (let i = 0; i < clean.length; i++) {
      const cur = clean[i];
      // 向前找同书同设备的最近一条会话，满足时间与章节连续性则合并
      let merged = false;
      for (let j = out.length - 1; j >= 0; j--) {
        if (String(out[j].bookId) === String(cur.bookId) && (out[j].device || 'pc') === (cur.device || 'pc')) {
          if (canMergeSession(out[j], cur)) {
            out[j] = mergeTwo(out[j], cur);
            merged = true;
          }
          break;
        }
      }
      if (!merged) out.push(cur);
    }
    out.sort((a, b) => (a.time || 0) - (b.time || 0));
    return out.slice(-MAX_ITEMS);
  }

  function slotKey(item) {
    const book = item.bookId != null ? String(item.bookId) : (item.id || '');
    return book + '|' + (item.device || 'pc') + '|' + (item.weekKey || weekKey(item.time ? new Date(item.time) : new Date()));
  }

  function all() {
    try {
      const parsed = JSON.parse(localStorage.getItem(KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      const compacted = compact(parsed);
      if (compacted.length !== parsed.length) {
        try { localStorage.setItem(KEY, JSON.stringify(compacted)); } catch (e) { /* ignore */ }
      }
      return compacted;
    } catch (e) {
      return [];
    }
  }

  function save(items) {
    const trimmed = compact(items);
    localStorage.setItem(KEY, JSON.stringify(trimmed));
    return trimmed;
  }

  function upsertSession(bookId, bookName, location, source, label, incCount) {
    if (!bookId) return null;
    const items = all();
    const now = Date.now();
    const nowDate = new Date(now);
    const dev = device();
    const wk = weekKey(nowDate);
    const loc = location || {};
    const ch = locChapter(loc);
    const incoming = normalizeItem({
      id: 'h' + now + Math.random().toString(16).slice(2, 6),
      bookId,
      bookName: bookName || '',
      startTime: now,
      time: now,
      dateKey: dateKey(nowDate),
      device: dev,
      weekKey: wk,
      source: source || 'manual',
      label: label || '',
      startLocation: loc,
      location: loc,
      minChapter: ch,
      maxChapter: ch,
      count: 1
    });
    // 找同书同设备的最近一条会话尝试合并
    let idx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (String(items[i].bookId) === String(bookId) && (items[i].device || 'pc') === dev) {
        if (canMergeSession(items[i], incoming)) idx = i;
        break;
      }
    }
    if (idx >= 0) {
      const prev = items[idx];
      const samePos = locChapter(prev.location) === ch &&
        (prev.location && prev.location.page) === (loc && loc.page);
      const merged = mergeTwo(prev, incoming);
      merged.source = source || prev.source || 'manual';
      merged.label = label || prev.label || '';
      merged.dateKey = dateKey(nowDate);
      merged.weekKey = wk;
      if (incCount && !samePos) merged.count = (prev.count || 1) + 1;
      items[idx] = merged;
      save(items);
      return merged;
    }
    items.push(incoming);
    save(items);
    return incoming;
  }

  function record(bookId, bookName, location, source, label) {
    return upsertSession(bookId, bookName, location, source, label, true);
  }

  function touch(bookId, bookName, location, source, label, minGap) {
    if (!bookId) return null;
    const now = Date.now();
    const gap = Math.max(0, Number(minGap) || 10000);
    if (touchAt[bookId] && now - touchAt[bookId] < gap) return null;
    touchAt[bookId] = now;
    return upsertSession(bookId, bookName, location, source || 'tts', label, false);
  }

  function lastForBook(bookId, source) {
    const dev = device();
    const matches = all().filter(item => item.bookId === bookId &&
      (item.device || 'pc') === dev && (!source || item.source === source));
    return matches.length ? matches[matches.length - 1] : null;
  }

  function hasWeekly(bookId, wk) {
    const dev = device();
    const key = wk || weekKey();
    return all().some(item => item.bookId === bookId &&
      (item.device || 'pc') === dev && (item.weekKey || '') === key);
  }
  function hasDaily(bookId, day) { return hasWeekly(bookId, day ? weekKey(day + 'T00:00:00') : undefined); }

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
    items.forEach(raw => {
      const item = normalizeItem(raw);
      if (!item || !item.id) return;
      const prev = byId.get(item.id);
      byId.set(item.id, prev ? mergeTwo(prev, item) : item);
    });
    save(Array.from(byId.values()));
  }

  return { all, record, touch, lastForBook, hasWeekly, hasDaily, clear, exportAll, importAll,
           dateKey, weekKey, device, deviceName, slotKey };
})();
