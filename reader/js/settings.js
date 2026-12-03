/* 阅读与朗读设置，保存在本地 localStorage */
window.Settings = (function () {
  const KEY = 'reader.settings.v1';
  const TS_KEY = 'reader.settings.updatedAt';
  // 这些是「本机怎么连电脑」的配置，绝不能被另一端同步覆盖。
  const DEVICE_KEYS = ['syncAddress', 'pcHost', 'localAiUrl'];
  // 手机端默认连这台电脑；桌面端走本机同源，不使用这个地址。
  const MOBILE_HOST = '192.168.2.8';
  const isMobile = () => !!window.AndroidTTS || location.protocol === 'file:';
  const mobileBase = () => 'http://' + MOBILE_HOST + ':8766';
  const DEFAULTS = {
    theme: 'dark',
    font: 'system',
    size: 18,
    line: 30,
    para: 10,
    margin: 36,
    mode: 'page',
    // TXT 编码：空=自动识别；GBK/Big5/UTF-16 等用于自动识别不准时手动兜底
    txtEncoding: '',
    // 正文繁体转简体显示（双端通用，重新打开书籍生效）
    simplifiedChinese: false,
    ttsEngine: 'auto',
    ttsVoice: '18',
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
    syncAddress: isMobile() ? mobileBase() : '',
    pcHost: isMobile() ? MOBILE_HOST : ''
  };

  let current = Object.assign({}, DEFAULTS);

  const MARGIN_MIGRATED_KEY = 'reader.margin.migrated36';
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
      if (!isDeviceKey(key)) out[key] = current[key];
    });
    return out;
  }

  // 远端设置较新才覆盖；连接地址始终留在本地。
  function applyRemote(obj, remoteTs) {
    const ts = Number(remoteTs || 0);
    const localTs = updatedAt();
    if (ts ? ts <= localTs : localTs > 0) return false;
    Object.keys(obj || {}).forEach(key => {
      if (!isDeviceKey(key) && Object.prototype.hasOwnProperty.call(obj, key)) current[key] = obj[key];
    });
    try { localStorage.setItem(TS_KEY, String(Math.max(ts, Date.now()))); } catch (e) { /* ignore */ }
    save();
    // 远端设置覆盖后通知界面刷新勾选框等控件（后台静默同步不会走到这里）
    try { window.dispatchEvent(new CustomEvent('reader-settings-applied')); } catch (e) { /* ignore */ }
    return true;
  }

  function apply() {
    document.body.dataset.theme = current.theme;
    document.body.dataset.font = current.font;
    // 滚动模式正文上下顶满阅读区（左右仍按 margin 控制行宽），样式表按此标记切换。
    document.body.dataset.readerMode = current.mode;
    const root = document.documentElement;
    root.style.setProperty('--reader-size', current.size + 'px');
    root.style.setProperty('--reader-line', (Number(current.line) / current.size).toFixed(2));
    root.style.setProperty('--reader-para', current.para + 'px');
    root.style.setProperty('--reader-margin', current.margin + 'px');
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
    isMobile, defaultHost: () => MOBILE_HOST, mobileBase,
    get: () => current,
    defaults: () => Object.assign({}, DEFAULTS)
  };
})();
