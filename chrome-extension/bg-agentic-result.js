/**
 * bg-agentic-result.js — turn a checked suite into the panel's response.
 *
 * Split out of bg-agentic.js (IMPROVEMENT_PLAN cleanup): crawl-mismatch and
 * coverage-basis notes, executability labels, run manifest and requirement
 * diff, remembered review decisions, clarification questions, stop-reason
 * notes, and the payload itself (with the evidence ledger, coverage label and
 * code-change summary). Returns the payload, or { error } when nothing is left.
 *
 * Service-worker global (importScripts), like the other bg-*.js files.
 */
async function buildAgenticResult({ result, ticketData, settings, knowledgeGraph, degradations, enrichedTicketData, fetchedExternal, codeChange, gate, evidenceState }) {
  if (!result.testCases.length) {
    return { error: 'All generated test cases were removed by the assertion critic (their expected results could not be supported by the ticket). No suite was produced.' };
  }

  // A crawl that covers none of this ticket must be reported, or the user is
  // left wondering why every case says "unverified".
  if (gate.crawlMismatch) {
    degradations.push('None of the generated tests could be matched against the crawled app — the crawl does not appear to cover this feature (it may not be built yet, or a different area was crawled). These tests are specification-level and were NOT verified against the real UI.');
  }

  // Say which measure the Coverage Target was judged against — and say so
  // plainly when it could not be judged at all, rather than leaving a visible
  // setting silently inert.
  if (result.coverageBasis === 'requirements') {
    degradations.push(`Coverage Target (${result.coverageTarget}%) was measured against requirement coverage — there was no usable crawl to measure app features against.`);
  } else if (!result.coverageBasis) {
    degradations.push(`Coverage Target (${result.coverageTarget}%) could not be applied: neither app-feature nor requirement coverage was measurable for this ticket.`);
  }

  // §15.3: label each case honestly — specification_only / manual_ready /
  // automation_ready — instead of presenting everything as ready to run.
  if (typeof assessExecutability === 'function') {
    for (const tc of result.testCases) {
      const r = assessExecutability(tc);
      tc._executability = r.level;
      if (r.blockers.length) tc._executionBlockers = r.blockers;
      if (r.missing.length) tc._executionGaps = r.missing;
    }
    const notReady = result.testCases.filter(t => t._executability === 'specification_only').length;
    const needsSetup = result.testCases.filter(t => t._executability === 'manual_ready').length;
    if (notReady) degradations.push(`${notReady} case(s) cannot be executed as written — they are missing a role, starting state or test data.`);
    if (needsSetup) degradations.push(`${needsSetup} case(s) need a fixture or fault-injection hook before they can run.`);
  }

  // §15.2: record what this run was generated FROM, and compare it with the
  // previous run's manifest. Without this the module existed but nothing ever
  // stored or diffed one — a capability with no caller is the same defect as a
  // setting with no control.
  try {
    if (typeof buildManifest === 'function' && result.coverage?.requirements) {
      const manifestKey = `qatalyst_manifest_${ticketData && ticketData.key}`;
      const previous = (await chrome.storage.local.get(manifestKey))[manifestKey] || null;

      const manifest = buildManifest({
        ticketKey: ticketData && ticketData.key,
        ticketRevision: (ticketData && (ticketData.updated || ticketData.version)) || null,
        requirements: result.coverage.requirements,
        settings, model: settings.llmModel,
        testCases: result.testCases
      });

      if (previous && typeof diffManifests === 'function') {
        const diff = diffManifests(previous, manifest);
        result.requirementChanges = diff;
        if (diff.updateRequired.length) {
          degradations.push(`${diff.updateRequired.length} requirement(s) changed since the last run — the affected tests may need updating rather than replacing.`);
        }
        if (diff.newlyNeeded.length) {
          degradations.push(`${diff.newlyNeeded.length} requirement(s) are new since the last run.`);
        }
        if (diff.possiblyObsolete.length) {
          degradations.push(`${diff.possiblyObsolete.length} requirement(s) from the last run are gone — their tests may be obsolete, but review before deleting: they may still be protecting real behaviour.`);
        }
      }
      await chrome.storage.local.set({ [manifestKey]: manifest });
    }
  } catch (e) { console.warn('[Agentic] generation manifest skipped:', e.message); }

  // §15.1: apply what a reviewer already decided about these scenarios, so a
  // rejection does not have to be repeated on every run of the same ticket.
  try {
    if (typeof ReviewMemory === 'function' && ticketData && ticketData.key) {
      const project = String(ticketData.key).split('-')[0];
      const memory = await new ReviewMemory(chrome.storage.local, project).load();
      const applied = memory.apply(result.testCases, {
        requirementRevision: (ticketData.updated || ticketData.version) || null
      });
      result.testCases = applied.kept;
      if (applied.suppressed.length) {
        degradations.push(`${applied.suppressed.length} case(s) you previously marked irrelevant or duplicate were not proposed again.`);
      }
      if (applied.stale.length) {
        degradations.push(`${applied.stale.length} earlier review decision(s) are stale — the requirement changed underneath them and they need re-reviewing.`);
      }
      if (applied.locked.length) {
        degradations.push(`${applied.locked.length} case(s) you edited are locked and were preserved as you wrote them.`);
      }
    }
  } catch (e) { console.warn('[Agentic] review memory skipped:', e.message); }

  // §15.6: ask about the facts that DECIDE an expected result, rather than
  // inventing a specific the ticket never stated.
  if (typeof clarificationQuestions === 'function' && result.coverage?.requirements) {
    const questions = clarificationQuestions(result.coverage.requirements, result.testCases);
    if (questions.length) {
      result.clarifications = questions.slice(0, 8);
      result.unresolved = unresolvedLedger(result.coverage.requirements, questions);
      degradations.push(`${questions.length} question(s) must be answered before the expected results for some cases can be confirmed.`);
    }
  }

  // F21: if the AC coverage loop left criteria uncovered, say so explicitly.
  const acCov = result.coverage?.acCoverage;
  if (acCov && acCov.applicable && acCov.covered < acCov.total) {
    degradations.push(`${acCov.total - acCov.covered} of ${acCov.total} acceptance criteria are not clearly covered by a generated test — review the uncovered items.`);
  }

  // F12: an incomplete run must say so. A suite that stopped because it ran out
  // of budget or stalled is not the same artifact as one that covered every
  // known obligation, and both used to be returned identically.
  if (result.stopReason && result.stopReason !== 'complete') {
    const why = {
      budget_exhausted: `Generation stopped at the ${settings.testCount || 'configured'}-test budget — there may be uncovered obligations left.`,
      no_novel_scenarios: 'Generation stopped early: recent rounds produced no new distinct scenarios.',
      cancelled: 'Generation was cancelled — this suite is partial.',
      steps_exhausted: 'Generation used its full planning budget before covering every obligation.'
    }[result.stopReason];
    if (why) degradations.push(why);
  }

  const payload = {
    success: true,
    mode: 'agentic',
    testCases: result.testCases,
    stopReason: result.stopReason,
    coverage: result.coverage,
    acCoverage: acCov || null,
    // Plan 2.3: what the coverage number measured, and grounding beside it.
    coverageLabel: (self.CoverageLabels && acCov && acCov.applicable)
      ? self.CoverageLabels.labelCoverage(acCov, result.testCases, enrichedTicketData) : null,
    // F07: predicate-level coverage + the requirement inventory the ids refer to.
    requirementCoverage: result.coverage?.requirementCoverage || null,
    requirements: result.coverage?.requirements || null,
    // §15.6: open questions and the obligations that depend on them.
    clarifications: result.clarifications || null,
    unresolved: result.unresolved || null,
    // §15.2: what changed since the last run of this ticket.
    requirementChanges: result.requirementChanges || null,
    degradations, // F21: reduced-context warnings for the UI to surface
    // Plan 2.2: every evidence source and whether it was actually used.
    evidence: self.EvidenceLedger ? self.EvidenceLedger.buildEvidenceLedger({
      knowledgeGraph, ticketData: enrichedTicketData, fetchedExternal, codeChange,
      ...evidenceState
    }) : null,
    // Code-aware regression: which changes were read and what they obligated.
    codeChange: codeChange ? {
      links: codeChange.links, fetched: codeChange.fetched, gaps: codeChange.gaps,
      obligations: codeChange.obligations.map(o => ({ text: o.text, kind: o.kind, ref: o.ref, source: o.source }))
    } : null,
    distribution: result.distribution,
    // Compact planner trace: which tool each step chose and why, so an early
    // stop can be diagnosed (the real-model eval reads it).
    plannerTrace: (result.transcript || []).slice(0, 60).map(t => ({ step: t.step, tool: t.tool, source: t.source,
      focus: String((t.input && t.input.focus) || (t.input && t.input.query) || '').slice(0, 120), thought: String(t.thought || '').slice(0, 120) })),
    statistics: {
      total: result.testCases.length,
      ...result.stats,
      rejectedCount: (result.rejected || []).length,
      rejectionBreakdown: rejectionBreakdown(result.rejected)
    },
    // Final-review removals first: they are whole tests a user saw being built.
    rejected: [...(result.rejected || []).filter(r => r.stage === 'review'), ...(result.rejected || []).filter(r => r.stage !== 'review')]
      .slice(0, 50).map(r => ({ title: r.test?.title, stage: r.stage, reason: r.reason,
        // The rejected test's content, so a reviewer (and the eval) can judge the call.
        steps: (Array.isArray(r.test?.steps) ? r.test.steps : []).slice(0, 8).map(x => String(x).slice(0, 200)),
        expected_result: String(r.test?.expected_result || '').slice(0, 300) })),
    // F15: surface why similar cases were kept apart, alongside why others were removed.
    preservedDistinctions: result.preservedDistinctions || []
  };
  return payload;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { buildAgenticResult };
