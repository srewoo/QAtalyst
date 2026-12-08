/**
 * @vitest-environment happy-dom
 *
 * Which stored crawls a ticket is grounded against.
 *
 * The top 3 ranked crawls used to load whatever their score, so any unrelated
 * crawl in storage was merged in and grounding was enforced against an app the
 * ticket is not about. The primary must still always load — most tickets never
 * name a host — but supporting crawls need a reason to be there.
 */
global.window = global.window || { location: { origin: 'https://x' } };
const { selectCrawlsToLoad, scoreMatchingApps } = require('../content-utils.js');

const APP = { url: 'https://jellyvision.integration.mindtickle.com', pages: 70 };
const HELP = { url: 'https://help.mindtickle.com', pages: 257 };
const UNRELATED = { url: 'https://shop.example.org', pages: 20 };
const MERGED = { url: 'merged_1733650000000', pages: 120 };
const TICKET = { summary: 'Multi-Chat: View List of Chat Sessions', description: 'A sidebar lists chat sessions.' };

describe('selectCrawlsToLoad', () => {
  test('an unrelated crawl is not loaded as supporting evidence', () => {
    const { primary, supporting } = selectCrawlsToLoad([APP, HELP, UNRELATED], TICKET);
    expect(primary.url).toBe(APP.url);
    expect(supporting.map(a => a.url)).toEqual([HELP.url]);
  });

  test('the primary is always chosen even when the ticket names no host', () => {
    expect(selectCrawlsToLoad([UNRELATED], TICKET).primary.url).toBe(UNRELATED.url);
  });

  test('a crawl the ticket names is admitted even on another domain', () => {
    const ticket = { summary: 'Checkout', description: 'Also broken on shop.example.org' };
    const { primary, supporting } = selectCrawlsToLoad([APP, UNRELATED], ticket);
    // Named host wins primary outright; the unnamed app on another domain is dropped.
    expect(primary.url).toBe(UNRELATED.url);
    expect(supporting).toEqual([]);
  });

  test('a merged graph the user built is admitted as supporting', () => {
    const { supporting } = selectCrawlsToLoad([APP, MERGED, UNRELATED], { summary: 'mindtickle chat', description: '' });
    expect(supporting.map(a => a.url)).toContain(MERGED.url);
    expect(supporting.map(a => a.url)).not.toContain(UNRELATED.url);
  });

  test('at most two supporting crawls', () => {
    const many = [APP, HELP,
      { url: 'https://a.mindtickle.com', pages: 5 },
      { url: 'https://b.mindtickle.com', pages: 5 }];
    expect(selectCrawlsToLoad(many, TICKET).supporting).toHaveLength(2);
  });

  test('no apps → no primary', () => {
    expect(selectCrawlsToLoad([], TICKET)).toEqual({ primary: null, supporting: [] });
  });
});

describe('scoreMatchingApps', () => {
  test('merged graphs get their bonus (their key is not a URL)', () => {
    // new URL('merged_…') throws, which used to skip the +15 entirely.
    const [top] = scoreMatchingApps([UNRELATED, MERGED], TICKET);
    expect(top.app.url).toBe(MERGED.url);
    expect(top.score).toBeGreaterThanOrEqual(15);
  });

  test('marks apps the ticket points at as named', () => {
    const ticket = { summary: 'x', description: 'see jellyvision.integration.mindtickle.com' };
    const scored = scoreMatchingApps([APP, UNRELATED], ticket);
    expect(scored.find(s => s.app === APP).named).toBe(true);
    expect(scored.find(s => s.app === UNRELATED).named).toBe(false);
  });
});
