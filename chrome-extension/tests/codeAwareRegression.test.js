/**
 * Code-aware regression in the agentic core: code-change obligations count
 * toward coverage, are routed to the right category, reach the generator and
 * the planner, and widen relevance only to what the diff touched. Also the
 * gate's batch safety net no longer re-admits hallucinated batches once the
 * crawl has proven it covers the ticket.
 */
const { PlannerAgent } = require('../agent-loop.js');
const { AgentToolRegistry } = require('../agent-tools.js');
const { AcceptanceGate } = require('../acceptance-gate.js');
const { GroundedVerifier } = require('../grounded-verifier.js');
const SemanticDuplicateDetector = require('../semantic-duplicate-detector.js');
const CoverageMapper = require('../coverage-mapper.js');

const CODE_CHANGE = {
  summaryText: 'CHANGED FILES (1):\n- src/routes/orders.js [api, modified]',
  vocabText: '"Submit order" `POST /api/orders`',
  obligations: [
    { text: 'Regression: POST /api/orders must keep its existing behaviour for current callers after this change', kind: 'regression', ref: 'src/routes/orders.js' },
    { text: 'Boundary: MAX_ITEMS changed from 10 to 25, so the value 25 must be accepted and a value above 25 must be rejected', kind: 'boundary', ref: 'src/routes/orders.js' }
  ]
};
const TICKET = { summary: 'Allow larger orders', acceptanceCriteria: '- A customer can place an order with many items', codeChange: CODE_CHANGE };

describe('AgentToolRegistry with a code change', () => {
  const reg = (extra = {}) => new AgentToolRegistry({ settings: {}, ticketData: TICKET, CoverageMapper, getAcceptedTests: () => [], ...extra });

  it('adds code obligations to the countable requirement items', () => {
    const items = reg().acItems();
    expect(items).toEqual(expect.arrayContaining(CODE_CHANGE.obligations.map(o => o.text)));
    const cov = reg().acCoverage([]);
    expect(cov.total).toBeGreaterThanOrEqual(3);
    expect(cov.uncovered.map(u => u.text)).toEqual(expect.arrayContaining([CODE_CHANGE.obligations[0].text]));
  });

  it('puts the code change and its obligations into every proposal prompt', async () => {
    let seen = '';
    const r = reg({ callAI: async (_s, content) => { seen = content[0].text; return '{"tests":[]}'; } });
    await r.propose_tests({ category: 'Positive', count: 1 });
    expect(seen).toContain('CODE CHANGE (read from the pull/merge request');
    expect(seen).toContain('OBLIGATIONS FROM THE CHANGE');
    expect(seen).toContain('MAX_ITEMS changed from 10 to 25');
  });

  it('adds nothing when the ticket has no code change', () => {
    const r = new AgentToolRegistry({ settings: {}, ticketData: { summary: 'x' }, CoverageMapper });
    expect(r.codeChangeContext()).toBe('');
    expect(r.codeObligations()).toEqual([]);
  });
});

describe('PlannerAgent routing and state prompt', () => {
  const stubGate = { getAccepted: () => [], rejected: [{ stage: 'grounding', reason: 'names "Teleport" which is not in the app', test: { title: 'Teleport' } }], stats: {} };
  const stubTools = { getToolSpecs: () => [], callCount: {} };
  const planner = () => new PlannerAgent({ tools: stubTools, gate: stubGate, ticketData: TICKET,
    distribution: { weights: { Positive: 0.5, Edge: 0.2, Regression: 0.3 }, primary: 'generic' }, budget: { maxTests: 10 } });

  it('files "Regression:" obligations as Regression and "Boundary:" as Edge', () => {
    const p = planner();
    expect(p.categoryForObligation(CODE_CHANGE.obligations[0].text)).toBe('Regression');
    expect(p.categoryForObligation(CODE_CHANGE.obligations[1].text)).toBe('Edge');
  });

  it('falls back to the thinnest category when the named one is disabled', () => {
    const p = new PlannerAgent({ tools: stubTools, gate: stubGate, ticketData: TICKET,
      distribution: { weights: { Positive: 1 }, primary: 'generic' }, budget: { maxTests: 10 } });
    expect(p.categoryForObligation('Regression: x must work')).toBe('Positive');
  });

  it('shows the model the uncovered obligations and recent rejection reasons', () => {
    const p = planner();
    p.lastCoverage = { applicable: false, acCoverage: { applicable: true, total: 3, covered: 1,
      uncovered: [{ text: CODE_CHANGE.obligations[0].text }], contradictions: [] } };
    const prompt = p.statePrompt(2);
    expect(prompt).toContain('Uncovered obligations (1 of 3)');
    expect(prompt).toContain('POST /api/orders must keep');
    expect(prompt).toContain('Recent rejections');
    expect(prompt).toContain('app features not measurable');
    expect(prompt).not.toContain('undefined%');
  });
});

const KG = { pages: [{ url: 'https://app.example.com/orders', title: 'Orders', features: [
  { type: 'button', text: 'Place order', selector: '#place' },
  { type: 'form', selector: '#order-form', inputs: [{ name: 'quantity' }] }
], apis: [{ method: 'POST', endpoint: '/api/orders' }] }] };
const gate = (ticketData = TICKET) => new AcceptanceGate({ knowledgeGraph: KG, ticketData, deps: { GroundedVerifier, SemanticDuplicateDetector } });

describe('AcceptanceGate with a code change', () => {
  it('counts what the diff touched as in scope for relevance', () => {
    const withCode = gate().buildReferenceVocab(TICKET, KG);
    const without = gate().buildReferenceVocab({ ...TICKET, codeChange: null }, KG);
    expect(withCode.size).toBeGreaterThan(without.size);
  });

  it('accepts a label the diff introduces as requirement-backed, not invented', () => {
    const v = GroundedVerifier.buildRequirementVocab(TICKET);
    expect([...v].some(x => x.includes('submit order'))).toBe(true);
  });

  it('does not re-admit a fully ungrounded batch once the crawl has grounded a test', () => {
    const g = gate();
    const good = g.admit([{ title: 'Place an order with 25 items', steps: ['Enter 25 in the "quantity" field', 'Click the "Place order" button'],
      expected_result: 'The order is placed and POST /api/orders returns success', category: 'Positive' }]);
    expect(good.accepted).toHaveLength(1);
    expect(good.accepted[0]._grounding).toBe('verified');

    const invented = ['Teleport', 'Warp drive', 'Hyperspace'].map(n => ({ title: `Order via ${n}`,
      steps: [`Click the "${n}" button`], expected_result: `The order is sent through ${n}`, category: 'Positive' }));
    const r = g.admit(invented);
    expect(r.accepted).toHaveLength(0);
    expect(g.getAccepted()).toHaveLength(1);
  });
});
