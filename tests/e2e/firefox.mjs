// Real end-to-end check in the installed Firefox (headless, throwaway profile, Marionette).
// Run `npm run build` first, then `npm run e2e`. It installs dist/ as a temporary add-on,
// visits local test pages, then drives the history page and checks Firefox's own history.
// WebDriver BiDi cannot open moz-extension:// pages, hence the chrome-context tab opening below
// (needs MOZ_REMOTE_ALLOW_SYSTEM_ACCESS, set only for this test Firefox by marionette.mjs).
// Every step waits for its observable condition (polling with a maximum delay), never a fixed sleep.
import http from 'node:http';
import { resolve } from 'node:path';
import { launchFirefox, waitFor } from './marionette.mjs';

const FIREFOX = process.env.FIREFOX_PATH ?? 'C:/Program Files/Mozilla Firefox/firefox.exe';
const UUID = '6f1c2a4e-7b3d-4e8a-9c51-0f2d3e4a5b6c';
const ADDON_ID = 'firehistory@local';
const PORT = 5199;
const DIST = resolve(import.meta.dirname, '../../dist');
const HISTORY_URL = `moz-extension://${UUID}/src/history/index.html`;
const url = (path) => `http://localhost:${PORT}${path}`;
/** Maximum wait for one UI step to reach its expected state. */
const STEP_TIMEOUT_MS = Number(process.env.E2E_STEP_TIMEOUT_MS) || 10_000;

