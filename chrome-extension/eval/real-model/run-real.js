#!/usr/bin/env node
/**
 * run-real.js — the real-model eval (IMPROVEMENT_PLAN 0.2).
 *
 * For every corpus ticket: boot the shipped worker (worker-sandbox.js), call the
 * same handler the Jira panel calls with a REAL provider, score the returned
 * suite with the shipped scorer, and save a run record. The record is what the
 * judges (judges.js), the labelling worksheets (labels.js) and calibration
 * (calibrate.js) read later.
 *
 *   EVAL_PROVIDER=openai EVAL_MODEL=<model> OPENAI_API_KEY=… npm run eval:real
 *   … npm run eval:real -- --only RE-11256          one ticket
 *   … npm run eval:real -- --fixtures-only          committed fixtures, not the private corpus
 *
 * Keys come only from the environment and are never written to a record.
 * Records go to eval/results/<run-id>/ (gitignored: they contain ticket text).
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { bootWorker } = require('./worker-sandbox.js');
const { evaluate } = require('../scorer.js');

const EVAL = path.join(__dirname, '..');
const KEY_ENV = { openai: 'OPENAI_API_KEY', claude: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', ollama: null };

function args(argv) {
  const out = { only: null, fixturesOnly: false, budget: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--only') out.only = argv[++i];
    else if (argv[i] === '--fixtures-only') out.fixturesOnly = true;
    else if (argv[i] === '--budget') out.budget = Number(argv[++i]);
  }
  return out;
}

/** Tickets to run: committed fixtures with a ticket, plus the private corpus. */
function loadTickets({ fixturesOnly, only }) {
  const dirs = [path.join(EVAL, 'fixtures'), ...(fixturesOnly ? [] : [path.join(EVAL, 'corpus')])];
  const out = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
      const fx = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!fx || !fx.ticket || !fx.key) continue;
      if (only && fx.key !== only) continue;
      out.push({ ...fx, _file: path.relative(EVAL, path.join(dir, f)) });
    }
  }
  return out;
}

function providerSettings() {
  const provider = process.env.EVAL_PROVIDER || 'openai';
  if (!(provider in KEY_ENV)) throw new Error(`EVAL_PROVIDER must be one of ${Object.keys(KEY_ENV).join(', ')}`);
  const model = process.env.EVAL_MODEL;
  if (!model) throw new Error('Set EVAL_MODEL to the model id to evaluate.');
  const keyEnv = KEY_ENV[provider];
  const apiKey = keyEnv ? process.env[keyEnv] : '';
  if (keyEnv && !apiKey) throw new Error(`Set ${keyEnv} for provider ${provider}.`);
  return { llmProvider: provider, llmModel: model, apiKey, ollamaBaseUrl: process.env.OLLAMA_BASE_URL || undefined };
}

const gitSha = () => { try { return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch (_) { return 'unknown'; } };

/** The suite and everything a labeller or judge needs, without internal vectors. */
function recordOf(fx, resp, meta) {
  const cases = (resp && (resp.testCases || [])) || [];
  return {
    key: fx.key, fixture: fx._file, ...meta,
    error: (resp && resp.error) || null,
    stopReason: resp && resp.stopReason,
    testCases: cases.map(({ _semVec, ...t }) => t),
    acCoverage: resp && resp.acCoverage, coverageLabel: resp && resp.coverageLabel,
    evidence: resp && resp.evidence, degradations: (resp && resp.degradations) || [],
    rejected: (resp && resp.rejected) || [], preservedDistinctions: (resp && resp.preservedDistinctions) || [],
    statistics: resp && resp.statistics,
    plannerTrace: (resp && resp.plannerTrace) || []
  };
}

const pct = (v) => (v == null ? ' n/a' : `${Math.round(v * 100)}%`.padStart(4));

async function main() {
  const a = args(process.argv.slice(2));
  const provider = providerSettings();
  const tickets = loadTickets(a);
  if (!tickets.length) { console.error('No tickets found (eval/fixtures/*.json with a "ticket", or eval/corpus/).'); process.exit(2); }

  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}_${provider.llmProvider}`;
  const outDir = path.join(EVAL, 'results', runId);
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`\nReal-model eval — ${provider.llmProvider} ${provider.llmModel} @ ${gitSha()} — ${tickets.length} ticket(s)\n`);
  console.log(['ticket'.padEnd(14), 'tests', 'req', 'grnd', 'dup', 'prec', 'rec', 'score', 'calls', 'tokens', 'secs', 'stop'].join('  '));

  let failed = 0;
  for (const fx of tickets) {
    const worker = bootWorker({}, { providerHosts: provider.ollamaBaseUrl ? [new URL(provider.ollamaBaseUrl).host] : [] });
    const started = Date.now();
    let resp;
    try {
      resp = await worker.generate({
        ticketData: { key: fx.key, ...fx.ticket },
        settings: { ...provider, enableMultiAgent: true, testCount: a.budget || fx.budget || 30, coverageTarget: 80 },
        appContext: fx.knowledgeGraph || null
      });
    } catch (e) { resp = { error: e.message }; }
    const meta = { provider: provider.llmProvider, model: provider.llmModel, gitSha: gitSha(), runId,
      durationMs: Date.now() - started, meter: { ...worker.meter } };
    const rec = recordOf(fx, resp, meta);
    const score = rec.error ? null : evaluate({ ...fx, generatedSuite: rec.testCases });
    rec.score = score;
    fs.writeFileSync(path.join(outDir, `${fx.key}.json`), JSON.stringify(rec, null, 2));
    if (rec.error) failed++;
    const m = rec.meter;
    console.log([fx.key.slice(0, 14).padEnd(14), String(rec.testCases.length).padStart(5),
      pct(score && score.requirementCoverage), pct(score && score.groundingValidity), pct(score && score.duplicateRate),
      pct(score && score.precision), pct(score && score.recall), String(score ? score.score : '—').padStart(5),
      String(m.calls).padStart(5), String(m.inputTokens + m.outputTokens).padStart(6),
      String(Math.round(rec.durationMs / 1000)).padStart(4), rec.error ? `ERROR: ${rec.error}` : rec.stopReason].join('  '));
  }
  console.log(`\nRecords: ${path.relative(process.cwd(), outDir)}`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exit(2); });
module.exports = { loadTickets, providerSettings, recordOf };
