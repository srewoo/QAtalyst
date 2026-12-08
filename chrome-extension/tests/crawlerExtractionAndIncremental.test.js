/**
 * @vitest-environment happy-dom
 *
 * Crawl-time fixes:
 *  - page features come from DOMExtractor (selectors, labels) instead of being
 *    computed and discarded, with the basic extractor as fallback;
 *  - the previous crawl is read from storage directly, because an MV3 worker's
 *    sendMessage to itself is never delivered, so incremental crawling never ran.
 */
global.CONFIG = global.CONFIG || { get: (_k, d) => d };
const { createChromeMock } = require('./helpers/chrome-mock.js');

function extractVia(handler) {
  return new Promise(resolve => handler(resolve));
}

describe('handleExtractDOM', () => {
  let api;
  beforeAll(() => {
    global.chrome = createChromeMock();
    api = require('../content-crawler.js');
  });
  afterEach(() => {
    delete global.DOMExtractor;
    document.body.innerHTML = '';
  });

  test('uses DOMExtractor features, keeping their selectors and field labels', async () => {
    global.DOMExtractor = class {
      extract() {
        return [
          { type: 'form', name: 'login', selector: '#login', fields: [{ name: 'email', label: 'Email' }] },
          { type: 'button', text: 'Save', selector: 'button.primary' },
        ];
      }
    };
    const { features } = await extractVia(api.handleExtractDOM);
    expect(features[0]).toMatchObject({ type: 'form', selector: '#login', id: 'login' });
    expect(features[0].fields[0].label).toBe('Email');
    expect(features[1].selector).toBe('button.primary');
  });

  test('falls back to the basic extractor when DOMExtractor throws', async () => {
    global.DOMExtractor = class { extract() { throw new Error('boom'); } };
    document.body.innerHTML = '<form id="f"><input name="q"></form>';
    const { features } = await extractVia(api.handleExtractDOM);
    expect(features[0]).toMatchObject({ type: 'form', id: 'f' });
    expect(features[0].inputs[0].name).toBe('q');
  });

  test('falls back when DOMExtractor finds nothing', async () => {
    global.DOMExtractor = class { extract() { return []; } };
    document.body.innerHTML = '<button id="b">Go</button>';
    const { features } = await extractVia(api.handleExtractDOM);
    expect(features.some(f => f.type === 'button' && f.text === 'Go')).toBe(true);
  });
});

describe('loadPreviousCrawl inside the worker', () => {
  const WebAppCrawler = require('../crawler.js');

  afterEach(() => {
    delete global.storageManager;
    delete global.storageReady;
  });

  test('reads storage directly instead of messaging itself', async () => {
    const sent = [];
    global.chrome = createChromeMock();
    global.chrome.runtime.sendMessage = (m) => { sent.push(m); return Promise.resolve(null); };
    const pages = Array.from({ length: 40 }, (_, i) => ({ url: `https://app/p${i}` }));
    global.storageReady = Promise.resolve();
    global.storageManager = { loadEmbeddings: async () => ({ knowledgeGraph: { pages }, crawledAt: 123 }) };

    const c = Object.create(WebAppCrawler.prototype);
    c.previouslyCrawled = new Set();
    await c.loadPreviousCrawl('https://app/');

    expect(sent).toEqual([]);
    // All 40, not the 30-page transfer cap the message handler applies.
    expect(c.previouslyCrawled.size).toBe(40);
    expect(c.previousCrawlObservedAt).toBe(123);
  });
});
