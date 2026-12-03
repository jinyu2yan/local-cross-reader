/* AI 朗读已读标记：按「书籍 → 章节 → 句子索引」持久化，重开书籍后恢复荧光笔 */
window.ReadMarks = (function () {
  const KEY = 'reader.readmarks.v1';
  let data = {};

  function load() {
    try {
      data = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
    } catch (e) {
      data = {};
    }
    return data;
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch (e) { /* 存储空间不足时忽略 */ }
  }

  function entry(bookId, create) {
    if (!bookId) return null;
    if (!data[bookId] && create) data[bookId] = { marks: {}, texts: {}, last: null, updatedAt: 0 };
    return data[bookId] || null;
  }

  function getChapter(bookId, chapter) {
    const e = entry(bookId);
    if (!e) return [];
    const key = String(chapter);
    const arr = e.marks[key];
    if (!Array.isArray(arr)) return [];
    // 带文本返回，供正文按文本精确定位（避免章内索引错位划到上一句）
    const texts = (e.texts && e.texts[key]) || {};
    return arr.map(i => ({ index: i, text: texts[i] || '' }));
  }

  function isRead(bookId, chapter, index) {
    const e = entry(bookId);
    const arr = e && e.marks[String(chapter)];
    return !!(arr && Array.isArray(arr) && arr.indexOf(index) >= 0);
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
    e.texts[key][index] = String(text || '').slice(0, 200);
    e.last = {
      chapter: chapter || 0,
      index: index,
      text: String(text || '').slice(0, 200),
      time: Date.now()
    };
    e.updatedAt = Date.now();
    save();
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
        const t = texts[idx];
        if (typeof t === 'string' && t.trim()) out.push(t.trim());
      });
    });
    return out;
  }

  function clearBook(bookId) {
    if (!bookId || !data[bookId]) return;
    delete data[bookId];
    save();
  }

  function clearAll() {
    data = {};
    save();
  }

  function exportAll() {
    return data;
  }

  // 同步合并：已读句子取并集，最后朗读位置按时间取新的，不互相清空。
  function importAll(obj) {
    if (!obj || typeof obj !== 'object') return;
    Object.keys(obj).forEach(id => {
      const remote = obj[id];
      if (!remote || !remote.marks || typeof remote.marks !== 'object') return;
      const local = data[id] || { marks: {}, texts: {}, last: null, updatedAt: 0 };
      const marks = Object.assign({}, local.marks || {});
      Object.keys(remote.marks).forEach(ch => {
        const a = Array.isArray(marks[ch]) ? marks[ch] : [];
        const b = Array.isArray(remote.marks[ch]) ? remote.marks[ch] : [];
        marks[ch] = Array.from(new Set(a.concat(b)));
      });
      const texts = Object.assign({}, local.texts || {});
      Object.keys(remote.texts || {}).forEach(ch => {
        texts[ch] = Object.assign({}, texts[ch] || {}, remote.texts[ch] || {});
      });
      const localLast = local.last || null;
      const remoteLast = remote.last || null;
      const last = (!localLast || (remoteLast && (remoteLast.time || 0) >= (localLast.time || 0))) ? remoteLast : localLast;
      data[id] = {
        marks,
        texts,
        last,
        updatedAt: Math.max(Number(local.updatedAt || 0), Number(remote.updatedAt || 0))
      };
    });
    save();
  }

  load();
  return { getChapter, getAllTexts, isRead, mark, getLast, clearBook, clearAll, exportAll, importAll };
})();
