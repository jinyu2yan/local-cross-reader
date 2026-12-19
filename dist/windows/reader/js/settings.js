/* 阅读与朗读设置，保存在本地 localStorage */
window.Settings = (function () {
  const KEY = 'reader.settings.v1';
  const TS_KEY = 'reader.settings.updatedAt';
  // 这些是「本机怎么连电脑」的配置，绝不能被另一端同步覆盖。
  const DEVICE_KEYS = ['syncAddress', 'pcHost', 'localAiUrl', 'autoReleaseGpt', 'keepAwake'];
  // 手机端默认连这台电脑；桌面端走本机同源，不使用这个地址。
  const MOBILE_HOST = '';
  const isMobile = () => !!window.AndroidTTS || location.protocol === 'file:';
  const mobileBase = () => MOBILE_HOST ? 'http://' + MOBILE_HOST + ':8766' : '';
  const DEFAULTS = {
    theme: 'dark',
    font: 'system',
    // 正文标记色：留空=取色器显示当前主题配套色，填 hex 则是用户独立选的一套覆盖色。
    // 三色各自独立、双端同步；一旦自定义就固定保留，切主题不再清掉（不会换过去又换回来）。
    // 朗读色同时用作高亮底色与描边，由下面按不同透明度派生。
    readMarkColor: '',
    pbMarkColor: '',
    activeMarkColor: '',
    // 已读黄标的半透明程度：null=跟随主题自带的透明度；0.1~0.9=用户自定。
    readMarkAlpha: null,
    // 正文标记视觉风格预设：classic(默认荧光) | underline(雅致双线) | tint(柔雾淡底) | ink(暖纸墨韵) | clean(极简专注)
    markStyle: 'classic',
    size: 30,
    line: 50,
    // 当前倍数由 BookSettings 按书和阅读模式恢复。
    lineMultiplier: 1.5,
    autoLineDefault: false,
    autoLine: false,
    para: 10,
    margin: 36,
    mode: 'page',
    // TXT 编码：空=自动识别；GBK/Big5/UTF-16 等用于自动识别不准时手动兜底
    txtEncoding: '',
    // 正文繁体转简体显示（双端通用，重新打开书籍生效）
    simplifiedChinese: false,
    // 保留 EPUB 原书自带的精排样式（装饰底纹、引文框、特殊段距/行距/局部字体）
    preserveBookStyle: false,
    ttsEngine: 'auto',
    ttsVoice: 'aishell_0',
    rate: 100,
    pitch: 100,
    // 每种音色各自记住的朗读语速：{ [voiceId]: rate }。系统默认音色用空字符串作 key。
    voiceRates: {},
    // 音频播放加速：只改变 MP3/WAV 播放速度，不重新合成、不改音色。
    playbackRate: 100,
    localAiUrl: isMobile() ? mobileBase() : 'http://127.0.0.1:8766',
    aiUrl: '',
    aiKey: '',
    autoSync: true,
    onlyCurrentChapter: false,
    // 勾选后即使已有预合成音频，朗读仍强行用当前设置的新音色实时合成；
    // 不勾选（默认）时只要句子有预合成就优先播放预合成音频。
    forceFreshVoice: false,
    // 空闲时自动释放 GPT 音色进程回收显存（仅 Windows 有意义）。关掉后音色常驻，随时可继续合成。
    autoReleaseGpt: true,
    // 手机端屏幕常亮（不熄屏）：仅本机生效，不随阅读设置同步到另一端。
    keepAwake: false,
    syncAddress: isMobile() ? mobileBase() : '',
    pcHost: isMobile() ? MOBILE_HOST : ''
  };

  let current = Object.assign({}, DEFAULTS);

  const MARGIN_MIGRATED_KEY = 'reader.margin.migrated36';
  // 一次性迁移：默认字号 18→30、行距 30→50（2026-12-13 放宽，用户嫌默认字号偏小）。
  // 只迁移"仍是旧默认、且从未迁移过"的值，用户自己调过的保持不动。
  const SIZE_MIGRATED_KEY = 'reader.size.migrated30';
  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
      current = Object.assign({}, DEFAULTS, saved);
      // 一次性迁移：旧默认页边距 48px 偏大，新默认降到 36px。只在用户从未
      // 主动调整过（保存值仍是旧默认 48）且迁移未执行过时套用，之后用户改过就保持。
      try {
        if (!localStorage.getItem(MARGIN_MIGRATED_KEY) && Number(current.margin) === 48) {
          current.margin = 36;
          localStorage.setItem(MARGIN_MIGRATED_KEY, '1');
          localStorage.setItem(KEY, JSON.stringify(current));
        }
      } catch (e) { /* ignore */ }
      // 迁移：旧默认字号 18 / 行距 30 → 新默认 30 / 50。只在未迁移过且仍是旧默认值时套用，
      // 用户自己调过的（值不等于旧默认）原样保留，避免覆盖个人设置。
      try {
        if (!localStorage.getItem(SIZE_MIGRATED_KEY)) {
          let touched = false;
          if (Number(current.size) === 18) { current.size = 30; touched = true; }
          if (Number(current.line) === 30) { current.line = 50; touched = true; }
          localStorage.setItem(SIZE_MIGRATED_KEY, '1');
          if (touched) localStorage.setItem(KEY, JSON.stringify(current));
        }
      } catch (e) { /* ignore */ }
    } catch (e) {
      current = Object.assign({}, DEFAULTS);
    }
    return current;
  }

  function save() {
    localStorage.setItem(KEY, JSON.stringify(current));
    apply();
  }

  function touch() {
    try { localStorage.setItem(TS_KEY, String(Date.now())); } catch (e) { /* ignore */ }
  }

  function updatedAt() {
    try { return Number(localStorage.getItem(TS_KEY) || 0); } catch (e) { return 0; }
  }

  function isDeviceKey(key) {
    return DEVICE_KEYS.indexOf(key) >= 0;
  }

  function set(key, value) {
    current[key] = value;
    if (!isDeviceKey(key)) touch();
    save();
  }

  // 只更新当前值并刷新 CSS 变量，不改同步时间戳、不对外广播。
  // 供「每本书独立外观设置」使用：切书时把这本书的值套进 Settings。
  function setLocal(key, value) {
    current[key] = value;
    apply();
  }

  // 每种音色独立记住自己的朗读语速；切音色时恢复，没记过的返回 null 表示沿用当前值。
  function getVoiceRate(voice) {
    const map = current.voiceRates || {};
    const v = voice || '';
    return Object.prototype.hasOwnProperty.call(map, v) ? Number(map[v]) : null;
  }

  function setVoiceRate(voice, rate) {
    if (!current.voiceRates || typeof current.voiceRates !== 'object') current.voiceRates = {};
    current.voiceRates[voice || ''] = Number(rate);
    touch();
    save();
  }

  function reset() {
    current = Object.assign({}, DEFAULTS);
    touch();
    save();
    return current;
  }

  // 只同步阅读/朗读偏好，不同步本机连接地址。
  function shareable() {
    const out = {};
    Object.keys(current).forEach(key => {
      if (!isDeviceKey(key) && key !== 'lineMultiplier') out[key] = current[key];
    });
    return out;
  }

  // 远端设置较新才覆盖；连接地址始终留在本地。
  function applyRemote(obj, remoteTs) {
    const ts = Number(remoteTs || 0);
    const localTs = updatedAt();
    if (ts ? ts <= localTs : localTs > 0) return false;
    Object.keys(obj || {}).forEach(key => {
      if (key !== 'lineMultiplier' && !isDeviceKey(key) && Object.prototype.hasOwnProperty.call(obj, key)) current[key] = obj[key];
    });
    // 只能写「远端那次真实修改的时间」，绝不能写当下时间。
    // 同步动作本身不是用户操作：把它记成新时间，会让一台静置的电脑
    // 拉一次同步后看起来像刚改过设置，之后设备真正的修改反而被当成旧的覆盖。
    try { localStorage.setItem(TS_KEY, String(ts || localTs)); } catch (e) { /* ignore */ }
    save();
    // 远端设置覆盖后通知界面刷新勾选框等控件（后台静默同步不会走到这里）
    try { window.dispatchEvent(new CustomEvent('reader-settings-applied')); } catch (e) { /* ignore */ }
    return true;
  }

  // #rrggbb -> rgba(r,g,b,alpha)；非法输入返回空串（调用方据此移除覆盖）。
  function hexToRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return '';
    const n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
  }
  // 已读黄标的透明度：用户没调(null)时返回 null，让主题 CSS 变量的透明度生效。
  function readAlpha() {
    const v = current.readMarkAlpha;
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!isFinite(n)) return null;
    return Math.min(1, Math.max(0.05, n));
  }
  // 已读色（含透明度）。自定义色 + 自定透明度一起用；没自定义色但有透明度时，
  // 从当前主题变量里取 rgb 再套用户透明度，保证「只调淡/调浓、不改主题色」也能生效。
  function readMarkValue() {
    const a = readAlpha();
    if (current.readMarkColor) return hexToRgba(current.readMarkColor, a == null ? 0.3 : a);
    if (a != null) {
      try {
        const c = getComputedStyle(document.body).getPropertyValue('--read-mark').trim();
        const m = c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (m) return 'rgba(' + m[1] + ',' + m[2] + ',' + m[3] + ',' + a + ')';
      } catch (e) { /* ignore */ }
    }
    return '';
  }
  // 供 adapters.js（EPUB iframe）取同一套标记色，避免两处换算不一致。
  // 朗读色拆成底色(activeMark)与描边(activeLine)，都来自同一个 hex。
  function markColors() {
    return {
      readMark: readMarkValue(),
      pbMark: hexToRgba(current.pbMarkColor, 0.92),
      activeMark: hexToRgba(current.activeMarkColor, 0.32),
      activeLine: hexToRgba(current.activeMarkColor, 0.85)
    };
  }

  function lineRatio(s = current) {
    if (!s.autoLine) return (Number(s.line) || 30) / (Number(s.size) || 18);
    const ratio = Number(s.lineMultiplier) || 1.5;
    return Math.max(1, Math.min(3, Math.round(ratio * 20) / 20));
  }

  function apply() {
    document.body.dataset.theme = current.theme;
    document.body.dataset.font = current.font;
    // 滚动模式正文上下顶满阅读区（左右仍按 margin 控制行宽），样式表按此标记切换。
    document.body.dataset.readerMode = current.mode;
    document.body.dataset.markStyle = current.markStyle || 'classic';
    const root = document.documentElement;
    root.style.setProperty('--reader-size', current.size + 'px');
    root.style.setProperty('--reader-line', lineRatio().toFixed(2));
    root.style.setProperty('--reader-para', current.para + 'px');
    root.style.setProperty('--reader-margin', current.margin + 'px');
    // 标记色写在 body 行内以覆盖主题变量；没自定义就移除行内值让主题变量生效。
    // 已读色同时受「已读半透明」滑块影响（readMarkValue 内部读取当前透明度）。
    const readOverride = readMarkValue();
    const pbOverride = hexToRgba(current.pbMarkColor, 0.92);
    const activeOverride = hexToRgba(current.activeMarkColor, 0.32);
    const activeLineOverride = hexToRgba(current.activeMarkColor, 0.85);
    if (readOverride) document.body.style.setProperty('--read-mark', readOverride);
    else document.body.style.removeProperty('--read-mark');
    if (pbOverride) document.body.style.setProperty('--pb-mark', pbOverride);
    else document.body.style.removeProperty('--pb-mark');
    if (activeOverride) document.body.style.setProperty('--active-mark', activeOverride);
    else document.body.style.removeProperty('--active-mark');
    if (activeLineOverride) document.body.style.setProperty('--active-line', activeLineOverride);
    else document.body.style.removeProperty('--active-line');
    // 安卓外壳用原生占位条给状态栏留白，这里同步它的颜色，避免切主题后顶部仍是深色。
    if (window.ReaderTheme && window.ReaderTheme.setColors) {
      try {
        const style = getComputedStyle(document.body);
        window.ReaderTheme.setColors(
          style.getPropertyValue('--panel').trim(),
          style.getPropertyValue('--text').trim()
        );
      } catch (e) { /* 桌面端没有这个桥，忽略 */ }
    }
  }

  return {
    load, save, set, setLocal, getVoiceRate, setVoiceRate, reset, apply, touch, updatedAt, isDeviceKey, shareable, applyRemote,
    markColors, lineRatio,
    isMobile, defaultHost: () => MOBILE_HOST, mobileBase,
    get: () => current,
    defaults: () => Object.assign({}, DEFAULTS)
  };
})();
