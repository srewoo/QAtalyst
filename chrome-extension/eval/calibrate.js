#!/usr/bin/env node
/**
 * calibrate.js — thresholds from labels, not guesses (IMPROVEMENT_PLAN "Calibrate").
 *
 *   dedupThreshold        sweep over every labelled pair (eval/pairs + human pair
 *                         labels). A false merge is never acceptable, so the
 *                         recommendation is the threshold with zero false merges
 *                         and the fewest missed duplicates.
 *   relevanceThreshold    human inScope labels vs each test's recorded
 *                         _relevanceScore (from the run records).
 *   semanticRelevanceThreshold  same, for tests the provider embedding rescued.
 *
 * Prints recommendations and how much evidence backs each. It never changes a
 * default: a person reads this and edits settings-schema.js.
 *
 *   node calibrate.js [--run <run-id>]
 */
const fs = require('fs');
const path = require('path');
const { evaluatePairs, loadPairs } = require('./pair-eval.js');

const EVAL = __dirname;
const MIN_LABELS = 30;
const range = (a, b, step) => { const out = []; for (let v = a; v <= b + 1e-9; v += step) out.push(Math.round(v * 100) / 100); return out; };

/** Human pair labels from eval/labels, where both labellers agree. */
function humanPairs() {
  const dir = path.join(EVAL, 'labels');
  if (!fs.existsSync(dir)) return [];
  const byKey = {};
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const w = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    (byKey[w.key] = byKey[w.key] || []).push(w);
  }
  const out = [];
  for (const ws of Object.values(byKey)) {
    for (const p of ws[0].pairs || []) {
      const verdicts = ws.map(w => ((w.pairs.find(x => x.a === p.a && x.b === p.b) || {}).label || {}).verdict);
      if (verdicts.some(v => !v) || new Set(verdicts).size > 1) continue;
      out.push({ a: { title: p.a }, b: { title: p.b }, label: { verdict: verdicts[0] } });
    }
  }
  return out;
}

function calibrateDedup(pairs) {
  const rows = range(0.5, 0.95, 0.05).map(t => ({ t, ...evaluatePairs(pairs, t) }));
  const safe = rows.filter(r => r.falseMergeRate === 0);
  const best = safe.length ? safe.reduce((x, y) => (y.missedDuplicateRate < x.missedDuplicateRate ? y : x)) : null;
  // A flat curve carries no information about where the threshold belongs.
  const flat = safe.length === rows.length && new Set(rows.map(r => r.missedDuplicateRate)).size === 1;
  return { rows, best: flat ? null : best, flat, labelled: pairs.length };
}

/** Labelled tests with a recorded score, as [score, inScope]. */
function scoredLabels(runId, scoreField) {
  const out = [];
  const labelsDir = path.join(EVAL, 'labels');
  const runDir = runId ? path.join(EVAL, 'results', runId) : null;
  if (!runDir || !fs.existsSync(runDir) || !fs.existsSync(labelsDir)) return out;
  for (const f of fs.readdirSync(runDir).filter(n => n.endsWith('.json') && n !== 'judges.json')) {
    const rec = JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8'));
    const ws = fs.readdirSync(labelsDir).filter(n => n.startsWith(`${rec.key}.`)).map(n => JSON.parse(fs.readFileSync(path.join(labelsDir, n), 'utf8')));
    if (!ws.length) continue;
    rec.testCases.forEach((t, i) => {
      const id = String(t.id || `#${i}`);
      const labels = ws.map(w => ((w.tests.find(x => x.id === id) || {}).label || {}).inScope);
      if (typeof t[scoreField] !== 'number' || labels.some(v => v == null) || new Set(labels).size > 1) return;
      out.push([t[scoreField], labels[0]]);
    });
  }
  return out;
}

/** Best threshold separating in-scope from out-of-scope by score. */
function calibrateScore(points) {
  if (!points.length) return { best: null, labelled: 0 };
  const rows = range(0, 1, 0.02).map(t => {
    const falseReject = points.filter(([s, ok]) => ok && s < t).length;
    const falseAccept = points.filter(([s, ok]) => !ok && s >= t).length;
    return { t, falseReject, falseAccept, errors: falseReject + falseAccept };
  });
  // Ties go to the LOWER threshold: rejecting a good test costs more than reviewing a weak one.
  const best = rows.reduce((x, y) => (y.errors < x.errors ? y : x));
  return { best, labelled: points.length };
}

function main() {
  const argv = process.argv.slice(2);
  const runId = argv.includes('--run') ? argv[argv.indexOf('--run') + 1] : null;
  const pairs = [...loadPairs([]), ...humanPairs()];
  const d = calibrateDedup(pairs);
  console.log(`\nDedup threshold — ${d.labelled} labelled pair(s)`);
  for (const r of d.rows) console.log(`  ${r.t.toFixed(2)}  false merges ${Math.round(r.falseMergeRate * 100)}%  missed duplicates ${Math.round(r.missedDuplicateRate * 100)}%`);
  console.log(d.flat ? '  → these pairs score the same at every threshold, so they cannot place it: keep 0.68 and add harder labelled pairs'
    : d.best ? `  → recommended ${d.best.t.toFixed(2)} (current default 0.68)` : '  → no threshold avoids false merges: fix the distinction rules first');
  if (d.labelled < MIN_LABELS) console.log(`  ⚠ fewer than ${MIN_LABELS} pairs: indicative only`);

  for (const [field, name, current] of [['_relevanceScore', 'relevanceThreshold', 'adaptive (default 0.25)'], ['_semanticRelevance', 'semanticRelevanceThreshold', '0.4']]) {
    const c = calibrateScore(scoredLabels(runId, field));
    console.log(`\n${name} — ${c.labelled} labelled test(s) with a recorded score`);
    if (!c.best) { console.log(`  → not enough data${runId ? '' : ' (pass --run <run-id> with labels in eval/labels)'}; keep ${current}`); continue; }
    console.log(`  → recommended ${c.best.t.toFixed(2)} (${c.best.falseReject} good test(s) rejected, ${c.best.falseAccept} off-topic accepted); current ${current}`);
    if (c.labelled < MIN_LABELS) console.log(`  ⚠ fewer than ${MIN_LABELS} labelled tests: indicative only`);
    console.log('  ⚠ only tests the gate accepted were labelled; candidates it rejected are not in this sample');
  }
}

if (require.main === module) main();
module.exports = { calibrateDedup, calibrateScore };
