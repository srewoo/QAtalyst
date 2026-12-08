/**
 * options-crawler-login.js — the Crawler tab's "Automatic login" section.
 *
 * CrawlerAuth (crawler-auth.js) could log in through a username/password form
 * before a crawl, but its config path (crawler.authentication.autoLogin) was set
 * by nothing, so it never ran. This module stores that config; the worker reads
 * it at crawl start (crawler-handlers.js: loadCrawlerAutoLogin).
 *
 * Username and password are sealed with the same scheme as every other secret
 * (security.js) and listed in key-vault.js so passphrase protection covers them.
 * SSO, MFA and CAPTCHA logins are out of scope — use "Use current login session".
 */
(function () {

const TEXT_FIELDS = ['crawlerLoginUrl', 'crawlerLoginUsernameSelector', 'crawlerLoginPasswordSelector',
  'crawlerLoginSubmitSelector', 'crawlerLoginSuccessPattern'];
const SECRET_FIELDS = ['crawlerLoginUsername', 'crawlerLoginPassword'];
const FLAG = 'crawlerLoginEnabled';
const MAX_TEXT = 500;

const $ = (id) => document.getElementById(id);
const val = (id) => (($(id) && $(id).value) || '').trim();

function setStatus(text, ok) {
  const el = $('crawlerLoginStatus');
  if (!el) return;
  el.textContent = text;
  el.style.color = ok ? '#15803d' : '#b91c1c';
}

/** https everywhere; plain http only for a server on this machine. Pure. */
function validLoginUrl(u) {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || (url.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname));
  } catch (_) { return false; }
}

/**
 * Validate the form values when automatic login is switched on. Pure.
 * @param {Object} v - field values keyed by storage key, plus crawlerLoginEnabled
 * @returns {string[]} problems; empty when valid or when login is disabled
 */
function validate(v) {
  if (!v[FLAG]) return [];
  const errors = [];
  if (!validLoginUrl(v.crawlerLoginUrl)) errors.push('Login page URL must be an https:// URL');
  if (!v.crawlerLoginUsernameSelector) errors.push('Username field selector is required');
  if (!v.crawlerLoginPasswordSelector) errors.push('Password field selector is required');
  if (!v.crawlerLoginUsername) errors.push('Username is required');
  if (!v.crawlerLoginPassword) errors.push('Password is required');
  for (const k of TEXT_FIELDS) {
    if ((v[k] || '').length > MAX_TEXT) errors.push(`${k} is longer than ${MAX_TEXT} characters`);
  }
  return errors;
}

async function vaultLocked() {
  if (typeof KeyVault === 'undefined') return false;
  const s = await KeyVault.status();
  return s.mode === 'passphrase' && !s.unlocked;
}

async function load() {
  if (!$(FLAG)) return;
  const stored = await chrome.storage.sync.get([FLAG, ...TEXT_FIELDS, ...SECRET_FIELDS]);
  $(FLAG).checked = stored[FLAG] === true;
  for (const k of TEXT_FIELDS) if ($(k)) $(k).value = stored[k] || '';
  if (await vaultLocked()) return; // fields stay empty; save() will not touch the stored secrets
  for (const k of SECRET_FIELDS) {
    if (!stored[k] || !$(k)) continue;
    try { $(k).value = await securityManager.decryptApiKeyFromStorage(stored[k]); } catch (_) { $(k).value = ''; }
  }
}

async function save() {
  if (!$(FLAG)) return;
  const values = { [FLAG]: !!$(FLAG).checked };
  for (const k of [...TEXT_FIELDS, ...SECRET_FIELDS]) values[k] = val(k);

  const locked = await vaultLocked();
  // With the vault locked the secret fields are blank by design; don't fail on them.
  const errors = validate(locked ? { ...values, crawlerLoginUsername: 'x', crawlerLoginPassword: 'x' } : values);
  if (errors.length) { setStatus(`Automatic login not saved: ${errors.join('; ')}.`, false); return; }

  const out = { [FLAG]: values[FLAG] };
  for (const k of TEXT_FIELDS) out[k] = values[k];
  const remove = [];
  if (!locked) {
    for (const k of SECRET_FIELDS) {
      if (values[k]) out[k] = await securityManager.encryptApiKeyForStorage(values[k]);
      else remove.push(k);
    }
  }
  await chrome.storage.sync.set(out);
  if (remove.length) await chrome.storage.sync.remove(remove);
  setStatus(values[FLAG] ? 'Automatic login saved; it runs at the start of the next crawl.' : '', true);
}

function wire() {
  const saveBtn = $('saveBtn');
  if (saveBtn) saveBtn.addEventListener('click', () => { save().catch(e => setStatus(`Automatic login not saved: ${e.message}`, false)); });
  load().catch(e => console.warn('Automatic login settings could not be loaded:', e.message));
}

const api = { load, save, validate, validLoginUrl, TEXT_FIELDS, SECRET_FIELDS, FLAG };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') {
  window.CrawlerLoginSettings = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
}
})();
