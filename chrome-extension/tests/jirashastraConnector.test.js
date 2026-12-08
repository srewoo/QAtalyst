/**
 * Plan Phase 5: optional JiraShastra connector over its run API
 * (POST /v1/runs → poll GET /v1/runs/:id).
 */
const C = require('../jirashastra-connector.js');

function fakeServer({ status = 'succeeded', text = '[]', pollsBeforeDone = 1, httpStatus = 202 } = {}) {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'POST') {
      return { ok: httpStatus < 300, status: httpStatus, json: async () => (httpStatus < 300 ? { runId: 'r1', pollUri: '/v1/runs/r1' } : { error: 'Unknown or missing run operation' }) };
    }
    polls++;
    const done = polls > pollsBeforeDone;
    return { ok: true, status: 200, json: async () => ({ runId: 'r1', status: done ? status : 'running',
      result: done ? { content: [{ type: 'text', text }] } : null }) };
  };
  return { fetchImpl, calls };
}

const SETTINGS = { enableJirashastra: true, jirashastraUrl: 'http://localhost:3003/', jirashastraApiKey: 'k', jirashastraTenant: 'RE' };

describe('client', () => {
  it('is off unless enabled with a URL', () => {
    expect(C.client({ jirashastraUrl: 'http://x' })).toBeNull();
    expect(C.client({ enableJirashastra: true })).toBeNull();
  });

  it('starts a run, polls until terminal, and sends auth and tenant headers', async () => {
    const srv = fakeServer({ text: 'done', pollsBeforeDone: 2 });
    const r = await C.client(SETTINGS, { fetchImpl: srv.fetchImpl, pollMs: 0 }).run('test_cases_query', { mode: 'search', query: 'q' });
    expect(r).toMatchObject({ status: 'succeeded', text: 'done', runId: 'r1' });
    expect(srv.calls[0]).toMatchObject({ url: 'http://localhost:3003/v1/runs', method: 'POST', body: { operation: 'test_cases_query', input: { mode: 'search', query: 'q' } } });
    expect(srv.calls[0].headers).toMatchObject({ Authorization: 'Bearer k', 'x-tenant-id': 'RE' });
    expect(srv.calls.filter(c => c.method === 'GET')).toHaveLength(3);
  });

  it('reports a rejected submission with the server error', async () => {
    const srv = fakeServer({ httpStatus: 400 });
    await expect(C.client(SETTINGS, { fetchImpl: srv.fetchImpl, pollMs: 0 }).run('nope', {})).rejects.toThrow(/HTTP 400: Unknown or missing run operation/);
  });
});

describe('existing coverage', () => {
  it('parses JSON case lists and tags them as the existing suite', async () => {
    const text = JSON.stringify({ results: [{ rerunCaseId: 'TC-16', title: 'Admin deletes an invoice', expectedResult: 'Invoice removed' }] });
    const c = C.client(SETTINGS, { fetchImpl: fakeServer({ text }).fetchImpl, pollMs: 0 });
    const r = await C.fetchExistingCoverage(c, { summary: 'Invoice deletion' });
    expect(r).toMatchObject({ ok: true, reason: null });
    expect(r.cases[0]).toMatchObject({ id: 'TC-16', title: 'Admin deletes an invoice', expected_result: 'Invoice removed', _source: 'jirashastra' });
  });

  it('parses "ID — title" text lines when the output is not JSON', () => {
    expect(C.parseCases('Ranked cases:\n1. TC-16 — Admin deletes an invoice\n- C1234: Viewer cannot delete an invoice').map(c => c.id))
      .toEqual(['TC-16', 'C1234']);
  });

  it('says why when the search does not succeed', async () => {
    const c = C.client(SETTINGS, { fetchImpl: fakeServer({ status: 'failed' }).fetchImpl, pollMs: 0 });
    expect((await C.fetchExistingCoverage(c, { summary: 's' })).reason).toMatch(/search ended failed/);
  });
});

describe('push to MT Test Studio', () => {
  const tests = [
    { id: 'TC-POS-1', title: 'Admin deletes invoice', category: 'Positive', priority: 'p1', steps: ['Open invoice', 'Click "Delete"'],
      expected_result: 'Invoice is removed', _proposedFor: { focus: 'Acceptance criterion: An owner can delete an invoice' } },
    { title: 'Bad size', category: 'Accessibility', steps: ['Tab to "Delete"'], expected_result: 'Focus ring <TBD> px' }
  ];

  it('maps to JiraShastra TestCase fields', () => {
    const a = C.toJiraShastraCase(tests[0], 0, 'RE-1');
    expect(a).toMatchObject({ id: 'TC-POS-1', type: 'positive', priority: 'P1', storyReference: 'An owner can delete an invoice',
      expectedResult: 'Invoice is removed', tags: ['qatalyst', 'positive', 'RE-1'] });
    expect(a.steps).toEqual([{ step: 1, action: 'Open invoice', expectedResult: '' }, { step: 2, action: 'Click "Delete"', expectedResult: 'Invoice is removed' }]);
    const b = C.toJiraShastraCase(tests[1], 1, 'RE-1');
    expect(b).toMatchObject({ id: 'QAT-2', type: 'ui', priority: 'P2' });
    expect(b.tags).toEqual(['qatalyst', 'accessibility', 'RE-1', 'needs-input']);
  });

  it('uses a stable idempotency key per suite', () => {
    const cases = tests.map((t, i) => C.toJiraShastraCase(t, i, 'RE-1'));
    expect(C.idempotencyKey('RE-1', cases)).toBe(C.idempotencyKey('RE-1', cases));
    expect(C.idempotencyKey('RE-1', cases)).not.toBe(C.idempotencyKey('RE-1', cases.slice(0, 1)));
  });

  it('pushes and reports needs_reconciliation honestly', async () => {
    const srv = fakeServer({ status: 'needs_reconciliation', text: '1 of 2 pushed' });
    const r = await C.pushSuite(C.client(SETTINGS, { fetchImpl: srv.fetchImpl, pollMs: 0 }), { ticketData: { key: 'RE-1', summary: 'Invoices' }, tests });
    expect(r).toMatchObject({ ok: false, status: 'needs_reconciliation', pushed: 2, message: '1 of 2 pushed' });
    expect(srv.calls[0].body).toMatchObject({ operation: 'push_to_test_management', input: { issueKey: 'RE-1', issueTitle: 'Invoices' } });
    expect(srv.calls[0].body.input.idempotencyKey).toMatch(/^qatalyst-RE-1-/);
  });
});
