/**
 * @vitest-environment happy-dom
 *
 * Crawler-tab settings: crawl staleness threshold, the historical-mining
 * checkbox, and automatic login. Kept apart from optionsPage.test.js because
 * every setupOptions() leaves a DOMContentLoaded listener on the shared
 * document, and earlier ones overwrite later seeded values — so one setup here.
 * Helpers are copied from optionsPage.test.js.
 */
const fs = require('fs');
const path = require('path');
const { loadScripts } = require('./helpers/load-global.js');
const { createChromeMock } = require('./helpers/chrome-mock.js');

const EXT_DIR = path.resolve(__dirname, '..');

function bodyMarkup(htmlFile) {
  const html = fs.readFileSync(path.join(EXT_DIR, htmlFile), 'utf8');
  const start = html.indexOf('<body>') + '<body>'.length;
  const scriptIdx = html.indexOf('<script', start);
  const end = scriptIdx !== -1 ? scriptIdx : html.indexOf('</body>', start);
  return html.slice(start, end);
}

/** Yield enough macrotasks for chained async crypto (PBKDF2) work to settle. */
async function settle(n = 25) {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
}

/**
 * Poll until `predicate()` is truthy, or `timeout` elapses. Deterministic
 * replacement for a fixed macrotask count: async PBKDF2 + storage writes take a
 * variable number of ticks under parallel CPU contention, so a fixed settle(25)
 * races and flakes. Waiting on the actual completion condition does not.
 */
async function waitUntil(predicate, { timeout = 5000, interval = 5 } = {}) {
  const start = Date.now();
  for (;;) {
    let ok = false;
    try { ok = await predicate(); } catch (_) { ok = false; }
    if (ok) return true;
    if (Date.now() - start >= timeout) return false;
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Wait until the Save handler has finished (it always sets a success/error status). */
async function waitForStatus() {
  await waitUntil(() => {
    const c = el('status').className || '';
    return c.includes('success') || c.includes('error');
  });
}

async function setupOptions(seed = {}, chromeOverride) {
  document.body.innerHTML = bodyMarkup('options.html');
  const chrome = chromeOverride || createChromeMock(seed);
  global.chrome = chrome;
  // chrome.identity is referenced by some handlers; stub minimally so script eval
  // (which only *registers* those handlers) and any later calls don't explode.
  chrome.identity = chrome.identity || { getRedirectURL: () => 'https://x/', launchWebAuthFlow() {} };
  const { ctx } = loadScripts(['config.js', 'security.js', 'options.js'], { window, chrome });
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await settle();
  return { ctx, chrome };
}

function el(id) {
  return document.getElementById(id);
}

describe('options.js — crawl evidence settings', () => {
  test('saved values load, and the staleness threshold saves clamped', async () => {
    const { chrome } = await setupOptions({ llmProvider: 'openai', kgStalenessDays: 30, enableHistoricalMining: false });
    expect(el('kgStalenessDays').value).toBe('30');
    expect(el('enableHistoricalMining').checked).toBe(false);

    el('apiKey').value = 'sk-abcdefghij1234567890';
    el('kgStalenessDays').value = '9999';
    el('saveBtn').dispatchEvent(new window.Event('click'));
    await waitForStatus();
    const saved = await chrome.storage.sync.get(['kgStalenessDays', 'enableHistoricalMining']);
    expect(saved.kgStalenessDays).toBe(365);
    expect(saved.enableHistoricalMining).toBe(false);
  });
});

describe('options-crawler-login.js — automatic login settings', () => {
  const login = require('../options-crawler-login.js');
  const VALID = {
    crawlerLoginEnabled: true,
    crawlerLoginUrl: 'https://app.example.com/login',
    crawlerLoginUsernameSelector: '#email',
    crawlerLoginPasswordSelector: '#password',
    crawlerLoginUsername: 'qa@example.com',
    crawlerLoginPassword: 'pw',
  };

  test('nothing is required while automatic login is off', () => {
    expect(login.validate({ crawlerLoginEnabled: false })).toEqual([]);
  });

  test('a complete https config is valid', () => {
    expect(login.validate(VALID)).toEqual([]);
  });

  test('plain http is rejected except for localhost', () => {
    expect(login.validate({ ...VALID, crawlerLoginUrl: 'http://app.example.com/login' }).join()).toMatch(/https/);
    expect(login.validate({ ...VALID, crawlerLoginUrl: 'http://localhost:3000/login' })).toEqual([]);
  });

  test('missing selectors or credentials are reported', () => {
    const errors = login.validate({ ...VALID, crawlerLoginPasswordSelector: '', crawlerLoginPassword: '' });
    expect(errors.join()).toMatch(/Password field selector/);
    expect(errors.join()).toMatch(/Password is required/);
  });

  test('saving encrypts the username and password', async () => {
    document.body.innerHTML = bodyMarkup('options.html');
    const chrome = createChromeMock({});
    global.chrome = chrome;
    loadScripts(['config.js', 'security.js', 'options-crawler-login.js'], { window, chrome });
    for (const [k, v] of Object.entries(VALID)) {
      if (k === 'crawlerLoginEnabled') el(k).checked = v; else el(k).value = v;
    }
    await window.CrawlerLoginSettings.save();
    const saved = await chrome.storage.sync.get(Object.keys(VALID));
    expect(saved.crawlerLoginEnabled).toBe(true);
    expect(saved.crawlerLoginUrl).toBe(VALID.crawlerLoginUrl);
    expect(saved.crawlerLoginPassword).toMatch(/^enc:/);
    expect(saved.crawlerLoginUsername).toMatch(/^enc:/);
  });
});
