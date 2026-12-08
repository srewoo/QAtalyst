/**
 * evidence-ledger.js — what evidence a run actually had (plan 2.2).
 *
 * Ported from JiraShastra's ContextGap. Degradation sentences say what went
 * wrong; this says, for EVERY source, whether it was used, empty, unavailable,
 * errored or switched off — so a suite grounded in nothing cannot look the same
 * as one grounded in a crawl, a spec and a diff. The rows travel with the suite
 * (payload `evidence`) and are shown in the panel.
 *
 * Pure: run state in, rows out.
 */
(function () {

const STATUSES = ['used', 'empty', 'unavailable', 'errored', 'off'];
const row = (source, status, detail) => ({ source, status, detail: String(detail || '') });

/**
 * @param {object} s
 * @param {object} [s.knowledgeGraph]
 * @param {object} [s.ticketData]
 * @param {object} [s.fetchedExternal]      { confluence:[], figma:[], googleDocs:[] }
 * @param {Array}  [s.enrichFailures]       [{type, error}]
 * @param {object} [s.codeChange]           gatherCodeChanges() result
 * @param {object} [s.historical]           { enabled, configured, count, error }
 * @param {object} [s.existingSuite]        { enabled, configured, count, ok, error }
 * @param {object} [s.extraction]           { ran, count, reason, enabled }
 * @param {object} [s.techniques]           { ran, count, reason, enabled }
 */
function buildEvidenceLedger(s = {}) {
  const rows = [];
  const kg = s.knowledgeGraph;
  const t = s.ticketData || {};

  if (!kg) rows.push(row('App crawl', 'unavailable', 'no crawl of the app under test — tests are specification-level'));
  else if (kg.source === 'design') rows.push(row('App crawl', 'unavailable', 'no crawl; grounded against the linked Figma design instead'));
  else if (kg.noRelevantPages) rows.push(row('App crawl', 'empty', 'crawl exists but no page matched this ticket'));
  else rows.push(row('App crawl', 'used', kg.stale ? `crawl is ${kg.stalenessDays} day(s) old` : `${(Array.isArray(kg.pages) ? kg.pages.length : Object.keys(kg.pages || {}).length)} page(s)`));

  const ac = t.acceptanceCriteria || t.acceptance_criteria;
  rows.push(ac ? row('Acceptance criteria', 'used', 'stated on the ticket')
    : row('Acceptance criteria', 'empty', 'no acceptance-criteria section; requirements were read from the description'));

  const unreadable = Array.isArray(t.unreadableAttachments) ? t.unreadableAttachments : [];
  const docs = Array.isArray(t.documentAttachments) ? t.documentAttachments : (Array.isArray(t.documents) ? t.documents : []);
  if (unreadable.length) rows.push(row('Attachments', 'errored', `${unreadable.length} could not be read: ${unreadable.map(u => u.fileName).slice(0, 3).join(', ')}`));
  else if (docs.length) rows.push(row('Attachments', 'used', `${docs.length} document(s) read`));

  const ext = s.fetchedExternal || {};
  const failures = Array.isArray(s.enrichFailures) ? s.enrichFailures : [];
  for (const [key, label] of [['confluence', 'Confluence'], ['figma', 'Figma'], ['googleDocs', 'Google Docs']]) {
    // Failed fetches stay in these lists with an `error`; only usable ones count.
    const got = Array.isArray(ext[key]) ? ext[key].filter(x => x && !x.error).length : 0;
    const failed = failures.filter(f => f.type === key);
    if (failed.length) rows.push(row(label, 'errored', `${failed.length} linked page(s) failed: ${failed[0].error || 'fetch failed'}${got ? `; ${got} read` : ''}`));
    else if (got) rows.push(row(label, 'used', `${got} linked page(s) read`));
  }

  const cc = s.codeChange;
  if (!cc || cc.enabled === false) rows.push(row('Linked code changes', 'off', 'switched off in settings'));
  else if (!cc.links.length) rows.push(row('Linked code changes', 'empty', 'no pull/merge request, commit or compare link on the ticket'));
  else {
    const errs = (cc.gaps || []).filter(g => g.source === 'code' && g.reason === 'errored');
    if (cc.fetched.length) rows.push(row('Linked code changes', 'used', `${cc.fetched.length} change(s), ${(cc.obligations || []).length} obligation(s)${errs.length ? `; ${errs.length} link(s) failed` : ''}`));
    else rows.push(row('Linked code changes', 'errored', errs.length ? errs[0].detail : 'no linked change could be read'));
  }

  const h = s.historical;
  if (h) {
    if (!h.enabled) rows.push(row('Past bugs', 'off', 'historical mining is off or regression is not in scope'));
    else if (!h.configured) rows.push(row('Past bugs', 'unavailable', 'Jira URL, email and API token are not configured'));
    else if (h.error) rows.push(row('Past bugs', 'errored', h.error));
    else rows.push(row('Past bugs', h.count ? 'used' : 'empty', `${h.count || 0} related issue(s)`));
  }

  const e = s.existingSuite;
  if (e && e.enabled) {
    if (!e.configured) rows.push(row('Existing test suite', 'unavailable', 'TestRail is not configured'));
    else if (!e.ok) rows.push(row('Existing test suite', 'errored', e.error || 'could not be fully loaded'));
    else rows.push(row('Existing test suite', e.count ? 'used' : 'empty', `${e.count || 0} existing case(s) compared`));
  }

  const js = s.jirashastra;
  if (js && js.enabled) {
    if (!js.ok) rows.push(row('MT QA Hub coverage (JiraShastra)', 'errored', js.reason));
    else rows.push(row('MT QA Hub coverage (JiraShastra)', js.count ? 'used' : 'empty', `${js.count} existing case(s) compared`));
  }

  for (const [state, label] of [[s.extraction, 'AI requirement reading'], [s.techniques, 'Test design techniques'], [s.embeddings, 'Provider embeddings']]) {
    if (!state) continue;
    if (!state.enabled) rows.push(row(label, 'off', 'switched off in settings'));
    else if (!state.ran) rows.push(row(label, 'errored', state.reason || 'did not run'));
    else rows.push(row(label, state.count ? 'used' : 'empty', `${state.count || 0} item(s)`));
  }
  return rows;
}

/** One line for logs: "App crawl: used · Past bugs: unavailable · …". */
function summarizeLedger(rows) {
  return (rows || []).map(r => `${r.source}: ${r.status}`).join(' · ');
}

const api = { buildEvidenceLedger, summarizeLedger, STATUSES };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof self !== 'undefined') self.EvidenceLedger = api;
})();
