/**
 * code-impact.js + code-change-fetcher.js: turning a linked change into
 * validated regression obligations, without leaking tokens.
 */
const { validateObligations, translateImpact } = require('../code-impact.js');
const F = require('../code-change-fetcher.js');

const PATHS = ['src/routes/orders.js', 'src/components/OrderForm.tsx'];

describe('validateObligations', () => {
  it('keeps a behaviour-level obligation that cites a changed file, prefixed as regression', () => {
    const { kept } = validateObligations([
      { text: 'Placing an order with 25 items must still show it on the order list', kind: 'regression', files: ['src/routes/orders.js'] }
    ], { changedPaths: PATHS });
    expect(kept).toHaveLength(1);
    expect(kept[0].text).toMatch(/^Regression: Placing an order/);
    expect(kept[0]).toMatchObject({ source: 'code-impact', trust: 'implementation', ref: 'src/routes/orders.js' });
  });

  it('drops obligations with no changed file, no "must", code names, or restated criteria', () => {
    const { kept, dropped } = validateObligations([
      { text: 'The dashboard must load quickly for every user', files: ['src/unrelated.js'] },
      { text: 'Orders should probably still work fine overall', files: PATHS },
      { text: 'Calling validateOrder() must still reject empty carts', files: PATHS },
      { text: 'A user must be able to place an order with up to 25 items', files: PATHS }
    ], { changedPaths: PATHS, existingTexts: ['A user must be able to place an order with up to 25 items'] });
    expect(kept).toEqual([]);
    expect(dropped.map(d => d.why)).toEqual(['cites no changed file', 'not a mandatory, testable sentence',
      'names code instead of behaviour', 'restates an existing obligation']);
  });
});

describe('translateImpact', () => {
  it('reports an unavailable reason instead of throwing when the model fails', async () => {
    const r = await translateImpact({ summaryText: 's', changedPaths: PATHS, ticketData: {}, callAI: async () => { throw new Error('429'); } });
    expect(r).toMatchObject({ ran: false, obligations: [] });
    expect(r.unavailableReason).toMatch(/429/);
  });

  it('parses and validates model output', async () => {
    const callAI = async () => JSON.stringify({ obligations: [
      { text: 'Editing an existing order must keep its saved items', kind: 'regression', files: ['src/routes/orders.js'] },
      { text: 'Anything must work', kind: 'regression', files: ['nope.js'] }
    ] });
    const r = await translateImpact({ summaryText: 's', changedPaths: PATHS, ticketData: { summary: 't' }, callAI });
    expect(r.ran).toBe(true);
    expect(r.obligations.map(o => o.text)).toEqual(['Regression: Editing an existing order must keep its saved items']);
  });
});

describe('apiFor — tokens only go to their configured host', () => {
  const settings = { githubToken: 'gh-secret', gitlabToken: 'gl-secret', gitlabBaseUrl: 'https://gitlab.corp.com' };
  it('sends the GitHub token to api.github.com for github.com links', () => {
    const a = F.apiFor({ host: 'github', origin: 'https://github.com' }, settings);
    expect(a.base).toBe('https://api.github.com');
    expect(a.headers.Authorization).toBe('Bearer gh-secret');
  });
  it('sends no GitHub token to an unconfigured Enterprise host', () => {
    const a = F.apiFor({ host: 'github', origin: 'https://ghe.other.com' }, settings);
    expect(a.headers.Authorization).toBeUndefined();
  });
  it('sends the GitLab token only to the configured GitLab host', () => {
    expect(F.apiFor({ host: 'gitlab', origin: 'https://gitlab.corp.com' }, settings).headers['PRIVATE-TOKEN']).toBe('gl-secret');
    expect(F.apiFor({ host: 'gitlab', origin: 'https://attacker.example.com' }, settings).headers['PRIVATE-TOKEN']).toBeUndefined();
  });
});

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, headers: (opts && opts.headers) || {} });
    const hit = Object.keys(routes).find(k => url.startsWith(k));
    if (!hit) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[hit] };
  };
  return { impl, calls };
}

const PATCH = '@@ -1,3 +1,3 @@ router.post(\'/api/orders\', (req, res) => {\n-  const maxItems = 10;\n+  const maxItems = 25;';

describe('gatherCodeChanges', () => {
  const noStore = async (s) => s;

  it('reads a GitHub PR, analyses it and adds impact obligations', async () => {
    const { impl, calls } = fakeFetch({
      'https://api.github.com/repos/acme/shop/pulls/42/files': [{ filename: 'src/routes/orders.js', status: 'modified', additions: 1, deletions: 1, patch: PATCH }],
      'https://api.github.com/repos/acme/shop/pulls/42': { title: 'Raise item limit', state: 'open' }
    });
    const callAI = async () => ({ obligations: [{ text: 'An existing order must still open from the order list', kind: 'regression', files: ['src/routes/orders.js'] }] });
    const r = await F.gatherCodeChanges({ key: 'SHOP-1', description: 'See https://github.com/acme/shop/pull/42' },
      { githubToken: 't' }, { fetchImpl: impl, callAI, loadSettings: noStore });
    expect(r.fetched).toEqual([{ url: 'https://github.com/acme/shop/pull/42', kind: 'pr', title: 'Raise item limit', state: 'open', files: 1 }]);
    expect(r.obligations.map(o => o.source)).toEqual(['code', 'code', 'code-impact']);
    expect(r.summaryText).toMatch(/maxItems: 10 → 25/);
    expect(calls.every(c => c.headers.Authorization === 'Bearer t')).toBe(true);
  });

  it('records a gap with a reason for a link it cannot read, and returns no obligations', async () => {
    const { impl } = fakeFetch({});
    const r = await F.gatherCodeChanges({ description: 'https://gitlab.com/g/p/-/merge_requests/9' }, {}, { fetchImpl: impl, loadSettings: noStore });
    expect(r.obligations).toEqual([]);
    expect(r.gaps[0]).toMatchObject({ source: 'code', reason: 'errored', url: 'https://gitlab.com/g/p/-/merge_requests/9' });
    expect(r.gaps[0].detail).toMatch(/HTTP 404/);
  });

  it('does nothing when switched off', async () => {
    const r = await F.gatherCodeChanges({ description: 'https://github.com/a/b/pull/1' }, { enableCodeContext: false }, { loadSettings: noStore });
    expect(r).toMatchObject({ enabled: false, links: [], obligations: [] });
  });

  it('maps GitLab diffs, counting added and removed lines', async () => {
    const { impl } = fakeFetch({
      'https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/9/diffs': [{ new_path: 'src/routes/orders.js', diff: PATCH }],
      'https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/9': { title: 'MR', state: 'merged' }
    });
    const r = await F.gatherCodeChanges({ description: 'https://gitlab.com/g/p/-/merge_requests/9' }, { enableCodeImpactAnalysis: false }, { fetchImpl: impl, loadSettings: noStore });
    expect(r.analysis.files[0]).toMatchObject({ path: 'src/routes/orders.js', additions: 1, deletions: 1 });
    expect(r.obligations.some(o => /maxItems changed from 10 to 25/.test(o.text))).toBe(true);
  });
});
