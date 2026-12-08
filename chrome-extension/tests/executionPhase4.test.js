/**
 * Plan Phase 4: run results fed back (4.1), origin guard on every navigation
 * (4.2), selectors learned while running and reused (4.3).
 */
global.self = global.self || global;
self.TestSteps = require('../test-steps.js');
self.HostPermissions = require('../host-permissions.js');
const M = require('../app-memory.js');
const { originGuard, runOne } = require('../test-runner.js');
const { exportPlaywrightSpec } = require('../playwright-export.js');

describe('app memory', () => {
  const now = 1_000_000_000_000;
  it('remembers controls not found and selectors that worked; a label that later works is no longer missing', () => {
    let m = M.mergeRun(null, [
      { status: 'failed', reason: 'could not find "Export CSV" on the page' },
      { status: 'passed', foundLabels: ['Save'], selectorFixes: [{ label: 'Save', selector: '#save-btn' }] }
    ], now);
    expect(Object.keys(m.missingLabels)).toEqual(['export csv']);
    expect(M.selectorMap(m).get('save')).toBe('#save-btn');
    m = M.mergeRun(m, [{ status: 'passed', foundLabels: ['Export CSV'] }], now + 1);
    expect(m.missingLabels).toEqual({});
  });

  it('forgets entries older than the retention window', () => {
    const old = M.mergeRun(null, [{ status: 'failed', reason: 'could not find "Old" on the page' }], now);
    const later = M.mergeRun(old, [], now + (M.MAX_AGE_DAYS + 1) * 86400000);
    expect(later.missingLabels).toEqual({});
  });

  it('stamps run results: a pass is executed, a not-found failure is unresolved', () => {
    const tests = [{ id: 'A', _grounding: 'unverified' }, { id: 'B', _grounding: 'verified' }, { id: 'C' }];
    const executed = M.applyRunResults(tests, [{ id: 'A', status: 'passed' },
      { id: 'B', status: 'failed', reason: 'could not find "Pay" on the page' }, { id: 'C', status: 'skipped' }], now);
    expect(executed).toBe(1);
    expect(tests.map(t => t._grounding)).toEqual(['executed', 'unresolved', undefined]);
    expect(tests[2]._execution.status).toBe('skipped');
  });

  it('tells the generator and flags tests that name a missing control', () => {
    const m = M.mergeRun(null, [{ status: 'failed', reason: 'could not find "Export CSV" on the page' }], now);
    expect(M.missingLabelsPrompt(m)).toContain('"export csv"');
    const tests = [{ title: 't', steps: ['Click "Export CSV"'] }, { title: 'u', steps: ['Click "Save"'] }];
    expect(M.flagMissingLabels(tests, m)).toBe(1);
    expect(tests[0]._behaviorWarnings[0]).toMatch(/could not be found when tests last ran/);
  });
});

describe('origin guard', () => {
  const ok = originGuard('https://app.example.com/start');
  it('allows the start site and its sibling subdomains, nothing else', () => {
    expect(ok('https://app.example.com/x')).toBe(true);
    expect(ok('https://api.example.com/y')).toBe(true);
    expect(ok('about:blank')).toBe(true);
    expect(ok('https://example.org/')).toBe(false);
    expect(ok('https://evil-example.com/')).toBe(false);
    expect(ok('file:///etc/passwd')).toBe(false);
  });
});

describe('runOne with the guard', () => {
  function fakeChrome(urlAfterClick) {
    let url = 'about:blank';
    global.chrome = {
      tabs: {
        update: async (_id, { url: u }) => { url = u; },
        get: async () => ({ status: 'complete', url })
      },
      scripting: { executeScript: async () => { url = urlAfterClick || url; return [{ result: { ok: true, stableSelector: '#go', viaSelector: false } }]; } }
    };
  }
  afterEach(() => { delete global.chrome; });

  const tc = { id: 'T1', preconditions: 'On https://app.example.com/login', steps: ['Click "Sign In"'], expected_result: 'lands on /home' };
  const base = { tabId: 1, selectors: new Map(), requests: [], isAllowed: originGuard('https://app.example.com/login') };

  it('refuses a step that navigates to another site', async () => {
    fakeChrome();
    const r = await runOne({ ...tc, steps: ['Open https://other.com/admin'] }, base);
    expect(r).toMatchObject({ status: 'failed', step: 1 });
    expect(r.reason).toMatch(/outside the site under test/);
  }, 20000);

  it('stops when a click redirects off the site', async () => {
    fakeChrome('https://phish.example.net/login');
    const r = await runOne(tc, base);
    expect(r.status).toBe('failed');
    expect(r.reason).toMatch(/left the site under test \(now on phish.example.net\)/);
  }, 20000);

  it('records the label that worked and the stable selector it found', async () => {
    fakeChrome();
    const r = await runOne({ ...tc, expected_result: '"Welcome" is shown' }, base);
    expect(r.foundLabels).toEqual(['Sign In']);
    expect(r.selectorFixes).toEqual([{ label: 'Sign In', selector: '#go' }]);
  }, 20000);
});

describe('Playwright export uses learned selectors', () => {
  it('prefers a selector proven in the app over a role locator', () => {
    const { source } = exportPlaywrightSpec([{ id: 'T1', title: 't', steps: ['Click "Sign In"'], expected_result: '"Welcome" is shown' }],
      { selectorMemory: new Map([['sign in', '[data-testid="signin"]']]) });
    expect(source).toContain('page.locator("[data-testid=\\"signin\\"]").click()');
  });
});
