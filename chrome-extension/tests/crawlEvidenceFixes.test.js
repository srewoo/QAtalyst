/**
 * @vitest-environment happy-dom
 *
 * Worker-side fixes to how crawl evidence is loaded and read:
 *  - small crawls get a relevance verdict (they were never flagged unrelated),
 *  - the user's staleness threshold reaches loadEmbeddings,
 *  - form fields stored as `inputs` are read wherever `fields` was,
 *  - Analyze/Scope page sections read the real crawl shape,
 *  - automatic login and session reuse are set per crawl, not left over.
 */
require('fake-indexeddb/auto');
const { loadScripts } = require('./helpers/load-global.js');
const { createChromeMock } = require('./helpers/chrome-mock.js');
const vm = require('vm');

/** Top-level class/let/const bindings are lexical, not sandbox properties. */
const binding = (ctx, name) => vm.runInContext(name, ctx);

const OK = (body) => Promise.resolve({
  ok: true, status: 200, json: async () => body,
  text: async () => JSON.stringify(body), headers: { get: () => null },
});

function boot(syncSeed = {}) {
  const chrome = createChromeMock(syncSeed);
  const { ctx } = loadScripts(['background.js'], {
    chrome, window,
    fetch: () => OK({}),
    extraGlobals: { indexedDB: global.indexedDB, IDBKeyRange: global.IDBKeyRange },
  });
  return { chrome, ctx };
}

let appSeq = 0;
async function seedCrawl(ctx, pages, extra = {}) {
  const appUrl = `https://app${++appSeq}.example.com`;
  const sm = new (binding(ctx, 'StorageManager'))();
  await sm.saveEmbeddings(appUrl, { embeddings: [], knowledgeGraph: { pages }, ...extra });
  return appUrl;
}

const INVOICE_PAGES = [
  { url: 'https://x/invoices', title: 'Invoices', textContent: 'Create and export invoices',
    features: [{ type: 'form', inputs: [{ name: 'invoice_number', type: 'text' }] }] },
  { url: 'https://x/settings', title: 'Settings', textContent: 'Profile and password', features: [] },
];

describe('small crawls get a relevance verdict', () => {
  test('relevanceVerdict counts ticket-matching pages', () => {
    const { ctx } = boot();
    const byUrl = ctx.pagesByUrl(INVOICE_PAGES);
    const v = ctx.relevanceVerdict(byUrl, { summary: 'Export invoices', description: '' });
    expect(v.relevantPageCount).toBe(1);
    expect(v.noRelevantPages).toBe(false);
    expect(v.lowRelevance).toBe(true);
  });

  test('an unrelated small crawl is flagged noRelevantPages but still ships whole', async () => {
    const { chrome, ctx } = boot();
    const appUrl = await seedCrawl(ctx, INVOICE_PAGES);
    const resp = await chrome.__dispatch({
      action: 'loadEmbeddings',
      data: { appUrl, ticketData: { summary: 'Chat sidebar sessions', description: 'Seller copilot' } },
    });
    const kg = resp.result.knowledgeGraph;
    expect(kg.noRelevantPages).toBe(true);
    expect(Object.keys(kg.pages)).toHaveLength(2);
  });

  test('a related small crawl is not flagged', async () => {
    const { chrome, ctx } = boot();
    const appUrl = await seedCrawl(ctx, INVOICE_PAGES);
    const resp = await chrome.__dispatch({
      action: 'loadEmbeddings',
      data: { appUrl, ticketData: { summary: 'Export invoices to CSV', description: '' } },
    });
    expect(resp.result.knowledgeGraph.noRelevantPages).toBe(false);
    expect(resp.result.knowledgeGraph.relevantPageCount).toBe(1);
  });

  test('the staleness threshold passed by the content script is honoured', async () => {
    const { chrome, ctx } = boot();
    const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString();
    const appUrl = await seedCrawl(ctx, INVOICE_PAGES, { crawledAt: threeDaysAgo });
    const resp = await chrome.__dispatch({ action: 'loadEmbeddings', data: { appUrl, kgStalenessDays: 2 } });
    expect(resp.result.staleAfterDays).toBe(2);
    expect(resp.result.stale).toBe(true);
  });
});

