/**
 * bg-agentic-support.js — helpers for the agentic handler, split out of
 * bg-agentic.js (IMPROVEMENT_PLAN cleanup): run recovery, final coverage,
 * imported evidence, progress view, Jira and Confluence adapters.
 *
 * Service-worker globals (importScripts), like the other bg-*.js files.
 */
/**
 * F17: read back any recoverable partial suites for a ticket. Checkpoints were
 * written on a timer and deleted on every exit, and nothing ever read them — the
 * whole mechanism was decorative. Scoped by ticket so one interrupted epic child
 * can be recovered without touching its siblings.
 */
async function listRecoverableRuns(ticketKey) {
  try {
    const all = await chrome.storage.session.get(null);
    return Object.entries(all || {})
      .filter(([k, v]) => k.startsWith('agentic_ckpt_') && v && v.recoverable &&
                          (!ticketKey || v.ticketKey === ticketKey))
      .map(([key, v]) => ({
        key, runId: v.runId, ticketKey: v.ticketKey, stage: v.stage,
        ts: v.ts, testCount: (v.tests || []).length, tests: v.tests || []
      }))
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  } catch (e) {
    console.warn('[Agentic] checkpoint scan failed:', e.message);
    return [];
  }
}

/**
 * F08: recompute requirement + feature coverage from the FINAL retained suite,
 * after every removal, repair or edit. Coverage that describes a different set of
 * tests than the one being returned is worse than no coverage number at all —
 * it is a claim the output cannot support.
 *
 * Requirement coverage is measured from the ticket and therefore works with no
 * crawl graph; feature coverage is simply absent in that case, not "0%".
 */
function recomputeFinalCoverage(testCases, { coverageMapper, ticketData, previous } = {}) {
  const out = { ...(previous || {}) };
  const cases = Array.isArray(testCases) ? testCases : [];

  try {
    // Same items the planner covered: ticket criteria + code-change + technique obligations.
    const acItems = self.RequirementExtractor
      ? self.RequirementExtractor.collectRequirementItems(ticketData || {}, CoverageMapper)
      : (typeof CoverageMapper.extractRequirementItems === 'function' ? CoverageMapper.extractRequirementItems(ticketData || {}) : []);
    if (acItems.length) {
      out.acCoverage = CoverageMapper.mapAcceptanceCriteria(cases, acItems);

      // F07: predicate coverage alongside the lexical measure. This is the one
      // that requires the test to PERFORM the operation, as the right actor, and
      // assert the right modality — and that refuses to let one branch of a
      // compound AC stand in for the rest.
      if (typeof buildRequirements === 'function' &&
          typeof CoverageMapper.mapRequirementPredicates === 'function') {
        const reqs = buildRequirements(acItems, { ticketKey: ticketData && ticketData.key });
        out.requirements = reqs;
        out.requirementCoverage = CoverageMapper.mapRequirementPredicates(cases, reqs, {
          requirementModel: { mandatoryRequirements, groupCompound }
        });
        // F15: stamp each case with the requirement ids it covers, so an export
        // can cite provenance instead of shipping an unattributed test.
        for (const d of out.requirementCoverage.details || []) {
          if (!d.covered || !d.coveredBy) continue;
          const tc = cases.find(c => (c.id || c.title) === d.coveredBy);
          if (tc) (tc.requirementIds = tc.requirementIds || []).push(d.id);
        }
      }
    }
  } catch (e) { console.warn('[Agentic] AC coverage recompute skipped:', e.message); }

  try {
    if (coverageMapper) {
      const cov = coverageMapper.mapCoverage(cases);
      out.overall = cov.overall;
      out.forms = cov.forms; out.apis = cov.apis; out.buttons = cov.buttons; out.pages = cov.pages;
    }
  } catch (e) { console.warn('[Agentic] feature coverage recompute skipped:', e.message); }

  out.measuredFrom = cases.length;
  return out;
}

/**
 * §14: normalize whatever evidence files the user supplied into the obligations
 * a generator can act on.
 *
 * A crawl observes one session of one build. It cannot state an endpoint's
 * contract, enumerate the roles, describe states nobody clicked into, or say
 * which paths fail in production — so each of those previously became either an
 * invented assertion or a missing test. All of these are FILE imports: no
 * account connection is required for any of them (§14.1).
 */
