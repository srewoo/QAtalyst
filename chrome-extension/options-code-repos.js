/**
 * options-code-repos.js — Advanced Settings for code-aware regression and the
 * accuracy steps added by IMPROVEMENT_PLAN (each a checkbox in FLAGS).
 *
 * GitHub / GitHub Enterprise / GitLab access, used to read the pull and merge
 * requests a ticket links to (code-change-fetcher.js). Kept out of options.js:
 * it loads and saves its own keys on the shared Save button, and contributes its
 * API hosts to the one site-access prompt options.js raises (requestUserHostAccess).
 *
 * Tokens are sealed with the same scheme as every other key (security.js) and
 * are listed in key-vault.js, so passphrase protection covers them too.
 */
(function () {

const TEXT_FIELDS = ['githubEnterpriseUrl', 'gitlabBaseUrl', 'jirashastraUrl'];
// Free text, not URLs.
const PLAIN_FIELDS = ['jirashastraTenant'];
const SECRET_FIELDS = ['githubToken', 'gitlabToken', 'jirashastraApiKey'];
const FLAGS = ['enableCodeContext', 'enableCodeImpactAnalysis', 'enableTechniqueStep', 'rewriteInventedSpecifics', 'enableSuiteReviewer', 'enableRequirementExtraction', 'enableProviderEmbeddings',
  'enableDedupJudge', 'enableNegativeFloor', 'enableStoryAsks', 'enableTestLenses', 'enableJirashastra'];
// Flags that are OFF unless the user turns them on.
const DEFAULT_OFF = new Set(['enableProviderEmbeddings', 'enableJirashastra']);

const $ = (id) => document.getElementById(id);
const val = (id) => (($(id) && $(id).value) || '').trim();
const trimSlash = (s) => String(s || '').replace(/\/+$/, '');

function setStatus(text, ok) {
  const el = $('codeRepoStatus');
  if (!el) return;
  el.textContent = text;
  el.style.color = ok ? '#15803d' : '#b91c1c';
}

/** API URLs whose site access the Save / Test click must request. */
function hostUrls() {
  const urls = [];
  if (val('githubToken')) urls.push(val('githubEnterpriseUrl') || 'https://api.github.com');
  if (val('gitlabToken') || val('gitlabBaseUrl')) urls.push(val('gitlabBaseUrl') || 'https://gitlab.com');
  if ($('enableJirashastra') && $('enableJirashastra').checked && val('jirashastraUrl')) urls.push(val('jirashastraUrl'));
  return urls;
}

function validUrl(u) {
  if (!u) return true;
  try {
    const url = new URL(u);
    // https everywhere; plain http only for a server on this machine.
    return url.protocol === 'https:' || (url.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname));
  } catch (_) { return false; }
}

async function vaultLocked() {
  if (typeof KeyVault === 'undefined') return false;
  const s = await KeyVault.status();
  return s.mode === 'passphrase' && !s.unlocked;
}

async function load() {
  if (!$('githubToken')) return;
  const stored = await chrome.storage.sync.get([...TEXT_FIELDS, ...PLAIN_FIELDS, ...SECRET_FIELDS, ...FLAGS]);
  for (const k of [...TEXT_FIELDS, ...PLAIN_FIELDS]) if ($(k)) $(k).value = stored[k] || '';
  for (const k of FLAGS) if ($(k)) $(k).checked = DEFAULT_OFF.has(k) ? stored[k] === true : stored[k] !== false;
  if (await vaultLocked()) return; // fields stay empty; save() will not touch the stored tokens
  for (const k of SECRET_FIELDS) {
    if (!stored[k]) continue;
    try { $(k).value = await securityManager.decryptApiKeyFromStorage(stored[k]); } catch (_) { $(k).value = ''; }
  }
}

async function save() {
  if (!$('githubToken')) return;
  for (const k of TEXT_FIELDS) {
    if (!validUrl(val(k))) { setStatus(`${{ gitlabBaseUrl: 'GitLab URL', githubEnterpriseUrl: 'GitHub Enterprise URL', jirashastraUrl: 'JiraShastra URL' }[k]} must be an https:// URL (http:// only for localhost) — these settings were not saved.`, false); return; }
  }
  const out = {};
  for (const k of TEXT_FIELDS) out[k] = trimSlash(val(k));
  for (const k of PLAIN_FIELDS) out[k] = val(k).slice(0, 100);
  for (const k of FLAGS) if ($(k)) out[k] = !!$(k).checked;
  const remove = [];
  if (!(await vaultLocked())) {
    for (const k of SECRET_FIELDS) {
      if (!$(k)) continue;
      if (val(k)) out[k] = await securityManager.encryptApiKeyForStorage(val(k));
      else remove.push(k);
    }
  }
  await chrome.storage.sync.set(out);
  if (remove.length) await chrome.storage.sync.remove(remove);
}

/** Check each configured token against the provider's "who am I" endpoint. */
async function testConnections() {
  const results = [];
  if (val('githubToken')) {
    const ghe = trimSlash(val('githubEnterpriseUrl'));
    const api = ghe ? `${ghe}/api/v3` : 'https://api.github.com';
    try {
      const r = await fetch(`${api}/user`, { headers: { Authorization: `Bearer ${val('githubToken')}`, Accept: 'application/vnd.github+json' } });
      results.push(r.ok ? `GitHub: connected as ${(await r.json()).login}` : `GitHub: HTTP ${r.status}`);
    } catch (e) { results.push(`GitHub: ${e.message}`); }
  }
  if (val('gitlabToken')) {
    const base = trimSlash(val('gitlabBaseUrl') || 'https://gitlab.com');
    try {
      const r = await fetch(`${base}/api/v4/user`, { headers: { 'PRIVATE-TOKEN': val('gitlabToken') } });
      results.push(r.ok ? `GitLab: connected as ${(await r.json()).username}` : `GitLab: HTTP ${r.status}`);
    } catch (e) { results.push(`GitLab: ${e.message}`); }
  }
  if ($('enableJirashastra') && $('enableJirashastra').checked && val('jirashastraUrl')) {
    try {
      const r = await fetch(`${trimSlash(val('jirashastraUrl'))}/health`);
      results.push(r.ok ? `JiraShastra: connected (${(await r.json().catch(() => ({}))).status || 'ok'})` : `JiraShastra: HTTP ${r.status}`);
    } catch (e) { results.push(`JiraShastra: ${e.message}`); }
  }
  if (!results.length) { setStatus('No token entered. Public GitHub repositories work without one (60 requests per hour).', true); return; }
  setStatus(results.join(' · '), results.every(r => /connected/.test(r)));
}

function wire() {
  const saveBtn = $('saveBtn');
  if (saveBtn) saveBtn.addEventListener('click', () => { save().catch(e => setStatus(`Repository settings not saved: ${e.message}`, false)); });
  const testBtn = $('testCodeRepos');
  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      // Site access first, inside the click's user gesture.
      if (typeof HostPermissions !== 'undefined') {
        const { granted, origins } = await HostPermissions.requestHostAccess(hostUrls());
        if (!granted) { setStatus(`Site access was declined for ${origins.join(', ')}.`, false); return; }
      }
      testConnections();
    });
  }
  load().catch(e => console.warn('Repository settings could not be loaded:', e.message));
}

const api = { hostUrls, load, save, testConnections, validUrl, TEXT_FIELDS, PLAIN_FIELDS, SECRET_FIELDS, FLAGS };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') {
  window.CodeRepoSettings = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
}
})();
