/**
 * technique-identification.js: techniques widen coverage, but obligations are
 * created only where the ticket (or its linked diff) states the values.
 */
const T = require('../technique-identification.js');
const { isCountableObligation } = require('../requirement-model.js');

const TICKET = {
  summary: 'Order notes',
  description: 'A note can be 1 to 500 characters. An order moves from Draft to Submitted when the user clicks Submit.',
  acceptanceCriteria: '- Notes longer than 500 characters are rejected'
};

const MODEL = {
  techniques: [
    { name: 'Boundary Value Analysis', field: 'note length', min: 1, max: 500 },
    { name: 'Boundary Value Analysis', field: 'quantity', min: 1, max: 99 },  // 99 not in the ticket
    { name: 'State Transition', entity: 'Order', transitions: [
      { from: 'Draft', to: 'Submitted', trigger: 'the user clicks Submit' },
      { from: 'Submitted', to: 'Shipped', trigger: 'warehouse' }            // "Shipped" not in the ticket
    ] },
    { name: 'Equivalence Partitioning', field: 'note', valid: ['plain text'], invalid: ['empty'] },
    { name: 'Pairwise', parameters: [{ name: 'only one', values: ['a', 'b'] }] }, // < 2 params: dropped
    { nope: true }
  ]
};

describe('identifyTechniques', () => {
  it('keeps only obligations whose values the ticket states', async () => {
    const r = await T.identifyTechniques(TICKET, async () => JSON.stringify(MODEL));
    expect(r.ran).toBe(true);
    expect(r.obligations.map(o => o.text)).toEqual([
      'Boundary: note length must accept 500 and reject 501',
      'Boundary: note length must accept 1 and reject 0',
      'State: Order must move from "Draft" to "Submitted" when the user clicks Submit'
    ]);
    for (const o of r.obligations) expect(isCountableObligation(o.text)).toBe(true);
  });

  it('still passes every well-formed technique to the generator as guidance', async () => {
    const r = await T.identifyTechniques(TICKET, async () => MODEL);
    expect(r.techniques.map(t => t.name)).toEqual(['Boundary Value Analysis', 'Boundary Value Analysis', 'State Transition', 'Equivalence Partitioning']);
    expect(r.promptText).toContain('Boundary values for note length: test 0, 1, 2, 499, 500, 501');
    expect(r.promptText).toContain('also test that a transition not listed is refused');
  });

  it('accepts a boundary licensed by the linked code change', async () => {
    const withDiff = { ...TICKET, codeChange: { summaryText: 'LIMITS CHANGED:\n- maxQuantity: 50 → 99' } };
    const r = await T.identifyTechniques(withDiff, async () => MODEL);
    expect(r.obligations.map(o => o.text)).toContain('Boundary: quantity must accept 99 and reject 100');
  });

  it('does not match a number inside a longer number', () => {
    const o = T.obligationsFrom([{ name: 'Boundary Value Analysis', field: 'upload limit', min: null, max: 50 }], 'upload limit is 1500');
    expect(o).toEqual([]);
  });

  it('returns a reason, never throws, when the model fails', async () => {
    const r = await T.identifyTechniques(TICKET, async () => { throw new Error('timeout'); });
    expect(r).toMatchObject({ ran: false, obligations: [], promptText: '' });
    expect(r.unavailableReason).toMatch(/timeout/);
  });

  it('follows the ticket\'s wording when the model mixes up a minimum and a maximum', () => {
    const txt = 'Uploads up to 100 KB are accepted. A note must be at least 3 characters.';
    const o = T.obligationsFrom([
      { name: 'Boundary Value Analysis', field: 'upload size', min: 100, max: null },
      { name: 'Boundary Value Analysis', field: 'note', min: null, max: 3 }
    ], txt).map(x => x.text);
    expect(o).toEqual(['Boundary: upload size must accept 100 and reject 101', 'Boundary: note must accept 3 and reject 2']);
  });
});
