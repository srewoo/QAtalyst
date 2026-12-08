/**
 * jirashastra-connector.js — optional JiraShastra backend (plan Phase 5).
 *
 * QAtalyst has no backend of its own. A team that runs JiraShastra-MCP can
 * connect it here to get evidence a browser extension cannot gather, and a
 * destination it cannot write to:
 *   existing coverage — confirmed MT QA Hub cases ranked for this ticket
 *                       (test_cases_query mode=search), used by the gate so a
 *                       generated test that duplicates one is rejected, naming it
 *   push              — the reviewed suite to MT Test Studio
 *                       (push_to_test_management), idempotent per suite
 *
 * Off by default. Uses JiraShastra's protocol-neutral run API:
 *   POST /v1/runs {operation, input} → 202 {runId, pollUri}
 *   GET  /v1/runs/:id → {status, result: {content: [{type:'text', text}]}}
 * Auth: `Authorization: Bearer <MCP_API_KEY>` when the server sets one.
 * Contract read from apps/mcp-server/src/runs/run-api.ts and its test.
 *
 * Every failure is returned as a reason, never thrown into generation.
 */
(function () {

const POLL_MS = 1500;
const TERMINAL = new Set(['succeeded', 'failed', 'needs_reconciliation', 'cancelled']);
const TYPE = { positive: 'positive', negative: 'negative', edge: 'edge-case', regression: 'regression',
  integration: 'integration', security: 'security', accessibility: 'ui', performance: 'performance' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const trimSlash = (s) => String(s || '').replace(/\/+$/, '');

function client(settings = {}, { fetchImpl = (typeof fetch === 'function' ? fetch : null), pollMs = POLL_MS } = {}) {
  if (!settings.enableJirashastra || !settings.jirashastraUrl || !fetchImpl) return null;
  const base = trimSlash(settings.jirashastraUrl);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (settings.jirashastraApiKey) headers.Authorization = `Bearer ${settings.jirashastraApiKey}`;
  if (settings.jirashastraTenant) headers['x-tenant-id'] = settings.jirashastraTenant;

  async function call(path, init) {
    let resp;
    try { resp = await fetchImpl(`${base}${path}`, { headers, ...init }); }
    catch (e) { throw new Error(`could not reach JiraShastra at ${base} (${e.message})`); }
    if (resp.status === 401) throw new Error('JiraShastra refused the API key (HTTP 401)');
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(`JiraShastra returned HTTP ${resp.status}${body.error ? `: ${body.error}` : ''}`);
    return body;
  }

  /** Start an operation and wait for its terminal record. */
  async function run(operation, input, { timeoutMs = 90000 } = {}) {
    const accepted = await call('/v1/runs', { method: 'POST', body: JSON.stringify({ operation, input }) });
    if (!accepted.runId) throw new Error('JiraShastra accepted the run but returned no run id');
    const end = Date.now() + timeoutMs;
    for (;;) {
      const rec = await call(`/v1/runs/${encodeURIComponent(accepted.runId)}`, { method: 'GET' });
      if (TERMINAL.has(rec.status)) {
        const text = ((rec.result && rec.result.content) || []).filter(c => c && c.type === 'text').map(c => c.text).join('\n');
        return { status: rec.status, text, runId: accepted.runId, error: rec.error || null };
      }
      if (Date.now() > end) throw new Error(`JiraShastra ${operation} did not finish within ${Math.round(timeoutMs / 1000)}s (run ${accepted.runId})`);
      await sleep(pollMs);
    }
  }
  return { run, base };
}

/** Cases from a tool's text output: JSON when it is JSON, else "ID — title" lines. */
function parseCases(text) {
  const out = [];
  const visit = (v) => {
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (!v || typeof v !== 'object') return;
    const title = v.title || v.name;
    if (typeof title === 'string' && title.trim()) {
      out.push({ id: String(v.rerunCaseId || v.global_id || v.caseId || v.id || ''), title: title.trim(),
        expected_result: v.expectedResult || v.expected_result || '', steps: Array.isArray(v.steps) ? v.steps.map(s => (s && s.action) || String(s)) : [] });
      return;
    }
    Object.values(v).forEach(visit);
  };
  try { visit(JSON.parse(text)); } catch (_) {
    for (const m of String(text || '').matchAll(/^\s*(?:[-*]|\d+[.)])?\s*\[?((?:TC|C|MT)-?\d+)\]?\s*[:—–-]\s*(.{8,200})$/gim)) {
      out.push({ id: m[1], title: m[2].trim(), expected_result: '', steps: [] });
    }
  }
  return out;
}

/** Confirmed MT QA Hub cases ranked for this ticket, tagged as existing suite. */
async function fetchExistingCoverage(c, ticketData) {
  const t = ticketData || {};
  const query = String(t.summary || t.title || '').slice(0, 200);
  if (!query) return { ok: false, cases: [], reason: 'ticket has no summary to search with' };
  const r = await c.run('test_cases_query', { mode: 'search', query, topK: 25 });
  if (r.status !== 'succeeded') return { ok: false, cases: [], reason: `search ended ${r.status}${r.error ? `: ${r.error}` : ''}` };
  const cases = parseCases(r.text).map(x => ({ ...x, _source: 'jirashastra' }));
  return { ok: true, cases, reason: cases.length ? null : 'no matching confirmed cases' };
}

/** QAtalyst test → JiraShastra TestCase (packages/shared-types test-case.types.ts). */
function toJiraShastraCase(tc, i, issueKey) {
  const cat = String(tc.category || 'positive').toLowerCase();
  const steps = (Array.isArray(tc.steps) ? tc.steps : String(tc.steps || '').split('\n')).map(s => String(s).trim()).filter(Boolean);
  const priority = /^P[0-3]$/.test(String(tc.priority || '').toUpperCase()) ? String(tc.priority).toUpperCase() : 'P2';
  // Accessibility has no JiraShastra type of its own: it travels as 'ui' + its tag.
  const tags = ['qatalyst', cat, issueKey].filter(Boolean);
  if (/<TBD/.test(`${tc.expected_result || ''} ${steps.join(' ')}`)) tags.push('needs-input');
  return {
    id: String(tc.id || `QAT-${i + 1}`),
    title: String(tc.title || '').slice(0, 250),
    type: TYPE[cat] || 'positive',
    priority,
    storyReference: (tc._proposedFor && String(tc._proposedFor.focus || '').replace(/^Acceptance criterion:\s*/i, '')) || undefined,
    preconditions: tc.preconditions || undefined,
    steps: steps.map((action, k) => ({ step: k + 1, action, expectedResult: k === steps.length - 1 ? String(tc.expected_result || '') : '' })),
    expectedResult: String(tc.expected_result || tc.expectedResult || ''),
    testData: tc.test_data || undefined,
    tags,
    rationale: tc.rationale || undefined
  };
}

/** Stable key so pushing the same suite twice does not create duplicates. */
function idempotencyKey(issueKey, cases) {
  let h = 0x811c9dc5;
  const s = `${issueKey}|${cases.map(c => `${c.title}|${c.expectedResult}`).join('||')}`;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `qatalyst-${issueKey}-${(h >>> 0).toString(16)}`;
}

/** Push a reviewed suite to MT Test Studio through JiraShastra. */
async function pushSuite(c, { ticketData, tests }) {
  const issueKey = ticketData && ticketData.key;
  if (!issueKey) return { ok: false, reason: 'no ticket key' };
  const testCases = (tests || []).map((t, i) => toJiraShastraCase(t, i, issueKey));
  const key = idempotencyKey(issueKey, testCases);
  const r = await c.run('push_to_test_management', {
    issueKey, issueTitle: String(ticketData.summary || ticketData.title || issueKey).slice(0, 250),
    issueDescription: String(ticketData.description || '').slice(0, 4000), testCases, idempotencyKey: key
  }, { timeoutMs: 180000 });
  return { ok: r.status === 'succeeded', status: r.status, message: r.text.slice(0, 2000), runId: r.runId, pushed: testCases.length, idempotencyKey: key };
}

const SETTING_KEYS = ['enableJirashastra', 'jirashastraUrl', 'jirashastraApiKey', 'jirashastraTenant'];

/** Connector settings, read and decrypted in the worker (never via the page). */
async function loadSettings(base = {}) {
  const out = { ...base };
  try {
    const stored = await chrome.storage.sync.get(SETTING_KEYS);
    for (const k of SETTING_KEYS) {
      if (out[k] != null || stored[k] == null) continue;
      out[k] = k === 'jirashastraApiKey' && typeof securityManager !== 'undefined'
        ? await securityManager.decryptApiKeyFromStorage(stored[k]) : stored[k];
    }
  } catch (e) { console.warn('[JiraShastra] settings unavailable:', e.message); }
  return out;
}

const api = { client, loadSettings, SETTING_KEYS, parseCases, fetchExistingCoverage, toJiraShastraCase, idempotencyKey, pushSuite };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.JiraShastraConnector = api;
})();
