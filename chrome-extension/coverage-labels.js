/**
 * coverage-labels.js — say what a coverage number measures (plan 2.3).
 *
 * Ported from JiraShastra's coverage-honesty: "100% coverage" invites the
 * reading "these tests are good". The number is only true for what it measured,
 * so it travels with:
 *   metric    — judged by meaning (coverage judge ran) or by word match only
 *   basis     — criteria STATED on the ticket, or INFERRED from description prose
 *   sources   — how many obligations came from the ticket, the code change, techniques
 *   grounding — how many tests reference real app entities, a design, the spec only,
 *               or nothing that could be checked
 * The percentage itself is never changed.
 *
 * Pure.
 */
(function () {

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function labelCoverage(acCoverage, testCases, ticketData) {
  const t = ticketData || {};
  const details = (acCoverage && acCoverage.details) || [];
  const code = new Set(((t.codeChange && t.codeChange.obligations) || []).map(o => norm(o.text)));
  const tech = new Set(((t.techniques && t.techniques.obligations) || []).map(o => norm(o.text)));
  const sources = { ticket: 0, code: 0, technique: 0 };
  for (const d of details) {
    const k = norm(d.text);
    if (code.has(k)) sources.code++;
    else if (tech.has(k)) sources.technique++;
    else sources.ticket++;
  }

  const stated = !!(t.acceptanceCriteria || t.acceptance_criteria);
  const grounding = { verified: 0, design: 0, specification: 0, unverified: 0, unresolved: 0, total: 0 };
  for (const tc of testCases || []) {
    grounding.total++;
    const g = tc._grounding;
    if (g in grounding) grounding[g]++;
    else grounding.unverified++;
  }

  const metric = acCoverage && acCoverage.judged ? 'meaning' : 'wording';
  const basis = stated ? 'stated' : 'inferred';
  const notes = [];
  notes.push(metric === 'meaning'
    ? 'Each requirement was checked by an AI judge: a test counts only if its steps perform it and its expected result asserts it.'
    : 'Requirements were matched to tests by wording only — a test that shares words with a requirement may be counted without testing it.');
  if (basis === 'inferred') notes.push('The ticket has no acceptance-criteria section; requirements were read from the description, so the total may be incomplete.');
  if (grounding.total && grounding.verified + grounding.design === 0) notes.push('No test could be checked against the running app or a design — coverage here says nothing about whether the tests can run.');
  return { metric, basis, sources, grounding, notes };
}

/** Short heading suffix, e.g. "by meaning · stated on the ticket". */
function headline(label) {
  if (!label) return '';
  return `${label.metric === 'meaning' ? 'by meaning' : 'by wording only'} · ${label.basis === 'stated' ? 'stated on the ticket' : 'inferred from description'}`;
}

const api = { labelCoverage, headline };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.CoverageLabels = api;
if (typeof window !== 'undefined') window.CoverageLabels = api;
})();
