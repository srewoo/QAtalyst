/**
 * code-links.js + code-diff-analysis.js: finding the changes a ticket links to,
 * and reading what a diff actually touched.
 */
const { parseGitUrl, extractGitLinks } = require('../code-links.js');
const A = require('../code-diff-analysis.js');
const { isCountableObligation } = require('../requirement-model.js');

describe('parseGitUrl', () => {
  it('reads GitHub pull requests, commits and compare views', () => {
    expect(parseGitUrl('https://github.com/acme/shop/pull/42/files')).toMatchObject({ host: 'github', kind: 'pr', id: '42', owner: 'acme', repo: 'shop' });
    expect(parseGitUrl('https://github.com/acme/shop/commit/abc1234def')).toMatchObject({ kind: 'commit', id: 'abc1234def' });
    expect(parseGitUrl('https://github.com/acme/shop/compare/main...feature-x')).toMatchObject({ kind: 'compare', base: 'main', head: 'feature-x' });
  });

  it('reads GitLab merge requests on any host, including nested groups', () => {
    expect(parseGitUrl('https://gitlab.example.com/a/b/c/-/merge_requests/7/diffs')).toMatchObject({ host: 'gitlab', kind: 'mr', id: '7', project: 'a/b/c', origin: 'https://gitlab.example.com' });
    expect(parseGitUrl('https://gitlab.com/g/p/-/commit/0123abcd')).toMatchObject({ kind: 'commit', id: '0123abcd' });
  });

  it('ignores GitHub-shaped paths on unknown hosts unless configured as Enterprise', () => {
    expect(parseGitUrl('https://evil.example.com/a/b/pull/1')).toBeNull();
    expect(parseGitUrl('https://ghe.corp.com/a/b/pull/1', { githubHosts: ['ghe.corp.com'] })).toMatchObject({ kind: 'pr' });
  });

  it('reports branch and file links as unsupported instead of guessing a base', () => {
    expect(parseGitUrl('https://github.com/acme/shop/tree/feature-x')).toMatchObject({ kind: 'unsupported' });
    expect(parseGitUrl('https://gitlab.com/g/p/-/blob/main/x.js')).toMatchObject({ kind: 'unsupported' });
  });
});

describe('extractGitLinks', () => {
  it('collects from description, comments, web links and the dev panel, de-duplicated', () => {
    const r = extractGitLinks({
      description: 'Fix in https://github.com/acme/shop/pull/42.',
      comments: [{ text: 'also https://github.com/acme/shop/pull/42/files and https://gitlab.com/g/p/-/merge_requests/3' }],
      remoteLinks: [{ url: 'https://github.com/acme/shop/commit/abcdef1' }],
      devPullRequests: [{ url: 'https://github.com/acme/shop/tree/wip' }]
    });
    expect(r.changes.map(c => `${c.kind}:${c.id}`)).toEqual(['pr:42', 'mr:3', 'commit:abcdef1']);
    expect(r.unsupported).toHaveLength(1);
  });
});

const ROUTES_PATCH = [
  '@@ -10,7 +10,8 @@ router.post(\'/api/orders\', async (req, res) => {',
  '   const order = req.body;',
  '-  const MAX_ITEMS = 10;',
  '+  const MAX_ITEMS = 25;',
  '+  if (order.items.length > MAX_ITEMS) return res.status(400).end();',
  '@@ -40,3 +41,6 @@ function legacy() {',
  '-router.get(\'/api/orders/legacy\', legacyHandler);',
  '+router.get(`/api/orders/${id}/export`, exportHandler);',
  '+function exportHandler(req, res) {'
].join('\n');

const UI_PATCH = [
  '@@ -5,4 +5,4 @@ export function OrderForm() {',
  '-      <button data-testid="save-order">Save</button>',
  '+      <button data-testid="save-order">Submit order</button>',
  '-      <input placeholder="Search orders" />',
  '+      <input placeholder="Find an order" />'
].join('\n');

const FILES = [
  { path: 'src/routes/orders.js', status: 'modified', additions: 4, deletions: 2, patch: ROUTES_PATCH },
  { path: 'src/components/OrderForm.tsx', status: 'modified', additions: 2, deletions: 2, patch: UI_PATCH },
  { path: 'src/routes/orders.test.js', status: 'modified', additions: 10, deletions: 0, patch: '@@ -1 +1 @@\n+router.get(\'/api/ignored\')' }
];

describe('analyzeChange', () => {
  const a = A.analyzeChange(FILES);

  it('classifies files and skips test files when reading facts', () => {
    expect(a.files.map(f => f.kind)).toEqual(['api', 'ui', 'test']);
    expect(a.testsTouched).toBe(1);
    expect(a.endpoints.find(e => e.path === '/api/ignored')).toBeUndefined();
  });

  it('finds modified, removed and added endpoints, normalising template params', () => {
    const by = Object.fromEntries(a.endpoints.map(e => [`${e.method} ${e.path}`, e.change]));
    expect(by['POST /api/orders']).toBe('modified');
    expect(by['GET /api/orders/legacy']).toBe('removed');
    expect(by['GET /api/orders/:param/export']).toBe('added');
  });

  it('finds changed limits and renamed labels from paired lines', () => {
    expect(a.limits).toEqual([{ name: 'MAX_ITEMS', from: 10, to: 25, file: 'src/routes/orders.js' }]);
    const renames = a.uiText.filter(u => u.change === 'renamed').map(u => `${u.from}→${u.value}`);
    expect(renames).toEqual(expect.arrayContaining(['Save→Submit order', 'Search orders→Find an order']));
  });

  it('finds changed functions from hunk headers and declarations', () => {
    const names = a.symbols.map(s => s.name);
    expect(names).toEqual(expect.arrayContaining(['OrderForm', 'exportHandler']));
  });
});

describe('deterministicObligations', () => {
  const obs = A.deterministicObligations(A.analyzeChange(FILES));

  it('orders removed endpoints first and writes boundary obligations from limits', () => {
    expect(obs[0].text).toMatch(/^Regression: flows that used GET \/api\/orders\/legacy/);
    expect(obs.map(o => o.text)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Boundary: MAX_ITEMS changed from 10 to 25, so the value 25 must be accepted and a value above 25 must be rejected/),
      expect.stringMatching(/^Regression: the UI shows "Submit order" where it showed "Save"/)
    ]));
  });

  it('produces only countable, implementation-trust obligations', () => {
    for (const o of obs) {
      expect(isCountableObligation(o.text)).toBe(true);
      expect(o).toMatchObject({ source: 'code', trust: 'implementation' });
    }
  });

  it('returns nothing for a test-only or docs-only change', () => {
    const only = A.analyzeChange([{ path: 'docs/readme.md', patch: '@@ -1 +1 @@\n-a\n+b' }, FILES[2]]);
    expect(A.deterministicObligations(only)).toEqual([]);
  });
});

describe('summary and grounding vocabulary', () => {
  const a = A.analyzeChange(FILES);
  it('summarises within the character budget', () => {
    const s = A.summarizeChange(a, { maxChars: 400 });
    expect(s.length).toBeLessThanOrEqual(402);
    expect(s).toMatch(/^CHANGED FILES \(3\):/);
  });
  it('lists introduced labels and endpoints, never removed ones', () => {
    const v = A.groundingVocabText(a);
    expect(v).toContain('"Submit order"');
    expect(v).toContain('`GET /api/orders/:param/export`');
    expect(v).not.toContain('legacy');
  });
});
