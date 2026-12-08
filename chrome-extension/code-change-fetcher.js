/**
 * code-change-fetcher.js — fetch the diffs a ticket links to and turn them into
 * regression evidence for the planner.
 *
 * Sources of links: the ticket text (code-links.js), the issue's Jira web links,
 * and the Jira development panel (best effort: an undocumented endpoint, so its
 * failure is logged, not reported). Diffs come from the GitHub and GitLab REST
 * APIs.
 *
 * Credential rule: a token is sent ONLY to the host it was configured for
 * (api.github.com or the configured GitHub Enterprise host; the configured
 * GitLab host). A link to any other host is fetched without credentials, so a
 * URL planted in a ticket can never collect a token.
 *
 * Every link that cannot be read becomes a gap with a reason, so a run that saw
 * no code says so instead of looking complete.
 *
 * Service-worker module; `fetchImpl` is injectable for tests.
 */
(function () {

const MAX_FILES_PER_CHANGE = 150;
const MAX_TOTAL_FILES = 300;
const EXCERPT_CHARS = 6000;
const TIMEOUT_MS = 15000;

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
/** Sibling module from the worker global, or via require under tests. */
const dep = (name, file) => (typeof self !== 'undefined' && self[name]) || (typeof require === 'function' ? require(file) : null);
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch (_) { return ''; } };

function signalFor(outer) {
  const t = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
  if (outer && t && AbortSignal.any) return AbortSignal.any([outer, t]);
  return outer || t;
}

async function getJSON(fetchImpl, url, headers, signal) {
  let resp;
  try {
    resp = await fetchImpl(url, { headers, signal: signalFor(signal) });
  } catch (e) {
    throw new Error(`could not reach ${hostOf(url)} (${e.message}). If this is a self-hosted server, save its URL in Advanced Settings → Integrations to grant site access`);
  }
  if (resp.status === 401 || resp.status === 403) throw new Error(`${hostOf(url)} refused access (HTTP ${resp.status}): add or check the token in Advanced Settings → Integrations`);
  if (resp.status === 404) throw new Error(`not found on ${hostOf(url)} (HTTP 404): the change does not exist or the token cannot see this repository`);
  if (!resp.ok) throw new Error(`${hostOf(url)} returned HTTP ${resp.status}`);
  return resp.json();
}

/** API base and headers for a reference, sending a token only to its own host. */
function apiFor(ref, settings) {
  const s = settings || {};
  if (ref.host === 'github') {
    const isDotCom = hostOf(ref.origin) === 'github.com';
    const ghe = trimSlash(s.githubEnterpriseUrl);
    const base = isDotCom ? 'https://api.github.com' : `${trimSlash(ref.origin)}/api/v3`;
    const tokenHost = isDotCom || (ghe && hostOf(ghe) === hostOf(ref.origin));
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (tokenHost && s.githubToken) headers.Authorization = `Bearer ${s.githubToken}`;
    return { base, headers, authed: !!headers.Authorization };
  }
  const configured = trimSlash(s.gitlabBaseUrl || 'https://gitlab.com');
  const headers = {};
  if (s.gitlabToken && hostOf(configured) === hostOf(ref.origin)) headers['PRIVATE-TOKEN'] = s.gitlabToken;
  return { base: `${trimSlash(ref.origin)}/api/v4`, headers, authed: !!headers['PRIVATE-TOKEN'] };
}

const countLines = (diff, sign) => String(diff || '').split('\n').filter(l => l[0] === sign).length;
const fromGitlab = (d) => ({
  path: d.new_path || d.old_path, patch: d.diff || '',
  status: d.new_file ? 'added' : d.deleted_file ? 'removed' : d.renamed_file ? 'renamed' : 'modified',
  additions: countLines(d.diff, '+'), deletions: countLines(d.diff, '-')
});
const fromGithub = (f) => ({ path: f.filename, patch: f.patch || '', status: f.status, additions: f.additions, deletions: f.deletions });

async function fetchGithub(ref, api, fetchImpl, signal) {
  const repo = `${api.base}/repos/${ref.owner}/${ref.repo}`;
  if (ref.kind === 'pr') {
    const meta = await getJSON(fetchImpl, `${repo}/pulls/${ref.id}`, api.headers, signal);
    const files = [];
    for (let page = 1; page <= 3 && files.length < MAX_FILES_PER_CHANGE; page++) {
      const batch = await getJSON(fetchImpl, `${repo}/pulls/${ref.id}/files?per_page=100&page=${page}`, api.headers, signal);
      files.push(...batch.map(fromGithub));
      if (batch.length < 100) break;
    }
    return { title: meta.title || '', state: meta.merged_at ? 'merged' : meta.state, files };
  }
  const path = ref.kind === 'commit' ? `commits/${ref.id}` : `compare/${encodeURIComponent(ref.base)}...${encodeURIComponent(ref.head)}`;
  const doc = await getJSON(fetchImpl, `${repo}/${path}`, api.headers, signal);
  const title = ref.kind === 'commit' ? String((doc.commit && doc.commit.message) || '').split('\n')[0] : `${ref.base}...${ref.head}`;
  return { title, state: null, files: (doc.files || []).map(fromGithub) };
}

async function fetchGitlab(ref, api, fetchImpl, signal) {
  const proj = `${api.base}/projects/${encodeURIComponent(ref.project)}`;
  if (ref.kind === 'mr') {
    const meta = await getJSON(fetchImpl, `${proj}/merge_requests/${ref.id}`, api.headers, signal);
    let diffs;
    try {
      diffs = await getJSON(fetchImpl, `${proj}/merge_requests/${ref.id}/diffs?per_page=100`, api.headers, signal);
    } catch (_) {
      // GitLab before 15.7 has only the (now deprecated) /changes endpoint.
      diffs = (await getJSON(fetchImpl, `${proj}/merge_requests/${ref.id}/changes`, api.headers, signal)).changes || [];
    }
    return { title: meta.title || '', state: meta.state || null, files: diffs.map(fromGitlab) };
  }
  if (ref.kind === 'commit') {
    const meta = await getJSON(fetchImpl, `${proj}/repository/commits/${ref.id}`, api.headers, signal);
    const diffs = await getJSON(fetchImpl, `${proj}/repository/commits/${ref.id}/diff?per_page=100`, api.headers, signal);
    return { title: meta.title || '', state: null, files: diffs.map(fromGitlab) };
  }
  const doc = await getJSON(fetchImpl, `${proj}/repository/compare?from=${encodeURIComponent(ref.base)}&to=${encodeURIComponent(ref.head)}`, api.headers, signal);
  return { title: `${ref.base}...${ref.head}`, state: null, files: (doc.diffs || []).map(fromGitlab) };
}

/** Jira web links and development-panel pull requests for the ticket. */
async function fetchJiraLinks(ticketData, settings, fetchImpl, signal) {
  const base = trimSlash(settings && settings.jiraBaseUrl);
  const key = ticketData && ticketData.key;
  if (!base || !key || !settings.jiraEmail || !settings.jiraApiToken) return { remoteLinks: [], devPullRequests: [] };
  const headers = { Accept: 'application/json', Authorization: 'Basic ' + btoa(`${settings.jiraEmail}:${settings.jiraApiToken}`) };
  const out = { remoteLinks: [], devPullRequests: [] };
  try {
    const links = await getJSON(fetchImpl, `${base}/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`, headers, signal);
    out.remoteLinks = (links || []).map(l => ({ url: l.object && l.object.url, title: l.object && l.object.title })).filter(l => l.url);
  } catch (e) { console.warn('[CodeChange] Jira web links unavailable:', e.message); }
  try {
    const id = ticketData.id || (await getJSON(fetchImpl, `${base}/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary`, headers, signal)).id;
    for (const app of ['GitHub', 'GitLab']) {
      const dev = await getJSON(fetchImpl, `${base}/rest/dev-status/latest/issue/detail?issueId=${id}&applicationType=${app}&dataType=pullrequest`, headers, signal).catch(() => null);
      for (const d of (dev && dev.detail) || []) for (const pr of d.pullRequests || []) if (pr.url) out.devPullRequests.push({ url: pr.url, title: pr.name });
    }
  } catch (e) { console.warn('[CodeChange] Jira development panel unavailable:', e.message); }
  return out;
}

function patchExcerpt(files) {
  const ranked = files.filter(f => f.patch && !/(^|\/)(tests?|__tests__|spec)\//i.test(f.path) && !/\.(test|spec)\./i.test(f.path))
    .sort((a, b) => ((b.additions || 0) + (b.deletions || 0)) - ((a.additions || 0) + (a.deletions || 0)));
  let out = '';
  for (const f of ranked) {
    const chunk = `--- ${f.path}\n${f.patch.slice(0, 1500)}\n`;
    if (out.length + chunk.length > EXCERPT_CHARS) break;
    out += chunk;
  }
  return out;
}

const CODE_SETTING_KEYS = ['githubToken', 'githubEnterpriseUrl', 'gitlabToken', 'gitlabBaseUrl',
  'enableCodeContext', 'enableCodeImpactAnalysis'];
const CODE_SECRET_KEYS = ['githubToken', 'gitlabToken'];

/**
 * Repository settings, read and decrypted HERE in the worker: the tokens never
 * pass through the Jira page's content script. Values already on `settings` win.
 */
async function loadCodeSettings(settings) {
  const out = { ...settings };
  try {
    const stored = await chrome.storage.sync.get(CODE_SETTING_KEYS);
    for (const k of CODE_SETTING_KEYS) {
      if (out[k] != null || stored[k] == null) continue;
      out[k] = CODE_SECRET_KEYS.includes(k) && typeof securityManager !== 'undefined'
        ? await securityManager.decryptApiKeyFromStorage(stored[k]) : stored[k];
    }
  } catch (e) { console.warn('[CodeChange] repository settings unavailable:', e.message); }
  return out;
}

/**
 * @returns {Promise<{enabled, links, fetched, gaps, analysis, summaryText, vocabText, obligations}>}
 */
async function gatherCodeChanges(ticketData, baseSettings = {}, { callAI = null, fetchImpl = fetch, signal = null, loadSettings = loadCodeSettings } = {}) {
  const settings = await loadSettings(baseSettings);
  const result = { enabled: settings.enableCodeContext !== false, links: [], fetched: [], gaps: [],
    analysis: null, summaryText: '', vocabText: '', obligations: [] };
  if (!result.enabled) return result;
  const L = dep('CodeLinks', './code-links.js');
  const A = dep('CodeDiffAnalysis', './code-diff-analysis.js');
  const I = dep('CodeImpact', './code-impact.js');

  const jira = await fetchJiraLinks(ticketData, settings, fetchImpl, signal);
  const withLinks = { ...ticketData,
    remoteLinks: [...(ticketData.remoteLinks || []), ...jira.remoteLinks],
    devPullRequests: jira.devPullRequests };
  const githubHosts = settings.githubEnterpriseUrl ? [hostOf(settings.githubEnterpriseUrl)] : [];
  const { changes, unsupported } = L.extractGitLinks(withLinks, { githubHosts });
  result.links = changes.map(c => c.url);
  for (const u of unsupported) result.gaps.push({ source: 'code', url: u.url, reason: 'unsupported', detail: u.reason });
  if (!changes.length) return result;

  const files = new Map();
  for (const ref of changes) {
    if (files.size >= MAX_TOTAL_FILES) { result.gaps.push({ source: 'code', url: ref.url, reason: 'skipped', detail: `file limit (${MAX_TOTAL_FILES}) reached` }); continue; }
    const api = apiFor(ref, settings);
    try {
      const got = ref.host === 'github' ? await fetchGithub(ref, api, fetchImpl, signal) : await fetchGitlab(ref, api, fetchImpl, signal);
      for (const f of got.files.slice(0, MAX_FILES_PER_CHANGE)) {
        const prev = files.get(f.path);
        files.set(f.path, prev ? { ...prev, patch: `${prev.patch}\n${f.patch}`, additions: (prev.additions || 0) + (f.additions || 0), deletions: (prev.deletions || 0) + (f.deletions || 0) } : f);
      }
      result.fetched.push({ url: ref.url, kind: ref.kind, title: got.title, state: got.state, files: got.files.length });
    } catch (e) {
      result.gaps.push({ source: 'code', url: ref.url, reason: 'errored', detail: e.message });
    }
  }
  if (!files.size) return result;

  const list = [...files.values()];
  result.analysis = A.analyzeChange(list);
  result.summaryText = A.summarizeChange(result.analysis);
  result.vocabText = A.groundingVocabText(result.analysis);
  const deterministic = A.deterministicObligations(result.analysis);
  result.obligations = deterministic;

  if (I && callAI && settings.enableCodeImpactAnalysis !== false) {
    const acTexts = String(ticketData.acceptanceCriteria || ticketData.acceptance_criteria || '').split(/\n+/).filter(Boolean);
    const impact = await I.translateImpact({
      summaryText: result.summaryText, patchExcerpt: patchExcerpt(list), changedPaths: list.map(f => f.path),
      ticketData, existingTexts: [...acTexts, ...deterministic.map(o => o.text)], callAI, settings
    });
    if (impact.ran) result.obligations = [...deterministic, ...impact.obligations];
    else result.gaps.push({ source: 'code-impact', reason: 'unavailable', detail: impact.unavailableReason });
  }
  return result;
}

const api = { gatherCodeChanges, loadCodeSettings, CODE_SETTING_KEYS, CODE_SECRET_KEYS, apiFor, fetchGithub, fetchGitlab, fetchJiraLinks, patchExcerpt };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.CodeChangeFetcher = api;
})();
