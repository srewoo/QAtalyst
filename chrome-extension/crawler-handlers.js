/**
 * Crawler Message Handlers - Handle crawler-related messages
 * Version: 11.0.0
 * Processes crawler requests from content script and popup
 */

/**
 * Send message to all extension windows
 */
function broadcastMessage(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    // Ignore if no listeners
  });
}

const CRAWLER_LOGIN_KEYS = ['crawlerLoginEnabled', 'crawlerLoginUrl', 'crawlerLoginUsernameSelector',
  'crawlerLoginPasswordSelector', 'crawlerLoginSubmitSelector', 'crawlerLoginSuccessPattern',
  'crawlerLoginUsername', 'crawlerLoginPassword'];

/**
 * The CrawlerAuth config saved in Options → Crawler, decrypted here in the
 * worker, or null when automatic login is off, incomplete or undecryptable
 * (e.g. passphrase vault locked) — the crawl then proceeds without it.
 */
async function loadCrawlerAutoLogin() {
  try {
    const s = await chrome.storage.sync.get(CRAWLER_LOGIN_KEYS);
    if (s.crawlerLoginEnabled !== true || !s.crawlerLoginUrl) return null;
    const decrypt = (v) => (v && typeof securityManager !== 'undefined')
      ? securityManager.decryptApiKeyFromStorage(v) : Promise.resolve(v || '');
    const [username, password] = await Promise.all([decrypt(s.crawlerLoginUsername), decrypt(s.crawlerLoginPassword)]);
    const cfg = {
      enabled: true,
      loginUrl: s.crawlerLoginUrl,
      usernameSelector: s.crawlerLoginUsernameSelector,
      passwordSelector: s.crawlerLoginPasswordSelector,
      submitSelector: s.crawlerLoginSubmitSelector || undefined,
      submitByEnter: !s.crawlerLoginSubmitSelector,
      successUrlPattern: s.crawlerLoginSuccessPattern || undefined,
      username,
      password
    };
    const v = typeof validateAuthConfig === 'function' ? validateAuthConfig(cfg) : { valid: true, errors: [] };
    if (!v.valid) {
      console.warn(`⚠️ Automatic login skipped: ${v.errors.join('; ')}`);
      return null;
    }
    return cfg;
  } catch (e) {
    console.warn('⚠️ Automatic login settings unavailable:', e.message);
    return null;
  }
}

/**
 * Set this crawl's authentication settings. Both are written on every crawl,
 * never only when on: CONFIG lives as long as the worker, so a session-reuse
 * crawl used to leave auth-URL crawling on for every later crawl that had the
 * checkbox unticked. A null autoLogin clears a previous crawl's.
 */
async function applyCrawlAuthSettings(data) {
  CONFIG.set('crawler.authentication.useCurrentSession', !!(data && data.useCurrentSession));
  if (data && data.useCurrentSession) console.log('🔐 Authenticated crawling enabled: using current browser session');

  const autoLogin = await loadCrawlerAutoLogin();
  CONFIG.set('crawler.authentication.autoLogin', autoLogin);
  if (autoLogin) console.log(`🔐 Automatic login configured for ${new URL(autoLogin.loginUrl).host}`);
}

/**
 * Handle start crawl request
 */
