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
    ['#update-dialog', '#model-manager-overlay', '#selection-read-btn', '#copy-float'].forEach(sel => {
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
    // 手机进阅读页即显示顶栏/底栏按钮，不用先点屏幕中间唤出；已在朗读则保持沉浸
    body.classList.toggle('chrome-on', name === 'reader' && isPhone() && !body.classList.contains('tts-active'));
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
    if (was === 'listen' && body.dataset.view === 'reader' && $('#mini-keep-show').checked) {
      miniDismissed = false;
    }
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
  let audioSizeFetching = false, audioRevision = 0;
  window.addEventListener('reader-audio-delete', ({ detail: { id, text } }) => {
    if (!text) {
      ++audioRevision;
      audioSizeByBook.delete(id);
      refreshAudioSizes();
    }
    applyAudioSizeDom(id);
    if (text && hubChannel && id === currentBookId()) requestAnimationFrame(() => pushOfflineHubState(false));
  });
  function getAudioBytes(bookId) {
    return bookId ? (audioSizeByBook.get(bookId) || 0) : 0;
  }
  function applyAudioSizeDom(changedId) {
    $$('#grid .book').forEach(card => {
      if (changedId && card.dataset.bookId !== changedId) return;
      const badge = $('.cover-audio', card);
      if (!badge) return;
      const bytes = getAudioBytes(card.dataset.bookId);
      const busy = window.Prebuilt && Prebuilt.deleteStatus(card.dataset.bookId);
      const counts = busy && Prebuilt.deleteCounts(card.dataset.bookId);
      badge.classList.toggle('is-deleting', !!busy);
      badge.style.setProperty('--delete-fraction', counts ? counts.percent / 100 : 0);
      badge.title = busy || '';
      if (busy) {
        const scan = busy.match(/已找到 (\d+) 条/);
        badge.textContent = counts?.finished ? '已删除' : counts ? '剩 ' + counts.remaining + ' 条'
          : scan ? '已查 ' + scan[1] : busy.includes('统计') ? '统计中' : busy.includes('停止') ? '停止中' : '删除中';
        badge.hidden = false;
        if (counts && badge.clientWidth && badge.scrollWidth > badge.clientWidth)
          badge.textContent = '删除 ' + counts.percent + '%';
      } else if (bytes > 0) {
        badge.textContent = '离线语音 ' + fmtBytes(bytes);
        badge.hidden = false;
      } else {
        badge.hidden = true;
      }
    });
    const pbLine = $('#b-pb-size');
    if (pbLine) {
      const curId = currentBookId();
      if (changedId && curId !== changedId) return;
      const bytes = getAudioBytes(curId);
      const busy = window.Prebuilt && Prebuilt.deleteStatus(curId);
      if (busy) {
        pbLine.textContent = busy;
        pbLine.hidden = false;
      } else if (bytes > 0) {
        pbLine.textContent = '本书离线语音总占用：' + fmtBytes(bytes);
        pbLine.hidden = false;
      } else {
        pbLine.hidden = true;
      }
    }
  }
  async function refreshAudioSizes() {
    if (audioSizeFetching) return;
    const revision = audioRevision;
    audioSizeFetching = true;
    try {
      const next = new Map();
      if (!window.AndroidTTS && window.Prebuilt && Prebuilt.statusBooks) {
        const rows = await Prebuilt.statusBooks('') || [];
        rows.forEach(r => {
          if (!r || !r.bookId) return;
          const b = Number(r.bytes || r.totalBytes || 0);
          if (b > 0) next.set(r.bookId, (next.get(r.bookId) || 0) + b);
        });
      }
      // 电脑只统计删除按钮对应的服务端语音库，手机只统计本机下载。
      if (window.AndroidTTS && window.BookStore && BookStore.estimatePrebuiltBytes) {
        const books = legacyBooks();
        for (const bk of books) {
          if (!bk.id) continue;
          try {
            const lb = await BookStore.estimatePrebuiltBytes(bk.id + '|');
            if (lb > (next.get(bk.id) || 0)) next.set(bk.id, lb);
          } catch (e) { /* ignore */ }
        }
      }
      if (revision !== audioRevision) return;
      audioSizeByBook.clear();
      next.forEach((v, k) => audioSizeByBook.set(k, v));
      applyAudioSizeDom();
    } catch (e) { /* ignore */ }
    finally { audioSizeFetching = false; if (revision !== audioRevision) refreshAudioSizes(); }
  }

  let sortMode = 'recent';
  let activeFolder = '__all__';
  try {
    const af = localStorage.getItem('reader.activeFolder');
    if (af) activeFolder = af;
  } catch (e) { /* ignore */ }
  let cardBookId = null;
  let folderModalBookId = null;

  function setActiveFolder(fid) {
    activeFolder = fid || '__all__';
    try { localStorage.setItem('reader.activeFolder', activeFolder); } catch (e) { /* ignore */ }
    lastRenderedLibSig = '';
    mirrorLibrary();
  }

  function renderFolderBar(allBooks) {
    const bar = $('#lib-folders');
    if (!bar || !window.ShelfFolders) return;
    const folders = ShelfFolders.list();
    const counts = ShelfFolders.countByFolder((allBooks || []).map(b => b.id));
    bar.innerHTML = '';

    function makeChip(id, label, count, custom) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'folder-chip' + (activeFolder === id ? ' active' : '');
      chip.textContent = label + (count !== undefined ? (' ' + count) : '');
      chip.onclick = () => setActiveFolder(id);
      if (custom) {
        chip.title = '点击查看分组；右键可重命名或删除';
        chip.oncontextmenu = e => {
          e.preventDefault();
          openFolderModal(null);
        };
      }
      bar.appendChild(chip);
    }

    makeChip('__all__', '全部', counts.__all__, false);
    if (folders.length) {
      folders.forEach(f => makeChip(f.id, f.name, counts[f.id] || 0, true));
      makeChip('__none__', '未分组', counts.__none__, false);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'folder-chip folder-chip-add';
    addBtn.textContent = folders.length ? '+ 管理分组' : '+ 新建文件夹';
    addBtn.onclick = () => openFolderModal(null);
    bar.appendChild(addBtn);
  }

  function openFolderModal(bookId) {
    if (!window.ShelfFolders) return;
    folderModalBookId = bookId || null;
    const dlg = $('#folder-dlg');
    if (!dlg) return;
    const title = $('#folder-dlg-title');
    const sub = $('#folder-dlg-sub');
    const bk = bookId ? legacyBooks().find(x => x.id === bookId) : null;
    if (title) title.textContent = bookId ? '移动到文件夹' : '管理书架文件夹';
    if (sub) sub.textContent = bookId ? ('当前书籍：' + ((bk && bk.name) || '')) : '创建、重命名或删除文件夹；删除文件夹不会删掉里面的书。';
    const inp = $('#folder-new-input');
    if (inp) inp.value = '';
    renderFolderModalList();
    dlg.hidden = false;
  }

  function renderFolderModalList() {
    const box = $('#folder-pick-list');
    if (!box || !window.ShelfFolders) return;
    const folders = ShelfFolders.list();
    const curFid = folderModalBookId ? ShelfFolders.getBookFolder(folderModalBookId) : '';
    box.innerHTML = '';

    if (folderModalBookId) {
      const noneRow = document.createElement('div');
      noneRow.className = 'folder-pick-row' + (!curFid ? ' active' : '');
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'folder-pick-main';
      pick.textContent = '未分组（移出文件夹）';
      pick.onclick = () => {
        ShelfFolders.setBookFolder(folderModalBookId, '');
        $('#folder-dlg').hidden = true;
        bToast('已移出文件夹');
      };
      noneRow.appendChild(pick);
      box.appendChild(noneRow);
    }

    if (!folders.length) {
      const empty = document.createElement('div');
      empty.className = 'muted folder-empty';
      empty.textContent = '还没有文件夹，在下方输入名称即可新建。';
      box.appendChild(empty);
      return;
    }

    folders.forEach(f => {
      const row = document.createElement('div');
      row.className = 'folder-pick-row' + (folderModalBookId && curFid === f.id ? ' active' : '');
      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'folder-pick-main';
      mainBtn.textContent = '📁 ' + f.name;
      mainBtn.onclick = () => {
        if (folderModalBookId) {
          ShelfFolders.setBookFolder(folderModalBookId, f.id);
          $('#folder-dlg').hidden = true;
          bToast('已移入「' + f.name + '」');
        } else {
          setActiveFolder(f.id);
          $('#folder-dlg').hidden = true;
        }
      };
      row.appendChild(mainBtn);

      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'folder-pick-act';
      renBtn.textContent = '改名';
      renBtn.onclick = e => {
        e.stopPropagation();
        const next = window.prompt('修改文件夹名称', f.name);
        if (next && next.trim()) {
          ShelfFolders.rename(f.id, next.trim());
          renderFolderModalList();
        }
      };
      row.appendChild(renBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'folder-pick-act danger';
      delBtn.textContent = '删除';
      delBtn.onclick = async e => {
        e.stopPropagation();
        const ok = window.readerConfirm
          ? await window.readerConfirm('删除文件夹「' + f.name + '」？\n里面的书会回到「未分组」，不会被删除。')
          : window.confirm('删除文件夹「' + f.name + '」？');
        if (!ok) return;
        ShelfFolders.remove(f.id);
        renderFolderModalList();
      };
      row.appendChild(delBtn);
      box.appendChild(row);
    });
  }

  function createFolderFromModal() {
    const inp = $('#folder-new-input');
    if (!inp || !window.ShelfFolders) return;
    const name = inp.value.trim();
    if (!name) return;
    const created = ShelfFolders.create(name);
    inp.value = '';
    if (created && folderModalBookId) {
      ShelfFolders.setBookFolder(folderModalBookId, created.id);
      $('#folder-dlg').hidden = true;
      bToast('已新建并移入「' + created.name + '」');
    } else {
      renderFolderModalList();
    }
  }

  function openStatsModal() {
    if (!window.ReadingStats) return;
    const dlg = $('#stats-dlg');
    if (!dlg) return;
    const data = ReadingStats.summary(legacyBooks());
    const sumEl = $('#stats-summary');
    if (sumEl) {
      sumEl.innerHTML =
        '<div class="stat-box"><div class="stat-val">' + ReadingStats.formatDuration(data.todaySec) + '</div><div class="stat-lbl">今日阅读</div></div>' +
        '<div class="stat-box"><div class="stat-val">' + ReadingStats.formatDuration(data.weekSec) + '</div><div class="stat-lbl">近 7 天</div></div>' +
        '<div class="stat-box"><div class="stat-val">' + data.activeDays + ' 天</div><div class="stat-lbl">累计天数' + (data.streak > 1 ? (' · 连续 ' + data.streak + ' 天') : '') + '</div></div>';
    }
    const chartEl = $('#stats-chart');
    if (chartEl) {
      const maxSec = Math.max(60, ...data.weekDays.map(d => d.seconds));
      chartEl.innerHTML = '';
      data.weekDays.forEach(d => {
        const pct = d.seconds > 0 ? Math.max(8, Math.round((d.seconds / maxSec) * 100)) : 0;
        const col = document.createElement('div');
        col.className = 'stats-col';
        col.title = d.key + '：' + ReadingStats.formatDuration(d.seconds);
        col.innerHTML =
          '<div class="stats-bar-wrap"><div class="stats-bar" style="height:' + pct + '%"></div></div>' +
          '<div class="stats-day">' + d.label + '</div>';
        chartEl.appendChild(col);
      });
    }
    const booksEl = $('#stats-books');
    if (booksEl) {
      booksEl.innerHTML = '';
      if (!data.topBooks.length) {
        booksEl.innerHTML = '<div class="muted stats-empty">还没有记录到阅读时长，看书或听书满十几秒后会自动开始统计。</div>';
      } else {
        data.topBooks.forEach(b => {
          const row = document.createElement('div');
          row.className = 'stats-book-row';
          const nm = document.createElement('span');
          nm.className = 'stats-book-name';
          nm.textContent = b.name;
          const tm = document.createElement('span');
          tm.className = 'stats-book-time';
          tm.textContent = ReadingStats.formatDuration(b.seconds);
          row.appendChild(nm);
          row.appendChild(tm);
          booksEl.appendChild(row);
        });
      }
    }
    dlg.hidden = false;
  }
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
      ? '删除《' + name + '》已下载到手机的离线语音' + size + '？\n电脑上的离线语音会保留，之后可重新下载。'
      : '删除《' + name + '》在电脑上的全部离线语音（含所有音色）' + size + '？\n书本身会保留，之后可重新预合成。';
    if (Prebuilt.deleteStatus(id)) { bToast('正在删除离线语音…'); return; }
    if (!await window.readerConfirm(msg + (onPhone ? '\n将停止本书下载，并尝试停止电脑合成。' : '\n将停止本书合成任务。'), '删除整本书的离线语音？')) return;
    if (!await Prebuilt.beginDelete(id)) return;
    try {
      let n = 0;
      if (onPhone) { const r = await Prebuilt.removeLocal(id); n = (r && r.removed) || 0; }
      else { const r = await Prebuilt.removeRemote(id); n = (r && Number(r.deleted)) || 0; }
      try { if (typeof TTS !== 'undefined' && TTS.clearAudioCache) TTS.clearAudioCache(); } catch (e) { /* ignore */ }
      try { if (id === currentBookId() && typeof TTS !== 'undefined' && TTS.refreshPrebuilt) TTS.refreshPrebuilt(true); } catch (e) { /* ignore */ }

      bToast(n ? '已删除《' + name + '》的离线语音' : '这本书没有离线语音');
    } catch (e) {
      bToast('删除失败：' + (e && e.message ? e.message : e));
    } finally { Prebuilt.endDelete(id); }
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
    const allBooks = books;
    if (window.ShelfFolders) {
      const folders = ShelfFolders.list();
      if (activeFolder !== '__all__' && activeFolder !== '__none__' && !folders.some(f => f.id === activeFolder)) {
        activeFolder = '__all__';
      }
      renderFolderBar(allBooks);
      if (!filtering && activeFolder !== '__all__') {
        books = books.filter(b => {
          const fid = ShelfFolders.getBookFolder(b.id);
          return activeFolder === '__none__' ? !fid : fid === activeFolder;
        });
      }
    }
    if (sortMode === 'name') books = books.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    else if (sortMode === 'read') {
      const idx = new Map(books.map((b, i) => [b.id, i]));
      books = books.slice().sort((a, b) => (bookReadStamp(b.id) - bookReadStamp(a.id)) || (idx.get(a.id) - idx.get(b.id)));
    }
    const headingEl = $('#lib-heading');
    if (headingEl) {
      let label = '全部书籍';
      if (!filtering && window.ShelfFolders && activeFolder !== '__all__') {
        if (activeFolder === '__none__') label = '未分组';
        else {
          const fo = ShelfFolders.getById(activeFolder);
          if (fo) label = fo.name;
        }
      }
      headingEl.innerHTML = '';
      headingEl.appendChild(document.createTextNode(label + ' '));
      const cnt = document.createElement('span');
      cnt.className = 'count';
      cnt.id = 'lib-count';
      cnt.textContent = books.length ? String(books.length) : '';
      headingEl.appendChild(cnt);
    } else {
      $('#lib-count').textContent = books.length ? String(books.length) : '';
    }
    const sig = sortMode + '|' + activeFolder + '|' + (books.length ? books.map(b => b.id + '\t' + b.name + '\t' + b.type + '\t' + b.size + '\t' + (b.active ? 1 : 0)).join('\n') : 'EMPTY');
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
          if (window.Prebuilt && Prebuilt.deleteStatus(b.id)) { info.textContent = Prebuilt.deleteStatus(b.id); info.hidden = false; }
          else if (bytes > 0) { info.textContent = '离线语音占用：' + fmtBytes(bytes); info.hidden = false; }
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
    const wasTtsActive = body.classList.contains('tts-active');
    body.classList.toggle('tts-active', ttsActive);
    // 刚开始朗读时收起 UI 进入沉浸看书；朗读中仍可点屏幕中间临时唤出
    if (isPhone() && ttsActive && !wasTtsActive && body.dataset.view === 'reader') body.classList.remove('chrome-on');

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
  function setMiniExpanded(open) {
    const box = $('#mini'), ex = $('#mini-extra'), btn = $('#mini-toggle');
    if (box.classList.contains('expanded') === open) return;
    clearTimeout(ex._collapseTimer);
    ex.inert = !open;
    if (open) { ex.hidden = false; void ex.offsetHeight; }
    box.classList.toggle('expanded', open);
    btn.setAttribute('aria-expanded', String(open));
    btn.title = open ? '收起快捷控制' : '展开快捷控制';
    btn.setAttribute('aria-label', btn.title);
    if (!open) {
      if (box.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) ex.hidden = true;
      else ex._collapseTimer = setTimeout(() => { ex.hidden = true; }, 180);
    }
  }
  // 只在用户完成一次外部点击时收起。内部按钮转发的 .click() 和拖动不算。
  function bindMiniOutsideTap(doc) {
    const mini = $('#mini');
    const capture = { capture: true, passive: true };
    let start = null;
    doc.addEventListener('pointerdown', e => {
      start = e.isPrimary && e.button === 0 && mini.classList.contains('expanded') &&
        !mini.contains(e.target) ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    }, capture);
    doc.addEventListener('pointermove', e => {
      if (start && e.pointerId === start.id && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) {
        start = null;
      }
    }, capture);
    doc.addEventListener('pointercancel', () => { start = null; }, capture);
    doc.addEventListener('click', e => {
      if (!e.isTrusted) return;
      const tap = start;
      start = null;
      if (!tap || mini.contains(e.target) || Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10) return;
      setMiniExpanded(false);
    }, capture);
  }
  window.readerBindMiniOutsideTap = bindMiniOutsideTap;
  bindMiniOutsideTap(document);
  let miniDismissed = false;
  function updateMini() {
    const enabled = $('#mini-keep-show').checked;
    const mini = $('#mini');
    if (!enabled || miniDismissed) {
      clearTimeout(mini._hideTimer); mini._hideTimer = 0;
      cancelAnimationFrame(mini._showRaf);
      mini.hidden = true;
      mini.classList.remove('mini-visible');
      setMiniExpanded(false);
      return;
    }
    const show = body.dataset.view === 'reader' && body.dataset.ttsExited !== '1' &&
      (body.classList.contains('tts-active') || listenUsed);
    if (show) {
      clearTimeout(mini._hideTimer); mini._hideTimer = 0;
      if (mini.hidden) {
        // 先撤 hidden 并强制重算样式（opacity:0 / translateY(20px) 已生效），
        // 下一帧再加 mini-visible，淡入才会真正跑过渡而不是瞬间跳出来。
        mini.removeAttribute('hidden');
        void mini.offsetWidth;
        mini._showRaf = requestAnimationFrame(() => {
          mini._showRaf = 0;
          if (!mini.hidden) mini.classList.add('mini-visible');
        });
      } else {
        mini.classList.add('mini-visible');
      }
    } else {
      if (mini._showRaf) cancelAnimationFrame(mini._showRaf);
      mini._showRaf = 0;
      mini.classList.remove('mini-visible');
      // 等淡出过渡结束再加 hidden，避免半途 display:none 造成跳变；期间用指针穿透防挡点击。
      if (!mini.hidden && !mini._hideTimer) mini._hideTimer = setTimeout(() => {
        mini._hideTimer = 0;
        if (!mini.classList.contains('mini-visible')) mini.hidden = true;
      }, 180);
    }
  }
  function refreshSettingsPane() {
    try { if (window.readerInfoBlocksImported) window.readerInfoBlocksImported(); } catch (e) { /* ignore */ }
    const n = $$('#info-blocks-list > *').filter(x => !x.classList.contains('hint')).length;
    $('#b-muted-count').textContent = n ? n + ' 条' : '';
    mirrorStatus();
  }

  const fontDlProgress = Object.create(null);
  function renderFontDlBar(fontId) {
    const bar = $('#font-dl-bar');
    if (!bar || !window.ReaderFonts) return;
    const id = fontId || ($('#set-font') && $('#set-font').value) || 'system';
    const st = window.ReaderFonts.getStatus(id);
    if (!st) { bar.hidden = true; return; }
    bar.hidden = false;
    const pct = fontDlProgress[id];
    if (st.downloading) {
      bar.innerHTML = '<span class="font-dl-info">正在下载 ' + st.label + '… ' + (Number.isFinite(pct) ? (pct + '%') : '') + '</span>' +
        '<span class="font-dl-actions"><button type="button" class="font-dl-btn" data-fa="cancel">取消</button></span>';
    } else if (st.downloaded) {
      const mb = (st.size / 1024 / 1024).toFixed(1);
      bar.innerHTML = '<span class="font-dl-info">' + st.label + ' · 已离线缓存（' + mb + ' MB）</span>' +
        '<span class="font-dl-actions">' +
          '<button type="button" class="font-dl-btn" data-fa="dl">重下</button>' +
          '<button type="button" class="font-dl-btn danger" data-fa="del">删除</button>' +
        '</span>';
    } else {
      bar.innerHTML = '<span class="font-dl-info">' + st.label + '（约 ' + st.approxMB + ' MB，下载后离线可用）</span>' +
        '<span class="font-dl-actions"><button type="button" class="font-dl-btn primary" data-fa="dl">下载字体</button></span>';
    }
    const btnDl = bar.querySelector('[data-fa="dl"]');
    if (btnDl) btnDl.onclick = e => {
      if (e && e.stopPropagation) e.stopPropagation();
      fontDlProgress[id] = 0;
      renderFontDlBar(id);
      window.ReaderFonts.download(id, p => {
        fontDlProgress[id] = p && Number.isFinite(p.percent) ? p.percent : 0;
        renderFontDlBar(id);
      }).then(rec => {
        delete fontDlProgress[id];
        bToast(st.label + ' 已下载并生效（' + (rec.size / 1024 / 1024).toFixed(1) + ' MB）');
        renderFontDlBar(id);
      }).catch(err => {
        delete fontDlProgress[id];
        const msg = err && err.message ? err.message : String(err);
        bToast(msg === '已取消下载' ? '已取消字体下载' : ('字体下载失败：' + msg));
        renderFontDlBar(id);
      });
    };
    const btnCancel = bar.querySelector('[data-fa="cancel"]');
    if (btnCancel) btnCancel.onclick = e => {
      if (e && e.stopPropagation) e.stopPropagation();
      window.ReaderFonts.cancel(id);
    };
    const btnDel = bar.querySelector('[data-fa="del"]');
    if (btnDel) btnDel.onclick = async e => {
      if (e && e.stopPropagation) e.stopPropagation();
      await window.ReaderFonts.remove(id);
      bToast('已删除 ' + st.label + ' 离线缓存');
      renderFontDlBar(id);
    };
  }

  // ---- 离线语音与服务管理：全屏独立页 ----
  let hubPollTimer = null;
  function hubApiBase() {
    if (window.Prebuilt && Prebuilt.apiBase) return Prebuilt.apiBase();
    const s = window.Settings && Settings.get ? Settings.get() : {};
    return String(s.localAiUrl || 'http://127.0.0.1:8766').replace(/\/+$/, '');
  }
  function hubEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  }
  function hubAttr(s) { return hubEsc(s).replace(/"/g, '&quot;'); }
  function hubFmtDur(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    if (sec < 60) return sec + ' 秒';
    const m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return m + ' 分' + (s ? (' ' + s + ' 秒') : '');
    const h = Math.floor(m / 60), rm = m % 60;
    return h + ' 小时' + (rm ? (' ' + rm + ' 分') : '');
  }
  function hubStatusHtml(up, detail) {
    return '<span class="hub-dot ' + (up ? 'up' : '') + '"></span><span class="hub-pill ' + (up ? 'up' : '') + '">' +
      (up ? '运行中' : '未运行') + '</span>' + (detail ? (' <span style="color:var(--muted)">' + detail + '</span>') : '');
  }
  function hubRenderServices(e) {
    e = e || {};
    const ttsEl = $('#hub-s-tts'), gptEl = $('#hub-s-gpt'), engEl = $('#hub-s-engine');
    if (ttsEl) ttsEl.innerHTML = hubStatusHtml(!!e.ok, e.ok ? hubApiBase() : ('未连接（' + hubApiBase() + '）'));
    const ports = e.gptPortsReady || {};
    const voicePorts = e.gptVoicePorts || {};
    const names = e.gptVoiceNames || {};
    const alive = Object.keys(ports).filter(p => !!ports[p]);
    const labels = alive.map(p => {
      let label = '';
      Object.keys(voicePorts).forEach(v => { if (String(voicePorts[v]) === p) label = names[v] || v; });
      return p + (label ? ('(' + label + ')') : '');
    });
    if (gptEl) gptEl.innerHTML = hubStatusHtml(alive.length > 0, alive.length ? labels.join('、') : '未加载（按需启动）');
    if (engEl) {
      const lv = e.gptLoadingVoices || [];
      if (lv.length) engEl.innerHTML = '<span class="hub-warn">音色加载中…（' + lv.map(v => hubEsc(v.name)).join('、') + '）</span>';
      else if (e.gptLoadingEngine || e.gptLoading) engEl.innerHTML = '<span class="hub-warn">引擎加载中…</span>';
      else if (alive.length > 0 || e.gptReady || e.gptV4Ready) engEl.textContent = alive.length > 0 ? ('就绪（已加载 ' + alive.length + ' 个音色）') : '就绪';
      else engEl.textContent = e.ok ? '空闲（按需加载）' : '—';
    }
  }
  function hubRenderLive(l) {
    const stEl = $('#hub-live-state'), metaEl = $('#hub-live-meta'), totEl = $('#hub-live-total'),
          cntEl = $('#hub-live-count'), qEl = $('#hub-live-queue');
    if (!stEl || !qEl) return;
    if (!l || !l.ok) {
      stEl.innerHTML = '<span class="hub-pill">语音服务未运行</span>';
      if (metaEl) metaEl.textContent = '—';
      if (totEl) totEl.textContent = '—';
      if (cntEl) cntEl.textContent = '—';
      qEl.innerHTML = '<div class="hub-empty">暂无朗读队列</div>';
      return;
    }
    if (l.state === 'synthesizing') {
      stEl.innerHTML = '<span class="hub-pill up">● 正在实时合成</span>';
      if (metaEl) metaEl.textContent = (l.voice || '—') + (l.startedAt ? (' · 已用 ' + Math.max(0, Math.round(Date.now() / 1000 - l.startedAt)) + ' 秒') : '');
    } else {
      const ago = l.doneSince ? Math.round(Date.now() / 1000 - l.doneSince) : -1;
      const tail = ago >= 0 ? ('（' + (ago < 60 ? (ago + ' 秒前') : (Math.round(ago / 60) + ' 分钟前')) + '）') : '';
      stEl.innerHTML = l.error ? '<span class="hub-pill" style="color:var(--danger)">上次合成失败</span>' : ('<span class="hub-pill">空闲</span> ' + tail);
      if (metaEl) metaEl.textContent = l.voice ? (l.voice + (l.lastDuration ? (' · 用时 ' + l.lastDuration + 's') : '')) : '—';
    }
    if (totEl) totEl.textContent = (l.totalCount || 0) + ' 句';
    const q = (l.queue || []).filter(Boolean);
    if (cntEl) cntEl.textContent = q.length ? (q.length + ' 句') : '空';
    if (!q.length) { qEl.innerHTML = '<div class="hub-empty">暂无朗读队列</div>'; return; }
    qEl.innerHTML = q.map((text, i) => {
      const tag = i === 0 ? (l.state === 'synthesizing' ? '正在合成' : '队首') : ('接下来 ' + i);
      return '<div class="hub-qitem ' + (i === 0 ? 'cur' : '') + '"><span class="hub-qtag">' + hubEsc(tag) + '</span><span class="hub-qtext" title="' + hubAttr(text) + '">' + hubEsc(text) + '</span></div>';
    }).join('');
  }
  const HUB_STATE_LABEL = { running: '正在合成', queued: '排队中', cancelling: '取消中', cancelled: '已取消', done: '已完成', failed: '失败', error: '错误' };
  function hubRenderJobs(list, unreachable) {
    const box = $('#hub-jobs');
    const clearBtn = $('#hub-clear-jobs');
    if (!box) return;
    if (unreachable) {
      if (clearBtn) clearBtn.disabled = true;
      box.innerHTML = '<div class="hub-empty">语音服务未连接，无法查询预合成任务</div>';
      return;
    }
    if (!list || !list.length) {
      if (clearBtn) clearBtn.disabled = true;
      box.innerHTML = '<div class="hub-empty">当前没有预合成任务</div>';
      return;
    }
    if (clearBtn) clearBtn.disabled = !list.some(j => j.state !== 'running' && j.state !== 'cancelling');
    const sorted = list.slice().sort((a, b) => {
      const ar = (a.state === 'running' || a.state === 'cancelling') ? 0 : 1;
      const br = (b.state === 'running' || b.state === 'cancelling') ? 0 : 1;
      if (ar !== br) return ar - br;
      return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0);
    });
    const nowSec = Date.now() / 1000;
    box.innerHTML = sorted.map(j => {
      const pct = j.total > 0 ? Math.min(100, Math.round(j.done * 100 / j.total)) : 0;
      const st = HUB_STATE_LABEL[j.state] || j.state || '—';
      const isRunning = j.state === 'running' || j.state === 'cancelling';
      const canCancel = j.state === 'running' || j.state === 'queued';
      const meta = [];
      if (j.total) meta.push(j.done + ' / ' + j.total + ' 句（' + pct + '%）');
      if (j.reused > 0) meta.push('复用 ' + j.reused + ' 句');
      if (j.workers > 1 && isRunning) meta.push(j.workers + ' 路并行');
      const newlyDone = Math.max(0, (Number(j.done) || 0) - (Number(j.reused) || 0));
      const elapsed = j.startedAt ? Math.max(0, (isRunning ? nowSec : (j.finishedAt || nowSec)) - j.startedAt) : 0;
      if (isRunning && elapsed >= 5 && newlyDone >= 2) {
        const spm = newlyDone / (elapsed / 60);
        meta.push('约 ' + spm.toFixed(1) + ' 句/分');
        const remain = Math.max(0, (Number(j.total) || 0) - (Number(j.done) || 0));
        if (remain > 0 && spm > 0) meta.push('预计剩余 ' + hubFmtDur(remain / spm * 60));
      } else if (!isRunning && elapsed >= 1) {
        meta.push('耗时 ' + hubFmtDur(elapsed));
      }
      if (j.errors) meta.push('<span class="hub-warn">' + j.errors + ' 处错误</span>');
      if (j.loadingVoice) meta.push('<span class="hub-warn">音色加载中…（' + hubEsc(j.loadingVoice) + '）</span>');
      else if (j.engineLoading && isRunning) meta.push('<span class="hub-warn">加载语音引擎中…</span>');
      meta.push('音色 ' + hubEsc(j.voiceName || j.voice || '—'));

      let qHtml = '';
      if (isRunning) {
        let acts = Array.isArray(j.activeItems) ? j.activeItems : [];
        if (!acts.length && j.currentText) acts = [{ text: j.currentText, chapterTitle: '' }];
        const qPrev = Array.isArray(j.queuePreview) ? j.queuePreview : [];
        const qLen = Number(j.queueLen) || qPrev.length;
        if (acts.length || qPrev.length) {
          let rows = '';
          acts.forEach(it => {
            const chTag = it.chapterTitle ? ('<span class="hub-qch">[' + hubEsc(it.chapterTitle) + ']</span>') : '';
            rows += '<div class="hub-qitem cur"><span class="hub-qtag">正在合成</span><span class="hub-qtext" title="' + hubAttr(it.text || '') + '">' + chTag + hubEsc(it.text || '') + '</span></div>';
          });
          qPrev.forEach((it, idx) => {
            const chTag = it.chapterTitle ? ('<span class="hub-qch">[' + hubEsc(it.chapterTitle) + ']</span>') : '';
            rows += '<div class="hub-qitem"><span class="hub-qtag">接下来 ' + (idx + 1) + '</span><span class="hub-qtext" title="' + hubAttr(it.text || '') + '">' + chTag + hubEsc(it.text || '') + '</span></div>';
          });
          const more = Math.max(0, qLen - qPrev.length);
          qHtml = '<div class="hub-qbox">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--muted);margin-bottom:4px"><span>合成队列</span><span class="hub-pill">' + (qLen ? ('待合成 ' + qLen + ' 句') : '收尾中') + '</span></div>' +
            rows + (more > 0 ? ('<div class="hub-qmore">… 还有 ' + more + ' 句排队中</div>') : '') +
          '</div>';
        }
      }
      const errHtml = j.lastError ? ('<div class="hub-job-err">最近错误：' + hubEsc(j.lastError) + '</div>') : '';
      return '<div class="hub-job">' +
        '<div class="hub-job-head">' +
          '<span class="hub-job-title" title="' + hubAttr(j.bookName || '') + '">' + hubEsc(j.bookName || j.bookId || '未命名') + '</span>' +
          '<span class="hub-pill ' + (isRunning ? 'up' : '') + '">' + hubEsc(st) + '</span>' +
          (canCancel ? ('<button type="button" class="btn btn-soft sm danger" data-hub-cancel="1" data-book="' + hubAttr(j.bookId) + '" data-voice="' + hubAttr(j.voice) + '">取消</button>') : '') +
        '</div>' +
        '<div class="hub-job-prog"><i style="width:' + pct + '%"></i></div>' +
        '<div class="hub-job-meta">' + meta.map(m => '<span>' + m + '</span>').join('') + '</div>' +
        errHtml + qHtml +
      '</div>';
    }).join('');
    box.querySelectorAll('[data-hub-cancel]').forEach(btn => {
      btn.onclick = () => {
        btn.disabled = true; btn.textContent = '取消中…';
        fetch(hubApiBase() + '/prebuilt/cancel', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bookId: btn.dataset.book, voice: btn.dataset.voice })
        }).then(() => refreshOfflineHubService()).catch(() => { btn.disabled = false; btn.textContent = '取消'; });
      };
    });
  }
  function hubFetchJson(url, timeoutMs) {
    const ms = timeoutMs || 5000;
    if (typeof AbortController === 'function') {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms);
      return fetch(url, { cache: 'no-store', signal: ctrl.signal })
        .then(r => { clearTimeout(timer); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .catch(err => { clearTimeout(timer); throw err; });
    }
    return fetch(url, { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }
  function refreshOfflineHubService() {
    const hub = $('#offline-hub');
    if (!hub || hub.hidden) return;
    const base = hubApiBase();
    hubFetchJson(base + '/health', 5000).then(hubRenderServices).catch(() => hubRenderServices(null));
    hubFetchJson(base + '/live/status', 5000).then(hubRenderLive).catch(() => hubRenderLive(null));
    hubFetchJson(base + '/prebuilt/jobs', 5000).then(d => hubRenderJobs((d && d.jobs) || [], false)).catch(() => hubRenderJobs([], true));
    hubFetchJson(base + '/gpt/policy', 5000).then(d => {
      const chk = $('#hub-auto-release');
      if (chk && d && typeof d.autoRelease === 'boolean') chk.checked = d.autoRelease;
    }).catch(() => {});
    const upd = $('#hub-updated');
    if (upd) upd.textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }
  // ---- 离线语音与服务管理：电脑端独立窗口 / 手机端页内全屏 ----
  let hubChannel = null;
  let hubPopupAliveUntil = 0;
  let hubPushTimer = null;
  let hubActionUntil = 0;
  let hubConfirmSeq = 0;
  const hubPendingConfirms = new Map();
  let hubPopupWin = null;
  let lastHubStateJson = '';

  function isHubPopupAlive() {
    if (hubPopupWin && hubPopupWin.closed) {
      hubPopupWin = null;
      hubPopupAliveUntil = 0;
      return false;
    }
    return Date.now() < hubPopupAliveUntil;
  }
  function touchHubPopup(ms) {
    hubPopupAliveUntil = Date.now() + (ms || 12000);
  }

  function isDesktopPopupEnv() {
    if (window.AndroidTTS) return false;
    if (window.chrome && window.chrome.webview) return true;
    if (window.__READER_PLATFORM__ === 'win') return true;
    return !isPhone();
  }
  function buildOfflineHubState() {
    const pickItems = $$('#chapter-pick-list .chapter-pick-item').map(item => ({
      idx: Number(item.getAttribute('data-ch')),
      name: (item.querySelector('.ch-name') && item.querySelector('.ch-name').textContent) || '',
      detail: (item.querySelector('.pb-detail') && item.querySelector('.pb-detail').textContent) || '',
      voices: (item.querySelector('.pb-voices') && item.querySelector('.pb-voices').textContent) || '',
      picked: item.classList.contains('picked'),
      isCurrent: item.classList.contains('is-current'),
      pbDone: item.classList.contains('pb-done'),
      pbDoing: item.classList.contains('pb-doing'),
      pbPart: item.classList.contains('pb-part'),
      hasRemote: item.classList.contains('has-remote'),
      hasLocal: item.classList.contains('has-local'),
    }));
    const btnInfo = sel => {
      const el = $(sel);
      return el ? { disabled: !!el.disabled, text: el.textContent || '' } : null;
    };
    const sizeEl = $('#b-pb-size');
    const progBar = $('#prebuilt-progress-bar');
    return {
      theme: body.dataset.theme || 'dark',
      apiBase: hubApiBase(),
      hasBook: !!currentBookId(),
      bookTitle: ($('#book-title') && $('#book-title').textContent) || '',
      sizeSummaryText: (sizeEl && !sizeEl.hidden && sizeEl.textContent) || '',
      pickSummary: ($('#chapter-pick-summary') && $('#chapter-pick-summary').textContent) || '',
      chapters: pickItems,
      workers: ($('#prebuilt-workers') && $('#prebuilt-workers').value) || '4',
      buttons: {
        deleteChapter: btnInfo('#btn-delete-chapter-audio'),
        start: btnInfo('#btn-prebuilt-start'),
        overwrite: btnInfo('#btn-prebuilt-overwrite'),
        cancel: btnInfo('#btn-prebuilt-cancel'),
        refresh: btnInfo('#btn-prebuilt-refresh'),
        deleteDesktop: btnInfo('#btn-prebuilt-delete-desktop'),
      },
      deleteResultText: ($('#chapter-delete-result') && $('#chapter-delete-result').textContent) || '',
      storageText: ($('#prebuilt-storage') && $('#prebuilt-storage').textContent) || '',
      statusText: ($('#prebuilt-status') && $('#prebuilt-status').textContent) || '',
      progressWidth: (progBar && progBar.style && progBar.style.width) || '0%',
    };
  }
  function pushOfflineHubState(force) {
    if (!hubChannel || !isHubPopupAlive()) return;
    try {
      const state = buildOfflineHubState();
      const sig = JSON.stringify(state);
      if (!force && sig === lastHubStateJson) return;
      lastHubStateJson = sig;
      hubChannel.postMessage({ type: 'hub-state', state });
    } catch (_) { /* ignore */ }
  }
  function scheduleHubPush(delayMs) {
    if (!hubChannel || !isHubPopupAlive()) return;
    clearTimeout(hubPushTimer);
    hubPushTimer = setTimeout(() => pushOfflineHubState(false), typeof delayMs === 'number' ? delayMs : 250);
  }
  function wrapHubConfirm() {
    const orig = window.readerConfirm;
    if (typeof orig !== 'function' || orig.__hubWrapped) return;
    const wrapped = function (message, heading, action, titles) {
      if (hubChannel && isHubPopupAlive() && Date.now() < hubActionUntil) {
        const id = ++hubConfirmSeq;
        return new Promise(resolve => {
          const timer = setTimeout(() => {
            if (hubPendingConfirms.delete(id)) resolve(false);
          }, 60000);
          hubPendingConfirms.set(id, ok => { clearTimeout(timer); resolve(!!ok); });
          try {
            hubChannel.postMessage({
              type: 'hub-confirm-req',
              id,
              message: String(message || ''),
              heading: String(heading || '确认操作'),
              action: String(action || '确认'),
              titles: Array.isArray(titles) ? titles : [],
            });
          } catch (_) {
            clearTimeout(timer);
            hubPendingConfirms.delete(id);
            resolve(orig.call(this, message, heading, action, titles));
          }
        });
      }
      return orig.call(this, message, heading, action, titles);
    };
    wrapped.__hubWrapped = true;
    window.readerConfirm = wrapped;
  }
  function initOfflineHubChannel() {
    wrapHubConfirm();
    if (hubChannel || typeof BroadcastChannel !== 'function') return;
    try { hubChannel = new BroadcastChannel('localreader-offline-hub'); } catch (_) { return; }
    hubChannel.onmessage = ev => {
      const d = ev && ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'hub-hello') {
        touchHubPopup(12000);
        const pd = $('#prebuilt-details');
        if (pd) pd.open = true;
        pushOfflineHubState(true);
        try { press($('#btn-prebuilt-refresh')); } catch (_) { /* ignore */ }
        return;
      }
      if (d.type === 'hub-ping') {
        touchHubPopup(12000);
        return;
      }
      if (d.type === 'hub-bye') {
        hubPopupAliveUntil = 0;
        lastHubStateJson = '';
        clearTimeout(hubPushTimer);
        return;
      }
      if (d.type === 'hub-confirm-res') {
        const fn = hubPendingConfirms.get(d.id);
        if (fn) { hubPendingConfirms.delete(d.id); fn(!!d.ok); }
        return;
      }
      if (d.type === 'hub-action') {
        touchHubPopup(12000);
        hubActionUntil = Date.now() + 2500;
        const a = d.action;
        if (a === 'toggle-chapter') {
          const item = $('#chapter-pick-list .chapter-pick-item[data-ch="' + Number(d.idx) + '"]');
          if (item) item.click();
        } else if (a === 'chapter-locate') {
          const cur = $('#chapter-pick-list .chapter-pick-item.is-current');
          if (cur) {
            try { hubChannel.postMessage({ type: 'hub-locate', idx: Number(cur.getAttribute('data-ch')) }); } catch (_) { /* ignore */ }
          } else {
            try { hubChannel.postMessage({ type: 'hub-toast', message: '未找到当前章节' }); } catch (_) { /* ignore */ }
          }
        } else if (a === 'chapter-all') press($('#btn-chapter-all'));
        else if (a === 'chapter-fromcur') press($('#btn-chapter-fromcur'));
        else if (a === 'chapter-none') press($('#btn-chapter-none'));
        else if (a === 'set-workers') setValue($('#prebuilt-workers'), String(d.value || '4'), 'change');
        else if (a === 'prebuilt-start') press($('#btn-prebuilt-start'));
        else if (a === 'prebuilt-overwrite') press($('#btn-prebuilt-overwrite'));
        else if (a === 'prebuilt-cancel') press($('#btn-prebuilt-cancel'));
        else if (a === 'prebuilt-refresh') press($('#btn-prebuilt-refresh'));
        else if (a === 'delete-chapter-audio') press($('#btn-delete-chapter-audio'));
        else if (a === 'delete-book-audio') press($('#btn-prebuilt-delete-desktop'));
        scheduleHubPush(40);
      }
    };
    const obsOpts = { childList: true, subtree: true, attributes: true, characterData: true };
    const slotPb = $('#slot-prebuilt');
    if (slotPb) new MutationObserver(scheduleHubPush).observe(slotPb, obsOpts);
    const sizeEl = $('#b-pb-size');
    if (sizeEl) new MutationObserver(scheduleHubPush).observe(sizeEl, obsOpts);
    const titleEl = $('#book-title');
    if (titleEl) new MutationObserver(scheduleHubPush).observe(titleEl, obsOpts);
    new MutationObserver(scheduleHubPush).observe(body, { attributes: true, attributeFilter: ['data-theme'] });
    const toastEl = $('#toast');
    if (toastEl) {
      let lastToast = '';
      new MutationObserver(() => {
        if (!isHubPopupAlive() || !toastEl.classList.contains('show')) return;
        const msg = (toastEl.textContent || '').trim();
        if (!msg || msg === lastToast) return;
        lastToast = msg;
        if (Date.now() < hubActionUntil + 12000) {
          try { hubChannel.postMessage({ type: 'hub-toast', message: msg }); } catch (_) { /* ignore */ }
        }
        setTimeout(() => { if (lastToast === msg) lastToast = ''; }, 1500);
      }).observe(toastEl, { attributes: true, attributeFilter: ['class'], childList: true, characterData: true, subtree: true });
    }
  }
  function openOfflineHubPopup() {
    const pd = $('#prebuilt-details');
    if (pd) pd.open = true;
    touchHubPopup(12000);
    lastHubStateJson = '';
    try { press($('#btn-prebuilt-refresh')); } catch (_) { /* ignore */ }
    if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
      try {
        window.chrome.webview.postMessage({ type: 'open-manager' });
        setTimeout(() => pushOfflineHubState(true), 250);
        setTimeout(() => pushOfflineHubState(false), 900);
        return true;
      } catch (_) { /* fallback below */ }
    }
    try {
      if (hubPopupWin && !hubPopupWin.closed) {
        hubPopupWin.focus();
        pushOfflineHubState(true);
        return true;
      }
      const sw = (window.screen && window.screen.availWidth) || 1280;
      const sh = (window.screen && window.screen.availHeight) || 840;
      const w = Math.min(1160, Math.max(880, sw - 120));
      const h = Math.min(820, Math.max(660, sh - 100));
      const left = Math.max(20, Math.round((sw - w) / 2));
      const top = Math.max(20, Math.round((sh - h) / 2));
      const win = window.open('manager.html', 'localreader-offline-hub',
        'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top + ',resizable=yes,scrollbars=yes');
      if (win) {
        hubPopupWin = win;
        try { win.focus(); } catch (_) { /* ignore */ }
        setTimeout(() => pushOfflineHubState(true), 300);
        return true;
      }
    } catch (_) { /* fallback to in-page hub */ }
    return false;
  }

  function openOfflineHub(tab) {
    if (isDesktopPopupEnv() && openOfflineHubPopup()) {
      closePane(true);
      return;
    }
    const hub = $('#offline-hub');
    if (!hub) return;
    hub.dataset.tab = tab || 'audio';
    $$('#hub-tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === hub.dataset.tab));
    const titleEl = $('#book-title');
    const nameEl = $('#hub-book-name');
    if (nameEl) nameEl.textContent = titleEl ? (titleEl.textContent || '') : '';
    const pd = $('#prebuilt-details');
    if (pd) pd.open = true;
    hub.hidden = false;
    try { press($('#btn-prebuilt-refresh')); } catch (_) { /* ignore */ }
    refreshOfflineHubService();
    if (hubPollTimer) clearInterval(hubPollTimer);
    hubPollTimer = setInterval(refreshOfflineHubService, 2000);
  }
  function closeOfflineHub() {
    const hub = $('#offline-hub');
    if (hub) hub.hidden = true;
    if (hubPollTimer) { clearInterval(hubPollTimer); hubPollTimer = null; }
  }

  // B controls <- original settings (call whenever settings may have changed)
  function syncControls() {
    const v = sel => { const el = $(sel); return el ? el.value : ''; };
    const c = sel => { const el = $(sel); return !!(el && el.checked); };
    const theme = v('#set-theme') || body.dataset.theme || 'dark';
    $$('#themes button').forEach(b => b.classList.toggle('active', b.dataset.t === theme));
    const font = v('#set-font') || 'system';
    $$('#font-seg button').forEach(b => b.classList.toggle('active', b.dataset.v === font));
    if (typeof renderFontDlBar === 'function') renderFontDlBar(font);
    const mode = v('#set-mode') || 'page';
    $$('[data-bind="mode"] button').forEach(b => b.classList.toggle('active', b.dataset.v === mode));
    $('#fs-o').textContent = v('#set-size') || '18';
    // 自动行距开关外观跟随真实设置（cheap path 只同步可见，不改值）。
    const autoBtn = $('#auto-line-btn');
    if (autoBtn) autoBtn.classList.toggle('active', c('#set-auto-line'));
    const lfAutoBtn = $('#lf-auto-line-btn');
    if (lfAutoBtn) lfAutoBtn.classList.toggle('active', c('#set-auto-line'));
    [['#ln', '#ln-o', '#set-line'], ['#pg', '#pg-o', '#set-para'], ['#mg', '#mg-o', '#set-margin']].forEach(([r, o, src]) => {
      const val = v(src);
      if (val === '') return;
      const el = $(r);
      if (document.activeElement !== el) el.value = val;
      $(o).textContent = r === '#ln' && c('#set-auto-line') ? Number(val).toFixed(2) + '×' : val;
      el.style.setProperty('--fill', ((el.value - el.min) / (el.max - el.min) * 100) + '%');
    });
    $('#only-ch').checked = c('#set-only-chapter');
    $('#b-simplified').checked = c('#set-simplified');
    const ps = $('#b-preserve-style');
    if (ps && window.Settings) ps.checked = !!Settings.get().preserveBookStyle;
    $('#b-encoding').value = v('#set-txt-encoding');
    $('#b-auto-sync').checked = c('#set-auto-sync');
    $('#b-auto-dl').checked = c('#set-auto-download');
    $('#b-vram').checked = c('#set-auto-release-vram');
    $('#b-keep-awake').checked = c('#set-keep-awake');
    const pd = $('#prebuilt-details');
    const fold = $('#offline-fold');
    if (pd && fold && fold.open !== pd.open) fold.open = pd.open;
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
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    // 书已在后台打开、界面却停在书架（点书处于「先预览」模式，或启动默认停在书架）时，
    // 方向键先切回阅读视图再翻页，避免「看得到封面、按左右完全没反应」。
    if (body.dataset.view !== 'reader') {
      if (currentBookId() && $('#btn-next-page') && !$('#btn-next-page').disabled) {
        setView('reader');
      } else return;
    }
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
    $$('.rail-btn[data-pane]').forEach(b => b.addEventListener('click', () => openPane(b.dataset.pane)));
    // 手机阅读页底栏按钮用来打开/关闭菜单时，始终保留上下标签栏，不因关闭菜单连带收起上下栏
    $$('.phone-tools [data-pane]').forEach(b => b.addEventListener('click', () => {
      openPane(b.dataset.pane);
      if (isPhone() && body.dataset.view === 'reader') body.classList.add('chrome-on');
    }));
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
    on('#r-copy', 'click', () => { if (window.readerCopyChapter) window.readerCopyChapter(); });
    on('#r-copy', 'contextmenu', e => { e.preventDefault(); if (window.readerToggleCopyFloat) window.readerToggleCopyFloat(true); });
    on('#r-mobile-play', 'click', () => press($('#btn-mobile-play')));
    on('#r-mobile-speed', 'click', () => openPane('listen'));
    on('#search-x', 'click', () => { $('#searchbox').hidden = true; });
    on('#slot-search-results', 'click', e => { if (e.target.closest('.search-item')) setTimeout(() => { $('#searchbox').hidden = true; }, 0); });
    on('#r-look', 'click', e => { openPop('#pop-look', e.currentTarget); syncControls(); });
    on('#p-look', 'click', e => {
      openPop('#pop-look', e.currentTarget);
      syncControls();
      if (isPhone() && body.dataset.view === 'reader') body.classList.add('chrome-on');
    });
    on('#open-look-2', 'click', e => {
      const anchor = body.dataset.view === 'reader' && !isPhone() ? $('#r-look') : e.currentTarget;
      if (isPhone()) closePane();
      openPop('#pop-look', anchor); syncControls();
    });
    on('#r-listen', 'click', () => openPane('listen'));
    on('#r-more', 'click', e => openPop('#pop-more', e.currentTarget));
    $$('.bell-btn').forEach(b => b.addEventListener('click', e => {
      // 铃铛是消息框的触发按钮：点它时先收掉搜索框/复制框等其他浮窗，避免旧框留着关不掉；
      // 不要调整个 dismiss（它会连刚要打开的消息框一起关掉，破坏铃铛的开关语义）。
      const sb = $('#searchbox'); if (sb && !sb.hidden) sb.hidden = true;
      if (window.readerToggleCopyFloat) window.readerToggleCopyFloat(false);
      openBell(e.currentTarget);
    }));

    // more menu
    const menu = (sel, fn) => on(sel, 'click', () => { closePops(); fn(); });
    menu('#m-jump-read', () => press($('#menu-jump-read')));
    menu('#m-search', openSearch);
    menu('#m-bm', () => press($('#btn-add-bookmark')));
    menu('#m-copy', () => { if (window.readerToggleCopyFloat) window.readerToggleCopyFloat(true); });
    menu('#m-fit', () => press($('#btn-fit-window')));

    // book card menu
    $$('#pop-card button[data-a]').forEach(b => b.addEventListener('click', () => {
      const a = b.dataset.a, id = cardBookId;
      closePops();
      const item = legacyItemById(id);
      if (!item) return;
      if (a === 'open') openBookAndRead(id);
      if (a === 'folder') openFolderModal(id);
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
          const filename = ((bk && bk.name) || '封面').replace(/[\\/:*?"<>|]/g, '_') + '_封面.jpg';
          if (window.ReaderCover?.saveJpeg) {
            const jpeg = url.startsWith('data:image/jpeg;base64,') ? url : await imageSrcToDataUrl(url, false);
            if (!jpeg) { bToast('封面图片无法读取'); return; }
            try { window.ReaderCover.saveJpeg(filename, jpeg.split(',')[1]); }
            catch { bToast('无法打开封面保存窗口'); }
            return;
          }
          const aEl = document.createElement('a');
          aEl.href = url;
          aEl.download = filename;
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

    // 书架文件夹与低调阅读统计事件绑定
    on('#folder-new-btn', 'click', createFolderFromModal);
    on('#folder-new-input', 'keydown', e => { if (e.key === 'Enter') createFolderFromModal(); });
    on('#folder-dlg-close', 'click', () => { $('#folder-dlg').hidden = true; });
    on('#folder-dlg', 'click', e => { if (e.target && e.target.id === 'folder-dlg') e.target.hidden = true; });
    window.readerFoldersChanged = () => {
      lastRenderedLibSig = '';
      mirrorLibrary();
    };
    on('#open-stats', 'click', openStatsModal);
    on('#stats-dlg-close', 'click', () => { $('#stats-dlg').hidden = true; });
    on('#stats-dlg', 'click', e => { if (e.target && e.target.id === 'stats-dlg') e.target.hidden = true; });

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
      listenUsed = false;
      body.classList.remove('tts-active');
      closePane(true);
      setView('reader');
      if (body.dataset.mobileView === 'reader') press($('#bottom-nav button[data-panel="reader"]'));
      else if (window.readerExitReadMode) window.readerExitReadMode();  // 电脑端无底栏：走同一套退出逻辑
      updateMini();
    });
    on('#mini-toggle', 'click', () => setMiniExpanded(!$('#mini').classList.contains('expanded')));
    on('#mini-close', 'click', () => { miniDismissed = true; updateMini(); });
    on('#mini-prev', 'click', () => press($('#tts-prev')));
    on('#mini-next', 'click', () => press($('#tts-next')));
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
    // 倍率偏好随面板一起绑定，避免冷启动等待书库时第一次选择丢失。
    const boost = $('#mini-boost');
    const boostFactor = $('#mini-boost-factor');
    const isDesktopBoostOff = () => !window.AndroidTTS &&
      (window.__READER_PLATFORM__ === 'win' || !!(window.chrome && window.chrome.webview) || !isPhone());
    const syncBoostVisibility = () => {
      const hide = isDesktopBoostOff();
      if (boost) boost.hidden = hide;
      if (boostFactor) boostFactor.hidden = hide;
    };
    syncBoostVisibility();
    window.addEventListener('resize', syncBoostVisibility);
    const displayFactor = value => {
      const choice = Array.from(boostFactor.querySelectorAll('input')).find(el => el.value === value)
        || boostFactor.querySelector('input[value="1.5"]');
      choice.checked = true;
      boost.querySelector('span').textContent = '按住 ×' + choice.value;
      boost.dataset.holdLabel = '按住临时加速至当前倍速的 ' + choice.value + ' 倍，松开恢复，上滑至屏幕中部锁定';
      boost.setAttribute('aria-label', boost.dataset.holdLabel);
    };
    try { displayFactor(localStorage.getItem('reader.miniBoostFactor')); }
    catch { displayFactor(null); }
    boostFactor.addEventListener('change', e => {
      displayFactor(e.target.value);
      try { localStorage.setItem('reader.miniBoostFactor', e.target.value); } catch { /* 仅本次有效 */ }
    });
    const keepMiniEl = $('#mini-keep-show');
    if (keepMiniEl) {
      try {
        const saved = localStorage.getItem('reader.miniKeepShow');
        if (saved !== null) keepMiniEl.checked = saved !== '0';
      } catch (e) { /* ignore */ }
      updateMini();
      keepMiniEl.addEventListener('change', () => {
        miniDismissed = false;
        try { localStorage.setItem('reader.miniKeepShow', keepMiniEl.checked ? '1' : '0'); } catch (e) { /* ignore */ }
        updateMini();
      });
    }
    on('#only-ch', 'change', e => setChecked($('#set-only-chapter'), e.target.checked));
    // 高级折叠块（含语音引擎/云引擎、音色）默认展开并记忆开合：
    // 它不像离线语音块那样被双向同步，切到别的面板再回来会被重置成收起，控件就「点不出来」。
    try {
      const adv = $('#adv-listen');
      if (adv) {
        adv.open = localStorage.getItem('reader.advListen.open') !== '0';
        on('#adv-listen', 'toggle', () => {
          try { localStorage.setItem('reader.advListen.open', adv.open ? '1' : '0'); } catch (e2) { /* ignore */ }
        });
      }
    } catch (e) { /* ignore */ }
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
    on('#b-preserve-style', 'change', e => {
      if (!window.Settings) return;
      Settings.set('preserveBookStyle', !!e.target.checked);
      if (typeof window.readerApplyBookSettings === 'function') window.readerApplyBookSettings();
      else {
        const ref = $('#set-size');
        if (ref) ref.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    on('#b-encoding', 'change', e => setValue($('#set-txt-encoding'), e.target.value, 'change'));
    on('#b-auto-sync', 'change', e => setChecked($('#set-auto-sync'), e.target.checked));
    on('#b-auto-dl', 'change', e => setChecked($('#set-auto-download'), e.target.checked));
    on('#b-vram', 'change', e => setChecked($('#set-auto-release-vram'), e.target.checked));
    on('#b-keep-awake', 'change', e => setChecked($('#set-keep-awake'), e.target.checked));
    on('#sync-now', 'click', () => press($('#btn-sync-now')));
    on('#remote-row', 'click', () => { const r = $('#slot-remote'); r.hidden = !r.hidden; if (!r.hidden) press($('#side-tabs .tab[data-panel="sync"]')); });
    on('#open-muted', 'click', e => openBell(isPhone() ? null : e.currentTarget, true));
    on('#check-update', 'click', () => press($('#btn-app-update')));
    on('#reload-page', 'click', () => window.location.reload());
    on('#restart', 'click', () => press($('#btn-restart-app')));

    // offline hub (全屏离线语音与服务管理)
    on('#open-offline-hub', 'click', () => openOfflineHub('audio'));
    on('#hub-close', 'click', closeOfflineHub);
    on('#hub-refresh', 'click', () => {
      try { press($('#btn-prebuilt-refresh')); } catch (_) { /* ignore */ }
      refreshOfflineHubService();
    });
    $$('#hub-tabs button').forEach(b => b.addEventListener('click', () => {
      const hub = $('#offline-hub');
      if (!hub) return;
      const tab = b.dataset.tab || 'audio';
      hub.dataset.tab = tab;
      $$('#hub-tabs button').forEach(x => x.classList.toggle('active', x === b));
      const grid = hub.querySelector('.hub-grid');
      if (grid) grid.scrollTop = 0;
      if (tab === 'service') refreshOfflineHubService();
    }));
    on('#hub-clear-jobs', 'click', () => {
      const btn = $('#hub-clear-jobs');
      if (btn) btn.disabled = true;
      fetch(hubApiBase() + '/prebuilt/jobs/clear', { method: 'POST' })
        .then(() => refreshOfflineHubService())
        .catch(() => { if (btn) btn.disabled = false; });
    });
    on('#hub-free-vram', 'click', () => {
      const btn = $('#hub-free-vram');
      if (!btn || btn.disabled) return;
      const old = btn.textContent;
      btn.disabled = true; btn.textContent = '释放中…';
      fetch(hubApiBase() + '/gpt/release', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true })
      }).then(r => r.json()).then(d => {
        const n = (d && d.stopped && d.stopped.length) || 0;
        btn.textContent = n ? ('已释放 ' + n + ' 个进程') : '无需释放';
        refreshOfflineHubService();
        setTimeout(() => { btn.disabled = false; btn.textContent = old; }, 2200);
      }).catch(() => {
        btn.textContent = '释放失败';
        setTimeout(() => { btn.disabled = false; btn.textContent = old; }, 2200);
      });
    });
    const hubAuto = $('#hub-auto-release');
    if (hubAuto) hubAuto.addEventListener('change', () => {
      const onVal = !!hubAuto.checked;
      const hint = $('#hub-policy-hint');
      fetch(hubApiBase() + '/gpt/policy', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoRelease: onVal })
      }).then(() => {
        if (hint) { hint.textContent = onVal ? '已开启' : '已关闭'; setTimeout(() => { hint.textContent = ''; }, 2000); }
      }).catch(() => { if (hint) hint.textContent = '保存失败'; });
    });

    // look popover
    if (window.ReaderFonts && window.ReaderFonts.onChange) {
      window.ReaderFonts.onChange(() => renderFontDlBar());
    }
    $$('#themes button').forEach(b => b.addEventListener('click', () => { setValue($('#set-theme'), b.dataset.t, 'change'); syncControls(); }));
    $$('#font-seg button').forEach(b => b.addEventListener('click', () => {
      setValue($('#set-font'), b.dataset.v, 'change');
      syncControls();
      if (window.ReaderFonts && window.ReaderFonts.getStatus(b.dataset.v) &&
          !window.ReaderFonts.isDownloaded(b.dataset.v) && !window.ReaderFonts.isDownloading(b.dataset.v) &&
          (window.AndroidTTS || isPhone())) {
        bToast('点击下方「下载字体」即可在手机离线显示' + window.ReaderFonts.getStatus(b.dataset.v).label);
      }
    }));
    // app.js re-paginates EPUB on 'change' (release), so send it after 'input', debounced for the stepper.
    let sizeCommit = null;
    const stepFont = d => {
      const el = $('#set-size');
      const next = Math.max(Number(el.min) || 14, Math.min(Number(el.max) || 60, (Number(el.value) || 18) + d));
      setValue(el, next, 'input');
      clearTimeout(sizeCommit);
      sizeCommit = setTimeout(() => emit(el, 'change'), 150);
      syncControls();
    };
    on('#fs-dn', 'click', () => stepFont(-1));
    on('#fs-up', 'click', () => stepFont(1));
    // 字号数字左右拖动：按住 #fs-o 横向拖，按每 6px 一个字号步进（和 +/- 按钮同一条 setValue 链路）。
    const fsOut = $('#fs-o');
    if (fsOut) {
      let drag = null;
      fsOut.addEventListener('pointerdown', e => {
        const el = $('#set-size');
        drag = { x: e.clientX, start: Number(el.value) || 18, pid: e.pointerId };
        try { fsOut.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        fsOut.classList.add('dragging');
        e.preventDefault();
      });
      fsOut.addEventListener('pointermove', e => {
        if (!drag) return;
        const el = $('#set-size');
        const min = Number(el.min) || 14, max = Number(el.max) || 60;
        const next = Math.max(min, Math.min(max, drag.start + Math.round((e.clientX - drag.x) / 6)));
        if (Number(el.value) !== next) {
          setValue(el, next, 'input');
          clearTimeout(sizeCommit);
          sizeCommit = setTimeout(() => emit(el, 'change'), 450);
          syncControls();
        }
      });
      const endFsDrag = () => {
        if (!drag) return;
        try { fsOut.releasePointerCapture(drag.pid); } catch (err) { /* ignore */ }
        drag = null;
        fsOut.classList.remove('dragging');
        clearTimeout(sizeCommit);
        emit($('#set-size'), 'change');
      };
      fsOut.addEventListener('pointerup', endFsDrag);
      fsOut.addEventListener('pointercancel', endFsDrag);
    }
    // 自动行距开关（外观面板）：镜像到原始 checkbox，走 app.js 同一条 change 链路。
    on('#auto-line-btn', 'click', e => { e.preventDefault(); e.stopPropagation(); setChecked($('#set-auto-line'), !$('#set-auto-line').checked); });
    on('#lf-auto-line-btn', 'click', e => { e.preventDefault(); e.stopPropagation(); setChecked($('#set-auto-line'), !$('#set-auto-line').checked); });
    [['#ln', '#set-line'], ['#pg', '#set-para'], ['#mg', '#set-margin']].forEach(([r, src]) => {
      on(r, 'input', e => { setValue($(src), e.target.value, 'input'); syncControls(); });
      on(r, 'change', () => emit($(src), 'change'));
    });
    on('#look-reset', 'click', () => { press($('#btn-reset-settings')); setTimeout(syncControls, 30); });

    // 统一关闭所有浮窗：抽成全局函数，供 EPUB iframe 内的点击转发调用
    // （iframe 里的点击不冒泡到主 document，光靠下面的监听关不掉正文里的浮窗）。
    window.readerDismissFloats = () => {
      closePops();
      if (window.readerToggleCopyFloat) window.readerToggleCopyFloat(false);
      const sb = $('#searchbox'); if (sb && !sb.hidden) sb.hidden = true;
      if (window.readerCloseInfoCenter) window.readerCloseInfoCenter();
    };
    // 复制浮层和搜索框都和其他菜单一样：点它自己/触发按钮不算「外面」，点页面别处就关。
    // 铃铛(.bell-btn)触发消息框：点它时先收掉别的浮窗，再由 openBell 打开消息框，
    // 否则搜索框/复制框会一直留着关不掉。消息框本体(#info-center)点内部不算外面。
    const floatKeepSel = '.pop, .bell-btn, #r-look, #p-look, #r-more, .book-more, #open-look-2, #open-muted, .voice-menu, #copy-float, #btn-copy, #m-copy, #r-copy, #searchbox, #btn-search, #r-search, #menu-search, #m-search, #info-center';
    // close popovers on outside click / Escape
    document.addEventListener('click', e => {
      if (e.target.closest && e.target.closest(floatKeepSel)) return;
      window.readerDismissFloats();
    });
    // 捕获阶段兜底：正文里的 stopPropagation（如手机目录面板）会截断 click 冒泡，
    // 用 pointerdown 捕获阶段照样能收到并处理，保证点正文一定能关掉浮窗。
    document.addEventListener('pointerdown', e => {
      if (e.target.closest && e.target.closest(floatKeepSel)) return;
      window.readerDismissFloats();
    }, true);
    // Left/right arrow (and PageUp/PageDown) turn pages in page mode, like the edge buttons.
    document.addEventListener('keydown', pagingKey);
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (!$('#rename-dlg').hidden) return;
      if ($('#offline-hub') && !$('#offline-hub').hidden) { closeOfflineHub(); return; }
      if ($$('.pop').some(p => !p.hidden)) { closePops(); return; }
      const cf = $('#copy-float');
      if (cf && !cf.classList.contains('hidden')) { if (window.readerToggleCopyFloat) window.readerToggleCopyFloat(false); return; }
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
    initOfflineHubChannel();
    // Start on the bookshelf; app.js has already reopened the last book in the background, so
    // "continue reading" resumes exactly where the reader left off. Silent: app.js runs its own startup sync.
    setView('library', true);
  }

  // ---------------------------------------------------------------------------
  // 防误触滑动条弹框：播放速度 / 语速 / 音调改成点击后再弹出独立拖动框，
  // 防止滚动「听书」或「高级」面板时手指误触滑块改值。
  // ---------------------------------------------------------------------------
  let sliderPopApi = null;
  function installSliderPopups() {
    if (sliderPopApi || document.getElementById('slider-pop-overlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'slider-pop-overlay';
    overlay.className = 'slider-pop-overlay';
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="slider-pop-card" role="dialog" aria-modal="true" aria-labelledby="slider-pop-title">' +
        '<div class="slider-pop-head">' +
          '<div class="slider-pop-title-wrap">' +
            '<strong id="slider-pop-title"></strong>' +
            '<span id="slider-pop-desc" class="slider-pop-desc"></span>' +
          '</div>' +
          '<output id="slider-pop-val" class="slider-pop-val"></output>' +
        '</div>' +
        '<div class="slider-pop-track">' +
          '<input type="range" id="slider-pop-input" class="slider-pop-input">' +
        '</div>' +
        '<div class="slider-pop-marks"><span id="slider-pop-min"></span><span id="slider-pop-mid"></span><span id="slider-pop-max"></span></div>' +
        '<div class="slider-pop-actions">' +
          '<button type="button" class="btn btn-soft sm" id="slider-pop-reset">恢复默认</button>' +
          '<button type="button" class="btn btn-primary sm" id="slider-pop-done">完成</button>' +
        '</div>' +
      '</div>';
    body.appendChild(overlay);

    const card = overlay.querySelector('.slider-pop-card');
    const titleEl = overlay.querySelector('#slider-pop-title');
    const descEl = overlay.querySelector('#slider-pop-desc');
    const valEl = overlay.querySelector('#slider-pop-val');
    const inputEl = overlay.querySelector('#slider-pop-input');
    const minEl = overlay.querySelector('#slider-pop-min');
    const midEl = overlay.querySelector('#slider-pop-mid');
    const maxEl = overlay.querySelector('#slider-pop-max');
    const resetBtn = overlay.querySelector('#slider-pop-reset');
    const doneBtn = overlay.querySelector('#slider-pop-done');

    let activeCfg = null;
    const close = () => {
      overlay.hidden = true;
      activeCfg = null;
    };
    const updatePopupReadout = (cfg) => {
      if (!cfg) return;
      const src = cfg.getInput();
      if (!src) return;
      inputEl.min = src.min;
      inputEl.max = src.max;
      inputEl.step = src.step || '1';
      inputEl.value = src.value;
      valEl.textContent = cfg.getLabel();
      syncRangeFill(inputEl);
    };
    const open = (cfg) => {
      const src = cfg.getInput();
      if (!src || src.disabled) return;
      activeCfg = cfg;
      titleEl.textContent = cfg.title;
      descEl.textContent = cfg.desc || '';
      minEl.textContent = cfg.minText || '';
      midEl.textContent = cfg.midText || '';
      maxEl.textContent = cfg.maxText || '';
      updatePopupReadout(cfg);
      overlay.hidden = false;
    };
    const forwardValue = (val, type) => {
      if (!activeCfg) return;
      const src = activeCfg.getInput();
      if (!src || src.disabled) return;
      src.value = String(val);
      src.dispatchEvent(new Event(type, { bubbles: true }));
      syncRangeFill(src);
      valEl.textContent = activeCfg.getLabel();
      syncRangeFill(inputEl);
    };

    inputEl.addEventListener('input', () => forwardValue(inputEl.value, 'input'));
    inputEl.addEventListener('change', () => forwardValue(inputEl.value, 'change'));
    resetBtn.addEventListener('click', () => {
      if (!activeCfg) return;
      inputEl.value = String(activeCfg.defaultValue);
      forwardValue(activeCfg.defaultValue, 'input');
      forwardValue(activeCfg.defaultValue, 'change');
    });
    doneBtn.addEventListener('click', close);
    overlay.addEventListener('click', e => {
      if (e.target === overlay) close();
    });
    card.addEventListener('click', e => e.stopPropagation());
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !overlay.hidden) close();
    });

    const makeTrigger = (cls, text) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slider-pop-trigger ' + cls;
      btn.innerHTML = '<span class="spt-text">' + text + '</span><span class="spt-chev" aria-hidden="true">›</span>';
      return btn;
    };

    const configs = [
      {
        title: '语速',
        desc: '调整语音合成时的基础语速',
        defaultValue: 100,
        minText: '50',
        midText: '100',
        maxText: '200',
        getInput: () => $('#set-rate'),
        getLabel: () => {
          const el = $('#set-rate-val');
          return el ? (el.textContent || '').trim() : ($('#set-rate') ? $('#set-rate').value : '100');
        }
      },
      {
        title: '音调',
        desc: '调整语音合成时的基础音调',
        defaultValue: 100,
        minText: '50',
        midText: '100',
        maxText: '150',
        getInput: () => $('#set-pitch'),
        getLabel: () => {
          const el = $('#set-pitch-val');
          return el ? (el.textContent || '').trim() : ($('#set-pitch') ? $('#set-pitch').value : '100');
        }
      }
    ];

    // 高级 → 语速 / 音调（#slot-tts-settings）改为点击弹出拖动框；
    // 顶部「播放速度」保留在外面直接拖动（滚动防误触由 app.js 滚轮悬停保护负责）。
    [
      { rowSel: '#row-set-rate', cfg: configs[0] },
      { rowSel: '#row-set-pitch', cfg: configs[1] }
    ].forEach(({ rowSel, cfg }) => {
      const row = $('#slot-tts-settings ' + rowSel) || $(rowSel);
      if (!row) return;
      row.classList.add('has-slider-pop');
      const trigger = makeTrigger('spt-inline', '点击调整');
      trigger.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        open(cfg);
      });
      // 把 <label> 点击行为改成打开弹框，避免浏览器默认把焦点拉向隐藏的 range
      row.addEventListener('click', e => {
        if (e.target.closest('button')) return;
        e.preventDefault();
        open(cfg);
      });
      const valNode = row.querySelector('.val');
      if (valNode && valNode.nextSibling) row.insertBefore(trigger, valNode.nextSibling);
      else row.appendChild(trigger);
    });

    sliderPopApi = {
      isOpen: () => !overlay.hidden,
      close,
      syncDisabled: () => {
        [
          { rowSel: '#row-set-rate', inpSel: '#set-rate' },
          { rowSel: '#row-set-pitch', inpSel: '#set-pitch' }
        ].forEach(({ rowSel, inpSel }) => {
          const row = $(rowSel);
          const inp = $(inpSel);
          const btn = row && row.querySelector('.slider-pop-trigger');
          if (btn && inp) btn.disabled = !!inp.disabled;
        });
      }
    };
    const obs = new MutationObserver(() => sliderPopApi.syncDisabled());
    ['#set-rate', '#set-pitch'].forEach(sel => {
      const el = $(sel);
      if (el) obs.observe(el, { attributes: true, attributeFilter: ['disabled'] });
    });
    sliderPopApi.syncDisabled();
  }

  adoptAll();
  installSliderPopups();
  bind();
  // MainActivity.onBackPressed 需要立即拿到布尔值，确认结果异步处理。
  window.readerHandleBack = function () {
    const confirmBox = $('#reader-confirm');
    if (confirmBox.open) { confirmBox.close(); return true; }
    if ($('#offline-hub') && !$('#offline-hub').hidden) { closeOfflineHub(); return true; }
    if (sliderPopApi && sliderPopApi.isOpen()) { sliderPopApi.close(); return true; }
    const reading = body.dataset.view === 'reader';
    if (reading) {
      if (!$('#update-dialog').classList.contains('hidden')) { press($('#update-dismiss')); return true; }
      if (!$('#model-manager-overlay').classList.contains('hidden')) { press($('#mm-close')); return true; }
      if (!$('#rename-dlg').hidden) { finishRename(false); return true; }
      if ($('.voice-menu')) { window.readerCloseVoiceMenu(); return true; }
      if ($('.pop:not([hidden])') || !$('#searchbox').hidden ||
          !$('#copy-float').classList.contains('hidden')) {
        window.readerDismissFloats();
        return true;
      }
    }
    if (body.classList.contains('pane-open')) { closePane(true); return true; }
    if (reading) {
      const book = currentBookId();
      if (book) {
        body.classList.add('chrome-on');
        window.readerConfirm('取消后将留在当前阅读位置。', '返回书架？', '返回书架').then(ok => {
          if (body.dataset.view !== 'reader' || currentBookId() !== book) return;
          if (ok) setView('library');
          else body.classList.add('chrome-on');
        });
        return true;
      }
    }
    if (reading || (legacyMobile() && body.dataset.mobileView === 'reader')) {
      setView('library');
      return true;
    }
    return false;
  };
  window.bInit = init;
  window.bSetView = setView;
  window.bOpenPane = openPane;
  window.bClosePane = closePane;
  window.bMirror = () => { wrapUnitTap(); mirrorStatus(); mirrorLibrary(); syncControls(); syncAllRangeFills(); };
})();
