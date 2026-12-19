/* AI 朗读已读标记：按「书籍 → 章节 → 句子索引」持久化（IndexedDB 按书分存），重开书籍后恢复荧光笔 */
window.ReadMarks = (function () {
  const KEY = 'reader.readmarks.v1';
  let data = {};
  let useIdb = false;
  let readyPromise = null;

  function loadLegacy() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '{}') || {};
    } catch (e) {
      return {};
    }
  }

  function saveLegacy() {
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch (e) { /* 存储空间不足时忽略 */ }
  }

  function saveBook(bookId) {
    if (!bookId) return;
    if (useIdb && window.BookStore && BookStore.putReadMarks) {
      const rec = data[bookId];
      if (rec) BookStore.putReadMarks(bookId, rec).catch(() => {});
      else if (BookStore.deleteReadMarks) BookStore.deleteReadMarks(bookId).catch(() => {});
      return;
    }
    saveLegacy();
  }

  function mergeEntry(local, remote) {
    if (!local) return remote;
    if (!remote) return local;
    if (!local.times) local.times = {};
    const marks = Object.assign({}, local.marks || {});
    Object.keys(remote.marks || {}).forEach(ch => {
      const a = Array.isArray(marks[ch]) ? marks[ch] : [];
      const b = Array.isArray(remote.marks[ch]) ? remote.marks[ch] : [];
      marks[ch] = Array.from(new Set(a.concat(b)));
    });
    const texts = Object.assign({}, local.texts || {});
    const allTextChs = new Set(Object.keys(local.texts || {}).concat(Object.keys(remote.texts || {})));
    allTextChs.forEach(ch => {
      const ltx = (local.texts && local.texts[ch]) || {};
      const rtx = (remote.texts && remote.texts[ch]) || {};
      const ltm = (local.times && local.times[ch]) || {};
      const rtm = (remote.times && remote.times[ch]) || {};
      const out = Object.assign({}, ltx);
      // 关键：同步合并每句文本必须跟随较新的朗读时间，绝不能用远端旧文本覆盖本机刚读完的新文本，
      // 否则分句调整后同一 index 被旧文本覆写，重绘已读标时文本对不上就会当场掉标。
      Object.keys(rtx).forEach(idx => {
        if (!rtx[idx]) return;
        const a = Number(ltm[idx]) || 0;
        const b = Number(rtm[idx]) || 0;
        if (!out[idx] || b > a) out[idx] = rtx[idx];
      });
      texts[ch] = out;
    });
    const times = {};
    const allTimeChs = new Set(Object.keys(local.times || {}).concat(Object.keys(remote.times || {})));
    allTimeChs.forEach(ch => {
      const lt = (local.times && local.times[ch]) || {};
      const rt = (remote.times && remote.times[ch]) || {};
      const out = Object.assign({}, lt);
      // 关键：同步合并每句朗读时间必须取较大值，绝不能用远端旧时间覆盖本机刚重读的新时间，
      // 否则在「之后设为未读」后重读的句子会在下一次全量同步时被旧时间戳覆盖而退回未读。
      Object.keys(rt).forEach(idx => {
        const a = Number(out[idx]) || 0;
        const b = Number(rt[idx]) || 0;
        if (b > a) out[idx] = b;
      });
      times[ch] = out;
    });
    const merged = {};
    [getCutoffs(local), getCutoffs(remote)].forEach(list => list.forEach(c => {
      if (!c) return;
      const k = (Number(c.chapter) || 0) + ':' + (Number(c.index) || 0);
      const prev = merged[k];
      if (!prev || (Number(c.at) || 0) > (Number(prev.at) || 0)) merged[k] = c;
    }));
    const cutoffs = Object.keys(merged).map(k => merged[k]);
    let cutoff = null;
    cutoffs.forEach(c => { if (!cutoff || (Number(c.at) || 0) > (Number(cutoff.at) || 0)) cutoff = c; });
    const localLast = local.last || null;
    const remoteLast = remote.last || null;
    const last = (!localLast || (remoteLast && (remoteLast.time || 0) >= (localLast.time || 0))) ? remoteLast : localLast;
    return {
      marks,
      texts,
      times,
      cutoff,
      cutoffs,
      last,
      updatedAt: Math.max(Number(local.updatedAt || 0), Number(remote.updatedAt || 0))
    };
  }

  function ready() {
    if (readyPromise) return readyPromise;
    if (!window.BookStore || !BookStore.getAllReadMarks) {
      readyPromise = Promise.resolve(data);
      return readyPromise;
    }
    readyPromise = BookStore.getAllReadMarks().then(rows => {
      useIdb = true;
      const idbMap = {};
      (rows || []).forEach(r => {
        if (!r || !r.bookId) return;
        const copy = Object.assign({}, r);
        delete copy.bookId;
        idbMap[r.bookId] = copy;
      });
      const legacyIds = Object.keys(data);
      const toWrite = [];
      // 合并 IndexedDB 与内存中已有数据（含老 localStorage 或 ready 前刚写入的新句）
      Object.keys(idbMap).forEach(id => {
        data[id] = data[id] ? mergeEntry(idbMap[id], data[id]) : idbMap[id];
      });
      legacyIds.forEach(id => {
        if (data[id]) toWrite.push(id);
      });
      if (!toWrite.length) {
        try { if (localStorage.getItem(KEY) !== null) localStorage.removeItem(KEY); } catch (e) {}
        return data;
      }
      return Promise.all(toWrite.map(id => BookStore.putReadMarks(id, data[id]))).then(() => {
        // 确认全部迁移写入 IndexedDB 成功后再释放 localStorage 空间
        try { localStorage.removeItem(KEY); } catch (e) {}
        return data;
      }).catch(() => data);
    }).catch(() => {
      useIdb = false;
      return data;
    });
    return readyPromise;
  }

  function entry(bookId, create) {
    if (!bookId) return null;
    if (!data[bookId] && create) data[bookId] = { marks: {}, texts: {}, times: {}, cutoff: null, last: null, updatedAt: 0 };
    const e = data[bookId] || null;
    // 老数据没有 times / cutoff，读的时候补齐，避免到处判空
    if (e && !e.times) e.times = {};
    return e;
  }

  // 「清除水位」：把某位置（含）之后的所有句子视为未读。
  // 双端同步采用并集，单纯删标记会被另一端合回来；水位随 state 一起同步，
  // 读取/导出时按它过滤，清掉的黄标才不会复活。
  // 重新朗读某句会写新时间，晚于水位时间的标记照常有效（重读一句就重新亮一句）。
  // 反复点「之后设为未读」时锚点每次可能不同，必须保留多条水位：只用一条会把
  // 前一次清掉的句子判回已读（黄标复活），也无法清掉后一次锚点之后重读过的句子。
  // 老数据只有单条 cutoff，这里统一归一成数组再判断。
  function getCutoffs(e) {
    if (!e) return [];
    if (Array.isArray(e.cutoffs) && e.cutoffs.length) return e.cutoffs;
    return e.cutoff ? [e.cutoff] : [];
  }

  function afterCut(e, chapter, index) {
    const list = getCutoffs(e);
    if (!list.length) return false;
    const ch = Number(chapter) || 0, ix = Number(index) || 0;
    const times = (e.times && e.times[String(ch)]) || {};
    const t = Number(times[ix]) || 0;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const cc = Number(c.chapter) || 0, ci = Number(c.index) || 0;
      if (ch < cc || (ch === cc && ix < ci)) continue;
      if (!t || t <= (Number(c.at) || 0)) return true;
    }
    return false;
  }

  function posCompare(a, b) {
    const ac = Number(a && a.chapter) || 0, ai = Number(a && a.index) || 0;
    const bc = Number(b && b.chapter) || 0, bi = Number(b && b.index) || 0;
    return ac === bc ? ai - bi : ac - bc;
  }

  function getChapter(bookId, chapter) {
    const e = entry(bookId);
    if (!e) return [];
    const key = String(chapter);
    const arr = e.marks[key];
    if (!Array.isArray(arr)) return [];
    // 带文本返回，供正文按文本精确定位（避免章内索引错位划到上一句）
    const texts = (e.texts && e.texts[key]) || {};
    return arr.filter(i => !afterCut(e, chapter, i)).map(i => ({ index: i, text: texts[i] || '' }));
  }

  function isRead(bookId, chapter, index) {
    const e = entry(bookId);
    const arr = e && e.marks[String(chapter)];
    return !!(arr && Array.isArray(arr) && arr.indexOf(index) >= 0 && !afterCut(e, chapter, index));
  }

  // 朗读完一句时调用：记录章内句索引，并记住最后朗读位置
  function mark(bookId, chapter, index, text) {
    const e = entry(bookId, true);
    if (!e) return;
    const key = String(chapter || 0);
    if (!Array.isArray(e.marks[key])) e.marks[key] = [];
    if (e.marks[key].indexOf(index) < 0) e.marks[key].push(index);
    if (!e.texts) e.texts = {};
    if (!e.texts[key]) e.texts[key] = {};
    e.texts[key][index] = String(text || '').slice(0, 1000);
    // 每句记下朗读时刻：清除水位只影响水位之前的旧标记，重读过的句子照常有效。
    // 必须检查所有覆盖当前 (chapter, index) 的水位（含跨章水位、多条水位及双端时钟微差），
    // 确保新写入的时间严格晚于最高水位，重读后绝不会被任一旧水位重新判回未读。
    if (!e.times[key]) e.times[key] = {};
    const chNum = Number(chapter) || 0;
    const ixNum = Number(index) || 0;
    let maxCutAt = 0;
    getCutoffs(e).forEach(c => {
      if (!c) return;
      const cc = Number(c.chapter) || 0, ci = Number(c.index) || 0;
      if (chNum > cc || (chNum === cc && ixNum >= ci)) {
        const ca = Number(c.at) || 0;
        if (ca > maxCutAt) maxCutAt = ca;
      }
    });
    const ts = Date.now();
    const markTs = maxCutAt > 0 ? Math.max(ts, maxCutAt + 1) : ts;
    e.times[key][index] = markTs;
    e.last = {
      chapter: chapter || 0,
      index: index,
      text: String(text || '').slice(0, 1000),
      time: markTs
    };
    e.updatedAt = Math.max(ts, markTs, Number(e.updatedAt || 0) + 1);
    saveBook(bookId);
  }

  function getLast(bookId) {
    const e = entry(bookId);
    return e && e.last ? e.last : null;
  }

  // 全书已读文本（去重），供正文按文本兜底恢复荧光笔。
  // 已读记录按「章节号」存放，一旦书重新解析、目录结构变化或旧记录章节号
  // 与当前目录对不上，getChapter(当前章) 就会落空——整批黄标消失。预合成
  // 之所以一直显示，是因为它按文本匹配、不挑章节。这里提供同样的文本兜底。
  function getAllTexts(bookId) {
    const e = entry(bookId);
    if (!e || !e.texts) return [];
    const out = [];
    Object.keys(e.texts).forEach(ch => {
      const texts = e.texts[ch];
      if (!texts || typeof texts !== 'object') return;
      Object.keys(texts).forEach(idx => {
        if (afterCut(e, ch, idx)) return;
        const t = texts[idx];
        if (typeof t === 'string' && t.trim()) out.push(t.trim());
      });
    });
    return out;
  }

  // 把「当前句之后」的所有句子设为未读。只推进水位，不逐条删记录：
  // 双端同步是并集，逐条删会被另一端合回来；水位随 state 同步，两端一起生效。
  // 之后真正重新读过的句子时间会晚于水位，自然恢复黄标。
  function clearAfter(bookId, chapter, index) {
    const e = entry(bookId, true);
    if (!e) return 0;
    // 提示要报「这次新清了几句」，不能报「当前一共多少句未读」。
    // 后者是累计值：同一位置反复点、或点完又没新朗读时，数字永远不变，
    // 看着像按了没反应。先在加水位「之前」拍下仍是已读的句子，最后只数
    // 它们里新变成未读的，第二次点同一位置就如实报 0 句。
    const wasRead = [];
    Object.keys(e.marks || {}).forEach(ch => {
      const arr = e.marks[ch];
      if (!Array.isArray(arr)) return;
      arr.forEach(i => { if (!afterCut(e, ch, i)) wasRead.push(ch + ':' + i); });
    });
    const at = Math.max(Date.now(), Number(e.updatedAt || 0) + 1);
    const pos = { chapter: Number(chapter) || 0, index: Number(index) || 0, at: at };
    // 追加一条水位，不覆盖旧的：反复点「之后设为未读」时每次锚点可能不同，
    // 单条水位覆盖会让先前清掉的黄标复活。判断未读时任一水位命中即生效。
    // 同一位置重复点不必堆积，直接更新那条的时刻。
    const list = getCutoffs(e).slice();
    const same = list.findIndex(c => Number(c.chapter) === pos.chapter && Number(c.index) === pos.index);
    if (same >= 0) list[same] = pos; else list.push(pos);
    e.cutoffs = list;
    // 保留单条 cutoff 兼容旧端/旧数据（指向最新一次清除），双端合并仍以 cutoffs 为准
    e.cutoff = pos;
    // 推进本书时间戳，服务端按字段合并时才会采用这份新快照
    e.updatedAt = at;
    saveBook(bookId);
    let cleared = 0;
    Object.keys(e.marks || {}).forEach(ch => {
      const arr = e.marks[ch];
      if (!Array.isArray(arr)) return;
      arr.forEach(i => {
        if (wasRead.indexOf(ch + ':' + i) >= 0 && afterCut(e, ch, i)) cleared += 1;
      });
    });
    return cleared;
  }

  function clearBook(bookId) {
    if (!bookId || !data[bookId]) return;
    delete data[bookId];
    saveBook(bookId);
  }

  function clearAll() {
    data = {};
    if (useIdb && window.BookStore && BookStore.clearReadMarks) {
      BookStore.clearReadMarks().catch(() => {});
    } else {
      saveLegacy();
    }
  }

  function exportAll() {
    return data;
  }

  // 同步合并：已读句子取并集，最后朗读位置按时间取新的，不互相清空。
  function importAll(obj) {
    if (!obj || typeof obj !== 'object') return;
    const touched = [];
    Object.keys(obj).forEach(id => {
      const remote = obj[id];
      if (!remote || !remote.marks || typeof remote.marks !== 'object') return;
      const local = data[id] || { marks: {}, texts: {}, times: {}, cutoff: null, last: null, updatedAt: 0 };
      data[id] = mergeEntry(local, remote);
      touched.push(id);
    });
    if (useIdb) touched.forEach(id => saveBook(id));
    else saveLegacy();
  }

  data = loadLegacy();
  ready();
  return { ready, getChapter, getAllTexts, isRead, mark, clearAfter, getLast, clearBook, clearAll, exportAll, importAll };
})();
