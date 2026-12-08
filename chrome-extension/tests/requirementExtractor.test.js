/**
 * Plan 1.5: model-assisted requirement extraction, and the single list of
 * requirement items shared by the planner and the final coverage recompute.
 */
const RE = require('../requirement-extractor.js');
const CoverageMapper = require('../coverage-mapper.js');

const TICKET = {
  summary: 'Invoice deletion',
  description: 'An owner can delete an invoice but a viewer cannot. Deleted invoices disappear from the list.',
  acceptanceCriteria: '- A confirmation dialog is shown before deletion'
};

describe('validateExtracted', () => {
  it('keeps obligations whose source the ticket contains, drops invented ones', () => {
    const { kept, dropped } = RE.validateExtracted([
      { text: 'An owner must be able to delete an invoice', source: 'An owner can delete an invoice' },
      { text: 'A viewer must not be able to delete an invoice', source: 'but a viewer cannot' },
      { text: 'Deletion must be logged in the audit trail', source: 'Deletions are audited' },
      { text: 'Invoices are nice', source: 'An owner can delete an invoice' }
    ], TICKET);
    expect(kept.map(k => k.text)).toEqual(['An owner must be able to delete an invoice', 'A viewer must not be able to delete an invoice']);
    expect(dropped.map(d => d.why)).toEqual(['source text is not in the ticket', 'not a mandatory, testable sentence']);
  });
});

describe('extractRequirements', () => {
  it('returns a reason, never throws, on failure', async () => {
    const r = await RE.extractRequirements(TICKET, async () => { throw new Error('boom'); });
    expect(r).toMatchObject({ ran: false, requirements: [] });
    expect(r.unavailableReason).toMatch(/boom/);
  });
});

describe('collectRequirementItems', () => {
  it('falls back to the lexical harvest when nothing was extracted', () => {
    expect(RE.collectRequirementItems(TICKET, CoverageMapper)).toEqual(CoverageMapper.extractRequirementItems(TICKET));
  });

  it('uses extracted obligations first, keeps lexical items they do not account for, then code and technique obligations', () => {
    const t = { ...TICKET,
      extractedRequirements: [{ text: 'An owner must be able to delete an invoice', source: 'An owner can delete an invoice but a viewer cannot' }],
      codeChange: { obligations: [{ text: 'Regression: DELETE /api/invoices/:id must keep its existing behaviour for current callers after this change' }] },
      techniques: { obligations: [{ text: 'State: invoice must move from "Active" to "Deleted"' }] } };
    const items = RE.collectRequirementItems(t, CoverageMapper);
    expect(items[0]).toBe('An owner must be able to delete an invoice');
    expect(items).toContain('A confirmation dialog is shown before deletion');
    expect(items.slice(-2)).toEqual([t.codeChange.obligations[0].text, t.techniques.obligations[0].text]);
  });

  it('is what the planner coverage check counts', () => {
    const { AgentToolRegistry } = require('../agent-tools.js');
    const t = { ...TICKET, codeChange: { obligations: [{ text: 'Regression: the invoice list must still load after this change' }] } };
    const reg = new AgentToolRegistry({ ticketData: t, CoverageMapper, settings: {} });
    expect(reg.acItems()).toEqual(RE.collectRequirementItems(t, CoverageMapper));
  });
});
