/**
 * test-lenses.js — lifecycle and failure-recovery lenses (plan 3.6).
 *
 * Ported from JiraShastra's gated LifecycleTestAgent and FailureRecoveryTestAgent
 * (keyword gate + async-boundary detector). Two classes of defect that
 * requirement-by-requirement generation rarely reaches:
 *   lifecycle         — an entity moving through states: created, edited,
 *                       published, archived, expired, deleted, restored
 *   failure-recovery  — an operation that crosses an async boundary (upload,
 *                       import, sync, payment, background job) failing midway
 * A lens is switched on only by evidence: ticket wording, state transitions the
 * technique step found, the linked code change, or async APIs in the crawl. It
 * adds guidance to every proposal and one dedicated proposal (agent-loop.js).
 *
 * Pure.
 */
(function () {

const LIFECYCLE_RE = /\b(draft|publish(?:ed|ing)?|unpublish|archiv(?:e|ed|ing)|expir(?:e|ed|y|ing)|restor(?:e|ed)|soft[- ]delete|status(?:es)?|lifecycle|activat(?:e|ed)|deactivat(?:e|ed)|schedul(?:e|ed)|submit(?:ted)?|approv(?:e|ed|al)|reject(?:ed)?|re-?open(?:ed)?)\b/gi;
const ASYNC_RE = /\b(upload|import|export|sync(?:hroni[sz]e)?|background (?:job|task)|queue|webhook|payment|checkout|retry|timeout|polling|bulk|batch|notification|email|async|offline|stream(?:ing)?|processing)\b/gi;
const ASYNC_API_RE = /\/(jobs?|tasks?|imports?|exports?|uploads?|sync|webhooks?|batch|bulk|status|progress)\b/i;

const LENSES = {
  lifecycle: {
    category: 'Edge',
    guidance: 'LIFECYCLE: follow the entity through its states (create → edit → each status change → archive/expire/delete → restore). Check what each role can see and do in each state, that a change in one state does not leak into another, and that a forbidden transition is refused.'
  },
  failure_recovery: {
    category: 'Negative',
    guidance: 'FAILURE & RECOVERY: the operation crosses an async boundary. Test a network failure or timeout midway, a page refresh or navigation away during processing, a retry after failure (no duplicate result), a double submit, and that partial work is either completed or cleanly rolled back with a visible message.'
  }
};

function count(re, text) { return (String(text || '').match(re) || []).length; }

function pagesOf(kg) {
  return kg && kg.pages ? (Array.isArray(kg.pages) ? kg.pages : Object.values(kg.pages)) : [];
}

/**
 * @returns {Array<{name, category, guidance, why}>}
 */
function detectLenses(ticketData, knowledgeGraph) {
  const t = ticketData || {};
  const text = [t.summary, t.description, t.acceptanceCriteria || t.acceptance_criteria].filter(Boolean).join('\n');
  const out = [];

  const stateObligations = ((t.techniques && t.techniques.obligations) || []).filter(o => o.kind === 'state_transition').length;
  const lifeHits = new Set((text.match(LIFECYCLE_RE) || []).map(w => w.toLowerCase())).size;
  if (stateObligations || lifeHits >= 2) {
    out.push({ name: 'lifecycle', ...LENSES.lifecycle,
      why: stateObligations ? `${stateObligations} state transition(s) identified` : `${lifeHits} lifecycle term(s) in the ticket` });
  }

  const asyncHits = new Set((text.match(ASYNC_RE) || []).map(w => w.toLowerCase())).size;
  const codeAsync = count(ASYNC_RE, t.codeChange && t.codeChange.summaryText);
  const apiAsync = pagesOf(knowledgeGraph).some(p => (p.apis || []).some(a => ASYNC_API_RE.test(a.endpoint || a.url || '')));
  if (asyncHits >= 1 && (asyncHits >= 2 || codeAsync || apiAsync)) {
    out.push({ name: 'failure_recovery', ...LENSES.failure_recovery,
      why: [asyncHits && `${asyncHits} async term(s) in the ticket`, codeAsync && 'async code changed', apiAsync && 'async APIs in the crawl'].filter(Boolean).join(', ') });
  }
  return out;
}

/** Guidance block for proposals. */
function lensPrompt(lenses) {
  return (lenses || []).length ? 'TEST LENSES (apply where relevant):\n' + lenses.map(l => `- ${l.guidance}`).join('\n') : '';
}

const api = { detectLenses, lensPrompt, LENSES };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.TestLenses = api;
})();
