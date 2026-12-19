/* 阅读字体按需下载与离线缓存（多源竞速，谁先下完用谁，立刻取消其余源） */
window.ReaderFonts = (function () {
  const CATALOG = {
    serif: {
      id: 'serif',
      family: 'ReaderSerif',
      label: '思源宋体',
      approxMB: 11.1,
      urls: [
        'https://fastly.jsdelivr.net/gh/adobe-fonts/source-han-serif@release/SubsetOTF/CN/SourceHanSerifCN-Regular.otf',
        'https://cdn.jsdelivr.net/gh/adobe-fonts/source-han-serif@release/SubsetOTF/CN/SourceHanSerifCN-Regular.otf',
        'https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Serif/SubsetOTF/SC/NotoSerifSC-Regular.otf',
        'https://raw.githubusercontent.com/adobe-fonts/source-han-serif/release/SubsetOTF/CN/SourceHanSerifCN-Regular.otf'
      ]
    },
    kai: {
      id: 'kai',
      family: 'ReaderKai',
      label: '霞鹜文楷',
      approxMB: 13.3,
      urls: [
        'https://fastly.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@main/fonts/TTF/LXGWWenKaiLite-Regular.ttf',
        'https://cdn.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@main/fonts/TTF/LXGWWenKaiLite-Regular.ttf',
        'https://testingcf.jsdelivr.net/gh/lxgw/LxgwWenKai-Lite@main/fonts/TTF/LXGWWenKaiLite-Regular.ttf',
        'https://raw.githubusercontent.com/lxgw/LxgwWenKai-Lite/main/fonts/TTF/LXGWWenKaiLite-Regular.ttf'
      ]
    }
  };

  // id -> { id, family, label, size, downloadedAt, buffer }
  const cache = new Map();
  // 活着的文档引用（主页面 + EPUB iframe），用于下载/删除后即时刷新字体
  const trackedDocs = new Set([document]);
  // doc -> Map<family, FontFace>
  const docFaces = new WeakMap();
  // id -> { controllers: AbortController[], promise }
  const inflight = new Map();
  const listeners = new Set();
  let initPromise = null;

  function notify() {
    listeners.forEach(fn => { try { fn(); } catch (_) { /* ignore */ } });
  }

  function isValidFontBuffer(buf) {
    if (!buf || buf.byteLength < 500 * 1024) return false;
    const b = new Uint8Array(buf, 0, 4);
    // TTF (00 01 00 00 / 'true'), OTF ('OTTO'), WOFF2 ('wOF2'), WOFF ('wOFF')
    const isTtf = (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) ||
      (b[0] === 0x74 && b[1] === 0x72 && b[2] === 0x75 && b[3] === 0x65);
    const isOtf = b[0] === 0x4F && b[1] === 0x54 && b[2] === 0x54 && b[3] === 0x4F;
    const isWoff2 = b[0] === 0x77 && b[1] === 0x4F && b[2] === 0x46 && b[3] === 0x32;
    const isWoff = b[0] === 0x77 && b[1] === 0x4F && b[2] === 0x46 && b[3] === 0x46;
    return isTtf || isOtf || isWoff2 || isWoff;
  }

  function pruneDocs() {
    trackedDocs.forEach(d => {
      try {
        if (d !== document && (!d.defaultView || !d.isConnected)) trackedDocs.delete(d);
      } catch (_) {
        trackedDocs.delete(d);
      }
    });
  }

  async function injectOne(doc, rec) {
    if (!doc || !doc.fonts || !doc.defaultView || !doc.defaultView.FontFace || !rec || !rec.buffer) return;
    let map = docFaces.get(doc);
    if (!map) { map = new Map(); docFaces.set(doc, map); }
    const prev = map.get(rec.family);
    if (prev) {
      try { doc.fonts.delete(prev); } catch (_) { /* ignore */ }
      map.delete(rec.family);
    }
    try {
      const face = new doc.defaultView.FontFace(rec.family, rec.buffer.slice(0), { display: 'swap' });
      const loaded = await face.load();
      doc.fonts.add(loaded);
      map.set(rec.family, loaded);
    } catch (_) { /* ignore */ }
  }

  function removeOneFromDoc(doc, family) {
    if (!doc || !doc.fonts) return;
    const map = docFaces.get(doc);
    if (map && map.has(family)) {
      try { doc.fonts.delete(map.get(family)); } catch (_) { /* ignore */ }
      map.delete(family);
    }
  }

  async function applyToDocument(doc) {
    if (!doc) return;
    pruneDocs();
    trackedDocs.add(doc);
    await ready();
    const tasks = [];
    cache.forEach(rec => tasks.push(injectOne(doc, rec)));
    await Promise.all(tasks);
  }

  async function applyAllDocs(id) {
    pruneDocs();
    const rec = cache.get(id);
    const meta = CATALOG[id];
    const tasks = [];
    trackedDocs.forEach(doc => {
      if (rec) tasks.push(injectOne(doc, rec));
      else if (meta) removeOneFromDoc(doc, meta.family);
    });
    await Promise.all(tasks);
  }

  function ready() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (!window.BookStore || !BookStore.listFonts) return;
      try {
        const list = await BookStore.listFonts();
        (list || []).forEach(item => {
          if (item && item.id && CATALOG[item.id] && item.buffer && isValidFontBuffer(item.buffer)) {
            cache.set(item.id, item);
          }
        });
        await applyToDocument(document);
        notify();
      } catch (_) { /* ignore */ }
    })();
    return initPromise;
  }

  async function fetchOneSource(url, controller, onStep) {
    const resp = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const total = Number(resp.headers.get('content-length')) || 0;
    if (!resp.body || !resp.body.getReader) {
      const buf = await resp.arrayBuffer();
      if (!isValidFontBuffer(buf)) throw new Error('字体文件校验失败');
      return { buf, url };
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        chunks.push(value);
        loaded += value.byteLength;
        if (onStep) onStep(loaded, total);
      }
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    if (!isValidFontBuffer(out.buffer)) throw new Error('字体文件校验失败');
    return { buf: out.buffer, url };
  }

  // 多源竞速下载：同时向全部源发起请求，最快下载完成且校验通过者胜出，其余立刻 abort 取消。
  function download(id, onProgress) {
    const meta = CATALOG[id];
    if (!meta) return Promise.reject(new Error('未知字体'));
    if (inflight.has(id)) return inflight.get(id).promise;

    const controllers = meta.urls.map(() => new AbortController());
    const progressByIdx = meta.urls.map(() => ({ loaded: 0, total: Math.round(meta.approxMB * 1024 * 1024) }));
    let settled = false;
    let cancelled = false;
    let lastReportAt = 0;

    const abortOthers = (winnerIdx) => {
      controllers.forEach((c, idx) => {
        if (idx !== winnerIdx) {
          try { c.abort(); } catch (_) { /* ignore */ }
        }
      });
    };

    const reportBest = () => {
      if (settled || !onProgress) return;
      const now = Date.now();
      if (now - lastReportAt < 120) return;
      lastReportAt = now;
      let bestPct = 0, bestLoaded = 0, bestTotal = 0;
      progressByIdx.forEach(p => {
        const pct = p.total > 0 ? Math.min(99, Math.round(p.loaded * 100 / p.total)) : 0;
        if (pct > bestPct || (pct === bestPct && p.loaded > bestLoaded)) {
          bestPct = pct; bestLoaded = p.loaded; bestTotal = p.total;
        }
      });
      try { onProgress({ percent: bestPct, loaded: bestLoaded, total: bestTotal }); } catch (_) { /* ignore */ }
    };

    const racePromise = new Promise((resolve, reject) => {
      let failedCount = 0;
      let lastErr = null;
      meta.urls.forEach((url, idx) => {
        fetchOneSource(url, controllers[idx], (loaded, total) => {
          progressByIdx[idx].loaded = loaded;
          if (total > 0) progressByIdx[idx].total = total;
          reportBest();
        }).then(async res => {
          if (settled) return;
          settled = true;
          abortOthers(idx);
          try {
            // 先清理旧缓存再写入新字体，确保无旧版本残留
            if (window.BookStore && BookStore.deleteFont) {
              try { await BookStore.deleteFont(id); } catch (_) { /* ignore */ }
            }
            const rec = {
              id: meta.id,
              family: meta.family,
              label: meta.label,
              size: res.buf.byteLength,
              source: res.url,
              downloadedAt: Date.now(),
              buffer: res.buf
            };
            if (window.BookStore && BookStore.putFont) {
              await BookStore.putFont(rec);
            }
            cache.set(id, rec);
            await applyAllDocs(id);
            if (onProgress) {
              try { onProgress({ percent: 100, loaded: rec.size, total: rec.size }); } catch (_) { /* ignore */ }
            }
            notify();
            resolve(rec);
          } catch (saveErr) {
            reject(saveErr);
          }
        }).catch(err => {
          if (settled) return;
          failedCount += 1;
          lastErr = err;
          if (failedCount >= meta.urls.length) {
            settled = true;
            reject(cancelled ? new Error('已取消下载') : (lastErr || new Error('所有下载源均失败')));
          }
        });
      });
    }).finally(() => {
      inflight.delete(id);
      notify();
    });

    inflight.set(id, {
      promise: racePromise,
      cancel: () => {
        cancelled = true;
        abortOthers(-1);
      }
    });
    notify();
    return racePromise;
  }

  function cancel(id) {
    const task = inflight.get(id);
    if (task) task.cancel();
  }

  async function remove(id) {
    cancel(id);
    cache.delete(id);
    if (window.BookStore && BookStore.deleteFont) {
      try { await BookStore.deleteFont(id); } catch (_) { /* ignore */ }
    }
    await applyAllDocs(id);
    notify();
  }

  function getStatus(id) {
    const meta = CATALOG[id];
    if (!meta) return null;
    const rec = cache.get(id);
    return {
      id: meta.id,
      family: meta.family,
      label: meta.label,
      approxMB: meta.approxMB,
      downloaded: !!rec,
      downloading: inflight.has(id),
      size: rec ? rec.size : 0
    };
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // 启动即预加载本地已下载的字体到主页面
  ready();

  return {
    CATALOG,
    ready,
    applyToDocument,
    download,
    cancel,
    remove,
    getStatus,
    isDownloaded: id => cache.has(id),
    isDownloading: id => inflight.has(id),
    onChange
  };
})();
