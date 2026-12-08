#!/usr/bin/env node
/**
 * pair-eval.js — labelled near-duplicate pairs vs the gate (IMPROVEMENT_PLAN 0.4).
 *
 * Each pair goes through the SAME duplicate decision the gate makes at runtime
 * (AcceptanceGate.findDuplicate). Two numbers:
 *   false-merge rate    pairs labelled DISTINCT that the gate would merge.
 *                       Must be 0: a wrong merge silently deletes a test.
 *   missed-duplicate rate  pairs labelled DUPLICATE the gate keeps apart.
 *                       Reported, not failing: a kept duplicate costs a reviewer a click.
 *
 *   node pair-eval.js [pairs/*.json …] [--threshold 0.68]
 * Reads eval/pairs/*.json and, when present, human pair labels from eval/labels/.
 */
const fs = require('fs');
const path = require('path');
const { AcceptanceGate } = require('../acceptance-gate.js');
const { GroundedVerifier } = require('../grounded-verifier.js');
const SemanticDuplicateDetector = require('../semantic-duplicate-detector.js');

function gateMerges(a, b, threshold) {
  const gate = new AcceptanceGate({ ticketData: null, deps: { GroundedVerifier, SemanticDuplicateDetector }, dedupThreshold: threshold });
  return !!gate.findDuplicate(b, [a]);
}

function evaluatePairs(pairs, threshold = 0.68) {
  const rows = pairs.filter(p => p.label && ['DUPLICATE', 'DISTINCT'].includes(p.label.verdict))
    .map(p => ({ ...p, merged: gateMerges(p.a, p.b, threshold) }));
  const distinct = rows.filter(r => r.label.verdict === 'DISTINCT');
  const dups = rows.filter(r => r.label.verdict === 'DUPLICATE');
  const falseMerges = distinct.filter(r => r.merged);
  const missed = dups.filter(r => !r.merged);
  return {
    threshold, pairs: rows.length,
    falseMergeRate: distinct.length ? falseMerges.length / distinct.length : 0,
    missedDuplicateRate: dups.length ? missed.length / dups.length : 0,
    falseMerges, missed
  };
}

function loadPairs(files) {
  const dir = path.join(__dirname, 'pairs');
  const list = files.length ? files : (fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => path.join(dir, f)) : []);
  return list.flatMap(f => JSON.parse(fs.readFileSync(f, 'utf8')).pairs || []);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const ti = argv.indexOf('--threshold');
  const threshold = ti > -1 ? Number(argv[ti + 1]) : 0.68;
  const files = argv.filter((a, i) => a.endsWith('.json') && i !== ti + 1);
  const r = evaluatePairs(loadPairs(files), threshold);
  const pct = (v) => `${Math.round(v * 100)}%`;
  console.log(`\nDuplicate-pair eval (gate threshold ${threshold}): ${r.pairs} labelled pairs`);
  console.log(`  false merges     ${pct(r.falseMergeRate)}${r.falseMerges.map(f => `\n    ✗ ${f.label.differentiator}: "${f.a.title}" merged with "${f.b.title}"`).join('')}`);
  console.log(`  missed duplicates ${pct(r.missedDuplicateRate)}${r.missed.map(f => `\n    · "${f.a.title}" kept apart from "${f.b.title}"`).join('')}`);
  process.exit(r.falseMerges.length ? 1 : 0);
}
module.exports = { evaluatePairs, gateMerges, loadPairs };