function buildImportedEvidence(imports) {
  if (!imports || typeof imports !== 'object') return null;
  const out = { obligations: [], sources: [], failures: [] };

  const add = (label, result, obligationsFn) => {
    if (!result) return;
    if (!result.ok) {
      // An unreadable import is reported, never treated as "nothing to add".
      out.failures.push({ source: label, error: result.error });
      return;
    }
    out.sources.push({ source: label, evidence: result.evidence || null });
    if (obligationsFn) out.obligations.push(...obligationsFn(result));
  };

  try {
    if (imports.openapi) {
      add('OpenAPI contract', importOpenApi(imports.openapi),
        r => contractObligations(r.operations).map(o => ({ ...o, source: 'contract' })));
    }
    if (imports.projectProfile) {
      add('Role/state profile', importProjectProfile(imports.projectProfile), r => [
        ...permissionObligations(r.profile).map(o => ({ ...o, kind: 'permission', source: 'profile' })),
        ...stateObligations(r.profile).map(o => ({ ...o, kind: 'state_transition', source: 'profile' }))
      ]);
    }
    if (imports.changeContext) {
      const r = importChangeContext(imports.changeContext);
      add('Change context', r, () => impactedAreas(r.files).slice(0, 10)
        .map(a => ({ kind: 'impacted_area', area: a.area, churn: a.churn, source: 'diff',
                     note: `${a.area} changed (${a.files} file(s))${a.configChanged ? ', including configuration' : ''}` })));
    }
    if (imports.executionResults) {
      const r = importExecutionResults(imports.executionResults);
      add('Execution results', r, () => (r.results || []).filter(x => /fail/.test(x.status) || x.flaky)
        .slice(0, 20).map(x => ({ kind: x.flaky ? 'flaky_test' : 'failing_test', note: x.title, source: 'execution' })));
    }
    if (imports.runtimeErrors) {
      const r = importRuntimeErrors(imports.runtimeErrors);
      add('Runtime errors', r, () => (r.errors || []).slice(0, 15)
        // Observed failures suggest RISK; they never establish intended behaviour.
        .map(e => ({ kind: 'observed_failure', note: `${e.message}${e.operation ? ` (${e.operation})` : ''}`,
                     occurrences: e.count, source: 'runtime', trust: 'risk_only' })));
    }
  } catch (e) {
    out.failures.push({ source: 'imports', error: e.message });
  }

  return (out.obligations.length || out.sources.length || out.failures.length) ? out : null;
}

/** Map a planner event to the progress shape the content UI expects (agent/step/total/status/count). */
function agenticProgressView(event) {
  if (!event) return { agent: 'Planner', step: 0, total: 1, status: 'running' };
  const total = Number.isFinite(event.maxSteps) ? event.maxSteps : undefined;
  const step = Number.isFinite(event.step) ? event.step : undefined;
  const count = Number.isFinite(event.acceptedSoFar) ? event.acceptedSoFar
    : (Number.isFinite(event.accepted) ? event.accepted : undefined);
  const base = { agent: 'Planner', step, total, count };

  switch (event.phase) {
    case 'start':
      return { ...base, step: 0, status: 'running', description: 'Planning grounded test coverage…' };
    case 'step':
      return { ...base, status: 'running', description: `${event.tool}${event.thought ? ' — ' + event.thought : ''}` };
    case 'observation':
      return { ...base, status: 'running', description: `${event.tool}: ${event.summary || ''}` };
    case 'rescue':
      return { ...base, status: 'running', description: 'Generating targeted tests…' };
    case 'stop':
    case 'finish':
    case 'done':
      return { ...base, step: total || step, status: 'completed', count: count, description: event.reason || 'Generation complete' };
    case 'cancelled':
      return { ...base, status: 'error', error: 'Generation cancelled' };
    default:
      return { ...base, status: 'running', description: event.phase };
  }
}

// rejectionBreakdown is provided by background-utils.js.

// buildHistoricalJql (F11) is provided by background-utils.js.

/** Jira search adapter for the query_jira tool. Returns undefined if not available. */
function makeAgenticJiraSearch(settings) {
  if (typeof HistoricalMiningEngine === 'undefined') return undefined;
  // F10: the engine needs (settings, callAI, baseUrl). It was previously
  // constructed with only `settings`, so this.baseUrl was undefined and every
  // request went to "undefined/rest/api/..." — the tool could never fetch. Also
  // guard: without a base URL + API-token auth a background-worker Jira call
  // cannot succeed, so report "not configured" instead of failing per call.
  const baseUrl = String((settings && settings.jiraBaseUrl) || '').replace(/\/+$/, '');
  if (!baseUrl || !settings.jiraEmail || !settings.jiraApiToken) return undefined;
  return async (jql) => {
    try {
      const engine = new HistoricalMiningEngine(settings, callAI, baseUrl);
      if (typeof engine.searchJiraIssues === 'function') {
        const res = await engine.searchJiraIssues(jql);
        return Array.isArray(res) ? res : (res?.issues || []);
      }
    } catch (e) { console.warn('[Agentic] jira search failed:', e.message); }
    return [];
  };
}

/** Confluence fetch adapter for the fetch_confluence tool. Returns undefined if not configured. */
function makeAgenticConfluenceFetch(settings) {
  if (!settings || !settings.confluenceUrl || !settings.confluenceToken) return undefined;
  if (typeof IntegrationManager === 'undefined') return undefined;
  return async (url) => {
    try {
      const mgr = new IntegrationManager(settings);
      const content = await mgr.confluence.fetchPage(url);
      return typeof content === 'string' ? content : (content?.content || content?.text || '');
    } catch (e) { console.warn('[Agentic] confluence fetch failed:', e.message); return ''; }
  };
}

// clampInt is provided by background-utils.js.

// Handle regeneration with user review
