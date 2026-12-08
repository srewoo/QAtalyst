/**
 * bg-agentic-checks.js — checks run on the suite after the planner stops.
 *
 * Split out of bg-agentic.js (IMPROVEMENT_PLAN cleanup), in order: final
 * scope review, duplicate judge, assertion critic, invented specifics and
 * endpoints, controls missing when tests last ran, then coverage recomputed on
 * the suite actually returned and re-judged by meaning. Mutates `result`
 * (testCases, rejected, coverage) and appends to `degradations`.
 *
 * Service-worker global (importScripts), like the other bg-*.js files.
 */
async function applyPostRunChecks({ result, settings, degradations, enrichedTicketData, gate, knowledgeGraph, tools, appMemory, coverageMapper, coverageJudge }) {
  // Plan 1.4: final scope + quality review with closed drop reasons. Runs
  // before the critic so the critic does not spend calls on dropped cases.
  if (settings.enableSuiteReviewer !== false && self.SuiteReviewer) {
    try {
      const review = await self.SuiteReviewer.reviewSuite(result.testCases, enrichedTicketData, callAI, settings);
      if (review.ran) {
        result.testCases = review.tests;
        result.rejected = [...(result.rejected || []), ...review.dropped.map(d => ({
          test: d.test, stage: 'review',
          reason: d.dropReason === 'duplicate-of' ? `duplicate of ${d.duplicateOf}${d.reason ? ` — ${d.reason}` : ''}` : `${d.dropReason}${d.reason ? ` — ${d.reason}` : ''}`
        }))];
        if (review.dropped.length) degradations.push(`The final review removed ${review.dropped.length} test(s) as duplicates, out of scope or boilerplate — see "removed by the quality gate".`);
        if (review.capped) degradations.push(`${review.capped} test(s) the reviewer wanted to drop were kept (only test for an obligation, or the drop limit was reached) — they are marked for your review.`);
        if (review.unjudged) degradations.push(`${review.unjudged} test(s) received no verdict from the final review and were kept unchecked.`);
      } else {
        degradations.push(`The final scope review did not run (${review.unavailableReason}) — out-of-scope or duplicate tests may remain.`);
      }
    } catch (e) {
      degradations.push(`The final scope review failed (${e.message}) — out-of-scope or duplicate tests may remain.`);
    }
  }

  // Plan 3.1: pairs the gate kept only because the heuristics could not
  // decide. Merged only when both presentation orders agree they duplicate.
  if (settings.enableDedupJudge !== false && self.DedupJudge && (gate.preservedDistinctions || []).length) {
    try {
      const dj = await self.DedupJudge.judgeDuplicates(result.testCases, gate.preservedDistinctions, callAI, settings);
      if (dj.ran) {
        result.testCases = dj.tests;
        result.rejected = [...(result.rejected || []), ...dj.merged.map(m => ({ test: m.test, stage: 'duplicate',
          reason: `same scenario as "${m.keptTitle}" (judged in both orders)${m.reason ? ` — ${m.reason}` : ''}` }))];
        if (dj.merged.length) degradations.push(`${dj.merged.length} near-duplicate test(s) were merged after an AI check in both orders.`);
        if (dj.failedBatches) degradations.push(`${dj.failedBatches} batch(es) of possible duplicates could not be judged — both cases of each pair were kept.`);
      }
    } catch (e) { console.warn('[Agentic] dedup judge skipped:', e.message); }
  }

  // G2: adversarial assertion critic — flag tests whose expected_result is
  // inverted / unverifiable / contradicts the ticket. The gate proves entities
  // exist but not that assertions are correct; this closes that blind spot.
  // Non-destructive by default (flags `_assertionWarning`); strict mode drops.
  if (settings.enableAssertionCritic !== false && typeof critiqueAssertions === 'function') {
    try {
      const critique = await critiqueAssertions(result.testCases, enrichedTicketData, callAI, settings);
      if (critique.ran) {
        result.testCases = critique.tests;
        const v = critique.byVerdict || {};
        if (v.contradictory) {
          const verb = settings.assertionCriticStrict ? 'removed' : 'flagged for review';
          degradations.push(`${v.contradictory} test(s) assert an outcome that contradicts the ticket or their own steps — ${verb}.`);
        }
        if (v.unverifiable) degradations.push(`${v.unverifiable} test(s) have an expected result that is not observable — nothing concrete to assert.`);
        if (v.unknown) degradations.push(`${v.unknown} test(s) assert behaviour the ticket does not settle — confirm the expected result before executing.`);
        // F11: an incomplete verdict batch is missing information, not approval.
        if (critique.unjudged) degradations.push(`${critique.unjudged} test(s) received no verdict from the assertion critic — their expected results are unchecked.`);
      } else {
        // F11: critic unavailability must be VISIBLE. Returning the tests
        // unchanged after a failed critique returns UNCHECKED tests, and
        // silence there reads to the user as verification.
        degradations.push(`Expected results were not reviewed by the assertion critic (${critique.unavailableReason || 'unavailable'}) — inverted or unsupported outcomes may be present.`);
      }
    } catch (e) {
      console.warn('[Agentic] assertion critic skipped:', e.message);
      degradations.push(`Expected results were not reviewed by the assertion critic (${e.message}) — inverted or unsupported outcomes may be present.`);
    }
  }

  if (knowledgeGraph && knowledgeGraph.source === 'design') {
    for (const tc of result.testCases) if (tc._grounding === 'verified') tc._grounding = 'design';
  }

  // Deterministic backstop for the critic: status codes, exact messages and limits
  // the ticket never states (and the crawl never observed) are flagged per test.
  // Plan 4.1: controls that were missing when tests last ran in this app.
  if (appMemory) {
    const flagged = self.AppMemory.flagMissingLabels(result.testCases, appMemory);
    if (flagged) degradations.push(`${flagged} test(s) name a control that could not be found when tests last ran in this app — check it still exists.`);
  }

  // Plan 2.4: endpoints no source mentions. With a crawl the gate already
  // rejects unobserved APIs; this covers ticket-only and design-only runs.
  if (self.InventedEndpointFilter && (!knowledgeGraph || knowledgeGraph.source === 'design')) {
    const f = self.InventedEndpointFilter.filterInventedEndpoints(result.testCases, {
      ticketData: enrichedTicketData, knowledgeGraph, importedEvidence: tools.ctx.importedEvidence });
    result.testCases = f.kept;
    if (f.dropped.length) {
      result.rejected = [...(result.rejected || []), ...f.dropped.map(d => ({ test: d.test, stage: 'invented_endpoint',
        reason: `security test against ${d.endpoints.join(', ')}, which no source mentions` }))];
      degradations.push(`${f.dropped.length} security test(s) targeted an API endpoint nothing on the ticket, code change or crawl mentions — removed.`);
    }
    if (f.rewritten) degradations.push(`${f.rewritten} test(s) named an API endpoint no source mentions — it was replaced with <TBD: endpoint>.`);
  }

  // Plan 1.3: by default the invented value is REPLACED with <TBD>, so it cannot
  // be executed or exported as a requirement; the setting keeps the older
  // flag-only behaviour for teams that prefer to edit the value themselves.
  if (settings.rewriteInventedSpecifics !== false && typeof rewriteInventedSpecifics === 'function') {
    const { rewritten } = rewriteInventedSpecifics(result.testCases, enrichedTicketData, knowledgeGraph);
    if (rewritten) {
      degradations.push(`${rewritten} test(s) asserted a status code, exact message or limit the ticket does not state — the value was replaced with <TBD>; fill it in before executing.`);
    }
  } else if (typeof flagInventedSpecifics === 'function') {
    const { flagged } = flagInventedSpecifics(result.testCases, enrichedTicketData, knowledgeGraph);
    if (flagged) {
      degradations.push(`${flagged} test(s) assert a status code, exact message or limit the ticket does not state — confirm or soften them before executing.`);
    }
  }

  // F08: coverage must describe the suite that is actually RETURNED. The
  // planner measured it before the critic ran, so in strict mode the reported
  // coverage still counted cases that had since been removed — and the
  // "produced nothing" check above was never repeated.
  result.coverage = recomputeFinalCoverage(result.testCases, {
    coverageMapper, ticketData: enrichedTicketData, previous: result.coverage
  });
  // Judge the FINAL suite (the critic may have changed it), so reported coverage
  // is meaning-based, not just word overlap.
  if (coverageJudge && result.coverage && result.coverage.acCoverage && result.coverage.acCoverage.applicable) {
    const ac = result.coverage.acCoverage;
    const judgement = await coverageJudge(result.testCases, (ac.details || []).map(d => d.text));
    if (judgement.ran) {
      result.coverage.acCoverage = self.CoverageJudge.applyJudgement(ac, judgement);
      const over = result.coverage.acCoverage.overruled || [];
      const lost = over.filter(o => o.wordBased === 'covered').length;
      if (lost) degradations.push(`${lost} acceptance criterion(s) shared words with a test but are not actually tested by it — counted as uncovered.`);
      const open = result.coverage.acCoverage.total - result.coverage.acCoverage.covered;
      if (open) degradations.push(`${open} of ${result.coverage.acCoverage.total} acceptance criteria are not genuinely covered by this suite (checked by meaning, not just wording).`);
    } else {
      degradations.push(`Acceptance-criteria coverage was checked by wording only (${judgement.unavailableReason}) — a criterion may be over- or under-credited.`);
    }
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { applyPostRunChecks };
