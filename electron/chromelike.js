// The Browser tab (electron/browser.js) as an ordinary Google Chrome to the sites it opens. Removing "Electron" from
// the user agent wasn't enough for Google's sign-in ("This browser or app may not be secure"): with its user agent
// changed, the browser sent no client hints at all (the Sec-CH-UA headers every Chrome sends), and its
// navigator.userAgentData named only "Chromium", where Chrome also says "Google Chrome". The session now sends
// Chrome's client hints with every secure request (the detailed ones only to Google's sites, which ask for them),
// and each page and frame, sign-in windows included, sees Chrome's navigator.userAgentData and window.chrome
// (chromelike-preload.cjs) before its own scripts run. The engine underneath is the same Chromium as Chrome's.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ipcMain } from 'electron';

const GREASE = 'Not?A_Brand'; // Chromium's own placeholder brand for this version
const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chromelike-preload.cjs');

// Windows 11 reports a platform version of 13 or more (the Windows SDK contract), Windows 10 under 13
function platformVersion() {
  if (process.platform === 'darwin') {
    const darwin = parseInt(os.release(), 10) || 24; // Darwin 24 = macOS 15
    return `${darwin >= 20 ? darwin - 9 : 10}.0.0`;
  }
  if (process.platform === 'win32') return (parseInt(os.release().split('.')[2], 10) || 0) >= 22000 ? '15.0.0' : '10.0.0';
  return '';
}

export function chromeInfo(ua) {
  const full = /Chrome\/([\d.]+)/.exec(ua)?.[1] || process.versions.chrome;
  const major = full.split('.')[0];
  const mac = process.platform === 'darwin';
  return {
    brands: [{ brand: 'Google Chrome', version: major }, { brand: 'Chromium', version: major }, { brand: GREASE, version: '24' }],
    fullVersionList: [{ brand: 'Google Chrome', version: full }, { brand: 'Chromium', version: full }, { brand: GREASE, version: '24.0.0.0' }],
    uaFullVersion: full,
    platform: mac ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
    platformVersion: platformVersion(),
    architecture: process.arch === 'arm64' ? 'arm' : 'x86',
    bitness: '64',
    model: '',
    mobile: false,
    wow64: false,
  };
}

const list = (bs) => bs.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
const q = (s) => `"${s}"`;
// the detailed hints Chrome sends only to sites that ask for them (Accept-CH); Google's sign-in asks for all of these
const ASKS_FOR_MORE = /(^|\.)(google\.[a-z.]+|youtube\.com|gstatic\.com|googleapis\.com|googleusercontent\.com)$/i;

export function chromeHeaders(info, url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null; // Chrome sends client hints only to secure sites
  const h = { 'sec-ch-ua': list(info.brands), 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': q(info.platform) };
  if (ASKS_FOR_MORE.test(u.hostname)) {
    Object.assign(h, {
      'sec-ch-ua-full-version-list': list(info.fullVersionList), 'sec-ch-ua-full-version': q(info.uaFullVersion),
      'sec-ch-ua-platform-version': q(info.platformVersion), 'sec-ch-ua-arch': q(info.architecture),
      'sec-ch-ua-bitness': q(info.bitness), 'sec-ch-ua-model': '""', 'sec-ch-ua-wow64': '?0',
    });
  }
  return h;
}

let shared = null;
// Set up a browser session (after its user agent is set)
export function makeChromeLike(ses) {
  const info = chromeInfo(ses.getUserAgent());
  ses.webRequest.onBeforeSendHeaders({ urls: ['https://*/*'] }, (d, cb) => {
    const add = chromeHeaders(info, d.url);
    if (!add) return cb({});
    const headers = { ...d.requestHeaders };
    for (const k of Object.keys(headers)) if (/^sec-ch-ua/i.test(k)) delete headers[k];
    cb({ requestHeaders: Object.assign(headers, add) });
  });
  if (!shared) ipcMain.on('jimmy:chrome-info', (e) => { e.returnValue = shared; });
  shared = info;
  ses.registerPreloadScript({ type: 'frame', filePath: PRELOAD, id: 'jimmy-chromelike' });
  return info;
}
