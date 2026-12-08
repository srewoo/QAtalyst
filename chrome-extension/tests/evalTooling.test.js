/**
 * Phase 0 eval tooling: labeller agreement, judge comparison, duplicate-pair
 * eval, calibration, run records, corpus intake.
 */
const { kappa, pairsOf } = require('../eval/labelling/labels.js');
const { metricsOf, compare } = require('../eval/real-model/judges.js');
const { evaluatePairs, loadPairs } = require('../eval/pair-eval.js');
const { calibrateScore, calibrateDedup } = require('../eval/calibrate.js');
const { usageOf } = require('../eval/real-model/worker-sandbox.js');
const { recordOf } = require('../eval/real-model/run-real.js');
const { ticketFrom } = require('../eval/labelling/add-ticket.js');

describe('Cohen\'s kappa', () => {
  it('is 1 for perfect agreement and 0 for agreement at chance', () => {
    expect(kappa([true, false, true, false], [true, false, true, false]).kappa).toBe(1);
    expect(kappa([true, true, false, false], [true, false, true, false]).kappa).toBeCloseTo(0);
  });
  it('skips items either labeller left blank', () => {
    expect(kappa([true, null, false], [true, false, null]).n).toBe(1);
  });
});

describe('judges', () => {
  const tests = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
  it('scores each judge, counting skipped tests as unjudged and nulls as unsettled', () => {
    const m = metricsOf({ tests: [{ id: 'A', inScope: true, expectedCorrect: true, specific: true },
      { id: 'B', inScope: false, expectedCorrect: null, specific: false }], missing: ['x'] }, tests);
    expect(m).toMatchObject({ judged: 2, unjudged: 1, inScope: 0.5, expectedCorrect: 1, specific: 0.5, missing: 1 });
  });
  it('flags judges that disagree instead of averaging them', () => {
    const c = compare({ openai: { inScope: 0.9 }, claude: { inScope: 0.6 }, gemini: { inScope: 0.85 } });
    expect(c.inScope).toMatchObject({ disagree: true });
    expect(c.inScope.spread).toBeCloseTo(0.3);
    expect(c.inScope.values).toEqual({ openai: 0.9, claude: 0.6, gemini: 0.85 });
  });
});

describe('duplicate pairs', () => {
  it('the gate merges no labelled-distinct pair in the committed set', () => {
    const r = evaluatePairs(loadPairs([]));
    expect(r.pairs).toBeGreaterThanOrEqual(15);
    expect(r.falseMerges.map(f => f.label.differentiator)).toEqual([]);
  });
  it('calibration refuses to recommend from a curve that does not discriminate', () => {
    expect(calibrateDedup(loadPairs([]))).toMatchObject({ flat: true, best: null });
  });
  it('lists the pipeline\'s kept and merged pairs for labelling', () => {
    const p = pairsOf({ preservedDistinctions: [{ test: 'A', against: 'B', reason: 'different actors' }],
      rejected: [{ title: 'C', stage: 'duplicate', reason: 'near-duplicate of "D" (sim 0.81)' }] });
    expect(p.map(x => [x.a, x.b, x.decision])).toEqual([['A', 'B', 'kept'], ['C', 'D', 'merged']]);
  });
});

describe('relevance calibration', () => {
  it('picks the threshold that separates in-scope from off-topic, ties going lower', () => {
    const pts = [[0.5, true], [0.45, true], [0.3, true], [0.2, false], [0.1, false]];
    const c = calibrateScore(pts);
    expect(c.best).toMatchObject({ falseReject: 0, falseAccept: 0 });
    expect(c.best.t).toBeLessThanOrEqual(0.3);
    expect(c.best.t).toBeGreaterThan(0.2);
  });
  it('reports no recommendation without data', () => {
    expect(calibrateScore([])).toEqual({ best: null, labelled: 0 });
  });
});

describe('run records and metering', () => {
  it('reads token usage from every provider shape', () => {
    expect(usageOf({ usage: { prompt_tokens: 10, completion_tokens: 2 } })).toEqual({ input: 10, output: 2 });
    expect(usageOf({ usage: { input_tokens: 7, output_tokens: 3 } })).toEqual({ input: 7, output: 3 });
    expect(usageOf({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } })).toEqual({ input: 5, output: 1 });
  });
  it('keeps everything a labeller needs and drops embedding vectors', () => {
    const rec = recordOf({ key: 'K', _file: 'corpus/K.json' }, { testCases: [{ title: 't', _semVec: [1, 2], _relevanceScore: 0.4 }], stopReason: 'complete' }, { model: 'm' });
    expect(rec.testCases[0]).toEqual({ title: 't', _relevanceScore: 0.4 });
    expect(rec).toMatchObject({ key: 'K', model: 'm', stopReason: 'complete', error: null });
  });
});

describe('corpus intake', () => {
  it('converts Jira ADF the way the panel does', () => {
    const adf = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const t = ticketFrom({ fields: { summary: 'S', description: adf('Desc'), customfield_1: adf('AC one'), issuetype: { name: 'Story' },
      comment: { comments: [{ author: { displayName: 'Ann' }, body: adf('Clarified') }] } } }, 'customfield_1');
    expect(t).toMatchObject({ summary: 'S', issueType: 'Story', comments: [{ author: 'Ann' }] });
    expect(t.description).toContain('Desc');
    expect(t.acceptanceCriteria).toContain('AC one');
    expect(t.comments[0].text).toContain('Clarified');
  });
});
