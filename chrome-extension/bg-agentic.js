/**
 * bg-agentic.js — Agentic test generation (planner loop + acceptance gate + coverage), its helpers, and regenerate-with-review.
 *
 * Moved verbatim out of background.js. Plain script: the worker importScripts it,
 * so these functions stay globals and every call site is unchanged.
 */

// Multi-agent test generation handler
/**
 * Agentic test-case generation.
 *
 * A planner LLM drives an observe→decide→act loop over a tool registry (BM25
 * search, element inspection, coverage check, grounded test proposal, …). Every
 * proposed test passes the AcceptanceGate (grounding + relevance + dedup) before
 * it counts, and coverage is re-measured each round and fed back into the next
 * decision. The result is a grounded, non-duplicate, relevant suite whose size
 * is driven by coverage of the real app rather than a fixed count.
 *
 * Falls back transparently: with no crawl data, grounding is "not applicable" and
 * the gate enforces relevance + dedup against the ticket alone.
 */
// deriveAdaptiveThresholds + round2 are provided by background-utils.js.

async function handleGenerateTestCasesAgentic(data, tabId) {
  validateSettings(data.settings);
  const { ticketData, settings } = data;
  // F01: `data.appContext` is the content script's WRAPPER
  // ({appUrl, knowledgeGraph, hasContext, …}). Assigning it straight to
  // knowledgeGraph gave the verifier/coverage/BM25 an object with no top-level
  // pages/forms/apis — an empty entity index — while still being truthy, so the
  // "no crawl data" degradation never fired either. Normalize at the boundary.
  let knowledgeGraph = normalizeGenerationContext(data.appContext);

  // F21: collect degradations so the result can tell the user when the suite was
  // produced with reduced context (no crawl, failed enrichment, thin/stale
  // relevance…) instead of silently presenting it as complete.
  const degradations = [];
  // Plan 2.2: per-source state for the evidence ledger (evidence-ledger.js).
  const evidenceState = { enrichFailures: [], historical: null, existingSuite: null, extraction: null, techniques: null, embeddings: null };
  initialRunDegradations(knowledgeGraph, ticketData, degradations);

  // Enrich with external content (Confluence/Figma/Docs) when not pre-supplied.
  //
  // F09: this used to skip enrichment whenever `data.externalSources` was
  // truthy — but the content script sends the ANALYSIS step's source COUNTS
  // ({confluence: 3, figma: 1}), not the fetched content. So running Analysis
  // first made generation skip fetching every linked document and build the
  // suite from the bare ticket, while the UI still showed "Confluence ✅".
  // Only pre-supplied CONTENT may skip the fetch.
  let enrichedTicketData = ticketData;
  const preSuppliedContent = data.enrichedTicketData || data.externalContent;
  let fetchedExternal = data.externalContent || null;
  if (preSuppliedContent) {
    enrichedTicketData = data.enrichedTicketData || ticketData;
  }
  if (!preSuppliedContent) {
    try {
      const enrichResult = await enrichTicketWithExternalContent(ticketData, settings);
      enrichedTicketData = enrichResult.enrichedTicketData || ticketData;
      fetchedExternal = enrichResult.externalContent || null;
      // F25: a per-source failure must be visible, not averaged away into a
      // success. "3 Confluence pages" when two 403'd is a false claim of context.
      const failures = (enrichResult.externalSources && enrichResult.externalSources.failures) || [];
      evidenceState.enrichFailures = failures;
      for (const f of failures.slice(0, 6)) {
        degradations.push(`A linked ${f.type} source could not be read (${f.error || 'fetch failed'}) — any requirement it contains is missing from these tests.`);
      }
    } catch (e) {
      console.warn('[Agentic] external enrichment skipped:', e.message);
      degradations.push(`External content (Confluence/Figma/Docs) could not be fetched: ${e.message}. Tests were generated from the ticket alone.`);
    }
  }

  // No crawl, but a linked Figma design: ground against the design's screens,
  // buttons and fields instead of switching grounding off. Labelled "design",
  // never "verified" - the design is not the running app.
  if (!knowledgeGraph && self.FigmaDesignKG && fetchedExternal && Array.isArray(fetchedExternal.figma)) {
    const designKG = self.FigmaDesignKG.mergeDesignGraphs(fetchedExternal.figma.map(f => f && f.designGraph));
    if (designKG) {
      knowledgeGraph = designKG;
      const note = `No crawl of the app: tests were grounded against the linked Figma design (${designKG.pages.length} screen(s)). ` +
        'A match shows the design has the element, not that the built app does - crawl the app once it ships.';
      const i = degradations.findIndex(d => d.startsWith('No crawl data'));
      if (i >= 0) degradations[i] = note; else degradations.push(note);
    }
  }

  const progress = (event) => safeSendMessageToTab(tabId, { action: 'agentProgress', progress: agenticProgressView(event) });

  // Set expectations BEFORE the wait, not after it. A run that will take ten
  // minutes is fine; a run that takes ten minutes without saying so is not.
  try {
    const t = (typeof providerTuning === 'function') ? providerTuning(settings.llmProvider, settings) : null;
    if (t && typeof estimateRuntime === 'function') {
      safeSendMessageToTab(tabId, {
        action: 'agentProgress',
        progress: {
          agent: 'Planner', status: 'running', step: 0, total: t.maxSteps,
          description: `${t.maxSteps} planning steps — expected to take ${estimateRuntime(settings.llmProvider, t).label}`
        }
      });
    }
  } catch (_) {}

  // Evidence before planning: code changes, requirements, techniques, lenses,
  // existing suite (bg-agentic-evidence.js).
  const gathered = await gatherAgenticEvidence({ settings, tabId, degradations, evidenceState, knowledgeGraph, enrichedTicketData });
  enrichedTicketData = gathered.enrichedTicketData;
  const { codeChange, existingTests } = gathered;

  // ── Build the grounding + relevance + dedup gate ──
  // (crawl-mismatch reporting happens after the run — see `gate.crawlMismatch`)
  const verifier = new GroundedVerifier(knowledgeGraph, { ticketData: enrichedTicketData });
  const coverageMapper = knowledgeGraph ? new CoverageMapper(knowledgeGraph) : null;
  const adaptive = deriveAdaptiveThresholds(enrichedTicketData, knowledgeGraph, settings);
  console.log(`[Agentic] adaptive thresholds → dedup ${adaptive.dedupThreshold}, relevance ${adaptive.relevanceThreshold}`);
  const gate = new AcceptanceGate({
    knowledgeGraph,
    ticketData: enrichedTicketData,
    deps: { GroundedVerifier, SemanticDuplicateDetector },
    dedupThreshold: adaptive.dedupThreshold,
    relevanceThreshold: adaptive.relevanceThreshold,
    strictGrounding: settings.strictGrounding !== false,
    existingTests
  });

  // ── BM25 index over the knowledge graph (best-effort) ──
  let bm25 = null;
  try {
    if (knowledgeGraph && knowledgeGraph.appUrl) {
      const saved = await storageManager.loadBm25Index(knowledgeGraph.appUrl);
      if (saved) bm25 = BM25Index.deserialize(saved);
    }
    if (!bm25 && knowledgeGraph && knowledgeGraph.pages) bm25 = BM25Index.build(knowledgeGraph.pages);
  } catch (e) { console.warn('[Agentic] BM25 unavailable:', e.message); }

  // ── Dynamic distribution from ticket shape ──
  const enabledCategories = Array.isArray(settings.enabledCategories) ? settings.enabledCategories : undefined;
  const distribution = deriveDistribution(enrichedTicketData, { enabledCategories });
  // Plan 3.4: drop the security/accessibility quota when the ticket does not
  // involve it (that quota is where boilerplate came from), raise it when it does.
  if (self.StoryAsks && settings.enableStoryAsks !== false) {
    const sa = await self.StoryAsks.classifyStoryAsks(enrichedTicketData, callAI, settings);
    if (sa.ran) {
      const changes = self.StoryAsks.applyAsks(distribution, sa.asks);
      if (changes.length) console.log(`[Agentic] category mix: ${changes.join('; ')}`);
    }
  }
  console.log(`[Agentic] ticket shape: ${distribution.primary}; distribution:`, distribution.weights);

  // F11: past bugs for regression proposals (bg-agentic-support.js).
  const historicalIssues = await mineHistoricalIssues({ settings, tabId, distribution, enrichedTicketData, degradations, evidenceState });

  // ── Tool registry wiring existing capabilities ──
  // NOTE: inspect_element grounds against the crawled knowledge graph, NOT the
  // active Jira tab (the tab is the ticket page, not the app under test).

  // F17: every run needs its own identity. Epic Mode drives several concurrent
  // children through the SAME tab, and the checkpoint key was `agentic_ckpt_<tabId>`
  // — so children overwrote each other's snapshot, and whichever finished first
  // deleted it in its `finally`. Interrupting one child could not recover it, and
  // a stale result could be applied to the wrong ticket.
  const runId = `${ticketData && ticketData.key ? ticketData.key : 'run'}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const abort = { cancelled: false, runId, controller: new AbortController() };
  activeAgenticAborts.add(abort);

  // F17: the tools call the provider with these settings, so the run's abort
  // signal must ride along — otherwise cancel only stops the NEXT planner step.
  // §14: evidence the user imported earlier is reused automatically — they
  // should not have to re-upload an API contract for every ticket.
  let storedImports = null;
  try {
    storedImports = (await chrome.storage.local.get('qatalyst_imported_evidence')).qatalyst_imported_evidence || null;
  } catch (_) {}

  // Match the planner to what this provider can realistically sustain.
  const tuning = (typeof providerTuning === 'function')
    ? providerTuning(settings.llmProvider, settings)
    : { maxSteps: Math.min(40, Math.ceil((settings.testCount || 30) * 0.9) + 6),
        maxNoProgress: 4, batchSize: 5, maxOutputTokens: settings.maxTokens, local: false, note: null };
  if (tuning.note) {
    console.log(`[Agentic] ${tuning.note}`);
    degradations.push(tuning.note);
  }

  const abortableSettings = {
    ...settings,
    // A local model does not need — and is slowed by — a 16k output allowance.
    maxTokens: tuning.maxOutputTokens || settings.maxTokens,
    _abortSignal: abort.controller.signal
  };

  // Plan 4.1: what running tests in this app has taught us (app-memory.js).
  let appMemory = null;
  const appHost = self.AppMemory && knowledgeGraph && knowledgeGraph.appUrl ? self.AppMemory.hostOf(knowledgeGraph.appUrl) : '';
  if (appHost) appMemory = await self.AppMemory.load(chrome.storage.local, appHost);

  const tools = new AgentToolRegistry({
    appMemoryPrompt: appMemory ? self.AppMemory.missingLabelsPrompt(appMemory) : '',
    callAI,
    settings: abortableSettings,
    // F23: the user's reviewed analysis/scope, so their corrections and
    // exclusions actually shape the suite.
    reviewedContext: data.reviewedContext || null,
    // §14: imported evidence a crawl cannot provide — API contracts, the role and
    // state matrix, what changed in the PR, and which paths fail in production.
    importedEvidence: buildImportedEvidence(data.imports || storedImports),
    ticketData: enrichedTicketData,
    knowledgeGraph,
    bm25,
    coverageMapper,
    verifierIndex: verifier.index,
    getAcceptedTests: () => gate.getAccepted(),
    jiraSearch: makeAgenticJiraSearch(settings),
    confluenceFetch: makeAgenticConfluenceFetch(settings),
    // F5: give the registry the CoverageMapper class so run_coverage_check can
    // compute acceptance-criteria coverage even when there's no knowledge graph.
    CoverageMapper,
    // F11/F12: seed regression generation with the mined historical bugs.
    historicalIssues
  });

  // ── Budget: derive from the test-count slider ──
  const maxTests = clampInt(settings.testCount || settings.maxTestCases || 30, 8, 100);

  // Meaning-based coverage check, asked before the planner may stop as "complete".
  const coverageJudge = (settings.enableCoverageJudge !== false && self.CoverageJudge)
    ? (tests, criteria) => self.CoverageJudge.judgeCoverage(tests, criteria, enrichedTicketData, callAI, abortableSettings)
    : null;
  // Plan 2.5: provider embeddings for relevance, off by default (bg-agentic-support.js).
  const beforeAdmit = await setupProviderEmbeddings({ settings, enrichedTicketData, gate, degradations, evidenceState });

  const planner = new PlannerAgent({
    beforeAdmit,
    callAI, settings: abortableSettings, tools, gate, coverageJudge,
    ticketData: enrichedTicketData,
    distribution,
    allocateCounts: (self.DynamicDistribution && self.DynamicDistribution.allocateCounts) || undefined,
    onProgress: progress,
    isCancelled: () => abort.cancelled,
    budget: {
      maxTests,
      // Provider-aware: the planner makes one SEQUENTIAL call per step, so a
      // step budget tuned for a hosted model (33 calls) becomes 30-60 minutes
      // against a local 7B model. Local providers get a short loop with larger
      // batches — the same suite in a handful of calls instead of dozens.
      maxSteps: tuning.maxSteps,
      coverageTarget: clampInt(settings.coverageTarget || 80, 40, 100),
      maxNoProgress: tuning.maxNoProgress,
      batchSize: tuning.batchSize
    }
  });

  // F15: keep the service worker alive from WITHIN the worker and checkpoint.
  // The old keepalive posted a message to the content TAB, which does nothing to
  // the SW idle timer — a stall between LLM chunks could kill the worker and lose
  // the whole in-memory suite. Calling an async extension API resets the 30s idle
  // timer, and we snapshot accepted tests to session storage each tick so a
  // termination leaves a recoverable partial suite instead of nothing.
  const ckptKey = `agentic_ckpt_${runId}`;
  const keepAlive = startRunKeepAlive({ runId, tabId, gate, ticketData, ckptKey });
  let completedCleanly = false;
  try {
    const result = await planner.run();

    // Surface a real reason when nothing was produced, instead of a silent "0 tests".
    if (!result.testCases || result.testCases.length === 0) {
      return { error: noTestsReason(result, settings) };
    }

    // Checks on the finished suite (bg-agentic-checks.js).
    await applyPostRunChecks({ result, settings, degradations, enrichedTicketData, gate, knowledgeGraph, tools, appMemory, coverageMapper, coverageJudge });

    // Notes, labels and the response payload (bg-agentic-result.js).
    const out = await buildAgenticResult({ result, ticketData, settings, knowledgeGraph, degradations, enrichedTicketData, fetchedExternal, codeChange, gate, evidenceState });
    if (out && !out.error) completedCleanly = true;
    return out;
  } finally {
    clearInterval(keepAlive);
    activeAgenticAborts.delete(abort);
    // F17: only a run that DELIVERED its suite clears its checkpoint. The old
    // `finally` deleted it on every exit — including the cancel and crash paths
    // the checkpoint existed for — so nothing was ever recoverable, and a
    // concurrent epic child could delete a sibling's snapshot on its way out.
    if (completedCleanly) {
      try { chrome.storage.session.remove(ckptKey); } catch (_) {}
    } else {
      try {
        chrome.storage.session.set({ [ckptKey]: {
          runId, tabId,
          tests: gate.getAccepted(),
          ts: Date.now(),
          ticketKey: ticketData && ticketData.key,
          stage: abort.cancelled ? 'cancelled' : 'interrupted',
          recoverable: gate.getAccepted().length > 0
        } });
      } catch (_) {}
    }
  }
}
