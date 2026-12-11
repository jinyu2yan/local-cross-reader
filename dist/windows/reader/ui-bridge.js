/* B UI bridge (loaded before app.js).
 *
 * The visible interface is the B layout in #app. All reading/TTS/sync logic still lives in
 * app.js and works on the original controls. Instead of cloning those controls (clones lose
 * their event handlers), this bridge MOVES the real original elements into slots of the B
 * panes at startup, and binds the few B-only controls (switches, segmented buttons, sliders)
 * two-way to the original inputs. Whatever app.js renders keeps working because the elements,
 * ids and handlers are the originals.
 *
 * Phase 1 (this file, before app.js): move elements into slots, wire B controls.
 * Phase 2 (ui-bridge-after.js -> window.bInit, after app.js): initial sync + observers.
 */
(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const body = document.body;

  // Phone LAYOUT (bottom sheets, immersive page): CSS media query only.
  function isPhone() {
    return !!(window.matchMedia && (matchMedia('(max-width: 760px)').matches || matchMedia('(max-height: 520px)').matches));
  }
  // app.js's own notion of "mobile" (also true on wide Android tablets): drives its phone state.
  function legacyMobile() { return !!window.AndroidTTS || isPhone(); }
  // Touch tap zones on the page: phone layout or any Android device.
  function tapZones() { return !!window.AndroidTTS || isPhone(); }
  // Real click (opens file pickers, runs onclick + listeners).
  function press(el) { if (el && !el.disabled) el.click(); }
  function emit(el, type) { if (el) el.dispatchEvent(new Event(type, { bubbles: true })); }
  function setChecked(el, on) { if (el && el.checked !== !!on) { el.checked = !!on; emit(el, 'change'); } }
  function setValue(el, v, type) {
    if (!el) return;
    if (String(el.value) !== String(v)) el.value = v;
    emit(el, type || 'change');
  }
  function syncRangeFill(el) {
    if (!el || el.tagName !== 'INPUT' || el.type !== 'range') return;
    const min = el.min !== '' ? Number(el.min) : 0;
    const max = el.max !== '' ? Number(el.max) : 100;
    const val = Number(el.value);
    const pct = (Number.isFinite(val) && max > min)
      ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100))
      : 0;
    el.style.setProperty('--fill', pct + '%');
  }
  function syncAllRangeFills() {
    $$('input[type="range"]').forEach(syncRangeFill);
  }
  function hookRangeValueSetter() {
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (!desc || !desc.set || !desc.configurable || desc.set.__bRangeFillHook) return;
    const origSet = desc.set;
    const wrappedSet = function (v) {
      origSet.call(this, v);
      if (this.type === 'range') syncRangeFill(this);
    };
    wrappedSet.__bRangeFillHook = true;
    Object.defineProperty(HTMLInputElement.prototype, 'value', {
      configurable: true, enumerable: desc.enumerable, get: desc.get, set: wrappedSet
    });
  }
  function scrollIntoContainerCenter(container, item, smooth) {
    if (!container || !item) return;
    const cRect = container.getBoundingClientRect();
    const iRect = item.getBoundingClientRect();
    if (!cRect.height || !iRect.height) return;
    const targetTop = container.scrollTop + (iRect.top - cRect.top) - (cRect.height - iRect.height) / 2;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const top = Math.max(0, Math.min(maxTop, targetTop));
    if (smooth && container.scrollTo) container.scrollTo({ top, behavior: 'smooth' });
    else container.scrollTop = top;
  }
  function scrollTocToCurrent() {
    const bodyEl = $('.pane[data-pane="toc"] .pane-body');
    const active = $('#toc-list .list-item.active');
    scrollIntoContainerCenter(bodyEl, active, false);
  }
  function legacyItemById(id) {
    return id ? $('#book-list .list-item[data-book-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]') : null;
  }
  function itemAction(item, text) {
    return item ? $$('.item-action', item).find(b => (b.textContent || '').trim() === text) : null;
  }
  function currentBookId() {
    try { return window.readerCurrentBookId ? window.readerCurrentBookId() : null; } catch (e) { return null; }
  }

  // ---------------------------------------------------------------------------
  // Phase 1a: move the real original controls into the B panes
  // ---------------------------------------------------------------------------
  function adopt(slotId, nodes) {
    const slot = document.getElementById(slotId);
    if (!slot) return;
    (Array.isArray(nodes) ? nodes : [nodes]).forEach(n => { if (n) slot.appendChild(n); });
  }
  function adoptAll() {
    adopt('slot-activity', [$('#ai-activity-bar'), $('#ai-current-detail')]);
    adopt('slot-speed', [$('#tts-control-fold .desktop-speed-row'), $('#tts-control-fold .mobile-speed-row')]);
    adopt('slot-pb-badge', $('#prebuilt-mini-status'));
    adopt('slot-prebuilt', $('#prebuilt-details > .details-body'));
    adopt('slot-tts-settings', $('details.tts-settings > .details-body'));
    adopt('slot-toc', $('#toc-list'));
    adopt('slot-bm', $('#bookmark-list'));
    adopt('slot-hist', $('#history-list'));
    adopt('slot-remote', $('#remote-list'));
    adopt('slot-sync-adv', $('#legacy-ui .sync-advanced-body'));
    adopt('slot-search-input', $('#inbook-search'));
    adopt('slot-search-results', $('#search-results'));
    adopt('slot-bell', $('#info-center'));
    // Overlays that must be visible on their own (they were inside the hidden legacy tree).
    const app = $('#app');
    ['#update-dialog', '#model-manager-overlay', '#selection-read-btn'].forEach(sel => {
      const el = $(sel);
      if (el && app && el.parentElement !== app) app.appendChild(el);
    });
  }

  // ---------------------------------------------------------------------------
  // Views (library / reader) and panes
  // ---------------------------------------------------------------------------
  // app.js re-paginates on window 'resize' (debounced, keeps the reading anchor). Panes change the
  // page area without a window resize, so watch #viewport and forward only real size changes that
  // the window itself did not cause. Showing/hiding views never changes its size (it stays laid out).
  function watchViewportSize() {
    const vp = $('#viewport');
    if (!vp || !window.ResizeObserver) return;
    let last = { w: vp.clientWidth, h: vp.clientHeight, ww: window.innerWidth, wh: window.innerHeight };
    let timer = null;
    new ResizeObserver(() => {
      const now = { w: vp.clientWidth, h: vp.clientHeight, ww: window.innerWidth, wh: window.innerHeight };
      const changed = now.w !== last.w || now.h !== last.h;
      const byWindow = now.ww !== last.ww || now.wh !== last.wh;
      last = now;
      if (!changed || byWindow || !now.w || !now.h) return;
      clearTimeout(timer);
      timer = setTimeout(() => window.dispatchEvent(new Event('resize')), 120);
    }).observe(vp);
  }
  function legacyMobileShow(name) {
    // Drives app.js's own phone state (dataset.mobileView / panel) through its bottom nav.
    if (!legacyMobile()) return;
    if (name === 'reader' && body.dataset.mobileView === 'reader') return; // a 2nd tap would exit read-aloud mode
    press($('#bottom-nav button[data-panel="' + name + '"]'));
  }
  // silent: only switch the B view (startup) - do not drive app.js's navigation, which would
  // run the bookshelf's on-demand sync ahead of app.js's own protected startup sync.
  function setView(name, silent) {
    body.dataset.view = name;
    $('#v-library').hidden = name !== 'library';
    $('#v-reader').hidden = name !== 'reader';
    body.classList.remove('chrome-on');
    if (isPhone()) closePane(true);
    if (!silent) legacyMobileShow(name === 'reader' ? 'reader' : 'library');
    if (name !== 'reader') mirrorLibrary();
    $$('.rail-btn').forEach(b => b.classList.toggle('active', !body.classList.contains('pane-open') && b.dataset.go === 'library' && name === 'library'));
    $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === 'library'));
    updateMini();
  }

  const LEGACY_PANEL = { toc: 'toc', marks: 'bookmarks', listen: 'ai', settings: 'sync' };
  function openPane(pane, sub) {
    if (!pane) return;
    if (pane === body.dataset.pane && !sub) { closePane(); return; }
    closePops();
    body.dataset.pane = pane;
    body.classList.add('pane-open');
    $$('.pane').forEach(p => p.classList.toggle('active', p.dataset.pane === pane));
    $$('.rail-btn').forEach(b => b.classList.toggle('active', b.dataset.pane === pane));
    const tabKey = (pane === 'marks' && sub === 'hist') ? 'history' : pane;
    $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === tabKey));
    let legacy = LEGACY_PANEL[pane];
    if (pane === 'marks') {
      const v = sub || 'bm';
      $$('#marks-seg button').forEach(x => x.classList.toggle('active', x.dataset.v === v));
      $('#marks-bm').hidden = v !== 'bm';
      $('#marks-hist').hidden = v !== 'hist';
      legacy = v === 'hist' ? 'history' : 'bookmarks';
    }
    // Let app.js render/refresh that panel (toc, history, remote list, voices, prebuilt state ...).
    press($('#side-tabs .tab[data-panel="' + legacy + '"]'));
    if (legacyMobile()) body.dataset.mobileView = 'panel';
    if (pane === 'listen') {
      listenUsed = true;
      const fold = $('#offline-fold');
      if (fold && fold.open && window.readerScrollPrebuiltCurrent) {
        requestAnimationFrame(() => window.readerScrollPrebuiltCurrent());
        setTimeout(() => window.readerScrollPrebuiltCurrent && window.readerScrollPrebuiltCurrent(), 90);
      }
    }
    if (pane === 'settings') refreshSettingsPane();
    if (pane === 'toc') {
      requestAnimationFrame(scrollTocToCurrent);
      setTimeout(scrollTocToCurrent, 90);
    }
    syncControls();
    syncAllRangeFills();
    updateMini();
  }
  let listenUsed = false;
  function closePane(silent) {
    const was = body.dataset.pane;
    body.classList.remove('pane-open');
    delete body.dataset.pane;
    $$('.pane').forEach(p => p.classList.remove('active'));
    $$('.rail-btn').forEach(b => b.classList.toggle('active', b.dataset.go === 'library' && body.dataset.view === 'library'));
    $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === 'library'));
    if (!silent && was) {
      // keep app.js's phone state consistent with what is on screen (finding: stale panel 'ai')
      if (legacyMobile()) legacyMobileShow(body.dataset.view === 'reader' ? 'reader' : 'library');
      // desktop: read marks and the "read from here" button belong to read-aloud; once the listen pane was used,
      // closing another pane goes back to it instead of leaving e.g. the toc panel selected
      else if (listenUsed && was !== 'listen' && body.dataset.panel !== 'ai') press($('#side-tabs .tab[data-panel="ai"]'));
    }
    updateMini();
  }

  // ---------------------------------------------------------------------------
  // Popovers
  // ---------------------------------------------------------------------------
  function openPop(sel, anchor) {
    const p = $(sel);
    if (!p) return;
    const wasOpen = !p.hidden;
    closePops();
    if (wasOpen) return;
    if (isPhone() && !p.classList.contains('menu')) closePane();
    p.hidden = false;
    if (!anchor || !anchor.getBoundingClientRect || (isPhone() && !p.classList.contains('menu'))) return;
    const r = anchor.getBoundingClientRect();
    const w = p.offsetWidth, h = p.offsetHeight;
    const left = Math.min(window.innerWidth - w - 10, Math.max(10, r.right - w));
    let top = r.bottom + 8;
    if (top + h > window.innerHeight - 10) top = Math.max(10, r.top - h - 8);
    p.style.left = left + 'px';
    p.style.top = top + 'px';
  }
  function closePops() { $$('.pop').forEach(p => { p.hidden = true; }); }

  function openBell(anchor, blocks) {
    openPop('#pop-bell', anchor);
    if ($('#pop-bell').hidden) return;
    const ic = $('#info-center');
    // app.js marks messages read and re-renders when its own button opens the center.
    if (ic && ic.classList.contains('hidden')) press($('#btn-info'));
    setTimeout(() => {
      if (blocks) press($('#btn-info-blocks'));
      else { const bv = $('#info-blocks-view'); if (bv && !bv.classList.contains('hidden')) press($('#btn-blocks-back')); }
      mirrorStatus();
    }, 0);
  }

  // ---------------------------------------------------------------------------
  // Library
  // ---------------------------------------------------------------------------
  function hue(name) { let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360; return h; }
  function coverBg(name) { const h = hue(name); return 'linear-gradient(150deg, hsl(' + h + ' 46% 46%), hsl(' + ((h + 42) % 360) + ' 44% 23%))'; }
  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (!b || b <= 0) return '';
    if (b < 1024 * 1024) return Math.max(1, Math.round(b / 1024)) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(b >= 100 * 1024 * 1024 ? 0 : 1) + ' MB';
    return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  // ---- 全格式封面提取（EPUB / PDF / MOBI / AZW3）+ 自定义封面双端同步 ----
  const COVER_PREFIX = 'lr_cover_v3_';
  const CUSTOM_COVERS_KEY = 'reader.customCovers.v1';
  const CUSTOM_COVERS_IDB_KEY = '__custom_covers_v1__';
  const coverMem = new Map();
  const customCoversMem = Object.create(null);
  const coverQueue = [];
  let coverRunning = false;
  // 启动时清理旧版 lr_cover_v1_/v2_ 释放 localStorage 空间，避免 5MB 爆额导致保存失败
  try {
    const rm = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith('lr_cover_v1_') || k.startsWith('lr_cover_v2_'))) rm.push(k);
    }
    rm.forEach(k => localStorage.removeItem(k));
  } catch (e) { /* ignore */ }
  function loadCustomCovers() {
    try {
      const d = JSON.parse(localStorage.getItem(CUSTOM_COVERS_KEY) || '{}');
      if (d && typeof d === 'object') {
        Object.keys(d).forEach(k => {
          if (d[k] && d[k].dataUrl && (!customCoversMem[k] || Number(d[k].updatedAt || 0) > Number(customCoversMem[k].updatedAt || 0))) {
            customCoversMem[k] = d[k];
          }
        });
      }
    } catch (e) { /* ignore */ }
    return Object.assign({}, customCoversMem);
  }
  function saveCustomCovers(map) {
    Object.keys(map || {}).forEach(k => { if (map[k] && map[k].dataUrl) customCoversMem[k] = map[k]; });
    // 主存：IndexedDB（不受 localStorage 5MB 限制，重启 100% 不丢）
    if (window.BookStore && BookStore.putParseCache) {
      Promise.resolve(BookStore.putParseCache({ key: CUSTOM_COVERS_IDB_KEY, map: Object.assign({}, customCoversMem) })).catch(() => {});
    }
    // 辅存：localStorage（尽量同步写入，超额也不丢主存）
    try { localStorage.setItem(CUSTOM_COVERS_KEY, JSON.stringify(customCoversMem)); } catch (e) { /* quota */ }
  }
  async function hydrateCustomCoversFromIdb() {
    if (!window.BookStore || !BookStore.getParseCache) return;
    try {
      const rec = await BookStore.getParseCache(CUSTOM_COVERS_IDB_KEY);
      const m = rec && rec.map;
      if (m && typeof m === 'object') {
        let changed = false;
        Object.keys(m).forEach(bid => {
          const inc = m[bid];
          if (!inc || !inc.dataUrl) return;
          const prev = customCoversMem[bid];
          if (!prev || Number(inc.updatedAt || 0) >= Number(prev.updatedAt || 0)) {
            customCoversMem[bid] = inc;
            coverMem.set(bid, inc.dataUrl);
            changed = true;
          }
        });
        if (changed) Object.keys(m).forEach(bid => updateCoverDom(bid));
      }
    } catch (e) { /* ignore */ }
  }
  function setCustomCover(bookId, dataUrl) {
    if (!bookId || !dataUrl) return;
    const map = loadCustomCovers();
    map[bookId] = { dataUrl, updatedAt: Date.now() };
    saveCustomCovers(map);
    coverMem.set(bookId, dataUrl);
    updateCoverDom(bookId);
    const toastEl = $('#toast');
    if (toastEl) { toastEl.textContent = '封面已更换并保存'; toastEl.classList.add('show'); setTimeout(() => toastEl.classList.remove('show'), 2200); }
    if (window.Sync && Sync.pushState) {
      Promise.resolve(Sync.pushState({ light: false })).catch(() => {});
    }
  }
  window.BookCovers = {
    exportAll() { return loadCustomCovers(); },
    importAll(incoming) {
      if (!incoming || typeof incoming !== 'object') return false;
      const cur = loadCustomCovers();
      let changed = false;
      Object.keys(incoming).forEach(bid => {
        const inc = incoming[bid];
        if (!inc || !inc.dataUrl) return;
        const prev = cur[bid];
        if (!prev || Number(inc.updatedAt || 0) > Number(prev.updatedAt || 0)) {
          cur[bid] = { dataUrl: inc.dataUrl, updatedAt: Number(inc.updatedAt || Date.now()) };
          coverMem.set(bid, inc.dataUrl);
          changed = true;
        }
      });
      if (changed) {
        saveCustomCovers(cur);
        Object.keys(incoming).forEach(bid => updateCoverDom(bid));
      }
      return changed;
    }
  };
  hydrateCustomCoversFromIdb();
  function getCachedCover(bookId) {
    if (!bookId) return null;
    if (coverMem.has(bookId)) return coverMem.get(bookId);
    const custom = loadCustomCovers()[bookId];
    if (custom && custom.dataUrl) { coverMem.set(bookId, custom.dataUrl); return custom.dataUrl; }
    try {
      const v = localStorage.getItem(COVER_PREFIX + bookId);
      if (v !== null) { coverMem.set(bookId, v); return v; }
    } catch (e) { /* ignore */ }
    return null;
  }
  function saveCachedCover(bookId, dataUrl) {
    coverMem.set(bookId, dataUrl || '');
    // 提取失败（空串）只记在本次会话内存里，不写 localStorage：否则手机上书还没下载完/
    // 解析偶发失败一次，就会被永久记成「没有封面」，之后再也不重试。
    if (!dataUrl) return;
    try { localStorage.setItem(COVER_PREFIX + bookId, dataUrl); } catch (e) { /* quota */ }
  }
  function applyCoverEl(el, bookId, name) {
    if (!el) return;
    const url = getCachedCover(bookId);
    if (url) {
      el.classList.add('has-cover');
      el.style.background = 'url("' + url + '") center/cover no-repeat';
    } else {
      el.classList.remove('has-cover');
      el.style.background = coverBg(name || '');
    }
  }
  function updateCoverDom(bookId) {
    if (!bookId) return;
    $$('#grid .book').forEach(card => {
      if (card.dataset.bookId === bookId) applyCoverEl($('.cover', card), bookId, card.dataset.bookName || '');
    });
    const cont = $('#continue');
    if (cont && cont.dataset.bookId === bookId) applyCoverEl($('#cont-cover'), bookId, $('#cont-title') ? $('#cont-title').textContent : '');
  }
  function resolveZipPath(baseFile, rel) {
    const dir = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/') + 1) : '';
    const parts = (dir + rel).split('/');
    const out = [];
    for (const p of parts) {
      if (!p || p === '.') continue;
      if (p === '..') out.pop();
      else out.push(p);
    }
    return out.join('/');
  }
  function imageSrcToDataUrl(src, revokeAfter) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => {
        try {
          const maxW = 240, maxH = 340;
          const scale = Math.min(1, maxW / (img.naturalWidth || maxW), maxH / (img.naturalHeight || maxH));
          const w = Math.max(1, Math.round((img.naturalWidth || maxW) * scale));
          const h = Math.max(1, Math.round((img.naturalHeight || maxH) * scale));
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(c.toDataURL('image/jpeg', 0.78));
        } catch (e) { resolve(''); }
        finally { if (revokeAfter) try { URL.revokeObjectURL(src); } catch (e) {} }
      };
      img.onerror = () => { if (revokeAfter) try { URL.revokeObjectURL(src); } catch (e) {} resolve(''); };
      img.src = src;
    });
  }
  async function extractEpubCover(buf) {
    if (!window.JSZip) return '';
    const zip = await JSZip.loadAsync(buf);
    const contEntry = zip.file('META-INF/container.xml');
    if (!contEntry) return '';
    const contXml = await contEntry.async('string');
    const mRoot = contXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
    if (!mRoot) return '';
    const opfPath = mRoot[1];
    const opfEntry = zip.file(opfPath);
    if (!opfEntry) return '';
    const opf = await opfEntry.async('string');
    const doc = new DOMParser().parseFromString(opf, 'application/xml');
    const items = Array.from(doc.querySelectorAll('manifest > item, item'));
    let coverItem = items.find(it => /\bcover-image\b/i.test(it.getAttribute('properties') || ''));
    if (!coverItem) {
      const meta = doc.querySelector('meta[name="cover"]');
      const cid = meta && meta.getAttribute('content');
      if (cid) coverItem = items.find(it => it.getAttribute('id') === cid);
    }
    if (!coverItem) {
      coverItem = items.find(it => /^image\//i.test(it.getAttribute('media-type') || '') &&
        /cover|fengmian|title/i.test((it.getAttribute('id') || '') + ' ' + (it.getAttribute('href') || '')));
    }
    let imgEntry = null;
    if (coverItem) {
      const href = decodeURIComponent(coverItem.getAttribute('href') || '');
      if (href) imgEntry = zip.file(resolveZipPath(opfPath, href)) || zip.file(href);
    }
    // 兜底：若 OPF 没标 cover，检查首节 XHTML 的第一张 <img> 或第一个图片资源
    if (!imgEntry) {
      const firstImgItem = items.find(it => /^image\/(jpeg|jpg|png|webp)/i.test(it.getAttribute('media-type') || ''));
      if (firstImgItem) {
        const href = decodeURIComponent(firstImgItem.getAttribute('href') || '');
        if (href) imgEntry = zip.file(resolveZipPath(opfPath, href)) || zip.file(href);
      }
    }
    if (!imgEntry) return '';
    const blob = await imgEntry.async('blob');
    return await imageSrcToDataUrl(URL.createObjectURL(blob), true);
  }
  async function extractPdfCover(buf) {
    if (!window.pdfjsLib || !pdfjsLib.getDocument) return '';
    const data = buf instanceof Uint8Array ? buf.slice() : new Uint8Array(buf.slice(0));
    const task = pdfjsLib.getDocument({ data });
    const pdf = await task.promise;
    try {
      const page = await pdf.getPage(1);
      const vp0 = page.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 240 / Math.max(1, vp0.width));
      const vp = page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(vp.width));
      c.height = Math.max(1, Math.round(vp.height));
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      return c.toDataURL('image/jpeg', 0.78);
    } finally {
      try { pdf.destroy(); } catch (e) {}
    }
  }
  async function extractMobiCover(buf) {
    if (!window.MobiParser || typeof MobiParser.initMobiFile !== 'function') return '';
    const input = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const mobi = await MobiParser.initMobiFile(input);
    try {
      // 1. 优先读 MOBI EXTH 头部内置封面（如《投资中最简单的事》）
      if (typeof mobi.getCoverImage === 'function') {
        const coverUrl = mobi.getCoverImage();
        if (coverUrl) {
          const url = await imageSrcToDataUrl(coverUrl, false);
          if (url) return url;
        }
      }
      // 2. 兜底：从前几节内容中提取第一张图片
      const spine = (mobi.getSpine && mobi.getSpine()) || [];
      for (let i = 0; i < Math.min(3, spine.length); i++) {
        const r = mobi.loadChapter && mobi.loadChapter(spine[i].id);
        const html = (r && typeof r === 'object' && r.html) ? String(r.html) : (typeof r === 'string' ? r : '');
        const m = html.match(/<img[^>]+src=["']([^"']+)["']/i);
        if (m && m[1]) {
          const url = await imageSrcToDataUrl(m[1], false);
          if (url) return url;
        }
      }
      return '';
    } finally {
      try { if (mobi.destroy) mobi.destroy(); } catch (e) {}
    }
  }
  async function extractBookCoverDataUrl(bookId, type) {
    if (!window.BookStore || !BookStore.getBook) return '';
    const rec = await BookStore.getBook(bookId);
    const buf = rec && (rec.buffer || rec.data);
    if (!buf) return null; // 书体还没到本机（手机还在下载）：不要记成「无封面」
    const t = String(type || (rec && rec.type) || '').toUpperCase();
    if (t === 'EPUB') return await extractEpubCover(buf);
    if (t === 'PDF') return await extractPdfCover(buf);
    if (t === 'MOBI' || t === 'AZW3') return await extractMobiCover(buf);
    return '';
  }
  function queueCover(bookId, type) {
    const t = String(type || '').toUpperCase();
    if (!bookId || (t !== 'EPUB' && t !== 'PDF' && t !== 'MOBI' && t !== 'AZW3')) return;
    if (getCachedCover(bookId) !== null) return;
    if (coverQueue.some(x => x.id === bookId)) return;
    coverQueue.push({ id: bookId, type: t });
    if (coverRunning) return;
    coverRunning = true;
    (async () => {
      while (coverQueue.length) {
        const job = coverQueue.shift();
        if (getCachedCover(job.id) !== null) continue;
        try {
          const dataUrl = await extractBookCoverDataUrl(job.id, job.type);
          if (dataUrl === null) continue; // 书体未就绪，下次渲染书架再试
          saveCachedCover(job.id, dataUrl);
          if (dataUrl) updateCoverDom(job.id);
        } catch (e) { saveCachedCover(job.id, ''); }
      }
      coverRunning = false;
    })();
  }

  // ---- 离线语音总占用体积统计（严格按 bookId 区分，同名 EPUB 与 PDF 绝不混淆）----
  const audioSizeByBook = new Map();
  let audioSizeFetching = false;
  function getAudioBytes(bookId) {
    return bookId ? (audioSizeByBook.get(bookId) || 0) : 0;
  }
  function applyAudioSizeDom() {
    $$('#grid .book').forEach(card => {
      const badge = $('.cover-audio', card);
      if (!badge) return;
      const bytes = getAudioBytes(card.dataset.bookId);
      if (bytes > 0) {
        badge.textContent = '离线语音 ' + fmtBytes(bytes);
        badge.hidden = false;
      } else {
        badge.hidden = true;
      }
    });
    const pbLine = $('#b-pb-size');
    if (pbLine) {
      const curId = currentBookId();
      const bytes = getAudioBytes(curId);
      if (bytes > 0) {
        pbLine.textContent = '本书离线语音总占用：' + fmtBytes(bytes);
        pbLine.hidden = false;
      } else {
        pbLine.hidden = true;
      }
    }
  }
  async function refreshAudioSizes() {
    if (audioSizeFetching) return;
    audioSizeFetching = true;
    try {
      const next = new Map();
      if (window.Prebuilt && Prebuilt.statusBooks) {
        const rows = await Prebuilt.statusBooks('') || [];
        rows.forEach(r => {
          if (!r || !r.bookId) return;
          const b = Number(r.bytes || r.totalBytes || 0);
          if (b > 0) next.set(r.bookId, (next.get(r.bookId) || 0) + b);
        });
      }
      if (window.BookStore && BookStore.estimatePrebuiltBytes) {
        const books = legacyBooks();
        for (const bk of books) {
          if (!bk.id) continue;
          try {
            const lb = await BookStore.estimatePrebuiltBytes(bk.id + '|');
            if (lb > (next.get(bk.id) || 0)) next.set(bk.id, lb);
          } catch (e) { /* ignore */ }
        }
      }
      audioSizeByBook.clear();
      next.forEach((v, k) => audioSizeByBook.set(k, v));
      applyAudioSizeDom();
    } catch (e) { /* ignore */ }
    finally { audioSizeFetching = false; }
  }

  let sortMode = 'recent';
  let cardBookId = null;
  // 书架点书行为：open=直接进入阅读；preview=先在顶部框里预览进度（再点一次同一本才进入）
  let clickMode = 'open';
  let previewBookId = null;
  try {
    const sm = localStorage.getItem('reader.libSort');
    if (sm === 'name' || sm === 'read') sortMode = sm;
    if (localStorage.getItem('reader.libClickMode') === 'preview') clickMode = 'preview';
  } catch (e) { /* ignore */ }
  function bToast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg; el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2400);
  }
  function bookReadStamp(id) {
    try {
      const p = window.Bookmarks && Bookmarks.getProgress ? Bookmarks.getProgress(id) : null;
      return p ? Number(p.actAt != null ? p.actAt : (p.updatedAt || 0)) : 0;
    } catch (e) { return 0; }
  }
  function fmtAgo(ts) {
    const d = Date.now() - ts;
    if (d < 60000) return '刚刚';
    if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
    if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前';
    if (d < 30 * 86400000) return Math.floor(d / 86400000) + ' 天前';
    const t = new Date(ts);
    return (t.getMonth() + 1) + '月' + t.getDate() + '日';
  }
  function bookProgressText(id, type) {
    let p = null;
    try { p = window.Bookmarks && Bookmarks.getProgress ? Bookmarks.getProgress(id) : null; } catch (e) { /* ignore */ }
    if (!p) return '还没开始读';
    let pos = '';
    if (String(type || '').toUpperCase() === 'PDF' && p.page != null) pos = '第 ' + Number(p.page) + ' 页';
    else if (p.chapter != null) pos = '第 ' + (Number(p.chapter) + 1) + ' 章';
    const ts = bookReadStamp(id);
    return (pos ? '读到 ' + pos : '已开始阅读') + (ts ? ' · ' + fmtAgo(ts) : '');
  }
  function selectBook(id) {
    previewBookId = id;
    mirrorContinue();
    const sc = $('.lib-scroll');
    if (sc && sc.scrollTo) sc.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function onBookCardClick(id) {
    if (clickMode === 'preview' && previewBookId !== id) selectBook(id);
    else openBookAndRead(id);
  }
  async function deleteBookAudio(id) {
    const bk = legacyBooks().find(x => x.id === id);
    const name = bk ? bk.name : '这本书';
    const bytes = getAudioBytes(id);
    const size = bytes > 0 ? '（' + fmtBytes(bytes) + '）' : '';
    const onPhone = !!window.AndroidTTS;
    if (!window.Prebuilt) return;
    const msg = onPhone
      ? '删除《' + name + '》已下载到手机的离线语音' + size + '？\n电脑上的预合成会保留，之后可重新下载。'
      : '删除《' + name + '》在电脑上的全部离线语音（含所有音色）' + size + '？\n书本身会保留，之后可重新预合成。';
    if (!window.confirm(msg)) return;
    try {
      let n = 0;
      if (onPhone) { const r = await Prebuilt.removeLocal(id); n = (r && r.removed) || 0; }
      else { const r = await Prebuilt.removeRemote(id); n = (r && Number(r.deleted)) || 0; }
      try { if (typeof TTS !== 'undefined' && TTS.clearAudioCache) TTS.clearAudioCache(); } catch (e) { /* ignore */ }
      try { if (id === currentBookId() && typeof TTS !== 'undefined' && TTS.refreshPrebuilt) await TTS.refreshPrebuilt(true); } catch (e) { /* ignore */ }
      audioSizeByBook.delete(id);
      applyAudioSizeDom();
      refreshAudioSizes();
      bToast(n ? '已删除《' + name + '》的离线语音' : '这本书没有离线语音');
    } catch (e) {
      bToast('删除失败：' + (e && e.message ? e.message : e));
    }
  }
  const BOOKSHELF_CACHE_KEY = 'reader.bookshelfCache';
  let lastRenderedLibSig = '';
  let pendingOpenBookId = null;
  function readBookshelfCache() {
    try {
      const raw = localStorage.getItem(BOOKSHELF_CACHE_KEY);
      const arr = raw ? JSON.parse(raw) : null;
      return Array.isArray(arr) ? arr.filter(b => b && b.id) : [];
    } catch (e) { return []; }
  }
  function saveBookshelfCache(books) {
    try {
      const slim = books.map(b => ({ id: b.id, name: b.name, type: b.type, size: b.size, active: !!b.active }));
      localStorage.setItem(BOOKSHELF_CACHE_KEY, JSON.stringify(slim));
    } catch (e) { /* ignore */ }
  }
  function isLibraryLoaded() {
    const list = $('#book-list');
    return !!(list && list.children.length > 0);
  }
  function legacyBooks() {
    return $$('#book-list .list-item').map(item => {
      const t = $('.item-title', item), sub = $('.item-sub', item);
      const meta = sub ? sub.textContent || '' : '';
      return {
        item, id: item.dataset.bookId || '',
        name: t ? t.textContent || '' : '',
        type: (meta.split(' · ')[0] || '').toUpperCase(),
        size: meta.split(' · ').slice(1).join(' · '),
        active: item.classList.contains('active')
      };
    });
  }
  function mirrorLibrary() {
    const grid = $('#grid');
    if (!grid) return;
    const loaded = isLibraryLoaded();
    let books = legacyBooks();
    const filtering = !!($('#lib-search') && $('#lib-search').value.trim());
    if (!loaded) {
      const cached = readBookshelfCache();
      if (!cached.length) {
        // IndexedDB 书架尚未读完：暂不提前显示「空书架欢迎页」，避免启动时闪现空态。
        $('#lib-has').hidden = true;
        $('#lib-empty').hidden = true;
        return;
      }
      books = cached;
    } else if (!filtering) {
      saveBookshelfCache(books);
    }
    if (loaded && pendingOpenBookId) {
      const pid = pendingOpenBookId;
      pendingOpenBookId = null;
      const pitem = legacyItemById(pid);
      if (pitem && pid !== currentBookId()) press(pitem);
    }
    const hasAny = books.length > 0 || filtering;
    $('#lib-has').hidden = !hasAny;
    $('#lib-empty').hidden = hasAny;
    if (sortMode === 'name') books = books.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    else if (sortMode === 'read') {
      const idx = new Map(books.map((b, i) => [b.id, i]));
      books = books.slice().sort((a, b) => (bookReadStamp(b.id) - bookReadStamp(a.id)) || (idx.get(a.id) - idx.get(b.id)));
    }
    $('#lib-count').textContent = books.length ? String(books.length) : '';
    const sig = sortMode + '|' + (books.length ? books.map(b => b.id + '\t' + b.name + '\t' + b.type + '\t' + b.size + '\t' + (b.active ? 1 : 0)).join('\n') : 'EMPTY');
    if (books.length && sig === lastRenderedLibSig && grid.children.length === books.length) {
      mirrorContinue(books);
      applyAudioSizeDom();
      refreshAudioSizes();
      return;
    }
    lastRenderedLibSig = sig;
    grid.innerHTML = '';
    if (!books.length) {
      const hint = $('#book-list .hint');
      const d = document.createElement('div');
      d.className = 'empty-mini';
      d.textContent = hint ? hint.textContent : '没有找到匹配的书籍。';
      grid.appendChild(d);
    }
    books.forEach(b => {
      const card = document.createElement('div');
      card.className = 'book' + (b.active ? ' current' : '');
      card.dataset.bookId = b.id;
      card.dataset.bookName = b.name;
      card.innerHTML = '<button class="book-open" type="button"><div class="cover"><div class="cover-t"></div><span class="cover-type"></span><span class="cover-audio" hidden></span></div></button>' +
        '<div class="book-meta"><span class="book-name"></span><span class="book-prog"></span></div>' +
        '<button class="book-more" type="button" title="更多操作：识别书名、改名、删除"><svg class="g"><use href="#g-more"/></svg></button>';
      applyCoverEl($('.cover', card), b.id, b.name);
      queueCover(b.id, b.type);
      $('.cover-t', card).textContent = b.name;
      $('.cover-type', card).textContent = b.type || 'BOOK';
      $('.book-name', card).textContent = b.name;
      $('.book-name', card).title = b.name;
      $('.book-prog', card).textContent = b.active ? '正在读' : b.size;
      if (b.active) $('.book-prog', card).classList.add('new');
      $('.book-open', card).addEventListener('click', () => onBookCardClick(b.id));
      $('.book-more', card).addEventListener('click', e => {
        e.stopPropagation();
        cardBookId = b.id;
        const info = $('#pop-card-audio');
        if (info) {
          const bytes = getAudioBytes(b.id, b.name);
          if (bytes > 0) { info.textContent = '离线语音占用：' + fmtBytes(bytes); info.hidden = false; }
          else { info.hidden = true; }
        }
        openPop('#pop-card', e.currentTarget);
      });
      grid.appendChild(card);
    });
    mirrorContinue(books);
    applyAudioSizeDom();
    refreshAudioSizes();
  }
  function mirrorContinue(fallbackBooks) {
    const box = $('#continue');
    if (!box) return;
    let books = Array.isArray(fallbackBooks) ? fallbackBooks : legacyBooks();
    if (!books.length && !isLibraryLoaded()) books = readBookshelfCache();
    let last = null;
    try { last = localStorage.getItem('reader.lastBookId'); } catch (e) { /* ignore */ }
    const cur0 = books.find(b => b.active) || books.find(b => b.id === last);
    const sel = previewBookId ? books.find(b => b.id === previewBookId) : null;
    if (previewBookId && !sel && books.length) previewBookId = null;
    $$('#grid .book').forEach(c => c.classList.toggle('selected', !!sel && c.dataset.bookId === sel.id));
    const cur = sel || cur0;
    box.hidden = !cur;
    if (!cur) return;
    const eb = $('.eyebrow', box);
    if (eb) eb.textContent = sel ? '已选中' : '继续阅读';
    box.dataset.bookId = cur.id;
    $('#cont-title').textContent = cur.name;
    applyCoverEl($('#cont-cover'), cur.id, cur.name);
    queueCover(cur.id, cur.type);
    $('#cont-cover-t').textContent = cur.name;
    const isOpen = cur.id === currentBookId();
    const loc = ($('#location-label') && $('#location-label').textContent) || '';
    $('#cont-sub').textContent = isOpen && /第/.test(loc) ? '读到 ' + loc : [bookProgressText(cur.id, cur.type), cur.type + (cur.size ? ' · ' + cur.size : '')].filter(Boolean).join(' · ');
    const items = $$('#toc-list .list-item[data-ch]');
    const ai = items.findIndex(x => x.classList.contains('active'));
    const show = isOpen && items.length > 1 && ai >= 0;
    $('#cont-bar-wrap').hidden = !show;
    if (show) $('#cont-bar').style.width = Math.round((ai + 1) / items.length * 100) + '%';
  }
  function openBookAndRead(id) {
    if (!id) return;
    if (id !== currentBookId()) {
      const item = legacyItemById(id);
      if (item) press(item);
      else pendingOpenBookId = id;
    }
    setView('reader');
  }

  let renameId = null;
  function startRename(id) {
    const item = legacyItemById(id);
    if (!item) return;
    renameId = id;
    const t = $('.item-title', item);
    $('#rename-input').value = t ? t.textContent : '';
    $('#rename-dlg').hidden = false;
    setTimeout(() => { const i = $('#rename-input'); i.focus(); i.select(); }, 30);
  }
  function finishRename(save) {
    $('#rename-dlg').hidden = true;
    const id = renameId; renameId = null;
    if (!save || !id) return;
    const value = $('#rename-input').value.trim();
    const item = legacyItemById(id);
    const btn = itemAction(item, '改名');
    if (!value || !btn) return;
    // Reuse app.js's inline rename: it swaps the title for an input and saves on Enter.
    press(btn);
    const input = $('.book-title-input', item);
    if (!input) return;
    input.value = value;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }

  // ---------------------------------------------------------------------------
  // Status mirrors (original DOM -> B)
  // ---------------------------------------------------------------------------
  function text(sel) { const el = $(sel); return el ? (el.textContent || '').trim() : ''; }
  function isWinShell() { const f = $('#btn-fit-window'); return !!(f && f.classList.contains('win-visible')); }
  function mirrorStatus() {
    const title = text('#book-title');
    const hasBook = !!currentBookId();
    $('#rt-book').textContent = hasBook ? title : '';
    const loc = text('#location-label');
    const parts = loc.split(' · ');
    $('#rt-ch').textContent = hasBook ? parts[0] || '' : '';
    $('#prog-label').textContent = hasBook ? (parts.length > 1 ? parts.slice(1).join(' · ') : '') : '';
    $$('.rail-btn.needs-book').forEach(b => { b.disabled = !hasBook; });
    // chapter slider follows the active toc entry
    const prog = $('#prog');
    if (prog && document.activeElement !== prog) {
      const items = $$('#toc-list .list-item[data-ch]');
      const cur = items.findIndex(x => x.classList.contains('active'));
      prog.disabled = items.length < 2;
      if (items.length > 1 && cur >= 0) prog.value = String(Math.round(cur / (items.length - 1) * 100));
      const f = (Number(prog.value) - prog.min) / (prog.max - prog.min) * 100;
      prog.style.setProperty('--fill', f + '%');
    }
    $('#toc-sub').textContent = text('#toc-count');
    // play state
    const pp = $('#tts-playpause');
    const playing = !!(pp && pp.querySelector('.js-playico use') && pp.querySelector('.js-playico use').getAttribute('href') === '#i-pause');
    const ttsActive = !!(pp && pp.classList.contains('active'));
    [$('#pl-play use'), $('#mini-play use'), $('#r-mobile-play use')].forEach(u => u && u.setAttribute('href', playing ? '#g-pause' : '#g-play'));
    const mPlay = $('#r-mobile-play');
    if (mPlay) {
      mPlay.classList.toggle('active', ttsActive);
      mPlay.title = playing ? '暂停朗读' : '播放朗读';
    }
    body.classList.toggle('tts-active', ttsActive);
    // speed
    const rate = text('#playback-rate-val') || '1.0x';
    const rnum = parseFloat(rate) || 1;
    const miniRateEl = $('#mini-rate-val');
    if (miniRateEl) miniRateEl.textContent = rnum.toFixed(1) + '×';
    const voiceSel = $('#set-tts-voice');
    const voice = voiceSel && voiceSel.selectedIndex >= 0 ? (voiceSel.options[voiceSel.selectedIndex].textContent || '') : '';
    $('#mini-voice').textContent = (voice ? voice + ' · ' : '') + rate;
    $('#mini-line').textContent = text('#ai-activity-text');
    // notifications dot
    const dot = $('.info-dot');
    $$('.badge-dot').forEach(d => { d.hidden = !dot || dot.hidden; });
    // sync
    const st = text('#sync-status') || '未连接';
    $('#b-sync-text').textContent = st;
    const ok = /已连接|已同步|完成/.test(st);
    $('#b-sync-dot').className = 'dot' + (ok ? ' ok' : '');
    $('#b-sync-line').classList.toggle('off', !ok);
    const rc = $$('#remote-list .list-item').length;
    $('#b-remote-count').textContent = rc ? rc + ' 本' : '';
    $('#b-version').textContent = text('#app-version-line') || '书和语音都只存在你的设备上';
    $$('.b-win-only').forEach(el => { el.hidden = !isWinShell(); });
    // app.js hides the update button outside the Android app (nothing to update there)
    const upd = $('#btn-app-update');
    $('#check-update').hidden = !upd || upd.style.display === 'none';
    updateMini();
  }
  function updateMini() {
    const keepEl = $('#mini-keep-show');
    const keepOn = !keepEl || keepEl.checked;
    const listenOpen = body.classList.contains('pane-open') && body.dataset.pane === 'listen';
    const show = body.dataset.view === 'reader' && body.classList.contains('tts-active') &&
      (!listenOpen || keepOn);
    $('#mini').hidden = !show;
  }
  function refreshSettingsPane() {
    try { if (window.readerInfoBlocksImported) window.readerInfoBlocksImported(); } catch (e) { /* ignore */ }
    const n = $$('#info-blocks-list > *').filter(x => !x.classList.contains('hint')).length;
    $('#b-muted-count').textContent = n ? n + ' 条' : '';
    mirrorStatus();
  }

  // B controls <- original settings (call whenever settings may have changed)
  function syncControls() {
    const v = sel => { const el = $(sel); return el ? el.value : ''; };
    const c = sel => { const el = $(sel); return !!(el && el.checked); };
    const theme = v('#set-theme') || body.dataset.theme || 'dark';
    $$('#themes button').forEach(b => b.classList.toggle('active', b.dataset.t === theme));
    const font = v('#set-font') || 'system';
    $$('#font-seg button').forEach(b => b.classList.toggle('active', b.dataset.v === font));
    const mode = v('#set-mode') || 'page';
    $$('[data-bind="mode"] button').forEach(b => b.classList.toggle('active', b.dataset.v === mode));
    $('#fs-o').textContent = v('#set-size') || '18';
    [['#ln', '#ln-o', '#set-line'], ['#pg', '#pg-o', '#set-para'], ['#mg', '#mg-o', '#set-margin']].forEach(([r, o, src]) => {
      const val = v(src);
      if (val === '') return;
      const el = $(r);
      if (document.activeElement !== el) el.value = val;
      $(o).textContent = val;
      el.style.setProperty('--fill', ((el.value - el.min) / (el.max - el.min) * 100) + '%');
    });
    $('#only-ch').checked = c('#set-only-chapter');
    $('#b-simplified').checked = c('#set-simplified');
    $('#b-encoding').value = v('#set-txt-encoding');
    $('#b-auto-sync').checked = c('#set-auto-sync');
    $('#b-auto-dl').checked = c('#set-auto-download');
    $('#b-vram').checked = c('#set-auto-release-vram');
    const pd = $('#prebuilt-details');
    if (pd && $('#offline-fold').open !== pd.open) $('#offline-fold').open = pd.open;
  }

  // ---------------------------------------------------------------------------
  // Phone: tap zones on the page (left / right turn the page, middle shows the menus)
  // ---------------------------------------------------------------------------
  function phoneTap(ev, ratio) {
    if (!tapZones() || body.dataset.view !== 'reader' || ev.defaultPrevented) return;
    if (isPhone() && body.classList.contains('pane-open')) return;
    try {
      const sel = (ev.view && ev.view.getSelection) ? ev.view.getSelection() : window.getSelection();
      if (sel && String(sel).trim()) return;
    } catch (e) { /* ignore */ }
    if (body.classList.contains('chrome-on')) { body.classList.remove('chrome-on'); return; }
    const paged = body.dataset.readerMode !== 'scroll';
    if (paged && ratio < 0.3) press($('#btn-prev-page'));
    else if (paged && ratio > 0.7) press($('#btn-next-page'));
    else body.classList.add('chrome-on');
  }
  function pagingKey(e) {
    const k = e.key;
    if (['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].indexOf(k) < 0) return;
    if (e.altKey || e.ctrlKey || e.metaKey || body.dataset.view !== 'reader') return;
    if (body.dataset.readerMode === 'scroll') return; // native scrolling keys keep working
    const t = e.target;
    if (window.readerIsTypingTarget && window.readerIsTypingTarget(t)) return;
    const tag = t && t.tagName ? String(t.tagName).toUpperCase() : '';
    if (tag === 'SELECT' || (tag === 'INPUT' && t.type === 'range')) return;
    if ($$('.pop').some(p => !p.hidden) || !$('#rename-dlg').hidden || !$('#searchbox').hidden) return;
    e.preventDefault();
    press($(k === 'ArrowLeft' || k === 'PageUp' ? '#btn-prev-page' : '#btn-next-page'));
  }
  // EPUB pages are iframes: their key events never reach the main document.
  function hookFrames() {
    $$('#content iframe').forEach(f => {
      let doc = null;
      try { doc = f.contentDocument; } catch (e) { return; }
      if (!doc || !doc.documentElement || doc.documentElement.dataset.bPagingHook) return;
      doc.documentElement.dataset.bPagingHook = '1';
      doc.addEventListener('keydown', pagingKey);
    });
  }
  function bindPhoneTaps() {
    const vp = $('#viewport');
    if (vp) vp.addEventListener('click', ev => {
      if (ev.target && ev.target.closest && ev.target.closest('#custom-scrollbar')) return;
      const r = vp.getBoundingClientRect();
      if (r.width) phoneTap(ev, (ev.clientX - r.left) / r.width);
    });
  }
  // EPUB pages live in iframes whose clicks never reach #viewport; app.js forwards them to
  // window.readerOnUnitTap, so wrap it once app.js has defined it.
  function wrapUnitTap() {
    const orig = window.readerOnUnitTap;
    if (typeof orig !== 'function' || orig.__bWrapped) return;
    const wrapped = function (ev) {
      orig.call(this, ev);
      try {
        if (!ev || !ev.view || ev.view === window) return;
        const frame = $$('#content iframe').find(f => f.contentWindow === ev.view);
        const vp = $('#viewport');
        if (!frame || !vp) return;
        const fr = frame.getBoundingClientRect(), vr = vp.getBoundingClientRect();
        const x = fr.left + ev.clientX * (fr.width / (ev.view.innerWidth || fr.width || 1));
        if (vr.width) phoneTap(ev, (x - vr.left) / vr.width);
      } catch (e) { /* ignore */ }
    };
    wrapped.__bWrapped = true;
    window.readerOnUnitTap = wrapped;
  }

  // ---------------------------------------------------------------------------
  // Phase 1b: wire B controls
  // ---------------------------------------------------------------------------
  function on(sel, type, fn) { const el = $(sel); if (el) el.addEventListener(type, fn); }
  function bind() {
    // navigation
    $$('.rail-btn[data-go="library"], .tabbar [data-tab="library"]').forEach(b => b.addEventListener('click', () => { closePane(true); setView('library'); }));
    $$('.rail-btn[data-pane], .phone-tools [data-pane]').forEach(b => b.addEventListener('click', () => openPane(b.dataset.pane)));
    $$('.tabbar [data-tab="settings"]').forEach(b => b.addEventListener('click', () => openPane(b.dataset.tab)));
    $$('.tabbar [data-tab="history"]').forEach(b => b.addEventListener('click', () => openPane('marks', 'hist')));
    $$('.pane-close').forEach(b => b.addEventListener('click', () => closePane()));
    on('#scrim', 'click', () => closePane());
    on('#back', 'click', () => { closePane(true); setView('library'); });

    // reader chrome
    on('#ch-prev', 'click', () => press($('#btn-prev-chapter')));
    on('#ch-next', 'click', () => press($('#btn-next-chapter')));
    on('#edge-l', 'click', () => press($('#btn-prev-page')));
    on('#edge-r', 'click', () => press($('#btn-next-page')));
    let seekTimer = null;
    on('#prog', 'input', e => {
      const el = e.target;
      el.style.setProperty('--fill', el.value + '%');
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        const items = $$('#toc-list .list-item[data-ch]');
        if (!items.length) return;
        const idx = Math.max(0, Math.min(items.length - 1, Math.round(Number(el.value) / 100 * (items.length - 1))));
        if (!items[idx].classList.contains('active')) items[idx].click();
      }, 150);
    });
    const openSearch = () => {
      closePops();
      $('#searchbox').hidden = false;
      setTimeout(() => { const i = $('#inbook-search'); if (i) { i.focus(); emit(i, 'input'); } }, 0);
    };
    on('#r-search', 'click', openSearch);
    on('#r-copy', 'click', () => press($('#copy-menu-chapter')));
    on('#r-copy', 'contextmenu', e => { e.preventDefault(); press($('#copy-menu-visible')); });
    on('#r-mobile-play', 'click', () => press($('#btn-mobile-play')));
    on('#r-mobile-speed', 'click', () => openPane('listen'));
    on('#search-x', 'click', () => { $('#searchbox').hidden = true; });
    on('#slot-search-results', 'click', e => { if (e.target.closest('.search-item')) setTimeout(() => { $('#searchbox').hidden = true; }, 0); });
    on('#r-look', 'click', e => { openPop('#pop-look', e.currentTarget); syncControls(); });
    on('#p-look', 'click', e => { openPop('#pop-look', e.currentTarget); syncControls(); });
    on('#open-look-2', 'click', e => {
      const anchor = body.dataset.view === 'reader' && !isPhone() ? $('#r-look') : e.currentTarget;
      if (isPhone()) closePane();
      openPop('#pop-look', anchor); syncControls();
    });
    on('#r-listen', 'click', () => openPane('listen'));
    on('#r-more', 'click', e => openPop('#pop-more', e.currentTarget));
    $$('.bell-btn').forEach(b => b.addEventListener('click', e => openBell(e.currentTarget)));

    // more menu
    const menu = (sel, fn) => on(sel, 'click', () => { closePops(); fn(); });
    menu('#m-jump-read', () => press($('#menu-jump-read')));
    menu('#m-search', openSearch);
    menu('#m-bm', () => press($('#btn-add-bookmark')));
    menu('#m-copy-p', () => press($('#copy-menu-visible')));
    menu('#m-copy-c', () => press($('#copy-menu-chapter')));
    menu('#m-fit', () => press($('#btn-fit-window')));
    menu('#m-detect', () => press(itemAction(legacyItemById(currentBookId()), '探测')));

    // book card menu
    $$('#pop-card button[data-a]').forEach(b => b.addEventListener('click', () => {
      const a = b.dataset.a, id = cardBookId;
      closePops();
      const item = legacyItemById(id);
      if (!item) return;
      if (a === 'open') openBookAndRead(id);
      if (a === 'preview') selectBook(id);
      if (a === 'del-audio') deleteBookAudio(id);
      if (a === 'cover') {
        const ci = $('#b-cover-input');
        if (ci) { ci.dataset.bookId = id; ci.value = ''; ci.click(); }
      }
      if (a === 'save-cover') {
        (async () => {
          const bk = legacyBooks().find(x => x.id === id);
          let url = getCachedCover(id);
          if (!url && bk) {
            url = await extractBookCoverDataUrl(id, bk.type);
            if (url) { saveCachedCover(id, url); updateCoverDom(id); }
          }
          if (!url) {
            const toastEl = $('#toast');
            if (toastEl) { toastEl.textContent = '这本书暂无封面可保存'; toastEl.classList.add('show'); setTimeout(() => toastEl.classList.remove('show'), 2200); }
            return;
          }
          const aEl = document.createElement('a');
          aEl.href = url;
          aEl.download = ((bk && bk.name) || '封面').replace(/[\\/:*?"<>|]/g, '_') + '_封面.jpg';
          document.body.appendChild(aEl);
          aEl.click();
          aEl.remove();
        })();
      }
      if (a === 'detect') press(itemAction(item, '探测'));
      if (a === 'rename') startRename(id);
      if (a === 'del') press($('.item-action.danger', item));
    }));
    on('#rename-ok', 'click', () => finishRename(true));
    on('#rename-cancel', 'click', () => finishRename(false));
    on('#b-cover-input', 'change', async e => {
      const ci = e.target;
      const bid = ci && ci.dataset.bookId;
      const file = ci && ci.files && ci.files[0];
      if (!bid || !file) return;
      const dataUrl = await imageSrcToDataUrl(URL.createObjectURL(file), true);
      if (dataUrl) {
        setCustomCover(bid, dataUrl);
      }
    });
    on('#rename-input', 'keydown', e => { if (e.key === 'Enter') finishRename(true); if (e.key === 'Escape') finishRename(false); });

    // library
    on('#import', 'click', () => press($('#file-input')));
    on('#import-2', 'click', () => press($('#file-input')));
    on('#from-pc', 'click', () => { openPane('settings'); $('#slot-remote').hidden = false; });
    on('#lib-search', 'input', e => setValue($('#book-search'), e.target.value, 'input'));
    $$('#lib-sort button').forEach(b => b.classList.toggle('active', b.dataset.v === sortMode));
    $$('#lib-sort button').forEach(b => b.addEventListener('click', () => {
      $$('#lib-sort button').forEach(x => x.classList.toggle('active', x === b));
      sortMode = b.dataset.v;
      try { localStorage.setItem('reader.libSort', sortMode); } catch (e) { /* ignore */ }
      mirrorLibrary();
    }));
    const modeBtn = $('#lib-click-mode');
    const paintClickMode = () => {
      if (!modeBtn) return;
      modeBtn.textContent = clickMode === 'preview' ? '点书：先预览' : '点书：直接阅读';
      modeBtn.title = clickMode === 'preview' ? '点书先在上方框里看进度，再点一次同一本才进入。点击切换为直接阅读' : '点书直接进入阅读。点击切换为先预览进度';
      modeBtn.classList.toggle('on', clickMode === 'preview');
    };
    paintClickMode();
    on('#lib-click-mode', 'click', () => {
      clickMode = clickMode === 'preview' ? 'open' : 'preview';
      if (clickMode === 'open') previewBookId = null;
      try { localStorage.setItem('reader.libClickMode', clickMode); } catch (e) { /* ignore */ }
      paintClickMode();
      mirrorContinue();
    });
    on('#cont-read', 'click', () => openBookAndRead($('#continue').dataset.bookId));
    on('#cont-listen', 'click', () => { openBookAndRead($('#continue').dataset.bookId); openPane('listen'); });

    // marks pane
    $$('#marks-seg button').forEach(b => b.addEventListener('click', () => openPane('marks', b.dataset.v)));
    on('#add-bm', 'click', () => press($('#btn-add-bookmark')));
    on('#hist-clear', 'click', () => press($('#btn-clear-history')));
    // picking a chapter / bookmark / history entry jumps in the book: show the page
    ['#slot-toc', '#slot-bm', '#slot-hist'].forEach(sel => on(sel, 'click', e => {
      const it = e.target.closest('.list-item');
      if (!it || e.target.closest('.item-action, button, input')) return;
      setTimeout(() => { if (isPhone()) closePane(true); setView('reader'); }, 0);
    }));
    on('#slot-remote', 'click', e => {
      const b = e.target.closest('.item-action');
      if (b && /打开/.test(b.textContent || '')) setTimeout(() => setView('reader'), 300);
    });

    // listen pane
    on('#pl-play', 'click', () => press($('#tts-playpause')));
    on('#mini-play', 'click', () => press($('#tts-playpause')));
    on('#pl-prev', 'click', () => press($('#tts-prev')));
    on('#pl-next', 'click', () => press($('#tts-next')));
    on('#pl-stop', 'click', () => press($('#tts-stop')));
    on('#pl-exit', 'click', () => {
      // app.js: tapping the "reader" nav again while on the page exits read-aloud mode (stop + clear marks)
      closePane(true);
      setView('reader');
      if (body.dataset.mobileView === 'reader') press($('#bottom-nav button[data-panel="reader"]'));
    });
    on('#mini-toggle', 'click', () => {
      const box = $('#mini'), ex = $('#mini-extra'), btn = $('#mini-toggle');
      if (!box || !ex || !btn) return;
      const open = ex.hidden;
      ex.hidden = !open;
      box.classList.toggle('expanded', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    on('#mini-prev', 'click', () => press($('#tts-prev')));
    on('#mini-next', 'click', () => press($('#tts-next')));
    const stepMiniRate = delta => {
      const cur = parseFloat(text('#playback-rate-val')) || 1;
      const next = Math.max(50, Math.min(300, Math.round((cur + delta) * 100)));
      if (window.readerSetRate) window.readerSetRate(next);
      setTimeout(mirrorStatus, 30);
    };
    on('#mini-rate-dn', 'click', () => stepMiniRate(-0.1));
    on('#mini-rate-up', 'click', () => stepMiniRate(0.1));
    on('#mini-rate-val', 'click', () => {
      if (window.readerSetRate) window.readerSetRate(100);
      setTimeout(mirrorStatus, 30);
    });
    const miniSpeedBox = $('#mini-speed');
    if (miniSpeedBox) {
      miniSpeedBox.addEventListener('wheel', e => {
        if (e.ctrlKey || !e.deltaY) return;
        e.preventDefault();
        e.stopPropagation();
        const dir = e.deltaY < 0 ? 1 : -1;
        if (window.readerAdjustRate) window.readerAdjustRate(dir * 10);
        else stepMiniRate(dir * 0.1);
        mirrorStatus();
        setTimeout(mirrorStatus, 30);
        if (window.readerClearStrayFocus) window.readerClearStrayFocus();
      }, { passive: false });
      miniSpeedBox.addEventListener('contextmenu', e => {
        e.preventDefault();
        if (window.readerSetRate) window.readerSetRate(100);
        mirrorStatus();
        setTimeout(mirrorStatus, 30);
      });
    }
    const keepMiniEl = $('#mini-keep-show');
    if (keepMiniEl) {
      try {
        const saved = localStorage.getItem('reader.miniKeepShow');
        if (saved !== null) keepMiniEl.checked = saved !== '0';
      } catch (e) { /* ignore */ }
      keepMiniEl.addEventListener('change', () => {
        try { localStorage.setItem('reader.miniKeepShow', keepMiniEl.checked ? '1' : '0'); } catch (e) { /* ignore */ }
        updateMini();
      });
    }
    on('#only-ch', 'change', e => setChecked($('#set-only-chapter'), e.target.checked));
    on('#offline-fold', 'toggle', e => {
      const pd = $('#prebuilt-details');
      if (pd && pd.open !== e.target.open) pd.open = e.target.open; // app.js refreshes marks on its toggle
      if (e.target.open && window.readerScrollPrebuiltCurrent) {
        requestAnimationFrame(() => window.readerScrollPrebuiltCurrent());
        setTimeout(() => window.readerScrollPrebuiltCurrent && window.readerScrollPrebuiltCurrent(), 80);
      }
    });

    // settings pane
    $$('[data-bind="mode"] button').forEach(b => b.addEventListener('click', () => { setValue($('#set-mode'), b.dataset.v, 'change'); syncControls(); }));
    on('#b-simplified', 'change', e => setChecked($('#set-simplified'), e.target.checked));
    on('#b-encoding', 'change', e => setValue($('#set-txt-encoding'), e.target.value, 'change'));
    on('#b-auto-sync', 'change', e => setChecked($('#set-auto-sync'), e.target.checked));
    on('#b-auto-dl', 'change', e => setChecked($('#set-auto-download'), e.target.checked));
    on('#b-vram', 'change', e => setChecked($('#set-auto-release-vram'), e.target.checked));
    on('#sync-now', 'click', () => press($('#btn-sync-now')));
    on('#remote-row', 'click', () => { const r = $('#slot-remote'); r.hidden = !r.hidden; if (!r.hidden) press($('#side-tabs .tab[data-panel="sync"]')); });
    on('#open-muted', 'click', e => openBell(isPhone() ? null : e.currentTarget, true));
    on('#check-update', 'click', () => press($('#btn-app-update')));
    on('#reload-page', 'click', () => window.location.reload());
    on('#restart', 'click', () => press($('#btn-restart-app')));

    // look popover
    $$('#themes button').forEach(b => b.addEventListener('click', () => { setValue($('#set-theme'), b.dataset.t, 'change'); syncControls(); }));
    $$('#font-seg button').forEach(b => b.addEventListener('click', () => { setValue($('#set-font'), b.dataset.v, 'change'); syncControls(); }));
    // app.js re-paginates EPUB on 'change' (release), so send it after 'input', debounced for the stepper.
    let sizeCommit = null;
    const stepFont = d => {
      const el = $('#set-size');
      const next = Math.max(Number(el.min) || 14, Math.min(Number(el.max) || 34, (Number(el.value) || 18) + d));
      setValue(el, next, 'input');
      clearTimeout(sizeCommit);
      sizeCommit = setTimeout(() => emit(el, 'change'), 450);
      syncControls();
    };
    on('#fs-dn', 'click', () => stepFont(-1));
    on('#fs-up', 'click', () => stepFont(1));
    [['#ln', '#set-line'], ['#pg', '#set-para'], ['#mg', '#set-margin']].forEach(([r, src]) => {
      on(r, 'input', e => { setValue($(src), e.target.value, 'input'); syncControls(); });
      on(r, 'change', () => emit($(src), 'change'));
    });
    on('#look-reset', 'click', () => { press($('#btn-reset-settings')); setTimeout(syncControls, 30); });

    // close popovers on outside click / Escape
    document.addEventListener('click', e => {
      if (e.target.closest('.pop, .bell-btn, #r-look, #p-look, #r-more, .book-more, #open-look-2, #open-muted, .voice-menu')) return;
      closePops();
    });
    // Left/right arrow (and PageUp/PageDown) turn pages in page mode, like the edge buttons.
    document.addEventListener('keydown', pagingKey);
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (!$('#rename-dlg').hidden) return;
      if ($$('.pop').some(p => !p.hidden)) { closePops(); return; }
      if (!$('#searchbox').hidden) { $('#searchbox').hidden = true; return; }
      if (body.classList.contains('pane-open')) closePane();
    });
    // the phone welcome text describes phone gestures
    if (tapZones()) {
      $('#step2-text').textContent = '点屏幕左右两侧或左右滑动翻页，点中间显示菜单。';
      $('#step1-text').textContent = '支持 TXT、EPUB、PDF、MOBI、AZW3；也可以在「设置 › 电脑上的书」里直接下载。';
    }
    bindPhoneTaps();
  }

  // ---------------------------------------------------------------------------
  // Phase 2: after app.js
  // ---------------------------------------------------------------------------
  let mirrorTimer = null;
  function scheduleMirror() {
    if (mirrorTimer) return;
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      try { mirrorStatus(); } catch (e) { /* ignore */ }
      try { if (body.dataset.view === 'library') mirrorLibrary(); else mirrorContinue(); } catch (e) { /* ignore */ }
    }, 40);
  }
  function watch() {
    const targets = ['#book-list', '#toc-list', '#remote-list', '#book-title', '#location-label', '#ai-activity-text',
      '#playback-rate-val', '#tts-playpause', '#sync-status', '#app-version-line', '#btn-fit-window', '.info-dot', '#toc-count'];
    targets.forEach(sel => {
      const el = $(sel);
      if (el) new MutationObserver(scheduleMirror).observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
    });
    // settings can also change from the other device (sync) or from app.js itself
    window.addEventListener('reader-settings-applied', () => setTimeout(syncControls, 0));
    document.addEventListener('change', e => { if (e.target && e.target.closest && e.target.closest('#legacy-ui, .b-legacy')) setTimeout(syncControls, 0); }, true);
  }
  function init() {
    wrapUnitTap();
    watch();
    watchViewportSize();
    const content = $('#content');
    if (content) new MutationObserver(() => setTimeout(hookFrames, 50)).observe(content, { childList: true, subtree: true });
    hookFrames();
    hookRangeValueSetter();
    const onRangeEvent = e => {
      const t = e.target;
      if (t && t.tagName === 'INPUT' && t.type === 'range') syncRangeFill(t);
    };
    document.addEventListener('input', onRangeEvent, true);
    document.addEventListener('change', onRangeEvent, true);
    syncControls();
    syncAllRangeFills();
    mirrorStatus();
    // Start on the bookshelf; app.js has already reopened the last book in the background, so
    // "continue reading" resumes exactly where the reader left off. Silent: app.js runs its own startup sync.
    setView('library', true);
  }

  adoptAll();
  bind();
  window.bInit = init;
  window.bSetView = setView;
  window.bOpenPane = openPane;
  window.bClosePane = closePane;
  window.bMirror = () => { wrapUnitTap(); mirrorStatus(); mirrorLibrary(); syncControls(); syncAllRangeFills(); };
})();
