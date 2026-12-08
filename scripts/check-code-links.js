#!/usr/bin/env node
/**
 * check-code-links.js — run the shipped code-change fetcher against real links.
 *
 *   node scripts/check-code-links.js <pr/mr/commit/compare url> [...]
 *   GITHUB_TOKEN=… GITLAB_TOKEN=… GITLAB_BASE_URL=… GITHUB_ENTERPRISE_URL=… (all optional)
 *
 * No model call is made (impact analysis is off); prints what the diff analysis
 * found and the obligations it would add, or the reason a link failed.
 */
global.self = global;
const F = require('../chrome-extension/code-change-fetcher.js');

async function main() {
  const urls = process.argv.slice(2);
  if (!urls.length) { console.error('usage: check-code-links.js <url> [...]'); process.exit(2); }
  const settings = { githubToken: process.env.GITHUB_TOKEN, gitlabToken: process.env.GITLAB_TOKEN,
    gitlabBaseUrl: process.env.GITLAB_BASE_URL, githubEnterpriseUrl: process.env.GITHUB_ENTERPRISE_URL,
    enableCodeImpactAnalysis: false };
  const r = await F.gatherCodeChanges({ description: urls.join('\n') }, settings, { loadSettings: async s => s });
  for (const f of r.fetched) console.log(`✓ ${f.url}\n  ${f.kind} "${f.title}" [${f.state || '-'}], ${f.files} file(s)`);
  for (const g of r.gaps) console.log(`✗ ${g.url || g.source}: ${g.detail}`);
  if (r.analysis) {
    const a = r.analysis;
    console.log(`\nfiles ${a.files.length} (${[...new Set(a.files.map(f => f.kind))].join(', ')}), endpoints ${a.endpoints.length}, functions ${a.symbols.length}, UI text ${a.uiText.length}, limits ${a.limits.length}`);
    console.log(`obligations (${r.obligations.length}):${r.obligations.map(o => `\n  - ${o.text}`).join('') || ' none'}`);
  }
  process.exit(r.gaps.some(g => g.reason === 'errored') ? 1 : 0);
}
main().catch(e => { console.error(e.message); process.exit(2); });