describe('form fields stored as `inputs` are read', () => {
  test('the crawled-context prompt lists field names instead of "(no fields)"', () => {
    const { ctx } = boot();
    const text = ctx.formatAppContextAsCrawledContext({ knowledgeGraph: { pages: INVOICE_PAGES } });
    expect(text).toContain('invoice_number');
    expect(text).not.toContain('(no fields)');
  });

  test('BM25 indexes field names held under inputs', () => {
    const { ctx } = boot();
    const idx = ctx.BM25Index.build(ctx.pagesByUrl(INVOICE_PAGES));
    const hits = idx.search('invoice_number', 5).filter(r => r.score > 0);
    expect(hits[0].url).toBe('https://x/invoices');
  });

  test('the grounding index also records visible field labels', () => {
    const { ctx } = boot();
    const v = new ctx.GroundedVerifier({ pages: [{ url: 'https://x/a',
      features: [{ type: 'form', fields: [{ name: 'usr_email', label: 'Work email' }] }] }] });
    expect(v.index.fields.has('usr_email')).toBe(true);
    expect(v.index.fields.has('work email')).toBe(true);
  });
});

describe('Analyze/Scope page sections read the real crawl shape', () => {
  test('forms come from page.features and APIs print as METHOD path', () => {
    const { ctx } = boot();
    const section = ctx.buildPageSection({
      url: 'https://x/invoices', title: 'Invoices',
      features: [
        { type: 'form', inputs: [{ name: 'amount' }] },
        { type: 'button', text: 'Export' },
      ],
      apis: [{ method: 'GET', url: 'https://x/api/invoices' }],
    }, 5);
    expect(section).toContain('1 fields (amount)');
    expect(section).toContain('1 button');
    expect(section).toContain('GET https://x/api/invoices');
    expect(section).not.toContain('[object Object]');
  });
});

describe('crawl authentication settings are set per crawl', () => {
  const LOGIN = {
    crawlerLoginEnabled: true,
    crawlerLoginUrl: 'https://app.example.com/login',
    crawlerLoginUsernameSelector: '#email',
    crawlerLoginPasswordSelector: '#password',
    crawlerLoginUsername: 'qa@example.com',
    crawlerLoginPassword: 'pw',
  };

  test('saved automatic login becomes a CrawlerAuth config', async () => {
    const { ctx } = boot(LOGIN);
    const cfg = await ctx.loadCrawlerAutoLogin();
    expect(cfg).toMatchObject({ enabled: true, loginUrl: LOGIN.crawlerLoginUrl, username: 'qa@example.com', submitByEnter: true });
    expect(ctx.validateAuthConfig(cfg).valid).toBe(true);
  });

  test('disabled or incomplete login yields null', async () => {
    expect(await boot({ ...LOGIN, crawlerLoginEnabled: false }).ctx.loadCrawlerAutoLogin()).toBeNull();
    expect(await boot({ ...LOGIN, crawlerLoginPasswordSelector: '' }).ctx.loadCrawlerAutoLogin()).toBeNull();
  });

  test('session reuse from one crawl does not leak into the next', async () => {
    const { ctx } = boot();
    const CONFIG = binding(ctx, 'CONFIG');
    await binding(ctx, 'storageReady');
    await ctx.applyCrawlAuthSettings({ useCurrentSession: true });
    expect(CONFIG.get('crawler.authentication.useCurrentSession')).toBe(true);
    await ctx.applyCrawlAuthSettings({});
    expect(CONFIG.get('crawler.authentication.useCurrentSession')).toBe(false);
    expect(CONFIG.get('crawler.authentication.autoLogin')).toBeNull();
  });
});

describe('dead crawl-data paths are gone', () => {
  test('getCrawlDataFromStorage and ContextQualityChecker are not loaded', () => {
    const { ctx } = boot();
    expect(ctx.getCrawlDataFromStorage).toBeUndefined();
    expect(ctx.ContextQualityChecker).toBeUndefined();
  });
});
