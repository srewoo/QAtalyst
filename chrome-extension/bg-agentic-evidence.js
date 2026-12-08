/**
 * bg-agentic-evidence.js — evidence gathered before the planner runs.
 *
 * Split out of bg-agentic.js (IMPROVEMENT_PLAN cleanup): linked code changes,
 * AI requirement extraction, test-design techniques, lifecycle/failure lenses
 * and the existing TestRail suite. Each step records its state for the
 * evidence ledger and reports any failure as a degradation.
 *
 * Service-worker global (importScripts), like the other bg-*.js files.
 */

/**
 * @returns {Promise<{enrichedTicketData, codeChange, existingTests}>}
 */
async function gatherAgenticEvidence({ settings, tabId, degradations, evidenceState, knowledgeGraph, enrichedTicketData }) {
  // ── Code-aware regression: read the PRs/MRs/commits the ticket links to ──
  // The diff says what actually changed, so regression tests can target the real
  // blast radius instead of guessing from ticket nouns. Its obligations join the
  // ticket's criteria (agent-tools.js acItems), so the planner cannot stop as
  // complete while a changed endpoint, limit or flow is untested.
  let codeChange = null;
  if (self.CodeChangeFetcher && settings.enableCodeContext !== false) {
    try {
      safeSendMessageToTab(tabId, { action: 'agentProgress', progress: { agent: 'Planner', status: 'running', step: 0, description: 'Reading linked code changes…' } });
      codeChange = await self.CodeChangeFetcher.gatherCodeChanges(enrichedTicketData, settings, { callAI });
      for (const g of codeChange.gaps.slice(0, 6)) {
        degradations.push(g.source === 'code-impact'
          ? `The linked code change was read, but turning it into user-level regression checks failed (${g.detail}) — only endpoint, limit and label changes were used.`
          : `Linked code ${g.url} was not used (${g.detail}) — regression tests may miss what it changed.`);
      }
      if (codeChange.analysis) {
        enrichedTicketData = { ...enrichedTicketData, codeChange: {
          summaryText: codeChange.summaryText, vocabText: codeChange.vocabText,
          obligations: codeChange.obligations, fetched: codeChange.fetched } };
        console.log(`[Agentic] code change: ${codeChange.fetched.length} change(s), ${codeChange.analysis.files.length} file(s), ${codeChange.obligations.length} obligation(s)`);
      }
    } catch (e) {
      console.warn('[Agentic] code change reading failed:', e.message);
      degradations.push(`Linked code changes could not be read (${e.message}) — regression tests were not scoped to the diff.`);
    }
  }

  // ── Plan 1.5: model-assisted requirement extraction ──
  // Atomic obligations, each tied to the exact ticket text it came from; lexical
  // items it misses are still counted (requirement-extractor.js).
  if (self.RequirementExtractor && settings.enableRequirementExtraction !== false) {
    const ex = await self.RequirementExtractor.extractRequirements(enrichedTicketData, callAI, settings);
    evidenceState.extraction = { enabled: true, ran: ex.ran, count: ex.requirements.length, reason: ex.unavailableReason };
    if (ex.ran && ex.requirements.length) {
      enrichedTicketData = { ...enrichedTicketData, extractedRequirements: ex.requirements };
      console.log(`[Agentic] requirements: ${ex.requirements.length} extracted, ${ex.dropped.length} dropped`);
    } else if (!ex.ran) {
      degradations.push(`Requirements were read by pattern only (${ex.unavailableReason}) — an obligation stated in plain prose may be missed.`);
    }
  }

  // ── Test-design techniques (boundary, equivalence, state, decision table) ──
  // One cheap call. Its obligations are kept only where the ticket or the diff
  // states the values, so it widens coverage without adding invented scope.
  if (self.TechniqueIdentification) {
    let enabled = true;
    try { enabled = (await chrome.storage.sync.get('enableTechniqueStep')).enableTechniqueStep !== false; } catch (_) {}
    if (enabled) {
      const te = await self.TechniqueIdentification.identifyTechniques(enrichedTicketData, callAI, settings);
      evidenceState.techniques = { enabled: true, ran: te.ran, count: te.techniques.length, reason: te.unavailableReason };
      if (te.ran && (te.promptText || te.obligations.length)) {
        enrichedTicketData = { ...enrichedTicketData, techniques: { promptText: te.promptText, obligations: te.obligations } };
        console.log(`[Agentic] techniques: ${te.techniques.map(t => t.name).join(', ') || 'none'}; ${te.obligations.length} obligation(s)`);
      } else if (!te.ran) {
        console.warn('[Agentic] technique step skipped:', te.unavailableReason);
      }
    }
  }

  // ── Plan 3.6: lifecycle / failure-recovery lenses, switched on by evidence ──
  if (self.TestLenses && settings.enableTestLenses !== false) {
    const lenses = self.TestLenses.detectLenses(enrichedTicketData, knowledgeGraph);
    if (lenses.length) {
      enrichedTicketData = { ...enrichedTicketData, lenses };
      console.log(`[Agentic] lenses: ${lenses.map(l => `${l.name} (${l.why})`).join('; ')}`);
    }
  }

  // ── F14: optionally dedupe against the existing TestRail suite ──
  // When enabled + TestRail configured, pull existing case titles so the gate
  // rejects generated tests that merely duplicate what the team already has.
  let existingTests = [];
  if (settings.dedupeAgainstExistingSuite && settings.testrailUrl && settings.testrailApiKey && typeof TestRailIntegration !== 'undefined') {
    try {
      const tr = new TestRailIntegration(settings);
      if (typeof tr.getCases === 'function') {
        const res = await tr.getCases(settings.testrailSuiteId);
        // getCases now reports {cases, ok, error}; tolerate the old array shape.
        const cases = Array.isArray(res) ? res : (res && res.cases) || [];
        const ok = Array.isArray(res) ? true : !!(res && res.ok);
        existingTests = cases;
        evidenceState.existingSuite = { enabled: true, configured: true, count: cases.length, ok, error: ok ? null : (res && res.error) };
        console.log(`[Agentic] dedupe vs existing suite: loaded ${existingTests.length} TestRail case(s)`);
        // F14: a failed import must never read as "the team has no tests".
        // Uniqueness was only checked within this run — say so.
        if (!ok) {
          degradations.push(`The existing TestRail suite could not be fully loaded (${(res && res.error) || 'unknown error'}) — only ${existingTests.length} case(s) were compared against, so a generated test may duplicate one already in the suite.`);
        }
      }
    } catch (e) {
      console.warn('[Agentic] existing-suite fetch skipped:', e.message);
      evidenceState.existingSuite = { enabled: true, configured: true, count: 0, ok: false, error: e.message };
      degradations.push(`The existing TestRail suite could not be loaded (${e.message}) — uniqueness was checked only within this run.`);
    }
  } else if (settings.dedupeAgainstExistingSuite) {
    evidenceState.existingSuite = { enabled: true, configured: false, count: 0, ok: false };
    degradations.push('Deduplication against the existing suite is enabled but TestRail is not configured — uniqueness was checked only within this run.');
  }

  return { enrichedTicketData, codeChange, existingTests };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { gatherAgenticEvidence };
