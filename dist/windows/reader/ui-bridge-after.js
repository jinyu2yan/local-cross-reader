/* Runs after app.js: hand control to the B UI bridge once app.js has wired its controls. */
(function () {
  function go() {
    setTimeout(() => {
      try { window.bInit && window.bInit(); } catch (e) { /* ignore */ }
      // app.js finishes some bindings after async startup work; re-run the cheap parts later.
      [600, 2500].forEach(ms => setTimeout(() => { try { window.bMirror && window.bMirror(); } catch (e) { /* ignore */ } }, ms));
    }, 0);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
  else go();
})();
