/**
 * Plan Phase 3: dedup judge (3.1), persona guard (3.2), negative-path floor
 * (3.3), story asks (3.4), coverage-judge veto targets every open criterion
 * (3.5), lifecycle / failure-recovery lenses (3.6).
 */
const { judgeDuplicates, pairsFrom } = require('../dedup-judge.js');
const D = require('../semantic-duplicate-detector.js');
const { applyAsks, classifyStoryAsks } = require('../story-asks.js');
const { detectLenses } = require('../test-lenses.js');
const { PlannerAgent } = require('../agent-loop.js');

const T = (title) => ({ title, steps: ['Open the invoice', 'Click "Delete"'], expected_result: 'The invoice is deleted' });

describe('dedup judge', () => {
  const tests = [T('Delete invoice'), T('Remove an invoice'), T('Archive invoice')];
  const preserved = [{ test: 'Remove an invoice', against: 'Delete invoice', relation: 'uncertain' },
    { test: 'Archive invoice', against: 'Delete invoice', relation: 'distinct' }];

  it('judges only undecided pairs still in the suite, earlier case first', () => {
    expect(pairsFrom(preserved, tests)).toEqual([{ first: 0, second: 1 }]);
  });

  it('merges only when both presentation orders say DUPLICATE, keeping the earlier case', async () => {
    const ai = async () => ({ verdicts: [{ pairId: 'P1', verdict: 'DUPLICATE', differentiator: 'wording-only', reason: 'same' }] });
    const r = await judgeDuplicates(tests, preserved, ai);
    expect(r.tests.map(t => t.title)).toEqual(['Delete invoice', 'Archive invoice']);
    expect(r.merged[0]).toMatchObject({ keptTitle: 'Delete invoice' });
  });

  it('keeps both on position bias, a verdict/differentiator mismatch, or a missing id', async () => {
    let call = 0;
    const flip = async () => ({ verdicts: [{ pairId: 'P1', verdict: call++ === 0 ? 'DUPLICATE' : 'DISTINCT', differentiator: call === 1 ? 'wording-only' : 'persona', reason: 'x' }] });
    expect((await judgeDuplicates(tests, preserved, flip)).tests).toHaveLength(3);
    const mismatch = async () => ({ verdicts: [{ pairId: 'P1', verdict: 'DUPLICATE', differentiator: 'persona' }] });
    const r = await judgeDuplicates(tests, preserved, mismatch);
    expect(r.tests).toHaveLength(3);
    expect(r.failedBatches).toBe(1);
    expect((await judgeDuplicates(tests, preserved, async () => ({ verdicts: [] }))).tests).toHaveLength(3);
  });
});

describe('persona guard', () => {
  const pair = (x, y) => D.classifyPair(T(`Verify that ${x} is able to delete an invoice`), T(`Verify that ${y} is able to delete an invoice`), { threshold: 0.68 });
  it('never merges two different named roles, including roles outside the cue list', () => {
    expect(pair('admin', 'learner').merge).toBe(false);
    expect(pair('admin', 'regional approver').merge).toBe(false);
  });
  it('treats synonyms and plurals as one role', () => {
    expect(D.canonicalActor('Administrators')).toBe('admin');
    expect(pair('admin', 'administrator').merge).toBe(true);
  });
});

describe('story asks', () => {
  it('removes a category the ticket does not involve and raises one it asks for', () => {
    const dist = { weights: { Positive: 0.6, Security: 0.06, Accessibility: 0.04, Negative: 0.3 } };
    const changes = applyAsks(dist, { security: true, accessibility: false });
    expect(dist.weights.Accessibility).toBeUndefined();
    expect(dist.weights.Security).toBeGreaterThan(0.06);
    expect(Object.values(dist.weights).reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(changes).toHaveLength(2);
  });
  it('ignores an "asked" answer whose quote is not in the ticket', async () => {
    const r = await classifyStoryAsks({ summary: 'Rename the save button' },
      async () => ({ security: { asked: true, quote: 'handles passwords' }, accessibility: { asked: false } }));
    expect(r.asks).toEqual({ accessibility: false });
  });
});

describe('lenses', () => {
  it('switches on lifecycle from state transitions and failure-recovery from async evidence', () => {
    const lenses = detectLenses({ description: 'Users upload a CSV to import contacts.',
      techniques: { obligations: [{ kind: 'state_transition', text: 'State: x must move' }] } },
    { pages: [{ apis: [{ endpoint: '/api/imports/42/status' }] }] });
    expect(lenses.map(l => l.name)).toEqual(['lifecycle', 'failure_recovery']);
  });
  it('stays off without evidence', () => {
    expect(detectLenses({ summary: 'Rename the save button' }, null)).toEqual([]);
  });
});

describe('planner depth: negative floor, lenses, and judge veto on every open criterion', () => {
  const gate = { getAccepted: () => [{ category: 'Positive' }], rejected: [], stats: {}, admit: () => ({ accepted: [], rejected: [] }) };
  const make = (ticketData = {}, settings = {}) => {
    const p = new PlannerAgent({ tools: { getToolSpecs: () => [], callCount: {}, execute: async () => ({ tests: [] }) }, gate, ticketData, settings,
      distribution: { weights: { Positive: 0.5, Negative: 0.3, Edge: 0.2 }, primary: 'generic' }, budget: { maxTests: 10 } });
    p.lastCoverage = { acCoverage: { applicable: true, total: 2, covered: 2, uncovered: [],
      details: [{ text: 'Only admins can delete an invoice' }, { text: 'Regression: X must keep working' }] } };
    return p;
  };

  it('proposes one negative path per covered rule, then each lens once', () => {
    const p = make({ lenses: [{ name: 'lifecycle', category: 'Edge', guidance: 'LIFECYCLE…', why: 'x' }] });
    const first = p.nextDepthProposal();
    expect(first.input).toMatchObject({ category: 'Negative', focus: expect.stringMatching(/^Negative path for acceptance criterion: Only admins/) });
    const second = p.nextDepthProposal();
    expect(second.input).toMatchObject({ category: 'Edge', focus: 'LIFECYCLE…' });
    expect(p.nextDepthProposal()).toBeNull();
  });

  it('can be switched off', () => {
    expect(make({}, { enableNegativeFloor: false }).nextDepthProposal()).toBeNull();
  });

  it('a judge veto proposes for every reopened criterion, up to four', async () => {
    const p = make();
    const focuses = [];
    p.act = async (d) => { focuses.push(d.input.focus); return {}; };
    p.measureCoverage = async () => ({ acCoverage: { applicable: true, details: [1, 2, 3, 4, 5].map(i => ({ text: `C${i} must hold` })) } });
    p.stopReason = 'complete';
    p.coverageJudge = async (_t, criteria) => ({ ran: true, verdicts: new Map(criteria.map((_, i) => [i, { verdict: 'uncovered' }])) });
    expect(await p.judgeVetoesStop(1)).toBe(true);
    expect(focuses).toEqual(['C1', 'C2', 'C3', 'C4'].map(c => `Acceptance criterion: ${c} must hold`));
  });
});
