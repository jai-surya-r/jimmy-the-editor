// The Home project list (server/projects.js list): answered from the saved list at once, changes picked up in the
// background, only projects in the cache folder shown; and Jimmy opening fresh on Home (public/js/core/app.js
// restoreTabs). Plain server, its own data folder; the editor page in a headless Chrome/Edge:
//   node tests/project-list.mjs
import fs from 'node:fs';
import path from 'node:path';
import { startServer, api, WORK, PORT } from './lib/server.mjs';
import { launchBrowser } from './lib/browser.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const until = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(250); } };

const DIR = path.join(WORK, 'plist');
const DATA = path.join(DIR, 'data');
const CACHE = path.join(DIR, 'cache');
fs.rmSync(DIR, { recursive: true, force: true });
const project = (name) => {
  const dir = path.join(DIR, 'elsewhere', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name, folders: [], media: [], sequences: [{ id: 's1', name: 'Main', width: 320, height: 180, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }], clips: [], markers: [] }] }, null, 2));
  return dir;
};
const dirA = project('List A'), dirB = project('List B'), dirC = project('List C');
const env = { JIMMY_DATA_DIR: DATA };
const names = async () => (await api('GET', '/api/projects')).projects.map((p) => p.name).sort().join(',');

let srv = await startServer({ env });
let browser;
try {
  console.log('the project list');
  await api('POST', '/api/settings', { cacheDir: CACHE });
  const ids = {};
  for (const [k, d] of [['A', dirA], ['B', dirB], ['C', dirC]]) ids[k] = (await api('POST', '/api/projects/open', { path: d })).id;
  ok((await names()) === 'List A,List B,List C', 'opened projects are listed');
  ok(['A', 'B', 'C'].every((k) => fs.existsSync(path.join(CACHE, 'projects', ids[k]))), '…and are in the cache folder');
  await until(() => fs.existsSync(path.join(DATA, 'project-list.json')), 3000);
  ok(fs.existsSync(path.join(DATA, 'project-list.json')), 'the list is saved');
  await srv.stop();

  // C's cache was cleared; B was renamed on disk while Jimmy was closed
  fs.rmSync(path.join(CACHE, 'projects', ids.C), { recursive: true, force: true });
  const fileB = path.join(dirB, 'project.json');
  fs.writeFileSync(fileB, fs.readFileSync(fileB, 'utf8').replace('"List B"', '"List B renamed"'));
  srv = await startServer({ env });
  const t0 = Date.now();
  const first = await api('GET', '/api/projects');
  const ms = Date.now() - t0;
  ok(ms < 1500, `after a restart the list answers at once (${ms} ms)`);
  ok(!first.projects.some((p) => p.name === 'List C'), `a project that is no longer in the cache isn't shown (${first.projects.map((p) => p.name)})`);
  ok(await until(async () => (await names()) === 'List A,List B renamed', 25000), `a change on disk shows after the scan (${await names()})`);
  const storage = await api('GET', '/api/storage');
  ok(storage.projects.some((p) => p.id === ids.C), 'Settings › Storage still lists every project');
  fs.rmSync(dirA, { recursive: true, force: true });
  ok(await until(async () => (await names()) === 'List B renamed', 30000), `a deleted project goes from the list (${await names()})`);
  const opened = await api('GET', `/api/p/${ids.C}`);
  ok(opened.doc?.name === 'List C', 'a project out of the cache still opens by its id');
  ok(await until(async () => (await names()) === 'List B renamed,List C', 5000), '…and is listed again (back in the cache)');

  console.log('opening fresh');
  browser = await launchBrowser({ name: 'plist' });
  const page = await browser.newPage();
  await page.go(`http://127.0.0.1:${PORT}/`);
  await page.until('!!window.__jimmy');
  await page.eval(`window.__jimmy.openProject(${JSON.stringify(ids.B)}); true`);
  ok(await page.until(`window.__jimmy.app.get().tabs.some((id) => window.__jimmy.getTab(id).projectId === ${JSON.stringify(ids.B)})`), 'a project opened in a tab');
  await page.eval('location.reload(); true');
  await sleep(500);
  await page.until('document.readyState === "complete" && !!window.__jimmy');
  ok(await page.until(`window.__jimmy.app.get().tabs.some((id) => window.__jimmy.getTab(id).projectId === ${JSON.stringify(ids.B)})`), 'reloading the same window keeps its tabs');
  const fresh = await browser.newPage(); // a new window: Jimmy started again
  await fresh.go(`http://127.0.0.1:${PORT}/`);
  await fresh.until('!!window.__jimmy');
  await sleep(500);
  const tabs = await fresh.eval('window.__jimmy.app.get().tabs.map((id) => window.__jimmy.getTab(id).projectId)');
  ok(tabs.length === 1 && tabs[0] == null, `a new start opens on Home only (${JSON.stringify(tabs)})`);
} catch (err) {
  console.error(err);
  failed++;
} finally {
  await browser?.close().catch(() => {});
  await srv.stop?.();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
