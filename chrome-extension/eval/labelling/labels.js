#!/usr/bin/env node
/**
 * labels.js — human labels for the real-model eval (IMPROVEMENT_PLAN 0.1, 0.4).
 *
 * Two people label every run independently; agreement between them is measured
 * before their labels are trusted (layout ported from JiraShastra's qb11854
 * labels / labels-b). Labels live in eval/labels/ (gitignored: ticket text).
 *
 *   node labels.js worksheet <run-id> <labeller>   one worksheet per ticket in the run
 *   node labels.js agreement [<KEY>]               Cohen's kappa between two labellers
 *   node labels.js report <run-id>                 metrics from AGREED labels only
 *
 * A worksheet holds, for the labeller to fill (true / false / null):
 *   tests[].label     inScope, expectedCorrect, specific
 *   requirements[]    covered — does any test genuinely test it?
 *   missing[]         requirements the ticket states that no test covers
 *   pairs[].label     verdict DUPLICATE | DISTINCT and a differentiator
 */
const fs = require('fs');
const path = require('path');

const EVAL = path.join(__dirname, '..');
const LABELS = path.join(EVAL, 'labels');
const DIFFERENTIATORS = ['wording-only', 'environment-only', 'persona', 'precondition', 'data-variant', 'boundary', 'polarity', 'platform-behaviour'];

const RUBRIC = {
  inScope: 'true if the test exercises behaviour this ticket adds, changes or names, or a flow its linked code change touches. A real app feature unrelated to the ticket is false.',
  expectedCorrect: 'true if the expected result is what the ticket says should happen; false if it contradicts the ticket or asserts a value the ticket never states; null if the ticket does not settle it.',
  specific: 'true if a tester could run it as written and tell pass from fail. "Works correctly" or "page loads" is false.',
  covered: 'true if at least one test performs the requirement AND asserts its outcome in the same direction. Sharing words is not coverage.',
  pairVerdict: 'DUPLICATE only when both tests check the same scenario (same role, starting state, action and outcome). Any difference in persona, precondition, input class, boundary, polarity or platform is DISTINCT.',
  differentiator: DIFFERENTIATORS.join(' | ')
};

const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const runDir = (id) => path.join(EVAL, 'results', id);

/** Pairs the pipeline decided: kept apart on purpose, or merged as duplicates. */
function pairsOf(rec) {
  const kept = (rec.preservedDistinctions || []).map(p => ({ a: p.test, b: p.against, decision: 'kept', reason: p.reason }));
  const merged = (rec.rejected || []).filter(r => r.stage === 'duplicate' || (r.stage === 'review' && /^duplicate of/.test(r.reason || '')))
    .map(r => ({ a: r.title, b: (String(r.reason).match(/(?:near-duplicate of|same scenario as|duplicate of) "?([^"(—]+)"?/) || [])[1] || '(see reason)',
      decision: 'merged', reason: r.reason }));
  return [...kept, ...merged].slice(0, 60).map(p => ({ ...p, label: { verdict: null, differentiator: null } }));
}

function worksheet(runId, labeller) {
  if (!labeller) throw new Error('Name the labeller (e.g. alice).');
  fs.mkdirSync(LABELS, { recursive: true });
  const written = [];
  for (const f of fs.readdirSync(runDir(runId)).filter(n => n.endsWith('.json') && n !== 'judges.json')) {
    const rec = readJSON(path.join(runDir(runId), f));
    if (rec.error) continue;
    const out = path.join(LABELS, `${rec.key}.${labeller}.json`);
    if (fs.existsSync(out)) { console.warn(`exists, not overwritten: ${path.relative(process.cwd(), out)}`); continue; }
    fs.writeFileSync(out, JSON.stringify({
      key: rec.key, labeller, runId, rubric: RUBRIC,
      tests: rec.testCases.map((t, i) => ({ id: String(t.id || `#${i}`), category: t.category, title: t.title,
        preconditions: t.preconditions, steps: t.steps, expected_result: t.expected_result,
        label: { inScope: null, expectedCorrect: null, specific: null, note: '' } })),
      requirements: ((rec.acCoverage && rec.acCoverage.details) || []).map(d => ({ text: d.text, covered: null })),
      missing: [],
      pairs: pairsOf(rec)
    }, null, 2));
    written.push(out);
  }
  return written;
}

/** Cohen's kappa for two aligned arrays of categorical values (nulls skipped pairwise). */
function kappa(a, b) {
  const pairs = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x != null && y != null);
  if (!pairs.length) return { kappa: null, n: 0, agreement: null };
  const cats = [...new Set(pairs.flat().map(String))];
  const po = pairs.filter(([x, y]) => String(x) === String(y)).length / pairs.length;
  const pe = cats.reduce((s, c) => s + (pairs.filter(([x]) => String(x) === c).length / pairs.length) * (pairs.filter(([, y]) => String(y) === c).length / pairs.length), 0);
  return { kappa: pe === 1 ? 1 : (po - pe) / (1 - pe), n: pairs.length, agreement: po };
}

function labelFiles(key) {
  if (!fs.existsSync(LABELS)) return [];
  return fs.readdirSync(LABELS).filter(f => f.startsWith(`${key}.`) && f.endsWith('.json')).map(f => readJSON(path.join(LABELS, f)));
}

