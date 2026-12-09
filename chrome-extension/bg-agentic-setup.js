/**
 * bg-agentic-setup.js — run setup helpers for the agentic handler, split out of
 * bg-agentic.js (IMPROVEMENT_PLAN cleanup): crawl warnings, historical bugs,
 * provider embeddings, the worker keep-alive, and the "nothing produced" reason.
 *
 * Service-worker globals (importScripts), like the other bg-*.js files.
 */
/**
 * Warnings about the evidence a run starts with: no crawl, a stale or partial
 * crawl, a crawl that matched nothing, unreadable attachments.
 */
function initialRunDegradations(knowledgeGraph, ticketData, degradations) {
  if (!knowledgeGraph) {
    degradations.push('No crawl data for this app — tests could not be grounded against real UI and are flagged unverified. Crawl the app for higher-quality tests.');
  } else if (knowledgeGraph.stale) {
    degradations.push(`Crawl data is ${knowledgeGraph.stalenessDays}d old (> ${knowledgeGraph.staleAfterDays}d) — it may no longer match the live app. Consider re-crawling.`);
  } else if (knowledgeGraph.explorationGaps && knowledgeGraph.explorationGaps.some(g => g.kind === 'budget_cutoff')) {
    // F19: pages the crawl never reached are gaps in the evidence, not proof the
    // app lacks those screens.
    const gap = knowledgeGraph.explorationGaps.find(g => g.kind === 'budget_cutoff');
    degradations.push(`The crawl stopped before visiting ${gap.remaining} discovered page(s) — features on them could not be grounded.`);
  } else if (knowledgeGraph.noRelevantPages) {
    degradations.push('No crawled pages matched this ticket — grounding is effectively ticket-only. Verify the right app was crawled.');
  } else if (knowledgeGraph.lowRelevance) {
    degradations.push('Few crawled pages matched this ticket — grounding context is thin.');
  }

  // F24: an attachment that could not be read is missing evidence, and the user
  // must be told — a spec nobody could parse is not the same as no spec.
  for (const u of ((ticketData && ticketData.unreadableAttachments) || []).slice(0, 5)) {
    degradations.push(`Attachment "${u.fileName}" could not be read (${u.reason}) — any requirement it contains is missing from these tests.`);
  }
}

/**
 * F11: past bugs related to this ticket, when regression is in scope and Jira is
 * configured. Records its state for the evidence ledger.
 * @returns {Promise<object[]>} historical issues
 */
async function mineHistoricalIssues({ settings, tabId, distribution, enrichedTicketData, degradations, evidenceState }) {
  // When enabled and Jira is reachable, proactively pull related past bugs so
  // regression proposals are grounded in real history. This makes the previously
  // inert `enableHistoricalMining` toggle functional and feeds the previously-dead
  // "Mining historical bugs…" progress UI (content.js:historicalMiningProgress).
  let historicalIssues = [];
  const wRegression = (distribution.weights && (distribution.weights.Regression || distribution.weights.regression)) || 0;
  evidenceState.historical = { enabled: settings.enableHistoricalMining !== false && wRegression > 0, configured: false, count: 0, error: null };
  if (settings.enableHistoricalMining !== false && wRegression > 0) {
    const jiraSearch = makeAgenticJiraSearch(settings);
    evidenceState.historical.configured = !!jiraSearch;
    if (jiraSearch) {
      try {
        safeSendMessageToTab(tabId, { action: 'historicalMiningProgress', progress: { phase: 'search', message: 'Mining historical bugs…' } });
        const jql = buildHistoricalJql(enrichedTicketData, settings);
        if (jql) historicalIssues = await jiraSearch(jql) || [];
        safeSendMessageToTab(tabId, { action: 'historicalMiningProgress', progress: { phase: 'done', found: historicalIssues.length } });
        console.log(`[Agentic] historical mining: ${historicalIssues.length} related issue(s) via JQL`);
        evidenceState.historical.count = historicalIssues.length;
      } catch (e) {
        console.warn('[Agentic] historical mining skipped:', e.message);
        evidenceState.historical.error = e.message;
      }
    } else {
      console.log('[Agentic] historical mining enabled but Jira not configured (need base URL + email + API token)');
      degradations.push('Historical mining is enabled but Jira is not configured (base URL + email + API token) — regression tests were not grounded in past bugs.');
    }
  }
  return historicalIssues;
}

