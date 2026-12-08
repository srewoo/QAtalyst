/**
 * Plan 1.3 (<TBD> rewrite of invented specifics) and 1.4 (final reviewer with
 * closed drop reasons that fails closed to keep).
 */
const { reviewSuite, readVerdict } = require('../suite-reviewer.js');
const { rewriteInventedSpecifics } = require('../assertion-specifics.js');
const { parseTestCase } = require('../test-steps.js');

const TICKET = { summary: 'Invoice discount', description: 'Admins can apply a discount of up to 30% to an invoice.' };

describe('rewriteInventedSpecifics', () => {
  it('replaces an invented status, message and limit with <TBD>, keeping stated values', () => {
    const tc = { title: 't', expected_result: 'The API returns 422 and "Discount too large" is shown; a discount of at most 30% is accepted, and it saves within 2 seconds' };
    const { rewritten } = rewriteInventedSpecifics([tc], TICKET, null);
    expect(rewritten).toBe(1);
    expect(tc.expected_result).toBe('The API returns <TBD: status code> and <TBD: exact message> is shown; a discount of at most 30% is accepted, and it saves within <TBD> seconds');
    expect(tc._originalExpected).toMatch(/422/);
    expect(tc._behaviorWarnings[0]).toMatch(/replaced with <TBD>/);
  });

  it('no longer lets the export or runner assert the invented text', () => {
    const tc = { title: 't', steps: ['Click "Apply"'], expected_result: '"Discount too large" is shown' };
    rewriteInventedSpecifics([tc], TICKET, null);
    expect(parseTestCase(tc).assertions).toEqual([]);
  });

  it('keeps text the crawl observed', () => {
    const kg = { pages: [{ features: [{ type: 'button', text: 'Apply discount' }] }] };
    const tc = { title: 't', expected_result: '"Apply discount" is enabled' };
    expect(rewriteInventedSpecifics([tc], TICKET, kg).rewritten).toBe(0);
  });
});

const suite = () => [
  { id: 'A', title: 'Verify admin applies 30% discount', expected_result: 'Total drops by 30%', _proposedFor: { focus: 'Acceptance criterion: up to 30%' } },
  { id: 'B', title: 'Apply 30 percent discount as admin', expected_result: 'Total is reduced by 30%' },
  { id: 'C', title: 'Login page loads', expected_result: 'Page loads without errors' },
  { id: 'D', title: 'Export invoices to CSV', expected_result: 'CSV downloads' },
  { id: 'E', title: 'Viewer cannot apply a discount', expected_result: 'Discount control is disabled' }
];
const ai = (verdicts) => async () => JSON.stringify({ verdicts });

describe('reviewSuite', () => {
  it('drops with a closed reason, revises allowed fields, keeps the rest', async () => {
    const r = await reviewSuite(suite(), TICKET, ai([
      { id: 'A', verdict: 'keep' },
      { id: 'B', verdict: 'drop', dropReason: 'duplicate-of', duplicateOf: 'A', reason: 'same scenario' },
      { id: 'C', verdict: 'revise', patch: { title: 'Verify that the invoice page loads', steps: ['hack'] } },
      { id: 'D', verdict: 'keep' }, { id: 'E', verdict: 'keep' }
    ]));
    expect(r.ran).toBe(true);
    expect(r.tests.map(t => t.id)).toEqual(['A', 'C', 'D', 'E']);
    expect(r.dropped[0]).toMatchObject({ dropReason: 'duplicate-of', duplicateOf: 'A' });
    const c = r.tests.find(t => t.id === 'C');
    expect(c.title).toBe('Verify that the invoice page loads');
    expect(c.steps).toBeUndefined();
    expect(c._reviewRevision.before.title).toBe('Login page loads');
  });

  it('keeps a test when the verdict is malformed, missing or points at a later keeper', async () => {
    const r = await reviewSuite(suite(), TICKET, ai([
      { id: 'A', verdict: 'drop', dropReason: 'duplicate-of', duplicateOf: 'B' },  // keeper later → keep
      { id: 'C', verdict: 'drop', dropReason: 'looks-bad' },                     // unknown reason → keep
      { id: 'D', verdict: 'maybe' }
    ]));
    expect(r.tests).toHaveLength(5);
    expect(r.unjudged).toBe(5);
  });

  it('never drops the only test for an obligation as out of scope', async () => {
    const r = await reviewSuite(suite(), TICKET, ai([{ id: 'A', verdict: 'drop', dropReason: 'other-feature' }]));
    expect(r.tests.map(t => t.id)).toContain('A');
    expect(r.capped).toBe(1);
    expect(r.tests[0]._reviewWarning).toMatch(/only test for an obligation/);
  });

  it('drops at most 20% of the suite', async () => {
    const r = await reviewSuite(suite(), TICKET, ai(['C', 'D', 'E'].map(id => ({ id, verdict: 'drop', dropReason: 'template-or-boilerplate' }))));
    expect(r.dropped).toHaveLength(1);
    expect(r.capped).toBe(2);
  });

  it('reports instead of changing anything when the model fails', async () => {
    const tests = suite();
    const r = await reviewSuite(tests, TICKET, async () => { throw new Error('rate limited'); });
    expect(r).toMatchObject({ ran: false, tests });
    expect(r.unavailableReason).toMatch(/rate limited/);
  });

  it('readVerdict refuses an empty revise', () => {
    expect(readVerdict({ id: 'A', verdict: 'revise', patch: { steps: ['x'] } }, { ids: new Set(['A']), order: new Map([['A', 0]]), position: 0 })).toBeNull();
  });
});
