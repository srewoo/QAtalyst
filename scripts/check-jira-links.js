#!/usr/bin/env node
/**
 * check-jira-links.js — which code links does QAtalyst find for a Jira ticket?
 *
 *   JIRA_BASE_URL=https://x.atlassian.net JIRA_EMAIL=… JIRA_API_TOKEN=… \
 *     node scripts/check-jira-links.js PROJ-123
 *
 * READ ONLY (GET requests): the issue's web links and its development-panel pull
 * requests (an undocumented Jira endpoint — this is how to check it works on
 * your site), then the change links QAtalyst would read from them.
 */
global.self = global;
global.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
const F = require('../chrome-extension/code-change-fetcher.js');
const L = require('../chrome-extension/code-links.js');

async function main() {
  const key = process.argv[2];
  const settings = { jiraBaseUrl: process.env.JIRA_BASE_URL, jiraEmail: process.env.JIRA_EMAIL, jiraApiToken: process.env.JIRA_API_TOKEN };
  if (!key || !settings.jiraBaseUrl || !settings.jiraEmail || !settings.jiraApiToken) {
    console.error('usage: JIRA_BASE_URL=… JIRA_EMAIL=… JIRA_API_TOKEN=… check-jira-links.js PROJ-123'); process.exit(2);
  }
  const got = await F.fetchJiraLinks({ key }, settings, fetch, null);
  console.log(`web links: ${got.remoteLinks.length}${got.remoteLinks.map(l => `\n  - ${l.url}`).join('')}`);
  console.log(`development panel pull requests: ${got.devPullRequests.length}${got.devPullRequests.map(p => `\n  - ${p.url}`).join('')}`);
  if (!got.devPullRequests.length) console.log('  (none, or the development-panel endpoint is not available on this site — web links and ticket text still work)');
  const { changes, unsupported } = L.extractGitLinks({ remoteLinks: got.remoteLinks, devPullRequests: got.devPullRequests });
  console.log(`\nchanges QAtalyst would read: ${changes.length}${changes.map(c => `\n  - ${c.host} ${c.kind} ${c.project} ${c.id}`).join('')}`);
  if (unsupported.length) console.log(`not usable (branch or file links): ${unsupported.length}`);
}
main().catch(e => { console.error(e.message); process.exit(1); });