async function handleStartCrawl(data) {
  try {
    console.log('🕷️ Starting web app crawl...');

    // Get current tab
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab) {
      throw new Error('No active tab found');
    }

    // Host access to the app under test is optional and granted from the popup.
    // Without it every injection fails one page at a time; fail once, clearly.
    const startUrl = data?.startUrl || tab.url;
    if (self.HostPermissions && !(await self.HostPermissions.hasHostAccess(startUrl, { siblings: true }))) {
      throw new Error(`QAtalyst does not have access to ${new URL(startUrl).hostname}. Start the crawl from the extension popup and allow site access.`);
    }

    // Get crawler settings from chrome.storage (UI settings) to override config.json
    const userSettings = await chrome.storage.sync.get([
      'enableDuplicateDetection',
      'detectParameterizedUrls',
      'maxSamplesPerPattern',
      'captureResponseBodies',
      'scrollTriggerEnabled'
    ]);

    // Apply user settings to CONFIG if they exist (use CONFIG.set() method)
    if (userSettings.enableDuplicateDetection !== undefined) {
      CONFIG.set('crawler.duplicateDetection.enabled', userSettings.enableDuplicateDetection);
    }
    if (userSettings.detectParameterizedUrls !== undefined) {
      CONFIG.set('crawler.duplicateDetection.detectParameterizedUrls', userSettings.detectParameterizedUrls);
    }
    if (userSettings.maxSamplesPerPattern !== undefined) {
      CONFIG.set('crawler.duplicateDetection.maxSamplesPerPattern', userSettings.maxSamplesPerPattern);
    }
    // Deep Capture (A-tier) toggles — map UI keys to the CONFIG paths the
    // crawler reads (network-interceptor + scroll-trigger).
    if (userSettings.captureResponseBodies !== undefined) {
      CONFIG.set('network.responseBodyCapture.enabled', userSettings.captureResponseBodies);
    }
    if (userSettings.scrollTriggerEnabled !== undefined) {
      CONFIG.set('crawler.scrollTrigger.enabled', userSettings.scrollTriggerEnabled);
    }

    console.log('🎛️ Crawler Settings:', {
      enableDuplicateDetection: CONFIG.get('crawler.duplicateDetection.enabled'),
      detectParameterizedUrls: CONFIG.get('crawler.duplicateDetection.detectParameterizedUrls'),
      maxSamplesPerPattern: CONFIG.get('crawler.duplicateDetection.maxSamplesPerPattern'),
      captureResponseBodies: CONFIG.get('network.responseBodyCapture.enabled', true),
      scrollTriggerEnabled: CONFIG.get('crawler.scrollTrigger.enabled', true)
    });

    await applyCrawlAuthSettings(data);

    // Get crawler settings from config.json
    const config = {
      startUrl: data.startUrl || tab.url,
      maxPages: data.maxPages || CONFIG.get('crawler.limits.maxPages', 1000),
      maxDepth: data.maxDepth || CONFIG.get('crawler.limits.maxDepth', 10),
      delay: data.delay || CONFIG.get('crawler.delays.betweenPages', 1000),
      tabId: tab.id
    };

    // Create and start crawler
    activeCrawler = new WebAppCrawler(config);

    // P0.3: Start heartbeat to checkpoint crawler state every 10s
    startCrawlHeartbeat();

    const knowledgeGraph = await activeCrawler.crawl();

    // P0.3: Stop heartbeat after crawl completes
    stopCrawlHeartbeat();

    console.log('✅ Crawl complete');

    // Save knowledge graph to storage (no embeddings)
    console.log('💾 Saving knowledge graph...');
    await storageManager.saveEmbeddings(config.startUrl, {
      appUrl: config.startUrl,
      embeddings: [], // Empty array (no embeddings)
      knowledgeGraph: knowledgeGraph,
      crawledAt: new Date().toISOString(),
      model: null,
      dimensions: 0,
      totalTokens: 0,
      cost: 0,
      provider: null
    });

    // F26: the graph is committed — only NOW is it safe to drop the page batches
    // it was assembled from. buildKnowledgeGraph() used to delete them before
    // this save ran, so a failure here lost the entire crawl.
    if (activeCrawler && typeof activeCrawler.releasePageBatches === 'function') {
      await activeCrawler.releasePageBatches();
    }
    // F26: the crawl completed — its resume state is no longer a recovery point.
    if (activeCrawler && typeof activeCrawler.clearResumeState === 'function') {
      await activeCrawler.clearResumeState();
    }
    console.log(`✅ Saved knowledge graph with ${knowledgeGraph.totalPages} pages`);

    // Index eagerly so the first query after a crawl doesn't pay the build cost —
    // and, on an incremental crawl, re-vectorise ONLY the pages that changed.
    // Rebuilding the whole index re-tokenises every page in the graph, which on a
    // large app is the most expensive part of the run, so "only crawl what
    // changed" was still paying the full indexing cost every time.
    try {
      const pages = Array.isArray(knowledgeGraph.pages)
        ? knowledgeGraph.pages : Object.values(knowledgeGraph.pages || {});
      const changed = pages.filter(p => p && !p._reused);
      const reused = pages.length - changed.length;

      let bm25 = null;
      if (reused > 0 && changed.length < pages.length) {
        const saved = await storageManager.loadBm25Index(config.startUrl).catch(() => null);
        if (saved) {
          bm25 = BM25Index.update(BM25Index.deserialize(saved), changed,
            // Drop anything the graph no longer contains, so the corpus
            // statistics cannot drift against pages that are gone.
            [...new Set(Object.keys(BM25Index.deserialize(saved).docs || {}))]
              .filter(u => !pages.some(p => (p.url || p.metadata?.url) === u)));
          console.log(`♻️  BM25 updated incrementally: ${changed.length} re-indexed, ${reused} reused`);
        }
      }
      if (!bm25) {
        await storageManager.deleteBm25Index(config.startUrl);
        bm25 = BM25Index.build(knowledgeGraph.pages);
        console.log(`✅ BM25 index built (${bm25.N} docs)`);
      }
      await storageManager.saveBm25Index(config.startUrl, bm25.serialize());
    } catch (e) {
      console.warn('⚠️ BM25 index build failed (will retry on first query):', e.message);
    }

    const result = {
      pages: knowledgeGraph.totalPages,
      // Report what was actually looked at, so "50 pages" cannot hide the fact
      // that only 3 were crawled this time.
      incremental: knowledgeGraph.incremental || null,
      features: knowledgeGraph.stats.totalFeatures,
      apis: knowledgeGraph.stats.totalApis,
      appUrl: config.startUrl,
      timestamp: new Date().toISOString(),
      duration: knowledgeGraph.duration
    };

    // Store last crawl result and clear active crawl flag
    await chrome.storage.local.set({
      lastCrawlResult: result
    });
    await chrome.storage.local.remove('activeCrawl');

    // Broadcast completion to progress window
    broadcastMessage({
      action: 'crawlComplete',
      result: result
    });

    // Send modal notification to the tab that initiated the crawl
    try {
      await chrome.tabs.sendMessage(tab.id, {
        action: 'showCrawlCompleteModal',
        result: result
      });
    } catch (error) {
      // Tab may be closed or navigated away, ignore
      console.log('Could not send modal to initiating tab (tab may be closed)');
    }

    // Send desktop notification
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '✅ Crawl Complete!',
      message: `${result.pages} pages, ${result.features} features, ${result.apis} APIs`,
      priority: 2,
      requireInteraction: false
    });

    return {
      success: true,
      result: result
    };
  } catch (error) {
    console.error('Crawl failed:', error.message);

    // Clear active crawl flag - non-critical cleanup
    await chrome.storage.local.remove('activeCrawl').catch(cleanupErr => {
      console.warn('Failed to clear activeCrawl flag during error handling:', cleanupErr.message);
    });

    // Broadcast error to progress window
    broadcastMessage({
      action: 'crawlError',
      error: error.message
    });

    return {
      success: false,
      error: error.message
    };
  } finally {
    // P0.3: Ensure heartbeat is stopped (cleanup)
    stopCrawlHeartbeat();

    activeCrawler = null;

    // CRITICAL: Always cleanup resource blocker, even on errors
    // This prevents CSS/images from being blocked after crawl ends
    try {
      if (globalResourceBlocker) {
        await globalResourceBlocker.stop();
        console.log('✅ Resource blocker cleanup complete');
      }
    } catch (cleanupError) {
      console.error('⚠️ Failed to cleanup resource blocker:', cleanupError);
    }
  }
}

