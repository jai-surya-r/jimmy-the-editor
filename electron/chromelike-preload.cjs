// Every page and frame of the Browser tab (electron/chromelike.js): Chrome's navigator.userAgentData and the
// window.chrome parts pages look for, set in the page's own world before its scripts run.
const { contextBridge, ipcRenderer } = require('electron');

function chromeLike(info, win = window, done = new WeakSet()) {
  if (done.has(win)) return;
  done.add(win);
  try {
    const low = { brands: info.brands, mobile: false, platform: info.platform };
    const freeze = (o) => Object.freeze(o);
    const NavigatorUAData = function NavigatorUAData() { throw new TypeError('Illegal constructor'); };
    const data = Object.create(NavigatorUAData.prototype);
    const methods = {
      getHighEntropyValues(hints) {
        const out = { ...low, brands: info.brands.map((b) => ({ ...b })) };
        for (const h of Array.isArray(hints) ? hints : []) {
          if (h === 'formFactors') out.formFactors = ['Desktop'];
          else if (h in info && !(h in out)) out[h] = Array.isArray(info[h]) ? info[h].map((b) => ({ ...b })) : info[h];
        }
        return Promise.resolve(out);
      },
      toJSON() { return { brands: info.brands.map((b) => ({ ...b })), mobile: false, platform: info.platform }; },
    };
    for (const [k, f] of Object.entries(methods)) Object.defineProperty(NavigatorUAData.prototype, k, { value: f, writable: true, configurable: true });
    for (const k of ['brands', 'mobile', 'platform']) {
      Object.defineProperty(NavigatorUAData.prototype, k, { get() { return k === 'brands' ? freeze(info.brands.map((b) => freeze({ ...b }))) : low[k]; }, configurable: true, enumerable: true });
    }
    Object.defineProperty(NavigatorUAData.prototype, Symbol.toStringTag, { value: 'NavigatorUAData' });
    Object.defineProperty(win.Navigator.prototype, 'userAgentData', { get() { return data; }, configurable: true, enumerable: true });

    const c = win.chrome || (win.chrome = {});
    if (!c.app) c.app = { isInstalled: false,
      InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
      RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
      getDetails() { return null; }, getIsInstalled() { return false; }, runningState() { return 'cannot_run'; } };
    if (!c.csi) c.csi = function csi() { const t = win.performance.timing; return { startE: t.navigationStart, onloadT: t.loadEventEnd || Date.now(), pageT: win.performance.now(), tran: 15 }; };
    if (!c.loadTimes) c.loadTimes = function loadTimes() {
      const t = win.performance.timing, n = win.performance.getEntriesByType('navigation')[0] || {}, p = n.nextHopProtocol || 'http/1.1';
      return { requestTime: t.navigationStart / 1000, startLoadTime: t.navigationStart / 1000, commitLoadTime: t.responseStart / 1000,
        finishDocumentLoadTime: t.domContentLoadedEventEnd / 1000, finishLoadTime: t.loadEventEnd / 1000, firstPaintTime: t.responseEnd / 1000,
        firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFetchedViaSpdy: p === 'h2', wasNpnNegotiated: p === 'h2',
        npnNegotiatedProtocol: p, wasAlternateProtocolAvailable: false, connectionInfo: p };
    };
    // frames a page makes itself (about:blank) start without a preload: they get the same when the page reaches in
    if (win === window) {
      for (const [proto, key] of [[HTMLIFrameElement.prototype, 'contentWindow'], [HTMLIFrameElement.prototype, 'contentDocument'], [HTMLFrameElement.prototype, 'contentWindow']]) {
        const d = Object.getOwnPropertyDescriptor(proto, key);
        if (!d || !d.get) continue;
        const get = d.get;
        Object.defineProperty(proto, key, { ...d, get: { [key]() {
          const v = get.call(this);
          try { const w = key === 'contentDocument' ? v && v.defaultView : v; if (w && w.Navigator) chromeLike(info, w, done); } catch { /* another site's frame: has its own preload */ }
          return v;
        } }[key] });
      }
    }
  } catch { /* a page that locked these down */ }
}

let info = null;
try { info = ipcRenderer.sendSync('jimmy:chrome-info'); } catch { /* not set up */ }
if (info) {
  if (contextBridge.executeInMainWorld) contextBridge.executeInMainWorld({ func: chromeLike, args: [info] });
  else require('electron').webFrame.executeJavaScript(`(${chromeLike})(${JSON.stringify(info)})`);
}