const pages = {
  '/alpha': { title: 'Page Alpha', desc: 'Description alpha pour le test', body: 'Texte avec le mot quasarlexique uniquement dans le contenu.' },
  '/beta': { title: 'Page Beta', desc: '', body: 'Autre page sans le mot recherche.' },
  '/private': { title: 'Page Privee', desc: '', body: 'Page visitee uniquement en navigation privee.' },
  '/gamma': { title: 'Page Gamma', desc: '', body: 'Page de controle visitee en fenetre normale.' },
};
const server = http.createServer((req, res) => {
  const p = pages[req.url ?? ''];
  if (!p) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><html><head><title>${p.title}</title><meta name="description" content="${p.desc}"></head><body><main><p>${p.body}</p></main></body></html>`);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(name);
};

const ff = await launchFirefox({
  executable: FIREFOX,
  port: 2839,
  prefs: {
    'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: UUID }),
    'extensions.originControls.grantByDefault': true,
  },
});

/** Visible state of the history page (content context). */
const state = () => ff.exec(`return {
  count: document.getElementById('count').textContent,
  titles: [...document.querySelectorAll('.row.item .title')].map((a) => a.textContent),
  descs: [...document.querySelectorAll('.row.item .desc')].map((d) => d.textContent),
  index: document.getElementById('indexInfo').textContent,
  focusShown: !document.getElementById('focusBar').hidden,
  progressHidden: document.getElementById('progress').hidden,
};`);

/**
 * Polls the history page until `pred(state)` holds, then returns that state. On timeout it returns the
 * last state seen, so the following check fails with the real values in its detail.
 */
async function stateWhen(pred, what) {
  let last;
  try {
    await waitFor(async () => pred((last = await state())), { timeoutMs: STEP_TIMEOUT_MS, what });
  } catch (e) {
    if (!last) throw e;
    console.log(`  note: ${e.message}`);
  }
  return last;
}

/** Polls a content-context expression until it is truthy; returns its value (throws on timeout). */
const pageWhen = async (body, what, args = []) => (await waitFor(() => ff.exec(body, args), { timeoutMs: STEP_TIMEOUT_MS, what })).value;

/** Number of visits Firefox itself records for a URL (chrome context, Places database). */
async function firefoxVisits(u) {
  await ff.send('Marionette:SetContext', { value: 'chrome' });
  try {
    return await ff.exec(`
      const info = await PlacesUtils.history.fetch(arguments[0], { includeVisits: true });
      return info ? info.visits.length : 0;`, [u]);
  } finally {
    await ff.send('Marionette:SetContext', { value: 'content' });
  }
}
/** Polls Firefox's history until the URL has `n` visits; returns the last count seen. */
async function firefoxVisitsWhen(u, n) {
  let last;
  try {
    await waitFor(async () => (last = await firefoxVisits(u)) === n, { timeoutMs: STEP_TIMEOUT_MS, what: `${n} visits of ${u}` });
  } catch (e) {
    console.log(`  note: ${e.message}`);
  }
  return last;
}

/** Whether the extension's content index (IndexedDB `pages`) holds `u`. Must run in an extension page. */
const isIndexed = (u) => ff.exec(`
  const db = await new Promise((ok, ko) => { const r = indexedDB.open('firehistory'); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
  try {
    if (!db.objectStoreNames.contains('pages')) return false;
    return await new Promise((ok, ko) => { const r = db.transaction('pages').objectStore('pages').get(arguments[0]); r.onsuccess = () => ok(!!r.result); r.onerror = () => ko(r.error); });
  } finally { db.close(); }`, [u]);

const currentHandle = async () => {
  const h = await ff.send('WebDriver:GetWindowHandle');
  return h?.value ?? h;
};

/** Opens the history page in a new tab (a fresh page instance), switches to it and waits for its first render. */
const openHistoryTab = async () => {
  await ff.send('Marionette:SetContext', { value: 'chrome' });
  await ff.exec(`
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    win.gBrowser.selectedTab = win.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`, [HISTORY_URL]);
  await ff.send('Marionette:SetContext', { value: 'content' });
  const handles = await ff.send('WebDriver:GetWindowHandles');
  await ff.send('WebDriver:SwitchToWindow', { handle: handles.at(-1) });
  await pageWhen(`return document.readyState === 'complete' && /\\d+ (page|visite)/.test(document.getElementById('count')?.textContent ?? '');`, 'history page first render');
  return handles.at(-1);
};

try {
  // Allow the add-on in private windows, as the user does with "Executer dans les fenetres privees"
  // (a temporary add-on is not allowed there by default): without it the private-browsing check below
  // would pass without the guard ever being exercised.
  await ff.send('Marionette:SetContext', { value: 'chrome' });
  await ff.exec(`
    const { ExtensionPermissions } = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
    await ExtensionPermissions.add(arguments[0], { permissions: ['internal:privateBrowsingAllowed'], origins: [] });`, [ADDON_ID]);
  await ff.send('Marionette:SetContext', { value: 'content' });
  const installed = await ff.send('Addon:Install', { path: DIST, temporary: true });
  check('extension installs as a temporary add-on', installed?.value === ADDON_ID, JSON.stringify(installed));

  // A history page tab is used as a probe of the extension database while the test pages are visited.
  const navTab = await currentHandle();
  const probeTab = await openHistoryTab();
  const visit = async (path) => {
    await ff.send('WebDriver:SwitchToWindow', { handle: navTab });
    await ff.send('WebDriver:Navigate', { url: url(path) });
    // The content script runs at document_idle, then the background writes IndexedDB: wait for the row.
    await ff.send('WebDriver:SwitchToWindow', { handle: probeTab });
    await waitFor(() => isIndexed(url(path)), { timeoutMs: STEP_TIMEOUT_MS, what: `${path} in the content index` });
  };
  for (const path of ['/alpha', '/beta', '/alpha']) await visit(path);
  check('Firefox recorded the visits', (await firefoxVisitsWhen(url('/alpha'), 2)) === 2);

  await openHistoryTab();
  let s = await stateWhen((x) => x.titles.includes('Page Alpha') && x.titles.includes('Page Beta') && /^[1-9]\d* pages index/.test(x.index) && x.descs.length > 0, 'initial list');
  check('history page lists the visited pages', s.titles.includes('Page Alpha') && s.titles.includes('Page Beta'), s.count);
  check('content index captured the pages', /^[1-9]\d* pages index/.test(s.index), s.index);
  check('meta description is shown', s.descs.includes('Description alpha pour le test'));

  const search = async (text, pred) => {
    await ff.exec(`const i = document.getElementById('search'); i.value = arguments[0]; i.dispatchEvent(new Event('input'));`, [text]);
    return stateWhen(pred, `search "${text}"`);
  };
  const only = (t) => (x) => x.titles.length === 1 && x.titles[0] === t;
  s = await search('quasarlexique', only('Page Alpha'));
  check('search finds a word present only in page content', only('Page Alpha')(s), JSON.stringify(s.titles));
  s = await search('page beta', only('Page Beta'));
  check('search on title still works', only('Page Beta')(s), JSON.stringify(s.titles));
  s = await search('site:localhost', (x) => x.titles.length === 2);
  check('site: filter', s.titles.length === 2, JSON.stringify(s.titles));
  await search('page beta', only('Page Beta'));
  const clearShown = await ff.exec(`return !document.getElementById('clearSearch').hidden;`);
  await ff.exec(`document.getElementById('clearSearch').click();`);
  s = await stateWhen((x) => x.titles.length === 2, 'search cleared');
  const cleared = await ff.exec(`return { value: document.getElementById('search').value, hidden: document.getElementById('clearSearch').hidden };`);
  check('search clear button empties the search', clearShown && cleared.value === '' && cleared.hidden && s.titles.length === 2, `${JSON.stringify(cleared)} ${s.count}`);

  // Clicking a page's visit count shows only that page with all its visits.
  await ff.exec(`
    const row = [...document.querySelectorAll('.row.item')].find((r) => r.querySelector('.title').textContent === 'Page Alpha');
    row.querySelector('button.visits').click();`);
  s = await stateWhen((x) => x.focusShown && x.titles.length === 2 && x.titles.every((t) => t === 'Page Alpha'), 'single-page view');
  const focus = await ff.exec(`return { shown: !document.getElementById('focusBar').hidden, title: document.getElementById('focusTitle').textContent };`);
  if (process.env.E2E_SCREENSHOT) {
    const png = await ff.send('WebDriver:TakeScreenshot', { full: false });
    (await import('node:fs')).writeFileSync(process.env.E2E_SCREENSHOT, Buffer.from(png.value, 'base64'));
  }
  check('visit count opens the single-page view with all its visits',
    focus.shown && focus.title === 'Page Alpha' && s.titles.length === 2 && s.titles.every((t) => t === 'Page Alpha'), `${JSON.stringify(focus)} ${s.count}`);
  await ff.exec(`document.getElementById('focusClose').click();`);
  s = await stateWhen((x) => !x.focusShown && x.titles.length === 2 && x.count === '2 pages', 'single-page view closed');
  check('closing the single-page view restores the list', s.titles.length === 2 && s.count === '2 pages', s.count);

  await ff.exec(`document.querySelector('[data-mode="visits"]').click();`);
  s = await stateWhen((x) => x.titles.filter((t) => t === 'Page Alpha').length === 2, 'visits mode');
  check('visits mode shows one row per visit', s.titles.filter((t) => t === 'Page Alpha').length === 2, s.count);

  // Visits are saved in IndexedDB: a new opening of the page shows them without calling getVisits
  // again (the "Chargement des visites" progress line is only shown while URLs are fetched).
  let savedVisits;
  try {
    savedVisits = await pageWhen(`
      const db = await new Promise((ok, ko) => { const r = indexedDB.open('firehistory'); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
      const all = await new Promise((ok) => { const r = db.transaction('visits').objectStore('visits').getAll(); r.onsuccess = () => ok(r.result); });
      db.close();
      const v = all.map((r) => r.times.length).sort().join(',');
      return v === '1,2' && v;`, 'visits saved in the extension database');
  } catch (e) {
    savedVisits = e.message;
  }
  check('visits are saved in the extension database', savedVisits === '1,2', savedVisits);
  await ff.exec(`document.querySelector('[data-mode="urls"]').click();`);
  await stateWhen((x) => x.count === '2 pages', 'pages mode');
  await openHistoryTab();
  await ff.exec(`
    window.__fetchedVisits = false;
    const p = document.getElementById('progress');
    new MutationObserver(() => { if (p.textContent.includes('Chargement des visites')) window.__fetchedVisits = true; })
      .observe(p, { childList: true, characterData: true, subtree: true });
    document.querySelector('[data-mode="visits"]').click();`);
  s = await stateWhen((x) => x.progressHidden && x.titles.length === 3 && x.titles.filter((t) => t === 'Page Alpha').length === 2, 'reopened page in visits mode');
  const refetched = await ff.exec(`return window.__fetchedVisits;`);
  check('reopened page shows the saved visits without refetching them',
    refetched === false && s.titles.filter((t) => t === 'Page Alpha').length === 2 && s.titles.length === 3, `refetched=${refetched} ${s.count}`);

  await ff.exec(`const d = document.getElementById('fromDate'); d.value = '2001-01-01'; d.dispatchEvent(new Event('change'));`);
  s = await stateWhen((x) => x.titles.length === 0, '"from" date filter');
  check('a "from" date alone filters on that day only', s.titles.length === 0, s.count);
  await ff.exec(`document.getElementById('quick').querySelector('[data-quick="today"]').click();`);
  s = await stateWhen((x) => x.titles.length === 3, '"today" filter');
  check('"Aujourd\'hui" shows today\'s visits', s.titles.length === 3, s.count);
  await ff.exec(`document.getElementById('reset').click(); document.querySelector('[data-mode="urls"]').click();`);
  await stateWhen((x) => x.count === '2 pages' && x.titles.length === 2, 'filters reset, pages mode');

  // Select Page Beta and delete it through the UI.
  await ff.exec(`
    const row = [...document.querySelectorAll('.row.item')].find((r) => r.querySelector('.title').textContent === 'Page Beta');
    row.querySelector('input.sel').click();
    document.getElementById('delete').click();`);
  let dialog;
  try {
    dialog = await pageWhen(`return document.getElementById('confirm').open && document.getElementById('confirmTitle').textContent;`, 'delete confirmation');
  } catch (e) {
    dialog = e.message;
  }
  check('delete asks for confirmation', typeof dialog === 'string' && dialog.includes('cette page'), String(dialog));
  await ff.exec(`document.getElementById('confirmOk').click();`);
  s = await stateWhen((x) => !x.titles.includes('Page Beta') && x.titles.includes('Page Alpha'), 'Page Beta deleted');
  check('deleted page is gone from the list', !s.titles.includes('Page Beta') && s.titles.includes('Page Alpha'), JSON.stringify(s.titles));
  check('deleted page is gone from Firefox history', (await firefoxVisitsWhen(url('/beta'), 0)) === 0);
  check('other pages are kept in Firefox history', (await firefoxVisits(url('/alpha'))) === 2);

  // "Supprimer cette page" in the single-page view deletes the page with all its visits.
  await ff.exec(`
    const row = [...document.querySelectorAll('.row.item')].find((r) => r.querySelector('.title').textContent === 'Page Alpha');
    row.querySelector('button.visits').click();`);
  await stateWhen((x) => x.focusShown, 'single-page view');
  await ff.exec(`document.getElementById('focusDelete').click();`);
  let focusDialog;
  try {
    focusDialog = await pageWhen(`return document.getElementById('confirm').open && document.getElementById('confirmText').textContent;`, 'single-page delete confirmation');
  } catch (e) {
    focusDialog = e.message;
  }
  check('single-page delete asks for confirmation with the visit count', typeof focusDialog === 'string' && focusDialog.includes('Ses 2 visites'), String(focusDialog));
  await ff.exec(`document.getElementById('confirmOk').click();`);
  s = await stateWhen((x) => !x.focusShown && !x.titles.includes('Page Alpha'), 'single-page delete done');
  check('single-page delete returns to the list without the page', !s.focusShown && !s.titles.includes('Page Alpha'), `${!s.focusShown} ${JSON.stringify(s.titles)}`);
  check('single-page delete removes the page from Firefox history', (await firefoxVisitsWhen(url('/alpha'), 0)) === 0);

  // Private browsing: a page visited in a private window must never reach the content index
  // (guard `sender.tab.incognito` in src/background/index.ts). To make the check meaningful, it proves
  // that the content script did run in the private tab (its message reaches this extension page with
  // `incognito: true`), and that a normal page visited afterwards is indexed, before asserting the absence.
  const historyTab = await currentHandle();
  await ff.exec(`
    window.__fhMessages = [];
    browser.runtime.onMessage.addListener((m, sender) => {
      if (m && m.type === 'firehistory:page') window.__fhMessages.push({ url: String(m.url), incognito: !!(sender.tab && sender.tab.incognito) });
    });`);
  await ff.send('Marionette:SetContext', { value: 'chrome' });
  const privateAllowed = await ff.exec(`return WebExtensionPolicy.getByID(arguments[0])?.privateBrowsingAllowed ?? null;`, [ADDON_ID]);
  check('extension is allowed in private windows', privateAllowed === true, String(privateAllowed));
  await ff.exec(`Services.wm.getMostRecentWindow('navigator:browser').OpenBrowserWindow({ private: true });`);
  const privateTabOpened = await waitFor(() => ff.exec(`
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule('resource://gre/modules/PrivateBrowsingUtils.sys.mjs');
    const pw = [...Services.wm.getEnumerator('navigator:browser')].find((w) => PrivateBrowsingUtils.isWindowPrivate(w));
    if (!pw || !pw.gBrowser || pw.document.readyState !== 'complete') return false;
    const tab = pw.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    pw.gBrowser.selectedTab = tab;
    return PrivateBrowsingUtils.isBrowserPrivate(tab.linkedBrowser);`, [url('/private')]), { timeoutMs: STEP_TIMEOUT_MS, what: 'private window ready' });
  await ff.send('Marionette:SetContext', { value: 'content' });
  check('a private window opens the test page', privateTabOpened.value === true);
  let privateMsg;
  try {
    privateMsg = (await waitFor(() => ff.exec(`return window.__fhMessages.find((m) => m.url === arguments[0]) ?? false;`, [url('/private')]),
      { timeoutMs: STEP_TIMEOUT_MS, what: 'content script message from the private tab' })).value;
  } catch (e) {
    privateMsg = { error: e.message };
  }
  check('content script ran in the private tab and its message reached the extension', privateMsg?.incognito === true, JSON.stringify(privateMsg));
  await ff.send('WebDriver:SwitchToWindow', { handle: navTab });
  await ff.send('WebDriver:Navigate', { url: url('/gamma') });
  await ff.send('WebDriver:SwitchToWindow', { handle: historyTab });
  let controlIndexed;
  try {
    controlIndexed = (await waitFor(() => isIndexed(url('/gamma')), { timeoutMs: STEP_TIMEOUT_MS, what: '/gamma in the content index' })).value;
  } catch (e) {
    controlIndexed = e.message;
  }
  check('a normal page visited after the private one is indexed', controlIndexed === true, String(controlIndexed));
  const privateIndexed = await isIndexed(url('/private'));
  check('the private-window page is never indexed', privateIndexed === false, String(privateIndexed));
} catch (err) {
  check('e2e run completed', false, err.message);
} finally {
  await ff.close();
  server.close();
}

console.log(failures.length ? `RESULT: FAIL (${failures.length})` : 'RESULT: PASS');
process.exit(failures.length ? 1 : 0);