/**
 * Handle stop crawl request
 */
async function handleStopCrawl() {
  if (activeCrawler) {
    console.log('⏹️ Stopping crawler...');

    // Stop the crawler
    await activeCrawler.stop();
    activeCrawler = null;

    // Clear active crawl flag from storage - non-critical cleanup
    await chrome.storage.local.remove('activeCrawl').catch(err => {
      console.warn('Failed to clear activeCrawl flag:', err.message);
    });

    // Broadcast stop message to all extension windows
    broadcastMessage({
      action: 'crawlStopped',
      message: 'Crawl stopped by user'
    });

    console.log('✅ Crawler stopped successfully');

    return { success: true, message: 'Crawl stopped successfully' };
  }

  return { success: false, error: 'No active crawler' };
}

/**
 * Handle pause/resume crawl
 */
async function handlePauseCrawl() {
  if (activeCrawler) {
    if (activeCrawler.isPaused) {
      activeCrawler.resume();
      return { success: true, status: 'resumed' };
    } else {
      activeCrawler.pause();
      return { success: true, status: 'paused' };
    }
  }
  return { success: false, error: 'No active crawler' };
}

/**
 * Relevance flags for a graph small enough to ship whole: how many of its pages
 * match the ticket. Built in memory — a ≤30-page BM25 index is trivial.
 * @param {Object} pagesByUrlMap - pages keyed by URL
 * @param {Object} ticketData - { summary, description }
 * @returns {Object} relevantPageCount / lowRelevance / noRelevantPages / filterMethod
 */
