#!/usr/bin/env node
/**
 * add-ticket.js — add a Jira ticket to the private eval corpus (IMPROVEMENT_PLAN 0.1).
 *
 *   JIRA_BASE_URL=https://x.atlassian.net JIRA_EMAIL=… JIRA_API_TOKEN=… \
 *     node add-ticket.js PROJ-123 [--crawl crawl-export.json] [--budget 30]
 *
 * READ ONLY: one GET of the issue. Nothing is written to Jira.
 * Description, acceptance criteria and comments are converted from Atlassian
 * Document Format with the extension's own converter, so the eval sees the
 * ticket exactly as the panel does. Set JIRA_AC_FIELD (e.g. customfield_10040)
 * when acceptance criteria live in their own field.
 *
 * The crawl is a knowledge-graph JSON exported from the toolbar popup. Without
 * one the ticket still runs, specification-level only.
 *
 * Output: eval/corpus/<KEY>.json (gitignored — it holds your ticket text).
 */
const fs = require('fs');
const path = require('path');
const { extractTextFromADF } = require('../../content-utils.js');

const CORPUS = path.join(__dirname, '..', 'corpus');

const text = (v) => (v == null ? '' : typeof v === 'string' ? v : extractTextFromADF(v));

function ticketFrom(issue, acField) {
  const f = issue.fields || {};
  return {
    summary: f.summary || '',
    description: text(f.description),
    acceptanceCriteria: acField ? text(f[acField]) : '',
    issueType: f.issuetype && f.issuetype.name,
    labels: f.labels || [],
    components: (f.components || []).map(c => c.name),
    parent: f.parent ? { key: f.parent.key, summary: f.parent.fields && f.parent.fields.summary } : undefined,
    comments: ((f.comment && f.comment.comments) || []).slice(-15).map(c => ({ author: c.author && c.author.displayName, text: text(c.body) }))
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const key = argv[0];
  if (!key || !/^[A-Z][A-Z0-9]+-\d+$/.test(key)) { console.error('usage: add-ticket.js PROJ-123 [--crawl file.json] [--budget N]'); process.exit(2); }
  const base = String(process.env.JIRA_BASE_URL || '').replace(/\/+$/, '');
  const { JIRA_EMAIL: email, JIRA_API_TOKEN: token, JIRA_AC_FIELD: acField } = process.env;
  if (!base || !email || !token) { console.error('Set JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN.'); process.exit(2); }

  const fields = ['summary', 'description', 'issuetype', 'labels', 'components', 'parent', 'comment', acField].filter(Boolean).join(',');
  const resp = await fetch(`${base}/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`, {
    method: 'GET', headers: { Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64') }
  });
  if (!resp.ok) { console.error(`Jira returned HTTP ${resp.status} for ${key}`); process.exit(1); }
  const issue = await resp.json();

  const crawlArg = argv.indexOf('--crawl');
  let knowledgeGraph = null;
  if (crawlArg > -1) {
    const raw = JSON.parse(fs.readFileSync(argv[crawlArg + 1], 'utf8'));
    // A popup export wraps the graph; accept either shape.
    knowledgeGraph = raw.knowledgeGraph || raw.data || raw;
  }
  const budgetArg = argv.indexOf('--budget');

  fs.mkdirSync(CORPUS, { recursive: true });
  const out = path.join(CORPUS, `${key}.json`);
  fs.writeFileSync(out, JSON.stringify({
    key, ticket: ticketFrom(issue, acField), knowledgeGraph,
    budget: budgetArg > -1 ? Number(argv[budgetArg + 1]) : undefined,
    expertSuite: [], addedAt: new Date().toISOString()
  }, null, 2));
  console.log(`wrote ${path.relative(process.cwd(), out)}${knowledgeGraph ? '' : ' (no crawl: specification-level only)'}`);
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { ticketFrom };
