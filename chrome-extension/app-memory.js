/**
 * app-memory.js — what running tests taught QAtalyst about an app (plan 4.1, 4.3).
 *
 * "Verify in app" proves more than the crawl can: a step either found its
 * control or did not, and a control found by its label has a stable selector
 * the crawl may not have recorded. That knowledge was shown once and thrown
 * away. It is now kept per app (keyed by host), with timestamps, and used:
 *   missingLabels  — labels a test named that the app did not have when run;
 *                    the next generation is told, and tests naming them flagged
 *   selectors      — label → stable selector (#id / data-testid) observed while
 *                    running; the Playwright export and the runner prefer them
 * Entries older than MAX_AGE_DAYS are dropped; each map is capped.
 *
 * Also stamps run results onto the tests themselves (applyRunResults), so a
 * test that passed in the app is graded `executed`, above `verified`.
 *
 * Pure except load/save, which take an injected storage area.
 */
(function () {

const MAX_AGE_DAYS = 90;
const MAX_ENTRIES = 300;
const DAY = 86400000;
const NOT_FOUND_RE = /could not find "([^"]+)"/i;

const key = (host) => `qatalyst_app_memory::${String(host || '').toLowerCase()}`;
const hostOf = (url) => { try { return new URL(url).host.toLowerCase(); } catch (_) { return ''; } };
const empty = () => ({ missingLabels: {}, selectors: {}, updatedAt: 0 });

function prune(map, now) {
  const entries = Object.entries(map || {}).filter(([, v]) => v && now - (v.lastSeen || 0) < MAX_AGE_DAYS * DAY)
    .sort((a, b) => b[1].lastSeen - a[1].lastSeen).slice(0, MAX_ENTRIES);
  return Object.fromEntries(entries);
}

/**
 * Fold one run into the memory. A label that later WORKS is no longer missing.
 * @param {object} memory
 * @param {Array<{status, reason, selectorFixes?: Array<{label, selector}>, foundLabels?: string[]}>} results
 */
function mergeRun(memory, results, now = Date.now()) {
  const m = { ...empty(), ...(memory || {}) };
  const missing = { ...m.missingLabels };
  const selectors = { ...m.selectors };
  for (const r of results || []) {
    for (const label of r.foundLabels || []) delete missing[String(label).toLowerCase()];
    for (const f of r.selectorFixes || []) {
      if (f && f.label && f.selector) selectors[String(f.label).toLowerCase()] = { selector: f.selector, lastSeen: now };
    }
    const nf = r.status === 'failed' && String(r.reason || '').match(NOT_FOUND_RE);
    if (nf) {
      const label = nf[1].toLowerCase();
      missing[label] = { count: ((missing[label] && missing[label].count) || 0) + 1, lastSeen: now };
    }
  }
  return { missingLabels: prune(missing, now), selectors: prune(selectors, now), updatedAt: now };
}

/** label → selector map for test-steps.selectorIndex. */
function selectorMap(memory) {
  const out = new Map();
  for (const [label, v] of Object.entries((memory && memory.selectors) || {})) out.set(label, v.selector);
  return out;
}

/** Prompt block: labels that were not found when tests ran. */
function missingLabelsPrompt(memory) {
  const labels = Object.keys((memory && memory.missingLabels) || {});
  return labels.length
    ? `CONTROLS NOT FOUND WHEN TESTS LAST RAN IN THE APP (do not use them unless the ticket introduces them):\n${labels.slice(0, 30).map(l => `- "${l}"`).join('\n')}`
    : '';
}

/** Flag tests that name a label the app did not have when last run. */
function flagMissingLabels(tests, memory) {
  const labels = Object.keys((memory && memory.missingLabels) || {});
  let flagged = 0;
  if (!labels.length) return flagged;
  for (const tc of tests || []) {
    const text = [tc.title, tc.expected_result, ...(Array.isArray(tc.steps) ? tc.steps : [])].join(' ').toLowerCase();
    const hit = labels.filter(l => text.includes(`"${l}"`) || text.includes(`'${l}'`));
    if (!hit.length) continue;
    flagged++;
    tc._behaviorWarnings = [...(tc._behaviorWarnings || []),
      `Names ${hit.map(h => `"${h}"`).join(', ')}, which could not be found when tests last ran in the app — check it still exists.`];
  }
  return flagged;
}

/** Stamp run results on tests; a pass in the app is the strongest grounding there is. */
function applyRunResults(tests, results, now = Date.now()) {
  const byId = new Map((results || []).map(r => [r.id, r]));
  let executed = 0;
  for (const tc of tests || []) {
    const r = byId.get(tc.id || tc.title);
    if (!r) continue;
    tc._execution = { status: r.status, reason: r.reason || null, step: r.step || null, at: now };
    if (r.status === 'passed' || r.status === 'partial') { tc._grounding = 'executed'; executed++; }
    else if (r.status === 'failed' && NOT_FOUND_RE.test(String(r.reason || ''))) {
      tc._grounding = 'unresolved';
      tc._groundingIssues = [...(tc._groundingIssues || []), `${r.reason} when run in the app`];
    }
  }
  return executed;
}

async function load(storage, host) {
  if (!storage || !host) return empty();
  try { return (await storage.get(key(host)))[key(host)] || empty(); } catch (_) { return empty(); }
}

async function save(storage, host, memory) {
  if (!storage || !host) return;
  await storage.set({ [key(host)]: memory });
}

const api = { mergeRun, selectorMap, missingLabelsPrompt, flagMissingLabels, applyRunResults, load, save, key, hostOf, empty, MAX_AGE_DAYS };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.AppMemory = api;
if (typeof window !== 'undefined') window.AppMemory = api;
})();