function relevanceVerdict(pagesByUrlMap, ticketData) {
  const queryText = `${ticketData.summary || ''} ${ticketData.description || ''}`;
  const pageCount = Object.keys(pagesByUrlMap || {}).length;
  let relevant = 0;
  try {
    relevant = BM25Index.build(pagesByUrlMap).search(queryText, pageCount).filter(r => r.score > 0).length;
  } catch (e) {
    // Unscorable: report nothing rather than claim "no relevant pages".
    console.warn('[LOAD GRAPH] ⚠️ Relevance check failed:', e.message);
    return {};
  }
  return {
    relevantPageCount: relevant,
    lowRelevance: relevant < 3,
    noRelevantPages: relevant === 0,
    filterMethod: 'bm25-check'
  };
}

/**
 * Handle load embeddings request
 * Uses smart keyword-based filtering to send only relevant pages
 */
async function handleLoadEmbeddings(data) {
  try {
    const embeddingData = await storageManager.loadEmbeddings(data.appUrl);

    if (!embeddingData) {
      return {
        success: false,
        error: 'No embeddings found for this app'
      };
    }

    // F02: the crawler emits `pages` as an ARRAY, but every lookup below (and in
    // GraphFilter / the verifier / coverage) is BY URL. Normalize once, here, so
    // `allPages[url]` resolves instead of silently returning undefined for every
    // hit — which transferred ZERO pages for any graph over MAX_PAGES_TO_SEND.
    if (embeddingData.knowledgeGraph) {
      embeddingData.knowledgeGraph = {
        ...embeddingData.knowledgeGraph,
        pages: pagesByUrl(embeddingData.knowledgeGraph.pages)
      };
    }

    // Calculate knowledge graph size
    const fullPageCount = embeddingData.knowledgeGraph?.pages
      ? Object.keys(embeddingData.knowledgeGraph.pages).length
      : 0;

    console.log(`[LOAD GRAPH] Full knowledge graph: ${fullPageCount} pages`);

    // CRITICAL FIX: For large graphs, filter by ticket keywords before sending
    // Only send the most relevant 30 pages instead of all 1097!
    const MAX_PAGES_TO_SEND = 30; // Top 30 most relevant pages (safer for quota)
    let knowledgeGraphToSend = embeddingData.knowledgeGraph;
    let wasFiltered = false;

    if (fullPageCount > MAX_PAGES_TO_SEND && data.ticketData) {
      console.log(`[LOAD GRAPH] 🎯 Filtering ${fullPageCount} pages by ticket relevance...`);

      // Load (or lazily build) the BM25 index for this app
      let bm25 = null;
      try {
        const saved = await storageManager.loadBm25Index(data.appUrl);
        if (saved) {
          bm25 = BM25Index.deserialize(saved);
          console.log(`[LOAD GRAPH] ✅ Loaded BM25 index (${bm25.N} docs, built ${new Date(bm25.builtAt).toLocaleTimeString()})`);
        }
      } catch (e) {
        console.warn('[LOAD GRAPH] ⚠️ Could not load BM25 index:', e.message);
      }

      if (!bm25 && embeddingData.knowledgeGraph?.pages) {
        console.log('[LOAD GRAPH] 🔨 Building BM25 index lazily...');
        const t0 = Date.now();
        bm25 = BM25Index.build(embeddingData.knowledgeGraph.pages);
        console.log(`[LOAD GRAPH] ✅ BM25 built in ${Date.now() - t0}ms`);
        storageManager.saveBm25Index(data.appUrl, bm25.serialize())
          .catch(e => console.warn('[LOAD GRAPH] Failed to persist BM25 index:', e.message));
      }

      if (bm25) {
        // BM25 semantic relevance scoring
        const queryText = `${data.ticketData.summary || ''} ${data.ticketData.description || ''}`;
        // F17: keep ONLY pages that genuinely matched the ticket (score > 0).
        // The old code padded up to 30 with arbitrary insertion-order pages, so a
        // ticket with 4 relevant pages shipped with 26 pages of noise that diluted
        // grounding. We now send only what matched — fewer, cleaner — and report
        // the count so the host can warn when relevance is thin (feeds F21).
        const topResults = bm25.search(queryText, MAX_PAGES_TO_SEND).filter(r => r.score > 0);
        console.log(`[LOAD GRAPH] 🎯 BM25 relevant pages: ${topResults.length} (top "${topResults[0]?.url}" score ${topResults[0]?.score?.toFixed(2)})`);

        const allPages = embeddingData.knowledgeGraph.pages;
        const filteredPages = {};
        for (const { url } of topResults) {
          if (allPages[url]) filteredPages[url] = GraphFilter.stripPageData(allPages[url]);
        }

        const relevantCount = Object.keys(filteredPages).length;
        knowledgeGraphToSend = {
          ...embeddingData.knowledgeGraph,
          pages: filteredPages,
          filteredForTransfer: true,
          transferPageCount: relevantCount,
          relevantPageCount: relevantCount,
          // F21: surface thin/absent relevance so the UI can tell the user the
          // suite was generated against little or no ticket-relevant crawl data.
          lowRelevance: relevantCount < 3,
          noRelevantPages: relevantCount === 0,
          filterMethod: 'bm25',
          filterQuery: queryText.slice(0, 120),
        };
      } else {
        // Fallback: legacy keyword scoring
        console.log('[LOAD GRAPH] ⚠️ BM25 unavailable, falling back to keyword scoring');
        knowledgeGraphToSend = GraphFilter.filterByRelevance(
          embeddingData.knowledgeGraph,
          data.ticketData,
          MAX_PAGES_TO_SEND
        );
      }

      wasFiltered = true;
    } else if (fullPageCount > MAX_PAGES_TO_SEND) {
      // Fallback: no ticket data, just take last N pages
      console.log(`[LOAD GRAPH] ⚠️ No ticket data, taking last ${MAX_PAGES_TO_SEND} pages...`);

      const pages = Object.entries(embeddingData.knowledgeGraph.pages || {});
      const subsetPages = Object.fromEntries(pages.slice(-MAX_PAGES_TO_SEND));

      knowledgeGraphToSend = {
        ...embeddingData.knowledgeGraph,
        pages: subsetPages,
        totalPages: fullPageCount,
        filteredForTransfer: true,
        transferPageCount: MAX_PAGES_TO_SEND,
        filterMethod: 'recent-pages'
      };

      wasFiltered = true;
    } else if (fullPageCount > 0 && data.ticketData) {
      // Small graphs ship whole, but still need a relevance verdict: without it
      // an unrelated small crawl was never flagged noRelevantPages, so grounding
      // was enforced against an app the ticket is not about, and the host could
      // not tell a supporting crawl with nothing to offer from a useful one.
      knowledgeGraphToSend = {
        ...embeddingData.knowledgeGraph,
        ...relevanceVerdict(embeddingData.knowledgeGraph.pages, data.ticketData)
      };
    }

    // F19: compute knowledge-graph staleness so the UI can warn that tests are
    // being grounded against a crawl that may no longer match the live app. TTL
    // is configurable (kgStalenessDays, default 14). crawledAt was previously
    // only displayed, never compared to now.
    const staleAfterDays = Number(data.kgStalenessDays) > 0 ? Number(data.kgStalenessDays) : 14;
    let stalenessDays = null, stale = false;
    if (embeddingData.crawledAt) {
      const ageMs = Date.now() - new Date(embeddingData.crawledAt).getTime();
      if (Number.isFinite(ageMs) && ageMs >= 0) {
        stalenessDays = Math.floor(ageMs / 86400000);
        stale = stalenessDays > staleAfterDays;
      }
    }
    if (stale) console.log(`[LOAD GRAPH] ⚠️ Knowledge graph is ${stalenessDays}d old (> ${staleAfterDays}d) — may not match the live app`);

    // Send filtered knowledge graph to content script
    // ContextAnalysisAgent will run in orchestrator (every time tests are generated)
    console.log(`[LOAD GRAPH] 📨 Sending filtered knowledge graph to content script`);
    console.log(`   Pages: ${Object.keys(knowledgeGraphToSend?.pages || {}).length} / ${fullPageCount}`);

    return {
      success: true,
      useBridge: false,
      result: {
        appUrl: embeddingData.appUrl,
        crawledAt: embeddingData.crawledAt,
        stalenessDays,           // F19
        stale,                   // F19
        staleAfterDays,          // F19
        pageCount: fullPageCount,
        // F02: report what was ACTUALLY transferred. This was hard-coded to
        // MAX_PAGES_TO_SEND whenever filtering ran, so a transfer of 3 relevant
        // pages (or of 0) was reported to the UI as 30.
        transferPageCount: Object.keys(knowledgeGraphToSend?.pages || {}).length,
        knowledgeGraph: knowledgeGraphToSend, // Send full filtered graph (will be analyzed by orchestrator)
        hasContext: !!knowledgeGraphToSend
      }
    };
  } catch (error) {
    console.error('[LOAD GRAPH] ❌ Error:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle search embeddings request
 */
async function handleSearchEmbeddings(data) {
  return {
    success: false,
    error: 'Embeddings are disabled. Local ML libraries do not work in Chrome extensions due to CSP restrictions.'
  };
}

/**
 * Handle get app context for test generation
 */
async function handleGetAppContext(data) {
  // No embeddings available, return empty context
  return {
    success: true,
    context: null
  };
}

/**
 * Handle export embeddings
 */
async function handleExportEmbeddings(data) {
  try {
    const format = data.format || 'both'; // Default: export BOTH formats
    let filename;
    let result = {};

    if (format === 'both') {
      // Export both JSON and Markdown
      const files = await storageManager.exportBothFormats(data.appUrl);
      result = {
        success: true,
        files: files,
        message: `Exported both formats: ${files.json} and ${files.markdown}`
      };
    } else if (format === 'json') {
      filename = await storageManager.exportToJSON(data.appUrl);
      result = { success: true, filename };
    } else if (format === 'markdown' || format === 'md') {
      filename = await storageManager.exportToMarkdown(data.appUrl);
      result = { success: true, filename };
    } else if (format === 'binary') {
      filename = await storageManager.exportToBinary(data.appUrl);
      result = { success: true, filename };
    } else {
      throw new Error('Invalid export format. Use: both, json, markdown, or binary');
    }

    return result;
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle import embeddings
 */
async function handleImportEmbeddings(data) {
  try {
    // Detect format and parse accordingly
    let parsedData;
    let format = 'json';

    // Check if data is a string (might be JSON or Markdown)
    if (typeof data === 'string') {
      // Detect format based on content
      if (data.trim().startsWith('#') || data.includes('## ')) {
        // Markdown format
        format = 'markdown';
        parsedData = parseMarkdownImport(data);
        console.log('📝 Importing Markdown format (knowledge graph only)');
      } else {
        // JSON format
        try {
          parsedData = JSON.parse(data);
          console.log('📄 Importing JSON format');
        } catch (e) {
          throw new Error('Invalid JSON format');
        }
      }
    } else {
      // Already parsed object
      parsedData = data;
    }

    // Validate data
    if (!parsedData || !parsedData.appUrl) {
      throw new Error('Invalid import data: missing appUrl');
    }

    // Check if knowledge graph exists
    if (!parsedData.knowledgeGraph) {
      throw new Error('Invalid import data: missing knowledgeGraph');
    }

    // Prepare data for storage
    const importData = {
      appUrl: parsedData.appUrl,
      embeddings: parsedData.embeddings || [], // Empty array if no embeddings
      knowledgeGraph: parsedData.knowledgeGraph,
      metadata: parsedData.metadata || {
        appUrl: parsedData.appUrl,
        model: null,
        dimensions: 0,
        totalTokens: 0,
        cost: 0,
        provider: null,
        crawledAt: parsedData.crawledAt || new Date().toISOString(),
        importedFrom: format
      },
      crawledAt: parsedData.crawledAt || Date.now(),
      version: parsedData.version || '11.0.0'
    };

    // Save to storage
    await storageManager.saveEmbeddings(importData.appUrl, importData);

    const pageCount = importData.knowledgeGraph.totalPages || 0;

    return {
      success: true,
      message: `Imported ${pageCount} pages from ${format}`,
      format: format,
      pages: pageCount
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Parse Markdown import file back to knowledge graph
 */
function parseMarkdownImport(markdown) {
  // This is a simplified parser - MD format is lossy
  // We can only recover basic structure

  console.warn('⚠️ Markdown import is limited - some data may be lost');

  // Extract app URL
  const appUrlMatch = markdown.match(/\*\*Application:\*\*\s+(.+)/);
  const appUrl = appUrlMatch ? appUrlMatch[1].trim() : 'imported-from-markdown';

  // Extract crawl date
  const dateMatch = markdown.match(/\*\*Crawled:\*\*\s+(.+)/);
  const crawledAt = dateMatch ? new Date(dateMatch[1].trim()).getTime() : Date.now();

  // Extract total pages
  const pagesMatch = markdown.match(/\*\*Total Pages:\*\*\s+(\d+)/);
  const totalPages = pagesMatch ? parseInt(pagesMatch[1]) : 0;

  // Note: Full page data reconstruction from MD is complex
  // For now, just return basic structure
  // TODO: Could add full MD parsing if needed

  return {
    appUrl: appUrl,
    knowledgeGraph: {
      appUrl: appUrl,
      crawledAt: crawledAt,
      totalPages: totalPages,
      pages: [], // Cannot fully recover from MD
      stats: {
        totalFeatures: 0,
        totalApis: 0
      }
    },
    embeddings: [],
    crawledAt: crawledAt
  };
}

/**
 * Handle export all embeddings
 */
async function handleExportAllEmbeddings() {
  try {
    const stats = await storageManager.getStats();

    if (!stats.apps || stats.apps.length === 0) {
      return {
        success: true,
        count: 0
      };
    }

    let exportedCount = 0;

    // Export each app's embeddings
    for (const app of stats.apps) {
      try {
        await storageManager.exportToJSON(app.url);
        exportedCount++;
      } catch (error) {
        console.error(`Failed to export ${app.url}:`, error);
      }
    }

    return {
      success: true,
      count: exportedCount
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle delete all embeddings and crawl data
 */
async function handleDeleteAllEmbeddings() {
  try {
    // Get stats to count items before deletion
    const stats = await storageManager.getStats();
    const totalCount = stats.apps ? stats.apps.length : 0;

    if (totalCount === 0) {
      return {
        success: true,
        deletedCount: 0,
        message: 'No data to delete'
      };
    }

    // Clear all embeddings from IndexedDB
    await storageManager.clearAll();

    console.log(`🗑️ Deleted all crawl data (${totalCount} apps)`);

    return {
      success: true,
      deletedCount: totalCount,
      message: `Successfully deleted ${totalCount} app(s)`
    };
  } catch (error) {
    console.error('❌ Failed to delete crawl data:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle get all crawled apps
 */
async function handleGetAllApps() {
  try {
    // Lightweight listing: the old path loaded and stringified every stored
    // graph to render a few rows, which on a large crawl was slow enough to look
    // like the list had simply failed.
    const apps = typeof storageManager.listApps === 'function'
      ? await storageManager.listApps()
      : (await storageManager.getStats()).apps;
    return {
      success: true,
      apps
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle delete embeddings
 */
async function handleDeleteEmbeddings(data) {
  try {
    await storageManager.deleteEmbeddings(data.appUrl);

    return {
      success: true
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle get crawler stats
 */
async function handleGetCrawlerStats() {
  try {
    const storageStats = await storageManager.getStats();

    return {
      success: true,
      stats: {
        storage: storageStats,
        activeCrawler: !!activeCrawler
      }
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle merge knowledge graphs
 */
async function handleMergeKnowledgeGraphs(data) {
  try {
    const { appUrls } = data;

    if (!appUrls || appUrls.length < 2) {
      throw new Error('At least 2 knowledge graphs are required for merging');
    }

    console.log(`🔀 Merging ${appUrls.length} knowledge graphs...`);

    // Load all knowledge graphs AND embeddings
    const graphs = [];
    const allEmbeddingData = [];

    for (const appUrl of appUrls) {
      const embeddingData = await storageManager.loadEmbeddings(appUrl);
      if (embeddingData && embeddingData.knowledgeGraph) {
        graphs.push(embeddingData.knowledgeGraph);
        allEmbeddingData.push(embeddingData);
      } else {
        console.warn(`⚠️ No knowledge graph found for ${appUrl}`);
      }
    }

    if (graphs.length < 2) {
      throw new Error(`Only found ${graphs.length} knowledge graphs. Need at least 2 to merge.`);
    }

    // Create merger and merge graphs
    const merger = new KnowledgeGraphMerger();
    const mergedGraph = await merger.mergeGraphs(graphs);

    // Merge data from all sources
    console.log('🔀 Merging knowledge graphs from all sources...');
    const mergedEmbeddings = [];
    let totalTokens = 0;
    let totalCost = 0;
    let embeddingModel = null;
    let embeddingDimensions = 0;
    let embeddingProvider = null;

    // Build URL mapping: old URL -> new URL in merged graph
    const urlMapping = new Map();

    // Map original URLs to merged graph URLs
    for (const [mergedUrl, mergedPage] of Object.entries(mergedGraph.pages || {})) {
      // Check each original graph for matching pages
      for (let i = 0; i < graphs.length; i++) {
        const originalGraph = graphs[i];
        const originalPages = Object.entries(originalGraph.pages || {});

        for (const [originalUrl, originalPage] of originalPages) {
          // Check if this original page matches the merged page
          // (Simple check: if they share the same title or URL pattern)
          const titleMatch = originalPage.metadata?.title === mergedPage.metadata?.title;
          const urlPathMatch = originalUrl.split('://')[1]?.split('/').slice(1).join('/') ===
                               mergedUrl.split('://')[1]?.split('/').slice(1).join('/');

          if (titleMatch || urlPathMatch || originalUrl === mergedUrl) {
            urlMapping.set(originalUrl, mergedUrl);
          }
        }
      }
    }

    // Merge embeddings from each source
    for (let i = 0; i < allEmbeddingData.length; i++) {
      const embData = allEmbeddingData[i];

      if (embData.embeddings && embData.embeddings.length > 0) {
        // Update embedding metadata
        if (!embeddingModel) embeddingModel = embData.model;
        if (!embeddingDimensions) embeddingDimensions = embData.dimensions;
        if (!embeddingProvider) embeddingProvider = embData.provider;

        totalTokens += embData.totalTokens || 0;
        totalCost += embData.cost || 0;

        // Add embeddings with updated page URLs
        for (const embedding of embData.embeddings) {
          const oldPageUrl = embedding.pageUrl;
          const newPageUrl = urlMapping.get(oldPageUrl) || oldPageUrl;

          // Only add if the page exists in merged graph
          if (mergedGraph.pages[newPageUrl]) {
            mergedEmbeddings.push({
              ...embedding,
              pageUrl: newPageUrl, // Update to merged graph URL
              sourceGraph: appUrls[i] // Track which source this came from
            });
          }
        }
      }
    }

    console.log(`✅ Merged data from ${allEmbeddingData.length} sources`);

    // Generate merge report
    const report = merger.getMergeReport(graphs, mergedGraph);
    report.embeddings = {
      total: mergedEmbeddings.length,
      fromSources: allEmbeddingData.map((ed, i) => ({
        url: appUrls[i],
        count: ed.embeddings?.length || 0
      })),
      totalTokens,
      totalCost
    };

    // Save merged graph WITH merged embeddings
    const mergedAppUrl = `merged_${Date.now()}`;
    await storageManager.saveEmbeddings(mergedAppUrl, {
      appUrl: mergedAppUrl,
      embeddings: mergedEmbeddings, // ✅ Now includes all embeddings!
      knowledgeGraph: mergedGraph,
      crawledAt: new Date().toISOString(),
      model: embeddingModel,
      dimensions: embeddingDimensions,
      totalTokens: totalTokens,
      cost: totalCost,
      provider: embeddingProvider,
      isMerged: true,
      sources: mergedGraph.sources
    });

    console.log(`✅ Merged graph saved as: ${mergedAppUrl}`);

    return {
      success: true,
      mergedAppUrl,
      report
    };
  } catch (error) {
    console.error('❌ Merge failed:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle get mergeable apps (apps with knowledge graphs)
 */
async function handleGetMergeableApps() {
  try {
    // Same lightweight listing as handleGetAllApps — the merge dialog only needs
    // summary counts, not every graph deserialized.
    const stats = { apps: typeof storageManager.listApps === 'function'
      ? await storageManager.listApps()
      : (await storageManager.getStats()).apps };

    // Filter to only apps that have knowledge graphs.
    // Use the real page/feature counts from the knowledge graph — NOT
    // embeddingCount, which is 0 for knowledge-graph-only crawls and made the
    // merge dialog show "0 pages • 0 features" for fully-crawled apps.
    const mergeableApps = (stats.apps || []).map(app => ({
      url: app.url,
      pages: app.pages,
      features: app.features,
      embeddingCount: app.embeddingCount,
      crawledAt: app.crawledAt,
      isMerged: app.url.startsWith('merged_')
    }));

    return {
      success: true,
      apps: mergeableApps
    };
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Handle incremental page processing - save pages as we crawl
 * This allows large crawls to process data progressively instead of all at once
 */
/**
 * F26: this handler SAVES NOTHING. Its body was a bare `return {success:true}`
 * under a comment claiming it saved the page — so every caller was told a page
 * had been persisted when nothing had. Real durability comes from the crawler's
 * page batches (checkAndSaveBatch) and the final graph commit.
 *
 * It is kept as an explicit no-op acknowledgement rather than silently claiming
 * a successful save.
 */
async function handleProcessPageIncremental(pageData, crawlId, crawlStartTime) {
  return {
    success: true,
    persisted: false,
    note: 'no-op: page durability is provided by streamed page batches and the final graph commit'
  };
}

/**
 * Finalize incremental crawl - clean up state
 */
async function finalizeIncrementalCrawl(crawlId, knowledgeGraph) {
  // Nothing to finalize (no embeddings generated)
  console.log(`✅ Finalized crawl for ${crawlId} (knowledge graph only)`);
  return {};
}