/**
 * Plan 2.5: provider embeddings for relevance (opt-in until calibrated). Sets the
 * gate's semantic reference and returns the planner's beforeAdmit hook, or null.
 */
async function setupProviderEmbeddings({ settings, enrichedTicketData, gate, degradations, evidenceState }) {
  let beforeAdmit = null;
  const embedder = self.SemanticEmbedder ? self.SemanticEmbedder.createEmbedder(settings) : null;
  if (embedder) {
    try {
      const t = enrichedTicketData || {};
      const refText = [t.summary, t.description, t.acceptanceCriteria || t.acceptance_criteria,
        ...((t.codeChange && t.codeChange.obligations) || []).map(o => o.text)].filter(Boolean).join('\n');
      const [reference] = await embedder.embed([refText]);
      gate.semantic = { reference, threshold: Number(settings.semanticRelevanceThreshold) || 0.4 };
      const textOf = (tc) => [tc.title, tc.description, tc.expected_result, ...(Array.isArray(tc.steps) ? tc.steps : [])].filter(Boolean).join(' ');
      beforeAdmit = async (batch) => {
        const vecs = await embedder.embed(batch.map(textOf));
        batch.forEach((tc, i) => { tc._semVec = vecs[i]; });
      };
      evidenceState.embeddings = { enabled: true, ran: true, count: 1, reason: null };
    } catch (e) {
      degradations.push(`Provider embeddings are switched on but failed (${e.message}) — relevance used the offline word-based check only.`);
      evidenceState.embeddings = { enabled: true, ran: false, count: 0, reason: e.message };
    }
  }
  return beforeAdmit;
}


/**
 * F15: keep the service worker alive from WITHIN the worker and checkpoint the
 * accepted tests every 5 s, so a terminated worker leaves a recoverable suite.
 * @returns the interval id (clear it when the run ends)
 */
function startRunKeepAlive({ runId, tabId, gate, ticketData, ckptKey }) {
  return setInterval(() => {
    try { chrome.runtime.getPlatformInfo(() => {}); } catch (_) {}
    try {
      chrome.storage.session.set({ [ckptKey]: {
        runId, tabId,
        tests: gate.getAccepted(),
        ts: Date.now(),
        ticketKey: ticketData && ticketData.key,
        // F17: the ticket revision this suite was built from, so a resumed run
        // can tell whether the ticket has changed underneath it.
        ticketRevision: (ticketData && (ticketData.updated || ticketData.version)) || null,
        stage: 'planning'
      } });
    } catch (_) {}
    // Also nudge the content script so its UI heartbeat/lastSeen stays fresh.
    safeSendMessageToTab(tabId, { action: 'keepAlive', timestamp: Date.now() });
  }, 5000);
}

/** Why a run produced no tests, in words the user can act on. */
function noTestsReason(result, settings) {
  const aiErr = result.stats?.aiError?.error;
  const rb = rejectionBreakdown(result.rejected);
  const rejectedCount = (result.rejected || []).length;
  let reason;
  if (aiErr) {
    reason = settings.llmProvider === 'ollama'
      ? `Test generation failed: Ollama returned an error (${aiErr})`
      : `Test generation failed: the AI provider returned an error (${aiErr}). Check that your selected model ("${settings.llmModel}") is valid for your ${settings.llmProvider} API key.`;
  } else if (rejectedCount > 0 && rb.grounding === rejectedCount) {
    // Telling someone to "crawl the app first" when they already have a
    // 70-page crawl is worse than useless. All-grounding rejection means the
    // crawl does not cover THIS ticket — commonly because the feature is not
    // built yet, or the crawl is of a different area.
    reason = `Generated ${rejectedCount} candidate test(s), but none could be matched against the crawled app. ` +
      `This usually means the crawl does not cover this feature — either it is not built yet, or a different part of the app was crawled. ` +
      `Re-crawl the screens this ticket is about, or turn off "Use Crawled Data in Test Generation" in Settings to generate specification-level tests from the ticket alone.`;
  } else if (rejectedCount > 0) {
    reason = `Generated ${rejectedCount} candidate test(s), but all were filtered out by the quality gate (${JSON.stringify(rb)}). Try lowering the relevance/dedup thresholds, or adding more detail to the ticket.`;
  } else {
    reason = 'No test cases were generated. The AI returned no parseable test cases — check the service-worker console (chrome://extensions → QAtalyst → service worker) for details.';
  }
  console.error('[Agentic] 0 tests produced:', reason, result.stats);
  return reason;
}
