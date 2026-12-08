/**
 * invented-endpoint-filter.js — endpoints nobody gave the generator (plan 2.4).
 *
 * Ported from JiraShastra's invented-endpoint filter. With a crawl, the gate
 * already rejects an API that was never observed. Without one (or with a
 * design-only graph) grounding cannot run, and a model asked for security tests
 * on a ticket that names no API invents one ("DELETE /api/admin/users"). A test
 * against an endpoint that does not exist fails for the wrong reason.
 *
 * Known endpoints: anything the ticket text, the linked code change, an imported
 * contract or the crawl mentions. A path counts as known when it, or its first
 * two meaningful segments, appear there (`/api/v1/invoices/:id` is known when the
 * ticket mentions `/invoices`).
 *
 * Security tests citing an unknown endpoint are DROPPED (probing a made-up
 * endpoint tests nothing). Other tests keep their scenario with the endpoint
 * replaced by `<TBD: endpoint>`, consistent with the <TBD> rule.
 *
 * Pure.
 */
(function () {

const ENDPOINT_RE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(?:https?:\/\/[^\s/]+)?(\/[^\s'"`,;)<>]+)|(?:^|[\s(`'"])(\/(?:api|rest|v\d+)\/[^\s'"`,;)<>]+)/gi;
const VERSIONISH = /^(api|rest|v\d+(\.\d+)?|public|internal)$/i;
const FIELDS = ['title', 'description', 'expected_result', 'expectedResult', 'preconditions', 'test_data'];

function endpointsIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(ENDPOINT_RE)) {
    const raw = (m[2] || m[3] || '').split(/[?#]/)[0].replace(/[.:]+$/, '');
    if (raw.length > 1) out.push({ match: m[0].trim(), path: raw.toLowerCase() });
  }
  return out;
}

function significantPrefix(path) {
  return path.split('/').filter(s => s && !VERSIONISH.test(s) && !/^[:{]/.test(s)).slice(0, 2).join('/');
}

function isKnown(path, known) {
  if (known.includes(path)) return true;
  const prefix = significantPrefix(path);
  return prefix !== '' && known.includes(`/${prefix}`);
}

/** Every text that may legitimately name an endpoint, lowercased. */
function knownEndpointText({ ticketData, knowledgeGraph, importedEvidence } = {}) {
  const parts = [];
  const t = ticketData || {};
  for (const k of ['summary', 'description', 'acceptanceCriteria', 'acceptance_criteria']) if (t[k]) parts.push(t[k]);
  for (const c of t.comments || []) if (c && c.text) parts.push(c.text);
  if (t.codeChange) parts.push(t.codeChange.summaryText || '', t.codeChange.vocabText || '');
  for (const o of (importedEvidence && importedEvidence.obligations) || []) parts.push(o.note || '');
  const pages = knowledgeGraph && knowledgeGraph.pages ? (Array.isArray(knowledgeGraph.pages) ? knowledgeGraph.pages : Object.values(knowledgeGraph.pages)) : [];
  for (const p of pages) for (const a of (p && p.apis) || []) parts.push(`${a.endpoint || ''} ${a.url || ''}`);
  for (const a of (knowledgeGraph && knowledgeGraph.apis) || []) parts.push(`${a.endpoint || ''} ${a.url || ''}`);
  return parts.join('\n').toLowerCase();
}

const textOf = (tc) => [...FIELDS.map(f => tc[f]), ...(Array.isArray(tc.steps) ? tc.steps : [])].filter(Boolean).join('\n');

/**
 * @returns {{ kept: object[], dropped: Array<{test, endpoints}>, rewritten: number }}
 */
function filterInventedEndpoints(tests, sources) {
  const known = knownEndpointText(sources);
  const kept = [], dropped = [];
  let rewritten = 0;
  for (const tc of tests || []) {
    const unknown = endpointsIn(textOf(tc)).filter(e => !isKnown(e.path, known));
    if (!unknown.length) { kept.push(tc); continue; }
    const names = [...new Set(unknown.map(e => e.match))];
    if (/security/i.test(tc.category || '')) { dropped.push({ test: tc, endpoints: names }); continue; }
    const swap = (s) => {
      if (typeof s !== 'string') return s;
      let out = s;
      for (const e of unknown) out = out.split(e.match).join(e.match.replace(/\/\S+$/, '<TBD: endpoint>').replace(/^\/\S+$/, '<TBD: endpoint>'));
      return out;
    };
    for (const f of FIELDS) if (tc[f] != null) tc[f] = swap(tc[f]);
    if (Array.isArray(tc.steps)) tc.steps = tc.steps.map(swap);
    tc._behaviorWarnings = [...(tc._behaviorWarnings || []),
      `Named ${names.join(', ')}, which neither the ticket, the code change nor the crawl mentions — replaced with <TBD: endpoint>.`];
    rewritten++;
    kept.push(tc);
  }
  return { kept, dropped, rewritten };
}

const api = { filterInventedEndpoints, endpointsIn, isKnown, knownEndpointText, significantPrefix };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.InventedEndpointFilter = api;
})();