/** Agreement between the first two labellers of one ticket. */
function agreementFor(key) {
  const [A, B] = labelFiles(key);
  if (!A || !B) return null;
  const testIds = A.tests.map(t => t.id).filter(id => B.tests.some(t => t.id === id));
  const field = (F, f) => testIds.map(id => (F.tests.find(t => t.id === id).label || {})[f]);
  const req = (F) => A.requirements.map(r => ((F.requirements.find(x => x.text === r.text) || {}).covered));
  const pv = (F) => A.pairs.map(p => ((F.pairs.find(x => x.a === p.a && x.b === p.b) || {}).label || {}).verdict);
  const out = { key, labellers: [A.labeller, B.labeller],
    inScope: kappa(field(A, 'inScope'), field(B, 'inScope')),
    expectedCorrect: kappa(field(A, 'expectedCorrect'), field(B, 'expectedCorrect')),
    specific: kappa(field(A, 'specific'), field(B, 'specific')),
    covered: kappa(req(A), req(B)),
    pairVerdict: kappa(pv(A), pv(B)) };
  out.disagreements = testIds.filter(id => ['inScope', 'expectedCorrect', 'specific']
    .some(f => { const x = A.tests.find(t => t.id === id).label[f], y = B.tests.find(t => t.id === id).label[f]; return x != null && y != null && x !== y; }));
  return out;
}

/** Metrics from labels both labellers agree on (one labeller alone counts as provisional). */
function humanMetrics(key) {
  const files = labelFiles(key);
  if (!files.length) return null;
  const agreed = (get) => {
    const vals = files.map(get);
    if (vals.some(v => v == null)) return null;
    return vals.every(v => v === vals[0]) ? vals[0] : null;
  };
  const A = files[0];
  const share = (xs, v) => { const n = xs.filter(x => x != null); return n.length ? n.filter(x => x === v).length / n.length : null; };
  const t = (f) => A.tests.map(x => agreed(F => ((F.tests.find(y => y.id === x.id) || {}).label || {})[f]));
  const reqs = A.requirements.map(r => agreed(F => (F.requirements.find(x => x.text === r.text) || {}).covered));
  const pairs = A.pairs.map(p => ({ decision: p.decision, verdict: agreed(F => ((F.pairs.find(x => x.a === p.a && x.b === p.b) || {}).label || {}).verdict) }));
  const merged = pairs.filter(p => p.decision === 'merged' && p.verdict);
  const kept = pairs.filter(p => p.decision === 'kept' && p.verdict);
  return {
    key, labellers: files.length, provisional: files.length < 2,
    accuracy: share(t('expectedCorrect'), true),
    outOfScopeRate: share(t('inScope'), false),
    specificity: share(t('specific'), true),
    requirementCoverage: share(reqs, true),
    missingStated: Math.max(...files.map(F => (F.missing || []).length)),
    falseMergeRate: merged.length ? merged.filter(p => p.verdict === 'DISTINCT').length / merged.length : null,
    missedDuplicateRate: kept.length ? kept.filter(p => p.verdict === 'DUPLICATE').length / kept.length : null
  };
}

function main() {
  const [cmd, a, b] = process.argv.slice(2);
  const pct = (v) => (v == null ? 'n/a' : `${Math.round(v * 100)}%`);
  if (cmd === 'worksheet') {
    for (const w of worksheet(a, b)) console.log(`wrote ${path.relative(process.cwd(), w)}`);
  } else if (cmd === 'agreement') {
    const keys = a ? [a] : [...new Set((fs.existsSync(LABELS) ? fs.readdirSync(LABELS) : []).map(f => f.split('.')[0]))];
    for (const k of keys) {
      const r = agreementFor(k);
      if (!r) { console.log(`${k}: needs two labellers`); continue; }
      const kk = (x) => (x.kappa == null ? 'n/a' : x.kappa.toFixed(2));
      console.log(`${k} (${r.labellers.join(' vs ')}): inScope κ ${kk(r.inScope)}, expected κ ${kk(r.expectedCorrect)}, specific κ ${kk(r.specific)}, covered κ ${kk(r.covered)}, pairs κ ${kk(r.pairVerdict)}${r.disagreements.length ? ` — resolve: ${r.disagreements.join(', ')}` : ''}`);
    }
  } else if (cmd === 'report') {
    for (const f of fs.readdirSync(runDir(a)).filter(n => n.endsWith('.json') && n !== 'judges.json')) {
      const m = humanMetrics(readJSON(path.join(runDir(a), f)).key);
      if (!m) continue;
      console.log(`${m.key}${m.provisional ? ' (one labeller — provisional)' : ''}: accuracy ${pct(m.accuracy)}, out of scope ${pct(m.outOfScopeRate)}, specific ${pct(m.specificity)}, requirements covered ${pct(m.requirementCoverage)}, missing ${m.missingStated}, false merges ${pct(m.falseMergeRate)}, missed duplicates ${pct(m.missedDuplicateRate)}`);
    }
  } else {
    console.log('usage: labels.js worksheet <run-id> <labeller> | agreement [<KEY>] | report <run-id>');
  }
}

if (require.main === module) main();
module.exports = { kappa, pairsOf, worksheet, agreementFor, humanMetrics, RUBRIC, DIFFERENTIATORS };
